/**
 * What a stack deletion does with Garnet's data. By default it is kept. With
 * destroy_data the custom resources delete it, but only when the stack itself
 * is being deleted: CloudFormation also sends Delete when it replaces a custom
 * resource or rolls back an update, and those must never remove data.
 */

let stack_status: string
// What DescribeStacks throws, when a test needs it to fail
let cfn_failure: Error | undefined
// What DeleteWorkGroup throws, when a test needs it to fail
let workgroup_failure: Error | undefined
let buckets: Record<string, string[]>
let lifecycle: Record<string, any[]>
let athena_calls: string[]
let glue_calls: string[]
let s3_failure: Error | undefined
// Errors to throw, per S3 operation, one per call
let s3_failures: Record<string, Error[]>
// An object written to a bucket after it was listed empty, just before DeleteBucket
let late_writes: Record<string, string>
// Calls that never get an answer, per S3 operation: they end only when the
// signal of the cut-off fires, with the error the S3 client throws then
let hangs: Record<string, number>

const command = (op: string) => class { op = op; constructor(public input: any) {} }
// What the AWS SDK throws for a call whose signal fires (measured)
const aborted = () => Object.assign(new Error('Request aborted'), { name: 'AbortError' })

jest.mock('@aws-sdk/client-cloudformation', () => ({
  DescribeStacksCommand: command('DescribeStacks'),
  CloudFormationClient: class { async send() { if (cfn_failure) throw cfn_failure; return { Stacks: [{ StackStatus: stack_status }] } } }
}))

jest.mock('@aws-sdk/client-s3', () => ({
  ...Object.fromEntries(['HeadBucket', 'ListObjectVersions', 'DeleteObjects', 'DeleteBucket', 'PutBucketLifecycleConfiguration',
    'CreateBucket', 'PutBucketMetricsConfiguration', 'PutBucketEncryption', 'PutPublicAccessBlock']
    .map(op => [`${op}Command`, command(op)])),
  S3Client: class {
    async send({ op, input }: any, options: any) {
      // A signal that has fired ends the call at once, as it does in the AWS SDK (measured)
      if (options?.abortSignal?.aborted) throw aborted()
      if (hangs[op] > 0) {
        hangs[op]--
        // Never answers: only a signal ends it, as the client ends a call when its signal
        // fires. Without one it waits as long as the test lets it
        return new Promise((_resolve, reject) => options?.abortSignal?.addEventListener('abort', () => reject(aborted())))
      }
      if (s3_failure) throw s3_failure
      const failure = s3_failures[op]?.shift()
      if (failure) throw failure
      const objects = buckets[input.Bucket]
      if (op === 'HeadBucket') {
        if (!objects) throw Object.assign(new Error('NotFound'), { $metadata: { httpStatusCode: 404 } })
        return {}
      }
      if (op === 'ListObjectVersions') return { Versions: objects.slice(0, input.MaxKeys).map(Key => ({ Key, VersionId: 'v' })) }
      if (op === 'DeleteObjects') {
        const keys = input.Delete.Objects.map((o: any) => o.Key)
        buckets[input.Bucket] = objects.filter(k => !keys.includes(k))
        return {}
      }
      if (op === 'DeleteBucket') {
        if (late_writes[input.Bucket]) { objects.push(late_writes[input.Bucket]); delete late_writes[input.Bucket] }
        // What S3 answers, measured with the SDK
        if (objects.length) throw Object.assign(new Error('The bucket you tried to delete is not empty'),
          { name: 'BucketNotEmpty', Code: 'BucketNotEmpty', $metadata: { httpStatusCode: 409 } })
        delete buckets[input.Bucket]
        return {}
      }
      if (op === 'PutBucketLifecycleConfiguration') { lifecycle[input.Bucket] = input.LifecycleConfiguration.Rules; return {} }
      return {}
    }
  }
}))

jest.mock('@aws-sdk/client-athena', () => ({
  ...Object.fromEntries(['CreateWorkGroup', 'UpdateWorkGroup', 'DeleteWorkGroup'].map(op => [`${op}Command`, command(op)])),
  AthenaClient: class {
    async send({ op }: any) {
      athena_calls.push(op)
      if (op === 'DeleteWorkGroup' && workgroup_failure) throw workgroup_failure
      return {}
    }
  }
}))

