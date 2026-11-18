/**
 * What test/no-aws.ts leaves a real AWS SDK client in a unit test, as one gets
 * when a fake does not apply: no AWS setting of whoever runs the tests and no
 * shared config file, credentials that are valid nowhere, found without a
 * profile, a program or a network call, and a closed local port to send to,
 * whatever the service.
 */
import { existsSync } from 'fs'
import { S3Client, ListBucketsCommand } from '@aws-sdk/client-s3'
import { CloudFormationClient, ListStacksCommand } from '@aws-sdk/client-cloudformation'

// The AWS settings the guard makes, and no other
const GUARD = ['AWS_ACCESS_KEY_ID', 'AWS_CONFIG_FILE', 'AWS_EC2_METADATA_DISABLED', 'AWS_ENDPOINT_URL',
  'AWS_SECRET_ACCESS_KEY', 'AWS_SHARED_CREDENTIALS_FILE']
const aws_settings = () => Object.keys(process.env).filter(name => name.startsWith('AWS_')).sort()

// A request to each of two services, S3 and CloudFormation, fails at once on the closed port
const reaches_only_the_closed_port = async () => {
  for (const send of [
    () => new S3Client({ region: 'us-east-1', maxAttempts: 1 }).send(new ListBucketsCommand({})),
    () => new CloudFormationClient({ region: 'us-east-1', maxAttempts: 1 }).send(new ListStacksCommand({}))
  ]) {
    const started = Date.now()
    await expect(send()).rejects.toThrow(/ECONNREFUSED 127\.0\.0\.1:9(?!\d)/)
    expect(Date.now() - started).toBeLessThan(5000)
  }
}

test('a real client has no AWS setting but the guard\'s, and no shared config or credentials file', () => {
  expect(aws_settings()).toEqual(GUARD)
  expect(existsSync(process.env.AWS_CONFIG_FILE!)).toBe(false)
  expect(existsSync(process.env.AWS_SHARED_CREDENTIALS_FILE!)).toBe(false)
})

test('a real client gets the credentials of the environment', async () => {
  const client = new S3Client({ region: 'us-east-1' })
  await expect(client.config.credentials()).resolves.toMatchObject({ accessKeyId: 'unit-tests-reach-no-aws' })
})

test('a real client reaches only the closed local port, whatever the service', reaches_only_the_closed_port)

test('the AWS settings of whoever runs the tests are all set aside', async () => {
  // As a shell or a CI job could hold them: a profile and a region, the endpoint of
  // one service, the switch that turns the endpoint settings off, other config
  // files, and container and web identity credentials. Port 1 is closed as well
  Object.assign(process.env, {
    AWS_PROFILE: 'someone', AWS_REGION: 'eu-west-1', AWS_SESSION_TOKEN: 'token',
    AWS_ENDPOINT_URL_S3: 'http://127.0.0.1:1', AWS_ENDPOINT_URL_CLOUDFORMATION: 'http://127.0.0.1:1',
    AWS_IGNORE_CONFIGURED_ENDPOINT_URLS: 'true', AWS_CONFIG_FILE: '/elsewhere/config',
    AWS_CONTAINER_CREDENTIALS_FULL_URI: 'http://127.0.0.1:1/credentials',
    AWS_WEB_IDENTITY_TOKEN_FILE: '/elsewhere/token', AWS_ROLE_ARN: 'arn:aws:iam::111111111111:role/someone'
  })
  jest.isolateModules(() => require('./no-aws'))
  expect(aws_settings()).toEqual(GUARD)
  await reaches_only_the_closed_port()
})
