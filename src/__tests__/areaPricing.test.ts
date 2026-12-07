import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it } from 'vitest'
import { SraCarpetsDatabase, ensureSystemBootstrap, SYSTEM_IDS } from '../db/dexie'
import type { StaffMember } from '../types/domain'
import { createProduct } from '../services/catalog'
import { postOpeningStock } from '../services/stockOps'
import { postSale } from '../services/sales'
import { parseSizeExpression, priceFromRatePerSqft, describeAreaPricing } from '../lib/sizeAndUnits'

/**
 * The owner quotes a carpet at ₹88 a square foot and writes the size as 3/5.
 * The customer must be charged the whole price — 88 × 15 = ₹1,320 — and the
 * same carpet must also be sellable cut to size at ₹88 a square foot.
 */

let db: SraCarpetsDatabase
let owner: StaffMember

beforeEach(async () => {
  db = new SraCarpetsDatabase(`area_${Math.random().toString(36).slice(2)}`)
  await ensureSystemBootstrap(db)
  owner = (await db.staff_members.get(SYSTEM_IDS.OWNER_STAFF))!
})

describe('size written the way a shop writes it', () => {
  it('reads 3/5 as 3 ft by 5 ft, 15 sq ft', () => {
    const r = parseSizeExpression('3/5')
    expect(r.valid).toBe(true)
    expect(r.widthFt).toBe(3)
    expect(r.lengthFt).toBe(5)
    expect(r.areaSqft).toBe(15)
    expect(r.display).toBe('3 × 5 ft')
  })

  it('still reads every other separator the shop already uses', () => {
    for (const input of ['3x5', '3*5', '3 X 5', '3×5', '3 / 5']) {
      const r = parseSizeExpression(input)
      expect(r.valid, input).toBe(true)
      expect(r.areaSqft, input).toBe(15)
    }
  })
})

describe('₹88 a square foot on a 3×5', () => {
  it('prices the whole piece at ₹1,320', () => {
    const priced = priceFromRatePerSqft(88, 15)
    expect(priced.piecePrice).toBe(1320)
    expect(priced.ratePerSqft).toBe(88)
  })

  it('says it in words on one line', () => {
    expect(describeAreaPricing(88, 15, '3 × 5 ft')).toBe('3 × 5 ft = 15 sq ft × ₹88 = ₹1,320')
  })

  it('creates the product with 1320 as its price, and sells one piece for 1320', async () => {
    const { variants } = await createProduct(
      {
        name: 'Bhutan carpet',
        category_id: SYSTEM_IDS.CAT_CARPET,
        track_rolls: false,
        variants: [
          {
            size_input: '3/5',
            base_unit: 'piece',
            default_sale_unit: 'piece',
            retail_rate_per_sqft: 88,
          },
        ],
      },
      owner,
      db
    )
    const variant = variants[0]
    expect(variant.size_display).toBe('3 × 5 ft')
    expect(variant.area_sqft).toBe(15)
    expect(variant.retail_rate_per_sqft).toBe(88)
    expect(variant.retail_price).toBe(1320)

    await postOpeningStock(
      { variant_id: variant.id, location_id: SYSTEM_IDS.MAIN_SHOP_LOC, qty: 2, unit: 'piece', unit_cost: 900 },
      owner,
      db
    )
    const walkin = (await db.customers.toArray()).find((c) => c.is_walk_in)!
    const { sale } = await postSale(
      {
        customer_id: walkin.id,
        location_id: SYSTEM_IDS.MAIN_SHOP_LOC,
        sale_type: 'retail',
        invoice_format: 'cash_memo',
        items: [{ variant_id: variant.id, qty: 1, sale_unit: 'piece', actual_unit_price: 1320 }],
        payment_lines: [{ method: 'cash', amount: 1320 }],
      },
      owner,
      db
    )
    expect(sale.grand_total).toBe(1320)
    expect(sale.gross_profit).toBe(420) // 1320 − 900
  })

  it('sells the same carpet cut to size — 9 sq ft at ₹88 leaves 1.4 pieces', async () => {
    const { variants } = await createProduct(
      {
        name: 'Runner roll',
        category_id: SYSTEM_IDS.CAT_CARPET,
        track_rolls: false,
        variants: [
          {
            size_input: '3/5',
            base_unit: 'piece',
            default_sale_unit: 'piece',
            retail_rate_per_sqft: 88,
          },
        ],
      },
      owner,
      db
    )
    const variant = variants[0]
    // an area-quoted carpet can be sold by the square foot, or the counter
    // could not serve a customer who wants a smaller piece
    expect(variant.allowed_sale_units).toContain('sqft')

    await postOpeningStock(
      { variant_id: variant.id, location_id: SYSTEM_IDS.MAIN_SHOP_LOC, qty: 2, unit: 'piece', unit_cost: 900 },
      owner,
      db
    )
    const walkin = (await db.customers.toArray()).find((c) => c.is_walk_in)!
    const { sale } = await postSale(
      {
        customer_id: walkin.id,
        location_id: SYSTEM_IDS.MAIN_SHOP_LOC,
        sale_type: 'retail',
        invoice_format: 'cash_memo',
        items: [{ variant_id: variant.id, qty: 9, sale_unit: 'sqft', actual_unit_price: 88 }],
        payment_lines: [{ method: 'cash', amount: 792 }],
      },
      owner,
      db
    )
    expect(sale.grand_total).toBe(792) // 9 × 88
    const balances = await db.stock_balances.where('variant_id').equals(variant.id).toArray()
    // 2 pieces = 30 sq ft; 9 sq ft sold leaves 21 sq ft = 1.4 pieces
    expect(balances[0].sellable_qty).toBeCloseTo(1.4, 4)
  })

  it('an explicit piece price beats a derived one, so nothing overrides the owner', async () => {
    const { variants } = await createProduct(
      {
        name: 'Special carpet',
        category_id: SYSTEM_IDS.CAT_CARPET,
        track_rolls: false,
        variants: [
          {
            size_input: '3/5',
            base_unit: 'piece',
            default_sale_unit: 'piece',
            retail_rate_per_sqft: 88,
            retail_price: 1250, // the owner typed this deliberately
          },
        ],
      },
      owner,
      db
    )
    expect(variants[0].retail_price).toBe(1250)
  })
})
