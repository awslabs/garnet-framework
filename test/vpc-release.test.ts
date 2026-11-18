/**
 * The custom resource that detaches Garnet's functions from the VPC when the
 * stack is deleted, and the deploy/destroy watchdog.
 */
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

let stack_status: string
let functions: { FunctionName: string, FunctionArn: string, VpcConfig?: any, tag?: string }[]
let updated: string[]
// How many Lambda interfaces each successive look at the group finds
let held: number[]
let looks: number
// ListFunctions pages, when a test needs more than one
let pages: any[][] | undefined
// Tag lookups running at the same time, and the most seen
let in_flight = 0
let most_in_flight = 0

const command = (op: string) => class { op = op; constructor(public input: any) {} }

jest.mock('@aws-sdk/client-cloudformation', () => ({
  DescribeStacksCommand: command('DescribeStacks'),
  DescribeStackEventsCommand: command('DescribeStackEvents'),
  CloudFormationClient: class { async send() { return { Stacks: [{ StackStatus: stack_status }] } } }
}))

jest.mock('@aws-sdk/client-lambda', () => ({
  ...Object.fromEntries(['ListFunctions', 'ListTags', 'UpdateFunctionConfiguration', 'GetFunctionConfiguration'].map(op => [`${op}Command`, command(op)])),
  LambdaClient: class {
    async send({ op, input }: any) {
      if (op === 'ListFunctions') {
        if (!pages) return { Functions: functions }
        const i = input.Marker ? Number(input.Marker) : 0
        return { Functions: pages[i], NextMarker: i + 1 < pages.length ? String(i + 1) : undefined }
      }
      if (op === 'ListTags') {
        in_flight++
        most_in_flight = Math.max(most_in_flight, in_flight)
        await new Promise(r => setImmediate(r))
        in_flight--
        const fn = (pages ? pages.flat() : functions).find(f => f.FunctionArn === input.Resource)!
        if (fn.tag === 'denied') throw Object.assign(new Error('denied'), { name: 'AccessDeniedException' })
        return { Tags: fn.tag ? { 'aws:cloudformation:stack-name': fn.tag } : {} }
      }
      if (op === 'UpdateFunctionConfiguration') { updated.push(input.FunctionName); return {} }
      return { LastUpdateStatus: 'Successful' }
    }
  }
}), { virtual: true })

