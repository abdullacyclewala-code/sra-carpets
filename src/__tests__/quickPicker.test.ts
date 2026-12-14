import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it } from 'vitest'
import { SraCarpetsDatabase, ensureSystemBootstrap, SYSTEM_IDS } from '../db/dexie'
import type { StaffMember } from '../types/domain'
import { createCategory, createProduct } from '../services/catalog'
import { postOpeningStock } from '../services/stockOps'
import {
  postQuickBill,
  quickPendings,
  stockInQuickProduct,
  priceQuickLine,
  type QuickPin,
} from '../services/quickBill'
import {
  blankNewLine,
  buildPriceRows,
  convertUnit,
  deriveCategoryPrefix,
  draftFromRow,
  draftToPin,
  estimateBill,
  filterPriceRows,
  findSavedMatch,
  plainNum,
} from '../services/quickPicker'
import { dashboardMetrics } from '../services/reports'

/**
 * Price-list billing: every pic saved with both prices, bills made by picking
 * from the list — stock or no stock — and new products typed on the bill and
 * saved for the next one.
 */

let db: SraCarpetsDatabase
let owner: StaffMember

beforeEach(async () => {
  db = new SraCarpetsDatabase(`qp_${Math.random().toString(36).slice(2)}`)
  await ensureSystemBootstrap(db)
  owner = (await db.staff_members.get(SYSTEM_IDS.OWNER_STAFF))!
})

const RANGE = { from: '2000-01-01', to: '2999-12-31' }
const HOLDER = `loc:${SYSTEM_IDS.MAIN_SHOP_LOC}`

async function readAll() {
  const [products, variants, prices, lots, categories, balances] = await Promise.all([
    db.products.toArray(),
    db.product_variants.toArray(),
    db.product_prices.toArray(),
    db.stock_lots.toArray(),
    db.categories.toArray(),
    db.stock_balances.toArray(),
  ])
  return { products, variants, prices, lots, categories, balances }
}

async function rowsNow() {
  return buildPriceRows({ ...(await readAll()), holderKey: HOLDER })
}

/** A saved doormat: sells ₹100, cost ₹80, 10 pieces on the shelf. */
async function savedDoormat(name = 'Sada Doormat', sell = 100, cost = 80, qty = 10) {
  const { variants } = await createProduct(
    {
      name,
      category_id: SYSTEM_IDS.CAT_DOORMAT,
      track_rolls: false,
      variants: [
        {
          size_input: '',
          shape: 'custom',
          base_unit: 'piece',
          default_sale_unit: 'piece',
          retail_price: sell,
          net_rate_reference: cost,
        },
      ],
    },
    owner,
    db
  )
  const variant = variants[0]
  if (qty > 0) {
    await postOpeningStock(
      { variant_id: variant.id, location_id: SYSTEM_IDS.MAIN_SHOP_LOC, qty, unit: 'piece', unit_cost: cost },
      owner,
      db
    )
  }
  return variant
}

