/**
 * What audit.js lets through of an npm audit report: nothing today, and with an
 * allowance only the advisory it names, in its tree, for its package, at its
 * path. A report it cannot read, or none, fails the audit.
 */
import { spawnSync } from 'child_process'
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { delimiter, dirname, join, relative } from 'path'

const ROOT = join(__dirname, '..')
const SCRIPT = join(ROOT, '.github', 'scripts', 'audit.js')
const { ALLOWED, TREES, advisories, judge } = require(SCRIPT)

type Advisory = { source: number, name: string, dependency: string, title: string, url: string, severity: string }
type Vulnerability = { name: string, severity: string, isDirect: boolean, via: (string | Advisory | null)[], effects: string[], nodes: string[] }
type Report = { auditReportVersion: number, vulnerabilities: Record<string, Vulnerability>, metadata?: object }
type Found = { id: string, package: string, paths: string[] }

const BUNDLED = 'node_modules/aws-cdk-lib/node_modules'
const IDS = ['GHSA-q2hr-2g5m-vwhr', 'GHSA-qhr7-859c-m2p7', 'GHSA-6j4f-fj2g-mc7p', 'GHSA-g3hv-75wg-m249']

// The four allowances audit.js held for aws-cdk-lib 2.266.0, kept to test how
// an allowance is judged
const FIXTURE = [
  { tree: 'root', id: 'GHSA-q2hr-2g5m-vwhr', package: 'brace-expansion', path: `${BUNDLED}/brace-expansion` },
  { tree: 'root', id: 'GHSA-qhr7-859c-m2p7', package: 'brace-expansion', path: `${BUNDLED}/brace-expansion` },
  { tree: 'root', id: 'GHSA-6j4f-fj2g-mc7p', package: 'brace-expansion', path: `${BUNDLED}/brace-expansion` },
  { tree: 'root', id: 'GHSA-g3hv-75wg-m249', package: 'minimatch', path: `${BUNDLED}/minimatch` }
]

const advisory = (source: number, name: string, ghsa: string, severity: string, title: string): Advisory =>
  ({ source, name, dependency: name, title, url: `https://github.com/advisories/${ghsa}`, severity })

// The report npm audit --omit=dev gave for the root tree on 2026-11-18 (npm
// 11.19.0, aws-cdk-lib 2.266.0), with the fields it holds that the audit reads
const root_report = (): Report => ({
  auditReportVersion: 2,
  vulnerabilities: {
    'aws-cdk-lib': { name: 'aws-cdk-lib', severity: 'moderate', isDirect: true, via: ['minimatch'], effects: [], nodes: ['node_modules/aws-cdk-lib'] },
    'brace-expansion': {
      name: 'brace-expansion', severity: 'high', isDirect: false, effects: [], nodes: [`${BUNDLED}/brace-expansion`], via: [
        advisory(1240103, 'brace-expansion', 'GHSA-q2hr-2g5m-vwhr', 'moderate', 'Quadratic-time expansion of the `{a},b}` rewrite'),
        advisory(1240107, 'brace-expansion', 'GHSA-qhr7-859c-m2p7', 'high', 'Uncontrolled recursion on nested brace groups'),
        advisory(1240111, 'brace-expansion', 'GHSA-6j4f-fj2g-mc7p', 'high', 'Uncontrolled recursion in parseCommaParts')]
    },
    minimatch: {
      name: 'minimatch', severity: 'moderate', isDirect: false, effects: ['aws-cdk-lib'], nodes: [`${BUNDLED}/minimatch`], via: [
        advisory(1244623, 'minimatch', 'GHSA-g3hv-75wg-m249', 'moderate', 'Globparts amplification')]
    }
  },
  metadata: { vulnerabilities: { info: 0, low: 0, moderate: 2, high: 1, critical: 0, total: 3 } }
})
const clean_report = (): Report => ({ auditReportVersion: 2, vulnerabilities: {}, metadata: { vulnerabilities: { total: 0 } } })

