/**
 * No unit test may reach AWS. Each test fakes the AWS SDK clients it uses; a
 * fake that does not apply (a mock left out, or one Jest passes over, see
 * mocks.test.ts) would otherwise send the request with the credentials of
 * whoever runs the tests, in their region. Run before each test file
 * (jest.config.js), this leaves the SDK no setting of theirs, and sends every
 * client that has no endpoint of its own to a closed local port: the call fails
 * at once, and the test with it.
 */
import { join } from 'path'

// Every AWS setting of the environment goes, since each can steer a client: the
// endpoint of one service (AWS_ENDPOINT_URL_S3, AWS_ENDPOINT_URL_EC2, ...) comes
// before the one set below, AWS_IGNORE_CONFIGURED_ENDPOINT_URLS turns both off,
// AWS_PROFILE picks a profile, and the container and web identity settings lead
// to credentials
for (const name of Object.keys(process.env)) {
  if (name.startsWith('AWS_')) delete process.env[name]
}
process.env.AWS_ENDPOINT_URL = 'http://127.0.0.1:9'

// Nor may the SDK read the shared config and credentials files: a profile can
// run a program, reach a sign-in service, set an endpoint of its own or turn off
// the one above. A path under this file, which is no folder, holds no file
process.env.AWS_CONFIG_FILE = join(__filename, 'config')
process.env.AWS_SHARED_CREDENTIALS_FILE = join(__filename, 'credentials')

// The SDK takes credentials set in the environment before any other source:
// these are valid nowhere, and what they sign goes to the closed port. Nor may it
// ask the EC2 instance metadata, an HTTP call of its own
process.env.AWS_ACCESS_KEY_ID = 'unit-tests-reach-no-aws'
process.env.AWS_SECRET_ACCESS_KEY = 'unit-tests-reach-no-aws'
process.env.AWS_EC2_METADATA_DISABLED = 'true'

export {}