describe('the price list: every pic with both prices, under its category', () => {
  it('lists a saved product with its selling price, its cost and its category', async () => {
    await savedDoormat('Sada Doormat', 100, 80, 5)
    const rows = await rowsNow()
    const row = rows.find((r) => r.name === 'Sada Doormat')!
    expect(row.sell).toBe(100)
    expect(row.cost).toBe(80)
    expect(row.categoryName).toBe('Doormat')
    expect(row.stock).toBe(5)
    expect(row.size).toBe('')
  })

  it('shows what the shelf actually paid when stock lots exist — the same rule as Stock', async () => {
    const variant = await savedDoormat('Old Cost Doormat', 100, 80, 0)
    await postOpeningStock(
      { variant_id: variant.id, location_id: SYSTEM_IDS.MAIN_SHOP_LOC, qty: 4, unit: 'piece', unit_cost: 92 },
      owner,
      db
    )
    const row = (await rowsNow()).find((r) => r.variantId === variant.id)!
    // the lots on the shelf say ₹92, the catalogue reference says ₹80 — the shelf wins
    expect(row.cost).toBe(92)
  })

  it('reads the newest retail price change, not the opening one', async () => {
    const variant = await savedDoormat('Changed Price Mat', 100, 80, 1)
    const { changeVariantPrice } = await import('../services/catalog')
    await changeVariantPrice({ variant_id: variant.id, price_type: 'retail', new_price: 125 }, owner, db)
    const row = (await rowsNow()).find((r) => r.variantId === variant.id)!
    expect(row.sell).toBe(125)
  })

  it('filters by category chip and by words typed in search', async () => {
    await savedDoormat('Sada Doormat', 100, 80, 1)
    const { variants } = await createProduct(
      {
        name: 'Sparkle Carpet',
        category_id: SYSTEM_IDS.CAT_CARPET,
        track_rolls: false,
        variants: [
          { size_input: '3/5', base_unit: 'piece', default_sale_unit: 'piece', retail_price: 1320, net_rate_reference: 1125 },
        ],
      },
      owner,
      db
    )
    const rows = await rowsNow()
    expect(filterPriceRows(rows, { categoryId: SYSTEM_IDS.CAT_DOORMAT }).map((r) => r.name)).toEqual(['Sada Doormat'])
    expect(filterPriceRows(rows, { categoryId: SYSTEM_IDS.CAT_CARPET }).map((r) => r.name)).toEqual(['Sparkle Carpet'])
    expect(filterPriceRows(rows, { search: 'sparkle 3' }).map((r) => r.variantId)).toEqual([variants[0].id])
    expect(filterPriceRows(rows, { search: 'nothing like this' })).toHaveLength(0)
  })

  it('leaves out products that were taken off the shelf', async () => {
    const v = await savedDoormat('Gone Doormat', 100, 80, 1)
    const product = await db.products.get(v.product_id)!
    await db.products.put({ ...product!, is_active: false })
    expect((await rowsNow()).find((r) => r.variantId === v.id)).toBeUndefined()
  })
})

