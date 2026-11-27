/**
 * Ordered, retrying queue for call activity sent to your backend (call logging, CRM, analytics). Plug it into
 * createPhone({ onActivity: queue.report }) — every activity (register, unregister, invite, answer, dial, hangup, fail,
 * hold, unhold) is posted with its own id. When the network drops or the server restarts, the event is retried with the
 * same id until the server accepts it: deduplicate by that id on the server and a retry is harmless.
 *
 * - Order is preserved: events go one by one, the next after the previous one is answered.
 * - Temporary failure (no response, 401 before re-login, 408, 409, 429, 5xx) — retry after DELAYS; at most
 *   MAX_SERVER_ERRORS consecutive 500s for one event: a poison event must not block the queue forever.
 * - Permanent failure (isPermanentFailure: 400, 403, 404, 405, 410, 413, 415, 422 by default) — the event is dropped
 *   with a console warning: a retry would not change anything.
 * - The queue lives in the tab's memory. clear({ close: true }) on sign-out or user change: events of the previous user
 *   must not be sent under the next user's session — neither the waiting ones nor those the engine sends while
 *   shutting down (unregister, hangup). A closed queue silently drops events until open().
 *
 *   const queue = createEventQueue({ send: (body) => fetch('/api/calls/events', { method: 'POST', body: JSON.stringify(body) }).then(checkStatus) })
 *   const phone = createPhone({ config, onActivity: queue.report })
 *   queue.subscribe(({ pending, failing }) => ...)
 *
 * `send(body)` must reject with an error that has a numeric `status` for HTTP failures (use your fetch wrapper).
 */
export const ACTIVITY_KINDS = Object.freeze(['register', 'unregister', 'invite', 'answer', 'dial', 'hangup', 'fail', 'hold', 'unhold'])

/** Retry delays (ms): quick for a short drop, then every 30 s for a deployment or a long outage. */
export const DELAYS = [1_000, 2_000, 5_000, 10_000, 15_000, 30_000]
const MAX_SERVER_ERRORS = 10
const PERMANENT = new Set([400, 403, 404, 405, 410, 413, 415, 422])
const MAX_ERROR_LENGTH = 500

/** A failure the same request body will never fix. */
export function isPermanentFailure(error) {
  return typeof error?.status === 'number' && PERMANENT.has(error.status)
}

/** Event body: { id, kind, at, ...fields } without empty fields; `error` is capped at 500 characters. */
export function eventBody(kind, fields = {}, { id, at }) {
  const body = { id, kind, at }
  for (const [name, value] of Object.entries(fields ?? {})) {
    if (value === undefined || value === null || value === '' || name === 'id' || name === 'kind' || name === 'at') continue
    body[name] = name === 'error' ? String(value).slice(0, MAX_ERROR_LENGTH) : value
  }
  return body
}

function defaultId() {
  const crypto = globalThis.crypto
  if (typeof crypto?.randomUUID === 'function') return crypto.randomUUID()
  return `evt-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

export function createEventQueue({
  send,
  newId = defaultId,
  now = () => new Date(),
  delays = DELAYS,
  permanent = isPermanentFailure,
  toBody = eventBody,
  schedule = (fn, ms) => setTimeout(fn, ms),
  cancel = (timer) => clearTimeout(timer),
  log = console,
} = {}) {
  if (typeof send !== 'function') throw new TypeError('createEventQueue: send(body) is required')
  const items = [] // { body, serverErrors }
  const state = { pending: 0, failing: false, lastError: null }
  const listeners = new Set()
  let sending = false
  let timer = null
  let attempt = 0
  let epoch = 0 // grows on clear()
  let closed = false // after clear({ close: true }) events are dropped until open()

  function sync() {
    const changed = state.pending !== items.length
    state.pending = items.length
    if (changed) notify()
  }
  function notify() {
    const value = { ...state }
    for (const listener of [...listeners]) listener(value)
  }
  function setFailing(failing, lastError) {
    if (state.failing === failing && state.lastError === lastError) return
    state.failing = failing
    state.lastError = lastError
    notify()
  }

  /** Queue an event → its id (closed queue → null). An unknown kind is a programming error. */
  function report(kind, fields = {}) {
    if (!ACTIVITY_KINDS.includes(kind)) throw new TypeError(`Unknown softphone activity: ${kind}`)
    if (closed) return null
    const body = toBody(kind, fields, { id: newId(), at: now().toISOString() })
    items.push({ body, serverErrors: 0 })
    sync()
    flush()
    return body.id
  }

  function retryLater() {
    const delay = delays[Math.min(attempt, delays.length - 1)]
    attempt += 1
    timer = schedule(() => {
      timer = null
      flush()
    }, delay)
  }

  function drop(item) {
    const index = items.indexOf(item)
    if (index >= 0) items.splice(index, 1)
  }

  /** Send everything that is waiting (one by one, in order). Does nothing during a retry pause. */
  async function flush() {
    if (sending || timer !== null || !items.length) return
    sending = true
    const run = epoch
    try {
      while (items.length) {
        const item = items[0]
        let failure = null
        try {
          await send(item.body)
        } catch (error) {
          failure = error
        }
        // The queue was cleared while the request was in flight (sign-out, user change): nobody needs the answer
        if (run !== epoch) return
        if (!failure) {
          drop(item)
          attempt = 0
          setFailing(false, null)
        } else if (permanent(failure)) {
          log.warn?.(`[softphone] event ${item.body.kind} rejected by the server (${failure.status}) and will not be retried`, failure.message)
          drop(item)
        } else if (failure?.status === 500 && ++item.serverErrors >= MAX_SERVER_ERRORS) {
          log.warn?.(`[softphone] event ${item.body.kind}: the server answered 500 ${MAX_SERVER_ERRORS} times — event dropped`)
          drop(item)
        } else {
          setFailing(true, failure?.message || String(failure))
          retryLater()
          return
        }
        sync()
      }
    } finally {
      if (run === epoch) {
        sending = false
        sync()
      }
    }
  }

  /**
   * Drop the queue: sign-out or user change. A request already in flight is ignored. close: true — also refuse new
   * events until open() (the engine sends unregister and hangup while shutting down; they belong to the previous user).
   */
  function clear({ close = false } = {}) {
    epoch += 1
    if (close) closed = true
    items.length = 0
    if (timer !== null) cancel(timer)
    timer = null
    attempt = 0
    sending = false
    setFailing(false, null)
    sync()
  }

  /** Accept events again (the softphone is turned on after clear({ close: true })). */
  function open() {
    closed = false
  }

  /** Retry now without waiting for the pause (the network is back: 'online', reconnect, a button). */
  function retryNow() {
    if (timer !== null) {
      cancel(timer)
      timer = null
    }
    attempt = 0
    return flush()
  }

  function subscribe(listener) {
    listeners.add(listener)
    return () => listeners.delete(listener)
  }

  return {
    report,
    flush,
    retryNow,
    clear,
    open,
    subscribe,
    get state() {
      return { ...state }
    },
    get size() {
      return items.length
    },
    /** Queued bodies (tests and debugging). */
    peek: () => items.map((item) => item.body),
  }
}
