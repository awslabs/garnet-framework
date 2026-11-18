/**
 * Tests for the broker deployment strategy wiring.
 *
 * These assert on the synthesized CloudFormation rather than on CDK objects,
 * because the properties that matter here (circuit breaker, BLUE_GREEN strategy,
 * the alternate target group behind the production listener rule) are what ECS
 * actually reads at deploy time.
 */

import { Stack } from 'aws-cdk-lib'
import { garnet_app } from './garnet-app'
import { Template, Match } from 'aws-cdk-lib/assertions'

const CONFIG_PATH = require.resolve('../configuration')
const ARCHITECTURE_PATH = require.resolve('../architecture')

type Strategy = 'rolling' | 'bluegreen'

/**
 * The construct reads architecture and strategy from module-level config, so each
 * scenario needs a fresh module registry with the config patched before load.
 */
const synth_broker = (architecture: 'concentrated' | 'distributed', strategy: Strategy) => {
  jest.resetModules()

  const real_config = jest.requireActual<any>('../configuration')
  jest.doMock(CONFIG_PATH, () => ({
    Parameters: {
      ...real_config.Parameters,
      architecture,
      deployment_strategy: strategy
    }
  }))

  // architecture.ts derives deployment_params from Parameters at import time
  jest.doMock(ARCHITECTURE_PATH, () => {
    const actual = jest.requireActual<any>('../architecture')
    const base = architecture == 'concentrated'
      ? actual.deployment_params
      : actual.deployment_params
    return {
      ...actual,
      deployment_params: { ...base, architecture, deployment_strategy: strategy }
    }
  })

  const { GarnetScorpioFargate } = require('../lib/stacks/garnet-scorpio/fargate/container-construct')
  const { Vpc } = require('aws-cdk-lib/aws-ec2')
  const { SecurityGroup } = require('aws-cdk-lib/aws-ec2')
  const { CfnDeliveryStream } = require('aws-cdk-lib/aws-kinesisfirehose')

  const app = garnet_app()
  const stack = new Stack(app, 'TestStack', { env: { region: 'us-east-1', account: '111111111111' } })
  const vpc = new Vpc(stack, 'Vpc', { maxAzs: 2 })
  const sg_proxy = new SecurityGroup(stack, 'SgProxy', { vpc })
  const delivery_stream = new CfnDeliveryStream(stack, 'Stream', { deliveryStreamName: 'test-stream' })

  new GarnetScorpioFargate(stack, 'Fargate', {
    vpc,
    sg_proxy,
    db_endpoint: 'db.example.internal',
    db_port: '5432',
    secret_arn: 'arn:aws:secretsmanager:us-east-1:111111111111:secret:garnet-abc123',
    image_context_broker: 'public.ecr.aws/garnet/scorpio:test',
    delivery_stream
  })

  return Template.fromStack(stack)
}

