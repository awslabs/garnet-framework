/**
 * scripts/garnet-cdk.js beyond the watchdog (test/vpc-release.test.ts): the
 * command line, the outputs file, the destroy retry, and the report of what a
 * destroy left in the account. AWS is replaced by clients that answer the way
 * the real services did when probed (error names and messages included).
 */
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

process.env.GARNET_CDK_CHECK_SECONDS = '0.001'
const cli = require('../scripts/garnet-cdk')
const { DescribeStacksCommand, DescribeStackEventsCommand, ListStackResourcesCommand } = require('@aws-sdk/client-cloudformation')
const { DeleteLogGroupCommand } = require('@aws-sdk/client-cloudwatch-logs')
const { HeadBucketCommand, GetBucketLifecycleConfigurationCommand } = require('@aws-sdk/client-s3')

const ACCOUNT = '111111111111'
const REGION = 'ca-central-1'
const STACK_ID = `arn:aws:cloudformation:${REGION}:${ACCOUNT}:stack/Garnet/0f0e`
const LAKE = `garnet-datalake-${REGION}-${ACCOUNT}`
const ATHENA = `${LAKE}-athena-results`

const aws_error = (name: string, message: string, status?: number) =>
  Object.assign(new Error(message), { name, $metadata: status ? { httpStatusCode: status } : {} })

let errors: string[]
beforeEach(() => {
  errors = []
  jest.spyOn(console, 'error').mockImplementation((...a: any[]) => { errors.push(a.join(' ')) })
})
afterEach(() => jest.restoreAllMocks())
const printed = () => errors.join('\n')

/**
 * The stack after deletion attempt `n`. DeleteStack sets DeletionTime at every
 * call, and a stack whose deletion failed keeps it (measured in us-west-2: it
 * moved at each of three attempts, and stayed on DELETE_FAILED and DELETE_COMPLETE)
 */
const T0 = Date.parse('2026-11-17T08:00:00Z')
const deleted = (StackStatus: string, n: number) => ({ StackStatus, DeletionTime: new Date(T0 + n * 60000) })

/** CloudFormation answering DescribeStacks from `statuses`, one per call, the last one repeating. */
const cloudformation = (statuses: (string | null | Error | ReturnType<typeof deleted>)[], events: any[] = []) => {
  const calls: string[] = []
  let i = 0
  return {
    calls,
    config: { region: async () => REGION },
    async send(cmd: any) {
      if (cmd instanceof DescribeStacksCommand) {
        calls.push(cmd.input.StackName)
        const s = statuses[Math.min(i++, statuses.length - 1)]
        if (s instanceof Error) throw s
        if (s === null) throw aws_error('ValidationError', `Stack with id ${cmd.input.StackName} does not exist`)
        return { Stacks: [{ StackId: STACK_ID, StackName: 'Garnet', ...(typeof s === 'string' ? { StackStatus: s } : s) }] }
      }
      if (cmd instanceof DescribeStackEventsCommand) return { StackEvents: events }
      throw new Error(`unexpected ${cmd.constructor.name}`)
    }
  }
}

describe('command line', () => {
  test.each([
    [['--profile', 'test'], 'test'],
    [['--profile=test'], 'test'],
    [['--outputs-file=out=1.json'], undefined],
    [['--all'], undefined],
  ])('option --profile in %j is %s', (args, expected) => {
    expect(cli.option(args, '--profile')).toBe(expected)
  })

  test('keeps an = inside the value', () => {
    expect(cli.option(['--outputs-file=out=1.json'], '--outputs-file')).toBe('out=1.json')
  })
})