describe('billing a saved product regardless of stock', () => {
  it('bills 3 off a saved product with 10 on the shelf: FIFO cost, stock falls to 7', async () => {
    const variant = await savedDoormat('Sada Doormat', 100, 80, 10)
    const row = (await rowsNow()).find((r) => r.variantId === variant.id)!
    const line = draftFromRow(row)
    line.qty = '3'

    const res = await postQuickBill(
      {
        location_id: SYSTEM_IDS.MAIN_SHOP_LOC,
        payment_lines: [{ method: 'cash', amount: 300 }],
        lines: [draftToPin(line)],
      },
      owner,
      db
    )

    expect(res.sale.grand_total).toBe(300)
    expect(res.sale.total_cogs).toBe(240) // 3 × ₹80 from the shelf's lots
    expect(res.sale.gross_profit).toBe(60)
    expect(res.lines[0].qty_consumed_from_stock).toBe(3)
    expect(res.lines[0].qty_unknown).toBe(0)

    const balance = await db.stock_balances.where('holder_key').equals(HOLDER).first()
    expect(balance?.sellable_qty).toBe(7)
    // nothing new was created — the saved product was reused
    expect((await db.products.toArray()).filter((p) => p.name === 'Sada Doormat')).toHaveLength(1)
    expect((await db.quick_pending.toArray())).toHaveLength(0)
  })

  it('bills a saved product with ZERO in stock: the bill goes through at the typed cost', async () => {
    const variant = await savedDoormat('Empty Shelf Mat', 100, 80, 0)
    const row = (await rowsNow()).find((r) => r.variantId === variant.id)!
    expect(row.stock).toBe(0)

    const line = draftFromRow(row)
    line.qty = '2'
    const res = await postQuickBill(
      {
        location_id: SYSTEM_IDS.MAIN_SHOP_LOC,
        payment_lines: [{ method: 'cash', amount: 200 }],
        lines: [draftToPin(line)],
      },
      owner,
      db
    )

    expect(res.sale.grand_total).toBe(200)
    expect(res.sale.total_cogs).toBe(160) // 2 × ₹80 typed/saved cost
    expect(res.sale.gross_profit).toBe(40)
    expect(res.lines[0].qty_consumed_from_stock).toBe(0)
    expect(res.lines[0].qty_unknown).toBe(2)
    // the pieces billed without stock are waiting to be stocked in — on this variant
    const pending = await quickPendings(db)
    expect(pending).toHaveLength(1)
    expect(pending[0].variant_id).toBe(variant.id)
    expect(pending[0].qty_sold).toBe(2)
    // the product is the same saved one, never a duplicate
    expect((await db.products.toArray()).filter((p) => p.name === 'Empty Shelf Mat')).toHaveLength(1)
  })

  it('adds as many pieces as asked — more than on the shelf — the rest is flagged unknown', async () => {
    const variant = await savedDoormat('Half Stock Mat', 100, 80, 4)
    const row = (await rowsNow()).find((r) => r.variantId === variant.id)!
    const line = draftFromRow(row)
    line.qty = '6'

    const res = await postQuickBill(
      {
        location_id: SYSTEM_IDS.MAIN_SHOP_LOC,
        payment_lines: [{ method: 'cash', amount: 600 }],
        lines: [draftToPin(line)],
      },
      owner,
      db
    )
    expect(res.lines[0].qty_consumed_from_stock).toBe(4)
    expect(res.lines[0].qty_unknown).toBe(2)
    expect(res.sale.total_cogs).toBe(480) // 6 × ₹80 — 4 from lots, 2 at typed cost
    expect(res.sale.gross_profit).toBe(120)
    const balance = await db.stock_balances.where('holder_key').equals(HOLDER).first()
    expect(balance?.sellable_qty).toBe(0)
  })

  it('the screen estimate is the posted bill to the rupee (saved + new, part from stock)', async () => {
    const variant = await savedDoormat('Estimate Doormat', 100, 80, 2)
    const data = await readAll()
    const rows = buildPriceRows({ ...data, holderKey: HOLDER })
    const savedRow = rows.find((r) => r.variantId === variant.id)!

    const savedLine = draftFromRow(savedRow)
    savedLine.qty = '3' // 2 from stock + 1 unknown

    const newLine = blankNewLine(SYSTEM_IDS.CAT_DOORMAT)
    newLine.name = 'Brand New Mat'
    newLine.size = '16/24'
    newLine.sizeUnit = 'inch'
    newLine.sell = '150'
    newLine.cost = '110'
    newLine.qty = '2'

    const est = estimateBill([savedLine, newLine], {
      rows,
      holderKey: HOLDER,
      snapshot: { balances: data.balances, lots: data.lots },
    })

    const res = await postQuickBill(
      {
        location_id: SYSTEM_IDS.MAIN_SHOP_LOC,
        payment_lines: [{ method: 'cash', amount: est.total }],
        lines: [draftToPin(savedLine), draftToPin(newLine)],
      },
      owner,
      db
    )

    expect(est.total).toBe(300 + 300)
    expect(res.sale.grand_total).toBe(est.total)
    expect(res.sale.total_cogs).toBe(est.cost)
    expect(res.sale.gross_profit).toBe(est.profit)
    // traced by hand: 3 × ₹80 (2 of them off the shelf at its ₹80 lot) + 2 × ₹110 = ₹460
    expect(est.cost).toBe(460)
    expect(est.profit).toBe(140)
    expect(est.perLine[savedLine.key].fromStock).toBe(2)
    expect(est.perLine[savedLine.key].unknown).toBe(1)
    expect(est.perLine[newLine.key].unknown).toBe(2)
  })

  it('a saved product whose cost was never recorded still bills — at ₹0 cost, like the old screen', async () => {
    const { variants } = await createProduct(
      {
        name: 'No Cost Yet Mat',
        category_id: SYSTEM_IDS.CAT_DOORMAT,
        track_rolls: false,
        variants: [{ size_input: '', shape: 'custom', base_unit: 'piece', default_sale_unit: 'piece', retail_price: 150 }],
      },
      owner,
      db
    )
    const row = (await rowsNow()).find((r) => r.variantId === variants[0].id)!
    expect(row.cost).toBe(0)
    const line = draftFromRow(row) // cost stays blank
    const est = estimateBill([line], {
      rows: await rowsNow(),
      holderKey: HOLDER,
      snapshot: { balances: [], lots: [] },
    })
    expect(est.perLine[line.key].ok).toBe(true)
    expect(est.perLine[line.key].error).toBeUndefined()
    expect(est.total).toBe(150)
    expect(est.cost).toBe(0)
    const res = await postQuickBill(
      {
        location_id: SYSTEM_IDS.MAIN_SHOP_LOC,
        payment_lines: [{ method: 'cash', amount: 150 }],
        lines: [draftToPin(line)],
      },
      owner,
      db
    )
    expect(res.sale.grand_total).toBe(150)
    expect(res.sale.gross_profit).toBe(150)
  })

  it('two lines of the same saved product never claim the same stock twice', async () => {
    const variant = await savedDoormat('Twice Billed Mat', 100, 80, 3)
    const row = (await rowsNow()).find((r) => r.variantId === variant.id)!
    const a = draftFromRow(row)
    a.qty = '2'
    const b = draftFromRow(row)
    b.qty = '2'

    const est = estimateBill([a, b], {
      rows: await rowsNow(),
      holderKey: HOLDER,
      snapshot: { balances: (await readAll()).balances, lots: (await readAll()).lots },
    })
    expect(est.perLine[a.key].fromStock).toBe(2)
    // only 1 piece was left for the second line — the other is unknown, at cost
    expect(est.perLine[b.key].fromStock).toBe(1)
    expect(est.perLine[b.key].unknown).toBe(1)
    expect(est.cost).toBe(320)

    const res = await postQuickBill(
      {
        location_id: SYSTEM_IDS.MAIN_SHOP_LOC,
        payment_lines: [{ method: 'cash', amount: 400 }],
        lines: [draftToPin(a), draftToPin(b)],
      },
      owner,
      db
    )
    expect(res.sale.total_cogs).toBe(est.cost)
    const balance = await db.stock_balances.where('holder_key').equals(HOLDER).first()
    expect(balance?.sellable_qty).toBe(0)
  })
})

