/**
 * One tab owns the softphone. On the PBX the WebRTC endpoint should have max_contacts=1 and remove_existing=yes;
 * two registered tabs would then kick each other out, and a call could ring in a "dead" one.
 *
 * - Web Locks: the softphone tab holds the lock while the softphone is on; closing or reloading the tab releases it.
 *   A second tab (acquire → false) shows "open in another tab" and queues (waitTurn): as soon as the first tab closes
 *   or turns the softphone off, the second one gets the lock and starts.
 * - BroadcastChannel: the owner tells the others about its state (is a call in progress), and a waiting tab can ask
 *   "move here" — the owner lets go if there is no call, otherwise replies "busy".
 * - No Web Locks (old browser, insecure context) — the tab treats itself as the owner: one tab is not guaranteed then,
 *   but the softphone works. No BroadcastChannel — no neighbour state and no "move here".
 *
 *   const lock = createTabLock({ onMessage })
 *   if (!(await lock.acquire())) await lock.waitTurn()   // false — waiting was cancelled (release)
 *   lock.post({ type: 'state', inCall: true })
 *   lock.release()
 */
export const LOCK_NAME = 'webrtc-softphone'
export const CHANNEL_NAME = 'webrtc-softphone'

function defaultLocks() {
  try {
    return typeof navigator !== 'undefined' && navigator.locks?.request ? navigator.locks : null
  } catch {
    return null
  }
}

function openChannel(name) {
  try {
    return typeof BroadcastChannel === 'function' ? new BroadcastChannel(name) : null
  } catch {
    return null
  }
}

export function createTabLock({ locks = defaultLocks(), channelName = CHANNEL_NAME, name = LOCK_NAME, onMessage = () => {} } = {}) {
  let releaseHeld = null // releases the held lock
  let waiting = null // AbortController of the queued request
  let channel = null
  let listener = null

  /** Hold the lock until release(): the promise returned to Web Locks is the hold. */
  function hold() {
    return new Promise((resolve) => {
      releaseHeld = resolve
    })
  }

  const held = () => releaseHeld !== null || !locks

  /** Take the lock if it is free → true; held by another tab → false. */
  function acquire() {
    if (held()) return Promise.resolve(true)
    return new Promise((resolve, reject) => {
      locks
        .request(name, { ifAvailable: true }, (lock) => {
          if (!lock) {
            resolve(false)
            return undefined
          }
          resolve(true)
          return hold()
        })
        .catch(reject)
    })
  }

  /** Queue for the lock → true once granted; false — waiting was cancelled (release). */
  function waitTurn() {
    if (held()) return Promise.resolve(true)
    waiting?.abort()
    const controller = new AbortController()
    waiting = controller
    return new Promise((resolve, reject) => {
      locks
        .request(name, { signal: controller.signal }, () => {
          if (waiting === controller) waiting = null
          resolve(true)
          return hold()
        })
        .catch((error) => {
          if (waiting === controller) waiting = null
          if (error?.name === 'AbortError' || controller.signal.aborted) resolve(false)
          else reject(error)
        })
    })
  }

  /** Release the lock and stop waiting for it. */
  function release() {
    waiting?.abort()
    waiting = null
    const free = releaseHeld
    releaseHeld = null
    free?.()
  }

  /** Messages from other tabs: { type: 'state' | 'takeover' | 'busy' | 'hello', … }. */
  function listen() {
    if (channel) return
    channel = openChannel(channelName)
    if (!channel) return
    listener = (event) => {
      const data = event?.data
      if (data && typeof data === 'object' && typeof data.type === 'string') onMessage(data)
    }
    channel.addEventListener('message', listener)
  }

  function post(message) {
    listen()
    try {
      channel?.postMessage(message)
    } catch {
      /* channel closed — the others learn with the next message */
    }
  }

  function close() {
    release()
    if (channel && listener) channel.removeEventListener('message', listener)
    try {
      channel?.close()
    } catch {
      /* already closed */
    }
    channel = null
    listener = null
  }

  return {
    acquire,
    waitTurn,
    release,
    listen,
    post,
    close,
    get held() {
      return held()
    },
    get waiting() {
      return waiting !== null
    },
    /** Whether the browser has Web Locks (without them a single tab is not guaranteed). */
    supported: Boolean(locks),
  }
}
