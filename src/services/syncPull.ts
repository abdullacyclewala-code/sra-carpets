import type { SupabaseClient } from '@supabase/supabase-js'
import type { SraCarpetsDatabase } from '../db/dexie'
import { db } from '../db/dexie'
import { isBrowserOnline } from '../lib/network'
import { nowISO } from '../lib/ids'

/**
 * Pull-down sync.
 *
 * Upward sync alone made the cloud a backup: Device B could sign in and see
 * nothing, because nothing ever travelled the other way.
 *
 * This walks each domain table newest-first using a per-table watermark in
 * `sync_checkpoints`, and merges the rows into the local database. Rules:
 *
 *   - rows are matched on primary key, so pulling is idempotent
 *   - a row is skipped when the local copy is newer (the device is the source
 *     of truth for anything it has not pushed yet)
 *   - pull runs after push, so a device never overwrites its own fresh edits
 *   - tiny page size keeps memory flat on a low-end counter device
 */

// A full pull must never silently stop halfway: accounting tables grow without
// limit, so ask for plenty and let the watermark keep the next pull small.
const PAGE = 5000

/** Domain tables in dependency order: parents before children. */
/** The column that moves when a row changes, per table. */
const TIMESTAMP_COLUMN: Record<string, string> = {
  product_prices: 'effective_from',
  stock_movements: 'created_at', // append-only: a movement is never edited
  sales: 'updated_at',
  sale_items: 'updated_at',
  payments: 'created_at',
  journal_entries: 'created_at',
  audit_logs: 'created_at',
}

const PULL_ORDER = [
  'stock_pools',
  'locations',
  'categories',
  'products',
  'product_variants',
  'product_prices',
  'customers',
  'suppliers',
  'financial_accounts',
  'expense_categories',
  'staff_members',
  'stock_balances',
  'stock_lots',
  'stock_movements',
  'purchases',
  'purchase_items',
  'stock_transfers',
  'stock_transfer_items',
  'sales',
  'sale_items',
  'payments',
  'sale_payments',
  'payment_allocations',
  'sales_returns',
  'sales_return_items',
  'expenses',
  'cash_sessions',
  'cash_movements',
  'cash_handovers',
  'journal_entries',
  'journal_lines',
] as const

export interface PullSummary {
  /** the phone has no cloud session, so nothing could be downloaded */
  needsSignIn?: boolean
  tables: number
  rows: number
  skipped: number
  errors: string[]
}

/** A balance row is identified by the place holding the goods, not by id. */
function withHolderKey(row: Record<string, unknown>): Record<string, unknown> {
  if (row.holder_key) return row
  const pool = row.stock_pool_id as string | null | undefined
  const loc = row.location_id as string | null | undefined
  if (row.holder_type === 'pool' && pool) return { ...row, holder_key: `pool:${pool}` }
  if (loc) return { ...row, holder_key: `loc:${loc}` }
  return row
}

function ts(row: Record<string, unknown>): string {
  const v = (row.updated_at ?? row.created_at ?? row.received_at ?? row.payment_date ?? row.sale_date) as string | undefined
  return typeof v === 'string' ? v : ''
}

/**
 * Early builds stored downloaded balances without their holder key, so those
 * rows never matched any location and the shop looked empty. Fill in the key
 * from the row's own columns. Safe to run on every start: rows that already
 * have a key are left exactly as they are.
 */
export async function repairMissingHolderKeys(targetDb: SraCarpetsDatabase = db): Promise<number> {
  let fixed = 0
  // Dexie types differ per table, so walk them as plain rows and write back.
  const fixTable = async (
    read: () => Promise<Array<{ id: string; holder_key?: string; holder_type?: string; location_id?: string | null; stock_pool_id?: string | null }>>,
    write: (row: { id: string; holder_key: string } & Record<string, unknown>) => Promise<unknown>
  ) => {
    for (const row of await read()) {
      if (row.holder_key) continue
      const rebuilt = withHolderKey(row as unknown as Record<string, unknown>) as { holder_key?: string }
      if (!rebuilt.holder_key) continue
      await write({ ...(row as object), holder_key: rebuilt.holder_key } as { id: string; holder_key: string } & Record<string, unknown>)
      fixed++
    }
  }

  await fixTable(
    () => targetDb.stock_balances.toArray() as never,
    (row) => targetDb.stock_balances.put(row as never)
  )
  await fixTable(
    () => targetDb.stock_lots.toArray() as never,
    (row) => targetDb.stock_lots.put(row as never)
  )

  return fixed
}

