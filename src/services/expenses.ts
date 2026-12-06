import type { Expense, StaffMember } from '../types/domain'
import type { SraCarpetsDatabase } from '../db/dexie'
import { db, getBusinessSettings, SYSTEM_IDS } from '../db/dexie'
import { uuid, nowISO, todayISODate } from '../lib/ids'
import { money } from '../lib/sizeAndUnits'
import { BusinessRuleError } from '../lib/errors'
import { writeAudit, enqueueOutbox } from './audit'
import { nextDocumentNumber } from './sequences'
import { postJournal } from './journal'
import { getOpenSession, recordCashMovement, resolvePaymentAccount } from './cash'

export interface ExpenseInput {
  category_id: string
  location_id: string
  amount: number
  payment_method: 'cash' | 'upi' | 'bank_transfer'
  account_id?: string
  payee?: string
  notes?: string
  expense_date?: string
  cash_session_id?: string | null
}

/** Section 9 — Expenses with category, account, location, payee and balanced journal. */
export async function recordExpense(
  input: ExpenseInput,
  actor: StaffMember,
  targetDb: SraCarpetsDatabase = db
): Promise<Expense> {
  if (!(input.amount > 0)) throw new BusinessRuleError('Expense amount must be greater than zero.')
  const category = await targetDb.expense_categories.get(input.category_id)
  if (!category) throw new BusinessRuleError('Choose an expense category.', 'NOT_FOUND')
  const location = await targetDb.locations.get(input.location_id)
  if (!location) throw new BusinessRuleError('Choose a location.', 'NOT_FOUND')

  return targetDb.transaction('rw', targetDb.tables, async () => {
    const settings = await getBusinessSettings(targetDb)
    const now = nowISO()
    const accountId =
      input.account_id ?? (await resolvePaymentAccount(input.location_id, input.payment_method, targetDb))
    const expenseDate = input.expense_date ?? todayISODate()
    const openSession =
      input.payment_method === 'cash'
        ? (input.cash_session_id ? { id: input.cash_session_id } : await getOpenSession(input.location_id, actor.id, targetDb))
        : null

    const expense: Expense = {
      id: uuid(),
      expense_number: await nextDocumentNumber('EXP', settings.invoice_prefix, targetDb),
      category_id: category.id,
      category_name_snapshot: category.name,
      location_id: input.location_id,
      account_id: accountId,
      payment_method: input.payment_method,
      payee: input.payee,
      amount: money(input.amount),
      expense_date: expenseDate,
      notes: input.notes,
      cash_session_id: openSession?.id ?? null,
      idempotency_key: `expense:${uuid()}`,
      created_by: actor.id,
      created_at: now,
    }
    // Generate the id first so keys line up
    const expenseId = expense.id
    expense.idempotency_key = `expense:${expenseId}`
    await targetDb.expenses.put(expense)

    await postJournal(
      {
        entry_date: expenseDate,
        reference_type: 'expense',
        reference_id: expenseId,
        location_id: input.location_id,
        description: `Expense ${expense.expense_number} — ${category.name}${input.payee ? ` (${input.payee})` : ''}`,
        created_by: actor.id,
        lines: [
          { account_id: SYSTEM_IDS.ACC_EXPENSE, debit: expense.amount, memo: category.name },
          { account_id: accountId, credit: expense.amount, memo: `${input.payment_method} paid` },
        ],
      },
      targetDb
    )

    if (input.payment_method === 'cash') {
      await targetDb.cash_movements.put(
        recordCashMovement(
          {
            cash_session_id: openSession?.id ?? null,
            location_id: input.location_id,
            account_id: accountId,
            direction: 'out',
            amount: expense.amount,
            movement_reason: 'expense',
            reference_id: expenseId,
            created_by: actor.id,
          })
      )
    }

    await writeAudit(
      {
        action: 'expense.recorded',
        entityType: 'expense',
        entityId: expenseId,
        locationId: input.location_id,
        actor,
        newValues: { number: expense.expense_number, category: category.name, amount: expense.amount, method: input.payment_method },
      },
      targetDb
    )
    await enqueueOutbox(
      {
        actionType: 'post_expense',
        idempotencyKey: expense.idempotency_key,
        payload: { expense_id: expenseId, amount: expense.amount },
      },
      targetDb
    )
    return expense
  })
}

export async function createExpenseCategory(
  name: string,
  actor: StaffMember,
  targetDb: SraCarpetsDatabase = db
): Promise<void> {
  if (actor.role !== 'owner') throw new BusinessRuleError('Only the owner can manage expense categories.', 'PERMISSION')
  if (!name.trim()) throw new BusinessRuleError('Category name is required.')
  await targetDb.expense_categories.put({
    id: uuid(),
    name: name.trim(),
    is_active: true,
    created_at: nowISO(),
  })
}
