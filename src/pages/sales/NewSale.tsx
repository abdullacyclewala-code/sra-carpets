import { useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { db, SYSTEM_IDS } from '../../db/dexie'
import { useAppStore } from '../../store/appStore'
import type {
  Customer,
  ProductVariant,
  Roll,
  StaffMember,
  StockUnit,
} from '../../types/domain'
import { suggestPrice } from '../../lib/pricing'
import { computeBaseQuantityAndRollCut, formatNum, money } from '../../lib/sizeAndUnits'
import { postSale, type SaleItemInput, type SalePaymentInput } from '../../services/sales'
import { generateInvoicePdf } from '../../services/invoicePdf'
import { variantStockAt, listRollsForVariant } from '../../services/stockOps'
import { createCustomer } from '../../services/catalog'
import { PageHeader, Card, Badge, Money, ErrorNote, Modal } from '../../components/ui'
import { clsx } from 'clsx'
import { ArrowLeft, ArrowRight, Check, Search, Plus, Trash2, AlertTriangle } from 'lucide-react'

interface CartLine {
  key: string
  variant: ProductVariant
  product_name: string
  size_label: string | null
  sale_unit: StockUnit
  qty: number
  price: string
  suggested: number | null
  price_source: SaleItemInput['price_source']
  line_discount: string
  roll_id: string | null
  rolls: Roll[]
  available: number
  area_sqft: number | null
}

const STEPS = ['Customer', 'Products', 'Quantity & unit', 'Price', 'Payment', 'Confirm'] as const

export function NewSale() {
  const staff = useAppStore((s) => s.currentStaff)!
  const location = useAppStore((s) => s.currentLocation)
  const settings = useAppStore((s) => s.settings)
  const toast = useAppStore((s) => s.toast)
  const navigate = useNavigate()
  const [params] = useSearchParams()

  const [step, setStep] = useState(0)
  const [customer, setCustomer] = useState<Customer | null>(null)
  const [customers, setCustomers] = useState<Customer[]>([])
  const [customerSearch, setCustomerSearch] = useState('')
  const [newCustomerOpen, setNewCustomerOpen] = useState(false)
  const [newName, setNewName] = useState('')
  const [newPhone, setNewPhone] = useState('')
  const [cart, setCart] = useState<CartLine[]>([])
  const [productSearch, setProductSearch] = useState('')
  const [catalog, setCatalog] = useState<Array<{ variant: ProductVariant; product_name: string; category_name: string; stock: number; unit: string }>>([])
  const [saleType, setSaleType] = useState<'retail' | 'wholesale'>('retail')
  const [invoiceFormat, setInvoiceFormat] = useState<'detailed_invoice' | 'cash_memo'>('cash_memo')
  const [payCash, setPayCash] = useState('')
  const [payUpi, setPayUpi] = useState('')
  const [upiApp, setUpiApp] = useState('GPay')
  const [upiRef, setUpiRef] = useState('')
  const [payBank, setPayBank] = useState('')
  const [bankRef, setBankRef] = useState('')
  const [notes, setNotes] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [posting, setPosting] = useState(false)
  const [completed, setCompleted] = useState<{ saleId: string; invoice: string; changeType: 'invoice' | 'memo' } | null>(null)
  const [allowNegative, setAllowNegative] = useState(false)
  const searchRef = useRef<HTMLInputElement>(null)

  const isOwner = staff.role === 'owner'
  const limits = useAppStore((s) => s.limits)

  // Pre-select walk-in by default and the requested customer if provided
  useEffect(() => {
    void (async () => {
      const all = await db.customers.toArray()
      setCustomers(all.filter((c) => c.is_active))
      const preselect = params.get('customer')
      if (preselect) {
        const c = all.find((x) => x.id === preselect)
        if (c) {
          setCustomer(c)
          setStep(1)
        }
      } else {
        const walkin = all.find((c) => c.is_walk_in)
        if (walkin && !customer) setCustomer(walkin)
      }
    })()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Load catalogue with live stock for the chosen counter
  useEffect(() => {
    if (!location) return
    void (async () => {
      const variants = await db.product_variants.toArray()
      const products = new Map((await db.products.toArray()).map((p) => [p.id, p]))
      const categories = new Map((await db.categories.toArray()).map((c) => [c.id, c]))
      const rows: typeof catalog = []
      for (const v of variants) {
        if (!v.is_active) continue
        const prod = products.get(v.product_id)
        if (!prod || !prod.is_active) continue
        const stock = await variantStockAt(v.id, location.id, db)
        rows.push({
          variant: v,
          product_name: prod.name,
          category_name: categories.get(prod.category_id)?.name ?? '',
          stock: stock.sellable,
          unit: v.base_unit,
        })
      }
      setCatalog(rows)
    })()
  }, [location])

  useEffect(() => {
    if (step === 1) setTimeout(() => searchRef.current?.focus(), 50)
  }, [step])

  const filteredCustomers = useMemo(() => {
    const q = customerSearch.trim().toLowerCase()
    if (!q) return customers.slice(0, 8)
    return customers.filter((c) => c.name.toLowerCase().includes(q) || (c.phone ?? '').includes(q)).slice(0, 8)
  }, [customerSearch, customers])

  const filteredCatalog = useMemo(() => {
    const q = productSearch.trim().toLowerCase()
    return catalog
      .filter((c) => {
        if (!q) return true
        return (
          c.product_name.toLowerCase().includes(q) ||
          c.variant.variant_sku.toLowerCase().includes(q) ||
          (c.variant.size_display ?? '').toLowerCase().includes(q) ||
          (c.variant.design ?? '').toLowerCase().includes(q) ||
          (c.variant.colour ?? '').toLowerCase().includes(q) ||
          (c.variant.barcode ?? '').toLowerCase().includes(q)
        )
      })
      .sort((a, b) => (b.stock > 0 ? 1 : 0) - (a.stock > 0 ? 1 : 0) || a.product_name.localeCompare(b.product_name))
      .slice(0, 60)
  }, [catalog, productSearch])

  const subtotal = money(cart.reduce((s, l) => s + (Number(l.price) || 0) * l.qty, 0))
  const discountTotal = money(cart.reduce((s, l) => s + (Number(l.line_discount) || 0), 0))
  const taxEnabled = settings.gst_enabled
  const taxTotal = money(
    taxEnabled ? cart.reduce((s, l) => s + ((Number(l.price) || 0) * l.qty - (Number(l.line_discount) || 0)) * 0.12, 0) : 0
  )
  const grandTotal = money(subtotal - discountTotal + taxTotal)
  const paidTotal = money((Number(payCash) || 0) + (Number(payUpi) || 0) + (Number(payBank) || 0))
  const balanceDue = money(Math.max(0, grandTotal - paidTotal))
  const advance = money(Math.max(0, paidTotal - grandTotal))
  const isWalkIn = customer?.is_walk_in ?? true
  const creditBlocked = isWalkIn && balanceDue > 0.004

  function reset() {
    setCart([])
    setPayCash('')
    setPayUpi('')
    setPayBank('')
    setUpiRef('')
    setBankRef('')
    setNotes('')
    setError(null)
  }

  async function addToCart(row: (typeof catalog)[number]) {
    const existing = cart.find((l) => l.variant.id === row.variant.id && !l.roll_id)
    if (existing) {
      setCart((c) => c.map((l) => (l.key === existing.key ? { ...l, qty: l.qty + 1 } : l)))
      return
    }
    const rolls = row.variant.base_unit === 'sqft' || row.variant.default_sale_unit === 'metre'
      ? await listRollsForVariant(row.variant.id, location?.id, db)
      : []
    const suggestion = suggestPrice(row.variant, saleType, customer)
    setCart((c) => [
      ...c,
      {
        key: `${row.variant.id}-${Date.now()}-${Math.random()}`,
        variant: row.variant,
        product_name: row.product_name,
        size_label: row.variant.size_display ?? null,
        sale_unit: row.variant.default_sale_unit,
        qty: 1,
        price: suggestion.price !== null ? String(suggestion.price) : '',
        suggested: suggestion.price,
        price_source: suggestion.source === 'none' ? 'manual_override' : suggestion.source,
        line_discount: '0',
        roll_id: rolls.length === 1 ? rolls[0].id : null,
        rolls,
        available: row.stock,
        area_sqft: row.variant.area_sqft ?? null,
      },
    ])
    // First item on an empty bill: jump straight to quantity so a walk-in sale
    // stays a few taps. Adding more items later keeps the employee on this step.
    if (cart.length === 0) setStep(2)
  }

  async function updateLineVariantRoll(key: string, rollId: string | null) {
    const line = cart.find((l) => l.key === key)
    if (!line) return
    const roll = line.rolls.find((r) => r.id === rollId) ?? null
    setCart((c) =>
      c.map((l) =>
        l.key === key
          ? {
              ...l,
              roll_id: rollId,
              available: roll ? money((roll.remaining_length_ft * roll.width_ft) / (l.sale_unit === 'sqft' ? 1 : 1)) : l.available,
            }
          : l
      )
    )
  }

  function conversionWarning(line: CartLine): string | null {
    if (line.sale_unit === line.variant.base_unit && !line.roll_id) return null
    const roll = line.rolls.find((r) => r.id === line.roll_id) ?? null
    const c = computeBaseQuantityAndRollCut({
      qty: line.qty,
      fromUnit: line.sale_unit,
      baseUnit: line.variant.base_unit,
      areaSqft: line.variant.area_sqft,
      widthFt: line.variant.width_ft,
      rollWidthFt: roll?.width_ft ?? null,
    })
    return c.ok ? null : (c.error ?? 'Conversion failed.')
  }

  const canMoveToPayment = cart.length > 0 && cart.every((l) => Number(l.price) > 0 && l.qty > 0)

  async function submit() {
    setError(null)
    setPosting(true)
    try {
      if (!location) throw new Error('Choose a counter or shop first.')
      if (!customer) throw new Error('Choose a customer or Walk-in.')
      if (!cart.length) throw new Error('Add at least one product.')
      for (const l of cart) {
        if (!(Number(l.price) > 0)) throw new Error(`Enter the actual price for ${l.product_name}.`)
      }
      const payment_lines: SalePaymentInput[] = []
      if (Number(payCash) > 0) payment_lines.push({ method: 'cash', amount: Number(payCash) })
      if (Number(payUpi) > 0) payment_lines.push({ method: 'upi', amount: Number(payUpi), upi_app: upiApp, transaction_ref: upiRef || undefined })
      if (Number(payBank) > 0) payment_lines.push({ method: 'bank_transfer', amount: Number(payBank), transaction_ref: bankRef || undefined })

      const items: SaleItemInput[] = cart.map((l) => ({
        variant_id: l.variant.id,
        roll_id: l.roll_id,
        qty: l.qty,
        sale_unit: l.sale_unit,
        actual_unit_price: Number(l.price),
        line_discount: Number(l.line_discount) || 0,
        price_source: l.price_source,
      }))

      const result = await postSale(
        {
          customer_id: customer.id,
          location_id: location.id,
          sale_type: saleType,
          invoice_format: invoiceFormat,
          items,
          payment_lines,
          notes: notes || undefined,
          allow_negative_override: allowNegative && isOwner,
        },
        staff
      )

      if (result.sale.status === 'pending_approval') {
        toast(
          'warning',
          'Bill held for owner approval — it has NOT posted yet. No stock or money has moved. The owner can approve it in Staff & Approvals.'
        )
        navigate(`/sales/${result.sale.id}`)
        return
      }

      setCompleted({
        saleId: result.sale.id,
        invoice: result.sale.invoice_number ?? result.sale.local_receipt_ref,
        changeType: invoiceFormat === 'cash_memo' ? 'memo' : 'invoice',
      })
      reset()
      toast('success', `Bill posted${result.sale.invoice_number ? ` as ${result.sale.invoice_number}` : ` with local reference ${result.sale.local_receipt_ref} — will sync`} .`)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not post the bill.')
    } finally {
      setPosting(false)
    }
  }

  if (completed) {
    return <SaleComplete
      saleId={completed.saleId}
      invoice={completed.invoice}
      changeType={completed.changeType}
      onNew={() => {
        setCompleted(null)
        setCustomer(customers.find((c) => c.is_walk_in) ?? null)
        reset()
        setStep(1)
      }}
      onDone={() => navigate(`/sales/${completed.saleId}`)}
    />
  }

  return (
    <div>
      <PageHeader
        title="New sale"
        subtitle={`${location?.name ?? 'No counter'} · ${staff.full_name} · Prices are suggestions — the actual agreed price goes on this bill.`}
        actions={
          <button className="btn btn-secondary" onClick={() => navigate('/sales')}>
            <ArrowLeft size={14} /> Back to bills
          </button>
        }
      />

      {/* Step indicator */}
      <div className="flex items-center gap-1 mb-4 overflow-x-auto pb-1">
        {STEPS.map((label, idx) => (
          <button
            key={label}
            onClick={() => {
              if (idx <= step || (idx === 1 && customer)) setStep(idx)
            }}
            className={clsx(
              'flex items-center gap-1.5 px-2 py-1 text-[11.5px] font-semibold whitespace-nowrap rounded-[2px]',
              idx === step ? 'bg-navy text-white' : idx < step ? 'bg-success/10 text-success' : 'bg-panel text-muted'
            )}
          >
            <span className={clsx('w-4 h-4 rounded-full flex items-center justify-center text-[9.5px]', idx === step ? 'bg-white/20' : idx < step ? 'bg-success text-white' : 'bg-white border border-line')}>
              {idx < step ? <Check size={9.5} /> : idx + 1}
            </span>
            {label}
          </button>
        ))}
      </div>

      <div className="grid grid-cols-1 xl:grid-cols-3 gap-3">
        <div className="xl:col-span-2 space-y-3">
          {step === 0 && (
            <Card>
              <div className="flex items-center justify-between mb-2">
                <h2 className="text-[13px] font-bold text-navy">1. Customer</h2>
                <button className="btn-ghost btn" onClick={() => setNewCustomerOpen(true)}>
                  <Plus size={13} /> New customer
                </button>
              </div>
              <input
                className="field mb-2"
                placeholder="Search by name or phone, or pick Walk-in Customer"
                value={customerSearch}
                onChange={(e) => setCustomerSearch(e.target.value)}
              />
              <div className="divide-y divide-[#eceff2] border border-line rounded-[3px] max-h-[320px] overflow-y-auto">
                {filteredCustomers.map((c) => (
                  <button
                    key={c.id}
                    className={clsx('w-full text-left px-3 py-2 hover:bg-panel', customer?.id === c.id && 'bg-[#e7edf4]')}
                    onClick={() => {
                      setCustomer(c)
                      setStep(1)
                    }}
                  >
                    <div className="text-[13px] font-semibold text-ink">
                      {c.name} {c.is_walk_in ? <Badge tone="muted">No profile needed</Badge> : null}
                      {c.is_profile_incomplete ? <Badge tone="warning">Incomplete</Badge> : null}
                    </div>
                    <div className="text-[11.5px] text-muted">
                      {c.phone ?? 'No phone yet'} {c.customer_type !== 'retail' ? `· ${c.customer_type}` : ''}
                    </div>
                  </button>
                ))}
                {filteredCustomers.length === 0 ? (
                  <div className="px-3 py-4 text-[12.5px] text-muted">
                    No match. Walk-in works for one-off sales, or{' '}
                    <button className="text-secondary font-semibold hover:underline" onClick={() => setNewCustomerOpen(true)}>
                      add a customer
                    </button>
                    .
                  </div>
                ) : null}
              </div>
            </Card>
          )}

          {step === 1 && (
            <Card>
              <h2 className="text-[13px] font-bold text-navy mb-2">2. Products</h2>
              <div className="relative">
                <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-muted" />
                <input
                  ref={searchRef}
                  className="field pl-8"
                  placeholder="Search name, SKU, size or barcode"
                  value={productSearch}
                  onChange={(e) => setProductSearch(e.target.value)}
                />
              </div>
              <div className="mt-2 grid grid-cols-1 sm:grid-cols-2 gap-2 max-h-[420px] overflow-y-auto pr-1">
                {filteredCatalog.map((row) => (
                  <button
                    key={row.variant.id}
                    className="text-left border border-line rounded-[3px] px-3 py-2 hover:border-secondary hover:bg-panel"
                    onClick={() => void addToCart(row)}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="text-[12.5px] font-semibold text-ink truncate">
                          {row.product_name}
                          {row.variant.design ? ` · ${row.variant.design}` : ''}
                          {row.variant.colour ? ` · ${row.variant.colour}` : ''}
                        </div>
                        <div className="text-[11px] text-muted">
                          {row.variant.size_display ?? 'Size not set'} · {row.variant.variant_sku}
                        </div>
                      </div>
                      <div className="text-right shrink-0">
                        <div className="text-[12px] font-semibold text-navy">
                          {row.variant.retail_price !== null && row.variant.retail_price !== undefined
                            ? `₹${formatNum(row.variant.retail_price)}`
                            : 'No price'}
                        </div>
                        <div className={clsx('text-[10.5px]', row.stock > 0 ? 'text-success' : 'text-danger')}>
                          {formatNum(row.stock, 3)} {row.unit === 'sqft' ? 'sq ft' : row.unit}
                        </div>
                      </div>
                    </div>
                  </button>
                ))}
                {filteredCatalog.length === 0 ? (
                  <div className="col-span-full px-2 py-6 text-center text-[12.5px] text-muted">
                    No products found. Add products in Inventory → Products.
                  </div>
                ) : null}
              </div>
            </Card>
          )}

          {step === 2 && (
            <Card>
              <h2 className="text-[13px] font-bold text-navy mb-2">3. Quantity & unit</h2>
              <div className="space-y-3">
                {cart.map((line) => {
                  const warn = conversionWarning(line)
                  const roll = line.rolls.find((r) => r.id === line.roll_id) ?? null
                  return (
                    <div key={line.key} className="border border-line rounded-[3px] p-3">
                      <div className="flex items-start justify-between gap-2 mb-2">
                        <div>
                          <div className="text-[13px] font-semibold text-ink">
                            {line.product_name} {line.size_label ? `· ${line.size_label}` : ''}
                          </div>
                          <div className="text-[11px] text-muted">
                            {line.variant.variant_sku} · available {formatNum(line.available, 3)}{' '}
                            {line.variant.base_unit === 'sqft' ? 'sq ft' : line.variant.base_unit}
                          </div>
                        </div>
                        <button className="btn-ghost btn text-danger" onClick={() => setCart((c) => c.filter((x) => x.key !== line.key))} aria-label="Remove line">
                          <Trash2 size={14} />
                        </button>
                      </div>
                      <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                        <div>
                          <label className="label">Quantity</label>
                          <input
                            type="number"
                            min={0}
                            step="any"
                            className="field"
                            value={line.qty}
                            onChange={(e) =>
                              setCart((c) => c.map((l) => (l.key === line.key ? { ...l, qty: Number(e.target.value) } : l)))
                            }
                          />
                        </div>
                        <div>
                          <label className="label">Unit</label>
                          <select
                            className="field"
                            value={line.sale_unit}
                            onChange={(e) =>
                              setCart((c) =>
                                c.map((l) => (l.key === line.key ? { ...l, sale_unit: e.target.value as StockUnit } : l))
                              )
                            }
                          >
                            {line.variant.allowed_sale_units.map((u) => (
                              <option key={u} value={u}>
                                {u === 'sqft' ? 'sq ft' : u}
                              </option>
                            ))}
                          </select>
                        </div>
                        {line.rolls.length > 0 ? (
                          <div>
                            <label className="label">Cut from roll</label>
                            <select
                              className="field"
                              value={line.roll_id ?? ''}
                              onChange={(e) => void updateLineVariantRoll(line.key, e.target.value || null)}
                            >
                              <option value="">No roll — use counter stock</option>
                              {line.rolls.map((r) => (
                                <option key={r.id} value={r.id}>
                                  {r.roll_code} · {r.width_ft} ft wide · {formatNum(r.remaining_length_ft)} ft left
                                </option>
                              ))}
                            </select>
                          </div>
                        ) : null}
                      </div>
                      {roll ? (
                        <div className="mt-2 text-[11.5px] text-muted">
                          Deducts from {roll.roll_code}: roll area covers{' '}
                          {formatNum(roll.remaining_length_ft * roll.width_ft)} sq ft.
                        </div>
                      ) : null}
                      {warn ? (
                        <div className="mt-2 flex items-start gap-1.5 text-[11.5px] text-danger">
                          <AlertTriangle size={13} className="mt-0.5" /> {warn}
                        </div>
                      ) : null}
                    </div>
                  )
                })}
                {cart.length === 0 ? (
                  <div className="text-center py-6 text-[12.5px] text-muted">No lines yet — go back to Products.</div>
                ) : null}
              </div>
            </Card>
          )}

          {step === 3 && (
            <Card>
              <h2 className="text-[13px] font-bold text-navy mb-2">
                4. Price <span className="text-[11.5px] font-normal text-muted">(suggested price shown; the actual price you type is what the bill uses)</span>
              </h2>
              <div className="space-y-3">
                {cart.map((line) => (
                  <div key={line.key} className="border border-line rounded-[3px] p-3">
                    <div className="flex items-center justify-between gap-2 mb-2">
                      <div className="text-[13px] font-semibold text-ink">
                        {line.product_name} {line.size_label ? `· ${line.size_label}` : ''}
                      </div>
                      <Badge tone="muted">
                        {line.suggested === null ? 'No suggested price' : `Suggested ₹${formatNum(line.suggested)}`}
                      </Badge>
                    </div>
                    <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                      <div>
                        <label className="label">Actual unit price</label>
                        <input
                          type="number"
                          min={0}
                          step="any"
                          className={clsx('field', !(Number(line.price) > 0) && 'field-error')}
                          value={line.price}
                          onChange={(e) =>
                            setCart((c) =>
                              c.map((l) =>
                                l.key === line.key ? { ...l, price: e.target.value, price_source: 'manual_override' } : l
                              )
                            )
                          }
                        />
                      </div>
                      <div>
                        <label className="label">Line discount</label>
                        <input
                          type="number"
                          min={0}
                          step="any"
                          className="field"
                          value={line.line_discount}
                          onChange={(e) =>
                            setCart((c) => c.map((l) => (l.key === line.key ? { ...l, line_discount: e.target.value } : l)))
                          }
                        />
                      </div>
                      <div className="flex items-end">
                        <div className="w-full">
                          <div className="label">Line total</div>
                          <div className="field !bg-panel mono text-right font-semibold">
                            ₹{formatNum((Number(line.price) || 0) * line.qty - (Number(line.line_discount) || 0))}
                          </div>
                        </div>
                      </div>
                    </div>
                    {limits && staff.role === 'employee' && line.suggested ? (
                      <div className="text-[11px] text-muted mt-1">
                        Your limit: up to {limits.max_price_floor_percent}% below suggested. Beyond that the owner approves.
                      </div>
                    ) : null}
                  </div>
                ))}
              </div>
            </Card>
          )}

          {step === 4 && (
            <Card>
              <h2 className="text-[13px] font-bold text-navy mb-2">5. Payment</h2>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 mb-3">
                <div>
                  <label className="label">Cash</label>
                  <input type="number" min={0} step="any" className="field" value={payCash} onChange={(e) => setPayCash(e.target.value)} placeholder="0" />
                </div>
                <div>
                  <label className="label">UPI</label>
                  <input type="number" min={0} step="any" className="field" value={payUpi} onChange={(e) => setPayUpi(e.target.value)} placeholder="0" />
                </div>
                <div>
                  <label className="label">Bank transfer</label>
                  <input type="number" min={0} step="any" className="field" value={payBank} onChange={(e) => setPayBank(e.target.value)} placeholder="0" />
                </div>
              </div>
              {Number(payUpi) > 0 ? (
                <div className="grid grid-cols-2 gap-2 mb-3">
                  <div>
                    <label className="label">UPI app</label>
                    <select className="field" value={upiApp} onChange={(e) => setUpiApp(e.target.value)}>
                      {['GPay', 'PhonePe', 'Paytm', 'BHIM', 'Other UPI'].map((a) => (
                        <option key={a}>{a}</option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="label">Reference / last digits (optional)</label>
                    <input className="field" value={upiRef} onChange={(e) => setUpiRef(e.target.value)} placeholder="e.g. 4821" />
                  </div>
                </div>
              ) : null}
              {Number(payBank) > 0 ? (
                <div className="mb-3">
                  <label className="label">Bank reference (optional)</label>
                  <input className="field" value={bankRef} onChange={(e) => setBankRef(e.target.value)} />
                  <div className="text-[11px] text-muted mt-1">
                    The app records what you enter. It does not confirm the money reached the account.
                  </div>
                </div>
              ) : null}

              <div className="flex flex-wrap gap-2 mb-3">
                <button className="btn btn-secondary !py-1" onClick={() => { setPayCash(String(grandTotal)); setPayUpi(''); setPayBank('') }}>
                  Full cash
                </button>
                <button className="btn btn-secondary !py-1" onClick={() => { setPayUpi(String(grandTotal)); setPayCash(''); setPayBank('') }}>
                  Full UPI
                </button>
                <button className="btn btn-secondary !py-1" onClick={() => { setPayCash(''); setPayUpi(''); setPayBank('') }}>
                  Credit / part payment
                </button>
              </div>

              {creditBlocked ? (
                <div className="border border-danger/30 bg-[#fbf2f2] text-[#8d3232] text-[12.5px] px-3 py-2 rounded-[3px] mb-3">
                  Walk-in Customer cannot owe money. Collect the full{' '}
                  <strong>₹{formatNum(grandTotal)}</strong> or pick/create a customer with a phone number for credit sales.
                </div>
              ) : balanceDue > 0.004 ? (
                <div className="border border-warning/40 bg-[#fbf5ec] text-[#87591f] text-[12.5px] px-3 py-2 rounded-[3px] mb-3">
                  <strong>₹{formatNum(balanceDue)}</strong> will stay outstanding against {customer?.name}. It is recorded as a
                  receivable, not another sale.
                </div>
              ) : null}
            </Card>
          )}

          {step === 5 && (
            <Card>
              <h2 className="text-[13px] font-bold text-navy mb-2">6. Review & confirm</h2>
              <div className="grid grid-cols-2 gap-x-4 gap-y-1.5 text-[12.5px] mb-3">
                <div className="text-muted">Customer</div>
                <div className="font-semibold">{customer?.name ?? '—'}</div>
                <div className="text-muted">Counter</div>
                <div className="font-semibold">{location?.name}</div>
                <div className="text-muted">Sale type</div>
                <div className="font-semibold capitalize">{saleType}</div>
                <div className="text-muted">Document</div>
                <div className="font-semibold">{invoiceFormat === 'cash_memo' ? 'Simple cash memo' : 'Detailed invoice'}</div>
                <div className="text-muted">Served by</div>
                <div className="font-semibold">{staff.full_name}</div>
              </div>
              <table className="w-full text-[12.5px] mb-3">
                <thead>
                  <tr>
                    <th className="th">Item</th>
                    <th className="th">Size</th>
                    <th className="th text-right">Qty</th>
                    <th className="th text-right">Rate</th>
                    <th className="th text-right">Amount</th>
                  </tr>
                </thead>
                <tbody>
                  {cart.map((l) => (
                    <tr key={l.key}>
                      <td className="td">
                        {l.product_name}
                        {l.roll_id ? <div className="text-[11px] text-muted">Cut from roll</div> : null}
                      </td>
                      <td className="td">{l.size_label ?? '—'}</td>
                      <td className="td text-right">
                        {formatNum(l.qty, 3)} {l.sale_unit === 'sqft' ? 'sq ft' : l.sale_unit}
                      </td>
                      <td className="td text-right"><Money value={Number(l.price)} /></td>
                      <td className="td text-right">
                        <Money value={(Number(l.price) || 0) * l.qty - (Number(l.line_discount) || 0)} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <div className="ml-auto w-full sm:w-64 space-y-1 text-[12.5px]">
                <Row label="Subtotal" value={<Money value={subtotal} />} />
                {discountTotal > 0 ? <Row label="Discount" value={<Money value={-discountTotal} />} /> : null}
                {taxEnabled ? <Row label="GST (configurable)" value={<Money value={taxTotal} />} /> : null}
                <Row label="Total" value={<Money value={grandTotal} />} bold />
                <Row label="Paid now" value={<Money value={paidTotal} />} />
                <Row label={advance > 0 ? 'Advance kept' : 'Balance due'} value={<Money value={advance > 0 ? advance : balanceDue} />} />
              </div>
              {isOwner && settings.allow_owner_negative_override ? (
                <label className="flex items-center gap-2 mt-3 text-[12px] text-muted">
                  <input type="checkbox" checked={allowNegative} onChange={(e) => setAllowNegative(e.target.checked)} />
                  Allow this bill to go negative on stock (owner override — clearly flagged and reconciled later)
                </label>
              ) : null}
            </Card>
          )}

          {error ? <ErrorNote message={error} /> : null}

          <div className="flex flex-wrap items-center justify-between gap-2">
            <button className="btn btn-secondary" disabled={step === 0} onClick={() => setStep((s) => Math.max(0, s - 1))}>
              <ArrowLeft size={14} /> Back
            </button>
            <div className="flex gap-2">
              {step < 5 ? (
                <button
                  className="btn btn-primary"
                  disabled={step === 1 && cart.length === 0}
                  onClick={() => {
                    setError(null)
                    if (step === 1 && cart.length === 0) return
                    setStep((s) => Math.min(5, s + 1))
                  }}
                >
                  Continue <ArrowRight size={14} />
                </button>
              ) : (
                <button className="btn btn-success" disabled={posting || !canMoveToPayment} onClick={() => void submit()}>
                  <Check size={15} /> {posting ? 'Posting…' : 'Post bill'}
                </button>
              )}
            </div>
          </div>
        </div>

        {/* Cart summary */}
        <div className="space-y-3">
          <Card padded={false}>
            <div className="px-3 py-2.5 border-b border-line flex items-center justify-between">
              <h2 className="text-[12.5px] font-bold text-navy">This bill</h2>
              <div className="flex gap-1">
                <button className={clsx('tab !py-1 !px-2 !text-[11px]', saleType === 'retail' && 'active')} onClick={() => setSaleType('retail')}>
                  Retail
                </button>
                <button className={clsx('tab !py-1 !px-2 !text-[11px]', saleType === 'wholesale' && 'active')} onClick={() => setSaleType('wholesale')}>
                  Wholesale
                </button>
              </div>
            </div>
            <div className="divide-y divide-[#eceff2] max-h-[300px] overflow-y-auto">
              {cart.map((l) => (
                <div key={l.key} className="px-3 py-2 text-[12px]">
                  <div className="flex justify-between gap-2">
                    <div className="min-w-0">
                      <div className="font-semibold text-ink truncate">{l.product_name}</div>
                      <div className="text-[11px] text-muted">{l.size_label ?? l.variant.variant_sku}</div>
                    </div>
                    <div className="text-right shrink-0">
                      <div className="mono font-semibold">
                        {formatNum(l.qty, 3)} × ₹{formatNum(Number(l.price) || 0)}
                      </div>
                      <div className="text-[11px] text-muted">
                        {l.sale_unit === 'sqft' ? 'sq ft' : l.sale_unit}
                      </div>
                    </div>
                  </div>
                </div>
              ))}
              {cart.length === 0 ? <div className="px-3 py-5 text-[12px] text-muted text-center">No items yet</div> : null}
            </div>
            <div className="px-3 py-2.5 border-t border-line space-y-1 text-[12.5px]">
              <div className="flex justify-between"><span className="text-muted">Subtotal</span><Money value={subtotal} /></div>
              {discountTotal > 0 ? <div className="flex justify-between"><span className="text-muted">Discount</span><Money value={-discountTotal} /></div> : null}
              {taxEnabled ? <div className="flex justify-between"><span className="text-muted">GST</span><Money value={taxTotal} /></div> : null}
              <div className="flex justify-between font-bold text-[14px] text-navy pt-1 border-t border-line">
                <span>Total</span><Money value={grandTotal} />
              </div>
              {balanceDue > 0 ? (
                <div className="flex justify-between text-warning"><span>Balance due</span><Money value={balanceDue} /></div>
              ) : null}
              {advance > 0 ? (
                <div className="flex justify-between text-success"><span>Customer advance</span><Money value={advance} /></div>
              ) : null}
            </div>
            <div className="px-3 py-2 border-t border-line">
              <select className="field !py-1 !text-[12px]" value={invoiceFormat} onChange={(e) => setInvoiceFormat(e.target.value as typeof invoiceFormat)}>
                <option value="cash_memo">Simple cash memo</option>
                <option value="detailed_invoice">Detailed invoice</option>
              </select>
            </div>
          </Card>

          <Card>
            <label className="label">Bill note (optional)</label>
            <textarea className="field" rows={2} value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Delivery, fitting, colour note…" />
            <div className="text-[11px] text-muted mt-2 leading-relaxed">
              {staff.role === 'employee' ? (
                <>Your bill is stamped with your name, this counter, the device and the time. Posted bills cannot be edited — a return or cancellation is a linked request the owner approves.</>
              ) : (
                <>Everything is saved on this device the moment you post. If the cloud is unreachable the bill keeps a local reference until sync assigns the permanent number.</>
              )}
            </div>
          </Card>
        </div>
      </div>

      <Modal open={newCustomerOpen} onClose={() => setNewCustomerOpen(false)} title="Quick new customer" width={440}>
        <div className="space-y-3">
          <div>
            <label className="label">Name</label>
            <input className="field" autoFocus value={newName} onChange={(e) => setNewName(e.target.value)} />
          </div>
          <div>
            <label className="label">Phone (required for credit)</label>
            <input className="field" inputMode="tel" value={newPhone} onChange={(e) => setNewPhone(e.target.value)} />
          </div>
          <div className="text-[11.5px] text-muted">
            Save what you know — the profile can be completed later. Credit sales need name and phone so the balance can be collected.
          </div>
          <div className="flex justify-end gap-2">
            <button className="btn btn-secondary" onClick={() => setNewCustomerOpen(false)}>Cancel</button>
            <button
              className="btn btn-primary"
              disabled={!newName.trim()}
              onClick={() => {
                void (async () => {
                  const created = await createCustomer({ name: newName, phone: newPhone }, staff)
                  setCustomers((c) => [...c, created])
                  setCustomer(created)
                  setNewCustomerOpen(false)
                  setNewName('')
                  setNewPhone('')
                  toast('success', 'Customer saved.')
                  setStep(1)
                })()
              }}
            >
              Save & use
            </button>
          </div>
        </div>
      </Modal>
    </div>
  )
}

function Row({ label, value, bold }: { label: string; value: React.ReactNode; bold?: boolean }) {
  return (
    <div className={clsx('flex justify-between', bold && 'font-bold text-navy text-[14px] border-t border-line pt-1')}>
      <span className={clsx(!bold && 'text-muted')}>{label}</span>
      {value}
    </div>
  )
}

function SaleComplete({
  saleId,
  invoice,
  changeType,
  onNew,
  onDone,
}: {
  saleId: string
  invoice: string
  changeType: 'invoice' | 'memo'
  onNew: () => void
  onDone: () => void
}) {
  const toast = useAppStore((s) => s.toast)
  const settings = useAppStore((s) => s.settings)
  const [busy, setBusy] = useState(false)

  async function download(kind: 'download' | 'open') {
    setBusy(true)
    try {
      const sale = await db.sales.get(saleId)
      const items = await db.sale_items.where('sale_id').equals(saleId).toArray()
      const loc = sale ? await db.locations.get(sale.location_id) : null
      if (!sale) throw new Error('Bill not found.')
      await generateInvoicePdf({ sale, items, settings, counterName: loc?.name ?? '' }, kind)
    } catch (err) {
      toast('error', err instanceof Error ? err.message : 'Could not generate the PDF.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="max-w-lg mx-auto mt-10">
      <Card className="text-center py-8">
        <div className="w-12 h-12 rounded-full bg-success/10 text-success mx-auto flex items-center justify-center mb-3">
          <Check size={26} />
        </div>
        <h1 className="text-[18px] font-bold text-navy">Bill posted</h1>
        <p className="text-[13px] text-muted mt-1">
          {invoice} · {changeType === 'memo' ? 'Cash memo' : 'Detailed invoice'} saved on this device and queued for sync.
        </p>
        <div className="flex flex-wrap justify-center gap-2 mt-5">
          <button className="btn btn-primary" disabled={busy} onClick={() => void download('download')}>
            Download {changeType === 'memo' ? 'memo' : 'invoice'} PDF
          </button>
          <button className="btn btn-secondary" disabled={busy} onClick={() => void download('open')}>
            Open / print
          </button>
          <button className="btn btn-secondary" onClick={onDone}>
            View bill
          </button>
        </div>
        <button className="btn btn-accent mt-3" onClick={onNew}>
          <Plus size={14} /> Start next bill
        </button>
      </Card>
    </div>
  )
}

export const __systemIdsForTests = { SYSTEM_IDS }
export type { StaffMember, Roll }
