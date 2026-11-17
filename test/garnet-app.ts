import { App } from 'aws-cdk-lib'

/**
 * An app with the feature flags of cdk.json, as `cdk synth` and `cdk deploy`
 * build it. The CLI passes cdk.json's context to the app; a bare `new App()`
 * leaves every flag at its default and synthesizes another template (without
 * @aws-cdk/aws-ec2:restrictDefaultSecurityGroup, the VPC has no handler to
 * empty its default security group, for one).
 */
export const garnet_app = () => new App({ context: require('../cdk.json').context })
