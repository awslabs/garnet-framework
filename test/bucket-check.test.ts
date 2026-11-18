/**
 * The isComplete check that follows a Create or Update of the data lake buckets.
 * The Provider retries an answer of IsComplete false until its totalTimeout,
 * but reports a thrown error to CloudFormation as FAILED at once: an error that
 * the next check would not see must therefore be answered with false, and only
 * a refusal thrown.
 */

let head: (input: any) => Promise<any>

const command = (op: string) => class { op = op; constructor(public input: any) {} }

jest.mock('@aws-sdk/client-s3', () => ({
  ...Object.fromEntries(['HeadBucket', 'ListObjectVersions', 'DeleteObjects', 'DeleteBucket', 'PutBucketLifecycleConfiguration']
    .map(op => [`${op}Command`, command(op)])),
  S3Client: class {
    async send({ op, input }: any) {
      if (op === 'HeadBucket') return head(input)
      throw new Error(`unexpected ${op}`)
    }
  }
}), { virtual: true })

const ME = '111111111111'
const LAKE = `garnet-datalake-us-east-1-${ME}`
const ATHENA = `${LAKE}-athena-results`

// A HEAD response has no body, so the S3 client names the error after the status
// and the status is what tells a refusal from a passing failure
const s3_error = (name: string, status?: number) => Object.assign(new Error(name), { name, $metadata: status ? { httpStatusCode: status } : {} })

const check = (RequestType: string) => {
  jest.resetModules()
  return require('../lib/stacks/garnet-lake/bucket/lambda/bucketCheck/index').handler({ RequestType })
}

beforeEach(() => {
  jest.spyOn(console, 'log').mockImplementation(() => undefined)
  jest.spyOn(console, 'error').mockImplementation(() => undefined)
  Object.assign(process.env, { BUCKET_NAME: LAKE, BUCKET_ATHENA_NAME: ATHENA, ACCOUNT_ID: ME })
  head = async () => ({})
})

afterEach(() => jest.restoreAllMocks())

describe.each(['Create', 'Update'])('the bucket check after a %s', (type) => {
  test('is complete once both buckets answer with this account as owner', async () => {
    const asked: any[] = []
    head = async (input) => { asked.push(input); return {} }
    await expect(check(type)).resolves.toEqual({ IsComplete: true })
    expect(asked).toEqual([{ Bucket: LAKE, ExpectedBucketOwner: ME }, { Bucket: ATHENA, ExpectedBucketOwner: ME }])
  })

  test('waits while a bucket is not visible yet (404)', async () => {
    head = async ({ Bucket }) => { if (Bucket === ATHENA) throw s3_error('NotFound', 404); return {} }
    await expect(check(type)).resolves.toEqual({ IsComplete: false })
  })

  // What can outlast the client's own retries: S3 throttling, an S3 internal error,
  // S3 timing the request out (400 RequestTimeout), the client's timeout or a
  // dropped connection (no status)
  test.each([
    ['S3 throttling (503 SlowDown)', s3_error('SlowDown', 503)],
    ['S3 unavailable (503)', s3_error('ServiceUnavailable', 503)],
    ['an S3 internal error (500)', s3_error('InternalError', 500)],
    ['S3 timing the request out (400 RequestTimeout)', s3_error('RequestTimeout', 400)],
    ["the client's own timeout (no status)", s3_error('TimeoutError')],
    ['a dropped connection (no status)', Object.assign(new Error('socket hang up'), { code: 'ECONNRESET', $metadata: { attempts: 3 } })]
  ])('checks again after %s instead of failing the deployment', async (_, error) => {
    head = async () => { throw error }
    await expect(check(type)).resolves.toEqual({ IsComplete: false })
  })

  test('fails at once without ACCOUNT_ID: no later check can clear a missing setting', async () => {
    delete process.env.ACCOUNT_ID
    await expect(check(type)).rejects.toThrow('ACCOUNT_ID is not set')
  })

  // A bucket that another account owns (403 with ExpectedBucketOwner) or that is in
  // another region (301) answers the same on every check: fail now, not in an hour
  test.each([['Forbidden', 403], ['MovedPermanently', 301]])('fails the deployment at once on %s (%s)', async (name, status) => {
    head = async () => { throw s3_error(name, status) }
    await expect(check(type)).rejects.toMatchObject({ name })
  })
})

export {}
