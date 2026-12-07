import type { CashHandover, CashMovement, CashSession, StaffMember } from '../types/domain'
import type { SraCarpetsDatabase } from '../db/dexie'
import { db, SYSTEM_IDS } from '../db/dexie'
import { uuid, nowISO } from '../lib/ids'
import { money } from '../lib/sizeAndUnits'
import { BusinessRuleError } from '../lib/errors'
import { writeAudit, enqueueOutbox } from './audit'
import { postJournal } from './journal'
import { nextDocumentNumber } from './sequences'

export async function openCashSession(
  input: { location_id: string; staff_id: string; opening_cash: number },
  actor: StaffMember,
  targetDb: SraCarpetsDatabase = db
): Promise<CashSession> {
  return targetDb.transaction('rw', targetDb.tables, async () => {
    const existing = await targetDb.cash_sessions
      .where('location_id')
      .equals(input.location_id)
      .filter((s) => s.status === 'open' && s.staff_id === input.staff_id)
      .first()
    if (existing) {
      throw new BusinessRuleError('This counter already has an open cash session. Close it before opening a new one.', 'CONFLICT')
    }
    if (input.opening_cash < 0) throw new BusinessRuleError('Opening cash cannot be negative.')
    const session: CashSession = {
      id: uuid(),
      location_id: input.location_id,
      staff_id: input.staff_id,
      staff_name_snapshot: actor.full_name,
      status: 'open',
      opening_cash: money(input.opening_cash),
      opened_at: nowISO(),
    }
    await targetDb.cash_sessions.put(session)
    const cashAccountId = await resolveCashAccount(input.location_id, targetDb)

    // Sweep any cash this counter took before the session opened into the session,
    // so expected cash always matches the physical drawer and nothing goes missing.
    const unassigned = (await targetDb.cash_movements.where('location_id').equals(input.location_id).toArray()).filter(
      (m) => !m.cash_session_id && m.movement_reason !== 'opening'
    )
    for (const move of unassigned) {
      await targetDb.cash_movements.put({ ...move, cash_session_id: session.id, movement_reason: 'pre_session' })
    }

    await targetDb.cash_movements.put({
      id: uuid(),
      cash_session_id: session.id,
      location_id: input.location_id,
      account_id: cashAccountId,
      direction: 'in',
      amount: money(input.opening_cash),
      movement_reason: 'opening',
      created_by: actor.id,
      created_at: nowISO(),
    })
    await writeAudit(
      {
        action: 'cash_session.opened',
        entityType: 'cash_session',
        entityId: session.id,
        locationId: input.location_id,
        actor,
        newValues: { opening_cash: session.opening_cash },
      },
        targetDb
      )
    return session
  })
}

export async function resolveCashAccount(locationId: string, targetDb: SraCarpetsDatabase): Promise<string> {
  const location = await targetDb.locations.get(locationId)
  if (location?.default_cash_account_id) return location.default_cash_account_id
  return SYSTEM_IDS.ACC_CASH_MAIN
}

export async function resolveUpiAccount(locationId: string, targetDb: SraCarpetsDatabase): Promise<string> {
  const location = await targetDb.locations.get(locationId)
  return location?.default_upi_account_id ?? SYSTEM_IDS.ACC_UPI_MAIN
}

export async function resolveBankAccount(locationId: string, targetDb: SraCarpetsDatabase): Promise<string> {
  const location = await targetDb.locations.get(locationId)
  return location?.default_bank_account_id ?? SYSTEM_IDS.ACC_BANK_MAIN
}

export async function resolvePaymentAccount(
  locationId: string,
  method: 'cash' | 'upi' | 'bank_transfer',
  targetDb: SraCarpetsDatabase
): Promise<string> {
  if (method === 'cash') return resolveCashAccount(locationId, targetDb)
  if (method === 'upi') return resolveUpiAccount(locationId, targetDb)
  return resolveBankAccount(locationId, targetDb)
}

export async function getOpenSession(
  locationId: string,
  staffId: string,
  targetDb: SraCarpetsDatabase = db
): Promise<CashSession | undefined> {
  return targetDb.cash_sessions
    .where('location_id')
    .equals(locationId)
    .filter((s) => s.status === 'open' && s.staff_id === staffId)
    .first()
}

