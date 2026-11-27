import { describe, expect, it, vi } from 'vitest'
import { PhoneError } from '../src/errors.js'
import { certPageUrl, createJsSipEngine, ICE_GATHERING_MS, isChunkLoadError, sipDomain, STATS_MS } from '../src/engine.jssip.js'
import { FakeMediaStream, deferred, delayReplace, fakeAudioContextFactory, fakeAudioElement, fakeJsSIP, fakeRequest, fakeSender, fakeSession, fakeTrack } from './fakes.js'

const CONFIG = {
  mode: 'sip',
  wsUri: 'ws://127.0.0.1:8088/ws',
  sipUri: 'sip:1001@127.0.0.1',
  authUser: '1001',
  password: 'test-password',
  displayName: 'Test User',
  registerExpires: 300,
  iceServers: [],
  incomingHeaders: ['X-Call-Key', 'X-Queue'],
}
const NOW = '2026-01-15T10:00:00.000Z'

/** The 'sip' engine on a fake JsSIP: state, events and activity reports as arrays. */
function harness({
  lna = null,
  devices = { inputId: '', outputId: '' },
  levels = { speaker: 100, mic: 100 },
  audioContext = null,
  getUserMedia = vi.fn(),
  isTransferTarget,
  normalizeNumber,
} = {}) {
  const state = { status: 'off', incoming: null, current: null, consultation: null, error: null }
  const events = []
  const reports = []
  const order = []
  const timers = []
  let seq = 0
  const sip = fakeJsSIP()
  const audio = { srcObject: null, play: vi.fn(() => Promise.resolve()), pause: vi.fn(), setSinkId: vi.fn(() => Promise.resolve()) }
  const elements = [] // the first is `audio` (remote party), the next ones — boosted output or further calls
  const log = { info: vi.fn(), warn: vi.fn() }
  const engine = createJsSipEngine(
    {
      set: (patch) => Object.assign(state, patch),
      emit: (event, payload) => events.push([event, payload]),
      get: () => ({ ...state }),
      options: { isTransferTarget, normalizeNumber },
      report: (kind, fields) => {
        reports.push({ kind, ...fields })
        order.push(`report:${kind}`)
      },
    },
    {
      JsSIP: sip,
      preferences: { devices, levels },
      now: () => new Date(NOW),
      newId: () => `id-${++seq}`,
      timers: {
        set: (fn, ms) => {
          timers.push({ fn, ms })
          return timers.length
        },
        clear: () => {},
      },
      localNetworkState: async () => lna,
      createAudio: () => {
        const element = elements.length ? fakeAudioElement() : audio
        elements.push(element)
        return element
      },
      log,
      MediaStream: FakeMediaStream,
      ...(audioContext ? { createAudioContext: audioContext.create } : { createAudioContext: () => null }),
      getUserMedia,
    },
  )
  const ua = () => sip.agents.at(-1)
  async function registered(config = CONFIG) {
    await engine.start(config)
    ua().emit('registered', {})
  }
  function ring(request = fakeRequest({ headers: { 'X-Call-Key': '1700000000.1', 'X-Other': 'ignored' } })) {
    const session = fakeSession()
    ua().emit('newRTCSession', { originator: 'remote', session, request })
    return session
  }
  return { engine, state, events, reports, order, timers, sip, ua, audio, elements, log, levels, devices, registered, ring }
}

const names = (list) => list.map(([event]) => event)
const kinds = (reports) => reports.map((r) => r.kind)

async function conversation(h = harness()) {
  await h.registered()
  const session = h.ring()
  const answer = h.engine.answer()
  session.emit('accepted', {})
  await answer
  return { ...h, session }
}

