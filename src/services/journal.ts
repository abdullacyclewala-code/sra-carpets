import type { JournalEntry, JournalLine } from '../types/domain'
import type { SraCarpetsDatabase } from '../db/dexie'
import { db } from '../db/dexie'
import { uuid, nowISO, todayISODate } from '../lib/ids'
import { nextDocumentNumber } from './sequences'

export interface JournalLineInput {
  account_id: string
  debit?: number
  credit?: number
  party_type?: 'customer' | 'supplier' | null
  party_id?: string | null
  memo?: string
}

export interface JournalInput {
  entry_date?: string
  reference_type: string
  reference_id: string
  location_id?: string | null
  description: string
  lines: JournalLineInput[]
  is_reversal?: boolean
  reverses_entry_id?: string | null
  created_by?: string
  invoice_prefix?: string
}

export class UnbalancedJournalError extends Error {
  constructor(public debit: number, public credit: number) {
    super(
      `Journal is unbalanced: total debit ₹${debit.toFixed(2)} vs total credit ₹${credit.toFixed(2)}. ` +
        `Every journal entry must balance exactly.`
    )
    this.name = 'UnbalancedJournalError'
  }
}

function round(v: number): number {
  return Math.round((v + Number.EPSILON) * 100) / 100
}

/**
 * Section 9 — Balanced double-entry journal creation.
 * Verifies debit == credit to the paisa before writing. Refuses empty entries and
 * rejects any single line that carries both a debit and a credit.
 */
export async function postJournal(
  input: JournalInput,
  targetDb: SraCarpetsDatabase = db
): Promise<{ entry: JournalEntry; lines: JournalLine[] }> {
  const usable = input.lines.filter(
    (l) => (l.debit ?? 0) !== 0 || (l.credit ?? 0) !== 0
  )
  if (usable.length < 2) {
    throw new Error('A journal entry needs at least two non-zero lines (one debit and one credit).')
  }

  let totalDebit = 0
  let totalCredit = 0
  for (const l of usable) {
    const d = round(l.debit ?? 0)
    const c = round(l.credit ?? 0)
    if (d < 0 || c < 0) throw new Error('Journal amounts cannot be negative. Use opposite-signed lines instead.')
    if (d > 0 && c > 0) {
      throw new Error('A journal line cannot carry both debit and credit. Split it into two lines.')
    }
    totalDebit = round(totalDebit + d)
    totalCredit = round(totalCredit + c)
  }

  if (Math.abs(totalDebit - totalCredit) > 0.005) {
    throw new UnbalancedJournalError(totalDebit, totalCredit)
  }

  const settingsRow = await targetDb.app_meta.get('business_settings')
  const prefix =
    input.invoice_prefix ??
    ((settingsRow?.value as { invoice_prefix?: string } | undefined)?.invoice_prefix ?? 'SRA')

  const entryNumber = await nextDocumentNumber('JE', prefix, targetDb)
  const entry: JournalEntry = {
    id: uuid(),
    entry_number: entryNumber,
    entry_date: input.entry_date ?? todayISODate(),
    reference_type: input.reference_type,
    reference_id: input.reference_id,
    location_id: input.location_id ?? null,
    description: input.description,
    total_debit: totalDebit,
    total_credit: totalCredit,
    is_reversal: input.is_reversal ?? false,
    reverses_entry_id: input.reverses_entry_id ?? null,
    created_by: input.created_by,
    created_at: nowISO(),
  }
  await targetDb.journal_entries.put(entry)

  const lines: JournalLine[] = usable.map((l) => ({
    id: uuid(),
    journal_entry_id: entry.id,
    account_id: l.account_id,
    debit: round(l.debit ?? 0),
    credit: round(l.credit ?? 0),
    party_type: l.party_type ?? null,
    party_id: l.party_id ?? null,
    memo: l.memo,
  }))
  await targetDb.journal_lines.bulkPut(lines)

  return { entry, lines }
}

/**
 * Creates the exact mirror-image reversal of a journal entry (debits become credits).
 */
export async function reverseJournal(
  originalEntryId: string,
  reason: string,
  targetDb: SraCarpetsDatabase = db,
  createdBy?: string
): Promise<JournalEntry> {
  const original = await targetDb.journal_entries.get(originalEntryId)
  if (!original) throw new Error('Original journal entry not found for reversal.')
  const lines = await targetDb.journal_lines.where('journal_entry_id').equals(originalEntryId).toArray()
  const { entry } = await postJournal(
    {
      reference_type: original.reference_type,
      reference_id: original.reference_id,
      location_id: original.location_id,
      description: `Reversal of ${original.entry_number}: ${reason}`,
      is_reversal: true,
      reverses_entry_id: original.id,
      created_by: createdBy,
      lines: lines.map((l) => ({
        account_id: l.account_id,
        debit: l.credit,
        credit: l.debit,
        party_type: l.party_type,
        party_id: l.party_id,
        memo: l.memo,
      })),
    },
    targetDb
  )
  return entry
}

export interface AccountBalance {
  account_id: string
  debit: number
  credit: number
  balance: number
}

/** Sums journal lines into per-account debit/credit balances. */
export async function accountBalances(targetDb: SraCarpetsDatabase = db): Promise<AccountBalance[]> {
  const lines = await targetDb.journal_lines.toArray()
  const map = new Map<string, AccountBalance>()
  for (const l of lines) {
    const b = map.get(l.account_id) ?? { account_id: l.account_id, debit: 0, credit: 0, balance: 0 }
    b.debit = round(b.debit + l.debit)
    b.credit = round(b.credit + l.credit)
    b.balance = round(b.debit - b.credit)
    map.set(l.account_id, b)
  }
  return Array.from(map.values())
}

export async function trialBalanceTotals(
  targetDb: SraCarpetsDatabase = db
): Promise<{ debit: number; credit: number; balanced: boolean }> {
  const lines = await targetDb.journal_lines.toArray()
  let debit = 0
  let credit = 0
  for (const l of lines) {
    debit = round(debit + l.debit)
    credit = round(credit + l.credit)
  }
  return { debit, credit, balanced: Math.abs(debit - credit) < 0.005 }
}

/** Verifies every posted journal in the database is internally balanced. */
export async function verifyAllJournalsBalanced(
  targetDb: SraCarpetsDatabase = db
): Promise<{ allBalanced: boolean; offenders: string[] }> {
  const entries = await targetDb.journal_entries.toArray()
  const offenders: string[] = []
  for (const e of entries) {
    const lines = await targetDb.journal_lines.where('journal_entry_id').equals(e.id).toArray()
    const d = round(lines.reduce((s, l) => s + l.debit, 0))
    const c = round(lines.reduce((s, l) => s + l.credit, 0))
    if (Math.abs(d - c) > 0.005 || Math.abs(d - e.total_debit) > 0.005 || Math.abs(c - e.total_credit) > 0.005) {
      offenders.push(e.entry_number)
    }
  }
  return { allBalanced: offenders.length === 0, offenders }
}
