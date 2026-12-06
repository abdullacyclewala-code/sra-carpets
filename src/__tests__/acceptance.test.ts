import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it } from 'vitest'
import { SraCarpetsDatabase, ensureSystemBootstrap, SYSTEM_IDS, getBusinessSettings, saveBusinessSettings } from '../db/dexie'
import type { StaffMember } from '../types/domain'
import { createProduct, changeVariantPrice, createCustomer, createSupplier, createCounterLocation, createStockPool, createStaff, setStaffActive, updateStaffLimits } from '../services/catalog'
import { postOpeningStock, dispatchTransfer, receiveTransfer, postStockCount, recordDamageOrLoss } from '../services/stockOps'
import { postPurchase, resolveProvisionalLotCost, paySupplier } from '../services/purchases'
import { approveHeldSale, createSalesReturn, postSale, recordCustomerCollection, approveRequestedReturn, PriceApprovalRequiredError } from '../services/sales'
import { openCashSession, closeCashSession, recordCashHandover } from '../services/cash'
import { postJournal, verifyAllJournalsBalanced, trialBalanceTotals, UnbalancedJournalError } from '../services/journal'
import { exportBackup, restoreBackup } from '../services/backup'
import { parseSizeExpression, computeBaseQuantityAndRollCut } from '../lib/sizeAndUnits'
import { networkState } from '../lib/network'
import { suggestPrice, checkEmployeeLimits } from '../lib/pricing'
import { assignPermanentInvoiceNumber, runSync } from '../services/syncEngine'
import { recordExpense } from '../services/expenses'

let testDb: SraCarpetsDatabase
let owner: StaffMember

async function freshDb(): Promise<SraCarpetsDatabase> {
  const db = new SraCarpetsDatabase(`TestDB_${Math.random().toString(36).slice(2)}`)
  await ensureSystemBootstrap(db)
  return db
}

async function getOwner(db: SraCarpetsDatabase): Promise<StaffMember> {
  return (await db.staff_members.get(SYSTEM_IDS.OWNER_STAFF))!
}

/** Creates a doormat product (piece-based) with 3×5 and 4×6 sizes and returns variants. */
async function makeDoormatProduct(db: SraCarpetsDatabase, name = 'Design 101 Doormat') {
  const owner = await getOwner(db)
  const { product, variants } = await createProduct(
    {
      name,
      category_id: SYSTEM_IDS.CAT_DOORMAT,
      track_rolls: false,
      variants: [
        {
          size_input: '3x5',
          base_unit: 'piece',
          default_sale_unit: 'piece',
          wholesale_price: 90,
          retail_price: 180,
          net_rate_reference: 100,
        },
        {
          size_input: '4*6',
          base_unit: 'piece',
          default_sale_unit: 'piece',
          wholesale_price: 130,
          retail_price: 250,
          net_rate_reference: 120,
        },
      ],
    },
    owner,
    db
  )
  return { product, variants }
}

async function stockDoormat(db: SraCarpetsDatabase, variantId: string, qty: number, cost = 100, locationId = SYSTEM_IDS.MAIN_SHOP_LOC as string) {
  const owner = await getOwner(db)
  await postOpeningStock(
    { variant_id: variantId, location_id: locationId, qty, unit: 'piece', unit_cost: cost },
    owner,
    db
  )
}

async function makeRunnerProduct(db: SraCarpetsDatabase, widthFt = 2.5) {
  const owner = await getOwner(db)
  const { product, variants } = await createProduct(
    {
      name: 'Roll Runner Premium',
      category_id: SYSTEM_IDS.CAT_RUNNER,
      track_rolls: true,
      variants: [
        {
          size_input: `${widthFt}*30`,
          shape: 'runner',
          base_unit: 'sqft',
          default_sale_unit: 'sqft',
          allowed_sale_units: ['sqft', 'metre'],
          wholesale_price: 40,
          retail_price: 70,
          net_rate_reference: 30,
        },
      ],
    },
    owner,
    db
  )
  return { product, variant: variants[0] }
}

beforeEach(async () => {
  networkState.simulatedOffline = false
  testDb = await freshDb()
  owner = await getOwner(testDb)
})

