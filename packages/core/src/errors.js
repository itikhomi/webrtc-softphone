/**
 * Error thrown by phone commands and engines.
 *
 * `code` is machine-readable and stable: it matches `state.error.code` for state errors ('mic', 'network', 'auth',
 * 'lna', 'pbx', 'off') or names the reason a command was refused ('state', 'busy', 'number', 'transfer', 'dtmf',
 * 'connecting', 'ended', 'failed', 'dial'). `message` is human-readable and localized.
 */
export class PhoneError extends Error {
  constructor(code, message, { reason, cause } = {}) {
    super(message || code, cause === undefined ? undefined : { cause })
    this.name = 'PhoneError'
    this.code = code
    if (reason) this.reason = reason
  }
}
