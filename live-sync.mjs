import { chromium } from 'playwright'
const URL = 'https://abdullacyclewala-code.github.io/sra-carpets/'
const ctx = await chromium.launchPersistentContext('/tmp/sra-cloud2', { headless: true, viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 })
const page = ctx.pages()[0] ?? await ctx.newPage()
const errs = []
page.on('console', m => { if (m.type() === 'error') errs.push(m.text()) })
page.on('pageerror', e => errs.push('PAGEERROR: ' + e.message))
for (let i = 0; i < 5; i++) {
  await page.goto(URL, { waitUntil: 'commit' })
  try { await page.waitForFunction(() => document.body?.innerText?.length > 200, null, { timeout: 25000 }); break } catch {}
}
await page.waitForTimeout(4000)
const t0 = await page.locator('body').innerText()
console.log('PAGE:', t0.slice(0,150).replace(/\n/g,' | '))
const pinInput = page.locator('input:not([type=checkbox])').first()
if (await pinInput.count()) {
  await pinInput.fill('0000'); await page.waitForTimeout(400)
  const go = page.getByRole('button', { name: /Sign in|Enter|Unlock/i }).first()
  if (await go.count()) await go.click()
  await page.waitForTimeout(4000)
}
console.log('AFTER LOGIN:', page.url())
await page.goto(URL + '#/sync', { waitUntil: 'commit' }); await page.waitForTimeout(3500)
const btns = await page.getByRole('button').allInnerTexts()
console.log('BUTTONS:', JSON.stringify(btns.slice(0,12)))
const tab = page.getByRole('button', { name: /Device & connection/ }).first()
if (await tab.count()) { await tab.click(); await page.waitForTimeout(2000) }
const body = await page.locator('body').innerText()
console.log('CLOUD:', body.match(/Cloud connection[\s\S]{0,340}/)?.[0]?.replace(/\n/g, ' | ') ?? '(not found)')
await page.screenshot({ path: '/tmp/shots/cloud-panel.png', fullPage: false })
console.log('ERRORS:', errs.length, errs.slice(0,3))
await ctx.close()
