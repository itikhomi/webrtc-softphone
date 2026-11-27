import { expect, test } from '@playwright/test'

/** The demo on the built-in simulator: no PBX, real browser audio APIs with a fake microphone. */
const dock = (page) => page.locator('[data-sp-dock]')

async function turnOn(page) {
  await page.goto('/')
  await page.locator('.sp-dock__head').click()
  await dock(page).locator('[data-sp-start]').click()
  await expect(dock(page)).toContainText('Softphone is online')
}

test('incoming call from the simulator: answer, hold, keypad, hang up', async ({ page }) => {
  const errors = []
  page.on('pageerror', (error) => errors.push(error.message))
  await turnOn(page)
  await page.locator('[data-sp-sim-from]').fill('+15550100')
  await page.locator('[data-sp-sim-ring]').click()
  await expect(dock(page).locator('[data-sp-quick-answer]')).toBeVisible()
  await expect(page).toHaveTitle('☎ Incoming call')
  await dock(page).locator('[data-sp-quick-answer]').click()
  await expect(dock(page)).toContainText('+15550100')
  await expect(page).toHaveTitle(/^webrtc-softphone — /)
  await page.locator('.sp-dock__head').click()
  await dock(page).locator('[data-sp-hold]').click()
  await expect(dock(page).locator('[data-sp-hold]')).toHaveAttribute('aria-pressed', 'true')
  await dock(page).locator('[data-sp-hold]').click()
  await expect(page.locator('[data-demo-log]')).toContainText('activity:hold')
  await page.keyboard.press('Alt+H')
  await expect(dock(page)).toContainText('Softphone is online')
  await expect(page.locator('[data-demo-log]')).toContainText('ended')
  expect(errors).toEqual([])
})

test('echo test *43 with the fake microphone: answered, timer runs, mute, devices panel', async ({ page }) => {
  await turnOn(page)
  await dock(page).locator('[data-sp-number]').fill('*43')
  await dock(page).locator('[data-sp-dial]').click()
  await expect(dock(page).locator('[data-sp-timer]')).toHaveText(/00:0[1-9]/, { timeout: 5_000 })
  await page.locator('.sp-dock__head').click()
  await dock(page).locator('[data-sp-mute]').click()
  await expect(dock(page).locator('[data-sp-muted]')).toBeVisible()
  await dock(page).getByRole('button', { name: 'Devices' }).click()
  await dock(page).locator('[data-sp-level="speaker"]').fill('150')
  await expect(dock(page).locator('[data-sp-levels-reset]')).toBeVisible()
  await dock(page).locator('[data-sp-quality] summary').click()
  await expect(dock(page).locator('[data-sp-quality]')).toContainText('PCMU/8000')
  await page.screenshot({ path: test.info().outputPath('demo-echo-call.png') })
  await dock(page).locator('[data-sp-hangup]').click()
  await expect(dock(page)).toContainText('Softphone is online')
})

test('busy outcome, certificate fault and Russian locale', async ({ page }) => {
  await turnOn(page)
  await page.locator('[data-sp-sim-outcome="busy"]').check()
  await dock(page).locator('[data-sp-number]').fill('1002')
  await dock(page).locator('[data-sp-dial]').click()
  await expect(dock(page).locator('[data-sp-notice]')).toHaveText('The number is busy', { timeout: 5_000 })
  await page.locator('[data-sp-sim-fault="cert"]').click()
  await expect(dock(page).locator('[data-sp-cert-link]')).toHaveAttribute('href', 'https://pbx.example.com:8089/httpstatus')
  await page.locator('[data-demo-locale="ru"]').click()
  await expect(dock(page)).toContainText('Софтфон не подключается к АТС')
  await page.locator('[data-sp-sim-recover]').click()
  await expect(dock(page)).toContainText('Софтфон на связи')
})

test('a second tab shows "open in another tab" and can take the softphone over', async ({ page, context }) => {
  await turnOn(page)
  const second = await context.newPage()
  await second.goto('/')
  await second.locator('.sp-dock__head').click()
  await second.locator('[data-sp-start]').click()
  await expect(dock(second)).toContainText('working in another tab')
  await second.locator('[data-sp-takeover]').click()
  await expect(dock(second)).toContainText('Softphone is online')
  await expect(dock(page)).toContainText('working in another tab')
})