jest.mock('@aws-sdk/client-glue', () => ({
  ...Object.fromEntries(['CreateDatabase', 'GetDatabase', 'DeleteDatabase'].map(op => [`${op}Command`, command(op)])),
  GlueClient: class { async send({ op }: any) { glue_calls.push(op); return {} } }
}))

const LAKE = 'garnet-datalake-us-east-1-111111111111'
const ATHENA = `${LAKE}-athena-results`
const lambda = (dir: string) => {
  jest.resetModules()
  return require(`../lib/stacks/garnet-lake/${dir}/index`).handler
}
const on_event = (event: any) => lambda('bucket/lambda/bucketCreate')(event)
const is_complete = (event: any, context?: any) => lambda('bucket/lambda/bucketCheck')(event, context)
const athena = (event: any) => lambda('athena/lambda/athena')(event)

/** What the custom resource provider does on Delete: onEvent, then isComplete until done. */
const delete_buckets = async () => {
  const response = await on_event({ RequestType: 'Delete', StackId: 'arn:stack' })
  for (let i = 0; i < 50; i++) {
    const { IsComplete } = await is_complete({ RequestType: 'Delete', ...response })
    if (IsComplete) return
  }
  throw new Error('never completed')
}

beforeEach(() => {
  jest.spyOn(console, 'log').mockImplementation(() => undefined)
  jest.spyOn(console, 'error').mockImplementation(() => undefined)
  Object.assign(process.env, { BUCKET_NAME: LAKE, BUCKET_ATHENA_NAME: ATHENA, BUCKET_NAME_ATHENA: ATHENA,
    ACCOUNT_ID: '111111111111', CATALOG_ID: '111111111111', GLUEDB_NAME: 'garnetdb', PURGE_ON_DELETE: 'true' })
  delete process.env.PURGE_DEADLINE_MS
  stack_status = 'DELETE_IN_PROGRESS'
  cfn_failure = undefined
  workgroup_failure = undefined
  buckets = { [LAKE]: Array.from({ length: 2500 }, (_, i) => `type=Thing/${i}`), [ATHENA]: ['q1.csv'] }
  lifecycle = {}
  athena_calls = []
  glue_calls = []
  s3_failure = undefined
  s3_failures = {}
  late_writes = {}
  hangs = {}
  delete process.env.CUTOFF_MS
})

afterEach(() => jest.restoreAllMocks())

