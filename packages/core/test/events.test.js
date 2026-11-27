import { describe, expect, it, vi } from 'vitest'
import { createEventQueue, eventBody } from '../src/events.js'

/** Clock and queue timers are manual: pauses between retries are checked without waiting. */
function setup(send, options = {}) {
  let seq = 0
  const timers = []
  const log = { warn: vi.fn() }
  const queue = createEventQueue({
    send,
    newId: () => `e${++seq}`,
    now: () => new Date('2026-11-03T10:00:00+05:00'),
    schedule: (fn, ms) => {
      timers.push({ fn, ms })
      return timers.length
    },
    cancel: () => {},
    log,
    ...options,
  })
  const fire = async () => {
    const timer = timers.shift()
    timer?.fn()
    await vi.waitFor(() => {})
    return timer
  }
  return { queue, timers, fire, log }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
const network = () => new Error('Network unreachable') // no status: the request never got an answer
const http = (status, extra = {}) => Object.assign(new Error(`HTTP ${status}`), { status, ...extra })

describe('softphone activity queue', () => {
  it('event body: id, kind, time, and every non-empty field; empty ones are left out; error is capped', () => {
    const body = eventBody('dial', { callId: 'r1', peer: '+15550100', correlationId: null, note: 'extra', error: '' }, { id: 'c1', at: 'T' })
    expect(body).toEqual({ id: 'c1', kind: 'dial', at: 'T', callId: 'r1', peer: '+15550100', note: 'extra' })
    expect(eventBody('fail', { error: 'x'.repeat(900) }, { id: 'c', at: 'T' }).error).toHaveLength(500)
  })

  it('events are sent in order, each with its own id', async () => {
    const sent = []
    const { queue } = setup(async (body) => sent.push(body))
    queue.report('invite', { callId: 'k1', direction: 'inbound' })
    queue.report('answer', { callId: 'k1', direction: 'inbound' })
    await settle()
    expect(sent.map((b) => [b.kind, b.id])).toEqual([
      ['invite', 'e1'],
      ['answer', 'e2'],
    ])
    expect(sent[0].at).toBe('2026-11-03T05:00:00.000Z')
    expect(queue.state.pending).toBe(0)
  })

  it('network drop and an API deployment: retry with the same id until the server accepts; order is kept', async () => {
    const send = vi.fn().mockRejectedValueOnce(network()).mockRejectedValueOnce(http(503)).mockResolvedValue({})
    const { queue, timers, fire } = setup(send)
    queue.report('hangup', { callId: 'r1' })
    queue.report('register')
    await settle()
    expect(send).toHaveBeenCalledTimes(1)
    expect(queue.state).toMatchObject({ pending: 2, failing: true })
    expect(timers[0].ms).toBe(1_000)

    await fire()
    await settle()
    expect(timers[0].ms).toBe(2_000) // the pause grows
    await fire()
    await settle()
    expect(send.mock.calls.map(([b]) => b.id)).toEqual(['e1', 'e1', 'e1', 'e2'])
    expect(queue.state).toMatchObject({ pending: 0, failing: false })
  })

  it('401 (session expired), 409 busy and 429 are retried too, not lost', async () => {
    for (const error of [http(401), http(409, { code: 'busy' }), http(429)]) {
      const send = vi.fn().mockRejectedValueOnce(error).mockResolvedValue({})
      const { queue, fire } = setup(send)
      queue.report('answer', { callId: 'k' })
      await settle()
      await fire()
      await settle()
      expect(send).toHaveBeenCalledTimes(2)
      expect(queue.size).toBe(0)
    }
  })

  it('a rejection on the merits (400, 404 — no endpoint or number) drops the event; the queue moves on', async () => {
    const send = vi.fn().mockRejectedValueOnce(http(400)).mockRejectedValueOnce(http(404)).mockResolvedValue({})
    const { queue, timers, log } = setup(send)
    queue.report('invite', { callId: 'k1' })
    queue.report('answer', { callId: 'k1' })
    queue.report('hangup', { callId: 'k1' })
    await settle()
    expect(send).toHaveBeenCalledTimes(3)
    expect(timers).toHaveLength(0)
    expect(queue.size).toBe(0)
    expect(log.warn).toHaveBeenCalledTimes(2)
  })

  it('the permanent option overrides which failures are final', async () => {
    const send = vi.fn().mockRejectedValueOnce(http(418)).mockResolvedValue({})
    const { queue, timers, log } = setup(send, { permanent: (error) => error.status === 418 })
    queue.report('invite', { callId: 'k1' })
    queue.report('answer', { callId: 'k1' })
    await settle()
    expect(send).toHaveBeenCalledTimes(2)
    expect(timers).toHaveLength(0)
    expect(queue.size).toBe(0)
    expect(log.warn).toHaveBeenCalledTimes(1)
  })

  it('a poison event (500 over and over) does not hold the queue forever', async () => {
    const send = vi.fn(async (body) => {
      if (body.kind === 'fail') throw http(500)
      return {}
    })
    const { queue, fire } = setup(send)
    queue.report('fail', { error: 'x' })
    queue.report('register')
    await settle()
    for (let i = 0; i < 9; i += 1) {
      await fire()
      await settle()
    }
    expect(queue.size).toBe(0)
    expect(send.mock.calls.filter(([b]) => b.kind === 'fail')).toHaveLength(10)
    expect(send.mock.calls.at(-1)[0].kind).toBe('register')
  })

  it('retryNow does not wait for the pause (the network is back)', async () => {
    const send = vi.fn().mockRejectedValueOnce(network()).mockResolvedValue({})
    const { queue, timers } = setup(send)
    queue.report('unhold', { callId: 'k' })
    await settle()
    expect(timers).toHaveLength(1)
    await queue.retryNow()
    expect(send).toHaveBeenCalledTimes(2)
    expect(queue.size).toBe(0)
  })

  it('sign-out (clear): the queue is empty, the answer to an in-flight request is discarded, new events go as usual', async () => {
    let release
    const send = vi
      .fn()
      .mockImplementationOnce(() => new Promise((_, reject) => (release = () => reject(http(401)))))
      .mockResolvedValue({})
    const { queue, timers } = setup(send)
    queue.report('hangup', { callId: 'k' })
    queue.report('unregister')
    queue.clear()
    expect(queue.size).toBe(0)
    release()
    await settle()
    expect(timers).toHaveLength(0) // a 401 of the previous session schedules no retry
    queue.report('register')
    await settle()
    expect(send.mock.calls.map(([b]) => b.kind)).toEqual(['hangup', 'register'])
    expect(queue.state.pending).toBe(0)
  })

  it('user change (clear with close): shutdown events of the previous user are not sent until open()', async () => {
    const send = vi.fn().mockResolvedValue({})
    const { queue } = setup(send)
    queue.clear({ close: true })
    expect(queue.report('unregister')).toBeNull()
    expect(queue.report('hangup', { callId: 'k', peer: '+15550100' })).toBeNull()
    await settle()
    expect(send).not.toHaveBeenCalled()
    expect(queue.size).toBe(0)
    queue.open()
    queue.report('register')
    await settle()
    expect(send.mock.calls.map(([b]) => b.kind)).toEqual(['register'])
  })

  it('an unknown event kind is a programming error', () => {
    const { queue } = setup(async () => {})
    expect(() => queue.report('ringing')).toThrow(TypeError)
  })

  it('send is required', () => {
    expect(() => createEventQueue()).toThrow(TypeError)
    expect(() => createEventQueue({ send: 'nope' })).toThrow(TypeError)
  })

  it('subscribe notifies on changes with a copy of the state, and the returned function unsubscribes', async () => {
    const send = vi.fn().mockRejectedValueOnce(network()).mockResolvedValue({})
    const { queue, fire } = setup(send)
    const seen = []
    const unsubscribe = queue.subscribe((state) => seen.push(state))
    queue.report('register')
    await settle()
    expect(seen.at(-1)).toEqual({ pending: 1, failing: true, lastError: 'Network unreachable' })
    await fire()
    await settle()
    expect(seen.at(-1)).toEqual({ pending: 0, failing: false, lastError: null })
    // the state is a copy: mutating it changes nothing in the queue
    queue.state.pending = 99
    expect(queue.state.pending).toBe(0)
    const count = seen.length
    unsubscribe()
    queue.report('unregister')
    await settle()
    expect(seen).toHaveLength(count)
  })
})
