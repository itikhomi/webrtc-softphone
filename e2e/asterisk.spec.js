import { expect, test } from '@playwright/test'

/**
 * Softphones in separate browser contexts against the test Asterisk (e2e/asterisk). Start it first:
 *   docker compose -f e2e/asterisk/docker-compose.yml up -d --build --wait
 *   E2E_ASTERISK=1 npm run e2e
 * Media is real (fake microphone, DTLS-SRTP, ICE), so the tests also check that RTP flows.
 */
test.skip(!process.env.E2E_ASTERISK, 'set E2E_ASTERISK=1 with the test PBX running (e2e/asterisk)')
test.describe.configure({ mode: 'serial' })

const WS = process.env.E2E_WS || 'ws://127.0.0.1:18088/ws'
const PASSWORD = process.env.SIP_PASSWORD || 'e2e-test-password'
const dock = (page) => page.locator('[data-sp-dock]')
const state = (page) => page.evaluate(() => window.softphone.getState())
const stats = (page) => page.evaluate(() => window.softphone.getStats())

async function softphone(browser, extension) {
  const context = await browser.newContext({ permissions: ['microphone'] })
  // SIP_DEBUG=1 — JsSIP's own log (the `debug` package) in the test output
  if (process.env.SIP_DEBUG) await context.addInitScript(() => localStorage.setItem('debug', 'JsSIP:*'))
  const page = await context.newPage()
  page.on('pageerror', (error) => console.error(`[${extension}] pageerror`, error.message))
  page.on('console', (message) => {
    if (process.env.SIP_DEBUG || message.type() === 'error' || message.type() === 'warning') console.log(`[${extension}] ${message.type()}`, message.text())
  })
  await page.goto('/?debug')
  await page.locator('[data-demo-mode="sip"]').click()
  await page.locator('[data-demo-ws]').fill(WS)
  await page.locator('[data-demo-uri]').fill(`sip:${extension}@127.0.0.1`)
  await page.locator('[data-demo-user]').fill(extension)
  await page.locator('[data-demo-password]').fill(PASSWORD)
  await page.locator('[data-demo-apply]').click()
  await page.locator('.sp-dock__head').click()
  await dock(page).locator('[data-sp-start]').click()
  await expect(dock(page)).toContainText('Softphone is online', { timeout: 15_000 })
  return { context, page }
}

async function dial(page, number) {
  await dock(page).locator('[data-sp-number]').fill(number)
  await dock(page).locator('[data-sp-dial]').click()
}

async function answer(page) {
  await expect.poll(async () => (await state(page)).status, { timeout: 15_000 }).toBe('ringing')
  await page.evaluate(() => window.softphone.answer())
  await expect.poll(async () => (await state(page)).status).toBe('talking')
}

/** RTP is flowing in: inbound packets grow. */
async function expectMedia(page) {
  await expect
    .poll(async () => (await stats(page))?.in?.packets ?? 0, { timeout: 15_000, message: 'inbound RTP packets' })
    .toBeGreaterThan(50)
}

test('echo test *43: the call connects and audio comes back', async ({ browser }) => {
  const a = await softphone(browser, '1001')
  await dial(a.page, '*43')
  await expect.poll(async () => (await state(a.page)).current?.answeredAt ?? null, { timeout: 15_000 }).not.toBeNull()
  await expectMedia(a.page)
  await a.page.evaluate(() => window.softphone.sendDtmf('5'))
  await a.page.evaluate(() => window.softphone.hangup())
  await expect.poll(async () => (await state(a.page)).status).toBe('ready')
  await a.context.close()
})