describe('a product from the catalogue keeps its own area and both prices', () => {
  it('bills an inches doormat at its saved price and never re-reads its size as feet', async () => {
    const { variants } = await createProduct(
      {
        name: 'Welspun 16/24',
        category_id: SYSTEM_IDS.CAT_DOORMAT,
        track_rolls: false,
        variants: [
          {
            size_input: '16/24',
            size_unit: 'inch',
            base_unit: 'piece',
            default_sale_unit: 'piece',
            retail_price: 220,
            net_rate_reference: 160,
          },
        ],
      },
      owner,
      db
    )
    const row = (await rowsNow()).find((r) => r.variantId === variants[0].id)!
    expect(row.size).toBe('16 × 24 in')
    expect(row.areaSqft).toBeCloseTo(2.6667, 3)

    const line = draftFromRow(row)
    line.qty = '2'
    const pin = draftToPin(line)
    expect(pin.area_sqft).toBeCloseTo(2.6667, 3)
    const priced = priceQuickLine(pin)
    expect(priced.total).toBe(440)
    expect(priced.cost_total).toBe(320)
  })

  it('a trade shorthand size (22/55) keeps the catalogue area it was saved with', async () => {
    const { variants } = await createProduct(
      {
        name: 'Design 22/55',
        category_id: SYSTEM_IDS.CAT_CARPET,
        track_rolls: false,
        variants: [
          {
            size_input: '22/55',
            shape: 'custom',
            manual_area_sqft: 6,
            base_unit: 'piece',
            default_sale_unit: 'piece',
            retail_price: 600,
            net_rate_reference: 450,
          },
        ],
      },
      owner,
      db
    )
    const row = (await rowsNow()).find((r) => r.variantId === variants[0].id)!
    expect(row.areaSqft).toBe(6)
    // read as feet, 22/55 would be 1,210 sq ft — the saved area must win
    expect(priceQuickLine(draftToPin({ ...draftFromRow(row), sellUnit: 'sqft', sell: '100' })).area_sqft).toBe(6)
    expect(priceQuickLine(draftToPin({ ...draftFromRow(row), sellUnit: 'sqft', sell: '100' })).total).toBe(600)
  })

  it('flipping a saved carpet to ₹/sqft divides its price by its own area: ₹1,320 on 3×5 → ₹88', async () => {
    const { variants } = await createProduct(
      {
        name: 'Sparkle Carpet',
        category_id: SYSTEM_IDS.CAT_CARPET,
        track_rolls: false,
        variants: [
          {
            size_input: '3/5',
            base_unit: 'piece',
            default_sale_unit: 'piece',
            retail_price: 1320,
            retail_rate_per_sqft: 88,
            net_rate_reference: 1125,
          },
        ],
      },
      owner,
      db
    )
    const row = (await rowsNow()).find((r) => r.variantId === variants[0].id)!
    const line = draftFromRow(row)
    const sq = convertUnit(line, 'sell', 'sqft')
    expect(sq.sellUnit).toBe('sqft')
    expect(Number(sq.sell)).toBe(88)
    const sqCost = convertUnit(sq, 'cost', 'sqft')
    expect(Number(sqCost.cost)).toBe(75) // ₹1,125 ÷ 15
    // flipping back restores the piece price
    const back = convertUnit(sqCost, 'sell', 'piece')
    expect(Number(back.sell)).toBe(1320)
    expect(Number(convertUnit(sqCost, 'cost', 'piece').cost)).toBe(1125)
  })

  it('a saved product with a per-sqft cost is billed honestly from the saved numbers', async () => {
    const { variants } = await createProduct(
      {
        name: 'Paris Carpet',
        category_id: SYSTEM_IDS.CAT_CARPET,
        track_rolls: false,
        variants: [
          { size_input: '4/6', base_unit: 'piece', default_sale_unit: 'piece', retail_price: 2112, retail_rate_per_sqft: 88, net_rate_reference: 1800 },
        ],
      },
      owner,
      db
    )
    const row = (await rowsNow()).find((r) => r.variantId === variants[0].id)!
    const line = convertUnit(convertUnit(draftFromRow(row), 'sell', 'sqft'), 'cost', 'sqft')
    expect(Number(line.sell)).toBe(88)
    expect(Number(line.cost)).toBe(75)
    const priced = priceQuickLine(draftToPin(line))
    expect(priced.total).toBe(2112) // 88 × 24 sq ft
    expect(priced.cost_total).toBe(1800) // 75 × 24
  })
})

