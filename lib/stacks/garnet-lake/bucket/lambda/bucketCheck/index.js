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
        // Never fail the stack deletion over the purge
        try {
            if (Date.now() - Number(data.purge_started) > PURGE_DEADLINE_MS) {
                await expireBucket(BUCKET_NAME)
                await expireBucket(BUCKET_ATHENA_NAME)
                return { IsComplete: true }
            }
            const until = Date.now() + BATCH_MS
            const lake_gone = await purgeBucket(BUCKET_NAME, until)
            const athena_gone = lake_gone && await purgeBucket(BUCKET_ATHENA_NAME, until)
            return { IsComplete: lake_gone && athena_gone }
        } catch (error) {
            console.error('Purge failed, keeping what is left:', error)
            return { IsComplete: true }
        }
    }

    try {
        const mainBucketExists = await checkBucketExists(BUCKET_NAME)
        const athenaBucketExists = await checkBucketExists(BUCKET_ATHENA_NAME)
        return {
            IsComplete: mainBucketExists && athenaBucketExists
        }
    } catch (error) {
        console.error('Error in isComplete handler:', error);
        throw error
    }
};
