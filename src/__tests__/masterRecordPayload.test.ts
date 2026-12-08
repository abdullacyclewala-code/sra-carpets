/**
 * A master record the server cannot read is a record that never leaves this
 * phone. Both location and staff creation used to queue a flattened stub
 * (`{ location_id, name }`) while the server's rpc_push_master_record only
 * understands `{ table, row }` or a named object like `{ location }`. Every
 * such push came back "Unrecognised master record payload." and the Sync page
 * displayed it as "Insufficient Stock" - sending the shop looking for goods
 * that were never missing.
 *
 * These tests pin the shape of every master-record payload at the boundary.
 */
import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it } from 'vitest'
import { SraCarpetsDatabase, ensureSystemBootstrap, SYSTEM_IDS } from '../db/dexie'
import type { StaffMember } from '../types/domain'
import { createCounterLocation, createStaff } from '../services/catalog'

type Row = Record<string, unknown>
type Payload = { table?: string; row?: Row; rows?: Row[] }

const MASTER_TABLES = new Set([
  'locations',
  'staff_members',
  'products',
  'product_variants',
  'product_prices',
  'customers',
  'suppliers',
  'categories',
  'stock_pools',
  'stock_balances',
  'stock_lots',
])

/** Every way the server can accept a master record - anything else is rejected. */
function serverCanRead(payload: Payload): boolean {
  const named = [
    'product',
    'variant',
    'customer',
    'supplier',
    'location',
    'staff',
    'category',
    'stock_pool',
  ]
  if (named.some((k) => k in payload)) return true
  return typeof payload.table === 'string' && MASTER_TABLES.has(payload.table)
}

let db: SraCarpetsDatabase
let owner: StaffMember

beforeEach(async () => {
  db = new SraCarpetsDatabase(`master_${Math.random().toString(36).slice(2)}`)
  await ensureSystemBootstrap(db)
  owner = (await db.staff_members.get(SYSTEM_IDS.OWNER_STAFF))!
})

describe('master records the server can actually read', () => {
  it('a new counter travels as a row the server recognises', async () => {
    const { locationId } = await createCounterLocation(
      { name: 'Second Shop', code: 'SHOP2', stock_mode: 'independent' },
      owner,
      db
    )

    const queued = await db.sync_outbox
      .filter(
        (o) =>
          o.action_type === 'upsert_location' &&
          o.idempotency_key === `location:${locationId}`
      )
      .toArray()

    expect(queued).toHaveLength(1)
    const payload = queued[0].payload as Payload
    expect(serverCanRead(payload)).toBe(true)
    expect(payload.table).toBe('locations')
    // the row must carry the id the other phones will look for
    expect((payload.row as Row).id).toBe(locationId)
  })

  it('a new employee travels as a row the server recognises', async () => {
    const staffId = await createStaff(
      {
        full_name: 'Ramesh',
        role: 'employee',
        pin_code: '1234',
        location_ids: [SYSTEM_IDS.MAIN_SHOP_LOC],
      },
      owner,
      db
    )

    const queued = await db.sync_outbox
      .filter(
        (o) => o.action_type === 'upsert_staff' && o.idempotency_key === `staff:${staffId}`
      )
      .toArray()

    expect(queued).toHaveLength(1)
    const payload = queued[0].payload as Payload
    expect(serverCanRead(payload)).toBe(true)
    expect(payload.table).toBe('staff_members')
    expect((payload.row as Row).id).toBe(staffId)
  })

  it('no queued master record is a flattened stub', async () => {
    await createCounterLocation(
      { name: 'Third Shop', code: 'SHOP3', stock_mode: 'independent' },
      owner,
      db
    )

    const masters = await db.sync_outbox
      .filter(
        (o) =>
          o.action_type.startsWith('upsert_') &&
          !['upsert_stock_balance', 'upsert_stock_lot'].includes(o.action_type)
      )
      .toArray()

    expect(masters.length).toBeGreaterThan(0)
    for (const row of masters) {
      const payload = row.payload as Payload
      expect(
        serverCanRead(payload),
        `${row.action_type} would be rejected: ${JSON.stringify(payload).slice(0, 120)}`
      ).toBe(true)
    }
  })
})

describe('old stub payloads heal on the next sync', () => {
  it('a queued location stub is rebuilt into a real row', async () => {
    const { buildSyncPayload } = await import('../services/syncPayload')
    const queued = await buildSyncPayload(
      'upsert_location',
      { location_id: SYSTEM_IDS.MAIN_SHOP_LOC, name: 'Main Shop' },
      db
    )
    expect((queued as Payload).table).toBe('locations')
    expect(((queued as Payload).row as Row).id).toBe(SYSTEM_IDS.MAIN_SHOP_LOC)
  })

  it('a queued staff stub is rebuilt into a real row', async () => {
    const { buildSyncPayload } = await import('../services/syncPayload')
    const queued = await buildSyncPayload(
      'upsert_staff',
      { staff_id: SYSTEM_IDS.OWNER_STAFF, name: 'Owner' },
      db
    )
    expect((queued as Payload).table).toBe('staff_members')
    expect(((queued as Payload).row as Row).id).toBe(SYSTEM_IDS.OWNER_STAFF)
  })

  it('a stub for a record this device does not have is left alone', async () => {
    const { buildSyncPayload } = await import('../services/syncPayload')
    const queued = await buildSyncPayload(
      'upsert_location',
      { name: 'Ghost Shop' },
      db
    )
    // nothing to rebuild from: never invent an id
    expect((queued as Payload).table).toBeUndefined()
  })
})