describe('sip engine: registration', () => {
  it('creates a UA from the config: WS, SIP URI, password, expires; registered → ready and a register report', async () => {
    const h = harness()
    await h.engine.start(CONFIG)
    expect(h.state.status).toBe('registering')
    expect(h.ua().config).toMatchObject({
      uri: 'sip:1001@127.0.0.1',
      authorization_user: '1001',
      password: 'test-password',
      display_name: 'Test User',
      register: true,
      register_expires: 300,
      session_timers: false,
      user_agent: 'webrtc-softphone',
    })
    expect(h.ua().config.sockets[0].url).toBe('ws://127.0.0.1:8088/ws')
    expect(h.ua().start).toHaveBeenCalled()

    h.ua().emit('registered', {})
    expect(h.state).toMatchObject({ status: 'ready', error: null })
    expect(h.reports).toEqual([{ kind: 'register' }])
  })

  it('user agent and session timers come from the config', async () => {
    const h = harness()
    await h.engine.start({ ...CONFIG, userAgent: 'my-app/1.0', sessionTimers: true })
    expect(h.ua().config).toMatchObject({ user_agent: 'my-app/1.0', session_timers: true })
  })

  it('over WSS the Contact uses transport=wss (Asterisk 16 finds no WS connection for transport=ws); over WS — JsSIP default', async () => {
    const secure = harness()
    await secure.engine.start({ ...CONFIG, wsUri: 'wss://192.0.2.10:8089/ws' })
    expect(secure.ua().config.contact_uri).toMatch(/^sip:[a-z0-9]{8}@[a-z0-9]{8}\.invalid;transport=wss$/)
    const plain = harness()
    await plain.engine.start(CONFIG)
    expect(plain.ua().config.contact_uri).toBeUndefined()
  })

  it('JsSIP is a separate chunk; gone after a deployment — "new version available" (there is no call yet)', async () => {
    const state = {}
    const engine = createJsSipEngine(
      { set: (patch) => Object.assign(state, patch), emit: () => {}, get: () => state },
      { loadJsSIP: () => Promise.reject(new TypeError('Failed to fetch dynamically imported module: /assets/jssip-1.js')) },
    )
    await expect(engine.start(CONFIG)).rejects.toMatchObject({ code: 'pbx', reason: 'newVersion' })
    expect(state).toMatchObject({ status: 'error', error: { code: 'pbx', reason: 'newVersion' } })
  })

  it('isChunkLoadError recognizes failed dynamic imports of Chrome, Firefox and Safari', () => {
    expect(isChunkLoadError(new TypeError('Failed to fetch dynamically imported module: /a.js'))).toBe(true)
    expect(isChunkLoadError(new TypeError('error loading dynamically imported module: /a.js'))).toBe(true)
    expect(isChunkLoadError(new TypeError('Importing a module script failed.'))).toBe(true)
    expect(isChunkLoadError(new Error('Network down'))).toBe(false)
  })

  it('a bad PBX address is a pbx error with a banner, not an exception without one', async () => {
    const h = harness()
    await expect(h.engine.start({ ...CONFIG, wsUri: 'http://pbx' })).rejects.toBeInstanceOf(PhoneError)
    expect(h.state).toMatchObject({ status: 'error', error: { code: 'pbx' } })
  })

  it('password rejected — no retries (fail2ban): UA stopped, auth banner, fail report', async () => {
    const h = harness()
    await h.engine.start(CONFIG)
    h.ua().emit('registrationFailed', { cause: 'Authentication Error', response: { status_code: 401 } })
    expect(h.state).toMatchObject({ status: 'error', error: { code: 'auth' } })
    expect(h.ua().stop).toHaveBeenCalled()
    expect(h.timers).toHaveLength(0)
    expect(h.reports.at(-1)).toMatchObject({ kind: 'fail', error: 'register: Authentication Error' })
  })

  it.each([403, 407])('REGISTER %i is fatal too', async (status) => {
    const h = harness()
    await h.engine.start(CONFIG)
    h.ua().emit('registrationFailed', { cause: 'SIP Failure Code', response: { status_code: status } })
    expect(h.state.error).toMatchObject({ code: 'auth' })
    expect(h.timers).toHaveLength(0)
  })

  it('REGISTER rejected for another reason (503) — retried on a timer with backoff', async () => {
    const h = harness()
    await h.engine.start(CONFIG)
    h.ua().emit('registrationFailed', { cause: 'SIP Failure Code', response: { status_code: 503 } })
    expect(h.state).toMatchObject({ status: 'registering', error: { code: 'pbx' } })
    expect(h.timers[0].ms).toBe(5_000)
    h.timers[0].fn()
    expect(h.ua().register).toHaveBeenCalledTimes(1)
    h.ua().emit('registrationFailed', { cause: 'SIP Failure Code', response: { status_code: 503 } })
    expect(h.timers[1].ms).toBe(10_000)
  })

  it('WebSocket drop: during a call the call stays up with an offline banner; reconnected — banner cleared', async () => {
    const { ua, state } = await conversation()
    ua().emit('disconnected', { error: true })
    expect(state).toMatchObject({ status: 'talking', error: { code: 'network' } })
    ua().emit('connected', {})
    expect(state.error).toBeNull()
  })

  it('WebSocket drop without a call and "Local network" denied — lna banner', async () => {
    const h = harness({ lna: 'denied' })
    await h.registered()
    h.ua().emit('unregistered', {})
    h.ua().emit('disconnected', { error: true })
    await Promise.resolve()
    await Promise.resolve()
    expect(h.state).toMatchObject({ status: 'registering', error: { code: 'lna' } })
    expect(kinds(h.reports)).toEqual(['register', 'unregister'])
  })

  it('certificate page — the same host and port as the WSS; not WSS — no link', () => {
    expect(certPageUrl('wss://192.0.2.10:8089/ws')).toBe('https://192.0.2.10:8089/httpstatus')
    expect(certPageUrl('WSS://pbx.example.com/ws')).toBe('https://pbx.example.com/httpstatus')
    expect(certPageUrl('ws://127.0.0.1:8088/ws')).toBeNull()
    expect(certPageUrl('')).toBeNull()
    expect(certPageUrl(undefined)).toBeNull()
    expect(certPageUrl('not a url')).toBeNull()
  })

  it('WSS never connected — offline banner with certificate steps and a link; connected — cleared', async () => {
    const h = harness()
    await h.engine.start({ ...CONFIG, wsUri: 'wss://192.0.2.10:8089/ws' })
    h.ua().emit('disconnected', { error: true })
    await Promise.resolve()
    await Promise.resolve()
    expect(h.state).toMatchObject({ status: 'registering', error: { code: 'network', reason: 'cert', link: 'https://192.0.2.10:8089/httpstatus' } })
    h.ua().emit('connected', {})
    expect(h.state.error).toBeNull()
  })

  it('WSS never connected and "Local network" denied — lna banner, not the certificate', async () => {
    const h = harness({ lna: 'denied' })
    await h.engine.start({ ...CONFIG, wsUri: 'wss://192.0.2.10:8089/ws' })
    h.ua().emit('disconnected', { error: true })
    await Promise.resolve()
    await Promise.resolve()
    expect(h.state.error).toMatchObject({ code: 'lna' })
  })

  it('WSS had connected before — a drop is a plain offline banner without the certificate link', async () => {
    const h = harness()
    await h.engine.start({ ...CONFIG, wsUri: 'wss://192.0.2.10:8089/ws' })
    h.ua().emit('connected', {})
    h.ua().emit('registered', {})
    h.ua().emit('disconnected', { error: true })
    expect(h.state.error).toEqual({ code: 'network', message: 'Softphone is offline' })
  })

  it('WS had connected before — a drop is offline, not "Local network" denied', async () => {
    const h = harness({ lna: 'denied' })
    await h.engine.start(CONFIG)
    h.ua().emit('connected', {})
    h.ua().emit('registered', {})
    h.ua().emit('disconnected', { error: true })
    await Promise.resolve()
    await Promise.resolve()
    expect(h.state.error).toMatchObject({ code: 'network' })
  })
})

