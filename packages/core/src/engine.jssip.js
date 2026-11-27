import { PhoneError } from './errors.js'
import { audioConstraints, createPreferences, levelGain } from './preferences.js'
import {
  activityFields,
  dialTarget,
  headerLines,
  headerMap,
  makeCall,
  micReason,
  newCallId,
  outcomeOfCause,
  patchCall,
  peerNumber,
  phoneError,
  transferTarget,
} from './calls.js'
import { createCallAudio } from './audio.js'
import { describeIssues, qualityIssues, summarizeStats } from './stats.js'
import en from './i18n/en.js'

/**
 * Engine 'sip' — a thin wrapper over JsSIP 3.13.9: UA and RTCSession are used directly, the outside world only sees the
 * engine interface (see phone.js). Replacing the SIP library means replacing this file.
 *
 * - Registration over WS/WSS (`config.wsUri`). The password lives only here, in the closure. A WebSocket drop is
 *   survived by JsSIP itself: an established call stays up, the UA reconnects (2–30 s) and registers again.
 *   A REGISTER rejected because of the password (401/403/407) is never retried: retries with a wrong password get the
 *   client banned by fail2ban on the PBX.
 * - Incoming: the INVITE headers listed in `config.incomingHeaders` are copied into call.headers (a call key set by
 *   the dialplan in a pre-dial handler, auto-answer hints, …). A second call during a call is refused with 486 Busy;
 *   "Decline" is also 486 Busy Here, so a queue or ring group moves on. CANCEL (the caller hung up, someone else
 *   answered, the queue timed out) ends the incoming call without an activity report — the PBX knows about it.
 * - Outgoing: INVITE from the browser with `config.extraHeaders` and the per-call `headers`.
 * - Media: audio only, `iceServers` from the config (on a LAN — empty), ICE gathering is cut after ICE_GATHERING_MS
 *   (extra interfaces of the PC must not delay the call); DTMF — RFC 2833 by default (PBX dtmf_mode=rfc4733); hold —
 *   re-INVITE; microphone switch during the call — replaceTrack, speaker — setSinkId.
 * - Speaker volume and microphone sensitivity (preferences.levels) — audio.js: at 100% audio takes the plain path,
 *   otherwise WebAudio; applied during the call (applyLevels).
 * - Quality: every STATS_MS during a call a getStats snapshot (stats.js, no personal data); noticeable loss or jitter →
 *   a console warning; at the end of the call — the last snapshot in the console; on demand — stats().
 * - The WSS connection never opened (a self-signed PBX certificate not accepted in this browser is the usual reason) →
 *   error 'network' with reason 'cert', the steps to accept it and a link (certPageUrl(wsUri)); "Local network" denied
 *   → error 'lna'.
 * - Microphone: getUserMedia refused on answer or dial → error 'mic' with a reason (no permission, no device, busy —
 *   from the getusermediafailed event); cleared once the microphone works: the call connects, or checkMic().
 * - Attended transfer: attendedTransfer(target) puts the call on hold and calls the target (consultation leg);
 *   completeTransfer() sends REFER with Replaces; cancelTransfer() hangs up the consultation and resumes the call.
 *
 * ctx: { set, emit, get, report, messages, options: { isTransferTarget, normalizeNumber } } — see phone.js.
 * deps (for tests): JsSIP or loadJsSIP, getUserMedia, createAudio, createAudioContext, MediaStream, preferences, now,
 * newId, timers, localNetworkState, log, wait.
 *
 * JsSIP itself (~140 KB) is loaded on start (a separate chunk with bundlers): pages without the softphone do not need
 * it. It loads before any call and then stays in memory: reconnects and calls load nothing, a frontend deployment
 * does not touch a call in progress. If the chunk is gone (a new version was deployed, the tab is still on the old
 * one) — error with reason 'newVersion': reloading is safe right now, there is no call yet.
 */
