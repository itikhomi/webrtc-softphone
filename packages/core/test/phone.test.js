import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPhone } from '../src/phone.js'
import { createPreferences } from '../src/preferences.js'
import { PhoneError } from '../src/errors.js'
import { createLockManager, memoryStorage } from './fakes.js'

const SIP = { mode: 'sip', wsUri: 'ws://127.0.0.1:8088/ws', sipUri: 'sip:1001@127.0.0.1', password: 'test-password' }
const SIM = { mode: 'sim' }
const settle = async () => {
  for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}

let seq = 0
const phones = []
afterEach(async () => {
  await Promise.all(phones.splice(0).map((phone) => phone.destroy().catch(() => {})))
})

/** A fake engine per mode: start → ready, stop → off; commands are spies. */
function fakeEngines() {
  const created = { sip: [], sim: [] }
  const factory = (mode) => (ctx) => {
    const engine = {
      ctx,
      start: vi.fn(async () => ctx.set({ status: 'ready', error: null })),
      stop: vi.fn(async () => ctx.set({ status: 'off', incoming: null, current: null })),
      answer: vi.fn(async () => {}),
      hangup: vi.fn(async () => {}),
      hold: vi.fn(async () => {}),
      dial: vi.fn(async (target, options) => ({ id: 'c-1', peer: target, options })),
      dtmf: vi.fn(async () => {}),
      blindTransfer: vi.fn(async () => {}),
      attendedTransfer: vi.fn(async () => ({ id: 'c-2' })),
      applyDevices: vi.fn(async () => {}),
      applyLevels: vi.fn(async () => {}),
      stats: vi.fn(async () => ({ in: null, out: null, path: null })),
      checkMic: vi.fn(async () => {}),
      simulator: mode === 'sim' ? { ring: vi.fn() } : undefined,
    }
    created[mode].push(engine)
    return engine
  }
  return { engines: { sip: factory('sip'), sim: factory('sim') }, created }
}

function alertingStub() {
  return { prime: vi.fn(), ring: vi.fn(), notify: vi.fn(), close: vi.fn(), setOutput: vi.fn(), setText: vi.fn() }
}

function activeFlag() {
  let value = false
  return { set: vi.fn((next) => (value = Boolean(next))), get: () => value }
}

function phoneFor({ config = SIM, locks = createLockManager(), lockName = `test-${++seq}`, mic = null, ...rest } = {}) {
  const { engines, created } = fakeEngines()
  const alerting = alertingStub()
  const flag = activeFlag()
  const getUserMedia = vi.fn(async () => {
    if (mic) throw Object.assign(new Error(mic), { name: mic })
    return { getTracks: () => [track] }
  })
  const track = { stop: vi.fn() }
  const preferences = createPreferences({ storage: memoryStorage() })
  const phone = createPhone({
    config,
    engines,
    alerting,
    preferences,
    lockName,
    guardUnload: false,
    deps: { locks, getUserMedia, activeFlag: flag },
    log: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
    ...rest,
  })
  phones.push(phone)
  return { phone, created, alerting, flag, getUserMedia, track, preferences, locks, lockName }
}

