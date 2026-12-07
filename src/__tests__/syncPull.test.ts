import { describe, it, expect, beforeEach } from 'vitest'
import 'fake-indexeddb/auto'
import { SraCarpetsDatabase, ensureSystemBootstrap } from '../db/dexie'
import { runPullDown } from '../services/syncPull'

/**
 * Pull-down keeps Device B in step with Device A. The important behaviours are
 * that repeated pulls never duplicate, and that a device never loses an edit it
 * has not pushed yet.
 */

let db: SraCarpetsDatabase
let seq = 0

/** Minimal stand-in for a signed-in Supabase client. */
function fakeClient(tables: Record<string, Record<string, unknown>[]>) {
  return {
    auth: { getSession: async () => ({ data: { session: { access_token: 't' } } }) },
    from(table: string) {
      const rows = tables[table] ?? []
      let data = rows
      const api: Record<string, unknown> = {}
      const chain = () => api
      Object.assign(api, {
        select: chain,
        order: chain,
        limit: chain,
        gt(_col: string, value: string) {
          data = rows.filter((r) => String(r.created_at ?? '') > value)
          return api
        },
        then(resolve: (v: { data: unknown; error: null }) => void) {
          resolve({ data, error: null })
        },
      })
      return api as never
    },
  } as never
}

beforeEach(async () => {
  db = new SraCarpetsDatabase(`pull-test-${++seq}`)
  await ensureSystemBootstrap(db)
})

describe('pull-down sync', () => {
  it('brings another device\'s rows onto this device', async () => {
    const customer = {
      id: '11111111-1111-4111-8111-111111111111',
      name: 'Bandra Retailer',
      phone: '9820000001',
      is_walk_in: false,
      customer_type: 'retail',
      is_profile_incomplete: false,
      opening_balance: 0,
      is_active: true,
      created_at: '2026-12-07T05:00:00Z',
      updated_at: '2026-12-07T05:00:00Z',
    }

    const summary = await runPullDown(db, fakeClient({ customers: [customer] }))

    const stored = await db.customers.get(customer.id)
    expect(stored?.name).toBe('Bandra Retailer')
    expect(summary.rows).toBeGreaterThan(0)
  })

  it('is idempotent — pulling twice does not duplicate', async () => {
    const product = {
      id: '22222222-2222-4222-8222-222222222222',
      sku: 'SRA-DM-100050',
      name: 'Pulled Mat',
      category_id: '00000000-0000-4000-8000-000000000102',
      track_rolls: false,
      tax_rate_percent: 0,
      is_active: true,
      created_at: '2026-12-07T05:00:00Z',
      updated_at: '2026-12-07T05:00:00Z',
    }

    await runPullDown(db, fakeClient({ products: [product] }))
    await runPullDown(db, fakeClient({ products: [product] }))

    expect(await db.products.where('sku').equals('SRA-DM-100050').count()).toBe(1)
  })

  it('keeps a local row that is newer than the cloud copy', async () => {
    const id = '33333333-3333-4333-8333-333333333333'
    // local edit made a moment ago and not yet pushed
    await db.customers.put({
      id,
      name: 'Edited On This Device',
      is_walk_in: false,
      customer_type: 'retail',
      is_profile_incomplete: false,
      opening_balance: 0,
      is_active: true,
      created_at: '2026-12-01T00:00:00Z',
      updated_at: '2026-12-07T09:00:00Z',
    } as never)

    await runPullDown(
      db,
      fakeClient({
        customers: [
          {
            id,
            name: 'Older Cloud Copy',
            is_walk_in: false,
            customer_type: 'retail',
            is_profile_incomplete: false,
            opening_balance: 0,
            is_active: true,
            created_at: '2026-12-01T00:00:00Z',
            updated_at: '2026-12-07T08:00:00Z',
          },
        ],
      })
    )

    const kept = await db.customers.get(id)
    expect(kept?.name).toBe('Edited On This Device')
  })

  it('records a checkpoint per table', async () => {
    await runPullDown(
      db,
      fakeClient({
        suppliers: [
          {
            id: '44444444-4444-4444-8444-444444444444',
            name: 'Pulled Supplier',
            is_unknown_placeholder: false,
            is_active: true,
            created_at: '2026-12-07T06:00:00Z',
            updated_at: '2026-12-07T06:00:00Z',
          },
        ],
      })
    )

    const checkpoint = await db.sync_checkpoints.get('suppliers')
    expect(checkpoint).toBeTruthy()
    expect(checkpoint?.rows_pulled).toBeGreaterThan(0)
  })

  it('does nothing without a signed-in cloud session', async () => {
    const client = {
      auth: { getSession: async () => ({ data: { session: null } }) },
      from: () => {
        throw new Error('should not query without a session')
      },
    } as never

    const summary = await runPullDown(db, client)
    expect(summary.rows).toBe(0)
    expect(summary.tables).toBe(0)
  })
})
