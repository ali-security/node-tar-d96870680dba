'use strict'

const t = require('tap')
const nock = require('nock')
const x = require('../lib/extract.js')
const path = require('path')
const fs = require('fs')
const extractdir = path.resolve(__dirname, 'fixtures/extract')
const tars = path.resolve(__dirname, 'fixtures/tars')
const mkdirp = require('mkdirp')
const { promisify } = require('util')
const rimraf = promisify(require('rimraf'))
const mutateFS = require('mutate-fs')
const pipeline = promisify(require('stream').pipeline)
const http = require('http')
const zlib = require('zlib')
const makeTar = require('./make-tar.js')
const Pax = require('../lib/pax.js')

const tnock = (t, host, opts) => {
  nock.disableNetConnect()
  const server = nock(host, opts)
  t.teardown(function () {
    nock.enableNetConnect()
    server.done()
  })
  return server
}

t.teardown(_ => rimraf(extractdir))

t.test('basic extracting', t => {
  const file = path.resolve(tars, 'utf8.tar')
  const dir = path.resolve(extractdir, 'basic')

  t.beforeEach(async () => {
    await rimraf(dir)
    await mkdirp(dir)
  })

  const check = async t => {
    fs.lstatSync(dir + '/Ω.txt')
    fs.lstatSync(dir + '/🌟.txt')
    t.throws(_ => fs.lstatSync(dir + '/long-path/r/e/a/l/l/y/-/d/e/e/p/-' +
                               '/f/o/l/d/e/r/-/p/a/t/h/Ω.txt'))

    await rimraf(dir)
    t.end()
  }

  const files = ['🌟.txt', 'Ω.txt']
  t.test('sync', t => {
    x({ file: file, sync: true, C: dir }, files)
    return check(t)
  })

  t.test('async promisey', t => {
    return x({ file: file, cwd: dir }, files).then(_ => check(t))
  })

  t.test('async cb', t => {
    return x({ file: file, cwd: dir }, files, er => {
      if (er) {
        throw er
      }
      return check(t)
    })
  })

  t.end()
})

t.test('ensure an open stream is not prematuraly closed', t => {
  t.plan(1)

  const file = path.resolve(tars, 'long-paths.tar')
  const dir = path.resolve(extractdir, 'basic-with-stream')

  t.beforeEach(async () => {
    await rimraf(dir)
    await mkdirp(dir)
  })

  const check = async t => {
    t.ok(fs.lstatSync(dir + '/long-path'))
    await rimraf(dir)
    t.end()
  }

  t.test('async promisey', t => {
    const stream = fs.createReadStream(file, {
      highWaterMark: 1,
    })
    pipeline(
      stream,
      x({ cwd: dir })
    ).then(_ => check(t))
  })

  t.end()
})

t.test('ensure an open stream is not prematuraly closed http', t => {
  t.plan(1)

  const file = path.resolve(tars, 'long-paths.tar')
  const dir = path.resolve(extractdir, 'basic-with-stream-http')

  t.beforeEach(async () => {
    await rimraf(dir)
    await mkdirp(dir)
  })

  const check = async t => {
    t.ok(fs.lstatSync(dir + '/long-path'))
    await rimraf(dir)
    t.end()
  }

  t.test('async promisey', t => {
    tnock(t, 'http://codeload.github.com/')
      .get('/npm/node-tar/tar.gz/main')
      .delay(250)
      .reply(200, () => fs.createReadStream(file))

    http.get('http://codeload.github.com/npm/node-tar/tar.gz/main', (stream) => {
      return pipeline(
        stream,
        x({ cwd: dir })
      ).then(_ => check(t))
    })
  })

  t.end()
})

