import 'fake-indexeddb/auto'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MemoryRouter } from 'react-router-dom'
import { ensureSystemBootstrap, SYSTEM_IDS } from '../db/dexie'
import type { StaffMember } from '../types/domain'

/**
 * Both ways of adding a product to the catalogue must keep BOTH prices on the
 * product itself — the selling price and the cost — even when no stock is put
 * on the shelf in the same breath. Found by a real-browser run: the cost column
 * of Bulk Add (and the cost box of "Add one product") reached only the stock
 * lot, never the product, so the price list showed a ₹1,125 carpet at ₹0 cost.
 */

let owner: StaffMember

vi.mock('../store/appStore', () => {
  const state = {
    currentStaff: null as StaffMember | null,
    currentLocation: { id: SYSTEM_IDS.MAIN_SHOP_LOC, name: 'Main Shop' },
    toast: () => undefined,
    online: false,
  }
  const useAppStore = Object.assign(
    (sel: (s: typeof state) => unknown) => sel(state),
    { getState: () => state }
  )
  return { useAppStore, __setStaff: (s: StaffMember) => { state.currentStaff = s } }
})

import { db as realDb } from '../db/dexie'
import { BulkAdd } from '../pages/inventory/BulkAdd'
import { Inventory } from '../pages/inventory/Inventory'

beforeEach(async () => {
  realDb.close()
  await realDb.delete()
  await realDb.open()
  await ensureSystemBootstrap(realDb)
  owner = (await realDb.staff_members.get(SYSTEM_IDS.OWNER_STAFF))!
  const mod = (await import('../store/appStore')) as unknown as { __setStaff: (s: StaffMember) => void }
  mod.__setStaff(owner)
})

afterEach(() => cleanup())

describe('catalogue entry keeps both prices', () => {
  it('Bulk Add paste: the Cost column is saved on the product even with no stock', async () => {
    render(
      <MemoryRouter>
        <BulkAdd />
      </MemoryRouter>
    )
    await waitFor(() => expect(screen.getByRole('button', { name: /Paste/i })).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: /Paste/i }))
    const ta = document.querySelector('textarea') as HTMLTextAreaElement
    expect(ta).toBeTruthy()
    fireEvent.change(ta, { target: { value: 'Sparkle Carpet | Carpet | 3/5 | 1320 | 1320 | 1125 | 0' } })
    fireEvent.click(screen.getByRole('button', { name: /Import rows/i }))
    // the screen's category list arrives from a live query a beat later; a
    // human always has that beat before tapping Save
    await waitFor(() => {
      const b = screen.getByRole('button', { name: /Save all/i }) as HTMLButtonElement
      expect(b.disabled).toBe(false)
    }, { timeout: 8000 })
    await new Promise((r) => setTimeout(r, 400))
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Save all/i }))
    })
    await waitFor(async () => {
      const p = (await realDb.products.toArray()).find((x) => x.name === 'Sparkle Carpet')
      expect(p).toBeTruthy()
    }, { timeout: 8000 })
    const product = (await realDb.products.toArray()).find((x) => x.name === 'Sparkle Carpet')!
    const variant = await realDb.product_variants.where('product_id').equals(product.id).first()
    expect(variant?.retail_price).toBe(1320)
    expect(variant?.net_rate_reference).toBe(1125)
    // no stock was posted — the cost is still on the product
    expect(await realDb.stock_lots.count()).toBe(0)
  })

  it('Stock → Add one product: the cost box is saved on the product and both prices show in the list', async () => {
    render(
      <MemoryRouter>
        <Inventory />
      </MemoryRouter>
    )
    await waitFor(() => expect(screen.getByText('Stock')).toBeTruthy())
    // open the add sheet
    fireEvent.click(screen.getByLabelText('Add one product'))
    await waitFor(() => expect(screen.getByPlaceholderText('Product name')).toBeTruthy())
    fireEvent.change(screen.getByPlaceholderText('Product name'), { target: { value: 'Single Added Mat' } })
    fireEvent.change(screen.getByPlaceholderText('Retail ₹ / piece'), { target: { value: '240' } })
    fireEvent.change(screen.getByPlaceholderText('Cost ₹ each'), { target: { value: '180' } })
    await waitFor(() => {
      const b = screen.getByRole('button', { name: /Save product/i }) as HTMLButtonElement
      expect(b.disabled).toBe(false)
    }, { timeout: 8000 })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Save product/i }))
    })
    await waitFor(async () => {
      const p = (await realDb.products.toArray()).find((x) => x.name === 'Single Added Mat')
      expect(p).toBeTruthy()
    }, { timeout: 8000 })
    const product = (await realDb.products.toArray()).find((x) => x.name === 'Single Added Mat')!
    const variant = await realDb.product_variants.where('product_id').equals(product.id).first()
    expect(variant?.retail_price).toBe(240)
    expect(variant?.net_rate_reference).toBe(180)
    // the stock list now shows the row with its selling price and cost
    await waitFor(() => expect(screen.getByText('Single Added Mat')).toBeTruthy(), { timeout: 8000 })
    expect(screen.getByText('₹240')).toBeTruthy()
    expect(screen.getByText('₹180')).toBeTruthy()
  })
})