describe('a new product typed on the bill is saved, with both prices, and reused next time', () => {
  it('saves name, category, selling and cost — and the next price list shows it', async () => {
    const line = blankNewLine(SYSTEM_IDS.CAT_DOORMAT)
    line.name = 'Tufted Mat XL'
    line.size = '20/30'
    line.sizeUnit = 'inch'
    line.sell = '320'
    line.cost = '240'
    line.qty = '2'

    const res = await postQuickBill(
      {
        location_id: SYSTEM_IDS.MAIN_SHOP_LOC,
        payment_lines: [{ method: 'cash', amount: 640 }],
        lines: [draftToPin(line)],
      },
      owner,
      db
    )
    expect(res.sale.grand_total).toBe(640)
    expect(res.sale.total_cogs).toBe(480)
    expect(res.sale.gross_profit).toBe(160)

    const product = await db.products.get(res.lines[0].product_id)!
    expect(product?.name).toBe('Tufted Mat XL')
    expect(product?.category_id).toBe(SYSTEM_IDS.CAT_DOORMAT)
    const variant = await db.product_variants.get(res.lines[0].variant.id)!
    expect(variant?.retail_price).toBe(320)
    expect(variant?.net_rate_reference).toBe(240)

    // the next bill: the product is on the price list with both prices
    const row = (await rowsNow()).find((r) => r.variantId === variant!.id)!
    expect(row.sell).toBe(320)
    expect(row.cost).toBe(240)
    expect(row.categoryName).toBe('Doormat')
    expect(row.size).toBe('20 × 30 in')
    expect(row.stock).toBe(0)
  })

  it('typing the same new product again on the next bill reuses it — never a second copy', async () => {
    const mk = () => {
      const l = blankNewLine(SYSTEM_IDS.CAT_DOORMAT)
      l.name = 'Repeat New Mat'
      l.size = '4/6'
      l.sell = '500'
      l.cost = '380'
      l.qty = '1'
      return draftToPin(l)
    }
    const first = await postQuickBill(
      { location_id: SYSTEM_IDS.MAIN_SHOP_LOC, payment_lines: [{ method: 'cash', amount: 500 }], lines: [mk()] },
      owner,
      db
    )
    const second = await postQuickBill(
      { location_id: SYSTEM_IDS.MAIN_SHOP_LOC, payment_lines: [{ method: 'cash', amount: 500 }], lines: [mk()] },
      owner,
      db
    )
    expect(second.lines[0].product_id).toBe(first.lines[0].product_id)
    expect((await db.products.toArray()).filter((p) => p.name === 'Repeat New Mat')).toHaveLength(1)
  })

  it('a cost typed per sq ft is saved as the piece cost — Stock shows ₹2,040, not ₹85', async () => {
    const line = blankNewLine(SYSTEM_IDS.CAT_CARPET)
    line.name = 'Sqft Cost Carpet'
    line.size = '4*6'
    line.sell = '200'
    line.sellUnit = 'piece'
    line.cost = '85'
    line.costUnit = 'sqft'
    line.qty = '1'
    const res = await postQuickBill(
      { location_id: SYSTEM_IDS.MAIN_SHOP_LOC, payment_lines: [{ method: 'cash', amount: 200 }], lines: [draftToPin(line)] },
      owner,
      db
    )
    const variant = await db.product_variants.get(res.lines[0].variant.id)!
    expect(variant?.net_rate_reference).toBe(2040) // ₹85 × 24 sq ft
    expect(res.sale.total_cogs).toBe(2040)
  })

  it('a new product saved with a brand-new category is grouped under it next time', async () => {
    const cat = await createCategory({ name: 'Prayer Mat', sku_prefix: 'PM', default_base_unit: 'piece' }, owner, db)
    const line = blankNewLine(cat.id)
    line.name = 'Janamaz Soft'
    line.sell = '450'
    line.cost = '300'
    await postQuickBill(
      { location_id: SYSTEM_IDS.MAIN_SHOP_LOC, payment_lines: [{ method: 'cash', amount: 450 }], lines: [draftToPin(line)] },
      owner,
      db
    )
    const row = (await rowsNow()).find((r) => r.name === 'Janamaz Soft')!
    expect(row.categoryName).toBe('Prayer Mat')
    expect(row.sell).toBe(450)
    expect(row.cost).toBe(300)
  })

  it('a category invented on the spot gets a free, valid SKU prefix', () => {
    expect(deriveCategoryPrefix('Prayer Mat', ['CAR', 'DM', 'RN'])).toBe('PRA')
    expect(deriveCategoryPrefix('Door Mat', ['CAR', 'DM', 'RN'])).toBe('DOO')
    // taken prefixes are skipped, never reused: PRA and PRAY are used, so PR is next
    expect(deriveCategoryPrefix('PRAYER', ['PRA', 'PRAY'])).toBe('PR')
    const taken = ['PRA', 'PRAY', 'PR', 'PRAYER'.slice(0, 4)]
    const picked = deriveCategoryPrefix('Prayer', taken)!
    expect(picked).toMatch(/^[A-Z]{2,4}$/)
    expect(taken).not.toContain(picked)
    // a name with fewer than two letters cannot make a prefix
    expect(deriveCategoryPrefix('A', [])).toBeNull()
  })
})