// cdk reads its settings from the command line, then the project's cdk.json,
// then ~/.cdk.json (settings.js in the CLI: the command line merged last wins)
describe('cdk settings', () => {
  const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'garnet-cdk-settings-'))
  const json = (content: any) => {
    const file = path.join(dir(), 'cdk.json')
    fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content))
    return file
  }

  // cdk takes --outputs-file as -O too, and as --outputsFile
  test.each([
    [['--outputs-file', 'a.json']], [['--outputs-file=a.json']], [['--outputsFile', 'a.json']], [['--outputsFile=a.json']],
    [['-O', 'a.json']], [['-O=a.json']], [['--all', '-O', 'a.json', '--require-approval', 'never']]
  ])('the outputs file in %j is a.json', (args) => {
    expect(cli.setting(args, cli.OUTPUTS_FILE_FLAGS, 'outputsFile', [])).toBe('a.json')
  })

  test('the command line wins over the project cdk.json, which wins over ~/.cdk.json', () => {
    const project = json({ app: 'npx ts-node bin/garnet.ts', outputsFile: 'project.json' })
    const user = json({ outputsFile: 'user.json' })
    expect(cli.setting(['-O', 'cli.json'], cli.OUTPUTS_FILE_FLAGS, 'outputsFile', [project, user])).toBe('cli.json')
    expect(cli.setting([], cli.OUTPUTS_FILE_FLAGS, 'outputsFile', [project, user])).toBe('project.json')
    expect(cli.setting([], cli.OUTPUTS_FILE_FLAGS, 'outputsFile', [json({ app: 'x' }), user])).toBe('user.json')
  })

  test('a file missing, unreadable or not JSON, and a value not a string, are skipped', () => {
    const skipped = [path.join(dir(), 'cdk.json'), dir(), json('{ "profile": '), json('null'), json({ profile: { name: 'x' } })]
    expect(cli.setting([], ['--profile'], 'profile', [...skipped, json({ profile: 'garnet-user' })])).toBe('garnet-user')
    expect(cli.setting([], ['--profile'], 'profile', skipped)).toBeUndefined()
  })
})

describe('outputs file written for a CLI that was stopped', () => {
  test('has the shape cdk writes: outputs by key under the stack name', () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'garnet-cdk-')), 'cdk-outputs.json')
    cli.write_outputs(file, { Outputs: [
      { OutputKey: 'GarnetEndpoint', OutputValue: 'https://api.example/' },
      { OutputKey: 'GarnetVersion', OutputValue: '1.7.0' }] })
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ Garnet: { GarnetEndpoint: 'https://api.example/', GarnetVersion: '1.7.0' } })
    cli.write_outputs(file, {})
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ Garnet: {} })
  })
})

