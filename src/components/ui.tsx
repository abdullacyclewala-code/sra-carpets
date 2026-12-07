import type { ReactNode } from 'react'
import { useEffect, useRef } from 'react'
import { X, CheckCircle2, AlertTriangle, Info, OctagonAlert } from 'lucide-react'
import { useAppStore } from '../store/appStore'
import { clsx } from 'clsx'

export function PageHeader({
  title,
  subtitle,
  actions,
}: {
  title: string
  subtitle?: ReactNode
  actions?: ReactNode
}) {
  return (
    <div className="flex flex-wrap items-start justify-between gap-3 mb-4">
      <div>
        <h1 className="text-[19px] font-bold text-ink leading-tight">{title}</h1>
        {subtitle ? <p className="text-[12.5px] text-muted mt-0.5">{subtitle}</p> : null}
      </div>
      {actions ? <div className="flex flex-wrap items-center gap-2">{actions}</div> : null}
    </div>
  )
}

export function Card({
  children,
  className,
  padded = true,
}: {
  children: ReactNode
  className?: string
  padded?: boolean
}) {
  return <div className={clsx('card', padded && 'p-4', className)}>{children}</div>
}

export function Stat({
  label,
  value,
  hint,
  tone,
}: {
  label: string
  value: ReactNode
  hint?: ReactNode
  tone?: 'default' | 'success' | 'warning' | 'danger'
}) {
  const toneClass =
    tone === 'success' ? 'text-success' : tone === 'warning' ? 'text-warning' : tone === 'danger' ? 'text-danger' : 'text-ink'
  return (
    <div className="card px-4 py-3">
      <div className="stat-label">{label}</div>
      <div className={clsx('stat-value mt-1', toneClass)}>{value}</div>
      {hint ? <div className="text-[11.5px] text-muted mt-0.5">{hint}</div> : null}
    </div>
  )
}

export function Badge({
  children,
  tone = 'muted',
  title,
}: {
  children: ReactNode
  tone?: 'navy' | 'success' | 'warning' | 'danger' | 'muted' | 'accent'
  title?: string
}) {
  return (
    <span className={clsx('badge', `badge-${tone}`)} title={title}>
      {children}
    </span>
  )
}

export function SyncBadge({ status }: { status: string }) {
  switch (status) {
    case 'synced':
      return <Badge tone="success">Synced</Badge>
    case 'waiting_sync':
      return <Badge tone="warning">Waiting to sync</Badge>
    case 'local_draft':
      return <Badge tone="muted">Saved on this device</Badge>
    case 'needs_review':
      return <Badge tone="danger">Needs review</Badge>
    default:
      return <Badge tone="muted">{status}</Badge>
  }
}

export function EmptyState({ title, body, action }: { title: string; body?: string; action?: ReactNode }) {
  return (
    <div className="text-center py-10 px-6">
      <div className="text-[14px] font-semibold text-ink">{title}</div>
      {body ? <p className="text-[12.5px] text-muted mt-1 max-w-md mx-auto">{body}</p> : null}
      {action ? <div className="mt-3">{action}</div> : null}
    </div>
  )
}

export function Field({
  label,
  children,
  hint,
  error,
  className,
}: {
  label?: string
  children: ReactNode
  hint?: string
  error?: string
  className?: string
}) {
  return (
    <div className={className}>
      {label ? <label className="label">{label}</label> : null}
      {children}
      {error ? <div className="text-[11.5px] text-danger mt-1">{error}</div> : null}
      {!error && hint ? <div className="text-[11.5px] text-muted mt-1">{hint}</div> : null}
    </div>
  )
}

export function Modal({
  open,
  onClose,
  title,
  children,
  width = 560,
  footer,
}: {
  open: boolean
  onClose: () => void
  title: string
  children: ReactNode
  width?: number
  footer?: ReactNode
}) {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    document.addEventListener('keydown', handler)
    return () => document.removeEventListener('keydown', handler)
  }, [open, onClose])

  if (!open) return null
  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-[#0d1a2b]/45 p-3 sm:p-8 overflow-y-auto no-print">
      <div
        ref={ref}
        className="bg-panel border border-line rounded-2xl w-full shadow-xl"
        style={{ maxWidth: width }}
        role="dialog"
        aria-label={title}
      >
        <div className="flex items-center justify-between px-4 py-3 border-b border-line">
          <h2 className="text-[15px] font-bold text-ink">{title}</h2>
          <button className="btn-ghost btn !p-1" onClick={onClose} aria-label="Close">
            <X size={16} />
          </button>
        </div>
        <div className="p-4">{children}</div>
        {footer ? <div className="px-4 py-3 border-t border-line bg-panel flex justify-end gap-2">{footer}</div> : null}
      </div>
    </div>
  )
}

