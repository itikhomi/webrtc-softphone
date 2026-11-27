import { afterEach, describe, expect, it, vi } from 'vitest'
import { createTabLock } from '../src/tabLock.js'
import { createLockManager } from './fakes.js'

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

/**
 * BroadcastChannel stub: "tabs" are instances with the same name in a shared registry; every instance except the
 * sender receives the message, asynchronously (as in a browser).
 */
function stubBroadcastChannel() {
  const registry = new Map()
  class FakeBroadcastChannel {
    constructor(name) {
      this.name = name
      this.listeners = new Set()
      if (!registry.has(name)) registry.set(name, new Set())
      registry.get(name).add(this)
    }
    postMessage(data) {
      const copy = structuredClone(data)
      for (const peer of registry.get(this.name)) {
        if (peer === this) continue
        setTimeout(() => peer.listeners.forEach((listener) => listener({ data: copy })), 0)
      }
    }
    addEventListener(type, listener) {
      if (type === 'message') this.listeners.add(listener)
    }
    removeEventListener(type, listener) {
      this.listeners.delete(listener)
    }
    close() {
      registry.get(this.name)?.delete(this)
    }
  }
  vi.stubGlobal('BroadcastChannel', FakeBroadcastChannel)
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('one softphone tab (Web Locks + BroadcastChannel)', () => {
  it('the first tab takes the lock; the second does not and queues; when the first one closes, the second gets it', async () => {
    const locks = createLockManager()
    const first = createTabLock({ locks })
    const second = createTabLock({ locks })

    await expect(first.acquire()).resolves.toBe(true)
    expect(first.held).toBe(true)
    await expect(second.acquire()).resolves.toBe(false)

    const turn = second.waitTurn()
    expect(second.waiting).toBe(true)
    await settle()
    first.release() // the tab was closed or the softphone turned off
    await expect(turn).resolves.toBe(true)
    expect(second.held).toBe(true)
    expect(second.waiting).toBe(false)
    await expect(first.acquire()).resolves.toBe(false)
  })

  it('a repeated acquire by the owner is true at once; release cancels waiting (false)', async () => {
    const locks = createLockManager()
    const owner = createTabLock({ locks })
    const other = createTabLock({ locks })
    await owner.acquire()
    await expect(owner.acquire()).resolves.toBe(true)

    const turn = other.waitTurn()
    await settle()
    other.release()
    await expect(turn).resolves.toBe(false)
    owner.release()
    await settle()
    expect(locks.held('webrtc-softphone')).toBe(false)
  })

  it('no Web Locks — the tab counts as the owner (the softphone works)', async () => {
    const lock = createTabLock({ locks: null })
    expect(lock.supported).toBe(false)
    await expect(lock.acquire()).resolves.toBe(true)
    await expect(lock.waitTurn()).resolves.toBe(true)
  })

  it('neighbouring tabs exchange messages; a tab does not receive its own', async () => {
    stubBroadcastChannel()
    const onA = vi.fn()
    const onB = vi.fn()
    const a = createTabLock({ locks: null, onMessage: onA })
    const b = createTabLock({ locks: null, onMessage: onB })
    a.listen()
    b.listen()
    a.post({ type: 'state', inCall: true })
    b.post({ type: 'takeover' })
    await settle()
    expect(onB).toHaveBeenCalledWith({ type: 'state', inCall: true })
    expect(onA).toHaveBeenCalledWith({ type: 'takeover' })
    expect(onA).toHaveBeenCalledTimes(1)
    a.close()
    b.post({ type: 'hello' })
    await settle()
    expect(onA).toHaveBeenCalledTimes(1)
  })

  it('without BroadcastChannel post does not throw', () => {
    const lock = createTabLock({ locks: null })
    expect(() => lock.post({ type: 'hello' })).not.toThrow()
  })
})
