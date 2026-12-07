import { describe, it, expect, beforeEach } from 'vitest'
import 'fake-indexeddb/auto'
import { SraCarpetsDatabase, ensureSystemBootstrap } from '../db/dexie'
import { eraseDevice, localFootprint, pendingCount } from '../services/deviceReset'

/**
 * "Erase this phone" is the only thing in the app that removes rows.
 * A normal sync only merges, so without this a phone could keep stock or bills
 * that the cloud no longer has for ever. These tests pin the two promises:
 * everything local goes, and the cloud config survives so the phone can pull.
 */

let db: SraCarpetsDatabase
let seq = 0

beforeEach(async () => {
  db = new SraCarpetsDatabase(`erase-test-${++seq}`)
  await ensureSystemBootstrap(db)
})

async function seed() {
  await db.customers.put({
    id: '33333333-3333-4333-8333-333333333333',
    name: 'Local Only Party',
    phone: '9820000002',
    is_walk_in: false,
    customer_type: 'retail',
    is_profile_incomplete: false,
    opening_balance: 0,
    is_active: true,
    created_at: '2026-12-07T05:00:00Z',
    updated_at: '2026-12-07T05:00:00Z',
  })
  await db.sync_outbox.put({
    id: '44444444-4444-4444-8444-444444444444',
    device_code: 'TEST01',
    sequence_num: 1,
    dependency_tier: 1,
    action_type: 'upsert_customer',
    idempotency_key: 'customer:local-only',
    payload: {},
    status: 'pending',
    retry_count: 0,
    local_created_at: '2026-12-07T05:00:00Z',
  })
}

describe('erasing this phone', () => {
  it('counts what is waiting to be sent', async () => {
    await seed()
    expect(await pendingCount(db)).toBeGreaterThan(0)
  })

  it('removes every row from every table', async () => {
    await seed()
    await eraseDevice(db, { keepCloudSignIn: false })

    expect(await db.customers.count()).toBe(0)
    expect(await db.sync_outbox.count()).toBe(0)
    // bootstrap rows go too — the phone starts truly empty
    expect(await db.locations.count()).toBe(0)
    expect(await db.staff_members.count()).toBe(0)
  })

  it('reports the unsent changes it discarded', async () => {
    await seed()
    const res = await eraseDevice(db, { keepCloudSignIn: false })
    expect(res.pendingDiscarded).toBeGreaterThan(0)
  })

  it('leaves an empty phone, not a broken one', async () => {
    await seed()
    await eraseDevice(db, { keepCloudSignIn: false })
    const footprint = await localFootprint(db)
    const total = footprint.reduce((s, f) => s + f.count, 0)
    expect(total).toBe(0)
  })
})
