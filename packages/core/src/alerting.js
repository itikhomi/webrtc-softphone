/**
 * Incoming call alert. The user may be in another window, so there are three channels: a ring tone, a system
 * notification, and the tab title (the UI sets the title).
 *
 * - The ring tone is synthesized with Web Audio (no audio file: CSP and deployments do not get in the way). The browser
 *   mutes audio without a user gesture, so prime() is called from the "turn on" click (a gesture) and wakes the
 *   AudioContext; ring() tries to resume a suspended context itself.
 * - The notification is shown only when the tab is not visible, and never contains the number: the OS keeps
 *   notification history for a long time, and a phone number is personal data.
 * - The ring tone plays on the speaker selected for calls (AudioContext.setSinkId, Chrome 110+) when supported.
 */
const PATTERN_MS = 3_000 // cycle: two 0.4 s beeps, then a pause
const BEEPS = [0, 0.6] // beep start offsets within the cycle, seconds
const BEEP_S = 0.4
const FREQUENCIES = [440, 480]
const VOLUME = 0.12

function defaultContextClass() {
  if (typeof window === 'undefined') return null
  return window.AudioContext || window.webkitAudioContext || null
}

export function createAlerting({
  AudioContextClass = defaultContextClass(),
  NotificationClass = typeof Notification === 'undefined' ? null : Notification,
  schedule = (fn, ms) => setInterval(fn, ms),
  cancel = (id) => clearInterval(id),
  isVisible = () => typeof document !== 'undefined' && document.visibilityState === 'visible' && document.hasFocus?.() !== false,
  focus = () => window.focus?.(),
  text = { title: 'Incoming call', body: 'Answer in the softphone window.' },
  tag = 'webrtc-softphone-incoming',
} = {}) {
  let context = null
  let timer = null
  let notification = null
  let sinkId = ''
  let messages = text

  function audio() {
    if (!context && AudioContextClass) {
      try {
        context = new AudioContextClass()
        if (sinkId && typeof context.setSinkId === 'function') context.setSinkId(sinkId).catch(() => {})
      } catch {
        context = null
      }
    }
    return context
  }

  /** User gesture: wake the audio and ask for notification permission (once). */
  function prime() {
    audio()?.resume?.()?.catch?.(() => {})
    try {
      if (NotificationClass?.permission === 'default') NotificationClass.requestPermission?.()?.catch?.(() => {})
    } catch {
      /* old browser: no notifications */
    }
  }

  function beep(ctx, at) {
    for (const frequency of FREQUENCIES) {
      const oscillator = ctx.createOscillator()
      const gain = ctx.createGain()
      oscillator.frequency.value = frequency
      gain.gain.setValueAtTime(0, at)
      gain.gain.linearRampToValueAtTime(VOLUME, at + 0.02)
      gain.gain.setValueAtTime(VOLUME, at + BEEP_S - 0.02)
      gain.gain.linearRampToValueAtTime(0, at + BEEP_S)
      oscillator.connect(gain)
      gain.connect(ctx.destination)
      oscillator.start(at)
      oscillator.stop(at + BEEP_S)
    }
  }

  function cycle() {
    const ctx = audio()
    if (!ctx) return
    if (ctx.state === 'suspended') ctx.resume?.()?.catch?.(() => {})
    const start = ctx.currentTime + 0.05
    for (const offset of BEEPS) beep(ctx, start + offset)
  }

  function ring(on) {
    if (!on) {
      if (timer !== null) cancel(timer)
      timer = null
      return
    }
    if (timer !== null) return
    cycle()
    timer = schedule(cycle, PATTERN_MS)
  }

  function notify() {
    if (!NotificationClass || NotificationClass.permission !== 'granted' || isVisible()) return
    close()
    try {
      notification = new NotificationClass(messages.title, { body: messages.body, tag, requireInteraction: true, silent: true })
      notification.onclick = () => {
        focus()
        close()
      }
    } catch {
      notification = null
    }
  }

  function close() {
    try {
      notification?.close?.()
    } catch {
      /* already closed */
    }
    notification = null
  }

  function setOutput(deviceId) {
    sinkId = deviceId || ''
    if (context && typeof context.setSinkId === 'function') context.setSinkId(sinkId).catch(() => {})
  }

  /** Notification text: { title, body } (follows the phone's locale). */
  function setText(next) {
    if (next?.title) messages = { title: next.title, body: next.body ?? '' }
  }

  /** Release the audio context for good (phone.destroy()). */
  function dispose() {
    ring(false)
    close()
    const ctx = context
    context = null
    try {
      ctx?.close?.()?.catch?.(() => {})
    } catch {
      /* already closed */
    }
  }

  return {
    prime,
    ring,
    notify,
    close,
    setOutput,
    setText,
    dispose,
    get ringing() {
      return timer !== null
    },
  }
}
