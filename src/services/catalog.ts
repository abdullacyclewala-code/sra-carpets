import type { SraCarpetsDatabase } from '../db/dexie'
import { db } from '../db/dexie'
import { uuid, nowISO, todayISODate } from '../lib/ids'
import { writeAudit, enqueueOutbox } from './audit'
import Decimal from 'decimal.js'
import { BusinessRuleError } from '../lib/errors'
import type {
  ProductShape,
  Category,
  Product,
  ProductPriceHistory,
  ProductVariant,
  StaffMember,
  StockUnit,
  Customer,
  Supplier,
} from '../types/domain'
import { generateSku } from './sequences'
import { getDeviceCode, SYSTEM_IDS } from '../db/dexie'
import { money, parseSizeExpression } from '../lib/sizeAndUnits'

export interface VariantInput {
  design?: string
  /** written size unit: doormats are inches (22/16), carpets are feet (2/3) */
  size_unit?: 'ft' | 'inch'
  colour?: string
  material_override?: string
  size_input?: string
  shape?: 'rectangle' | 'runner' | 'round' | 'oval' | 'custom'
  manual_area_sqft?: number | null
  base_unit: StockUnit
  default_sale_unit: StockUnit
  allowed_sale_units?: StockUnit[]
  wholesale_price?: number | null
  retail_price?: number | null
  /** e.g. 88 for "₹88 a square foot"; the piece price is derived from it */
  retail_rate_per_sqft?: number | null
  wholesale_rate_per_sqft?: number | null
  net_rate_reference?: number | null
  reorder_threshold?: number
  barcode?: string
}

export interface ProductInput {
  name: string
  category_id: string
  brand?: string
  material?: string
  description?: string
  track_rolls: boolean
  tax_rate_percent?: number
  hsn_code?: string
  variants: VariantInput[]
}

function numberOrNull(v: number | null | undefined): number | null {
  if (v === null || v === undefined || Number.isNaN(v)) return null
  if (v < 0) throw new BusinessRuleError('Prices cannot be negative.')
  return money(v)
}

/**
 * The whole retail price for one piece.
 *
 * If the owner quoted a rate per square foot, the piece price is that rate
 * times the carpet's area — ₹88/sqft on a 3×5 becomes ₹1,320 — unless they also
 * typed an explicit piece price, which wins because it is the more specific
 * instruction.
 */
function priceFor(v: VariantInput): number | null {
  const typed = numberOrNull(v.retail_price)
  const rate = numberOrNull(v.retail_rate_per_sqft)
  if (typed !== null) return typed
  if (rate === null) return null
  const parsed = v.size_input ? parseSizeExpression(v.size_input) : null
  const area = parsed?.valid ? (parsed.areaSqft ?? null) : null
  if (!area || area <= 0) return null
  return new Decimal(rate).times(area).toDecimalPlaces(2).toNumber()
}

/**
 * Section 2 — Catalogue creation with automatic permanent SKUs, one variant per
 * size, automatic area calculation, and dated price history. Missing dimensions
 * are allowed; only calculations that depend on them are blocked later.
 */