describe('destroy, retried once', () => {
  const runs = (codes: number[]) => {
    const fn = jest.fn(async () => codes.shift() ?? 1)
    return fn
  }
  const failed_event = { LogicalResourceId: 'GarnetApiVpcLink', ResourceType: 'AWS::ApiGatewayV2::VpcLink', ResourceStatus: 'DELETE_FAILED', ResourceStatusReason: 'Internal Failure', StackId: STACK_ID }

  test('a destroy that succeeds runs cdk once', async () => {
    const run = runs([0])
    await expect(cli.destroy_until_settled(cloudformation(['DELETE_COMPLETE']), { id: STACK_ID }, run, 1, 1)).resolves.toBe(0)
    expect(run).toHaveBeenCalledTimes(1)
  })

  test('a failed deletion is explained, then tried again', async () => {
    const run = runs([1, 0])
    const ref: any = { id: STACK_ID }
    await expect(cli.destroy_until_settled(cloudformation([deleted('DELETE_FAILED', 1)], [failed_event]), ref, run, 1, 1)).resolves.toBe(0)
    expect(run).toHaveBeenCalledTimes(2)
    expect(printed()).toContain('the deletion failed:\n  - GarnetApiVpcLink (AWS::ApiGatewayV2::VpcLink): Internal Failure\nTrying again (1/1).')
    // The second run tells its own failure from the first one by the deletion time
    expect(ref.deleted_at).toEqual(deleted('DELETE_FAILED', 1).DeletionTime)
  })

  test('a deletion that fails twice says why again and returns the failure', async () => {
    const run = runs([1, 1])
    const cfn = cloudformation([deleted('DELETE_FAILED', 1), deleted('DELETE_FAILED', 2)], [failed_event])
    await expect(cli.destroy_until_settled(cfn, { id: STACK_ID }, run, 1, 1)).resolves.toBe(1)
    expect(run).toHaveBeenCalledTimes(2)
    expect(printed()).toContain('the deletion failed again:\n  - GarnetApiVpcLink (AWS::ApiGatewayV2::VpcLink): Internal Failure')
  })

  test('a retry that cdk ends before CloudFormation deletes anything is not a second failed deletion', async () => {
    // As when the credentials expire during the first attempt: the stack keeps
    // the status and the time of the first deletion
    const run = runs([1, 1])
    await expect(cli.destroy_until_settled(cloudformation([deleted('DELETE_FAILED', 1)], [failed_event]), { id: STACK_ID }, run, 1, 1)).resolves.toBe(1)
    expect(run).toHaveBeenCalledTimes(2)
    expect(printed()).not.toContain('the deletion failed again')
    expect(printed()).toContain('cdk stopped before CloudFormation deleted anything. The stack is still DELETE_FAILED from an earlier deletion:\n  - GarnetApiVpcLink')
  })

  test('a stack an earlier destroy left DELETE_FAILED is tried again only once cdk deleted it again', async () => {
    const earlier = { id: STACK_ID, deleted_at: deleted('DELETE_FAILED', 0).DeletionTime }
    const stuck = runs([1])
    await expect(cli.destroy_until_settled(cloudformation([deleted('DELETE_FAILED', 0)], [failed_event]), { ...earlier }, stuck, 1, 1)).resolves.toBe(1)
    expect(stuck).toHaveBeenCalledTimes(1)

    const retried = runs([1, 0])
    await expect(cli.destroy_until_settled(cloudformation([deleted('DELETE_FAILED', 1)], [failed_event]), { ...earlier }, retried, 1, 1)).resolves.toBe(0)
    expect(retried).toHaveBeenCalledTimes(2)
  })

  test('cdk failing after CloudFormation finished the deletion is a success', async () => {
    const run = runs([1])
    await expect(cli.destroy_until_settled(cloudformation(['DELETE_COMPLETE']), { id: STACK_ID }, run, 1, 1)).resolves.toBe(0)
    expect(run).toHaveBeenCalledTimes(1)
  })

  test('cdk exiting while CloudFormation is still deleting waits for the result', async () => {
    const run = runs([1])
    const cfn = cloudformation(['DELETE_IN_PROGRESS', 'DELETE_IN_PROGRESS', 'DELETE_COMPLETE'])
    await expect(cli.destroy_until_settled(cfn, { id: STACK_ID }, run, 1, 1)).resolves.toBe(0)
    expect(cfn.calls).toEqual([STACK_ID, STACK_ID, STACK_ID])
    expect(errors.filter(e => e.includes('still deleting'))).toHaveLength(1)
  })

  test('cdk failing on a stack that is not being deleted is not retried', async () => {
    const run = runs([1])
    await expect(cli.destroy_until_settled(cloudformation(['UPDATE_COMPLETE']), { id: STACK_ID }, run, 1, 1)).resolves.toBe(1)
    expect(run).toHaveBeenCalledTimes(1)
  })

  test('reading the stack may fail twice in a row, not three times', async () => {
    const throttled = aws_error('Throttling', 'Rate exceeded')
    await expect(cli.settle(cloudformation([throttled, throttled, 'DELETE_COMPLETE']), { id: STACK_ID }, 1)).resolves.toMatchObject({ StackStatus: 'DELETE_COMPLETE' })
    await expect(cli.settle(cloudformation([throttled, throttled, throttled, 'DELETE_COMPLETE']), { id: STACK_ID }, 1)).resolves.toBeUndefined()
  })
})

