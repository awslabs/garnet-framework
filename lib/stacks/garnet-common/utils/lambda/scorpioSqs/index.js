const { SQSClient, DeleteQueueCommand, ListQueuesCommand } = require("@aws-sdk/client-sqs")
const sqs = new SQSClient({})
const SQS_QUEUES = JSON.parse(process.env.SQS_QUEUES)
const QUEUE_PREFIX = process.env.QUEUE_PREFIX

// Scorpio creates its queues at runtime and derives some names itself (for
// example `<topic>-aio-runner`), so the configured list is not complete. List
// everything under the Garnet prefix as well.
const listQueues = async () => {
    const urls = []
    let NextToken
    do {
        const page = await sqs.send(new ListQueuesCommand({ QueueNamePrefix: QUEUE_PREFIX, NextToken, MaxResults: 1000 }))
        urls.push(...(page.QueueUrls || []))
        NextToken = page.NextToken
    } while (NextToken)
    return urls
}

exports.handler = async (event) => {
    console.log(event)
    let request_type = event['RequestType'].toLowerCase()
    if (request_type=='delete') {
        let listed = []
        try {
            listed = await listQueues()
        } catch (e) {
            console.log(`Could not list queues with prefix ${QUEUE_PREFIX}: ${e.name} ${e.message}`)
        }
        const queues = [...new Set([...Object.values(SQS_QUEUES), ...listed])]

        // One queue at a time, so a queue that is already gone does not stop the
        // others from being deleted. Never fail the stack deletion over cleanup.
        for (const queue of queues) {
            try {
                await sqs.send(new DeleteQueueCommand({ QueueUrl: queue }))
                console.log(`Deleted ${queue}`)
            } catch (e) {
                console.log(`${e.name === 'AWS.SimpleQueueService.NonExistentQueue' || e.name === 'QueueDoesNotExist' ? 'Already gone' : 'Could not delete'}: ${queue} ${e.name}`)
            }
        }
        return true
    }
}
