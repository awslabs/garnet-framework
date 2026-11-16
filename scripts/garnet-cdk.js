#!/usr/bin/env node
/**
 * Runs `cdk deploy` or `cdk destroy` and makes sure it ends.
 *
 * The CDK CLI can wait forever on one AWS call that never gets a response: its
 * SDK request timeout only logs a warning and never fails the request
 * (https://github.com/aws/aws-cdk-cli/issues/2097). CloudFormation finishes, the
 * CLI does not. This wrapper watches the CLI output. When the CLI has been
 * silent for a while, or prints that warning, it asks CloudFormation for the
 * stack status. If the stack has reached a final state, it stops the CLI and
 * exits with that result. Otherwise it keeps waiting. A destroy that fails is
 * tried once more, after printing why each resource could not be deleted.
 *
 * Usage: node scripts/garnet-cdk.js deploy|destroy [cdk options]
 */

const { spawn } = require('child_process')
const fs = require('fs')
const { CloudFormationClient, DescribeStacksCommand, DescribeStackEventsCommand } = require('@aws-sdk/client-cloudformation')
const { RDSClient, DescribeDBClusterSnapshotsCommand } = require('@aws-sdk/client-rds')
const { S3Client, HeadBucketCommand } = require('@aws-sdk/client-s3')

const STACK_NAME = 'Garnet'
const SILENCE_MS = Number(process.env.GARNET_CDK_SILENCE_SECONDS || 300) * 1000
const CHECK_MS = Number(process.env.GARNET_CDK_CHECK_SECONDS || 30) * 1000
const HANG_WARNING = 'exceeded the configured'
const DB_CLUSTER = 'garnet-aurora-cluster'
const DESTROY_RETRIES = 1

const DEPLOY_DONE = ['CREATE_COMPLETE', 'UPDATE_COMPLETE']
const DEPLOY_FAILED = ['CREATE_FAILED', 'ROLLBACK_COMPLETE', 'ROLLBACK_FAILED', 'UPDATE_ROLLBACK_COMPLETE',
  'UPDATE_ROLLBACK_FAILED', 'UPDATE_FAILED', 'DELETE_COMPLETE', 'DELETE_FAILED', 'IMPORT_ROLLBACK_COMPLETE']

const option = (args, name) => {
  const i = args.findIndex(a => a === name || a.startsWith(`${name}=`))
  if (i < 0) return undefined
  return args[i].includes('=') ? args[i].split('=').slice(1).join('=') : args[i + 1]
}

/**
 * The stack as CloudFormation sees it now, or null when there is no stack by
 * that name. Looked up by id once known: CloudFormation then keeps answering
 * after the deletion, with DELETE_COMPLETE.
 */
const describe = async (cfn, id = STACK_NAME) => {
  try {
    const { Stacks } = await cfn.send(new DescribeStacksCommand({ StackName: id }))
    return Stacks[0]
  } catch (e) {
    if (/does not exist/.test(e.message)) return null
    throw e
  }
}

/**
 * Whether the operation started at `started` is over, and how it ended.
 * Returns undefined while it is still running or cannot be told apart from an
 * earlier operation.
 */
const outcome = (command, stack, started) => {
  if (command === 'destroy') {
    // Only CloudFormation reporting DELETE_COMPLETE proves the deletion. Not
    // finding the stack proves nothing: it can also be in another region or
    // account than the one asked
    if (!stack) return undefined
    if (stack.StackStatus === 'DELETE_COMPLETE') return { ok: true, status: stack.StackStatus }
    if (stack.StackStatus === 'DELETE_FAILED') return { ok: false, status: stack.StackStatus }
    return undefined
  }
  if (!stack) return undefined
  // A final state from before this run says nothing about this run
  const changed = new Date(stack.LastUpdatedTime || stack.CreationTime).getTime()
  if (changed < started) return undefined
  if (DEPLOY_DONE.includes(stack.StackStatus)) return { ok: true, status: stack.StackStatus }
  if (DEPLOY_FAILED.includes(stack.StackStatus)) return { ok: false, status: stack.StackStatus }
  return undefined
}

/** cdk writes the outputs file only when it exits on its own, so write it from the stack. */
const write_outputs = (path, stack) => {
  const outputs = Object.fromEntries((stack.Outputs || []).map(o => [o.OutputKey, o.OutputValue]))
  fs.writeFileSync(path, JSON.stringify({ [STACK_NAME]: outputs }, null, 2))
}

/**
 * After a destroy, what is still there. destroy_data decides this at deploy
 * time, so check the account rather than the configuration file.
 */
