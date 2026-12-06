import pdfMake from 'pdfmake/build/pdfmake'
import pdfFonts from 'pdfmake/build/vfs_fonts'
import type { BusinessSettings, Sale, SaleItem } from '../types/domain'
import { formatINR } from '../lib/sizeAndUnits'

interface PdfMakeLike {
  vfs?: Record<string, string>
  createPdf: (definition: object) => {
    download: (filename?: string) => void
    open: () => void
    getBlob: (cb: (blob: Blob) => void) => void
  }
}

const pdfMakeTyped = pdfMake as unknown as PdfMakeLike
const fontsTyped = (pdfFonts as unknown as { pdfMake?: { vfs: Record<string, string> } }).pdfMake
if (fontsTyped?.vfs) pdfMakeTyped.vfs = fontsTyped.vfs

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

export function generateInvoicePdf(input: InvoiceRenderInput, action: PdfAction = 'download'): Promise<Blob | void> {
  const def = buildDocDefinition(input)
  const pdf = pdfMakeTyped.createPdf(def)
  if (action === 'download') {
    pdf.download(`${input.sale.invoice_number?.replace(/[\\/]/g, '-') ?? input.sale.local_receipt_ref}.pdf`)
    return Promise.resolve()
  }
  if (action === 'open') {
    pdf.open()
    return Promise.resolve()
  }
  return new Promise((resolve) => {
    pdf.getBlob((blob) => resolve(blob))
  })
}
