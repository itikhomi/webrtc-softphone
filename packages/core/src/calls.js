/**
 * The call object shared by all engines, plus small helpers: target validation, JsSIP cause → outcome, microphone
 * failure → reason, duration formatting.
 *
 * Call = {
 *   id,                       local id (unique per call in this tab)
 *   direction: 'in' | 'out',
 *   peer,                     remote number or user part as received / dialed
 *   peerName,                 display name from the INVITE (incoming) or null
 *   headers,                  { [name]: value } — the INVITE headers listed in config.incomingHeaders (incoming)
 *                             or the custom headers sent with the INVITE (outgoing)
 *   sipCallId,                SIP Call-ID when the engine knows it
 *   startedAt, answeredAt,    ISO timestamps (answeredAt is null until the call is connected)
 *   held, muted,              local hold and microphone mute
 *   consultation,             true for the second leg of an attended transfer
 *   data,                     whatever the application passed to call(target, { data })
 * }
 * Call objects are frozen: every change produces a new object, so UI code can compare references.
 * 'ended' and 'failed' events receive the call with `endedAt` and either `reason` ('hangup' | 'remote' | 'canceled'
 * | 'declined' | 'transferred') or `outcome` ('busy' | 'noAnswer' | 'rejected' | 'canceled' | 'error') and `cause`.
 */

const EMPTY = Object.freeze({})

export function newCallId() {
  const crypto = globalThis.crypto
  if (typeof crypto?.randomUUID === 'function') return crypto.randomUUID()
  return `call-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

export function makeCall(fields) {
  const call = {
    peerName: null,
    headers: EMPTY,
    sipCallId: null,
    answeredAt: null,
    held: false,
    muted: false,
    consultation: false,
    data: null,
    ...fields,
  }
  if (call.headers !== EMPTY) call.headers = Object.freeze({ ...call.headers })
  return Object.freeze(call)
}

export const patchCall = (call, changes) => (call ? Object.freeze({ ...call, ...changes }) : call)

/**
 * Fields of an activity report (createPhone({ onActivity })) for a call: what a backend needs to correlate the call
 * with PBX records. Empty values are left out by the event queue.
 */
export function activityFields(call) {
  if (!call) return {}
  const fields = {
    callId: call.id,
    direction: call.direction === 'out' ? 'outbound' : 'inbound',
    peer: call.peer,
    sipCallId: call.sipCallId,
    headers: call.headers && Object.keys(call.headers).length ? call.headers : null,
    data: call.data,
    consultation: call.consultation || null,
  }
  for (const key of Object.keys(fields)) if (fields[key] === null || fields[key] === undefined || fields[key] === '') delete fields[key]
  return fields
}

const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/

/**
 * Custom SIP headers → JsSIP extraHeaders lines. Accepts { Name: value } or ['Name: value']; names must be tokens and
 * values must not contain CR/LF (no header injection). Throws TypeError on invalid input.
 */
export function headerLines(headers) {
  if (!headers) return []
  const entries = Array.isArray(headers)
    ? headers.map((line) => {
        const text = String(line)
        const colon = text.indexOf(':')
        if (colon <= 0) throw new TypeError(`Invalid SIP header: ${text}`)
        return [text.slice(0, colon).trim(), text.slice(colon + 1).trim()]
      })
    : Object.entries(headers)
  return entries.map(([name, value]) => {
    const text = String(value ?? '')
    if (!HEADER_NAME.test(name)) throw new TypeError(`Invalid SIP header name: ${name}`)
    if (/[\r\n]/.test(text)) throw new TypeError(`Invalid SIP header value for ${name}`)
    return `${name}: ${text}`
  })
}

/** { Name: value } of custom headers (for call.headers of an outgoing call). */
export function headerMap(lines) {
  const map = {}
  for (const line of lines) {
    const colon = line.indexOf(':')
    map[line.slice(0, colon)] = line.slice(colon + 1).trim()
  }
  return map
}

/** Remote party as text: trimmed user part, '' when missing. */
export function peerNumber(raw) {
  if (raw === null || raw === undefined) return ''
  return String(raw).trim()
}

/** Withheld caller ID: anonymous, unknown, empty. */
export const isHiddenNumber = (value) => !value || /^(anonymous|unknown|unavailable|restricted|private)$/i.test(String(value))

const SIP_URI = /^sips?:[^@\s]+@[^\s]+$/i

/**
 * Default dial-target normalizer: a SIP URI as is; a number in E.164 (`+` and 7–15 digits) or a dial string of
 * digits with optional leading `*`/`#` (extensions, feature codes like `*43`, national numbers) with spaces, dots,
 * dashes and parentheses removed; anything else → null. Pass `normalizeNumber` to createPhone for local rules.
 */
export function dialTarget(value) {
  const text = String(value ?? '').trim()
  if (!text) return null
  if (SIP_URI.test(text)) return text
  const compact = text.replace(/[\s().-]/g, '')
  if (/^\+\d{7,15}$/.test(compact)) return compact
  if (/^[*#]?\d[\d*#]{1,19}$/.test(compact)) return compact
  return null
}

/**
 * Transfer target: a short extension (2–6 digits) is always accepted; a longer number (up to 16 digits) only when
 * `isTransferTarget(number)` says it is a known internal number. External numbers, URIs and feature codes are refused,
 * so a transfer cannot be turned into an outbound call by mistake.
 */
export function transferTarget(value, isTransferTarget) {
  const number = String(value ?? '').trim()
  if (/^\d{2,6}$/.test(number)) return number
  return /^\d{1,16}$/.test(number) && isTransferTarget?.(number) ? number : null
}

/**
 * JsSIP failure cause of an outgoing call → outcome. Busy, no answer, rejected are answers of the remote side;
 * a call the user cancelled before the answer is 'canceled'; anything else is a telephony error.
 */
const OUTCOME_BY_CAUSE = {
  Busy: 'busy',
  Rejected: 'rejected',
  'No Answer': 'noAnswer',
  Unavailable: 'noAnswer',
  Expires: 'noAnswer',
  Canceled: 'canceled',
  Terminated: 'canceled',
}
export function outcomeOfCause(cause) {
  return OUTCOME_BY_CAUSE[cause] ?? 'error'
}

/**
 * getUserMedia failure → reason: no permission ('mic'), no device ('micMissing'), device busy ('micBusy').
 * OverconstrainedError means the selected device is gone (constraints are `ideal`, but older browsers may still say so).
 */
export function micReason(error) {
  const name = error?.name || ''
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError' || name === 'OverconstrainedError') return 'micMissing'
  if (name === 'NotReadableError' || name === 'TrackStartError' || name === 'AbortError') return 'micBusy'
  return 'mic'
}

const CODE_BY_REASON = { disabled: 'off', config: 'network', micMissing: 'mic', micBusy: 'mic' }

/** State error for a reason: { code, reason, message } (message from the message catalog). */
export function phoneError(reason, messages) {
  const code = CODE_BY_REASON[reason] ?? reason
  return { code, reason, message: messages?.errors?.[reason]?.title ?? reason }
}

/** 75 000 ms → "01:15", 3 723 000 → "1:02:03". */
export function formatDuration(ms) {
  const total = Math.max(0, Math.floor((Number(ms) || 0) / 1000))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  const pad = (n) => String(n).padStart(2, '0')
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`
}
