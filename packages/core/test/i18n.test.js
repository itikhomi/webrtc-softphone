import { describe, expect, it } from 'vitest'
import { catalogs, resolveMessages } from '../src/i18n/index.js'
import en from '../src/i18n/en.js'
import ru from '../src/i18n/ru.js'

/** Every key with the type of its value: 'string', 'function', 'array' or nested keys. */
function shape(value, path = '') {
  if (typeof value === 'function') return [[path, 'function']]
  if (Array.isArray(value)) return [[path, `array:${value.length}`]]
  if (value && typeof value === 'object') return Object.entries(value).flatMap(([key, child]) => shape(child, path ? `${path}.${key}` : key))
  return [[path, typeof value]]
}

describe('message catalogs', () => {
  it('Russian has exactly the keys and value types of English', () => {
    expect(shape(ru)).toEqual(shape(en))
  })

  it('functions produce text in both languages', () => {
    for (const catalog of Object.values(catalogs)) {
      expect(catalog.head.ringing('1002')).toContain('1002')
      expect(catalog.devices.switchFailed('X')).toContain('X')
      expect(catalog.keypad.invalid('x')).toContain('x')
    }
  })

  it('English has no Cyrillic, every Russian string is translated', () => {
    const texts = (catalog) => shape(catalog).map(([path]) => path.split('.').reduce((node, key) => node[key], catalog))
    const strings = (catalog) => texts(catalog).flatMap((value) => (typeof value === 'function' ? [value('1')] : Array.isArray(value) ? value : [value]))
    expect(strings(en).filter((text) => /[А-Яа-яЁё]/.test(text))).toEqual([])
    const untranslated = strings(ru).filter((text, index) => text === strings(en)[index] && /[A-Za-z]{4,}/.test(text))
    expect(untranslated).toEqual([])
  })

  it('resolveMessages: unknown locale → English, regional tags → language, overrides merged deeply', () => {
    expect(resolveMessages('de').off.start).toBe('Turn on')
    expect(resolveMessages('ru-RU').off.start).toBe('Включить')
    const custom = resolveMessages('en', { off: { start: 'Go online' } })
    expect(custom.off).toEqual({ ...en.off, start: 'Go online' })
    expect(custom.errors).toBe(en.errors)
  })
})
