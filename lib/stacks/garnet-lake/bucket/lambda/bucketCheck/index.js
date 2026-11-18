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

// ExpectedBucketOwner makes HeadBucket fail with 403 when another account owns
// the bucket, so a bucket created by someone else never counts as complete.
const checkBucketExists = async (bucketName) => {
    if (!ACCOUNT_ID) {
        throw new Error('ACCOUNT_ID is not set, cannot verify bucket ownership')
    }
    try {
        await s3.send(new HeadBucketCommand({ Bucket: bucketName, ExpectedBucketOwner: ACCOUNT_ID }))
        return true
    } catch (error) {
        if (error.$metadata && error.$metadata.httpStatusCode === 404) {
            return false
        }
        throw error
    }
};

// Worth retrying whatever their status: S3 answers a request it timed out with
// 400 RequestTimeout, a conflicting operation with 409 OperationAborted, and the
// deletion of a bucket written to after it was listed empty with 409
// BucketNotEmpty, which the next listing finds. The others are the timeout and
// throttling names the AWS SDK itself retries
const RETRYABLE = ['RequestTimeout', 'RequestTimeoutException', 'TimeoutError', 'OperationAborted', 'BucketNotEmpty',
    'SlowDown', 'Throttling', 'ThrottlingException', 'TooManyRequestsException']

/**
 * A 4xx not in RETRYABLE: S3 refused the request (access denied, a policy, a
 * bucket owned by another account), and the same request will be refused again.
 * Anything else (5xx, SlowDown, a dropped connection) is worth retrying.
 */
const isRefusal = (error) => {
    if (!error || RETRYABLE.includes(error.name) || RETRYABLE.includes(error.Code)) return false
    const status = error.$metadata && error.$metadata.httpStatusCode
    return status >= 400 && status < 500 && ![408, 429].includes(status)
}

/**
 * Worth checking again: the names above, a 5xx, 408 or 429, or no HTTP status at
 * all (the client's own timeout, a dropped connection). Anything else, such as
 * 403 for a bucket another account owns or 301 for one in another region, is
 * answered the same on every check.
 */
const isPassing = (error) => {
    if (RETRYABLE.includes(error.name) || RETRYABLE.includes(error.Code)) return true
    const status = error.$metadata && error.$metadata.httpStatusCode
    return !status || status >= 500 || [408, 429].includes(status)
}

/**
 * Deletes objects (every version, and delete markers) until the bucket is empty
 * or the batch time is used up. Returns true when the bucket is gone.
 */
const purgeBucket = async (bucketName, until) => {
    if (!(await checkBucketExists(bucketName))) return true
    while (Date.now() < until) {
        const page = await s3.send(new ListObjectVersionsCommand({ Bucket: bucketName, ExpectedBucketOwner: ACCOUNT_ID, MaxKeys: 1000 }))
        const objects = [...(page.Versions || []), ...(page.DeleteMarkers || [])].map(o => ({ Key: o.Key, VersionId: o.VersionId }))
        if (objects.length === 0) {
            await s3.send(new DeleteBucketCommand({ Bucket: bucketName, ExpectedBucketOwner: ACCOUNT_ID }))
            console.log(`Deleted bucket ${bucketName}`)
            return true
        }
        const result = await s3.send(new DeleteObjectsCommand({
            Bucket: bucketName, ExpectedBucketOwner: ACCOUNT_ID, Delete: { Objects: objects, Quiet: true }
        }))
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
const expireBucket = async (bucketName) => {
    if (!(await checkBucketExists(bucketName))) return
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
    }))
    console.log(`${bucketName} is too large to empty during the stack deletion. S3 deletes its objects within a few days; delete the empty bucket afterwards`)
}

exports.handler = async (event) => {
    console.log('IsComplete Check Event:', JSON.stringify(event, null, 2))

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
                const lake_gone = await purgeBucket(BUCKET_NAME, until)
                const athena_gone = lake_gone && await purgeBucket(BUCKET_ATHENA_NAME, until)
                return { IsComplete: lake_gone && athena_gone }
            } catch (error) {
                if (!isRefusal(error)) {
                    // Throttling, an S3 internal error, a dropped connection: the next check retries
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
                await expireBucket(bucketName)
            } catch (error) {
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
        const mainBucketExists = await checkBucketExists(BUCKET_NAME)
        const athenaBucketExists = await checkBucketExists(BUCKET_ATHENA_NAME)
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
