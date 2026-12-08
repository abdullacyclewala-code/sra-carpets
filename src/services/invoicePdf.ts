import pdfMake from 'pdfmake/build/pdfmake'
import pdfFonts from 'pdfmake/build/vfs_fonts'
import type { BusinessSettings, Sale, SaleItem } from '../types/domain'
import { formatINR } from '../lib/sizeAndUnits'

interface PdfMakeLike {
  vfs?: Record<string, string>
  addVirtualFileSystem?: (files: Record<string, string>) => void
  createPdf: (definition: object) => {
    getBuffer: (cb?: (buf: unknown) => void, progress?: unknown, error?: (e: unknown) => void) => Promise<Uint8Array>
  }
}

const pdfMakeTyped = pdfMake as unknown as PdfMakeLike

// pdfmake cannot draw a single letter without a virtual file system holding
// its fonts. This used to read `pdfFonts.pdfMake.vfs`, a shape that only
// existed in pdfmake 0.2 - under 0.3 the bundle exports the font map directly,
// so the fonts were never registered and every download threw before it began.
// Register both ways so an upgrade or downgrade cannot silently break bills.
const fontFiles = pdfFonts as unknown as
  | Record<string, string>
  | { default?: Record<string, string>; pdfMake?: { vfs: Record<string, string> } }
const vfsFiles =
  (fontFiles as { pdfMake?: { vfs: Record<string, string> } }).pdfMake?.vfs ??
  (fontFiles as { default?: Record<string, string> }).default ??
  (fontFiles as Record<string, string>)

if (typeof pdfMakeTyped.addVirtualFileSystem === 'function') {
  pdfMakeTyped.addVirtualFileSystem(vfsFiles)
} else {
  pdfMakeTyped.vfs = { ...(pdfMakeTyped.vfs ?? {}), ...vfsFiles }
}

export function pdfFontsLoaded(): boolean {
  // pdfmake 0.3 keeps its virtual file system private: after a successful
  // addVirtualFileSystem there is no public `vfs` to read back. Probe the way
  // the project's own font bundle does - call it and see whether it accepts
  // the files. A throw means the fonts are genuinely missing.
  try {
    pdfMakeTyped.addVirtualFileSystem?.(vfsFiles)
    return Object.keys(vfsFiles).some((k) => k.toLowerCase().endsWith('.ttf'))
  } catch {
    return false
  }
}

function inr(n: number): string {
  return formatINR(n)
}

export interface InvoiceRenderInput {
  sale: Sale
  items: SaleItem[]
  settings: BusinessSettings
  counterName: string
}

