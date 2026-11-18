/**
 * What redact-outputs.js leaves of the API token in what the deploy action
 * publishes: the log of the deploy and of the steps after it, the step summary
 * and the uploaded outputs, which anyone who can read the repository can read.
 */
import { spawnSync } from 'child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { delimiter, dirname, join } from 'path'

const SCRIPT = join(__dirname, '..', '.github', 'scripts', 'redact-outputs.js')
const ACTION = join(__dirname, '..', '.github', 'actions', 'deploy', 'action.yml')
const { redact_line, HIDDEN } = require(SCRIPT)

const TOKEN = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1bml0LXRlc3RzIn0.not-a-signature'
const ENDPOINT = 'https://abcd1234.execute-api.eu-west-1.amazonaws.com/'

// An output as cdk 2.1138.0 prints it when a deploy ends (lib/cli/cdk-toolkit.js),
// in a terminal or with FORCE_COLOR set: the stack and the key in cyan, the value
// underlined in cyan
const cyan = (s: string) => `\u001b[36m${s}\u001b[39m`
const output = (key: string, value: string, colors: boolean) =>
  colors ? `${cyan('Garnet')}.${cyan(key)} = \u001b[4m${cyan(value)}\u001b[24m` : `Garnet.${key} = ${value}`

// The end of a deploy as the wrapper prints it, the stack ARN last
const deploy_log = (colors: boolean) => [
  'Garnet | 18/19 | 4:51:03 PM | CREATE_COMPLETE      | AWS::SecretsManager::Secret | Secret (SecretA720EF05)',
  ' ✅  Garnet',
  '',
  '✨  Deployment time: 1203.4s',
  '',
  'Outputs:',
  output('GarnetApiToken', TOKEN, colors),
  output('GarnetEndpoint', ENDPOINT, colors),
  'Stack ARN:',
  'arn:aws:cloudformation:eu-west-1:111111111111:stack/Garnet/0a1b2c3d-0000-0000-0000-000000000000'
]

