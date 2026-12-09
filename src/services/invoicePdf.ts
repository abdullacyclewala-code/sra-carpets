import pdfMake from 'pdfmake/build/pdfmake'
import pdfFonts from 'pdfmake/build/vfs_fonts'
import type { BusinessSettings, Sale, SaleItem } from '../types/domain'
import { formatINR } from '../lib/sizeAndUnits'
import { billBandImage } from './billArt'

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
  /**
   * Show cost and profit lines on the bill. The customer's copy never carries
   * these — it is only for the owner's own record, and only when asked for.
   */
  showCost?: boolean
}

/**
 * The bill, drawn to look like the shop's own printed pad.
 *
 *   ┌────────────────────────────────────────────┐
 *   │ SRA CARPETS                 [ picture band ]│
 *   │ Carpets & Doormat Wholesaler                │
 *   ├────────────────────────────────────────────┤
 *   │ Customer / Phone / Address      Bill No.    │
 *   │                                 Date        │
 *   ├────┬──────────────────────────┬─────┬───────┤
 *   │ Sr │ Product / Description    │ Qty │ Rate  │
 *   ├────┴──────────────────────────┴─────┴───────┤
 *   │ ▣ Cash   ▢ Credit                Grand Total│
 *   ├────────────────────────────────────────────┤
 *   │ phone · address           For SRA Carpets   │
 *   │ Thank You!                   Authorised     │
 *   └────────────────────────────────────────────┘
 *
 * Company colours run through it: midnight navy (#142B4A) with a gold rule
 * (#C49A52), the same two the shop's pad and signboard use.
 */

const NAVY = '#142B4A'
const NAVY_SOFT = '#1E3A5F'
const GOLD = '#C49A52'
const CREAM = '#FBF7EE'
const INK = '#253447'
const MUTED = '#637386'


