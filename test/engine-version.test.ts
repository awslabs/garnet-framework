/**
 * The engine version Aurora is deployed with. CloudFormation sends the
 * template's EngineVersion to RDS whenever it changes, and RDS refuses one
 * below the cluster's own ("Cannot upgrade aurora-postgresql from 16.13 to
 * 16.8", measured). AWS's automatic minor version upgrade moves a cluster past
 * the version its template names, so the version deployed is Garnet's pin, or
 * the cluster's own when it is later.
 */
let clusters: Record<string, string>
let failure: Error | undefined
let hang: boolean
let calls: { op: string, input: any }[]

const command = (op: string) => class { op = op; constructor(public input: any) {} }
const rds_error = (name: string, status: number, message = name) => Object.assign(new Error(message), { name, $metadata: { httpStatusCode: status } })

// The RDS client ships in the Lambda runtime, and is a dev dependency of the
// project too (the destroy report uses it): the mock is not virtual (mocks.test.ts)
jest.mock('@aws-sdk/client-rds', () => ({
  DescribeDBClustersCommand: command('DescribeDBClusters'),
  RDSClient: class {
    async send({ op, input }: any, options: any) {
      calls.push({ op, input })
      if (hang) {
        // Never answers: only a signal ends it, with the error the SDK throws then
        return new Promise((_, reject) => options?.abortSignal?.addEventListener('abort', () =>
          reject(Object.assign(new Error('Request aborted'), { name: 'AbortError' }))))
      }
      if (failure) throw failure
      const version = clusters[input.DBClusterIdentifier]
      // What RDS throws for a cluster that does not exist
      if (version === undefined) throw rds_error('DBClusterNotFoundFault', 404, `DBCluster ${input.DBClusterIdentifier} not found.`)
      return { DBClusters: [{ DBClusterIdentifier: input.DBClusterIdentifier, EngineVersion: version }] }
    }
  }
}))

const { handler, versionToDeploy } = require('../lib/stacks/garnet-scorpio/database/lambda/engineVersion/index')

const CLUSTER = 'garnet-aurora-cluster'
const request = (RequestType: string, PinnedVersion = '16.8', extra: object = {}) =>
  ({ RequestType, ResourceProperties: { ServiceToken: 'arn:token', ClusterIdentifier: CLUSTER, PinnedVersion }, ...extra })

beforeEach(() => {
  clusters = {}
  failure = undefined
  hang = false
  calls = []
  jest.spyOn(console, 'log').mockImplementation(() => {})
})
afterEach(() => jest.restoreAllMocks())

describe('the version to deploy', () => {
  test('is the pin, or the cluster\'s own when it runs a later minor version of the same major', () => {
    const cases: [string, string | undefined, string][] = [
      ['16.8', undefined, '16.8'],
      ['16.8', '16.6', '16.8'],
      ['16.8', '16.8', '16.8'],
      ['16.8', '16.9', '16.9'],
      // As text, 16.10 and 16.13 sort before 16.8, and 16.9 after 16.11
      ['16.8', '16.10', '16.10'],
      ['16.8', '16.13', '16.13'],
      ['16.11', '16.9', '16.11'],
      // An earlier major is upgraded to the pin, as it always was
      ['16.8', '15.5', '16.8']
    ]
    expect(cases.map(([pinned, running]) => [pinned, running, versionToDeploy(pinned, running)])).toEqual(cases)
  })

  test('stops the deployment for a cluster on a later major version', () => {
    expect(() => versionToDeploy('16.8', '17.9')).toThrow('The Aurora cluster runs PostgreSQL 17.9, a later major version than the 16 this Garnet version deploys')
  })

  test('stops the deployment for a version it cannot read', () => {
    for (const [pinned, running] of [['16.8', '16.4-limitless'], ['16.8', '16'], ['16.8', ''], ['16.8', '16.8.9'], ['16', undefined], [undefined, '16.8']]) {
      expect(() => versionToDeploy(pinned, running)).toThrow('is not an Aurora PostgreSQL version this reads')
    }
  })
})

