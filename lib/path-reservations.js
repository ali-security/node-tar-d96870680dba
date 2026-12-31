// A path exclusive reservation system
// reserve([list, of, paths], fn)
// When the fn is first in line for all its paths, it
// is called with a cb that clears the reservation.
//
// Used by async unpack to avoid clobbering paths in use,
// while still allowing maximal safe parallelization.

const assert = require('assert')
const normalize = require('./normalize-unicode.js')
const stripSlashes = require('./strip-trailing-slashes.js')
const { join } = require('path')

const platform = process.env.TESTING_TAR_FAKE_PLATFORM || process.platform
const isWindows = platform === 'win32'

module.exports = () => {
  // One part of a path. `queue` has the tasks that wait for the path,
  // in order. A function has the path for itself. A Set of functions
  // shares the path as a parent directory. So a path uses memory for
  // its own parts only, and not for each of its parent paths.
  // GHSA-7c32-79xj-j3jp
  // node => {queue: [function or Set], name, up: node, kids: Map}
  const root = { queue: [], name: '' }

  // fn => {paths: Set<node>, dirs: Set<node>}
  const reservations = new Map()

  // functions currently running
  const running = new Set()

  // check if fn is first in line for all its paths, and is
  // included in the first set for all its dir queues
  const check = fn => {
    const res = reservations.get(fn)
    /* istanbul ignore if - unpossible */
    if (!res) {
      throw new Error('function does not have any path reservations')
    }
    return [...res.paths].every(({ queue }) => queue[0] === fn) &&
      [...res.dirs].every(({ queue }) =>
        queue[0] instanceof Set && queue[0].has(fn))
  }

  // run the function if it's first in line and not already running
  // A function that ran and cleared while an earlier one ran has
  // nothing left to wait for.
  const run = fn => {
    if (running.has(fn) || !reservations.has(fn) || !check(fn)) {
      return false
    }
    running.add(fn)
    fn(() => clear(fn))
    return true
  }

  const clear = fn => {
    if (!running.has(fn)) {
      return false
    }

    const { paths, dirs } = reservations.get(fn)
    const next = new Set()

    paths.forEach(({ queue }) => {
      // A running task is first in the queue of each of its paths.
      assert.equal(queue[0], fn)
      queue.shift()
      if (typeof queue[0] === 'function') {
        next.add(queue[0])
      } else if (queue[0]) {
        queue[0].forEach(fn => next.add(fn))
      }
    })

    dirs.forEach(({ queue }) => {
      // A running task is in the first set of each of its directories.
      assert(queue[0] instanceof Set)
      if (queue[0].size === 1) {
        queue.shift()

        // must be a function or else the Set would've been reused
        if (queue.length) {
          next.add(queue[0])
        }
      } else {
        queue[0].delete(fn)
      }
    })

    // Remove each node that no task uses. Each directory of the task
    // is above one of its paths.
    paths.forEach(node => {
      while (node.up && !node.queue.length &&
          !(node.kids && node.kids.size)) {
        node.up.kids.delete(node.name)
        node = node.up
      }
    })

    running.delete(fn)
    reservations.delete(fn)

    next.forEach(fn => run(fn))
    return true
  }

  const reserve = (paths, fn) => {
    // collide on matches across case and unicode normalization
    // On windows, thanks to the magic of 8.3 shortnames, it is fundamentally
    // impossible to determine whether two paths refer to the same thing on
    // disk, without asking the kernel for a shortname.
    // So, we just pretend that every path matches every other path here,
    // effectively removing all parallelization on windows.
    paths = isWindows ? ['win32 parallelization disabled'] : [
      ...new Set(paths.map(p => {
        // don't need normPath, because we skip this entirely for windows
        return stripSlashes(join(normalize(p)))
      })),
    ]

    // the node of each path, and the nodes of its parent dirs
    // 'a/b/c' -> path node 'c', dir nodes 'a' and 'a/b'
    const pathNodes = new Set()
    const dirs = new Set()
    for (const path of paths) {
      let node = root
      for (const part of path.split('/')) {
        if (node !== root) {
          dirs.add(node)
        }
        if (!node.kids) {
          node.kids = new Map()
        }
        let kid = node.kids.get(part)
        if (!kid) {
          kid = { queue: [], name: part, up: node }
          node.kids.set(part, kid)
        }
        node = kid
      }
      pathNodes.add(node)
    }

    // A direct reservation on a path is exclusive, so it also covers
    // the use of that path as a parent directory of another path.
    for (const p of pathNodes) {
      dirs.delete(p)
    }
    reservations.set(fn, { dirs, paths: pathNodes })
    pathNodes.forEach(({ queue }) => queue.push(fn))
    dirs.forEach(({ queue }) => {
      const last = queue[queue.length - 1]
      if (last instanceof Set) {
        last.add(fn)
      } else {
        queue.push(new Set([fn]))
      }
    })

    return run(fn)
  }

  return { check, reserve }
}