export const ICE_GATHERING_MS = 1_000
export const REGISTER_RETRY_MS = [5_000, 10_000, 30_000, 60_000]
export const STATS_MS = 10_000
export const TRANSFER_TIMEOUT_MS = 60_000
const RESUME_ATTEMPTS = 8
const RESUME_RETRY_MS = 250
const DTMF_TONE = /^[0-9*#A-D]$/i

/**
 * Browser permission "Local network" (Chrome 142+: a WebSocket from a public page to a LAN address) → 'granted' |
 * 'denied' | 'prompt' | null (not supported). Only the name 'local-network': querying the old 'local-network-access'
 * crashes the renderer in older Chrome versions.
 */
export async function localNetworkState() {
  try {
    if (typeof navigator === 'undefined' || !navigator.permissions?.query) return null
    const status = await navigator.permissions.query({ name: 'local-network' })
    return status?.state ?? null
  } catch {
    return null
  }
}

/**
 * The PBX page where the browser accepts its self-signed certificate: `wss://host:port/ws` →
 * `https://host:port/httpstatus` (same host and port — the exception then covers WSS too). Not WSS → null.
 */
export function certPageUrl(wsUri) {
  try {
    const url = new URL(String(wsUri ?? ''))
    return url.protocol === 'wss:' ? `https://${url.host}/httpstatus` : null
  } catch {
    return null
  }
}

/** JsSIP as a separate chunk, loaded when the softphone starts. */
export const loadJsSIP = () => import('jssip').then((module) => module.default ?? module)

/** A failed dynamic import of a chunk that no longer exists on the server (deployment while the tab was open). */
export function isChunkLoadError(error) {
  return /dynamically imported module|Importing a module script failed|error loading dynamically imported module/i.test(String(error?.message ?? error ?? ''))
}

function defaultAudio() {
  const element = new Audio()
  element.autoplay = true
  return element
}

/** Host of sip:101@pbx.example.com:5060 → 'pbx.example.com:5060' (domain for dialing). */
export function sipDomain(sipUri) {
  const match = /^sips?:(?:[^@]*@)?([^;?>]+)/i.exec(String(sipUri || '').trim())
  return match ? match[1] : ''
}

const header = (request, name) => {
  try {
    return request?.getHeader?.(name) || null
  } catch {
    return null
  }
}

let defaultPreferences = null
const sharedPreferences = () => (defaultPreferences ??= createPreferences())

export function createJsSipEngine({ set, emit, get, report = () => {}, messages = en, options = {} }, deps = {}) {
  const S = messages
  let sip = deps.JsSIP ?? null
  const getUserMedia = deps.getUserMedia ?? ((constraints) => navigator.mediaDevices.getUserMedia(constraints))
  const createAudio = deps.createAudio ?? defaultAudio
  const prefs = deps.preferences ?? sharedPreferences()
  const now = deps.now ?? (() => new Date())
  const newId = deps.newId ?? newCallId
  const timers = deps.timers ?? { set: (fn, ms) => setTimeout(fn, ms), clear: (id) => clearTimeout(id) }
  const lnaState = deps.localNetworkState ?? localNetworkState
  const log = deps.log ?? console
  const normalize = options.normalizeNumber ?? dialTarget
  let causes = sip?.C?.causes ?? {}

  let ua = null
  let config = null
  let registered = false
  let stopped = true
  let fatal = false // the password was rejected: do not register again
  let line = null // the call: { session, call, kind: 'incoming' | 'current', sound, … }
  let consult = null // the consultation leg of an attended transfer: { session, call, kind: 'consult', sound, … }
  let retryTimer = null
  let retryAttempt = 0
  let generation = 0 // start/stop runs: a late JsSIP load must not start a second UA
  const connected = new WeakSet() // UAs whose WebSocket has connected at least once

  const iso = () => now().toISOString()
  const idleStatus = () => (fatal ? 'error' : registered ? 'ready' : 'registering')
  const errorOf = (code) => ({ code, message: S.errors[code]?.title ?? code })
  const pcConfig = () => ({ iceServers: Array.isArray(config?.iceServers) ? config.iceServers : [] })
  const live = (entry) => entry !== null && (entry === line || entry === consult)
  const domainUri = (target) => (/^sips?:/i.test(target) ? target : `sip:${target}@${sipDomain(config?.sipUri)}`)

  function newSound(entry) {
    return createCallAudio({
      createAudio,
      log,
      sending() {
        const session = entry.session
        if (!session) return true
        const hold = session.isOnHold()
        return !(session.isMuted().audio || hold.local || hold.remote)
      },
      ...(deps.createAudioContext ? { createContext: deps.createAudioContext } : {}),
      ...(deps.MediaStream ? { MediaStreamClass: deps.MediaStream } : {}),
      ...(deps.wait ? { wait: deps.wait } : {}),
    })
  }

  function newEntry(fields) {
    const entry = { session: null, ...fields }
    entry.sound = newSound(entry)
    return entry
  }

  /** Publish the entry's call into the matching state slot. */
  function publish(entry, extra = {}) {
    if (entry === consult) set({ consultation: entry.call, ...extra })
    else if (entry.kind === 'incoming') set({ incoming: entry.call, ...extra })
    else set({ current: entry.call, ...extra })
  }

  function clearRetry() {
    if (retryTimer !== null) timers.clear(retryTimer)
    retryTimer = null
  }

  /** REGISTER failed for another reason (5xx, timeout): JsSIP will not retry until the WebSocket reconnects — we do. */
  function scheduleRegister() {
    clearRetry()
    const delay = REGISTER_RETRY_MS[Math.min(retryAttempt, REGISTER_RETRY_MS.length - 1)]
    retryAttempt += 1
    retryTimer = timers.set(() => {
      retryTimer = null
      if (!stopped && !fatal && ua && !registered) {
        try {
          ua.register()
        } catch {
          scheduleRegister()
        }
      }
    }, delay)
  }

  // --- audio ------------------------------------------------------------------------------------------------------

  function attachRemote(entry, peerconnection) {
    if (!peerconnection?.addEventListener) return
    peerconnection.addEventListener('track', (event) => {
      // A PBX without a=msid in the SDP gives a track without a stream: build one
      const StreamClass = deps.MediaStream ?? (typeof MediaStream === 'function' ? MediaStream : null)
      const stream = event.streams?.[0] ?? (event.track && StreamClass ? new StreamClass([event.track]) : null)
      if (!stream || !live(entry)) return
      entry.sound.setSink(prefs.devices.outputId)
      entry.sound.setSpeaker(levelGain(prefs.levels.speaker))
      entry.sound.playRemote(stream).catch(() => {})
    })
  }

  const audioSender = (entry) => entry?.session?.connection?.getSenders?.().find((item) => item.track?.kind === 'audio') ?? null

  /** Microphone sensitivity on the sending track (not 100% — through the gain). On failure it stays at 100%. */
  function applyMic(entry) {
    if (!entry || entry.kind === 'incoming' || !live(entry)) return Promise.resolve()
    return entry.sound.setMic(audioSender(entry), levelGain(prefs.levels.mic)).catch((error) => {
      log.warn?.('[softphone] microphone sensitivity:', error?.message || error)
    })
  }

  // --- quality (no personal data: stats.js) -----------------------------------------------------------------------

  async function snapshot(entry) {
    const pc = entry?.session?.connection
    if (typeof pc?.getStats !== 'function') return null
    try {
      return summarizeStats(await pc.getStats())
    } catch {
      return null // the connection is already closed
    }
  }

  function watchQuality(entry) {
    if (entry.statsTimer || typeof entry.session?.connection?.getStats !== 'function') return
    const tick = async () => {
      entry.statsTimer = null
      if (!live(entry)) return
      const stats = await snapshot(entry)
      if (!live(entry)) return
      if (stats) {
        entry.stats = stats
        const issues = qualityIssues(stats)
        if (issues.length && !entry.qualityWarned) {
          entry.qualityWarned = true
          log.warn?.(`[softphone] call quality: ${describeIssues(issues, en).join(', ')}`, stats)
        }
      }
      entry.statsTimer = timers.set(tick, STATS_MS)
    }
    entry.statsTimer = timers.set(tick, STATS_MS)
  }

  /** Call summary in the console: the last snapshot (after 'ended' JsSIP has closed the connection already). */
  function logQuality(entry) {
    if (entry.statsTimer) timers.clear(entry.statsTimer)
    entry.statsTimer = null
    if (entry.stats) log.info?.('[softphone] call quality summary', entry.stats)
  }

  // --- call legs --------------------------------------------------------------------------------------------------

  function dispose(entry) {
    entry.cancelTransfer?.()
    if (entry.iceTimer) timers.clear(entry.iceTimer)
    entry.iceTimer = null
    logQuality(entry)
    entry.sound.reset()
  }

  /**
   * A leg ended. The consultation leg: the call stays on hold. The main call: if a consultation is in progress it
   * becomes the call (the caller hung up while the user was consulting); otherwise the line is free.
   */
  function release(entry) {
    if (entry === consult) {
      consult = null
      dispose(entry)
      set({ consultation: null })
      return true
    }
    if (line !== entry) return false
    line = null
    dispose(entry)
    if (consult) {
      const promoted = consult
      consult = null
      promoted.kind = 'current'
      promoted.call = patchCall(promoted.call, { consultation: false })
      line = promoted
      set({ status: promoted.call.held ? 'held' : 'talking', incoming: null, current: promoted.call, consultation: null })
      return true
    }
    set({ status: stopped ? 'off' : idleStatus(), incoming: null, current: null, consultation: null })
    if (fatal && ua) stopUa()
    return true
  }

  function onAccepted(entry) {
    if (!live(entry)) return
    const call = patchCall(entry.call, { answeredAt: iso() })
    entry.call = call
    // Connected — the microphone works: a previous "no access to the microphone" banner is no longer true
    const micOk = get().error?.code === 'mic' ? { error: null } : {}
    if (entry === consult) {
      set({ consultation: call, ...micOk })
    } else if (entry.kind === 'incoming') {
      entry.kind = 'current'
      set({ status: 'talking', incoming: null, current: call, ...micOk })
      report('answer', activityFields(call))
    } else {
      set({ status: call.held ? 'held' : 'talking', current: call, ...micOk })
    }
    entry.resolveAnswer?.()
    emit('answered', call)
    applyMic(entry)
    watchQuality(entry)
  }

  function onEnded(entry, originator) {
    if (!live(entry)) return
    const reason = entry.transferred ? 'transferred' : originator === 'local' ? 'hangup' : 'remote'
    const call = patchCall(entry.call, { endedAt: iso(), reason })
    release(entry)
    report('hangup', activityFields(call))
    emit('ended', call)
  }

  /** Why answering failed, in words (the JsSIP cause is in the 'failed' event). */
  function answerFailure(cause, entry) {
    if (cause === causes.USER_DENIED_MEDIA_ACCESS) return new PhoneError('mic', S.errors[entry.micReason || 'mic'].title)
    if (cause === causes.CANCELED) return new PhoneError('ended', S.ended.alreadyEnded)
    return new PhoneError('failed', S.ended.error)
  }

  /** getUserMedia refused: JsSIP reports this right after 'failed' (USER_DENIED_MEDIA_ACCESS) — refine the banner. */
  function onMicFailed(entry, error) {
    entry.micReason = micReason(error)
    if (get().error?.code === 'mic') set({ error: phoneError(entry.micReason, S) })
  }

  function onFailed(entry, originator, cause) {
    if (!live(entry)) return
    const call = entry.call
    const endedAt = iso()
    if (entry.rejectAnswer && cause === causes.USER_DENIED_MEDIA_ACCESS) {
      // JsSIP reports the reason (no device, busy) with the next event — reject the answer after it
      const reject = entry.rejectAnswer
      queueMicrotask(() => reject(answerFailure(cause, entry)))
    } else {
      entry.rejectAnswer?.(answerFailure(cause, entry))
    }
    release(entry)
    if (entry.kind === 'incoming') {
      if (cause === causes.CANCELED) {
        // The caller hung up, another device answered, or the queue moved on — the PBX records it
        emit('ended', patchCall(call, { endedAt, reason: 'canceled' }))
        return
      }
      if (originator === 'local' && cause === causes.REJECTED) {
        report('hangup', activityFields(call))
        emit('ended', patchCall(call, { endedAt, reason: 'declined' }))
        return
      }
      if (cause === causes.USER_DENIED_MEDIA_ACCESS) set({ error: phoneError(entry.micReason || 'mic', S) })
      report('fail', { ...activityFields(call), outcome: 'error', error: cause })
      emit('failed', patchCall(call, { endedAt, outcome: 'error', cause }))
      return
    }
    // Outgoing (or consultation) call that was not answered
    const outcome = outcomeOfCause(cause)
    if (cause === causes.USER_DENIED_MEDIA_ACCESS) set({ error: phoneError(entry.micReason || 'mic', S) })
    report('fail', { ...activityFields(call), outcome, error: cause })
    emit('failed', patchCall(call, { endedAt, outcome, cause }))
  }

  function onHold(entry, held) {
    if (!live(entry) || entry.call.held === held) return
    entry.call = patchCall(entry.call, { held })
    if (entry === consult) set({ consultation: entry.call })
    else if (entry.kind === 'current') set({ status: held ? 'held' : 'talking', current: entry.call })
    report(held ? 'hold' : 'unhold', activityFields(entry.call))
  }

  function onMuted(entry, muted) {
    if (!live(entry) || entry.call.muted === muted) return
    entry.call = patchCall(entry.call, { muted })
    if (entry.kind !== 'incoming') publish(entry)
  }

  /** Session handlers as one set: incoming — via on(), outgoing — eventHandlers of ua.call (before connect). */
  function handlers(entry) {
    return {
      peerconnection: ({ peerconnection }) => attachRemote(entry, peerconnection),
      icecandidate: ({ ready }) => {
        if (entry.iceTimer || typeof ready !== 'function') return
        entry.iceTimer = timers.set(() => {
          entry.iceTimer = null
          ready()
        }, ICE_GATHERING_MS)
      },
      accepted: () => onAccepted(entry),
      ended: ({ originator }) => onEnded(entry, originator),
      failed: ({ originator, cause }) => onFailed(entry, originator, cause),
      getusermediafailed: (error) => onMicFailed(entry, error),
      hold: ({ originator }) => originator === 'local' && onHold(entry, true),
      unhold: ({ originator }) => originator === 'local' && onHold(entry, false),
      muted: () => onMuted(entry, true),
      unmuted: () => onMuted(entry, false),
    }
  }

  function incomingHeaders(request) {
    const names = Array.isArray(config?.incomingHeaders) ? config.incomingHeaders : []
    const headers = {}
    for (const name of names) {
      const value = header(request, name)
      if (value !== null) headers[name] = value
    }
    return headers
  }

  function onNewSession({ originator, session, request }) {
    if (originator !== 'remote') return // outgoing sessions are set up in dial()
    if (line || consult || stopped) {
      try {
        session.terminate({ status_code: 486, reason_phrase: 'Busy Here' })
      } catch {
        /* already terminated */
      }
      return
    }
    const from = request?.from
    const call = makeCall({
      id: newId(),
      direction: 'in',
      peer: peerNumber(from?.uri?.user),
      peerName: from?.display_name || null,
      headers: incomingHeaders(request),
      sipCallId: request?.call_id || null,
      startedAt: iso(),
    })
    const entry = newEntry({ session, call, kind: 'incoming' })
    line = entry
    for (const [event, handler] of Object.entries(handlers(entry))) session.on(event, handler)
    set({ status: 'ringing', incoming: call })
    report('invite', activityFields(call))
    emit('incoming', call)
  }

  // --- UA ---------------------------------------------------------------------------------------------------------

  function stopUa() {
    const current = ua
    ua = null
    registered = false
    try {
      current?.stop()
    } catch {
      /* already stopped */
    }
  }

  const inCall = () => Boolean(line || consult)

  /**
   * The password was rejected during a call: the UA stays up until the call ends, but must not REGISTER again when the
   * WebSocket reconnects. JsSIP has no public switch for that without sending an un-REGISTER (with the same wrong
   * password), so the internal flag of the pinned 3.13.9 is cleared; the UA is stopped when the call ends (release()).
   */
  function stopAutoRegister(agent) {
    try {
      if (agent._dynConfiguration && typeof agent._dynConfiguration === 'object') agent._dynConfiguration.register = false
    } catch {
      /* a different JsSIP version: the UA is stopped when the call ends anyway */
    }
  }

  function bindUa(agent) {
    agent.on('registered', () => {
      if (agent !== ua) return
      registered = true
      retryAttempt = 0
      clearRetry()
      set({ error: null, ...(inCall() ? {} : { status: 'ready' }) })
      report('register', {})
    })
    agent.on('unregistered', () => {
      if (agent !== ua) return
      const was = registered
      registered = false
      if (stopped) return
      if (!inCall()) set({ status: idleStatus() })
      if (was) report('unregister', {})
    })
    agent.on('registrationFailed', ({ cause, response } = {}) => {
      if (agent !== ua || stopped) return
      registered = false
      const status = response?.status_code
      if (cause === causes.AUTHENTICATION_ERROR || status === 401 || status === 403 || status === 407) {
        fatal = true
        clearRetry()
        report('fail', { error: `register: ${cause || status}` })
        set({ error: errorOf('auth'), ...(inCall() ? {} : { status: 'error' }) })
        if (!inCall()) stopUa()
        else stopAutoRegister(agent)
        return
      }
      set({ error: errorOf(cause === causes.CONNECTION_ERROR ? 'network' : 'pbx'), ...(inCall() ? {} : { status: 'registering' }) })
      if (cause !== causes.CONNECTION_ERROR) scheduleRegister()
    })
    agent.on('disconnected', () => {
      if (agent !== ua || stopped) return
      // The WSS never connected — most often the browser has not accepted the PBX's self-signed certificate: the same
      // "offline" error (code 'network' — "reconnecting", cleared on 'connected'), but with steps and a link
      const link = connected.has(agent) ? null : certPageUrl(config?.wsUri)
      const error = link ? { code: 'network', reason: 'cert', message: S.errors.cert.title, link } : errorOf('network')
      set({ error, ...(inCall() ? {} : { status: idleStatus() }) })
      // Never connected and "Local network" is denied — the likely reason (Chrome 147+, page served from the internet)
      if (connected.has(agent)) return
      lnaState().then((state) => {
        if (state === 'denied' && agent === ua && !stopped && !connected.has(agent)) set({ error: errorOf('lna') })
      })
    })
    agent.on('connected', () => {
      if (agent !== ua || stopped) return
      connected.add(agent)
      const code = get().error?.code
      if (code === 'network' || code === 'lna') set({ error: null })
    })
    agent.on('newRTCSession', onNewSession)
  }

  // --- engine interface -------------------------------------------------------------------------------------------

  async function start(cfg) {
    if (ua) stopUa()
    const run = ++generation // a stop() or a newer start() while JsSIP is loading cancels this one
    config = cfg || {}
    stopped = false
    fatal = false
    registered = false
    retryAttempt = 0
    set({ status: 'registering', error: null, incoming: null, current: null, consultation: null })
    if (!sip) {
      let loaded
      try {
        loaded = await (deps.loadJsSIP ?? loadJsSIP)()
      } catch (error) {
        if (run !== generation) return
        stopped = true
        const reason = isChunkLoadError(error) ? 'newVersion' : 'pbx'
        set({ status: 'error', error: { code: 'pbx', reason, message: S.errors[reason].title } })
        throw new PhoneError('pbx', S.errors[reason].title, { reason, cause: error })
      }
      sip ??= loaded
      causes = sip.C?.causes ?? {}
      if (run !== generation || stopped) return
    }
    try {
      const socket = new sip.WebSocketInterface(config.wsUri)
      // JsSIP writes `transport=ws` into Contact even over WSS. Asterisk 16 then looks for a connection of the same
      // type for requests to the browser (incoming INVITE, BYE, OPTIONS), finds no WS and marks the contact
      // unavailable: incoming calls do not arrive, a remote hangup does not end the call in the browser. Asterisk 22
      // tolerates it. A random user and an `.invalid` host as JsSIP itself does, with transport=wss.
      const secure = /^wss:/i.test(String(config.wsUri))
      const token = () => Math.random().toString(36).slice(2, 10).padEnd(8, '0')
      const agent = new sip.UA({
        ...(secure ? { contact_uri: `sip:${token()}@${token()}.invalid;transport=wss` } : {}),
        sockets: [socket],
        uri: config.sipUri,
        authorization_user: config.authUser || undefined,
        password: config.password,
        display_name: config.displayName || undefined,
        register: true,
        register_expires: Number(config.registerExpires) || 300,
        session_timers: Boolean(config.sessionTimers),
        user_agent: config.userAgent || 'webrtc-softphone',
        connection_recovery_min_interval: 2,
        connection_recovery_max_interval: 30,
      })
      ua = agent
      bindUa(agent)
      agent.start()
    } catch (error) {
      ua = null
      stopped = true
      set({ status: 'error', error: errorOf('pbx') })
      throw new PhoneError('pbx', `${S.errors.pbx.title}: ${error?.message || error}`, { cause: error })
    }
  }

  /** Turn off. A call in progress is dropped; its 'ended' event is sent here (ua.stop() ends the sessions). */
  async function stop() {
    generation += 1
    stopped = true
    clearRetry()
    for (const entry of [consult, line]) {
      if (!entry) continue
      // An answer() in progress would otherwise wait forever: the session events come after the line is gone
      entry.rejectAnswer?.(new PhoneError('ended', S.ended.alreadyEnded))
      dispose(entry)
      const reason = entry.kind === 'incoming' ? 'declined' : 'hangup'
      const call = patchCall(entry.call, { endedAt: iso(), reason })
      if (entry.kind !== 'incoming') report('hangup', activityFields(call))
      emit('ended', call)
    }
    line = null
    consult = null
    if (registered) report('unregister', {})
    stopUa()
    set({ status: 'off', incoming: null, current: null, consultation: null, error: null })
  }

  function answer() {
    const entry = line
    if (!entry || entry.kind !== 'incoming') return Promise.reject(new PhoneError('state', S.errors.noIncoming))
    if (entry.answering) return entry.answering
    entry.answering = new Promise((resolve, reject) => {
      entry.resolveAnswer = resolve
      entry.rejectAnswer = reject
    })
    try {
      entry.session.answer({ mediaConstraints: audioConstraints(prefs.devices.inputId), pcConfig: pcConfig() })
    } catch (error) {
      // The session is no longer answerable (CANCEL arrived before the click) — 'failed' follows by itself
      log.warn?.('[softphone] answer:', error?.message || error)
      entry.answering = null
      return Promise.reject(new PhoneError('state', S.ended.error))
    }
    return entry.answering
  }

  function terminate(entry) {
    try {
      if (entry.kind === 'incoming') entry.session.terminate({ status_code: 486, reason_phrase: 'Busy Here' })
      else entry.session?.terminate()
    } catch {
      // The session is already over but no event came — release the leg ourselves
      onEnded(entry, 'local')
    }
  }

  /** Hang up: during a consultation — the consultation leg (the caller stays on hold); otherwise the call. */
  async function hangup() {
    const entry = consult ?? line
    if (entry) terminate(entry)
  }

  function currentLine() {
    const entry = line
    if (!entry || entry.kind !== 'current' || !entry.session) throw new PhoneError('state', S.errors.noCall)
    return entry
  }

  /** The leg that has the user's attention: the consultation, if any, otherwise the call. */
  function activeLeg() {
    if (consult?.session) return consult
    return currentLine()
  }

  /**
   * REFER and wait for the PBX to report the result in a NOTIFY (requestSucceeded only means the REFER was accepted
   * for processing). `ringing: true` (blind transfer) also takes NOTIFY 180/183 as success: the target is ringing and
   * the PBX owns the call. Asterisk with refer_blind_progress=yes (the default) sends 200 only when the target
   * answers, which may be never if nobody picks up.
   */
  async function refer(entry, target, { ringing = false, ...referOptions } = {}) {
    let timer
    try {
      await new Promise((resolve, reject) => {
        const failed = () => reject(new PhoneError('transfer', S.transfer.failed))
        const progress = (event) => {
          const code = Number(event?.status_line?.status_code ?? event?.status_code)
          if (ringing && (code === 180 || code === 183)) resolve()
        }
        entry.cancelTransfer = () => reject(new PhoneError('ended', S.ended.alreadyEnded))
        timer = timers.set(failed, TRANSFER_TIMEOUT_MS)
        const subscriber = entry.session.refer(target, {
          ...referOptions,
          eventHandlers: { accepted: resolve, progress, failed, requestFailed: failed },
        })
        if (!subscriber) failed()
      })
    } catch (error) {
      throw error instanceof PhoneError ? error : new PhoneError('transfer', S.transfer.failed, { cause: error })
    } finally {
      timers.clear(timer)
      entry.cancelTransfer = null
    }
  }

  function transferNumber(target) {
    const number = transferTarget(target, options.isTransferTarget)
    if (!number) throw new PhoneError('number', S.transfer.invalid)
    return number
  }

  async function blindTransfer(target) {
    const entry = currentLine()
    if (consult) throw new PhoneError('state', S.transfer.consultationActive)
    if (!entry.call.answeredAt) throw new PhoneError('state', S.transfer.unavailable)
    if (entry.cancelTransfer) throw new PhoneError('state', S.transfer.pending)
    const number = transferNumber(target)
    await refer(entry, domainUri(number), { ringing: true })
    if (line === entry) {
      entry.transferred = true
      terminate(entry)
    }
  }

  /** Put the call on hold and call `target` (consultation leg). Resolves with the consultation call. */
  async function attendedTransfer(target) {
    const entry = currentLine()
    if (consult) throw new PhoneError('state', S.transfer.pending)
    if (!entry.call.answeredAt) throw new PhoneError('state', S.transfer.unavailable)
    if (entry.cancelTransfer) throw new PhoneError('state', S.transfer.pending)
    const number = transferNumber(target)
    if (!ua || !registered) throw new PhoneError('connecting', S.errors.notConnected)
    if (!entry.call.held && !entry.session.hold({ useUpdate: false })) throw new PhoneError('state', S.errors.holdUnavailable)
    const call = makeCall({ id: newId(), direction: 'out', peer: number, startedAt: iso(), consultation: true })
    const leg = newEntry({ call, kind: 'consult' })
    consult = leg
    set({ consultation: call })
    report('dial', activityFields(call))
    try {
      leg.session = ua.call(domainUri(number), {
        extraHeaders: headerLines(config?.extraHeaders),
        mediaConstraints: audioConstraints(prefs.devices.inputId),
        pcConfig: pcConfig(),
        eventHandlers: handlers(leg),
      })
    } catch (error) {
      const cause = error?.message || String(error)
      log.warn?.('[softphone] consultation:', cause)
      if (consult === leg) {
        release(leg)
        report('fail', { ...activityFields(call), outcome: 'error', error: cause })
      }
      throw new PhoneError('dial', S.ended.error, { cause: error })
    }
    return call
  }

  /** Connect the held caller with the consultation party (REFER with Replaces); both legs end as 'transferred'. */
  async function completeTransfer() {
    const entry = currentLine()
    const leg = consult
    if (!leg?.session) throw new PhoneError('state', S.transfer.noConsultation)
    if (!leg.call.answeredAt) throw new PhoneError('state', S.transfer.notAnswered)
    if (entry.cancelTransfer) throw new PhoneError('state', S.transfer.pending)
    const target = leg.session.remote_identity?.uri?.toString?.() || domainUri(leg.call.peer)
    await refer(entry, target, { replaces: leg.session })
    // The PBX normally hangs up both legs itself; make sure they are gone (consultation first: see release())
    for (const item of [leg, entry]) {
      if (!live(item)) continue
      item.transferred = true
      terminate(item)
    }
  }

  /** Hang up the consultation leg and resume the held call. Refused while completeTransfer() is waiting for the PBX. */
  async function cancelTransfer() {
    const leg = consult
    if (!leg) throw new PhoneError('state', S.transfer.noConsultation)
    if (line?.cancelTransfer) throw new PhoneError('state', S.transfer.pending)
    terminate(leg)
    const entry = line
    if (entry?.kind === 'current' && entry.call.held) resumeCaller(entry)
  }

  /**
   * Unhold the caller. Right after attendedTransfer() the hold re-INVITE may still be in flight, and JsSIP refuses a
   * new re-INVITE until it completes (unhold() → false): retry a few times instead of leaving the caller on hold.
   */
  function resumeCaller(entry, attempts = RESUME_ATTEMPTS) {
    if (!live(entry) || consult || !entry.call.held) return
    if (entry.session.unhold({ useUpdate: false })) return
    if (attempts > 0) timers.set(() => resumeCaller(entry, attempts - 1), RESUME_RETRY_MS)
    else log.warn?.('[softphone] could not resume the held call')
  }

  async function hold() {
    const entry = currentLine()
    if (consult) throw new PhoneError('state', S.transfer.consultationActive)
    if (!entry.session.hold({ useUpdate: false })) throw new PhoneError('state', S.errors.holdUnavailable)
  }

  async function unhold() {
    const entry = currentLine()
    if (consult) throw new PhoneError('state', S.transfer.consultationActive)
    if (!entry.session.unhold({ useUpdate: false })) throw new PhoneError('state', S.errors.unholdUnavailable)
  }

  async function mute() {
    activeLeg().session.mute({ audio: true })
  }

  async function unmute() {
    activeLeg().session.unmute({ audio: true })
  }

  async function dtmf(digit) {
    const tone = String(digit ?? '')
    if (!DTMF_TONE.test(tone)) throw new PhoneError('dtmf', S.keypad.invalid(tone))
    const entry = activeLeg()
    const info = String(config?.dtmfTransport || '').toLowerCase() === 'info'
    const transportType = info ? sip.C?.DTMF_TRANSPORT?.INFO ?? 'INFO' : sip.C?.DTMF_TRANSPORT?.RFC2833 ?? 'RFC2833'
    try {
      entry.session.sendDTMF(tone, { transportType, duration: 160 })
    } catch (error) {
      log.warn?.('[softphone] dtmf:', error?.message || error)
      throw new PhoneError('dtmf', S.keypad.failed, { cause: error })
    }
  }

  async function dial(number, { headers, data } = {}) {
    if (line || consult) throw new PhoneError('busy', S.errors.busy)
    if (!ua || !registered) throw new PhoneError('connecting', S.errors.notConnected)
    const target = normalize(number)
    if (!target) throw new PhoneError('number', S.dial.invalid)
    let custom
    let lines
    try {
      custom = headerLines(headers)
      lines = [...headerLines(config?.extraHeaders), ...custom]
    } catch (error) {
      throw new PhoneError('header', error.message, { cause: error })
    }
    const call = makeCall({ id: newId(), direction: 'out', peer: target, headers: headerMap(custom), startedAt: iso(), data: data ?? null })
    const entry = newEntry({ call, kind: 'current' })
    line = entry
    // Report first: a backend should know where the call comes from before the PBX reports it
    report('dial', activityFields(call))
    set({ status: 'talking', current: call })
    try {
      entry.session = ua.call(domainUri(target), {
        extraHeaders: lines,
        mediaConstraints: audioConstraints(prefs.devices.inputId),
        pcConfig: pcConfig(),
        eventHandlers: handlers(entry),
      })
    } catch (error) {
      // The INVITE did not go out (bad target, no WebRTC): the caller of dial() gets the rejection; no 'failed' event
      // (the reason would be shown twice); the backend gets 'fail' (this was not an attempt)
      const cause = error?.message || String(error)
      log.warn?.('[softphone] dial:', cause)
      if (line === entry) {
        release(entry)
        report('fail', { ...activityFields(call), outcome: 'error', error: cause })
      }
      throw new PhoneError('dial', S.ended.error, { cause: error })
    }
    return call
  }

  /**
   * The selected microphone and speaker (preferences.devices) — now, during the call: replaceTrack and setSinkId.
   * `{ input: false }` — only the speaker (a new speaker must not re-open the microphone), `{ output: false }` — only
   * the microphone. On failure — a rejection with the reason: the call continues on the previous microphone.
   */
  async function applyDevices({ input = true, output = true } = {}) {
    if (output) for (const entry of [line, consult]) entry?.sound.setSink(prefs.devices.outputId)
    if (!input) return
    const legs = [line, consult].filter((entry) => entry && entry.kind !== 'incoming')
    const switchFailed = (error) => new PhoneError('mic', S.devices.switchFailed(S.errors[micReason(error)].title), { cause: error })
    for (const entry of legs) {
      const pc = entry.session?.connection
      if (!pc?.getSenders) continue
      let stream
      try {
        stream = await getUserMedia(audioConstraints(prefs.devices.inputId))
      } catch (error) {
        throw switchFailed(error)
      }
      const track = stream.getAudioTracks?.()[0]
      const sender = pc.getSenders().find((item) => item.track?.kind === 'audio')
      if (!track || !sender || !live(entry)) {
        stream.getTracks?.().forEach((t) => t.stop())
        continue
      }
      // The new microphone keeps the same sensitivity; the previous track is stopped, the new one at the end of the call
      try {
        await entry.sound.replaceMic(sender, track, levelGain(prefs.levels.mic))
      } catch (error) {
        throw switchFailed(error)
      }
    }
  }

  /** Speaker volume and microphone sensitivity (preferences.levels) — now, during the call. Never throws. */
  async function applyLevels() {
    const legs = [line, consult].filter(Boolean)
    await Promise.all(
      legs.flatMap((entry) => [
        entry.sound.setSpeaker(levelGain(prefs.levels.speaker)).catch(() => {}),
        entry.kind !== 'incoming' && entry.call.answeredAt ? applyMic(entry) : undefined,
      ]),
    )
  }

  /** Quality snapshot of the active leg (stats.js) or null — no call, or the browser gave no statistics. */
  async function stats() {
    const entry = consult ?? line
    if (!entry || entry.kind === 'incoming') return null
    const fresh = await snapshot(entry)
    if (fresh && live(entry)) entry.stats = fresh
    return fresh ?? entry.stats ?? null
  }

  /** Check the microphone while the softphone is on: works — the 'mic' error is cleared; fails — the reason. */
  async function checkMic() {
    let stream
    try {
      stream = await getUserMedia(audioConstraints(prefs.devices.inputId))
    } catch (error) {
      const reason = micReason(error)
      set({ error: phoneError(reason, S) })
      throw new PhoneError('mic', S.errors[reason].title, { reason, cause: error })
    }
    stream?.getTracks?.().forEach((track) => track.stop())
    if (get().error?.code === 'mic') set({ error: null })
  }

  return {
    start,
    stop,
    answer,
    hangup,
    hold,
    unhold,
    mute,
    unmute,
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
  }
}
