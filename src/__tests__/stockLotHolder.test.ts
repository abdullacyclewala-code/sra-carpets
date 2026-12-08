import { describe, it, expect, beforeEach } from 'vitest'
import 'fake-indexeddb/auto'
import { SraCarpetsDatabase, ensureSystemBootstrap } from '../db/dexie'
import { runPullDown, repairMissingHolderKeys } from '../services/syncPull'

/**
 * The cloud does not expose stock_lots.holder_key, so a downloaded lot only
 * knows its location_id. Without deriving the key the lot belongs to nobody,
 * the Stock screen cannot price it, and cost reads as zero.
 */

let db: SraCarpetsDatabase
let seq = 500

function fakeClient(tables: Record<string, Record<string, unknown>[]>) {
  return {
    auth: { getSession: async () => ({ data: { session: { access_token: 't' } } }) },
    from(table: string) {
      const rows = tables[table] ?? []
      const api: Record<string, unknown> = {}
      const chain = () => api
      Object.assign(api, {
        select: chain,
        order: chain,
        limit: chain,
        gt: chain,
        then(resolve: (v: { data: unknown; error: null }) => void) {
          resolve({ data: rows, error: null })
        },
      })
      return api as never
    },
  } as never
}

beforeEach(async () => {
  db = new SraCarpetsDatabase(`lot-holder-test-${++seq}`)
  await ensureSystemBootstrap(db)
})

const LOC = '00000000-0000-4000-8000-000000000010'

describe('stock lots carry their holder', () => {
  it('derives holder_key from location_id on pull', async () => {
    await runPullDown(
      db,
      fakeClient({
        stock_lots: [
          {
            id: 'aaaaaaaa-1111-4111-8111-111111111111',
            variant_id: 'bbbbbbbb-1111-4111-8111-111111111111',
            holder_type: 'location',
            location_id: LOC,
            stock_pool_id: null,
            source_type: 'opening',
            received_at: '2026-12-07T12:00:00Z',
            initial_qty: 10,
            remaining_qty: 10,
            unit_cost: 1125,
            landed_unit_cost: 1125,
            freight_allocated_per_unit: 0,
            is_provisional_cost: false,
            created_at: '2026-12-07T12:00:00Z',
          },
        ],
      })
    )

    const lot = await db.stock_lots.get('aaaaaaaa-1111-4111-8111-111111111111')
    expect(lot?.holder_key).toBe(`loc:${LOC}`)
    expect(lot?.unit_cost).toBe(1125)
  })

  it('repairs lots already stored without a key', async () => {
    await db.stock_lots.put({
      id: 'cccccccc-1111-4111-8111-111111111111',
      variant_id: 'bbbbbbbb-1111-4111-8111-111111111111',
      holder_type: 'location',
      location_id: LOC,
      stock_pool_id: null,
      source_type: 'opening',
      received_at: '2026-12-07T12:00:00Z',
      initial_qty: 10,
      remaining_qty: 10,
      unit_cost: 1125,
      freight_allocated_per_unit: 0,
      is_provisional_cost: false,
      created_at: '2026-12-07T12:00:00Z',
    } as never)

    const fixed = await repairMissingHolderKeys(db)
    expect(fixed).toBeGreaterThan(0)
    const lot = await db.stock_lots.get('cccccccc-1111-4111-8111-111111111111')
    expect(lot?.holder_key).toBe(`loc:${LOC}`)
  })
})