// The environment of a GitHub Actions job, or of another shell: CI runs the tests in a job
const environment = (actions: boolean) => {
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH}` }
  delete env.GITHUB_ACTIONS
  return actions ? { ...env, GITHUB_ACTIONS: 'true' } : env
}

// The commands the runner of a job reads and takes out of the log
const masks = (out: string) => out.split('\n').filter(line => line.startsWith('::add-mask::'))
const logged = (out: string) => out.split('\n').filter(line => !line.startsWith('::add-mask::')).join('\n')

// The steps of the deploy action, each as its text
const steps = readFileSync(ACTION, 'utf8').split('\n    - ').slice(1)
const step = (name: string) => {
  const found = steps.filter(s => s.startsWith(`name: ${name}\n`))
  expect(found).toHaveLength(1)
  return found[0]
}

// The script of a step, as the runner writes it to a file
const script_of = (name: string) =>
  step(name).match(/\n {6}run: \|\n((?: {8}.*\n|\n)*)/)![1].split('\n').map(line => line.slice(8)).join('\n')

test.each([[false], [true]])('hides the value of each secret output cdk prints, and copies every other line (colors: %s)', (colors) => {
  const log = deploy_log(colors)
  const redacted = log.map(line => redact_line(line))
  expect(redacted.map(r => r.line)).toEqual(log.map(line => line.includes(TOKEN) ? `Garnet.GarnetApiToken = ${HIDDEN}` : line))
  expect(redacted.map(r => r.value).filter(Boolean)).toEqual([TOKEN])
})

describe('the deploy step of the deploy action, run as the runner runs it with the wrapper faked', () => {
  // cdk prints the outputs on standard error, or on standard output when it
  // finds it runs in CI, and the stack ARN on standard output. The fake prints
  // them on standard error, which only the step's 2>&1 sends through the filter
  const fake = (dir: string) => {
    mkdirSync(join(dir, 'scripts'))
    writeFileSync(join(dir, 'scripts', 'garnet-cdk.js'), [
      'const log = JSON.parse(process.env.FAKE_LOG)',
      'for (const line of log.slice(0, -1)) console.error(line)',
      'console.log(log[log.length - 1])',
      'process.exitCode = Number(process.env.FAKE_EXIT)'
    ].join('\n'))
    mkdirSync(join(dir, '.github', 'scripts'), { recursive: true })
    copyFileSync(SCRIPT, join(dir, '.github', 'scripts', 'redact-outputs.js'))
    writeFileSync(join(dir, 'deploy.sh'), script_of('Deploy'))
  }

  test.each([
    [0, false, false], [0, true, false], [3, false, false], [0, false, true], [0, true, true], [3, true, true]
  ])('keeps the exit status %s of the deploy, and the log shows no token (colors: %s, GitHub Actions: %s)', (code, colors, actions) => {
    const dir = mkdtempSync(join(tmpdir(), 'redact-outputs-'))
    fake(dir)
    // Without the pipefail the runner adds, which the step does not rely on
    const run = spawnSync('bash', ['--noprofile', '--norc', '-e', 'deploy.sh'], {
      cwd: dir, encoding: 'utf8', env: { ...environment(actions), FAKE_LOG: JSON.stringify(deploy_log(colors)), FAKE_EXIT: String(code) }
    })
    expect(run.status).toBe(code)
    expect(logged(run.stdout) + run.stderr).not.toContain(TOKEN)
    expect(run.stdout).toContain(`Garnet.GarnetApiToken = ${HIDDEN}\n`)
    expect(run.stdout).toContain(`${output('GarnetEndpoint', ENDPOINT, colors)}\n`)
    expect(run.stdout).toContain('arn:aws:cloudformation:eu-west-1:111111111111:stack/Garnet/')
    // In a job, the runner hides the token from the log from then on; elsewhere nothing prints it
    expect(masks(run.stdout)).toEqual(actions ? [`::add-mask::${TOKEN}`] : [])
    if (actions) expect(run.stdout.indexOf(`::add-mask::${TOKEN}`)).toBeLessThan(run.stdout.indexOf(`GarnetApiToken = ${HIDDEN}`))
  })
})

test('hides a secret value printed again after its output', () => {
  const run = spawnSync(process.execPath, [SCRIPT], {
    encoding: 'utf8', env: environment(false), input: [output('GarnetApiToken', TOKEN, false), `curl -H "Authorization: ${TOKEN}"`, ''].join('\n')
  })
  expect(run.status).toBe(0)
  expect(run.stdout).toBe(`Garnet.GarnetApiToken = ${HIDDEN}\ncurl -H "Authorization: ${HIDDEN}"\n`)
})

test.each([[false], [true]])('writes the outputs file again with each secret value hidden (GitHub Actions: %s)', (actions) => {
  const dir = mkdtempSync(join(tmpdir(), 'redact-outputs-'))
  writeFileSync(join(dir, 'cdk-outputs.json'), JSON.stringify({
    Garnet: { GarnetApiToken: TOKEN, GarnetEndpoint: ENDPOINT, GarnetVersion: '1.7.0' }
  }))
  const run = spawnSync(process.execPath, [SCRIPT, 'cdk-outputs.json', 'cdk-outputs.public.json'], {
    cwd: dir, encoding: 'utf8', env: environment(actions)
  })
  expect(run.status).toBe(0)
  expect(JSON.parse(readFileSync(join(dir, 'cdk-outputs.public.json'), 'utf8'))).toEqual({
    Garnet: { GarnetApiToken: HIDDEN, GarnetEndpoint: ENDPOINT, GarnetVersion: '1.7.0' }
  })
  expect(run.stdout).toBe(actions ? `::add-mask::${TOKEN}\n` : '')
})

test('fails on outputs it cannot read, and writes nothing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'redact-outputs-'))
  const run = spawnSync(process.execPath, [SCRIPT, 'cdk-outputs.json', 'cdk-outputs.public.json'], {
    cwd: dir, encoding: 'utf8', env: environment(true)
  })
  expect(run.status).toBe(1)
  expect(run.stderr).toMatch(/^redact-outputs: ENOENT/)
  expect(existsSync(join(dir, 'cdk-outputs.public.json'))).toBe(false)
})

test('the deploy action publishes and uploads only the outputs without secrets, also when the smoke test fails', () => {
  const names = steps.map(s => s.match(/^name: (.*)\n/)?.[1])
  const order = ['Deploy', 'Hide the secret outputs', 'Smoke test', 'Publish stack outputs', 'Upload deployment outputs']
  expect(names.filter(name => order.includes(name!))).toEqual(order)
  expect(step('Hide the secret outputs')).toContain('id: redact\n')
  expect(step('Hide the secret outputs')).toContain('run: node .github/scripts/redact-outputs.js cdk-outputs.json cdk-outputs.public.json\n')
  // Only the deploy writes the outputs with the token, and only that step reads them to hide it
  expect(steps.filter(s => s.includes('cdk-outputs.json')).map(s => s.match(/^name: (.*)\n/)?.[1])).toEqual(['Deploy', 'Hide the secret outputs'])
  for (const name of ['Publish stack outputs', 'Upload deployment outputs']) {
    expect(step(name)).toContain("if: ${{ !cancelled() && steps.redact.outcome == 'success' }}\n")
    expect(step(name)).toContain('cdk-outputs.public.json')
  }
})