export async function createProduct(
  input: ProductInput,
  actor: StaffMember,
  targetDb: SraCarpetsDatabase = db
): Promise<{ product: Product; variants: ProductVariant[] }> {
  if (!input.name.trim()) throw new BusinessRuleError('Product name is required.')
  if (!input.variants.length) throw new BusinessRuleError('Add at least one size or variant.')

  return targetDb.transaction('rw', targetDb.tables, async () => {
    const category = await targetDb.categories.get(input.category_id)
    if (!category) throw new BusinessRuleError('Choose a valid category.', 'NOT_FOUND')
    if (actor.role !== 'owner' && actor.role !== 'manager') {
      throw new BusinessRuleError('Only the owner can add products.', 'PERMISSION')
    }

    const device = await getDeviceCode(targetDb)
    const { sku, localTempSku } = await generateSku(category.id, category.sku_prefix, device, targetDb)
    const now = nowISO()
    const product: Product = {
      id: uuid(),
      sku,
      local_temp_sku: localTempSku,
      category_id: category.id,
      name: input.name.trim(),
      brand: input.brand?.trim() || undefined,
      material: input.material?.trim() || undefined,
      description: input.description?.trim() || undefined,
      track_rolls: input.track_rolls,
      tax_rate_percent: input.tax_rate_percent ?? 0,
      hsn_code: input.hsn_code,
      is_active: true,
      created_by: actor.id,
      created_at: now,
      updated_at: now,
    }
    await targetDb.products.put(product)

    const variants: ProductVariant[] = []
    for (let i = 0; i < input.variants.length; i++) {
      const v = input.variants[i]
      if (!v.base_unit) throw new BusinessRuleError('Choose a base stock unit for every size.')
      if (!v.default_sale_unit) throw new BusinessRuleError('Choose a default sale unit for every size.')
      const allowedBase = v.allowed_sale_units?.length
        ? Array.from(new Set(v.allowed_sale_units))
        : [v.default_sale_unit]
      // A carpet quoted at ₹88 a square foot is sold both ways: the whole
      // piece, or cut to the customer's size by the square foot. Allow both so
      // the bill can follow the customer instead of refusing them.
      const quotesByArea =
        (v.retail_rate_per_sqft ?? 0) > 0 || (v.wholesale_rate_per_sqft ?? 0) > 0
      const allowed = quotesByArea
        ? Array.from(new Set([...allowedBase, 'sqft' as StockUnit]))
        : allowedBase

      const shape = v.shape ?? (input.track_rolls ? 'runner' : 'rectangle')
      const parsed = parseSizeExpression(v.size_input ?? '', shape, v.size_unit ?? 'ft', v.manual_area_sqft)
      if (!parsed.valid) {
        throw new BusinessRuleError(parsed.error ?? 'Invalid size entry.')
      }

      const variant: ProductVariant = {
        id: uuid(),
        product_id: product.id,
        variant_sku: input.variants.length === 1 ? sku : `${sku}-${String(i + 1).padStart(2, '0')}`,
        local_temp_sku: input.variants.length === 1 ? localTempSku : `${localTempSku}-${i + 1}`,
        design: v.design?.trim() || undefined,
        colour: v.colour?.trim() || undefined,
        material_override: v.material_override?.trim() || undefined,
        shape,
        width_ft: parsed.widthFt ?? null,
        length_ft: parsed.lengthFt ?? null,
        diameter_ft: parsed.diameterFt ?? null,
        area_sqft: parsed.areaSqft ?? null,
        size_display: parsed.display ?? null,
        base_unit: v.base_unit,
        default_sale_unit: v.default_sale_unit,
        allowed_sale_units: allowed,
        barcode: v.barcode?.trim() || undefined,
        net_rate_reference: numberOrNull(v.net_rate_reference),
        wholesale_price: numberOrNull(v.wholesale_price),
        retail_price: priceFor(v),
        wholesale_rate_per_sqft: numberOrNull(v.wholesale_rate_per_sqft),
        retail_rate_per_sqft: numberOrNull(v.retail_rate_per_sqft),
        reorder_threshold: v.reorder_threshold ?? 0,
        is_active: true,
        created_at: now,
        updated_at: now,
      }
      await targetDb.product_variants.put(variant)
      variants.push(variant)

      const priceRows: ProductPriceHistory[] = []
      if (variant.wholesale_price !== null) {
        priceRows.push(priceHistoryRow(variant.id, 'wholesale', v.base_unit, null, variant.wholesale_price ?? null, actor, now, 'Opening price'))
      }
      if (variant.retail_price !== null) {
        priceRows.push(priceHistoryRow(variant.id, 'retail', v.base_unit, null, variant.retail_price ?? null, actor, now, 'Opening suggested retail price'))
      }
      if (variant.net_rate_reference !== null) {
        priceRows.push(priceHistoryRow(variant.id, 'net_rate', v.base_unit, null, variant.net_rate_reference ?? null, actor, now, 'Reference cost at creation'))
      }
      if (priceRows.length) await targetDb.product_prices.bulkPut(priceRows)
    }

    await writeAudit(
      {
        action: 'product.created',
        entityType: 'product',
        entityId: product.id,
        actor,
        newValues: { sku: product.sku, name: product.name, variants: variants.length },
      },
      targetDb
    )
    await enqueueOutbox(
      {
        actionType: 'upsert_product',
        idempotencyKey: `product:${product.id}`,
        payload: { product, variants },
      },
      targetDb
    )

    return { product, variants }
  })
}

function priceHistoryRow(
  variantId: string,
  priceType: 'wholesale' | 'retail' | 'net_rate',
  unit: StockUnit,
  oldPrice: number | null,
  newPrice: number | null,
  actor: StaffMember,
  effectiveFrom: string,
  reason?: string
): ProductPriceHistory {
  return {
    id: uuid(),
    variant_id: variantId,
    price_type: priceType,
    unit,
    old_price: oldPrice,
    new_price: newPrice,
    effective_from: effectiveFrom,
    reason,
    changed_by: actor.id,
    changed_by_name: actor.full_name,
    created_at: nowISO(),
  }
}

/**
 * Section 3.2 — Price change with dated history. Past bills are snapshots and are
 * never touched; only future bills use the new value.
 */