// Another package with an advisory, as npm reports one
const with_axios = (report: Report, severity = 'low') => {
  report.vulnerabilities.axios = { name: 'axios', severity, isDirect: false, effects: [], nodes: ['node_modules/axios'],
    via: [advisory(1250000, 'axios', 'GHSA-xxxx-yyyy-zzzz', severity, 'A new advisory')] }
  return report
}

const ids = (found: Found[]) => found.map(a => a.id).sort()

test('a report with allowed advisories: those allowed, and only those', () => {
  const found = advisories(root_report())
  // aws-cdk-lib is vulnerable through minimatch, and has no advisory of its own
  expect(ids(found)).toEqual([...IDS].sort())
  const { allowed, refused, stale } = judge(found, 'root', FIXTURE)
  expect(ids(allowed)).toEqual([...IDS].sort())
  expect(refused).toEqual([])
  expect(stale).toEqual([])
})

test('no advisory is allowed: the four once allowed in aws-cdk-lib are refused', () => {
  expect(ALLOWED).toEqual([])
  const { allowed, refused, stale } = judge(advisories(root_report()), 'root')
  expect(allowed).toEqual([])
  expect(ids(refused)).toEqual([...IDS].sort())
  expect(stale).toEqual([])
})

test('it audits the root tree without its dev dependencies, and the Lambda layer', () => {
  expect(TREES.map((t: { tree: string, dir: string, args: string[] }) => [t.tree, relative(ROOT, t.dir), t.args]))
    .toEqual([['root', '', ['--omit=dev']], ['layer', join('lib', 'layers', 'nodejs'), []]])
})

test('an advisory not allowed is refused, whatever its severity', () => {
  for (const severity of ['info', 'low', 'moderate', 'high', 'critical']) {
    const { allowed, refused } = judge(advisories(with_axios(root_report(), severity)), 'root', FIXTURE)
    expect(ids(refused)).toEqual(['GHSA-xxxx-yyyy-zzzz'])
    expect(allowed).toHaveLength(4)
  }
  // aws-cdk-lib with an advisory of its own
  const report = root_report()
  report.vulnerabilities['aws-cdk-lib'].via.push(advisory(1260000, 'aws-cdk-lib', 'GHSA-aaaa-bbbb-cccc', 'high', 'Its own'))
  expect(ids(judge(advisories(report), 'root', FIXTURE).refused)).toEqual(['GHSA-aaaa-bbbb-cccc'])
  // An advisory npm gives no GitHub ID for
  const unnamed = root_report()
  unnamed.vulnerabilities.minimatch.via = [{ ...advisory(1244623, 'minimatch', 'x', 'moderate', 'No ID'), url: 'https://www.npmjs.com/advisories/1244623' }]
  expect(ids(judge(advisories(unnamed), 'root', FIXTURE).refused)).toEqual(['npm-1244623'])
})

test('an allowed advisory is refused at another path, in another package, in the layer or with no path', () => {
  const at = (nodes: string[]) => {
    const report = root_report()
    report.vulnerabilities.minimatch.nodes = nodes
    return ids(judge(advisories(report), 'root', FIXTURE).refused)
  }
  // The same copy of minimatch outside aws-cdk-lib, which a deployed dependency could bring
  expect(at(['node_modules/minimatch'])).toEqual(['GHSA-g3hv-75wg-m249'])
  expect(at([`${BUNDLED}/minimatch`, 'node_modules/minimatch'])).toEqual(['GHSA-g3hv-75wg-m249'])
  // Refused, while npm still reports it at the allowed path: its allowance is not to be removed
  const both = root_report()
  both.vulnerabilities.minimatch.nodes = [`${BUNDLED}/minimatch`, 'node_modules/minimatch']
  expect(judge(advisories(both), 'root', FIXTURE).stale).toEqual([])
  expect(at([])).toEqual(['GHSA-g3hv-75wg-m249'])
  expect(at([`${BUNDLED}/minimatch`])).toEqual([])
  // The advisory of minimatch, said of another package
  const other = root_report()
  other.vulnerabilities.minimatch.via = [advisory(1244623, 'glob', 'GHSA-g3hv-75wg-m249', 'moderate', 'Globparts amplification')]
  expect(ids(judge(advisories(other), 'root', FIXTURE).refused)).toEqual(['GHSA-g3hv-75wg-m249'])
  // Allowed in the root tree only
  const layer = judge(advisories(root_report()), 'layer', FIXTURE)
  expect(ids(layer.refused)).toEqual([...IDS].sort())
  expect(layer.stale).toEqual([])
})