jest.mock('@aws-sdk/client-ec2', () => ({
  DescribeNetworkInterfacesCommand: command('Describe'),
  EC2Client: class {
    async send() {
      const n = held[Math.min(looks++, held.length - 1)]
      return { NetworkInterfaces: Array.from({ length: n }, (_, i) => ({ NetworkInterfaceId: `eni-${i}`, Description: 'AWS Lambda VPC ENI-garnet-api-version-lambda' })) }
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
    Object.assign(process.env, { VPC_ID: 'vpc-garnet', STACK_NAME: 'Garnet', SECURITY_GROUP_ID: 'sg-lambda' })
    delete process.env.WAIT_MS
    stack_status = 'DELETE_IN_PROGRESS'
    updated = []
    held = [0]
    looks = 0
    pages = undefined
    most_in_flight = 0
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

  test('waits until Lambda has released the interfaces before the deletion moves on', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] })
    held = [3, 3, 1, 0]
    let done = false
    const running = run('Delete').then(() => { done = true })
    for (let i = 0; i < 10 && !done; i++) await jest.advanceTimersByTimeAsync(10000)
    await running
    jest.useRealTimers()
    expect(looks).toBe(4)
  })

  test('gives up waiting at its deadline, and the sweep deletes what is left', async () => {
    process.env.WAIT_MS = '0'
    held = [3]
    await expect(run('Delete')).resolves.toEqual({})
  })

  test('does nothing on create or update', async () => {
    await run('Create')
    await run('Update')
    expect(updated).toEqual([])
  })

  const garnet = (n: number, page: number) => Array.from({ length: n }, (_, i) => fn(`garnet-f${page}-${i}`, 'vpc-garnet', 'Garnet-GarnetIoT-130M7SUA2CO3G'))

  test('reads every page of functions, looking up a few tags at a time', async () => {
    pages = [[...garnet(12, 0), fn('customer-a', 'vpc-garnet', 'CustomerStack')], garnet(3, 1), [fn('elsewhere', 'vpc-other', 'X')]]
    await run('Delete')
    expect(updated).toHaveLength(15)
    expect(most_in_flight).toBeGreaterThan(1)
    expect(most_in_flight).toBeLessThanOrEqual(5)
  })

  // The listing is bounded too: past the deadline the Lambda timeout would fail the deletion
  test('stops listing at its deadline, and detaches what it found', async () => {
    process.env.WAIT_MS = '0'
    pages = [garnet(2, 0), garnet(2, 1)]
    await expect(run('Delete')).resolves.toEqual({})
    expect(updated.sort()).toEqual(['garnet-f0-0', 'garnet-f0-1'])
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
    // Not finding the stack is not proof it was deleted: it may be in another region
    ['destroy', null, undefined],
    ['destroy', stack('DELETE_COMPLETE'), { ok: true, status: 'DELETE_COMPLETE' }],
    ['destroy', stack('DELETE_IN_PROGRESS'), undefined],
    ['destroy', { ...stack('DELETE_FAILED'), DeletionTime: '2026-11-16T10:00:03Z' }, { ok: false, status: 'DELETE_FAILED' }],
    ['destroy', stack('UPDATE_COMPLETE'), undefined]
  ])('%s with the stack %p ends as %p', (command, state, expected) => {
    expect(outcome(command, state, started)).toEqual(expected)
  })

  // DeleteStack sets DeletionTime at every call. Until it moves, a failure is
  // the one an earlier deletion left, whatever the local clock says
  test('a failed deletion counts only once its deletion time moved', () => {
    const earlier = '2026-11-16T09:20:00Z'
    const failed = (DeletionTime: string) => ({ ...stack('DELETE_FAILED'), DeletionTime })
    expect(outcome('destroy', failed(earlier), started, new Date(earlier))).toBeUndefined()
    expect(outcome('destroy', failed('2026-11-16T10:00:03Z'), started, new Date(earlier))).toEqual({ ok: false, status: 'DELETE_FAILED' })
    // Deleted is deleted, whichever attempt got there
    expect(outcome('destroy', { ...stack('DELETE_COMPLETE'), DeletionTime: earlier }, started, new Date(earlier))).toEqual({ ok: true, status: 'DELETE_COMPLETE' })
  })

  test('explains a failed deletion down to the nested resource that failed', async () => {
    const { failures } = require('../scripts/garnet-cdk')
    const root = 'arn:stack/Garnet', api = 'arn:stack/Garnet-GarnetApi-1'
    const events: Record<string, any[]> = {
      Garnet: [
        { StackId: root, LogicalResourceId: 'GarnetApi', PhysicalResourceId: api, ResourceType: 'AWS::CloudFormation::Stack', ResourceStatus: 'DELETE_FAILED' },
        { StackId: root, LogicalResourceId: 'Garnet', PhysicalResourceId: root, ResourceType: 'AWS::CloudFormation::Stack', ResourceStatus: 'DELETE_FAILED' }
      ],
      [api]: [
        // Newest first: only the latest event of each resource counts
        { StackId: api, LogicalResourceId: 'ApiVpcLink', ResourceType: 'AWS::ApiGatewayV2::VpcLink', ResourceStatus: 'DELETE_FAILED', ResourceStatusReason: 'InternalFailure' },
        { StackId: api, LogicalResourceId: 'Logs', ResourceType: 'AWS::Logs::LogGroup', ResourceStatus: 'DELETE_COMPLETE' },
        { StackId: api, LogicalResourceId: 'Logs', ResourceType: 'AWS::Logs::LogGroup', ResourceStatus: 'DELETE_FAILED', ResourceStatusReason: 'earlier' }
      ]
    }
    const cfn = { send: async ({ input }: any) => ({ StackEvents: events[input.StackName] }) }
    await expect(failures(cfn)).resolves.toEqual(['ApiVpcLink (AWS::ApiGatewayV2::VpcLink): InternalFailure'])
  })
})

