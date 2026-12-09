import type { SraCarpetsDatabase } from '../db/dexie'
import { db, SYSTEM_IDS } from '../db/dexie'
import { money } from '../lib/sizeAndUnits'
import { counterAccount } from './counterAccount'

export interface Range { from: string; to: string }

function inRange(dateISO: string, range: Range): boolean {
  const d = dateISO.slice(0, 10)
  return d >= range.from && d <= range.to
}

export function todayRange(): Range {
  const d = new Date().toISOString().slice(0, 10)
  return { from: d, to: d }
}

export function monthRange(): Range {
  const now = new Date()
  const first = new Date(now.getFullYear(), now.getMonth(), 1).toISOString().slice(0, 10)
  const last = new Date(now.getFullYear(), now.getMonth() + 1, 0).toISOString().slice(0, 10)
  return { from: first, to: last }
}

export interface DashboardMetrics {
  net_sales: number
  gross_profit: number
  /** profit made on goods sent to counters, included in gross_profit */
  counter_margin: number
  confirmed_profit: number
  provisional_profit: number
  collections: number
  expenses: number
  receivables: number
  payables: number
  sale_count: number
  items_sold_area_sqft: number
  low_stock_count: number
  pending_sync_count: number
  pending_approvals: number
  provisional_sales_count: number
}

/**
 * Profit the shop made by charging a counter more than the goods cost it.
 *
 * This is real profit in the owner's pocket — the ₹200 on a piece bought at
 * ₹1,000 and handed to a counter at ₹1,200 — and it is recognised the day the
 * goods leave, not never. It is read straight from the posted transfer
 * journals, so the dashboard and the ledger can never disagree.
 */
export async function counterMarginByDate(
  targetDb: SraCarpetsDatabase = db
): Promise<{ total: number; byDate: Map<string, number> }> {
  const entries = await targetDb.journal_entries
    .where('reference_type')
    .equals('counter_transfer')
    .toArray()
  const byDate = new Map<string, number>()
  let total = 0
  for (const entry of entries) {
    const lines = await targetDb.journal_lines.where('journal_entry_id').equals(entry.id).toArray()
    let margin = 0
    for (const line of lines) {
      if (line.account_id !== SYSTEM_IDS.ACC_COUNTER_MARGIN) continue
      margin = money(margin + line.credit - line.debit)
    }
    if (Math.abs(margin) < 0.005) continue
    const day = entry.entry_date.slice(0, 10)
    byDate.set(day, money((byDate.get(day) ?? 0) + margin))
    total = money(total + margin)
  }
  return { total, byDate }
}

/**
 * Section 9 & 12 — Verified metrics straight from posted source documents.
 * Provisional-cost bills are excluded from confirmed profit and shown separately.
 * Never invents figures.
 */
/**
 * What the counters sold through daily amount settlements.
 *
 * These never become a "bill", so they are read straight from the balanced
 * journal entry each day wrote: revenue on the counter is the day's sale, and
 * what it cost is the same amount at the price the counter was charged.
 */
async function counterDaySales(
  range: Range,
  targetDb: SraCarpetsDatabase
): Promise<{ sales: number; profit: number; count: number }> {
  // A counter day is a sale of the main shop. The simplified counter records it
  // as a `counter_days` row — the money received is the sale and the percentage
  // picked for the day is the profit — so it is counted from there directly.
  const days = (await targetDb.counter_days.toArray()).filter((d) => inRange(d.day, range))
  if (days.length) {
    const sales = money(days.reduce((n, d) => n + d.received, 0))
    const profit = money(days.reduce((n, d) => n + d.profit, 0))
    return { sales, profit, count: days.length }
  }

  // Older books: the day was written as a journal entry instead.
  const entries = (await targetDb.journal_entries.toArray()).filter(
    (e) => e.reference_type === 'counter_day' && inRange(e.entry_date, range)
  )
  let sales = 0
  let cost = 0
  for (const entry of entries) {
    const lines = await targetDb.journal_lines.where('journal_entry_id').equals(entry.id).toArray()
    for (const line of lines) {
      if (line.account_id === SYSTEM_IDS.ACC_REVENUE) {
        sales = money(sales + (line.credit - line.debit))
      }
      if (line.account_id === SYSTEM_IDS.ACC_COGS) {
        cost = money(cost + (line.debit - line.credit))
      }
    }
  }
  return { sales, profit: money(sales - cost), count: entries.length }
}

