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
 * tried once more, after printing why each resource could not be deleted. Once
 * the stack is deleted, it deletes the log groups AWS services created for it
 * outside the stack, and says what is still in the account.
 *
 * Usage: node scripts/garnet-cdk.js deploy|destroy [cdk options]
 */

const { spawn } = require('child_process')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { CloudFormationClient, DescribeStacksCommand, DescribeStackEventsCommand, ListStackResourcesCommand } = require('@aws-sdk/client-cloudformation')
const { CloudWatchLogsClient, DeleteLogGroupCommand } = require('@aws-sdk/client-cloudwatch-logs')
const { RDSClient, DescribeDBClusterSnapshotsCommand } = require('@aws-sdk/client-rds')
const { S3Client, HeadBucketCommand, GetBucketLifecycleConfigurationCommand } = require('@aws-sdk/client-s3')
const { AthenaClient, GetWorkGroupCommand } = require('@aws-sdk/client-athena')
const { GlueClient, GetDatabaseCommand } = require('@aws-sdk/client-glue')

const STACK_NAME = 'Garnet'
const SILENCE_MS = Number(process.env.GARNET_CDK_SILENCE_SECONDS || 300) * 1000
const CHECK_MS = Number(process.env.GARNET_CDK_CHECK_SECONDS || 30) * 1000
const HANG_WARNING = 'exceeded the configured'
const DB_CLUSTER = 'garnet-aurora-cluster'
const WORKGROUP = 'garnet'
const GLUE_DATABASE = 'garnetdb'
const DESTROY_RETRIES = 1
// The lifecycle rule the data lake purge sets when destroy_data runs out of time
// (lib/stacks/garnet-lake/bucket/lambda/bucketCheck): S3 then empties the bucket
const EXPIRE_RULE = 'garnet-destroy-data'

const DEPLOY_DONE = ['CREATE_COMPLETE', 'UPDATE_COMPLETE']
const DEPLOY_FAILED = ['CREATE_FAILED', 'ROLLBACK_COMPLETE', 'ROLLBACK_FAILED', 'UPDATE_ROLLBACK_COMPLETE',
  'UPDATE_ROLLBACK_FAILED', 'UPDATE_FAILED', 'DELETE_COMPLETE', 'DELETE_FAILED', 'IMPORT_ROLLBACK_COMPLETE']

const option = (args, name) => {
  const i = args.findIndex(a => a === name || a.startsWith(`${name}=`))
  if (i < 0) return undefined
  return args[i].includes('=') ? args[i].split('=').slice(1).join('=') : args[i + 1]
}

/** The ways cdk takes its outputs file on the command line */
const OUTPUTS_FILE_FLAGS = ['--outputs-file', '--outputsFile', '-O']

/**
 * A cdk setting where cdk finds it: on the command line (any of `flags`), else
 * under `key` in the project's cdk.json, else in ~/.cdk.json. cdk gives them
 * precedence in that order. A file that cannot be read or parsed is skipped.
 */
