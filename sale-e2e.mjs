import { chromium } from 'playwright'
import { readFileSync } from 'fs'
const URL = 'https://abdullacyclewala-code.github.io/sra-carpets/'
const [EMAIL, PWD] = readFileSync('/home/user/.creds/cloud.txt','utf8').trim().split('\n')
const ctx = await chromium.launchPersistentContext('/tmp/sra-sale', { headless: true, viewport:{width:1440,height:950} })
const page = ctx.pages()[0] ?? await ctx.newPage()
const errs=[]; page.on('console',m=>{if(m.type()==='error')errs.push(m.text().slice(0,140))})
page.on('pageerror',e=>errs.push('PE:'+e.message.slice(0,140)))

// clear any stale service worker before the real run
await page.goto(URL,{waitUntil:'commit'}).catch(()=>{})
await page.evaluate(async()=>{
  const r=await navigator.serviceWorker.getRegistrations(); for(const x of r) await x.unregister()
  if(window.caches){for(const k of await caches.keys()) await caches.delete(k)}
}).catch(()=>{})

async function boot(p=''){
  for(let i=0;i<5;i++){
    await page.goto(URL+p,{waitUntil:'commit'})
    try{await page.waitForFunction(()=>document.body?.innerText?.length>200,null,{timeout:20000});return}catch{}
  }
  throw new Error('boot '+p)
}
await boot(); await page.waitForTimeout(3000)
await page.locator('input').first().fill('0000'); await page.waitForTimeout(300)
const g=page.getByRole('button',{name:/^Sign in$/}).first(); if(await g.count())await g.click()
await page.waitForTimeout(3500)
console.log('1 PIN ok')

// cloud sign in
await boot('#/sync'); await page.waitForTimeout(2500)
await page.getByRole('button',{name:/Device & connection/}).click(); await page.waitForTimeout(1200)
const em=page.locator('input[type=email]').first()
if(await em.count()){
  await em.fill(EMAIL); await page.locator('input[type=password]').first().fill(PWD)
  await page.getByRole('button',{name:/Connect this device/}).click(); await page.waitForTimeout(4500)
}
console.log('2 cloud:', (await page.locator('body').innerText()).match(/Signed in[\s\S]{0,40}/)?.[0]?.replace(/\n/g,' '))

// product + stock
await boot('#/inventory'); await page.waitForTimeout(2500)
await page.getByRole('button',{name:'Products & sizes'}).click(); await page.waitForTimeout(1000)
await page.getByRole('button',{name:/Add product|Add your first product/}).first().click(); await page.waitForTimeout(1200)
const d=page.locator('[role=dialog]').first()
await d.locator('input').nth(0).fill('E2E Sale Mat')
await d.getByRole('button',{name:/Save product/}).click(); await page.waitForTimeout(2500)
console.log('3 product created')

await page.getByRole('button',{name:'Stock by location'}).click(); await page.waitForTimeout(1200)
await page.getByRole('button',{name:/Record opening stock/}).click(); await page.waitForTimeout(1000)
const d2=page.locator('[role=dialog]').first()
const sel=d2.locator('select').first()
const opts=await sel.locator('option').evaluateAll(o=>o.map(x=>({v:x.value,t:x.textContent.trim()})))
await sel.selectOption((opts.find(o=>/E2E Sale Mat/.test(o.t))??opts[1]).v); await page.waitForTimeout(700)
const ins=d2.locator('input')
await ins.nth(0).fill('20'); await page.waitForTimeout(400)
await ins.nth(2).fill('60'); await page.waitForTimeout(400)
await d2.getByRole('button',{name:/Post opening stock/}).click(); await page.waitForTimeout(2500)
console.log('4 stock posted')

// sale
await boot('#/sales/new'); await page.waitForTimeout(2500)
await page.getByRole('button',{name:/Continue/}).first().click(); await page.waitForTimeout(1000)
await page.getByRole('button',{name:/E2E Sale Mat/}).first().click(); await page.waitForTimeout(1200)
await page.locator('input[type=number]').first().fill('3'); await page.waitForTimeout(500)
await page.getByRole('button',{name:/Continue/}).first().click(); await page.waitForTimeout(1000)
await page.locator('.field[type=number]').nth(0).fill('150'); await page.waitForTimeout(700)
await page.getByRole('button',{name:/Continue/}).first().click(); await page.waitForTimeout(1000)
await page.getByRole('button',{name:/^Full cash$/}).click(); await page.waitForTimeout(900)
await page.getByRole('button',{name:/Continue/}).first().click(); await page.waitForTimeout(1000)
await page.getByRole('button',{name:/Post bill/}).first().click(); await page.waitForTimeout(4000)
const sale=await page.evaluate(async()=>{
  const s=await window.__sraDb.sales.toArray()
  return s.map(x=>({no:x.invoice_number,total:x.grand_total,cogs:x.total_cogs}))
})
console.log('5 SALE:', JSON.stringify(sale))

// sync
await boot('#/sync'); await page.waitForTimeout(2500)
await page.getByRole('button',{name:/^Sync now$/}).first().click()
for(let i=0;i<14;i++){
  await page.waitForTimeout(5000)
  const s=await page.evaluate(async()=>{
    const rows=await window.__sraDb.sync_outbox.toArray(); const by={}
    for(const r of rows) by[r.status]=(by[r.status]||0)+1
    return {by, err:[...new Set(rows.filter(r=>r.error_message).map(r=>r.error_message.slice(0,80)))]}
  })
  console.log(`   [${i}]`, JSON.stringify(s))
  if(s.by.pending===undefined && s.by.processing===undefined) break
}
const left=await page.evaluate(async()=>(await window.__sraDb.sync_outbox.toArray()).filter(r=>r.status!=='synced').map(r=>r.action_type+'|'+r.status+'|'+(r.error_message||'')))
console.log('6 NOT SYNCED:', left.length?JSON.stringify(left):'NONE')
await page.screenshot({path:'/home/user/screenshots/20-sale-synced.png'})
console.log('7 ERRORS:', errs.length, errs.slice(0,3))
await ctx.close()