describe('saved and new products mixed on the same bill', () => {
  it('one bill: a saved doormat (some stock), a saved carpet and a brand-new mat', async () => {
    const dm = await savedDoormat('Mix Doormat', 100, 80, 2)
    const { variants } = await createProduct(
      {
        name: 'Mix Carpet',
        category_id: SYSTEM_IDS.CAT_CARPET,
        track_rolls: false,
        variants: [{ size_input: '3/5', base_unit: 'piece', default_sale_unit: 'piece', retail_price: 1320, net_rate_reference: 1125 }],
      },
      owner,
      db
    )
    await postOpeningStock(
      { variant_id: variants[0].id, location_id: SYSTEM_IDS.MAIN_SHOP_LOC, qty: 1, unit: 'piece', unit_cost: 1125 },
      owner,
      db
    )

    const rows = await rowsNow()
    const dmRow = rows.find((r) => r.variantId === dm.id)!
    const cpRow = rows.find((r) => r.variantId === variants[0].id)!

    const l1 = { ...draftFromRow(dmRow), qty: '4' } // 2 stocked + 2 unknown
    const l2 = draftFromRow(cpRow) // 1 stocked
    const l3 = blankNewLine(SYSTEM_IDS.CAT_DOORMAT)
    l3.name = 'Fresh Arrival Mat'
    l3.sell = '250'
    l3.cost = '180'
    l3.qty = '3'

    const res = await postQuickBill(
      {
        location_id: SYSTEM_IDS.MAIN_SHOP_LOC,
        payment_lines: [{ method: 'cash', amount: 400 + 1320 + 750 }],
        lines: [draftToPin(l1), draftToPin(l2), draftToPin(l3)],
      },
      owner,
      db
    )

    expect(res.sale.grand_total).toBe(400 + 1320 + 750)
    // 4×₹80 + 1×₹1,125 + 3×₹180 = 320 + 1125 + 540 = ₹1,985
    expect(res.sale.total_cogs).toBe(1985)
    expect(res.sale.gross_profit).toBe(2470 - 1985)
    expect(res.lines[0].qty_unknown).toBe(2)
    expect(res.lines[1].qty_unknown).toBe(0)
    expect(res.lines[2].qty_unknown).toBe(3)

    // today's figures carry the whole bill
    const m = await dashboardMetrics(RANGE, db)
    expect(m.net_sales).toBe(2470)
    expect(m.gross_profit).toBe(485)

    // the new product is on file, the saved ones are not duplicated
    expect((await db.products.toArray()).filter((p) => p.name === 'Fresh Arrival Mat')).toHaveLength(1)
    expect((await db.products.toArray()).filter((p) => p.name === 'Mix Doormat')).toHaveLength(1)
    expect((await db.products.toArray()).filter((p) => p.name === 'Mix Carpet')).toHaveLength(1)
  })
})

