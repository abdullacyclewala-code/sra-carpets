import { useMemo, useState } from 'react'
import { useLiveQuery } from 'dexie-react-hooks'
import { Store, IndianRupee, Check, ArrowLeft } from 'lucide-react'
import { db, SYSTEM_IDS } from '../db/dexie'
import { useAppStore } from '../store/appStore'
import {
  recordCounterDay,
  counterStock,
  counterMarkup,
  counterProfitRule,
  profitByPercent,
  type CounterDayResult,
  type CounterProfitRule,
} from '../services/counterDay'
import { allCounterAccounts, type CounterAccount } from '../services/counterAccount'
import { formatNum } from '../lib/sizeAndUnits'
import { todayISODate } from '../lib/ids'
import type { Location } from '../types/domain'

/**
 * Counter day — amounts only.
 *
 * The employee knows two things: what he sold today, and what he is keeping as
 * his own profit. Everything else — what he owes the shop, how much stock left
 * the shelf at both prices, and the shop's own margin — is arithmetic.
 *
 * No product names. No quantities. Nothing to remember from two weeks ago.
 */

function rupee(n: number): string {
  return `₹${Math.round(n).toLocaleString('en-IN')}`
}

export function CounterDay() {
  const staff = useAppStore((s) => s.currentStaff)
  const counters = useLiveQuery(
    () => db.locations.filter((l) => l.location_type === 'counter' && l.is_active).toArray(),
    [],
    [] as Location[]
  )
  const accounts = useLiveQuery(() => allCounterAccounts(), [], [] as CounterAccount[])
  const expenseCats = useLiveQuery(
    () => db.expense_categories.filter((c) => c.is_active).toArray(),
    [],
    []
  )

  const [active, setActive] = useState<Location | null>(null)
  /** which day's figures these are - today unless the shop is catching up */
  const [saleDate, setSaleDate] = useState(todayISODate())
  const [sold, setSold] = useState('')
  const [hisProfit, setHisProfit] = useState('')
  const [markupPct, setMarkupPct] = useState('20')
  const [rule, setRule] = useState<CounterProfitRule | null>(null)
  /** the employee may override the shop rule for today only */
  const [mode, setMode] = useState<'manual' | 'percent'>('manual')
  const [percentInput, setPercentInput] = useState('40')
  const [cashPaid, setCashPaid] = useState('')
  const [upiPaid, setUpiPaid] = useState('')
  const [expenseLines, setExpenseLines] = useState<Array<{ category_id: string; amount: string }>>([])
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [done, setDone] = useState<CounterDayResult | null>(null)

  const holding = useLiveQuery(
    () => (active ? counterStock(active.id) : Promise.resolve(null)),
    [active?.id],
    null
  )

  const soldN = Number(sold) || 0
  const percentN = Math.min(Math.max(Number(percentInput) || 0, 0), 100)
  // in percent mode the app works out what he keeps; in manual mode he says it
  const profitN = mode === 'percent' ? profitByPercent(soldN, percentN / 100) : Number(hisProfit) || 0
  const payment = useMemo(() => Math.max(0, soldN - profitN), [soldN, profitN])
  const cashN = Number(cashPaid) || 0
  const upiN = Number(upiPaid) || 0
  const received = cashN + upiN
  const stillOwed = Math.max(0, payment - received)
  const markup = (Number(markupPct) || 0) / 100
  const actualUsed = markup > 0 ? payment / (1 + markup) : payment
  const shopProfit = payment - actualUsed

  const expenseTotal = expenseLines.reduce((n, l) => n + (Number(l.amount) || 0), 0)

  async function start(counter: Location) {
    setActive(counter)
    setDone(null)
    setErr(null)
    setSold('')
    setHisProfit('')
    setCashPaid('')
    setUpiPaid('')
    setExpenseLines([])
    const m = await counterMarkup(counter.id)
    setMarkupPct(String(Math.round(m * 100)))

    // whichever rule applies to this employee, in force now
    const r = await counterProfitRule(counter.id)
    setRule(r)
    setMode(r.mode)
    setPercentInput(String(Math.round((r.percent || 0.4) * 100)))
  }

  async function submit() {
    if (!active || !staff) return
    setBusy(true)
    setErr(null)
    try {
      const result = await recordCounterDay(
        {
          location_id: active.id,
          sold_amount: soldN,
          employee_profit: profitN,
          markup_pct: markup,
          cash_paid: cashN,
          upi_paid: upiN,
          // the screen owns the day; the service already knows how to stamp it
          sale_date: saleDate,
          expense_lines: expenseLines
            .filter((l) => l.category_id && Number(l.amount) > 0)
            .map((l) => ({ category_id: l.category_id, amount: Number(l.amount) })),
        },
        staff
      )
      setDone(result)
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not record the day.')
    } finally {
      setBusy(false)
    }
  }

  // ---------- the receipt for a day already written ----------
  if (active && done) {
    return (
      <div className="max-w-[720px] mx-auto space-y-3">
        <button className="btn btn-secondary !min-h-0 !py-2 !px-3 text-[13px]" onClick={() => { setDone(null); setActive(null) }}>
          <ArrowLeft size={15} /> Back to counters
        </button>
        <div className="card p-4">
          <div className="flex items-center gap-2 text-success text-[13.5px] font-semibold">
            <Check size={16} /> {done.settlement_number} recorded
          </div>
          <div className="text-[12px] text-muted mt-0.5">{active.name}</div>

          <div className="mt-4 space-y-1.5 text-[13px]">
            <Row label="Sold at the counter" value={rupee(done.sold_amount)} />
            <Row label="His profit (his own)" value={rupee(done.employee_profit)} muted />
            <Row label="Pays the shop" value={rupee(done.payment)} bold />
            {done.expenses > 0 ? <Row label="Expenses paid" value={`− ${rupee(done.expenses)}`} muted /> : null}
            <Row label="Handed over today" value={rupee(done.received_today)} />
            {done.still_owed > 0.004 ? <Row label="Still owed" value={rupee(done.still_owed)} warn /> : null}
          </div>

          <div className="mt-4 pt-3 border-t border-line space-y-1.5 text-[13px]">
            <Row label="Counter inventory used" value={rupee(done.counter_inventory_used)} />
            <Row label="Actual inventory used" value={rupee(done.actual_inventory_used)} muted />
            <Row label="Shop's profit" value={rupee(done.shop_profit)} good />
          </div>

          <div className="mt-4 pt-3 border-t border-line grid grid-cols-2 gap-2 text-[12px]">
            <div className="rounded-xl bg-black/20 px-3 py-2">
              <div className="text-[10px] text-muted">Left on the shelf (loaded)</div>
              <div className="mono font-semibold text-ink">{rupee(done.counter_inventory_left)}</div>
            </div>
            <div className="rounded-xl bg-black/20 px-3 py-2">
              <div className="text-[10px] text-muted">Left on the shelf (true cost)</div>
              <div className="mono font-semibold text-ink">{rupee(done.actual_inventory_left)}</div>
            </div>
          </div>

          {done.departments.length ? (
            <div className="mt-3 text-[11.5px] text-muted">
              Came off the shelf: {formatNum(done.estimated_pieces)} pieces across{' '}
              {done.departments.length} product{done.departments.length === 1 ? '' : 's'}
              {done.departments.slice(0, 4).map((d) => ` · ${d.name} ${formatNum(d.qty)}`).join('')}
            </div>
          ) : null}
        </div>
      </div>
    )
  }

  // ---------- the daily entry ----------
  if (active) {
    return (
      <div className="max-w-[720px] mx-auto space-y-3">
        <button className="btn btn-secondary !min-h-0 !py-2 !px-3 text-[13px]" onClick={() => setActive(null)}>
          <ArrowLeft size={15} /> Back to counters
        </button>

        <div className="card p-4">
          <div className="text-[15px] font-bold text-ink">{active.name} — today</div>
          <div className="text-[12px] text-muted mt-0.5">
            {mode === 'percent'
              ? 'He gives the sale. The app takes his share and pays the rest to the shop.'
              : 'Two numbers. No product names, no quantities.'}
          </div>

          <div className="mt-4 space-y-3">
            <div>
              <label className="label">Which day are these figures for?</label>
              <input
                className="field !w-[150px] text-[15px] font-semibold"
                type="date"
                value={saleDate}
                max={todayISODate()}
                onChange={(e) => setSaleDate(e.target.value || todayISODate())}
              />
              {saleDate !== todayISODate() ? (
                <div className="text-[10.5px] text-warning mt-1">
                  Catching up: this will be recorded as {saleDate}, not today.
                </div>
              ) : null}
            </div>
            <div>
              <label className="label">How much did the counter sell today?</label>
              <input
                className="field text-[22px] font-bold text-center"
                inputMode="decimal"
                placeholder="0"
                value={sold}
                onChange={(e) => setSold(e.target.value.replace(/[^\d.]/g, ''))}
              />
            </div>
            <div className="rounded-xl border border-line p-2">
              <div className="text-[11px] text-muted mb-1.5">How is his profit worked out?</div>
              <div className="grid grid-cols-2 gap-1.5">
                <button
                  type="button"
                  onClick={() => setMode('manual')}
                  className={
                    'rounded-lg px-2 py-2 text-[12px] font-semibold border ' +
                    (mode === 'manual'
                      ? 'bg-accent text-[#14243a] border-accent'
                      : 'bg-panel border-line text-muted')
                  }
                >
                  He writes it
                </button>
                <button
                  type="button"
                  onClick={() => setMode('percent')}
                  className={
                    'rounded-lg px-2 py-2 text-[12px] font-semibold border ' +
                    (mode === 'percent'
                      ? 'bg-accent text-[#14243a] border-accent'
                      : 'bg-panel border-line text-muted')
                  }
                >
                  Share of the sale
                </button>
              </div>
              {rule?.source === 'employee' && rule.mode !== mode ? (
                <div className="text-[10.5px] text-warning mt-1.5">
                  {rule.employeeName ?? 'This employee'} is set to &quot;
                  {rule.mode === 'percent' ? 'share of the sale' : 'he writes it'}&quot;. You are changing it for today only.
                </div>
              ) : null}
            </div>

            {mode === 'percent' ? (
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="label">His share %</label>
                  <input
                    className="field text-[18px] font-semibold text-center"
                    inputMode="decimal"
                    placeholder="40"
                    value={percentInput}
                    onChange={(e) => setPercentInput(e.target.value.replace(/[^\d.]/g, ''))}
                  />
                </div>
                <div>
                  <label className="label">So his profit is</label>
                  <div className="field text-[18px] font-bold text-center text-accent" aria-live="polite">
                    {rupee(profitN)}
                  </div>
                </div>
              </div>
            ) : (
              <div>
                <label className="label">His profit — what he keeps</label>
                <input
                  className="field text-[18px] font-semibold text-center"
                  inputMode="decimal"
                  placeholder="0"
                  value={hisProfit}
                  onChange={(e) => setHisProfit(e.target.value.replace(/[^\d.]/g, ''))}
                />
              </div>
            )}
          </div>

          <div className="mt-4 rounded-xl bg-black/20 px-3 py-2.5">
            <div className="flex items-center justify-between">
              <span className="text-[12px] text-muted">Pays the shop</span>
              <span className="text-[18px] font-bold mono text-ink">{rupee(payment)}</span>
            </div>
            <div className="flex items-center justify-between mt-1">
              <span className="text-[11px] text-muted">Shop&apos;s profit ({markupPct}% markup)</span>
              <span className="text-[12px] mono text-success">{rupee(shopProfit)}</span>
            </div>
            {holding ? (
              <div className="flex items-center justify-between mt-1">
                <span className="text-[11px] text-muted">On the shelf now</span>
                <span className="text-[11px] mono text-muted">
                  {rupee(holding.loaded)} at counter price · {rupee(holding.actual)} true cost
                </span>
              </div>
            ) : null}
          </div>

          <div className="mt-4">
            <label className="label">What did he hand over?</label>
            <div className="grid grid-cols-2 gap-2">
              <input className="field text-[16px] font-semibold text-center" inputMode="decimal" placeholder="Cash" value={cashPaid} onChange={(e) => setCashPaid(e.target.value.replace(/[^\d.]/g, ''))} />
              <input className="field text-[16px] font-semibold text-center" inputMode="decimal" placeholder="GPay" value={upiPaid} onChange={(e) => setUpiPaid(e.target.value.replace(/[^\d.]/g, ''))} />
            </div>
            {stillOwed > 0.004 ? (
              <div className="text-[11.5px] text-warning mt-1.5">{rupee(stillOwed)} stays on his account.</div>
            ) : null}
          </div>

          <details className="mt-3">
            <summary className="text-[12px] text-accent cursor-pointer">Salary / expenses paid from the counter</summary>
            <div className="mt-2 space-y-2">
              {expenseLines.map((line, i) => (
                <div key={i} className="flex gap-2">
                  <select
                    className="field !min-h-0 !py-2 text-[12.5px] flex-1"
                    value={line.category_id}
                    onChange={(e) => setExpenseLines((prev) => prev.map((l, j) => (j === i ? { ...l, category_id: e.target.value } : l)))}
                  >
                    <option value="">Choose category</option>
                    {(expenseCats ?? []).map((c) => (
                      <option key={c.id} value={c.id}>{c.name}</option>
                    ))}
                  </select>
                  <input
                    className="field !min-h-0 !py-2 text-[13px] w-[110px] text-center"
                    inputMode="decimal"
                    placeholder="₹"
                    value={line.amount}
                    onChange={(e) => setExpenseLines((prev) => prev.map((l, j) => (j === i ? { ...l, amount: e.target.value.replace(/[^\d.]/g, '') } : l)))}
                  />
                </div>
              ))}
              <button
                className="btn btn-secondary !min-h-0 !py-2 text-[12.5px]"
                onClick={() => setExpenseLines((prev) => [...prev, { category_id: '', amount: '' }])}
              >
                Add expense
              </button>
              {expenseTotal > 0 ? (
                <div className="text-[11.5px] text-muted">
                  Expenses {rupee(expenseTotal)} · his keep after expenses {rupee(Math.max(0, profitN - expenseTotal))}
                </div>
              ) : null}
            </div>
          </details>

          <div className="mt-4">
            <label className="label">Markup the shop adds on true cost (%)</label>
            <input
              className="field !min-h-0 !py-2 w-[110px] text-center text-[14px]"
              inputMode="decimal"
              value={markupPct}
              onChange={(e) => setMarkupPct(e.target.value.replace(/[^\d.]/g, ''))}
            />
            <div className="text-[11px] text-muted mt-1">
              ₹1,000 goods charged at ₹{(1000 * (1 + markup)).toFixed(0)}. Used to split the sale into
              true cost and the shop&apos;s margin.
            </div>
          </div>

          {err ? <div className="mt-3 rounded-xl bg-danger/15 text-danger text-[12.5px] px-3 py-2">{err}</div> : null}

          <button className="btn btn-primary w-full mt-4" disabled={busy || !(soldN > 0)} onClick={submit}>
            <IndianRupee size={16} /> {busy ? 'Recording…' : 'Record the day'}
          </button>
        </div>
      </div>
    )
  }

  // ---------- pick a counter ----------
  return (
    <div className="max-w-[720px] mx-auto space-y-3">
      <div className="flex items-start justify-between">
        <div>
          <h1 className="text-[22px] font-bold text-ink leading-tight tracking-tight">Counter day</h1>
          <div className="text-[12px] text-muted">
            What he sold and what he keeps — the app works out the rest.
          </div>
        </div>
      </div>

      {(counters ?? []).length === 0 ? (
        <div className="card p-8 text-center text-[12.5px] text-muted">
          No counters yet. Open one under Locations first.
        </div>
      ) : null}

      {(counters ?? []).map((c) => {
        const acc = (accounts ?? []).find((a) => a.location_id === c.id)
        return (
          <button key={c.id} className="card p-3.5 w-full text-left" onClick={() => start(c)}>
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-xl bg-accent/15 flex items-center justify-center shrink-0">
                <Store size={18} className="text-accent" />
              </div>
              <div className="min-w-0 flex-1">
                <div className="text-[14px] font-semibold text-ink truncate">{c.name}</div>
                <div className="text-[11.5px] text-muted">
                  {acc && acc.owed > 0.004 ? `Owes ${rupee(acc.owed)}` : 'Nothing owed'}
                </div>
              </div>
              <IndianRupee size={16} className="text-muted shrink-0" />
            </div>
          </button>
        )
      })}

      <div className="text-[11.5px] text-muted leading-relaxed px-1">
        The shop&apos;s own goods are tracked separately at Location stock. This screen only deals in
        money: what he sold, what he keeps, what he hands over.
      </div>
    </div>
  )
}

function Row({ label, value, muted, bold, warn, good }: { label: string; value: string; muted?: boolean; bold?: boolean; warn?: boolean; good?: boolean }) {
  return (
    <div className="flex items-center justify-between">
      <span className={muted ? 'text-muted' : 'text-ink'}>{label}</span>
      <span
        className={
          'mono ' +
          (warn ? 'text-warning font-semibold' : good ? 'text-success font-semibold' : bold ? 'font-bold text-ink' : muted ? 'text-muted' : 'text-ink')
        }
      >
        {value}
      </span>
    </div>
  )
}

void SYSTEM_IDS