export async function dashboardMetrics(range: Range, targetDb: SraCarpetsDatabase = db): Promise<DashboardMetrics> {
  const sales = await targetDb.sales.toArray()
  const posted = sales.filter((s) => s.status === 'posted')
  const inRangeSales = posted.filter((s) => inRange(s.sale_date, range))

  let netSales = 0
  let grossProfit = 0
  let confirmedProfit = 0
  let provisionalProfit = 0
  let provisionalSalesCount = 0
  for (const s of inRangeSales) {
    const net = money(s.subtotal - s.discount_total)
    netSales = money(netSales + net)
    grossProfit = money(grossProfit + s.gross_profit)
    if (s.has_provisional_cost) {
      provisionalProfit = money(provisionalProfit + s.gross_profit)
      provisionalSalesCount++
    } else {
      confirmedProfit = money(confirmedProfit + s.gross_profit)
    }
  }

  // Counter days are not bills — they are money the counter handed over — so
  // they are picked up from their own journal entries instead of the sales table.
  const counterDays = await counterDaySales(range, targetDb)
  if (counterDays.sales > 0.004) {
    netSales = money(netSales + counterDays.sales)
    // The percentage picked for the day IS the shop's profit on that money, so
    // it is added straight to profit. A counter day is a sale of the main shop.
    grossProfit = money(grossProfit + counterDays.profit)
    confirmedProfit = money(confirmedProfit + counterDays.profit)
  }

  // The shop's margin on goods sitting at counters is NOT profit yet. Under the
  // simplified counter the shop earns its percentage when the counter hands
  // money over (counterDaySales above); recognising a margin at transfer time
  // as well would report the same profit twice and long before it was earned.
  // The booked margin is still reported separately so it is never hidden.
  let counterMargin = 0
  {
    const margin = await counterMarginByDate(targetDb)
    for (const [date, amount] of margin.byDate) {
      if (inRange(date, range)) counterMargin = money(counterMargin + amount)
    }
  }

  const payments = await targetDb.payments.toArray()
  let collections = 0
  for (const p of payments) {
    if (p.direction === 'inbound' && p.party_type === 'customer' && !p.is_reversal && inRange(p.payment_date, range)) {
      collections = money(collections + p.amount)
    }
  }

  const expenses = await targetDb.expenses.toArray()
  const rangeExpenses = expenses.filter((e) => inRange(e.expense_date, range))
  const totalExpenses = money(rangeExpenses.reduce((s, e) => s + e.amount, 0))

  let receivables = 0
  for (const s of posted) receivables = money(receivables + s.balance_due)

  const purchases = await targetDb.purchases.toArray()
  let payables = 0
  for (const p of purchases) if (p.status !== 'draft') payables = money(payables + p.balance_payable)

  let lowStock = 0
  const variants = new Map((await targetDb.product_variants.toArray()).map((v) => [v.id, v]))
  const balances = await targetDb.stock_balances.toArray()
  const seen = new Set<string>()
  for (const b of balances) {
    const v = variants.get(b.variant_id)
    if (!v) continue
    if (v.reorder_threshold > 0 && b.sellable_qty <= v.reorder_threshold && b.sellable_qty > 0) {
      const key = `${b.variant_id}:${b.holder_key}`
      if (!seen.has(key)) {
        lowStock++
        seen.add(key)
      }
    }
  }

  const outbox = await targetDb.sync_outbox.toArray()
  const pendingSync = outbox.filter((o) => o.status === 'pending' || o.status === 'failed' || o.status === 'processing').length
  const approvals = await targetDb.approval_requests.where('status').equals('pending').count()

  const saleItems = await targetDb.sale_items.toArray()
  const saleIdsInRange = new Set(inRangeSales.map((s) => s.id))
  let areaSold = 0
  for (const si of saleItems) {
    if (saleIdsInRange.has(si.sale_id) && si.base_unit_snapshot === 'sqft') {
      areaSold = money(areaSold + si.base_qty_deducted)
    }
  }

  return {
    net_sales: netSales,
    gross_profit: grossProfit,
    counter_margin: counterMargin,
    confirmed_profit: confirmedProfit,
    provisional_profit: provisionalProfit,
    collections,
    expenses: totalExpenses,
    receivables,
    payables,
    sale_count: inRangeSales.length + counterDays.count,
    items_sold_area_sqft: areaSold,
    low_stock_count: lowStock,
    pending_sync_count: pendingSync,
    pending_approvals: approvals,
    provisional_sales_count: provisionalSalesCount,
  }
}

