/**
 * Tests for the custom resource that creates the Garnet data lake buckets.
 *
 * The bucket names are derived from the region and account ID, so another
 * account can create them first. The contract that matters: Garnet must never
 * adopt a bucket it does not own, whether the squatter's bucket policy denies
 * or grants access, and whether the name is taken before or during the deploy.
 *
 * S3 is replaced by a small model that follows the documented behaviour:
 * without ExpectedBucketOwner, HeadBucket succeeds whenever the bucket policy
 * grants access; with it, a non-matching owner gets 403.
 */

const ME = '111111111111'
const ATTACKER = '999999999999'
const LAKE = `garnet-datalake-us-east-1-${ME}`
const ATHENA = `${LAKE}-athena-results`

type ModelBucket = { owner: string, grants_me?: boolean }
let world: Record<string, ModelBucket>
let calls: { op: string, input: any }[]
let before_create: ((bucket: string) => void) | undefined

const s3_error = (name: string, status: number) =>
  Object.assign(new Error(name), { name, $metadata: { httpStatusCode: status } })

const command = (op: string) => class { op = op; constructor(public input: any) {} }

// The S3 client ships in the Lambda runtime, and is a dev dependency of the
// project too (the destroy report uses it): the mock is not virtual (mocks.test.ts)
jest.mock('@aws-sdk/client-s3', () => ({
  HeadBucketCommand: command('HeadBucket'),
  CreateBucketCommand: command('CreateBucket'),
  PutBucketMetricsConfigurationCommand: command('PutBucketMetricsConfiguration'),
  PutBucketEncryptionCommand: command('PutBucketEncryption'),
  PutPublicAccessBlockCommand: command('PutPublicAccessBlock'),
  S3Client: class {
    async send({ op, input }: any) {
      calls.push({ op, input })
      if (op === 'CreateBucket') {
        before_create?.(input.Bucket)
        const existing = world[input.Bucket]
        if (!existing) { world[input.Bucket] = { owner: ME }; return {} }
        throw existing.owner === ME
          ? s3_error('BucketAlreadyOwnedByYou', 409)
          : s3_error('BucketAlreadyExists', 409)
      }
      const bucket = world[input.Bucket]
      if (!bucket) throw s3_error('NotFound', 404)
      if (input.ExpectedBucketOwner && input.ExpectedBucketOwner !== bucket.owner) throw s3_error('Forbidden', 403)
      if (bucket.owner !== ME && !bucket.grants_me) throw s3_error('Forbidden', 403)
      return {}
    }
  }
}))

const deploy = async () => {
  const create = require('../lib/stacks/garnet-lake/bucket/lambda/bucketCreate/index').handler
  const check = require('../lib/stacks/garnet-lake/bucket/lambda/bucketCheck/index').handler
  await create({ RequestType: 'Create' })
  return check({ RequestType: 'Create' })
}

describe('bucket custom resource ownership', () => {
  beforeEach(() => {
    jest.resetModules()
    jest.spyOn(console, 'log').mockImplementation(() => undefined)
    jest.spyOn(console, 'error').mockImplementation(() => undefined)
    process.env.BUCKET_NAME = LAKE
    process.env.BUCKET_ATHENA_NAME = ATHENA
    process.env.ACCOUNT_ID = ME
    world = {}
    calls = []
    before_create = undefined
  })

  afterEach(() => jest.restoreAllMocks())

  test('creates both buckets in a fresh account', async () => {
    await expect(deploy()).resolves.toEqual({ IsComplete: true })
    expect(world[LAKE].owner).toBe(ME)
    expect(world[ATHENA].owner).toBe(ME)
  })

  test('accepts buckets this account already owns', async () => {
    world = { [LAKE]: { owner: ME }, [ATHENA]: { owner: ME } }
    await expect(deploy()).resolves.toEqual({ IsComplete: true })
    expect(calls.some(c => c.op === 'CreateBucket')).toBe(false)
  })

  test.each([
    ['denies', false],
    ['grants', true]
  ])('rejects a squatted data lake bucket whose policy %s access', async (_, grants_me) => {
    world = { [LAKE]: { owner: ATTACKER, grants_me } }
    await expect(deploy()).rejects.toMatchObject({ name: 'ForeignBucketError' })
  })

  test('rejects a squatted Athena results bucket', async () => {
    world = { [ATHENA]: { owner: ATTACKER, grants_me: true } }
    await expect(deploy()).rejects.toMatchObject({ name: 'ForeignBucketError' })
  })

  test('rejects a bucket taken between HeadBucket and CreateBucket', async () => {
    before_create = bucket => { world[bucket] = { owner: ATTACKER, grants_me: true } }
    await expect(deploy()).rejects.toMatchObject({ name: 'ForeignBucketError' })
  })

  test('passes ExpectedBucketOwner on every call that targets an existing bucket', async () => {
    await deploy()
    const owner_checked = calls.filter(c => c.op !== 'CreateBucket')
    expect(owner_checked.length).toBeGreaterThan(0)
    for (const c of owner_checked) expect(c.input.ExpectedBucketOwner).toBe(ME)
  })

  test('refuses to run without ACCOUNT_ID', async () => {
    delete process.env.ACCOUNT_ID
    await expect(deploy()).rejects.toThrow('ACCOUNT_ID is not set')
  })
})