describe('register', () => {
  it('sim mode: config → simulator engine; no microphone needed', async () => {
    const h = phoneFor()
    await h.phone.register()
    expect(h.getUserMedia).not.toHaveBeenCalled()
    expect(h.created.sim).toHaveLength(1)
    expect(h.created.sim[0].start).toHaveBeenCalledWith(SIM)
    expect(h.phone.getState()).toMatchObject({ status: 'ready', mode: 'sim', canDial: true, inCall: false })
    expect(h.flag.get()).toBe(true)
  })

  it('sip mode: microphone permission within the gesture (tracks stopped right away), audio primed, sip engine', async () => {
    const h = phoneFor({ config: async () => SIP })
    await h.phone.register()
    expect(h.getUserMedia).toHaveBeenCalledWith({ audio: true, video: false })
    expect(h.track.stop).toHaveBeenCalled()
    expect(h.alerting.prime).toHaveBeenCalled()
    expect(h.created.sip[0].start).toHaveBeenCalledWith(SIP)
    expect(h.phone.getState().mode).toBe('sip')
  })

  it('requestMicrophone: false skips the permission prompt', async () => {
    const h = phoneFor({ config: SIP, requestMicrophone: false })
    await h.phone.register()
    expect(h.getUserMedia).not.toHaveBeenCalled()
    expect(h.phone.getState().status).toBe('ready')
  })

  it.each([null, { enabled: false }])('config %j — disabled; does not restart after a reload', async (config) => {
    const h = phoneFor({ config })
    await h.phone.register()
    expect(h.phone.getState()).toMatchObject({ status: 'off', error: { code: 'off', reason: 'disabled' } })
    expect(h.flag.get()).toBe(false)
  })

  it('config failed — error with reason config; retry works', async () => {
    let fail = true
    const h = phoneFor({
      config: async () => {
        if (fail) throw new Error('503')
        return SIM
      },
    })
    await h.phone.register()
    expect(h.phone.getState()).toMatchObject({ status: 'error', error: { code: 'network', reason: 'config' } })
    fail = false
    await h.phone.register()
    expect(h.phone.getState().status).toBe('ready')
  })

  it.each([
    ['NotAllowedError', 'mic'],
    ['NotFoundError', 'micMissing'],
    ['NotReadableError', 'micBusy'],
  ])('microphone %s → %s; the lock is released', async (name, reason) => {
    const h = phoneFor({ config: SIP, mic: name })
    await h.phone.register()
    expect(h.phone.getState()).toMatchObject({ status: 'error', error: { code: 'mic', reason } })
    expect(h.created.sip).toHaveLength(0)
    await settle()
    expect(h.locks.held(h.lockName)).toBe(false)
  })

  it('password rejected — "on" is forgotten: a reload will not register again (fail2ban)', async () => {
    const h = phoneFor()
    await h.phone.register()
    expect(h.flag.get()).toBe(true)
    h.created.sim[0].ctx.set({ status: 'error', error: { code: 'auth', message: 'x' } })
    expect(h.flag.get()).toBe(false)
  })

  it('double click — one start; a registered phone is not started again', async () => {
    const h = phoneFor()
    const first = h.phone.register()
    expect(h.phone.register()).toBe(first)
    await first
    await h.phone.register()
    expect(h.created.sim[0].start).toHaveBeenCalledTimes(1)
  })

  it('unregister during register: a late config starts nothing, the lock is free', async () => {
    let resolve
    const h = phoneFor({ config: () => new Promise((ok) => (resolve = ok)) })
    const starting = h.phone.register()
    await h.phone.unregister()
    resolve(SIM)
    await starting
    expect(h.created.sim).toHaveLength(0)
    expect(h.phone.getState().status).toBe('off')
    await settle()
    expect(h.locks.held(h.lockName)).toBe(false)
  })

  it('unregister: engine stopped, lock released, "on" forgotten; keepActive keeps it', async () => {
    const h = phoneFor()
    await h.phone.register()
    await h.phone.unregister({ silent: true })
    expect(h.created.sim[0].stop).toHaveBeenCalledWith({ silent: true })
    expect(h.phone.getState()).toMatchObject({ status: 'off', mode: 'off' })
    await settle()
    expect(h.locks.held(h.lockName)).toBe(false)
    expect(h.flag.get()).toBe(false)
    await h.phone.register()
    await h.phone.unregister({ keepActive: true })
    expect(h.flag.get()).toBe(true)
    expect(h.phone.wasActive()).toBe(true)
  })

  it('an unknown engine mode is a config error', async () => {
    const h = phoneFor({ config: SIM, engines: { sim: undefined } })
    await h.phone.register()
    expect(h.phone.getState()).toMatchObject({ status: 'error', error: { reason: 'config' } })
  })
})

describe('review regressions', () => {
  it('a password rejected during a call also forgets "on" (no retry after a reload)', async () => {
    const h = phoneFor()
    await h.phone.register()
    const { ctx } = h.created.sim[0]
    ctx.set({ status: 'talking', current: { id: 'c-1' } })
    ctx.set({ error: { code: 'auth', message: 'x' } })
    expect(h.phone.getState().status).toBe('talking')
    expect(h.flag.get()).toBe(false)
  })

  it('unregister({ silent: true }) reports nothing on behalf of the previous user', async () => {
    const onActivity = vi.fn()
    const h = phoneFor({ onActivity })
    await h.phone.register()
    const engine = h.created.sim[0]
    engine.stop.mockImplementation(async () => {
      engine.ctx.report('hangup', { callId: 'c-1' })
      engine.ctx.report('unregister', {})
      engine.ctx.set({ status: 'off' })
    })
    await h.phone.unregister({ silent: true })
    expect(onActivity).not.toHaveBeenCalled()
    await h.phone.register()
    engine.ctx.report('register', {})
    expect(onActivity).toHaveBeenCalledWith('register', {})
  })

  it('choosing a speaker applies only the output, choosing a microphone only the input', async () => {
    const h = phoneFor()
    await h.phone.register()
    await h.phone.setOutputDevice('spk')
    expect(h.created.sim[0].applyDevices).toHaveBeenLastCalledWith({ input: false })
    await h.phone.setInputDevice('mic')
    expect(h.created.sim[0].applyDevices).toHaveBeenLastCalledWith({ output: false })
  })
})

