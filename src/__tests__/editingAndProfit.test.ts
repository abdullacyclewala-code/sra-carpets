import { describe, it, expect, beforeEach } from 'vitest'
import 'fake-indexeddb/auto'
import { SraCarpetsDatabase, ensureSystemBootstrap, getBusinessSettings, saveBusinessSettings, SYSTEM_IDS } from '../db/dexie'
import { adjustStockByHand, postOpeningStock } from '../services/stockOps'
import { updateProduct, createProduct } from '../services/catalog'
import { counterProfitRule, profitByPercent } from '../services/counterDay'
import type { StaffMember } from '../types/domain'

/**
 * The four corrections the owner asked for:
 *   1. rename / resize / reprice a product after it exists
 *   2. add or remove pieces to fix a counting mistake
 *   3. per-employee vs shop-wide counter profit rule
 *   4. the percentage split itself
 *
 * Past bills must never move. Stock must never go negative through a correction.
 */

let db: SraCarpetsDatabase
let seq = 0

const owner = (): StaffMember =>
  ({
    id: SYSTEM_IDS.OWNER,
    code: 'OWNER',
    full_name: 'Owner',
    role: 'owner',
    pin_hash: 'x',
    is_active: true,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
  }) as StaffMember

beforeEach(async () => {
  db = new SraCarpetsDatabase(`features-test-${++seq}`)
  await ensureSystemBootstrap(db)
})

async function makeProduct(qty = 10) {
  const created = await createProduct(
    {
      name: 'Sparkle',
      category_id: SYSTEM_IDS.CAT_CARPET,
      track_rolls: false,
      tax_rate_percent: 0,
      variants: [
        {
          size_input: '3x5',
          shape: 'rectangle',
          base_unit: 'piece',
          default_sale_unit: 'piece',
          retail_price: 1320,
          net_rate_reference: 1125,
        },
      ],
    },
    owner(),
    db
  )
  const variant = created.variants[0]
  await postOpeningStock(
    { variant_id: variant.id, location_id: SYSTEM_IDS.MAIN_SHOP_LOC, qty, unit: 'piece', unit_cost: 1125 },
    owner(),
    db
  )
  return { product: created.product, variant }
}

describe('editing a product after it exists', () => {
  it('renames the product and re-sizes the variant', async () => {
    const { product, variant } = await makeProduct()
    const res = await updateProduct(
      {
        product_id: product.id,
        name: 'Sparkle Premium',
        variants: [{ id: variant.id, size_input: '4x6' }],
      },
      owner(),
      db
    )
    expect(res.product.name).toBe('Sparkle Premium')
    const after = await db.product_variants.get(variant.id)
    expect(after?.area_sqft).toBe(24)
    expect(after?.width_ft).toBe(4)
    expect(after?.length_ft).toBe(6)
  })

  it('records a price correction in the dated price history', async () => {
    const { product, variant } = await makeProduct()
    await updateProduct(
      { product_id: product.id, variants: [{ id: variant.id, retail_price: 1500 }] },
      owner(),
      db
    )
    const after = await db.product_variants.get(variant.id)
    expect(after?.retail_price).toBe(1500)
    const history = await db.product_prices.where('variant_id').equals(variant.id).toArray()
    const retail = history.filter((h) => h.price_type === 'retail').sort((a, b) => a.effective_from.localeCompare(b.effective_from))
    expect(retail.length).toBeGreaterThan(1)
    expect(retail.at(-1)?.new_price).toBe(1500)
    // the old price is still on the earlier row — history is never rewritten
    expect(retail[0].new_price).toBe(1320)
  })

  it('a cost correction reaches the lots the Stock screen reads', async () => {
    const { product, variant } = await makeProduct(8)
    const before = await db.stock_lots.where('variant_id').equals(variant.id).toArray()
    expect(before[0].unit_cost).toBe(1125)

    await updateProduct(
      { product_id: product.id, variants: [{ id: variant.id, net_rate_reference: 1824 }] },
      owner(),
      db
    )

    const lots = await db.stock_lots.where('variant_id').equals(variant.id).toArray()
    expect(lots[0].unit_cost).toBe(1824)
    expect(lots[0].landed_unit_cost).toBe(1824)
  })

  it('editing a price leaves the printed size alone', async () => {
    const { product, variant } = await makeProduct()
    const original = (await db.product_variants.get(variant.id))!.size_display
    await updateProduct(
      { product_id: product.id, variants: [{ id: variant.id, size_input: '4 × 6 ft', retail_price: 1500 }] },
      owner(),
      db
    )
    const after = await db.product_variants.get(variant.id)
    // same dimensions, so the shop's own wording survives
    expect(after?.size_display).toBe(original)
    expect(after?.retail_price).toBe(1500)
  })

  it('refuses an empty name or a nonsense size', async () => {
    const { product, variant } = await makeProduct()
    await expect(updateProduct({ product_id: product.id, name: '   ' }, owner(), db)).rejects.toThrow()
    await expect(
      updateProduct({ product_id: product.id, variants: [{ id: variant.id, size_input: 'abc' }] }, owner(), db)
    ).rejects.toThrow()
  })
})

