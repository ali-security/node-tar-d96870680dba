'use strict'

const t = require('tap')
const { lstatSync, readFileSync, readlinkSync, writeFileSync } = require('fs')
const { resolve } = require('path')
const makeTar = require('./make-tar.js')
const Pax = require('../lib/pax.js')
const x = require('../lib/extract.js')

const targetSym = '/some/absolute/path'
const absoluteWithDotDot = '/../a/target'

const getExploitTar = () => makeTar([
  // the linkpath is in a pax header, so that a long testdir path is not
  // cut off at the 100 bytes of the ustar linkpath field
  new Pax({
    path: 'exploit_hard',
    linkpath: resolve(t.testdirName, 'secret.txt'),
  }, false).encode(),
  {
    path: 'exploit_hard',
    type: 'Link',
    size: 0,
    linkpath: 'placeholder',
  },
  {
    path: 'exploit_sym',
    type: 'SymbolicLink',
    size: 0,
    linkpath: targetSym,
  },
  {
    path: 'secret.txt',
    type: 'SymbolicLink',
    linkpath: '../secret.txt',
  },
  {
    path: 'a/',
    type: 'Directory',
    mode: 0o755,
  },
  {
    path: 'a/link',
    type: 'SymbolicLink',
    linkpath: absoluteWithDotDot,
  },
  '',
  '',
])

const dir = t.testdir({
  'secret.txt': 'ORIGINAL DATA',
  'exploit.tar': getExploitTar(),
  out: { async: {}, sync: {} },
})

const tarFile = resolve(dir, 'exploit.tar')

// windows symlinks use \ as the separator
const readlink = p => readlinkSync(p).replace(/\\/g, '/')

for (const mode of ['async', 'sync']) {
  const out = resolve(dir, 'out', mode)
  const extract = async () => {
    const warnings = []
    const opt = {
      cwd: out,
      file: tarFile,
      onwarn: (c, m, { entry }) =>
        warnings.push([c, String(m), entry && entry.path]),
    }
    if (mode === 'sync') {
      x({ ...opt, sync: true })
    } else {
      await x(opt)
    }
    return warnings
  }
  const warned = (warnings, code, message, p) =>
    warnings.some(([c, m, e]) => c === code && message.test(m) && e === p)

  t.test(`${mode}: hardlink escape does not clobber target`, async t => {
    const warnings = await extract()

    t.ok(warned(warnings, 'TAR_ENTRY_INFO',
      /^stripping .+ from absolute linkpath$/, 'exploit_hard'),
    'root is stripped from the hardlink linkpath')
    writeFileSync(resolve(out, 'exploit_hard'), 'OVERWRITTEN')
    t.equal(readFileSync(resolve(dir, 'secret.txt'), 'utf8'), 'ORIGINAL DATA')
  })

  t.test(`${mode}: symlink escapes are sanitized`, async t => {
    const warnings = await extract()

    t.not(readlinkSync(resolve(out, 'exploit_sym')), targetSym)
    t.equal(readlink(resolve(out, 'exploit_sym')), 'some/absolute/path',
      'root is stripped from the symlink linkpath')
    t.throws(() => lstatSync(resolve(out, 'secret.txt')), {
      code: 'ENOENT',
    })
    t.ok(warned(warnings, 'TAR_ENTRY_ERROR',
      /^linkpath escapes extraction directory$/, 'secret.txt'),
    'escaping symlink is reported')
  })

  t.test(`${mode}: absolute symlink with .. has prefix stripped`, async t => {
    await extract()

    t.equal(
      readlink(resolve(out, 'a/link')),
      '../a/target',
      'symlink target should be normalized'
    )
  })
}