function buildDocDefinition(input: InvoiceRenderInput): object {
  const { sale, items, settings, counterName } = input
  const isMemo = sale.invoice_format === 'cash_memo'
  const title = isMemo ? 'CASH MEMO' : 'TAX INVOICE'
  const docNumber = sale.invoice_number ?? `${sale.local_receipt_ref} (local)`

  const itemRows = [
    [
      { text: '#', style: 'tableHeader', alignment: 'left' },
      { text: 'Item', style: 'tableHeader' },
      { text: 'Size', style: 'tableHeader' },
      { text: 'Qty', style: 'tableHeader', alignment: 'right' },
      { text: 'Unit', style: 'tableHeader', alignment: 'center' },
      { text: 'Rate', style: 'tableHeader', alignment: 'right' },
      { text: 'Amount', style: 'tableHeader', alignment: 'right' },
    ],
    ...items.map((i, idx) => [
      { text: String(idx + 1) },
      { text: `${i.product_name_snapshot}\n${i.sku_snapshot}` },
      { text: i.size_display_snapshot ?? '—' },
      { text: String(i.qty), alignment: 'right' },
      { text: i.sale_unit === 'sqft' ? 'sq ft' : i.sale_unit, alignment: 'center' },
      { text: inr(i.actual_unit_price), alignment: 'right' },
      { text: inr(i.line_total - i.line_discount), alignment: 'right' },
    ]),
  ]

  const totals: object[] = [
    { columns: [{ text: 'Subtotal', width: '*' }, { text: inr(sale.subtotal), width: 110, alignment: 'right' }] },
  ]
  if (sale.discount_total > 0) {
    totals.push({ columns: [{ text: 'Discount', width: '*' }, { text: `− ${inr(sale.discount_total)}`, width: 110, alignment: 'right' }] })
  }
  if (sale.tax_enabled_snapshot && sale.tax_total > 0) {
    totals.push({ columns: [{ text: 'GST', width: '*' }, { text: inr(sale.tax_total), width: 110, alignment: 'right' }] })
  }
  totals.push({
    columns: [
      { text: 'Total', bold: true, width: '*' },
      { text: inr(sale.grand_total), bold: true, width: 110, alignment: 'right' },
    ],
    margin: [0, 4, 0, 0],
  })
  totals.push({ columns: [{ text: 'Paid at sale', width: '*' }, { text: inr(sale.amount_paid_at_sale), width: 110, alignment: 'right' }] })
  totals.push({ columns: [{ text: 'Balance due', width: '*' }, { text: inr(sale.balance_due), width: 110, alignment: 'right' }] })

  return {
    pageSize: 'A4',
    pageMargins: [36, 40, 36, 44],
    defaultStyle: { fontSize: 10, color: '#253447' },
    styles: {
      shopName: { fontSize: 20, bold: true, color: '#142B4A' },
      subtitle: { fontSize: 9, color: '#637386' },
      title: { fontSize: 13, bold: true, color: '#142B4A', alignment: 'right' },
      tableHeader: { bold: true, fontSize: 9, color: '#ffffff', fillColor: '#142B4A' },
      small: { fontSize: 8.5, color: '#637386' },
      footer: { fontSize: 8, color: '#637386', alignment: 'center' },
    },
    content: [
      {
        columns: [
          {
            width: '*',
            stack: [
              { text: settings.business_name, style: 'shopName' },
              settings.tagline ? { text: settings.tagline, style: 'subtitle' } : {},
              settings.address ? { text: settings.address, style: 'subtitle' } : {},
              settings.phone ? { text: `Phone: ${settings.phone}`, style: 'subtitle' } : {},
              settings.gst_enabled && settings.gstin ? { text: `GSTIN: ${settings.gstin}`, style: 'subtitle' } : {},
            ],
          },
          {
            width: 200,
            stack: [
              { text: title, style: 'title' },
              { text: `No: ${docNumber}`, alignment: 'right', fontSize: 9 },
              { text: `Date: ${sale.sale_date}`, alignment: 'right', fontSize: 9 },
              { text: `Counter: ${counterName}`, alignment: 'right', fontSize: 9 },
              { text: `Served by: ${sale.created_by_name}`, alignment: 'right', fontSize: 9 },
              sale.invoice_number
                ? {}
                : { text: `Local ref: ${sale.local_receipt_ref}`, alignment: 'right', fontSize: 8, color: '#A87532' },
            ],
          },
        ],
      },
      { canvas: [{ type: 'line', x1: 0, y1: 8, x2: 523, y2: 8, lineWidth: 1, lineColor: '#C49A52' }] },
      {
        margin: [0, 8, 0, 0],
        columns: [
          {
            width: '*',
            stack: [
              { text: 'BILL TO', style: 'small', bold: true },
              { text: sale.customer_name_snapshot, bold: true },
              sale.customer_phone_snapshot ? { text: sale.customer_phone_snapshot, style: 'small' } : {},
            ],
          },
          {
            width: 160,
            stack: [{ text: sale.sale_type === 'wholesale' ? 'WHOLESALE' : 'RETAIL', alignment: 'right', style: 'small', bold: true }],
          },
        ],
      },
      {
        margin: [0, 10, 0, 0],
        table: { headerRows: 1, widths: [18, '*', 72, 32, 34, 62, 72], body: itemRows },
        layout: {
          hLineColor: () => '#D6DEE6',
          vLineColor: () => '#D6DEE6',
          hLineWidth: () => 0.5,
          vLineWidth: () => 0.5,
        },
      },
      { margin: [0, 10, 0, 0], columns: [{ width: '*', text: '' }, { width: 260, stack: totals }] },
      sale.notes ? { text: `Notes: ${sale.notes}`, style: 'small', margin: [0, 10, 0, 0] } : {},
      {
        text:
          'Goods once sold are checked and accepted. Returns within store policy with the original bill only. ' +
          'This document is a record of the transaction as agreed at the counter.',
        style: 'small',
        margin: [0, 14, 0, 0],
      },
      { text: settings.invoice_footer_note, style: 'footer', margin: [0, 16, 0, 0] },
    ],
    footer: (currentPage: number, pageCount: number) => ({
      text: `${settings.business_name} · ${pageCount > 1 ? `Page ${currentPage} of ${pageCount}` : 'Thank you'}`,
      style: 'footer',
      margin: [36, 10, 36, 0],
    }),
  }
}

type PdfAction = 'download' | 'open' | 'blob'

