/**
 * A Jest worker keeps the module it resolved for a require of one file, and
 * uses it again in the next test files it runs. A virtual mock applies to a
 * module that cannot be found: once a test file has loaded the same code
 * without that mock, a later file's virtual mock is passed over in that worker
 * and the real package answers instead of the fake. This happened with the AWS
 * SDK clients the destroy report made dev dependencies: run after
 * bucket-ownership.test.ts, destroy-data.test.ts called CloudFormation for real.
 * A mock of an installed package must therefore not be virtual.
 */
import * as ts from 'typescript'
import { readdirSync, readFileSync } from 'fs'
import { dirname, join, relative } from 'path'

// The jest functions that declare the mock of a module: the module name, a
// factory, then options that may say virtual
const MOCKERS = ['mock', 'doMock', 'unstable_mockModule']

// The members of the jest object that give something other than the jest object
// (the Jest type of @jest/environment). Every other one returns it, so that a
// mock can be declared on what it returns, as in jest.mock(a).mock(b)
const VALUES = ['advanceTimersByTime', 'advanceTimersByTimeAsync', 'advanceTimersToNextFrame',
  'advanceTimersToNextTimer', 'advanceTimersToNextTimerAsync', 'clearAllTimers', 'createMockFromModule', 'fn',
  'getRealSystemTime', 'getSeed', 'getTimerCount', 'isEnvironmentTornDown', 'isMockFunction', 'isolateModulesAsync',
  'mocked', 'now', 'replaceProperty', 'requireActual', 'requireMock', 'runAllImmediates', 'runAllTicks', 'runAllTimers',
  'runAllTimersAsync', 'runOnlyPendingTimers', 'runOnlyPendingTimersAsync', 'setSystemTime', 'spyOn']

// The hooks a function may give the jest object back to: Jest does nothing with
// what a hook returns, other than wait for a promise
const HOOKS = ['beforeAll', 'beforeEach', 'afterAll', 'afterEach']

/** The member an access reads, x.name or x['name'], or undefined when its name is not written out */
const member = (node: ts.Node) =>
  ts.isPropertyAccessExpression(node) ? node.name.text
    : ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression) ? node.argumentExpression.text
      : undefined

/** Whether an expression is the jest object: jest itself, or a call of one of its members that returns it */
const is_jest = (e: ts.Expression): boolean => {
  if (ts.isIdentifier(e)) return e.text === 'jest'
  if (!ts.isCallExpression(e) || !(ts.isPropertyAccessExpression(e.expression) || ts.isElementAccessExpression(e.expression))) return false
  const name = member(e.expression)
  return name !== undefined && !VALUES.includes(name) && is_jest(e.expression.expression)
}

/** Whether the options of a mock make it virtual, or undefined when they cannot be read */
const virtual_option = (options: ts.Expression | undefined): boolean | undefined => {
  if (options === undefined) return false
  if (!ts.isObjectLiteralExpression(options)) return undefined
  let virtual = false
  for (const p of options.properties) {
    if (!ts.isPropertyAssignment(p) || !(ts.isIdentifier(p.name) || ts.isStringLiteral(p.name))) return undefined
    if (p.name.text !== 'virtual') continue
    if (p.initializer.kind === ts.SyntaxKind.TrueKeyword) virtual = true
    else if (p.initializer.kind !== ts.SyntaxKind.FalseKeyword) return undefined
  }
  return virtual
}

/**
 * Where `jest` is read: as the object of jest.<name>, in a type (jest.Mock), as
 * the name of a property declared, or imported as itself (import { jest } from
 * '@jest/globals'). Anywhere else, such as x.jest, it is the jest object reached
 * another way, or handed on
 */
const read_as_member = (node: ts.Identifier) => {
  const p = node.parent
  return (ts.isPropertyAccessExpression(p) && p.expression === node) ||
    (ts.isElementAccessExpression(p) && p.expression === node && ts.isStringLiteralLike(p.argumentExpression)) ||
    ts.isQualifiedName(p) ||
    ((ts.isPropertyAssignment(p) || ts.isPropertyDeclaration(p)) && p.name === node) ||
    (ts.isImportSpecifier(p) && (p.propertyName ?? p.name).getText() === 'jest' && p.name.text === 'jest')
}

