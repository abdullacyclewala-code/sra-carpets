import { chromium } from 'playwright'
const URL = 'https://abdullacyclewala-code.github.io/sra-carpets/'
const ctx = await chromium.launchPersistentContext('/tmp/sra-verify', { headless: true, viewport: { width: 1400, height: 900 } })
const page = ctx.pages()[0] ?? await ctx.newPage()
const errs = []
page.on('console', m => { if (m.type()==='error') errs.push(m.text().slice(0,140)) })
for (let i=0;i<5;i++){
  await page.goto(URL,{waitUntil:'commit'})
  try { await page.waitForFunction(()=>document.body?.innerText?.length>200,null,{timeout:25000}); break } catch {}
}
await page.waitForTimeout(3000)
await page.goto(URL+'#/sync',{waitUntil:'commit'}); await page.waitForTimeout(3000)
// run sync and poll until steady
await page.getByRole('button',{name:/^Sync now$/}).first().click()
for (let i=0;i<12;i++) {
  await page.waitForTimeout(5000)
  const s = await page.evaluate(async () => {
    const rows = await window.__sraDb.sync_outbox.toArray()
    const by = {}
    for (const r of rows) by[r.status]=(by[r.status]||0)+1
    const errs = [...new Set(rows.filter(r=>r.error_message).map(r=>r.error_message.slice(0,90)))]
    return { by, errs }
  })
  console.log(`[${i}]`, JSON.stringify(s))
  if (!s.by.pending && !s.by.processing) break
}
const final = await page.evaluate(async () => {
  const rows = await window.__sraDb.sync_outbox.toArray()
  return rows.filter(r=>r.status!=='synced').map(r=>({a:r.action_type,t:r.dependency_tier,s:r.status,e:(r.error_message||'').slice(0,110)}))
})
console.log('NOT SYNCED:', JSON.stringify(final,null,1))
await page.screenshot({ path: '/home/user/screenshots/19-sync-live.png' })
console.log('ERRORS:', errs.length, errs.slice(0,3))
await ctx.close()
