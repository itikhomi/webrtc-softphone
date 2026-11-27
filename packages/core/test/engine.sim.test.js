import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createSimEngine, ECHO_NUMBER, SIM_DEFAULTS } from '../src/engine.sim.js'
import { FakeMediaStream, fakeAudioContextFactory, fakeAudioElement, fakeTrack } from './fakes.js'

const NOW = '2026-01-15T10:00:00.000Z'

function harness({ sim = {}, audioContext = null, getUserMedia = vi.fn(), isTransferTarget } = {}) {
  const state = { status: 'off', incoming: null, current: null, consultation: null, error: null }
  const events = []
  const reports = []
  const elements = []
  let seq = 0
  const preferences = { devices: { inputId: '', outputId: '' }, levels: { speaker: 100, mic: 100 } }
  const engine = createSimEngine(
    {
      set: (patch) => Object.assign(state, patch),
      emit: (event, payload) => events.push([event, payload]),
      get: () => ({ ...state }),
      report: (kind, fields) => reports.push({ kind, ...fields }),
      options: { isTransferTarget },
    },
    {
      preferences,
      now: () => new Date(NOW),
      newId: () => `id-${++seq}`,
      createAudioContext: audioContext ? audioContext.create : null,
      createAudio: () => {
        const element = fakeAudioElement()
        elements.push(element)
        return element
      },
      MediaStream: FakeMediaStream,
      getUserMedia,
      log: { warn: vi.fn(), info: vi.fn() },
    },
  )
  const config = { mode: 'sim', sim: { registerMs: 10, ringMs: 100, incomingRingMs: 1_000, transferMs: 50, reconnectMs: 500, ...sim } }
  async function ready() {
    await engine.start(config)
    await vi.advanceTimersByTimeAsync(10)
  }
  async function talking() {
    await ready()
    engine.simulator.ring({ from: '+15550100', name: 'Test Caller', headers: { 'X-Call-Key': 'k-1' } })
    await engine.answer()
  }
  const sim_ = () => engine.simulator
  return { engine, state, events, reports, elements, preferences, ready, talking, sim: sim_ }
}

const names = (list) => list.map(([event]) => event)
const kinds = (reports) => reports.map((r) => r.kind)

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

describe('sim engine: registration', () => {
  it('registers after registerMs and reports register', async () => {
    const h = harness()
    await h.engine.start({ mode: 'sim', sim: { registerMs: 10 } })
    expect(h.state.status).toBe('registering')
    await vi.advanceTimersByTimeAsync(10)
    expect(h.state).toMatchObject({ status: 'ready', error: null })
    expect(kinds(h.reports)).toEqual(['register'])
  })

  it('defaults are sensible and exported', () => {
    expect(SIM_DEFAULTS).toMatchObject({ outcome: 'answered', remoteAudio: 'tone', echoNumber: ECHO_NUMBER })
  })

  it('stop during a call ends it, reports hangup and unregister', async () => {
    const h = harness()
    await h.talking()
    await h.engine.stop()
    expect(h.state).toMatchObject({ status: 'off', current: null })
    expect(h.events.at(-1)).toMatchObject(['ended', { reason: 'hangup' }])
    expect(kinds(h.reports).slice(-2)).toEqual(['hangup', 'unregister'])
  })
})

