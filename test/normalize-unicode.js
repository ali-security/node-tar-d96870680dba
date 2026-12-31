process.env.TESTING_TAR_FAKE_PLATFORM = 'win32'
const t = require('tap')
const normalize = require('../lib/normalize-unicode.js')
const stripSlash = require('../lib/strip-trailing-slashes.js')
const normPath = require('../lib/normalize-windows-path.js')

// café
const cafe1 = Buffer.from([0x63, 0x61, 0x66, 0xc3, 0xa9]).toString()

// cafe with a `
const cafe2 = Buffer.from([0x63, 0x61, 0x66, 0x65, 0xcc, 0x81]).toString()

t.equal(normalize(cafe1), normalize(cafe2), 'matching unicodes')
t.equal(normalize(cafe1), normalize(cafe2), 'cached')
t.equal(normalize('foo'), 'FOO', 'non-unicode string')

t.test('normalize with strip slashes', t => {
  const paths = [
    '\\a\\b\\c\\d\\',
    '﹨aaaa﹨dddd﹨',
    '＼bbb＼eee＼',
    '＼＼＼＼＼eee＼＼＼＼＼＼',
    '¼foo.txt',
    '1/4foo.txt',
  ]

  t.plan(paths.length)

  for (const path of paths) {
    t.test(JSON.stringify(path), t => {
      const a = normalize(stripSlash(normPath(path)))
      const b = stripSlash(normPath(normalize(path)))
      t.matchSnapshot(a, 'normalized')
      t.equal(a, b, 'order should not matter')
      t.end()
    })
  }
  t.end()
})

// count the calls to String.prototype.normalize while fn runs
const countNormalize = fn => {
  const { normalize: orig } = String.prototype
  let calls = 0
  // eslint-disable-next-line no-extend-native
  String.prototype.normalize = function (...args) {
    calls++
    return orig.apply(this, args)
  }
  try {
    fn()
  } finally {
    // eslint-disable-next-line no-extend-native
    String.prototype.normalize = orig
  }
  return calls
}

t.test('more strings than the cache holds', t => {
  // The cache drops its oldest strings at 11,000. Each string here
  // is short, and has an accent in one of two forms.
  for (let i = 0; i < 11001; i++) {
    const n1 = normalize(`cafe\u0301 ${i}`)
    const n2 = normalize(`caf\u00e9 ${i}`)
    // One check in 500 is enough.
    if (!(i % 500)) {
      t.equal(n1, n2)
    }
  }
  // A string that the cache dropped still gets the same result. It
  // is normalized again, so the cache does not grow without limit.
  let n
  t.equal(countNormalize(() => {
    n = normalize('cafe\u0301 0')
  }), 1, 'dropped from the cache')
  t.equal(n, 'CAFE\u0301 0')
  t.end()
})

// A long path is not kept in the cache. GHSA-7c32-79xj-j3jp.
t.test('a long string', t => {
  const long1 = (cafe1 + '/').repeat(100)
  const long2 = (cafe2 + '/').repeat(100)
  t.equal(normalize(long1), normalize(long2))
  t.equal(normalize(long1), 'CAFE\u0301/'.repeat(100))
  t.equal(countNormalize(() => {
    normalize(long1)
    normalize(long1)
  }), 2, 'not kept in the cache')
  t.end()
})
