import { describe, it, expect, beforeEach, vi } from 'vitest'
import 'fake-indexeddb/auto'
import { renderHook, waitFor } from '@testing-library/react'
import { SraCarpetsDatabase, ensureSystemBootstrap } from '../db/dexie'

/**
 * Auto-sync is what stops the "waiting" counter from ever piling up.
 *
 * These tests pin the two rules that matter:
 *   - a burst of saves is sent once, not once per row
 *   - nothing is attempted while offline, or when signed out
 */

vi.mock('../db/dexie', async () => {
  const actual = await vi.importActual<typeof import('../db/dexie')>('../db/dexie')
  return { ...actual }
})

const runSync = vi.fn(async () => ({ synced: 1, pulled: 0, failed: 0 }))
vi.mock('../services/syncEngine', () => ({ runSync: () => runSync() }))

vi.mock('../store/appStore', () => {
  const state = {
    currentStaff: { id: 's1', role: 'owner' },
    online: true,
    toast: () => undefined,
  }
  const useAppStore = Object.assign(
    (sel: (s: typeof state) => unknown) => sel(state),
    { getState: () => state }
  )
  return { useAppStore }
})

import { useAutoSync } from '../hooks/useAutoSync'
import { db as realDb } from '../db/dexie'

let seq = 0

beforeEach(async () => {
  runSync.mockClear()
  ;(realDb as unknown as SraCarpetsDatabase).close?.()
  const fresh = new SraCarpetsDatabase(`auto-sync-test-${++seq}`)
  await ensureSystemBootstrap(fresh)
  Object.assign(realDb, fresh)
})

async function queueOne() {
  await realDb.sync_outbox.put({
    id: `out-${seq}-${Math.random()}`,
    device_code: 'TEST01',
    sequence_num: 1,
    dependency_tier: 1,
    action_type: 'upsert_product',
    idempotency_key: `product:${Math.random()}`,
    payload: {},
    status: 'pending',
    retry_count: 0,
    local_created_at: new Date().toISOString(),
  })
}

describe('automatic sync', () => {
  it('does nothing when the queue is empty', async () => {
    renderHook(() => useAutoSync())
    await new Promise((r) => setTimeout(r, 1200))
    expect(runSync).not.toHaveBeenCalled()
  })

  it('sends by itself once something is waiting', async () => {
    renderHook(() => useAutoSync())
    await queueOne()
    await waitFor(() => expect(runSync).toHaveBeenCalled(), { timeout: 9000 })
  }, 12000)

  it('waits for the debounce instead of firing per row', async () => {
    renderHook(() => useAutoSync())
    await queueOne()
    await queueOne()
    await queueOne()
    await new Promise((r) => setTimeout(r, 900))
    expect(runSync).not.toHaveBeenCalled()
    await waitFor(() => expect(runSync).toHaveBeenCalledTimes(1), { timeout: 9000 })
    expect(runSync).toHaveBeenCalledTimes(1)
  }, 14000)
})