test('it says which allowance npm no longer has a use for', () => {
  // aws-cdk-lib with a minimatch that has none of the advisories
  const report = root_report()
  delete (report.vulnerabilities as Record<string, Vulnerability | undefined>).minimatch
  report.vulnerabilities['aws-cdk-lib'].via = ['brace-expansion']
  const { allowed, refused, stale } = judge(advisories(report), 'root', FIXTURE)
  expect(refused).toEqual([])
  expect(allowed).toHaveLength(3)
  expect(stale).toEqual([FIXTURE[3]])
  expect(judge(advisories(clean_report()), 'root', FIXTURE).stale).toEqual(FIXTURE)
})

test('a report it cannot read is no report', () => {
  expect(() => advisories({ error: { code: 'ENOAUDIT', summary: 'Your configured registry does not support audit requests' } }))
    .toThrow('npm audit gave no report: Your configured registry does not support audit requests')
  // npm 6's report, a report of a version npm does not give yet, and a report with nothing in it
  for (const report of [null, undefined, {}, 'text', { auditReportVersion: 1, advisories: {} }, { auditReportVersion: 3, vulnerabilities: {} },
    { auditReportVersion: 2 }, { auditReportVersion: 2, vulnerabilities: null }]) {
    expect(() => advisories(report)).toThrow('npm audit gave no report')
  }
  // A package vulnerable through one the report does not list
  const through = root_report()
  through.vulnerabilities['aws-cdk-lib'].via = ['glob']
  expect(() => advisories(through)).toThrow('aws-cdk-lib is vulnerable through glob, which the report does not list')
  const no_paths = root_report() as unknown as { vulnerabilities: Record<string, Record<string, unknown>> }
  delete no_paths.vulnerabilities.minimatch.nodes
  expect(() => advisories(no_paths)).toThrow('the report gives no advisories or paths for minimatch')
  const unreadable = root_report()
  unreadable.vulnerabilities.minimatch.via = [null]
  expect(() => advisories(unreadable)).toThrow('the report gives an advisory of minimatch it cannot read')
})

