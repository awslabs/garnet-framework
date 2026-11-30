/**
 * The CI and CD workflows, read as text. CD deploys nothing unless the
 * repository turns it on. CI's secret scan runs the gitleaks it pins, only from
 * an archive with the pinned checksum, over the whole history, with rules that
 * allow the fake token of the tests and nothing else. The scan's step runs here
 * as the runner runs it, with curl and gitleaks faked: no test reaches the
 * network.
 */
import { spawnSync } from 'child_process'
import { createHash } from 'crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { delimiter, join } from 'path'

const ROOT = join(__dirname, '..')
const read = (...path: string[]) => readFileSync(join(ROOT, ...path), 'utf8')

type Block = { name: string, lines: string[] }

/**
 * The keys indented by `indent` spaces, each with the lines below it up to the
 * next one. A line at that indent that is not a key this reads, quoted or
 * followed by a comment, throws: it would otherwise pass for a line of the key
 * above it.
 */
const blocks = (lines: string[], indent: number): Block[] => {
  const key = new RegExp(`^ {${indent}}(['"]?)([A-Za-z0-9_-]+)\\1:\\s*(#.*)?$`)
  const at_indent = new RegExp(`^ {${indent}}[^\\s#]`)
  const found: Block[] = []
  for (const line of lines) {
    const match = key.exec(line)
    if (match) found.push({ name: match[2], lines: [] })
    else if (at_indent.test(line)) throw new Error(`not a key this reads: ${line}`)
    else if (found.length > 0) found[found.length - 1].lines.push(line)
  }
  return found
}

