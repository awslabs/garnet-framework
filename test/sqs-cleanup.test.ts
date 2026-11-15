/**
 * The custom resource that deletes the Scorpio broker's SQS queues when the
 * stack is destroyed. Scorpio creates those queues itself, some under names it
 * derives at runtime, so CloudFormation does not know about them. Leftovers are
 * picked up again by the next deployment, stale messages included.
 */

const url = (name: string) => `https://sqs.us-east-1.amazonaws.com/111111111111/${name}`
let queues: Set<string>
let failing: Set<string>

const command = (op: string) => class { op = op; constructor(public input: any) {} }

jest.mock('@aws-sdk/client-sqs', () => ({
  DeleteQueueCommand: command('DeleteQueue'),
  ListQueuesCommand: command('ListQueues'),
  SQSClient: class {
    async send({ op, input }: any) {
      if (op === 'ListQueues') {
        return { QueueUrls: [...queues].filter(q => q.split('/').pop()!.startsWith(input.QueueNamePrefix)) }
      }
      if (failing.has(input.QueueUrl)) throw Object.assign(new Error('denied'), { name: 'AccessDenied' })
      if (!queues.delete(input.QueueUrl)) throw Object.assign(new Error('gone'), { name: 'QueueDoesNotExist' })
      return {}
    }
  }
}), { virtual: true })

const run = (RequestType: string) => {
  jest.resetModules()
  return require('../lib/stacks/garnet-common/utils/lambda/scorpioSqs/index').handler({ RequestType })
}

describe('Scorpio SQS cleanup on stack deletion', () => {
  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined)
    process.env.QUEUE_PREFIX = 'garnet-scorpiobroker-'
    process.env.SQS_QUEUES = JSON.stringify([url('garnet-scorpiobroker-concentrated-entity'), url('garnet-scorpiobroker-private-notification')])
    queues = new Set([
      url('garnet-scorpiobroker-concentrated-entity-aio-runner'),
      url('garnet-scorpiobroker-concentrated-registry-aio-runner'),
      url('garnet-scorpiobroker-private-notification'),
      url('someone-elses-queue')
    ])
    failing = new Set()
  })

  afterEach(() => jest.restoreAllMocks())

  test('deletes every Garnet broker queue even when a configured one is already gone', async () => {
    await expect(run('Delete')).resolves.toBe(true)
    expect([...queues]).toEqual([url('someone-elses-queue')])
  })

  test('keeps going past a queue it cannot delete, and never fails the deletion', async () => {
    failing.add(url('garnet-scorpiobroker-concentrated-entity-aio-runner'))
    await expect(run('Delete')).resolves.toBe(true)
    expect([...queues].sort()).toEqual([url('garnet-scorpiobroker-concentrated-entity-aio-runner'), url('someone-elses-queue')])
  })

  test('does nothing on create or update', async () => {
    await run('Create')
    await run('Update')
    expect(queues.size).toBe(4)
  })
})

// A module, so its top-level names do not collide with other test files
export {}
