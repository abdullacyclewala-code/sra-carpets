import 'fake-indexeddb/auto'
import { describe, it, expect, beforeEach } from 'vitest'
import { SraCarpetsDatabase, ensureSystemBootstrap } from '../db/dexie'
import { generateSku } from '../services/sequences'
import { createStockLot } from '../services/inventory'
import { stockBalancePayload, stockLotPayload } from '../services/syncPayload'

const DEVICE = 'DEV-TEST'

let db: SraCarpetsDatabase
let dbName = 0

beforeEach(async () => {
  dbName += 1
  db = new SraCarpetsDatabase(`sync-integrity-${dbName}`)
  await db.open()
  await ensureSystemBootstrap(db)
  await db.sequences.clear()
  await db.sync_outbox.clear()
  await db.stock_lots.clear()
  await db.stock_balances.clear()
})

describe('sync integrity', () => {

  it('mints a different temporary SKU for every product, even across categories', async () => {
    // BUG THIS GUARDS: the temp SKU used to come from the per-category counter,
    // so the first product added to two categories shared one temp SKU. The
    // cloud rejected the second as a duplicate and that product never synced.
    const carpet = await generateSku('cat-carpets', 'CAR', DEVICE, db)
    const doormat = await generateSku('cat-doormats', 'DM', DEVICE, db)
    const runner = await generateSku('cat-carpets', 'CAR', DEVICE, db)

    expect(carpet.localTempSku).not.toBe(doormat.localTempSku)
    expect(new Set([carpet.localTempSku, doormat.localTempSku, runner.localTempSku]).size).toBe(3)
    // the permanent SKUs are still per-category and keep counting up
    expect(carpet.sku).toBe('SRA-CAR-100001')
    expect(doormat.sku).toBe('SRA-DM-100001')
    expect(runner.sku).toBe('SRA-CAR-100002')
  })

  it('queues a balance row that says which place is holding the goods', async () => {
    const row = {
      id: 'bal-1',
      variant_id: 'var-1',
      holder_key: 'loc:shop-1',
      holder_type: 'location',
      location_id: 'shop-1',
      sellable_qty: 7,
      damaged_qty: 0,
      in_transit_qty: 0,
      has_negative_override: false,
      updated_at: '2026-12-06T00:00:00.000Z',
    }
    const payload = stockBalancePayload(row) as unknown as {
      table: string
      row: Record<string, unknown>
    }
    expect(payload.table).toBe('stock_balances')
    expect(payload.row.location_id).toBe('shop-1')
    expect(payload.row.sellable_qty).toBe(7)
  })

  it('publishes a real stock layer when goods are received', async () => {
    const lot = await createStockLot(
      {
        variantId: 'var-1',
        holderKey: 'loc:shop-1',
        holderType: 'location',
        locationId: 'shop-1',
        sourceType: 'opening',
        qty: 12,
        unitCost: 500,
        isProvisional: false,
      },
      db
    )

    const queued = await db.sync_outbox
      .filter((r) => r.action_type === 'upsert_stock_lot')
      .toArray()
    expect(queued.length).toBeGreaterThan(0)

    const payload = queued[queued.length - 1].payload as unknown as {
      row: Record<string, unknown>
    }
    expect(payload.row.id).toBe(lot.id)
    expect(payload.row.remaining_qty).toBe(12)
    expect(payload.row.location_id).toBe('shop-1')
  })

  it('describes a stock layer in a way the cloud tables already understand', () => {
    const payload = stockLotPayload({
      id: 'lot-1',
      variant_id: 'var-1',
      holder_key: 'loc:shop-1',
      holder_type: 'location',
      location_id: 'shop-1',
      source_type: 'opening',
      received_at: '2026-12-06T00:00:00.000Z',
      initial_qty: 3,
      remaining_qty: 2,
      unit_cost: 100,
      freight_allocated_per_unit: 0,
      landed_unit_cost: 100,
      is_provisional_cost: false,
      created_at: '2026-12-06T00:00:00.000Z',
    }) as unknown as { row: Record<string, unknown> }
    // every field named here exists on the cloud table; nothing invented
    expect(Object.keys(payload.row).sort()).toEqual(
      [
        'created_at', 'freight_allocated_per_unit', 'holder_key', 'holder_type',
        'id', 'initial_qty', 'is_provisional_cost', 'landed_unit_cost',
        'location_id', 'received_at', 'remaining_qty', 'source_id',
        'source_type', 'stock_pool_id', 'unit_cost', 'variant_id',
      ].sort()
    )
  })
})
