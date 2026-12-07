import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it } from 'vitest'
import { SraCarpetsDatabase, ensureSystemBootstrap, SYSTEM_IDS } from '../db/dexie'
import type { StaffMember } from '../types/domain'
import { createProduct, createCounterLocation } from '../services/catalog'
import { postOpeningStock, dispatchTransfer, receiveTransfer } from '../services/stockOps'
import { accountBalances } from '../services/journal'
import { counterAccount } from '../services/counterAccount'
import { locationReport, todayRange } from '../services/reports'

/**
 * Unsold goods come back to the shop.
 *
 * A counter must never end up owing for goods it handed back, and the shop must
 * never keep the profit it made on those goods — otherwise stock that never
 * moved would still be "sold".
 */
let db: SraCarpetsDatabase
let owner: StaffMember

beforeEach(async () => {
  db = new SraCarpetsDatabase(`ret_${Math.random().toString(36).slice(2)}`)
  await ensureSystemBootstrap(db)
  owner = (await db.staff_members.get(SYSTEM_IDS.OWNER_STAFF))!
})

const bal = async (id: string) => (await accountBalances(db)).find((x) => x.account_id === id)?.balance ?? 0
const pieces = async () => {
  const levels = await db.stock_balances.toArray()
  const locs = new Map((await db.locations.toArray()).map((l) => [l.id, l.name]))
  return levels
    .filter((l) => l.location_id)
    .map((l) => `${locs.get(l.location_id!)}:${l.sellable_qty}`)
    .join(' ')
}

async function setup(qty: number, chargedEach: number, costEach: number) {
  const { variants } = await createProduct(
    {
      name: 'Rug',
      category_id: SYSTEM_IDS.CAT_DOORMAT,
      track_rolls: false,
      variants: [
        { size_input: '2x3', base_unit: 'piece', default_sale_unit: 'piece', retail_price: 1500 },
      ],
    },
    owner,
    db
  )
  const v = variants[0]
  await postOpeningStock(
    { variant_id: v.id, location_id: SYSTEM_IDS.MAIN_SHOP_LOC, qty, unit: 'piece', unit_cost: costEach },
    owner,
    db
  )
  const { locationId } = await createCounterLocation(
    { name: 'Counter 1', code: 'C1', stock_mode: 'independent' },
    owner,
    db
  )
  const t = await dispatchTransfer(
    {
      from_location_id: SYSTEM_IDS.MAIN_SHOP_LOC,
      to_location_id: locationId,
      items: [{ variant_id: v.id, qty, unit: 'piece', counter_unit_cost: chargedEach }],
    },
    owner,
    db
  )
  const items = await db.stock_transfer_items.where('transfer_id').equals(t.id).toArray()
  await receiveTransfer(
    { transfer_id: t.id, lines: items.map((i) => ({ transfer_item_id: i.id, received_qty: i.sent_qty })) },
    owner,
    db
  )
  return { variantId: v.id, locationId }
}

async function sendBack(variantId: string, locationId: string, qty: number) {
  const back = await dispatchTransfer(
    {
      from_location_id: locationId,
      to_location_id: SYSTEM_IDS.MAIN_SHOP_LOC,
      items: [{ variant_id: variantId, qty, unit: 'piece' }],
    },
    owner,
    db
  )
  const items = await db.stock_transfer_items.where('transfer_id').equals(back.id).toArray()
  await receiveTransfer(
    { transfer_id: back.id, lines: items.map((i) => ({ transfer_item_id: i.id, received_qty: i.sent_qty })) },
    owner,
    db
  )
}

describe('unsold goods coming back to the shop', () => {
  it('a counter does not owe for goods it handed back', async () => {
    const { variantId, locationId } = await setup(3, 1200, 1000)
    expect((await counterAccount(locationId, db)).owed).toBe(3600)

    await sendBack(variantId, locationId, 3)

    const acc = await counterAccount(locationId, db)
    expect(acc.owed).toBe(0)
    expect(acc.charged_total).toBe(0)
    expect(await pieces()).toContain('Main Shop:3')
    expect(await pieces()).toContain('Counter 1:0')
  })

  it('the shop does not keep the profit on goods that came back', async () => {
    const { variantId, locationId } = await setup(3, 1200, 1000)
    expect(await bal(SYSTEM_IDS.ACC_COUNTER_MARGIN)).toBe(-600)

    await sendBack(variantId, locationId, 3)

    // the shop's shelf is worth exactly what it paid again, and it has earned nothing
    expect(await bal(SYSTEM_IDS.ACC_COUNTER_MARGIN)).toBe(0)
    expect(await bal(SYSTEM_IDS.ACC_INVENTORY)).toBe(3000)
    const row = (await locationReport(todayRange(), db)).find((r) => r.location_id === locationId)!
    expect(row.shop_margin_on_this_counter).toBe(0)
    expect(row.owes_shop).toBe(0)
  })

  it('only the goods still out are owed for', async () => {
    const { variantId, locationId } = await setup(3, 1200, 1000)
    await sendBack(variantId, locationId, 1)

    const acc = await counterAccount(locationId, db)
    expect(acc.owed).toBe(2400)
    expect(acc.charged_total).toBe(2400)
    expect(acc.charged_sent_total).toBe(3600)
    expect(acc.shop_margin).toBe(400)
    expect(await bal(SYSTEM_IDS.ACC_COUNTER_MARGIN)).toBe(-400)
  })

  it('goods going back cannot be priced again, which would double the margin', async () => {
    const { variantId, locationId } = await setup(1, 1200, 1000)
    await expect(
      dispatchTransfer(
        {
          from_location_id: locationId,
          to_location_id: SYSTEM_IDS.MAIN_SHOP_LOC,
          items: [{ variant_id: variantId, qty: 1, unit: 'piece', counter_unit_cost: 1200 }],
        },
        owner,
        db
      )
    ).rejects.toThrow(/not priced again/i)
  })
})