t.test('file list and filter', t => {
  const file = path.resolve(tars, 'utf8.tar')
  const dir = path.resolve(extractdir, 'filter')

  t.beforeEach(async () => {
    await rimraf(dir)
    await mkdirp(dir)
  })

  const check = async t => {
    fs.lstatSync(dir + '/Ω.txt')
    t.throws(_ => fs.lstatSync(dir + '/🌟.txt'))
    t.throws(_ => fs.lstatSync(dir + '/long-path/r/e/a/l/l/y/-/d/e/e/p/-' +
                               '/f/o/l/d/e/r/-/p/a/t/h/Ω.txt'))

    await rimraf(dir)
    t.end()
  }

  const filter = path => path === 'Ω.txt'

  t.test('sync', t => {
    x({ filter: filter, file: file, sync: true, C: dir }, ['🌟.txt', 'Ω.txt'])
    return check(t)
  })

  t.test('async promisey', t => {
    return x({ filter: filter, file: file, cwd: dir }, ['🌟.txt', 'Ω.txt']).then(_ => {
      return check(t)
    })
  })

  t.test('async cb', t => {
    return x({ filter: filter, file: file, cwd: dir }, ['🌟.txt', 'Ω.txt'], er => {
      if (er) {
        throw er
      }
      return check(t)
    })
  })

  t.end()
})

t.test('no file list', t => {
  const file = path.resolve(tars, 'body-byte-counts.tar')
  const dir = path.resolve(extractdir, 'no-list')

  t.beforeEach(async () => {
    await rimraf(dir)
    await mkdirp(dir)
  })

  const check = async t => {
    t.equal(fs.lstatSync(path.resolve(dir, '1024-bytes.txt')).size, 1024)
    t.equal(fs.lstatSync(path.resolve(dir, '512-bytes.txt')).size, 512)
    t.equal(fs.lstatSync(path.resolve(dir, 'one-byte.txt')).size, 1)
    t.equal(fs.lstatSync(path.resolve(dir, 'zero-byte.txt')).size, 0)
    await rimraf(dir)
    t.end()
  }

  t.test('sync', t => {
    x({ file: file, sync: true, C: dir })
    return check(t)
  })

  t.test('async promisey', t => {
    return x({ file: file, cwd: dir }).then(_ => {
      return check(t)
    })
  })

  t.test('async cb', t => {
    return x({ file: file, cwd: dir }, er => {
      if (er) {
        throw er
      }
      return check(t)
    })
  })

  t.end()
})

t.test('read in itty bits', t => {
  const maxReadSize = 1000
  const file = path.resolve(tars, 'body-byte-counts.tar')
  const dir = path.resolve(extractdir, 'no-list')

  t.beforeEach(async () => {
    await rimraf(dir)
    await mkdirp(dir)
  })

  const check = async t => {
    t.equal(fs.lstatSync(path.resolve(dir, '1024-bytes.txt')).size, 1024)
    t.equal(fs.lstatSync(path.resolve(dir, '512-bytes.txt')).size, 512)
    t.equal(fs.lstatSync(path.resolve(dir, 'one-byte.txt')).size, 1)
    t.equal(fs.lstatSync(path.resolve(dir, 'zero-byte.txt')).size, 0)
    await rimraf(dir)
    t.end()
  }

  t.test('sync', t => {
    x({ file: file, sync: true, C: dir, maxReadSize: maxReadSize })
    return check(t)
  })

  t.test('async promisey', t => {
    return x({ file: file, cwd: dir, maxReadSize: maxReadSize }).then(_ => {
      return check(t)
    })
  })

  t.test('async cb', t => {
    return x({ file: file, cwd: dir, maxReadSize: maxReadSize }, er => {
      if (er) {
        throw er
      }
      return check(t)
    })
  })

  t.end()
})

t.test('bad calls', t => {
  t.throws(_ => x(_ => _))
  t.throws(_ => x({ sync: true }, _ => _))
  t.throws(_ => x({ sync: true }, [], _ => _))
  t.end()
})

t.test('no file', t => {
  const Unpack = require('../lib/unpack.js')
  t.type(x(), Unpack)
  t.type(x(['asdf']), Unpack)
  t.type(x({ sync: true }), Unpack.Sync)
  t.end()
})

