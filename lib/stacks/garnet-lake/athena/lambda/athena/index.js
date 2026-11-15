const { AthenaClient, CreateWorkGroupCommand, UpdateWorkGroupCommand } = require("@aws-sdk/client-athena")
const { GlueClient, CreateDatabaseCommand } = require("@aws-sdk/client-glue")
const athena = new AthenaClient()
const glue = new GlueClient()
const BUCKET_NAME_ATHENA = process.env.BUCKET_NAME_ATHENA
const CATALOG_ID = process.env.CATALOG_ID
const GLUEDB_NAME = process.env.GLUEDB_NAME

exports.handler = async (event) => {
    console.log(event)
    let request_type = event['RequestType'].toLowerCase()
    if (request_type=='create' || request_type == 'update') {

        // ExpectedBucketOwner makes Athena refuse to write query results to the
        // results bucket unless this account owns it
        try {
            await athena.send(
                new CreateWorkGroupCommand({
                    Name: 'garnet',
                    Configuration: {
                        ResultConfiguration: { 
                            OutputLocation: `s3://${BUCKET_NAME_ATHENA}`,
                            ExpectedBucketOwner: CATALOG_ID
                        }
                    }
                })
            )        
        } catch (e) {
            // Any other failure is real, for example a results bucket owned by
            // another account, which Athena rejects when ExpectedBucketOwner is set
            if (!/already (been )?(created|exists)/i.test(e.message || '')) {
                throw e
            }
            // The workgroup exists from an earlier deployment: apply the same
            // settings to it. Errors here fail the deployment.
            console.log(e.message)
            await athena.send(
                new UpdateWorkGroupCommand({
                    WorkGroup: 'garnet',
                    ConfigurationUpdates: {
                        ResultConfigurationUpdates: {
                            OutputLocation: `s3://${BUCKET_NAME_ATHENA}`,
                            ExpectedBucketOwner: CATALOG_ID
                        }
                    }
                })
            )
            console.log('Updated existing garnet workgroup')
        }

        try {
            await glue.send(
                new CreateDatabaseCommand({
                    CatalogId: CATALOG_ID, 
                    DatabaseInput: {
                        Name: GLUEDB_NAME
                    }
                })
            )        
        } catch (e) {
            console.log(e.message)
        }

        return true
    }
}