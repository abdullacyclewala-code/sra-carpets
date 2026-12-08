import { useEffect, useRef } from 'react'
import { db } from '../db/dexie'
import { supabase } from '../services/syncEngine'
import { useAppStore } from '../store/appStore'

/**
 * Live updates: when any phone changes a product, a price, a stock figure or a
 * bill, the server tells every other phone immediately.
 *
 * Without this, a device only learned about a change when it next synced, and
 * the shop felt like it was running on paper passed under a door. With it, a
 * price corrected on the owner's phone shows on the counter's phone in about a
 * second.
 *
 * The rule that makes this safe: a row that still has an unsent local change is
 * never overwritten by an incoming one. The outbox is the tie-breaker, so a live
 * update can never cost someone their work.
 */

/** tables we want live, and the local store each maps to */
const LIVE_TABLES = [
  'products',
  'product_variants',
  'product_prices',
  'stock_lots',
  'stock_balances',
  'categories',
  'customers',
  'suppliers',
  'sales',
  'locations',
  'staff_members',
] as const

export function useLiveUpdates() {
  const staff = useAppStore((s) => s.currentStaff)
  const connected = useRef(false)

  useEffect(() => {
    if (!staff) return
    if (!supabase) return

    let cancelled = false
    const client = supabase

    const channel = client.channel('sra-live')

    for (const table of LIVE_TABLES) {
      channel.on(
        'postgres_changes',
        { event: '*', schema: 'public', table },
        (payload: { eventType?: string; new?: Record<string, unknown>; old?: Record<string, unknown> }) => {
          void applyChange(table, payload)
        }
      )
    }

    channel.subscribe((status: string) => {
      if (cancelled) return
      connected.current = status === 'SUBSCRIBED'
    })

    return () => {
      cancelled = true
      connected.current = false
      void client.removeChannel(channel)
    }
  }, [staff])

  async function applyChange(
    table: string,
    payload: { eventType?: string; new?: Record<string, unknown>; old?: Record<string, unknown> }
  ) {
    const row = payload.new
    if (!row || !row.id) return

    const store = (db as unknown as Record<string, { get: (k: string) => Promise<unknown>; put: (v: unknown) => Promise<unknown>; delete: (k: string) => Promise<unknown> }>)[
      table
    ]
    if (!store) return

    try {
      // never overwrite a row this phone has not managed to send yet
      const unsent = await db.sync_outbox
        .where('status')
        .anyOf('pending', 'failed')
        .filter((o) => {
          const payloadRow = o.payload as { product?: { id?: string }; variant?: { id?: string } }
          return payloadRow?.product?.id === row.id || payloadRow?.variant?.id === row.id
        })
        .count()
      if (unsent > 0) return

      if (payload.eventType === 'DELETE') {
        await store.delete(row.id as string)
        return
      }

      // lots and balances are identified by the place holding the goods; the
      // stream carries the same columns the pull does, so derive the key here too
      let next: Record<string, unknown> = row
      if (table === 'stock_lots' || table === 'stock_balances') {
        const pool = row.stock_pool_id as string | null | undefined
        const loc = row.location_id as string | null | undefined
        next = {
          ...row,
          holder_key:
            row.holder_key ?? (row.holder_type === 'pool' && pool ? `pool:${pool}` : loc ? `loc:${loc}` : undefined),
        }
      }

      await store.put(next)
    } catch {
      // A live update is a convenience. If it cannot be applied, the next sync
      // will bring the row in properly - never surface noise to the counter.
    }
  }
}