describe('sim engine: outgoing', () => {
  it('rings for ringMs and is answered by default', async () => {
    const h = harness()
    await h.ready()
    const call = await h.engine.dial('+1 555 0100', { headers: { 'X-Correlation-Id': 'C-1' }, data: { correlationId: 1 } })
    expect(call).toMatchObject({ direction: 'out', peer: '+15550100', headers: { 'X-Correlation-Id': 'C-1' }, data: { correlationId: 1 }, answeredAt: null })
    expect(h.state).toMatchObject({ status: 'talking', current: call })
    expect(h.reports.at(-1)).toMatchObject({ kind: 'dial', peer: '+15550100' })
    await vi.advanceTimersByTimeAsync(100)
    expect(h.state.current.answeredAt).toBe(NOW)
    expect(names(h.events)).toEqual(['answered'])
  })

  it.each([
    ['busy', 'Busy'],
    ['noAnswer', 'No Answer'],
    ['rejected', 'Rejected'],
  ])('outcome %s fails the call with cause %s', async (outcome, cause) => {
    const h = harness({ sim: { outcome } })
    await h.ready()
    await h.engine.dial('1002')
    await vi.advanceTimersByTimeAsync(100)
    expect(h.state).toMatchObject({ status: 'ready', current: null })
    expect(h.events.at(-1)).toMatchObject(['failed', { outcome, cause }])
    expect(h.reports.at(-1)).toMatchObject({ kind: 'fail', outcome, error: cause })
  })

  it('the outcome can be changed on the fly', async () => {
    const h = harness()
    await h.ready()
    expect(h.sim().configure({ outcome: 'busy' })).toMatchObject({ outcome: 'busy' })
    await h.engine.dial('1002')
    await vi.advanceTimersByTimeAsync(100)
    expect(h.events.at(-1)).toMatchObject(['failed', { outcome: 'busy' }])
  })

  it('the echo test number always answers', async () => {
    const h = harness({ sim: { outcome: 'busy' } })
    await h.ready()
    await h.engine.dial(ECHO_NUMBER)
    await vi.advanceTimersByTimeAsync(300)
    expect(h.state.current.answeredAt).toBe(NOW)
  })

  it('hang up before the answer — failed canceled; after — ended hangup', async () => {
    const h = harness()
    await h.ready()
    await h.engine.dial('1002')
    await h.engine.hangup()
    expect(h.events.at(-1)).toMatchObject(['failed', { outcome: 'canceled' }])
    await h.engine.dial('1002')
    await vi.advanceTimersByTimeAsync(100)
    await h.engine.hangup()
    expect(h.events.at(-1)).toMatchObject(['ended', { reason: 'hangup' }])
    expect(h.state).toMatchObject({ status: 'ready', current: null })
  })

  it('not registered, invalid number, call in progress, bad header — refused', async () => {
    const h = harness()
    await expect(h.engine.dial('1002')).rejects.toMatchObject({ code: 'connecting' })
    await h.ready()
    await expect(h.engine.dial('not a number')).rejects.toMatchObject({ code: 'number' })
    await expect(h.engine.dial('1002', { headers: { 'X-Bad': 'a\nb' } })).rejects.toMatchObject({ code: 'header' })
    await h.engine.dial('1002')
    await expect(h.engine.dial('1003')).rejects.toMatchObject({ code: 'busy' })
  })
})

describe('sim engine: incoming', () => {
  it('ring → incoming with headers and invite report; answer → in call; remote hangup → ended remote', async () => {
    const h = harness()
    await h.ready()
    const call = h.sim().ring({ from: '+15550100', name: 'Test Caller', headers: { 'X-Call-Key': 'k-1' } })
    expect(call).toMatchObject({ direction: 'in', peer: '+15550100', peerName: 'Test Caller', headers: { 'X-Call-Key': 'k-1' } })
    expect(h.state).toMatchObject({ status: 'ringing', incoming: call })
    expect(h.reports.at(-1)).toMatchObject({ kind: 'invite', headers: { 'X-Call-Key': 'k-1' } })
    await h.engine.answer()
    expect(h.state).toMatchObject({ status: 'talking', incoming: null, current: { answeredAt: NOW } })
    expect(h.reports.at(-1)).toMatchObject({ kind: 'answer' })
    expect(h.sim().hangup()).toBe(true)
    expect(h.events.at(-1)).toMatchObject(['ended', { reason: 'remote' }])
    expect(names(h.events)).toEqual(['incoming', 'answered', 'ended'])
  })

  it('unanswered — cancelled after incomingRingMs without a hangup report', async () => {
    const h = harness()
    await h.ready()
    h.sim().ring()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(h.state).toMatchObject({ status: 'ready', incoming: null })
    expect(h.events.at(-1)).toMatchObject(['ended', { reason: 'canceled' }])
    expect(kinds(h.reports)).toEqual(['register', 'invite'])
  })

  it('decline — ended declined with a hangup report', async () => {
    const h = harness()
    await h.ready()
    h.sim().ring()
    await h.engine.hangup()
    expect(h.events.at(-1)).toMatchObject(['ended', { reason: 'declined' }])
    expect(h.reports.at(-1)).toMatchObject({ kind: 'hangup', direction: 'inbound' })
  })

  it('a second call while busy, or before registration — not delivered', async () => {
    const h = harness()
    expect(h.engine.simulator.ring()).toBeNull()
    await h.ready()
    h.sim().ring()
    expect(h.sim().ring({ from: '1003' })).toBeNull()
  })
})

