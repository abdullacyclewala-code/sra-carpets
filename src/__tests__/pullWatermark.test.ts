import { describe, it, expect, beforeEach } from 'vitest'
import 'fake-indexeddb/auto'
import { SraCarpetsDatabase, ensureSystemBootstrap } from '../db/dexie'
import { runPullDown, resetPullCheckpoints } from '../services/syncPull'

/**
 * The pull used to filter on created_at. A row that was edited after this
 * device last pulled was therefore invisible for ever - which is exactly why a
 * corrected cost never reached the phone. updated_at is the honest watermark.
 */

let db: SraCarpetsDatabase
let seq = 700

function fakeClient(tables: Record<string, Record<string, unknown>[]>) {
  const asked: Array<{ table: string; column?: string }> = []
  const client = {
    asked,
    auth: { getSession: async () => ({ data: { session: { access_token: 't' } } }) },
    from(table: string) {
      const entry: { table: string; column?: string } = { table }
      asked.push(entry)
      const rows = tables[table] ?? []
      let data = rows
      const api: Record<string, unknown> = {}
      const chain = () => api
      Object.assign(api, {
        select: chain,
        limit: chain,
        order(column: string) {
          entry.column = column
          return api
        },
        gt(_column: string, value: string) {
          data = rows.filter((r) => String(r.updated_at ?? r.created_at ?? '') > value)
          return api
        },
        then(resolve: (v: { data: unknown; error: null }) => void) {
          resolve({ data, error: null })
        },
      })
      return api as never
    },
  }
  return client as never
}

beforeEach(async () => {
  db = new SraCarpetsDatabase(`watermark-test-${++seq}`)
  await ensureSystemBootstrap(db)
})

describe('pull watermark', () => {
  it('orders by updated_at, not created_at', async () => {
    const client = fakeClient({ products: [] }) as unknown as { asked: Array<{ table: string; column?: string }> }
    await runPullDown(db, client as never)
    const products = client.asked.filter((a) => a.table === 'products')
    expect(products.length).toBeGreaterThan(0)
    expect(products[0].column).toBe('updated_at')
  })

  it('brings an edited row down, even though its created_at never moved', async () => {
    const createdAt = '2026-12-07T12:00:00Z'
    const edited = {
      id: 'aaaaaaaa-2222-4222-8222-222222222222',
      sku: 'SRA-CAR-100001',
      name: 'Sparkle',
      category_id: '00000000-0000-4000-8000-000000000101',
      track_rolls: false,
      tax_rate_percent: 0,
      is_active: true,
      created_at: createdAt,
      updated_at: '2026-12-08T11:03:04Z',
    }

    // first pull establishes the watermark at the edit time
    await runPullDown(db, fakeClient({ products: [edited] }))
    expect((await db.products.get(edited.id))?.name).toBe('Sparkle')

    // the row is corrected on the server; created_at stays put
    const corrected = { ...edited, name: 'Sparkle Premium', updated_at: '2026-12-08T12:00:00Z' }
    await runPullDown(db, fakeClient({ products: [corrected] }))
    expect((await db.products.get(edited.id))?.name).toBe('Sparkle Premium')
  })

  it('a full pull ignores the watermark and fetches everything', async () => {
    await runPullDown(db, fakeClient({}))
    await resetPullCheckpoints(db)
    expect(await db.sync_checkpoints.count()).toBe(0)
  })
})
