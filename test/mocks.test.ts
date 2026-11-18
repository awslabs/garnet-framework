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
import { dirname, join } from 'path'

// The jest functions that declare the mock of a module: the module name, a
// factory, then options that may say virtual
const MOCKERS = ['mock', 'doMock', 'unstable_mockModule']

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
 * The modules a test file mocks as virtual, and each mock this cannot read: a
 * module name or options not written out in the call, a mock function of jest
 * not called where it is named, or jest itself handed on. Each of those is a
 * finding of its own, so a virtual mock cannot go unseen for being written
 * another way.
 */
const mocks_in = (text: string, file = 'source.ts') => {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
  const virtual: string[] = []
  const unreadable: string[] = []
  const at = (node: ts.Node) => `line ${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`
  const visit = (node: ts.Node) => {
    // jest.mock(...), and jest['mock'](...)
    const access = ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node) ? node : undefined
    const name = access === undefined ? undefined
      : ts.isPropertyAccessExpression(access) ? access.name.text
        : ts.isStringLiteralLike(access.argumentExpression) ? access.argumentExpression.text : undefined
    if (access !== undefined && name !== undefined && MOCKERS.includes(name) &&
      ts.isIdentifier(access.expression) && access.expression.text === 'jest') {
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
    if (ts.isIdentifier(node) && node.text === 'jest' && !read_as_member(node)) {
      unreadable.push(`${at(node)}: jest is used other than as jest.<name>`)
    }
    if (loads_jest_globals(node)) unreadable.push(`${at(node)}: @jest/globals is loaded other than as import { jest }`)
    ts.forEachChild(node, visit)
  }
  visit(source)
  return { virtual, unreadable }
}

/** Whether a module resolves from the folder of the test file that mocks it */
const installed = (name: string, file: string) => {
  try {
    require.resolve(name, { paths: [dirname(file)] })
    return true
  } catch {
    return false
  }
}

// Every source under test/, in subfolders too: the test files and their helpers
const files = (readdirSync(__dirname, { recursive: true }) as string[])
  .filter(f => /\.[cm]?[jt]sx?$/.test(f) && !f.split(/[\\/]/).includes('node_modules')).sort()

test('some test files mock, as virtual, packages the project does not install', () => {
  // So the check below is not passing for finding nothing
  expect(files.flatMap(f => mocks_in(readFileSync(join(__dirname, f), 'utf8'), f).virtual)).toEqual(
    expect.arrayContaining(['@aws-sdk/client-ec2', '@aws-sdk/client-sqs', 'axios']))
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
    "import('@jest/globals').then(g => g.jest.mock('@aws-sdk/client-s3', () => ({}), { virtual: true }))"
  ]) expect([text, mocks_in(text).unreadable.length]).not.toEqual([text, 0])
})

test('it reads each way a mock is written out', () => {
  for (const mocker of ["jest.mock", "jest.doMock", "jest.unstable_mockModule", "jest['doMock']"]) {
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
})

test.each(files)('%s writes out each mock, and mocks no installed package as virtual', (file) => {
  const path = join(__dirname, file)
  const { virtual, unreadable } = mocks_in(readFileSync(path, 'utf8'), file)
  expect(unreadable).toEqual([])
  expect(virtual.filter(name => installed(name, path))).toEqual([])
})
