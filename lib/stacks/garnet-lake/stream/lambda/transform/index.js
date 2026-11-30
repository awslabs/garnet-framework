const {get_type, get_dt, log_error, recursive_concise, transform, compactKeys} = require('/opt/nodejs/utils.js')


exports.handler = async (event, context) => {
    let output = []

    event.records.forEach(record => {
        try {
            let payload = JSON.parse(Buffer.from(record.data, 'base64').toString('utf8'))
           
            
            if(!payload.type) {
                // ProcessingFailed (not Dropped) makes Firehose keep the record under the error prefix
                console.log(`Type must be present - Record ${record.recordId} sent to the error prefix`)
                console.log(record)
                output.push({
                    recordId: record.recordId,
                    result: 'ProcessingFailed',
                    data: record.data
                })

            } else {
                output.push({
                    recordId: record.recordId, 
                    result: 'Ok', 
                    data: Buffer.from(JSON.stringify(transform(compactKeys(payload))), 'utf-8').toString('base64'),
                    metadata: {"partitionKeys": {"type": get_type(payload), "dt": get_dt(payload)}}
                })
            }
        } catch (e) {
            console.log(e)
            output.push({
                recordId: record.recordId,
                result: 'ProcessingFailed',
                data: record.data
            })
        }  
    })

    return { records: output }
}