const report_kept = async (region, account, started) => {
  const kept = []
  try {
    const { DBClusterSnapshots } = await new RDSClient({ region }).send(new DescribeDBClusterSnapshotsCommand({ DBClusterIdentifier: DB_CLUSTER, SnapshotType: 'manual' }))
    for (const snap of DBClusterSnapshots || []) {
      const fresh = new Date(snap.SnapshotCreateTime).getTime() >= started - 60000
      kept.push(`Aurora snapshot ${snap.DBClusterSnapshotIdentifier} (${snap.AllocatedStorage ?? '?'} GiB, ${fresh ? 'taken by this destroy' : `from an earlier destroy, ${snap.SnapshotCreateTime.toISOString?.() ?? snap.SnapshotCreateTime}`}). Billed until deleted:\n` +
        `    aws rds delete-db-cluster-snapshot --region ${region} --db-cluster-snapshot-identifier ${snap.DBClusterSnapshotIdentifier}`)
    }
  } catch (e) {
    kept.push(`Could not list Aurora snapshots (${e.name})`)
  }
  const s3 = new S3Client({ region })
  for (const bucket of [`garnet-datalake-${region}-${account}`, `garnet-datalake-${region}-${account}-athena-results`]) {
    try {
      await s3.send(new HeadBucketCommand({ Bucket: bucket, ExpectedBucketOwner: account }))
      kept.push(`Bucket ${bucket}`)
    } catch (e) {
      if (e.$metadata?.httpStatusCode !== 404) kept.push(`Could not check bucket ${bucket} (${e.name})`)
    }
  }
  const buckets_kept = kept.some(k => k.startsWith('Bucket'))
  if (buckets_kept) kept.push(`Athena workgroup garnet and Glue database garnetdb`)
  if (!kept.length) {
    console.error('\ngarnet-cdk: the stack is deleted, and no Garnet data is left in the account.')
    return
  }
  // Kept by this destroy only when destroy_data was off: the buckets stay, or a snapshot was just taken
  const kept_now = buckets_kept || kept.some(k => k.includes('taken by this destroy'))
  console.error(`\ngarnet-cdk: the stack is deleted. Still in the account:\n` +
    kept.map(k => `  - ${k}`).join('\n') +
    (kept_now ? `\nThis destroy kept the data because destroy_data is false. To have destroy delete it, set destroy_data: true in configuration.ts and deploy before destroying.` : ''))
}

/**
 * The project's own CDK CLI, run directly by this node. Through npx the CLI
 * would be a grandchild: stopping npx leaves a hung CLI running.
 */
const cdk_command = (args) => {
  try {
    return [process.execPath, [require.resolve('aws-cdk/bin/cdk', { paths: [process.cwd()] }), ...args]]
  } catch {
    return ['npx', ['cdk', ...args]]
  }
}

/** Ends the CLI and waits until it is gone. SIGKILL also ends a process that ignores SIGTERM or is stopped. */
const stop = async (cdk, exited) => {
  const gone = (ms) => Promise.race([exited.then(() => true), new Promise(r => setTimeout(() => r(false), ms).unref())])
  cdk.kill('SIGTERM')
  if (await gone(5000)) return
  cdk.kill('SIGKILL')
  if (!(await gone(5000))) console.error(`garnet-cdk: cdk (pid ${cdk.pid}) did not exit`)
}

/** One run of the CLI, ended from the CloudFormation result if the CLI hangs. */
const run_cdk = async (cfn, command, args, rest, started, ref = { id: STACK_NAME }, command_line = cdk_command(args)) => {
  const cdk = spawn(...command_line, { stdio: ['inherit', 'pipe', 'pipe'] })
  let last_output = Date.now()
  let warned = false
  const relay = (target) => (chunk) => {
    last_output = Date.now()
    if (chunk.toString().includes(HANG_WARNING)) warned = true
    target.write(chunk)
  }
  cdk.stdout.on('data', relay(process.stdout))
  cdk.stderr.on('data', relay(process.stderr))

  let settled = false
  // Set when the watchdog ends the CLI: the CLI's exit code then means nothing
  let verdict
  const exited = new Promise(resolve => cdk.on('exit', (code, signal) => resolve(code ?? (signal ? 1 : 0))))

  // While cdk is silent the stack is read every CHECK_MS, and said so every SILENCE_MS
  let last_note = 0
  const note = (text) => {
    if (Date.now() - last_note < SILENCE_MS) return
    last_note = Date.now()
    console.error(`garnet-cdk: ${text}`)
  }

  const watch = async () => {
    while (!settled) {
      await new Promise(r => setTimeout(r, CHECK_MS))
      if (settled) return
      if (!warned && Date.now() - last_output < SILENCE_MS) continue
      let stack
      try {
        stack = await describe(cfn, ref.id)
        if (stack && ref.id === STACK_NAME) ref.id = stack.StackId
      } catch (e) {
        note(`could not read the stack status (${e.name}). Still waiting`)
        continue
      }
      const result = outcome(command, stack, started)
      if (!result) {
        note(`no output from cdk for ${Math.round((Date.now() - last_output) / 1000)}s. ` +
          `CloudFormation reports ${stack ? stack.StackStatus : 'no stack yet'}, still waiting`)
        warned = false
        continue
      }
      settled = true
      console.error(`\ngarnet-cdk: CloudFormation reports ${result.status}, but cdk stopped responding ` +
        `(a known CDK CLI issue, aws/aws-cdk-cli#2097). Stopping cdk and using the CloudFormation result.`)
      if (result.ok && command === 'deploy') {
        const outputs_file = option(rest, '--outputs-file')
        if (outputs_file) write_outputs(outputs_file, stack)
      }
      verdict = result.ok ? 0 : 1
      await stop(cdk, exited)
      return verdict
    }
  }

  return (await Promise.race([exited.then(c => { settled = true; return verdict ?? c }), watch()])) ?? 1
}

