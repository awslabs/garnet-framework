const { EC2Client, DescribeNetworkInterfacesCommand, DeleteNetworkInterfaceCommand } = require("@aws-sdk/client-ec2")
const { CloudFormationClient, DescribeStacksCommand } = require("@aws-sdk/client-cloudformation")
const ec2 = new EC2Client({})
const cfn = new CloudFormationClient({})
const SECURITY_GROUP_ID = process.env.SECURITY_GROUP_ID
// How long to wait for Lambda to release its interfaces, before the provider's
// 50 minute timeout
const DEADLINE_MS = Number(process.env.DEADLINE_MS || 40 * 60 * 1000)
const MAX_LISTED = 10
// What one check may spend deleting. The functions time out after 1 minute
// (eni-sweep.ts), and the provider reports a timeout as a failure at once: the
// check stops in time and leaves the rest to the next one
const BATCH_MS = Number(process.env.BATCH_MS || 40 * 1000)
// Every EC2 call is cut off this long before the function times out, which
// BATCH_MS alone cannot ensure: it is read before a deletion starts, not while
// one runs, and the AWS SDK sets no time limit of its own. A call cut off is an
// error, and the check answers IsComplete false
const CUTOFF_MS = Number(process.env.CUTOFF_MS || 10 * 1000)
// A check cut off says nothing about the interfaces, so past DEADLINE_MS the
// next one still tries again, for this much longer. Checks cut off every time
// would otherwise run into the provider's timeout, which fails the deletion
// without saying why
const CUTOFF_GRACE_MS = Number(process.env.CUTOFF_GRACE_MS || 5 * 60 * 1000)

/**
 * Options for every EC2 call of one check: a signal that ends a call still
 * running at the cut-off. Without a Lambda context nothing is cut off.
 */
const untilCutoff = (context) => {
    if (!context || typeof context.getRemainingTimeInMillis !== 'function') return {}
    const left = context.getRemainingTimeInMillis()
    return { abortSignal: AbortSignal.timeout(Math.max(left - CUTOFF_MS, Math.floor(left / 2))) }
}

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

const lambdaInterfaces = async (options) => {
    const found = []
    let NextToken
    do {
        const page = await ec2.send(new DescribeNetworkInterfacesCommand({
            Filters: [{ Name: 'group-id', Values: [SECURITY_GROUP_ID] }], NextToken
        }), options)
        found.push(...(page.NetworkInterfaces || []).filter(n => (n.Description || '').startsWith('AWS Lambda VPC ENI')))
        NextToken = page.NextToken
    } while (NextToken)
    return found
}

exports.isComplete = async (event, context) => {
    const began = Date.now()
    const data = event.Data || {}
    if (event.RequestType !== 'Delete' || data.sweep !== 'true') return { IsComplete: true }
    const minutes = () => Math.round((Date.now() - Number(data.started)) / 60000)
    const late = (grace = 0) => Date.now() - Number(data.started) > DEADLINE_MS + grace
    // Whether the next check tries again after a call failed: always before the
    // deadline, and past it only for a call cut off, until the grace is over
    const retried = (e) => !late() || (e.name === 'AbortError' && !late(CUTOFF_GRACE_MS))
    const options = untilCutoff(context)
    let interfaces
    try {
        interfaces = await lambdaInterfaces(options)
    } catch (e) {
        // Without the list nothing is known. Completing could leave interfaces in the
        // group, and nothing to sweep them when the stack is deleted again: try again
        // on the next check and, past the deadline, fail as for interfaces that stay.
        // A listing cut off says nothing about EC2: the next check, with its own time, lists again
        console.log(`Could not list the network interfaces: ${e.name} ${e.message}`)
        if (retried(e)) return { IsComplete: false }
        throw new Error(`Could not list the Lambda network interfaces in ${SECURITY_GROUP_ID} for ` +
            `${minutes()} minutes (${e.name}: ${String(e.message).slice(0, 200)}). ` +
            'Delete the stack again to sweep again')
    }
    if (interfaces.length === 0) {
        console.log('No Lambda network interfaces left')
        return { IsComplete: true }
    }
    const left = []
    for (const [i, eni] of interfaces.entries()) {
        if (eni.Status !== 'available') {
            console.log(`Waiting for ${eni.NetworkInterfaceId} (${eni.Status}, ${eni.Description})`)
            left.push(`${eni.NetworkInterfaceId} (${eni.Status})`)
            continue
        }
        if (Date.now() - began > BATCH_MS) {
            console.log('Out of time for this check, the next one carries on')
            return { IsComplete: false }
        }
        try {
            await ec2.send(new DeleteNetworkInterfaceCommand({ NetworkInterfaceId: eni.NetworkInterfaceId }), options)
            console.log(`Deleted ${eni.NetworkInterfaceId} (${eni.Description})`)
        } catch (e) {
            // Lambda deleted it between the list and now
            if (e.name === 'InvalidNetworkInterfaceID.NotFound') continue
            // Once the signal has fired, every call left in this check fails at once
            // the same way: none of the interfaces after this one is tried
            if (e.name === 'AbortError') {
                if (retried(e)) {
                    console.log(`Out of time for this check while deleting ${eni.NetworkInterfaceId}, the next one carries on`)
                    return { IsComplete: false }
                }
                left.push(`${eni.NetworkInterfaceId} (${eni.Status}, ${e.name})`,
                    ...interfaces.slice(i + 1).map(n => `${n.NetworkInterfaceId} (${n.Status})`))
                break
            }
            console.log(`Could not delete ${eni.NetworkInterfaceId}: ${e.name}`)
            left.push(`${eni.NetworkInterfaceId} (${eni.Status}, ${e.name})`)
        }
    }
    // The next check confirms that the list is empty. Past the deadline, the
    // interfaces just deleted are taken as gone
    if (left.length === 0) return { IsComplete: late() }
    if (late()) {
        // Failing keeps this resource in the stack, so deleting the stack again sweeps
        // again. Completing would leave CloudFormation retrying only the security
        // group, with nothing left to remove these interfaces from it.
        // CloudFormation refuses a response over 4 KB, hence the short list
        const listed = left.slice(0, MAX_LISTED).join(', ') + (left.length > MAX_LISTED ? ` and ${left.length - MAX_LISTED} more` : '')
        throw new Error(`${left.length} Lambda network interface${left.length === 1 ? ' is' : 's are'} still in ` +
            `${SECURITY_GROUP_ID} after ${minutes()} minutes: ${listed}. ` +
            'Delete the stack again to keep waiting for them')
    }
    return { IsComplete: false }
}
