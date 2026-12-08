import 'fake-indexeddb/auto'
import { describe, it, expect, beforeEach } from 'vitest'
import { SraCarpetsDatabase, ensureSystemBootstrap } from '../db/dexie'
import { runPullDown, resetPullCheckpoints } from '../services/syncPull'

let db: SraCarpetsDatabase
let n = 0

beforeEach(async () => {
  n += 1
  db = new SraCarpetsDatabase(`pull-reliability-${n}`)
  await db.open()
  await ensureSystemBootstrap(db)
  await db.sync_checkpoints.clear()
})

const row = (id: string, name: string, stamp: string) => ({
  id,
  sku: `SRA-DM-${id}`,
  category_id: '00000000-0000-4000-8000-000000000102',
  name,
  is_active: true,
  created_by: '00000000-0000-4000-8000-000000000001',
  created_at: stamp,
  updated_at: stamp,
})

/** A stand-in for the cloud that records which tables and filters it was asked for. */
function fakeClient(rows: Record<string, Array<Record<string, unknown>>>, opts: { session?: boolean } = {}) {
  const asked: Array<{ table: string; gt?: string }> = []
  const client = {
    auth: { getSession: async () => ({ data: { session: opts.session === false ? null : { access_token: 't' } } }) },
    from(table: string) {
      const record: { table: string; gt?: string } = { table }
      asked.push(record)
      const api = {
        select: () => api,
        order: () => api,
        limit: () => api,
        gt: (_col: string, value: string) => {
          record.gt = value
          return api
        },
        then: (resolve: (r: { data: unknown; error: null }) => unknown) => {
          const all = rows[table] ?? []
          const filtered = record.gt ? all.filter((r) => String(r.updated_at) > record.gt!) : all
          return Promise.resolve(resolve({ data: filtered, error: null }))
        },
      }
      return api as never
    },
  }
  return { client, asked }
}

describe('getting new stock onto a phone that has fallen behind', () => {
  it('says plainly that nothing can be downloaded without a cloud session', async () => {
    // BUG THIS GUARDS: the pull returned an empty summary that looked exactly
    // like "there is nothing new", so a signed-out phone showed yesterday's
    // stock for ever and blamed nobody.
    const { client } = fakeClient({}, { session: false })
    const summary = await runPullDown(db, client as never)
    expect(summary.needsSignIn).toBe(true)
    expect(summary.rows).toBe(0)
  })

  it('brings down stock added on the cloud after this phone last looked', async () => {
    const { client } = fakeClient({
      products: [row('100074', 'Grahamoy', '2026-12-08T14:49:14Z')],
      product_variants: [],
      stock_balances: [],
    })
    // this phone last saw the shop earlier in the day
    await db.sync_checkpoints.put({ table_name: 'products', last_pulled_at: '2026-12-08T13:00:00Z', rows_pulled: 0 })

    const summary = await runPullDown(db, client as never)

    expect(summary.rows).toBeGreaterThan(0)
    expect((await db.products.get('100074'))?.name).toBe('Grahamoy')
  })

  it('a full pull ignores every watermark, so nothing can be skipped', async () => {
    const { client, asked } = fakeClient({
      products: [row('100074', 'Grahamoy', '2026-12-08T14:49:14Z')],
      product_variants: [],
      stock_balances: [],
    })
    // a watermark from the future would silently hide everything
    await db.sync_checkpoints.put({ table_name: 'products', last_pulled_at: '2030-01-01T00:00:00Z', rows_pulled: 0 })

    const skipped = await runPullDown(db, client as never)
    expect(skipped.rows).toBe(0) // the incremental pull is fooled - this is the trap

    await resetPullCheckpoints(db)
    const full = await runPullDown(db, client as never, { full: true })

    expect(full.rows).toBeGreaterThan(0)
    expect((await db.products.get('100074'))?.name).toBe('Grahamoy')
    // and it really did not send a "greater than" filter
    expect(asked.some((a) => a.table === 'products' && !a.gt)).toBe(true)
  })
})

describe('a save interrupted mid-flight', () => {
  it('is picked up again instead of waiting for ever', async () => {
    // BUG THIS GUARDS: a row is marked 'processing' before it is pushed. If the
    // phone is locked, refreshed or killed during the push, nothing ever put it
    // back - the badge said "sending..." for ever and the shop believed the
    // work was on its way. Only 'pending' and 'failed' were ever read.
    const { runSync } = await import('../services/syncEngine')
    const { enqueueOutbox } = await import('../services/audit')

    await enqueueOutbox(
      { actionType: 'upsert_category', idempotencyKey: 'stranded-1', payload: { category: { id: 'c1', name: 'X' } } },
      db
    )
    const queued = await db.sync_outbox.toArray()
    expect(queued).toHaveLength(1)

    // the phone died right here
    await db.sync_outbox.put({ ...queued[0], status: 'processing' })

    // an offline sync cannot send, but it must still rescue the row
    await runSync(db, null)

    const after = await db.sync_outbox.toArray()
    expect(after[0].status).toBe('pending')
  })
})