export function Toasts() {
  const { toasts, dismissToast } = useAppStore()
  return (
    <div className="fixed top-[68px] lg:top-4 inset-x-4 lg:inset-x-auto lg:right-4 z-[100] flex flex-col gap-2 lg:w-[400px] no-print">
      {toasts.map((t) => {
        const Icon = t.kind === 'success' ? CheckCircle2 : t.kind === 'error' ? OctagonAlert : t.kind === 'warning' ? AlertTriangle : Info
        const colour =
          t.kind === 'success'
            ? 'border-success/40 bg-[#0d2c25] text-[#5ed3a3]'
            : t.kind === 'error'
              ? 'border-danger/40 bg-[#2d1414] text-[#f08a8a]'
              : t.kind === 'warning'
                ? 'border-warning/40 bg-[#2a1f10] text-[#eab273]'
                : 'border-line bg-panel-raised text-ink'
        return (
          <div key={t.id} className={clsx('border rounded-xl px-3.5 py-3 shadow-lg flex items-start gap-2 text-[12.5px]', colour)}>
            <Icon size={16} className="mt-0.5 shrink-0" />
            <div className="flex-1 whitespace-pre-line">{t.message}</div>
            <button className="opacity-60 hover:opacity-100" onClick={() => dismissToast(t.id)} aria-label="Dismiss">
              <X size={13} />
            </button>
          </div>
        )
      })}
    </div>
  )
}

export function Tabs<T extends string>({
  tabs,
  value,
  onChange,
}: {
  tabs: Array<{ id: T; label: string; count?: number }>
  value: T
  onChange: (id: T) => void
}) {
  return (
    <div className="flex gap-1 border-b border-line mb-4 overflow-x-auto">
      {tabs.map((t) => (
        <button key={t.id} className={clsx('tab whitespace-nowrap', value === t.id && 'active')} onClick={() => onChange(t.id)}>
          {t.label}
          {typeof t.count === 'number' && t.count > 0 ? <span className="ml-1.5 text-[11px] text-muted">({t.count})</span> : null}
        </button>
      ))}
    </div>
  )
}

/** Compact INR tick label for chart axes: 500 → ₹500, 1500 → ₹1.5k, 25000 → ₹25k, 150000 → ₹1.5L. */
export function formatAxisINR(value: number): string {
  const n = Math.abs(value)
  const sign = value < 0 ? '-' : ''
  if (n >= 10000000) return `${sign}₹${parseFloat((n / 10000000).toFixed(1))}Cr`
  if (n >= 100000) return `${sign}₹${parseFloat((n / 100000).toFixed(1))}L`
  if (n >= 1000) return `${sign}₹${parseFloat((n / 1000).toFixed(1))}k`
  return `${sign}₹${parseFloat(n.toFixed(0))}`
}

export function Money({ value, className }: { value: number | null | undefined; className?: string }) {
  if (value === null || value === undefined || Number.isNaN(value)) return <span className={clsx('mono', className)}>—</span>
  const formatted = new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    minimumFractionDigits: Math.abs(value % 1) > 0.001 ? 2 : 0,
    maximumFractionDigits: 2,
  }).format(value)
  return <span className={clsx('mono', className)}>{formatted}</span>
}

export function ConfirmButton({
  onConfirm,
  children,
  className,
  title,
}: {
  onConfirm: () => void
  children: ReactNode
  className?: string
  title?: string
}) {
  return (
    <button
      className={clsx('btn btn-secondary', className)}
      title={title}
      onClick={() => {
        if (window.confirm(title ?? 'Are you sure? This action is recorded.')) onConfirm()
      }}
    >
      {children}
    </button>
  )
}

export function ErrorNote({ message }: { message: string | null }) {
  if (!message) return null
  return (
    <div className="border border-danger/30 bg-[#fbf2f2] text-[#8d3232] text-[12.5px] px-3 py-2 rounded-[3px] whitespace-pre-line">
      {message}
    </div>
  )
}