t.test('nonexistent', t => {
  t.throws(_ => x({ sync: true, file: 'does not exist' }))
  x({ file: 'does not exist' }).catch(_ => t.end())
})

t.test('read fail', t => {
  const poop = new Error('poop')
  t.teardown(mutateFS.fail('read', poop))

  t.throws(_ => x({ maxReadSize: 10, sync: true, file: __filename }), poop)
  t.end()
})

t.test('sync gzip error edge case test', async t => {
  const file = path.resolve(__dirname, 'fixtures/sync-gzip-fail.tgz')
  const dir = path.resolve(__dirname, 'sync-gzip-fail')
  const cwd = process.cwd()
  await mkdirp(dir + '/x')
  process.chdir(dir)
  t.teardown(async () => {
    process.chdir(cwd)
    await rimraf(dir)
  })

  x({
    sync: true,
    file: file,
    onwarn: (c, m, er) => {
      throw er
    },
  })

  t.same(fs.readdirSync(dir + '/x').sort(),
    ['1', '10', '2', '3', '4', '5', '6', '7', '8', '9'])

  t.end()
})

t.test('max decompression ratio', t => {
  const payload = Buffer.alloc(8 * 1024 * 1024)
  const bomb = zlib.gzipSync(makeTar([
    {
      path: 'bomb',
      size: payload.length,
      type: 'File',
    },
    payload,
    '',
    '',
  ]))
  const file = path.resolve(extractdir, 'bomb.tgz')
  mkdirp.sync(extractdir)
  fs.writeFileSync(file, bomb)
  t.teardown(() => rimraf(file))

  const expect = {
    tarCode: 'TAR_ABORT',
    recoverable: false,
    message: /max decompression ratio exceeded/,
  }

  // an aborted entry keeps its file open, which windows will not delete
  t.test('file extraction aborts by default', {
    saveFixture: process.platform === 'win32',
  }, async t => {
    const cwd = t.testdir({})
    t.throws(() => x({ sync: true, file, cwd }), expect, 'sync throws')
    await t.rejects(x({ file, cwd }), expect)
  })

  t.test('file extraction can disable the limit explicitly', async t => {
    const cwd = t.testdir({})
    await x({
      file,
      cwd,
      maxDecompressionRatio: Infinity,
    })
    t.equal(fs.statSync(path.resolve(cwd, 'bomb')).size, 8 * 1024 * 1024)
  })

  t.end()
})

t.test('brotli', async t => {
  const file = path.resolve(__dirname, 'fixtures/example.tbr')
  const dir = path.resolve(__dirname, 'brotli')

  t.beforeEach(async () => {
    await mkdirp(dir)
  })

  t.afterEach(async () => {
    await rimraf(dir)
  })

  t.test('fails if unknown file extension', async t => {
    const filename = path.resolve(__dirname, 'brotli/example.unknown')
    const f = fs.openSync(filename, 'a')
    fs.closeSync(f)

    const expect = new Error('TAR_BAD_ARCHIVE: Unrecognized archive format')

    t.throws(_ => x({ sync: true, file: filename }), expect)
  })

  t.test('succeeds based on file extension', t => {
    x({ sync: true, file: file, C: dir })

    t.same(fs.readdirSync(dir + '/x').sort(),
      ['1', '10', '2', '3', '4', '5', '6', '7', '8', '9'])
    t.end()
  })

  t.test('succeeds when passed explicit option', t => {
    x({ sync: true, file: file, C: dir, brotli: true })

    t.same(fs.readdirSync(dir + '/x').sort(),
      ['1', '10', '2', '3', '4', '5', '6', '7', '8', '9'])
    t.end()
  })
})