export async function changeVariantPrice(
  input: {
    variant_id: string
    price_type: 'wholesale' | 'retail' | 'net_rate'
    new_price: number | null
    reason?: string
  },
  actor: StaffMember,
  targetDb: SraCarpetsDatabase = db
): Promise<ProductPriceHistory> {
  if (actor.role !== 'owner' && actor.role !== 'manager') {
    throw new BusinessRuleError('Only the owner can change master prices.', 'PERMISSION')
  }
  if (input.new_price !== null && (input.new_price < 0 || Number.isNaN(input.new_price))) {
    throw new BusinessRuleError('Price must be zero or a positive amount.')
  }
  return targetDb.transaction('rw', targetDb.tables, async () => {
    const variant = await targetDb.product_variants.get(input.variant_id)
    if (!variant) throw new BusinessRuleError('Variant not found.', 'NOT_FOUND')
    const oldValue =
      input.price_type === 'wholesale'
        ? variant.wholesale_price
        : input.price_type === 'retail'
          ? variant.retail_price
          : variant.net_rate_reference
    const now = nowISO()

    // Close the currently effective history row
    const previousRows = await targetDb.product_prices
      .where({ variant_id: variant.id, price_type: input.price_type })
      .toArray()
    const open = previousRows.find((r) => !r.effective_to)
    if (open) {
      await targetDb.product_prices.put({ ...open, effective_to: now })
    }

    const row = priceHistoryRow(
      variant.id,
      input.price_type,
      variant.base_unit,
      oldValue ?? null,
      input.new_price,
      actor,
      now,
      input.reason
    )
    await targetDb.product_prices.put(row)

    const updated: ProductVariant = {
      ...variant,
      wholesale_price: input.price_type === 'wholesale' ? input.new_price : variant.wholesale_price,
      retail_price: input.price_type === 'retail' ? input.new_price : variant.retail_price,
      net_rate_reference: input.price_type === 'net_rate' ? input.new_price : variant.net_rate_reference,
      updated_at: now,
    }
    await targetDb.product_variants.put(updated)

    await writeAudit(
      {
        action: 'price.changed',
        entityType: 'product_variant',
        entityId: variant.id,
        actor,
        oldValues: { price_type: input.price_type, price: oldValue },
        newValues: { price_type: input.price_type, price: input.new_price },
        reason: input.reason,
      },
      targetDb
    )
    await enqueueOutbox(
      {
        actionType: 'upsert_product',
        idempotencyKey: `price:${row.id}`,
        payload: { variant: updated, price_history: row },
      },
      targetDb
    )
    return row
  })
}

export async function createCategory(
  input: { name: string; sku_prefix: string; default_base_unit: StockUnit },
  actor: StaffMember,
  targetDb: SraCarpetsDatabase = db
): Promise<Category> {
  if (actor.role !== 'owner') throw new BusinessRuleError('Only the owner can manage categories.', 'PERMISSION')
  const prefix = input.sku_prefix.trim().toUpperCase()
  if (!/^[A-Z]{2,4}$/.test(prefix)) {
    throw new BusinessRuleError('SKU prefix must be 2–4 letters (for example CAR, DM, RN).')
  }
  const existing = await targetDb.categories.where('sku_prefix').equals(prefix).first()
  if (existing) throw new BusinessRuleError(`Category prefix ${prefix} is already used.`, 'CONFLICT')
  const category: Category = {
    id: uuid(),
    name: input.name.trim(),
    sku_prefix: prefix,
    default_base_unit: input.default_base_unit,
    sort_order: ((await targetDb.categories.count()) + 1) * 10,
    is_active: true,
    created_at: nowISO(),
  }
  await targetDb.categories.put(category)
  await writeAudit(
    { action: 'category.created', entityType: 'category', entityId: category.id, actor, newValues: { name: category.name } },
    targetDb
  )
  await enqueueOutbox(
    { actionType: 'upsert_category', idempotencyKey: `category:${category.id}`, payload: { category } },
    targetDb
  )
  return category
}

export async function createCustomer(
  input: {
    name?: string
    phone?: string
    address?: string
    city?: string
    customer_type?: 'retail' | 'wholesale' | 'both'
    gstin?: string
    notes?: string
  },
  actor: StaffMember,
  targetDb: SraCarpetsDatabase = db
): Promise<Customer> {
  const name = input.name?.trim() ?? ''
  const incomplete = !name || !input.phone?.trim()
  const customer: Customer = {
    id: uuid(),
    is_walk_in: false,
    name: name || 'Unnamed customer (complete later)',
    phone: input.phone?.trim() || undefined,
    address: input.address?.trim() || undefined,
    city: input.city?.trim() || undefined,
    customer_type: input.customer_type ?? 'retail',
    gstin: input.gstin?.trim() || undefined,
    is_profile_incomplete: incomplete,
    opening_balance: 0,
    notes: input.notes,
    is_active: true,
    created_by: actor.id,
    created_at: nowISO(),
    updated_at: nowISO(),
  }
  await targetDb.customers.put(customer)
  await writeAudit(
    {
      action: 'customer.created',
      entityType: 'customer',
      entityId: customer.id,
      actor,
      newValues: { name: customer.name, phone: customer.phone, incomplete },
    },
    targetDb
  )
  await enqueueOutbox(
    { actionType: 'upsert_customer', idempotencyKey: `customer:${customer.id}`, payload: { customer } },
    targetDb
  )
  return customer
}

