import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it } from 'vitest'
import { SraCarpetsDatabase, ensureSystemBootstrap, SYSTEM_IDS } from '../db/dexie'
import type { StaffMember } from '../types/domain'
import { createProduct, createCounterLocation, createCustomer } from '../services/catalog'
import { postOpeningStock, dispatchTransfer, receiveTransfer } from '../services/stockOps'
import { recordCustomerCollection } from '../services/sales'
import { cashDrawerBalance } from '../services/cash'
import { accountBalances, verifyAllJournalsBalanced } from '../services/journal'

/**
 * A counter that sold goods on the shop's behalf hands over money. That money
 * is real cash even when nobody itemises what was sold, so it must land in the
 * drawer and against the counter's account — never disappear.
 */
let db: SraCarpetsDatabase
let owner: StaffMember

beforeEach(async () => {
  db = new SraCarpetsDatabase(`settle_${Math.random().toString(36).slice(2)}`)
  await ensureSystemBootstrap(db)
  owner = (await db.staff_members.get(SYSTEM_IDS.OWNER_STAFF))!
})

describe('counter hands money over', () => {
  it('records cash with nothing itemised, and the drawer reflects it', async () => {
    const { variants } = await createProduct(
      {
        name: 'Rug',
        category_id: SYSTEM_IDS.CAT_DOORMAT,
        track_rolls: false,
        variants: [{ size_input: '2x3', base_unit: 'piece', default_sale_unit: 'piece', retail_price: 1800 }],
      },
      owner,
      db
    )
    await postOpeningStock(
      { variant_id: variants[0].id, location_id: SYSTEM_IDS.MAIN_SHOP_LOC, qty: 5, unit: 'piece', unit_cost: 1000 },
      owner,
      db
    )
    const { locationId } = await createCounterLocation(
      { name: 'Dadar', code: 'DD', stock_mode: 'independent' },
      owner,
      db
    )
    const counterCustomer = await createCustomer(
      { name: 'Counter — Dadar', phone: '00000', customer_type: 'wholesale', notes: 'auto' },
      owner,
      db
    )

    const before = await cashDrawerBalance(locationId, db)
    await recordCustomerCollection(
      {
        customer_id: counterCustomer.id,
        location_id: locationId,
        amount: 5000,
        payment_method: 'cash',
        allocations: [],
        notes: 'Counter handed over cash, nothing itemised',
      },
      owner,
      db
    )
    const after = await cashDrawerBalance(locationId, db)
    expect(after - before).toBeCloseTo(5000, 2)

    const check = await verifyAllJournalsBalanced(db)
    expect(check.allBalanced).toBe(true)
    // the money sits as an advance the counter can draw goods against
    const bal = await accountBalances(db)
    const adv = bal.find((b) => b.account_id === SYSTEM_IDS.ACC_CUST_ADV)?.balance ?? 0
    expect(Math.abs(adv)).toBeCloseTo(5000, 2)
  })
})
