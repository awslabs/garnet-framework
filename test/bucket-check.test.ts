/**
 * The isComplete check that follows a Create or Update of the data lake buckets.
 * The Provider retries an answer of IsComplete false until its totalTimeout,
 * but reports a thrown error to CloudFormation as FAILED at once: an error that
 * the next check would not see must therefore be answered with false, and only
 * a refusal thrown. A function timeout is reported as FAILED at once too.
 */

let head: (input: any, options: any) => Promise<any>

const command = (op: string) => class { op = op; constructor(public input: any) {} }

jest.mock('@aws-sdk/client-s3', () => ({
  ...Object.fromEntries(['HeadBucket', 'ListObjectVersions', 'DeleteObjects', 'DeleteBucket', 'PutBucketLifecycleConfiguration']
    .map(op => [`${op}Command`, command(op)])),
  S3Client: class {
    async send({ op, input }: any, options: any) {
      // A signal that has fired ends the call at once, as it does in the AWS SDK (measured)
      if (options?.abortSignal?.aborted) throw aborted()
      if (op === 'HeadBucket') return head(input, options)
      throw new Error(`unexpected ${op}`)
    }
  }
}))

const ME = '111111111111'
const LAKE = `garnet-datalake-us-east-1-${ME}`
const ATHENA = `${LAKE}-athena-results`

const sdk = jest.requireActual('@aws-sdk/client-s3')

/**
 * The error the S3 client itself throws for a HeadBucket answered with
 * `status`, from a transport that answers locally. S3 sends no body in answer
 * to a HEAD request, so the client names a 404 NotFound and any other status
 * Unknown: the status is all the check has to go on.
 */
const head_error = async (status: number) => {
  const client = new sdk.S3Client({
    region: 'us-east-1', maxAttempts: 1, credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
    requestHandler: { handle: async () => ({ response: { statusCode: status, headers: {}, body: new Uint8Array() } }) }
  })
  return client.send(new sdk.HeadBucketCommand({ Bucket: LAKE, ExpectedBucketOwner: ME }))
    .then(() => { throw new Error(`HeadBucket answered ${status}`) }, (e: any) => e)
}

// What the S3 client throws when its abortSignal fires (measured with the SDK)
const aborted = () => Object.assign(new Error('Request aborted'), { name: 'AbortError' })

/**
 * A HeadBucket that never answers, and ends as the S3 client does when the
 * signal fires. Without a signal it waits as long as the test lets it
 */
const never_answers = (_: any, options: any) => new Promise((_resolve, reject) =>
  options?.abortSignal?.addEventListener('abort', () => reject(aborted())))

const check = (RequestType: string, context?: any) => {
  jest.resetModules()
  return require('../lib/stacks/garnet-lake/bucket/lambda/bucketCheck/index').handler({ RequestType }, context)
}

beforeEach(() => {
  jest.spyOn(console, 'log').mockImplementation(() => undefined)
  jest.spyOn(console, 'error').mockImplementation(() => undefined)
  Object.assign(process.env, { BUCKET_NAME: LAKE, BUCKET_ATHENA_NAME: ATHENA, ACCOUNT_ID: ME })
  head = async () => ({})
  delete process.env.CUTOFF_MS
})

afterEach(() => jest.restoreAllMocks())

test.each([[404, 'NotFound'], [400, 'Unknown'], [403, 'Unknown'], [503, 'Unknown']])(
  'the S3 client names a HeadBucket answered %s %s, with no code', async (status, name) => {
    const error = await head_error(status)
    expect([error.name, error.Code, error.$metadata.httpStatusCode]).toEqual([name, undefined, status])
  })

describe.each(['Create', 'Update'])('the bucket check after a %s', (type) => {
  test('is complete once both buckets answer with this account as owner', async () => {
    const asked: any[] = []
    head = async (input) => { asked.push(input); return {} }
    await expect(check(type)).resolves.toEqual({ IsComplete: true })
    expect(asked).toEqual([{ Bucket: LAKE, ExpectedBucketOwner: ME }, { Bucket: ATHENA, ExpectedBucketOwner: ME }])
  })

  test('waits while a bucket is not visible yet (404)', async () => {
    const not_found = await head_error(404)
    head = async ({ Bucket }) => { if (Bucket === ATHENA) throw not_found; return {} }
    await expect(check(type)).resolves.toEqual({ IsComplete: false })
  })

  // What can outlast the client's own retries: S3 throttling (503 SlowDown) or
  // unavailable (503), an S3 internal error (500)
  test.each([503, 500])('checks again after HeadBucket answered %s, instead of failing the deployment', async (status) => {
    const error = await head_error(status)
    head = async () => { throw error }
    await expect(check(type)).resolves.toEqual({ IsComplete: false })
  })

  test.each([
    ['a dropped connection', Object.assign(new Error('socket hang up'), { code: 'ECONNRESET', $metadata: { attempts: 3 } })],
    ["the client's own timeout", Object.assign(new Error('timed out'), { name: 'TimeoutError', $metadata: { attempts: 3 } })],
    ['the cut-off before the function times out', aborted()]
  ])('checks again after %s (no status), instead of failing the deployment', async (_, error) => {
    head = async () => { throw error }
    await expect(check(type)).resolves.toEqual({ IsComplete: false })
  })

  test('fails at once without ACCOUNT_ID: no later check can clear a missing setting', async () => {
    delete process.env.ACCOUNT_ID
    await expect(check(type)).rejects.toThrow('ACCOUNT_ID is not set')
  })

  // S3 documents 400, 403 and 404 as its answers to HeadBucket for a bucket that
  // does not exist or may not be accessed, 403 also for one another account owns
  // (ExpectedBucketOwner), and answers 301 for one in another region. Each is the
  // same on every check: fail now, not in an hour
  test.each([400, 403, 301])('fails the deployment at once on HeadBucket %s', async (status) => {
    const error = await head_error(status)
    head = async () => { throw error }
    await expect(check(type)).rejects.toBe(error)
  })

  // The function times out after 50 seconds (bucket-construct.ts), and the AWS SDK
  // sets no time limit of its own
  test('a HeadBucket that never answers is cut off before the function times out, and checked again', async () => {
    head = never_answers
    // A cut-off 100 ms before the end, for a check that starts with 400 ms left
    process.env.CUTOFF_MS = '100'
    const started = Date.now()
    await expect(check(type, { getRemainingTimeInMillis: () => 400 })).resolves.toEqual({ IsComplete: false })
    expect(Date.now() - started).toBeLessThan(3000)
  })

  test('every HeadBucket carries the signal of the cut-off, and none without a Lambda context', async () => {
    const signals: any[] = []
    head = async (_, options) => { signals.push(options && options.abortSignal); return {} }
    await check(type, { getRemainingTimeInMillis: () => 50000 })
    await check(type)
    expect(signals.map(s => s instanceof AbortSignal && !s.aborted)).toEqual([true, true, false, false])
  })
})

export {}