describe('watchdog with a CLI that hangs', () => {
  // A CLI that prints, then never answers again and ignores SIGTERM, as a CLI
  // stuck on a request does not always die on SIGTERM either
  const pid_file = `${require('os').tmpdir()}/garnet-cdk-hung-${process.pid}.pid`
  const hung = [process.execPath, ['-e', `require('fs').writeFileSync('${pid_file}', String(process.pid)); console.log('deleting'); process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)`]]
  const hung_pid = () => Number(require('fs').readFileSync(pid_file, 'utf8'))
  let cli: any

  beforeAll(() => {
    process.env.GARNET_CDK_SILENCE_SECONDS = '1'
    process.env.GARNET_CDK_CHECK_SECONDS = '1'
    jest.resetModules()
    cli = require('../scripts/garnet-cdk')
  })
  afterAll(() => {
    delete process.env.GARNET_CDK_SILENCE_SECONDS
    delete process.env.GARNET_CDK_CHECK_SECONDS
  })
  beforeEach(() => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined)
    jest.spyOn(process.stdout, 'write').mockImplementation(() => true)
  })
  afterEach(() => jest.restoreAllMocks())

  const alive = (pid: number) => { try { process.kill(pid, 0); return true } catch { return false } }
  test('ends with the CloudFormation result once the stack is gone, and the CLI is gone too', async () => {
    let looks = 0
    // Still deleting at the first look, deleted at the second
    const cfn = { send: async ({ input }: any) => {
      expect(input.StackName).toBe('arn:stack/Garnet/1')
      return { Stacks: [{ StackId: 'arn:stack/Garnet/1', StackStatus: looks++ === 0 ? 'DELETE_IN_PROGRESS' : 'DELETE_COMPLETE' }] }
    } }
    await expect(cli.run_cdk(cfn, 'destroy', [], [], Date.now(), { id: 'arn:stack/Garnet/1' }, hung)).resolves.toBe(0)
    expect(looks).toBeGreaterThanOrEqual(2)
    // Gone when the wrapper is done, not some time later: the wrapper exits right after
    expect(alive(hung_pid())).toBe(false)
  }, 30000)

  test('a failure an earlier deletion left does not end the CLI: the failure of this deletion does', async () => {
    const earlier = new Date('2026-11-17T08:09:09.606Z')
    const states = [{ StackStatus: 'DELETE_FAILED', DeletionTime: earlier }, { StackStatus: 'DELETE_IN_PROGRESS', DeletionTime: new Date() },
      { StackStatus: 'DELETE_FAILED', DeletionTime: new Date() }]
    let looks = 0
    const cfn = { send: async () => ({ Stacks: [{ StackId: 'arn:stack/Garnet/1', ...states[Math.min(looks++, states.length - 1)] }] }) }
    await expect(cli.run_cdk(cfn, 'destroy', [], [], Date.now(), { id: 'arn:stack/Garnet/1', deleted_at: earlier }, hung)).resolves.toBe(1)
    expect(looks).toBe(3)
  }, 30000)

  test('a deploy that CloudFormation reports complete ends as a success, not as the killed CLI', async () => {
    const cfn = { send: async () => ({ Stacks: [{ StackStatus: 'UPDATE_COMPLETE', LastUpdatedTime: new Date().toISOString(), Outputs: [] }] }) }
    await expect(cli.run_cdk(cfn, 'deploy', [], [], Date.now() - 1000, { id: 'Garnet' }, hung)).resolves.toBe(0)
  }, 30000)

  // cdk makes the folders of --outputs-file (fs.ensureFileSync in cdk-toolkit.js), so a
  // path that works with a CLI that exits on its own works with a stopped one too
  test.each([
    ['--outputs-file=', (file: string) => [`--outputs-file=${file}`]],
    ['-O', (file: string) => ['-O', file]]
  ])('a deploy ended for the CLI writes its outputs file (%s), folders included, and stops the CLI', async (_, args) => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'garnet-cdk-')), 'not', 'made', 'cdk-outputs.json')
    const cfn = { send: async () => ({ Stacks: [{ StackStatus: 'UPDATE_COMPLETE', LastUpdatedTime: new Date().toISOString(),
      Outputs: [{ OutputKey: 'GarnetEndpoint', OutputValue: 'https://api.example/' }] }] }) }
    await expect(cli.run_cdk(cfn, 'deploy', [], args(file), Date.now() - 1000, { id: 'Garnet' }, hung)).resolves.toBe(0)
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ Garnet: { GarnetEndpoint: 'https://api.example/' } })
    expect(alive(hung_pid())).toBe(false)
  }, 30000)

  // The stack is deployed whatever happens to the file: the hung CLI must still be
  // stopped, and the failure say that only the file is missing
  test('an outputs file it cannot write fails the run without leaving the CLI running', async () => {
    const blocker = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'garnet-cdk-')), 'a-file')
    fs.writeFileSync(blocker, '')
    const file = path.join(blocker, 'cdk-outputs.json')
    const cfn = { send: async () => ({ Stacks: [{ StackStatus: 'UPDATE_COMPLETE', LastUpdatedTime: new Date().toISOString(), Outputs: [] }] }) }
    await expect(cli.run_cdk(cfn, 'deploy', [], ['--outputs-file', file], Date.now() - 1000, { id: 'Garnet' }, hung)).resolves.toBe(1)
    expect(alive(hung_pid())).toBe(false)
    const said = (console.error as jest.Mock).mock.calls.map(c => String(c[0])).join('\n')
    expect(said).toContain('the stack is deployed (UPDATE_COMPLETE)')
    expect(said).toContain(file)
  }, 30000)

  test('a stack it cannot find never ends the CLI: cdk decides', async () => {
    // As when the stack is in another region than the one asked
    const cfn = { send: async () => { throw new Error('Stack with id Garnet does not exist') } }
    const slow = [process.execPath, ['-e', "console.log('deleting'); setTimeout(() => process.exit(7), 3500)"]]
    await expect(cli.run_cdk(cfn, 'destroy', [], [], Date.now(), { id: 'Garnet' }, slow)).resolves.toBe(7)
  }, 30000)

  test('stop ends a stopped process', async () => {
    const { spawn } = require('child_process')
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'])
    const exited = new Promise(r => child.on('exit', r))
    process.kill(child.pid, 'SIGSTOP')
    await cli.stop(child, exited)
    expect(alive(child.pid)).toBe(false)
  }, 30000)
})

