import { useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useLiveQuery } from 'dexie-react-hooks'
import { TrendingUp, ArrowLeft, ReceiptText, Store, AlertTriangle } from 'lucide-react'
import { db } from '../db/dexie'
import { profitRegister } from '../services/profitRegister'
import { todayRange, monthRange } from '../services/reports'
import type { Range } from '../services/reports'

/**
 * Profit, bill by bill — stored, not recalculated from memory.
 *
 * Every posted bill is one line: what was sold, what it cost, what was kept.
 * Counter days sit beneath with their percentage. A bill whose cost was a
 * guess is flagged rather than quietly counted as final.
 */

function rupee(n: number): string {
  return `₹${Math.round(n).toLocaleString('en-IN')}`
}

type Window = 'today' | 'month' | 'all'

export function Profit() {
  const navigate = useNavigate()
  const [win, setWin] = useState<Window>('today')

  const range: Range = useMemo(() => {
    if (win === 'today') return todayRange()
    if (win === 'month') return monthRange()
    return { from: '2000-01-01', to: '2999-12-31' }
  }, [win])

  const data = useLiveQuery(() => profitRegister(range, db), [range.from, range.to], null)

  return (
    <div className="max-w-[900px] mx-auto space-y-3 pb-10">
      <div className="flex items-center gap-2">
        <button
          onClick={() => navigate('/')}
          className="w-10 h-10 rounded-xl bg-panel border border-line flex items-center justify-center text-muted active:scale-95 shrink-0"
          aria-label="Back"
        >
          <ArrowLeft size={18} />
        </button>
        <div className="min-w-0">
          <div className="text-[17px] font-bold text-ink leading-tight flex items-center gap-1.5">
            <TrendingUp size={16} className="text-accent" /> Profit
          </div>
          <div className="text-[11px] text-muted">Every bill and every counter day, what each one made.</div>
        </div>
      </div>

      <div className="flex gap-1.5">
        {(['today', 'month', 'all'] as const).map((w) => (
          <button
            key={w}
            onClick={() => setWin(w)}
            className={
              'flex-1 rounded-lg py-2 text-[12.5px] font-semibold border ' +
              (win === w ? 'bg-accent text-[#14243a] border-accent' : 'bg-panel border-line text-muted')
            }
          >
            {w === 'today' ? 'Today' : w === 'month' ? 'This month' : 'All'}
          </button>
        ))}
      </div>

      {data ? (
        <>
          {/* ---- the headline numbers ---- */}
          <div className="grid grid-cols-2 gap-2">
            <div className="card p-3.5">
              <div className="text-[10.5px] text-muted leading-none">Bills · sales</div>
              <div className="mono text-[16px] font-bold text-ink mt-1">{rupee(data.totals.sale_sales)}</div>
              <div className="text-[10.5px] text-muted mt-0.5">{data.sales.length} bills</div>
            </div>
            <div className="card p-3.5 border-accent/40">
              <div className="text-[10.5px] text-muted leading-none">Bills · profit</div>
              <div className="mono text-[16px] font-bold text-accent mt-1">{rupee(data.totals.sale_profit)}</div>
              <div className="text-[10.5px] text-muted mt-0.5">after returns</div>
            </div>
            <div className="card p-3.5">
              <div className="text-[10.5px] text-muted leading-none">Counter · money in</div>
              <div className="mono text-[16px] font-bold text-ink mt-1">{rupee(data.totals.counter_sales)}</div>
              <div className="text-[10.5px] text-muted mt-0.5">{data.counter_days.length} days</div>
            </div>
            <div className="card p-3.5">
              <div className="text-[10.5px] text-muted leading-none">Counter · profit</div>
              <div className="mono text-[16px] font-bold text-accent mt-1">{rupee(data.totals.counter_profit)}</div>
              <div className="text-[10.5px] text-muted mt-0.5">at the counter's %</div>
            </div>
          </div>

          <div className="card p-3.5 flex items-center justify-between border-accent">
            <div>
              <div className="text-[10.5px] text-muted leading-none">Total profit — bills + counters</div>
              <div className="text-[10.5px] text-muted mt-1">what the shop actually kept</div>
            </div>
            <div className="text-right">
              <div className="mono text-[22px] font-bold text-accent">{rupee(data.totals.profit)}</div>
            </div>
          </div>

          {data.totals.provisional_count > 0 ? (
            <div className="card p-3 border-warning/40 flex items-start gap-2">
              <AlertTriangle size={15} className="text-warning mt-0.5 shrink-0" />
              <div className="text-[11.5px] text-muted">
                {data.totals.provisional_count} bill{data.totals.provisional_count > 1 ? 's' : ''} carry a guessed
                cost. Their profit is real once the cost is entered in Purchases.
              </div>
            </div>
          ) : null}

          {/* ---- each bill ---- */}
          <div className="card p-0 overflow-hidden">
            <div className="px-3.5 py-2.5 border-b border-line flex items-center gap-1.5">
              <ReceiptText size={14} className="text-accent" />
              <span className="text-[12.5px] font-bold text-ink">Bills</span>
            </div>
            {data.sales.length === 0 ? (
              <div className="px-3.5 py-6 text-center text-[12px] text-muted">No bills in this period.</div>
            ) : (
              <div>
                {data.sales.map((r) => (
                  <button
                    key={r.sale_id}
                    onClick={() => navigate(`/sales/${r.sale_id}`)}
                    className="w-full text-left px-3.5 py-2.5 border-b border-line last:border-0 active:bg-panel"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="min-w-0">
                        <div className="text-[12.5px] font-semibold text-ink truncate">
                          {r.bill_no}
                          {r.provisional ? <span className="text-warning text-[10px]"> · cost provisional</span> : null}
                        </div>
                        <div className="text-[10.5px] text-muted truncate">
                          {r.day} · {r.customer} · {r.place} · {r.item_count} item{r.item_count > 1 ? 's' : ''}
                        </div>
                      </div>
                      <div className="text-right shrink-0">
                        <div className="mono text-[12.5px] font-bold text-accent">+{rupee(r.profit)}</div>
                        <div className="text-[10px] text-muted mono">
                          {rupee(r.net_sales)} − {rupee(r.cogs)}
                          {r.returned > 0 ? ` · return ${rupee(r.returned)}` : ''}
                        </div>
                      </div>
                    </div>
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* ---- counter days ---- */}
          {data.counter_days.length > 0 ? (
            <div className="card p-0 overflow-hidden">
              <div className="px-3.5 py-2.5 border-b border-line flex items-center gap-1.5">
                <Store size={14} className="text-accent" />
                <span className="text-[12.5px] font-bold text-ink">Counter days</span>
              </div>
              {data.counter_days.map((d) => (
                <button
                  key={d.id}
                  onClick={() => navigate('/counter')}
                  className="w-full text-left px-3.5 py-2.5 border-b border-line last:border-0 active:bg-panel"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div>
                      <div className="text-[12.5px] font-semibold text-ink">{d.place}</div>
                      <div className="text-[10.5px] text-muted">{d.day} · {Math.round(d.pct * 100)}%</div>
                    </div>
                    <div className="text-right">
                      <div className="mono text-[12.5px] font-bold text-accent">+{rupee(d.profit)}</div>
                      <div className="text-[10px] text-muted mono">received {rupee(d.received)}</div>
                    </div>
                  </div>
                </button>
              ))}
            </div>
          ) : null}

          <p className="text-[10.5px] text-muted px-1">
            Each row is stored on the bill itself — cost, returns and profit are kept, so this list is a record,
            not a fresh guess. Tap any bill to see its lines.
          </p>
        </>
      ) : (
        <div className="card p-6 text-center text-[12px] text-muted">Working out the numbers…</div>
      )}
    </div>
  )
}