describe('sip engine: incoming', () => {
  it('INVITE → incoming with the configured headers only; invite report', async () => {
    const h = harness()
    await h.registered()
    h.ring(fakeRequest({ user: '15550100', name: 'Front Desk', headers: { 'X-Call-Key': 'k-1', 'X-Queue': 'support', 'X-Other': 'no' }, callId: 'c-1' }))
    expect(h.state.status).toBe('ringing')
    expect(h.state.incoming).toMatchObject({
      id: 'id-1',
      direction: 'in',
      peer: '15550100',
      peerName: 'Front Desk',
      headers: { 'X-Call-Key': 'k-1', 'X-Queue': 'support' },
      sipCallId: 'c-1',
    })
    expect(h.state.incoming.headers).not.toHaveProperty('X-Other')
    expect(Object.isFrozen(h.state.incoming)).toBe(true)
    expect(names(h.events)).toEqual(['incoming'])
    expect(h.reports.at(-1)).toEqual({
      kind: 'invite',
      callId: 'id-1',
      direction: 'inbound',
      sipCallId: 'c-1',
      headers: { 'X-Call-Key': 'k-1', 'X-Queue': 'support' },
      peer: '15550100',
    })
  })

  it('without incomingHeaders no headers are read', async () => {
    const h = harness()
    await h.registered({ ...CONFIG, incomingHeaders: undefined })
    h.ring()
    expect(h.state.incoming.headers).toEqual({})
  })

  it('answer → audio only with iceServers from the config; accepted → in call, answer report', async () => {
    const h = harness()
    await h.registered()
    const session = h.ring()
    const answering = h.engine.answer()
    expect(session.answer).toHaveBeenCalledWith({ mediaConstraints: { audio: true, video: false }, pcConfig: { iceServers: [] } })
    session.emit('accepted', {})
    await expect(answering).resolves.toBeUndefined()
    expect(h.state).toMatchObject({ status: 'talking', incoming: null })
    expect(h.state.current).toMatchObject({ direction: 'in', headers: { 'X-Call-Key': '1700000000.1' }, answeredAt: NOW })
    expect(names(h.events)).toEqual(['incoming', 'answered'])
    expect(h.reports.at(-1)).toMatchObject({ kind: 'answer', headers: { 'X-Call-Key': '1700000000.1' } })
  })

  it('answer twice returns the same promise; no incoming call — state error', async () => {
    const h = harness()
    await h.registered()
    await expect(h.engine.answer()).rejects.toMatchObject({ code: 'state' })
    h.ring()
    expect(h.engine.answer()).toBe(h.engine.answer())
  })

  it('the selected microphone goes into getUserMedia as ideal: an unplugged headset does not break the call', async () => {
    const h = harness({ devices: { inputId: 'mic-2', outputId: '' } })
    await h.registered()
    const session = h.ring()
    h.engine.answer()
    expect(session.answer.mock.calls[0][0].mediaConstraints).toEqual({ audio: { deviceId: { ideal: 'mic-2' } }, video: false })
  })

  it('remote hangup (BYE) — ended with reason remote, hangup report', async () => {
    const { session, state, events, reports } = await conversation()
    session.emit('ended', { originator: 'remote', cause: 'Terminated' })
    expect(state).toMatchObject({ status: 'ready', current: null })
    expect(events.at(-1)).toMatchObject(['ended', { reason: 'remote', endedAt: expect.any(String) }])
    expect(reports.at(-1)).toMatchObject({ kind: 'hangup', headers: { 'X-Call-Key': '1700000000.1' } })
  })

  it('CANCEL (answered elsewhere, the caller hung up) — the incoming call ends without a report', async () => {
    const h = harness()
    await h.registered()
    const session = h.ring()
    session.emit('failed', { originator: 'remote', cause: 'Canceled' })
    expect(h.state).toMatchObject({ status: 'ready', incoming: null })
    expect(h.events.at(-1)).toMatchObject(['ended', { reason: 'canceled' }])
    expect(kinds(h.reports)).toEqual(['register', 'invite'])
  })

  it('decline — 486 Busy Here (a queue moves on), hangup report', async () => {
    const h = harness()
    await h.registered()
    const session = h.ring()
    await h.engine.hangup()
    expect(session.terminate).toHaveBeenCalledWith({ status_code: 486, reason_phrase: 'Busy Here' })
    session.emit('failed', { originator: 'local', cause: 'Rejected' })
    expect(h.events.at(-1)).toMatchObject(['ended', { reason: 'declined' }])
    expect(h.reports.at(-1)).toMatchObject({ kind: 'hangup', direction: 'inbound' })
  })

  it('a second incoming call during a call — 486 Busy, the current one is untouched', async () => {
    const h = harness()
    await h.registered()
    h.ring()
    const second = h.ring(fakeRequest({ user: '1002' }))
    expect(second.terminate).toHaveBeenCalledWith({ status_code: 486, reason_phrase: 'Busy Here' })
    expect(h.state.incoming.peer).toBe('15550100')
  })

  it('microphone denied on answer — failed: mic banner, fail report', async () => {
    const h = harness()
    await h.registered()
    const session = h.ring()
    const answering = h.engine.answer()
    session.emit('failed', { originator: 'local', cause: 'User Denied Media Access' })
    await expect(answering).rejects.toMatchObject({ code: 'mic' })
    expect(h.state).toMatchObject({ status: 'ready', error: { code: 'mic' } })
    expect(h.events.at(-1)).toMatchObject(['failed', { outcome: 'error' }])
    expect(h.reports.at(-1)).toMatchObject({ kind: 'fail', outcome: 'error', error: 'User Denied Media Access' })
  })

  it('ICE gathering is cut after a second, once per call', async () => {
    const h = harness()
    await h.registered()
    const session = h.ring()
    const ready = vi.fn()
    session.emit('icecandidate', { ready })
    session.emit('icecandidate', { ready })
    expect(h.timers.filter((t) => t.ms === ICE_GATHERING_MS)).toHaveLength(1)
    h.timers.at(-1).fn()
    expect(ready).toHaveBeenCalledTimes(1)
  })

  it('remote audio plays in <audio> on the selected speaker', async () => {
    const h = harness({ devices: { inputId: '', outputId: 'spk-1' } })
    await h.registered()
    const session = h.ring()
    const listeners = {}
    session.emit('peerconnection', { peerconnection: { addEventListener: (type, fn) => (listeners[type] = fn) } })
    const stream = { id: 's1' }
    listeners.track({ streams: [stream] })
    expect(h.audio.srcObject).toBe(stream)
    expect(h.audio.setSinkId).toHaveBeenCalledWith('spk-1')
    expect(h.audio.play).toHaveBeenCalled()
  })

  it('a track without a stream (PBX without a=msid) is wrapped into a MediaStream', async () => {
    const h = harness()
    await h.registered()
    const session = h.ring()
    const listeners = {}
    session.emit('peerconnection', { peerconnection: { addEventListener: (type, fn) => (listeners[type] = fn) } })
    const track = fakeTrack()
    listeners.track({ streams: [], track })
    expect(h.audio.srcObject).toBeInstanceOf(FakeMediaStream)
    expect(h.audio.srcObject.getAudioTracks()).toEqual([track])
  })
})

