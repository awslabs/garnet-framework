#!/usr/bin/env node
/**
 * npm audit of the dependencies Garnet runs: the root project without its dev
 * dependencies, which synthesizes the stack, and the Lambda layer, which is
 * deployed with the functions.
 *
 *   node .github/scripts/audit.js
 *
 * npm audit fails on any advisory, and cannot set one aside. This reads its
 * report and fails on every advisory but those ALLOWED names, each in one tree,
 * for one package, at one path, and says which allowed advisory npm no longer
 * reports, so that its exception can go. A report it cannot read fails it too,
 * and so does an npm audit that gives none: a registry that does not answer
 * does not pass for a clean audit.
 */

const { spawnSync } = require('child_process')
const { join } = require('path')

const ROOT = join(__dirname, '..', '..')

// The trees audited, where, and what npm audit is given there
const TREES = [
  { tree: 'root', label: 'Root, without dev dependencies', dir: ROOT, args: ['--omit=dev'] },
  { tree: 'layer', label: 'Lambda layer', dir: join(ROOT, 'lib', 'layers', 'nodejs'), args: [] }
]

// The advisories allowed. aws-cdk-lib bundles its own brace-expansion and
// minimatch (5.0.9 and 10.2.5 in aws-cdk-lib 2.266.0), which run when the app is
// synthesized, on the machine that synthesizes it: none of the assets a
// synthesis deploys contains either. Each advisory is a denial of service from a
// crafted glob or brace pattern, and the patterns come from the code being
// synthesized: whoever can change that code can already run anything there.
// Remove an entry once npm no longer reports it.
const BUNDLED = 'node_modules/aws-cdk-lib/node_modules'
const ALLOWED = [
  { tree: 'root', id: 'GHSA-q2hr-2g5m-vwhr', package: 'brace-expansion', path: `${BUNDLED}/brace-expansion` },
  { tree: 'root', id: 'GHSA-qhr7-859c-m2p7', package: 'brace-expansion', path: `${BUNDLED}/brace-expansion` },
  { tree: 'root', id: 'GHSA-6j4f-fj2g-mc7p', package: 'brace-expansion', path: `${BUNDLED}/brace-expansion` },
  { tree: 'root', id: 'GHSA-g3hv-75wg-m249', package: 'minimatch', path: `${BUNDLED}/minimatch` }
]

/** The GitHub advisory ID in the URL of an advisory, or npm's number for it when the URL holds none */
const advisory_id = via => (/GHSA(-[0-9a-z]{4}){3}/.exec(String(via.url)) ?? [`npm-${via.source}`])[0]

/**
 * The advisories of an npm audit report (npm 7 and later), each with the
 * package it is for and the paths where that package is installed. Throws when
 * the report is not one, or says a package is vulnerable through another it
 * does not list.
 */
const advisories = report => {
  const object = value => value !== null && typeof value === 'object'
  if (!object(report) || report.auditReportVersion !== 2 || !object(report.vulnerabilities)) {
    const error = object(report) && object(report.error) ? report.error : undefined
    throw new Error(`npm audit gave no report${error ? `: ${error.summary || error.code}` : ''}`)
  }
  const found = []
  for (const [name, vulnerability] of Object.entries(report.vulnerabilities)) {
    if (!object(vulnerability) || !Array.isArray(vulnerability.via) || !Array.isArray(vulnerability.nodes)) {
      throw new Error(`the report gives no advisories or paths for ${name}`)
    }
    for (const via of vulnerability.via) {
      // A package vulnerable through another, which the report lists with its own advisories
      if (typeof via === 'string') {
        if (!Object.hasOwn(report.vulnerabilities, via)) throw new Error(`${name} is vulnerable through ${via}, which the report does not list`)
        continue
      }
      if (!object(via)) throw new Error(`the report gives an advisory of ${name} it cannot read`)
      found.push({ id: advisory_id(via), package: via.name, title: via.title, severity: via.severity, url: via.url, paths: vulnerability.nodes })
    }
  }
  return found
}

/**
 * The allowed advisories of a tree, those not allowed, and the allowances npm no
 * longer has a use for. An allowance is of no use only once npm reports its
 * advisory at its path no more: one also found at another path is refused, and
 * its allowance still describes what npm reports.
 */
const judge = (found, tree) => {
  const allowance = a => ALLOWED.find(e => e.tree === tree && e.id === a.id && e.package === a.package &&
    a.paths.length > 0 && a.paths.every(path => path === e.path))
  const allowed = found.filter(a => allowance(a) !== undefined)
  const refused = found.filter(a => allowance(a) === undefined)
  const stale = ALLOWED.filter(e => e.tree === tree && !found.some(a => a.id === e.id && a.package === e.package && a.paths.includes(e.path)))
  return { allowed, refused, stale }
}

/** The report npm audit gives for a tree */
const audit = ({ dir, args }) => {
  const npm = spawnSync('npm', ['audit', '--json', ...args], {
    cwd: dir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, shell: process.platform === 'win32'
  })
  if (npm.error) throw npm.error
  // npm audit exits with 1 when it finds an advisory: its report says which
  try {
    return JSON.parse(npm.stdout)
  } catch {
    throw new Error(`npm audit printed no report (exit ${npm.status}): ${String(npm.stderr).trim().slice(-500)}`)
  }
}

const plural = (count, one, many) => `${count} ${count === 1 ? one : many}`
const describe = a => `${a.id} in ${a.package} (${a.severity}) at ${a.paths.join(', ') || 'no path'}: ${a.title}`

const main = () => {
  let failed = false
  for (const tree of TREES) {
    const command = ['npm audit', ...tree.args].join(' ')
    let found
    try {
      found = advisories(audit(tree))
    } catch (error) {
      console.log(`::error::${tree.label} (${command}): ${error.message}`)
      failed = true
      continue
    }
    const { allowed, refused, stale } = judge(found, tree.tree)
    console.log(`${tree.label} (${command}): ${plural(found.length, 'advisory', 'advisories')}, ${allowed.length} allowed`)
    for (const a of allowed) console.log(`  allowed: ${describe(a)}`)
    for (const a of refused) console.log(`::error::${tree.label}: ${describe(a)} ${a.url}`)
    for (const e of stale) {
      console.log(`::warning::${tree.label}: npm no longer reports ${e.id} in ${e.package} at ${e.path}: remove it from ALLOWED in .github/scripts/audit.js`)
    }
    if (refused.length > 0) failed = true
  }
  if (failed) process.exitCode = 1
}

if (require.main === module) main()

module.exports = { ALLOWED, TREES, advisories, judge }