describe('Athena workgroup custom resource', () => {
  const athena_send = jest.fn()
  const glue_send = jest.fn()

  const load = () => {
    jest.resetModules()
    jest.doMock('@aws-sdk/client-athena', () => ({
      CreateWorkGroupCommand: command('CreateWorkGroup'),
      UpdateWorkGroupCommand: command('UpdateWorkGroup'),
      AthenaClient: class { send = athena_send }
    }))
    jest.doMock('@aws-sdk/client-glue', () => ({
      CreateDatabaseCommand: command('CreateDatabase'),
      GetDatabaseCommand: command('GetDatabase'),
      GlueClient: class { send = glue_send }
    }))
    return require('../lib/stacks/garnet-lake/athena/lambda/athena/index').handler
  }

  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined)
    process.env.BUCKET_NAME_ATHENA = ATHENA
    process.env.CATALOG_ID = ME
    athena_send.mockReset()
    glue_send.mockReset().mockResolvedValue({})
  })

  afterEach(() => jest.restoreAllMocks())

  const ops = () => athena_send.mock.calls.map(([c]) => c.op)

  test('creates the workgroup with ExpectedBucketOwner', async () => {
    athena_send.mockResolvedValue({})
    await load()({ RequestType: 'Create' })
    expect(ops()).toEqual(['CreateWorkGroup'])
    expect(athena_send.mock.calls[0][0].input.Configuration.ResultConfiguration.ExpectedBucketOwner).toBe(ME)
  })

  test('updates an existing workgroup with ExpectedBucketOwner', async () => {
    athena_send.mockRejectedValueOnce(new Error('WorkGroup is already created')).mockResolvedValue({})
    await load()({ RequestType: 'Update' })
    expect(ops()).toEqual(['CreateWorkGroup', 'UpdateWorkGroup'])
    expect(athena_send.mock.calls[1][0].input.ConfigurationUpdates.ResultConfigurationUpdates.ExpectedBucketOwner).toBe(ME)
  })

  test('surfaces any other create failure instead of trying an update', async () => {
    athena_send.mockRejectedValueOnce(new Error('You do not seem to have access to the S3 location of your query results'))
    await expect(load()({ RequestType: 'Create' })).rejects.toThrow('access to the S3 location')
    expect(ops()).toEqual(['CreateWorkGroup'])
  })

  // Glue answers the create of a database that exists with HTTP 400 AlreadyExistsException,
  // and the lookup of one that does not with HTTP 400 EntityNotFoundException (measured)
  const glue_error = (name: string, status: number) => Object.assign(new Error(name), { name, $metadata: { httpStatusCode: status } })
  const glue_ops = () => glue_send.mock.calls.map(([c]) => c.op)

  test('reuses the Glue database of an earlier deployment', async () => {
    athena_send.mockResolvedValue({})
    glue_send.mockRejectedValueOnce(glue_error('AlreadyExistsException', 400))
    await expect(load()({ RequestType: 'Update' })).resolves.toBe(true)
    expect(glue_ops()).toEqual(['CreateDatabase'])
  })

  // Reported as a success, the deployment would complete without the database the
  // lake's queries need, and every later deployment would hide it the same way
  test.each([['AccessDeniedException', 400], ['InternalServiceException', 500]])(
    'fails the deployment when Glue does not create the database (%s)', async (name, status) => {
      athena_send.mockResolvedValue({})
      glue_send.mockRejectedValueOnce(glue_error(name, status)).mockRejectedValueOnce(glue_error('EntityNotFoundException', 400))
      await expect(load()({ RequestType: 'Create' })).rejects.toMatchObject({ name })
      expect(glue_ops()).toEqual(['CreateDatabase', 'GetDatabase'])
    })

  // Lake Formation may refuse the create of a database the deployment already has
  test('succeeds when Glue refuses the create of a database that is there', async () => {
    athena_send.mockResolvedValue({})
    glue_send.mockRejectedValueOnce(glue_error('AccessDeniedException', 400)).mockResolvedValueOnce({ Database: { Name: 'garnetdb' } })
    await expect(load()({ RequestType: 'Update' })).resolves.toBe(true)
    expect(glue_ops()).toEqual(['CreateDatabase', 'GetDatabase'])
  })
})

// A module, so its top-level names do not collide with other test files
export {}