describe('main', () => {
  const setup = (statuses: (string | null | ReturnType<typeof deleted>)[], codes: number[]) => {
    const seen: any = {}
    const deps = {
      region: REGION,
      cloudformation: (config: any) => { seen.config = config; seen.profile = env.AWS_PROFILE; return cfn },
      run: jest.fn(async (..._: any[]) => codes.shift() ?? 1),
      report: jest.fn(async (..._: any[]) => undefined),
      clean_logs: jest.fn(async (..._: any[]) => ['Log group /aws/rds/proxy/garnet-proxy-rds (could not delete it: AccessDeniedException)']),
      // No cdk.json of the machine running the tests is read
      settings_files: [] as string[]
    }
    const cfn = cloudformation(statuses)
    const env: Record<string, string> = {}
    return { deps, env, seen, cfn }
  }

  test('an unknown command is a usage error', async () => {
    await expect(cli.main(['synth'], {}, { region: REGION })).resolves.toBe(2)
  })

  test('--profile is in the environment before the first AWS call', async () => {
    const { deps, env, seen } = setup(['CREATE_COMPLETE', 'DELETE_COMPLETE'], [0])
    await cli.main(['destroy', '--all', '--profile', 'garnet-test'], env, deps)
    expect(seen.profile).toBe('garnet-test')
    expect(seen.config).toEqual({ region: REGION })
  })

  test('a profile in cdk.json is in the environment before the first AWS call, and --profile wins over it', async () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'garnet-cdk-')), 'cdk.json')
    fs.writeFileSync(file, JSON.stringify({ app: 'x', profile: 'from-cdk-json' }))
    for (const [argv, expected] of [[['destroy'], 'from-cdk-json'], [['destroy', '--profile', 'from-cli'], 'from-cli']] as const) {
      const { deps, env, seen } = setup(['CREATE_COMPLETE', 'DELETE_COMPLETE'], [0])
      await cli.main([...argv], env, { ...deps, settings_files: [file] })
      expect(seen.profile).toBe(expected)
    }
  })

  // cdk said it deleted a stack, and the one in this account is still there: cdk
  // used other credentials, and the buckets here are a live deployment's
  test('a stack still there after cdk deleted one is neither cleaned up nor reported', async () => {
    const { deps, env } = setup(['CREATE_COMPLETE'], [0])
    await expect(cli.main(['destroy'], env, deps)).resolves.toBe(0)
    expect(deps.clean_logs).not.toHaveBeenCalled()
    expect(deps.report).not.toHaveBeenCalled()
    expect(printed()).toContain(`cdk reports the stack deleted, but Garnet in account ${ACCOUNT} (${REGION}) is CREATE_COMPLETE: ` +
      'cdk deleted a stack with other credentials than the ones used here. Nothing is cleaned up or reported')
  })

  test('nor is one it cannot read again, while one read again after failed reads is', async () => {
    const throttled = aws_error('Throttling', 'Rate exceeded')
    const unread = setup(['CREATE_COMPLETE', throttled, throttled, throttled, 'DELETE_COMPLETE'] as any, [0])
    await expect(cli.main(['destroy'], unread.env, { ...unread.deps, wait_ms: 1 })).resolves.toBe(0)
    expect(unread.deps.clean_logs).not.toHaveBeenCalled()
    expect(unread.deps.report).not.toHaveBeenCalled()
    expect(printed()).toContain(`cdk reports the stack deleted, but Garnet could not be read again in account ${ACCOUNT} ` +
      `(${REGION}) to confirm it. Nothing is cleaned up or reported`)
    const read = setup(['CREATE_COMPLETE', throttled, throttled, 'DELETE_COMPLETE'] as any, [0])
    await expect(cli.main(['destroy'], read.env, { ...read.deps, wait_ms: 1 })).resolves.toBe(0)
    expect(read.deps.clean_logs).toHaveBeenCalledWith(REGION, STACK_ID)
    expect(read.deps.report).toHaveBeenCalled()
  })

  test('destroy runs cdk with --force once, on the stack id, and reports what is left', async () => {
    const { deps, env } = setup(['CREATE_COMPLETE', 'DELETE_COMPLETE'], [0])
    const started = Date.now()
    await expect(cli.main(['destroy', '--all'], env, deps)).resolves.toBe(0)
    const [, command, args, rest, , ref] = deps.run.mock.calls[0]
    expect([command, args, rest, ref]).toEqual(['destroy', ['destroy', '--force', '--all'], ['--all'], { id: STACK_ID }])
    // The log groups go once the stack is gone, and what stays is in the report
    expect(deps.clean_logs).toHaveBeenCalledWith(REGION, STACK_ID)
    expect(deps.report).toHaveBeenCalledWith(REGION, ACCOUNT, expect.any(Number),
      ['Log group /aws/rds/proxy/garnet-proxy-rds (could not delete it: AccessDeniedException)'])
    expect((deps.report.mock.calls[0] as any)[2]).toBeGreaterThanOrEqual(started)
  })

  test('destroy keeps a --force given on the command line single', async () => {
    const { deps, env } = setup(['CREATE_COMPLETE', 'DELETE_COMPLETE'], [0])
    await cli.main(['destroy', '--force'], env, deps)
    expect(deps.run.mock.calls[0][2]).toEqual(['destroy', '--force'])
  })

  test('a destroy that fails after its retry reports nothing, deletes no log group, and fails', async () => {
    const { deps, env } = setup(['CREATE_COMPLETE', deleted('DELETE_FAILED', 1), deleted('DELETE_FAILED', 2)], [1, 1])
    await expect(cli.main(['destroy'], env, deps)).resolves.toBe(1)
    expect(deps.run).toHaveBeenCalledTimes(2)
    expect(deps.report).not.toHaveBeenCalled()
    expect(deps.clean_logs).not.toHaveBeenCalled()
  })

  test('destroy of a stack an earlier destroy left DELETE_FAILED starts from that deletion time', async () => {
    const { deps, env } = setup([deleted('DELETE_FAILED', 0), deleted('DELETE_FAILED', 1), 'DELETE_COMPLETE'], [1, 0])
    await expect(cli.main(['destroy'], env, deps)).resolves.toBe(0)
    expect(deps.run.mock.calls[0][5]).toEqual({ id: STACK_ID, deleted_at: deleted('DELETE_FAILED', 1).DeletionTime })
    expect(deps.run).toHaveBeenCalledTimes(2)
  })

  // Taken for "no stack", a failed read would skip the report and the log group
  // cleanup of a destroy that succeeds, and lose the time an earlier deletion failed
  test('a stack it cannot read stops it before cdk runs, and says why', async () => {
    const throttled = aws_error('Throttling', 'Rate exceeded')
    for (const command of ['destroy', 'deploy']) {
      errors.length = 0
      const { deps, env } = setup([throttled, throttled, throttled, 'DELETE_COMPLETE'] as any, [0])
      await expect(cli.main([command], env, { ...deps, wait_ms: 1 })).resolves.toBe(1)
      expect(deps.run).not.toHaveBeenCalled()
      expect(printed()).toContain(`garnet-cdk: could not read the stack Garnet (Throttling: Rate exceeded). cdk was not started, ` +
        `nothing was ${command === 'destroy' ? 'deleted' : 'deployed'}: run the ${command} again`)
    }
  })

  test('a read that fails, then works, is the stack', async () => {
    const throttled = aws_error('Throttling', 'Rate exceeded')
    const { deps, env } = setup([throttled, deleted('DELETE_FAILED', 0), deleted('DELETE_FAILED', 1), 'DELETE_COMPLETE'] as any, [1, 0])
    await expect(cli.main(['destroy'], env, { ...deps, wait_ms: 1 })).resolves.toBe(0)
    expect(deps.run.mock.calls[0][5]).toEqual({ id: STACK_ID, deleted_at: deleted('DELETE_FAILED', 1).DeletionTime })
    expect(deps.clean_logs).toHaveBeenCalledWith(REGION, STACK_ID)
    expect(deps.report).toHaveBeenCalled()
  })

  test('destroy without a stack says so and leaves the outcome to cdk', async () => {
    const { deps, env } = setup([null], [0])
    await expect(cli.main(['destroy'], env, deps)).resolves.toBe(0)
    expect(printed()).toContain(`no stack named Garnet in ${REGION}. cdk decides how this ends`)
    expect(deps.run.mock.calls[0][5]).toEqual({ id: 'Garnet' })
    expect(deps.report).not.toHaveBeenCalled()
  })

  test('deploy runs cdk once, failure included, without --force', async () => {
    const { deps, env } = setup(['UPDATE_COMPLETE', 'UPDATE_ROLLBACK_COMPLETE'], [1])
    await expect(cli.main(['deploy', '--all'], env, deps)).resolves.toBe(1)
    expect(deps.run).toHaveBeenCalledTimes(1)
    expect(deps.run.mock.calls[0][2]).toEqual(['deploy', '--all'])
    expect(deps.report).not.toHaveBeenCalled()
  })

  test('watches the configured region when AWS_REGION points elsewhere', async () => {
    const { deps, env, seen } = setup(['CREATE_COMPLETE', 'DELETE_COMPLETE'], [0])
    env.AWS_REGION = 'us-west-2'
    await cli.main(['destroy'], env, deps)
    expect(seen.config).toEqual({ region: REGION })
    expect(printed()).toContain(`AWS_REGION is us-west-2, but Garnet deploys to ${REGION}`)
  })
})

