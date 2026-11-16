import { Aws, CustomResource, Duration, Names, RemovalPolicy } from "aws-cdk-lib";
import { Runtime, Function, Code, Architecture } from "aws-cdk-lib/aws-lambda";
import { Construct } from "constructs";
import { Parameters } from "../../../../configuration";
import { PolicyStatement} from "aws-cdk-lib/aws-iam";
import { Provider } from "aws-cdk-lib/custom-resources";
import { CfnDeliveryStream } from "aws-cdk-lib/aws-kinesisfirehose";
import { LogGroup, RetentionDays } from "aws-cdk-lib/aws-logs";
import {garnet_bucket, garnet_bucket_athena, garnet_nomenclature } from '../../../../constants'

export interface GarnetBucketProps {

  }


export class GarnetBucket extends Construct {
    public readonly bucket_name: string
    constructor(scope: Construct, id: string, props: GarnetBucketProps) {
        super(scope, id)


      const garnet_bucket_arns = [`arn:aws:s3:::${garnet_bucket}`, `arn:aws:s3:::${garnet_bucket_athena}`]

      // CUSTOM RESOURCE WITH A LAMBDA THAT WILL CREATE GARNET BUCKET AND ATHENA RESULTS BUCKET IF NOT EXISTS
      const lambda_bucket_logs = new LogGroup(this, 'LambdaBucketCreateFunctionLogs', {
        retention: RetentionDays.ONE_MONTH,
        removalPolicy: RemovalPolicy.DESTROY
    })
      
      const lambda_bucket_path = `${__dirname}/lambda/bucketCreate`
      const lambda_bucket = new Function(this, 'BucketCreateFunction', {
            functionName: garnet_nomenclature.garnet_utils_bucket_create_lambda,
            description: 'Garnet Utils - Function that creates Garnet Bucket if it does not exist',
            runtime: Runtime.NODEJS_24_X,
            code: Code.fromAsset(lambda_bucket_path),
            handler: 'index.handler',
            timeout: Duration.seconds(50),
            logGroup: lambda_bucket_logs, 
            architecture: Architecture.ARM_64,
            environment: {
              BUCKET_NAME: garnet_bucket,
              BUCKET_ATHENA_NAME: garnet_bucket_athena,
              ACCOUNT_ID: Aws.ACCOUNT_ID,
              PURGE_ON_DELETE: String(Parameters.destroy_data === true)
            }
      })

      lambda_bucket.node.addDependency(lambda_bucket_logs)

      // Lets the delete handler tell a stack deletion from a replacement or rollback
      lambda_bucket.addToRolePolicy(new PolicyStatement({
          actions: ["cloudformation:DescribeStacks"],
          resources: [Aws.STACK_ID]
      }))

      lambda_bucket.addToRolePolicy(new PolicyStatement({
          actions: [
            "s3:CreateBucket",
            "s3:PutMetricsConfiguration",
            "s3:HeadBucket",
            "s3:ListBucket",
            "s3:PutEncryptionConfiguration",
            "s3:PutBucketPublicAccessBlock"
            ],
          resources: garnet_bucket_arns
      }))


      const lambda_bucket_check_logs = new LogGroup(this, 'LambdaBucketCheckFunctionLogs', {
        retention: RetentionDays.ONE_MONTH,
        removalPolicy: RemovalPolicy.DESTROY
    })

      const lambda_bucket_check_path = `${__dirname}/lambda/bucketCheck`
      const lambda_bucket_check = new Function(this, 'BucketCheckFunction', {
            functionName: `garnet-utils-bucket-check-lambda`,
            description: 'Garnet Utils - Function that check if Garnet Bucket exists',
            runtime: Runtime.NODEJS_24_X,
            code: Code.fromAsset(lambda_bucket_check_path),
            handler: 'index.handler',
            timeout: Duration.seconds(50),
            logGroup: lambda_bucket_check_logs, 
            architecture: Architecture.ARM_64,
            environment: {
              BUCKET_NAME: garnet_bucket,
              BUCKET_ATHENA_NAME: garnet_bucket_athena,
              ACCOUNT_ID: Aws.ACCOUNT_ID,
              PURGE_ON_DELETE: String(Parameters.destroy_data === true)
            }
      })

      lambda_bucket_check.node.addDependency(lambda_bucket_check_logs)

      // Only a deployment with destroy_data can delete the data lake
      if (Parameters.destroy_data === true) {
        lambda_bucket_check.addToRolePolicy(new PolicyStatement({
            actions: ["s3:ListBucketVersions", "s3:DeleteBucket", "s3:PutLifecycleConfiguration"],
            resources: garnet_bucket_arns
        }))
        lambda_bucket_check.addToRolePolicy(new PolicyStatement({
            actions: ["s3:DeleteObject", "s3:DeleteObjectVersion"],
            resources: garnet_bucket_arns.map(arn => `${arn}/*`)
        }))
      }

      lambda_bucket_check.addToRolePolicy(new PolicyStatement({
          actions: [
            "s3:HeadBucket",
            "s3:ListBucket"
            ],
          resources: garnet_bucket_arns
      }))

      

     const bucket_provider_log = new LogGroup(this, 'LambdaCustomBucketProviderLogs', {
      retention: RetentionDays.ONE_MONTH,
      // logGroupName: `garnet-provider-custom-bucket-lambda-cw-logs`,
      removalPolicy: RemovalPolicy.DESTROY
      })

      const bucket_provider = new Provider(this, 'CustomBucketProvider', {
        onEventHandler: lambda_bucket,
        isCompleteHandler: lambda_bucket_check,
        // Longer than the purge deadline in the completion handler, so a large
        // data lake never fails the stack deletion
        totalTimeout: Duration.hours(1),
        providerFunctionName:  garnet_nomenclature.garnet_utils_bucket_provider,
        logGroup: bucket_provider_log
      }) 

    bucket_provider.node.addDependency(bucket_provider_log)
    
     const bucket_resource = new CustomResource(this, 'CustomBucketProviderResource', {
          serviceToken: bucket_provider.serviceToken,
          properties: {
            // Changing this value makes CloudFormation send an Update event, so
            // existing deployments re-run the ownership check on upgrade
            ownership_check: 'v1',
            expected_bucket_owner: Aws.ACCOUNT_ID
          }
      })

    this.bucket_name = bucket_resource.getAtt('bucket_name').toString()

    }
}