describe('stocking in after billing without stock — size by size', () => {
  it('a saved 2-size carpet: pieces land on the exact size that was billed, not the first one', async () => {
    const { variants } = await createProduct(
      {
        name: 'Multi Size Carpet',
        category_id: SYSTEM_IDS.CAT_CARPET,
        track_rolls: false,
        variants: [
          { size_input: '3/5', base_unit: 'piece', default_sale_unit: 'piece', retail_price: 1320, net_rate_reference: 1125 },
          { size_input: '4/6', base_unit: 'piece', default_sale_unit: 'piece', retail_price: 2112, net_rate_reference: 1800 },
        ],
      },
      owner,
      db
    )
    const small = variants.find((v) => v.width_ft === 3 && v.length_ft === 5)!
    const big = variants.find((v) => v.width_ft === 4 && v.length_ft === 6)!

    const rows = await rowsNow()
    const bigRow = rows.find((r) => r.variantId === big.id)!
    const line = draftFromRow(bigRow)
    line.qty = '2'

    const res = await postQuickBill(
      { location_id: SYSTEM_IDS.MAIN_SHOP_LOC, payment_lines: [{ method: 'cash', amount: 4224 }], lines: [draftToPin(line)] },
      owner,
      db
    )
    expect(res.lines[0].variant.id).toBe(big.id)

    const pending = await quickPendings(db)
    expect(pending).toHaveLength(1)
    expect(pending[0].variant_id).toBe(big.id)
    expect(pending[0].variant?.size_display).toBe('4 × 6 ft')

    // stock the 4×6 pieces in — they must land on the 4×6 shelf, NOT the 3×5
    await stockInQuickProduct({ product_id: big.product_id, variant_id: big.id, qty: 5, unit_cost: 1800 }, owner, db)

    const smallBal = await db.stock_balances.where('holder_key').equals(HOLDER).filter((b) => b.variant_id === small.id).toArray()
    const bigBal = await db.stock_balances.where('holder_key').equals(HOLDER).filter((b) => b.variant_id === big.id).toArray()
    expect(smallBal).toHaveLength(0)
    expect(bigBal[0]?.sellable_qty).toBe(5)

    // and the waiting row for the 4×6 is closed
    expect((await quickPendings(db)).filter((p) => p.pending_rows > 0)).toHaveLength(0)
  })

  it('when two sizes are both waiting, stocking one leaves the other waiting', async () => {
    const { variants } = await createProduct(
      {
        name: 'Two Waiting Sizes',
        category_id: SYSTEM_IDS.CAT_CARPET,
        track_rolls: false,
        variants: [
          { size_input: '2/3', base_unit: 'piece', default_sale_unit: 'piece', retail_price: 500, net_rate_reference: 400 },
          { size_input: '2/4', base_unit: 'piece', default_sale_unit: 'piece', retail_price: 650, net_rate_reference: 520 },
        ],
      },
      owner,
      db
    )
    const rows = await rowsNow()
    const a = draftFromRow(rows.find((r) => r.variantId === variants[0].id)!)
    a.qty = '1'
    const b = draftFromRow(rows.find((r) => r.variantId === variants[1].id)!)
    b.qty = '1'

    await postQuickBill(
      {
        location_id: SYSTEM_IDS.MAIN_SHOP_LOC,
        payment_lines: [{ method: 'cash', amount: 1150 }],
        lines: [draftToPin(a), draftToPin(b)],
      },
      owner,
      db
    )
    const pending = await quickPendings(db)
    expect(pending).toHaveLength(2)

    await stockInQuickProduct({ product_id: variants[0].product_id, variant_id: variants[0].id, qty: 3, unit_cost: 400 }, owner, db)

    const after = await quickPendings(db)
    const open = after.filter((p) => p.pending_rows > 0)
    expect(open).toHaveLength(1)
    expect(open[0].variant_id).toBe(variants[1].id)
  })
})

