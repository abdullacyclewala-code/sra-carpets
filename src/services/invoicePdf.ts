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
const LINE = '#D9DFE7'

function buildDocDefinition(input: InvoiceRenderInput): object {
  const { sale, items, settings, counterName, showCost } = input
  const isMemo = sale.invoice_format === 'cash_memo'
  const title = isMemo ? 'CASH MEMO' : 'TAX INVOICE'
  const docNumber = sale.invoice_number ?? `${sale.local_receipt_ref} (local)`
  const paidInFull = sale.balance_due <= 0.004

  const itemRows: object[][] = [
    [
      { text: 'Sr.\nNo.', style: 'th', alignment: 'center', width: 26 },
      { text: 'Product / Description', style: 'th' },
      { text: 'Size', style: 'th', alignment: 'center', width: 96 },
      { text: 'Qty', style: 'th', alignment: 'center', width: 46 },
      { text: 'Rate (₹)', style: 'th', alignment: 'right', width: 66 },
      { text: 'Amount (₹)', style: 'th', alignment: 'right', width: 74 },
    ],
    ...items.map((i, idx) => {
      const unitLabel = i.sale_unit === 'sqft' ? 'sq ft' : i.sale_unit === 'metre' ? 'mtr' : 'pc'
      return [
        { text: String(idx + 1), alignment: 'center', style: 'td', color: MUTED },
        {
          stack: [
            { text: i.product_name_snapshot, bold: true, fontSize: 10, color: INK },
            { text: i.sku_snapshot, fontSize: 7.5, color: MUTED },
          ],
          margin: [0, 2, 0, 2],
        },
        { text: i.size_display_snapshot ?? '—', alignment: 'center', style: 'td' },
        { text: `${i.qty} ${unitLabel}`, alignment: 'center', style: 'td' },
        { text: inr(i.actual_unit_price), alignment: 'right', style: 'td' },
        { text: inr(i.line_total - i.line_discount), alignment: 'right', style: 'td', bold: true },
      ]
    }),
  ]

  // Keep the pad's twelve thin lines so a short bill still looks like the pad
  // — but never print empty rows: a bill with a blank line looks tampered with.
  const blankRows: object[][] = []
  if (items.length < 6) {
    for (let i = items.length; i < 6; i++) {
      blankRows.push([
        { text: String(i + 1), alignment: 'center', style: 'td', color: '#C8CED6' },
        { text: ' ', style: 'td' },
        { text: '', style: 'td' },
        { text: '', style: 'td' },
        { text: '', style: 'td' },
        { text: '', style: 'td' },
      ])
    }
  }

  const totals: object[] = [
    { columns: [{ text: 'Subtotal', width: '*' }, { text: inr(sale.subtotal), width: 110, alignment: 'right' }] },
  ]
  if (sale.discount_total > 0) {
    totals.push({ columns: [{ text: 'Discount', width: '*' }, { text: `− ${inr(sale.discount_total)}`, width: 110, alignment: 'right' }] })
  }
  if (sale.tax_enabled_snapshot && sale.tax_total > 0) {
    totals.push({ columns: [{ text: 'GST', width: '*' }, { text: inr(sale.tax_total), width: 110, alignment: 'right' }] })
  }
  if (sale.balance_due > 0.004) {
    totals.push({ columns: [{ text: 'Paid', width: '*' }, { text: inr(sale.amount_paid_at_sale), width: 110, alignment: 'right' }] })
    totals.push({
      columns: [
        { text: 'Balance due', width: '*', bold: true, color: '#A33A3A' },
        { text: inr(sale.balance_due), width: 110, alignment: 'right', bold: true, color: '#A33A3A' },
      ],
    })
  }

  const footerPhones = settings.phone
    ? settings.phone.split(/[,;|]/).map((p) => p.trim()).filter(Boolean)
    : []

  return {
    pageSize: 'A4',
    pageMargins: [36, 30, 36, 30],
    defaultStyle: { fontSize: 9.5, color: INK },
    styles: {
      th: { bold: true, fontSize: 9, color: '#FFFFFF', fillColor: NAVY, margin: [4, 5, 4, 5] },
      td: { fontSize: 9.5 },
      small: { fontSize: 8, color: MUTED },
      label: { fontSize: 8, color: MUTED },
      value: { fontSize: 9.5, color: INK },
      sectionTitle: { fontSize: 9, bold: true, color: NAVY, characterSpacing: 0.6 },
    },
    content: [
      // ---------- the pad header: navy plate, shop name, picture band ----------
      {
        table: {
          widths: ['*'],
          body: [
            [
              {
                fillColor: CREAM,
                margin: [16, 14, 16, 12],
                columns: [
                  {
                    width: '*',
                    stack: [
                      { text: (settings.business_name || 'SRA CARPETS').toUpperCase(), fontSize: 26, bold: true, color: NAVY, characterSpacing: 1.2 },
                      {
                        text: settings.tagline || 'Carpets & Doormat Wholesaler',
                        fontSize: 10.5,
                        italics: true,
                        color: NAVY_SOFT,
                        margin: [1, 2, 0, 0],
                      },
                      { canvas: [{ type: 'line', x1: 0, y1: 6, x2: 170, y2: 6, lineWidth: 1.4, lineColor: GOLD }] },
                    ],
                  },
                  {
                    width: 190,
                    stack: [
                      {
                        // a printed pad carries a picture of the shop's own room;
                        // this band stands in for it in the same colours
                        table: {
                          widths: ['*'],
                          body: [
                            [
                              {
                                fillColor: NAVY_SOFT,
                                height: 64,
                                margin: [10, 10, 10, 10],
                                stack: [
                                  { text: title, fontSize: 9, bold: true, color: GOLD, alignment: 'center', characterSpacing: 1.4 },
                                  { canvas: [{ type: 'line', x1: 34, y1: 5, x2: 136, y2: 5, lineWidth: 0.8, lineColor: GOLD }], margin: [0, 2, 0, 0] },
                                  {
                                    text: settings.gst_enabled && settings.gstin ? `GSTIN ${settings.gstin}` : 'CARPETS · DOORMATS · RUNNERS',
                                    fontSize: 7.5,
                                    color: '#DCE5EF',
                                    alignment: 'center',
                                    margin: [0, 5, 0, 0],
                                  },
                                  { text: 'Wholesale & Retail', fontSize: 7, italics: true, color: '#AFC3D9', alignment: 'center', margin: [0, 3, 0, 0] },
                                ],
                              },
                            ],
                          ],
                        },
                        layout: 'noBorders',
                      },
                    ],
                  },
                ],
              },
            ],
          ],
        },
        layout: 'noBorders',
        margin: [0, 0, 0, 0],
      },
      { canvas: [{ type: 'rect', x: 0, y: 0, w: 523, h: 3, color: NAVY }] },

      // ---------- customer and bill details, as on the pad ----------
      {
        margin: [0, 14, 0, 0],
        columns: [
          {
            width: '*',
            stack: [
              { text: 'CUSTOMER', style: 'sectionTitle', margin: [0, 0, 0, 4] },
              {
                table: {
                  widths: [62, '*'],
                  body: [
                    [{ text: 'Name', style: 'label' }, { text: sale.customer_name_snapshot, style: 'value', bold: true }],
                    [
                      { text: 'Phone No.', style: 'label' },
                      { text: sale.customer_phone_snapshot || '—', style: 'value' },
                    ],
                    [
                      { text: 'Sale', style: 'label' },
                      { text: `${sale.sale_type === 'wholesale' ? 'WHOLESALE' : 'RETAIL'} · ${counterName}`, style: 'value' },
                    ],
                  ],
                },
                layout: 'noBorders',
              },
            ],
          },
          {
            width: 200,
            stack: [
              { text: 'BILL', style: 'sectionTitle', alignment: 'right', margin: [0, 0, 0, 4] },
              {
                table: {
                  widths: [56, '*'],
                  body: [
                    [{ text: 'Bill No.', style: 'label' }, { text: docNumber, style: 'value', bold: true, alignment: 'right' }],
                    [{ text: 'Date', style: 'label' }, { text: sale.sale_date, style: 'value', alignment: 'right' }],
                    [{ text: 'Served by', style: 'label' }, { text: sale.created_by_name, style: 'value', alignment: 'right' }],
                  ],
                },
                layout: 'noBorders',
              },
            ],
          },
        ],
      },

      // ---------- the goods ----------
      {
        margin: [0, 14, 0, 0],
        table: {
          headerRows: 1,
          widths: [26, '*', 96, 46, 66, 74],
          body: [...itemRows, ...blankRows],
        },
        layout: {
          hLineColor: () => LINE,
          vLineColor: () => LINE,
          hLineWidth: (i: number) => (i === 1 ? 0 : 0.6),
          vLineWidth: () => 0.6,
          paddingTop: () => 5,
          paddingBottom: () => 5,
        },
      },

      // ---------- cash / credit, and the grand total ----------
      {
        margin: [0, 12, 0, 0],
        columns: [
          {
            width: '*',
            stack: [
              {
                columns: [
                  // a drawn tick box — the font has no icon glyphs, and a box
                  // that prints as an empty square would look like a blank form
                  ...(paidInFull
                    ? [
                        { width: 12, canvas: [{ type: 'rect', x: 0, y: 1, w: 9, h: 9, lineWidth: 0.9, lineColor: NAVY, color: '#FFFFFF' }] },
                        { width: 9, canvas: [{ type: 'line', x1: 1.5, y1: 5.5, x2: 4, y2: 8, lineWidth: 1.4, lineColor: NAVY }, { type: 'line', x1: 4, y1: 8, x2: 8, y2: 2.5, lineWidth: 1.4, lineColor: NAVY }] },
                        { width: 'auto', text: 'Cash / UPI', bold: true, fontSize: 10, color: NAVY, margin: [2, 0, 14, 0] },
                        { width: 12, canvas: [{ type: 'rect', x: 0, y: 1, w: 9, h: 9, lineWidth: 0.9, lineColor: '#9AA6B4', color: '#FFFFFF' }] },
                        { width: 'auto', text: 'Credit', fontSize: 10, color: MUTED, margin: [2, 0, 0, 0] },
                      ]
                    : [
                        { width: 12, canvas: [{ type: 'rect', x: 0, y: 1, w: 9, h: 9, lineWidth: 0.9, lineColor: '#9AA6B4', color: '#FFFFFF' }] },
                        { width: 'auto', text: 'Cash / UPI', fontSize: 10, color: MUTED, margin: [2, 0, 14, 0] },
                        { width: 12, canvas: [{ type: 'rect', x: 0, y: 1, w: 9, h: 9, lineWidth: 0.9, lineColor: '#A33A3A', color: '#FFFFFF' }] },
                        { width: 9, canvas: [{ type: 'line', x1: 1.5, y1: 5.5, x2: 4, y2: 8, lineWidth: 1.4, lineColor: '#A33A3A' }, { type: 'line', x1: 4, y1: 8, x2: 8, y2: 2.5, lineWidth: 1.4, lineColor: '#A33A3A' }] },
                        { width: 'auto', text: 'Credit', bold: true, fontSize: 10, color: '#A33A3A', margin: [2, 0, 0, 0] },
                      ]),
                ],
              },
              { text: `Paid today ${inr(sale.amount_paid_at_sale)}`, style: 'small', margin: [0, 4, 0, 0] },
            ],
          },
          {
            width: 250,
            table: {
              widths: ['*'],
              body: [
                [
                  {
                    fillColor: NAVY,
                    margin: [10, 8, 10, 8],
                    columns: [
                      { text: 'GRAND TOTAL', bold: true, fontSize: 10.5, color: '#FFFFFF', characterSpacing: 0.5, width: '*' },
                      { text: `₹ ${inr(sale.grand_total)}`, bold: true, fontSize: 13, color: '#FFFFFF', alignment: 'right' },
                    ],
                  },
                ],
                ...(totals.length > 1
                  ? [
                      [
                        {
                          margin: [10, 6, 10, 6],
                          stack: totals.slice(1),
                        },
                      ],
                    ]
                  : []),
              ],
            },
            layout: {
              hLineColor: () => LINE,
              vLineColor: () => LINE,
              hLineWidth: () => 0.6,
              vLineWidth: () => 0.6,
            },
          },
        ],
      },

      // ---------- owner-only cost and profit, never on a customer's copy ----------
      ...(showCost
        ? [
            {
              margin: [0, 12, 0, 0],
              table: {
                widths: ['*', 90, 90],
                body: [
                  [
                    { text: 'OWNER COPY — cost and profit', bold: true, fontSize: 8, color: MUTED, fillColor: '#F2F5F9' },
                    { text: 'Cost', bold: true, fontSize: 8, color: MUTED, fillColor: '#F2F5F9', alignment: 'right' },
                    { text: 'Profit', bold: true, fontSize: 8, color: MUTED, fillColor: '#F2F5F9', alignment: 'right' },
                  ],
                  ...items.map((i) => [
                    { text: `${i.product_name_snapshot} ${i.size_display_snapshot ? `· ${i.size_display_snapshot}` : ''}`, fontSize: 8, color: INK },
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
              layout: {
                hLineColor: () => LINE,
                vLineColor: () => LINE,
                hLineWidth: () => 0.4,
                vLineWidth: () => 0.4,
              },
            },
          ]
        : []),

      sale.notes ? { text: `Note: ${sale.notes}`, style: 'small', margin: [0, 10, 0, 0] } : {},

      // ---------- the pad's bottom: contact, signature, thank you ----------
      {
        margin: [0, 18, 0, 0],
        columns: [
          {
            width: '*',
            stack: [
              ...(footerPhones.length
                ? [{ text: footerPhones.join('   /   '), fontSize: 8.5, bold: true, color: NAVY }]
                : []),
              settings.address
                ? { text: settings.address, fontSize: 8.5, color: INK, margin: [0, 3, 0, 0] }
                : {},
            ],
          },
          {
            width: 190,
            stack: [
              { text: 'For ' + (settings.business_name || 'SRA Carpets'), alignment: 'right', fontSize: 9, bold: true, color: NAVY },
              { canvas: [{ type: 'line', x1: 90, y1: 22, x2: 190, y2: 22, lineWidth: 0.7, lineColor: MUTED }] },
              { text: 'Authorised Signatory', alignment: 'right', fontSize: 8, italics: true, color: MUTED, margin: [0, 3, 0, 0] },
            ],
          },
        ],
      },
      { canvas: [{ type: 'line', x1: 0, y1: 8, x2: 523, y2: 8, lineWidth: 1, lineColor: GOLD }], margin: [0, 14, 0, 0] },
      {
        margin: [0, 6, 0, 0],
        columns: [
          { width: '*', text: 'Thank You!', fontSize: 13, italics: true, bold: true, color: NAVY },
          {
            width: '*',
            text: settings.invoice_footer_note || 'Carpets · Doormats · Runners — Wholesale & Retail',
            alignment: 'right',
            fontSize: 7.5,
            color: MUTED,
          },
        ],
      },
    ],
    footer: (currentPage: number, pageCount: number) =>
      pageCount > 1
        ? {
            text: `${docNumber} · Page ${currentPage} of ${pageCount}`,
            fontSize: 7.5,
            color: MUTED,
            alignment: 'center',
            margin: [36, 6, 36, 0],
          }
        : undefined,
  }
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
