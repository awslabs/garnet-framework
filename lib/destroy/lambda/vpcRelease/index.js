const { LambdaClient, ListFunctionsCommand, ListTagsCommand, UpdateFunctionConfigurationCommand, GetFunctionConfigurationCommand } = require("@aws-sdk/client-lambda")
const { CloudFormationClient, DescribeStacksCommand } = require("@aws-sdk/client-cloudformation")
const lambda = new LambdaClient({})
const cfn = new CloudFormationClient({})
const VPC_ID = process.env.VPC_ID
const STACK_NAME = process.env.STACK_NAME
// Stop waiting for the detach with time to spare before the Lambda timeout
const WAIT_MS = Number(process.env.WAIT_MS || 8 * 60 * 1000)

// When a VPC function is deleted, Lambda only releases its network interfaces
// many minutes later, and CloudFormation waits for that before it moves on.
// Garnet's stacks are deleted one after another, so those waits added up.
// Detaching every function from the VPC at the start of the deletion starts all
// the releases at once, and the function deletes that follow are immediate.

const stackIsBeingDeleted = async (stackId) => {
    const { Stacks } = await cfn.send(new DescribeStacksCommand({ StackName: stackId }))
    console.log(`Stack status: ${Stacks[0].StackStatus}`)
    return Stacks[0].StackStatus === 'DELETE_IN_PROGRESS'
}

/** Garnet's functions in the Garnet VPC. Functions someone else put in the VPC are left alone */
const garnetVpcFunctions = async () => {
    const found = []
    let Marker
    do {
        const page = await lambda.send(new ListFunctionsCommand({ Marker, MaxItems: 50 }))
        for (const fn of page.Functions || []) {
            if (fn.VpcConfig?.VpcId !== VPC_ID || !(fn.VpcConfig.SubnetIds || []).length) continue
            let owner = ''
            try {
                const { Tags } = await lambda.send(new ListTagsCommand({ Resource: fn.FunctionArn }))
                owner = Tags?.['aws:cloudformation:stack-name'] || ''
            } catch (e) {
                // This role can only read Garnet's functions
                console.log(`Leaving ${fn.FunctionName}: ${e.name}`)
                continue
            }
            if (owner === STACK_NAME || owner.startsWith(`${STACK_NAME}-`)) found.push(fn.FunctionName)
            else console.log(`Leaving ${fn.FunctionName}: not part of ${STACK_NAME} (${owner || 'no stack tag'})`)
        }
        Marker = page.NextMarker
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

exports.handler = async (event) => {
    console.log(JSON.stringify(event))
    if (event.RequestType !== 'Delete') return {}
    // Never fail the stack deletion: without this step it is only slower
    try {
        if (!(await stackIsBeingDeleted(event.StackId))) return {}
        const names = await garnetVpcFunctions()
        console.log(`Detaching ${names.length} functions from ${VPC_ID}: ${names.join(', ')}`)
        const until = Date.now() + WAIT_MS
        const results = await Promise.allSettled(names.map(name => detach(name, until)))
        results.forEach((r, i) => r.status === 'rejected' && console.log(`Could not detach ${names[i]}: ${r.reason?.name} ${r.reason?.message}`))
    } catch (e) {
        console.log(`Skipping the VPC release: ${e.name} ${e.message}`)
    }
    return {}
}