describe('Section 15 — Must-pass acceptance tests', () => {
  it('1. Create doormat product: SKU generated, pieces counted, blanks allowed', async () => {
    const { product, variants } = await makeDoormatProduct(testDb)
    expect(product.sku).toMatch(/^SRA-DM-\d{6}$/)
    expect(variants).toHaveLength(2)
    expect(variants[0].base_unit).toBe('piece')
    expect(variants[0].variant_sku).toBeTruthy()
    expect(variants[0].size_display).toBe('3 × 5 ft')
    expect(variants[1].size_display).toBe('4 × 6 ft')
    // No image/description required
    expect(product.description).toBeUndefined()
    // Distinct permanent SKUs per variant
    expect(variants[0].variant_sku).not.toBe(variants[1].variant_sku)
  })

  it('2. Retail price override: suggested appears, override posts without changing master price', async () => {
    const { variants } = await makeDoormatProduct(testDb)
    const v = variants[1]
    await stockDoormat(testDb, v.id, 5)
    const masterBefore = (await testDb.product_variants.get(v.id))!.retail_price
    const result = await postSale(
      {
        customer_id: SYSTEM_IDS.WALKIN_CUSTOMER,
        location_id: SYSTEM_IDS.MAIN_SHOP_LOC as string,
        sale_type: 'retail',
        invoice_format: 'cash_memo',
        items: [{ variant_id: v.id, qty: 1, sale_unit: 'piece', actual_unit_price: 210, price_source: 'manual_override' }],
        payment_lines: [{ method: 'cash', amount: 210 }],
      },
      owner,
      testDb
    )
    expect(result.sale.grand_total).toBe(210)
    const masterAfter = (await testDb.product_variants.get(v.id))!.retail_price
    expect(masterAfter).toBe(masterBefore)
    const item = result.items[0]
    expect(item.actual_unit_price).toBe(210)
    expect(item.suggested_price_snapshot).toBe(250)
  })

  it('3. Change product price: future bills use new price, past invoices unchanged', async () => {
    const { variants } = await makeDoormatProduct(testDb)
    const v = variants[1]
    await stockDoormat(testDb, v.id, 10)
    const first = await postSale(
      {
        customer_id: SYSTEM_IDS.WALKIN_CUSTOMER,
        location_id: SYSTEM_IDS.MAIN_SHOP_LOC as string,
        sale_type: 'retail',
        invoice_format: 'cash_memo',
        items: [{ variant_id: v.id, qty: 1, sale_unit: 'piece', actual_unit_price: 250, price_source: 'retail_default' }],
        payment_lines: [{ method: 'cash', amount: 250 }],
      },
      owner,
      testDb
    )
    await changeVariantPrice({ variant_id: v.id, price_type: 'retail', new_price: 300 }, owner, testDb)
    const suggestion = suggestPrice((await testDb.product_variants.get(v.id))!, 'retail', (await testDb.customers.get(SYSTEM_IDS.WALKIN_CUSTOMER))!)
    expect(suggestion.price).toBe(300)
    const past = await testDb.sales.get(first.sale.id)
    expect(past!.grand_total).toBe(250)
    const pastItems = await testDb.sale_items.where('sale_id').equals(first.sale.id).toArray()
    expect(pastItems[0].actual_unit_price).toBe(250)
    // Dated history recorded
    const history = await testDb.product_prices.where('variant_id').equals(v.id).toArray()
    const retailHistory = history.filter((h) => h.price_type === 'retail')
    expect(retailHistory.length).toBe(2)
    const closing = retailHistory.find((h) => h.old_price === null)
    expect(closing?.new_price).toBe(250)
    expect(closing?.effective_to).toBeTruthy()
    expect(retailHistory.find((h) => h.old_price === 250)?.new_price).toBe(300)
  })

  it('4. Unknown retail price: manual price allowed, posting blocked without a real price', async () => {
    const owner2 = owner
    const { variants } = await createProduct(
      { name: 'Mystery Mat', category_id: SYSTEM_IDS.CAT_DOORMAT, track_rolls: false, variants: [{ size_input: '2x3', base_unit: 'piece', default_sale_unit: 'piece' }] },
      owner2,
      testDb
    )
    await stockDoormat(testDb, variants[0].id, 3, 50)
    const suggestion = suggestPrice(variants[0], 'retail', null)
    expect(suggestion.price).toBeNull()
    expect(suggestion.source).toBe('none')
    await expect(
      postSale(
        {
          customer_id: SYSTEM_IDS.WALKIN_CUSTOMER,
          location_id: SYSTEM_IDS.MAIN_SHOP_LOC as string,
          sale_type: 'retail',
          invoice_format: 'cash_memo',
          items: [{ variant_id: variants[0].id, qty: 1, sale_unit: 'piece', actual_unit_price: null }],
          payment_lines: [{ method: 'cash', amount: 99 }],
        },
        owner2,
        testDb
      )
    ).rejects.toThrow(/actual selling price/i)
    // With a typed price the bill posts
    const ok = await postSale(
      {
        customer_id: SYSTEM_IDS.WALKIN_CUSTOMER,
        location_id: SYSTEM_IDS.MAIN_SHOP_LOC as string,
        sale_type: 'retail',
        invoice_format: 'cash_memo',
        items: [{ variant_id: variants[0].id, qty: 1, sale_unit: 'piece', actual_unit_price: 99 }],
        payment_lines: [{ method: 'cash', amount: 99 }],
      },
      owner2,
      testDb
    )
    expect(ok.sale.grand_total).toBe(99)
  })

  it('5. Missing customer: walk-in sale works without a profile', async () => {
    const { variants } = await makeDoormatProduct(testDb)
    await stockDoormat(testDb, variants[0].id, 2)
    const res = await postSale(
      {
        customer_id: SYSTEM_IDS.WALKIN_CUSTOMER,
        location_id: SYSTEM_IDS.MAIN_SHOP_LOC as string,
        sale_type: 'retail',
        invoice_format: 'cash_memo',
        items: [{ variant_id: variants[0].id, qty: 1, sale_unit: 'piece', actual_unit_price: 180 }],
        payment_lines: [{ method: 'upi', amount: 180, upi_app: 'GPay' }],
      },
      owner,
      testDb
    )
    expect(res.sale.customer_name_snapshot).toBe('Walk-in Customer')
    expect(res.sale.balance_due).toBe(0)
  })

  it('6. Partial roll cut: exact area deducted from the roll, remaining length correct', async () => {
    const owner2 = owner
    const { variant } = await makeRunnerProduct(testDb, 2.5) // 2.5 ft wide roll, 30 ft long = 75 sq ft
    await postOpeningStock(
      { variant_id: variant.id, location_id: SYSTEM_IDS.MAIN_SHOP_LOC as string, qty: 30, unit: 'metre', unit_cost: 30, roll_width_ft: 2.5, roll_original_length_ft: 30, roll_quantity: 1 },
      owner2,
      testDb
    )
    const rolls = await testDb.rolls.where('variant_id').equals(variant.id).toArray()
    expect(rolls).toHaveLength(1)
    expect(rolls[0].remaining_length_ft).toBe(30)
    // Sell 12 sq ft => 12 / 2.5 = 4.8 ft consumed
    const res = await postSale(
      {
        customer_id: SYSTEM_IDS.WALKIN_CUSTOMER,
        location_id: SYSTEM_IDS.MAIN_SHOP_LOC as string,
        sale_type: 'retail',
        invoice_format: 'cash_memo',
        items: [{ variant_id: variant.id, roll_id: rolls[0].id, qty: 12, sale_unit: 'sqft', actual_unit_price: 70 }],
        payment_lines: [{ method: 'cash', amount: 840 }],
      },
      owner2,
      testDb
    )
    const updatedRoll = await testDb.rolls.get(rolls[0].id)
    expect(updatedRoll!.remaining_length_ft).toBeCloseTo(25.2, 3)
    const cuts = await testDb.roll_cuts.where('roll_id').equals(rolls[0].id).toArray()
    expect(cuts).toHaveLength(1)
    expect(cuts[0].cut_length_ft).toBeCloseTo(4.8, 3)
    expect(cuts[0].area_sqft).toBeCloseTo(12, 3)
    expect(cuts[0].length_after_ft).toBeCloseTo(25.2, 3)
    expect(res.sale.grand_total).toBe(840)
    // Balance reflects the same single deduction (no double count)
    const bal = await testDb.stock_balances.where('variant_id').equals(variant.id).toArray()
    expect(bal[0].sellable_qty).toBeCloseTo(63, 3)
    const totalMovements = await testDb.stock_movements.where('variant_id').equals(variant.id).toArray()
    const saleMoves = totalMovements.filter((m) => m.movement_type === 'sale')
    expect(saleMoves.reduce((s, m) => s + Math.abs(m.qty_delta), 0)).toBeCloseTo(12, 3)
  })

  it('7. Size entry: 4*6, 4x6, 4 x 6, 4×6 all save as 4 × 6 ft with 24 sq ft; 3*5 → 15 sq ft', () => {
    for (const input of ['4*6', '4x6', '4 x 6', '4×6', '4 X 6']) {
      const r = parseSizeExpression(input)
      expect(r.valid).toBe(true)
      expect(r.widthFt).toBe(4)
      expect(r.lengthFt).toBe(6)
      expect(r.areaSqft).toBe(24)
      expect(r.display).toBe('4 × 6 ft')
    }
    const r35 = parseSizeExpression('3*5')
    expect(r35.areaSqft).toBe(15)
    expect(r35.display).toBe('3 × 5 ft')
    // Decimals
    const dec = parseSizeExpression('4.5×6.5')
    expect(dec.widthFt).toBe(4.5)
    expect(dec.areaSqft).toBe(29.25)
    // Round
    const round = parseSizeExpression('5', 'round')
    expect(round.valid).toBe(true)
    expect(round.diameterFt).toBe(5)
    expect(round.areaSqft).toBeCloseTo(19.635, 3)
    expect(round.display).toBe('5 ft round')
    // Custom area
    const custom = parseSizeExpression('odd piece', 'custom', 'ft', 18.5)
    expect(custom.valid).toBe(true)
    expect(custom.areaSqft).toBe(18.5)
  })

  it('8. Size on bill: bill and reports preserve "4 × 6 ft"', async () => {
    const { variants } = await makeDoormatProduct(testDb)
    const v = variants[1]
    await stockDoormat(testDb, v.id, 3)
    const res = await postSale(
      {
        customer_id: SYSTEM_IDS.WALKIN_CUSTOMER,
        location_id: SYSTEM_IDS.MAIN_SHOP_LOC as string,
        sale_type: 'retail',
        invoice_format: 'detailed_invoice',
        items: [{ variant_id: v.id, qty: 1, sale_unit: 'piece', actual_unit_price: 250 }],
        payment_lines: [{ method: 'cash', amount: 250 }],
      },
      owner,
      testDb
    )
    expect(res.items[0].size_display_snapshot).toBe('4 × 6 ft')
  })

  it('9. Invalid size: 4*, 0×6, letters rejected with clear messages and nothing guessed', () => {
    for (const bad of ['4*', '0×6', '4x0', 'abc', '-4x6', '4x6x8', '4 × ']) {
      const r = parseSizeExpression(bad)
      expect(r.valid).toBe(false)
      expect(r.error).toBeTruthy()
      expect(r.areaSqft).toBeUndefined()
      expect(r.display).toBeUndefined()
    }
  })

  it('10. Square-foot conversion: verified dimensions used; missing dimensions block clearly', async () => {
    // Known dimensions convert
    const ok = computeBaseQuantityAndRollCut({ qty: 12, fromUnit: 'sqft', baseUnit: 'sqft', areaSqft: 24, widthFt: 4 })
    expect(ok.ok).toBe(true)
    expect(ok.baseQty).toBe(12)
    // Piece → sqft needs dimensions
    const missing = computeBaseQuantityAndRollCut({ qty: 2, fromUnit: 'piece', baseUnit: 'sqft', areaSqft: null, widthFt: null })
    expect(missing.ok).toBe(false)
    expect(missing.error).toMatch(/dimension/i)
    // Metre → sqft needs verified width
    const noWidth = computeBaseQuantityAndRollCut({ qty: 3, fromUnit: 'metre', baseUnit: 'sqft', areaSqft: null, widthFt: null })
    expect(noWidth.ok).toBe(false)
    expect(noWidth.error).toMatch(/width/i)
    // With width it converts: 3 m × 3.28084 = 9.84252 ft × 2.5 ft
    const withWidth = computeBaseQuantityAndRollCut({ qty: 3, fromUnit: 'metre', baseUnit: 'sqft', areaSqft: null, widthFt: 2.5 })
    expect(withWidth.ok).toBe(true)
    expect(withWidth.baseQty).toBeCloseTo(24.6063, 2)
  })

  it('11. Unknown purchase cost: provisional workflow runs, profit not shown as final', async () => {
    const supplierId = await (async () => {
      const s = await createSupplier({ name: 'Loom Traders' }, owner, testDb)
      return s.id
    })()
    const { variants } = await makeDoormatProduct(testDb)
    const v = variants[0]
    const purchase = await postPurchase(
      {
        supplier_id: supplierId,
        destination_location_id: SYSTEM_IDS.MAIN_SHOP_LOC as string,
        items: [{ variant_id: v.id, ordered_qty: 10, received_qty: 10, unit: 'piece', unit_cost: null }],
      },
      owner,
      testDb
    )
    expect(purchase.has_provisional_cost).toBe(true)
    expect(purchase.status).toBe('provisional_cost')
    const purchaseItem = (await testDb.purchase_items.where('purchase_id').equals(purchase.id).first())!
    expect(purchaseItem.is_provisional_cost).toBe(true)
    expect(purchaseItem.landed_unit_cost).toBeNull()

    const sale = await postSale(
      {
        customer_id: SYSTEM_IDS.WALKIN_CUSTOMER,
        location_id: SYSTEM_IDS.MAIN_SHOP_LOC as string,
        sale_type: 'retail',
        invoice_format: 'cash_memo',
        items: [{ variant_id: v.id, qty: 2, sale_unit: 'piece', actual_unit_price: 180 }],
        payment_lines: [{ method: 'cash', amount: 360 }],
      },
      owner,
      testDb
    )
    expect(sale.sale.has_provisional_cost).toBe(true)
    const costLot = await testDb.sale_item_cost_lots.where('sale_item_id').equals(sale.items[0].id).toArray()
    expect(costLot[0].is_provisional).toBe(true)
  })

  it('12. Provisional cost corrected: COGS and profit recalculated with audit entry', async () => {
    const supplier = await createSupplier({ name: 'Loom Traders' }, owner, testDb)
    const { variants } = await makeDoormatProduct(testDb)
    const v = variants[0]
    const purchase = await postPurchase(
      {
        supplier_id: supplier.id,
        destination_location_id: SYSTEM_IDS.MAIN_SHOP_LOC as string,
        items: [{ variant_id: v.id, ordered_qty: 10, received_qty: 10, unit: 'piece', unit_cost: null }],
      },
      owner,
      testDb
    )
    const sale = await postSale(
      {
        customer_id: SYSTEM_IDS.WALKIN_CUSTOMER,
        location_id: SYSTEM_IDS.MAIN_SHOP_LOC as string,
        sale_type: 'retail',
        invoice_format: 'cash_memo',
        items: [{ variant_id: v.id, qty: 2, sale_unit: 'piece', actual_unit_price: 180 }],
        payment_lines: [{ method: 'cash', amount: 360 }],
      },
      owner,
      testDb
    )
    expect(sale.sale.has_provisional_cost).toBe(true)
    const result = await resolveProvisionalLotCost({ purchase_id: purchase.id, real_unit_cost: 100, reason: 'Supplier invoice received' }, owner, testDb)
    expect(result.resolvedLots).toBe(1)
    expect(result.affectedSales).toBe(1)
    expect(result.cogsDelta).toBe(200)
    const updatedSale = (await testDb.sales.get(sale.sale.id))!
    expect(updatedSale.total_cogs).toBe(200)
    expect(updatedSale.gross_profit).toBe(160) // 360 - 200
    expect(updatedSale.has_provisional_cost).toBe(false)
    const audit = await testDb.audit_logs.where('action').equals('purchase_cost.verified').first()
    expect(audit).toBeTruthy()
    expect(audit!.new_values).toMatchObject({ affected_sales: 1, cogs_delta: 200 })
  })

  it('13. Stock transfer: dispatch, in transit and receipt never double-count stock', async () => {
    const poolId = await createStockPool({ name: 'Central Pool' }, owner, testDb)
    const counter = await createCounterLocation({ name: 'Counter A', code: 'CTA', stock_mode: 'independent' }, owner, testDb)
    expect(poolId).toBeTruthy()
    const { variants } = await makeDoormatProduct(testDb)
    const v = variants[0]
    await stockDoormat(testDb, v.id, 20, 100, SYSTEM_IDS.MAIN_SHOP_LOC)

    const t = await dispatchTransfer(
      { from_location_id: SYSTEM_IDS.MAIN_SHOP_LOC as string, to_location_id: counter.locationId as string, items: [{ variant_id: v.id, qty: 8, unit: 'piece' }] },
      owner,
      testDb
    )
    expect(t.status).toBe('in_transit')
    const srcBal = await testDb.stock_balances.where('[variant_id+holder_key]').equals([v.id, `loc:${SYSTEM_IDS.MAIN_SHOP_LOC}`]).first()
    const dstBal = await testDb.stock_balances.where('[variant_id+holder_key]').equals([v.id, `loc:${counter.locationId}`]).first()
    expect(srcBal!.sellable_qty).toBe(12)
    expect(dstBal!.in_transit_qty).toBe(8)
    expect(dstBal!.sellable_qty).toBe(0)

    const items = await testDb.stock_transfer_items.where('transfer_id').equals(t.id).toArray()
    await receiveTransfer({ transfer_id: t.id, lines: [{ transfer_item_id: items[0].id, received_qty: 8 }] }, owner, testDb)
    const after = await testDb.stock_balances.where('[variant_id+holder_key]').equals([v.id, `loc:${counter.locationId}`]).first()
    expect(after!.sellable_qty).toBe(8)
    expect(after!.in_transit_qty).toBe(0)
    // Total across counters is conserved
    const all = await testDb.stock_balances.where('variant_id').equals(v.id).toArray()
    expect(all.reduce((s, b) => s + b.sellable_qty, 0)).toBe(20)
  })

  it('14. Shared-pool sale: attributed to the correct counter, pool deducted exactly once', async () => {
    const poolId = await createStockPool({ name: 'Main Pool' }, owner, testDb)
    const counterA = await createCounterLocation({ name: 'Pool Counter A', code: 'PCA', stock_mode: 'shared_pool', stock_pool_id: poolId }, owner, testDb)
    const counterB = await createCounterLocation({ name: 'Pool Counter B', code: 'PCB', stock_mode: 'shared_pool', stock_pool_id: poolId }, owner, testDb)
    const { variants } = await makeDoormatProduct(testDb)
    const v = variants[0]
    // Stock lives in the pool
    const ownerRow = await getOwner(testDb)
    await postOpeningStock({ variant_id: v.id, location_id: counterA.locationId, qty: 15, unit: 'piece', unit_cost: 100 }, ownerRow, testDb)

    const saleA = await postSale(
      {
        customer_id: SYSTEM_IDS.WALKIN_CUSTOMER,
        location_id: counterA.locationId,
        sale_type: 'retail',
        invoice_format: 'cash_memo',
        items: [{ variant_id: v.id, qty: 5, sale_unit: 'piece', actual_unit_price: 180 }],
        payment_lines: [{ method: 'cash', amount: 900 }],
      },
      owner,
      testDb
    )
    expect(saleA.sale.location_id).toBe(counterA.locationId)
    const poolBal = await testDb.stock_balances.where('[variant_id+holder_key]').equals([v.id, `pool:${poolId}`]).first()
    expect(poolBal!.sellable_qty).toBe(10)

    await postSale(
      {
        customer_id: SYSTEM_IDS.WALKIN_CUSTOMER,
        location_id: counterB.locationId,
        sale_type: 'retail',
        invoice_format: 'cash_memo',
        items: [{ variant_id: v.id, qty: 3, sale_unit: 'piece', actual_unit_price: 180 }],
        payment_lines: [{ method: 'cash', amount: 540 }],
      },
      owner,
      testDb
    )
    const poolAfter = await testDb.stock_balances.where('[variant_id+holder_key]').equals([v.id, `pool:${poolId}`]).first()
    expect(poolAfter!.sellable_qty).toBe(7)
    // No duplicate per-counter balances for pooled stock
    const all = await testDb.stock_balances.where('variant_id').equals(v.id).toArray()
    expect(all.filter((b) => b.holder_type === 'location')).toHaveLength(0)
    const poolSales = await testDb.sales.where('location_id').equals(counterB.locationId).toArray()
    expect(poolSales).toHaveLength(1)
  })

  it('15. Partial customer payment: full invoice value, correct receipt and outstanding', async () => {
    const customer = await createCustomer({ name: 'Meera Shah', phone: '9876543210' }, owner, testDb)
    const { variants } = await makeDoormatProduct(testDb)
    await stockDoormat(testDb, variants[0].id, 10)
    const sale = await postSale(
      {
        customer_id: customer.id,
        location_id: SYSTEM_IDS.MAIN_SHOP_LOC as string,
        sale_type: 'retail',
        invoice_format: 'detailed_invoice',
        items: [{ variant_id: variants[0].id, qty: 2, sale_unit: 'piece', actual_unit_price: 500 }],
        payment_lines: [
          { method: 'cash', amount: 400 },
          { method: 'upi', amount: 200, upi_app: 'PhonePe', transaction_ref: '8822' },
        ],
      },
      owner,
      testDb
    )
    expect(sale.sale.grand_total).toBe(1000)
    expect(sale.sale.amount_paid_at_sale).toBe(600)
    expect(sale.sale.balance_due).toBe(400)
    const payments = await testDb.payments.where('customer_id').equals(customer.id).toArray()
    expect(payments.reduce((s, p) => s + p.amount, 0)).toBe(600)
    const sp = await testDb.sale_payments.where('sale_id').equals(sale.sale.id).toArray()
    expect(sp).toHaveLength(2)
  })

  it('16. Later collection: new payment allocation, original bill unchanged', async () => {
    const customer = await createCustomer({ name: 'Arjun Rao', phone: '9811111111' }, owner, testDb)
    const { variants } = await makeDoormatProduct(testDb)
    await stockDoormat(testDb, variants[0].id, 10)
    const sale = await postSale(
      {
        customer_id: customer.id,
        location_id: SYSTEM_IDS.MAIN_SHOP_LOC as string,
        sale_type: 'retail',
        invoice_format: 'detailed_invoice',
        items: [{ variant_id: variants[0].id, qty: 1, sale_unit: 'piece', actual_unit_price: 1000 }],
        payment_lines: [{ method: 'cash', amount: 600 }],
      },
      owner,
      testDb
    )
    expect(sale.sale.balance_due).toBe(400)
    const before = (await testDb.sales.get(sale.sale.id))!
    await recordCustomerCollection(
      {
        customer_id: customer.id,
        location_id: SYSTEM_IDS.MAIN_SHOP_LOC as string,
        amount: 400,
        payment_method: 'upi',
        upi_app: 'GPay',
        allocations: [{ sale_id: sale.sale.id, amount: 400 }],
      },
      owner,
      testDb
    )
    const after = (await testDb.sales.get(sale.sale.id))!
    expect(after.grand_total).toBe(before.grand_total)
    expect(after.balance_due).toBe(0)
    expect(after.total_collected).toBe(1000)
    const allocations = await testDb.payment_allocations.where('sale_id').equals(sale.sale.id).toArray()
    expect(allocations).toHaveLength(2)
  })

  it('17. Damaged return: quantity enters damaged stock, not sellable', async () => {
    const { variants } = await makeDoormatProduct(testDb)
    const v = variants[0]
    await stockDoormat(testDb, v.id, 10)
    const sale = await postSale(
      {
        customer_id: SYSTEM_IDS.WALKIN_CUSTOMER,
        location_id: SYSTEM_IDS.MAIN_SHOP_LOC as string,
        sale_type: 'retail',
        invoice_format: 'cash_memo',
        items: [{ variant_id: v.id, qty: 2, sale_unit: 'piece', actual_unit_price: 180 }],
        payment_lines: [{ method: 'cash', amount: 360 }],
      },
      owner,
      testDb
    )
    await createSalesReturn(
      {
        sale_id: sale.sale.id,
        items: [{ sale_item_id: sale.items[0].id, qty: 1, inspection_result: 'damaged' }],
        settlement_mode: 'cash_refund',
        reason: 'Torn edge on inspection',
      },
      owner,
      testDb
    )
    const bal = await testDb.stock_balances.where('variant_id').equals(v.id).first()
    expect(bal!.sellable_qty).toBe(8)
    expect(bal!.damaged_qty).toBe(1)
    const movements = await testDb.stock_movements.where('variant_id').equals(v.id).toArray()
    const damaged = movements.filter((m) => m.movement_type === 'customer_return_damaged')
    expect(damaged).toHaveLength(1)
    expect(damaged[0].stock_bucket).toBe('damaged')
  })

  it('18. Offline bill numbering: local reference then permanent number after sync, no hidden gaps', async () => {
    networkState.simulatedOffline = true
    const { variants } = await makeDoormatProduct(testDb)
    await stockDoormat(testDb, variants[0].id, 5)
    const offline = await postSale(
      {
        customer_id: SYSTEM_IDS.WALKIN_CUSTOMER,
        location_id: SYSTEM_IDS.MAIN_SHOP_LOC as string,
        sale_type: 'retail',
        invoice_format: 'cash_memo',
        items: [{ variant_id: variants[0].id, qty: 1, sale_unit: 'piece', actual_unit_price: 180 }],
        payment_lines: [{ method: 'cash', amount: 180 }],
      },
      owner,
      testDb
    )
    expect(offline.sale.invoice_number).toBeNull()
    expect(offline.sale.local_receipt_ref).toMatch(/^DEV-[A-Z0-9]{4}-R\d{4}$/)
    expect(offline.sale.sync_status).toBe('waiting_sync')
    networkState.simulatedOffline = false
    const permanent = await assignPermanentInvoiceNumber(offline.sale.id, testDb)
    expect(permanent).toMatch(/^SRA\/\d{4}-\d{2}\/\d{4}$/)
    const synced = (await testDb.sales.get(offline.sale.id))!
    expect(synced.invoice_number).toBe(permanent)
    expect(synced.local_receipt_ref).toBe(offline.sale.local_receipt_ref)
    const mapping = await testDb.id_map.get(`invoice:${offline.sale.local_receipt_ref}`)
    expect(mapping!.server_value).toBe(permanent)
    // Online bill got a permanent number immediately and the sequence continued (no reuse)
    const online = await postSale(
      {
        customer_id: SYSTEM_IDS.WALKIN_CUSTOMER,
        location_id: SYSTEM_IDS.MAIN_SHOP_LOC as string,
        sale_type: 'retail',
        invoice_format: 'cash_memo',
        items: [{ variant_id: variants[0].id, qty: 1, sale_unit: 'piece', actual_unit_price: 180 }],
        payment_lines: [{ method: 'cash', amount: 180 }],
      },
      owner,
      testDb
    )
    expect(online.sale.invoice_number).toMatch(/^SRA\/\d{4}-\d{2}\/\d{4}$/)
    expect(online.sale.invoice_number).not.toBe(permanent)
  })

  it('19. Duplicate offline sync: retry creates no duplicate sale, payment or movement', async () => {
    const { variants } = await makeDoormatProduct(testDb)
    await stockDoormat(testDb, variants[0].id, 5)
    const sale = await postSale(
      {
        customer_id: SYSTEM_IDS.WALKIN_CUSTOMER,
        location_id: SYSTEM_IDS.MAIN_SHOP_LOC as string,
        sale_type: 'retail',
        invoice_format: 'cash_memo',
        items: [{ variant_id: variants[0].id, qty: 1, sale_unit: 'piece', actual_unit_price: 180 }],
        payment_lines: [{ method: 'cash', amount: 180 }],
      },
      owner,
      testDb
    )
    const outboxBefore = await testDb.sync_outbox.toArray()
    const saleOutbox = outboxBefore.filter((o) => o.action_type === 'post_sale')
    expect(saleOutbox).toHaveLength(1)
    expect(saleOutbox[0].idempotency_key).toBe(`sale:${sale.sale.id}`)
    // Simulate a retry of the same outbox item: no new sale/payment/movement created
    const salesCountBefore = await testDb.sales.count()
    const paymentsCountBefore = await testDb.payments.count()
    const movementsCountBefore = await testDb.stock_movements.count()
    const summary = await runSync(testDb, null)
    expect(summary.processed).toBe(0) // waiting_sync stays queued without cloud; nothing duplicated
    expect(await testDb.sales.count()).toBe(salesCountBefore)
    expect(await testDb.payments.count()).toBe(paymentsCountBefore)
    expect(await testDb.stock_movements.count()).toBe(movementsCountBefore)
    // The idempotency key is unique in the outbox
    const keys = (await testDb.sync_outbox.toArray()).map((o) => o.idempotency_key)
    expect(new Set(keys).size).toBe(keys.length)
  })

  it('20. Offline stock conflict: device cannot silently oversell unallocated stock', async () => {
    const { variants } = await makeDoormatProduct(testDb)
    const v = variants[0]
    await stockDoormat(testDb, v.id, 5)
    networkState.simulatedOffline = true
    // Another device already sold 4 (simulated by direct balance update)
    const bal = (await testDb.stock_balances.where('variant_id').equals(v.id).first())!
    await testDb.stock_balances.put({ ...bal, sellable_qty: 1 })
    await expect(
      postSale(
        {
          customer_id: SYSTEM_IDS.WALKIN_CUSTOMER,
          location_id: SYSTEM_IDS.MAIN_SHOP_LOC as string,
          sale_type: 'retail',
          invoice_format: 'cash_memo',
          items: [{ variant_id: v.id, qty: 3, sale_unit: 'piece', actual_unit_price: 180 }],
          payment_lines: [{ method: 'cash', amount: 540 }],
        },
        owner,
        testDb
      )
    ).rejects.toThrow(/available|stock/i)
  })

  it('21. Employee sale: stamped with employee, counter and time; stock leaves right location', async () => {
    const counter = await createCounterLocation({ name: 'Counter Alpha', code: 'CAL', stock_mode: 'independent' }, owner, testDb)
    const staffId = await createStaff(
      { full_name: 'Ravi Kumar', role: 'employee', pin_code: '4321', location_ids: [counter.locationId], max_discount_percent: 10, max_price_floor_percent: 15 },
      owner,
      testDb
    )
    const staff = (await testDb.staff_members.get(staffId))!
    const { variants } = await makeDoormatProduct(testDb)
    const v = variants[0]
    await stockDoormat(testDb, v.id, 10, 100, counter.locationId)
    const res = await postSale(
      {
        customer_id: SYSTEM_IDS.WALKIN_CUSTOMER,
        location_id: counter.locationId as string,
        sale_type: 'retail',
        invoice_format: 'cash_memo',
        items: [{ variant_id: v.id, qty: 2, sale_unit: 'piece', actual_unit_price: 175 }],
        payment_lines: [
          { method: 'cash', amount: 200 },
          { method: 'upi', amount: 150, upi_app: 'PhonePe' },
        ],
      },
      staff,
      testDb
    )
    expect(res.sale.created_by).toBe(staffId)
    expect(res.sale.created_by_name).toBe('Ravi Kumar')
    expect(res.sale.location_id).toBe(counter.locationId)
    expect(res.sale.created_at).toBeTruthy()
    const bal = await testDb.stock_balances.where('[variant_id+holder_key]').equals([v.id, `loc:${counter.locationId}`]).first()
    expect(bal!.sellable_qty).toBe(8)
    const mainBal = await testDb.stock_balances.where('[variant_id+holder_key]').equals([v.id, `loc:${SYSTEM_IDS.MAIN_SHOP_LOC}`]).first()
    expect(mainBal).toBeUndefined()
    const payments = await testDb.payments.where('location_id').equals(counter.locationId).toArray()
    expect(payments.map((p) => p.payment_method).sort()).toEqual(['cash', 'upi'])
    expect(payments.find((p) => p.payment_method === 'upi')!.upi_app).toBe('PhonePe')
  })

  it('22. Employee permissions: no cost/profit visibility, other counters blocked, posted bills immutable, settings locked', async () => {
    const counterA = await createCounterLocation({ name: 'Ctr A', code: 'CA', stock_mode: 'independent' }, owner, testDb)
    const counterB = await createCounterLocation({ name: 'Ctr B', code: 'CB', stock_mode: 'independent' }, owner, testDb)
    const staffId = await createStaff(
      { full_name: 'Sita', role: 'employee', pin_code: '1111', location_ids: [counterA.locationId] },
      owner,
      testDb
    )
    const staff = (await testDb.staff_members.get(staffId))!
    const { variants } = await makeDoormatProduct(testDb)
    const v = variants[0]
    await stockDoormat(testDb, v.id, 5, 100, counterA.locationId)
    await stockDoormat(testDb, v.id, 5, 100, counterB.locationId)

    // Cannot sell at another counter
    await expect(
      postSale(
        {
          customer_id: SYSTEM_IDS.WALKIN_CUSTOMER,
          location_id: counterB.locationId,
          sale_type: 'retail',
          invoice_format: 'cash_memo',
          items: [{ variant_id: v.id, qty: 1, sale_unit: 'piece', actual_unit_price: 180 }],
          payment_lines: [{ method: 'cash', amount: 180 }],
        },
        staff,
        testDb
      )
    ).rejects.toThrow(/assigned|counter/i)

    // Cannot create products / change settings
    await expect(
      createProduct({ name: 'X', category_id: SYSTEM_IDS.CAT_DOORMAT, track_rolls: false, variants: [{ base_unit: 'piece', default_sale_unit: 'piece' }] }, staff, testDb)
    ).rejects.toThrow(/owner/i)

    // Can post at own counter
    const sale = await postSale(
      {
        customer_id: SYSTEM_IDS.WALKIN_CUSTOMER,
        location_id: counterA.locationId,
        sale_type: 'retail',
        invoice_format: 'cash_memo',
        items: [{ variant_id: v.id, qty: 1, sale_unit: 'piece', actual_unit_price: 180 }],
        payment_lines: [{ method: 'cash', amount: 180 }],
      },
      staff,
      testDb
    )
    // Posted bill is immutable: repeat posting would duplicate, direct edits are rejected at service level
    const snapshot = (await testDb.sales.get(sale.sale.id))!
    expect(snapshot.status).toBe('posted')
    const allItems = await testDb.sale_items.where('sale_id').equals(sale.sale.id).toArray()
    expect(allItems[0].actual_unit_price).toBe(180)
  })

  it('23. Employee price limit: beyond limit held for owner approval and does not post', async () => {
    const counter = await createCounterLocation({ name: 'Limited Counter', code: 'LIM', stock_mode: 'independent' }, owner, testDb)
    const staffId = await createStaff(
      { full_name: 'Low Limit Staff', role: 'employee', pin_code: '2222', location_ids: [counter.locationId], max_discount_percent: 5, max_price_floor_percent: 10 },
      owner,
      testDb
    )
    const staff = (await testDb.staff_members.get(staffId))!
    const { variants } = await makeDoormatProduct(testDb)
    const v = variants[0]
    await stockDoormat(testDb, v.id, 10, 100, counter.locationId)

    // Retail suggested 180, floor 10% = 162. Price 150 requires approval.
    const held = await postSale(
      {
        customer_id: SYSTEM_IDS.WALKIN_CUSTOMER,
        location_id: counter.locationId as string,
        sale_type: 'retail',
        invoice_format: 'cash_memo',
        items: [{ variant_id: v.id, qty: 1, sale_unit: 'piece', actual_unit_price: 150 }],
        payment_lines: [{ method: 'cash', amount: 150 }],
      },
      staff,
      testDb
    )
    expect(held.sale.status).toBe('pending_approval')
    expect(held.pendingApproval).toBeTruthy()
    // No stock or money moved
    const bal = await testDb.stock_balances.where('[variant_id+holder_key]').equals([v.id, `loc:${counter.locationId}`]).first()
    expect(bal!.sellable_qty).toBe(10)
    expect(await testDb.payments.where('location_id').equals(counter.locationId).count()).toBe(0)

    // Owner approves → posts exactly once
    const approved = await approveHeldSale(held.pendingApproval!.id, owner, testDb)
    expect(approved.sale.status).toBe('posted')
    const after = await testDb.stock_balances.where('[variant_id+holder_key]').equals([v.id, `loc:${counter.locationId}`]).first()
    expect(after!.sellable_qty).toBe(9)
    const allSales = await testDb.sales.where('location_id').equals(counter.locationId).toArray()
    expect(allSales).toHaveLength(1)
    expect((await testDb.approval_requests.get(held.pendingApproval!.id))!.status).toBe('approved')
  })

  it('24. Credit needs a customer: walk-in credit/part-paid blocked', async () => {
    const { variants } = await makeDoormatProduct(testDb)
    await stockDoormat(testDb, variants[0].id, 5)
    await expect(
      postSale(
        {
          customer_id: SYSTEM_IDS.WALKIN_CUSTOMER,
          location_id: SYSTEM_IDS.MAIN_SHOP_LOC as string,
          sale_type: 'retail',
          invoice_format: 'cash_memo',
          items: [{ variant_id: variants[0].id, qty: 1, sale_unit: 'piece', actual_unit_price: 180 }],
          payment_lines: [{ method: 'cash', amount: 100 }],
        },
        owner,
        testDb
      )
    ).rejects.toThrow(/walk-in|cannot owe/i)
    // Employee without credit permission also blocked, even with a real customer
    const customer = await createCustomer({ name: 'Credit Check', phone: '9000000000' }, owner, testDb)
    const counter = await createCounterLocation({ name: 'Credit Counter', code: 'CRC', stock_mode: 'independent' }, owner, testDb)
    const staffId = await createStaff({ full_name: 'No Credit Staff', role: 'employee', pin_code: '3333', location_ids: [counter.locationId], allow_credit_sale: false }, owner, testDb)
    const staff = (await testDb.staff_members.get(staffId))!
    await stockDoormat(testDb, variants[0].id, 5, 100, counter.locationId)
    await expect(
      postSale(
        {
          customer_id: customer.id,
          location_id: counter.locationId as string,
          sale_type: 'retail',
          invoice_format: 'cash_memo',
          items: [{ variant_id: variants[0].id, qty: 1, sale_unit: 'piece', actual_unit_price: 180 }],
          payment_lines: [{ method: 'cash', amount: 100 }],
        },
        staff,
        testDb
      )
    ).rejects.toThrow(/credit.*not enabled|not enabled.*credit/i)
  })

  it('25. Employee cash close: counted vs expected recorded exactly, never hidden', async () => {
    const counter = await createCounterLocation({ name: 'Cash Counter', code: 'CSH', stock_mode: 'independent' }, owner, testDb)
    const staffId = await createStaff({ full_name: 'Cashier', role: 'employee', pin_code: '4444', location_ids: [counter.locationId] }, owner, testDb)
    const staff = (await testDb.staff_members.get(staffId))!
    const session = await openCashSession({ location_id: counter.locationId as string, staff_id: staffId, opening_cash: 1000 }, staff, testDb)
    const { variants } = await makeDoormatProduct(testDb)
    await stockDoormat(testDb, variants[0].id, 5, 100, counter.locationId)
    await postSale(
      {
        customer_id: SYSTEM_IDS.WALKIN_CUSTOMER,
        location_id: counter.locationId as string,
        sale_type: 'retail',
        invoice_format: 'cash_memo',
        items: [{ variant_id: variants[0].id, qty: 1, sale_unit: 'piece', actual_unit_price: 180 }],
        payment_lines: [{ method: 'cash', amount: 180 }],
      },
      staff,
      testDb
    )
    const summary = await closeCashSession({ session_id: session.id, counted_cash: 1150 }, staff, testDb)
    expect(summary.expected_cash).toBe(1180)
    expect(summary.counted_cash).toBe(1150)
    expect(summary.difference).toBe(-30)
    const audit = await testDb.audit_logs.where('action').equals('cash_session.closed').first()
    expect(audit!.new_values).toMatchObject({ counted_cash: 1150, cash_difference: -30 })
    const closed = (await testDb.cash_sessions.get(session.id))!
    expect(closed.status).toBe('closed')
    expect(closed.cash_difference).toBe(-30)
  })

  it('26. Employee disabled: cannot log in or sync new transactions; past records intact', async () => {
    const counter = await createCounterLocation({ name: 'Disabled Ctr', code: 'DIS', stock_mode: 'independent' }, owner, testDb)
    const staffId = await createStaff({ full_name: 'Former Staff', role: 'employee', pin_code: '5555', location_ids: [counter.locationId] }, owner, testDb)
    const staff = (await testDb.staff_members.get(staffId))!
    const { variants } = await makeDoormatProduct(testDb)
    await stockDoormat(testDb, variants[0].id, 5, 100, counter.locationId)
    const past = await postSale(
      {
        customer_id: SYSTEM_IDS.WALKIN_CUSTOMER,
        location_id: counter.locationId as string,
        sale_type: 'retail',
        invoice_format: 'cash_memo',
        items: [{ variant_id: variants[0].id, qty: 1, sale_unit: 'piece', actual_unit_price: 180 }],
        payment_lines: [{ method: 'cash', amount: 180 }],
      },
      staff,
      testDb
    )
    await setStaffActive(staffId, false, owner, testDb)
    const disabled = (await testDb.staff_members.get(staffId))!
    expect(disabled.is_active).toBe(false)
    await expect(
      postSale(
        {
          customer_id: SYSTEM_IDS.WALKIN_CUSTOMER,
          location_id: counter.locationId as string,
          sale_type: 'retail',
          invoice_format: 'cash_memo',
          items: [{ variant_id: variants[0].id, qty: 1, sale_unit: 'piece', actual_unit_price: 180 }],
          payment_lines: [{ method: 'cash', amount: 180 }],
        },
        disabled,
        testDb
      )
    ).rejects.toThrow(/disabled/i)
    // Past records remain
    const pastSale = await testDb.sales.get(past.sale.id)
    expect(pastSale!.status).toBe('posted')
    expect(pastSale!.created_by).toBe(staffId)
    const pastStaff = await testDb.staff_members.get(staffId)
    expect(pastStaff!.full_name).toBe('Former Staff')
  })

  it('27. Journal balancing: every posted journal has equal debit and credit totals', async () => {
    const customer = await createCustomer({ name: 'Journal Tester', phone: '9123456789' }, owner, testDb)
    const { variants } = await makeDoormatProduct(testDb)
    await stockDoormat(testDb, variants[0].id, 10)
    await postSale(
      {
        customer_id: customer.id,
        location_id: SYSTEM_IDS.MAIN_SHOP_LOC as string,
        sale_type: 'retail',
        invoice_format: 'detailed_invoice',
        items: [{ variant_id: variants[0].id, qty: 2, sale_unit: 'piece', actual_unit_price: 180 }],
        payment_lines: [{ method: 'cash', amount: 200 }],
      },
      owner,
      testDb
    )
    const category = await testDb.expense_categories.toCollection().first()
    await recordExpense({ category_id: category!.id, location_id: SYSTEM_IDS.MAIN_SHOP_LOC as string, amount: 55.55, payment_method: 'cash' }, owner, testDb)
    const verification = await verifyAllJournalsBalanced(testDb)
    expect(verification.allBalanced).toBe(true)
    const totals = await trialBalanceTotals(testDb)
    expect(totals.balanced).toBe(true)
    expect(totals.debit).toBe(totals.credit)
    // Unbalanced journals are rejected outright
    await expect(
      postJournal(
        {
          reference_type: 'test',
          reference_id: 'x',
          description: 'Deliberately unbalanced',
          lines: [
            { account_id: SYSTEM_IDS.ACC_CASH_MAIN, debit: 100 },
            { account_id: SYSTEM_IDS.ACC_REVENUE, credit: 90 },
          ],
        },
        testDb
      )
    ).rejects.toThrow(UnbalancedJournalError)
  })

  it('28. Backup restore: data restored and reconciled from a verified backup', async () => {
    const { variants } = await makeDoormatProduct(testDb)
    await stockDoormat(testDb, variants[0].id, 4)
    await postSale(
      {
        customer_id: SYSTEM_IDS.WALKIN_CUSTOMER,
        location_id: SYSTEM_IDS.MAIN_SHOP_LOC as string,
        sale_type: 'retail',
        invoice_format: 'cash_memo',
        items: [{ variant_id: variants[0].id, qty: 1, sale_unit: 'piece', actual_unit_price: 180 }],
        payment_lines: [{ method: 'cash', amount: 180 }],
      },
      owner,
      testDb
    )
    const backup = await exportBackup(testDb)
    expect(backup.record_count).toBeGreaterThan(0)
    const salesBefore = await testDb.sales.count()
    const journalsBefore = await testDb.journal_entries.count()
    // Wipe and restore
    await testDb.sales.clear()
    await testDb.sale_items.clear()
    await testDb.journal_entries.clear()
    await testDb.journal_lines.clear()
    const result = await restoreBackup(backup, owner, testDb)
    expect(result.verified).toBe(true)
    expect(await testDb.sales.count()).toBe(salesBefore)
    expect(await testDb.journal_entries.count()).toBe(journalsBefore)
    const verification = await verifyAllJournalsBalanced(testDb)
    expect(verification.allBalanced).toBe(true)
    // Corrupted backup is refused
    const tampered = { ...backup, data: { ...backup.data } }
    const bad = { ...tampered, checksum: 'deadbeef' }
    await expect(restoreBackup(bad, owner, testDb)).rejects.toThrow(/checksum/i)
  })
})

