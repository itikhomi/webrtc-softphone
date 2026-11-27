/**
 * Minimal event emitter: `on(event, handler)` returns an unsubscribe function; a throwing handler is logged and does
 * not stop the others.
 */
export function createEmitter({ log = console } = {}) {
  const listeners = new Map()

  function on(event, handler) {
    if (typeof handler !== 'function') throw new TypeError('handler must be a function')
    if (!listeners.has(event)) listeners.set(event, new Set())
    listeners.get(event).add(handler)
    return () => listeners.get(event)?.delete(handler)
  }

  function emit(event, payload) {
    const handlers = listeners.get(event)
    if (!handlers) return
    for (const handler of [...handlers]) {
      try {
        handler(payload)
      } catch (error) {
        log.error?.(`[softphone] "${event}" handler failed:`, error)
      }
    }
  }

  function clear() {
    listeners.clear()
  }

  return { on, emit, clear }
}
