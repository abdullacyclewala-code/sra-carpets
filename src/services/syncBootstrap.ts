import type { SraCarpetsDatabase } from '../db/dexie'
import { db, getBusinessSettings } from '../db/dexie'
import { enqueueOutbox } from './audit'
import { nowISO } from '../lib/ids'

/**
 * A device that has been used offline has rows the server has never seen:
 * the bootstrapped Main Shop, the owner account and the Walk-in Customer.
 *
 * Documents reference those rows by foreign key, so if they are missing the
 * server rejects the sale. They are not "actions" the counter performs, which
 * is why they were never in the outbox — so seed them as tier-1 items before
 * anything else is pushed.
 *
 * Idempotency keys are derived from the row id, so this is safe to call on
 * every sync: already-synced rows are recognised and skipped.
 */
export async function queueBootstrapRecords(targetDb: SraCarpetsDatabase = db): Promise<number> {
  const existingKeys = new Set(
    (await targetDb.sync_outbox.toArray()).map((o) => o.idempotency_key)
  )

  const willQueue: Array<{ actionType: string; key: string; payload: Record<string, unknown> }> = []

  const push = (actionType: string, key: string, payload: Record<string, unknown>) => {
    if (existingKeys.has(key)) return
    willQueue.push({ actionType, key, payload })
  }

  // Locations / pools
  for (const location of await targetDb.locations.toArray()) {
    push('upsert_location', `location:${location.id}`, { location })
  }
  for (const pool of await targetDb.stock_pools.toArray()) {
    push('upsert_location', `stock-pool:${pool.id}`, { stock_pool: pool })
  }

  // Staff
  for (const member of await targetDb.staff_members.toArray()) {
    push('upsert_staff', `staff:${member.id}`, { staff: member })
  }

  // Categories and products with their variants
  for (const category of await targetDb.categories.toArray()) {
    push('upsert_category', `category:${category.id}`, { category })
  }
  const variantsByProduct = new Map<string, unknown[]>()
  for (const variant of await targetDb.product_variants.toArray()) {
    const list = variantsByProduct.get(variant.product_id) ?? []
    list.push(variant)
    variantsByProduct.set(variant.product_id, list)
  }
  for (const product of await targetDb.products.toArray()) {
    push('upsert_product', `product:${product.id}`, {
      product,
      variants: variantsByProduct.get(product.id) ?? [],
    })
  }

  // Customers and suppliers
  for (const customer of await targetDb.customers.toArray()) {
    push('upsert_customer', `customer:${customer.id}`, { customer })
  }
  for (const supplier of await targetDb.suppliers.toArray()) {
    push('upsert_supplier', `supplier:${supplier.id}`, { supplier })
  }

  // Financial accounts must exist before any journal-carrying document posts.
  // They are not queued by the counter, so land them as master records.
  for (const account of await targetDb.financial_accounts.toArray()) {
    push('upsert_location', `account:${account.id}`, {
      table: 'financial_accounts',
      row: account,
    })
  }

  // The business settings carry invoice numbering and tax config. The server
  // keeps this as a key/value row in app_settings rather than its own table.
  const settings = await getBusinessSettings(targetDb)
  if (settings) {
    push('upsert_location', 'business-settings:default', {
      table: 'app_settings',
      row: {
        key: 'business_settings',
        value: settings,
        updated_at: nowISO(),
      },
    })
  }

  for (const item of willQueue) {
    await enqueueOutbox(
      { actionType: item.actionType, idempotencyKey: item.key, payload: item.payload },
      targetDb
    )
  }

  return willQueue.length
}
