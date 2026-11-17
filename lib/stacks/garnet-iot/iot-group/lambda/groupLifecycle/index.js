const dns_broker = `http://${process.env.DNS_CONTEXT_BROKER}/ngsi-ld/v1`
const AWSIOTTHINGGROUPTYPE = process.env.AWSIOTTHINGGROUPTYPE 
const axios = require('axios')
const {log_error, normalize} = require('/opt/nodejs/utils.js')

const headers = {
    'Content-Type': 'application/json'
}

exports.handler = async (event, context) => {
    try {
     
        
        // Extract group information from the event
        const {operation, thingGroupName, timestamp, thingGroupId, versionNumber, parentGroupName, description, rootToParentThingGroups, attributes, eventId } = event

        if(['CREATED', 'UPDATED'].includes(operation)){
            let group = {
                id: `urn:ngsi-ld:${AWSIOTTHINGGROUPTYPE}:${thingGroupName}`,
                type: `${AWSIOTTHINGGROUPTYPE}`, 
                thingGroupName: {
                    value: thingGroupName
                }, 
                thingGroupId: {
                    value: thingGroupId
                }, 
                versionNumber: {
                    value: versionNumber
                },
                eventType: {
                    type: "Property", 
                    value: operation, 
                    eventId: eventId, 
                    observedAt: (new Date(timestamp)).toISOString()
                }
            }

            // AWS IoT sends description: null for a group created without one, and the
            // broker rejects the whole entity when a property value is null
            if (description !== undefined && description !== null) {
                group.description = { value: description }
            }

            if(parentGroupName){
                group.inParentGroup = {
                    object: `urn:ngsi-ld:${AWSIOTTHINGGROUPTYPE}:${parentGroupName}`,
                    objectType: `${AWSIOTTHINGGROUPTYPE}`
                }

                group.scope = '/' + parentGroupName + `/` + thingGroupName
            }

            if(rootToParentThingGroups && rootToParentThingGroups.length > 0 ){
                group.inGroupHierarchy = { 
                    objectList: rootToParentThingGroups.map(tg => `urn:ngsi-ld:${AWSIOTTHINGGROUPTYPE}:${tg.groupArn.split('/').pop()}`),
                    objectType: AWSIOTTHINGGROUPTYPE
                }

                group.scope = '/' + rootToParentThingGroups.map(tg => tg.groupArn.split('/').pop()).join('/') + `/` + thingGroupName
            }

            if (attributes && typeof attributes === 'object') {
                Object.keys(attributes).forEach(key => {
                  if (attributes[key] !== undefined && attributes[key] !== null) {
                    group[key] = {
                      type: 'Property',
                      value: attributes[key]
                    }
                  }
                })
            }

            try {
                
            const res = await axios.post(`${dns_broker}/entityOperations/upsert?options=update`, [group], {headers: headers}) 
            // 207: the broker rejected the entity, and says why. axios takes 207 for a success
            if (res.status === 207) log_error(event, context, 'The broker rejected the thing group', res.data)

            } catch(e){
                console.log(e)
            }


        }

        if(['DELETED'].includes(operation)){
            let {data: res} = await axios.delete(`${dns_broker}/entities/urn:ngsi-ld:${AWSIOTTHINGGROUPTYPE}:${thingGroupName}`) 
            console.log(res)
        }
    

    } catch (e) {
        log_error(event, context, e.message, e)
    }
}
