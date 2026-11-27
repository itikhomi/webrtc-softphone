import { vi } from 'vitest'

/**
 * Test doubles: Web Locks, media tracks and senders, <audio>, AudioContext, MediaStream and JsSIP.
 */

/** In-memory Web Locks: one holder per lock, a queue of waiters, ifAvailable and cancellation via signal. */
export function createLockManager() {
  const held = new Map() // name → request
  const queues = new Map() // name → [request]

  function run(name, entry) {
    held.set(name, entry)
    Promise.resolve()
      .then(() => entry.callback({ name, mode: 'exclusive' }))
      .then(
        (value) => {
          held.delete(name)
          entry.resolve(value)
          next(name)
        },
        (error) => {
          held.delete(name)
          entry.reject(error)
          next(name)
        },
      )
  }

  function next(name) {
    const queue = queues.get(name) || []
    const entry = queue.shift()
    if (entry) run(name, entry)
  }

  return {
    held: (name) => held.has(name),
    request(name, options, callback) {
      return new Promise((resolve, reject) => {
        const entry = { callback, resolve, reject }
        const busy = held.has(name) || (queues.get(name) || []).length > 0
        if (options?.ifAvailable && busy) {
          Promise.resolve(callback(null)).then(resolve, reject)
          return
        }
        if (!busy) {
          run(name, entry)
          return
        }
        const queue = queues.get(name) || []
        queue.push(entry)
        queues.set(name, queue)
        options?.signal?.addEventListener('abort', () => {
          const index = queue.indexOf(entry)
          if (index < 0) return
          queue.splice(index, 1)
          reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }))
        })
      })
    },
  }
}

/** MediaStreamTrack: enabled, stop — a spy. */
export function fakeTrack(kind = 'audio', name = kind) {
  return { kind, name, enabled: true, stop: vi.fn() }
}

/** RTCRtpSender: track and replaceTrack (a spy that swaps the track). */
export function fakeSender(track = fakeTrack()) {
  const sender = { track }
  sender.replaceTrack = vi.fn(async (next) => {
    sender.track = next
  })
  return sender
}

/** The browser finishes the operation when the test resolves or rejects the promise. */
export function deferred() {
  let resolve, reject
  const promise = new Promise((ok, fail) => {
    resolve = ok
    reject = fail
  })
  return { promise, resolve, reject }
}

export function delayReplace(sender) {
  const gate = deferred()
  sender.replaceTrack.mockImplementationOnce(async (target) => {
    await gate.promise
    sender.track = target
  })
  return gate
}

/** <audio>: srcObject, volume, muted, play/pause/setSinkId — spies. */
export function fakeAudioElement() {
  const element = { srcObject: null, volume: 1, muted: false, sinkId: '' }
  element.play = vi.fn(() => Promise.resolve())
  element.pause = vi.fn()
  element.setSinkId = vi.fn(async (id) => {
    element.sinkId = id
  })
  return element
}

/**
 * Web Audio AudioContext: nodes record connect/disconnect; MediaStreamDestination gives a stream with a new track.
 * state — 'running' (default) or 'suspended'; resume() starts it by default, { resumes: false } — hangs forever.
 * setState(state) — change the state with a statechange event. contexts — created ones (the last is contexts.at(-1)).
 */
export function fakeAudioContextFactory({ state = 'running', resumes = true } = {}) {
  const contexts = []
  const node = (type, extra = {}) => ({
    type,
    connected: [],
    connect: vi.fn(function (target) {
      this.connected.push(target)
      return target
    }),
    disconnect: vi.fn(),
    ...extra,
  })
  const param = (value) => ({
    value,
    setTargetAtTime: vi.fn(function (next) {
      this.value = next
      return this
    }),
  })
  function create() {
    const listeners = []
    const ctx = {
      state,
      currentTime: 0,
      sources: [],
      gains: [],
      destinations: [],
      oscillators: [],
      addEventListener: (type, fn) => type === 'statechange' && listeners.push(fn),
      resume: vi.fn(() => {
        if (!resumes) return new Promise(() => {})
        ctx.state = 'running'
        return Promise.resolve()
      }),
      close: vi.fn(() => {
        ctx.state = 'closed'
        listeners.forEach((fn) => fn())
        return Promise.resolve()
      }),
      setState(next) {
        ctx.state = next
        listeners.forEach((fn) => fn())
      },
      createMediaStreamSource: vi.fn((stream) => {
        const source = node('source', { stream })
        ctx.sources.push(source)
        return source
      }),
      createGain: vi.fn(() => {
        const gain = node('gain', { gain: param(1) })
        ctx.gains.push(gain)
        return gain
      }),
      createDelay: vi.fn(() => node('delay', { delayTime: param(0) })),
      createOscillator: vi.fn(() => {
        const oscillator = node('oscillator', { frequency: param(440), start: vi.fn(), stop: vi.fn() })
        ctx.oscillators.push(oscillator)
        return oscillator
      }),
      createDynamicsCompressor: vi.fn(() =>
        node('limiter', { threshold: param(-24), knee: param(30), ratio: param(12), attack: param(0.003), release: param(0.25) }),
      ),
      createMediaStreamDestination: vi.fn(() => {
        const track = fakeTrack('audio', `processed-${ctx.destinations.length + 1}`)
        const destination = node('destination', { stream: { id: `boosted-${ctx.destinations.length + 1}`, getAudioTracks: () => [track] }, track })
        ctx.destinations.push(destination)
        return destination
      }),
    }
    contexts.push(ctx)
    return ctx
  }
  return { create, contexts }
}