function fileSafeName(input: InvoiceRenderInput): string {
  const raw = input.sale.invoice_number ?? input.sale.local_receipt_ref ?? 'bill'
  return `${String(raw).replace(/[\\/:*?"<>|]/g, '-')}.pdf`
}

/**
 * Render the bill to a Blob.
 *
 * pdfmake 0.3's own download()/getBlob()/getDataUrl() callbacks never fire in
 * a real browser (verified: getBuffer returns 6 KB of valid PDF while the
 * other three hang for ever), which is why tapping Download did nothing at
 * all and only ever showed a spinner. getBuffer is the one path that works,
 * so the file is assembled here by hand.
 */
async function renderBlob(input: InvoiceRenderInput): Promise<Blob> {
  const pdf = pdfMakeTyped.createPdf(buildDocDefinition(input))

  // getBuffer in pdfmake 0.3 returns a promise. It also still accepts a
  // callback, but in a real browser that callback is never called - measured
  // here: the same document returns 21 KB in 300 ms from the promise and never
  // fires the callback at all. Only the promise is used.
  const buffer = await Promise.race([
    pdf.getBuffer(),
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('The bill took too long to draw. Try again.')), 20000)
    ),
  ])

  return new Blob([new Uint8Array(buffer)], { type: 'application/pdf' })
}

export interface PreparedInvoice {
  blob: Blob
  url: string
  filename: string
}

/**
 * Draw the bill ahead of the tap.
 *
 * iPhone Safari and iPhone Chrome only allow a window to be opened (or a file
 * to be saved) while the finger is still "in" the tap. Drawing takes a moment,
 * so opening the window afterwards was silently swallowed as a popup - the
 * button looked dead. The bill is therefore prepared as soon as the screen
 * opens, and the tap itself does nothing but show what is already there.
 */
export async function prepareInvoice(input: InvoiceRenderInput): Promise<PreparedInvoice> {
  const blob = await renderBlob(input)
  return { blob, url: URL.createObjectURL(blob), filename: fileSafeName(input) }
}

/** True on iPhone / iPad, where saving works through the share sheet. */
export function isAppleHandset(): boolean {
  if (typeof navigator === 'undefined') return false
  const ua = navigator.userAgent
  const iOS = /iPad|iPhone|iPod/.test(ua)
  // iPadOS 13+ pretends to be a Mac; the touch points give it away
  const iPadPretending = /Macintosh/.test(ua) && typeof navigator.maxTouchPoints === 'number' && navigator.maxTouchPoints > 1
  return iOS || iPadPretending
}

export function canShareFiles(): boolean {
  try {
    return Boolean(navigator.canShare && navigator.canShare({ files: [new File([new Uint8Array([1])], 'a.pdf', { type: 'application/pdf' })] }))
  } catch {
    return false
  }
}

/**
 * Hand the finished bill to the phone. Called straight from the tap, with no
 * awaiting before the first browser call, so the gesture is still live.
 *
 *  - iPhone: the share sheet (Save to Files / Print / WhatsApp / Mail).
 *  - everywhere else: a new tab showing the PDF, which also has a print
 *    button; if a tab is blocked, a plain download.
 */
export function sharePreparedInvoice(prepared: PreparedInvoice, action: PdfAction): void {
  const { blob, url, filename } = prepared
  if (action === 'blob') return

  const file = new File([blob], filename, { type: 'application/pdf' })

  // iPhone Chrome and iPhone Safari both offer the share sheet, which is the
  // only way to actually save or print a PDF on iOS. It must be called from
  // inside the tap, which is why the file is drawn before the finger lands.
  if (canShareFiles()) {
    void navigator.share({ files: [file], title: filename }).catch(() => {
      // dismissed, or blocked - fall back to a tab holding the same file
      openInTab(url, filename)
    })
    return
  }

  openInTab(url, filename)
}

function openInTab(url: string, filename: string): void {
  const win = window.open(url, '_blank')
  if (!win) downloadViaAnchor(url, filename)
}

/** Kept for callers that have no prepared file: renders, then hands over. */
export async function generateInvoicePdf(input: InvoiceRenderInput, action: PdfAction = 'download'): Promise<Blob | void> {
  const prepared = await prepareInvoice(input)
  if (action === 'blob') return prepared.blob
  sharePreparedInvoice(prepared, action)
}

function downloadViaAnchor(url: string, filename: string): void {
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  a.rel = 'noopener'
  document.body.appendChild(a)
  a.click()
  a.remove()
}