describe('sip engine: outgoing', () => {
  it('reports dial first, then sends the INVITE with custom headers to the number in the PBX domain', async () => {
    const h = harness()
    await h.registered({ ...CONFIG, extraHeaders: ['X-Agent: 1001'] })
    const origCall = h.ua().call
    h.ua().call = vi.fn((...args) => {
      h.order.push('ua.call')
      return origCall(...args)
    })
    const call = await h.engine.dial('+1 555 0100', { headers: { 'X-Correlation-Id': 'C-42' }, data: { correlationId: 42 } })
    expect(call).toMatchObject({ id: 'id-1', direction: 'out', peer: '+15550100', headers: { 'X-Correlation-Id': 'C-42' }, data: { correlationId: 42 }, answeredAt: null })
    expect(h.order.slice(-2)).toEqual(['report:dial', 'ua.call'])
    expect(h.reports.at(-1)).toEqual({ kind: 'dial', callId: 'id-1', direction: 'outbound', peer: '+15550100', headers: { 'X-Correlation-Id': 'C-42' }, data: { correlationId: 42 } })
    const [target, options] = origCall.mock.calls[0]
    expect(target).toBe('sip:+15550100@127.0.0.1')
    expect(options.extraHeaders).toEqual(['X-Agent: 1001', 'X-Correlation-Id: C-42'])
    expect(options.mediaConstraints).toEqual({ audio: true, video: false })
    expect(h.state.status).toBe('talking')
    expect(h.state.current).toBe(call)

    h.ua().calls[0].session.emit('accepted', {})
    expect(h.state.current.answeredAt).toBe(NOW)
    expect(names(h.events)).toEqual(['answered'])
  })

  it('a SIP URI is dialed as is', async () => {
    const h = harness()
    await h.registered()
    await h.engine.dial('sip:echo@pbx.example.com')
    expect(h.ua().calls[0].target).toBe('sip:echo@pbx.example.com')
  })

  it('a custom normalizer decides what can be dialed', async () => {
    // A local rule: "0" + 4 digits becomes a number in the 555-01xx range
    const h = harness({ normalizeNumber: (raw) => (/^0\d{4}$/.test(String(raw)) ? `+1555${String(raw).slice(1)}` : null) })
    await h.registered()
    await expect(h.engine.dial('1001')).rejects.toMatchObject({ code: 'number' })
    await h.engine.dial('00100')
    expect(h.ua().calls[0].target).toBe('sip:+15550100@127.0.0.1')
  })

  it('header injection is refused before anything is sent', async () => {
    const h = harness()
    await h.registered()
    await expect(h.engine.dial('1002', { headers: { 'X-Bad': 'a\r\nVia: evil' } })).rejects.toMatchObject({ code: 'header' })
    await expect(h.engine.dial('1002', { headers: { 'Bad Name': 'x' } })).rejects.toMatchObject({ code: 'header' })
    expect(h.ua().call).not.toHaveBeenCalled()
    expect(h.state.current).toBeNull()
    expect(kinds(h.reports)).toEqual(['register'])
  })

  it('busy — failed with outcome busy and a fail report with the outcome', async () => {
    const h = harness()
    await h.registered()
    await h.engine.dial('15550100')
    h.ua().calls[0].session.emit('failed', { originator: 'remote', cause: 'Busy' })
    expect(h.state).toMatchObject({ status: 'ready', current: null })
    expect(h.events.at(-1)).toMatchObject(['failed', { outcome: 'busy', cause: 'Busy', peer: '15550100' }])
    expect(h.reports.at(-1)).toMatchObject({ kind: 'fail', outcome: 'busy', error: 'Busy', callId: 'id-1' })
  })

  it('connection error — failed with outcome error', async () => {
    const h = harness()
    await h.registered()
    await h.engine.dial('15550100')
    h.ua().calls[0].session.emit('failed', { originator: 'system', cause: 'Connection Error' })
    expect(h.events.at(-1)).toMatchObject(['failed', { outcome: 'error' }])
    expect(h.reports.at(-1)).toMatchObject({ kind: 'fail', outcome: 'error', error: 'Connection Error' })
  })

  it('hanging up before the answer — failed with outcome canceled', async () => {
    const h = harness()
    await h.registered()
    await h.engine.dial('1002')
    const { session } = h.ua().calls[0]
    session.terminate.mockImplementation(() => session.emit('failed', { originator: 'local', cause: 'Canceled' }))
    await h.engine.hangup()
    expect(h.events.at(-1)).toMatchObject(['failed', { outcome: 'canceled' }])
  })

  it('the INVITE did not go out (JsSIP exception) — dial() rejects with a message, fail report; the line is free', async () => {
    const h = harness()
    await h.registered()
    h.ua().call = vi.fn(() => {
      throw new TypeError('WebRTC not supported')
    })
    await expect(h.engine.dial('15550100')).rejects.toMatchObject({ code: 'dial', message: 'The call failed' })
    expect(h.state).toMatchObject({ status: 'ready', current: null })
    expect(names(h.events)).toEqual([])
    expect(h.reports.at(-1)).toMatchObject({ kind: 'fail', error: 'WebRTC not supported' })
  })

  it('answer failed: CANCEL before the answer — "already ended", microphone denied — "no access"', async () => {
    const h = harness()
    await h.registered()
    let session = h.ring()
    let answering = h.engine.answer()
    session.emit('failed', { originator: 'remote', cause: 'Canceled' })
    await expect(answering).rejects.toMatchObject({ code: 'ended', message: 'The call has already ended' })
    session = h.ring()
    answering = h.engine.answer()
    session.emit('failed', { originator: 'local', cause: 'User Denied Media Access' })
    await expect(answering).rejects.toMatchObject({ code: 'mic', message: 'No access to the microphone' })
  })

  it('not connected, invalid number, call in progress — refused with a reason', async () => {
    const h = harness()
    await h.engine.start(CONFIG)
    await expect(h.engine.dial('15550100')).rejects.toMatchObject({ code: 'connecting' })
    h.ua().emit('registered', {})
    await expect(h.engine.dial('abc')).rejects.toMatchObject({ code: 'number' })
    await h.engine.dial('1002')
    expect(h.ua().calls[0].target).toBe('sip:1002@127.0.0.1')
    await expect(h.engine.dial('15550100')).rejects.toMatchObject({ code: 'busy' })
  })
})

