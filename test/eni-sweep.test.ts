/**
 * The sweep that deletes the network interfaces Lambda leaves in Garnet's
 * security group once a detached function and its role are gone. Without it
 * the group, and so the VPC, cannot be deleted.
 */

let stack_status: string
let interfaces: { NetworkInterfaceId: string, Status: string, Description: string, groups: string[] }[]
let deleted: string[]
let ec2_failure: Error | undefined
let delete_failure: Error | undefined
// Called on each deletion, to make it take time on a test clock
let on_delete: () => void

const command = (op: string) => class { op = op; constructor(public input: any) {} }

jest.mock('@aws-sdk/client-cloudformation', () => ({
  DescribeStacksCommand: command('DescribeStacks'),
  CloudFormationClient: class { async send() { return { Stacks: [{ StackStatus: stack_status }] } } }
}), { virtual: true })

jest.mock('@aws-sdk/client-ec2', () => ({
  DescribeNetworkInterfacesCommand: command('Describe'),
  DeleteNetworkInterfaceCommand: command('Delete'),
  EC2Client: class {
    async send({ op, input }: any) {
      if (ec2_failure) throw ec2_failure
      if (op === 'Describe') {
        const group = input.Filters.find((f: any) => f.Name === 'group-id').Values[0]
        return { NetworkInterfaces: interfaces.filter(n => n.groups.includes(group)) }
      }
      if (delete_failure) throw delete_failure
      on_delete()
      deleted.push(input.NetworkInterfaceId)
      interfaces = interfaces.filter(n => n.NetworkInterfaceId !== input.NetworkInterfaceId)
      return {}
    }
  }
}), { virtual: true })

const handlers = () => {
  jest.resetModules()
  return require('../lib/destroy/lambda/eniSweep/index')
}
const eni = (id: string, Status: string, Description = `AWS Lambda VPC ENI-garnet-${id}`, groups = ['sg-lambda']) =>
  ({ NetworkInterfaceId: id, Status, Description, groups })

/** onEvent, then isComplete until done, as the provider does */
const sweep = async (RequestType = 'Delete', rounds = 20) => {
  const { onEvent, isComplete } = handlers()
  const response = await onEvent({ RequestType, StackId: 'arn:stack/Garnet-CommonContructs' })
  for (let i = 0; i < rounds; i++) {
    const { IsComplete } = await isComplete({ RequestType, ...response })
    if (IsComplete) return true
  }
  return false
}

beforeEach(() => {
  jest.spyOn(console, 'log').mockImplementation(() => undefined)
  process.env.SECURITY_GROUP_ID = 'sg-lambda'
  delete process.env.DEADLINE_MS
  stack_status = 'DELETE_IN_PROGRESS'
  deleted = []
  ec2_failure = undefined
  delete_failure = undefined
  on_delete = () => undefined
  interfaces = [
    eni('eni-orphan-1', 'available'),
    eni('eni-orphan-2', 'available'),
    eni('eni-other-group', 'available', 'AWS Lambda VPC ENI-customer', ['sg-customer']),
    eni('eni-not-lambda', 'available', 'Customer interface')
  ]
})
afterEach(() => jest.restoreAllMocks())

