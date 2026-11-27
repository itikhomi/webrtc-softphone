/**
 * Softphone preferences kept in the browser:
 * - devices — selected microphone and speaker (deviceId from enumerateDevices; '' — the system default). Stored per
 *   browser profile: a headset belongs to the computer, not to the person.
 * - levels — speaker volume and microphone sensitivity in percent. Stored per profile (`useProfile(userId)`): when
 *   several people share a computer, each has their own voice and their own headset settings. Without a profile the
 *   levels live in memory only.
 *
 *   const prefs = createPreferences({ key: 'my-app.softphone' })
 *   prefs.useProfile(user.id)
 *   prefs.setLevels({ speaker: 150 })
 *   prefs.subscribe((value) => ...)
 *
 * Speaker volume goes up to 200% (above 100% audio is routed through WebAudio: <audio>.volume stops at 1.0);
 * microphone sensitivity starts at 25%: at zero the other party would hear nothing without a "muted" indication.
 */
export const LEVEL_RANGE = Object.freeze({
  speaker: Object.freeze({ min: 0, max: 200, step: 5 }),
  mic: Object.freeze({ min: 25, max: 200, step: 5 }),
})
export const LEVEL_DEFAULT = 100
export const DEFAULT_KEY = 'webrtc-softphone'

export function clampLevel(kind, value) {
  const range = LEVEL_RANGE[kind]
  const number = typeof value === 'string' && value.trim() !== '' ? Number(value) : value
  if (!range || typeof number !== 'number' || !Number.isFinite(number)) return LEVEL_DEFAULT
  const steps = Math.round((number - range.min) / range.step)
  return Math.min(range.max, Math.max(range.min, range.min + steps * range.step))
}

/** Percent → gain factor (100% → 1). */
export const levelGain = (percent) => {
  const number = Number(percent)
  return Number.isFinite(number) ? Math.max(0, number) / 100 : 1
}

/**
 * getUserMedia constraints for the selected microphone: `ideal`, not `exact` — if the headset is unplugged or plugged
 * into another port, the browser falls back to the default microphone instead of failing every call with
 * OverconstrainedError. When the headset comes back, it is used again.
 */
export function audioConstraints(inputId = '') {
  return { audio: inputId ? { deviceId: { ideal: inputId } } : true, video: false }
}

function defaultStorage(kind) {
  try {
    return typeof window !== 'undefined' ? window[kind] ?? null : null
  } catch {
    return null // storage blocked (privacy settings, sandboxed iframe)
  }
}

function read(storage, key) {
  try {
    const raw = storage?.getItem(key)
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

function write(storage, key, value) {
  try {
    if (value === null) storage?.removeItem(key)
    else storage?.setItem(key, JSON.stringify(value))
  } catch {
    /* quota exceeded or storage blocked: the preference lasts until reload */
  }
}

export function createPreferences({ storage = defaultStorage('localStorage'), key = DEFAULT_KEY } = {}) {
  const devicesKey = `${key}.devices`
  const levelsKey = (profile) => `${key}.levels.${profile}`
  const listeners = new Set()

  const savedDevices = read(storage, devicesKey)
  const devices = {
    inputId: typeof savedDevices?.inputId === 'string' ? savedDevices.inputId : '',
    outputId: typeof savedDevices?.outputId === 'string' ? savedDevices.outputId : '',
  }
  const levels = { speaker: LEVEL_DEFAULT, mic: LEVEL_DEFAULT }
  let profile = null

  const snapshot = () => ({ devices: { ...devices }, levels: { ...levels }, profile })
  function notify() {
    const value = snapshot()
    for (const listener of [...listeners]) listener(value)
  }

  function setDevices(patch = {}) {
    let changed = false
    for (const name of ['inputId', 'outputId']) {
      if (name in patch && typeof patch[name] === 'string' && devices[name] !== patch[name]) {
        devices[name] = patch[name]
        changed = true
      }
    }
    if (!changed) return
    write(storage, devicesKey, devices.inputId || devices.outputId ? { ...devices } : null)
    notify()
  }

  function saveLevels() {
    if (!profile) return
    const isDefault = levels.speaker === LEVEL_DEFAULT && levels.mic === LEVEL_DEFAULT
    write(storage, levelsKey(profile), isDefault ? null : { ...levels })
  }

  function setLevels(patch = {}) {
    let changed = false
    for (const kind of ['speaker', 'mic']) {
      if (!(kind in patch)) continue
      const next = clampLevel(kind, patch[kind])
      if (levels[kind] !== next) {
        levels[kind] = next
        changed = true
      }
    }
    if (!changed) return
    saveLevels()
    notify()
  }

  /** Switch to the levels of another person (sign-in, user change); null — 100% without saving. */
  function useProfile(id) {
    profile = id === null || id === undefined || id === '' ? null : String(id)
    const saved = profile ? read(storage, levelsKey(profile)) : null
    levels.speaker = clampLevel('speaker', saved?.speaker ?? LEVEL_DEFAULT)
    levels.mic = clampLevel('mic', saved?.mic ?? LEVEL_DEFAULT)
    notify()
  }

  function subscribe(listener) {
    listeners.add(listener)
    return () => listeners.delete(listener)
  }

  return {
    devices,
    levels,
    get profile() {
      return profile
    },
    setDevices,
    setLevels,
    useProfile,
    subscribe,
    snapshot,
  }
}

/**
 * "The softphone was on in this tab" — sessionStorage survives a reload of the tab, but not closing it. After a reload
 * the application turns the softphone back on; otherwise the user would silently stop receiving calls.
 */
export function createActiveFlag({ storage = defaultStorage('sessionStorage'), key = `${DEFAULT_KEY}.active` } = {}) {
  return {
    set(active) {
      try {
        if (active) storage?.setItem(key, '1')
        else storage?.removeItem(key)
      } catch {
        /* storage blocked: after a reload the user turns the softphone on again */
      }
    },
    get() {
      try {
        return storage?.getItem(key) === '1'
      } catch {
        return false
      }
    },
  }
}