describe('sip engine: in call', () => {
  it('hold — re-INVITE; held state and hold/unhold reports', async () => {
    const { engine, session, state, reports } = await conversation()
    await engine.hold()
    expect(session.hold).toHaveBeenCalledWith({ useUpdate: false })
    expect(state).toMatchObject({ status: 'held', current: { held: true } })
    await engine.unhold()
    expect(state).toMatchObject({ status: 'talking', current: { held: false } })
    expect(kinds(reports).slice(-2)).toEqual(['hold', 'unhold'])
    // Hold from the other side is not our hold
    session.emit('hold', { originator: 'remote' })
    expect(state.status).toBe('talking')
  })

  it('hold unavailable (another re-INVITE in progress) — refused', async () => {
    const { engine, session } = await conversation()
    session.hold.mockReturnValue(false)
    await expect(engine.hold()).rejects.toBeInstanceOf(PhoneError)
  })

  it('mute/unmute → current.muted', async () => {
    const { engine, state } = await conversation()
    await engine.mute()
    expect(state.current.muted).toBe(true)
    await engine.unmute()
    expect(state.current.muted).toBe(false)
  })

  it('DTMF — RFC 2833 by default (PBX dtmf_mode=rfc4733), SIP INFO on request; not a key — refused', async () => {
    const { engine, session } = await conversation()
    await engine.dtmf('5')
    expect(session.sendDTMF).toHaveBeenCalledWith('5', { transportType: 'RFC2833', duration: 160 })
    await expect(engine.dtmf('x')).rejects.toMatchObject({ code: 'dtmf', message: 'No such key: x' })

    const info = harness()
    await info.registered({ ...CONFIG, dtmfTransport: 'info' })
    const call = info.ring()
    info.engine.answer()
    call.emit('accepted', {})
    await info.engine.dtmf('#')
    expect(call.sendDTMF).toHaveBeenCalledWith('#', { transportType: 'INFO', duration: 160 })
  })

  it('switching the microphone during a call failed — rejected with a reason: the call goes on with the previous microphone', async () => {
    const getUserMedia = vi.fn(async () => Promise.reject(Object.assign(new Error('Could not start audio source'), { name: 'NotReadableError' })))
    const h = harness({ getUserMedia })
    const { engine, session, state } = await conversation(h)
    session.connection = { getSenders: () => [{ track: { kind: 'audio' }, replaceTrack: vi.fn() }] }
    await expect(engine.applyDevices()).rejects.toMatchObject({ code: 'mic', message: 'The microphone is busy — the call continues on the previous microphone' })
    expect(state.status).toBe('talking')
  })

  it('turning off during a call: hangup and unregister reports, UA stopped, ended', async () => {
    const { engine, ua, state, reports, events } = await conversation()
    await engine.stop()
    expect(ua().stop).toHaveBeenCalled()
    expect(state).toMatchObject({ status: 'off', current: null, incoming: null, error: null })
    expect(kinds(reports).slice(-2)).toEqual(['hangup', 'unregister'])
    expect(events.at(-1)).toMatchObject(['ended', { reason: 'hangup' }])
  })
})

describe('sip engine: blind transfer', () => {
  it('waits for the final NOTIFY, then ends exactly this call as transferred', async () => {
    const { engine, session, state, reports, events } = await conversation()
    session.terminate.mockImplementation(() => session.emit('ended', { originator: 'local' }))
    const result = engine.blindTransfer(' 1002 ')
    expect(session.refer).toHaveBeenCalledWith('sip:1002@127.0.0.1', expect.any(Object))
    const { eventHandlers } = session.refer.mock.calls[0][1]
    eventHandlers.requestSucceeded?.({ response: { status_code: 202 } })
    await expect(engine.blindTransfer('1003')).rejects.toMatchObject({ code: 'state' })
    expect(state.status).toBe('talking')
    expect(session.terminate).not.toHaveBeenCalled()
    eventHandlers.accepted({ status_line: { status_code: 200 } })
    await result
    expect(state.status).toBe('ready')
    expect(events.at(-1)).toMatchObject(['ended', { reason: 'transferred' }])
    expect(kinds(reports)).toEqual(['register', 'invite', 'answer', 'hangup'])
  })

  it('NOTIFY 180 (the target is ringing) completes a blind transfer; 100 Trying does not', async () => {
    const { engine, session, state, events } = await conversation()
    session.terminate.mockImplementation(() => session.emit('ended', { originator: 'local' }))
    const result = engine.blindTransfer('1002')
    const { eventHandlers } = session.refer.mock.calls[0][1]
    eventHandlers.progress({ status_line: { status_code: 100 } })
    await Promise.resolve()
    expect(session.terminate).not.toHaveBeenCalled()
    eventHandlers.progress({ status_line: { status_code: 180 } })
    await result
    expect(state.status).toBe('ready')
    expect(events.at(-1)).toMatchObject(['ended', { reason: 'transferred' }])
  })

  it('an attended transfer is not completed by a ringing NOTIFY', async () => {
    const h = await conversation()
    await h.engine.attendedTransfer('1002')
    const leg = h.ua().calls.at(-1).session
    leg.emit('accepted', {})
    const done = h.engine.completeTransfer()
    h.session.refer.mock.calls[0][1].eventHandlers.progress({ status_line: { status_code: 180 } })
    await Promise.resolve()
    expect(h.session.terminate).not.toHaveBeenCalled()
    h.session.refer.mock.calls[0][1].eventHandlers.failed({})
    await expect(done).rejects.toMatchObject({ code: 'transfer' })
  })

  it.each(['requestFailed', 'failed'])('%s keeps the call up for another attempt', async (event) => {
    const { engine, session, state } = await conversation()
    const result = engine.blindTransfer('1002')
    session.refer.mock.calls[0][1].eventHandlers[event]({})
    await expect(result).rejects.toMatchObject({ code: 'transfer' })
    expect(session.terminate).not.toHaveBeenCalled()
    expect(state.status).toBe('talking')
    session.refer.mockReturnValueOnce(false)
    await expect(engine.blindTransfer('1003')).rejects.toMatchObject({ code: 'transfer' })
    expect(session.refer).toHaveBeenCalledTimes(2)
  })

  it('refuses external numbers, SIP URIs and feature codes before REFER', async () => {
    const { engine, session } = await conversation()
    for (const target of ['+15550100', '0015550100123', 'sip:1002@pbx', '1002@pbx', '*43', '']) {
      await expect(engine.blindTransfer(target)).rejects.toMatchObject({ code: 'number' })
    }
    expect(session.refer).not.toHaveBeenCalled()
  })

  it('outgoing calls can be transferred after the answer; a long extension is checked with isTransferTarget', async () => {
    const h = harness({ isTransferTarget: (number) => number === '1234567' })
    await h.registered()
    await h.engine.dial('1003')
    const { session } = h.ua().calls[0]
    await expect(h.engine.blindTransfer('1002')).rejects.toMatchObject({ code: 'state' })
    session.emit('accepted', {})
    await expect(h.engine.blindTransfer('1234568')).rejects.toMatchObject({ code: 'number' })
    const result = h.engine.blindTransfer('1234567')
    expect(session.refer.mock.calls[0][0]).toBe('sip:1234567@127.0.0.1')
    session.refer.mock.calls[0][1].eventHandlers.accepted({})
    await result
    expect(session.terminate).toHaveBeenCalledOnce()
  })

  it('a late NOTIFY after BYE cannot end the next call', async () => {
    const { engine, session, ring, state } = await conversation()
    const result = engine.blindTransfer('1002')
    session.emit('ended', { originator: 'remote' })
    const next = ring()
    session.refer.mock.calls[0][1].eventHandlers.accepted({})
    await expect(result).rejects.toMatchObject({ code: 'ended' })
    expect(state.status).toBe('ringing')
    expect(next.terminate).not.toHaveBeenCalled()
  })
})

