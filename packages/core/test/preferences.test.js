import { describe, expect, it, vi } from 'vitest'
import { audioConstraints, clampLevel, createActiveFlag, createPreferences, LEVEL_RANGE, levelGain } from '../src/preferences.js'
import { memoryStorage } from './fakes.js'

describe('devices', () => {
  it('are kept per browser and restored', () => {
    const storage = memoryStorage()
    const prefs = createPreferences({ storage, key: 'app' })
    expect(prefs.devices).toEqual({ inputId: '', outputId: '' })
    prefs.setDevices({ inputId: 'mic-1' })
    expect(JSON.parse(storage.getItem('app.devices'))).toEqual({ inputId: 'mic-1', outputId: '' })
    expect(createPreferences({ storage, key: 'app' }).devices.inputId).toBe('mic-1')
    prefs.setDevices({ inputId: '' })
    expect(storage.getItem('app.devices')).toBeNull()
  })

  it('ignores non-string ids and garbage in storage', () => {
    const storage = memoryStorage({ 'app.devices': '{"inputId": 5, "outputId": "spk"}' })
    const prefs = createPreferences({ storage, key: 'app' })
    expect(prefs.devices).toEqual({ inputId: '', outputId: 'spk' })
    prefs.setDevices({ inputId: 42 })
    expect(prefs.devices.inputId).toBe('')
    expect(createPreferences({ storage: memoryStorage({ 'app.devices': '{broken' }), key: 'app' }).devices.inputId).toBe('')
  })
})

describe('levels — per person', () => {
  it('each profile has its own levels; switching reads them', () => {
    const storage = memoryStorage()
    const prefs = createPreferences({ storage, key: 'app' })
    prefs.useProfile('u1')
    prefs.setLevels({ speaker: 150, mic: 80 })
    expect(JSON.parse(storage.getItem('app.levels.u1'))).toEqual({ speaker: 150, mic: 80 })
    prefs.useProfile('u2')
    expect(prefs.levels).toEqual({ speaker: 100, mic: 100 })
    prefs.useProfile('u1')
    expect(prefs.levels).toEqual({ speaker: 150, mic: 80 })
  })

  it('back to 100% and 100% — the record is removed', () => {
    const storage = memoryStorage()
    const prefs = createPreferences({ storage, key: 'app' })
    prefs.useProfile('u1')
    prefs.setLevels({ speaker: 120 })
    prefs.setLevels({ speaker: 100 })
    expect(storage.getItem('app.levels.u1')).toBeNull()
  })

  it('without a profile — in memory only', () => {
    const storage = memoryStorage()
    const prefs = createPreferences({ storage, key: 'app' })
    prefs.setLevels({ speaker: 120 })
    expect(prefs.levels.speaker).toBe(120)
    expect(storage.size).toBe(0)
  })

  it('garbage in storage is clamped into range (speaker 0–200, mic 25–200), broken JSON → 100%', () => {
    const storage = memoryStorage({ 'app.levels.u1': '{"speaker": 999, "mic": 1}', 'app.levels.u2': '{oops' })
    const prefs = createPreferences({ storage, key: 'app' })
    prefs.useProfile('u1')
    expect(prefs.levels).toEqual({ speaker: 200, mic: 25 })
    prefs.useProfile('u2')
    expect(prefs.levels).toEqual({ speaker: 100, mic: 100 })
  })

  it.each(['', false, null, 'abc'])('a non-numeric saved level %j falls back to the default', (value) => {
    const prefs = createPreferences({ storage: memoryStorage({ 'app.levels.u1': JSON.stringify({ speaker: value, mic: value }) }), key: 'app' })
    prefs.useProfile('u1')
    expect(prefs.levels).toEqual({ speaker: 100, mic: 100 })
  })

  it('subscribers see every change; unsubscribe stops it', () => {
    const prefs = createPreferences({ storage: memoryStorage() })
    const listener = vi.fn()
    const off = prefs.subscribe(listener)
    prefs.setLevels({ mic: 150 })
    expect(listener).toHaveBeenLastCalledWith(expect.objectContaining({ levels: { speaker: 100, mic: 150 } }))
    prefs.setLevels({ mic: 150 }) // no change, no notification
    expect(listener).toHaveBeenCalledTimes(1)
    off()
    prefs.setDevices({ outputId: 'spk' })
    expect(listener).toHaveBeenCalledTimes(1)
  })

  it('unavailable storage (private mode, policy) — reads and writes do not throw', () => {
    const broken = {
      getItem: () => {
        throw new Error('SecurityError')
      },
      setItem: () => {
        throw new Error('QuotaExceededError')
      },
      removeItem: () => {
        throw new Error('SecurityError')
      },
    }
    const prefs = createPreferences({ storage: broken })
    expect(() => {
      prefs.useProfile('u1')
      prefs.setLevels({ speaker: 50 })
      prefs.setDevices({ inputId: 'x' })
    }).not.toThrow()
    expect(prefs.levels.speaker).toBe(50)
    const flag = createActiveFlag({ storage: broken })
    expect(() => flag.set(true)).not.toThrow()
    expect(flag.get()).toBe(false)
  })
})

describe('helpers', () => {
  it('percent → gain; slider ranges; clamping to steps', () => {
    expect(levelGain(150)).toBe(1.5)
    expect(levelGain('x')).toBe(1)
    expect(levelGain(-10)).toBe(0)
    expect(LEVEL_RANGE.mic.min).toBe(25)
    expect(clampLevel('speaker', 137.4)).toBe(135)
    expect(clampLevel('speaker', '150')).toBe(150)
    expect(clampLevel('nope', 50)).toBe(100)
  })

  it('microphone constraints are ideal, so an unplugged headset falls back to the default', () => {
    expect(audioConstraints('')).toEqual({ audio: true, video: false })
    expect(audioConstraints('mic-2')).toEqual({ audio: { deviceId: { ideal: 'mic-2' } }, video: false })
  })

  it('active flag survives in sessionStorage', () => {
    const storage = memoryStorage()
    const flag = createActiveFlag({ storage, key: 'k' })
    flag.set(true)
    expect(storage.getItem('k')).toBe('1')
    expect(createActiveFlag({ storage, key: 'k' }).get()).toBe(true)
    flag.set(false)
    expect(flag.get()).toBe(false)
  })
})