describe('watchdog region', () => {
  const { watch_region } = require('../scripts/garnet-cdk')
  test.each([
    ['ca-central-1', {}, 'ca-central-1'],
    // The app deploys to configuration.ts whatever AWS_REGION says
    ['ca-central-1', { AWS_REGION: 'us-west-2' }, 'ca-central-1'],
    ['ca-central-1', { AWS_DEFAULT_REGION: 'us-west-2' }, 'ca-central-1'],
    [undefined, { AWS_REGION: 'us-west-2' }, 'us-west-2']
  ])('configured %p with %p watches %p', (configured, env, expected) => {
    expect(watch_region(configured, env).region).toBe(expected)
  })
  test('says so when AWS_REGION differs from the configured region', () => {
    expect(watch_region('ca-central-1', { AWS_REGION: 'us-west-2' }).note).toMatch(/AWS_REGION is us-west-2.*Watching ca-central-1/)
  })
})

describe('watchdog while the CLI stays silent', () => {
  let cli: any
  beforeAll(() => {
    process.env.GARNET_CDK_SILENCE_SECONDS = '3'
    process.env.GARNET_CDK_CHECK_SECONDS = '1'
    jest.resetModules()
    cli = require('../scripts/garnet-cdk')
  })
  afterAll(() => {
    delete process.env.GARNET_CDK_SILENCE_SECONDS
    delete process.env.GARNET_CDK_CHECK_SECONDS
  })
  beforeEach(() => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined)
    jest.spyOn(process.stdout, 'write').mockImplementation(() => true)
  })
  afterEach(() => jest.restoreAllMocks())

  test('reads the stack at every check once silent, not once per silence period', async () => {
    let looks = 0
    const cfn = { send: async () => ({ Stacks: [{ StackId: 'arn:stack/Garnet/1', StackStatus: looks++ < 1 ? 'DELETE_IN_PROGRESS' : 'DELETE_COMPLETE' }] }) }
    const hung = [process.execPath, ['-e', "console.log('deleting'); setInterval(() => {}, 1000)"]]
    const t0 = Date.now()
    await expect(cli.run_cdk(cfn, 'destroy', [], [], t0, { id: 'arn:stack/Garnet/1' }, hung)).resolves.toBe(0)
    // Silent from about 0s: first look after 3s, the next one a check later, not 3s later
    expect(Date.now() - t0).toBeLessThan(6500)
  }, 30000)
})

export {}