t.test('numeric pax/entry name discernment', t => {
  const numericName = '12345'
  const alphaName = 'abcde'

  // short dir names, the nested test names are too long for t.testdir()
  // to stay clear of the path length limit on windows
  let dirs = 0
  const mkdir = (t, data) => {
    const dir = path.resolve(extractdir, 'nd' + (dirs++))
    mkdirp.sync(dir)
    fs.writeFileSync(path.resolve(dir, 'tarFile'), data)
    t.teardown(() => rimraf(dir))
    return dir
  }

  for (const strict of [true, false]) {
    t.test('strict=' + strict, t => {
      for (const paxName of [numericName, alphaName]) {
        t.test('paxName=' + paxName, t => {
          for (const entryName of [numericName, alphaName]) {
            t.test('entryName=' + entryName, t => {
              const paxHeader = new Pax(
                {
                  path: paxName,
                  size: '12345\n'.length,
                },
                false
              )
              const paxData = paxHeader.encode()
              const data = makeTar([
                paxData,
                {
                  type: 'File',
                  path: entryName,
                  mode: 0o755,
                  ctime: new Date('2000-01-01T00:00:00.000Z'),
                  mtime: new Date('2000-01-01T00:00:00.000Z'),
                  size: '12345\n'.length,
                },
                '12345\n',
                '',
                '',
              ])

              t.test('sync', t => {
                const dir = mkdir(t, data)
                x({
                  strict,
                  sync: true,
                  cwd: dir,
                  file: path.resolve(dir, 'tarFile'),
                })
                t.equal(
                  fs.readFileSync(path.resolve(dir, paxName), 'utf8'),
                  '12345\n'
                )
                t.end()
              })

              t.test('async', async t => {
                const dir = mkdir(t, data)
                await x({ strict, cwd: dir, file: path.resolve(dir, 'tarFile') })
                t.equal(
                  fs.readFileSync(path.resolve(dir, paxName), 'utf8'),
                  '12345\n'
                )
              })
              t.end()
            })
          }
          t.end()
        })
      }
      t.end()
    })
  }

  t.end()
})

t.test('files filter looks at each parent directory', t => {
  const cwd = t.testdir({})
  const filter = x({ cwd }, ['x', '/abs/dir', 'p//q']).filter
  t.equal(filter('x/y', {}), true)
  const deep = 'a/'.repeat(150) + 'b'
  t.equal(filter('x/' + deep, {}), true)
  t.equal(filter('/abs/dir/' + deep, {}), true)
  t.equal(filter('y/' + deep, {}), false)
  t.equal(filter('/abs/' + deep, {}), false)
  t.equal(filter('p//q/r', {}), true)
  t.equal(filter('p/q/r', {}), false)

  const long = 'a/'.repeat(500000)
  t.equal(filter('x/' + long + 'b', {}), true)
  t.equal(filter('y/' + long + 'b', {}), false)
  t.equal(filter('/x/' + long + 'b', {}), false)
  t.end()
})

t.test('a very deep pax path does not overflow the stack', t => {
  // the recursive filter used one stack frame per path segment
  const deep = 'y/' + 'a/'.repeat(100000) + 'b'
  const data = makeTar([
    new Pax({ path: deep }, false).encode(),
    { path: 'f', type: 'File', size: 4 },
    'deep',
    { path: 'x/ok', type: 'File', size: 2 },
    'ok',
    '',
    '',
  ])

  const check = (cwd, t) => {
    t.equal(fs.readFileSync(path.resolve(cwd, 'x/ok'), 'utf8'), 'ok')
    t.same(fs.readdirSync(cwd).sort(), ['deep.tar', 'x'])
  }

  t.test('sync', t => {
    const cwd = t.testdir({ 'deep.tar': data })
    x({ cwd, sync: true, file: path.resolve(cwd, 'deep.tar') }, ['x'])
    check(cwd, t)
    t.end()
  })

  t.test('async', async t => {
    const cwd = t.testdir({ 'deep.tar': data })
    await x({ cwd, file: path.resolve(cwd, 'deep.tar') }, ['x'])
    check(cwd, t)
  })

  t.end()
})
