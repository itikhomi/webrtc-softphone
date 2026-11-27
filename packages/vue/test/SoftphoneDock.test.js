import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { createPhone, createPreferences } from 'webrtc-softphone'
import SoftphoneDock from '../src/SoftphoneDock.vue'
import SimulatorPanel from '../src/SimulatorPanel.vue'
import { memoryStorage } from '../../core/test/fakes.js'

const wrappers = []
const phones = []

function makePhone(options = {}) {
  const phone = createPhone({
    config: { mode: 'sim', sim: { registerMs: 10, ringMs: 50, transferMs: 20, incomingRingMs: 5_000 } },
    alerting: false,
    singleTab: false,
    persistActive: false,
    guardUnload: false,
    preferences: createPreferences({ storage: memoryStorage() }),
    deps: { engines: { sim: { createAudioContext: null } } },
    ...options,
  })
  phones.push(phone)
  return phone
}

function mountDock(phone, props = {}) {
  const wrapper = mount(SoftphoneDock, { props: { phone, expanded: true, ...props }, attachTo: document.body })
  wrappers.push(wrapper)
  return wrapper
}

async function online(phone) {
  await phone.register()
  await vi.advanceTimersByTimeAsync(10)
  await flushPromises()
}

const text = (wrapper) => wrapper.text().replace(/\s+/g, ' ')

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(async () => {
  wrappers.splice(0).forEach((wrapper) => wrapper.unmount())
  await Promise.all(phones.splice(0).map((phone) => phone.destroy()))
  vi.useRealTimers()
  document.title = ''
})

