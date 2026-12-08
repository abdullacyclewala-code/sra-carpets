import { describe, it, expect } from 'vitest'
import { generateInvoicePdf, pdfFontsLoaded } from '../services/invoicePdf'
import type { BusinessSettings, Sale, SaleItem } from '../types/domain'

/**
 * A bill the shop cannot hand over is worse than no bill at all. pdfmake needs
 * its fonts registered before it can draw anything; when that wiring was read
 * from the wrong object every download threw straight after the tap.
 */
const sale = {
  id: 'sale-1',
  invoice_number: 'SRA/2026-27/0001',
  local_receipt_ref: 'DEV-1-R0001',
  invoice_format: 'cash_memo',
  sale_type: 'retail',
  sale_date: '2026-12-08',
  subtotal: 1320,
  discount_total: 0,
  tax_total: 0,
  tax_enabled_snapshot: false,
  grand_total: 1320,
  total_collected: 1320,
  balance_due: 0,
  notes: null,
  status: 'posted',
} as unknown as Sale

const item = {
  id: 'item-1',
  product_name_snapshot: 'Welspun Colouring 16/24',
  sku_snapshot: 'SRA-DM-100042',
  size_display_snapshot: '16/24 in',
  qty: 1,
  sale_unit: 'piece',
  actual_unit_price: 150,
  line_total: 150,
  line_discount: 0,
  cogs_total: 110,
} as unknown as SaleItem

const settings = { invoice_prefix: 'SRA', invoice_footer_note: 'Thank you' } as unknown as BusinessSettings

describe('the bill PDF', () => {
  it('has fonts registered', () => {
    expect(pdfFontsLoaded()).toBe(true)
  })

  it('actually produces a PDF rather than throwing', async () => {
    const blob = (await generateInvoicePdf(
      { sale, items: [item], settings, counterName: 'Main Shop' },
      'blob'
    )) as Blob
    expect(blob).toBeTruthy()
    expect(blob.size).toBeGreaterThan(1000)
  }, 20000)
})
