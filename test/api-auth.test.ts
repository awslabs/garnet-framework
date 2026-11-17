/**
 * The function that signs the API token at deploy time, the onEvent handler of
 * a custom resource. The CDK Provider framework fails the resource only on a
 * thrown error: anything returned is a success.
 */

let secret: { SecretString?: string } | Error
const reads: any[] = []
jest.mock('@aws-sdk/client-secrets-manager', () => ({
  GetSecretValueCommand: class { constructor(public input: any) {} },
  SecretsManagerClient: class {
    async send(cmd: any) {
      reads.push(cmd.input)
      if (secret instanceof Error) throw secret
      return secret
    }
  }
}), { virtual: true })
// jsonwebtoken ships in the Lambda layer, not in the root project
const LAYER_JWT = '../lib/layers/nodejs/node_modules/jsonwebtoken'
jest.mock('jsonwebtoken', () => jest.requireActual('../lib/layers/nodejs/node_modules/jsonwebtoken'), { virtual: true })

process.env.SECRET_ARN = 'arn:aws:secretsmanager:us-east-1:111111111111:secret:garnet-api-jwt-secret'
process.env.JWT_SUB = 'garnet'
process.env.JWT_ISS = 'garnet-issuer'
process.env.JWT_AUD = 'garnet-api'

const handler = () => require('../lib/stacks/garnet-api/apiauth/lambda/apiAuthJwt/index').handler

beforeEach(() => {
  jest.resetModules()
  reads.length = 0
  secret = { SecretString: 's3cr3t-value' }
})

describe('API token signed at deploy time', () => {
  test.each(['Create', 'Update'])('%s signs a token the authorizer can verify with the secret', async (RequestType) => {
    const { Data } = await handler()({ RequestType })
    const claims = jest.requireActual(LAYER_JWT).verify(Data.token, 's3cr3t-value')
    expect(claims).toMatchObject({ sub: 'garnet', iss: 'garnet-issuer', aud: 'garnet-api' })
    expect(reads).toEqual([{ SecretId: process.env.SECRET_ARN }])
  })

  test('a secret it may not read fails the deployment, with the reason', async () => {
    secret = Object.assign(new Error('User is not authorized to perform: secretsmanager:GetSecretValue'), { name: 'AccessDeniedException' })
    await expect(handler()({ RequestType: 'Create' })).rejects.toThrow('not authorized to perform: secretsmanager:GetSecretValue')
  })

  test('a secret without a value fails the deployment instead of signing with nothing', async () => {
    secret = {}
    await expect(handler()({ RequestType: 'Create' })).rejects.toThrow('has no value to sign the API token with')
  })

  test('deleting the stack reads nothing and succeeds', async () => {
    secret = new Error('the secret is being deleted')
    await expect(handler()({ RequestType: 'Delete', PhysicalResourceId: 'token' })).resolves.toEqual({})
    expect(reads).toEqual([])
  })
})

export {}
