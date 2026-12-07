import { chromium } from 'playwright'
import { readFileSync } from 'fs'
const URL='https://abdullacyclewala-code.github.io/sra-carpets/'
const [EMAIL,PWD]=readFileSync('/home/user/.creds/cloud.txt','utf8').trim().split('\n')

async function open(profile){
  const ctx=await chromium.launchPersistentContext(profile,{headless:true,viewport:{width:1400,height:920}})
  const page=ctx.pages()[0]??await ctx.newPage()
  page.on('pageerror',e=>console.log('  PE:',e.message.slice(0,100)))
  for(let i=0;i<5;i++){
    await page.goto(URL,{waitUntil:'commit'})
    try{await page.waitForFunction(()=>document.body?.innerText?.length>200,null,{timeout:20000});break}catch{}
  }
  await page.waitForTimeout(3000)
  const pin=page.locator('input').first()
  if(await pin.count()){await pin.fill('0000');await page.waitForTimeout(300)
    const g=page.getByRole('button',{name:/^Sign in$/}).first(); if(await g.count())await g.click()
    await page.waitForTimeout(3000)}
  return {ctx,page}
}
async function cloudSignIn(page){
  await page.goto(URL+'#/sync',{waitUntil:'commit'}); await page.waitForTimeout(2500)
  await page.getByRole('button',{name:/Device & connection/}).click(); await page.waitForTimeout(1200)
  const em=page.locator('input[type=email]').first()
  if(await em.count()){
    await em.fill(EMAIL); await page.locator('input[type=password]').first().fill(PWD)
    await page.getByRole('button',{name:/Connect this device/}).click(); await page.waitForTimeout(4500)
  }
}
async function runSync(page,label){
  await page.goto(URL+'#/sync',{waitUntil:'commit'}); await page.waitForTimeout(2500)
  await page.getByRole('button',{name:/^Sync now$/}).first().click()
  for(let i=0;i<14;i++){
    await page.waitForTimeout(5000)
    const s=await page.evaluate(async()=>{
      const rows=await window.__sraDb.sync_outbox.toArray(); const by={}
      for(const r of rows) by[r.status]=(by[r.status]||0)+1
      return by
    })
    if(s.pending===undefined&&s.processing===undefined){console.log(`  ${label} settled:`,JSON.stringify(s));return}
  }
}

// ---------- DEVICE A: make a sale ----------
console.log('=== DEVICE A ===')
let {ctx:A,page:a}=await open('/tmp/devA')
await cloudSignIn(a); console.log('  A cloud signed in')
await a.goto(URL+'#/inventory',{waitUntil:'commit'}); await a.waitForTimeout(2500)
await a.getByRole('button',{name:'Products & sizes'}).click(); await a.waitForTimeout(1000)
await a.getByRole('button',{name:/Add product|Add your first product/}).first().click(); await a.waitForTimeout(1200)
const d=a.locator('[role=dialog]').first()
await d.locator('input').nth(0).fill('Device A Rug')
await d.getByRole('button',{name:/Save product/}).click(); await a.waitForTimeout(2500)
await a.getByRole('button',{name:'Stock by location'}).click(); await a.waitForTimeout(1200)
await a.getByRole('button',{name:/Record opening stock/}).click(); await a.waitForTimeout(1000)
const d2=a.locator('[role=dialog]').first()
const sel=d2.locator('select').first()
const opts=await sel.locator('option').evaluateAll(o=>o.map(x=>({v:x.value,t:x.textContent.trim()})))
await sel.selectOption((opts.find(o=>/Device A Rug/.test(o.t))??opts[1]).v); await a.waitForTimeout(700)
const ins=d2.locator('input')
await ins.nth(0).fill('12'); await a.waitForTimeout(400)
await ins.nth(2).fill('80'); await a.waitForTimeout(400)
await d2.getByRole('button',{name:/Post opening stock/}).click(); await a.waitForTimeout(2500)

await a.goto(URL+'#/sales/new',{waitUntil:'commit'}); await a.waitForTimeout(2500)
await a.getByRole('button',{name:/Continue/}).first().click(); await a.waitForTimeout(1000)
await a.getByRole('button',{name:/Device A Rug/}).first().click(); await a.waitForTimeout(1200)
await a.locator('input[type=number]').first().fill('4'); await a.waitForTimeout(500)
await a.getByRole('button',{name:/Continue/}).first().click(); await a.waitForTimeout(1000)
await a.locator('.field[type=number]').nth(0).fill('250'); await a.waitForTimeout(700)
await a.getByRole('button',{name:/Continue/}).first().click(); await a.waitForTimeout(1000)
await a.getByRole('button',{name:/^Full cash$/}).click(); await a.waitForTimeout(900)
await a.getByRole('button',{name:/Continue/}).first().click(); await a.waitForTimeout(1000)
await a.getByRole('button',{name:/Post bill/}).first().click(); await a.waitForTimeout(4000)
const saleA=await a.evaluate(async()=>{const s=await window.__sraDb.sales.toArray();return s.map(x=>({no:x.invoice_number,total:x.grand_total}))})
console.log('  A sale:',JSON.stringify(saleA))

await runSync(a,'A')
const leftA=await a.evaluate(async()=>(await window.__sraDb.sync_outbox.toArray()).filter(r=>r.status!=='synced').map(r=>r.action_type+'|'+r.status+'|'+(r.error_message||'').slice(0,70)))
console.log('  A not synced:',leftA.length?JSON.stringify(leftA):'NONE')
await a.screenshot({path:'/home/user/screenshots/21-deviceA.png'})
await A.close()

// ---------- DEVICE B: fresh install, pulls ----------
console.log('\n=== DEVICE B (fresh device) ===')
let {ctx:B,page:b}=await open('/tmp/devB')
const before=await b.evaluate(async()=>{
  const s=await window.__sraDb.sales.count(); const p=await window.__sraDb.products.count()
  return {sales:s,products:p}
})
console.log('  B before sync:',JSON.stringify(before))
await cloudSignIn(b); console.log('  B cloud signed in')
await runSync(b,'B')
const after=await b.evaluate(async()=>{
  const db=window.__sraDb
  const sales=await db.sales.toArray()
  const prods=await db.products.toArray()
  const cps=await db.sync_checkpoints.toArray()
  return {sales:sales.map(s=>({no:s.invoice_number,total:s.grand_total})),
          products:prods.map(p=>p.name),
          checkpoints:cps.length, pulledRows:cps.reduce((n,c)=>n+(c.rows_pulled||0),0)}
})
console.log('  B AFTER:',JSON.stringify(after,null,1))
await b.screenshot({path:'/home/user/screenshots/22-deviceB.png'})
await B.close()
