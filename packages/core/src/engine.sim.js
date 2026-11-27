import { PhoneError } from './errors.js'
import { audioConstraints, createPreferences, levelGain } from './preferences.js'
import { activityFields, dialTarget, headerLines, headerMap, makeCall, micReason, newCallId, patchCall, phoneError, transferTarget } from './calls.js'
import { createCallAudio } from './audio.js'
import en from './i18n/en.js'

/**
 * Engine 'sim' — a softphone without a PBX, entirely in the browser. It implements the same interface and emits the
 * same events and activity reports as the 'sip' engine, so an application (and its tests, demos and screenshots) can
 * be built without Asterisk.
 *
 * - Registration takes `registerMs`; outgoing calls ring for `ringMs` and end with the configured outcome
 *   ('answered' | 'noAnswer' | 'busy' | 'rejected'); dialing ECHO_NUMBER (*43) always answers with an echo of the
 *   microphone, like the echo test of a PBX.
 * - Incoming calls come from `simulator.ring({ from, name, headers })`; unanswered, they are cancelled after
 *   `incomingRingMs` (the caller gives up). `simulator.hangup()` is the remote party hanging up.
 * - Remote audio: 'tone' (a quiet synthesized tone), 'echo' (your microphone with a delay) or 'none'. It goes through
 *   the same audio pipeline as real calls (audio.js), so speaker volume, microphone sensitivity and speaker selection
 *   can be tried out. Without WebAudio the simulator still works, just silently.
 * - Faults: `simulator.fail('network' | 'cert' | 'lna' | 'auth' | 'mic')` shows the same error states as the real
 *   engine; `simulator.recover()` clears them ('network' also recovers by itself after `reconnectMs`, like JsSIP).
 * - Statistics: stats() returns a plausible synthetic snapshot (flagged `simulated: true`).
 *
 * config.sim: { registerMs, ringMs, incomingRingMs, transferMs, reconnectMs, outcome, remoteAudio, echoNumber }.
 */