describe('sip engine: attended transfer', () => {
  async function consulting() {
    const h = await conversation()
    const consultation = await h.engine.attendedTransfer('1002')
    const leg = h.ua().calls.at(-1).session
    return { ...h, consultation, leg }
  }

  it('puts the caller on hold and calls the target as a consultation leg', async () => {
    const { engine, session, state, ua, reports, consultation, leg } = await consulting()
    expect(session.hold).toHaveBeenCalledWith({ useUpdate: false })
    expect(ua().calls.at(-1).target).toBe('sip:1002@127.0.0.1')
    expect(consultation).toMatchObject({ direction: 'out', peer: '1002', consultation: true, answeredAt: null })
    expect(state).toMatchObject({ status: 'held', current: { held: true }, consultation })
    expect(reports.at(-1)).toMatchObject({ kind: 'dial', consultation: true, peer: '1002' })
    leg.emit('accepted', {})
    expect(state.consultation.answeredAt).toBe(NOW)
    // While consulting: hold is about the caller, mute and DTMF go to the consultation leg
    await expect(engine.hold()).rejects.toMatchObject({ code: 'state' })
    await engine.mute()
    expect(leg.mute).toHaveBeenCalled()
    expect(state.consultation.muted).toBe(true)
    await engine.dtmf('1')
    expect(leg.sendDTMF).toHaveBeenCalled()
  })

  it('completeTransfer sends REFER with Replaces and ends both legs as transferred', async () => {
    const { engine, session, leg, state, events } = await consulting()
    leg.emit('accepted', {})
    session.terminate.mockImplementation(() => session.emit('ended', { originator: 'local' }))
    leg.terminate.mockImplementation(() => leg.emit('ended', { originator: 'local' }))
    const done = engine.completeTransfer()
    const [target, options] = session.refer.mock.calls[0]
    expect(target).toBe('sip:1002@127.0.0.1')
    expect(options.replaces).toBe(leg)
    options.eventHandlers.accepted({})
    await done
    expect(state).toMatchObject({ status: 'ready', current: null, consultation: null })
    const ended = events.filter(([event]) => event === 'ended').map(([, call]) => [call.consultation, call.reason])
    expect(ended).toEqual([
      [true, 'transferred'],
      [false, 'transferred'],
    ])
  })

  it('cannot complete before the consultation is answered; without a consultation — refused', async () => {
    const { engine } = await consulting()
    await expect(engine.completeTransfer()).rejects.toMatchObject({ code: 'state', message: 'The consultation call has not been answered yet' })
    const other = await conversation()
    await expect(other.engine.completeTransfer()).rejects.toMatchObject({ code: 'state' })
    await expect(other.engine.cancelTransfer()).rejects.toMatchObject({ code: 'state' })
  })

  it('cancelTransfer hangs up the consultation and resumes the caller', async () => {
    const { engine, session, leg, state } = await consulting()
    leg.emit('accepted', {})
    leg.terminate.mockImplementation(() => leg.emit('ended', { originator: 'local' }))
    await engine.cancelTransfer()
    expect(leg.terminate).toHaveBeenCalled()
    expect(session.unhold).toHaveBeenCalledWith({ useUpdate: false })
    expect(state).toMatchObject({ status: 'talking', consultation: null, current: { held: false } })
  })

  it('hangup during a consultation ends the consultation leg; the caller stays on hold', async () => {
    const { engine, session, leg, state } = await consulting()
    leg.emit('accepted', {})
    leg.terminate.mockImplementation(() => leg.emit('ended', { originator: 'local' }))
    await engine.hangup()
    expect(leg.terminate).toHaveBeenCalled()
    expect(session.terminate).not.toHaveBeenCalled()
    expect(state).toMatchObject({ status: 'held', consultation: null })
  })

  it('the consultation party does not answer — failed event, the caller is still on hold', async () => {
    const { leg, state, events } = await consulting()
    leg.emit('failed', { originator: 'remote', cause: 'Busy' })
    expect(events.at(-1)).toMatchObject(['failed', { consultation: true, outcome: 'busy' }])
    expect(state).toMatchObject({ status: 'held', consultation: null, current: { held: true } })
  })

  it('the caller hangs up during the consultation — the consultation becomes the call', async () => {
    const { session, leg, state, events } = await consulting()
    leg.emit('accepted', {})
    session.emit('ended', { originator: 'remote' })
    expect(events.at(-1)).toMatchObject(['ended', { consultation: false, reason: 'remote', peer: '15550100' }])
    expect(state).toMatchObject({ status: 'talking', consultation: null, current: { peer: '1002', consultation: false } })
  })

  it('incoming calls during a consultation get 486', async () => {
    const { ring } = await consulting()
    const third = ring(fakeRequest({ user: '1003' }))
    expect(third.terminate).toHaveBeenCalledWith({ status_code: 486, reason_phrase: 'Busy Here' })
  })

  it('a second consultation or a blind transfer during one is refused', async () => {
    const { engine } = await consulting()
    await expect(engine.attendedTransfer('1003')).rejects.toMatchObject({ code: 'state' })
    await expect(engine.blindTransfer('1003')).rejects.toMatchObject({ code: 'state' })
  })

  it('turning off during a consultation ends both legs', async () => {
    const { engine, events, state } = await consulting()
    await engine.stop()
    expect(events.filter(([event]) => event === 'ended')).toHaveLength(2)
    expect(state).toMatchObject({ status: 'off', current: null, consultation: null })
  })
})

