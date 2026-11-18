import { Aws, CustomResource, Duration, RemovalPolicy } from "aws-cdk-lib"
import { PolicyStatement } from "aws-cdk-lib/aws-iam"
import { LogGroup, RetentionDays } from "aws-cdk-lib/aws-logs"
import { Provider } from "aws-cdk-lib/custom-resources"
import { Construct } from "constructs"
import { Runtime, Function, Code, Architecture } from "aws-cdk-lib/aws-lambda"
import { garnet_bucket_athena, garnet_constant } from "../../../../constants"
import { Parameters } from "../../../../configuration"

export interface GarnetDataLakeAthenaProps {

  }


export class GarnetDataLakeAthena extends Construct {


    constructor(scope: Construct, id: string, props: GarnetDataLakeAthenaProps) {
        super(scope, id)

         // CUSTOM RESOURCE WITH A LAMBDA THAT WILL CREATE ATHENA WORKGROUP AND GLUE DB
  const lambda_athena_log = new LogGroup(this, 'LambdaAthenaFunctionLogs', {
    retention: RetentionDays.ONE_MONTH,
    // logGroupName: `garnet-lake-athena-lambda-cw-logs`,
    removalPolicy: RemovalPolicy.DESTROY
  })
  const lambda_athena_path = `${__dirname}/lambda/athena`
  const lambda_athena = new Function(this, 'AthenaFunction', {
        functionName: `garnet-lake-athena-lambda`,
        description: 'Garnet Lake  - Function that creates Athena resources',
        logGroup: lambda_athena_log,
        runtime: Runtime.NODEJS_24_X,
        code: Code.fromAsset(lambda_athena_path),
        handler: 'index.handler',
        timeout: Duration.seconds(50),
        architecture: Architecture.ARM_64,
        environment: {
          BUCKET_NAME_ATHENA: garnet_bucket_athena,
          CATALOG_ID: Aws.ACCOUNT_ID,
          GLUEDB_NAME: garnet_constant.gluedbName,
          PURGE_ON_DELETE: String(Parameters.destroy_data === true)
        }
  })
  lambda_athena.node.addDependency(lambda_athena_log)
  lambda_athena.addToRolePolicy(new PolicyStatement({
      actions: [
          "athena:CreateWorkGroup",
          "athena:UpdateWorkGroup"
      ],
      resources: [`arn:aws:athena:${Aws.REGION}:${Aws.ACCOUNT_ID}:workgroup/garnet`]
      }))
  // With ExpectedBucketOwner set, Athena checks the results bucket's owner with the
  // caller's credentials. Without this, Create and Update fail once the bucket exists.
  // A bucket owned by another account is still rejected.
  lambda_athena.addToRolePolicy(new PolicyStatement({
      actions: [
          "s3:GetBucketLocation"
      ],
      resources: [`arn:aws:s3:::${garnet_bucket_athena}`]
      }))
  lambda_athena.addToRolePolicy(new PolicyStatement({
      actions: [
          "glue:CreateDatabase"
      ],
      resources: ["*"] 
      }))
  // To tell a refused create from a database that is already there
  lambda_athena.addToRolePolicy(new PolicyStatement({
      actions: ["glue:GetDatabase"],
      resources: [
          `arn:aws:glue:${Aws.REGION}:${Aws.ACCOUNT_ID}:catalog`,
          `arn:aws:glue:${Aws.REGION}:${Aws.ACCOUNT_ID}:database/${garnet_constant.gluedbName}`
      ]
  }))
  // Lets the delete handler tell a stack deletion from a replacement or rollback
  lambda_athena.addToRolePolicy(new PolicyStatement({
      actions: ["cloudformation:DescribeStacks"],
      resources: [Aws.STACK_ID]
      }))
  // Only a deployment with destroy_data can delete the workgroup and the database
  if (Parameters.destroy_data === true) {
    lambda_athena.addToRolePolicy(new PolicyStatement({
        actions: ["athena:DeleteWorkGroup"],
        resources: [`arn:aws:athena:${Aws.REGION}:${Aws.ACCOUNT_ID}:workgroup/garnet`]
        }))
    lambda_athena.addToRolePolicy(new PolicyStatement({
        actions: ["glue:DeleteDatabase", "glue:GetTables", "glue:DeleteTable", "glue:BatchDeleteTable",
          "glue:GetPartitions", "glue:BatchDeletePartition", "glue:DeletePartition"],
        resources: [
          `arn:aws:glue:${Aws.REGION}:${Aws.ACCOUNT_ID}:catalog`,
          `arn:aws:glue:${Aws.REGION}:${Aws.ACCOUNT_ID}:database/${garnet_constant.gluedbName}`,
          `arn:aws:glue:${Aws.REGION}:${Aws.ACCOUNT_ID}:table/${garnet_constant.gluedbName}/*`,
          `arn:aws:glue:${Aws.REGION}:${Aws.ACCOUNT_ID}:userDefinedFunction/${garnet_constant.gluedbName}/*`
        ]
        }))
  }

  const athena_provider_log = new LogGroup(this, 'LambdaAthenaProviderLogs', {
    retention: RetentionDays.ONE_MONTH,
    // logGroupName: `garnet-provider-custom-athena-lambda-cw-logs`,
    removalPolicy: RemovalPolicy.DESTROY
})

  const athena_provider = new Provider(this, 'AthenaProvider', {
    onEventHandler: lambda_athena,
    providerFunctionName:  `garnet-custom-provider-athena-lambda`,
    logGroup: athena_provider_log
  }) 
  athena_provider.node.addDependency(athena_provider_log)
  const athena_resource = new CustomResource(this, 'CustomBucketAthenaResource', {
      serviceToken: athena_provider.serviceToken,
      properties: {
        // Changing this value makes CloudFormation send an Update event, so
        // existing workgroups get ExpectedBucketOwner on upgrade
        expected_bucket_owner: Aws.ACCOUNT_ID
      }
  })


    }
}