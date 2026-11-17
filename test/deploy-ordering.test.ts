/**
 * Resource ordering in the data lake and private subscription stacks.
 *
 * CloudFormation only orders resources it can see a reference between. Several
 * Garnet resources use names created by a custom resource, or need an IAM policy
 * that is a separate resource from the role they reference, so they must declare
 * the dependency. Without it they race: the Athena workgroup was configured
 * before its results bucket existed, and Firehose validates its role when the
 * stream is created. Dependencies also order deletion in reverse, so each
 * consumer is removed while its permissions still exist.
 */

import { Stack } from 'aws-cdk-lib'
import { garnet_app } from './garnet-app'
import { Template } from 'aws-cdk-lib/assertions'
import { Vpc } from 'aws-cdk-lib/aws-ec2'
import { GarnetLake } from '../lib/stacks/garnet-lake/garnet-lake-stack'
import { GarnetPrivateSub } from '../lib/stacks/garnet-privatesub/garnet-privatesub-stack'

type Resources = Record<string, any>

const references = (node: any, found: Set<string>) => {
  if (Array.isArray(node)) { node.forEach(n => references(n, found)); return }
  if (!node || typeof node !== 'object') return
  for (const [key, value] of Object.entries(node)) {
    if (key === 'Ref' && typeof value === 'string') found.add(value)
    else if (key === 'Fn::GetAtt') found.add(Array.isArray(value) ? value[0] : String(value).split('.')[0])
    else references(value, found)
  }
}

// Everything a resource waits for, directly or transitively
const waits_for = (resources: Resources, id: string): Set<string> => {
  const direct = (rid: string) => {
    const found = new Set<string>()
    references(resources[rid].Properties ?? {}, found)
    const depends = resources[rid].DependsOn ?? []
    for (const d of Array.isArray(depends) ? depends : [depends]) found.add(d)
    return [...found].filter(r => r in resources)
  }
  const seen = new Set<string>()
  const stack = [id]
  while (stack.length) {
    for (const next of direct(stack.pop()!)) {
      if (!seen.has(next)) { seen.add(next); stack.push(next) }
    }
  }
  return seen
}

const find = (resources: Resources, type: string, id_part: string) => {
  const ids = Object.keys(resources).filter(id => resources[id].Type === type && id.includes(id_part))
  expect(ids).toHaveLength(1)
  return ids[0]
}

const app = garnet_app()
const parent = new Stack(app, 'Parent', { env: { region: 'us-east-1', account: '111111111111' } })
const lake = new GarnetLake(parent, 'GarnetLake', {})
const vpc = new Vpc(parent, 'Vpc', { maxAzs: 2 })
const privatesub = new GarnetPrivateSub(parent, 'GarnetPrivateSub', { vpc, bucket_name: lake.bucket_name })
const lake_resources: Resources = Template.fromStack(lake).toJSON().Resources
const sub_resources: Resources = Template.fromStack(privatesub).toJSON().Resources

describe('data lake stack ordering', () => {
  const bucket = find(lake_resources, 'AWS::CloudFormation::CustomResource', 'CustomBucketProviderResource')

  test('Athena workgroup is configured after the buckets are created and verified', () => {
    const athena = find(lake_resources, 'AWS::CloudFormation::CustomResource', 'CustomBucketAthenaResource')
    expect(waits_for(lake_resources, athena)).toContain(bucket)
  })

  // Athena checks ExpectedBucketOwner with the caller's credentials. Without
  // GetBucketLocation the workgroup call fails whenever the bucket already exists,
  // which after the ordering above is every install and upgrade
  test('Athena workgroup runs with permission to check the results bucket owner', () => {
    const athena = find(lake_resources, 'AWS::CloudFormation::CustomResource', 'CustomBucketAthenaResource')
    const deps = waits_for(lake_resources, athena)
    const grants = [...deps].filter(id => lake_resources[id].Type === 'AWS::IAM::Policy').some(id =>
      lake_resources[id].Properties.PolicyDocument.Statement.some((s: any) =>
        [s.Action].flat().includes('s3:GetBucketLocation') &&
        JSON.stringify(s.Resource).includes('athena-results')))
    expect(grants).toBe(true)
  })

  test('lake Firehose waits for the buckets and for its role policy', () => {
    const stream = find(lake_resources, 'AWS::KinesisFirehose::DeliveryStream', 'GarnetFirehose')
    const policy = find(lake_resources, 'AWS::IAM::Policy', 'LakeStreamFirehoseRoleDefaultPolicy')
    const deps = waits_for(lake_resources, stream)
    expect(deps).toContain(bucket)
    expect(deps).toContain(policy)
  })
})

describe('private subscription stack ordering', () => {
  test('subscription Firehose waits for its role policy', () => {
    const stream = find(sub_resources, 'AWS::KinesisFirehose::DeliveryStream', 'GarnetFirehose')
    const policy = find(sub_resources, 'AWS::IAM::Policy', 'FirehoseRoleDefaultPolicy')
    expect(waits_for(sub_resources, stream)).toContain(policy)
  })

  test('IoT subscription rule waits for its policy', () => {
    const rule = find(sub_resources, 'AWS::IoT::TopicRule', 'IotRuleSub')
    const policy = find(sub_resources, 'AWS::IAM::Policy', 'PolicyGarnetIotRuleIngestion')
    expect(waits_for(sub_resources, rule)).toContain(policy)
  })

  test('the private notification consumer waits for the queue it reads by name', () => {
    const queue = find(sub_resources, 'AWS::CloudFormation::CustomResource', 'CustomSqsNotificationResource')
    const mapping = Object.keys(sub_resources).find(id => sub_resources[id].Type === 'AWS::Lambda::EventSourceMapping')!
    expect(waits_for(sub_resources, mapping)).toContain(queue)
  })
})

// Every caller of the private subscription endpoint is inside the VPC. 0.0.0.0/0 also
// admits any network routed into it (peering, VPN, Transit Gateway)
describe('private subscription endpoint ingress', () => {
  test('accepts no traffic from 0.0.0.0/0', () => {
    const rules = Object.values(sub_resources).flatMap((r: any) =>
      r.Type === 'AWS::EC2::SecurityGroup' ? (r.Properties.SecurityGroupIngress ?? []) :
      r.Type === 'AWS::EC2::SecurityGroupIngress' ? [r.Properties] : [])
    expect(rules.length).toBeGreaterThan(0)
    expect(rules.filter((rule: any) => rule.CidrIp === '0.0.0.0/0' || rule.CidrIpv6 === '::/0')).toEqual([])
  })
})
