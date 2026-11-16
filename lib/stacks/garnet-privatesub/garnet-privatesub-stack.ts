import { Aws, CfnOutput, CustomResource, Duration, Names, NestedStack, NestedStackProps, RemovalPolicy } from "aws-cdk-lib"
import { EndpointType, LambdaRestApi } from "aws-cdk-lib/aws-apigateway"
import { InterfaceVpcEndpoint, Peer, Port, SecurityGroup, Vpc } from "aws-cdk-lib/aws-ec2"
import { AnyPrincipal, Effect, Policy, PolicyDocument, PolicyStatement, Role, ServicePrincipal } from "aws-cdk-lib/aws-iam"
import { Architecture, Code, Function, LayerVersion, Runtime } from "aws-cdk-lib/aws-lambda"
import { Construct } from "constructs"
import { garnet_constant, garnet_nomenclature } from "../../../constants"
import { CfnTopicRule } from "aws-cdk-lib/aws-iot"
import { CfnDeliveryStream } from "aws-cdk-lib/aws-kinesisfirehose"
import { Bucket } from "aws-cdk-lib/aws-s3"
import { LogGroup, RetentionDays } from "aws-cdk-lib/aws-logs"
import { Provider } from "aws-cdk-lib/custom-resources"
import { SqsEventSource } from "aws-cdk-lib/aws-lambda-event-sources"
import { Queue } from "aws-cdk-lib/aws-sqs"
import { deployment_params } from "../../../architecture"

