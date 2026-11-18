const { S3Client, HeadBucketCommand, ListObjectVersionsCommand, DeleteObjectsCommand, DeleteBucketCommand,
    PutBucketLifecycleConfigurationCommand } = require("@aws-sdk/client-s3");
const s3 = new S3Client()
const BUCKET_NAME = process.env.BUCKET_NAME
const BUCKET_ATHENA_NAME = process.env.BUCKET_ATHENA_NAME
const ACCOUNT_ID = process.env.ACCOUNT_ID
// How long the purge may take before S3 is left to finish it (milliseconds)
const PURGE_DEADLINE_MS = Number(process.env.PURGE_DEADLINE_MS || 45 * 60 * 1000)
// Stop a batch with time to spare before the Lambda timeout
const BATCH_MS = Number(process.env.BATCH_MS || 35 * 1000)
// Every S3 call is cut off this long before the function times out. The
// Provider reports a timeout to CloudFormation as a failure at once, while a
// call cut off is an error with no HTTP status, which the next check retries.
// The AWS SDK sets no time limit of its own: a call nothing answers waits
const CUTOFF_MS = Number(process.env.CUTOFF_MS || 10 * 1000)

/**
 * Options for every S3 call of one invocation: a signal that ends a call still
 * running at the cut-off. Without a Lambda context nothing is cut off.
 */
const untilCutoff = (context) => {
    if (!context || typeof context.getRemainingTimeInMillis !== 'function') return {}
    const left = context.getRemainingTimeInMillis()
    return { abortSignal: AbortSignal.timeout(Math.max(left - CUTOFF_MS, Math.floor(left / 2))) }
}

// ExpectedBucketOwner makes HeadBucket fail with 403 when another account owns
// the bucket, so a bucket created by someone else never counts as complete.
const checkBucketExists = async (bucketName, options) => {
    if (!ACCOUNT_ID) {
        throw new Error('ACCOUNT_ID is not set, cannot verify bucket ownership')
    }
    try {
        await s3.send(new HeadBucketCommand({ Bucket: bucketName, ExpectedBucketOwner: ACCOUNT_ID }), options)
        return true
    } catch (error) {
        if (error.$metadata && error.$metadata.httpStatusCode === 404) {
            return false
        }
        throw error
    }
};

// Worth retrying whatever their status, in the errors of the purge's listings
// and deletions, which S3 names in the body of its answer: 400 RequestTimeout
// for a request body sent too slowly, 409 OperationAborted for a conflicting
// operation, and 409 BucketNotEmpty for a bucket written to after it was
// listed empty, which the next listing finds. The others are the timeout and
// throttling names the AWS SDK itself retries. HeadBucket errors have no name
// (see isPassing)
const RETRYABLE = ['RequestTimeout', 'RequestTimeoutException', 'TimeoutError', 'OperationAborted', 'BucketNotEmpty',
    'SlowDown', 'Throttling', 'ThrottlingException', 'TooManyRequestsException']

/**
 * A 4xx not in RETRYABLE: S3 refused the request (access denied, a policy, a
 * bucket owned by another account), and the same request will be refused again.
 * Anything else (5xx, SlowDown, a dropped connection, the cut-off) is worth
 * retrying. A HeadBucket error is told by its status alone, the same way.
 */
const isRefusal = (error) => {
    if (!error || RETRYABLE.includes(error.name) || RETRYABLE.includes(error.Code)) return false
    const status = error.$metadata && error.$metadata.httpStatusCode
    return status >= 400 && status < 500 && ![408, 429].includes(status)
}

/**
 * Whether a HeadBucket error is worth checking again: a 5xx, 408 or 429, or no
 * HTTP status at all (a dropped connection, the cut-off). S3 sends no body in
 * answer to a HEAD request, so the AWS SDK names a 404 NotFound and any other
 * status Unknown: the status is all there is to go on. S3 documents 400, 403
 * and 404 as its answers for a bucket that does not exist or may not be
 * accessed (403 also for one another account owns, given ExpectedBucketOwner),
 * and answers 301 for one in another region: the same on every check.
 */
const isPassing = (error) => {
    const status = error.$metadata && error.$metadata.httpStatusCode
    return !status || status >= 500 || [408, 429].includes(status)
}

/**
 * Deletes objects (every version, and delete markers) until the bucket is empty
 * or the batch time is used up. Returns true when the bucket is gone.
 */
