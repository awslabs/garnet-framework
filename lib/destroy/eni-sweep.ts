import { Aws, CustomResource, Duration, RemovalPolicy } from "aws-cdk-lib"
import { ISecurityGroup, IVpc } from "aws-cdk-lib/aws-ec2"
import { PolicyStatement } from "aws-cdk-lib/aws-iam"
import { Architecture, Code, Function, Runtime } from "aws-cdk-lib/aws-lambda"
import { LogGroup, RetentionDays } from "aws-cdk-lib/aws-logs"
import { Provider } from "aws-cdk-lib/custom-resources"
import { Construct } from "constructs"

export interface LambdaEniSweepProps {
  readonly vpc: IVpc
  /** The security group every Garnet VPC function uses */
  readonly security_group: ISecurityGroup
}

/**
 * Deletes the network interfaces Lambda leaves behind, just before the security
 * group they belong to is deleted.
 *
 * Lambda deletes a VPC function's interfaces with the function's own role. A
 * function detached at the start of the deletion (see VpcLambdaRelease) is
 * deleted in seconds, then its role, so Lambda can no longer delete them: they
 * stay "available" and the group cannot be deleted. This resource depends on the
 * group, so CloudFormation deletes it first. It deletes those interfaces and
 * waits for the ones Lambda still holds.
 */
export class LambdaEniSweep extends Construct {
  constructor(scope: Construct, id: string, props: LambdaEniSweepProps) {
    super(scope, id)

    const log = new LogGroup(this, 'Logs', { retention: RetentionDays.ONE_MONTH, removalPolicy: RemovalPolicy.DESTROY })
    const code = Code.fromAsset(`${__dirname}/lambda/eniSweep`)
    const common = {
      runtime: Runtime.NODEJS_24_X,
      architecture: Architecture.ARM_64,
      code,
      timeout: Duration.minutes(1),
      logGroup: log,
      environment: { SECURITY_GROUP_ID: props.security_group.securityGroupId }
    }
    const on_event = new Function(this, 'OnEvent', { ...common,
      functionName: 'garnet-utils-eni-sweep-lambda',
      description: 'Garnet Utils - Reads whether the stack is being deleted',
      handler: 'index.onEvent' })
    const is_complete = new Function(this, 'IsComplete', { ...common,
      functionName: 'garnet-utils-eni-sweep-check-lambda',
      description: 'Garnet Utils - Deletes the network interfaces Lambda left in the Garnet security group',
      handler: 'index.isComplete' })
    for (const fn of [on_event, is_complete]) fn.node.addDependency(log)

    on_event.addToRolePolicy(new PolicyStatement({ actions: ['cloudformation:DescribeStacks'], resources: [Aws.STACK_ID] }))
    // Describe calls cannot be scoped to a resource
    is_complete.addToRolePolicy(new PolicyStatement({ actions: ['ec2:DescribeNetworkInterfaces'], resources: ['*'] }))
    is_complete.addToRolePolicy(new PolicyStatement({
      actions: ['ec2:DeleteNetworkInterface'],
      resources: [`arn:aws:ec2:${Aws.REGION}:${Aws.ACCOUNT_ID}:network-interface/*`],
      conditions: { ArnEquals: { 'ec2:Vpc': `arn:aws:ec2:${Aws.REGION}:${Aws.ACCOUNT_ID}:vpc/${props.vpc.vpcId}` } }
    }))

    const provider_log = new LogGroup(this, 'ProviderLogs', { retention: RetentionDays.ONE_MONTH, removalPolicy: RemovalPolicy.DESTROY })
    const provider = new Provider(this, 'Provider', {
      onEventHandler: on_event,
      isCompleteHandler: is_complete,
      queryInterval: Duration.seconds(20),
      // The handler gives up after 40 minutes so the deletion always carries on
      totalTimeout: Duration.minutes(50),
      providerFunctionName: 'garnet-utils-eni-sweep-provider',
      logGroup: provider_log
    })
    provider.node.addDependency(provider_log)

    const resource = new CustomResource(this, 'Resource', { serviceToken: provider.serviceToken })
    resource.node.addDependency(props.security_group)
  }
}