describe('finding a saved match for a line being typed', () => {
  it('finds by name and the same size, in feet or inches or blank', async () => {
    await savedDoormat('Sada Doormat', 100, 80, 1)
    const { variants } = await createProduct(
      {
        name: 'Look Mat 16/24',
        category_id: SYSTEM_IDS.CAT_DOORMAT,
        track_rolls: false,
        variants: [
          { size_input: '16/24', size_unit: 'inch', base_unit: 'piece', default_sale_unit: 'piece', retail_price: 150, net_rate_reference: 110 },
        ],
      },
      owner,
      db
    )
    const rows = await rowsNow()
    expect(findSavedMatch(rows, { name: 'sada doormat', size: '', sizeUnit: 'ft' })?.name).toBe('Sada Doormat')
    expect(findSavedMatch(rows, { name: 'Look Mat 16/24', size: '16/24', sizeUnit: 'inch' })?.variantId).toBe(variants[0].id)
    // the same mat typed in feet equivalent is the same area — still matched
    expect(findSavedMatch(rows, { name: 'Look Mat 16/24', size: '1.3333/2', sizeUnit: 'ft' })?.variantId).toBe(variants[0].id)
    expect(findSavedMatch(rows, { name: 'Sada Doormat', size: '5*7', sizeUnit: 'ft' })).toBeNull()
  })

  it('plainNum keeps typed numbers clean for the fields', () => {
    expect(plainNum(1125)).toBe('1125')
    expect(plainNum(1125.5)).toBe('1125.5')
    expect(plainNum(1125.0000000001)).toBe('1125')
  })
})

describe('old pins without the new fields still behave exactly as before', () => {
  it('a pin with no area_sqft parses the size exactly as it used to', () => {
    const pin: QuickPin = {
      product_id: '',
      variant_id: '',
      name: 'Legacy Mat',
      size_input: '4*6',
      cost_price: 850,
      selling_price: 1200,
      price_unit: 'piece',
      stock_unit: 'piece',
      qty: 1,
      sale_unit: 'piece',
    }
    const priced = priceQuickLine(pin)
    expect(priced.area_sqft).toBe(24)
    expect(priced.total).toBe(1200)
    expect(priced.cost_total).toBe(850)
  })
})