export interface DailySeriesPoint {
  date: string
  net_sales: number
  gross_profit: number
  collections: number
  expenses: number
}

export async function dailySeries(days: number, targetDb: SraCarpetsDatabase = db): Promise<DailySeriesPoint[]> {
  const series: DailySeriesPoint[] = []
  const today = new Date()
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(today.getFullYear(), today.getMonth(), today.getDate() - i)
    const iso = new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10)
    series.push({ date: iso, net_sales: 0, gross_profit: 0, collections: 0, expenses: 0 })
  }
  const index = new Map(series.map((p) => [p.date, p]))
  const sales = await targetDb.sales.where('status').equals('posted').toArray()
  for (const s of sales) {
    const p = index.get(s.sale_date.slice(0, 10))
    if (!p) continue
    p.net_sales = money(p.net_sales + s.subtotal - s.discount_total)
    p.gross_profit = money(p.gross_profit + s.gross_profit)
  }
  const payments = await targetDb.payments.toArray()
  for (const pay of payments) {
    if (pay.direction !== 'inbound' || pay.party_type !== 'customer' || pay.is_reversal) continue
    const p = index.get(pay.payment_date.slice(0, 10))
    if (p) p.collections = money(p.collections + pay.amount)
  }
  const expenses = await targetDb.expenses.toArray()
  for (const e of expenses) {
    const p = index.get(e.expense_date.slice(0, 10))
    if (p) p.expenses = money(p.expenses + e.amount)
  }
  const margin = await counterMarginByDate(targetDb)
  for (const [date, amount] of margin.byDate) {
    const p = index.get(date)
    if (p) p.gross_profit = money(p.gross_profit + amount)
  }
  return series
}

export interface ProductPerformanceRow {
  variant_id: string
  sku: string
  product_name: string
  size: string | null
  qty_sold: number
  base_unit: string
  net_revenue: number
  cogs: number
  margin: number
  returns: number
  provisional: boolean
}

export async function productPerformance(range: Range, targetDb: SraCarpetsDatabase = db): Promise<ProductPerformanceRow[]> {
  const sales = await targetDb.sales.where('status').equals('posted').toArray()
  const saleMap = new Map(sales.map((s) => [s.id, s]))
  const items = await targetDb.sale_items.toArray()
  const variants = new Map((await targetDb.product_variants.toArray()).map((v) => [v.id, v]))
  const products = new Map((await targetDb.products.toArray()).map((p) => [p.id, p]))
  const rows = new Map<string, ProductPerformanceRow>()

  for (const item of items) {
    const sale = saleMap.get(item.sale_id)
    if (!sale || !inRange(sale.sale_date, range)) continue
    const v = variants.get(item.variant_id)
    const prod = v ? products.get(v.product_id) : undefined
    const row =
      rows.get(item.variant_id) ??
      ({
        variant_id: item.variant_id,
        sku: item.sku_snapshot,
        product_name: prod?.name ?? item.product_name_snapshot,
        size: item.size_display_snapshot ?? null,
        qty_sold: 0,
        base_unit: item.base_unit_snapshot,
        net_revenue: 0,
        cogs: 0,
        margin: 0,
        returns: 0,
        provisional: false,
      } satisfies ProductPerformanceRow)
    row.qty_sold = row.qty_sold + item.qty
    row.net_revenue = money(row.net_revenue + item.line_total)
    row.cogs = money(row.cogs + item.cogs_total)
    row.margin = money(row.net_revenue - row.cogs)
    row.provisional = row.provisional || item.is_provisional_cost
    rows.set(item.variant_id, row)
  }

  const returns = await targetDb.sales_returns.where('status').equals('posted').toArray()
  const returnItems = await targetDb.sales_return_items.toArray()
  const postedReturnIds = new Set(returns.filter((r) => inRange(r.created_at, range)).map((r) => r.id))
  for (const ri of returnItems) {
    if (!postedReturnIds.has(ri.sales_return_id)) continue
    const row = rows.get(ri.variant_id)
    if (row) row.returns = money(row.returns + ri.refund_amount)
  }

  return Array.from(rows.values()).sort((a, b) => b.net_revenue - a.net_revenue)
}

export interface StockReportRow {
  variant_id: string
  sku: string
  product_name: string
  size: string | null
  holder_name: string
  sellable: number
  damaged: number
  in_transit: number
  base_unit: string
  unit_cost: number | null
  value: number | null
  provisional: boolean
}