const purgeBucket = async (bucketName, until, options) => {
    if (!(await checkBucketExists(bucketName, options))) return true
    while (Date.now() < until) {
        const page = await s3.send(new ListObjectVersionsCommand({ Bucket: bucketName, ExpectedBucketOwner: ACCOUNT_ID, MaxKeys: 1000 }), options)
        const objects = [...(page.Versions || []), ...(page.DeleteMarkers || [])].map(o => ({ Key: o.Key, VersionId: o.VersionId }))
        if (objects.length === 0) {
            await s3.send(new DeleteBucketCommand({ Bucket: bucketName, ExpectedBucketOwner: ACCOUNT_ID }), options)
            console.log(`Deleted bucket ${bucketName}`)
            return true
        }
        const result = await s3.send(new DeleteObjectsCommand({
            Bucket: bucketName, ExpectedBucketOwner: ACCOUNT_ID, Delete: { Objects: objects, Quiet: true }
        }), options)
        if (result.Errors && result.Errors.length) {
            console.log(`${result.Errors.length} objects not deleted in ${bucketName}, first: ${result.Errors[0].Code} ${result.Errors[0].Key}`)
        }
        console.log(`Deleted ${objects.length - (result.Errors || []).length} objects from ${bucketName}`)
    }
    return false
}

/**
 * Past the deadline: S3 deletes what is left on its own, and the stack deletion
 * finishes. In a bucket with versioning, Expiration only puts a delete marker on
 * each object, NoncurrentVersionExpiration then deletes the versions, and
 * ExpiredObjectDeleteMarker deletes each marker once no version is left behind
 * it. S3 refuses ExpiredObjectDeleteMarker in a rule that also sets Days, hence
 * two rules. scripts/garnet-cdk.js looks for EXPIRE_RULE to report the bucket.
 */
const EXPIRE_RULE = 'garnet-destroy-data'
const expireBucket = async (bucketName, options) => {
    if (!(await checkBucketExists(bucketName, options))) return
    await s3.send(new PutBucketLifecycleConfigurationCommand({
        Bucket: bucketName, ExpectedBucketOwner: ACCOUNT_ID,
        LifecycleConfiguration: { Rules: [{
            ID: EXPIRE_RULE, Status: 'Enabled', Filter: { Prefix: '' },
            Expiration: { Days: 1 },
            NoncurrentVersionExpiration: { NoncurrentDays: 1 },
            AbortIncompleteMultipartUpload: { DaysAfterInitiation: 1 }
        }, {
            ID: `${EXPIRE_RULE}-markers`, Status: 'Enabled', Filter: { Prefix: '' },
            Expiration: { ExpiredObjectDeleteMarker: true }
        }] }
    }), options)
    console.log(`${bucketName} is too large to empty during the stack deletion. S3 deletes its objects within a few days; delete the empty bucket afterwards`)
}

exports.handler = async (event, context) => {
    console.log('IsComplete Check Event:', JSON.stringify(event, null, 2))
    const options = untilCutoff(context)

    const requestType = event.RequestType.toLowerCase()

    if (requestType === 'delete') {
        const data = event.Data || {}
        if (data.purge !== 'true') {
            return { IsComplete: true }
        }
        // The Delete event sets purge_started with purge. Without it the comparison is
        // false: S3 gets the rest now rather than retries outliving the provider's timeout
        const elapsed = Date.now() - Number(data.purge_started)
        if (elapsed <= PURGE_DEADLINE_MS) {
            try {
                const until = Date.now() + BATCH_MS
                const lake_gone = await purgeBucket(BUCKET_NAME, until, options)
                const athena_gone = lake_gone && await purgeBucket(BUCKET_ATHENA_NAME, until, options)
                return { IsComplete: lake_gone && athena_gone }
            } catch (error) {
                if (!isRefusal(error)) {
                    // Throttling, an S3 internal error, a dropped connection, the cut-off: the next check retries
                    console.error('Purge interrupted, trying again on the next check:', error)
                    return { IsComplete: false }
                }
                console.error('Purge refused, leaving the rest to S3:', error)
            }
        }
        // Past the deadline, or refused. Never fail the stack deletion over the purge:
        // S3 deletes what is left, and a bucket that cannot get the rule is kept
        for (const bucketName of [BUCKET_NAME, BUCKET_ATHENA_NAME]) {
            try {
                await expireBucket(bucketName, options)
            } catch (error) {
                // Cut off: the next check, with its own time, gives the rule again
                if (error.name === 'AbortError') return { IsComplete: false }
                console.error(`Could not have S3 empty ${bucketName}, keeping it:`, error)
            }
        }
        return { IsComplete: true }
    }

    // A missing setting fails at once: it is not an error the next check can clear
    if (!ACCOUNT_ID) {
        throw new Error('ACCOUNT_ID is not set, cannot verify bucket ownership')
    }
    try {
        const mainBucketExists = await checkBucketExists(BUCKET_NAME, options)
        const athenaBucketExists = await checkBucketExists(BUCKET_ATHENA_NAME, options)
        return {
            IsComplete: mainBucketExists && athenaBucketExists
        }
    } catch (error) {
        // The Provider reports a throw to CloudFormation as FAILED at once, and checks
        // again after IsComplete false until its totalTimeout (bucket-construct.ts)
        if (isPassing(error)) {
            console.error('Could not check the buckets, checking again:', error)
            return { IsComplete: false }
        }
        console.error('Error in isComplete handler:', error);
        throw error
    }
};