describe('SoftphoneDock', () => {
  it('off → turn on → online with the dial field and the simulator badge', async () => {
    const phone = makePhone()
    const wrapper = mountDock(phone)
    expect(text(wrapper)).toContain('Softphone is off')
    await wrapper.get('[data-sp-start]').trigger('click')
    await flushPromises()
    expect(text(wrapper)).toContain('connecting to the PBX')
    await vi.advanceTimersByTimeAsync(10)
    await flushPromises()
    expect(text(wrapper)).toContain('Softphone is online')
    expect(text(wrapper)).toContain('Simulator')
    expect(wrapper.find('[data-sp-number]').exists()).toBe(true)
  })

  it('incoming call: collapsed header with Answer and Decline; answer → call controls; hang up → online', async () => {
    const phone = makePhone()
    const wrapper = mountDock(phone)
    await online(phone)
    phone.simulator.ring({ from: '+15550100', name: 'Test Caller' })
    await flushPromises()
    expect(wrapper.find('[data-sp-quick-answer]').exists()).toBe(true)
    expect(text(wrapper)).toContain('+15550100')
    expect(wrapper.get('[role="alert"]').text()).toBe('Incoming call: +15550100')
    await wrapper.get('[data-sp-quick-answer]').trigger('click')
    await flushPromises()
    expect(phone.getState().status).toBe('talking')
    expect(wrapper.find('[data-sp-quick-hangup]').exists()).toBe(true)
    await wrapper.get('.sp-dock__head').trigger('click')
    await wrapper.get('[data-sp-hold]').trigger('click')
    await flushPromises()
    expect(phone.getState().status).toBe('held')
    expect(wrapper.get('[data-sp-hold]').attributes('aria-pressed')).toBe('true')
    await wrapper.get('[data-sp-mute]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-sp-muted]').exists()).toBe(true)
    await wrapper.get('[data-sp-hangup]').trigger('click')
    await flushPromises()
    expect(phone.getState().status).toBe('ready')
  })

  it('Alt+A answers from anywhere, Alt+M mutes, Alt+H hangs up; the tab title flashes while ringing', async () => {
    const phone = makePhone()
    mountDock(phone)
    document.title = 'My app'
    await online(phone)
    phone.simulator.ring()
    await flushPromises()
    expect(document.title).toBe('☎ Incoming call')
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', code: 'KeyA', altKey: true }))
    await flushPromises()
    expect(phone.getState().status).toBe('talking')
    expect(document.title).toBe('My app')
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'm', code: 'KeyM', altKey: true }))
    await flushPromises()
    expect(phone.getState().current.muted).toBe(true)
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'h', code: 'KeyH', altKey: true }))
    await flushPromises()
    expect(phone.getState().status).toBe('ready')
  })

  it('dialing: invalid number → field error; busy outcome → notice', async () => {
    const phone = makePhone()
    const wrapper = mountDock(phone)
    await online(phone)
    await wrapper.get('[data-sp-number]').setValue('hello')
    await wrapper.get('form').trigger('submit')
    expect(text(wrapper)).toContain('does not look like a phone number')
    phone.simulator.configure({ outcome: 'busy' })
    await wrapper.get('[data-sp-number]').setValue('1002')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(phone.getState().current.peer).toBe('1002')
    await vi.advanceTimersByTimeAsync(50)
    await flushPromises()
    expect(wrapper.get('[data-sp-notice]').text()).toBe('The number is busy')
  })

  it('blind transfer from the dock ends the call with a "transferred" notice', async () => {
    const phone = makePhone()
    const wrapper = mountDock(phone)
    await online(phone)
    phone.simulator.ring()
    await phone.answer()
    await flushPromises()
    await wrapper.get('.sp-dock__head').trigger('click')
    await wrapper.get('[data-sp-transfer]').trigger('click')
    await wrapper.get('[data-sp-transfer-number]').setValue('1002')
    await wrapper.get('[data-sp-blind-transfer]').trigger('click')
    await vi.advanceTimersByTimeAsync(20)
    await flushPromises()
    expect(phone.getState().status).toBe('ready')
    expect(wrapper.get('[data-sp-notice]').text()).toBe('Call transferred')
  })

  it('attended transfer: consultation block, then complete', async () => {
    const phone = makePhone()
    const wrapper = mountDock(phone)
    await online(phone)
    phone.simulator.ring()
    await phone.answer()
    await flushPromises()
    await wrapper.get('.sp-dock__head').trigger('click')
    await wrapper.get('[data-sp-transfer]').trigger('click')
    await wrapper.get('[data-sp-transfer-number]').setValue('1003')
    await wrapper.get('[data-sp-attended-transfer]').trigger('click')
    await flushPromises()
    expect(wrapper.get('[data-sp-consultation]').text()).toContain('Consulting 1003')
    expect(wrapper.get('[data-sp-complete-transfer]').attributes('disabled')).toBeDefined()
    await vi.advanceTimersByTimeAsync(50)
    await flushPromises()
    await wrapper.get('[data-sp-complete-transfer]').trigger('click')
    await vi.advanceTimersByTimeAsync(20)
    await flushPromises()
    expect(phone.getState()).toMatchObject({ status: 'ready', current: null, consultation: null })
  })

  it('mute indicator follows the consultation leg, not the held caller', async () => {
    const phone = makePhone()
    const wrapper = mountDock(phone)
    await online(phone)
    phone.simulator.ring()
    await phone.answer()
    await phone.mute()
    await flushPromises()
    expect(wrapper.find('[data-sp-muted]').exists()).toBe(true)
    await phone.attendedTransfer('1003')
    await flushPromises()
    expect(wrapper.find('[data-sp-muted]').exists()).toBe(false)
    expect(wrapper.get('[data-sp-mute]').attributes('aria-pressed')).toBe('false')
    await wrapper.get('[data-sp-mute]').trigger('click')
    await flushPromises()
    expect(phone.getState().consultation.muted).toBe(true)
    expect(wrapper.find('[data-sp-muted]').exists()).toBe(true)
  })

  it('certificate problem: a warning with steps and a link to the PBX page', async () => {
    const phone = makePhone()
    const wrapper = mountDock(phone)
    await online(phone)
    phone.simulator.fail('cert')
    await flushPromises()
    const link = wrapper.get('[data-sp-cert-link]')
    expect(link.attributes('href')).toBe('https://pbx.example.com:8089/httpstatus')
    expect(link.attributes('target')).toBe('_blank')
    expect(text(wrapper)).toContain('has not accepted the PBX certificate')
    expect(wrapper.findAll('.sp-help__steps li')).toHaveLength(3)
  })

  it('wrong password: error view without Retry (fail2ban)', async () => {
    const phone = makePhone()
    const wrapper = mountDock(phone)
    await online(phone)
    phone.simulator.fail('auth')
    await flushPromises()
    expect(wrapper.find('[data-sp-error]').text()).toContain('rejected the softphone password')
    expect(wrapper.find('[data-sp-retry]').exists()).toBe(false)
  })

  it('disabled by config: neutral banner with Retry', async () => {
    const phone = makePhone({ config: { mode: 'sim', enabled: false } })
    const wrapper = mountDock(phone)
    await phone.register()
    await flushPromises()
    expect(wrapper.get('[data-sp-error]').classes()).toContain('sp-tone-neutral')
    expect(text(wrapper)).toContain('Softphone is disabled')
    expect(wrapper.find('[data-sp-retry]').exists()).toBe(true)
  })

  it('microphone denied: warning with "Check microphone"', async () => {
    const phone = makePhone()
    const wrapper = mountDock(phone)
    await online(phone)
    phone.simulator.fail('mic')
    await flushPromises()
    expect(wrapper.find('[data-sp-warning]').text()).toContain('No access to the microphone')
    await wrapper.get('[data-sp-check-mic]').trigger('click')
    await flushPromises()
    expect(wrapper.get('[data-sp-notice]').text()).toContain('No access to the microphone')
    phone.simulator.recover()
    await flushPromises()
    expect(wrapper.find('[data-sp-warning]').exists()).toBe(false)
  })

  it('turning off without a call does not ask for confirmation', async () => {
    const phone = makePhone()
    const confirmStop = vi.fn(() => false)
    const wrapper = mountDock(phone, { confirmStop })
    await online(phone)
    await phone.call('1002')
    await flushPromises()
    await phone.hangup()
    await flushPromises()
    await wrapper.get('[data-sp-stop]').trigger('click')
    await flushPromises()
    expect(confirmStop).not.toHaveBeenCalled()
    expect(phone.getState().status).toBe('off')
  })

  it('switching the locale re-renders the dock', async () => {
    const phone = makePhone()
    const wrapper = mountDock(phone)
    expect(wrapper.get('[data-sp-start]').text()).toBe('Turn on')
    phone.setLocale('ru')
    await flushPromises()
    expect(wrapper.get('[data-sp-start]').text()).toBe('Включить')
  })

  it('devices panel: levels slider saves the level', async () => {
    const phone = makePhone()
    const wrapper = mountDock(phone)
    await online(phone)
    await wrapper.get('[data-sp-devices]').trigger('click')
    const slider = wrapper.get('[data-sp-level="speaker"]')
    slider.element.value = '150'
    await slider.trigger('input')
    await flushPromises()
    expect(phone.preferences.levels.speaker).toBe(150)
    expect(wrapper.find('[data-sp-levels-reset]').exists()).toBe(true)
    await wrapper.get('[data-sp-levels-reset]').trigger('click')
    await flushPromises()
    expect(phone.preferences.levels.speaker).toBe(100)
  })
})