export async function updateCustomer(
  customerId: string,
  patch: Partial<Customer>,
  actor: StaffMember,
  targetDb: SraCarpetsDatabase = db
): Promise<Customer> {
  const existing = await targetDb.customers.get(customerId)
  if (!existing) throw new BusinessRuleError('Customer not found.', 'NOT_FOUND')
  if (existing.is_walk_in) throw new BusinessRuleError('The Walk-in Customer record is fixed and cannot be edited.', 'IMMUTABLE')
  const now = nowISO()
  const merged: Customer = {
    ...existing,
    ...patch,
    id: existing.id,
    is_walk_in: false,
    updated_at: now,
  }
  merged.is_profile_incomplete = !merged.name?.trim() || !merged.phone?.trim() || /unnamed/i.test(merged.name)
  await targetDb.customers.put(merged)
  await writeAudit(
    {
      action: 'customer.updated',
      entityType: 'customer',
      entityId: merged.id,
      actor,
      oldValues: { name: existing.name, phone: existing.phone },
      newValues: { name: merged.name, phone: merged.phone },
    },
    targetDb
  )
  await enqueueOutbox(
    { actionType: 'upsert_customer', idempotencyKey: `customer-update:${merged.id}:${now}`, payload: { customer: merged } },
    targetDb
  )
  return merged
}

export async function createSupplier(
  input: { name?: string; phone?: string; email?: string; address?: string; gstin?: string; notes?: string },
  actor: StaffMember,
  targetDb: SraCarpetsDatabase = db
): Promise<Supplier> {
  const supplier: Supplier = {
    id: uuid(),
    is_unknown_placeholder: false,
    name: input.name?.trim() || 'Unnamed supplier (complete later)',
    phone: input.phone?.trim() || undefined,
    email: input.email?.trim() || undefined,
    address: input.address?.trim() || undefined,
    gstin: input.gstin?.trim() || undefined,
    notes: input.notes,
    is_active: true,
    created_at: nowISO(),
    updated_at: nowISO(),
  }
  await targetDb.suppliers.put(supplier)
  await writeAudit(
    { action: 'supplier.created', entityType: 'supplier', entityId: supplier.id, actor, newValues: { name: supplier.name } },
    targetDb
  )
  await enqueueOutbox(
    { actionType: 'upsert_supplier', idempotencyKey: `supplier:${supplier.id}`, payload: { supplier } },
    targetDb
  )
  return supplier
}

export async function updateSupplier(
  supplierId: string,
  patch: Partial<Supplier>,
  actor: StaffMember,
  targetDb: SraCarpetsDatabase = db
): Promise<Supplier> {
  const existing = await targetDb.suppliers.get(supplierId)
  if (!existing) throw new BusinessRuleError('Supplier not found.', 'NOT_FOUND')
  if (existing.is_unknown_placeholder) {
    throw new BusinessRuleError('The unknown-supplier placeholder is fixed. Create a real supplier and link the purchase.', 'IMMUTABLE')
  }
  const merged: Supplier = { ...existing, ...patch, id: existing.id, updated_at: nowISO() }
  await targetDb.suppliers.put(merged)
  await writeAudit(
    { action: 'supplier.updated', entityType: 'supplier', entityId: merged.id, actor, oldValues: { ...existing }, newValues: { ...merged } },
    targetDb
  )
  return merged
}

