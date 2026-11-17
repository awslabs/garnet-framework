const { LambdaClient, ListFunctionsCommand, ListTagsCommand, UpdateFunctionConfigurationCommand, GetFunctionConfigurationCommand } = require("@aws-sdk/client-lambda")
const { CloudFormationClient, DescribeStacksCommand } = require("@aws-sdk/client-cloudformation")
const { EC2Client, DescribeNetworkInterfacesCommand } = require("@aws-sdk/client-ec2")
const lambda = new LambdaClient({})
const cfn = new CloudFormationClient({})
const ec2 = new EC2Client({})
const VPC_ID = process.env.VPC_ID
const STACK_NAME = process.env.STACK_NAME
const SECURITY_GROUP_ID = process.env.SECURITY_GROUP_ID
// The time this may take, with time to spare before the 10 minute Lambda timeout
const WAIT_MS = Number(process.env.WAIT_MS || 8 * 60 * 1000)

// When a VPC function is deleted, Lambda only releases its network interfaces
// many minutes later, and CloudFormation waits for that before it moves on.
// Garnet's stacks are deleted one after another, so those waits added up.
// Detaching a function instead makes Lambda delete its interfaces in under a
// minute, but Lambda does it with the function's role. So every function is
// detached at the start of the deletion and this waits until the interfaces are
// gone, before CloudFormation deletes any function or role. The function deletes
// that follow are immediate.

const stackIsBeingDeleted = async (stackId) => {
    const { Stacks } = await cfn.send(new DescribeStacksCommand({ StackName: stackId }))
    console.log(`Stack status: ${Stacks[0].StackStatus}`)
    return Stacks[0].StackStatus === 'DELETE_IN_PROGRESS'
}

// Tag lookups at a time: the Lambda API throttles past a few per second, and a
// function whose tags cannot be read is not detached
const TAG_LOOKUPS = 5

/** The stack that created a function, '' when none, undefined when its tags cannot be read */
const ownerOf = async (fn) => {
    try {
        const { Tags } = await lambda.send(new ListTagsCommand({ Resource: fn.FunctionArn }))
        return Tags?.['aws:cloudformation:stack-name'] || ''
    } catch (e) {
        // This role can only read Garnet's functions
        console.log(`Leaving ${fn.FunctionName}: ${e.name}`)
        return undefined
    }
}

/**
 * Garnet's functions in the Garnet VPC. Functions someone else put in the VPC
 * are left alone. ListFunctions cannot filter by VPC, so this reads every
 * function of the region: stops at `until` with what it found, and the
 * functions left over are only slower to delete.
 */
const garnetVpcFunctions = async (until) => {
    const found = []
    let Marker
    do {
        const page = await lambda.send(new ListFunctionsCommand({ Marker, MaxItems: 50 }))
        const in_vpc = (page.Functions || []).filter(fn => fn.VpcConfig?.VpcId === VPC_ID && (fn.VpcConfig.SubnetIds || []).length)
        for (let i = 0; i < in_vpc.length; i += TAG_LOOKUPS) {
            const group = in_vpc.slice(i, i + TAG_LOOKUPS)
            const owners = await Promise.all(group.map(ownerOf))
            group.forEach((fn, j) => {
                const owner = owners[j]
                if (owner === undefined) return
                if (owner === STACK_NAME || owner.startsWith(`${STACK_NAME}-`)) found.push(fn.FunctionName)
                else console.log(`Leaving ${fn.FunctionName}: not part of ${STACK_NAME} (${owner || 'no stack tag'})`)
            })
        }
        Marker = page.NextMarker
        if (Marker && Date.now() >= until) {
            console.log('Out of time listing the functions of the region, detaching those found so far')
            break
        }
    } while (Marker)
    return found
}

const detach = async (name, until) => {
    await lambda.send(new UpdateFunctionConfigurationCommand({ FunctionName: name, VpcConfig: { SubnetIds: [], SecurityGroupIds: [] } }))
    // CloudFormation cannot delete a function while this update is in progress
    while (Date.now() < until) {
        const { LastUpdateStatus } = await lambda.send(new GetFunctionConfigurationCommand({ FunctionName: name }))
        if (LastUpdateStatus !== 'InProgress') {
            console.log(`Detached ${name}: ${LastUpdateStatus}`)
            return
        }
        await new Promise(r => setTimeout(r, 3000))
    }
    console.log(`Still detaching ${name}, continuing`)
}

const lambdaInterfaces = async () => {
    let count = 0
    let NextToken
    do {
        const page = await ec2.send(new DescribeNetworkInterfacesCommand({
            Filters: [{ Name: 'group-id', Values: [SECURITY_GROUP_ID] }], NextToken
        }))
        count += (page.NetworkInterfaces || []).filter(n => (n.Description || '').startsWith('AWS Lambda VPC ENI')).length
        NextToken = page.NextToken
    } while (NextToken)
    return count
}

const interfacesReleased = async (until) => {
    while (Date.now() < until) {
        const left = await lambdaInterfaces()
        if (left === 0) {
            console.log('Lambda released every network interface')
            return
        }
        console.log(`Waiting for Lambda to release ${left} network interfaces`)
        await new Promise(r => setTimeout(r, 10000))
    }
    console.log('Lambda still holds network interfaces, continuing: the sweep deletes what is left')
}

exports.handler = async (event) => {
    console.log(JSON.stringify(event))
    if (event.RequestType !== 'Delete') return {}
    // The whole step, the listing included, ends by this time: the Lambda timeout
    // would fail the stack deletion
    const until = Date.now() + WAIT_MS
    // Never fail the stack deletion: without this step it is only slower
    try {
        if (!(await stackIsBeingDeleted(event.StackId))) return {}
        const names = await garnetVpcFunctions(until)
        console.log(`Detaching ${names.length} functions from ${VPC_ID}: ${names.join(', ')}`)
        const results = await Promise.allSettled(names.map(name => detach(name, until)))
        results.forEach((r, i) => r.status === 'rejected' && console.log(`Could not detach ${names[i]}: ${r.reason?.name} ${r.reason?.message}`))
        await interfacesReleased(until)
    } catch (e) {
        console.log(`Skipping the VPC release: ${e.name} ${e.message}`)
    }
    return {}
}