export async function stockReport(targetDb: SraCarpetsDatabase = db): Promise<StockReportRow[]> {
  const balances = await targetDb.stock_balances.toArray()
  const variants = new Map((await targetDb.product_variants.toArray()).map((v) => [v.id, v]))
  const products = new Map((await targetDb.products.toArray()).map((p) => [p.id, p]))
  const locations = await targetDb.locations.toArray()
  const pools = await targetDb.stock_pools.toArray()
  const holderNames = new Map<string, string>()
  for (const l of locations) holderNames.set(`loc:${l.id}`, l.name)
  for (const p of pools) holderNames.set(`pool:${p.id}`, `Pool: ${p.name}`)
  const lots = await targetDb.stock_lots.toArray()

  const rows: StockReportRow[] = []
  for (const b of balances) {
    if (b.sellable_qty === 0 && b.damaged_qty === 0 && b.in_transit_qty === 0) continue
    const v = variants.get(b.variant_id)
    if (!v) continue
    const prod = products.get(v.product_id)
    const holderLots = lots.filter((l) => l.variant_id === b.variant_id && l.holder_key === b.holder_key && l.remaining_qty > 0)
    let qty = 0
    let value = 0
    let provisional = false
    for (const l of holderLots) {
      const c = l.landed_unit_cost ?? l.unit_cost
      if (c === null || c === undefined) {
        provisional = true
        continue
      }
      qty += l.remaining_qty
      value += l.remaining_qty * c
    }
    const avgCost = qty > 0 ? money(value / qty) : null
    rows.push({
      variant_id: b.variant_id,
      sku: v.variant_sku,
      product_name: prod?.name ?? 'Product',
      size: v.size_display ?? null,
      holder_name: holderNames.get(b.holder_key) ?? b.holder_key,
      sellable: b.sellable_qty,
      damaged: b.damaged_qty,
      in_transit: b.in_transit_qty,
      base_unit: v.base_unit,
      unit_cost: avgCost,
      value: avgCost === null ? null : money(avgCost * b.sellable_qty),
      provisional,
    })
  }
  return rows.sort((a, b) => (a.product_name + a.sku < b.product_name + b.sku ? -1 : 1))
}

export interface CustomerReportRow {
  customer_id: string
  name: string
  phone: string | null
  lifetime_purchases: number
  last_purchase: string | null
  outstanding: number
  advance: number
  is_walk_in: boolean
  incomplete: boolean
}

export async function customerReport(targetDb: SraCarpetsDatabase = db): Promise<CustomerReportRow[]> {
  const customers = await targetDb.customers.toArray()
  const sales = await targetDb.sales.where('status').equals('posted').toArray()
  const payments = await targetDb.payments.toArray()
  return customers
    .map((c) => {
      const mySales = sales.filter((s) => s.customer_id === c.id)
      let outstanding = 0
      let lifetime = 0
      let last: string | null = null
      for (const s of mySales) {
        lifetime = money(lifetime + s.grand_total)
        outstanding = money(outstanding + s.balance_due)
        if (!last || s.sale_date > last) last = s.sale_date
      }
      let advance = 0
      for (const p of payments) {
        if (p.customer_id === c.id && p.party_type === 'customer' && !p.is_reversal) {
          advance = money(advance + p.unallocated_amount)
        }
      }
      return {
        customer_id: c.id,
        name: c.name,
        phone: c.phone ?? null,
        lifetime_purchases: lifetime,
        last_purchase: last ?? null,
        outstanding,
        advance,
        is_walk_in: c.is_walk_in,
        incomplete: c.is_profile_incomplete,
      }
    })
    .sort((a, b) => b.outstanding - a.outstanding)
}

export interface SupplierReportRow {
  supplier_id: string
  name: string
  purchase_total: number
  paid_total: number
  payable: number
  last_purchase: string | null
  unknowns: boolean
}

export async function supplierReport(targetDb: SraCarpetsDatabase = db): Promise<SupplierReportRow[]> {
  const suppliers = await targetDb.suppliers.toArray()
  const purchases = await targetDb.purchases.toArray()
  return suppliers
    .map((s) => {
      const mine = purchases.filter((p) => p.supplier_id === s.id && p.status !== 'draft')
      let total = 0
      let payable = 0
      let paid = 0
      let last: string | null = null
      for (const p of mine) {
        total = money(total + p.grand_total)
        payable = money(payable + p.balance_payable)
        paid = money(paid + p.amount_paid)
        if (!last || p.purchase_date > last) last = p.purchase_date
      }
      return {
        supplier_id: s.id,
        name: s.name,
        purchase_total: total,
        paid_total: paid,
        payable,
        last_purchase: last ?? null,
        unknowns: s.is_unknown_placeholder,
      }
    })
    .sort((a, b) => b.purchase_total - a.purchase_total)
}

