import { db, type SraCarpetsDatabase } from '../db/dexie'
import { money } from '../lib/sizeAndUnits'
import type { Range } from './reports'

/**
 * Every bill's own profit, kept in one list.
 *
 * Nothing here is re-derived and nothing is estimated: each row is read from
 * the bill itself (its cost, its returns) and from the counter's own day
 * records. What the owner sees in this register is exactly what is booked.
 */

export interface SaleProfitRow {
  sale_id: string
  bill_no: string
  day: string
  customer: string
  place: string
  net_sales: number
  cogs: number
  /** net sales − cost, after any linked return */
  profit: number
  /** returns booked against this bill, money back */
  returned: number
  provisional: boolean
  item_count: number
}

export interface ProfitRegister {
  sales: SaleProfitRow[]
  counter_days: Array<{
    id: string
    day: string
    place: string
    received: number
    profit: number
    pct: number
  }>
  totals: {
    sale_sales: number
    sale_profit: number
    counter_sales: number
    counter_profit: number
    /** sale + counter, the shop's whole profit for the range */
    profit: number
    /** sales that still carry a guessed cost */
    provisional_count: number
  }
}

function inRange(day: string, range: Range): boolean {
  const d = String(day).slice(0, 10)
  return d >= range.from && d <= range.to
}

export async function profitRegister(
  range: Range,
  targetDb: SraCarpetsDatabase = db
): Promise<ProfitRegister> {
  const [sales, items, locations, returns, returnItems, counterDays] = await Promise.all([
    targetDb.sales.toArray(),
    targetDb.sale_items.toArray(),
    targetDb.locations.toArray(),
    targetDb.sales_returns.toArray(),
    targetDb.sales_return_items.toArray(),
    targetDb.counter_days.toArray(),
  ])

  const placeName = new Map(locations.map((l) => [l.id, l.name]))
  const itemsBySale = new Map<string, number>()
  for (const i of items) itemsBySale.set(i.sale_id, (itemsBySale.get(i.sale_id) ?? 0) + 1)

  // money refunded against each bill, so the profit shown is what was kept
  const returnedBySale = new Map<string, number>()
  const postedReturns = new Set(returns.filter((r) => r.status === 'posted').map((r) => r.id))
  const returnSaleId = new Map(returns.map((r) => [r.id, r.sale_id]))
  for (const ri of returnItems) {
    if (!postedReturns.has(ri.sales_return_id)) continue
    const saleId = returnSaleId.get(ri.sales_return_id)
    if (!saleId) continue
    returnedBySale.set(saleId, money((returnedBySale.get(saleId) ?? 0) + ri.refund_amount))
  }

  const rows: SaleProfitRow[] = sales
    .filter((s) => s.status === 'posted' && inRange(s.sale_date, range))
    .map((s) => {
      const net = money(s.subtotal - s.discount_total)
      const returned = money(returnedBySale.get(s.id) ?? 0)
      return {
        sale_id: s.id,
        bill_no: s.invoice_number ?? s.local_receipt_ref,
        day: s.sale_date,
        customer: s.customer_name_snapshot,
        place: placeName.get(s.location_id) ?? '',
        net_sales: net,
        cogs: money(s.total_cogs),
        profit: money(s.gross_profit - returned),
        returned,
        provisional: s.has_provisional_cost,
        item_count: itemsBySale.get(s.id) ?? 0,
      }
    })
    .sort((a, b) => (a.day === b.day ? b.bill_no.localeCompare(a.bill_no) : a.day < b.day ? 1 : -1))

  const counterRows = counterDays
    .filter((d) => inRange(d.day, range))
    .map((d) => ({
      id: d.id,
      day: d.day,
      place: placeName.get(d.location_id) ?? 'Counter',
      received: money(d.received),
      profit: money(d.profit),
      pct: d.profit_pct,
    }))
    .sort((a, b) => (a.day < b.day ? 1 : -1))

  const saleSales = money(rows.reduce((n, r) => n + r.net_sales, 0))
  const saleProfit = money(rows.reduce((n, r) => n + r.profit, 0))
  const counterSales = money(counterRows.reduce((n, r) => n + r.received, 0))
  const counterProfit = money(counterRows.reduce((n, r) => n + r.profit, 0))

  return {
    sales: rows,
    counter_days: counterRows,
    totals: {
      sale_sales: saleSales,
      sale_profit: saleProfit,
      counter_sales: counterSales,
      counter_profit: counterProfit,
      profit: money(saleProfit + counterProfit),
      provisional_count: rows.filter((r) => r.provisional).length,
    },
  }
}