/** Creates the two seeded paid-in accounts for a new counter (cash drawer + UPI + bank). */
export async function createCounterLocation(
  input: {
    name: string
    code: string
    stock_mode: 'independent' | 'shared_pool'
    stock_pool_id?: string | null
    address?: string
    phone?: string
  },
  actor: StaffMember,
  targetDb: SraCarpetsDatabase = db
): Promise<{ locationId: string }> {
  if (actor.role !== 'owner') throw new BusinessRuleError('Only the owner can add counters.', 'PERMISSION')
  return targetDb.transaction('rw', targetDb.tables, async () => {
    const settingsRow = await targetDb.app_meta.get('business_settings')
    const prefix = (settingsRow?.value as { invoice_prefix?: string } | undefined)?.invoice_prefix ?? 'SRA'
    const now = nowISO()
    const locationId = uuid()
    const safeCode = input.code.trim().toUpperCase()

    const cashId = uuid()
    const upiId = uuid()
    const bankId = uuid()
    await targetDb.financial_accounts.bulkPut([
      {
        id: cashId,
        code: `${safeCode}-CASH`,
        name: `${input.name} Cash Drawer`,
        account_type: 'cash_drawer',
        location_id: locationId,
        is_payment_account: true,
        is_active: true,
        created_at: now,
      },
      {
        id: upiId,
        code: `${safeCode}-UPI`,
        name: `${input.name} UPI Account`,
        account_type: 'upi',
        location_id: null,
        is_payment_account: true,
        is_active: true,
        created_at: now,
      },
      {
        id: bankId,
        code: `${safeCode}-BANK`,
        name: `${input.name} Bank Account`,
        account_type: 'bank',
        location_id: null,
        is_payment_account: true,
        is_active: true,
        created_at: now,
      },
    ])

    await targetDb.locations.put({
      id: locationId,
      code: safeCode,
      name: input.name.trim(),
      location_type: 'counter',
      stock_mode: input.stock_mode,
      stock_pool_id: input.stock_mode === 'shared_pool' ? (input.stock_pool_id ?? null) : null,
      address: input.address?.trim() || undefined,
      phone: input.phone?.trim() || undefined,
      default_cash_account_id: cashId,
      default_upi_account_id: upiId,
      default_bank_account_id: bankId,
      is_active: true,
      created_at: now,
    })

    if (actor.id) {
      // Owner keeps access to every new counter by default.
      await targetDb.staff_counter_assignments.put({
        id: uuid(),
        staff_id: actor.id,
        location_id: locationId,
        is_primary: false,
        assigned_at: now,
      })
    }

    await writeAudit(
      {
        action: 'location.created',
        entityType: 'location',
        entityId: locationId,
        actor,
        newValues: { name: input.name, code: safeCode, stock_mode: input.stock_mode },
      },
      targetDb
    )
    await enqueueOutbox(
      {
        actionType: 'upsert_location',
        idempotencyKey: `location:${locationId}`,
        // The server upserts `row`, so a flattened stub is rejected as an
        // unrecognised master record. Send the row it can actually write.
        payload: {
          table: 'locations',
          row: {
            id: locationId,
            code: safeCode,
            name: input.name.trim(),
            location_type: 'counter',
            stock_mode: input.stock_mode,
            stock_pool_id: input.stock_mode === 'shared_pool' ? (input.stock_pool_id ?? null) : null,
            default_cash_account_id: cashId,
            default_upi_account_id: upiId,
            default_bank_account_id: bankId,
            is_active: true,
            created_at: now,
            updated_at: now,
          },
        },
      },
      targetDb
    )
    void prefix
    return { locationId }
  })
}

export async function createStockPool(
  input: { name: string; description?: string },
  actor: StaffMember,
  targetDb: SraCarpetsDatabase = db
): Promise<string> {
  if (actor.role !== 'owner') throw new BusinessRuleError('Only the owner can manage stock pools.', 'PERMISSION')
  const id = uuid()
  await targetDb.stock_pools.put({
    id,
    name: input.name.trim(),
    description: input.description?.trim() || undefined,
    is_active: true,
    created_at: nowISO(),
  })
  await writeAudit(
    { action: 'stock_pool.created', entityType: 'stock_pool', entityId: id, actor, newValues: { name: input.name } },
    targetDb
  )
  return id
}