export interface GarnetPrivateSubProps extends NestedStackProps{
    vpc: Vpc, 
    bucket_name: string
  }
  
  export class GarnetPrivateSub extends NestedStack {
  
    public readonly private_sub_endpoint: string
  
    constructor(scope: Construct, id: string, props: GarnetPrivateSubProps) {
      super(scope, id)

          // LAMBDA LAYER (SHARED LIBRARIES)
        const layer_lambda_path = `./lib/layers`;
        const layer_lambda = new LayerVersion(this, "LayerLambda", {
          code: Code.fromAsset(layer_lambda_path),
          compatibleRuntimes: [Runtime.NODEJS_24_X],
        })

        // SECURITY GROUP
        const sg_garnet_vpc_endpoint = new SecurityGroup(this, 'PrivateSubSecurityGroup', {
            securityGroupName: `garnet-private-sub-endpoint-sg`,
            vpc: props.vpc,
            allowAllOutbound: true
        })
        // The broker delivers notifications from inside the VPC
        sg_garnet_vpc_endpoint.addIngressRule(Peer.ipv4(props.vpc.vpcCidrBlock), Port.tcp(443), 'Private subscription API from inside the VPC')

        // VPC ENDPOINT  
        const vpc_endpoint = new InterfaceVpcEndpoint(this, 'GarnetPrivateSubEndpoint', {
            vpc: props.vpc,
            service: {
            name: `com.amazonaws.${Aws.REGION}.execute-api`,
            port: 443
            },
            privateDnsEnabled: true,
            securityGroups: [sg_garnet_vpc_endpoint]
        })

        // LAMBDA 
        const lambda_garnet_private_sub_log = new LogGroup(this, 'LambdaGarnetSubFunctionLogs', {
          retention: RetentionDays.ONE_MONTH,
          // logGroupName: `garnet-private-sub-lambda-cw-logs`,
          removalPolicy: RemovalPolicy.DESTROY
      })
        const lambda_garnet_private_sub_path = `${__dirname}/lambda/garnetSub`
        const lambda_garnet_private_sub = new Function(this, 'LambdaGarnetSubFunction', {
        functionName: garnet_nomenclature.garnet_private_sub_lambda, 
        logGroup: lambda_garnet_private_sub_log,
        description: 'Garnet Private Sub - Function for the private subscription',
            runtime: Runtime.NODEJS_24_X,
            layers: [layer_lambda],
            code: Code.fromAsset(lambda_garnet_private_sub_path),
            handler: 'index.handler',
            timeout: Duration.seconds(50),
            architecture: Architecture.ARM_64,
            environment: {
            AWSIOTREGION: Aws.REGION
            }
        })
        lambda_garnet_private_sub.node.addDependency(lambda_garnet_private_sub_log)
        lambda_garnet_private_sub.addToRolePolicy(new PolicyStatement({
            actions: ["iot:Publish"],
            resources: [
                `arn:aws:iot:${Aws.REGION}:${Aws.ACCOUNT_ID}:topic/garnet/subscriptions/*`,
            ]
        }))

        // POLICY FOR API 
        const api_policy = new PolicyDocument({
            statements: [
            new PolicyStatement({
                principals: [new AnyPrincipal],
                actions: ['execute-api:Invoke'],
                resources: ['execute-api:/*'],
                effect: Effect.DENY,
                conditions: {
                StringNotEquals: {
                    "aws:SourceVpce": vpc_endpoint.vpcEndpointId
                }
                }
            }),
            new PolicyStatement({
                principals: [new AnyPrincipal],
                actions: ['execute-api:Invoke'],
                resources: ['execute-api:/*'],
                effect: Effect.ALLOW
            })
            ]
        })

        const api_private_sub = new LambdaRestApi(this, 'ApiPrivateSub', {
            restApiName:'garnet-private-sub-endpoint-api',
            endpointTypes: [EndpointType.PRIVATE], 
            handler: lambda_garnet_private_sub,
            policy: api_policy,
            description: "Garnet Private Endpoint for Subscriptions",
            deployOptions: {
              stageName: "privatesub"
            }
        })

        this.private_sub_endpoint = api_private_sub.url
        
        new CfnOutput(this, 'ApiEndpoint', {
        value: api_private_sub.url,
        description: 'Private API Endpoint for Subscriptions'
        })


         // KINESIS FIREHOSE TO DATALAKE BUCKET 

    // DATALAKE BUCKET
    const bucket = Bucket.fromBucketName(this, "GarnetBucket", props.bucket_name)


    // ROLE THAT GRANTS ACCESS TO FIREHOSE TO READ/WRITE BUCKET
    const role_firehose = new Role(this, "FirehoseRole", {
      assumedBy: new ServicePrincipal("firehose.amazonaws.com"),
    });
    // What Firehose needs to deliver to S3, per its documentation. grantReadWrite
    // would also let it delete objects from the data lake
    role_firehose.addToPolicy(new PolicyStatement({
      actions: ["s3:AbortMultipartUpload", "s3:GetBucketLocation", "s3:GetObject", "s3:ListBucket",
        "s3:ListBucketMultipartUploads", "s3:PutObject"],
      resources: [bucket.bucketArn, bucket.arnForObjects('*')]
    }))

    // Cross-account S3 access needs an Allow on both sides, and an attacker who
    // owns a bucket with the Garnet name controls the bucket-policy side. This
    // explicit Deny keeps Firehose from writing to any bucket outside this account.
    role_firehose.addToPolicy(new PolicyStatement({
      effect: Effect.DENY,
      actions: ["s3:*"],
      resources: ["*"],
      conditions: {
        StringNotEquals: { "aws:ResourceAccount": Aws.ACCOUNT_ID }
      }
    }))
      
    // KINESIS FIREHOSE DELIVERY STREAM
    const kinesis_firehose = new CfnDeliveryStream( this, "GarnetFirehose", {
        deliveryStreamName: garnet_nomenclature.garnet_sub_firehose_stream,
        deliveryStreamType: "DirectPut",
        extendedS3DestinationConfiguration: {
          bucketArn: bucket.bucketArn,
          roleArn: role_firehose.roleArn,
          bufferingHints: {
            intervalInSeconds: 60,
            sizeInMBs: 64,
          },
          processingConfiguration: {
            enabled: true,
            processors: [
              {
                type: "MetadataExtraction",
                parameters: [
                  {
                    parameterName: "MetadataExtractionQuery",
                    parameterValue: "{type:.type}",
                  },
                  {
                    parameterName: "JsonParsingEngine",
                    parameterValue: "JQ-1.6",
                  },
                ],
              },
            ],
          },
          dynamicPartitioningConfiguration: {
            enabled: true,
          },
          prefix: `type=!{partitionKeyFromQuery:type}/dt=!{timestamp:yyyy}-!{timestamp:MM}-!{timestamp:dd}-!{timestamp:HH}/`,
          errorOutputPrefix: `type=!{firehose:error-output-type}/dt=!{timestamp:yyy}-!{timestamp:MM}-!{timestamp:dd}-!{timestamp:HH}/`,
        },
      }
    )

        // IOT RULE THAT LISTENS TO SUBSCRIPTIONS AND PUSH TO FIREHOSE
        const iot_rule_sub_name = garnet_nomenclature.garnet_subscriptions_rule
  
        const iot_rule_sub_role = new Role(this, "RoleGarnetIotRuleIngestion", {
          assumedBy: new ServicePrincipal("iot.amazonaws.com"),
        })

        const iot_rule_sub_policy = new Policy(this, 'PolicyGarnetIotRuleIngestion', {
          statements: [
            new PolicyStatement({
              resources: [ `${kinesis_firehose.attrArn}` ],
              actions: [
                "firehose:DescribeDeliveryStream",
                "firehose:ListDeliveryStreams",
                "firehose:ListTagsForDeliveryStream",
                "firehose:PutRecord",
                "firehose:PutRecordBatch",
              ]
            })
          ]
        })

        iot_rule_sub_role.attachInlinePolicy(iot_rule_sub_policy)
        // Firehose validates its role when the stream is created, and the rule needs
        // its policy to deliver, so both wait for their policies
        kinesis_firehose.node.addDependency(role_firehose)

        const iot_rule_sub = new CfnTopicRule(this, "IotRuleSub", {
            ruleName: iot_rule_sub_name, 
            topicRulePayload: {
            awsIotSqlVersion: "2016-03-23",
            ruleDisabled: false,
            sql: `SELECT * FROM 'garnet/subscriptions/+'`,
            actions: [
                {
                firehose: {
                    deliveryStreamName: kinesis_firehose.ref,
                    roleArn: iot_rule_sub_role.roleArn,
                    separator: "\n",
                },
                },
            ],
            },
        })
        iot_rule_sub.node.addDependency(iot_rule_sub_policy)



        // NEW PRIVATE SQS BASED PRIVATE SUB

       // garnet_scorpiobroker_private_notification_queue

       // HERE A CUSTOM RESOURCE THAT CHECK IF SQS EXISTS IF NOT THEN CREATE IT AND GIVE BACK THE QUEUE ARN. 
        // CUSTOM RESOURCE WITH A LAMBDA THAT WILL CREATE SQS PRIVATE NOTIFICATION QUEUE IF IT DOES NOT EXIST

         const lambda_sqs_create_logs = new LogGroup(this, 'LambdaSqsCreateFunctionLogs', {
            retention: RetentionDays.ONE_MONTH,
            removalPolicy: RemovalPolicy.DESTROY
        })
          
        const lambda_sqs_private_notification_path = `${__dirname}/lambda/sqsCreate`
        const lambda_sqs_private_notification_lambda = new Function(this, 'SqsPrivateNotificationCreateFunction', {
              functionName: garnet_nomenclature.garnet_scorpiobroker_private_notification_lambda,
              description: 'Garnet Utils - Function that creates SQS private notification Queue if it does not already exist',
              runtime: Runtime.NODEJS_24_X,
              code: Code.fromAsset(lambda_sqs_private_notification_path),
              logGroup: lambda_sqs_create_logs, 
              handler: 'index.handler',
              timeout: Duration.seconds(30),
              architecture: Architecture.ARM_64,
              environment: {
                  QUEUE_NAME: garnet_nomenclature.garnet_scorpiobroker_private_notification_queue
              }
        })


          lambda_sqs_private_notification_lambda.addToRolePolicy(new PolicyStatement({
              actions: [
                "sqs:CreateQueue",
                "sqs:GetQueueUrl",
                "sqs:GetQueueAttributes"
                ],
              resources: [`arn:aws:sqs:${Aws.REGION}:${Aws.ACCOUNT_ID}:garnet-*`] 
          }))

           lambda_sqs_private_notification_lambda.node.addDependency(lambda_sqs_create_logs)


        // CHECK QUEUE


          const lambda_sqs_private_check_logs = new LogGroup(this, 'LambdaSqsCheckFunctionLogs', {
            retention: RetentionDays.ONE_MONTH,
            removalPolicy: RemovalPolicy.DESTROY
        })

          const lambda_sqs_private_check_path = `${__dirname}/lambda/sqsCheck`
          const lambda_sqs_private_check = new Function(this, 'SqsPrivateCheckFunction', {
                functionName: `garnet-utils-sqs-check-lambda`,
                description: 'Garnet Utils - Function that check if SQS Private Queue exists',
                runtime: Runtime.NODEJS_24_X,
                code: Code.fromAsset(lambda_sqs_private_check_path),
                handler: 'index.handler',
                timeout: Duration.seconds(50),
                logGroup: lambda_sqs_private_check_logs, 
                architecture: Architecture.ARM_64,
                environment: {
                  QUEUE_NAME: garnet_nomenclature.garnet_scorpiobroker_private_notification_queue
                }
          })

          lambda_sqs_private_check.node.addDependency(lambda_sqs_private_check_logs)

          lambda_sqs_private_check.addToRolePolicy(new PolicyStatement({
              actions: [
                "sqs:GetQueueUrl",
                "sqs:GetQueueAttributes"
                ],
              resources: [`arn:aws:sqs:${Aws.REGION}:${Aws.ACCOUNT_ID}:garnet-*`] 
          }))

        

       const sqs_private_provider_log = new LogGroup(this, 'LambdaCustomSqsNotificationProviderLogs', {
        retention: RetentionDays.ONE_MONTH,
        // logGroupName: `garnet-provider-custom-bucket-lambda-cw-logs`,
        removalPolicy: RemovalPolicy.DESTROY
        })

        const sqs_private_provider = new Provider(this, 'CustomSqsProvider', {
          onEventHandler: lambda_sqs_private_notification_lambda,
          isCompleteHandler: lambda_sqs_private_check,
          providerFunctionName:  garnet_nomenclature.garnet_utils_sqs_notification_provider,
          logGroup: sqs_private_provider_log,
        }) 

      sqs_private_provider.node.addDependency(sqs_private_provider_log)
      
       const sqs_private_resource = new CustomResource(this, 'CustomSqsNotificationResource', {
            serviceToken: sqs_private_provider.serviceToken,
        })

      const sqs_name = sqs_private_resource.getAtt('queue_name').toString()

        // LAMBDA SUB PRIVATE
        const lambda_garnet_sqs_private_sub_log = new LogGroup(this, 'LambdaGarnetSqsSubFunctionLogs', {
          retention: RetentionDays.ONE_MONTH,
          // logGroupName: `garnet-private-sub-lambda-cw-logs`,
          removalPolicy: RemovalPolicy.DESTROY
      })
        const lambda_garnet_sqs_private_sub_path = `${__dirname}/lambda/garnetSubSqs`
        const lambda_garnet_sqs_private_sub = new Function(this, 'LambdaGarnetSubSqsFunction', {
        functionName: garnet_nomenclature.garnet_private_sub_sqs_lambda, 
        logGroup: lambda_garnet_sqs_private_sub_log,
        description: 'Garnet Private Sub - Function for the private subscription from SQS',
            runtime: Runtime.NODEJS_24_X,
            layers: [layer_lambda],
            code: Code.fromAsset(lambda_garnet_sqs_private_sub_path),
            handler: 'index.handler',
            timeout: Duration.seconds(25),
            architecture: Architecture.ARM_64,
            // Notifications are transformed and published concurrently per batch
            memorySize: 512,
            environment: {
            AWSIOTREGION: Aws.REGION
            }
        })
        lambda_garnet_sqs_private_sub.node.addDependency(lambda_garnet_sqs_private_sub_log)
        lambda_garnet_sqs_private_sub.addToRolePolicy(new PolicyStatement({
            actions: ["iot:Publish"],
            resources: [
                `arn:aws:iot:${Aws.REGION}:${Aws.ACCOUNT_ID}:topic/garnet/subscriptions/*`,
            ]
        }))



        const sqs_private_queue = Queue.fromQueueArn(this, `SqsPrivateQueue`, `arn:aws:sqs:${Aws.REGION}:${Aws.ACCOUNT_ID}:${sqs_name}`)

        sqs_private_queue.node.addDependency(sqs_private_resource)

                lambda_garnet_sqs_private_sub.addToRolePolicy(
          new PolicyStatement({
            actions: [
              "sqs:ReceiveMessage",
              "sqs:DeleteMessage",
              "sqs:GetQueueAttributes",
            ],
            resources: [`${sqs_private_queue.queueArn}`],
          })
        )

        lambda_garnet_sqs_private_sub.addEventSource(
                  new SqsEventSource(sqs_private_queue, {
                    batchSize: deployment_params.lambda_broker_batch_size,
                    maxBatchingWindow: Duration.seconds(deployment_params.lambda_broker_batch_window),
                    maxConcurrency: deployment_params.lambda_broker_concurent_sqs,
                    // Redeliver only the notifications that failed to publish
                    reportBatchItemFailures: true
                  })
            )


    }
  }