/**
 * Whether the jest object a call returns goes nowhere a mock could be declared on
 * it unseen: thrown away, read at once by a member written out (a mock declared
 * there is read as any other), or given back to a hook
 */
const spent = (call: ts.CallExpression) => {
  const p = call.parent
  return ts.isExpressionStatement(p) ||
    ((ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) && p.expression === call && member(p) !== undefined) ||
    (ts.isArrowFunction(p) && p.body === call && ts.isCallExpression(p.parent) && p.parent.arguments.some(a => a === p) &&
      ts.isIdentifier(p.parent.expression) && HOOKS.includes(p.parent.expression.text))
}

/** Whether an identifier names a member or a property (x.eval, { eval: 1 }, const { arguments: a } = x) rather than reads a variable */
const names_member = (node: ts.Identifier) => {
  const p = node.parent
  return (ts.isPropertyAccessExpression(p) && p.name === node) || (ts.isQualifiedName(p) && p.right === node) ||
    (ts.isBindingElement(p) && p.propertyName === node) ||
    ((ts.isPropertyAssignment(p) || ts.isPropertyDeclaration(p) || ts.isPropertySignature(p) || ts.isMethodDeclaration(p) ||
      ts.isMethodSignature(p) || ts.isGetAccessorDeclaration(p) || ts.isSetAccessorDeclaration(p)) && p.name === node)
}

/** Whether a node is inside a function that has arguments of its own: any but an arrow function */
const in_function = (node: ts.Node): boolean =>
  node.parent !== undefined && ((ts.isFunctionLike(node.parent) && !ts.isArrowFunction(node.parent)) || in_function(node.parent))

/** Whether a node loads @jest/globals other than as import { jest } from '@jest/globals' */
const loads_jest_globals = (node: ts.Node) => {
  const globals = (e: ts.Node | undefined) => e !== undefined && ts.isStringLiteralLike(e) && e.text === '@jest/globals'
  if (ts.isImportDeclaration(node) && globals(node.moduleSpecifier)) {
    const clause = node.importClause
    return clause !== undefined && (clause.name !== undefined || (clause.namedBindings !== undefined && ts.isNamespaceImport(clause.namedBindings)))
  }
  // require('@jest/globals'), jest.requireActual('@jest/globals'), import('@jest/globals')
  return ts.isCallExpression(node) && globals(node.arguments[0]) &&
    (node.expression.kind === ts.SyntaxKind.ImportKeyword || /^(require|jest\.require\w*)$/.test(node.expression.getText()))
}

/**
 * The modules a source mocks as virtual, and each mock this cannot read: a
 * module name or options not written out in the call, a mock function of jest
 * not called where it is named, the jest object kept or handed on, or reached
 * without its name, and code run from a string. Each of those is a finding of
 * its own, so a virtual mock cannot go unseen for being written another way.
 */