export interface LocationReportRow {
  location_id: string
  name: string
  code: string
  location_type: string
  sales_total: number
  collections: number
  expenses: number
  cash_difference: number
  sale_count: number
  /** what the goods this place sold cost it */
  cogs: number
  /** sales − cost: the profit this place actually made */
  profit: number
  /** profit the shop made on the goods it charged this counter (counters only) */
  shop_margin_on_this_counter: number
  /** counter only: what it still owes the shop for goods it took */
  owes_shop: number
}

export async function locationReport(range: Range, targetDb: SraCarpetsDatabase = db): Promise<LocationReportRow[]> {
  const locations = await targetDb.locations.toArray()
  const sales = await targetDb.sales.where('status').equals('posted').toArray()
  const payments = await targetDb.payments.toArray()
  const expenses = await targetDb.expenses.toArray()
  const sessions = await targetDb.cash_sessions.toArray()
  return Promise.all(locations.map(async (l) => {
    const mine = sales.filter((s) => s.location_id === l.id && inRange(s.sale_date, range))
    const total = money(mine.reduce((s, x) => s + x.grand_total, 0))
    const cogs = money(mine.reduce((s, x) => s + (x.total_cogs ?? 0), 0))
    const collections = money(
      payments
        .filter((p) => p.location_id === l.id && p.direction === 'inbound' && !p.is_reversal && inRange(p.payment_date, range))
        .reduce((s, x) => s + x.amount, 0)
    )
    const exp = money(
      expenses.filter((e) => e.location_id === l.id && inRange(e.expense_date, range)).reduce((s, x) => s + x.amount, 0)
    )
    const diff = money(
      sessions
        .filter((s) => s.location_id === l.id && s.status === 'closed' && s.cash_difference !== null)
        .reduce((s, x) => s + (x.cash_difference ?? 0), 0)
    )
    // goods this place was charged for, and what it still owes on them —
    // read from the counter's own account so a return can never be forgotten
    let owesShop = 0
    let shopMargin = 0
    if (l.location_type === 'counter') {
      const acc = await counterAccount(l.id, targetDb)
      owesShop = acc.owed
      shopMargin = acc.shop_margin
    }

    // a counter settled by daily amounts has no bills — its sales only exist in
    // the journal entry that day wrote, so read them from there
    let daySales = 0
    let dayCogs = 0
    let dayCount = 0
    const dayEntries = (await targetDb.journal_entries.toArray()).filter(
      (e) => e.reference_type === 'counter_day' && e.location_id === l.id && inRange(e.entry_date, range)
    )
    for (const entry of dayEntries) {
      dayCount++
      const lines = await targetDb.journal_lines.where('journal_entry_id').equals(entry.id).toArray()
      for (const line of lines) {
        if (line.account_id === SYSTEM_IDS.ACC_REVENUE) daySales = money(daySales + (line.credit - line.debit))
        if (line.account_id === SYSTEM_IDS.ACC_COGS) dayCogs = money(dayCogs + (line.debit - line.credit))
      }
    }
    return {
      location_id: l.id,
      name: l.name,
      code: l.code,
      location_type: l.location_type,
      sales_total: money(total + daySales),
      collections,
      expenses: exp,
      cash_difference: diff,
      sale_count: mine.length + dayCount,
      cogs: money(cogs + dayCogs),
      profit: money(total + daySales - (mine.reduce((s, x) => s + x.tax_total, 0)) - cogs - dayCogs - exp),
      shop_margin_on_this_counter: shopMargin,
      owes_shop: owesShop,
    }
  }))
}

export interface CashFlowSummary {
  cash_in: number
  cash_out: number
  upi_in: number
  upi_out: number
  bank_in: number
  bank_out: number
  net_cash_flow: number
}