export function recordCashMovement(input: {
  cash_session_id?: string | null
  location_id: string
  account_id: string
  direction: 'in' | 'out'
  amount: number
  movement_reason: CashMovement['movement_reason']
  reference_id?: string
  created_by?: string
}): CashMovement {
  const movement: CashMovement = {
    id: uuid(),
    cash_session_id: input.cash_session_id ?? null,
    location_id: input.location_id,
    account_id: input.account_id,
    direction: input.direction,
    amount: money(input.amount),
    movement_reason: input.movement_reason,
    reference_id: input.reference_id,
    created_by: input.created_by,
    created_at: nowISO(),
  }
  return movement
}

export interface SessionSummary {
  session: CashSession
  opening: number
  cash_sales: number
  cash_collections: number
  cash_refunds: number
  cash_expenses: number
  handovers: number
  expected_cash: number
  counted_cash: number | null
  difference: number | null
}

/**
 * Section 7 — Cash accountability. Expected = opening + cash sales + cash
 * collections − cash refunds − cash expenses − handovers to the owner.
 * The difference is reported exactly as counted, never hidden or adjusted away.
 */
export async function computeSessionSummary(
  sessionId: string,
  targetDb: SraCarpetsDatabase = db
): Promise<SessionSummary> {
  const session = await targetDb.cash_sessions.get(sessionId)
  if (!session) throw new BusinessRuleError('Cash session not found.', 'NOT_FOUND')
  const movements = await targetDb.cash_movements.where('cash_session_id').equals(sessionId).toArray()
  // Cash taken before this session opened must still be accountable in it. Those
  // movements are re-pointed at the session when it opens (see openCashSession),
  // so a counter that sold before the shift started still ties out at close.
  let cashSales = 0
  let collections = 0
  let refunds = 0
  let expenses = 0
  let handovers = 0
  for (const m of movements) {
    if (m.movement_reason === 'opening') continue
    if (m.movement_reason === 'sale' || (m.movement_reason === 'pre_session' && m.direction === 'in')) {
      cashSales = money(cashSales + m.amount)
    }
    else if (m.movement_reason === 'collection') collections = money(collections + m.amount)
    else if (m.movement_reason === 'refund') refunds = money(refunds + m.amount)
    else if (m.movement_reason === 'expense' || m.movement_reason === 'supplier_payment') {
      expenses = money(expenses + m.amount)
    } else if (m.movement_reason === 'handover') handovers = money(handovers + m.amount)
  }
  const expectedCash = money(
    session.opening_cash + cashSales + collections - refunds - expenses - handovers
  )
  const counted = session.counted_cash ?? null
  return {
    session,
    opening: session.opening_cash,
    cash_sales: cashSales,
    cash_collections: collections,
    cash_refunds: refunds,
    cash_expenses: expenses,
    handovers,
    expected_cash: expectedCash,
    counted_cash: counted,
    difference: counted === null ? null : money(counted - expectedCash),
  }
}

export async function closeCashSession(
  input: { session_id: string; counted_cash: number; notes?: string },
  actor: StaffMember,
  targetDb: SraCarpetsDatabase = db
): Promise<SessionSummary> {
  return targetDb.transaction('rw', targetDb.tables, async () => {
    const session = await targetDb.cash_sessions.get(input.session_id)
    if (!session) throw new BusinessRuleError('Cash session not found.', 'NOT_FOUND')
    if (session.status === 'closed') throw new BusinessRuleError('This cash session is already closed.', 'IMMUTABLE')
    if (session.staff_id !== actor.id && actor.role !== 'owner') {
      throw new BusinessRuleError('You can only close your own cash session.', 'PERMISSION')
    }
    if (input.counted_cash < 0) throw new BusinessRuleError('Counted cash cannot be negative.')

    const summary = await computeSessionSummary(session.id, targetDb)
    const diff = money(input.counted_cash - summary.expected_cash)
    const closed: CashSession = {
      ...session,
      status: 'closed',
      expected_cash: summary.expected_cash,
      counted_cash: money(input.counted_cash),
      cash_difference: diff,
      closing_notes: input.notes,
      closed_at: nowISO(),
    }
    await targetDb.cash_sessions.put(closed)
    await writeAudit(
      {
        action: 'cash_session.closed',
        entityType: 'cash_session',
        entityId: session.id,
        locationId: session.location_id,
        actor,
        oldValues: { expected_cash: summary.expected_cash },
        newValues: {
          counted_cash: closed.counted_cash,
          cash_difference: diff,
          notes: input.notes,
        },
        reason: diff === 0 ? 'Cash matched exactly.' : `Cash difference of ₹${diff.toFixed(2)} recorded.`,
      },
        targetDb
      )
    await enqueueOutbox(
      {
        actionType: 'post_cash_session',
        idempotencyKey: `cash-session:${session.id}:close`,
        payload: { cash_session: closed },
      },
        targetDb
      )
    return {
      ...summary,
      session: closed,
      counted_cash: closed.counted_cash ?? null,
      difference: diff,
    }
  })
}