/** Why the resources that could not be deleted failed, nested stacks included. */
const failures = async (cfn, id = STACK_NAME) => {
  const found = []
  const visit = async (stack_name, depth) => {
    if (depth > 3) return
    try {
      const { StackEvents } = await cfn.send(new DescribeStackEventsCommand({ StackName: stack_name }))
      const last = new Map()
      for (const e of StackEvents || []) if (!last.has(e.LogicalResourceId)) last.set(e.LogicalResourceId, e)
      for (const e of last.values()) {
        if (e.ResourceStatus !== 'DELETE_FAILED') continue
        if (e.ResourceType === 'AWS::CloudFormation::Stack' && e.PhysicalResourceId && e.PhysicalResourceId !== e.StackId) {
          await visit(e.PhysicalResourceId, depth + 1)
        } else if (e.ResourceType !== 'AWS::CloudFormation::Stack') {
          found.push(`${e.LogicalResourceId} (${e.ResourceType}): ${e.ResourceStatusReason}`)
        }
      }
    } catch (e) {
      found.push(`could not read the events of ${stack_name} (${e.name})`)
    }
  }
  await visit(id, 0)
  return found.length ? found : ['no reason reported']
}

const main = async () => {
  const [command, ...rest] = process.argv.slice(2)
  if (!['deploy', 'destroy'].includes(command)) {
    console.error('usage: node scripts/garnet-cdk.js deploy|destroy [cdk options]')
    process.exit(2)
  }
  const profile = option(rest, '--profile')
  if (profile) process.env.AWS_PROFILE = profile
  const { Parameters } = loadParameters()
  const watched = watch_region(Parameters.aws_region, process.env)
  if (watched.note) console.error(`garnet-cdk: ${watched.note}`)
  const cfn = new CloudFormationClient(watched.region ? { region: watched.region } : {})

  const started = Date.now()
  const before = await describe(cfn).catch(() => null)
  const region = await cfn.config.region()
  const account = before ? before.StackId.split(':')[4] : undefined
  const ref = { id: before ? before.StackId : STACK_NAME }
  if (command === 'destroy' && !before) console.error(`garnet-cdk: no stack named ${STACK_NAME} in ${region}. cdk decides how this ends`)
  const args = [command, ...(command === 'destroy' && !rest.includes('--force') ? ['--force'] : []), ...rest]

  let code = await run_cdk(cfn, command, args, rest, started, ref)
  // Some delete failures clear on a second try: a resource that was still being
  // created when a deploy rolled back, or an internal error on the AWS side.
  // CloudFormation retries only what is left
  for (let attempt = 1; command === 'destroy' && code !== 0 && attempt <= DESTROY_RETRIES; attempt++) {
    const stack = await describe(cfn, ref.id).catch(() => undefined)
    if (stack?.StackStatus === 'DELETE_COMPLETE') { code = 0; break }
    if (stack?.StackStatus !== 'DELETE_FAILED') break
    console.error(`\ngarnet-cdk: the deletion failed:\n${(await failures(cfn, ref.id)).map(f => `  - ${f}`).join('\n')}\nTrying again (${attempt}/${DESTROY_RETRIES}).`)
    code = await run_cdk(cfn, command, args, rest, Date.now(), ref)
  }
  if (command === 'destroy' && code === 0 && account) await report_kept(region, account, started)
  process.exit(code)
}

/**
 * The region to watch: the one the CDK app deploys to, which bin/garnet.ts
 * takes from configuration.ts and nothing else. AWS_REGION does not move the
 * stack, so watching it would watch the wrong place.
 */
const watch_region = (configured, env) => {
  const from_env = env.AWS_REGION || env.AWS_DEFAULT_REGION
  if (!configured) return { region: from_env, note: `could not read aws_region from configuration.ts, watching ${from_env || 'the default region'}` }
  if (from_env && from_env !== configured) return { region: configured, note: `AWS_REGION is ${from_env}, but Garnet deploys to ${configured} (configuration.ts). Watching ${configured}` }
  return { region: configured }
}

// configuration.ts is TypeScript. The region is all this script needs from it
const loadParameters = () => {
  const source = fs.readFileSync(`${__dirname}/../configuration.ts`, 'utf8')
  const region = source.match(/aws_region:\s*["']([^"']+)["']/)
  return { Parameters: { aws_region: region ? region[1] : undefined } }
}

if (require.main === module) {
  main().catch(e => { console.error(e); process.exit(1) })
}

module.exports = { outcome, report_kept, failures, run_cdk, stop, watch_region }
