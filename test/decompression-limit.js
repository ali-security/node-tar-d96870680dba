'use strict'

// Decompressed data waits in memory only until the entries read it.
// One write of a small compressed archive, within the decompression
// ratio limit, must not fill memory with output that no entry reads
// yet, or with entries that wait in the queue.  GHSA-9hmx-4f52-v64x
const t = require('tap')
const zlib = require('zlib')
const Parse = require('../lib/parse.js')
const ReadEntry = require('../lib/read-entry.js')
const makeTar = require('./make-tar.js')

// A byte that does not repeat, then 63 zero bytes. gzip and brotli make
// about 1 byte of it from 20 to 40 bytes, far below the default limit.
const filler = size => {
  const buf = Buffer.alloc(size)
  let x = 1
  for (let i = 0; i < size; i += 64) {
    x = (x * 1103515245 + 12345) >>> 0
    buf[i] = x >>> 24
  }
  return buf
}

const brotli = data => zlib.brotliCompressSync(data, {
  params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 },
})

const codecs = {
  gzip: { compress: data => zlib.gzipSync(data), opt: {} },
  brotli: { compress: brotli, opt: { brotli: true } },
}

t.test('a paused entry does not get the output of all of a write', t => {
  const size = 16 * 1024 * 1024
  const body = filler(size)
  const raw = makeTar([
    { path: 'big', type: 'File', size },
    body,
    '',
    '',
  ])
  for (const [name, { compress, opt }] of Object.entries(codecs)) {
    t.test(name, t => {
      const data = compress(raw)
      const p = new Parse(opt)
      let entry = null
      // the entry is not read yet
      p.on('entry', e => entry = e)
      p.on('error', er => t.fail(er.message))
      t.equal(p.write(data), false, 'write asks the writer to wait')
      p.end()
      t.ok(entry, 'got the entry')
      t.ok(entry.bufferLength < 4 * 1024 * 1024,
        `${entry.bufferLength} bytes wait in the entry`)

      // When the entry is read, all of the archive is decompressed.
      let got = 0
      let same = true
      p.on('end', () => {
        t.equal(got, size, 'all of the body is read')
        t.ok(same, 'the body is the same')
        t.end()
      })
      entry.on('data', c => {
        same = same && c.equals(body.slice(got, got + c.length))
        got += c.length
      })
    })
  }
  t.end()
})

t.test('zero-size entries do not pile up in the queue', t => {
  const count = 20000
  const headers = []
  for (let i = 0; i < count; i++) {
    headers.push({ path: `f${i}`, type: 'File', size: 0 })
  }
  const raw = makeTar(headers.concat(['', '']))
  const cases = {
    uncompressed: raw,
    gzip: zlib.gzipSync(raw),
  }
  for (const [name, data] of Object.entries(cases)) {
    t.test(name, t => {
      // count the entries that the parser makes
      let made = 0
      const MockParse = t.mock('../lib/parse.js', {
        '../lib/read-entry.js': class extends ReadEntry {
          constructor (...args) {
            super(...args)
            made++
          }
        },
      })
      const p = new MockParse()
      let first = null
      const seen = []
      p.on('entry', e => {
        seen.push(e.path)
        if (!first) {
          // the first entry is not read yet
          first = e
        } else {
          e.resume()
        }
      })
      p.on('error', er => t.fail(er.message))
      p.on('end', () => {
        t.equal(seen.length, count, 'all of the entries are read')
        t.equal(seen[count - 1], `f${count - 1}`, 'in order')
        t.end()
      })
      p.end(data)
      t.ok(made < 10, `${made} entries made before the first is read`)
      first.resume()
    })
  }
  t.end()
})

// Node.js 10 has no limit for the output of one zlib write.
const zlibHasLimit = (() => {
  const z = zlib.createGunzip()
  const has = typeof z._maxOutputLength === 'number'
  z.close()
  return has
})()

t.test('decompression stops at the ratio limit', {
  skip: !zlibHasLimit && 'zlib has no maxOutputLength',
}, t => {
  const size = 32 * 1024 * 1024
  const raw = makeTar([
    { path: 'bomb', type: 'File', size },
    Buffer.alloc(size),
    '',
    '',
  ])
  const max = 10
  for (const [name, { compress, opt }] of Object.entries(codecs)) {
    t.test(name, t => {
      const data = compress(raw)
      // count the output that node:zlib makes in each write
      let proto = zlib.Gunzip.prototype
      while (!Object.prototype.hasOwnProperty.call(proto, '_processChunk')) {
        proto = Object.getPrototypeOf(proto)
      }
      const { _processChunk } = proto
      let made = 0
      proto._processChunk = function (...args) {
        const out = _processChunk.apply(this, args)
        // minizlib gets the list of output buffers, not one buffer
        for (const b of [].concat(out)) {
          made += b.length
        }
        return out
      }
      t.teardown(() => {
        proto._processChunk = _processChunk
      })

      const p = new Parse({ ...opt, maxDecompressionRatio: max })
      const errors = []
      p.on('entry', e => e.resume())
      p.on('error', er => errors.push(er))
      p.end(data)
      t.match(errors, [{
        tarCode: 'TAR_ABORT',
        recoverable: false,
        message: /^max decompression ratio exceeded: [0-9.]+ > 10$/,
      }])
      t.equal(errors.length, 1, 'one error')
      // zlib makes no more than the limit, and one more buffer
      const allowed = data.length * max
      t.ok(made <= allowed + 64 * 1024, `${made} bytes made, ${allowed} allowed`)
      t.end()
    })
  }
  t.end()
})

t.test('the writer can use its buffer again', t => {
  // The parser waits before the header of 'three', until the queued
  // entry 'two' is read. The data that waits is a copy.
  const body = filler(1024 * 1024)
  const raw = makeTar([
    { path: 'one', type: 'File', size: 0 },
    { path: 'two', type: 'File', size: 0 },
    { path: 'three', type: 'File', size: body.length },
    body,
    '',
    '',
  ])
  const cases = {
    uncompressed: { data: raw, opt: {} },
    gzip: { data: zlib.gzipSync(raw), opt: {} },
    brotli: { data: brotli(raw), opt: { brotli: true } },
  }
  for (const [name, { data, opt }] of Object.entries(cases)) {
    t.test(name, t => {
      const p = new Parse(opt)
      const seen = []
      const bodies = {}
      let first = null
      p.on('entry', e => {
        seen.push(e.path)
        if (!first) {
          // the first entry is not read yet
          first = e
        } else {
          const chunks = []
          e.on('end', () => bodies[e.path] = Buffer.concat(chunks))
          e.on('data', c => chunks.push(c))
        }
      })
      p.on('error', er => t.fail(er.message))
      p.on('end', () => {
        t.strictSame(seen, ['one', 'two', 'three'])
        t.ok(bodies.three && bodies.three.equals(body), 'body of three')
        t.end()
      })
      // the writer fills its buffer with other data after the write
      const chunk = Buffer.from(data)
      p.write(chunk)
      chunk.fill(0xff)
      p.end()
      first.resume()
    })
  }
  t.end()
})
