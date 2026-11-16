/**
 * The custom resource that detaches Garnet's functions from the VPC when the
 * stack is deleted, and the deploy/destroy watchdog.
 */

let stack_status: string
let functions: { FunctionName: string, FunctionArn: string, VpcConfig?: any, tag?: string }[]
let updated: string[]

const command = (op: string) => class { op = op; constructor(public input: any) {} }

jest.mock('@aws-sdk/client-cloudformation', () => ({
  DescribeStacksCommand: command('DescribeStacks'),
  CloudFormationClient: class { async send() { return { Stacks: [{ StackStatus: stack_status }] } } }
}), { virtual: true })

jest.mock('@aws-sdk/client-lambda', () => ({
  ...Object.fromEntries(['ListFunctions', 'ListTags', 'UpdateFunctionConfiguration', 'GetFunctionConfiguration'].map(op => [`${op}Command`, command(op)])),
  LambdaClient: class {
    async send({ op, input }: any) {
      if (op === 'ListFunctions') return { Functions: functions }
      if (op === 'ListTags') {
        const fn = functions.find(f => f.FunctionArn === input.Resource)!
        if (fn.tag === 'denied') throw Object.assign(new Error('denied'), { name: 'AccessDeniedException' })
        return { Tags: fn.tag ? { 'aws:cloudformation:stack-name': fn.tag } : {} }
      }
      if (op === 'UpdateFunctionConfiguration') { updated.push(input.FunctionName); return {} }
      return { LastUpdateStatus: 'Successful' }
    }
  }
}), { virtual: true })

const fn = (name: string, vpc: string | undefined, tag?: string) => ({
  FunctionName: name, FunctionArn: `arn:aws:lambda:us-east-1:111111111111:function:${name}`, tag,
  VpcConfig: vpc ? { VpcId: vpc, SubnetIds: ['subnet-1'], SecurityGroupIds: ['sg-1'] } : { VpcId: '', SubnetIds: [] }
})

const run = (RequestType: string) => {
  jest.resetModules()
  return require('../lib/destroy/lambda/vpcRelease/index').handler({ RequestType, StackId: 'arn:stack/Garnet' })
}

describe('VPC release on stack deletion', () => {
  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined)
    Object.assign(process.env, { VPC_ID: 'vpc-garnet', STACK_NAME: 'Garnet' })
    stack_status = 'DELETE_IN_PROGRESS'
    updated = []
    functions = [
      fn('garnet-api-version-lambda', 'vpc-garnet', 'Garnet-GarnetApi-1F8BKW5KFB6OG'),
      fn('garnet-ingestion-update-broker-lambda', 'vpc-garnet', 'Garnet-GarnetIngestion-10PDP36C6V9KZ'),
      fn('customer-function-in-garnet-vpc', 'vpc-garnet', 'CustomerStack'),
      fn('customer-function-unreadable', 'vpc-garnet', 'denied'),
      fn('garnet-other-vpc', 'vpc-other', 'Garnet-GarnetApi-1F8BKW5KFB6OG'),
      fn('garnet-not-in-vpc', undefined, 'Garnet-GarnetApi-1F8BKW5KFB6OG')
    ]
  })
  afterEach(() => jest.restoreAllMocks())

  test('detaches only Garnet functions in the Garnet VPC', async () => {
    await run('Delete')
    expect(updated.sort()).toEqual(['garnet-api-version-lambda', 'garnet-ingestion-update-broker-lambda'])
  })

  test.each(['UPDATE_IN_PROGRESS', 'UPDATE_ROLLBACK_IN_PROGRESS', 'ROLLBACK_IN_PROGRESS'])(
    'leaves every function attached when the stack is %s', async (status) => {
      stack_status = status
      await run('Delete')
      expect(updated).toEqual([])
    })

  test('does nothing on create or update', async () => {
    await run('Create')
    await run('Update')
    expect(updated).toEqual([])
  })
})

describe('deploy and destroy watchdog', () => {
  const { outcome } = require('../scripts/garnet-cdk')
  const started = Date.parse('2026-11-16T10:00:00Z')
  const stack = (StackStatus: string, LastUpdatedTime = '2026-11-16T10:05:00Z') => ({ StackStatus, LastUpdatedTime, CreationTime: '2026-11-01T00:00:00Z' })

  test.each([
    ['deploy', stack('UPDATE_COMPLETE'), { ok: true, status: 'UPDATE_COMPLETE' }],
    ['deploy', stack('UPDATE_ROLLBACK_COMPLETE'), { ok: false, status: 'UPDATE_ROLLBACK_COMPLETE' }],
    ['deploy', stack('UPDATE_IN_PROGRESS'), undefined],
    ['deploy', stack('UPDATE_ROLLBACK_IN_PROGRESS'), undefined],
    // A final state from an earlier run must not end this one
    ['deploy', stack('UPDATE_COMPLETE', '2026-11-16T09:00:00Z'), undefined],
    ['deploy', null, undefined],
    ['destroy', null, { ok: true, status: 'deleted' }],
    ['destroy', stack('DELETE_IN_PROGRESS'), undefined],
    ['destroy', stack('DELETE_FAILED'), { ok: false, status: 'DELETE_FAILED' }],
    ['destroy', stack('UPDATE_COMPLETE'), undefined]
  ])('%s with the stack %p ends as %p', (command, state, expected) => {
    expect(outcome(command, state, started)).toEqual(expected)
  })
})

export {}