describe('one tab', () => {
  it('a second tab shows otherTab and waits; when the first turns off, the second starts by itself', async () => {
    const locks = createLockManager()
    const first = phoneFor({ locks, lockName: 'shared-1' })
    const second = phoneFor({ locks, lockName: 'shared-1' })
    await first.phone.register()
    await second.phone.register()
    expect(second.phone.getState().status).toBe('otherTab')
    expect(second.created.sim).toHaveLength(0)
    await first.phone.unregister()
    await settle()
    expect(second.phone.getState().status).toBe('ready')
  })

  it('takeover: the owner without a call hands over and queues for the softphone itself', async () => {
    const locks = createLockManager()
    const first = phoneFor({ locks, lockName: 'shared-2' })
    const second = phoneFor({ locks, lockName: 'shared-2' })
    await first.phone.register()
    await second.phone.register()
    await expect(second.phone.takeover()).resolves.toBe(true)
    await settle()
    expect(first.phone.getState().status).toBe('otherTab')
    expect(second.phone.getState().status).toBe('ready')
    await expect(first.phone.takeover()).resolves.toBe(true)
  })

  it('takeover while the owner has a call — refused, the softphone stays there; the waiting tab knows about the call', async () => {
    const locks = createLockManager()
    const first = phoneFor({ locks, lockName: 'shared-3' })
    const second = phoneFor({ locks, lockName: 'shared-3' })
    await first.phone.register()
    await second.phone.register()
    first.created.sim[0].ctx.set({ status: 'talking', current: { id: 'c-1' } })
    await settle()
    expect(second.phone.getState().otherTabInCall).toBe(true)
    const refused = vi.fn()
    second.phone.on('takeoverRefused', refused)
    await second.phone.takeover()
    await settle()
    expect(refused).toHaveBeenCalled()
    expect(first.phone.getState().status).toBe('talking')
    expect(second.phone.getState().status).toBe('otherTab')
  })

  it('singleTab: false — no lock at all', async () => {
    const locks = createLockManager()
    const a = phoneFor({ locks, lockName: 'shared-4', singleTab: false })
    const b = phoneFor({ locks, lockName: 'shared-4', singleTab: false })
    await a.phone.register()
    await b.phone.register()
    expect(a.phone.getState().status).toBe('ready')
    expect(b.phone.getState().status).toBe('ready')
    expect(locks.held('shared-4')).toBe(false)
  })
})

