#!/usr/bin/env node
/**
 * Keeps the secret outputs of a deployment out of what the pipeline publishes.
 *
 * Whoever can read a repository can read the logs of its workflow runs and
 * download their artifacts: for a public repository, or a fork of one, that is
 * anyone with a GitHub account. cdk prints every stack output when a deploy
 * ends, and the deploy action uploaded the outputs file. Among them is the API
 * token, which gives the Garnet API to whoever holds it and does not expire. An
 * output is secret when its key says Token or Secret.
 *
 *   <deploy> 2>&1 | node redact-outputs.js
 *     copies what the deploy prints, the value of each secret output hidden
 *
 *   node redact-outputs.js <outputs file> <public outputs file>
 *     writes the outputs file again, the value of each secret output hidden
 *
 * In a GitHub Actions job, each also has the runner hide each value it finds
 * from all the job prints afterwards (::add-mask::), the steps that follow
 * included.
 */

const fs = require('fs')
const readline = require('readline')

const HIDDEN = '(redacted)'

/** Whether an output holds a secret, by its key */
const secret = key => /Token|Secret/i.test(key)

// The colors and styles cdk prints with in a terminal, or with FORCE_COLOR set:
// the escape character, [, numbers, and a letter
const ESCAPE = String.fromCharCode(27)
const STYLES = new RegExp(`${ESCAPE}\\[[\\d;]*[A-Za-z]`, 'g')

// An output as cdk prints it when a deploy ends: <stack>.<output key> = <value>
const OUTPUT = /^(\s*[^\s.]+\.([A-Za-z0-9]+) = )(.+)$/

/** A line of what the deploy prints as it may be published, and the secret value it held */
const redact_line = line => {
  const output = line.replace(STYLES, '').match(OUTPUT)
  if (!output || !secret(output[2])) return { line, value: undefined }
  return { line: output[1] + HIDDEN, value: output[3] }
}

/** The outputs of each stack as they may be published, and the secret values they held */
const redact_outputs = outputs => {
  const values = []
  const redacted = Object.fromEntries(Object.entries(outputs).map(([stack, stack_outputs]) => [stack,
    Object.fromEntries(Object.entries(stack_outputs).map(([key, value]) => {
      if (!secret(key)) return [key, value]
      values.push(String(value))
      return [key, HIDDEN]
    }))]))
  return { outputs: redacted, values }
}

/** Has the runner of a GitHub Actions job hide a value from all the job prints from now on */
const mask = value => {
  if (process.env.GITHUB_ACTIONS !== 'true') return
  // The runner reads a command from one line
  for (const part of value.split(/\r?\n/)) {
    if (part.trim()) process.stdout.write(`::add-mask::${part}\n`)
  }
}

/** Copies standard input to standard output, each secret value hidden */
const filter = () => {
  const found = []
  const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
  lines.on('line', text => {
    let { line, value } = redact_line(text)
    // A value printed again, after its output
    for (const known of found) line = line.split(known).join(HIDDEN)
    if (value !== undefined) {
      mask(value)
      found.push(value)
    }
    process.stdout.write(line + '\n')
  })
}

const main = () => {
  const [from, to] = process.argv.slice(2)
  if (from === undefined) return filter()
  if (to === undefined) throw new Error('usage: redact-outputs.js <outputs file> <public outputs file>')
  const { outputs, values } = redact_outputs(JSON.parse(fs.readFileSync(from, 'utf8')))
  values.forEach(mask)
  fs.writeFileSync(to, JSON.stringify(outputs, null, 2) + '\n')
}

if (require.main === module) {
  try {
    main()
  } catch (e) {
    console.error(`redact-outputs: ${e.message}`)
    process.exitCode = 1
  }
}

module.exports = { secret, redact_line, redact_outputs, HIDDEN }