/**
 * Section 7 — Cash handover from counter to owner. Reduces the counter drawer,
 * credits the Main Shop cash drawer. Recorded so the counter balance stays correct.
 */
export async function recordCashHandover(
  input: { location_id: string; cash_session_id?: string | null; amount: number; notes?: string },
  actor: StaffMember,
  targetDb: SraCarpetsDatabase = db
): Promise<CashHandover> {
  if (input.amount <= 0) throw new BusinessRuleError('Handover amount must be greater than zero.')
  return targetDb.transaction('rw', targetDb.tables, async () => {
    const fromAccount = await resolveCashAccount(input.location_id, targetDb)
    const toAccount = SYSTEM_IDS.ACC_CASH_MAIN
    const handover: CashHandover = {
      id: uuid(),
      cash_session_id: input.cash_session_id ?? null,
      from_location_id: input.location_id,
      from_staff_id: actor.id,
      amount: money(input.amount),
      notes: input.notes,
      handed_over_at: nowISO(),
    }
    await targetDb.cash_handovers.put(handover)
    await targetDb.cash_movements.put(
      recordCashMovement(
        {
          cash_session_id: input.cash_session_id ?? null,
          location_id: input.location_id,
          account_id: fromAccount,
          direction: 'out',
          amount: handover.amount,
          movement_reason: 'handover',
          reference_id: handover.id,
          created_by: actor.id,
        })
    )
    if (fromAccount !== toAccount) {
      // the shop's drawer must physically receive it too: the drawer balance
      // is built from cash movements, so a journal alone would leave the two
      // figures disagreeing
      await targetDb.cash_movements.put(
        recordCashMovement({
          cash_session_id: null,
          location_id: SYSTEM_IDS.MAIN_SHOP_LOC,
          account_id: toAccount,
          direction: 'in',
          amount: handover.amount,
          movement_reason: 'handover',
          reference_id: handover.id,
          created_by: actor.id,
        })
      )
      await postJournal(
        {
          reference_type: 'cash_handover',
          reference_id: handover.id,
          location_id: input.location_id,
          description: `Cash handover to owner${input.notes ? ` — ${input.notes}` : ''}`,
          created_by: actor.id,
          lines: [
            { account_id: toAccount, debit: handover.amount, memo: 'Main shop cash drawer' },
            { account_id: fromAccount, credit: handover.amount, memo: 'Counter cash drawer' },
          ],
        },
        targetDb
      )
    }
    await writeAudit(
      {
        action: 'cash.handover',
        entityType: 'cash_handover',
        entityId: handover.id,
        locationId: input.location_id,
        actor,
        newValues: { amount: handover.amount, notes: input.notes },
      },
        targetDb
      )
    await enqueueOutbox(
      {
        actionType: 'post_cash_session',
        idempotencyKey: `handover:${handover.id}`,
        payload: { handover },
      },
        targetDb
      )
    return handover
  })
}

/**
 * Live cash drawer balance for a location, derived from the append-only cash ledger.
 * Opening cash is included because it is physically in the drawer: a shift that opens
 * with ₹2,000 and sells ₹995 holds ₹2,995, and the same figure the session expects.
 */
export async function cashDrawerBalance(locationId: string, targetDb: SraCarpetsDatabase = db): Promise<number> {
  const accountId = await resolveCashAccount(locationId, targetDb)
  const movements = await targetDb.cash_movements.where('account_id').equals(accountId).toArray()
  let balance = 0
  for (const m of movements) {
    balance = money(balance + (m.direction === 'in' ? m.amount : -m.amount))
  }
  return balance
}

export async function nextCashSessionLabel(locationId: string, targetDb: SraCarpetsDatabase): Promise<string> {
  const prefixRow = await targetDb.app_meta.get('business_settings')
  const prefix = (prefixRow?.value as { invoice_prefix?: string } | undefined)?.invoice_prefix ?? 'SRA'
  const number = await nextDocumentNumber('PAY', prefix, targetDb)
  void locationId
  return number
}

export interface CounterDayPaymentInput {
  location_id: string
  cash_session_id?: string | null
  cash_amount?: number
  upi_amount?: number
  notes?: string
}

