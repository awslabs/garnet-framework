import { Aws, CustomResource, Duration, RemovalPolicy, Stack } from "aws-cdk-lib"
import { ISecurityGroup, IVpc } from "aws-cdk-lib/aws-ec2"
import { PolicyStatement } from "aws-cdk-lib/aws-iam"
import { Architecture, Code, Function, Runtime } from "aws-cdk-lib/aws-lambda"
import { LogGroup, RetentionDays } from "aws-cdk-lib/aws-logs"
import { Provider } from "aws-cdk-lib/custom-resources"
import { Construct } from "constructs"

export interface VpcLambdaReleaseProps {
  readonly vpc: IVpc
  /** The security group every Garnet VPC function uses */
  readonly security_group: ISecurityGroup
  /** Every construct holding a VPC function. They are deleted after this resource */
  readonly releases: Construct[]
}

/**
 * Detaches Garnet's functions from the VPC at the very start of a stack deletion.
 *
 * Lambda releases a deleted VPC function's network interfaces about 19 minutes
 * later, and CloudFormation waits for it. Garnet's nested stacks are deleted one
 * after another, so those waits added up to most of a 71 minute destroy. A
 * detached function's interfaces are released in under a minute, as long as the
 * function's role still exists. This resource depends on every stack with a VPC
 * function, so CloudFormation deletes it first. Its delete handler detaches all
 * of them at once and waits until Lambda has released their interfaces.
 */
export class VpcLambdaRelease extends Construct {
  constructor(scope: Construct, id: string, props: VpcLambdaReleaseProps) {
    super(scope, id)
    const stack = Stack.of(this)

    const log = new LogGroup(this, 'Logs', { retention: RetentionDays.ONE_MONTH, removalPolicy: RemovalPolicy.DESTROY })
    const fn = new Function(this, 'Function', {
      functionName: 'garnet-utils-vpc-release-lambda',
      description: 'Garnet Utils - Detaches Garnet functions from the VPC when the stack is deleted',
      runtime: Runtime.NODEJS_24_X,
      architecture: Architecture.ARM_64,
      code: Code.fromAsset(`${__dirname}/lambda/vpcRelease`),
      handler: 'index.handler',
      timeout: Duration.minutes(10),
      logGroup: log,
      environment: { VPC_ID: props.vpc.vpcId, STACK_NAME: stack.stackName, SECURITY_GROUP_ID: props.security_group.securityGroupId }
    })
    fn.node.addDependency(log)
    fn.addToRolePolicy(new PolicyStatement({ actions: ['lambda:ListFunctions'], resources: ['*'] }))
    // Garnet's functions are named garnet-* or, when CloudFormation names them, after the stack
    fn.addToRolePolicy(new PolicyStatement({
      actions: ['lambda:ListTags', 'lambda:GetFunctionConfiguration', 'lambda:UpdateFunctionConfiguration'],
      resources: [
        `arn:aws:lambda:${Aws.REGION}:${Aws.ACCOUNT_ID}:function:garnet-*`,
        `arn:aws:lambda:${Aws.REGION}:${Aws.ACCOUNT_ID}:function:${stack.stackName}-*`
      ]
    }))
    fn.addToRolePolicy(new PolicyStatement({ actions: ['cloudformation:DescribeStacks'], resources: [Aws.STACK_ID] }))
    // Describe calls cannot be scoped to a resource
    fn.addToRolePolicy(new PolicyStatement({ actions: ['ec2:DescribeNetworkInterfaces'], resources: ['*'] }))

    const provider_log = new LogGroup(this, 'ProviderLogs', { retention: RetentionDays.ONE_MONTH, removalPolicy: RemovalPolicy.DESTROY })
    const provider = new Provider(this, 'Provider', {
      onEventHandler: fn,
      providerFunctionName: 'garnet-utils-vpc-release-provider',
      logGroup: provider_log
    })
    provider.node.addDependency(provider_log)

    const resource = new CustomResource(this, 'Resource', { serviceToken: provider.serviceToken })
    for (const r of props.releases) resource.node.addDependency(r)
  }
}
