const { S3Client, CreateBucketCommand, PutBucketMetricsConfigurationCommand, HeadBucketCommand, PutBucketEncryptionCommand, PutPublicAccessBlockCommand } = require("@aws-sdk/client-s3");
const s3 = new S3Client();
const BUCKET_NAME = process.env.BUCKET_NAME;
const BUCKET_ATHENA_NAME = process.env.BUCKET_ATHENA_NAME;
const ACCOUNT_ID = process.env.ACCOUNT_ID;
const PURGE_ON_DELETE = process.env.PURGE_ON_DELETE;
const { CloudFormationClient, DescribeStacksCommand } = require("@aws-sdk/client-cloudformation");
const cfn = new CloudFormationClient();

// CloudFormation also sends Delete when it replaces this resource or rolls back
// an update. Data is only removed when the stack itself is being deleted.
const stackIsBeingDeleted = async (stackId) => {
    const { Stacks } = await cfn.send(new DescribeStacksCommand({ StackName: stackId }));
    console.log(`Stack status: ${Stacks[0].StackStatus}`);
    return Stacks[0].StackStatus === 'DELETE_IN_PROGRESS';
};

// S3 bucket names are global and the Garnet names are derived from the region
// and account ID, so another account can create them first ("bucket sniping").
// Every call below passes ExpectedBucketOwner: S3 then rejects the request with
// 403 unless this account owns the bucket, and Garnet refuses to deploy.

class ForeignBucketError extends Error {
    constructor(bucketName, cause) {
        super(`Bucket ${bucketName} exists but is not owned by account ${ACCOUNT_ID}. ` +
            `Garnet will not use a bucket owned by another account. ` +
            `Check who owns it before deploying again.`);
        this.name = 'ForeignBucketError';
        this.cause = cause;
    }
}

const httpStatus = (error) => error && error.$metadata && error.$metadata.httpStatusCode;

// Returns true if the bucket exists and this account owns it, false if it does
// not exist. Throws for anything else, including a bucket owned by someone else.
const checkOwnedBucketExists = async (bucketName) => {
    try {
        await s3.send(new HeadBucketCommand({ Bucket: bucketName, ExpectedBucketOwner: ACCOUNT_ID }));
        console.log(`Bucket ${bucketName} exists and is owned by ${ACCOUNT_ID}`);
        return true;
    } catch (error) {
        const status = httpStatus(error);
        if (status === 404) {
            console.log(`Bucket ${bucketName} does not exist`);
            return false;
        }
        // 403: the bucket exists but either belongs to another account or
        // denies us. 301: the name exists in another region, which cannot be
        // ours because the region is part of the name. Both mean the name is taken.
        if (status === 403 || status === 301) {
            throw new ForeignBucketError(bucketName, error);
        }
        throw error;
    }
};

// Applied on every run, so buckets created by earlier Garnet versions get
// secured too. Both calls are idempotent. Ownership has already been verified,
// and ExpectedBucketOwner keeps these calls from ever touching a foreign bucket.
const secureBucket = async (bucketName) => {
    try {
        await s3.send(new PutPublicAccessBlockCommand({
            Bucket: bucketName,
            ExpectedBucketOwner: ACCOUNT_ID,
            PublicAccessBlockConfiguration: {
                BlockPublicAcls: true,
                IgnorePublicAcls: true,
                BlockPublicPolicy: true,
                RestrictPublicBuckets: true
            }
        }))
        await s3.send(new PutBucketEncryptionCommand({
            Bucket: bucketName,
            ExpectedBucketOwner: ACCOUNT_ID,
            ServerSideEncryptionConfiguration: {
                Rules: [{
                    ApplyServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' },
                    BucketKeyEnabled: true
                }]
            }
        }))
        console.log(`Applied public access block and default encryption to ${bucketName}`)
    } catch (error) {
        // Never block the deployment on hardening a bucket that already exists
        console.log(`Error securing bucket ${bucketName}:`, error.message)
    }
}

const createBucketIfNotExists = async (bucketName) => {
    const exists = await checkOwnedBucketExists(bucketName);
    if (!exists) {
        try {
            console.log(`Creating bucket ${bucketName}`);
            await s3.send(new CreateBucketCommand({ Bucket: bucketName }));
            console.log(`Successfully created bucket ${bucketName}`);
        } catch (error) {
            if (error.name === 'BucketAlreadyOwnedByYou') {
                console.log(`Bucket ${bucketName} already owned by this account (caught in create)`);
            } else if (error.name === 'BucketAlreadyExists') {
                // Another account created the name between HeadBucket and CreateBucket
                throw new ForeignBucketError(bucketName, error);
            } else {
                throw error;
            }
        }
        // Re-verify ownership after create rather than trusting the create result
        if (!(await checkOwnedBucketExists(bucketName))) {
            throw new Error(`Bucket ${bucketName} still does not exist after CreateBucket`);
        }
    }
    await secureBucket(bucketName);
};

exports.handler = async (event) => {
    console.log('Event:', JSON.stringify(event, null, 2));
    const requestType = event['RequestType'].toLowerCase();

    if (requestType === 'create' || requestType === 'update') {
        if (!ACCOUNT_ID) {
            throw new Error('ACCOUNT_ID is not set, cannot verify bucket ownership');
        }
        try {
            // Create main bucket if it doesn't exist
            await createBucketIfNotExists(BUCKET_NAME);

            // Create Athena bucket if it doesn't exist
            await createBucketIfNotExists(BUCKET_ATHENA_NAME);

            // Set up metrics configuration
            try {
                console.log("Setting up metrics configuration");
                await s3.send(
                    new PutBucketMetricsConfigurationCommand({
                        Bucket: BUCKET_NAME,
                        ExpectedBucketOwner: ACCOUNT_ID,
                        Id: "GarnetBucketMetric",
                        MetricsConfiguration: {
                            Id: "GarnetBucketConfigmMetric"
                        }
                    })
                );
                console.log("Successfully set up metrics configuration");
            } catch (error) {
                console.log("Error setting up metrics configuration:", error.message);
            }

            return {
                Data: {
                    bucket_name: BUCKET_NAME
                }
            };
        } catch (error) {
            console.error('Error in handler:', error);
            throw error;
        }
    } else if (requestType === 'delete') {
        // The buckets hold the data lake, so they stay unless the deployment set
        // destroy_data. The completion handler empties and deletes them.
        let purge = false;
        if (PURGE_ON_DELETE === 'true') {
            // Without the stack status, a replacement or a rollback cannot be told from
            // a deletion: the buckets are kept, as the Athena and network interface
            // resources do, and the stack deletion goes on (the destroy lists them)
            try {
                purge = await stackIsBeingDeleted(event.StackId);
            } catch (error) {
                console.log(`Could not read the stack status, keeping the buckets: ${error.name} ${error.message}`);
            }
        }
        console.log(purge ? 'Stack is being deleted with destroy_data set: purging the buckets' : 'Keeping the buckets');
        return {
            Data: {
                bucket_name: BUCKET_NAME,
                purge: purge ? 'true' : 'false',
                purge_started: String(Date.now())
            }
        };
    }
}