describe('correcting a counting mistake', () => {
  it('adds pieces and leaves a reason behind', async () => {
    const { variant } = await makeProduct(10)
    const res = await adjustStockByHand(
      {
        location_id: SYSTEM_IDS.MAIN_SHOP_LOC,
        variant_id: variant.id,
        delta_qty: 5,
        reason: 'five more found in the back',
      },
      owner(),
      db
    )
    expect(res.newQty).toBe(15)
    const movements = await db.stock_movements
      .where('variant_id')
      .equals(variant.id)
      .filter((m) => m.movement_type === 'manual_correction')
      .toArray()
    expect(movements).toHaveLength(1)
    expect(movements[0].reason).toContain('back')
  })

  it('removes pieces', async () => {
    const { variant } = await makeProduct(10)
    const res = await adjustStockByHand(
      { location_id: SYSTEM_IDS.MAIN_SHOP_LOC, variant_id: variant.id, delta_qty: -3, reason: 'entered twice' },
      owner(),
      db
    )
    expect(res.newQty).toBe(7)
  })

  it('will not take the shelf below zero', async () => {
    const { variant } = await makeProduct(2)
    await expect(
      adjustStockByHand(
        { location_id: SYSTEM_IDS.MAIN_SHOP_LOC, variant_id: variant.id, delta_qty: -5, reason: 'oops' },
        owner(),
        db
      )
    ).rejects.toThrow(/cannot remove/i)
  })

  it('insists on a reason', async () => {
    const { variant } = await makeProduct()
    await expect(
      adjustStockByHand(
        { location_id: SYSTEM_IDS.MAIN_SHOP_LOC, variant_id: variant.id, delta_qty: 1, reason: '  ' },
        owner(),
        db
      )
    ).rejects.toThrow(/why/i)
  })
})

describe('the counter profit rule', () => {
  it('40% of the sale is the counter’s profit', () => {
    expect(profitByPercent(1000, 0.4)).toBe(400)
    expect(profitByPercent(10000, 0.4)).toBe(4000)
    expect(profitByPercent(0, 0.4)).toBe(0)
  })

  it('never gives away more than was sold', () => {
    expect(profitByPercent(1000, 1.5)).toBe(1000)
    expect(profitByPercent(1000, -0.2)).toBe(0)
  })

  it('falls back to manual when the shop has not chosen', async () => {
    const rule = await counterProfitRule(SYSTEM_IDS.MAIN_SHOP_LOC, db)
    expect(rule.mode).toBe('manual')
    expect(rule.source).toBe('default')
  })

  it('uses the shop default when no employee has a rule', async () => {
    const settings = await getBusinessSettings(db)
    await saveBusinessSettings({ ...settings, counter_profit_mode: 'percent', counter_profit_percent: 40 }, db)
    const rule = await counterProfitRule(SYSTEM_IDS.MAIN_SHOP_LOC, db)
    expect(rule.mode).toBe('percent')
    expect(rule.percent).toBeCloseTo(0.4)
    expect(rule.source).toBe('shop')
  })
})

describe('taking a product off the shelf', () => {
  it('hides it from the shop without erasing its history', async () => {
    const { product, variant } = await makeProduct()

    // sell one first, so there is history worth protecting
    await db.product_variants.get(variant.id)
    await db.sales.put({
      id: 'sale-1',
      invoice_number: 'SRA/2026-27/0001',
      customer_id: SYSTEM_IDS.WALKIN_CUSTOMER,
      location_id: SYSTEM_IDS.MAIN_SHOP_LOC,
      sale_type: 'retail',
      invoice_format: 'cash_memo',
      sale_date: '2026-12-08',
      subtotal: 1320,
      discount_total: 0,
      tax_total: 0,
      grand_total: 1320,
      amount_paid: 1320,
      balance_due: 0,
      status: 'posted',
      created_by: SYSTEM_IDS.OWNER,
      created_at: '2026-12-08T10:00:00Z',
      updated_at: '2026-12-08T10:00:00Z',
    } as never)

    await updateProduct({ product_id: product.id, is_active: false }, owner(), db)

    const hidden = await db.products.get(product.id)
    expect(hidden?.is_active).toBe(false)
    // the sale and the variant are untouched
    expect(await db.sales.get('sale-1')).toBeTruthy()
    expect((await db.product_variants.get(variant.id))?.is_active).toBe(true)
  })
})
