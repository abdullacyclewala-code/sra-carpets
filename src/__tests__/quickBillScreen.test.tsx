import 'fake-indexeddb/auto'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MemoryRouter } from 'react-router-dom'
import { ensureSystemBootstrap, SYSTEM_IDS } from '../db/dexie'
import type { StaffMember } from '../types/domain'

/**
 * The quick-bill screen itself, driven the way a thumb drives it:
 * pick a saved product, add more pieces, add a brand-new product inline,
 * and bill — with the real database underneath.
 */

let owner: StaffMember

vi.mock('../store/appStore', () => {
  const state = {
    currentStaff: null as StaffMember | null,
    currentLocation: { id: SYSTEM_IDS.MAIN_SHOP_LOC, name: 'Main Shop' },
    toast: () => undefined,
    online: true,
  }
  const useAppStore = Object.assign(
    (sel: (s: typeof state) => unknown) => sel(state),
    { getState: () => state }
  )
  return { useAppStore, __setStaff: (s: StaffMember) => { state.currentStaff = s } }
})

import { db as realDb } from '../db/dexie'
import { QuickBill } from '../pages/sales/QuickBill'
import { createProduct } from '../services/catalog'
import { postOpeningStock } from '../services/stockOps'

beforeEach(async () => {
  // The screen uses the app's own database singleton, so the test does too —
  // wiped clean and bootstrapped fresh for every test. Swapping tables onto it
  // (Object.assign) would break Dexie transactions, so never do that.
  realDb.close()
  await realDb.delete()
  await realDb.open()
  await ensureSystemBootstrap(realDb)
  owner = (await realDb.staff_members.get(SYSTEM_IDS.OWNER_STAFF))!
  const mod = (await import('../store/appStore')) as unknown as { __setStaff: (s: StaffMember) => void }
  mod.__setStaff(owner)
})

afterEach(() => cleanup())

function open() {
  return render(
    <MemoryRouter>
      <QuickBill />
    </MemoryRouter>
  )
}

async function seedCatalogue() {
  const { variants } = await createProduct(
    {
      name: 'Sada Doormat',
      category_id: SYSTEM_IDS.CAT_DOORMAT,
      track_rolls: false,
      variants: [
        { size_input: '', shape: 'custom', base_unit: 'piece', default_sale_unit: 'piece', retail_price: 100, net_rate_reference: 80 },
      ],
    },
    owner,
    realDb
  )
  // zero stock on purpose — the bill must still go through
  return variants[0]
}

