import { NestedStack, NestedStackProps } from "aws-cdk-lib";
import { Construct } from "constructs";
import { GarnetSecret } from "./secret/secret-construct";
import { GarnetNetworking } from "./networking/networking-construct";
import { Utils } from "./utils/utils-construct";
import { SecurityGroup, Vpc } from "aws-cdk-lib/aws-ec2";
import { Secret } from "aws-cdk-lib/aws-secretsmanager";
import { CfnDeliveryStream } from "aws-cdk-lib/aws-kinesisfirehose";
import { LambdaEniSweep } from "../../destroy/eni-sweep";


export class GarnetCommon extends NestedStack {
  public readonly vpc: Vpc
  public readonly sg_lambda: SecurityGroup
  public readonly secret: Secret
  public readonly secret_api_jwt : Secret
  public readonly bucket_name: string
  public readonly az1: string
  public readonly az2: string

  constructor(scope: Construct, id: string, props?: NestedStackProps) {
    super(scope, id, props);
    
    const utils_construct = new Utils(this, "Utils")
    const secret_construct = new GarnetSecret(this, "Secret", {})
    const networking_construct = new GarnetNetworking(this, "Networking", {
      az1: utils_construct.az1,
      az2: utils_construct.az2
    })

    networking_construct.node.addDependency(utils_construct)
    

    this.az1 = utils_construct.az1
    this.az2 = utils_construct.az2
    this.vpc = networking_construct.vpc

    // One group for every Garnet function in the VPC. It lives here because this
    // stack is deleted last: a group cannot be deleted until Lambda has released
    // the network interfaces that use it, and here that wait overlaps the rest of
    // the deletion instead of holding up each stack in turn. The sweep removes
    // the interfaces Lambda could not delete once a function's role was gone
    this.sg_lambda = new SecurityGroup(this, 'SecurityGroupLambda', {
      vpc: this.vpc,
      securityGroupName: 'garnet-lambda-sg',
      description: 'Garnet functions in the VPC',
      allowAllOutbound: true
    })
    new LambdaEniSweep(this, 'LambdaEniSweep', { vpc: this.vpc, security_group: this.sg_lambda })
    this.secret = secret_construct.secret 
    this.secret_api_jwt = secret_construct.secret_api_jwt
  }
}
