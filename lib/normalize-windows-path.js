// on windows, either \ or / are valid directory separators.
// on unix, \ is a valid character in filenames.
// so, on windows, and only on windows, we replace all \ chars with /,
// so that we can use / as our one and only directory separator char.

const platform = process.env.TESTING_TAR_FAKE_PLATFORM || process.platform

// a path is always a string, even if something gave us a number. null and
// undefined still mean that there is no path at all.
const asString = p => p === null || p === undefined ? p : String(p)

module.exports = platform !== 'win32' ? asString
  : p => {
    const s = asString(p)
    return s && s.replace(/\\/g, '/')
  }