describe('sip engine: microphone', () => {
  it('failure on answer: the reason comes from getusermediafailed (busy); the next connected call clears the banner', async () => {
    const h = harness()
    await h.registered()
    let session = h.ring()
    const answering = h.engine.answer()
    // JsSIP: first 'failed' (USER_DENIED_MEDIA_ACCESS for any getUserMedia failure), then getusermediafailed
    session.emit('failed', { originator: 'local', cause: 'User Denied Media Access' })
    session.emit('getusermediafailed', Object.assign(new Error('Could not start audio source'), { name: 'NotReadableError' }))
    await expect(answering).rejects.toMatchObject({ code: 'mic', message: 'The microphone is busy' })
    expect(h.state).toMatchObject({ status: 'ready', error: { code: 'mic', reason: 'micBusy' } })

    session = h.ring()
    h.engine.answer()
    session.emit('accepted', {})
    expect(h.state).toMatchObject({ status: 'talking', error: null })
  })

  it('checkMic: works — banner cleared, tracks stopped; fails — reason in the banner and the rejection', async () => {
    const tracks = [{ stop: vi.fn() }]
    const getUserMedia = vi.fn(async () => ({ getTracks: () => tracks }))
    const h = harness({ getUserMedia })
    await h.registered()
    h.state.error = { code: 'mic', reason: 'mic', message: 'No access to the microphone' }
    await h.engine.checkMic()
    expect(getUserMedia).toHaveBeenCalledWith({ audio: true, video: false })
    expect(tracks[0].stop).toHaveBeenCalled()
    expect(h.state.error).toBeNull()

    getUserMedia.mockRejectedValueOnce(Object.assign(new Error('Requested device not found'), { name: 'NotFoundError' }))
    await expect(h.engine.checkMic()).rejects.toMatchObject({ code: 'mic', message: 'No microphone found' })
    expect(h.state.error).toMatchObject({ code: 'mic', reason: 'micMissing' })
  })
})

describe('sip engine: levels, microphone switch, call quality', () => {
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

  /** An answered incoming call with a connection: JsSIP's microphone track on the sender, the track event by hand. */
  async function connected(h, { getStats } = {}) {
    await h.registered()
    const session = h.ring()
    const raw = fakeTrack('audio', 'jssip-mic')
    const sender = fakeSender(raw)
    const listeners = {}
    session.connection = { getSenders: () => [sender], ...(getStats ? { getStats } : {}) }
    session.emit('peerconnection', { peerconnection: { addEventListener: (type, fn) => (listeners[type] = fn) } })
    const answering = h.engine.answer()
    session.emit('accepted', {})
    await answering
    const remote = { id: 'remote-1' }
    listeners.track({ streams: [remote] })
    await tick()
    return { session, raw, sender, remote }
  }

  it('by default (100% / 100%) — the plain path: <audio>, the JsSIP track, no WebAudio', async () => {
    const context = fakeAudioContextFactory()
    const h = harness({ audioContext: context })
    const { raw, sender, remote } = await connected(h)
    expect(h.audio.srcObject).toBe(remote)
    expect(h.elements).toHaveLength(1)
    expect(sender.track).toBe(raw)
    expect(sender.replaceTrack).not.toHaveBeenCalled()
    expect(context.contexts).toHaveLength(0)
  })

  it('speaker 150% — through WebAudio to the selected speaker; the slider during the call applies at once', async () => {
    const context = fakeAudioContextFactory()
    const levels = { speaker: 150, mic: 100 }
    const h = harness({ audioContext: context, levels, devices: { inputId: '', outputId: 'spk-1' } })
    const { remote } = await connected(h)
    const ctx = context.contexts[0]
    expect(ctx.createMediaStreamSource).toHaveBeenCalledWith(remote)
    expect(ctx.gains[0].gain.value).toBe(1.5)
    expect(h.audio.muted).toBe(true)
    expect(h.elements[1]).toMatchObject({ srcObject: ctx.destinations[0].stream, muted: false })
    expect(h.elements[1].setSinkId).toHaveBeenCalledWith('spk-1')

    levels.speaker = 70
    await h.engine.applyLevels()
    expect(h.audio).toMatchObject({ muted: false, volume: 0.7 })
    expect(h.elements[1].srcObject).toBeNull()
  })

  it('microphone 160% — the sender gets the boosted track; back to 100% — the JsSIP track again', async () => {
    const context = fakeAudioContextFactory()
    const levels = { speaker: 100, mic: 160 }
    const h = harness({ audioContext: context, levels })
    const { raw, sender } = await connected(h)
    const ctx = context.contexts[0]
    expect(sender.track).toBe(ctx.destinations[0].track)
    expect(ctx.gains[0].gain.value).toBe(1.6)

    levels.mic = 100
    await h.engine.applyLevels()
    expect(sender.track).toBe(raw)
  })

  it('the microphone returns to 100% while the speaker still waits for resume', async () => {
    const context = fakeAudioContextFactory()
    const h = harness({ audioContext: context, levels: { speaker: 100, mic: 150 } })
    const { sender, raw } = await connected(h)
    expect(sender.track).not.toBe(raw)
    const ctx = context.contexts[0]
    const gate = deferred()
    ctx.state = 'suspended'
    ctx.resume.mockReturnValue(gate.promise)
    h.levels.speaker = 150
    h.levels.mic = 100
    const pending = h.engine.applyLevels()
    await tick()
    expect(ctx.resume).toHaveBeenCalled()
    expect(sender.track).toBe(raw)
    ctx.setState('running')
    gate.resolve()
    await pending
  })

  it.each(['mute', 'local', 'remote'])('%s during replaceTrack disables the new track; the source is audible again afterwards', async (reason) => {
    const h = harness({ audioContext: fakeAudioContextFactory(), levels: { speaker: 100, mic: 100 } })
    const { session, sender, raw } = await connected(h)
    const gate = delayReplace(sender)
    h.levels.mic = 150
    const pending = h.engine.applyLevels()
    await tick()
    expect(sender.replaceTrack).toHaveBeenCalledTimes(1)
    if (reason === 'mute') session.mute({ audio: true })
    else session.emit('hold', { originator: reason })
    sender.track.enabled = false // what JsSIP does before the replacement completes
    gate.resolve()
    await pending
    expect(sender.track).not.toBe(raw)
    expect(sender.track.enabled).toBe(false)
    if (reason === 'mute') session.unmute({ audio: true })
    else session.emit('unhold', { originator: reason })
    sender.track.enabled = true
    expect(raw.enabled).toBe(true)
  })

  it('switching the microphone during a call keeps the sensitivity; the new track stops at the end of the call', async () => {
    const context = fakeAudioContextFactory()
    const headset = fakeTrack('audio', 'headset')
    const getUserMedia = vi.fn(async () => new FakeMediaStream([headset]))
    const h = harness({ audioContext: context, levels: { speaker: 100, mic: 120 }, getUserMedia })
    const { session, raw, sender } = await connected(h)
    await h.engine.applyDevices()
    const ctx = context.contexts[0]
    expect(ctx.createMediaStreamSource.mock.calls.at(-1)[0].getAudioTracks()).toEqual([headset])
    expect(sender.track).toBe(ctx.destinations.at(-1).track)
    expect(raw.stop).toHaveBeenCalled()
    session.emit('ended', { originator: 'remote' })
    expect(headset.stop).toHaveBeenCalled()
    expect(ctx.close).toHaveBeenCalled()
  })

  it('quality: getStats polling during the call; noticeable loss — console warning; at the end — summary; stats() — snapshot', async () => {
    const report = new Map([
      ['C1', { id: 'C1', type: 'codec', mimeType: 'audio/PCMA', clockRate: 8000 }],
      ['IN', { id: 'IN', type: 'inbound-rtp', kind: 'audio', codecId: 'C1', packetsReceived: 900, packetsLost: 100, jitter: 0.012 }],
      ['OUT', { id: 'OUT', type: 'outbound-rtp', kind: 'audio', codecId: 'C1', packetsSent: 1000 }],
    ])
    const getStats = vi.fn(async () => report)
    const h = harness({ audioContext: fakeAudioContextFactory() })
    const { session } = await connected(h, { getStats })
    const poll = h.timers.filter((t) => t.ms === STATS_MS)
    expect(poll).toHaveLength(1)
    await poll[0].fn()
    expect(h.log.warn).toHaveBeenCalledWith(expect.stringContaining('incoming loss 10%'), expect.objectContaining({ in: expect.objectContaining({ codec: 'PCMA/8000' }) }))
    expect(h.timers.filter((t) => t.ms === STATS_MS)).toHaveLength(2) // the next poll
    await expect(h.engine.stats()).resolves.toMatchObject({ in: { lossPercent: 10 }, out: { packets: 1000 } })

    session.emit('ended', { originator: 'remote' })
    expect(h.log.info).toHaveBeenCalledWith('[softphone] call quality summary', expect.objectContaining({ in: expect.any(Object) }))
    await expect(h.engine.stats()).resolves.toBeNull()
  })

  it('without a call or before the answer applyLevels and stats do nothing harmful', async () => {
    const h = harness()
    await h.registered()
    await expect(h.engine.applyLevels()).resolves.toBeUndefined()
    await expect(h.engine.stats()).resolves.toBeNull()
    h.ring()
    await expect(h.engine.stats()).resolves.toBeNull()
  })
})

