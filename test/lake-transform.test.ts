/**
 * The Firehose transformation that prepares broker entities for the data lake.
 *
 * Firehose reads one result per record: 'Ok' is delivered under the partition
 * keys, 'ProcessingFailed' is kept under the stream's error prefix, and
 * 'Dropped' is discarded without a trace. A record the function cannot read
 * must therefore come back as 'ProcessingFailed', never 'Dropped'.
 */

// The handler resolves the shared layer from its Lambda mount path; the layer
// has no dependencies, so the real module is used
jest.mock(
  '/opt/nodejs/utils.js',
  () => jest.requireActual('../lib/layers/nodejs/utils.js'),
  { virtual: true }
)

const handler = () => require('../lib/stacks/garnet-lake/stream/lambda/transform/index').handler

const encode = (text: string) => Buffer.from(text, 'utf8').toString('base64')
const record = (recordId: string, text: string) => ({ recordId, data: encode(text) })

const room = {
  id: 'urn:ngsi-ld:Room:1',
  type: 'Room',
  temperature: { type: 'Property', value: 21.5, observedAt: '2026-11-30T13:24:14.300Z' }
}

describe('data lake transform', () => {
  beforeEach(() => {
    jest.resetModules()
    jest.spyOn(console, 'log').mockImplementation(() => undefined)
  })

  afterEach(() => jest.restoreAllMocks())

  it('delivers an entity under its type and observation hour', async () => {
    const { records } = await handler()({ records: [record('r1', JSON.stringify(room))] }, {})

    expect(records).toHaveLength(1)
    expect(records[0].result).toBe('Ok')
    expect(records[0].metadata.partitionKeys).toEqual({ type: 'Room', dt: '2026-11-30-13' })
  })

  it('keeps an entity without a type under the error prefix', async () => {
    const data = JSON.stringify({ id: 'urn:ngsi-ld:Room:2', temperature: { value: 20 } })
    const { records } = await handler()({ records: [record('r2', data)] }, {})

    expect(records).toEqual([{ recordId: 'r2', result: 'ProcessingFailed', data: encode(data) }])
  })

  it('keeps a record that is not JSON under the error prefix', async () => {
    const { records } = await handler()({ records: [record('r3', 'not json')] }, {})

    expect(records).toEqual([{ recordId: 'r3', result: 'ProcessingFailed', data: encode('not json') }])
  })

  it('never drops a record and answers every record of a mixed batch', async () => {
    const event = {
      records: [
        record('a', JSON.stringify(room)),
        record('b', '{'),
        record('c', JSON.stringify({ id: 'urn:ngsi-ld:Room:3' })),
        record('d', JSON.stringify({ ...room, id: 'urn:ngsi-ld:Room:4' }))
      ]
    }

    const { records } = await handler()(event, {})

    expect(records.map((r: any) => [r.recordId, r.result])).toEqual([
      ['a', 'Ok'],
      ['b', 'ProcessingFailed'],
      ['c', 'ProcessingFailed'],
      ['d', 'Ok']
    ])
  })
})