/** The jobs of a workflow */
const jobs = (workflow: string) => {
  const lines = workflow.split('\n')
  const start = lines.indexOf('jobs:')
  if (start === -1) throw new Error('the workflow has no jobs')
  const rest = lines.slice(start + 1)
  const end = rest.findIndex(line => /^[^\s#]/.test(line))
  return blocks(end === -1 ? rest : rest.slice(0, end), 2)
}

/** The steps of a job, each as its lines, from the one with its dash */
const steps = (job: Block) => {
  const found: string[][] = []
  let inside = false
  for (const line of job.lines) {
    if (/^ {6}- /.test(line)) {
      found.push([line])
      inside = true
    } else if (inside && (/^ {8,}\S/.test(line) || line.trim() === '')) {
      found[found.length - 1].push(line)
    } else {
      // A comment between steps, or a key of the job after them
      inside = false
    }
  }
  return found
}

/** The security job of CI: its checkout, and its secret scan's shell, environment and script */
const security = () => {
  const job = jobs(read('.github', 'workflows', 'ci.yml')).find(j => j.name === 'security')
  if (!job) throw new Error('CI has no security job')
  const step = steps(job).find(s => s[0] === '      - name: Scan for committed secrets')
  if (!step) throw new Error('the security job has no secret scan')
  for (const key of ['        env:', '        run: |']) {
    if (!step.includes(key)) throw new Error(`the secret scan has no ${key.trim()}`)
  }
  const env: Record<string, string> = {}
  for (const line of step.slice(step.indexOf('        env:') + 1)) {
    const match = /^ {10}([A-Z0-9_]+): (.+)$/.exec(line)
    if (!match) break
    env[match[1]] = match[2]
  }
  const script: string[] = []
  for (const line of step.slice(step.indexOf('        run: |') + 1)) {
    if (line.trim() !== '' && !line.startsWith(' '.repeat(10))) break
    script.push(line.slice(10))
  }
  return {
    checkout: steps(job)[0],
    shell: step.map(line => /^ {8}shell: (.+)$/.exec(line)?.[1]).find(Boolean),
    env,
    run: script.join('\n').trimEnd() + '\n'
  }
}

describe('CD', () => {
  // Read by each test, so that a workflow this cannot read fails the test reading it
  const cd = () => jobs(read('.github', 'workflows', 'cd.yml'))
  const job = (name: string) => {
    const found = cd().find(j => j.name === name)
    if (!found) throw new Error(`CD has no job ${name}`)
    return found
  }
  const conditions = (block: Block) => block.lines.filter(line => /^ {4}if:/.test(line)).map(line => line.replace(/^ {4}if:\s*/, ''))

  test('every job is skipped unless the repository variable GARNET_CD_ENABLED is true', () => {
    const all = cd()
    expect(all.map(j => j.name)).toEqual(['verify', 'deploy-dev', 'deploy-stage', 'deploy-prod', 'deploy-manual'])
    for (const block of all) {
      // One condition, the switch first, and no || that could stand in for it
      expect({ job: block.name, if: conditions(block) })
        .toEqual({ job: block.name, if: [expect.stringMatching(/^vars\.GARNET_CD_ENABLED == 'true'( && [^|]+)?$/)] })
    }
  })

  test('with CD on, a push deploys dev, then stage, then prod, and a manual run the environment it names', () => {
    expect(conditions(job('deploy-dev'))).toEqual(["vars.GARNET_CD_ENABLED == 'true' && github.event_name == 'push'"])
    expect(conditions(job('deploy-manual'))).toEqual(["vars.GARNET_CD_ENABLED == 'true' && github.event_name == 'workflow_dispatch'"])
    const needs = (name: string) => job(name).lines.find(line => /^ {4}needs:/.test(line))?.replace(/^ {4}needs:\s*/, '')
    expect(['deploy-dev', 'deploy-stage', 'deploy-prod', 'deploy-manual'].map(needs)).toEqual(['verify', 'deploy-dev', 'deploy-stage', 'verify'])
  })
})

describe('the actions of the repository', () => {
  // The runner reads an action named by a path, ./.github/actions/deploy, from
  // the workspace of the job, which is empty when the job starts: a checkout in
  // another job, or inside the action itself, comes too late to find it
  test('a job checks out the repository before it runs one', () => {
    const local: string[] = []
    for (const workflow of ['ci.yml', 'cd.yml']) {
      for (const block of jobs(read('.github', 'workflows', workflow))) {
        const uses = steps(block).map(step => /^ {6}- uses: (\S+)/.exec(step[0])?.[1])
        const first_local = uses.findIndex(action => action?.startsWith('./'))
        if (first_local === -1) continue
        local.push(`${workflow} ${block.name}`)
        expect({ job: `${workflow} ${block.name}`, before: uses.slice(0, first_local) })
          .toEqual({ job: `${workflow} ${block.name}`, before: expect.arrayContaining([expect.stringMatching(/^actions\/checkout@/)]) })
      }
    }
    expect(local).toEqual(['cd.yml deploy-dev', 'cd.yml deploy-stage', 'cd.yml deploy-prod', 'cd.yml deploy-manual'])
  })
})

describe('the secret scan', () => {
  test('it reads every commit, with bash and pipefail, and pins gitleaks 8.30.1 by its SHA-256', () => {
    const { checkout, shell, env } = security()
    expect(checkout[0]).toMatch(/^ {6}- uses: actions\/checkout@/)
    expect(checkout).toContain('          fetch-depth: 0')
    // Named, bash runs with -o pipefail; left out, it runs with -e alone
    expect(shell).toBe('bash')
    expect(env).toEqual({ GITLEAKS_VERSION: '8.30.1', GITLEAKS_SHA256: expect.stringMatching(/^[0-9a-f]{64}$/) })
  })

  test('its rules are the default ones, and allow the fake token of the tests, by its exact value, and nothing else', () => {
    const config = read('.gitleaks.toml').split('\n').filter(line => line.trim() !== '' && !line.trimStart().startsWith('#'))
    expect(config.filter(line => line.startsWith('['))).toEqual(['[extend]', '[[allowlists]]'])
    expect(config.slice(config.indexOf('[extend]') + 1, config.indexOf('[[allowlists]]'))).toEqual(['useDefault = true'])
    const allowlist = config.slice(config.indexOf('[[allowlists]]') + 1)
    // No paths, commits, stopwords or other target: a value, and only that one
    expect(allowlist.filter(line => /^\w+\s*=/.test(line)).map(line => line.split('=')[0].trim())).toEqual(['description', 'regexes'])
    const token = /const TOKEN = '([^']+)'/.exec(read('test', 'redact-outputs.test.ts'))?.[1] ?? ''
    expect(token).toMatch(/^eyJ/)
    const literal = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    expect(allowlist.map(line => /^\s*'''(.*)''',?$/.exec(line)?.[1]).filter(Boolean)).toEqual([`^${literal}$`])
  })

  describe('run as the runner runs it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'garnet-gitleaks-'))
    afterAll(() => rmSync(dir, { recursive: true, force: true }))
    const executable = (path: string, lines: string[]) => {
      writeFileSync(path, lines.join('\n') + '\n')
      chmodSync(path, 0o755)
    }

    // A gitleaks that keeps its arguments and exits as told, packed as the
    // release packs it: the program at the root of a gzipped tar
    const packed = join(dir, 'packed')
    mkdirSync(packed)
    executable(join(packed, 'gitleaks'), ['#!/bin/sh', 'printf \'%s\\n\' "$@" > "$FAKE_GITLEAKS_ARGS"', 'exit "${FAKE_GITLEAKS_EXIT:-0}"'])
    writeFileSync(join(packed, 'LICENSE'), 'Not gitleaks\n')
    const archive = join(dir, 'gitleaks.tar.gz')
    const packing = spawnSync('tar', ['-czf', archive, '-C', packed, 'gitleaks', 'LICENSE'], { encoding: 'utf8' })
    if (packing.status !== 0) throw new Error(`tar: ${packing.stderr}`)
    const sha = createHash('sha256').update(readFileSync(archive)).digest('hex')

    // curl, faked: it keeps its arguments, and writes the archive where -o
    // says, or fails as curl -f does on a 404
    const bin = join(dir, 'bin')
    mkdirSync(bin)
    executable(join(bin, 'curl'), [
      '#!/bin/sh',
      'printf \'%s\\n\' "$@" > "$FAKE_CURL_ARGS"',
      'if [ -n "$FAKE_CURL_FAIL" ]; then echo "curl: (22) The requested URL returned error: 404" >&2; exit 22; fi',
      'while [ $# -gt 0 ]; do if [ "$1" = -o ]; then out="$2"; fi; shift; done',
      'cp "$FAKE_ARCHIVE" "$out"'
    ])
    // sha256sum, failing
    const broken = join(dir, 'broken')
    mkdirSync(broken)
    executable(join(broken, 'sha256sum'), ['#!/bin/sh', 'echo "sha256sum: read error" >&2', 'exit 1'])

    /** The step, as ci.yml has it now, run with the command GitHub runs a step with shell: bash */
    const run = (env: Record<string, string> = {}, path: string[] = []) => {
      const { env: pinned, run: script } = security()
      const temp = mkdtempSync(join(dir, 'runner-temp-'))
      const file = join(temp, 'step.sh')
      writeFileSync(file, script)
      const result = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', file], {
        cwd: temp,
        encoding: 'utf8',
        env: {
          PATH: [...path, bin, process.env.PATH].join(delimiter),
          RUNNER_TEMP: temp,
          FAKE_ARCHIVE: archive,
          FAKE_CURL_ARGS: join(temp, 'curl.args'),
          FAKE_GITLEAKS_ARGS: join(temp, 'gitleaks.args'),
          ...pinned,
          ...env
        }
      })
      const args = (name: string) => existsSync(join(temp, name)) ? readFileSync(join(temp, name), 'utf8').split('\n').filter(Boolean) : undefined
      return {
        status: result.status, out: `${result.stdout}${result.stderr}`, temp, pinned,
        curl: args('curl.args'), gitleaks: args('gitleaks.args'), unpacked: existsSync(join(temp, 'gitleaks'))
      }
    }

    test('it refuses an archive without the pinned checksum, before unpacking it', () => {
      const { status, out, temp, pinned, curl, gitleaks, unpacked } = run()
      expect(curl).toEqual(['-sSfL', '-o', join(temp, 'gitleaks.tar.gz'),
        'https://github.com/gitleaks/gitleaks/releases/download/v8.30.1/gitleaks_8.30.1_linux_x64.tar.gz'])
      expect(out).toContain(`::error::The gitleaks 8.30.1 archive has SHA-256 ${sha}, not ${pinned.GITLEAKS_SHA256}`)
      expect(unpacked).toBe(false)
      expect(gitleaks).toBeUndefined()
      expect(status).toBe(1)
    })

    test('it runs the gitleaks of an archive with the checksum, over the history of HEAD and its merges, with the rules of .gitleaks.toml', () => {
      const { status, gitleaks } = run({ GITLEAKS_SHA256: sha })
      // Merges read as their diff from their first parent: without it, git log shows none for them
      expect(gitleaks).toEqual(['git', '--config', '.gitleaks.toml', '--log-opts=--diff-merges=first-parent HEAD', '--redact', '--verbose', '--no-banner', '.'])
      expect(status).toBe(0)
    })

    test('a leak found fails the step', () => {
      expect(run({ GITLEAKS_SHA256: sha, FAKE_GITLEAKS_EXIT: '1' }).status).toBe(1)
    })

    test('it fails, and runs nothing, when the download fails, or the checksum is missing or cannot be computed', () => {
      const cases: [string, Record<string, string>, string[]][] = [
        ['download', { GITLEAKS_SHA256: sha, FAKE_CURL_FAIL: '1' }, []],
        ['no checksum', { GITLEAKS_SHA256: '' }, []],
        ['sha256sum', { GITLEAKS_SHA256: sha }, [broken]]
      ]
      for (const [name, env, path] of cases) {
        const { status, gitleaks, unpacked } = run(env, path)
        expect({ name, status: status === 0 ? 'passed' : 'failed', gitleaks, unpacked }).toEqual({ name, status: 'failed', gitleaks: undefined, unpacked: false })
      }
    })
  })
})