describe('sip engine: races found in review', () => {
  it('turning off and on while JsSIP is still loading starts exactly one UA', async () => {
    const sip = fakeJsSIP()
    const gate = deferred()
    const state = {}
    const engine = createJsSipEngine(
      { set: (patch) => Object.assign(state, patch), emit: () => {}, get: () => state },
      { loadJsSIP: () => gate.promise, preferences: { devices: { inputId: '', outputId: '' }, levels: { speaker: 100, mic: 100 } } },
    )
    const first = engine.start(CONFIG)
    await engine.stop()
    const second = engine.start(CONFIG)
    gate.resolve(sip)
    await Promise.all([first, second])
    expect(sip.agents).toHaveLength(1)
  })

  it('password rejected during a call: the call goes on, no re-REGISTER on reconnect, the UA stops after the call', async () => {
    const { ua, session, state } = await conversation()
    const agent = ua()
    agent._dynConfiguration = { register: true }
    agent.emit('registrationFailed', { cause: 'Authentication Error', response: { status_code: 401 } })
    expect(state).toMatchObject({ status: 'talking', error: { code: 'auth' } })
    expect(agent._dynConfiguration.register).toBe(false)
    expect(agent.stop).not.toHaveBeenCalled()
    session.emit('ended', { originator: 'remote' })
    expect(agent.stop).toHaveBeenCalled()
    expect(state.status).toBe('error')
  })

  it('turning off while answering rejects the pending answer', async () => {
    const h = harness()
    await h.registered()
    h.ring()
    const answering = h.engine.answer()
    await h.engine.stop()
    await expect(answering).rejects.toMatchObject({ code: 'ended' })
  })

  it('cancelTransfer is refused while completeTransfer waits for the PBX', async () => {
    const h = await conversation()
    await h.engine.attendedTransfer('1002')
    h.ua().calls.at(-1).session.emit('accepted', {})
    const done = h.engine.completeTransfer()
    await expect(h.engine.cancelTransfer()).rejects.toMatchObject({ code: 'state' })
    h.session.refer.mock.calls[0][1].eventHandlers.failed({})
    await expect(done).rejects.toMatchObject({ code: 'transfer' })
  })

  it('cancelTransfer right after attendedTransfer retries unhold while the hold re-INVITE is in flight', async () => {
    const h = await conversation()
    await h.engine.attendedTransfer('1002')
    const leg = h.ua().calls.at(-1).session
    leg.terminate.mockImplementation(() => leg.emit('failed', { originator: 'local', cause: 'Canceled' }))
    h.session.unhold.mockReturnValueOnce(false)
    await h.engine.cancelTransfer()
    expect(h.state.current.held).toBe(true)
    h.timers.at(-1).fn()
    expect(h.session.unhold).toHaveBeenCalledTimes(2)
    expect(h.state).toMatchObject({ status: 'talking', current: { held: false } })
  })

  it('a new speaker does not re-open the microphone', async () => {
    const getUserMedia = vi.fn(async () => new FakeMediaStream([fakeTrack()]))
    const h = harness({ getUserMedia })
    const { engine, session } = await conversation(h)
    session.connection = { getSenders: () => [fakeSender()] }
    await engine.applyDevices({ input: false })
    expect(getUserMedia).not.toHaveBeenCalled()
    await engine.applyDevices({ output: false })
    expect(getUserMedia).toHaveBeenCalledTimes(1)
  })
})

describe('sipDomain', () => {
  it('dial domain comes from the softphone SIP URI', () => {
    expect(sipDomain('sip:1001@127.0.0.1')).toBe('127.0.0.1')
    expect(sipDomain('sip:1001@pbx.example.com:5060;transport=ws')).toBe('pbx.example.com:5060')
    expect(sipDomain('')).toBe('')
  })
})
