const { EC2Client, DescribeNetworkInterfacesCommand, DeleteNetworkInterfaceCommand } = require("@aws-sdk/client-ec2")
const { CloudFormationClient, DescribeStacksCommand } = require("@aws-sdk/client-cloudformation")
const ec2 = new EC2Client({})
const cfn = new CloudFormationClient({})
const SECURITY_GROUP_ID = process.env.SECURITY_GROUP_ID
// Give up before the provider times out, and let the deletion carry on
const DEADLINE_MS = Number(process.env.DEADLINE_MS || 40 * 60 * 1000)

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
    try {
        const interfaces = await lambdaInterfaces()
        if (interfaces.length === 0) {
            console.log('No Lambda network interfaces left')
            return { IsComplete: true }
        }
        for (const eni of interfaces) {
            if (eni.Status !== 'available') {
                console.log(`Waiting for ${eni.NetworkInterfaceId} (${eni.Status}, ${eni.Description})`)
                continue
            }
            try {
                await ec2.send(new DeleteNetworkInterfaceCommand({ NetworkInterfaceId: eni.NetworkInterfaceId }))
                console.log(`Deleted ${eni.NetworkInterfaceId} (${eni.Description})`)
            } catch (e) {
                console.log(`Could not delete ${eni.NetworkInterfaceId}: ${e.name}`)
            }
        }
        if (Date.now() - Number(data.started) > DEADLINE_MS) {
            console.log(`Giving up with ${interfaces.length} interfaces left`)
            return { IsComplete: true }
        }
        return { IsComplete: false }
    } catch (e) {
        console.log(`Sweep failed: ${e.name} ${e.message}`)
        return { IsComplete: true }
    }
}