export async function createStaff(
  input: {
    full_name: string
    role: 'owner' | 'employee'
    pin_code: string
    phone?: string
    location_ids: string[]
    max_discount_percent?: number
    max_price_floor_percent?: number
    allow_credit_sale?: boolean
    allow_return_approval?: boolean
  },
  actor: StaffMember,
  targetDb: SraCarpetsDatabase = db
): Promise<string> {
  if (actor.role !== 'owner') throw new BusinessRuleError('Only the owner can add employees.', 'PERMISSION')
  if (!/^\d{4}$/.test(input.pin_code)) throw new BusinessRuleError('PIN must be exactly 4 digits.')
  if (!input.full_name.trim()) throw new BusinessRuleError('Employee name is required.')
  if (input.role === 'employee' && input.location_ids.length === 0) {
    throw new BusinessRuleError('Assign at least one counter to the employee.')
  }
  const activeStaff = await targetDb.staff_members.toArray()
  const duplicatePin = activeStaff.find((s) => s.pin_code === input.pin_code)
  if (duplicatePin) {
    throw new BusinessRuleError(
      `PIN ${input.pin_code} is already used by ${duplicatePin.full_name}. Every person needs a unique PIN for the counter switch.`
    )
  }
  const staffId = uuid()
  const now = nowISO()
  await targetDb.staff_members.put({
    id: staffId,
    full_name: input.full_name.trim(),
    role: input.role,
    phone: input.phone?.trim() || undefined,
    pin_code: input.pin_code,
    is_active: true,
    created_at: now,
    updated_at: now,
  })
  await targetDb.staff_limits.put({
    id: uuid(),
    staff_id: staffId,
    max_discount_percent: input.max_discount_percent ?? 0,
    max_price_floor_percent: input.max_price_floor_percent ?? 0,
    allow_credit_sale: input.allow_credit_sale ?? false,
    allow_return_approval: input.allow_return_approval ?? false,
    updated_by: actor.id,
    updated_at: now,
  })
  for (let i = 0; i < input.location_ids.length; i++) {
    await targetDb.staff_counter_assignments.put({
      id: uuid(),
      staff_id: staffId,
      location_id: input.location_ids[i],
      is_primary: i === 0,
      assigned_at: now,
    })
  }
  await writeAudit(
    {
      action: 'staff.created',
      entityType: 'staff_member',
      entityId: staffId,
      actor,
      newValues: { name: input.full_name, role: input.role, counters: input.location_ids },
    },
    targetDb
  )
  await enqueueOutbox(
    {
      actionType: 'upsert_staff',
      idempotencyKey: `staff:${staffId}`,
      // Same trap as locations: the server reads `row`.
      payload: {
        table: 'staff_members',
        row: {
          id: staffId,
          full_name: input.full_name.trim(),
          is_active: true,
          created_at: now,
          updated_at: now,
        },
      },
    },
    targetDb
  )
  return staffId
}

export async function updateStaffLimits(
  staffId: string,
  limits: {
    max_discount_percent: number
    max_price_floor_percent: number
    allow_credit_sale: boolean
    allow_return_approval?: boolean
    /** this employee's own counter-profit rule; null means "use the shop default" */
    counter_profit_mode?: 'manual' | 'percent' | null
    counter_profit_percent?: number | null
  },
  actor: StaffMember,
  targetDb: SraCarpetsDatabase = db
): Promise<void> {
  if (actor.role !== 'owner') throw new BusinessRuleError('Only the owner can change employee limits.', 'PERMISSION')
  const existing = await targetDb.staff_limits.where('staff_id').equals(staffId).first()
  const now = nowISO()
  const before = existing ? { ...existing } : null
  const row = {
    id: existing?.id ?? uuid(),
    staff_id: staffId,
    max_discount_percent: Math.max(0, limits.max_discount_percent),
    max_price_floor_percent: Math.max(0, limits.max_price_floor_percent),
    allow_credit_sale: limits.allow_credit_sale,
    allow_return_approval: limits.allow_return_approval ?? existing?.allow_return_approval ?? false,
    counter_profit_mode:
      limits.counter_profit_mode === undefined
        ? existing?.counter_profit_mode ?? null
        : limits.counter_profit_mode,
    counter_profit_percent:
      limits.counter_profit_percent === undefined
        ? existing?.counter_profit_percent ?? null
        : limits.counter_profit_percent,
    updated_by: actor.id,
    updated_at: now,
  }
  await targetDb.staff_limits.put(row)
  await writeAudit(
    {
      action: 'staff.limits_updated',
      entityType: 'staff_limit',
      entityId: row.id,
      actor,
      newValues: { ...row },
    },
    targetDb
  )
  void before
}

export async function setStaffActive(
  staffId: string,
  isActive: boolean,
  actor: StaffMember,
  targetDb: SraCarpetsDatabase = db
): Promise<void> {
  if (actor.role !== 'owner') throw new BusinessRuleError('Only the owner can disable or enable employees.', 'PERMISSION')
  const staff = await targetDb.staff_members.get(staffId)
  if (!staff) throw new BusinessRuleError('Employee not found.', 'NOT_FOUND')
  if (staff.role === 'owner') throw new BusinessRuleError('The owner account cannot be disabled.', 'PERMISSION')
  await targetDb.staff_members.put({ ...staff, is_active: isActive, updated_at: nowISO() })
  await writeAudit(
    {
      action: isActive ? 'staff.enabled' : 'staff.disabled',
      entityType: 'staff_member',
      entityId: staffId,
      actor,
      oldValues: { is_active: staff.is_active },
      newValues: { is_active: isActive },
    },
    targetDb
  )
  await enqueueOutbox(
    {
      actionType: 'upsert_staff',
      idempotencyKey: `staff-status:${staffId}:${nowISO()}`,
      payload: { table: 'staff_members', row: { id: staffId, is_active: isActive, updated_at: nowISO() } },
    },
    targetDb
  )
}