describe('quick bill screen — pick from the price list', () => {
  it('shows the saved product with both prices and its category chip; picking adds a line', async () => {
    await seedCatalogue()
    open()

    // category chip and the saved row appear
    await waitFor(() => expect(screen.getByText('Sada Doormat')).toBeTruthy())
    expect(screen.getByText(/Doormat · 1/)).toBeTruthy()
    expect(screen.getAllByText('₹100').length).toBeGreaterThanOrEqual(1)
    expect(screen.getByText(/cost ₹80/)).toBeTruthy()
    expect(screen.getByText(/no stock/)).toBeTruthy()

    // tap + on the row → a line appears on the bill
    fireEvent.click(screen.getByLabelText('Add Sada Doormat'))
    await waitFor(() => expect(screen.getByText('On this bill')).toBeTruthy())
    expect(screen.getAllByText('Sada Doormat').length).toBeGreaterThanOrEqual(2) // list row + bill line
    expect(screen.getAllByText(/₹100/).length).toBeGreaterThanOrEqual(1)

    // tap + twice more → quantity becomes 3
    fireEvent.click(screen.getByLabelText('One more Sada Doormat'))
    fireEvent.click(screen.getByLabelText('One more Sada Doormat'))
    const qtyInput = screen.getByLabelText('Pieces') as HTMLInputElement
    expect(qtyInput.value).toBe('3')
  })

  it('bills a picked saved product with zero stock — the bill posts and the product is not duplicated', async () => {
    const variant = await seedCatalogue()
    open()
    await waitFor(() => expect(screen.getByText('Sada Doormat')).toBeTruthy())

    fireEvent.click(screen.getByLabelText('Add Sada Doormat'))
    await waitFor(() => expect(screen.getByText('On this bill')).toBeTruthy())

    // the Bill button becomes usable: total ₹100, profit ₹20 (100 − 80)
    await waitFor(() => {
      const btn = screen.getByRole('button', { name: 'Bill' }) as HTMLButtonElement
      expect(btn.disabled).toBe(false)
    })
    expect(screen.getByText(/profit ₹20/)).toBeTruthy()

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Bill' }))
    })

    await waitFor(() => expect(screen.getByText(/Bill .* saved/)).toBeTruthy())
    const sales = await realDb.sales.toArray()
    expect(sales).toHaveLength(1)
    expect(sales[0].grand_total).toBe(100)
    expect(sales[0].total_cogs).toBe(80)
    expect(sales[0].gross_profit).toBe(20)
    const items = await realDb.sale_items.toArray()
    expect(items[0].variant_id).toBe(variant.id)
    // the saved product was reused — one product row, not two
    expect((await realDb.products.toArray()).filter((p) => p.name === 'Sada Doormat')).toHaveLength(1)
  })

  it('adds a brand-new product inline (name, selling, cost) and it is saved for the price list', async () => {
    await seedCatalogue()
    open()
    await waitFor(() => expect(screen.getByText('Sada Doormat')).toBeTruthy())

    fireEvent.click(screen.getByRole('button', { name: /Add a new product/ }))
    await waitFor(() => expect(screen.getByPlaceholderText(/Product name/)).toBeTruthy())

    fireEvent.change(screen.getByPlaceholderText(/Product name/), { target: { value: 'Fresh New Mat' } })
    fireEvent.change(screen.getByLabelText('Cost'), { target: { value: '240' } })
    fireEvent.change(screen.getByLabelText('Selling'), { target: { value: '320' } })

    // the estimate comes from the same engine as the post: ₹320, cost ₹240, profit ₹80
    await waitFor(() => expect(screen.getByText(/profit ₹80/)).toBeTruthy())
    await waitFor(() => expect((screen.getByRole('button', { name: 'Bill' }) as HTMLButtonElement).disabled).toBe(false))

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Bill' }))
    })
    await waitFor(() => expect(screen.getByText(/Bill .* saved/)).toBeTruthy())

    const product = (await realDb.products.toArray()).find((p) => p.name === 'Fresh New Mat')!
    expect(product).toBeTruthy()
    const variant = await realDb.product_variants.where('product_id').equals(product.id).first()
    expect(variant?.retail_price).toBe(320)
    expect(variant?.net_rate_reference).toBe(240)
    const sale = (await realDb.sales.toArray())[0]
    expect(sale.grand_total).toBe(320)
    expect(sale.gross_profit).toBe(80)

    // "Another bill" → the new product is now ON the price list
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Another bill/ }))
    })
    await waitFor(() => expect(screen.getByText('Fresh New Mat')).toBeTruthy())
    expect(screen.getByText(/cost ₹240/)).toBeTruthy()
  })

  it('saved and new products mix on one bill from the same screen', async () => {
    await seedCatalogue()
    open()
    await waitFor(() => expect(screen.getByText('Sada Doormat')).toBeTruthy())

    // one saved piece
    fireEvent.click(screen.getByLabelText('Add Sada Doormat'))
    await waitFor(() => expect(screen.getByText('On this bill')).toBeTruthy())

    // plus a brand-new product at ₹320 sell / ₹240 cost
    fireEvent.click(screen.getByRole('button', { name: /Add a new product/ }))
    fireEvent.change(screen.getByPlaceholderText(/Product name/), { target: { value: 'Mixed New Mat' } })
    // the new line is last, so its Cost/Selling boxes are the last ones on screen
    const costs = screen.getAllByLabelText('Cost')
    fireEvent.change(costs[costs.length - 1], { target: { value: '240' } })
    const sells = screen.getAllByLabelText('Selling')
    fireEvent.change(sells[sells.length - 1], { target: { value: '320' } })

    // ₹100 + ₹320 = ₹420; profit ₹20 + ₹80 = ₹100
    await waitFor(() => expect(screen.getByText(/profit ₹100/)).toBeTruthy())
    await waitFor(() => expect((screen.getByRole('button', { name: 'Bill' }) as HTMLButtonElement).disabled).toBe(false))

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Bill' }))
    })
    await waitFor(() => expect(screen.getByText(/Bill .* saved/)).toBeTruthy())

    const sales = await realDb.sales.toArray()
    expect(sales).toHaveLength(1)
    expect(sales[0].grand_total).toBe(420)
    expect(sales[0].total_cogs).toBe(320) // 80 + 240
    expect(sales[0].gross_profit).toBe(100)
    const items = await realDb.sale_items.where('sale_id').equals(sales[0].id).toArray()
    expect(items.map((i) => i.product_name_snapshot).sort()).toEqual(['Mixed New Mat', 'Sada Doormat'])
  })

  it('a brand-new category typed on the bill is created and the product is saved under it', async () => {
    await seedCatalogue()
    open()
    await waitFor(() => expect(screen.getByText('Sada Doormat')).toBeTruthy())

    fireEvent.click(screen.getByRole('button', { name: /Add a new product/ }))
    fireEvent.change(screen.getByPlaceholderText(/Product name/), { target: { value: 'Janamaz Soft' } })
    fireEvent.change(screen.getByLabelText('Cost'), { target: { value: '300' } })
    fireEvent.change(screen.getByLabelText('Selling'), { target: { value: '450' } })

    // choose the "＋ New category…" option and name it
    const select = screen.getByLabelText('Category') as HTMLSelectElement
    fireEvent.change(select, { target: { value: '__new__' } })
    fireEvent.change(screen.getByPlaceholderText(/New category name/), { target: { value: 'Prayer Mat' } })

    await waitFor(() => expect((screen.getByRole('button', { name: 'Bill' }) as HTMLButtonElement).disabled).toBe(false))
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Bill' }))
    })
    await waitFor(() => expect(screen.getByText(/Bill .* saved/)).toBeTruthy())

    const cats = await realDb.categories.toArray()
    const prayer = cats.find((c) => c.name === 'Prayer Mat')
    expect(prayer).toBeTruthy()
    expect(prayer?.sku_prefix).toBe('PRA')
    const product = (await realDb.products.toArray()).find((p) => p.name === 'Janamaz Soft')!
    expect(product.category_id).toBe(prayer!.id)

    // the category chip appears for the next bill
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Another bill/ }))
    })
    await waitFor(() => expect(screen.getByText(/Prayer Mat · 1/)).toBeTruthy())
  })

  it('a saved product with stock shows how many pieces come off the shelf and at what profit', async () => {
    const variant = await seedCatalogue()
    await postOpeningStock(
      { variant_id: variant.id, location_id: SYSTEM_IDS.MAIN_SHOP_LOC, qty: 5, unit: 'piece', unit_cost: 80 },
      owner,
      realDb
    )
    open()
    await waitFor(() => expect(screen.getByText('Sada Doormat')).toBeTruthy())
    expect(screen.getByText(/5 in stock/)).toBeTruthy()

    fireEvent.click(screen.getByLabelText('Add Sada Doormat'))
    await waitFor(() => expect(screen.getByText(/1 from stock/)).toBeTruthy())
    // profit for one piece at ₹80 cost off the shelf: ₹20
    expect(screen.getByText(/profit ₹20/)).toBeTruthy()
  })
})
