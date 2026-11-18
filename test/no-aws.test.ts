/**
 * What test/no-aws.ts leaves a real AWS SDK client in a unit test, as one gets
 * when a fake does not apply: credentials that are valid nowhere, found without
 * a profile, a program or a network call, and a closed local port to send to.
 */
import { S3Client, ListBucketsCommand } from '@aws-sdk/client-s3'

test('a real client gets the credentials of the environment, and no profile is read', async () => {
  expect(process.env.AWS_PROFILE).toBeUndefined()
  expect(process.env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI).toBeUndefined()
  expect(process.env.AWS_CONTAINER_CREDENTIALS_FULL_URI).toBeUndefined()
  const client = new S3Client({ region: 'us-east-1' })
  await expect(client.config.credentials()).resolves.toMatchObject({ accessKeyId: 'unit-tests-reach-no-aws' })
})

test('a real client reaches only the closed local port', async () => {
  const client = new S3Client({ region: 'us-east-1', maxAttempts: 1 })
  const started = Date.now()
  await expect(client.send(new ListBucketsCommand({}))).rejects.toThrow(/ECONNREFUSED 127\.0\.0\.1:9/)
  expect(Date.now() - started).toBeLessThan(5000)
})