describe('data lake buckets on stack deletion', () => {
  test('are kept by default', async () => {
    process.env.PURGE_ON_DELETE = 'false'
    await delete_buckets()
    expect(buckets[LAKE]).toHaveLength(2500)
    expect(buckets[ATHENA]).toHaveLength(1)
  })

  test.each(['UPDATE_IN_PROGRESS', 'UPDATE_ROLLBACK_IN_PROGRESS', 'ROLLBACK_IN_PROGRESS', 'UPDATE_COMPLETE_CLEANUP_IN_PROGRESS'])(
    'are kept with destroy_data when the stack is %s (a replacement or rollback, not a deletion)', async (status) => {
      stack_status = status
      await delete_buckets()
      expect(buckets[LAKE]).toHaveLength(2500)
    })

  // Throttling that outlasts the SDK's retries, as when many resources read the stack at
  // once. Not knowing that the stack is being deleted, the buckets must not be purged, and
  // a thrown error would fail the whole stack deletion (DELETE_FAILED): kept, as the Athena
  // and network interface resources do. The destroy report lists the buckets left
  test('are kept, and the deletion completes, when the stack status cannot be read', async () => {
    cfn_failure = Object.assign(new Error('Rate exceeded'), { name: 'Throttling', $metadata: { httpStatusCode: 400 } })
    await expect(on_event({ RequestType: 'Delete', StackId: 'arn:stack' })).resolves.toMatchObject({ Data: { purge: 'false' } })
    await delete_buckets()
    expect(buckets[LAKE]).toHaveLength(2500)
    expect(buckets[ATHENA]).toHaveLength(1)
  })

  test('are emptied, every version included, and deleted with destroy_data', async () => {
    await delete_buckets()
    expect(buckets).toEqual({})
  })

  test('past the deadline, S3 is left to expire them and the deletion still completes', async () => {
    process.env.PURGE_DEADLINE_MS = '0'
    const response = await on_event({ RequestType: 'Delete', StackId: 'arn:stack' })
    await new Promise(r => setTimeout(r, 5))
    await expect(is_complete({ RequestType: 'Delete', ...response })).resolves.toEqual({ IsComplete: true })
    expect(Object.keys(lifecycle).sort()).toEqual([ATHENA, LAKE].sort())
    // Versions, then the delete markers left once no version is behind them:
    // S3 refuses ExpiredObjectDeleteMarker in the rule that sets Days
    expect(lifecycle[LAKE]).toEqual([
      { ID: 'garnet-destroy-data', Status: 'Enabled', Filter: { Prefix: '' }, Expiration: { Days: 1 },
        NoncurrentVersionExpiration: { NoncurrentDays: 1 }, AbortIncompleteMultipartUpload: { DaysAfterInitiation: 1 } },
      { ID: 'garnet-destroy-data-markers', Status: 'Enabled', Filter: { Prefix: '' }, Expiration: { ExpiredObjectDeleteMarker: true } }
    ])
  })

  // The error shapes of the S3 client: $metadata.httpStatusCode carries the HTTP status
  const s3_error = (name: string, status?: number) => Object.assign(new Error(name), { name, $metadata: status ? { httpStatusCode: status } : {} })

  // S3 answers a request it timed out with 400, and a conflicting operation with 409:
  // both are 4xx, and both succeed when tried again. TimeoutError is the client's own
  // timeout, which has no status
  test('an interrupted purge is tried again on the next check, and finishes', async () => {
    s3_failures = {
      ListObjectVersions: [s3_error('RequestTimeout', 400), s3_error('TimeoutError')],
      DeleteObjects: [s3_error('SlowDown', 503), s3_error('OperationAborted', 409), s3_error('InternalError', 500)]
    }
    const response = await on_event({ RequestType: 'Delete', StackId: 'arn:stack' })
    const results: boolean[] = []
    for (let i = 0; i < 50 && !results.includes(true); i++) results.push((await is_complete({ RequestType: 'Delete', ...response })).IsComplete)
    expect(results.slice(0, 5)).toEqual([false, false, false, false, false])
    expect(buckets).toEqual({})
    expect(lifecycle).toEqual({})
  })

  // A Firehose stream being deleted may still deliver what it buffered, and anything
  // else writing to the lake can too: S3 then answers DeleteBucket with 409
  // BucketNotEmpty, and the next listing finds the object
  test('an object written after the bucket was listed empty is purged on the next check', async () => {
    late_writes = { [LAKE]: 'type=Thing/late' }
    const response = await on_event({ RequestType: 'Delete', StackId: 'arn:stack' })
    const results: boolean[] = []
    for (let i = 0; i < 50 && !results.includes(true); i++) results.push((await is_complete({ RequestType: 'Delete', ...response })).IsComplete)
    expect(results[0]).toBe(false)
    expect(buckets).toEqual({})
    expect(lifecycle).toEqual({})
  })

  test('a refused purge leaves the rest to S3 on both buckets, and the deletion completes', async () => {
    s3_failures = { DeleteObjects: [s3_error('AccessDenied', 403)] }
    const response = await on_event({ RequestType: 'Delete', StackId: 'arn:stack' })
    await expect(is_complete({ RequestType: 'Delete', ...response })).resolves.toEqual({ IsComplete: true })
    expect(Object.keys(lifecycle).sort()).toEqual([ATHENA, LAKE].sort())
    expect(buckets[LAKE]).toHaveLength(2500)
  })

  test('a bucket that cannot get the expiry rule is kept, the other still gets it, and the deletion completes', async () => {
    s3_failures = { DeleteObjects: [s3_error('AccessDenied', 403)], PutBucketLifecycleConfiguration: [s3_error('AccessDenied', 403)] }
    const response = await on_event({ RequestType: 'Delete', StackId: 'arn:stack' })
    await expect(is_complete({ RequestType: 'Delete', ...response })).resolves.toEqual({ IsComplete: true })
    expect(Object.keys(lifecycle)).toEqual([ATHENA])
  })

  test('nothing S3 allows never fails the stack deletion', async () => {
    const response = await on_event({ RequestType: 'Delete', StackId: 'arn:stack' })
    s3_failure = s3_error('AccessDenied', 403)
    await expect(is_complete({ RequestType: 'Delete', ...response })).resolves.toEqual({ IsComplete: true })
  })

  test('errors are retried only until the deadline, then S3 gets the rest', async () => {
    const response = await on_event({ RequestType: 'Delete', StackId: 'arn:stack' })
    s3_failures = { DeleteObjects: [s3_error('SlowDown', 503), s3_error('SlowDown', 503)] }
    await expect(is_complete({ RequestType: 'Delete', ...response })).resolves.toEqual({ IsComplete: false })
    process.env.PURGE_DEADLINE_MS = '0'
    await new Promise(r => setTimeout(r, 5))
    await expect(is_complete({ RequestType: 'Delete', ...response })).resolves.toEqual({ IsComplete: true })
    expect(Object.keys(lifecycle).sort()).toEqual([ATHENA, LAKE].sort())
  })

  // The function times out after 50 seconds (bucket-construct.ts), the Provider
  // reports a timeout as a failure at once, and the AWS SDK sets no time limit of
  // its own. Here the cut-off is 100 ms before the end, and each check starts
  // with 400 ms left
  const lambda_context = { getRemainingTimeInMillis: () => 400 }

  test.each(['HeadBucket', 'ListObjectVersions', 'DeleteObjects', 'DeleteBucket'])(
    'a %s that never answers is cut off before the function times out, and the next check carries on', async (op) => {
      process.env.CUTOFF_MS = '100'
      hangs = { [op]: 1 }
      const response = await on_event({ RequestType: 'Delete', StackId: 'arn:stack' })
      const started = Date.now()
      await expect(is_complete({ RequestType: 'Delete', ...response }, lambda_context)).resolves.toEqual({ IsComplete: false })
      expect(Date.now() - started).toBeLessThan(3000)
      let done = false
      for (let i = 0; i < 50 && !done; i++) done = (await is_complete({ RequestType: 'Delete', ...response }, lambda_context)).IsComplete
      expect(buckets).toEqual({})
      expect(lifecycle).toEqual({})
    })

  test('past the deadline, an expiry rule cut off is given again on the next check', async () => {
    process.env.CUTOFF_MS = '100'
    process.env.PURGE_DEADLINE_MS = '0'
    const response = await on_event({ RequestType: 'Delete', StackId: 'arn:stack' })
    await new Promise(r => setTimeout(r, 5))
    hangs = { PutBucketLifecycleConfiguration: 1 }
    await expect(is_complete({ RequestType: 'Delete', ...response }, lambda_context)).resolves.toEqual({ IsComplete: false })
    await expect(is_complete({ RequestType: 'Delete', ...response }, lambda_context)).resolves.toEqual({ IsComplete: true })
    expect(Object.keys(lifecycle).sort()).toEqual([ATHENA, LAKE].sort())
  })

  test('without a start time the purge cannot outlive the provider: S3 gets the rest at once', async () => {
    const { purge_started, ...data } = (await on_event({ RequestType: 'Delete', StackId: 'arn:stack' })).Data
    expect(purge_started).toBeDefined()
    await expect(is_complete({ RequestType: 'Delete', Data: data })).resolves.toEqual({ IsComplete: true })
    expect(Object.keys(lifecycle).sort()).toEqual([ATHENA, LAKE].sort())
  })
})