describe('Lambda network interface sweep', () => {
  test('deletes the available Lambda interfaces in the Garnet group, and nothing else', async () => {
    await expect(sweep()).resolves.toBe(true)
    expect(deleted.sort()).toEqual(['eni-orphan-1', 'eni-orphan-2'])
  })

  test('waits while Lambda still holds an interface, then deletes it once released', async () => {
    interfaces.push(eni('eni-held', 'in-use'))
    const { onEvent, isComplete } = handlers()
    const response = await onEvent({ RequestType: 'Delete', StackId: 'arn:stack' })
    await expect(isComplete({ RequestType: 'Delete', ...response })).resolves.toEqual({ IsComplete: false })
    expect(deleted).not.toContain('eni-held')
    interfaces.find(n => n.NetworkInterfaceId === 'eni-held')!.Status = 'available'
    await expect(isComplete({ RequestType: 'Delete', ...response })).resolves.toEqual({ IsComplete: false })
    await expect(isComplete({ RequestType: 'Delete', ...response })).resolves.toEqual({ IsComplete: true })
    expect(deleted).toContain('eni-held')
  })

  test.each(['UPDATE_IN_PROGRESS', 'UPDATE_ROLLBACK_IN_PROGRESS', 'ROLLBACK_IN_PROGRESS', 'UPDATE_COMPLETE_CLEANUP_IN_PROGRESS'])(
    'deletes nothing when the stack is %s', async (status) => {
      stack_status = status
      await expect(sweep()).resolves.toBe(true)
      expect(deleted).toEqual([])
    })

  test('does nothing on create or update', async () => {
    await sweep('Create')
    await sweep('Update')
    expect(deleted).toEqual([])
  })

  // A failed resource stays in the stack, and the next deletion of the stack runs
  // it again. Completing would leave the security group to fail on its own, and
  // a second deletion would only retry the group
  test('past the deadline it fails, naming the interfaces Lambda still holds, so deleting the stack again sweeps again', async () => {
    process.env.DEADLINE_MS = '0'
    interfaces = [eni('eni-held', 'in-use'), eni('eni-orphan-1', 'available')]
    const { onEvent, isComplete } = handlers()
    const response = await onEvent({ RequestType: 'Delete', StackId: 'arn:stack' })
    await new Promise(r => setTimeout(r, 5))
    await expect(isComplete({ RequestType: 'Delete', ...response }))
      .rejects.toThrow('1 Lambda network interface is still in sg-lambda after 0 minutes: eni-held (in-use). Delete the stack again to keep waiting for them')
    expect(deleted).toEqual(['eni-orphan-1'])

    // The next deletion starts a new wait, and ends once Lambda has let go
    const again = await onEvent({ RequestType: 'Delete', StackId: 'arn:stack' })
    interfaces = []
    await expect(isComplete({ RequestType: 'Delete', ...again })).resolves.toEqual({ IsComplete: true })
  })

  test('past the deadline, interfaces it can delete are deleted and the deletion carries on', async () => {
    process.env.DEADLINE_MS = '0'
    interfaces = [eni('eni-orphan-1', 'available')]
    const { onEvent, isComplete } = handlers()
    const response = await onEvent({ RequestType: 'Delete', StackId: 'arn:stack' })
    await new Promise(r => setTimeout(r, 5))
    await expect(isComplete({ RequestType: 'Delete', ...response })).resolves.toEqual({ IsComplete: true })
    expect(deleted).toEqual(['eni-orphan-1'])
  })

  // Taking a failed listing for an empty one would let CloudFormation delete the
  // group with the interfaces still in it, and nothing would sweep them on the next
  // deletion
  test('a failure to list the interfaces is tried again, and the sweep carries on once EC2 answers', async () => {
    const { onEvent, isComplete } = handlers()
    const response = await onEvent({ RequestType: 'Delete', StackId: 'arn:stack' })
    ec2_failure = Object.assign(new Error('Request limit exceeded.'), { name: 'RequestLimitExceeded' })
    await expect(isComplete({ RequestType: 'Delete', ...response })).resolves.toEqual({ IsComplete: false })
    await expect(isComplete({ RequestType: 'Delete', ...response })).resolves.toEqual({ IsComplete: false })
    expect(deleted).toEqual([])
    ec2_failure = undefined
    let done = false
    for (let i = 0; i < 5 && !done; i++) done = (await isComplete({ RequestType: 'Delete', ...response })).IsComplete
    expect(done).toBe(true)
    expect(deleted.sort()).toEqual(['eni-orphan-1', 'eni-orphan-2'])
  })

  test('past the deadline, a failure to list the interfaces fails the deletion with the error, so deleting the stack again sweeps again', async () => {
    process.env.DEADLINE_MS = '0'
    const { onEvent, isComplete } = handlers()
    const response = await onEvent({ RequestType: 'Delete', StackId: 'arn:stack' })
    ec2_failure = Object.assign(new Error('Request limit exceeded.'), { name: 'RequestLimitExceeded' })
    await new Promise(r => setTimeout(r, 5))
    await expect(isComplete({ RequestType: 'Delete', ...response })).rejects.toThrow(
      'Could not list the Lambda network interfaces in sg-lambda for 0 minutes (RequestLimitExceeded: Request limit exceeded.). ' +
      'Delete the stack again to sweep again')
  })

  // Each check runs in a function with a 1 minute timeout, and the provider reports a
  // timeout as a failure at once (DELETE_FAILED), not as a check to try again. So a check
  // stops deleting in time and leaves the rest to the next one, deadline or not
  test.each([[undefined], ['0']])('a check stops deleting before its function times out, and the next carries on (DEADLINE_MS %s)', async (deadline) => {
    if (deadline !== undefined) process.env.DEADLINE_MS = deadline
    interfaces = Array.from({ length: 8 }, (_, i) => eni(`eni-orphan-${i}`, 'available'))
    let clock = Date.now()
    jest.spyOn(Date, 'now').mockImplementation(() => clock)
    // A slow EC2: 15 s per deletion, retries included
    on_delete = () => { clock += 15000 }
    const { onEvent, isComplete } = handlers()
    const response = await onEvent({ RequestType: 'Delete', StackId: 'arn:stack/Garnet-CommonContructs' })
    const spent: number[] = []
    let done = false
    for (let i = 0; i < 10 && !done; i++) {
      const start = clock
      done = (await isComplete({ RequestType: 'Delete', ...response })).IsComplete
      spent.push(clock - start)
    }
    expect(done).toBe(true)
    expect(deleted).toHaveLength(8)
    expect(Math.max(...spent)).toBeLessThan(60000)
  })

  test('an interface Lambda deletes first counts as deleted', async () => {
    delete_failure = Object.assign(new Error('gone'), { name: 'InvalidNetworkInterfaceID.NotFound' })
    interfaces = [eni('eni-orphan-1', 'available')]
    process.env.DEADLINE_MS = '0'
    const { onEvent, isComplete } = handlers()
    const response = await onEvent({ RequestType: 'Delete', StackId: 'arn:stack' })
    await new Promise(r => setTimeout(r, 5))
    await expect(isComplete({ RequestType: 'Delete', ...response })).resolves.toEqual({ IsComplete: true })
  })

  test('past the deadline, an interface it may not delete fails the deletion, with the reason and a short list', async () => {
    delete_failure = Object.assign(new Error('denied'), { name: 'UnauthorizedOperation' })
    interfaces = Array.from({ length: 12 }, (_, i) => eni(`eni-${i}`, 'available'))
    process.env.DEADLINE_MS = '0'
    const { onEvent, isComplete } = handlers()
    const response = await onEvent({ RequestType: 'Delete', StackId: 'arn:stack' })
    await new Promise(r => setTimeout(r, 5))
    const error = await isComplete({ RequestType: 'Delete', ...response }).catch((e: Error) => e)
    expect(error.message).toMatch(/^12 Lambda network interfaces are still in sg-lambda after 0 minutes: eni-0 \(available, UnauthorizedOperation\), .*eni-9 \(available, UnauthorizedOperation\) and 2 more\. /)
    expect(error.message.length).toBeLessThan(1024)
  })
})

