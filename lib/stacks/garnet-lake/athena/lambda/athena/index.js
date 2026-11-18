const { AthenaClient, CreateWorkGroupCommand, UpdateWorkGroupCommand, DeleteWorkGroupCommand } = require("@aws-sdk/client-athena")
const { GlueClient, CreateDatabaseCommand, GetDatabaseCommand, DeleteDatabaseCommand } = require("@aws-sdk/client-glue")
const { CloudFormationClient, DescribeStacksCommand } = require("@aws-sdk/client-cloudformation")
const cfn = new CloudFormationClient()
const athena = new AthenaClient()
const glue = new GlueClient()
const BUCKET_NAME_ATHENA = process.env.BUCKET_NAME_ATHENA
const CATALOG_ID = process.env.CATALOG_ID
const GLUEDB_NAME = process.env.GLUEDB_NAME
const PURGE_ON_DELETE = process.env.PURGE_ON_DELETE

// CloudFormation also sends Delete when it replaces this resource or rolls back
// an update. Data is only removed when the stack itself is being deleted.
const stackIsBeingDeleted = async (stackId) => {
    const { Stacks } = await cfn.send(new DescribeStacksCommand({ StackName: stackId }))
    console.log(`Stack status: ${Stacks[0].StackStatus}`)
    return Stacks[0].StackStatus === 'DELETE_IN_PROGRESS'
}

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
            // AlreadyExistsException: the database of an earlier deployment. Whatever else
            // Glue answers (Lake Formation may refuse the create of a database that exists),
            // the deployment only succeeds with the database there: reported as a success
            // without it, the lake's queries fail later and every deployment hides it again
            if (e.name !== 'AlreadyExistsException') {
                const exists = await glue.send(new GetDatabaseCommand({ CatalogId: CATALOG_ID, Name: GLUEDB_NAME }))
                    .then(() => true, () => false)
                if (!exists) {
                    throw e
                }
            }
            console.log(e.message)
        }

        return true
    }

    if (request_type == 'delete') {
        // Kept unless the deployment set destroy_data. Never fail the stack deletion here
        let purge = false
        if (PURGE_ON_DELETE === 'true') {
            try {
                purge = await stackIsBeingDeleted(event.StackId)
            } catch (e) {
                console.log(`Could not read the stack status: ${e.name} ${e.message}`)
            }
        }
        if (!purge) {
            console.log('Keeping the garnet workgroup and Glue database')
            return true
        }
        // Each is deleted on its own: one that fails does not keep the other
        // (the destroy lists what is left)
        try {
            await athena.send(new DeleteWorkGroupCommand({ WorkGroup: 'garnet', RecursiveDeleteOption: true }))
            console.log('Deleted the garnet workgroup')
        } catch (e) {
            console.log(`Could not delete the garnet workgroup: ${e.name} ${e.message}`)
        }
        try {
            await glue.send(new DeleteDatabaseCommand({ CatalogId: CATALOG_ID, Name: GLUEDB_NAME }))
            console.log(`Deleted the Glue database ${GLUEDB_NAME}`)
        } catch (e) {
            console.log(`Could not delete the Glue database ${GLUEDB_NAME}: ${e.name} ${e.message}`)
        }
        return true
    }
}