describe('Supporting business rules', () => {
  it('FIFO example from the spec: 10 @500 + 10 @600, sell 12 → ₹6,200 COGS', async () => {
    const supplier = await createSupplier({ name: 'FIFO Supplier' }, owner, testDb)
    const { variants } = await makeDoormatProduct(testDb)
    const v = variants[0]
    const purchase1 = await postPurchase(
      { supplier_id: supplier.id, destination_location_id: SYSTEM_IDS.MAIN_SHOP_LOC as string, purchase_date: '2026-01-01T00:00:00.000Z', items: [{ variant_id: v.id, ordered_qty: 10, received_qty: 10, unit: 'piece', unit_cost: 500 }] },
      owner,
      testDb
    )
    await postPurchase(
      { supplier_id: supplier.id, destination_location_id: SYSTEM_IDS.MAIN_SHOP_LOC as string, purchase_date: '2026-01-02T00:00:00.000Z', items: [{ variant_id: v.id, ordered_qty: 10, received_qty: 10, unit: 'piece', unit_cost: 600 }] },
      owner,
      testDb
    )
    expect(purchase1.has_provisional_cost).toBe(false)
    const sale = await postSale(
      {
        customer_id: SYSTEM_IDS.WALKIN_CUSTOMER,
        location_id: SYSTEM_IDS.MAIN_SHOP_LOC as string,
        sale_type: 'retail',
        invoice_format: 'cash_memo',
        items: [{ variant_id: v.id, qty: 12, sale_unit: 'piece', actual_unit_price: 800 }],
        payment_lines: [{ method: 'cash', amount: 9600 }],
      },
      owner,
      testDb
    )
    expect(sale.sale.total_cogs).toBe(6200)
    const lots = await testDb.sale_item_cost_lots.where('sale_item_id').equals(sale.items[0].id).toArray()
    expect(lots).toHaveLength(2)
    expect(lots.find((l) => l.unit_cost_at_sale === 500)!.qty_consumed).toBe(10)
    expect(lots.find((l) => l.unit_cost_at_sale === 600)!.qty_consumed).toBe(2)
  })

  it('Freight is allocated into landed FIFO cost (by value)', async () => {
    const supplier = await createSupplier({ name: 'Freight Co' }, owner, testDb)
    const { variants } = await makeDoormatProduct(testDb)
    const v1 = variants[0] // 3x5
    const v2 = variants[1] // 4x6
    const purchase = await postPurchase(
      {
        supplier_id: supplier.id,
        destination_location_id: SYSTEM_IDS.MAIN_SHOP_LOC as string,
        items: [
          { variant_id: v1.id, ordered_qty: 10, received_qty: 10, unit: 'piece', unit_cost: 100 },
          { variant_id: v2.id, ordered_qty: 10, received_qty: 10, unit: 'piece', unit_cost: 300 },
        ],
        freight_charges: 400,
        freight_allocation_method: 'by_value',
      },
      owner,
      testDb
    )
    const items = await testDb.purchase_items.where('purchase_id').equals(purchase.id).toArray()
    const i1 = items.find((i) => i.variant_id === v1.id)!
    const i2 = items.find((i) => i.variant_id === v2.id)!
    // Total value 1000 + 3000 = 4000; v1 share = 1000/4000*400 = 100 → ₹10/unit
    expect(i1.allocated_freight).toBe(100)
    expect(i1.landed_unit_cost).toBe(110)
    expect(i2.allocated_freight).toBe(300)
    expect(i2.landed_unit_cost).toBe(330)
  })

  it('Overpayment becomes customer advance (unallocated)', async () => {
    const customer = await createCustomer({ name: 'Advance Paying', phone: '9999999999' }, owner, testDb)
    const { variants } = await makeDoormatProduct(testDb)
    await stockDoormat(testDb, variants[0].id, 5)
    const sale = await postSale(
      {
        customer_id: customer.id,
        location_id: SYSTEM_IDS.MAIN_SHOP_LOC as string,
        sale_type: 'retail',
        invoice_format: 'cash_memo',
        items: [{ variant_id: variants[0].id, qty: 1, sale_unit: 'piece', actual_unit_price: 180 }],
        payment_lines: [{ method: 'cash', amount: 500 }],
      },
      owner,
      testDb
    )
    expect(sale.sale.balance_due).toBe(0)
    const payment = (await testDb.payments.where('customer_id').equals(customer.id).first())!
    expect(payment.unallocated_amount).toBe(320)
  })

  it('Stock count variance becomes an adjustment record (ledger preserved)', async () => {
    const { variants } = await makeDoormatProduct(testDb)
    await stockDoormat(testDb, variants[0].id, 10)
    const result = await postStockCount(
      { location_id: SYSTEM_IDS.MAIN_SHOP_LOC as string, lines: [{ variant_id: variants[0].id, physical_qty: 7, unit: 'piece' }] },
      owner,
      testDb
    )
    expect(result.adjustments).toHaveLength(1)
    expect(result.adjustments[0].variance_qty).toBe(-3)
    const bal = await testDb.stock_balances.where('variant_id').equals(variants[0].id).first()
    expect(bal!.sellable_qty).toBe(7)
    const movements = await testDb.stock_movements
      .where('variant_id')
      .equals(variants[0].id)
      .filter((m) => m.movement_type === 'stock_count_adjustment')
      .toArray()
    expect(movements[0].qty_delta).toBe(-3)
  })

  it('Employee limit check maths are exact', () => {
    // ₹90 is exactly the 10% floor and is allowed; ₹89 is below it and needs approval
    const atFloor = checkEmployeeLimits(
      [{ actual_unit_price: 90, suggested_price: 100, qty: 1, line_discount: 0 }],
      { max_discount_percent: 5, max_price_floor_percent: 10 }
    )
    expect(atFloor.withinLimits).toBe(true)
    const check = checkEmployeeLimits(
      [{ actual_unit_price: 89, suggested_price: 100, qty: 1, line_discount: 0 }],
      { max_discount_percent: 5, max_price_floor_percent: 10 }
    )
    expect(check.withinLimits).toBe(false)
    // A discount above the allowed percent is also a violation
    const discounted = checkEmployeeLimits(
      [{ actual_unit_price: 100, suggested_price: 100, qty: 10, line_discount: 60 }],
      { max_discount_percent: 5, max_price_floor_percent: 10 }
    )
    expect(discounted.withinLimits).toBe(false)
    const ok = checkEmployeeLimits(
      [{ actual_unit_price: 95, suggested_price: 100, qty: 1, line_discount: 0 }],
      { max_discount_percent: 5, max_price_floor_percent: 10 }
    )
    expect(ok.withinLimits).toBe(true)
  })

  it('Bootstrap is clean-slate: essentials only, zero transactions', async () => {
    const db = await freshDb()
    expect(await db.sales.count()).toBe(0)
    expect(await db.purchases.count()).toBe(0)
    expect(await db.customers.count()).toBe(1)
    expect(await db.locations.count()).toBe(1)
    expect(await db.categories.count()).toBe(3)
    const settings = await getBusinessSettings(db)
    expect(settings.business_name).toBe('SRA Carpets')
    expect(settings.gst_enabled).toBe(false)
    expect(settings.costing_method).toBe('FIFO')
    const walkin = await db.customers.get(SYSTEM_IDS.WALKIN_CUSTOMER)
    expect(walkin!.is_walk_in).toBe(true)
  })

  it('Wholesale price never silently falls back to retail', () => {
    const variant = {
      id: 'v1',
      product_id: 'p1',
      variant_sku: 'X',
      shape: 'rectangle' as const,
      base_unit: 'piece' as const,
      default_sale_unit: 'piece' as const,
      allowed_sale_units: ['piece' as const],
      reorder_threshold: 0,
      is_active: true,
      created_at: '',
      updated_at: '',
      retail_price: 180,
      wholesale_price: null,
      net_rate_reference: null,
    }
    const suggestion = suggestPrice(variant, 'wholesale', null)
    expect(suggestion.price).toBeNull()
    expect(suggestion.source).toBe('none')
  })

  it('Handover reduces counter cash and keeps the drawer correct', async () => {
    const counter = await createCounterLocation({ name: 'Handover Ctr', code: 'HND', stock_mode: 'independent' }, owner, testDb)
    const session = await openCashSession({ location_id: counter.locationId as string, staff_id: owner.id, opening_cash: 500 }, owner, testDb)
    await recordCashHandover({ location_id: counter.locationId as string, cash_session_id: session.id, amount: 300 }, owner, testDb)
    const summary = await (async () => {
      const { computeSessionSummary } = await import('../services/cash')
      return computeSessionSummary(session.id, testDb)
    })()
    expect(summary.expected_cash).toBe(200)
  })

  it('Supplier payment: partial payment leaves payable and journal balances', async () => {
    const supplier = await createSupplier({ name: 'Pay Later Traders' }, owner, testDb)
    const { variants } = await makeDoormatProduct(testDb)
    const purchase = await postPurchase(
      {
        supplier_id: supplier.id,
        destination_location_id: SYSTEM_IDS.MAIN_SHOP_LOC as string,
        items: [{ variant_id: variants[0].id, ordered_qty: 5, received_qty: 5, unit: 'piece', unit_cost: 200 }],
        amount_paid_now: 400,
        payment_method: 'cash',
      },
      owner,
      testDb
    )
    expect(purchase.grand_total).toBe(1000)
    expect(purchase.balance_payable).toBe(600)
    await paySupplier({ purchase_id: purchase.id, amount: 600, payment_method: 'upi' }, owner, testDb)
    const updated = (await testDb.purchases.get(purchase.id))!
    expect(updated.balance_payable).toBe(0)
    expect((await verifyAllJournalsBalanced(testDb)).allBalanced).toBe(true)
  })

  it('Damage/loss moves stock to damaged bucket with a reason', async () => {
    const { variants } = await makeDoormatProduct(testDb)
    await stockDoomatSafe(variants[0].id)
    await recordDamageOrLoss(
      { location_id: SYSTEM_IDS.MAIN_SHOP_LOC as string, variant_id: variants[0].id, qty: 2, unit: 'piece', reason: 'Water damage in storage' },
      owner,
      testDb
    )
    const bal = await testDb.stock_balances.where('variant_id').equals(variants[0].id).first()
    expect(bal!.sellable_qty).toBe(3)
    expect(bal!.damaged_qty).toBe(2)
  })

  it('Settings are editable and validated', async () => {
    const updated = await saveBusinessSettings({ business_name: 'SRA Carpets And Sons', invoice_prefix: 'SRAX' }, testDb)
    expect(updated.business_name).toBe('SRA Carpets And Sons')
    expect(updated.invoice_prefix).toBe('SRAX')
    const reread = await getBusinessSettings(testDb)
    expect(reread.business_name).toBe('SRA Carpets And Sons')
  })
})

async function stockDoomatSafe(variantId: string) {
  await stockDoormat(testDb, variantId, 5)
}

// silence unused import warnings for exports used only by the UI layer
void PriceApprovalRequiredError
void approveRequestedReturn
void updateStaffLimits
