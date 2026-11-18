/**
 * No unit test may reach AWS. Each test fakes the AWS SDK clients it uses; a
 * fake that does not apply (a mock left out, or one Jest passes over, see
 * mocks.test.ts) would otherwise send the request with the credentials of
 * whoever runs the tests, in their region. Run before each test file
 * (jest.config.js), this sends every client that has no endpoint of its own to
 * a closed local port: the call fails at once, and the test with it.
 */
process.env.AWS_ENDPOINT_URL = 'http://127.0.0.1:9'

// Nor may the SDK look up credentials, which the closed port does not stop: a
// profile can run a program or reach a sign-in service, and the container and
// EC2 instance metadata are HTTP calls of their own. The SDK takes credentials
// set in the environment before any of those, unless AWS_PROFILE is set: these
// are valid nowhere, and what they sign goes to the closed port
process.env.AWS_ACCESS_KEY_ID = 'unit-tests-reach-no-aws'
process.env.AWS_SECRET_ACCESS_KEY = 'unit-tests-reach-no-aws'
for (const name of ['AWS_SESSION_TOKEN', 'AWS_PROFILE', 'AWS_CONTAINER_CREDENTIALS_RELATIVE_URI', 'AWS_CONTAINER_CREDENTIALS_FULL_URI']) {
  delete process.env[name]
}
process.env.AWS_EC2_METADATA_DISABLED = 'true'

export {}
