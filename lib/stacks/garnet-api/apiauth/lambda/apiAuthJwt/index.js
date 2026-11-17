const { SecretsManagerClient, GetSecretValueCommand } = require("@aws-sdk/client-secrets-manager")
const jwt = require('jsonwebtoken')

// The onEvent handler of a custom resource (CDK Provider framework). A thrown
// error fails the resource with its message; whatever is returned is a success,
// a Status field included, so a returned failure would let the deployment carry
// on without a token and fail later on the token attribute, without the reason
exports.handler = async (event) => {
  // The token exists only in the stack outputs: nothing to delete
  if (event.RequestType === 'Delete') return {}
  const client = new SecretsManagerClient({})
  const { SecretString } = await client.send(new GetSecretValueCommand({
    SecretId: process.env.SECRET_ARN
  }))
  if (!SecretString) throw new Error(`The secret ${process.env.SECRET_ARN} has no value to sign the API token with`)
  const token = jwt.sign({
    sub: process.env.JWT_SUB,
    iss: process.env.JWT_ISS,
    aud: process.env.JWT_AUD
  }, SecretString)
  return { Data: { token } }
}