describe('Athena workgroup and Glue database on stack deletion', () => {
  test('are kept by default', async () => {
    process.env.PURGE_ON_DELETE = 'false'
    await athena({ RequestType: 'Delete', StackId: 'arn:stack' })
    expect([...athena_calls, ...glue_calls]).toEqual([])
  })

  test('are kept with destroy_data when the stack is not being deleted', async () => {
    stack_status = 'UPDATE_IN_PROGRESS'
    await athena({ RequestType: 'Delete', StackId: 'arn:stack' })
    expect([...athena_calls, ...glue_calls]).toEqual([])
  })

  test('are deleted with destroy_data', async () => {
    await expect(athena({ RequestType: 'Delete', StackId: 'arn:stack' })).resolves.toBe(true)
    expect(athena_calls).toEqual(['DeleteWorkGroup'])
    expect(glue_calls).toEqual(['DeleteDatabase'])
  })

  test('are kept, and the deletion completes, when the stack status cannot be read', async () => {
    cfn_failure = Object.assign(new Error('Rate exceeded'), { name: 'Throttling', $metadata: { httpStatusCode: 400 } })
    await expect(athena({ RequestType: 'Delete', StackId: 'arn:stack' })).resolves.toBe(true)
    expect([...athena_calls, ...glue_calls]).toEqual([])
  })

  // Athena answers 200 for a workgroup that is already gone (measured), so this is a
  // refusal or a failure that outlasted the SDK's retries: the database is a separate
  // resource and is deleted all the same
  test('a workgroup that cannot be deleted does not keep the Glue database', async () => {
    workgroup_failure = Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException', $metadata: { httpStatusCode: 400 } })
    await expect(athena({ RequestType: 'Delete', StackId: 'arn:stack' })).resolves.toBe(true)
    expect(athena_calls).toEqual(['DeleteWorkGroup'])
    expect(glue_calls).toEqual(['DeleteDatabase'])
  })
})

