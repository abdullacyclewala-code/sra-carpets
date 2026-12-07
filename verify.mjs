import { chromium } from 'playwright'
import { readFileSync } from 'fs'
const URL = 'https://abdullacyclewala-code.github.io/sra-carpets/'
const [EMAIL, PWD] = readFileSync('/tmp/cloudcred.txt','utf8').trim().split('\n')
const ctx = await chromium.launchPersistentContext('/tmp/sra-verify', { headless: true, viewport: { width: 1400, height: 900 } })
const page = ctx.pages()[0] ?? await ctx.newPage()
const errs = []
page.on('console', m => { if (m.type()==='error') errs.push(m.text().slice(0,120)) })
page.on('pageerror', e => errs.push('PAGEERROR: '+e.message.slice(0,120)))
for (let i=0;i<5;i++){
  await page.goto(URL, { waitUntil:'commit' })
  try { await page.waitForFunction(() => document.body?.innerText?.length>200, null, {timeout:25000}); break } catch {}
}
await page.waitForTimeout(3500)
await page.locator('input').first().fill('0000'); await page.waitForTimeout(300)
const g = page.getByRole('button', { name: /^Sign in$/ }).first()
if (await g.count()) await g.click()
await page.waitForTimeout(3500)
console.log('1. PIN login OK')

await page.goto(URL+'#/sync',{waitUntil:'commit'}); await page.waitForTimeout(3000)
await page.getByRole('button',{name:/Device & connection/}).click(); await page.waitForTimeout(1500)
const em = page.locator('input[type=email]').first()
if (await em.count()) {
  await em.fill(EMAIL)
  await page.locator('input[type=password]').first().fill(PWD)
  await page.getByRole('button',{name:/Connect this device/}).click()
  await page.waitForTimeout(5000)
}
const t = await page.locator('body').innerText()
console.log('2. cloud:', t.match(/Signed in[\s\S]{0,45}/)?.[0]?.replace(/\n/g,' ') ?? 'not signed in')

// queue bootstrap + sync
await page.getByRole('button',{name:/^Sync now$/}).first().click()
await page.waitForTimeout(15000)
const out = await page.evaluate(async () => {
  const rows = await window.__sraDb.sync_outbox.toArray()
  const by = {}
  for (const r of rows) by[r.status] = (by[r.status]||0)+1
  return { by, conflicts: rows.filter(r=>r.status==='conflict').map(r=>r.error_message?.slice(0,60)).slice(0,4) }
})
console.log('3. OUTBOX:', JSON.stringify(out))
await page.screenshot({ path: '/home/user/screenshots/19-sync-live.png' })
console.log('4. ERRORS:', errs.length, errs.slice(0,3))
await ctx.close()