describe('the custom resource', () => {
  test('deploys the pin when there is no cluster yet', async () => {
    await expect(handler(request('Create'), {})).resolves.toEqual({ PhysicalResourceId: `${CLUSTER}-engine-version`, Data: { EngineVersion: '16.8' } })
    expect(calls).toEqual([{ op: 'DescribeDBClusters', input: { DBClusterIdentifier: CLUSTER } }])
  })

  test('deploys the cluster\'s own version when AWS has moved it past the pin', async () => {
    clusters[CLUSTER] = '16.13'
    await expect(handler(request('Create'), {})).resolves.toEqual({ PhysicalResourceId: `${CLUSTER}-engine-version`, Data: { EngineVersion: '16.13' } })
  })

  test('upgrades a cluster behind the pin', async () => {
    clusters[CLUSTER] = '16.6'
    expect((await handler(request('Create'), {})).Data).toEqual({ EngineVersion: '16.8' })
  })

  test('reads the cluster again when the pin changes, and keeps its physical ID', async () => {
    clusters[CLUSTER] = '16.15'
    const update = request('Update', '16.13', { PhysicalResourceId: `${CLUSTER}-engine-version`, OldResourceProperties: { ClusterIdentifier: CLUSTER, PinnedVersion: '16.8' } })
    await expect(handler(update, {})).resolves.toEqual({ PhysicalResourceId: `${CLUSTER}-engine-version`, Data: { EngineVersion: '16.15' } })
    expect(calls).toHaveLength(1)
  })

  test('deletes nothing, and calls nothing, on Delete', async () => {
    await expect(handler(request('Delete', '16.8', { PhysicalResourceId: `${CLUSTER}-engine-version` }), {}))
      .resolves.toEqual({ PhysicalResourceId: `${CLUSTER}-engine-version` })
    expect(calls).toEqual([])
  })

  test('fails the deployment, rather than guess, when RDS does not answer with the cluster', async () => {
    for (const error of [rds_error('AccessDenied', 403, 'not authorized to perform: rds:DescribeDBClusters'), rds_error('Throttling', 400, 'Rate exceeded')]) {
      failure = error
      await expect(handler(request('Create'), {})).rejects.toThrow(error.message)
    }
    failure = undefined
    clusters[CLUSTER] = '17.9'
    await expect(handler(request('Create'), {})).rejects.toThrow('a later major version')
  })

  test('cuts off a call nothing answers before the function times out', async () => {
    hang = true
    const started = Date.now()
    // 10 s are kept back, or half of what is left when that is less
    await expect(handler(request('Create'), { getRemainingTimeInMillis: () => 400 })).rejects.toThrow('Request aborted')
    expect(Date.now() - started).toBeLessThan(2000)
  })
})

export {}

// What CloudFormation is given, checked as synthesized
describe('in the synthesized template', () => {
  const synth = () => {
    jest.resetModules()
    const { Stack } = require('aws-cdk-lib')
    const { garnet_app } = require('./garnet-app')
    const { Template } = require('aws-cdk-lib/assertions')
    const { Vpc, SubnetType } = require('aws-cdk-lib/aws-ec2')
    // The lake first: it loads the configuration before the architecture reads it
    require('../lib/stacks/garnet-lake/garnet-lake-stack')
    const { GarnetScorpioDatabase, AURORA_VERSION } = require('../lib/stacks/garnet-scorpio/database/database-construct')
    const stack = new Stack(garnet_app(), 'Test', { env: { region: 'us-east-1', account: '111111111111' } })
    new GarnetScorpioDatabase(stack, 'Database', { vpc: new Vpc(stack, 'Vpc', { maxAzs: 2, subnetConfiguration: [
      { name: 'public', subnetType: SubnetType.PUBLIC }, { name: 'isolated', subnetType: SubnetType.PRIVATE_ISOLATED }] }),
      secret_arn: 'arn:aws:secretsmanager:us-east-1:111111111111:secret:garnet-abc123' })
    return { resources: Template.fromStack(stack).toJSON().Resources as Record<string, any>, pin: AURORA_VERSION.auroraPostgresFullVersion }
  }
  const of_type = (resources: Record<string, any>, type: string) => Object.entries(resources).filter(([, r]) => r.Type === type)

  test('Garnet pins 16.8, the long-term support minor version of PostgreSQL 16, with its parameter group', () => {
    const { resources, pin } = synth()
    expect(pin).toBe('16.8')
    expect(of_type(resources, 'AWS::RDS::DBClusterParameterGroup').map(([, r]) => r.Properties.Family)).toEqual(['aurora-postgresql16'])
  })

  test('the cluster takes its engine version from the custom resource, given the pin and the cluster\'s name', () => {
    const { resources } = synth()
    const [[, cluster]] = of_type(resources, 'AWS::RDS::DBCluster')
    const [id, getatt] = cluster.Properties.EngineVersion['Fn::GetAtt']
    expect(getatt).toBe('EngineVersion')
    const resource = resources[id]
    expect(resource.Type).toBe('AWS::CloudFormation::CustomResource')
    expect({ ...resource.Properties, ServiceToken: undefined }).toEqual({ ClusterIdentifier: cluster.Properties.DBClusterIdentifier, PinnedVersion: '16.8' })
    expect(cluster.Properties.DBClusterIdentifier).toBe(CLUSTER)
    // The instance names no version: the cluster's applies to it
    for (const [, instance] of of_type(resources, 'AWS::RDS::DBInstance')) expect(instance.Properties.EngineVersion).toBeUndefined()
  })

  test('its function can read that cluster and nothing else, from outside the VPC', () => {
    const { resources } = synth()
    const [[id, fn]] = of_type(resources, 'AWS::Lambda::Function').filter(([, r]) => r.Properties.FunctionName === 'garnet-utils-engine-version-lambda')
    expect(fn.Properties.VpcConfig).toBeUndefined()
    const role = fn.Properties.Role['Fn::GetAtt'][0]
    const statements = of_type(resources, 'AWS::IAM::Policy')
      .filter(([, p]) => p.Properties.Roles.some((r: any) => r.Ref === role))
      .flatMap(([, p]) => p.Properties.PolicyDocument.Statement)
    expect(statements).toEqual([{
      Action: 'rds:DescribeDBClusters', Effect: 'Allow',
      Resource: 'arn:aws:rds:us-east-1:111111111111:cluster:garnet-aurora-cluster'
    }])
    expect(id).toMatch(/EngineVersionFunction/)
  })
})