describe('Lambda network interface sweep in the synthesized template', () => {
  const { garnet_app } = require('./garnet-app')
  const { Template } = require('aws-cdk-lib/assertions')
  const { GarnetStack } = require('../lib/garnet-stack')
  const root = new GarnetStack(garnet_app(), 'Garnet', { stackName: 'Garnet', env: { region: 'us-east-1', account: '111111111111' } })
  const common = root.node.children.find((c: any) => c.node.id === 'CommonContructs')
  const resources = Template.fromStack(common).toJSON().Resources as Record<string, any>
  const group = Object.keys(resources).find(id => resources[id].Properties?.GroupName === 'garnet-lambda-sg')!
  const sweep_id = Object.keys(resources).find(id => id.startsWith('LambdaEniSweep') && resources[id].Type === 'AWS::CloudFormation::CustomResource')!

  test('is deleted before the shared Lambda security group', () => {
    expect(resources[sweep_id].DependsOn).toContain(group)
  })

  test('reads the interfaces of that group', () => {
    const fn = Object.values(resources).find(r => r.Properties?.FunctionName === 'garnet-utils-eni-sweep-check-lambda')
    expect(fn.Properties.Environment.Variables.SECURITY_GROUP_ID).toEqual({ 'Fn::GetAtt': [group, 'GroupId'] })
  })

  test('can delete interfaces only in the Garnet VPC', () => {
    const statements = Object.values(resources).filter(r => r.Type === 'AWS::IAM::Policy')
      .flatMap(r => r.Properties.PolicyDocument.Statement)
      .filter((s: any) => [].concat(s.Action).includes('ec2:DeleteNetworkInterface' as never))
    expect(statements).toHaveLength(1)
    expect(JSON.stringify(statements[0].Condition.ArnEquals['ec2:Vpc'])).toContain('Vpc')
  })
})

export {}