describe('sim engine: in call', () => {
  it('hold, mute and DTMF', async () => {
    const h = harness()
    await h.talking()
    await h.engine.hold()
    expect(h.state).toMatchObject({ status: 'held', current: { held: true } })
    await h.engine.unhold()
    expect(h.state).toMatchObject({ status: 'talking', current: { held: false } })
    await h.engine.mute()
    expect(h.state.current.muted).toBe(true)
    await h.engine.unmute()
    expect(h.state.current.muted).toBe(false)
    await h.engine.dtmf('5')
    await h.engine.dtmf('#')
    await expect(h.engine.dtmf('x')).rejects.toMatchObject({ code: 'dtmf' })
    expect(h.sim().tones).toEqual(['5', '#'])
    expect(kinds(h.reports)).toContain('hold')
    expect(kinds(h.reports)).toContain('unhold')
  })

  it('statistics are synthetic and only during a connected call', async () => {
    const h = harness()
    await h.ready()
    await expect(h.engine.stats()).resolves.toBeNull()
    h.sim().ring()
    await h.engine.answer()
    await expect(h.engine.stats()).resolves.toMatchObject({ simulated: true, in: { codec: 'PCMU/8000' }, path: { local: { type: 'host' } } })
  })

  it('blind transfer succeeds after transferMs; a failing transfer keeps the call', async () => {
    const h = harness()
    await h.talking()
    await expect(h.engine.blindTransfer('+15550100')).rejects.toMatchObject({ code: 'number' })
    h.sim().configure({ transferResult: 'failed' })
    const failing = h.engine.blindTransfer('1002')
    const check = expect(failing).rejects.toMatchObject({ code: 'transfer' })
    await vi.advanceTimersByTimeAsync(50)
    await check
    expect(h.state.status).toBe('talking')
    h.sim().configure({ transferResult: 'accepted' })
    const done = h.engine.blindTransfer('1002')
    await vi.advanceTimersByTimeAsync(50)
    await done
    expect(h.events.at(-1)).toMatchObject(['ended', { reason: 'transferred' }])
    expect(h.state).toMatchObject({ status: 'ready', current: null })
  })

  it('attended transfer: hold, consultation, complete → both legs transferred', async () => {
    const h = harness()
    await h.talking()
    const consultation = await h.engine.attendedTransfer('1002')
    expect(consultation).toMatchObject({ consultation: true, peer: '1002' })
    expect(h.state).toMatchObject({ status: 'held', current: { held: true }, consultation })
    await expect(h.engine.completeTransfer()).rejects.toMatchObject({ code: 'state' })
    await vi.advanceTimersByTimeAsync(100)
    expect(h.state.consultation.answeredAt).toBe(NOW)
    const done = h.engine.completeTransfer()
    await vi.advanceTimersByTimeAsync(50)
    await done
    const ended = h.events.filter(([event]) => event === 'ended').map(([, call]) => [call.consultation, call.reason])
    expect(ended).toEqual([
      [true, 'transferred'],
      [false, 'transferred'],
    ])
    expect(h.state).toMatchObject({ status: 'ready', current: null, consultation: null })
  })

  it('attended transfer: cancel resumes the caller; hangup ends only the consultation; stop ends both legs', async () => {
    const h = harness()
    await h.talking()
    await h.engine.attendedTransfer('1002')
    await vi.advanceTimersByTimeAsync(100)
    await h.engine.cancelTransfer()
    expect(h.state).toMatchObject({ status: 'talking', consultation: null, current: { held: false } })

    await h.engine.attendedTransfer('1003')
    await vi.advanceTimersByTimeAsync(100)
    await h.engine.hangup() // hangs up the consultation leg
    expect(h.state).toMatchObject({ status: 'held', consultation: null })
    await h.engine.unhold()

    await h.engine.attendedTransfer('1004')
    await vi.advanceTimersByTimeAsync(100)
    const before = h.events.length
    await h.engine.stop()
    expect(h.events.slice(before).map(([event, call]) => [event, call.consultation])).toEqual([
      ['ended', true],
      ['ended', false],
    ])
  })
})

describe('sim engine: races found in review', () => {
  it('a call answered right away is not cancelled by the ring timeout', async () => {
    const h = harness()
    await h.ready()
    const before = h.events.length
    expect(h.sim().ring()).not.toBeNull()
    await h.engine.answer()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(h.state.status).toBe('talking')
    expect(h.events.slice(before).map(([event]) => event)).toEqual(['incoming', 'answered'])
  })

  it('hanging up during a blind transfer settles the transfer promise', async () => {
    const h = harness()
    await h.talking()
    const transfer = h.engine.blindTransfer('1002')
    const check = expect(transfer).rejects.toMatchObject({ code: 'ended' })
    await h.engine.hangup()
    await check
  })

  it('cancelTransfer is refused while completeTransfer is in progress', async () => {
    const h = harness()
    await h.talking()
    await h.engine.attendedTransfer('1002')
    await vi.advanceTimersByTimeAsync(100)
    const done = h.engine.completeTransfer()
    await expect(h.engine.cancelTransfer()).rejects.toMatchObject({ code: 'state' })
    await vi.advanceTimersByTimeAsync(50)
    await done
    expect(h.state.status).toBe('ready')
  })
})

