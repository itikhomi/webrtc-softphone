import { PhoneError } from './errors.js'
import { createEmitter } from './emitter.js'
import { createPreferences, createActiveFlag } from './preferences.js'
import { createTabLock } from './tabLock.js'
import { createAlerting } from './alerting.js'
import { createJsSipEngine } from './engine.jssip.js'
import { createSimEngine } from './engine.sim.js'
import { micReason, phoneError } from './calls.js'
import { resolveMessages } from './i18n/index.js'

/**
 * The softphone: state, commands and events, independent of the SIP library and of any UI framework.
 *
 *   const phone = createPhone({ config: () => fetch('/api/softphone').then((r) => r.json()) })
 *   phone.on('incoming', (call) => showCard(call))
 *   await phone.register()        // from a click: microphone permission, single tab, REGISTER
 *   await phone.call('+15550100', { headers: { 'X-Correlation-Id': '42' } })
 *
 * State (getState(), subscribe(), 'change' event):
 *   status        'off' | 'starting' | 'registering' | 'ready' | 'ringing' | 'talking' | 'held' | 'error' | 'otherTab'
 *                 (an outgoing call before the answer is 'talking' with current.answeredAt === null)
 *   mode          'sip' | 'sim' | 'off'
 *   error         { code: 'mic' | 'network' | 'auth' | 'lna' | 'pbx' | 'off', reason?, message, link? } | null —
 *                 reason refines the banner (cert, config, disabled, micMissing, micBusy, newVersion); an error can
 *                 coexist with a working phone (WebSocket drop during a call, microphone refused on answer)
 *   incoming, current, consultation — Call (calls.js) | null
 *   otherTabInCall — the tab that owns the softphone has a call in progress (status 'otherTab')
 *   inCall, canDial — derived
 *
 * Events (on(event, handler) → unsubscribe): incoming(call), answered(call), ended(call with endedAt, reason),
 *   failed(call with endedAt, outcome, cause), status({ status, previous }), change(state),
 *   takeoverRefused() — the other tab did not hand the softphone over (it has a call).
 *
 * Register sequence (register()): config (object or async function; null or enabled: false → 'disabled') → one tab
 * (Web Locks; taken → status 'otherTab' and wait in line) → microphone permission (engine 'sip': right away, inside the
 * user gesture, so ICE uses real addresses and the ring tone may play) → engine → REGISTER. A second register() while
 * starting does not start twice; unregister() cancels an unfinished register().
 * Whether the softphone is on in this tab is kept in sessionStorage (`wasActive()`): call register() again after a
 * reload, otherwise the user silently stops receiving calls. A rejected password ('auth') clears the flag: a reload
 * must not retry with a wrong password (fail2ban).
 */
const RESTARTABLE = new Set(['off', 'error', 'otherTab'])
const IN_CALL = new Set(['ringing', 'talking', 'held'])
const COMMANDS = [
  'answer',
  'hangup',
  'hold',
  'unhold',
  'mute',
  'unmute',
  'blindTransfer',
  'attendedTransfer',
  'completeTransfer',
  'cancelTransfer',
]

function defaultGetUserMedia(constraints) {
  if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
    // Not a secure context (http, not localhost): the page has no microphone
    return Promise.reject(Object.assign(new Error('mediaDevices are not available'), { name: 'NotAllowedError' }))
  }
  return navigator.mediaDevices.getUserMedia(constraints)
}

/** Engine for mode 'off': nothing can be done, commands are refused with code 'off'. */
function createOffEngine({ set, messages }) {
  const refuse = () => Promise.reject(new PhoneError('off', messages.errors.off))
  const engine = {
    start: async () => set({ status: 'off', error: null }),
    stop: async () => set({ status: 'off', incoming: null, current: null, consultation: null }),
    applyDevices: async () => {},
    applyLevels: async () => {},
    stats: async () => null,
  }
  for (const name of [...COMMANDS, 'dtmf', 'dial', 'checkMic']) engine[name] = refuse
  return engine
}

const singleTabStub = () => ({
  acquire: async () => true,
  waitTurn: async () => true,
  release() {},
  listen() {},
  post() {},
  close() {},
  held: true,
  waiting: false,
  supported: false,
})