test('call between two browsers: dialplan header, media both ways, hold, hang up', async ({ browser }) => {
  const a = await softphone(browser, '1001')
  const b = await softphone(browser, '1002')
  await a.page.evaluate(() => window.softphone.call('1002', { headers: { 'X-Session': 'abc123' } }))
  await expect.poll(async () => (await state(b.page)).status, { timeout: 15_000 }).toBe('ringing')
  const incoming = (await state(b.page)).incoming
  expect(incoming.peer).toBe('1001')
  expect(incoming.headers['X-Call-Key']).toMatch(/^\d+\.\d+$/)
  await answer(b.page)
  await expect.poll(async () => (await state(a.page)).current?.answeredAt ?? null).not.toBeNull()
  await expectMedia(a.page)
  await expectMedia(b.page)
  await a.page.evaluate(() => window.softphone.hold())
  await expect.poll(async () => (await state(a.page)).status).toBe('held')
  await a.page.evaluate(() => window.softphone.unhold())
  await expect.poll(async () => (await state(a.page)).status).toBe('talking')
  await b.page.evaluate(() => window.softphone.hangup())
  await expect.poll(async () => (await state(a.page)).status, { timeout: 10_000 }).toBe('ready')
  await a.context.close()
  await b.context.close()
})

test('blind transfer: 1002 transfers the caller to 1003', async ({ browser }) => {
  const a = await softphone(browser, '1001')
  const b = await softphone(browser, '1002')
  const c = await softphone(browser, '1003')
  await dial(a.page, '1002')
  await answer(b.page)
  await b.page.evaluate(() => window.softphone.blindTransfer('1003'))
  await expect.poll(async () => (await state(b.page)).status, { timeout: 15_000 }).toBe('ready')
  await answer(c.page)
  await expect.poll(async () => (await state(a.page)).status).toBe('talking')
  await expectMedia(c.page)
  await c.page.evaluate(() => window.softphone.hangup())
  await expect.poll(async () => (await state(a.page)).status, { timeout: 10_000 }).toBe('ready')
  for (const phone of [a, b, c]) await phone.context.close()
})

test('attended transfer: 1002 consults 1003, then connects the caller to 1003', async ({ browser }) => {
  const a = await softphone(browser, '1001')
  const b = await softphone(browser, '1002')
  const c = await softphone(browser, '1003')
  await dial(a.page, '1002')
  await answer(b.page)
  await b.page.evaluate(() => window.softphone.attendedTransfer('1003'))
  await expect.poll(async () => (await state(b.page)).status).toBe('held')
  await answer(c.page)
  await expect.poll(async () => (await state(b.page)).consultation?.answeredAt ?? null, { timeout: 15_000 }).not.toBeNull()
  await b.page.evaluate(() => window.softphone.completeTransfer())
  await expect.poll(async () => (await state(b.page)).status, { timeout: 15_000 }).toBe('ready')
  await expect.poll(async () => (await state(a.page)).status).toBe('talking')
  await expect.poll(async () => (await state(c.page)).status).toBe('talking')
  await expectMedia(a.page)
  await a.page.evaluate(() => window.softphone.hangup())
  await expect.poll(async () => (await state(c.page)).status, { timeout: 10_000 }).toBe('ready')
  for (const phone of [a, b, c]) await phone.context.close()
})

test('wrong password: auth error, no retries', async ({ browser }) => {
  const context = await browser.newContext({ permissions: ['microphone'] })
  const page = await context.newPage()
  await page.goto('/?debug')
  await page.locator('[data-demo-mode="sip"]').click()
  await page.locator('[data-demo-ws]').fill(WS)
  await page.locator('[data-demo-uri]').fill('sip:1003@127.0.0.1')
  await page.locator('[data-demo-user]').fill('1003')
  await page.locator('[data-demo-password]').fill('not-the-password')
  await page.locator('[data-demo-apply]').click()
  await page.locator('.sp-dock__head').click()
  await dock(page).locator('[data-sp-start]').click()
  await expect(dock(page)).toContainText('rejected the softphone password', { timeout: 15_000 })
  await expect(dock(page).locator('[data-sp-retry]')).toHaveCount(0)
  await context.close()
})