const mocks_in = (text: string, file = 'source.ts') => {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
  const virtual: string[] = []
  const unreadable: string[] = []
  const at = (node: ts.Node) => `line ${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`
  const visit = (node: ts.Node) => {
    // jest.mock(...), jest['mock'](...), and on what a jest function returns: jest.mock(a).mock(...)
    const access = ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node) ? node : undefined
    const name = access === undefined ? undefined : member(access)
    if (access !== undefined && name !== undefined && MOCKERS.includes(name) && is_jest(access.expression)) {
      const call = node.parent
      if (!ts.isCallExpression(call) || call.expression !== node) {
        unreadable.push(`${at(node)}: jest.${name} is not called where it is named`)
      } else {
        // A mock that is not virtual is safe whatever its module: only a virtual one
        // needs its module name read
        const [module, , options] = call.arguments
        const virtual_flag = virtual_option(options)
        if (virtual_flag === undefined) unreadable.push(`${at(node)}: the options are not written out`)
        else if (virtual_flag && (module === undefined || !ts.isStringLiteralLike(module))) {
          unreadable.push(`${at(node)}: the module name of a virtual mock is not written out`)
        } else if (virtual_flag) virtual.push((module as ts.StringLiteralLike).text)
      }
    }
    if (ts.isCallExpression(node) && is_jest(node) && !spent(node)) {
      unreadable.push(`${at(node)}: the jest object jest.${member(node.expression)} returns is kept or handed on`)
    }
    if (ts.isIdentifier(node) && node.text === 'jest' && !read_as_member(node)) {
      unreadable.push(`${at(node)}: jest is used other than as jest.<name>`)
    }
    if (loads_jest_globals(node)) unreadable.push(`${at(node)}: @jest/globals is loaded other than as import { jest }`)
    // Jest runs each module as a function of module, exports, require, __dirname,
    // __filename and jest. So eval runs a string, which this does not read, with
    // jest in reach, and arguments outside a function holds the jest object
    if (ts.isIdentifier(node) && !names_member(node)) {
      if (node.text === 'eval') unreadable.push(`${at(node)}: eval runs code this does not read`)
      if (node.text === 'arguments' && !in_function(node)) unreadable.push(`${at(node)}: arguments outside a function holds the jest object`)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return { virtual, unreadable }
}

/** Whether a module resolves from the folder of the source that mocks it */
const installed = (name: string, file: string) => {
  try {
    require.resolve(name, { paths: [dirname(file)] })
    return true
  } catch {
    return false
  }
}

/** The problems of a source: each mock this cannot read, and each installed package it mocks as virtual */
const problems = (path: string) => {
  const { virtual, unreadable } = mocks_in(readFileSync(path, 'utf8'), path)
  return [...unreadable, ...virtual.filter(name => installed(name, path)).map(name => `mocks the installed ${name} as virtual`)]
}

// Every source of the repository, as a path from its root: a test can load a
// source from anywhere, and a mock declared there applies to that test. Only what
// npm installs, git keeps and cdk or Jest write is left out
const ROOT = join(__dirname, '..')
const LEFT_OUT = ['node_modules', '.git', 'cdk.out', 'coverage']
const sources = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(entry =>
  entry.isDirectory() ? (LEFT_OUT.includes(entry.name) ? [] : sources(join(dir, entry.name)))
    : /\.[cm]?[jt]sx?$/.test(entry.name) ? [relative(ROOT, join(dir, entry.name))] : [])
const all = sources(ROOT).sort()
// The test files and their helpers, named one by one below
const files = all.filter(f => f.split(/[\\/]/)[0] === 'test')

test('some test files mock, as virtual, packages the project does not install', () => {
  // So the check below is not passing for finding nothing
  expect(files.flatMap(f => mocks_in(readFileSync(join(ROOT, f), 'utf8'), f).virtual)).toEqual(
    expect.arrayContaining(['@aws-sdk/client-ec2', '@aws-sdk/client-sqs', 'axios']))
  // And the sources outside test/ are read too
  expect(all).toEqual(expect.arrayContaining(['bin/garnet.ts', 'scripts/garnet-cdk.js', join('.github', 'scripts', 'smoke-test.js')]))
})

test('a mock it cannot read is a finding, however it is written', () => {
  const mock = (args: string) => `jest.mock(${args})`
  for (const text of [
    "const PKG = '@aws-sdk/client-s3'; jest.doMock(PKG, () => ({}), { virtual: true })",
    mock("`@aws-sdk/${'client-s3'}`, () => ({}), { virtual: true }"),
    "const options = { virtual: true }; " + mock("'@aws-sdk/client-s3', () => ({}), options"),
    mock("'@aws-sdk/client-s3', () => ({}), { ...{ virtual: true } }"),
    mock("'@aws-sdk/client-s3', () => ({}), { virtual: !false }"),
    mock("'@aws-sdk/client-s3', () => ({}), { ['virtual']: true }"),
    "const m = jest.mock; m('@aws-sdk/client-s3', () => ({}), { virtual: true })",
    "jest.mock.call(null, '@aws-sdk/client-s3', () => ({}), { virtual: true })",
    "const { doMock } = jest",
    "const name = 'mock'; jest[name]('@aws-sdk/client-s3', () => ({}), { virtual: true })",
    "const j = jest",
    // jest's mock functions reached through another name
    "globalThis.jest.mock('@aws-sdk/client-s3', () => ({}), { virtual: true })",
    "import { jest as j } from '@jest/globals'; j.mock('@aws-sdk/client-s3', () => ({}), { virtual: true })",
    "import * as g from '@jest/globals'; g.jest.mock('@aws-sdk/client-s3', () => ({}), { virtual: true })",
    "import g from '@jest/globals'",
    "const { jest: j } = require('@jest/globals'); j.mock('@aws-sdk/client-s3', () => ({}), { virtual: true })",
    "import('@jest/globals').then(g => g.jest.mock('@aws-sdk/client-s3', () => ({}), { virtual: true }))",
    // the jest object a jest function returns, kept, handed on or read by a name not written out
    "const j = jest.mock('../configuration'); j.mock('@aws-sdk/client-s3', () => ({}), { virtual: true })",
    "const get = () => jest.resetModules(); get().mock('@aws-sdk/client-s3', () => ({}), { virtual: true })",
    "function get() { return jest.useFakeTimers() }",
    "helper(jest.resetModules())",
    "test('resets', () => jest.resetModules())",
    "(jest.mock('../configuration')).mock('@aws-sdk/client-s3', () => ({}), { virtual: true })",
    "jest.mock('../configuration')['mo' + 'ck']('@aws-sdk/client-s3', () => ({}), { virtual: true })",
    "const m = jest.resetModules().mock",
    // code run from a string, and the jest object Jest hands each module reached without its name
    "eval(\"jest.mock('@aws-sdk/client-s3', () => ({}), { virtual: true })\")",
    "const run = eval",
    "arguments[5].mock('@aws-sdk/client-s3', () => ({}), { virtual: true })",
    "const given = () => arguments"
  ]) expect([text, mocks_in(text).unreadable.length]).not.toEqual([text, 0])
})

test('it reads each way a mock is written out', () => {
  for (const mocker of ["jest.mock", "jest.doMock", "jest.unstable_mockModule", "jest['doMock']",
    // on what a jest function returns
    "jest.mock('../configuration').mock", "jest.resetModules().doMock", "jest.useFakeTimers().resetModules()['mock']"]) {
    expect(mocks_in(`${mocker}('@aws-sdk/client-s3', () => ({}), { virtual: true })`))
      .toEqual({ virtual: ['@aws-sdk/client-s3'], unreadable: [] })
  }
  expect(mocks_in("jest.mock('@aws-sdk/client-s3', () => ({}), { virtual: false })")).toEqual({ virtual: [], unreadable: [] })
  expect(mocks_in("jest.mock('@aws-sdk/client-s3', () => ({}))")).toEqual({ virtual: [], unreadable: [] })
  // Not virtual: the module name does not matter
  expect(mocks_in("jest.doMock(require.resolve('../configuration'), () => ({}))")).toEqual({ virtual: [], unreadable: [] })
  expect(mocks_in("const f: jest.Mock = jest.fn(); jest.spyOn(console, 'log'); jest.resetModules()"))
    .toEqual({ virtual: [], unreadable: [] })
  expect(mocks_in("import { jest } from '@jest/globals'; jest.mock('@aws-sdk/client-s3', () => ({}), { virtual: true })"))
    .toEqual({ virtual: ['@aws-sdk/client-s3'], unreadable: [] })
  // What a jest function returns when it is not the jest object, and the jest object given back to a hook
  expect(mocks_in("const calls = jest.fn().mock.calls; (console.error as jest.Mock).mock.calls; jest.requireActual('x').mock()"))
    .toEqual({ virtual: [], unreadable: [] })
  expect(mocks_in("beforeEach(() => jest.resetModules()); afterEach(() => jest.restoreAllMocks())")).toEqual({ virtual: [], unreadable: [] })
  // A member or a property of those names, and the arguments of a function
  expect(mocks_in("call.arguments; x.eval; const { arguments: a } = call; const o = { eval: 1 }; function f() { return arguments[0] }"))
    .toEqual({ virtual: [], unreadable: [] })
})

test.each(files)('%s writes out each mock, and mocks no installed package as virtual', (file) => {
  expect(problems(join(ROOT, file))).toEqual([])
})

test('no other source of the repository declares a mock it cannot read, or a virtual mock of an installed package', () => {
  expect(all.filter(f => !files.includes(f)).flatMap(f => problems(join(ROOT, f)).map(p => `${f}: ${p}`))).toEqual([])
})