describe('sim engine: faults', () => {
  it('network drop: offline banner, recovers by itself after reconnectMs, calls survive', async () => {
    const h = harness()
    await h.talking()
    h.sim().fail('network')
    expect(h.state).toMatchObject({ status: 'talking', error: { code: 'network' } })
    await vi.advanceTimersByTimeAsync(500)
    await vi.advanceTimersByTimeAsync(10)
    expect(h.state).toMatchObject({ status: 'talking', error: null })
  })

  it('certificate: network error with reason cert and a link; recover() registers again', async () => {
    const h = harness()
    await h.ready()
    h.sim().fail('cert')
    expect(h.state).toMatchObject({ status: 'registering', error: { code: 'network', reason: 'cert', link: expect.stringMatching(/^https:\/\/pbx\.example\.com/) } })
    h.sim().recover()
    await vi.advanceTimersByTimeAsync(10)
    expect(h.state).toMatchObject({ status: 'ready', error: null })
  })

  it('wrong password: status error with the auth banner; local network blocked: lna banner', async () => {
    const h = harness()
    await h.ready()
    h.sim().fail('auth')
    expect(h.state).toMatchObject({ status: 'error', error: { code: 'auth' } })
    expect(h.reports.at(-1)).toMatchObject({ kind: 'fail' })
    h.sim().recover()
    await vi.advanceTimersByTimeAsync(10)
    h.sim().fail('lna')
    expect(h.state).toMatchObject({ status: 'registering', error: { code: 'lna' } })
    expect(() => h.sim().fail('nope')).toThrow(TypeError)
  })

  it('microphone denied: answer and dial fail with the mic banner; recover clears it', async () => {
    const h = harness()
    await h.ready()
    h.sim().fail('mic')
    expect(h.state.error).toMatchObject({ code: 'mic' })
    h.sim().ring()
    await expect(h.engine.answer()).rejects.toMatchObject({ code: 'mic' })
    expect(h.events.at(-1)).toMatchObject(['failed', { outcome: 'error' }])
    await h.engine.dial('1002')
    await vi.advanceTimersByTimeAsync(0)
    expect(h.events.at(-1)).toMatchObject(['failed', { outcome: 'error', cause: 'User Denied Media Access' }])
    await expect(h.engine.checkMic()).rejects.toMatchObject({ code: 'mic' })
    h.sim().recover()
    expect(h.state.error).toBeNull()
    await expect(h.engine.checkMic()).resolves.toBeUndefined()
  })
})

describe('sim engine: audio', () => {
  it('tone: oscillators through the call audio pipeline; the context is closed at the end', async () => {
    const context = fakeAudioContextFactory()
    const h = harness({ audioContext: context })
    await h.talking()
    await vi.advanceTimersByTimeAsync(0)
    const synth = context.contexts[0]
    expect(synth.oscillators.length).toBeGreaterThan(0)
    expect(h.elements[0].srcObject).toBe(synth.destinations[0].stream)
    await h.engine.hold()
    expect(synth.gains[0].gain.value).toBe(0)
    await h.engine.unhold()
    expect(synth.gains[0].gain.value).toBe(1)
    h.sim().hangup()
    expect(synth.close).toHaveBeenCalled()
    expect(synth.oscillators[0].stop).toHaveBeenCalled()
  })

  it('echo: the microphone goes through a delay; mute disables the microphone track; tracks are stopped at the end', async () => {
    const context = fakeAudioContextFactory()
    const mic = fakeTrack('audio', 'mic')
    const getUserMedia = vi.fn(async () => new FakeMediaStream([mic]))
    const h = harness({ audioContext: context, getUserMedia })
    await h.ready()
    await h.engine.dial(ECHO_NUMBER)
    await vi.advanceTimersByTimeAsync(300)
    expect(getUserMedia).toHaveBeenCalledWith({ audio: true, video: false })
    const synth = context.contexts[0]
    expect(synth.createDelay).toHaveBeenCalled()
    expect(synth.createMediaStreamSource).toHaveBeenCalled()
    await h.engine.mute()
    expect(mic.enabled).toBe(false)
    await h.engine.unmute()
    expect(mic.enabled).toBe(true)
    await h.engine.hangup()
    expect(mic.stop).toHaveBeenCalled()
  })

  it('without WebAudio the simulator works silently', async () => {
    const h = harness({ audioContext: null })
    await h.talking()
    expect(h.elements).toHaveLength(0)
    expect(h.state.status).toBe('talking')
  })
})