/**
 * What a counter hands the shop at the end of the day.
 *
 * A counter takes goods from the shop and sells them; at night it gives the
 * day's takings back. Both kinds of money have to move home — cash in the
 * drawer and GPay in the account — and neither may be left sitting at the
 * counter pretending it belongs there. Each leg posts its own balanced entry,
 * so the shop's cash and GPay figures stay true.
 */
export async function recordCounterDayPayment(
  input: CounterDayPaymentInput,
  actor: StaffMember,
  targetDb: SraCarpetsDatabase = db
): Promise<{ cash: number; upi: number }> {
  const cash = money(input.cash_amount ?? 0)
  const upi = money(input.upi_amount ?? 0)
  if (cash < 0 || upi < 0) {
    throw new BusinessRuleError('A day payment cannot be negative.')
  }
  if (cash + upi <= 0.004) {
    throw new BusinessRuleError('Enter how much the counter is paying — cash, GPay, or both.')
  }
  return targetDb.transaction('rw', targetDb.tables, async () => {
    const counter = await targetDb.locations.get(input.location_id)
    if (!counter) throw new BusinessRuleError('Counter not found.', 'NOT_FOUND')
    if (counter.location_type !== 'counter') {
      throw new BusinessRuleError('Pick a counter — the shop does not pay itself.', 'VALIDATION')
    }
    const now = nowISO()
    const fromCash = await resolveCashAccount(input.location_id, targetDb)
    const fromUpi = await resolveUpiAccount(input.location_id, targetDb)

    // the counter cannot hand over cash it does not have; that would leave a
    // negative drawer and a figure nobody can reconcile
    if (cash > 0.004) {
      const held = await cashDrawerBalance(input.location_id, targetDb)
      if (cash > held + 0.004) {
        throw new BusinessRuleError(
          `${counter.name} holds ₹${held.toFixed(2)} in cash but you are recording a payment of ` +
            `₹${cash.toFixed(2)}. Check the figure, or record a GPay payment instead.`
        )
      }
    }

    if (cash > 0.004) {
      const id = uuid()
      await targetDb.cash_handovers.put({
        id,
        cash_session_id: input.cash_session_id ?? null,
        from_location_id: input.location_id,
        from_staff_id: actor.id,
        amount: cash,
        notes: input.notes ?? 'Day payment to shop',
        handed_over_at: now,
      })
      await targetDb.cash_movements.put(
        recordCashMovement({
          cash_session_id: input.cash_session_id ?? null,
          location_id: input.location_id,
          account_id: fromCash,
          direction: 'out',
          amount: cash,
          movement_reason: 'handover',
          reference_id: id,
          created_by: actor.id,
        })
      )
      await targetDb.cash_movements.put(
        recordCashMovement({
          cash_session_id: null,
          location_id: SYSTEM_IDS.MAIN_SHOP_LOC,
          account_id: SYSTEM_IDS.ACC_CASH_MAIN,
          direction: 'in',
          amount: cash,
          movement_reason: 'handover',
          reference_id: id,
          created_by: actor.id,
        })
      )
      await postJournal(
        {
          reference_type: 'counter_day_payment',
          reference_id: id,
          location_id: input.location_id,
          description: `Cash paid to shop by ${counter.name}`,
          created_by: actor.id,
          lines: [
            { account_id: SYSTEM_IDS.ACC_CASH_MAIN, debit: cash, memo: 'Shop cash drawer' },
            { account_id: fromCash, credit: cash, memo: `${counter.name} cash drawer` },
          ],
        },
        targetDb
      )
    }

    if (upi > 0.004) {
      const id = uuid()
      await postJournal(
        {
          reference_type: 'counter_day_payment',
          reference_id: id,
          location_id: input.location_id,
          description: `GPay paid to shop by ${counter.name}`,
          created_by: actor.id,
          lines: [
            { account_id: SYSTEM_IDS.ACC_UPI_MAIN, debit: upi, memo: 'Shop GPay account' },
            { account_id: fromUpi, credit: upi, memo: `${counter.name} GPay` },
          ],
        },
        targetDb
      )
    }

    await writeAudit(
      {
        action: 'cash.counter_day_payment',
        entityType: 'location',
        entityId: input.location_id,
        locationId: input.location_id,
        actor,
        newValues: { cash, upi, notes: input.notes },
      },
      targetDb
    )
    return { cash, upi }
  })
}
