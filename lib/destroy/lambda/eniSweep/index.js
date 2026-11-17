const { EC2Client, DescribeNetworkInterfacesCommand, DeleteNetworkInterfaceCommand } = require("@aws-sdk/client-ec2")
const { CloudFormationClient, DescribeStacksCommand } = require("@aws-sdk/client-cloudformation")
const ec2 = new EC2Client({})
const cfn = new CloudFormationClient({})
const SECURITY_GROUP_ID = process.env.SECURITY_GROUP_ID
// How long to wait for Lambda to release its interfaces, before the provider's
// 50 minute timeout
const DEADLINE_MS = Number(process.env.DEADLINE_MS || 40 * 60 * 1000)
const MAX_LISTED = 10

// Lambda deletes a function's network interfaces with the function's own role.
// When a function is detached from the VPC and then deleted, CloudFormation
// deletes the role right away and Lambda can no longer remove them: they stay
// "available" and the security group can never be deleted. This resource is
// deleted just before Garnet's Lambda security group and removes them.
// Only interfaces that are not attached are deleted: a live function's
// interface is "in-use".

exports.onEvent = async (event) => {
    console.log(JSON.stringify(event))
    let sweep = false
    if (event.RequestType === 'Delete') {
        try {
            const { Stacks } = await cfn.send(new DescribeStacksCommand({ StackName: event.StackId }))
            console.log(`Stack status: ${Stacks[0].StackStatus}`)
            sweep = Stacks[0].StackStatus === 'DELETE_IN_PROGRESS'
        } catch (e) {
            console.log(`Could not read the stack status: ${e.name}`)
        }
    }
    return { Data: { sweep: String(sweep), started: String(Date.now()) } }
}

const lambdaInterfaces = async () => {
    const found = []
    let NextToken
    do {
        const page = await ec2.send(new DescribeNetworkInterfacesCommand({
            Filters: [{ Name: 'group-id', Values: [SECURITY_GROUP_ID] }], NextToken
        }))
        found.push(...(page.NetworkInterfaces || []).filter(n => (n.Description || '').startsWith('AWS Lambda VPC ENI')))
        NextToken = page.NextToken
    } while (NextToken)
    return found
}

exports.isComplete = async (event) => {
    const data = event.Data || {}
    if (event.RequestType !== 'Delete' || data.sweep !== 'true') return { IsComplete: true }
    let interfaces
    try {
        interfaces = await lambdaInterfaces()
    } catch (e) {
        // Without the list there is nothing to sweep: CloudFormation deletes the group, or says why not
        console.log(`Sweep failed: ${e.name} ${e.message}`)
        return { IsComplete: true }
    }
    if (interfaces.length === 0) {
        console.log('No Lambda network interfaces left')
        return { IsComplete: true }
    }
    const left = []
    for (const eni of interfaces) {
        if (eni.Status !== 'available') {
            console.log(`Waiting for ${eni.NetworkInterfaceId} (${eni.Status}, ${eni.Description})`)
            left.push(`${eni.NetworkInterfaceId} (${eni.Status})`)
            continue
        }
        try {
            await ec2.send(new DeleteNetworkInterfaceCommand({ NetworkInterfaceId: eni.NetworkInterfaceId }))
            console.log(`Deleted ${eni.NetworkInterfaceId} (${eni.Description})`)
        } catch (e) {
            // Lambda deleted it between the list and now
            if (e.name === 'InvalidNetworkInterfaceID.NotFound') continue
            console.log(`Could not delete ${eni.NetworkInterfaceId}: ${e.name}`)
            left.push(`${eni.NetworkInterfaceId} (${eni.Status}, ${e.name})`)
        }
    }
    const late = Date.now() - Number(data.started) > DEADLINE_MS
    // The next check confirms that the list is empty. Past the deadline, the
    // interfaces just deleted are taken as gone
    if (left.length === 0) return { IsComplete: late }
    if (late) {
        // Failing keeps this resource in the stack, so deleting the stack again sweeps
        // again. Completing would leave CloudFormation retrying only the security
        // group, with nothing left to remove these interfaces from it.
        // CloudFormation refuses a response over 4 KB, hence the short list
        const listed = left.slice(0, MAX_LISTED).join(', ') + (left.length > MAX_LISTED ? ` and ${left.length - MAX_LISTED} more` : '')
        throw new Error(`${left.length} Lambda network interface${left.length === 1 ? ' is' : 's are'} still in ` +
            `${SECURITY_GROUP_ID} after ${Math.round(DEADLINE_MS / 60000)} minutes: ${listed}. ` +
            'Delete the stack again to keep waiting for them')
    }
    return { IsComplete: false }
}