describe('what a destroy left in the account', () => {
  const started = Date.parse('2026-11-16T10:00:00Z')
  type World = { snapshots?: any[], buckets?: Record<string, 'kept' | 'expiring'>, workgroup?: boolean, database?: boolean, deny?: string[] }
  const clients = (w: World) => {
    const deny = (what: string) => { if (w.deny?.includes(what)) throw aws_error('AccessDenied', 'Access Denied', 403) }
    return {
      rds: { async send() { deny('rds'); return { DBClusterSnapshots: w.snapshots || [] } } },
      s3: {
        async send(cmd: any) {
          deny('s3')
          const state = (w.buckets || {})[cmd.input.Bucket]
          if (cmd instanceof HeadBucketCommand) {
            if (!state) throw aws_error('NotFound', 'UnknownError', 404)
            return {}
          }
          if (cmd instanceof GetBucketLifecycleConfigurationCommand) {
            if (state === 'kept') throw aws_error('NoSuchLifecycleConfiguration', 'The lifecycle configuration does not exist', 404)
            return { Rules: [{ ID: 'garnet-destroy-data', Status: 'Enabled' }, { ID: 'garnet-destroy-data-markers', Status: 'Enabled' }] }
          }
          throw new Error(`unexpected ${cmd.constructor.name}`)
        }
      },
      athena: { async send() { deny('athena'); if (!w.workgroup) throw aws_error('InvalidRequestException', 'WorkGroup is not found.', 400); return {} } },
      glue: { async send() { deny('glue'); if (!w.database) throw aws_error('EntityNotFoundException', 'Database garnetdb not found.', 400); return {} } }
    }
  }
  const snapshot = (minutes_after_start: number) => ({
    DBClusterSnapshotIdentifier: `garnet-snap-${minutes_after_start}`, AllocatedStorage: 1,
    SnapshotCreateTime: new Date(started + minutes_after_start * 60000)
  })

  test('nothing', async () => {
    await cli.report_kept(REGION, ACCOUNT, started, [], clients({}))
    expect(printed()).toContain('the stack is deleted, and no Garnet data is left in the account.')
  })

  test('a log group that could not be deleted is still in the account', async () => {
    await cli.report_kept(REGION, ACCOUNT, started, ['Log group /aws/rds/proxy/garnet-proxy-rds (could not delete it: AccessDeniedException)'], clients({}))
    expect(printed()).toContain('Still in the account:\n  - Log group /aws/rds/proxy/garnet-proxy-rds (could not delete it: AccessDeniedException)')
    expect(printed()).not.toContain('no Garnet data is left')
  })

  test('a default destroy: snapshot, buckets, workgroup and database, and how to delete them next time', async () => {
    await cli.report_kept(REGION, ACCOUNT, started, [], clients({ snapshots: [snapshot(20)], buckets: { [LAKE]: 'kept', [ATHENA]: 'kept' }, workgroup: true, database: true }))
    const out = printed()
    expect(out).toContain('garnet-snap-20 (1 GiB, taken by this destroy)')
    expect(out).toContain(`aws rds delete-db-cluster-snapshot --region ${REGION} --db-cluster-snapshot-identifier garnet-snap-20`)
    expect(out).toContain('This destroy kept the data because destroy_data is false.')
  })

  // Each item kept comes with the command that deletes it, so the data can be removed
  // without finding out how (each command run against a kept deployment, ca-central-1)
  test('each item kept comes with the command that deletes it', async () => {
    await cli.report_kept(REGION, ACCOUNT, started, [], clients({ buckets: { [LAKE]: 'kept', [ATHENA]: 'kept' }, workgroup: true, database: true }))
    const out = printed()
    expect(out).toContain(`  - Bucket ${LAKE}. To delete it, and everything in it:\n    aws s3 rb s3://${LAKE} --force --region ${REGION}\n`)
    expect(out).toContain(`  - Bucket ${ATHENA}. To delete it, and everything in it:\n    aws s3 rb s3://${ATHENA} --force --region ${REGION}\n`)
    expect(out).toContain(`  - Athena workgroup garnet. To delete it, and its saved queries and query history:\n` +
      `    aws athena delete-work-group --work-group garnet --recursive-delete-option --region ${REGION}\n`)
    expect(out).toContain(`  - Glue database garnetdb. To delete it, and its tables:\n    aws glue delete-database --name garnetdb --region ${REGION}`)
  })

  test('destroy_data that ran out of time: S3 is emptying the buckets, nothing about destroy_data being false', async () => {
    await cli.report_kept(REGION, ACCOUNT, started, [], clients({ buckets: { [LAKE]: 'expiring', [ATHENA]: 'expiring' } }))
    const out = printed()
    expect(out).toContain(`Bucket ${LAKE}, too large to empty during the destroy. S3 deletes its objects within a few days. Then delete the empty bucket:\n    aws s3 rb s3://${LAKE} --region ${REGION}`)
    expect(out).toContain(`aws s3 rb s3://${ATHENA} --region ${REGION}`)
    expect(out).not.toContain('destroy_data is false')
    expect(out).not.toContain('workgroup')
  })

  test('a snapshot from an earlier destroy is listed with its date, and proves nothing about this one', async () => {
    await cli.report_kept(REGION, ACCOUNT, started, [], clients({ snapshots: [snapshot(-3000)] }))
    const out = printed()
    expect(out).toContain('garnet-snap--3000 (1 GiB, from an earlier destroy, 2026-11-14T08:00:00.000Z)')
    expect(out).not.toContain('destroy_data is false')
  })

  test('what it may not read is said, not taken as deleted', async () => {
    await cli.report_kept(REGION, ACCOUNT, started, [], clients({ deny: ['rds', 's3', 'athena', 'glue'] }))
    const out = printed()
    expect(out).toContain('Could not list Aurora snapshots (AccessDenied)')
    expect(out).toContain(`Could not check bucket ${LAKE} (AccessDenied)`)
    expect(out).toContain('Could not check the Athena workgroup garnet (AccessDenied)')
    expect(out).toContain('Could not check the Glue database garnetdb (AccessDenied)')
    expect(out).not.toContain('no Garnet data is left')
  })

  test.each([
    [{ Rules: [{ ID: 'garnet-destroy-data', Status: 'Enabled' }] }, 'expiring'],
    [{ Rules: [{ ID: 'garnet-destroy-data', Status: 'Disabled' }] }, 'kept'],
    [{ Rules: [{ ID: 'archive', Status: 'Enabled' }] }, 'kept'],
  ])('a bucket with lifecycle %j is %s', async (lifecycle, state) => {
    const s3 = { async send(cmd: any) { return cmd instanceof HeadBucketCommand ? {} : lifecycle } }
    await expect(cli.bucket_state(s3, LAKE, ACCOUNT)).resolves.toBe(state)
  })

  test('a bucket another account owns is an error, not gone', async () => {
    const s3 = { async send() { throw aws_error('Forbidden', 'UnknownError', 403) } }
    await expect(cli.bucket_state(s3, LAKE, ACCOUNT)).rejects.toMatchObject({ name: 'Forbidden' })
  })
})