describe('broker deployment strategy', () => {
  afterEach(() => jest.resetModules())

  // A task deregistered from a target group keeps its connections this long before
  // ECS stops it, on scale-in, on a deployment and when the stack is deleted
  it.each([['concentrated', 'rolling', 1], ['concentrated', 'bluegreen', 2], ['distributed', 'rolling', 17]] as const)(
    'every %s (%s) target group drains in 30 seconds, not the 300 second default', (architecture, strategy, count) => {
      const template = synth_broker(architecture, strategy)
      template.resourceCountIs('AWS::ElasticLoadBalancingV2::TargetGroup', count)
      template.allResourcesProperties('AWS::ElasticLoadBalancingV2::TargetGroup', {
        TargetGroupAttributes: Match.arrayWith([{ Key: 'deregistration_delay.timeout_seconds', Value: '30' }])
      })
    })

  describe('rolling (default)', () => {
    it('enables the circuit breaker with rollback on the concentrated service', () => {
      const template = synth_broker('concentrated', 'rolling')

      template.hasResourceProperties('AWS::ECS::Service', {
        DeploymentConfiguration: Match.objectLike({
          DeploymentCircuitBreaker: { Enable: true, Rollback: true }
        })
      })
    })

    it('enables the circuit breaker on every distributed service', () => {
      const template = synth_broker('distributed', 'rolling')

      const services = template.findResources('AWS::ECS::Service')
      const names = Object.keys(services)
      expect(names.length).toBe(8)

      // A service without rollback can hang a failed deployment for hours
      for (const name of names) {
        expect(services[name].Properties.DeploymentConfiguration.DeploymentCircuitBreaker)
          .toEqual({ Enable: true, Rollback: true })
      }
    })

    it('does not request a blue/green strategy', () => {
      const template = synth_broker('concentrated', 'rolling')

      const services = template.findResources('AWS::ECS::Service')
      for (const name of Object.keys(services)) {
        expect(services[name].Properties.DeploymentConfiguration.Strategy).toBeUndefined()
      }
    })
  })

  describe('blue/green (concentrated)', () => {
    it('requests BLUE_GREEN with the configured bake time', () => {
      const template = synth_broker('concentrated', 'bluegreen')

      template.hasResourceProperties('AWS::ECS::Service', {
        DeploymentController: { Type: 'ECS' },
        DeploymentConfiguration: Match.objectLike({
          Strategy: 'BLUE_GREEN',
          BakeTimeInMinutes: 10
        })
      })
    })

    it('never drops below full capacity while shifting', () => {
      const template = synth_broker('concentrated', 'bluegreen')

      template.hasResourceProperties('AWS::ECS::Service', {
        DeploymentConfiguration: Match.objectLike({
          MinimumHealthyPercent: 100,
          MaximumPercent: 200
        })
      })
    })

    it('registers a single target with an alternate target group and both listener rules', () => {
      const template = synth_broker('concentrated', 'bluegreen')

      const services = template.findResources('AWS::ECS::Service')
      const service = services[Object.keys(services)[0]]
      const load_balancers = service.Properties.LoadBalancers

      // More than one registration means only the first would swap on a shift,
      // leaving the others pointed at the retired task set
      expect(load_balancers).toHaveLength(1)
      expect(load_balancers[0].AdvancedConfiguration).toBeDefined()
      expect(load_balancers[0].AdvancedConfiguration.ProductionListenerRule).toBeDefined()
      expect(load_balancers[0].AdvancedConfiguration.TestListenerRule).toBeDefined()
      expect(load_balancers[0].AdvancedConfiguration.AlternateTargetGroupArn).toBeDefined()
    })

    it('creates a separate test listener so a release can be validated before traffic shifts', () => {
      const template = synth_broker('concentrated', 'bluegreen')

      const ports = Object.values(template.findResources('AWS::ElasticLoadBalancingV2::Listener'))
        .map((l: any) => l.Properties.Port)
        .sort()

      expect(ports).toEqual([80, 8080])
    })

    it('creates distinct blue and green target groups', () => {
      const template = synth_broker('concentrated', 'bluegreen')

      const names = Object.values(template.findResources('AWS::ElasticLoadBalancingV2::TargetGroup'))
        .map((tg: any) => tg.Properties.Name)
        .sort()

      expect(names).toEqual(['garnet-broker-blue', 'garnet-broker-green'])
    })

    // A request count policy is bound to one target group. After a deployment
    // production traffic is on the other one, the policy reads zero requests and
    // scales the broker down to its minimum
    it('scales on CPU, never on requests per target', () => {
      const template = synth_broker('concentrated', 'bluegreen')

      const metrics = Object.values(template.findResources('AWS::ApplicationAutoScaling::ScalingPolicy'))
        .map((p: any) => p.Properties.TargetTrackingScalingPolicyConfiguration.PredefinedMetricSpecification.PredefinedMetricType)

      expect(metrics).toEqual(['ECSServiceAverageCPUUtilization'])
    })
  })

  describe('autoscaling under rolling', () => {
    it('keeps scaling the concentrated service on requests per target', () => {
      const template = synth_broker('concentrated', 'rolling')

      const metrics = Object.values(template.findResources('AWS::ApplicationAutoScaling::ScalingPolicy'))
        .map((p: any) => p.Properties.TargetTrackingScalingPolicyConfiguration.PredefinedMetricSpecification.PredefinedMetricType)

      expect(metrics).toEqual(['ALBRequestCountPerTarget'])
    })

    // 1.6.0 took the registry subscription manager's maximum from its minimum
    // parameter, so it could never scale out
    it('gives every distributed service the maximum configured for it', () => {
      const template = synth_broker('distributed', 'rolling')
      // The distributed parameters the synth above used (architecture.ts picks them at import)
      const { deployment_params } = require('../architecture')
      expect(deployment_params.registrysubscriptionmanager_autoscale_max_capacity)
        .not.toBe(deployment_params.registrysubscriptionmanager_autoscale_min_capacity)
      const targets = Object.values(template.findResources('AWS::ApplicationAutoScaling::ScalableTarget')) as any[]
      const services = template.findResources('AWS::ECS::Service')
      const service_of = (target: any) => {
        const ref = JSON.stringify(target.Properties.ResourceId)
        return Object.entries(services).find(([id]) => ref.includes(id))?.[1] as any
      }

      const by_name: Record<string, number> = {}
      for (const target of targets) by_name[service_of(target).Properties.ServiceName] = target.Properties.MaxCapacity
      const subscription_manager = Object.keys(by_name).find(n => n.includes('registry') && n.includes('subscription'))

      expect(Object.keys(by_name)).toHaveLength(8)
      expect(subscription_manager).toBeDefined()
      expect(by_name[subscription_manager!]).toBe(deployment_params.registrysubscriptionmanager_autoscale_max_capacity)
    })
  })

  // Switching strategy on a running stack. CloudFormation creates every resource
  // the new template adds before it deletes the ones the old template had, so an
  // added resource cannot reuse a physical name the old template still holds.
  // Rolling and blue/green both used `garnet-broker-alb-concentrated`, and a
  // live switch failed with "already exists"
  describe('switching strategy on an existing stack', () => {
    const name_keys: Record<string, string> = {
      'AWS::ElasticLoadBalancingV2::LoadBalancer': 'Name',
      'AWS::ElasticLoadBalancingV2::TargetGroup': 'Name',
      'AWS::ECS::Service': 'ServiceName',
      'AWS::Logs::LogGroup': 'LogGroupName',
      'AWS::IAM::Role': 'RoleName',
      'AWS::EC2::SecurityGroup': 'GroupName'
    }
    const named = (resources: Record<string, any>, ids: string[]) => ids
      .filter(id => name_keys[resources[id].Type] && resources[id].Properties?.[name_keys[resources[id].Type]])
      .map(id => `${resources[id].Type} ${JSON.stringify(resources[id].Properties[name_keys[resources[id].Type]])}`)

    it.each([
      ['rolling', 'bluegreen'],
      ['bluegreen', 'rolling']
    ] as [Strategy, Strategy][])('%s to %s creates nothing under a name the old stack still holds', (from, to) => {
      const old_resources = synth_broker('concentrated', from).toJSON().Resources
      const new_resources = synth_broker('concentrated', to).toJSON().Resources
      const created = Object.keys(new_resources).filter(id => !(id in old_resources))
      expect(created.length).toBeGreaterThan(0)

      const held = new Set(named(old_resources, Object.keys(old_resources)))
      expect(named(new_resources, created).filter(n => held.has(n))).toEqual([])
    })
  })

  describe('load balancer ingress', () => {
    const lb_groups = (resources: Record<string, any>) => Object.values(resources)
      .filter((r: any) => r.Type === 'AWS::ElasticLoadBalancingV2::LoadBalancer')
      .flatMap((r: any) => r.Properties.SecurityGroups.map((g: any) => g['Fn::GetAtt'][0]))

    // The load balancers are internal and every caller is inside the VPC. An open
    // listener adds 0.0.0.0/0, which also admits peered and transit networks
    it.each([
      ['concentrated', 'rolling'],
      ['concentrated', 'bluegreen'],
      ['distributed', 'rolling']
    ] as ['concentrated' | 'distributed', Strategy][])('%s %s accepts no traffic from 0.0.0.0/0', (architecture, strategy) => {
      const resources = synth_broker(architecture, strategy).toJSON().Resources
      const groups = lb_groups(resources)
      expect(groups.length).toBeGreaterThan(0)
      const inline = groups.flatMap(g => resources[g].Properties.SecurityGroupIngress ?? [])
      const separate = Object.values(resources).filter((r: any) => r.Type === 'AWS::EC2::SecurityGroupIngress' &&
        groups.includes(r.Properties.GroupId?.['Fn::GetAtt']?.[0])).map((r: any) => r.Properties)
      expect(inline.length + separate.length).toBeGreaterThan(0)
      expect([...inline, ...separate].filter((rule: any) => rule.CidrIp === '0.0.0.0/0' || rule.CidrIpv6 === '::/0')).toEqual([])
    })

    // The SQS and SNS endpoints are called only by broker tasks inside the VPC
    it.each([
      ['concentrated', 'rolling'],
      ['concentrated', 'bluegreen'],
      ['distributed', 'rolling']
    ] as ['concentrated' | 'distributed', Strategy][])('%s %s: no broker security group accepts 0.0.0.0/0', (architecture, strategy) => {
      const resources = synth_broker(architecture, strategy).toJSON().Resources
      const rules = Object.values(resources).flatMap((r: any) =>
        r.Type === 'AWS::EC2::SecurityGroup' ? (r.Properties.SecurityGroupIngress ?? []) :
        r.Type === 'AWS::EC2::SecurityGroupIngress' ? [r.Properties] : [])
      expect(rules.length).toBeGreaterThan(0)
      expect(rules.filter((rule: any) => rule.CidrIp === '0.0.0.0/0' || rule.CidrIpv6 === '::/0')).toEqual([])
    })

    // This group exists under both strategies. A switch updates it before the old
    // load balancer stops serving, so any difference cuts that load balancer off.
    // Switching back to rolling once removed its ingress: 4m43s of 503s
    it('the shared load balancer security group is identical under rolling and blue/green', () => {
      const rolling = synth_broker('concentrated', 'rolling').toJSON().Resources
      const bluegreen = synth_broker('concentrated', 'bluegreen').toJSON().Resources
      const shared = Object.keys(bluegreen).filter(id => id in rolling && bluegreen[id].Type === 'AWS::EC2::SecurityGroup')
      expect(shared.length).toBeGreaterThan(0)
      for (const id of shared) expect(rolling[id].Properties).toEqual(bluegreen[id].Properties)
    })
  })

  describe('blue/green (distributed) is rejected', () => {
    it('fails fast rather than synthesizing a rollout that cannot shift atomically', () => {
      expect(() => synth_broker('distributed', 'bluegreen'))
        .toThrow(/BlueGreen is currently supported only with the Concentrated architecture/)
    })
  })
})