export {}

// The template decides what CloudFormation may delete, so check it as synthesized
describe('destroy_data in the synthesized template', () => {
  const synth = (destroy_data: boolean) => {
    jest.resetModules()
    const real = jest.requireActual<any>('../configuration')
    jest.doMock(require.resolve('../configuration'), () => ({ Parameters: { ...real.Parameters, destroy_data } }))
    const { Stack } = require('aws-cdk-lib')
    const { garnet_app } = require('./garnet-app')
    const { Template } = require('aws-cdk-lib/assertions')
    const { Vpc, SubnetType } = require('aws-cdk-lib/aws-ec2')
    const { GarnetLake } = require('../lib/stacks/garnet-lake/garnet-lake-stack')
    const { GarnetScorpioDatabase } = require('../lib/stacks/garnet-scorpio/database/database-construct')
    const stack = new Stack(garnet_app(), 'Test', { env: { region: 'us-east-1', account: '111111111111' } })
    const lake = new GarnetLake(stack, 'GarnetLake', {})
    new GarnetScorpioDatabase(stack, 'Database', { vpc: new Vpc(stack, 'Vpc', { maxAzs: 2, subnetConfiguration: [
      { name: 'public', subnetType: SubnetType.PUBLIC }, { name: 'isolated', subnetType: SubnetType.PRIVATE_ISOLATED }] }),
      secret_arn: 'arn:aws:secretsmanager:us-east-1:111111111111:secret:garnet-abc123' })
    // The lake is a nested stack with its own template
    return { ...Template.fromStack(stack).toJSON().Resources, ...Template.fromStack(lake).toJSON().Resources } as Record<string, any>
  }
  const actions = (resources: Record<string, any>) => Object.values(resources)
    .filter(r => r.Type === 'AWS::IAM::Policy')
    .flatMap(r => r.Properties.PolicyDocument.Statement.flatMap((s: any) => [].concat(s.Action)))
  const cluster = (resources: Record<string, any>) => Object.values(resources).find(r => r.Type === 'AWS::RDS::DBCluster')

  afterEach(() => jest.resetModules())

  test('by default, Aurora keeps a final snapshot and no role can delete the data', () => {
    const resources = synth(false)
    expect(cluster(resources).DeletionPolicy).toBe('Snapshot')
    expect(actions(resources).filter((a: string) => /^s3:Delete|athena:DeleteWorkGroup|glue:Delete/.test(a))).toEqual([])
  })

  // The Athena function looks the database up when Glue refuses its create: without
  // the permission the lookup fails, and the deployment with it
  test.each([false, true])('the Athena function may look up the Glue database it creates (destroy_data %s)', (destroy_data) => {
    const resources = synth(destroy_data)
    const statements = Object.values(resources).filter(r => r.Type === 'AWS::IAM::Policy')
      .flatMap(r => r.Properties.PolicyDocument.Statement)
    const lookup = statements.find((s: any) => ([] as string[]).concat(s.Action).includes('glue:GetDatabase'))
    expect(lookup).toBeDefined()
    expect(JSON.stringify(lookup.Resource)).toContain(':database/garnetdb')
  })

  test('with destroy_data, Aurora is deleted without a snapshot and the purge can run', () => {
    const resources = synth(true)
    expect(cluster(resources).DeletionPolicy).toBe('Delete')
    expect(actions(resources)).toEqual(expect.arrayContaining(['s3:DeleteBucket', 's3:DeleteObjectVersion', 'athena:DeleteWorkGroup', 'glue:DeleteDatabase']))
  })
})
