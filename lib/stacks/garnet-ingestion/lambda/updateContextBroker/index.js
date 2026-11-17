const dns_broker = `http://${process.env.DNS_CONTEXT_BROKER}/ngsi-ld/v1`
const axios = require('axios')
const {log_error, normalize} = require('/opt/nodejs/utils.js')

const client = axios.create({
    timeout: 20000,
    // Keep sockets warm across invocations instead of a new TCP handshake per upsert
    httpAgent: new (require('http').Agent)({ keepAlive: true, maxSockets: 50 })
})

exports.handler = async (event, context) => {

    // Messages whose entity the broker refused. Reported back to SQS so they are
    // retried or dead-lettered instead of being silently dropped.
    const failures = []

    const with_context = []
    const without_context = []

    for (const msg of event.Records){
        try {
            let payload = JSON.parse(msg.body)
            if(!payload.id || !payload.type){
                throw new Error('Invalid entity: id or type is missing')
            }
            payload = normalize(payload)

            if(payload["@context"]){
                with_context.push({ id: msg.messageId, payload })
            } else {
                without_context.push({ id: msg.messageId, payload })
            }
        } catch (e) {
            // Malformed entity: it will never succeed. Reported as failed, it is received
            // again after the visibility timeout, and SQS moves it to the DLQ on the
            // maxReceiveCount-th receive (garnet-ingestion-stack.ts)
            log_error(msg, context, e.message, e)
            failures.push({ itemIdentifier: msg.messageId })
        }
    }

    const upsert = async (batch, contentType) => {
        if(batch.length == 0) return
        let res
        try {
            res = await client.post(
                `${dns_broker}/entityOperations/upsert?options=update`,
                batch.map(b => b.payload),
                {headers: {'Content-Type': contentType}}
            )
        } catch (e) {
            log_error(event, context, e.message, e)
            // The broker was unreachable or errored: retry the whole sub-batch
            batch.forEach(b => failures.push({ itemIdentifier: b.id }))
            return
        }
        // The broker answers 207 Multi-Status when it rejects entities of the batch,
        // all of them included, and lists them in errors. axios takes 207 for a success
        const rejected = res.status === 207 ? (res.data && res.data.errors) || [] : []
        if (rejected.length == 0) return
        log_error(event, context, `The broker rejected ${rejected.length} of ${batch.length} entities`, rejected)
        const ids = new Set(rejected.map(r => r.entityId))
        const traced = batch.filter(b => ids.has(b.payload.id))
        // An error that names no entity of the batch cannot be traced to its message:
        // retry the whole sub-batch, the entities already written are upserted again
        const retry = traced.length && rejected.every(r => batch.some(b => b.payload.id === r.entityId)) ? traced : batch
        retry.forEach(b => failures.push({ itemIdentifier: b.id }))
    }

    await Promise.all([
        upsert(with_context, 'application/ld+json'),
        upsert(without_context, 'application/json')
    ])

    return { batchItemFailures: failures }
}
