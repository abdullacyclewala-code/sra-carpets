import { chromium } from 'playwright'
import { readFileSync } from 'fs'
const URL = 'https://abdullacyclewala-code.github.io/sra-carpets/'
const [EMAIL, PWD] = readFileSync('/tmp/cloudcred.txt','utf8').trim().split('\n')

const ctx = await chromium.launchPersistentContext('/tmp/sra-cloud3', { headless: true, viewport: { width: 1440, height: 950 }, deviceScaleFactor: 2 })
const page = ctx.pages()[0] ?? await ctx.newPage()
const errs = []
page.on('console', m => { if (m.type() === 'error') errs.push(m.text()) })
page.on('pageerror', e => errs.push('PAGEERROR: ' + e.message))
const log = (...a) => console.log(...a)

async function boot(path='/') {
  for (let i=0;i<5;i++){
    await page.goto(URL + path, { waitUntil:'commit' })
    try { await page.waitForFunction(() => document.body?.innerText?.length > 200, null, { timeout: 25000 }); return } catch {}
  }
  throw new Error('boot fail '+path)
}

await boot(); await page.waitForTimeout(4000)
const pin = page.locator('input:not([type=checkbox])').first()
if (await pin.count()) {
  await pin.fill('0000'); await page.waitForTimeout(300)
  const g = page.getByRole('button', { name: /^Sign in$/ }).first()
  if (await g.count()) await g.click()
  await page.waitForTimeout(4000)
}
log('1. signed in locally:', page.url())

// --- cloud sign in ---
await boot('#/sync'); await page.waitForTimeout(3000)
await page.getByRole('button', { name: /Device & connection/ }).click(); await page.waitForTimeout(1500)
const inputs = page.locator('input')
const em = page.locator('input[type=email]').first()
const pw = page.locator('input[type=password]').first()
log('2. cloud form present:', await em.count(), await pw.count())
await em.fill(EMAIL); await pw.fill(PWD); await page.waitForTimeout(300)
await page.getByRole('button', { name: /Connect this device/ }).click()
await page.waitForTimeout(5000)
const after = await page.locator('body').innerText()
log('3. cloud sign-in:', after.match(/Signed in[\s\S]{0,60}/)?.[0]?.replace(/\n/g,' | ') ?? after.slice(0,200).replace(/\n/g,' | '))

// --- make a product + stock + sale ---
await boot('#/inventory'); await page.waitForTimeout(2500)
await page.getByRole('button', { name: 'Products & sizes' }).click(); await page.waitForTimeout(1200)
const firstBtn = page.getByRole('button', { name: /Add product|Add your first product/ }).first()
await firstBtn.click(); await page.waitForTimeout(1200)
const d = page.locator('[role=dialog]').first()
await d.locator('input').nth(0).fill('Cloud Sync Mat')
await d.getByRole('button', { name: /Save product/ }).click(); await page.waitForTimeout(2500)
log('4. product created:', (await page.locator('body').innerText()).match(/Cloud Sync Mat[\s\S]{0,40}/)?.[0]?.replace(/\n/g,' ') ?? '?')

// opening stock via API-free UI path
await page.getByRole('button', { name: 'Stock by location' }).click(); await page.waitForTimeout(1200)
await page.getByRole('button', { name: /Record opening stock/ }).click(); await page.waitForTimeout(1000)
const d2 = page.locator('[role=dialog]').first()
const sel = d2.locator('select').first()
const opts = await sel.locator('option').evaluateAll(o=>o.map(x=>({v:x.value,t:x.textContent.trim()})))
const prod = opts.find(o=>/Cloud Sync Mat/.test(o.t)) ?? opts[1]
await sel.selectOption(prod.v); await page.waitForTimeout(800)
const ins = d2.locator('input')
await ins.nth(0).fill('10'); await page.waitForTimeout(500)
await ins.nth(2).fill('50'); await page.waitForTimeout(500)
await d2.getByRole('button', { name: /Post opening stock/ }).click(); await page.waitForTimeout(2500)
log('5. opening stock posted')

// sale
await boot('#/sales/new'); await page.waitForTimeout(3000)
await page.getByRole('button', { name: /Continue/ }).first().click(); await page.waitForTimeout(1200)
await page.getByRole('button', { name: /Cloud Sync Mat/ }).first().click(); await page.waitForTimeout(1500)
await page.locator('input[type=number]').first().fill('2'); await page.waitForTimeout(600)
await page.getByRole('button', { name: /Continue/ }).first().click(); await page.waitForTimeout(1200)
await page.locator('.field[type=number]').nth(0).fill('50'); await page.waitForTimeout(800)
await page.getByRole('button', { name: /Continue/ }).first().click(); await page.waitForTimeout(1200)
await page.getByRole('button', { name: /^Full cash$/ }).click(); await page.waitForTimeout(1000)
await page.getByRole('button', { name: /Continue/ }).first().click(); await page.waitForTimeout(1200)
await page.getByRole('button', { name: /Post bill/ }).first().click(); await page.waitForTimeout(4000)
const inv = await page.evaluate(async () => {
  const s = await window.__sraDb.sales.toArray()
  return s.map(x=>({no:x.invoice_number, total:x.grand_total, id:x.id}))
})
log('6. sale posted:', JSON.stringify(inv))

// --- run sync ---
await boot('#/sync'); await page.waitForTimeout(3000)
await page.getByRole('button', { name: /^Sync now$/ }).first().click()
await page.waitForTimeout(8000)
const outbox = await page.evaluate(async () => {
  const rows = await window.__sraDb.sync_outbox.toArray()
  return rows.map(r=>({a:r.action_type, s:r.status, err:(r.error_message||'').slice(0,80)}))
})
log('7. OUTBOX:', JSON.stringify(outbox, null, 1))
await page.screenshot({ path: '/tmp/shots/cloud-synced.png' })
log('ERRORS:', errs.length, errs.slice(0,4))
await ctx.close()