describe('commands, events, preferences', () => {
  it('commands while off are refused with code off; call() without a number — code number', async () => {
    const h = phoneFor()
    await expect(h.phone.answer()).rejects.toMatchObject({ code: 'off' })
    await expect(h.phone.call('')).rejects.toMatchObject({ code: 'number' })
    await expect(h.phone.call('1002')).rejects.toBeInstanceOf(PhoneError)
  })

  it('commands go to the engine of the current mode', async () => {
    const h = phoneFor()
    await h.phone.register()
    const engine = h.created.sim[0]
    await expect(h.phone.call('1002', { headers: { 'X-A': '1' } })).resolves.toMatchObject({ peer: '1002' })
    expect(engine.dial).toHaveBeenCalledWith('1002', { headers: { 'X-A': '1' } })
    await h.phone.sendDtmf(5)
    expect(engine.dtmf).toHaveBeenCalledWith('5')
    await h.phone.blindTransfer('1003')
    expect(engine.blindTransfer).toHaveBeenCalledWith('1003')
    await h.phone.attendedTransfer('1004')
    expect(engine.attendedTransfer).toHaveBeenCalledWith('1004')
    await h.phone.hold()
    expect(engine.hold).toHaveBeenCalled()
    await expect(h.phone.unmute()).rejects.toMatchObject({ code: 'off' }) // the fake engine has no unmute
    await expect(h.phone.getStats()).resolves.toMatchObject({ in: null })
    await h.phone.checkMicrophone()
    expect(engine.checkMic).toHaveBeenCalled()
  })

  it('devices and levels are saved and applied during a call; the ring tone follows the speaker', async () => {
    const h = phoneFor()
    await h.phone.register()
    const engine = h.created.sim[0]
    await h.phone.setInputDevice('mic-2')
    await h.phone.setOutputDevice('spk-3')
    await h.phone.setLevels({ speaker: 151, mic: 10 })
    expect(h.preferences.snapshot()).toMatchObject({ devices: { inputId: 'mic-2', outputId: 'spk-3' }, levels: { speaker: 150, mic: 25 } })
    expect(engine.applyDevices).toHaveBeenCalledTimes(2)
    expect(engine.applyLevels).toHaveBeenCalledTimes(1)
    expect(h.alerting.setOutput).toHaveBeenCalledWith('spk-3')
  })

  it('events: status and change; ringing starts the ring tone and the notification, leaving it stops them', async () => {
    const h = phoneFor()
    const statuses = []
    const changes = vi.fn()
    h.phone.on('status', ({ status }) => statuses.push(status))
    const off = h.phone.subscribe(changes)
    await h.phone.register()
    const { ctx } = h.created.sim[0]
    ctx.set({ status: 'ringing', incoming: { id: 'c-1' } })
    expect(h.alerting.ring).toHaveBeenLastCalledWith(true)
    expect(h.alerting.notify).toHaveBeenCalled()
    expect(h.phone.getState()).toMatchObject({ inCall: true, canDial: false })
    ctx.set({ status: 'talking', incoming: null, current: { id: 'c-1' } })
    expect(h.alerting.ring).toHaveBeenLastCalledWith(false)
    expect(h.alerting.close).toHaveBeenCalled()
    expect(statuses).toEqual(['starting', 'ready', 'ringing', 'talking'])
    expect(changes).toHaveBeenCalled()
    off()
    const count = changes.mock.calls.length
    ctx.set({ status: 'ready', current: null })
    expect(changes).toHaveBeenCalledTimes(count)
  })

  it('onActivity receives engine reports; a throwing handler is logged, not rethrown', async () => {
    const onActivity = vi.fn(() => {
      throw new Error('backend down')
    })
    const h = phoneFor({ onActivity })
    await h.phone.register()
    expect(() => h.created.sim[0].ctx.report('register', {})).not.toThrow()
    expect(onActivity).toHaveBeenCalledWith('register', {})
  })

  it('autoAnswer: answers the incoming call when the application says so', async () => {
    const h = phoneFor({ autoAnswer: (call) => call.headers?.['X-Auto-Answer'] === 'yes' })
    await h.phone.register()
    const { ctx } = h.created.sim[0]
    ctx.emit('incoming', { id: 'c-1', headers: {} })
    expect(h.created.sim[0].answer).not.toHaveBeenCalled()
    ctx.emit('incoming', { id: 'c-2', headers: { 'X-Auto-Answer': 'yes' } })
    expect(h.created.sim[0].answer).toHaveBeenCalledTimes(1)
  })

  it('simulator is available in sim mode only', async () => {
    const sim = phoneFor()
    expect(sim.phone.simulator).toBeNull()
    await sim.phone.register()
    expect(sim.phone.simulator).toBe(sim.created.sim[0].simulator)
    const sip = phoneFor({ config: SIP })
    await sip.phone.register()
    expect(sip.phone.simulator).toBeNull()
  })

  it('locale: English by default, Russian on request, overrides on top; setLocale switches on the fly', async () => {
    const h = phoneFor({ locale: 'ru', messages: { off: { start: 'Включить телефон' } } })
    expect(h.phone.messages.off.start).toBe('Включить телефон')
    expect(h.phone.messages.errors.mic.title).toBe('Нет доступа к микрофону')
    h.phone.setLocale('en')
    expect(h.phone.messages.off.start).toBe('Turn on')
    expect(h.alerting.setText).toHaveBeenCalledWith(expect.objectContaining({ title: 'Incoming call' }))
  })

  it('destroy turns the phone off and refuses further use', async () => {
    const h = phoneFor()
    await h.phone.register()
    await h.phone.destroy()
    expect(h.created.sim[0].stop).toHaveBeenCalled()
    await expect(h.phone.register()).rejects.toMatchObject({ code: 'off' })
    await expect(h.phone.call('1002')).rejects.toMatchObject({ code: 'off' })
  })
})

describe('with the real simulator engine', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('register → ring → answer → remote hangup', async () => {
    const phone = createPhone({
      config: { mode: 'sim', sim: { registerMs: 5 } },
      alerting: false,
      singleTab: false,
      persistActive: false,
      guardUnload: false,
      preferences: createPreferences({ storage: memoryStorage() }),
      deps: { engines: { sim: { createAudioContext: null } } },
    })
    phones.push(phone)
    const seen = []
    for (const event of ['incoming', 'answered', 'ended']) phone.on(event, (call) => seen.push([event, call.peer]))
    await phone.register()
    await vi.advanceTimersByTimeAsync(5)
    expect(phone.getState().status).toBe('ready')
    phone.simulator.ring({ from: '+15550100' })
    expect(phone.getState().status).toBe('ringing')
    await phone.answer()
    expect(phone.getState().status).toBe('talking')
    phone.simulator.hangup()
    expect(phone.getState().status).toBe('ready')
    expect(seen).toEqual([
      ['incoming', '+15550100'],
      ['answered', '+15550100'],
      ['ended', '+15550100'],
    ])
  })
})