describe('SimulatorPanel', () => {
  it('ring and remote hangup drive the softphone; buttons are disabled until online', async () => {
    const phone = makePhone()
    const panel = mount(SimulatorPanel, { props: { phone } })
    wrappers.push(panel)
    expect(panel.get('[data-sp-sim-ring]').attributes('disabled')).toBeDefined()
    await online(phone)
    await panel.get('[data-sp-sim-from]').setValue('+15550199')
    await panel.get('[data-sp-sim-ring]').trigger('click')
    await flushPromises()
    expect(phone.getState().incoming).toMatchObject({ peer: '+15550199', headers: { 'X-Simulated': 'yes' } })
    await panel.get('[data-sp-sim-hangup]').trigger('click')
    await flushPromises()
    expect(phone.getState().incoming).toBeNull()
  })

  it('outcome choice and faults', async () => {
    const phone = makePhone()
    const panel = mount(SimulatorPanel, { props: { phone } })
    wrappers.push(panel)
    await online(phone)
    await panel.get('[data-sp-sim-outcome="noAnswer"]').setValue(true)
    expect(phone.simulator.settings.outcome).toBe('noAnswer')
    await panel.get('[data-sp-sim-fault="network"]').trigger('click')
    expect(phone.getState().error).toMatchObject({ code: 'network' })
    await panel.get('[data-sp-sim-recover]').trigger('click')
    await vi.advanceTimersByTimeAsync(10)
    expect(phone.getState()).toMatchObject({ status: 'ready', error: null })
  })
})