const setting = (args, flags, key, files = [path.join(process.cwd(), 'cdk.json'), path.join(os.homedir(), '.cdk.json')]) => {
  for (const flag of flags) {
    const value = option(args, flag)
    if (value !== undefined) return value
  }
  for (const file of files) {
    let config
    try {
      config = JSON.parse(fs.readFileSync(file, 'utf8'))
    } catch {
      continue
    }
    if (config && typeof config[key] === 'string') return config[key]
  }
  return undefined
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
 * The stack before cdk runs, or null when there is none. Gives up after
 * `attempts` failed reads: taking an error for "no stack" would lose the stack id
 * and the time an earlier deletion failed, and with them the report, the log
 * group cleanup and the retry of a destroy.
 */
const read_stack = async (cfn, wait_ms = 2000, attempts = 3) => {
  for (let attempt = 1; ; attempt++) {
    try {
      return await describe(cfn)
    } catch (e) {
      if (attempt >= attempts) throw e
      await new Promise(r => setTimeout(r, attempt * wait_ms))
    }
  }
}

/**
 * Whether the stack was deleted again since an earlier deletion left it at
 * `deleted_at`. DeleteStack sets DeletionTime at every call, and CloudFormation
 * keeps it on a stack whose deletion failed. Both times come from AWS, so the
 * local clock does not matter.
 */
const deleted_since = (stack, deleted_at) =>
  Boolean(stack && stack.DeletionTime) && new Date(stack.DeletionTime).getTime() !== new Date(deleted_at).getTime()

/**
 * Whether the operation started at `started` is over, and how it ended.
 * `deleted_at` is the DeletionTime the stack had before a destroy, if an
 * earlier deletion failed. Returns undefined while it is still running or
 * cannot be told apart from an earlier operation.
 */
const outcome = (command, stack, started, deleted_at) => {
  if (command === 'destroy') {
    // Only CloudFormation reporting DELETE_COMPLETE proves the deletion. Not
    // finding the stack proves nothing: it can also be in another region or
    // account than the one asked
    if (!stack) return undefined
    if (stack.StackStatus === 'DELETE_COMPLETE') return { ok: true, status: stack.StackStatus }
    // Until cdk asks CloudFormation to delete the stack, a failure is the one an
    // earlier deletion left
    if (stack.StackStatus === 'DELETE_FAILED' && deleted_since(stack, deleted_at)) return { ok: false, status: stack.StackStatus }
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

/**
 * cdk writes the outputs file only when it exits on its own, so write it from the stack.
 * Its folders are made as cdk makes them (fs.ensureFileSync in its toolkit).
 */
const write_outputs = (file, stack) => {
  const outputs = Object.fromEntries((stack.Outputs || []).map(o => [o.OutputKey, o.OutputValue]))
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify({ [STACK_NAME]: outputs }, null, 2))
}

/**
 * 'gone', 'kept', or 'expiring': S3 is emptying the bucket because the
 * destroy_data purge ran out of time. HeadBucket and the lifecycle lookup both
 * answer 404 for different reasons (no bucket, no lifecycle configuration), so
 * the two are told apart by the call that failed.
 */
const bucket_state = async (s3, bucket, account) => {
  try {
    await s3.send(new HeadBucketCommand({ Bucket: bucket, ExpectedBucketOwner: account }))
  } catch (e) {
    if (e.$metadata?.httpStatusCode === 404) return 'gone'
    throw e
  }
  try {
    const { Rules } = await s3.send(new GetBucketLifecycleConfigurationCommand({ Bucket: bucket, ExpectedBucketOwner: account }))
    return (Rules || []).some(r => r.ID === EXPIRE_RULE && r.Status === 'Enabled') ? 'expiring' : 'kept'
  } catch (e) {
    if (e.name === 'NoSuchLifecycleConfiguration') return 'kept'
    throw e
  }
}

/**
 * The log groups AWS services create on their own for resources of the stack,
 * which deleting the stack leaves (every destroy of the 1.7.0 release tests
 * left the first three): Lambda's /aws/lambda/<function> for a function without
 * a log group in the stack, RDS Proxy's, and ECS Container Insights'. Also a log
 * group of the stack that a custom resource wrote to again after CloudFormation
 * deleted it. Only resources CloudFormation deleted count: one it kept is in use.
 */
const SERVICE_LOG_GROUPS = {
  'AWS::Lambda::Function': name => `/aws/lambda/${name}`,
  'AWS::Logs::LogGroup': name => name,
  'AWS::RDS::DBProxy': name => `/aws/rds/proxy/${name}`,
  'AWS::ECS::Cluster': name => `/aws/ecs/containerinsights/${name}/performance`
}

/**
 * Read from the deleted stack and its nested stacks, which CloudFormation keeps
 * listing by id. A stack it cannot list goes in `unlisted`, and the others are
 * still read: one failed listing does not lose the log groups found elsewhere.
 */
const log_groups_of = async (cfn, stack_id) => {
  const names = new Set()
  const unlisted = []
  const visit = async (id, depth) => {
    let NextToken
    do {
      let page
      try {
        page = await cfn.send(new ListStackResourcesCommand({ StackName: id, NextToken }))
      } catch (e) {
        const what = depth === 0 ? 'the deleted stack' : `the nested stack ${id.split('/')[1] || id}`
        unlisted.push(`Could not list the resources of ${what}, to find the log groups it leaves (${e.name})`)
        return
      }
      for (const r of page.StackResourceSummaries || []) {
        if (!r.PhysicalResourceId || r.ResourceStatus !== 'DELETE_COMPLETE') continue
        if (r.ResourceType === 'AWS::CloudFormation::Stack') {
          if (depth < 3) await visit(r.PhysicalResourceId, depth + 1)
        } else if (SERVICE_LOG_GROUPS[r.ResourceType]) {
          names.add(SERVICE_LOG_GROUPS[r.ResourceType](r.PhysicalResourceId))
        }
      }
      NextToken = page.NextToken
    } while (NextToken)
  }
  await visit(stack_id, 0)
  return { names: [...names], unlisted }
}

/**
 * Once the stack is deleted nothing writes to those log groups any more:
 * deletes them, and returns what could not be deleted, for the report.
 * `clients` replaces the AWS clients in tests.
 */
const delete_log_groups = async (region, stack_id, clients = {}) => {
  const cfn = clients.cloudformation || new CloudFormationClient({ region })
  const logs = clients.logs || new CloudWatchLogsClient({ region })
  const { names, unlisted } = await log_groups_of(cfn, stack_id)
  const deleted = []
  const left = [...unlisted]
  for (const name of names) {
    for (let attempt = 1; ; attempt++) {
      try {
        await logs.send(new DeleteLogGroupCommand({ logGroupName: name }))
        deleted.push(name)
      } catch (e) {
        if (e.name === 'ThrottlingException' && attempt < 5) {
          await new Promise(r => setTimeout(r, attempt * 1000))
          continue
        }
        // Most of the names were never created: the function logs into a group of the stack
        if (e.name !== 'ResourceNotFoundException') left.push(`Log group ${name} (could not delete it: ${e.name})`)
      }
      break
    }
  }
  if (deleted.length) {
    console.error(`\ngarnet-cdk: deleted ${deleted.length} log group${deleted.length === 1 ? '' : 's'} that AWS services created outside the stack:\n` +
      deleted.map(n => `  - ${n}`).join('\n'))
  }
  return left
}

/**
 * After a destroy, what is still there. destroy_data decides this at deploy
 * time, so check the account rather than the configuration file. `left` is
 * what delete_log_groups could not delete. `clients` replaces the AWS clients
 * in tests.
 */
const report_kept = async (region, account, started, left = [], clients = {}) => {
  const rds = clients.rds || new RDSClient({ region })
  const s3 = clients.s3 || new S3Client({ region })
  const athena = clients.athena || new AthenaClient({ region })
  const glue = clients.glue || new GlueClient({ region })
  const kept = []
  // With destroy_data the cluster is deleted without a final snapshot, so a
  // snapshot taken during this destroy proves destroy_data was false
  let snapshot_taken = false
  try {
    const { DBClusterSnapshots } = await rds.send(new DescribeDBClusterSnapshotsCommand({ DBClusterIdentifier: DB_CLUSTER, SnapshotType: 'manual' }))
    for (const snap of DBClusterSnapshots || []) {
      const fresh = new Date(snap.SnapshotCreateTime).getTime() >= started - 60000
      snapshot_taken ||= fresh
      kept.push(`Aurora snapshot ${snap.DBClusterSnapshotIdentifier} (${snap.AllocatedStorage ?? '?'} GiB, ${fresh ? 'taken by this destroy' : `from an earlier destroy, ${new Date(snap.SnapshotCreateTime).toISOString()}`}). Billed until deleted:\n` +
        `    aws rds delete-db-cluster-snapshot --region ${region} --db-cluster-snapshot-identifier ${snap.DBClusterSnapshotIdentifier}`)
    }
  } catch (e) {
    kept.push(`Could not list Aurora snapshots (${e.name})`)
  }
  for (const bucket of [`garnet-datalake-${region}-${account}`, `garnet-datalake-${region}-${account}-athena-results`]) {
    try {
      const state = await bucket_state(s3, bucket, account)
      if (state === 'kept') kept.push(`Bucket ${bucket}. To delete it, and everything in it:\n` +
        `    aws s3 rb s3://${bucket} --force --region ${region}`)
      if (state === 'expiring') kept.push(`Bucket ${bucket}, too large to empty during the destroy. S3 deletes its objects within a few days. Then delete the empty bucket:\n` +
        `    aws s3 rb s3://${bucket} --region ${region}`)
    } catch (e) {
      kept.push(`Could not check bucket ${bucket} (${e.name})`)
    }
  }
  try {
    await athena.send(new GetWorkGroupCommand({ WorkGroup: WORKGROUP }))
    kept.push(`Athena workgroup ${WORKGROUP}. To delete it, and its saved queries and query history:\n` +
      `    aws athena delete-work-group --work-group ${WORKGROUP} --recursive-delete-option --region ${region}`)
  } catch (e) {
    if (!/is not found/.test(e.message)) kept.push(`Could not check the Athena workgroup ${WORKGROUP} (${e.name})`)
  }
  try {
    await glue.send(new GetDatabaseCommand({ CatalogId: account, Name: GLUE_DATABASE }))
    kept.push(`Glue database ${GLUE_DATABASE}. To delete it, and its tables:\n` +
      `    aws glue delete-database --name ${GLUE_DATABASE} --region ${region}`)
  } catch (e) {
    if (e.name !== 'EntityNotFoundException') kept.push(`Could not check the Glue database ${GLUE_DATABASE} (${e.name})`)
  }
  kept.push(...left)
  if (!kept.length) {
    console.error('\ngarnet-cdk: the stack is deleted, and no Garnet data is left in the account.')
    return
  }
  console.error(`\ngarnet-cdk: the stack is deleted. Still in the account:\n` +
    kept.map(k => `  - ${k}`).join('\n') +
    (snapshot_taken ? `\nThis destroy kept the data because destroy_data is false. To have destroy delete it, set destroy_data: true in configuration.ts and deploy before destroying.` : ''))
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
      const result = outcome(command, stack, started, ref.deleted_at)
      if (!result) {
        note(`no output from cdk for ${Math.round((Date.now() - last_output) / 1000)}s. ` +
          `CloudFormation reports ${stack ? stack.StackStatus : 'no stack yet'}, still waiting`)
        warned = false
        continue
      }
      settled = true
      console.error(`\ngarnet-cdk: CloudFormation reports ${result.status}, but cdk stopped responding ` +
        `(a known CDK CLI issue, aws/aws-cdk-cli#2097). Stopping cdk and using the CloudFormation result.`)
      verdict = result.ok ? 0 : 1
      const outputs_file = result.ok && command === 'deploy' && setting(rest, OUTPUTS_FILE_FLAGS, 'outputsFile')
      if (outputs_file) {
        try {
          write_outputs(outputs_file, stack)
        } catch (e) {
          // cdk fails a deploy whose outputs file it cannot write in the same way. The CLI
          // is stopped all the same: left running, it outlives the wrapper
          console.error(`garnet-cdk: the stack is deployed (${result.status}), but the outputs file ` +
            `${outputs_file} could not be written (${e.code || e.name}: ${e.message})`)
          verdict = 1
        }
      }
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

/**
 * The stack once CloudFormation has stopped deleting it. cdk can exit before
 * that, when it crashes or loses its connection, and the deletion goes on.
 * Gives up after `errors` failed reads in a row.
 */
const settle = async (cfn, ref, wait_ms = CHECK_MS, errors = 3) => {
  const pause = () => new Promise(r => setTimeout(r, wait_ms))
  let failed = 0
  let said = false
  for (;;) {
    let stack
    try {
      stack = await describe(cfn, ref.id)
      failed = 0
    } catch {
      if (++failed >= errors) return undefined
      await pause()
      continue
    }
    if (stack?.StackStatus !== 'DELETE_IN_PROGRESS') return stack
    if (!said) console.error('garnet-cdk: cdk exited, but CloudFormation is still deleting the stack. Waiting for the result')
    said = true
    await pause()
  }
}

/**
 * The destroy, tried once more when CloudFormation reports DELETE_FAILED. Some
 * delete failures clear on a second try: a resource that was still being
 * created when a deploy rolled back, or an internal error on the AWS side.
 * CloudFormation retries only what is left. `run` runs cdk once and returns
 * its exit code.
 */
const destroy_until_settled = async (cfn, ref, run, retries = DESTROY_RETRIES, wait_ms = CHECK_MS) => {
  let code = await run()
  for (let attempt = 0; code !== 0; attempt++) {
    const stack = await settle(cfn, ref, wait_ms)
    if (stack?.StackStatus === 'DELETE_COMPLETE') return 0
    if (stack?.StackStatus !== 'DELETE_FAILED') return code
    const why = (await failures(cfn, ref.id)).map(f => `  - ${f}`).join('\n')
    // cdk failed before CloudFormation deleted anything (credentials, synthesis):
    // trying again fails the same way, and the failure below is an earlier one
    if (!deleted_since(stack, ref.deleted_at)) {
      console.error(`\ngarnet-cdk: cdk stopped before CloudFormation deleted anything. ` +
        `The stack is still ${stack.StackStatus} from an earlier deletion:\n${why}`)
      return code
    }
    if (attempt >= retries) {
      console.error(`\ngarnet-cdk: the deletion failed again:\n${why}`)
      return code
    }
    console.error(`\ngarnet-cdk: the deletion failed:\n${why}\nTrying again (${attempt + 1}/${retries}).`)
    ref.deleted_at = stack.DeletionTime
    code = await run()
  }
  return code
}

/**
 * Returns the exit code. `deps` replaces the configured region, the
 * CloudFormation client, cdk, the report and the cdk.json files read in tests.
 */
const main = async (argv = process.argv.slice(2), env = process.env, deps = {}) => {
  const [command, ...rest] = argv
  if (!['deploy', 'destroy'].includes(command)) {
    console.error('usage: node scripts/garnet-cdk.js deploy|destroy [cdk options]')
    return 2
  }
  // cdk reads its profile itself, from --profile or a cdk.json. The AWS calls
  // made here take it from AWS_PROFILE, which the SDK uses even when access keys
  // are also set
  const profile = setting(rest, ['--profile'], 'profile', deps.settings_files)
  if (profile) env.AWS_PROFILE = profile
  const configured = 'region' in deps ? deps.region : loadParameters().Parameters.aws_region
  const watched = watch_region(configured, env)
  if (watched.note) console.error(`garnet-cdk: ${watched.note}`)
  const cfn = (deps.cloudformation || (config => new CloudFormationClient(config)))(watched.region ? { region: watched.region } : {})
  const run = deps.run || run_cdk
  const report = deps.report || report_kept
  const clean_logs = deps.clean_logs || delete_log_groups

  const started = Date.now()
  let before
  try {
    before = await read_stack(cfn, deps.wait_ms)
  } catch (e) {
    console.error(`garnet-cdk: could not read the stack ${STACK_NAME} (${e.name}: ${e.message}). ` +
      `cdk was not started, nothing was ${command === 'destroy' ? 'deleted' : 'deployed'}: run the ${command} again`)
    return 1
  }
  const region = await cfn.config.region()
  const account = before ? before.StackId.split(':')[4] : undefined
  const ref = { id: before ? before.StackId : STACK_NAME, deleted_at: before ? before.DeletionTime : undefined }
  if (command === 'destroy' && !before) console.error(`garnet-cdk: no stack named ${STACK_NAME} in ${region}. cdk decides how this ends`)
  const args = [command, ...(command === 'destroy' && !rest.includes('--force') ? ['--force'] : []), ...rest]

  if (command === 'deploy') return run(cfn, command, args, rest, started, ref)
  const code = await destroy_until_settled(cfn, ref, () => run(cfn, command, args, rest, Date.now(), ref))
  if (code !== 0 || !account) return code
  // What is left is read from this account. A stack still there, after cdk said
  // it deleted one, means cdk used other credentials: the buckets found here
  // would be another deployment's, in use, so neither they nor the log groups
  // are touched or listed. Nor are they while the stack cannot be read
  const after = await settle(cfn, ref, deps.wait_ms)
  if (after === undefined) {
    console.error(`\ngarnet-cdk: cdk reports the stack deleted, but ${STACK_NAME} could not be read again in account ` +
      `${account} (${region}) to confirm it. Nothing is cleaned up or reported`)
    return code
  }
  if (after && after.StackStatus !== 'DELETE_COMPLETE') {
    console.error(`\ngarnet-cdk: cdk reports the stack deleted, but ${STACK_NAME} in account ${account} (${region}) ` +
      `is ${after.StackStatus}: cdk deleted a stack with other credentials than the ones used here. ` +
      'Nothing is cleaned up or reported')
    return code
  }
  await report(region, account, started, await clean_logs(region, ref.id))
  return code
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
  main().then(code => process.exit(code), e => { console.error(e); process.exit(1) })
}

module.exports = { outcome, report_kept, delete_log_groups, bucket_state, failures, run_cdk, stop, watch_region, option, setting, OUTPUTS_FILE_FLAGS, write_outputs, settle, destroy_until_settled, main }