export function createPhone(options = {}) {
  const {
    config,
    locale = 'en',
    messages: overrides = null,
    engines: engineFactories = {},
    preferences = createPreferences(),
    singleTab = true,
    lockName,
    channelName,
    requestMicrophone = true,
    alerting: alertingOption = true,
    persistActive = true,
    guardUnload = true,
    autoAnswer = null,
    normalizeNumber,
    isTransferTarget,
    onActivity = null,
    log = console,
    deps = {},
  } = options

  const factories = { sip: createJsSipEngine, sim: createSimEngine, ...engineFactories, off: createOffEngine }
  const messages = { ...resolveMessages(locale, overrides) }

  const emitter = createEmitter({ log })
  const getUserMedia = deps.getUserMedia ?? defaultGetUserMedia
  const activeFlag = deps.activeFlag ?? createActiveFlag(lockName ? { key: `${lockName}.active` } : {})
  const remember = (active) => persistActive && activeFlag.set(active)
  const ownAlerting = alertingOption === true || alertingOption === undefined
  const alerting =
    alertingOption === false ? null : typeof alertingOption === 'object' ? alertingOption : createAlerting({ text: messages.notification })

  const state = {
    status: 'off',
    mode: 'off',
    error: null,
    incoming: null,
    current: null,
    consultation: null,
    otherTabInCall: false,
  }

  let engine = null
  let engineMode = null
  let generation = 0
  let starting = null
  let destroyed = false
  let silenced = false

  const lock = !singleTab
    ? singleTabStub()
    : deps.lock ??
      createTabLock({
        ...(deps.locks !== undefined ? { locks: deps.locks } : {}),
        ...(lockName ? { name: lockName } : {}),
        ...(channelName ?? lockName ? { channelName: channelName ?? lockName } : {}),
        onMessage,
      })

  // --- state ------------------------------------------------------------------------------------------------------

  const inCall = () => Boolean(state.incoming || state.current || state.consultation) || IN_CALL.has(state.status)

  function getState() {
    return {
      ...state,
      inCall: inCall(),
      canDial: state.status === 'ready' && !state.current && !state.incoming && !state.consultation,
    }
  }

  function set(patch = {}) {
    const previous = state.status
    let changed = false
    for (const key of ['status', 'error', 'incoming', 'current', 'consultation', 'mode', 'otherTabInCall']) {
      if (key in patch && state[key] !== patch[key]) {
        state[key] = patch[key]
        changed = true
      }
    }
    if (!changed) return
    // Password rejected (also during a call): do not turn on by itself after a reload — retry is the user's decision
    if (patch.error?.code === 'auth') remember(false)
    if (state.status !== previous) {
      emitter.emit('status', { status: state.status, previous })
      onStatus(previous)
    }
    emitter.emit('change', getState())
  }

  function onStatus(previous) {
    // Ring tone and notification while ringing
    if (state.status === 'ringing') {
      alerting?.ring(true)
      alerting?.notify()
    } else if (previous === 'ringing') {
      alerting?.ring(false)
      alerting?.close()
    }
    // The owner tells the other tabs whether a call is in progress
    announce()
  }

  function report(kind, fields) {
    // unregister({ silent: true }) — user change: nothing is reported on behalf of the previous user
    if (!onActivity || silenced) return
    try {
      onActivity(kind, fields)
    } catch (error) {
      log.error?.('[softphone] onActivity failed:', error)
    }
  }

  function useEngine() {
    if (engine && engineMode === state.mode) return engine
    const factory = factories[state.mode] ?? factories.off
    engine = factory(
      { set, emit: emitter.emit, get: getState, report, messages, options: { isTransferTarget, normalizeNumber } },
      { preferences, ...(deps.engines?.[state.mode] ?? {}) },
    )
    engineMode = state.mode
    return engine
  }

  function setMode(mode) {
    set({ mode: factories[mode] ? mode : 'off' })
  }

  /** Engine command; the engine does not have it — refused with code 'off'. */
  function command(name, ...args) {
    if (destroyed) return Promise.reject(new PhoneError('off', messages.errors.off))
    const target = useEngine()
    if (typeof target[name] !== 'function') return Promise.reject(new PhoneError('off', messages.errors.off))
    try {
      return Promise.resolve(target[name](...args))
    } catch (failure) {
      return Promise.reject(failure)
    }
  }

  // --- tabs -------------------------------------------------------------------------------------------------------

  function announce() {
    if (singleTab && lock.held && state.mode !== 'off' && !RESTARTABLE.has(state.status)) lock.post({ type: 'state', inCall: inCall() })
  }

  function onMessage(message) {
    switch (message.type) {
      case 'hello':
        announce()
        break
      case 'state':
        if (state.status === 'otherTab') set({ otherTabInCall: Boolean(message.inCall) })
        break
      case 'takeover':
        if (!lock.held || RESTARTABLE.has(state.status) || state.status === 'starting') return
        if (inCall()) {
          lock.post({ type: 'busy' })
          return
        }
        // Hand the softphone over and queue for it: when that tab closes, the softphone comes back here
        unregister({ keepActive: true }).then(() => register())
        break
      case 'busy':
        if (state.status === 'otherTab') emitter.emit('takeoverRefused')
        break
      default:
        break
    }
  }

  // --- register / unregister --------------------------------------------------------------------------------------

  /** Could not start: banner with the reason, the lock is free (a tab where the softphone works may take it). */
  function fail(status, reason) {
    lock.release()
    set({ status, error: phoneError(reason, messages) })
  }

  /** Register was cancelled (unregister during register): release a lock taken after that, unless a new start began. */
  function abandon() {
    if (starting === null) lock.release()
  }

  function waitTurn(gen) {
    lock.waitTurn().then(
      (granted) => {
        if (!granted || gen !== generation) return
        register()
      },
      () => {},
    )
  }

  async function launch(gen, cfg, mode) {
    const cancelled = () => gen !== generation
    if (mode === 'sip' && requestMicrophone) {
      // "Local network" is not checked here: 'denied' does not mean the WebSocket will fail (a page on localhost,
      // browser automation) — the engine reports it if the WebSocket to the PBX never connects
      try {
        const stream = await getUserMedia({ audio: true, video: false })
        stream?.getTracks?.().forEach((track) => track.stop())
      } catch (error) {
        if (cancelled()) return abandon()
        return fail('error', micReason(error))
      }
      if (cancelled()) return abandon()
    }
    alerting?.prime?.()
    alerting?.setOutput?.(preferences.devices.outputId)
    setMode(mode)
    try {
      await useEngine().start(cfg)
    } catch {
      // The engine has set the banner; do not keep the lock — let a tab where the softphone works take it
      if (!cancelled()) lock.release()
      return
    }
    announce()
  }

  async function run(gen) {
    const cancelled = () => gen !== generation
    set({ status: 'starting', error: null, otherTabInCall: false })
    remember(true)
    lock.listen()
    let cfg
    try {
      cfg = typeof config === 'function' ? await config() : config
    } catch {
      if (cancelled()) return
      return fail('error', 'config')
    }
    if (cancelled()) return
    if (!cfg || cfg.enabled === false) {
      remember(false)
      return fail('off', 'disabled')
    }
    const mode = cfg.mode === 'sim' ? 'sim' : 'sip'
    if (!factories[mode]) return fail('error', 'config')
    let owner
    try {
      owner = await lock.acquire()
    } catch {
      owner = true // Web Locks are broken — work as the only tab
    }
    if (cancelled()) return owner ? abandon() : undefined
    if (!owner) {
      set({ status: 'otherTab', error: null })
      lock.post({ type: 'hello' })
      waitTurn(gen)
      return
    }
    await launch(gen, cfg, mode)
  }

  /** Turn the softphone on. Call it from a user gesture (a click): the browser asks for the microphone right away. */
  function register() {
    if (destroyed) return Promise.reject(new PhoneError('off', messages.errors.off))
    if (starting) return starting
    if (!RESTARTABLE.has(state.status)) return Promise.resolve()
    const gen = ++generation
    const task = run(gen).finally(() => {
      if (starting === task) starting = null
    })
    starting = task
    return task
  }

  /**
   * Turn off: a call in progress is dropped. keepActive — the tab stays "on" (the softphone was handed to another tab
   * and comes back); silent — passed to the engine (user change: send nothing on behalf of the previous user).
   */
  async function unregister({ keepActive = false, silent = false } = {}) {
    generation += 1
    starting = null
    if (!keepActive) remember(false)
    alerting?.ring(false)
    alerting?.close()
    silenced = silent
    try {
      if (engine) await engine.stop({ silent })
    } finally {
      silenced = false
      lock.release()
      set({ status: 'off', incoming: null, current: null, consultation: null, error: null, otherTabInCall: false })
      setMode('off')
    }
  }

  /** Ask the tab that owns the softphone to hand it over (status 'otherTab'). Refusal → 'takeoverRefused' event. */
  async function takeover() {
    if (state.status !== 'otherTab') return false
    lock.post({ type: 'takeover' })
    return true
  }

  // --- commands ---------------------------------------------------------------------------------------------------

  /** Call a number, extension or SIP URI: { headers: { 'X-Name': 'value' }, data } → the Call. */
  function call(target, callOptions = {}) {
    if (target === null || target === undefined || String(target).trim() === '') {
      return Promise.reject(new PhoneError('number', messages.errors.noNumber))
    }
    return command('dial', target, callOptions)
  }

  function sendDtmf(tone) {
    return command('dtmf', String(tone ?? ''))
  }

  function setInputDevice(deviceId) {
    preferences.setDevices({ inputId: deviceId || '' })
    return command('applyDevices', { output: false })
  }

  function setOutputDevice(deviceId) {
    preferences.setDevices({ outputId: deviceId || '' })
    alerting?.setOutput?.(deviceId || '')
    return command('applyDevices', { input: false })
  }

  /** Speaker volume and microphone sensitivity in percent: { speaker?, mic? } — applied during a call as well. */
  function setLevels(levels = {}) {
    preferences.setLevels(levels)
    return command('applyLevels')
  }

  function setLocale(next = 'en', nextOverrides = null) {
    const resolved = resolveMessages(next, nextOverrides)
    for (const key of Object.keys(messages)) delete messages[key]
    Object.assign(messages, resolved)
    alerting?.setText?.(messages.notification)
    emitter?.emit('locale', messages)
  }

  // --- page lifecycle ---------------------------------------------------------------------------------------------

  // A call is in progress — the browser asks before closing or reloading the tab
  function onBeforeUnload(event) {
    if (!inCall()) return
    event.preventDefault()
    event.returnValue = ''
  }
  // The tab is closed during a call anyway — hang up, so the PBX does not keep the channel until rtp_timeout
  function onPageHide(event) {
    if (!event.persisted && (state.current || state.consultation)) {
      if (state.consultation) command('hangup').catch(() => {})
      command('hangup').catch(() => {})
    }
  }

  const win = typeof window !== 'undefined' && typeof window.addEventListener === 'function' ? window : null
  if (win && guardUnload) {
    win.addEventListener('beforeunload', onBeforeUnload)
    win.addEventListener('pagehide', onPageHide)
  }

  // Auto-answer is application logic: for example, a header the dialplan sets for click-to-call
  if (typeof autoAnswer === 'function') {
    emitter.on('incoming', (incoming) => {
      let yes = false
      try {
        yes = Boolean(autoAnswer(incoming))
      } catch (error) {
        log.error?.('[softphone] autoAnswer failed:', error)
      }
      if (yes) command('answer').catch((error) => log.warn?.('[softphone] auto-answer:', error?.message || error))
    })
  }

  /** Turn off and remove all listeners. The phone cannot be used afterwards. */
  async function destroy() {
    if (destroyed) return
    try {
      await unregister({ keepActive: true })
    } finally {
      destroyed = true
      if (win && guardUnload) {
        win.removeEventListener('beforeunload', onBeforeUnload)
        win.removeEventListener('pagehide', onPageHide)
      }
      lock.close()
      if (ownAlerting) alerting?.dispose?.()
      emitter.clear()
    }
  }

  const phone = {
    register,
    unregister,
    takeover,
    call,
    sendDtmf,
    setInputDevice,
    setOutputDevice,
    setLevels,
    setLocale,
    getStats: () => command('stats'),
    checkMicrophone: () => command('checkMic'),
    getState,
    subscribe(listener) {
      return emitter.on('change', listener)
    },
    on: emitter.on,
    destroy,
    /** Whether the softphone was on in this tab before a reload (sessionStorage). */
    wasActive: () => activeFlag.get(),
    /** The simulator controls when mode is 'sim' (ring, hangup, configure, fail, recover), otherwise null. */
    get simulator() {
      return state.mode === 'sim' ? useEngine().simulator ?? null : null
    },
    get messages() {
      return messages
    },
    get preferences() {
      return preferences
    },
    get lock() {
      return lock
    },
  }
  for (const name of COMMANDS) phone[name] = () => command(name)
  phone.blindTransfer = (target) => command('blindTransfer', target)
  phone.attendedTransfer = (target) => command('attendedTransfer', target)
  return phone
}
