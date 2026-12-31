'use strict'

// this[BUFFER] is the remainder of a chunk if we're waiting for
// the full 512 bytes of a header to come in.  We will Buffer.concat()
// it to the next write(), which is a mem copy, but a small one.
//
// this[QUEUE] is a Yallist of entries that haven't been emitted
// yet this can only get filled up if the user keeps write()ing after
// a write() returns false, or does a write() with more than one entry
//
// We don't buffer chunks, we always parse them and either create an
// entry, or push it into the active entry.  The ReadEntry class knows
// to throw data away if .ignore=true
//
// Shift entry off the buffer when it emits 'end', and emit 'entry' for
// the next one in the list.
//
// At any time, we're pushing body chunks into the entry at WRITEENTRY,
// and waiting for 'end' on the entry at READENTRY
//
// ignored entries get .resume() called on them straight away

const warner = require('./warn-mixin.js')
const Header = require('./header.js')
const EE = require('events')
const Yallist = require('yallist')
const maxMetaEntrySize = 1024 * 1024
const Entry = require('./read-entry.js')
const Pax = require('./pax.js')
const zlib = require('minizlib')
const { nextTick } = require('process')

const gzipHeader = Buffer.from([0x1f, 0x8b])
const STATE = Symbol('state')
const WRITEENTRY = Symbol('writeEntry')
const READENTRY = Symbol('readEntry')
const NEXTENTRY = Symbol('nextEntry')
const PROCESSENTRY = Symbol('processEntry')
const EX = Symbol('extendedHeader')
const GEX = Symbol('globalExtendedHeader')
const META = Symbol('meta')
const EMITMETA = Symbol('emitMeta')
const BUFFER = Symbol('buffer')
const QUEUE = Symbol('queue')
const ENDED = Symbol('ended')
const EMITTEDEND = Symbol('emittedEnd')
const EMIT = Symbol('emit')
const UNZIP = Symbol('unzip')
const CONSUMECHUNK = Symbol('consumeChunk')
const CONSUMECHUNKSUB = Symbol('consumeChunkSub')
const CONSUMEBODY = Symbol('consumeBody')
const CONSUMEMETA = Symbol('consumeMeta')
const CONSUMEHEADER = Symbol('consumeHeader')
const CONSUMING = Symbol('consuming')
const BUFFERCONCAT = Symbol('bufferConcat')
const MAYBEEND = Symbol('maybeEnd')
const WRITING = Symbol('writing')
const ABORTED = Symbol('aborted')
const DONE = Symbol('onDone')
const SAW_VALID_ENTRY = Symbol('sawValidEntry')
const SAW_NULL_BLOCK = Symbol('sawNullBlock')
const SAW_EOF = Symbol('sawEOF')
const CLOSESTREAM = Symbol('closeStream')
const MAX_DECOMPRESSION_RATIO = 1000
const COMPRESSEDBYTESREAD = Symbol('compressedBytesRead')
const DECOMPRESSEDBYTESREAD = Symbol('decompressedBytesRead')
const CHECKDECOMPRESSIONRATIO = Symbol('checkDecompressionRatio')
const HELD = Symbol('held')
const RAWHELD = Symbol('rawHeld')
const HELDPOS = Symbol('heldPos')
const ZIPEND = Symbol('zipEnd')
const ZIPENDED = Symbol('zipEnded')
const ZIPLIMIT = Symbol('zipLimit')
const ZIPWRITE = Symbol('zipWrite')
const SETZIPLIMIT = Symbol('setZipLimit')
const FEEDING = Symbol('feeding')
const RESUME = Symbol('resume')
const CONTINUE = Symbol('continue')
const WAIT = Symbol('wait')
const WAITENTRY = Symbol('waitEntry')
const BUFFERED = Symbol('buffered')
const HOLDING = Symbol('holding')
const HEADERWAIT = Symbol('headerWait')

// Compressed input is decompressed in slices of this size, and only
// while less than this much output waits for the entries to read it.
// One write of compressed data can then not fill memory with output
// that no one reads yet.  GHSA-9hmx-4f52-v64x
const SLICE = 16 * 1024
const HIGH_WATER_MARK = 16 * 1024

// The node:zlib object inside a minizlib stream. Its _maxOutputLength
// limits the output of one write. Node.js 10 has no such limit.
const zlibHandle = stream => {
  for (const s of Object.getOwnPropertySymbols(stream)) {
    const h = stream[s]
    if (h && typeof h._processChunk === 'function') {
      return h
    }
  }
}