/**
 * Forget every table's watermark so the next pull fetches a full copy.
 *
 * Needed whenever the watermark itself changes (created_at to updated_at meant
 * every edit ever made was stranded on the server) or when a device has been
 * offline long enough to be suspected of drift. A full pull is cheap: the
 * tables are small and mergeRows never duplicates.
 */
export async function resetPullCheckpoints(targetDb: SraCarpetsDatabase = db): Promise<number> {
  const count = await targetDb.sync_checkpoints.count()
  await targetDb.sync_checkpoints.clear()
  return count
}

export async function runPullDown(
  targetDb: SraCarpetsDatabase = db,
  client: SupabaseClient | null,
  options: { full?: boolean } = {}
): Promise<PullSummary> {
  const summary: PullSummary = { tables: 0, rows: 0, skipped: 0, errors: [] }
  if (!client || !isBrowserOnline()) return summary

  const { data: authData } = await client.auth.getSession()
  if (!authData?.session) {
    summary.needsSignIn = true
    return summary
  }

  for (const table of PULL_ORDER) {
    try {

    const checkpoint = options.full ? undefined : await targetDb.sync_checkpoints.get(table)
    const since = checkpoint?.last_pulled_at ?? null

    // Not every table has created_at, and RLS returns [] rather than an error
    // for rows this account cannot see. Try the ordered pull, then a plain one.
    let rows: Array<Record<string, unknown>> = []
    let lastError: string | null = null

    // Pull by the column that changes when a row changes.
    //
    // This used to filter on created_at, which never moves after the insert. An
    // edit made anywhere - a corrected price, a new cost, a renamed product -
    // was therefore invisible to every other device for ever. updated_at is
    // maintained by a trigger on the server, so it is the honest watermark.
    const stamp = TIMESTAMP_COLUMN[table] ?? 'updated_at'
    for (const attempt of ['ordered', 'plain'] as const) {
      let query = client.from(table).select('*')
      if (attempt === 'ordered') query = (query as never as { order: (c: string, o: { ascending: boolean }) => never }).order(stamp, { ascending: false })
      const limited = query.limit(PAGE)
      const filtered = since && attempt === 'ordered' ? limited.gt(stamp, since) : limited
      const { data, error } = await filtered
      if (!error && Array.isArray(data)) {
        rows = data as Array<Record<string, unknown>>
        lastError = null
        break
      }
      lastError = error?.message ?? null
    }

    if (lastError) {
      summary.errors.push(`${table}: ${lastError}`)
      continue
    }

    await mergeRows(table, rows)
    } catch (err) {
      // a broken table must never stop the rest of the books from downloading
      summary.errors.push(`${table}: ${err instanceof Error ? err.message : String(err)}`)
      continue
    }
  }

  return summary

  async function mergeRows(table: string, rows: Array<Record<string, unknown>>) {
    summary.tables++
    if (!rows.length) return

    const store = (targetDb as unknown as Record<string, {
      bulkGet: (keys: string[]) => Promise<Array<Record<string, unknown> | undefined>>
      bulkPut: (rows: Array<Record<string, unknown>>) => Promise<unknown>
    }>)[table]

    const ids = rows.map((r) => r.id as string).filter(Boolean)
    const existing = await store.bulkGet(ids)
    const byId = new Map<string, Record<string, unknown>>()
    for (const row of existing) if (row?.id) byId.set(row.id as string, row)

    const toWrite: Array<Record<string, unknown>> = []
    for (const raw of rows) {
      // balances and lots are both identified by the place holding the goods;
      // the server does not expose holder_key, so derive it here or the row
      // lands with no owner and never shows up under any location.
      const row =
        table === 'stock_balances' || table === 'stock_lots' ? withHolderKey(raw) : raw
      const current = byId.get(row.id as string)
      if (current) {
        // never clobber a row that has local changes newer than the cloud copy
        const localTs = ts(current)
        const remoteTs = ts(row)
        if (localTs && remoteTs && localTs > remoteTs) {
          summary.skipped++
          continue
        }
      }
      toWrite.push(row)
    }

    if (toWrite.length) {
      await store.bulkPut(toWrite)
      summary.rows += toWrite.length
    }

    const newest = rows.reduce((acc, r) => (ts(r) > acc ? ts(r) : acc), '')
    const prior = await targetDb.sync_checkpoints.get(table)
    await targetDb.sync_checkpoints.put({
      table_name: table,
      last_pulled_at: newest || prior?.last_pulled_at || nowISO(),
      rows_pulled: (prior?.rows_pulled ?? 0) + toWrite.length,
    })
}
}
