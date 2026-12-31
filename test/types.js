'use strict'
// not much to test here, just 2 maps.
const t = require('tap')
const types = require('../lib/types.js')
t.equal(types.name.get('0'), 'File')
t.equal(types.code.get('File'), '0')

t.test('only normal fs types can be the subject of extended headers', t => {
  const normal = [
    'File',
    'OldFile',
    'Link',
    'SymbolicLink',
    'CharacterDevice',
    'BlockDevice',
    'Directory',
    'FIFO',
    'ContiguousFile',
    'GNUDumpDir',
  ]
  for (const [code, name] of types.name) {
    t.equal(types.normalFsTypes.has(code), normal.includes(name),
      `${JSON.stringify(code)} ${name}`)
  }
  for (const meta of ['x', 'g', 'L', 'K', 'N', 'X']) {
    t.notOk(types.normalFsTypes.has(meta), `${meta} is meta`)
  }
  t.end()
})
