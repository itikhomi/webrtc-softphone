import en from './en.js'
import ru from './ru.js'

/** Built-in catalogs. Add your own by passing `messages` to createPhone (merged over English). */
export const catalogs = Object.freeze({ en, ru })

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

function merge(base, override) {
  if (!isPlainObject(override)) return base
  const result = { ...base }
  for (const [key, value] of Object.entries(override)) {
    result[key] = isPlainObject(value) && isPlainObject(base?.[key]) ? merge(base[key], value) : value
  }
  return result
}

/**
 * Message catalog for a locale ('en', 'ru'; unknown → English) with optional overrides merged on top:
 *   resolveMessages('ru', { off: { start: 'Включить телефон' } })
 */
export function resolveMessages(locale = 'en', overrides = null) {
  const base = catalogs[String(locale || 'en').toLowerCase().split('-')[0]] ?? en
  return merge(locale === 'en' || base === en ? base : merge(en, base), overrides)
}

export { en, ru }
