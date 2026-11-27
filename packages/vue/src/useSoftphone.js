import { getCurrentScope, onScopeDispose, shallowRef } from 'vue'

/**
 * Reactive view of a phone created with createPhone(): `state` (getState() snapshot), `messages` (current locale),
 * `preferences` (devices and levels). Listeners are removed when the calling component or effect scope is disposed.
 *
 *   const { state, messages } = useSoftphone(phone)
 *   watch(() => state.value.status, ...)
 */
export function useSoftphone(phone) {
  if (!phone?.getState) throw new TypeError('useSoftphone: pass a phone created with createPhone()')
  const state = shallowRef(phone.getState())
  const messages = shallowRef({ ...phone.messages })
  const preferences = shallowRef(phone.preferences.snapshot())
  const offs = [
    phone.subscribe((next) => (state.value = next)),
    phone.on('locale', (next) => (messages.value = { ...next })),
    phone.preferences.subscribe((next) => (preferences.value = next)),
  ]
  const stop = () => offs.splice(0).forEach((off) => off())
  if (getCurrentScope()) onScopeDispose(stop)
  return { phone, state, messages, preferences, stop }
}
