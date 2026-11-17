/**
 * The AWS IoT registry and presence functions (lib/stacks/garnet-iot), with the
 * event shapes AWS IoT sends and the answer the broker gives when it rejects an
 * entity (HTTP 207, measured on a live Scorpio broker).
 */

const log_error = jest.fn()
jest.mock('/opt/nodejs/utils.js', () => ({
  log_error: (...a: any[]) => log_error(...a),
  normalize: (entity: any) => entity
}), { virtual: true })

// axios ships in the Lambda layer, not in the root project
const post = jest.fn()
const del = jest.fn()
jest.mock('axios', () => ({ post: (...a: any[]) => post(...a), delete: (...a: any[]) => del(...a) }), { virtual: true })

process.env.DNS_CONTEXT_BROKER = 'broker.internal'
process.env.AWSIOTTHINGGROUPTYPE = 'AwsIotThingGroup'
process.env.AWSIOTTHINGTYPE = 'AwsIotThing'

const group_lifecycle = () => require('../lib/stacks/garnet-iot/iot-group/lambda/groupLifecycle/index').handler
const thing_lifecycle = () => require('../lib/stacks/garnet-iot/iot-thing/lambda/thingLifecycle/index').handler
const presence = () => require('../lib/stacks/garnet-iot/iot-thing/lambda/presence/index').handler

const rejected = (entityId: string) => ({
  status: 207,
  data: { errors: [{ entityId, error: { type: 'https://uri.etsi.org/ngsi-ld/errors/BadRequestData', detail: 'null values are not allowed in NGSI-LD', status: 400 } }] }
})

// A THING_GROUP_EVENT for `aws iot create-thing-group --thing-group-name lt-group`
const group_created = (description: string | null) => ({
  eventType: 'THING_GROUP_EVENT', eventId: 'e1', timestamp: 1794844686000, operation: 'CREATED',
  accountId: '111111111111', thingGroupId: 'g-1', thingGroupName: 'lt-group', versionNumber: 1,
  parentGroupName: null, parentGroupId: null, description, rootToParentThingGroups: [], attributes: {}, dynamicGroupMappingId: null
})

beforeEach(() => {
  jest.resetModules()
  post.mockReset().mockResolvedValue({ status: 201, data: ['created'] })
  del.mockReset().mockResolvedValue({ status: 204, data: '' })
  log_error.mockReset()
  jest.spyOn(console, 'log').mockImplementation(() => undefined)
})
afterEach(() => jest.restoreAllMocks())

describe('thing group lifecycle', () => {
  test('a group created without a description is upserted without one', async () => {
    await group_lifecycle()(group_created(null), {})

    expect(post).toHaveBeenCalledTimes(1)
    const [url, [entity]] = post.mock.calls[0]
    expect(url).toBe('http://broker.internal/ngsi-ld/v1/entityOperations/upsert?options=update')
    expect(entity.id).toBe('urn:ngsi-ld:AwsIotThingGroup:lt-group')
    expect(entity).not.toHaveProperty('description')
    // Every property sent has a value: the broker rejects the entity for one null
    for (const [key, value] of Object.entries(entity)) {
      if (['id', 'type'].includes(key)) continue
      expect((value as any).value ?? (value as any).object ?? (value as any).objectList).not.toBeNull()
    }
  })

  test('a group with a description keeps it', async () => {
    await group_lifecycle()(group_created('Building 2 sensors'), {})

    const [, [entity]] = post.mock.calls[0]
    expect(entity.description).toEqual({ value: 'Building 2 sensors' })
  })

  test('a rejection by the broker is logged as an error with its reason', async () => {
    post.mockResolvedValue(rejected('urn:ngsi-ld:AwsIotThingGroup:lt-group'))

    await group_lifecycle()(group_created('x'), {})

    expect(log_error).toHaveBeenCalledWith(expect.anything(), expect.anything(), 'The broker rejected the thing group',
      expect.objectContaining({ errors: [expect.objectContaining({ entityId: 'urn:ngsi-ld:AwsIotThingGroup:lt-group' })] }))
  })

  test('a deleted group deletes its entity', async () => {
    await group_lifecycle()({ ...group_created(null), operation: 'DELETED' }, {})

    expect(del).toHaveBeenCalledWith('http://broker.internal/ngsi-ld/v1/entities/urn:ngsi-ld:AwsIotThingGroup:lt-group')
  })
})

describe('thing lifecycle', () => {
  const thing_created = { eventType: 'THING_EVENT', eventId: 'e2', timestamp: 1794844686000, operation: 'CREATED', thingId: 't-1', thingName: 'lt-thing', versionNumber: 1, attributes: { site: 'livetest', empty: null } }

  test('a thing is upserted with its non-null attributes', async () => {
    await thing_lifecycle()(thing_created, {})

    const [, [entity]] = post.mock.calls[0]
    expect(entity.site).toEqual({ type: 'Property', value: 'livetest' })
    expect(entity).not.toHaveProperty('empty')
    expect(log_error).not.toHaveBeenCalled()
  })

  test('a rejection by the broker is logged as an error', async () => {
    post.mockResolvedValue(rejected('urn:ngsi-ld:AwsIotThing:lt-thing'))

    await thing_lifecycle()(thing_created, {})

    expect(log_error).toHaveBeenCalledWith(expect.anything(), expect.anything(), 'The broker rejected the thing', expect.anything())
  })

  test('a deleted thing deletes its entity', async () => {
    await thing_lifecycle()({ ...thing_created, operation: 'DELETED' }, {})

    expect(del).toHaveBeenCalledWith('http://broker.internal/ngsi-ld/v1/entities/urn:ngsi-ld:AwsIotThing:lt-thing')
  })
})

describe('presence', () => {
  const event = (clientId: string, eventType = 'connected') => ({
    messageId: clientId,
    body: JSON.stringify({ clientId, timestamp: 1794844686000, eventType, sessionIdentifier: 's', principalIdentifier: 'p', versionNumber: 1 })
  })

  // A console session (an MQTT test client in the AWS console) used to end the
  // whole batch, so the devices after it in the same batch kept a stale status
  test('a console client in a batch is skipped and every device after it is updated', async () => {
    await presence()({ Records: [event('device-a'), event('iotconsole-1794844686-0'), event('device-b'), event('device-c', 'disconnected')] }, {})

    const urls = post.mock.calls.map(c => c[0])
    expect(urls).toEqual([
      'http://broker.internal/ngsi-ld/v1/entities/urn:ngsi-ld:AwsIotThing:device-a/attrs',
      'http://broker.internal/ngsi-ld/v1/entities/urn:ngsi-ld:AwsIotThing:device-b/attrs',
      'http://broker.internal/ngsi-ld/v1/entities/urn:ngsi-ld:AwsIotThing:device-c/attrs'
    ])
    expect(post.mock.calls[2][1].connectivityStatus.value).toBe('DISCONNECTED')
  })
})

export {}