const noop = _ => true

module.exports = warner(class Parser extends EE {
  constructor (opt) {
    opt = opt || {}
    super(opt)

    this.file = opt.file || ''

    // set to boolean false when an entry starts.  1024 bytes of \0
    // is technically a valid tarball, albeit a boring one.
    this[SAW_VALID_ENTRY] = null

    // these BADARCHIVE errors can't be detected early. listen on DONE.
    this.on(DONE, _ => {
      if (this[STATE] === 'begin' || this[SAW_VALID_ENTRY] === false) {
        // either less than 1 block of data, or all entries were invalid.
        // Either way, probably not even a tarball.
        this.warn('TAR_BAD_ARCHIVE', 'Unrecognized archive format')
      }
    })

    if (opt.ondone) {
      this.on(DONE, opt.ondone)
    } else {
      this.on(DONE, _ => {
        this.emit('prefinish')
        this.emit('finish')
        this.emit('end')
      })
    }

    this.strict = !!opt.strict
    this.maxDecompressionRatio =
      typeof opt.maxDecompressionRatio === 'number'
        ? opt.maxDecompressionRatio
        : MAX_DECOMPRESSION_RATIO
    this.maxMetaEntrySize = opt.maxMetaEntrySize || maxMetaEntrySize
    this.filter = typeof opt.filter === 'function' ? opt.filter : noop
    // Unlike gzip, brotli doesn't have any magic bytes to identify it
    // Users need to explicitly tell us they're extracting a brotli file
    // Or we infer from the file extension
    const isTBR = (opt.file && (
        opt.file.endsWith('.tar.br') || opt.file.endsWith('.tbr')))
    // if it's a tbr file it MIGHT be brotli, but we don't know until
    // we look at it and verify it's not a valid tar file.
    this.brotli = !opt.gzip && opt.brotli !== undefined ? opt.brotli
      : isTBR ? undefined
      : false

    // have to set this so that streams are ok piping into it
    this.writable = true
    this.readable = false

    this[QUEUE] = new Yallist()
    this[BUFFER] = null
    this[READENTRY] = null
    this[WRITEENTRY] = null
    this[STATE] = 'begin'
    this[META] = ''
    this[EX] = null
    this[GEX] = null
    this[ENDED] = false
    this[UNZIP] = null
    this[ABORTED] = false
    this[SAW_NULL_BLOCK] = false
    this[SAW_EOF] = false
    this[COMPRESSEDBYTESREAD] = 0
    this[DECOMPRESSEDBYTESREAD] = 0
    // compressed input that waits to be decompressed
    this[HELD] = []
    // data that waits behind the data that waits at a header
    this[RAWHELD] = []
    this[HELDPOS] = 0
    this[ZIPEND] = false
    this[ZIPENDED] = false
    this[ZIPLIMIT] = Infinity
    this[FEEDING] = false
    this[WAITENTRY] = null

    this.on('end', () => this[CLOSESTREAM]())

    if (typeof opt.onwarn === 'function') {
      this.on('warn', opt.onwarn)
    }
    if (typeof opt.onentry === 'function') {
      this.on('entry', opt.onentry)
    }
  }

  [CONSUMEHEADER] (chunk, position) {
    if (this[SAW_VALID_ENTRY] === null) {
      this[SAW_VALID_ENTRY] = false
    }
    let header
    try {
      header = new Header(chunk, position, this[EX], this[GEX])
    } catch (er) {
      return this.warn('TAR_ENTRY_INVALID', er)
    }

    if (header.nullBlock) {
      if (this[SAW_NULL_BLOCK]) {
        this[SAW_EOF] = true
        // ending an archive with no entries.  pointless, but legal.
        if (this[STATE] === 'begin') {
          this[STATE] = 'header'
        }
        this[EMIT]('eof')
      } else {
        this[SAW_NULL_BLOCK] = true
        this[EMIT]('nullBlock')
      }
    } else {
      if (this[SAW_NULL_BLOCK] && header.cksumValid) {
        // Other tar programs stop reading at a lone null block.
        this.warn('TAR_BAD_ARCHIVE', 'entry after a lone null block', {
          header,
        })
      }
      this[SAW_NULL_BLOCK] = false
      if (!header.cksumValid) {
        this.warn('TAR_ENTRY_INVALID', 'checksum failure', { header })
      } else if (!header.path) {
        this.warn('TAR_ENTRY_INVALID', 'path is required', { header })
      } else {
        const type = header.type
        if (/^(Symbolic)?Link$/.test(type) && !header.linkpath) {
          this.warn('TAR_ENTRY_INVALID', 'linkpath required', { header })
        } else if (!/^(Symbolic)?Link$/.test(type) && header.linkpath) {
          this.warn('TAR_ENTRY_INVALID', 'linkpath forbidden', { header })
        } else {
          const entry = this[WRITEENTRY] = new Entry(header, this[EX], this[GEX])

          // we do this for meta & ignored entries as well, because they
          // are still valid tar, or else we wouldn't know to ignore them
          if (!this[SAW_VALID_ENTRY]) {
            if (entry.remain) {
              // this might be the one!
              const onend = () => {
                if (!entry.invalid) {
                  this[SAW_VALID_ENTRY] = true
                }
              }
              entry.on('end', onend)
            } else {
              this[SAW_VALID_ENTRY] = true
            }
          }

          if (entry.meta) {
            if (entry.size > this.maxMetaEntrySize) {
              entry.ignore = true
              this[EMIT]('ignoredEntry', entry)
              this[STATE] = 'ignore'
              entry.resume()
            } else if (entry.size > 0) {
              this[META] = ''
              entry.on('data', c => this[META] += c)
              this[STATE] = 'meta'
            }
          } else {
            this[EX] = null
            entry.ignore = entry.ignore || !this.filter(entry.path, entry)

            if (entry.ignore) {
              // probably valid, just not something we care about
              this[EMIT]('ignoredEntry', entry)
              this[STATE] = entry.remain ? 'ignore' : 'header'
              entry.resume()
            } else {
              if (entry.remain) {
                this[STATE] = 'body'
              } else {
                this[STATE] = 'header'
                entry.end()
              }

              if (!this[READENTRY]) {
                this[QUEUE].push(entry)
                this[NEXTENTRY]()
              } else {
                this[QUEUE].push(entry)
              }
            }
          }
        }
      }
    }
  }

  [CLOSESTREAM] () {
    nextTick(() => this.emit('close'))
  }

  [PROCESSENTRY] (entry) {
    let go = true

    if (!entry) {
      this[READENTRY] = null
      go = false
    } else if (Array.isArray(entry)) {
      this.emit.apply(this, entry)
    } else {
      this[READENTRY] = entry
      this.emit('entry', entry)
      if (!entry.emittedEnd) {
        entry.on('end', _ => this[NEXTENTRY]())
        go = false
      }
    }

    return go
  }

  [NEXTENTRY] () {
    do {} while (this[PROCESSENTRY](this[QUEUE].shift()))

    if (!this[QUEUE].length) {
      this[CONTINUE]()
    }
  }

  // The entries took the data so far. Parse and decompress the data
  // that waits, then ask for more.
  [CONTINUE] () {
    this[RESUME]()
    if (this[QUEUE].length) {
      // NEXTENTRY continues when the entry that is read now ends
      return
    }
    // At this point, there's nothing in the queue, but we may have an
    // entry which is being consumed (readEntry).
    // If we don't, then we definitely can handle more data.
    // If we do, and either it's flowing, or it has never had any data
    // written to it, then it needs more.
    // The only other possibility is that it has returned false from a
    // write() call, so we wait for the next drain to continue.
    // Data that still waits is parsed and decompressed at that drain.
    const re = this[READENTRY]
    const held = this[HELD].length > 0 || this[HOLDING]()
    if (re && !re.flowing && (held || re.size !== re.remain)) {
      this[WAIT]()
    } else if (!held && !this[WRITING]) {
      this.emit('drain')
    }
  }

  // continue when the entry that is read now drains
  [WAIT] () {
    const re = this[READENTRY]
    if (re && !re.flowing && !this[QUEUE].length &&
        this[WAITENTRY] !== re) {
      this[WAITENTRY] = re
      re.once('drain', _ => {
        if (this[WAITENTRY] === re) {
          this[WAITENTRY] = null
        }
        this[CONTINUE]()
      })
    }
  }

  // The output that waits for the entries to read it: the data of the
  // entries that do not flow, and the data that waits at a header.
  [BUFFERED] () {
    let n = this[BUFFER] ? this[BUFFER].length : 0
    for (const c of this[RAWHELD]) {
      n += c.length
    }
    const re = this[READENTRY]
    if (re) {
      n += re.bufferLength
    }
    this[QUEUE].forEach(e => {
      if (e instanceof Entry) {
        n += e.bufferLength
      }
    })
    return n
  }

  // Data waits before a header until the queued entries are read.
  [HOLDING] () {
    return !this[SAW_EOF] && !this[ABORTED] &&
      (this[RAWHELD].length > 0 ||
        !!this[BUFFER] && this[BUFFER].length >= 512)
  }

  // An entry that waits in the queue was not read yet. Stop before the
  // next header, so that the entries of one chunk do not pile up in
  // memory.  GHSA-9hmx-4f52-v64x
  [HEADERWAIT] () {
    return this[STATE] === 'header' && this[QUEUE].length > 0
  }

  // Parse the data that waits at a header, then decompress the input
  // that waits, one slice at a time, while the entries take the output.
  [RESUME] () {
    if (this[CONSUMING] || this[FEEDING] || this[ABORTED]) {
      // the call up the stack continues
      return
    }
    const writing = this[WRITING]
    this[WRITING] = true
    this[FEEDING] = true
    try {
      while (!this[ABORTED]) {
        if (this[HOLDING]() && !this[QUEUE].length) {
          if (this[RAWHELD].length) {
            this[BUFFER] = Buffer.concat([this[BUFFER]].concat(this[RAWHELD]))
            this[RAWHELD] = []
          }
          this[CONSUMECHUNK]()
        }
        if (this[HELD].length) {
          if (this[BUFFERED]() >= HIGH_WATER_MARK) {
            break
          }
          const c = this[HELD][0]
          const pos = this[HELDPOS]
          const slice = c.slice(pos, pos + SLICE)
          if (pos + slice.length >= c.length) {
            this[HELD].shift()
            this[HELDPOS] = 0
          } else {
            this[HELDPOS] = pos + slice.length
          }
          this[COMPRESSEDBYTESREAD] += slice.length
          this[SETZIPLIMIT]()
          this[UNZIP].write(slice)
        } else {
          if (this[ZIPEND] && !this[ZIPENDED]) {
            this[ZIPENDED] = true
            this[SETZIPLIMIT]()
            this[UNZIP].end()
          }
          break
        }
      }
    } finally {
      this[FEEDING] = false
      this[WRITING] = writing
    }
  }

  // A slice may make only as much output as the ratio limit allows.
  [SETZIPLIMIT] () {
    this[ZIPLIMIT] = Math.max(0, this.maxDecompressionRatio *
      this[COMPRESSEDBYTESREAD] - this[DECOMPRESSEDBYTESREAD])
    const handle = zlibHandle(this[UNZIP])
    if (handle) {
      handle._maxOutputLength = this[ZIPLIMIT]
    }
  }

  [ZIPWRITE] (chunk) {
    if (chunk && chunk.length) {
      this[HELD].push(chunk)
    }
    this[RESUME]()
    // The caller can use its buffer again, so keep a copy of the part
    // that waits.
    const i = this[HELD].indexOf(chunk)
    if (i === 0) {
      this[HELD][0] = Buffer.from(chunk.slice(this[HELDPOS]))
      this[HELDPOS] = 0
    } else if (i > 0) {
      this[HELD][i] = Buffer.from(chunk)
    }
    this[WAIT]()
  }

  [CONSUMEBODY] (chunk, position) {
    // write up to but no  more than writeEntry.blockRemain
    const entry = this[WRITEENTRY]
    const br = entry.blockRemain
    const c = (br >= chunk.length && position === 0) ? chunk
      : chunk.slice(position, position + br)

    entry.write(c)

    if (!entry.blockRemain) {
      this[STATE] = 'header'
      this[WRITEENTRY] = null
      entry.end()
    }

    return c.length
  }

  [CONSUMEMETA] (chunk, position) {
    const entry = this[WRITEENTRY]
    const ret = this[CONSUMEBODY](chunk, position)

    // if we finished, then the entry is reset
    if (!this[WRITEENTRY]) {
      this[EMITMETA](entry)
    }

    return ret
  }

  [EMIT] (ev, data, extra) {
    if (!this[QUEUE].length && !this[READENTRY]) {
      this.emit(ev, data, extra)
    } else {
      this[QUEUE].push([ev, data, extra])
    }
  }

  [EMITMETA] (entry) {
    this[EMIT]('meta', this[META])
    switch (entry.type) {
      case 'ExtendedHeader':
      case 'OldExtendedHeader':
        this[EX] = Pax.parse(this[META], this[EX], false)
        break

      case 'GlobalExtendedHeader':
        this[GEX] = Pax.parse(this[META], this[GEX], true)
        break

      case 'NextFileHasLongPath':
      case 'OldGnuLongPath':
        this[EX] = this[EX] || Object.create(null)
        if (this[EX].path === null || this[EX].path === undefined) {
          this[EX].path = this[META].replace(/\0.*/s, '')
        }
        break

      case 'NextFileHasLongLinkpath':
        this[EX] = this[EX] || Object.create(null)
        if (this[EX].linkpath === null || this[EX].linkpath === undefined) {
          this[EX].linkpath = this[META].replace(/\0.*/s, '')
        }
        break

      /* istanbul ignore next */
      default: throw new Error('unknown meta: ' + entry.type)
    }
  }

  abort (error) {
    if (this[ABORTED]) {
      return
    }
    if (this[UNZIP]) {
      // fully nerf the decompressor and close its underlying binding
      const u = this[UNZIP]
      u.write = () => true
      u.end = () => u
      u.emit = () => false
      /* istanbul ignore else - minizlib streams can always be destroyed */
      if (typeof u.destroy === 'function') {
        u.destroy()
      }
    }
    this[ABORTED] = true
    this[HELD] = []
    this[RAWHELD] = []
    this.emit('abort', error)
    // always throws, even in non-strict mode
    this.warn('TAR_ABORT', error, { recoverable: false })
  }

  [CHECKDECOMPRESSIONRATIO] (chunk) {
    this[DECOMPRESSEDBYTESREAD] += chunk.length
    const ratio = this[DECOMPRESSEDBYTESREAD] / this[COMPRESSEDBYTESREAD]
    if (ratio > this.maxDecompressionRatio) {
      this.abort(new Error(`max decompression ratio exceeded: ${
        ratio.toFixed(2)} > ${this.maxDecompressionRatio}`))
      return false
    }
    return true
  }

  write (chunk) {
    if (this[ABORTED]) {
      return
    }

    // first write, might be gzipped
    const needSniff = this[UNZIP] === null ||
      this.brotli === undefined && this[UNZIP] === false
    if (needSniff && chunk) {
      if (this[BUFFER]) {
        chunk = Buffer.concat([this[BUFFER], chunk])
        this[BUFFER] = null
      }
      if (chunk.length < gzipHeader.length) {
        this[BUFFER] = chunk
        return true
      }

      // look for gzip header
      for (let i = 0; this[UNZIP] === null && i < gzipHeader.length; i++) {
        if (chunk[i] !== gzipHeader[i]) {
          this[UNZIP] = false
        }
      }

      const maybeBrotli = this.brotli === undefined
      if (this[UNZIP] === false && maybeBrotli) {
        // read the first header to see if it's a valid tar file. If so,
        // we can safely assume that it's not actually brotli, despite the
        // .tbr or .tar.br file extension.
        // if we ended before getting a full chunk, yes, def brotli
        if (chunk.length < 512) {
          if (this[ENDED]) {
            this.brotli = true
          } else {
            this[BUFFER] = chunk
            return true
          }
        } else {
          // if it's tar, it's pretty reliably not brotli, chances of
          // that happening are astronomical.
          try {
            new Header(chunk.slice(0, 512))
            this.brotli = false
          } catch (_) {
            this.brotli = true
          }
        }
      }

      if (this[UNZIP] === null || (this[UNZIP] === false && this.brotli)) {
        const ended = this[ENDED]
        this[ENDED] = false
        this[UNZIP] = this[UNZIP] === null
          ? new zlib.Unzip()
          : new zlib.BrotliDecompress()
        this[UNZIP].on('data', chunk => {
          if (this[CHECKDECOMPRESSIONRATIO](chunk)) {
            this[CONSUMECHUNK](chunk)
          }
        })
        this[UNZIP].on('error', er => {
          if (er.code === 'ERR_BUFFER_TOO_LARGE') {
            // zlib stopped a slice that made more output than the ratio
            // limit allows. Count the least output that it can be.
            this[CHECKDECOMPRESSIONRATIO]({
              length: Math.floor(this[ZIPLIMIT]) + 1,
            })
          } else {
            this.abort(er)
          }
        })
        this[UNZIP].on('end', _ => {
          this[ENDED] = true
          this[CONSUMECHUNK]()
        })
        this[ZIPEND] = ended
      }
    }

    if (this[UNZIP]) {
      this[ZIPWRITE](chunk)
    } else {
      this[WRITING] = true
      this[CONSUMECHUNK](chunk)
      this[WRITING] = false
      // The caller can use its buffer again, so keep a copy of the data
      // that waits at a header.
      const i = this[RAWHELD].indexOf(chunk)
      if (i !== -1) {
        this[RAWHELD][i] = Buffer.from(chunk)
      } else if (chunk && this[HOLDING]() &&
          this[BUFFER].buffer === chunk.buffer) {
        this[BUFFER] = Buffer.from(this[BUFFER])
      }
    }

    // return false if there's a queue, if data waits, or if the current
    // entry isn't flowing
    const ret =
      this[QUEUE].length || this[HELD].length || this[HOLDING]() ? false :
      this[READENTRY] ? this[READENTRY].flowing :
      true

    // if we have no queue, then that means a clogged READENTRY
    if (!ret && !this[QUEUE].length) {
      this[WAIT]()
    }

    return ret
  }

  [BUFFERCONCAT] (c) {
    if (c && !this[ABORTED]) {
      this[BUFFER] = this[BUFFER] ? Buffer.concat([this[BUFFER], c]) : c
    }
  }

  [MAYBEEND] () {
    if (this[ENDED] &&
        !this[EMITTEDEND] &&
        !this[ABORTED] &&
        !this[CONSUMING] &&
        !this[HOLDING]()) {
      this[EMITTEDEND] = true
      const entry = this[WRITEENTRY]
      if (entry && entry.blockRemain) {
        // truncated, likely a damaged file
        const have = this[BUFFER] ? this[BUFFER].length : 0
        this.warn('TAR_BAD_ARCHIVE', `Truncated input (needed ${
          entry.blockRemain} more bytes, only ${have} available)`, { entry })
        if (this[BUFFER]) {
          entry.write(this[BUFFER])
        }
        entry.end()
      }
      this[EMIT](DONE)
    }
  }

  [CONSUMECHUNK] (chunk) {
    if (this[CONSUMING]) {
      this[BUFFERCONCAT](chunk)
    } else if (chunk && this[HOLDING]()) {
      // The parser waits at a header, and this data waits behind it.
      // A list, and not one buffer, so that each chunk is copied once.
      this[RAWHELD].push(chunk)
    } else if (!chunk && !this[BUFFER]) {
      this[MAYBEEND]()
    } else {
      this[CONSUMING] = true
      if (this[BUFFER]) {
        this[BUFFERCONCAT](chunk)
        const c = this[BUFFER]
        this[BUFFER] = null
        this[CONSUMECHUNKSUB](c)
      } else {
        this[CONSUMECHUNKSUB](chunk)
      }

      while (this[BUFFER] &&
          this[BUFFER].length >= 512 &&
          !this[ABORTED] &&
          !this[SAW_EOF] &&
          !this[HEADERWAIT]()) {
        const c = this[BUFFER]
        this[BUFFER] = null
        this[CONSUMECHUNKSUB](c)
      }
      this[CONSUMING] = false
    }

    if (!this[BUFFER] || this[ENDED]) {
      this[MAYBEEND]()
    }
  }

  [CONSUMECHUNKSUB] (chunk) {
    // we know that we are in CONSUMING mode, so anything written goes into
    // the buffer.  Advance the position and put any remainder in the buffer.
    let position = 0
    const length = chunk.length
    while (position + 512 <= length && !this[ABORTED] && !this[SAW_EOF] &&
        !this[HEADERWAIT]()) {
      switch (this[STATE]) {
        case 'begin':
        case 'header':
          this[CONSUMEHEADER](chunk, position)
          position += 512
          break

        case 'ignore':
        case 'body':
          position += this[CONSUMEBODY](chunk, position)
          break

        case 'meta':
          position += this[CONSUMEMETA](chunk, position)
          break

        /* istanbul ignore next */
        default:
          throw new Error('invalid state: ' + this[STATE])
      }
    }

    if (position < length) {
      if (this[BUFFER]) {
        this[BUFFER] = Buffer.concat([chunk.slice(position), this[BUFFER]])
      } else {
        this[BUFFER] = chunk.slice(position)
      }
    }
  }

  end (chunk) {
    if (!this[ABORTED]) {
      if (this[UNZIP]) {
        // the decompressor ends when the input that waits is used up
        this[ZIPEND] = true
        this[ZIPWRITE](chunk)
      } else {
        this[ENDED] = true
        if (this.brotli === undefined) chunk = chunk || Buffer.alloc(0)
        this.write(chunk)
      }
    }
  }
})