export async function assignStaffCounter(
  staffId: string,
  locationId: string,
  isPrimary: boolean,
  actor: StaffMember,
  targetDb: SraCarpetsDatabase = db
): Promise<void> {
  if (actor.role !== 'owner') throw new BusinessRuleError('Only the owner can assign counters.', 'PERMISSION')
  const existing = await targetDb.staff_counter_assignments
    .where('[staff_id+location_id]')
    .equals([staffId, locationId])
    .first()
  if (existing) {
    if (isPrimary) {
      await targetDb.staff_counter_assignments.put({ ...existing, is_primary: true })
    }
    return
  }
  if (isPrimary) {
    const all = await targetDb.staff_counter_assignments.where('staff_id').equals(staffId).toArray()
    for (const a of all) await targetDb.staff_counter_assignments.put({ ...a, is_primary: false })
  }
  await targetDb.staff_counter_assignments.put({
    id: uuid(),
    staff_id: staffId,
    location_id: locationId,
    is_primary: isPrimary,
    assigned_at: nowISO(),
  })
  await writeAudit(
    { action: 'staff.counter_assigned', entityType: 'staff_counter_assignment', entityId: `${staffId}:${locationId}`, actor, newValues: { staffId, locationId, isPrimary } },
    targetDb
  )
}

export async function removeStaffCounter(
  staffId: string,
  locationId: string,
  actor: StaffMember,
  targetDb: SraCarpetsDatabase = db
): Promise<void> {
  if (actor.role !== 'owner') throw new BusinessRuleError('Only the owner can change counter assignments.', 'PERMISSION')
  const existing = await targetDb.staff_counter_assignments
    .where('[staff_id+location_id]')
    .equals([staffId, locationId])
    .first()
  if (existing) {
    await targetDb.staff_counter_assignments.delete(existing.id)
    await writeAudit(
      { action: 'staff.counter_removed', entityType: 'staff_counter_assignment', entityId: existing.id, actor, oldValues: { staffId, locationId } },
      targetDb
    )
  }
}

export const DEFAULT_OWNER = SYSTEM_IDS.OWNER_STAFF

export function makeVariantLabel(variant: ProductVariant, product?: Product): string {
  const parts = [product?.name ?? 'Product']
  if (variant.design) parts.push(variant.design)
  if (variant.colour) parts.push(variant.colour)
  if (variant.size_display) parts.push(variant.size_display)
  return parts.join(' · ')
}

export function today(): string {
  return todayISODate()
}

/**
 * Correct a product or one of its sizes after it was saved.
 *
 * Renaming is a correction, not a new product: past bills keep their own
 * snapshots of the name, size and price, so nothing historical moves. Only
 * future bills see the corrected details. The price change goes through
 * changeVariantPrice so it lands in the dated price history like every other.
 */
