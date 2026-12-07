import { useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useLiveQuery } from 'dexie-react-hooks'
import { db } from '../db/dexie'
import { useAppStore } from '../store/appStore'
import { PageHeader, Card, Money, ErrorNote } from '../components/ui'
import { openingBalanceStatus, postOpeningBalances } from '../services/opening'

/**
 * Where a shop that is already trading tells the app what it holds today.
 * Everything entered here is dated before the first bill and posted as one
 * balanced opening entry, so cash, GPay and stock start from the truth.
 */
export function OpeningBalances() {
  const navigate = useNavigate()
  const staff = useAppStore((s) => s.currentStaff)!
  const location = useAppStore((s) => s.currentLocation)
  const toast = useAppStore((s) => s.toast)

  const status = useLiveQuery(() => openingBalanceStatus(db), [], undefined)

  const [cash, setCash] = useState('')
  const [upi, setUpi] = useState('')
  const [bank, setBank] = useState('')
  const [stockValue, setStockValue] = useState('')
  const [receivable, setReceivable] = useState('')
  const [payable, setPayable] = useState('')
  const [notes, setNotes] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState<null | { equity: number; journal: string | null }>(null)

  // optional: list the goods instead of valuing them, so they can be sold
  const variants = useLiveQuery(async () => {
    const [products, rows, prices] = await Promise.all([
      db.products.filter((p) => p.is_active).toArray(),
      db.product_variants.filter((v) => v.is_active).toArray(),
      db.product_prices.toArray(),
    ])
    const byProduct = new Map(products.map((p) => [p.id, p]))
    const cost = new Map<string, number>()
    for (const p of prices) {
      if (p.price_type === 'wholesale' && p.new_price != null) cost.set(p.variant_id, p.new_price)
    }
    return rows.map((v) => ({
      variantId: v.id,
      label: `${byProduct.get(v.product_id)?.name ?? 'Product'}${v.size_display ? ` · ${v.size_display}` : ''}`,
      unit: v.default_sale_unit,
    }))
  }, [], [])

  const [lines, setLines] = useState<Record<string, { qty: string; cost: string }>>({})

  const lineTotal = useMemo(() => {
    let total = 0
    for (const [, row] of Object.entries(lines)) {
      const q = Number(row.qty) || 0
      const c = Number(row.cost) || 0
      total += q * c
    }
    return Math.round(total * 100) / 100
  }, [lines])

  const numbered = (v: string) => v.replace(/[^\d.]/g, '')

  async function submit() {
    if (!location) return
    setBusy(true)
    setError(null)
    try {
      const stockLines = Object.entries(lines)
        .map(([variant_id, row]) => ({
          variant_id,
          qty: Number(row.qty) || 0,
          unit: (variants ?? []).find((v) => v.variantId === variant_id)?.unit ?? ('piece' as const),
          unit_cost: Number(row.cost) || 0,
        }))
        .filter((l) => l.qty > 0)

      const result = await postOpeningBalances(
        {
          location_id: location.id,
          closing_stock_value: Number(stockValue) || 0,
          cash_in_hand: Number(cash) || 0,
          upi_balance: Number(upi) || 0,
          bank_balance: Number(bank) || 0,
          receivable_total: Number(receivable) || 0,
          payable_total: Number(payable) || 0,
          stock_lines: stockLines,
          notes: notes || undefined,
        },
        staff
      )
      setDone({ equity: result.totals.equity, journal: result.journal_number })
      toast('success', 'Opening balances saved. Your books now start from today’s truth.')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save the opening balances.')
    } finally {
      setBusy(false)
    }
  }

  if (status === undefined) return null

  if (status.posted && !done) {
    return (
      <div>
        <PageHeader title="Opening balances" subtitle="Already set — your books start from this point." />
        <Card>
          <div className="text-[13px] text-ink font-semibold mb-1">Your books are already open.</div>
          <div className="text-[12.5px] text-muted">
            Opening capital recorded: <Money value={status.equity} />. Everyday bills, expenses and party
            payments carry on from here.
          </div>
          <div className="text-[12px] text-muted mt-2">
            If a figure was wrong, correct it with an adjustment rather than posting a second opening — a
            second opening would double your cash.
          </div>
        </Card>
      </div>
    )
  }

  if (done) {
    return (
      <div>
        <PageHeader title="Opening balances saved" subtitle="Your shop now starts from real figures." />
        <Card>
          <div className="grid grid-cols-2 gap-3 mb-3">
            <div>
              <div className="text-[10.5px] text-muted">Opening capital</div>
              <div className="text-[18px] font-bold text-success mono">
                <Money value={done.equity} />
              </div>
            </div>
            <div>
              <div className="text-[10.5px] text-muted">Journal</div>
              <div className="text-[13px] font-semibold text-ink mt-1">{done.journal ?? '—'}</div>
            </div>
          </div>
          <div className="text-[12.5px] text-muted mb-3">
            Cash, GPay and stock now carry into every bill, expense and party payment. Nothing to do next except
            trade.
          </div>
          <button className="btn btn-primary w-full" onClick={() => navigate('/money')}>See your money position</button>
        </Card>
      </div>
    )
  }

  return (
    <div>
      <PageHeader
        title="Opening balances"
        subtitle="What you hold today, before the app starts keeping your books. Enter it once."
      />

      {error ? <ErrorNote message={error} /> : null}

      <div className="space-y-3">
        <Card>
          <div className="text-[13px] font-bold text-ink mb-1">Money you hold</div>
          <div className="text-[11.5px] text-muted mb-3">
            Your actual balances right now. These become your starting point.
          </div>
          <div className="grid grid-cols-3 gap-2">
            <label className="block">
              <div className="text-[11px] text-muted mb-1">Cash in hand</div>
              <input
                className="field text-center text-[16px] font-semibold"
                inputMode="decimal"
                placeholder="0"
                value={cash}
                onChange={(e) => setCash(numbered(e.target.value))}
              />
            </label>
            <label className="block">
              <div className="text-[11px] text-muted mb-1">GPay / UPI</div>
              <input
                className="field text-center text-[16px] font-semibold"
                inputMode="decimal"
                placeholder="0"
                value={upi}
                onChange={(e) => setUpi(numbered(e.target.value))}
              />
            </label>
            <label className="block">
              <div className="text-[11px] text-muted mb-1">Bank</div>
              <input
                className="field text-center text-[16px] font-semibold"
                inputMode="decimal"
                placeholder="0"
                value={bank}
                onChange={(e) => setBank(numbered(e.target.value))}
              />
            </label>
          </div>
        </Card>

        <Card>
          <div className="text-[13px] font-bold text-ink mb-1">Stock on your shelf</div>
          <div className="text-[11.5px] text-muted mb-3">
            Either type the total value, or list the goods below and it works itself out. Listing items means
            you can sell them straight away.
          </div>
          <label className="block">
            <div className="text-[11px] text-muted mb-1">Total closing stock value (₹)</div>
            <input
              className="field text-center text-[16px] font-semibold"
              inputMode="decimal"
              placeholder="0"
              value={stockValue}
              onChange={(e) => setStockValue(numbered(e.target.value))}
              disabled={lineTotal > 0}
            />
          </label>
          {lineTotal > 0 ? (
            <div className="text-[11.5px] text-success mt-2">
              Your listed goods come to <Money value={lineTotal} /> — that figure is used instead.
            </div>
          ) : null}

          {variants.length ? (
            <div className="mt-4">
              <div className="text-[12px] font-semibold text-ink mb-2">Or list what is on the shelf</div>
              <div className="space-y-1.5">
                {variants.map((v) => {
                  const row = lines[v.variantId] ?? { qty: '', cost: '' }
                  return (
                    <div key={v.variantId} className="raised px-3 py-2 flex items-center gap-2">
                      <div className="min-w-0 flex-1 text-[12.5px] text-ink truncate">{v.label}</div>
                      <div>
                        <div className="text-[9px] text-muted text-center mb-0.5">qty</div>
                        <input
                          className="field !min-h-0 !py-1.5 !px-2 w-[58px] text-center text-[14px] font-semibold"
                          inputMode="decimal"
                          placeholder="0"
                          value={row.qty}
                          onChange={(e) =>
                            setLines((prev) => ({
                              ...prev,
                              [v.variantId]: { ...row, qty: numbered(e.target.value) },
                            }))
                          }
                        />
                      </div>
                      <div>
                        <div className="text-[9px] text-muted text-center mb-0.5">cost each</div>
                        <input
                          className="field !min-h-0 !py-1.5 !px-2 w-[74px] text-center text-[14px] font-semibold"
                          inputMode="decimal"
                          placeholder="0"
                          value={row.cost}
                          onChange={(e) =>
                            setLines((prev) => ({
                              ...prev,
                              [v.variantId]: { ...row, cost: numbered(e.target.value) },
                            }))
                          }
                        />
                      </div>
                    </div>
                  )
                })}
              </div>
            </div>
          ) : null}
        </Card>

        <Card>
          <div className="text-[13px] font-bold text-ink mb-1">What is owed either way</div>
          <div className="text-[11.5px] text-muted mb-3">
            Old dues from before you started using the app.
          </div>
          <div className="grid grid-cols-2 gap-2">
            <label className="block">
              <div className="text-[11px] text-muted mb-1">Customers owe you</div>
              <input
                className="field text-center text-[16px] font-semibold"
                inputMode="decimal"
                placeholder="0"
                value={receivable}
                onChange={(e) => setReceivable(numbered(e.target.value))}
              />
            </label>
            <label className="block">
              <div className="text-[11px] text-muted mb-1">You owe parties</div>
              <input
                className="field text-center text-[16px] font-semibold"
                inputMode="decimal"
                placeholder="0"
                value={payable}
                onChange={(e) => setPayable(numbered(e.target.value))}
              />
            </label>
          </div>
          <label className="block mt-3">
            <div className="text-[11px] text-muted mb-1">Note (optional)</div>
            <input
              className="field"
              placeholder="e.g. counted on Sunday morning"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
            />
          </label>
        </Card>

        <Card>
          <div className="text-[12px] text-muted mb-3">
            Entered once and dated before your first bill. Cash, GPay, stock and dues all carry into every
            report and every bill from here on.
          </div>
          <button className="btn btn-primary w-full" onClick={submit} disabled={busy}>
            {busy ? 'Saving…' : 'Save opening balances'}
          </button>
        </Card>
      </div>
    </div>
  )
}