/** MediaStream: tracks as an array. */
export class FakeMediaStream {
  constructor(tracks = []) {
    this.tracks = tracks
  }
  getAudioTracks() {
    return this.tracks.filter((track) => track.kind === 'audio')
  }
  getTracks() {
    return this.tracks
  }
}

/** A simple event source (like JsSIP's EventEmitter): on, emit. */
function emitter() {
  const handlers = new Map()
  return {
    on(event, handler) {
      if (!handlers.has(event)) handlers.set(event, [])
      handlers.get(event).push(handler)
      return this
    },
    emit(event, payload) {
      ;(handlers.get(event) || []).forEach((handler) => handler(payload))
    },
    listeners: (event) => handlers.get(event) || [],
  }
}

/** JsSIP RTCSession: methods are spies, events — emit. */
export function fakeSession({ holdable = true, remoteUri = null } = {}) {
  const session = emitter()
  let muted = false
  const hold = { local: false, remote: false }
  session.on('muted', () => {
    muted = true
  })
  session.on('unmuted', () => {
    muted = false
  })
  session.on('hold', ({ originator }) => {
    hold[originator] = true
  })
  session.on('unhold', ({ originator }) => {
    hold[originator] = false
  })
  Object.assign(session, {
    isMuted: () => ({ audio: muted }),
    isOnHold: () => ({ ...hold }),
    answer: vi.fn(),
    terminate: vi.fn(),
    refer: vi.fn(() => ({})),
    hold: vi.fn(() => {
      if (holdable) session.emit('hold', { originator: 'local' })
      return holdable
    }),
    unhold: vi.fn(() => {
      if (holdable) session.emit('unhold', { originator: 'local' })
      return holdable
    }),
    mute: vi.fn(() => session.emit('muted', { audio: true })),
    unmute: vi.fn(() => session.emit('unmuted', { audio: true })),
    sendDTMF: vi.fn(),
    connection: null,
    remote_identity: remoteUri ? { uri: { toString: () => remoteUri } } : null,
  })
  return session
}

/** Incoming INVITE: From, Call-ID and headers. */
export function fakeRequest({ user = '15550100', name = null, headers = {}, callId = 'sip-call-1' } = {}) {
  return {
    from: { uri: { user }, display_name: name },
    call_id: callId,
    getHeader: (header) => headers[header],
  }
}

/**
 * JsSIP: UA and WebSocketInterface. agents — created UAs (the last is agents.at(-1)): config, start/stop/register/call
 * — spies, events — agent.emit('registered'), …; call() returns a fakeSession and records it in agent.calls.
 */
export function fakeJsSIP() {
  const agents = []
  class UA {
    constructor(config) {
      Object.assign(this, emitter())
      this.config = config
      this.calls = []
      this.start = vi.fn()
      this.stop = vi.fn()
      this.register = vi.fn()
      this.call = vi.fn((target, options) => {
        const session = fakeSession({ remoteUri: target })
        for (const [event, handler] of Object.entries(options?.eventHandlers || {})) session.on(event, handler)
        this.calls.push({ target, options, session })
        this.emit('newRTCSession', { originator: 'local', session })
        return session
      })
      agents.push(this)
    }
  }
  class WebSocketInterface {
    constructor(url) {
      if (!/^wss?:\/\//.test(String(url))) throw new TypeError(`Invalid argument: ${url}`)
      this.url = url
    }
  }
  const C = {
    causes: {
      CONNECTION_ERROR: 'Connection Error',
      REQUEST_TIMEOUT: 'Request Timeout',
      SIP_FAILURE_CODE: 'SIP Failure Code',
      BUSY: 'Busy',
      REJECTED: 'Rejected',
      CANCELED: 'Canceled',
      NO_ANSWER: 'No Answer',
      AUTHENTICATION_ERROR: 'Authentication Error',
      USER_DENIED_MEDIA_ACCESS: 'User Denied Media Access',
      BYE: 'Terminated',
    },
    DTMF_TRANSPORT: { INFO: 'INFO', RFC2833: 'RFC2833' },
  }
  return { UA, WebSocketInterface, C, agents }
}

/** In-memory Storage (localStorage / sessionStorage). */
export function memoryStorage(initial = {}) {
  const data = new Map(Object.entries(initial))
  return {
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => data.set(key, String(value)),
    removeItem: (key) => data.delete(key),
    clear: () => data.clear(),
    get size() {
      return data.size
    },
    data,
  }
}