function buildDocDefinition(input: InvoiceRenderInput, bandImage: string | null): object {
  const { sale, items, settings, counterName, showCost } = input
  const isMemo = sale.invoice_format === 'cash_memo'
  const title = isMemo ? 'CASH MEMO' : 'TAX INVOICE'
  const docNumber = sale.invoice_number ?? `${sale.local_receipt_ref}`
  const paidInFull = sale.balance_due <= 0.004
  const shopName = (settings.business_name || 'SRA Carpets').toUpperCase()
  const phones = settings.phone
    ? settings.phone.split(/[,;|]/).map((p) => p.trim()).filter(Boolean)
    : []

  // The band is the shop's own carpet: a real photograph at the very top, with
  // the shop's name sitting on it in white. That single move is what makes a
  // plain table look like a printed bill.
  const header: object = bandImage
    ? { image: bandImage, width: 523, margin: [0, 0, 0, 0] }
    : { text: '', margin: [0, 0, 0, 2] }

  // the shop's name and the document title, over a navy plate
  const namePlate: object = {
    table: {
      widths: ['*'],
      body: [
        [
          {
            fillColor: NAVY,
            margin: [0, 0, 0, 0],
            columns: [
              {
                width: '*',
                margin: [18, 12, 8, 12],
                stack: [
                  { text: shopName, fontSize: 25, bold: true, color: '#FFFFFF', characterSpacing: 1.6 },
                  {
                    text: settings.tagline || 'Carpets & Doormat Wholesaler',
                    fontSize: 9.5,
                    italics: true,
                    color: '#C9D6E4',
                    margin: [1, 1, 0, 0],
                  },
                ],
              },
              {
                width: 170,
                margin: [8, 12, 18, 12],
                stack: [
                  { text: title, fontSize: 11, bold: true, color: GOLD, alignment: 'right', characterSpacing: 1.4 },
                  { text: 'WHOLESALE & RETAIL', fontSize: 6.8, color: '#9FB3C8', alignment: 'right', characterSpacing: 1, margin: [0, 3, 0, 0] },
                ],
              },
            ],
          },
        ],
      ],
    },
    layout: 'noBorders',
  }

  const itemRows: object[][] = [
    [
      { text: 'Sr. No.', style: 'th', alignment: 'center', width: 30 },
      { text: 'Product / Description', style: 'th' },
      { text: 'Size', style: 'th', alignment: 'center', width: 92 },
      { text: 'Qty', style: 'th', alignment: 'center', width: 48 },
      { text: 'Rate (₹)', style: 'th', alignment: 'right', width: 68 },
      { text: 'Amount (₹)', style: 'th', alignment: 'right', width: 76 },
    ],
    ...items.map((i, idx) => {
      const unitLabel = i.sale_unit === 'sqft' ? 'sq ft' : i.sale_unit === 'metre' ? 'mtr' : 'pc'
      return [
        { text: String(idx + 1).padStart(2, '0'), alignment: 'center', style: 'td', color: MUTED },
        {
          stack: [
            { text: i.product_name_snapshot, bold: true, fontSize: 10, color: INK },
            { text: i.sku_snapshot, fontSize: 7.2, color: MUTED, characterSpacing: 0.3 },
          ],
        },
        { text: i.size_display_snapshot ?? '—', alignment: 'center', style: 'td', color: INK },
        { text: `${i.qty} ${unitLabel}`, alignment: 'center', style: 'td' },
        { text: inr(i.actual_unit_price), alignment: 'right', style: 'td' },
        { text: inr(i.line_total - i.line_discount), alignment: 'right', style: 'td', bold: true },
      ]
    }),
  ]

  // pad-like breathing room under a short bill
  const blankRows: object[][] = []
  if (items.length < 5) {
    for (let i = items.length; i < 5; i++) {
      blankRows.push([
        { text: String(i + 1).padStart(2, '0'), alignment: 'center', style: 'td', color: '#C7CEDA' },
        { text: ' ', style: 'td' },
        { text: '', style: 'td' },
        { text: '', style: 'td' },
        { text: '', style: 'td' },
        { text: '', style: 'td' },
      ])
    }
  }

  const ladder: object[] = [
    { columns: [{ text: 'Subtotal', width: '*', style: 'ladderLabel' }, { text: inr(sale.subtotal), width: 104, alignment: 'right', style: 'ladderValue' }] },
  ]
  if (sale.discount_total > 0) {
    ladder.push({ columns: [{ text: 'Discount', width: '*', style: 'ladderLabel' }, { text: `− ${inr(sale.discount_total)}`, width: 104, alignment: 'right', style: 'ladderValue' }] })
  }
  if (sale.tax_enabled_snapshot && sale.tax_total > 0) {
    ladder.push({ columns: [{ text: 'GST', width: '*', style: 'ladderLabel' }, { text: inr(sale.tax_total), width: 104, alignment: 'right', style: 'ladderValue' }] })
  }

  const statusCell = paidInFull
    ? {
        fillColor: '#EFF7F1',
        margin: [8, 5, 8, 5],
        columns: [
          { width: 11, canvas: [{ type: 'rect', x: 0, y: 0.5, w: 9, h: 9, lineWidth: 0.9, lineColor: '#1F7A4D', color: '#FFFFFF' }] },
          { width: 8, canvas: [{ type: 'line', x1: 1.4, y1: 4.8, x2: 3.8, y2: 7.2, lineWidth: 1.3, lineColor: '#1F7A4D' }, { type: 'line', x1: 3.8, y1: 7.2, x2: 7.6, y2: 2.2, lineWidth: 1.3, lineColor: '#1F7A4D' }] },
          { width: '*', text: 'PAID IN FULL', bold: true, fontSize: 9, color: '#1F7A4D', characterSpacing: 0.8, margin: [4, 0, 0, 0] },
        ],
      }
    : {
        fillColor: '#FCF1F1',
        margin: [8, 5, 8, 5],
        columns: [
          { width: 11, canvas: [{ type: 'rect', x: 0, y: 0.5, w: 9, h: 9, lineWidth: 0.9, lineColor: '#A33A3A', color: '#FFFFFF' }] },
          { width: 8, canvas: [{ type: 'line', x1: 1.4, y1: 4.8, x2: 3.8, y2: 7.2, lineWidth: 1.3, lineColor: '#A33A3A' }, { type: 'line', x1: 3.8, y1: 7.2, x2: 7.6, y2: 2.2, lineWidth: 1.3, lineColor: '#A33A3A' }] },
          {
            width: '*',
            stack: [
              { text: 'ON CREDIT', bold: true, fontSize: 9, color: '#A33A3A', characterSpacing: 0.8, margin: [4, 0, 0, 0] },
              { text: `${inr(sale.balance_due)} due`, fontSize: 8, color: '#A33A3A', margin: [4, 1, 0, 0] },
            ],
          },
        ],
      }

  return {
    pageSize: 'A4',
    // the foot of the page belongs to the signature block and the closing bar,
    // so content stops above them instead of running into them
    pageMargins: [36, 30, 36, 150],
    defaultStyle: { fontSize: 9.5, color: INK },
    styles: {
      th: { bold: true, fontSize: 8.2, color: '#FFFFFF', fillColor: NAVY, margin: [5, 6, 5, 6], characterSpacing: 0.6 },
      td: { fontSize: 9.5 },
      small: { fontSize: 8, color: MUTED },
      label: { fontSize: 7.2, color: MUTED, characterSpacing: 0.8 },
      value: { fontSize: 9.5, color: INK },
      ladderLabel: { fontSize: 9, color: MUTED },
      ladderValue: { fontSize: 9.5, color: INK },
      sectionTitle: { fontSize: 7.6, bold: true, color: GOLD, characterSpacing: 1.6 },
    },
    content: [
      header,
      namePlate,
      { canvas: [{ type: 'rect', x: 0, y: 0, w: 523, h: 2.2, color: GOLD }] },

      // ---------- customer | bill, framed as one strip ----------
      {
        margin: [0, 14, 0, 0],
        table: {
          widths: ['*'],
          body: [
            [
              {
                margin: [0, 0, 0, 0],
                columns: [
                  {
                    width: '*',
                    margin: [0, 0, 10, 0],
                    stack: [
                      { text: 'BILL TO', style: 'sectionTitle' },
                      { text: sale.customer_name_snapshot, fontSize: 13, bold: true, color: NAVY, margin: [0, 3, 0, 1] },
                      { text: sale.customer_phone_snapshot || 'Walk-in', fontSize: 8.6, color: MUTED },
                    ],
                  },
                  {
                    width: 210,
                    stack: [
                      {
                        table: {
                          widths: ['*'],
                          body: [
                            [
                              {
                                fillColor: CREAM,
                                margin: [10, 7, 10, 7],
                                columns: [
                                  { width: '*', stack: [{ text: 'BILL NO.', style: 'label' }, { text: docNumber, fontSize: 9.5, bold: true, color: NAVY, margin: [0, 2, 0, 0] }] },
                                  { width: 84, stack: [{ text: 'DATE', style: 'label', alignment: 'right' }, { text: sale.sale_date, fontSize: 9.5, color: INK, alignment: 'right', margin: [0, 2, 0, 0] }] },
                                ],
                              },
                            ],
                          ],
                        },
                        layout: { hLineColor: () => '#EADFC8', vLineColor: () => '#EADFC8', hLineWidth: () => 0.6, vLineWidth: () => 0.6 },
                      },
                      {
                        text: `${counterName}  ·  ${sale.sale_type === 'wholesale' ? 'Wholesale' : 'Retail'}  ·  ${sale.created_by_name}`,
                        fontSize: 7.4,
                        color: MUTED,
                        alignment: 'right',
                        margin: [0, 4, 0, 0],
                      },
                    ],
                  },
                ],
              },
            ],
          ],
        },
        layout: 'noBorders',
      },

      // ---------- the goods ----------
      {
        margin: [0, 12, 0, 0],
        table: {
          headerRows: 1,
          widths: [30, '*', 92, 48, 68, 76],
          body: [...itemRows, ...blankRows],
        },
        layout: {
          hLineColor: (i: number) => (i === 1 ? GOLD : '#E6EBF1'),
          vLineColor: () => '#E6EBF1',
          hLineWidth: (i: number) => (i === 1 ? 1.2 : 0.5),
          vLineWidth: () => 0.5,
          paddingTop: () => 6,
          paddingBottom: () => 6,
        },
      },

      // ---------- totals: status left, ladder right ----------
      {
        margin: [0, 12, 0, 0],
        columns: [
          {
            width: '*',
            margin: [0, 0, 14, 0],
            stack: [
              {
                table: { widths: ['*'], body: [[statusCell]] },
                layout: { hLineColor: () => '#E2E8EE', vLineColor: () => '#E2E8EE', hLineWidth: () => 0.5, vLineWidth: () => 0.5 },
              },
              ...(sale.amount_paid_at_sale > 0
                ? [{ text: `Received ${inr(sale.amount_paid_at_sale)}`, fontSize: 7.8, color: MUTED, margin: [0, 5, 0, 0] }]
                : []),
            ],
          },
          {
            width: 258,
            table: {
              widths: ['*'],
              body: [
                [{ margin: [10, 7, 10, 7], stack: ladder }],
                [
                  {
                    fillColor: NAVY,
                    margin: [10, 9, 10, 9],
                    columns: [
                      { text: 'GRAND TOTAL', bold: true, fontSize: 9.6, color: '#FFFFFF', characterSpacing: 1, width: '*' },
                      { text: `₹ ${inr(sale.grand_total)}`, bold: true, fontSize: 15, color: '#FFFFFF', alignment: 'right' },
                    ],
                  },
                ],
              ],
            },
            layout: { hLineColor: () => '#E6EBF1', vLineColor: () => '#E6EBF1', hLineWidth: () => 0.5, vLineWidth: () => 0.5 },
          },
        ],
      },

      // ---------- owner copy ----------
      ...(showCost
        ? [
            {
              margin: [0, 14, 0, 0],
              table: {
                widths: ['*', 80, 80],
                body: [
                  [
                    { text: 'OWNER COPY', bold: true, fontSize: 7.2, color: '#FFFFFF', fillColor: NAVY_SOFT, characterSpacing: 1.2, margin: [6, 4, 6, 4] },
                    { text: 'COST', bold: true, fontSize: 7.2, color: '#FFFFFF', fillColor: NAVY_SOFT, alignment: 'right', characterSpacing: 1, margin: [6, 4, 6, 4] },
                    { text: 'PROFIT', bold: true, fontSize: 7.2, color: '#FFFFFF', fillColor: NAVY_SOFT, alignment: 'right', characterSpacing: 1, margin: [6, 4, 6, 4] },
                  ],
                  ...items.map((i) => [
                    { text: `${i.product_name_snapshot}${i.size_display_snapshot ? `  ·  ${i.size_display_snapshot}` : ''}`, fontSize: 8, color: INK },
                    { text: inr(i.cogs_total), fontSize: 8, alignment: 'right', color: INK },
                    { text: inr(i.line_total - i.line_discount - i.cogs_total), fontSize: 8, alignment: 'right', color: '#1F7A4D' },
                  ]),
                  [
                    { text: 'Bill total', bold: true, fontSize: 8, color: INK },
                    { text: inr(sale.total_cogs), bold: true, fontSize: 8, alignment: 'right', color: INK },
                    { text: inr(sale.gross_profit), bold: true, fontSize: 8, alignment: 'right', color: '#1F7A4D' },
                  ],
                ],
              },
              layout: { hLineColor: () => '#DDE4EC', vLineColor: () => '#DDE4EC', hLineWidth: () => 0.4, vLineWidth: () => 0.4 },
            },
          ]
        : []),

      sale.notes ? { text: sale.notes, fontSize: 8, color: MUTED, margin: [0, 10, 0, 0] } : {},

    ],
    footer: (currentPage: number, pageCount: number) => ({
      margin: [36, 0, 36, 0],
      stack: [
        { canvas: [{ type: 'line', x1: 0, y1: 0, x2: 523, y2: 0, lineWidth: 0.8, lineColor: '#E6EBF1' }] },
        {
          margin: [0, 8, 0, 0],
          columns: [
            {
              width: '*',
              stack: [
                { text: 'For ' + (settings.business_name || 'SRA Carpets'), fontSize: 9, bold: true, color: NAVY },
                { canvas: [{ type: 'line', x1: 0, y1: 24, x2: 160, y2: 24, lineWidth: 0.6, lineColor: '#B9C4D0' }] },
                { text: 'Authorised Signatory', fontSize: 7.2, italics: true, color: MUTED, margin: [0, 3, 0, 0] },
              ],
            },
            {
              width: '*',
              stack: [
                ...(phones.length ? [{ text: phones.join('   ·   '), fontSize: 8.6, bold: true, color: NAVY, alignment: 'right' }] : []),
                settings.address ? { text: settings.address, fontSize: 7.6, color: MUTED, alignment: 'right', margin: [0, 3, 0, 0] } : {},
                settings.gst_enabled && settings.gstin ? { text: `GSTIN ${settings.gstin}`, fontSize: 7.6, color: MUTED, alignment: 'right', margin: [0, 2, 0, 0] } : {},
              ],
            },
          ],
        },
        {
          margin: [0, 8, 0, 0],
          table: {
            widths: ['*'],
            body: [
              [
                {
                  fillColor: NAVY,
                  margin: [0, 8, 0, 8],
                  columns: [
                    { width: '*', text: 'Thank You!', fontSize: 12, italics: true, bold: true, color: '#FFFFFF', margin: [16, 0, 0, 0] },
                    {
                      width: 300,
                      text:
                        (settings.invoice_footer_note || 'Carpets · Doormats · Runners') +
                        (pageCountLabel(currentPage, pageCount)),
                      alignment: 'right',
                      fontSize: 6.8,
                      color: '#AFC3D9',
                      margin: [0, 4, 16, 0],
                    },
                  ],
                },
              ],
            ],
          },
          layout: 'noBorders',
        },
      ],
    }),
  }
}

function pageCountLabel(current: number, total: number): string {
  return total > 1 ? `   ·   Page ${current} of ${total}` : ''
}

type PdfAction = 'download' | 'open' | 'blob'

function fileSafeName(input: InvoiceRenderInput): string {
  const raw = input.sale.invoice_number ?? input.sale.local_receipt_ref ?? 'bill'
  const suffix = input.showCost ? '-owner' : ''
  return `${String(raw).replace(/[\\/:*?"<>|]/g, '-')}${suffix}.pdf`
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
  const band = await billBandImage()
  const pdf = pdfMakeTyped.createPdf(buildDocDefinition(input, band))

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

function downloadViaAnchor(url: string, filename: string): void {
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
}

/** Kept for callers that have no prepared file: renders, then hands over. */
export async function generateInvoicePdf(input: InvoiceRenderInput, action: PdfAction = 'download'): Promise<Blob | void> {
  const prepared = await prepareInvoice(input)
  if (action === 'blob') return prepared.blob
  sharePreparedInvoice(prepared, action)
}