describe('log groups a destroy leaves', () => {
  const ROOT = STACK_ID
  const COMMON = `arn:aws:cloudformation:${REGION}:${ACCOUNT}:stack/Garnet-CommonContructs-WK/1a`
  const IOT = `arn:aws:cloudformation:${REGION}:${ACCOUNT}:stack/Garnet-GarnetIoT-1DJ/2b`
  const resource = (ResourceType: string, PhysicalResourceId: string, ResourceStatus = 'DELETE_COMPLETE') => ({ ResourceType, PhysicalResourceId, ResourceStatus })
  // As CloudFormation lists a deleted stack by id: every resource with its physical id and final status
  const pages: Record<string, any[]> = {
    [ROOT]: [{ StackResourceSummaries: [resource('AWS::CloudFormation::Stack', COMMON), resource('AWS::CloudFormation::Stack', IOT),
      resource('AWS::Lambda::Function', 'garnet-utils-vpc-release-lambda')] }],
    [COMMON]: [
      { StackResourceSummaries: [resource('AWS::Lambda::Function', 'Garnet-CommonContructs-WK-CustomVpcRestrictDefault-wKil93YPE4zn'),
        resource('AWS::RDS::DBProxy', 'garnet-proxy-rds')], NextToken: 'page-2' },
      { StackResourceSummaries: [resource('AWS::ECS::Cluster', 'garnet-broker-cluster'), resource('AWS::S3::Bucket', 'garnet-bucket'),
        resource('AWS::Logs::LogGroup', 'Garnet-CommonContructs-WK-UtilsLambdaAzFunctionLogs-0AU1')] }
    ],
    [IOT]: [{ StackResourceSummaries: [resource('AWS::Logs::LogGroup', 'Garnet-GarnetIoT-1DJ-GarnetIoTEventConfigLogs79505643-aKew'),
      // Kept by CloudFormation: still in use, never deleted here
      resource('AWS::Logs::LogGroup', 'Garnet-GarnetIoT-1DJ-KeptLogs', 'DELETE_SKIPPED')] }]
  }
  // `deny`: every stack, or the ids of the stacks it may not list
  const cloudformation_by_id = (deny: boolean | string[] = false) => ({
    async send(cmd: any) {
      if (!(cmd instanceof ListStackResourcesCommand)) throw new Error(`unexpected ${cmd.constructor.name}`)
      if (deny === true || (Array.isArray(deny) && deny.includes(cmd.input.StackName))) {
        throw aws_error('AccessDenied', 'not authorized to perform: cloudformation:ListStackResources', 403)
      }
      const stack_pages = pages[cmd.input.StackName]
      return stack_pages[cmd.input.NextToken ? Number(cmd.input.NextToken.split('-')[1]) - 1 : 0]
    }
  })
  // The log groups in the account, and an error to answer for some of them
  const logs = (existing: string[], failures: Record<string, Error[]> = {}) => {
    const deleted: string[] = []
    const asked: string[] = []
    return {
      deleted, asked,
      async send(cmd: any) {
        if (!(cmd instanceof DeleteLogGroupCommand)) throw new Error(`unexpected ${cmd.constructor.name}`)
        const name = cmd.input.logGroupName
        asked.push(name)
        const failure = (failures[name] || []).shift()
        if (failure) throw failure
        if (!existing.includes(name)) throw aws_error('ResourceNotFoundException', 'The specified log group does not exist.', 400)
        existing.splice(existing.indexOf(name), 1)
        deleted.push(name)
        return {}
      }
    }
  }
  // The three log groups every destroy of the release tests left, and the one a custom resource recreated
  const left_by_destroy = ['/aws/ecs/containerinsights/garnet-broker-cluster/performance',
    '/aws/lambda/Garnet-CommonContructs-WK-CustomVpcRestrictDefault-wKil93YPE4zn', '/aws/rds/proxy/garnet-proxy-rds',
    'Garnet-GarnetIoT-1DJ-GarnetIoTEventConfigLogs79505643-aKew']

  test('deletes the log groups AWS services created for the resources of the deleted stack, nested stacks included', async () => {
    const cwl = logs([...left_by_destroy, '/aws/lambda/someone-else', 'Garnet-GarnetIoT-1DJ-KeptLogs'])
    await expect(cli.delete_log_groups(REGION, ROOT, { cloudformation: cloudformation_by_id(), logs: cwl })).resolves.toEqual([])
    expect(cwl.deleted.sort()).toEqual([...left_by_destroy].sort())
    // Only names derived from the stack's own resources are ever asked for
    expect(cwl.asked.sort()).toEqual([...left_by_destroy, '/aws/lambda/garnet-utils-vpc-release-lambda',
      'Garnet-CommonContructs-WK-UtilsLambdaAzFunctionLogs-0AU1'].sort())
    expect(printed()).toContain('deleted 4 log groups that AWS services created outside the stack:\n  - ')
  })

  test('a throttled deletion is tried again, and a refused one is said', async () => {
    const throttled = aws_error('ThrottlingException', 'Rate exceeded', 400)
    const denied = aws_error('AccessDeniedException', 'not authorized to perform: logs:DeleteLogGroup', 400)
    const cwl = logs([...left_by_destroy], { '/aws/rds/proxy/garnet-proxy-rds': [throttled], '/aws/ecs/containerinsights/garnet-broker-cluster/performance': [denied] })
    await expect(cli.delete_log_groups(REGION, ROOT, { cloudformation: cloudformation_by_id(), logs: cwl }))
      .resolves.toEqual(['Log group /aws/ecs/containerinsights/garnet-broker-cluster/performance (could not delete it: AccessDeniedException)'])
    expect(cwl.deleted).toContain('/aws/rds/proxy/garnet-proxy-rds')
  }, 10000)

  test('a nested stack it may not list is said, and the log groups found in the others are still deleted', async () => {
    const cwl = logs([...left_by_destroy])
    await expect(cli.delete_log_groups(REGION, ROOT, { cloudformation: cloudformation_by_id([IOT]), logs: cwl }))
      .resolves.toEqual(['Could not list the resources of the nested stack Garnet-GarnetIoT-1DJ, to find the log groups it leaves (AccessDenied)'])
    expect(cwl.deleted.sort()).toEqual(left_by_destroy.filter(n => !n.startsWith('Garnet-GarnetIoT')).sort())
  })

  test('a deleted stack it may not list is said, not taken as leaving nothing', async () => {
    const cwl = logs([...left_by_destroy])
    await expect(cli.delete_log_groups(REGION, ROOT, { cloudformation: cloudformation_by_id(true), logs: cwl }))
      .resolves.toEqual(['Could not list the resources of the deleted stack, to find the log groups it leaves (AccessDenied)'])
    expect(cwl.asked).toEqual([])
  })
})