describe('run as CI runs it', () => {
  // npm, faked: it gives the report written for the tree it runs in, and keeps
  // what it was asked. npm's registry is a closed local port, in case it is not
  const dir = mkdtempSync(join(tmpdir(), 'garnet-audit-'))
  afterAll(() => rmSync(dir, { recursive: true, force: true }))
  const npm = join(dir, 'npm')
  writeFileSync(npm, `#!/usr/bin/env node
const fs = require('fs')
const path = require('path')
fs.appendFileSync(process.env.FAKE_NPM_LOG, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd() }) + '\\n')
const tree = process.cwd().endsWith(path.join('lib', 'layers', 'nodejs')) ? 'layer' : 'root'
const text = fs.readFileSync(path.join(process.env.FAKE_NPM_DIR, tree + '.json'), 'utf8')
process.stdout.write(text)
let found = true
try { found = Object.keys(JSON.parse(text).vulnerabilities).length > 0 } catch {}
process.exit(found ? 1 : 0)
`)
  chmodSync(npm, 0o755)

  const run = (root: Report | object | string, layer: Report | object | string, path = [dir, dirname(process.execPath), process.env.PATH].join(delimiter)) => {
    const reports = mkdtempSync(join(dir, 'reports-'))
    for (const [tree, report] of [['root', root], ['layer', layer]] as const) {
      writeFileSync(join(reports, `${tree}.json`), typeof report === 'string' ? report : JSON.stringify(report))
    }
    const log = join(reports, 'calls.log')
    writeFileSync(log, '')
    const result = spawnSync(process.execPath, [SCRIPT], {
      encoding: 'utf8',
      env: {
        ...process.env, PATH: path,
        FAKE_NPM_DIR: reports, FAKE_NPM_LOG: log, npm_config_registry: 'http://127.0.0.1:9'
      }
    })
    const calls = readFileSync(log, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
    return { status: result.status, out: result.stdout, calls }
  }

  // npm sees the folder it runs in with its links resolved, as /private/tmp for /tmp on macOS
  test('it passes on clean trees, after auditing each tree as it should be', () => {
    const { status, out, calls } = run(clean_report(), clean_report())
    expect(calls).toEqual([
      { args: ['audit', '--json', '--omit=dev'], cwd: realpathSync(ROOT) },
      { args: ['audit', '--json'], cwd: realpathSync(join(ROOT, 'lib', 'layers', 'nodejs')) }
    ])
    expect(out).toContain('Root, without dev dependencies (npm audit --omit=dev): 0 advisories, 0 allowed\n')
    expect(out).toContain('Lambda layer (npm audit): 0 advisories, 0 allowed\n')
    expect(out).not.toContain('::error::')
    expect(out).not.toContain('::warning::')
    expect(status).toBe(0)
  })

  test('it fails on the four advisories once allowed in aws-cdk-lib', () => {
    const { status, out } = run(root_report(), clean_report())
    expect(out).toContain('Root, without dev dependencies (npm audit --omit=dev): 4 advisories, 0 allowed\n')
    expect(out).toContain(`::error::Root, without dev dependencies: GHSA-g3hv-75wg-m249 in minimatch (moderate) at ${BUNDLED}/minimatch: Globparts amplification https://github.com/advisories/GHSA-g3hv-75wg-m249\n`)
    expect(out.match(/::error::/g)).toHaveLength(4)
    expect(status).toBe(1)
  })

  test('it fails on an advisory not allowed, in either tree', () => {
    const root = run(with_axios(clean_report()), clean_report())
    expect(root.out).toContain('::error::Root, without dev dependencies: GHSA-xxxx-yyyy-zzzz in axios (low) at node_modules/axios: A new advisory https://github.com/advisories/GHSA-xxxx-yyyy-zzzz\n')
    expect(root.status).toBe(1)
    const layer = run(clean_report(), with_axios(clean_report()))
    expect(layer.out).toContain('::error::Lambda layer: GHSA-xxxx-yyyy-zzzz in axios')
    expect(layer.status).toBe(1)
  })

  test('it fails when npm audit gives no report, and still audits the other tree', () => {
    const crashed = run('npm error code ECONNREFUSED', clean_report())
    expect(crashed.out).toContain('::error::Root, without dev dependencies (npm audit --omit=dev): npm audit printed no report (exit 1)')
    expect(crashed.calls).toHaveLength(2)
    expect(crashed.status).toBe(1)
    const refused = run(clean_report(), { error: { code: 'ENOAUDIT', summary: 'Your configured registry does not support audit requests' } })
    expect(refused.out).toContain('::error::Lambda layer (npm audit): npm audit gave no report: Your configured registry does not support audit requests')
    expect(refused.status).toBe(1)
  })

  test('it fails when npm cannot be run', () => {
    // A PATH with no npm on it: node itself runs the script from its own path
    const empty = mkdtempSync(join(dir, 'no-npm-'))
    const { status, out, calls } = run(clean_report(), clean_report(), empty)
    expect(calls).toEqual([])
    expect(out).toContain('::error::Root, without dev dependencies (npm audit --omit=dev): spawnSync npm ENOENT\n')
    expect(out).toContain('::error::Lambda layer (npm audit): spawnSync npm ENOENT\n')
    expect(status).toBe(1)
  })
})