export const SIM_OUTCOMES = Object.freeze(['answered', 'noAnswer', 'busy', 'rejected'])
export const SIM_AUDIO = Object.freeze(['tone', 'echo', 'none'])
export const SIM_FAULTS = Object.freeze(['network', 'cert', 'lna', 'auth', 'mic'])
export const ECHO_NUMBER = '*43'
const DTMF_TONE = /^[0-9*#A-D]$/i
const CAUSE_BY_OUTCOME = { noAnswer: 'No Answer', busy: 'Busy', rejected: 'Rejected' }
const SIM_CERT_LINK = 'https://pbx.example.com:8089/httpstatus'

export const SIM_DEFAULTS = Object.freeze({
  registerMs: 400,
  ringMs: 2_000,
  incomingRingMs: 30_000,
  transferMs: 400,
  reconnectMs: 4_000,
  outcome: 'answered',
  remoteAudio: 'tone',
  echoNumber: ECHO_NUMBER,
})

function defaultContext() {
  const Context = typeof window === 'undefined' ? null : window.AudioContext || window.webkitAudioContext
  return Context ? new Context() : null
}

function defaultAudio() {
  const element = new Audio()
  element.autoplay = true
  return element
}

let defaultPreferences = null
const sharedPreferences = () => (defaultPreferences ??= createPreferences())

export function createSimEngine({ set, emit, get, report = () => {}, messages = en, options = {} }, deps = {}) {
  const S = messages
  const now = deps.now ?? (() => new Date())
  const newId = deps.newId ?? newCallId
  const timers = deps.timers ?? { set: (fn, ms) => setTimeout(fn, ms), clear: (id) => clearTimeout(id) }
  const prefs = deps.preferences ?? sharedPreferences()
  const getUserMedia = deps.getUserMedia ?? ((constraints) => navigator.mediaDevices.getUserMedia(constraints))
  const createContext = 'createAudioContext' in deps ? deps.createAudioContext : defaultContext
  const createAudio = deps.createAudio ?? defaultAudio
  const MediaStreamClass = deps.MediaStream ?? (typeof MediaStream === 'function' ? MediaStream : null)
  const log = deps.log ?? console
  const normalize = options.normalizeNumber ?? dialTarget

  let settings = { ...SIM_DEFAULTS }
  let config = null
  let started = false
  let registered = false
  let fault = null
  let micDenied = false
  let registerTimer = null
  let reconnectTimer = null
  let line = null // { call, kind: 'incoming' | 'current', timer, media, startedMs }
  let consult = null
  const tones = []

  const iso = () => now().toISOString()
  const live = (entry) => entry !== null && (entry === line || entry === consult)
  const inCall = () => Boolean(line || consult)
  const idleStatus = () => (fault === 'auth' ? 'error' : registered ? 'ready' : 'registering')

  function clearTimer(entry) {
    if (entry?.timer != null) timers.clear(entry.timer)
    if (entry) entry.timer = null
  }

  // --- media --------------------------------------------------------------------------------------------------------

  /** Remote audio of a leg through audio.js: a tone or the echo of the microphone. Never throws. */
  async function startMedia(entry, kind) {
    if (kind === 'none' || !createContext) return
    let ctx
    try {
      ctx = createContext()
    } catch {
      ctx = null
    }
    if (!ctx) return
    const media = { ctx, sound: null, sender: null, source: null, level: null, stop: [] }
    entry.media = media
    try {
      if (ctx.state === 'suspended') await Promise.race([ctx.resume?.(), new Promise((resolve) => setTimeout(resolve, 500))])
      const destination = ctx.createMediaStreamDestination()
      const level = ctx.createGain()
      level.gain.value = 1
      level.connect(destination)
      media.level = level
      if (kind === 'echo') {
        const stream = await getUserMedia(audioConstraints(prefs.devices.inputId))
        if (!live(entry)) {
          stream.getTracks?.().forEach((track) => track.stop())
          return
        }
        const delay = ctx.createDelay(1)
        delay.delayTime.value = 0.3
        delay.connect(level)
        // A stand-in for RTCRtpSender, so microphone sensitivity (audio.js setMic/replaceMic) works on the echo
        const sender = {
          track: stream.getAudioTracks()[0],
          async replaceTrack(next) {
            media.source?.disconnect?.()
            sender.track = next
            media.source = next && MediaStreamClass ? ctx.createMediaStreamSource(new MediaStreamClass([next])) : null
            media.source?.connect(delay)
          },
        }
        media.sender = sender
        media.source = MediaStreamClass ? ctx.createMediaStreamSource(new MediaStreamClass([sender.track])) : null
        media.source?.connect(delay)
        media.stop.push(() => stream.getTracks?.().forEach((track) => track.stop()))
        sender.track.enabled = !entry.call.muted && !entry.call.held
      } else {
        // A quiet two-tone hum with a slow "speech-like" amplitude modulation
        for (const [frequency, volume] of [[220, 0.05], [330, 0.03]]) {
          const oscillator = ctx.createOscillator()
          const gain = ctx.createGain()
          oscillator.frequency.value = frequency
          gain.gain.value = volume
          oscillator.connect(gain)
          gain.connect(level)
          oscillator.start()
          media.stop.push(() => oscillator.stop())
        }
      }
      if (!live(entry)) return stopMedia(entry)
      media.sound = createCallAudio({
        createAudio,
        log,
        sending: () => !entry.call.muted && !entry.call.held,
        ...(deps.createAudioContext ? { createContext: deps.createAudioContext } : {}),
        ...(deps.MediaStream ? { MediaStreamClass: deps.MediaStream } : {}),
      })
      media.sound.setSink(prefs.devices.outputId)
      media.sound.setSpeaker(levelGain(prefs.levels.speaker))
      applyHeld(entry)
      await media.sound.playRemote(destination.stream)
      if (media.sender) await media.sound.setMic(media.sender, levelGain(prefs.levels.mic))
    } catch (error) {
      log.warn?.('[softphone] simulator audio:', error?.message || error)
      if (kind === 'echo' && error?.name && live(entry)) set({ error: phoneError(micReason(error), S) })
    }
  }

  function stopMedia(entry) {
    const media = entry?.media
    if (!media) return
    entry.media = null
    media.sound?.reset()
    for (const stop of media.stop) {
      try {
        stop()
      } catch {
        /* already stopped */
      }
    }
    try {
      media.ctx.close?.()?.catch?.(() => {})
    } catch {
      /* already closed */
    }
  }

  function applyHeld(entry) {
    const media = entry.media
    if (!media) return
    if (media.level) media.level.gain.value = entry.call.held ? 0 : 1
    if (media.sender?.track) media.sender.track.enabled = !entry.call.muted && !entry.call.held
  }

  // --- legs -----------------------------------------------------------------------------------------------------------

  function publish(entry) {
    if (entry === consult) set({ consultation: entry.call })
    else if (entry.kind === 'incoming') set({ incoming: entry.call })
    else set({ current: entry.call })
  }

  /** Same rules as the 'sip' engine: a consultation leg leaves the call on hold; the call promotes the consultation. */
  function release(entry) {
    clearTimer(entry)
    stopMedia(entry)
    entry.cancelWait?.(new PhoneError('ended', S.ended.alreadyEnded))
    entry.cancelWait = null
    if (entry === consult) {
      consult = null
      set({ consultation: null })
      return
    }
    if (entry !== line) return
    line = null
    if (consult) {
      const promoted = consult
      consult = null
      promoted.kind = 'current'
      promoted.call = patchCall(promoted.call, { consultation: false })
      line = promoted
      set({ status: promoted.call.held ? 'held' : 'talking', incoming: null, current: promoted.call, consultation: null })
      return
    }
    set({ status: started ? idleStatus() : 'off', incoming: null, current: null, consultation: null })
  }

  function end(entry, reason) {
    if (!live(entry)) return
    const call = patchCall(entry.call, { endedAt: iso(), reason })
    release(entry)
    if (reason !== 'canceled') report('hangup', activityFields(call))
    emit('ended', call)
  }

  function fail(entry, outcome, cause) {
    if (!live(entry)) return
    const call = patchCall(entry.call, { endedAt: iso(), outcome, cause })
    release(entry)
    report('fail', { ...activityFields(call), outcome, error: cause })
    emit('failed', call)
  }

  function connect(entry, audio) {
    if (!live(entry)) return
    clearTimer(entry)
    entry.call = patchCall(entry.call, { answeredAt: iso() })
    entry.startedMs = Date.now()
    if (entry === consult) set({ consultation: entry.call })
    else {
      entry.kind = 'current'
      set({ status: entry.call.held ? 'held' : 'talking', incoming: null, current: entry.call })
    }
    emit('answered', entry.call)
    startMedia(entry, audio)
  }

  function outgoing(number, { headers = {}, data = null, consultation = false } = {}) {
    const call = makeCall({ id: newId(), direction: 'out', peer: number, headers, startedAt: iso(), data, consultation })
    const entry = { call, kind: consultation ? 'consult' : 'current', timer: null, media: null }
    if (consultation) {
      consult = entry
      set({ consultation: call })
    } else {
      line = entry
      set({ status: 'talking', current: call })
    }
    report('dial', activityFields(call))
    if (micDenied) {
      // Like JsSIP: getUserMedia refused → the call fails right away, the banner says why
      queueMicrotask(() => {
        set({ error: phoneError('mic', S) })
        fail(entry, 'error', 'User Denied Media Access')
      })
      return call
    }
    const echo = number === settings.echoNumber
    const outcome = echo ? 'answered' : settings.outcome
    entry.timer = timers.set(
      () => {
        entry.timer = null
        if (outcome === 'answered') connect(entry, echo ? 'echo' : settings.remoteAudio)
        else fail(entry, outcome, CAUSE_BY_OUTCOME[outcome] ?? 'SIP Failure Code')
      },
      echo ? 300 : settings.ringMs,
    )
    return call
  }

  function currentLine() {
    if (!line || line.kind !== 'current') throw new PhoneError('state', S.errors.noCall)
    return line
  }

  const activeLeg = () => consult ?? currentLine()

  // --- registration -----------------------------------------------------------------------------------------------

  function becomeReady() {
    registerTimer = null
    if (!started || fault) return
    registered = true
    set({ error: null, ...(inCall() ? {} : { status: 'ready' }) })
    report('register', {})
  }

  async function start(cfg) {
    config = cfg || {}
    settings = { ...SIM_DEFAULTS, ...(config.sim || {}) }
    started = true
    registered = false
    fault = null
    micDenied = false
    set({ status: 'registering', error: null, incoming: null, current: null, consultation: null })
    registerTimer = timers.set(becomeReady, settings.registerMs)
  }

  async function stop() {
    started = false
    if (registerTimer !== null) timers.clear(registerTimer)
    if (reconnectTimer !== null) timers.clear(reconnectTimer)
    registerTimer = reconnectTimer = null
    for (const entry of [consult, line]) {
      if (!entry) continue
      const reason = entry.kind === 'incoming' ? 'declined' : 'hangup'
      const call = patchCall(entry.call, { endedAt: iso(), reason })
      clearTimer(entry)
      stopMedia(entry)
      entry.cancelWait?.(new PhoneError('ended', S.ended.alreadyEnded))
      if (entry.kind !== 'incoming') report('hangup', activityFields(call))
      emit('ended', call)
    }
    line = null
    consult = null
    if (registered) report('unregister', {})
    registered = false
    fault = null
    set({ status: 'off', incoming: null, current: null, consultation: null, error: null })
  }

  // --- commands -------------------------------------------------------------------------------------------------------

  async function answer() {
    const entry = line
    if (!entry || entry.kind !== 'incoming') throw new PhoneError('state', S.errors.noIncoming)
    if (micDenied) {
      set({ error: phoneError('mic', S) })
      const call = patchCall(entry.call, { endedAt: iso(), outcome: 'error', cause: 'User Denied Media Access' })
      release(entry)
      report('fail', { ...activityFields(call), outcome: 'error', error: call.cause })
      emit('failed', call)
      throw new PhoneError('mic', S.errors.mic.title)
    }
    report('answer', activityFields(entry.call))
    connect(entry, settings.remoteAudio)
  }

  async function hangup() {
    const entry = consult ?? line
    if (!entry) return
    if (entry.kind === 'incoming') end(entry, 'declined')
    else if (entry.call.answeredAt) end(entry, 'hangup')
    else fail(entry, 'canceled', 'Canceled')
  }

  async function setHeld(held) {
    const entry = currentLine()
    if (consult) throw new PhoneError('state', S.transfer.consultationActive)
    if (!entry.call.answeredAt && held) throw new PhoneError('state', S.errors.holdUnavailable)
    if (entry.call.held === held) return
    entry.call = patchCall(entry.call, { held })
    set({ status: held ? 'held' : 'talking', current: entry.call })
    applyHeld(entry)
    report(held ? 'hold' : 'unhold', activityFields(entry.call))
  }

  async function setMuted(muted) {
    const entry = activeLeg()
    if (entry.call.muted === muted) return
    entry.call = patchCall(entry.call, { muted })
    publish(entry)
    applyHeld(entry)
  }

  async function dtmf(digit) {
    const tone = String(digit ?? '')
    if (!DTMF_TONE.test(tone)) throw new PhoneError('dtmf', S.keypad.invalid(tone))
    activeLeg()
    tones.push(tone)
  }

  async function dial(number, { headers, data } = {}) {
    if (inCall()) throw new PhoneError('busy', S.errors.busy)
    if (!started || !registered) throw new PhoneError('connecting', S.errors.notConnected)
    const target = normalize(number)
    if (!target) throw new PhoneError('number', S.dial.invalid)
    let custom
    try {
      custom = headerLines(headers)
    } catch (error) {
      throw new PhoneError('header', error.message, { cause: error })
    }
    return outgoing(target, { headers: headerMap(custom), data: data ?? null })
  }

  function transferNumber(target) {
    const number = transferTarget(target, options.isTransferTarget)
    if (!number) throw new PhoneError('number', S.transfer.invalid)
    return number
  }

  function waitTransfer(entry) {
    return new Promise((resolve, reject) => {
      entry.transferring = true
      entry.cancelWait = (error) => {
        entry.transferring = false
        reject(error)
      }
      entry.timer = timers.set(() => {
        entry.timer = null
        entry.transferring = false
        entry.cancelWait = null
        if (!live(entry)) reject(new PhoneError('ended', S.ended.alreadyEnded))
        else if (settings.transferResult === 'failed') reject(new PhoneError('transfer', S.transfer.failed))
        else resolve()
      }, settings.transferMs)
    })
  }

  async function blindTransfer(target) {
    const entry = currentLine()
    if (consult) throw new PhoneError('state', S.transfer.consultationActive)
    if (!entry.call.answeredAt) throw new PhoneError('state', S.transfer.unavailable)
    if (entry.transferring) throw new PhoneError('state', S.transfer.pending)
    transferNumber(target)
    await waitTransfer(entry)
    end(entry, 'transferred')
  }

  async function attendedTransfer(target) {
    const entry = currentLine()
    if (consult || entry.transferring) throw new PhoneError('state', S.transfer.pending)
    if (!entry.call.answeredAt) throw new PhoneError('state', S.transfer.unavailable)
    const number = transferNumber(target)
    if (!entry.call.held) {
      entry.call = patchCall(entry.call, { held: true })
      set({ status: 'held', current: entry.call })
      applyHeld(entry)
      report('hold', activityFields(entry.call))
    }
    return outgoing(number, { consultation: true })
  }

  async function completeTransfer() {
    const entry = currentLine()
    const leg = consult
    if (!leg) throw new PhoneError('state', S.transfer.noConsultation)
    if (!leg.call.answeredAt) throw new PhoneError('state', S.transfer.notAnswered)
    if (entry.transferring) throw new PhoneError('state', S.transfer.pending)
    await waitTransfer(entry)
    end(leg, 'transferred')
    end(entry, 'transferred')
  }

  async function cancelTransfer() {
    const leg = consult
    if (!leg) throw new PhoneError('state', S.transfer.noConsultation)
    if (line?.transferring) throw new PhoneError('state', S.transfer.pending)
    if (leg.call.answeredAt) end(leg, 'hangup')
    else fail(leg, 'canceled', 'Canceled')
    if (line?.kind === 'current' && line.call.held) {
      line.call = patchCall(line.call, { held: false })
      set({ status: 'talking', current: line.call })
      applyHeld(line)
      report('unhold', activityFields(line.call))
    }
  }

  async function applyDevices({ input = true, output = true } = {}) {
    for (const entry of [line, consult]) {
      const media = entry?.media
      if (!media?.sound) continue
      if (output) media.sound.setSink(prefs.devices.outputId)
      if (!input || !media.sender) continue
      let stream
      try {
        stream = await getUserMedia(audioConstraints(prefs.devices.inputId))
      } catch (error) {
        throw new PhoneError('mic', S.devices.switchFailed(S.errors[micReason(error)].title), { cause: error })
      }
      if (!live(entry) || entry.media !== media) {
        stream.getTracks?.().forEach((track) => track.stop()) // the call ended while the browser was opening the device
        continue
      }
      await media.sound.replaceMic(media.sender, stream.getAudioTracks()[0], levelGain(prefs.levels.mic))
    }
  }

  async function applyLevels() {
    await Promise.all(
      [line, consult].flatMap((entry) => {
        const media = entry?.media
        if (!media?.sound) return []
        return [
          media.sound.setSpeaker(levelGain(prefs.levels.speaker)).catch(() => {}),
          media.sender ? media.sound.setMic(media.sender, levelGain(prefs.levels.mic)).catch(() => {}) : undefined,
        ]
      }),
    )
  }

  /** Synthetic but plausible statistics for the quality panel. */
  async function stats() {
    const entry = consult ?? line
    if (!entry?.call.answeredAt) return null
    const seconds = Math.max(1, (Date.now() - (entry.startedMs ?? Date.now())) / 1000)
    const packets = Math.round(seconds * 50)
    const level = entry.call.held ? 0 : entry.media ? 0.08 : 0
    return {
      simulated: true,
      in: { codec: 'PCMU/8000', packets, lost: 0, lossPercent: 0, jitterMs: 2.1, bufferMs: 40, concealedPercent: 0, level },
      out: {
        codec: 'PCMU/8000',
        packets,
        level: entry.call.muted ? 0 : 0.05,
        remoteLost: 0,
        remoteLossPercent: 0,
        remoteJitterMs: 1.8,
        rttMs: 3,
      },
      path: { local: { type: 'host', protocol: 'udp' }, remote: { type: 'host', protocol: 'udp' } },
    }
  }

  async function checkMic() {
    if (micDenied) {
      set({ error: phoneError('mic', S) })
      throw new PhoneError('mic', S.errors.mic.title, { reason: 'mic' })
    }
    if (get().error?.code === 'mic') set({ error: null })
  }

  // --- simulator control ------------------------------------------------------------------------------------------

  const simulator = {
    /** Ring this softphone. Busy (a call is in progress) or not registered → null, like a PBX with ringinuse=no. */
    ring({ from = '+15550100', name = null, headers = {}, ringMs } = {}) {
      if (!started || !registered || inCall()) return null
      const call = makeCall({ id: newId(), direction: 'in', peer: String(from), peerName: name, headers, startedAt: iso() })
      const entry = { call, kind: 'incoming', timer: null, media: null }
      line = entry
      // The "caller gives up" timer first: an incoming handler may answer right away (autoAnswer)
      entry.timer = timers.set(() => {
        entry.timer = null
        if (entry.kind === 'incoming') end(entry, 'canceled')
      }, ringMs ?? settings.incomingRingMs)
      set({ status: 'ringing', incoming: call })
      report('invite', activityFields(call))
      emit('incoming', call)
      return call
    },
    /** The remote party hangs up (the consultation party during a consultation); an incoming call is cancelled. */
    hangup() {
      const entry = consult ?? line
      if (!entry) return false
      if (entry.kind === 'incoming') end(entry, 'canceled')
      else if (entry.call.answeredAt) end(entry, 'remote')
      else fail(entry, 'noAnswer', 'Canceled')
      return true
    },
    /** Change outcome, remoteAudio, timings or transferResult ('accepted' | 'failed') on the fly. */
    configure(patch = {}) {
      settings = { ...settings, ...patch }
      return { ...settings }
    },
    get settings() {
      return { ...settings }
    },
    /** Simulate a failure: 'network' | 'cert' | 'lna' | 'auth' | 'mic'. */
    fail(kind) {
      if (!SIM_FAULTS.includes(kind)) throw new TypeError(`Unknown simulator fault: ${kind}`)
      if (!started) return
      if (kind === 'mic') {
        micDenied = true
        set({ error: phoneError('mic', S) })
        return
      }
      fault = kind
      registered = false
      if (registerTimer !== null) timers.clear(registerTimer)
      registerTimer = null
      if (reconnectTimer !== null) timers.clear(reconnectTimer)
      reconnectTimer = null
      const error =
        kind === 'cert'
          ? { code: 'network', reason: 'cert', message: S.errors.cert.title, link: config?.sim?.certLink ?? SIM_CERT_LINK }
          : { code: kind, message: S.errors[kind].title }
      set({ error, ...(inCall() ? {} : { status: kind === 'auth' ? 'error' : 'registering' }) })
      if (kind === 'auth') report('fail', { error: 'register: Authentication Error' })
      else report('unregister', {})
      if (kind === 'network') {
        reconnectTimer = timers.set(() => {
          reconnectTimer = null
          simulator.recover()
        }, settings.reconnectMs)
      }
    },
    /** Clear simulated faults and register again. */
    recover() {
      micDenied = false
      if (reconnectTimer !== null) timers.clear(reconnectTimer)
      reconnectTimer = null
      if (!started) return
      if (!fault) {
        if (get().error?.code === 'mic') set({ error: null })
        return
      }
      fault = null
      set({ error: null, ...(inCall() ? {} : { status: 'registering' }) })
      registerTimer = timers.set(becomeReady, settings.registerMs)
    },
    /** DTMF tones sent during simulated calls, in order. */
    get tones() {
      return [...tones]
    },
  }

  return {
    start,
    stop,
    answer,
    hangup,
    hold: () => setHeld(true),
    unhold: () => setHeld(false),
    mute: () => setMuted(true),
    unmute: () => setMuted(false),
    dtmf,
    blindTransfer,
    attendedTransfer,
    completeTransfer,
    cancelTransfer,
    dial,
    applyDevices,
    applyLevels,
    stats,
    checkMic,
    simulator,
  }
}
