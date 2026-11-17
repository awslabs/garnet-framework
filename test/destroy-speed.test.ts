/**
 * How a stack deletion is ordered. A deleted VPC function holds its network
 * interfaces for many minutes, and CloudFormation waits for them before it
 * deletes the function's security group. Garnet's nested stacks are deleted one
 * after another, so a wait in each stack added up (71 minutes in us-west-1).
 * Two things keep that wait off the critical path: every VPC function is
 * detached at the very start, and the only group they use lives in the stack
 * that is deleted last.
 */

import { garnet_app } from './garnet-app'
import { Template } from 'aws-cdk-lib/assertions'
import { GarnetStack } from '../lib/garnet-stack'

const app = garnet_app()
const root = new GarnetStack(app, 'Garnet', { stackName: 'Garnet', env: { region: 'us-east-1', account: '111111111111' } })
const root_resources = Template.fromStack(root).toJSON().Resources as Record<string, any>
const nested = root.node.children.filter((c: any) => c.nestedStackResource) as any[]
const templates: Record<string, Record<string, any>> = Object.fromEntries(nested.map(n => [n.node.id, Template.fromStack(n).toJSON().Resources as Record<string, any>]))

describe('stack deletion order', () => {
  test('the VPC release is deleted before every nested stack', () => {
    const release = Object.keys(root_resources).find(id => id.startsWith('VpcLambdaRelease') && root_resources[id].Type === 'AWS::CloudFormation::CustomResource')!
    const stacks = Object.keys(root_resources).filter(id => root_resources[id].Type === 'AWS::CloudFormation::Stack')
    expect(stacks.length).toBe(8)
    expect([...root_resources[release].DependsOn].sort()).toEqual(stacks.sort())
  })

  test('every VPC function uses only the shared group from the stack deleted last', () => {
    const vpc_functions = Object.entries(templates).flatMap(([stack, resources]) => Object.entries(resources)
      .filter(([, r]) => r.Type === 'AWS::Lambda::Function' && r.Properties.VpcConfig)
      .map(([id, r]) => ({ stack, id, groups: r.Properties.VpcConfig.SecurityGroupIds })))
    expect(vpc_functions.length).toBe(6)
    for (const fn of vpc_functions) {
      // A group from another nested stack arrives as a parameter of this one
      expect(fn.groups).toHaveLength(1)
      expect(fn.groups[0].Ref).toBeDefined()
      expect(templates[fn.stack][fn.groups[0].Ref]).toBeUndefined()
    }
    const common_groups = Object.values(templates.CommonContructs)
      .filter(r => r.Type === 'AWS::EC2::SecurityGroup' && r.Properties.GroupName === 'garnet-lambda-sg')
    expect(common_groups).toHaveLength(1)
  })

  test('no stack other than Common creates a security group for a function', () => {
    for (const [stack, resources] of Object.entries(templates)) {
      if (stack === 'CommonContructs') continue
      const lambda_groups = Object.entries(resources).filter(([id, r]) =>
        r.Type === 'AWS::EC2::SecurityGroup' && /Lambda|Function/i.test(id))
      expect(lambda_groups.map(([id]) => `${stack}/${id}`)).toEqual([])
    }
  })
})