export async function updateProduct(
  input: {
    product_id: string
    name?: string
    category_id?: string
    is_active?: boolean
    variants?: Array<{
      id: string
      size_input?: string
      shape?: ProductShape
      manual_area_sqft?: number | null
      retail_price?: number | null
      retail_rate_per_sqft?: number | null
      wholesale_price?: number | null
      net_rate_reference?: number | null
      reorder_threshold?: number
    }>
  },
  actor: StaffMember,
  targetDb: SraCarpetsDatabase = db
): Promise<{ product: Product; variants: ProductVariant[] }> {
  if (actor.role !== 'owner' && actor.role !== 'manager') {
    throw new BusinessRuleError('Only the owner can edit products.', 'PERMISSION')
  }

  return targetDb.transaction('rw', targetDb.tables, async () => {
    const product = await targetDb.products.get(input.product_id)
    if (!product) throw new BusinessRuleError('That product no longer exists.', 'NOT_FOUND')

    const now = nowISO()
    const before = { name: product.name, category_id: product.category_id }

    const nextName = input.name?.trim()
    if (nextName !== undefined && !nextName) throw new BusinessRuleError('The name cannot be empty.')

    if (input.category_id && input.category_id !== product.category_id) {
      const category = await targetDb.categories.get(input.category_id)
      if (!category) throw new BusinessRuleError('Choose a valid category.', 'NOT_FOUND')
    }

    const updatedProduct: Product = {
      ...product,
      name: nextName || product.name,
      category_id: input.category_id ?? product.category_id,
      is_active: input.is_active ?? product.is_active,
      updated_at: now,
    }
    await targetDb.products.put(updatedProduct)

    const updatedVariants: ProductVariant[] = []
    for (const change of input.variants ?? []) {
      const variant = await targetDb.product_variants.get(change.id)
      if (!variant) throw new BusinessRuleError('That size no longer exists.', 'NOT_FOUND')

      const next: ProductVariant = { ...variant, updated_at: now }

      // Size correction: re-parse only when the numbers really changed. Saving a
      // bill price must never quietly rewrite how a size is printed, and a name
      // or price edit leaves the size exactly as the shop wrote it.
      if (change.size_input !== undefined && change.size_input.trim() !== '') {
        const shape = change.shape ?? variant.shape
        const parsed = parseSizeExpression(change.size_input, shape, 'ft', change.manual_area_sqft)
        if (!parsed.valid) throw new BusinessRuleError(parsed.error ?? 'Invalid size entry.')

        const sameArea =
          (parsed.areaSqft ?? null) === (variant.area_sqft ?? null) &&
          (parsed.widthFt ?? null) === (variant.width_ft ?? null) &&
          (parsed.lengthFt ?? null) === (variant.length_ft ?? null) &&
          (parsed.diameterFt ?? null) === (variant.diameter_ft ?? null)

        if (!sameArea) {
          next.shape = shape
          next.width_ft = parsed.widthFt ?? null
          next.length_ft = parsed.lengthFt ?? null
          next.diameter_ft = parsed.diameterFt ?? null
          next.area_sqft = parsed.areaSqft ?? null
        }
        // keep the shop's own wording unless the display is empty
        if (!variant.size_display) next.size_display = parsed.display ?? null
      }

      // price corrections go through the dated history, never straight onto the row
      if (change.retail_price !== undefined) {
        const value = numberOrNull(change.retail_price)
        if (value !== null && value !== variant.retail_price) {
          const row = priceHistoryRow(variant.id, 'retail', variant.base_unit, variant.retail_price ?? null, value, actor, now, 'Price corrected')
          await targetDb.product_prices.put(row)
        }
        next.retail_price = value
      }
      if (change.retail_rate_per_sqft !== undefined) {
        next.retail_rate_per_sqft = numberOrNull(change.retail_rate_per_sqft)
      }
      if (change.wholesale_price !== undefined) {
        const value = numberOrNull(change.wholesale_price)
        if (value !== null && value !== variant.wholesale_price) {
          const row = priceHistoryRow(variant.id, 'wholesale', variant.base_unit, variant.wholesale_price ?? null, value, actor, now, 'Price corrected')
          await targetDb.product_prices.put(row)
        }
        next.wholesale_price = value
      }
      if (change.net_rate_reference !== undefined) {
        // The paid price is what future profit is measured against — and the
        // goods on the shelf carry that price in their lot, which is what the
        // Stock screen actually reads. Correct both, or the change is invisible.
        const newCost = numberOrNull(change.net_rate_reference)
        if (newCost !== null && newCost !== variant.net_rate_reference) {
          const rows = priceHistoryRow(
            variant.id,
            'net_rate',
            variant.base_unit,
            variant.net_rate_reference ?? null,
            newCost,
            actor,
            now,
            'Cost corrected'
          )
          await targetDb.product_prices.put(rows)

          // opening and hand-adjusted lots are simple: one price, no freight to
          // re-allocate. Purchase lots keep their own landed cost.
          const lots = await targetDb.stock_lots.where('variant_id').equals(variant.id).toArray()
          for (const lot of lots) {
            if (lot.source_type !== 'opening' && lot.source_type !== 'adjustment') continue
            if ((lot.remaining_qty ?? 0) <= 0) continue
            const freight = lot.freight_allocated_per_unit ?? 0
            await targetDb.stock_lots.put({
              ...lot,
              unit_cost: newCost,
              landed_unit_cost: newCost + freight,
            })
          }
        }
        next.net_rate_reference = newCost
      }
      if (change.reorder_threshold !== undefined) {
        next.reorder_threshold = change.reorder_threshold
      }

      await targetDb.product_variants.put(next)
      updatedVariants.push(next)
    }

    const allVariants = await targetDb.product_variants.where('product_id').equals(product.id).toArray()

    await writeAudit(
      {
        action: 'product.updated',
        entityType: 'product',
        entityId: product.id,
        actor,
        oldValues: before,
        newValues: {
          name: updatedProduct.name,
          category_id: updatedProduct.category_id,
          sizesTouched: updatedVariants.length,
        },
      },
      targetDb
    )
    // A correction is its own event. The payload carries the whole current row,
    // so the server upserts the newest state under a key that has not been used.
    await enqueueOutbox(
      {
        actionType: 'upsert_product',
        idempotencyKey: `product-edit:${product.id}:${uuid()}`,
        payload: { product: updatedProduct, variants: allVariants },
      },
      targetDb
    )

    return { product: updatedProduct, variants: allVariants }
  })
}
