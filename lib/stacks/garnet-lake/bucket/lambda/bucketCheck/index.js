const { S3Client, HeadBucketCommand } = require("@aws-sdk/client-s3");
const s3 = new S3Client()
const BUCKET_NAME = process.env.BUCKET_NAME
const BUCKET_ATHENA_NAME = process.env.BUCKET_ATHENA_NAME
const ACCOUNT_ID = process.env.ACCOUNT_ID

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

exports.handler = async (event) => {
    console.log('IsComplete Check Event:', JSON.stringify(event, null, 2))
    
    const requestType = event.RequestType.toLowerCase()
    
    if (requestType === 'delete') {
        return { IsComplete: true }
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