export async function cashFlow(range: Range, targetDb: SraCarpetsDatabase = db): Promise<CashFlowSummary> {
  const payments = (await targetDb.payments.toArray()).filter((p) => !p.is_reversal && inRange(p.payment_date, range))
  const expenses = (await targetDb.expenses.toArray()).filter((e) => inRange(e.expense_date, range))
  let cashIn = 0, cashOut = 0, upiIn = 0, upiOut = 0, bankIn = 0, bankOut = 0
  for (const p of payments) {
    if (p.direction === 'inbound') {
      if (p.payment_method === 'cash') cashIn = money(cashIn + p.amount)
      else if (p.payment_method === 'upi') upiIn = money(upiIn + p.amount)
      else bankIn = money(bankIn + p.amount)
    } else {
      if (p.payment_method === 'cash') cashOut = money(cashOut + p.amount)
      else if (p.payment_method === 'upi') upiOut = money(upiOut + p.amount)
      else bankOut = money(bankOut + p.amount)
    }
  }
  for (const e of expenses) {
    if (e.payment_method === 'cash') cashOut = money(cashOut + e.amount)
    else if (e.payment_method === 'upi') upiOut = money(upiOut + e.amount)
    else bankOut = money(bankOut + e.amount)
  }
  return {
    cash_in: cashIn,
    cash_out: cashOut,
    upi_in: upiIn,
    upi_out: upiOut,
    bank_in: bankIn,
    bank_out: bankOut,
    net_cash_flow: money(cashIn + upiIn + bankIn - cashOut - upiOut - bankOut),
  }
}

export async function staffPerformance(range: Range, targetDb: SraCarpetsDatabase = db) {
  const staff = await targetDb.staff_members.toArray()
  const sales = await targetDb.sales.where('status').equals('posted').toArray()
  const sessions = await targetDb.cash_sessions.toArray()
  return staff.map((s) => {
    const mine = sales.filter((x) => x.created_by === s.id && inRange(x.sale_date, range))
    const mySessions = sessions.filter((x) => x.staff_id === s.id)
    return {
      staff_id: s.id,
      name: s.full_name,
      role: s.role,
      is_active: s.is_active,
      sale_count: mine.length,
      sales_total: money(mine.reduce((sum, x) => sum + x.grand_total, 0)),
      discounts: money(mine.reduce((sum, x) => sum + x.discount_total, 0)),
      cash_difference: money(
        mySessions.filter((x) => x.status === 'closed').reduce((sum, x) => sum + (x.cash_difference ?? 0), 0)
      ),
    }
  })
}

export interface AgingRow {
  variant_id: string
  sku: string
  product_name: string
  qty: number
  days_old: number
  estimated_value: number | null
}

/** Slow / dead stock: on-hand lots older than 60 days with quantity remaining. */
export async function slowMovingStock(targetDb: SraCarpetsDatabase = db): Promise<AgingRow[]> {
  const lots = await targetDb.stock_lots.toArray()
  const variants = new Map((await targetDb.product_variants.toArray()).map((v) => [v.id, v]))
  const products = new Map((await targetDb.products.toArray()).map((p) => [p.id, p]))
  const nowMs = Date.now()
  const rows: AgingRow[] = []
  for (const lot of lots) {
    if (lot.remaining_qty <= 0.0005) continue
    const ageDays = Math.floor((nowMs - new Date(lot.received_at).getTime()) / 86_400_000)
    if (ageDays < 60) continue
    const v = variants.get(lot.variant_id)
    if (!v) continue
    const c = lot.landed_unit_cost ?? lot.unit_cost
    rows.push({
      variant_id: lot.variant_id,
      sku: v.variant_sku,
      product_name: products.get(v.product_id)?.name ?? 'Product',
      qty: lot.remaining_qty,
      days_old: ageDays,
      estimated_value: c === null || c === undefined ? null : money(c * lot.remaining_qty),
    })
  }
  return rows.sort((a, b) => b.days_old - a.days_old)
}

/** Overdue: posted bills older than `days` with an outstanding balance. */
export async function overdueReceivables(days: number, targetDb: SraCarpetsDatabase = db) {
  const sales = await targetDb.sales.where('status').equals('posted').toArray()
  const cutoff = new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10)
  return sales
    .filter((s) => s.balance_due > 0.004 && s.sale_date <= cutoff)
    .map((s) => ({
      sale_id: s.id,
      invoice: s.invoice_number ?? s.local_receipt_ref,
      customer: s.customer_name_snapshot,
      balance: s.balance_due,
      sale_date: s.sale_date,
      days_outstanding: Math.floor((Date.now() - new Date(s.sale_date).getTime()) / 86_400_000),
    }))
    .sort((a, b) => b.days_outstanding - a.days_outstanding)
}
