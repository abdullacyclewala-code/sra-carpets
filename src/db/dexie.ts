import Dexie, { type Table } from 'dexie'
import type {
  ApprovalRequest,
  AuditLog,
  BackupLog,
  BusinessSettings,
  CashHandover,
  CashMovement,
  CashSession,
  Category,
  Customer,
  CounterDay,
  CounterOpeningValue,
  CounterValueMove,
  QuickPendingProduct,
  CustomerPriceRule,
  Expense,
  ExpenseCategory,
  FinancialAccount,
  JournalEntry,
  JournalLine,
  Location,
  Payment,
  PaymentAllocation,
  Product,
  ProductPriceHistory,
  ProductVariant,
  Purchase,
  PurchaseItem,
  PurchaseReturn,
  Roll,
  RollCut,
  Sale,
  SaleItem,
  SaleItemCostLot,
  SalePayment,
  SalesReturn,
  SalesReturnItem,
  StaffCounterAssignment,
  StaffLimit,
  StaffMember,
  StockAdjustment,
  StockBalance,
  StockCount,
  StockLot,
  StockMovement,
  StockPool,
  StockTransfer,
  StockTransferItem,
  Supplier,
  SupplierPriceHistory,
  SyncConflict,
  SyncOutboxItem,
} from '../types/domain'

export interface AppMetaRow {
  key: string
  value: unknown
  updated_at: string
}

export interface LocalSequenceRow {
  key: string
  current: number
}

/** Maps temporary local identifiers to the permanent server identifiers after sync. */
export interface IdMapRow {
  key: string // e.g. "sku:TMP-DEV-R0001" or "invoice:DEV01-R0001"
  local_value: string
  server_value: string
  mapped_at: string
}

export class SraCarpetsDatabase extends Dexie {
  staff_members!: Table<StaffMember, string>
  staff_limits!: Table<StaffLimit, string>
  staff_counter_assignments!: Table<StaffCounterAssignment, string>
  stock_pools!: Table<StockPool, string>
  locations!: Table<Location, string>
  categories!: Table<Category, string>
  products!: Table<Product, string>
  product_variants!: Table<ProductVariant, string>
  product_prices!: Table<ProductPriceHistory, string>
  customers!: Table<Customer, string>
  customer_price_rules!: Table<CustomerPriceRule, string>
  suppliers!: Table<Supplier, string>
  stock_balances!: Table<StockBalance, string>
  stock_lots!: Table<StockLot, string>
  rolls!: Table<Roll, string>
  roll_cuts!: Table<RollCut, string>
  stock_movements!: Table<StockMovement, string>
  stock_transfers!: Table<StockTransfer, string>
  stock_transfer_items!: Table<StockTransferItem, string>
  stock_counts!: Table<StockCount, string>
  stock_adjustments!: Table<StockAdjustment, string>
  financial_accounts!: Table<FinancialAccount, string>
  expense_categories!: Table<ExpenseCategory, string>
  journal_entries!: Table<JournalEntry, string>
  journal_lines!: Table<JournalLine, string>
  cash_sessions!: Table<CashSession, string>
  cash_movements!: Table<CashMovement, string>
  cash_handovers!: Table<CashHandover, string>
  purchases!: Table<Purchase, string>
  purchase_items!: Table<PurchaseItem, string>
  supplier_price_history!: Table<SupplierPriceHistory, string>
  purchase_returns!: Table<PurchaseReturn, string>
  sales!: Table<Sale, string>
  sale_items!: Table<SaleItem, string>
  sale_item_cost_lots!: Table<SaleItemCostLot, string>
  payments!: Table<Payment, string>
  payment_allocations!: Table<PaymentAllocation, string>
  sale_payments!: Table<SalePayment, string>
  sales_returns!: Table<SalesReturn, string>
  sales_return_items!: Table<SalesReturnItem, string>
  expenses!: Table<Expense, string>
  approval_requests!: Table<ApprovalRequest, string>
  audit_logs!: Table<AuditLog, string>
  sync_outbox!: Table<SyncOutboxItem, string>
  sync_conflicts!: Table<SyncConflict, string>
  sync_checkpoints!: Table<{ table_name: string; last_pulled_at: string; rows_pulled: number }, string>
  backup_logs!: Table<BackupLog, string>
  app_meta!: Table<AppMetaRow, string>
  sequences!: Table<LocalSequenceRow, string>
  id_map!: Table<IdMapRow, string>
  counter_days!: Table<CounterDay, string>
  counter_opening_values!: Table<CounterOpeningValue, string>
  counter_value_moves!: Table<CounterValueMove, string>
  quick_pending!: Table<QuickPendingProduct, string>

  constructor(name = 'SraCarpetsDB_v23') {
    super(name)
    this.version(1).stores(SCHEMA_V1)
    this.version(2).stores(SCHEMA_V2)
    // v3: pull-down watermark per table, so Device B knows what it has already taken
    this.version(3).stores({
      ...SCHEMA_V2,
      sync_checkpoints: 'table_name, last_pulled_at',
    })
    // v4: the simplified counter — one amount a day at a chosen profit %
    this.version(4).stores({
      ...SCHEMA_V2,
      sync_checkpoints: 'table_name, last_pulled_at',
      counter_days: 'id, location_id, day, created_at',
      counter_opening_values: 'id, location_id, day, created_at',
    })
    // v5: the counter keeps amounts, not items — every change is its own row
    this.version(5).stores({
      ...SCHEMA_V2,
      sync_checkpoints: 'table_name, last_pulled_at',
      counter_days: 'id, location_id, day, created_at',
      counter_opening_values: 'id, location_id, day, created_at',
      counter_value_moves: 'id, location_id, kind, day, created_at',
    })
    // v6: goods can be billed the day they arrive, before they are stocked
    this.version(6).stores({
      ...SCHEMA_V2,
      sync_checkpoints: 'table_name, last_pulled_at',
      counter_days: 'id, location_id, day, created_at',
      counter_opening_values: 'id, location_id, day, created_at',
      counter_value_moves: 'id, location_id, kind, day, created_at',
      quick_pending: 'id, product_id, variant_id, sale_id, day, status',
    })
  }
}

const SCHEMA_V1: Record<string, string> = {
      staff_members: 'id, role, is_active',
      staff_limits: 'id, &staff_id',
      staff_counter_assignments: 'id, staff_id, location_id, [staff_id+location_id]',
      stock_pools: 'id, &name, is_active',
      locations: 'id, &code, location_type, stock_pool_id, is_active',
      categories: 'id, &name, sku_prefix, sort_order',
      products: 'id, &sku, category_id, name, is_active',
      product_variants: 'id, &variant_sku, product_id, barcode, is_active',
      product_prices: 'id, variant_id, price_type, effective_from',
      customers: 'id, is_walk_in, name, phone, is_active',
      customer_price_rules: 'id, customer_id, variant_id, category_id, is_active',
      suppliers: 'id, is_unknown_placeholder, name, phone, is_active',
      stock_balances: 'id, &[variant_id+holder_key], variant_id, holder_key, location_id, stock_pool_id',
      stock_lots: 'id, variant_id, holder_key, received_at, remaining_qty, is_provisional_cost',
      rolls: 'id, &roll_code, variant_id, holder_key, status',
      roll_cuts: 'id, roll_id, sale_id, cut_at',
      stock_movements: 'id, variant_id, holder_key, counter_location_id, movement_type, reference_id, created_at',
      stock_transfers: 'id, &transfer_number, from_location_id, to_location_id, status, created_at',
      stock_transfer_items: 'id, transfer_id, variant_id',
      stock_counts: 'id, &count_number, location_id, counted_at',
      stock_adjustments: 'id, stock_count_id, location_id, variant_id, created_at',
      financial_accounts: 'id, &code, account_type, location_id, is_payment_account',
      expense_categories: 'id, &name, is_active',
      journal_entries: 'id, &entry_number, reference_type, reference_id, entry_date',
      journal_lines: 'id, journal_entry_id, account_id, party_id',
      cash_sessions: 'id, location_id, staff_id, status, opened_at',
      cash_movements: 'id, cash_session_id, location_id, account_id, created_at',
      cash_handovers: 'id, cash_session_id, from_location_id, handed_over_at',
      purchases: 'id, &purchase_number, supplier_id, destination_location_id, status, purchase_date, has_provisional_cost',
      purchase_items: 'id, purchase_id, variant_id, stock_lot_id',
      supplier_price_history: 'id, supplier_id, variant_id, recorded_at',
      purchase_returns: 'id, &return_number, purchase_id, supplier_id, created_at',
      sales: 'id, invoice_number, &local_receipt_ref, status, location_id, customer_id, sale_date, sync_status, &idempotency_key',
      sale_items: 'id, sale_id, variant_id, roll_id',
      sale_item_cost_lots: 'id, sale_item_id, stock_lot_id, is_provisional',
      payments: 'id, &payment_number, direction, party_type, customer_id, supplier_id, location_id, payment_method, payment_date, &idempotency_key',
      payment_allocations: 'id, payment_id, sale_id, purchase_id',
      sale_payments: 'id, sale_id, payment_id',
      sales_returns: 'id, &return_number, sale_id, customer_id, location_id, status, created_at',
      sales_return_items: 'id, sales_return_id, sale_item_id, variant_id',
      expenses: 'id, &expense_number, category_id, location_id, expense_date, &idempotency_key',
      approval_requests: 'id, request_type, status, location_id, created_at',
      audit_logs: 'id, entity_type, entity_id, action, created_at',
      sync_outbox: 'id, &idempotency_key, status, dependency_tier, sequence_num',
      sync_conflicts: 'id, resolution_status, created_at',
      backup_logs: 'id, created_at',
      app_meta: 'key',
      sequences: 'key',
      id_map: 'key, local_value',
}

/** v2 adds missing sort/filter indexes used by list screens and reports. */
const SCHEMA_V2: Record<string, string> = {
  ...SCHEMA_V1,
  sales: 'id, invoice_number, &local_receipt_ref, status, location_id, customer_id, sale_date, created_at, sync_status, &idempotency_key',
  payments: 'id, &payment_number, direction, party_type, customer_id, supplier_id, location_id, payment_method, payment_date, created_at, &idempotency_key',
  journal_entries: 'id, &entry_number, reference_type, reference_id, entry_date, created_at',
  expenses: 'id, &expense_number, category_id, location_id, expense_date, created_at, &idempotency_key',
  cash_handovers: 'id, cash_session_id, from_location_id, handed_over_at, created_at',
  approval_requests: 'id, request_type, status, location_id, reference_id, created_at',
  purchases: 'id, &purchase_number, supplier_id, destination_location_id, status, purchase_date, has_provisional_cost, created_at',
}

export const db = new SraCarpetsDatabase()

// Fixed deterministic IDs for clean-slate system essentials so references never drift
export const SYSTEM_IDS = {
  OWNER_STAFF: '00000000-0000-4000-8000-000000000001',
  MAIN_SHOP_LOC: '00000000-0000-4000-8000-000000000010',
  WALKIN_CUSTOMER: '00000000-0000-4000-8000-000000000020',
  UNKNOWN_SUPPLIER: '00000000-0000-4000-8000-000000000030',
  CAT_CARPET: '00000000-0000-4000-8000-000000000101',
  CAT_DOORMAT: '00000000-0000-4000-8000-000000000102',
  CAT_RUNNER: '00000000-0000-4000-8000-000000000103',
  ACC_CASH_MAIN: '00000000-0000-4000-8000-000000000201',
  ACC_UPI_MAIN: '00000000-0000-4000-8000-000000000202',
  ACC_BANK_MAIN: '00000000-0000-4000-8000-000000000203',
  ACC_AR: '00000000-0000-4000-8000-000000000204',
  ACC_AP: '00000000-0000-4000-8000-000000000205',
  ACC_INVENTORY: '00000000-0000-4000-8000-000000000206',
  ACC_REVENUE: '00000000-0000-4000-8000-000000000207',
  ACC_RETURNS: '00000000-0000-4000-8000-000000000208',
  ACC_COGS: '00000000-0000-4000-8000-000000000209',
  ACC_EXPENSE: '00000000-0000-4000-8000-000000000210',
  ACC_CUST_ADV: '00000000-0000-4000-8000-000000000211',
  ACC_SUPP_ADV: '00000000-0000-4000-8000-000000000212',
  ACC_EQUITY: '00000000-0000-4000-8000-000000000213',
  ACC_GST_OUT: '00000000-0000-4000-8000-000000000214',
  ACC_GST_IN: '00000000-0000-4000-8000-000000000215',
  /** income: the shop's margin on goods sent to a counter */
  ACC_COUNTER_MARGIN: '00000000-0000-4000-8000-000000000216',
  /** asset: the value of goods sitting at counters, at what they cost the shop */
  ACC_COUNTER_STOCK: '00000000-0000-4000-8000-000000000217',
  /** equity: the uncounted difference between what a counter sells at and what it cost */
  ACC_UNEARNED: '00000000-0000-4000-8000-000000000218',
} as const

export const DEFAULT_SETTINGS: BusinessSettings = {
  business_name: 'SRA Carpets',
  // the shop's own words, off its printed pad — one number only
  tagline: 'Carpets & Doormat Wholesaler',
  phone: '84337 38061',
  address: '28, SHAIKH MEMON STREET, DUBAAS MARKET, MUMBAI – 400002',
  gstin: '',
  gst_enabled: false,
  default_tax_percent: 12,
  invoice_prefix: 'SRA',
  fiscal_year: '2026-27',
  default_dimension_unit: 'ft',
  costing_method: 'FIFO',
  block_negative_stock: true,
  allow_owner_negative_override: true,
  allow_unknown_supplier: true,
  invoice_footer_note: 'Thank you for your business with SRA Carpets.',
}

export async function getDeviceCode(targetDb: SraCarpetsDatabase = db): Promise<string> {
  const existing = await targetDb.app_meta.get('device_code')
  if (existing && typeof existing.value === 'string') {
    return existing.value
  }
  const code = `DEV-${Math.random().toString(36).slice(2, 6).toUpperCase()}`
  await targetDb.app_meta.put({
    key: 'device_code',
    value: code,
    updated_at: new Date().toISOString(),
  })
  return code
}

export async function getBusinessSettings(targetDb: SraCarpetsDatabase = db): Promise<BusinessSettings> {
  const row = await targetDb.app_meta.get('business_settings')
  if (row && row.value) {
    return { ...DEFAULT_SETTINGS, ...(row.value as Partial<BusinessSettings>) }
  }
  return DEFAULT_SETTINGS
}

export async function saveBusinessSettings(
  next: Partial<BusinessSettings>,
  targetDb: SraCarpetsDatabase = db
): Promise<BusinessSettings> {
  const current = await getBusinessSettings(targetDb)
  const merged: BusinessSettings = { ...current, ...next }
  await targetDb.app_meta.put({
    key: 'business_settings',
    value: merged,
    updated_at: new Date().toISOString(),
  })
  return merged
}

/**
 * Clean-Slate Initializer (Zero sample transactions; essential system accounts,
 * Owner login, Main Shop, Walk-in Customer, base categories & expense categories).
 */
/**
 * Accounts added after the first release. A device that bootstrapped on an
 * older build has no row for these, and posting a journal against a missing
 * account would leave the ledger looking incomplete. Adding them is safe to
 * repeat: each is put only if its id is absent.
 */
/**
 * Put the shop's own name, number and address on the bill.
 *
 * A device set up before the pad's details were known carries an empty phone
 * and address, and an empty line prints as a bill with no shop on it. These
 * are filled in once; whatever the owner has typed himself is never touched.
 */
export async function ensureShopDetails(targetDb: SraCarpetsDatabase = db): Promise<void> {
  const row = await targetDb.app_meta.get('business_settings')
  const current = (row?.value ?? {}) as Partial<BusinessSettings>
  const tagline = String(current.tagline ?? '')
  const staleTagline =
    !tagline || trademarkish(tagline)
  const next = {
    ...current,
    business_name: current.business_name?.trim() ? current.business_name : DEFAULT_SETTINGS.business_name,
    tagline: staleTagline ? DEFAULT_SETTINGS.tagline : current.tagline,
    phone: String(current.phone ?? '').trim() ? current.phone : DEFAULT_SETTINGS.phone,
    address: String(current.address ?? '').trim() ? current.address : DEFAULT_SETTINGS.address,
  }
  const changed =
    next.business_name !== current.business_name ||
    next.tagline !== current.tagline ||
    next.phone !== current.phone ||
    next.address !== current.address
  if (changed) {
    await targetDb.app_meta.put({ key: 'business_settings', value: next, updated_at: new Date().toISOString() })
  }
}

/** the old generic line, not something the owner chose to type */
function trademarkish(tagline: string): boolean {
  return /wholesale\s*&\s*retail/i.test(tagline) && /carpets\s*·/i.test(tagline)
}

export async function ensureNewAccounts(targetDb: SraCarpetsDatabase = db): Promise<void> {
  const now = new Date().toISOString()
  const wanted = [
    {
      id: SYSTEM_IDS.ACC_COUNTER_MARGIN,
      code: '4200-COUNTER-MARGIN',
      name: 'Shop margin on goods sold through counters',
      account_type: 'inter_branch_margin' as const,
      is_payment_account: false,
      is_active: true,
      created_at: now,
    },
    {
      id: SYSTEM_IDS.ACC_COUNTER_STOCK,
      code: '1250-COUNTER-STOCK',
      name: 'Stock lying at counters (at shop cost)',
      account_type: 'inventory' as const,
      is_payment_account: false,
      is_active: true,
      created_at: now,
    },
    {
      id: SYSTEM_IDS.ACC_UNEARNED,
      code: '3300-UNEARNED',
      name: 'Difference between counter selling value and cost',
      account_type: 'owner_equity' as const,
      is_payment_account: false,
      is_active: true,
      created_at: now,
    },
  ]
  for (const account of wanted) {
    if (!(await targetDb.financial_accounts.get(account.id))) {
      await targetDb.financial_accounts.put(account)
    }
  }
}

export async function ensureSystemBootstrap(targetDb: SraCarpetsDatabase = db): Promise<void> {
  const initialized = await targetDb.app_meta.get('bootstrapped_v23')
  if (initialized) {
    await ensureNewAccounts(targetDb)
    await ensureShopDetails(targetDb)
    return
  }

  const now = new Date().toISOString()

  await targetDb.transaction(
    'rw',
    [
      targetDb.staff_members,
      targetDb.locations,
      targetDb.staff_counter_assignments,
      targetDb.categories,
      targetDb.customers,
      targetDb.suppliers,
      targetDb.financial_accounts,
      targetDb.expense_categories,
      targetDb.app_meta,
    ],
    async () => {
      await targetDb.staff_members.put({
        id: SYSTEM_IDS.OWNER_STAFF,
        full_name: 'Owner',
        role: 'owner',
        pin_code: '0000',
        is_active: true,
        created_at: now,
        updated_at: now,
      })

      await targetDb.financial_accounts.bulkPut([
        {
          id: SYSTEM_IDS.ACC_CASH_MAIN,
          code: '1010-CASH-MAIN',
          name: 'Main Shop Cash Drawer',
          account_type: 'cash_drawer',
          location_id: SYSTEM_IDS.MAIN_SHOP_LOC,
          is_payment_account: true,
          is_active: true,
          created_at: now,
        },
        {
          id: SYSTEM_IDS.ACC_UPI_MAIN,
          code: '1020-UPI-MAIN',
          name: 'SRA Primary UPI Account (GPay / PhonePe / Paytm)',
          account_type: 'upi',
          location_id: null,
          is_payment_account: true,
          is_active: true,
          created_at: now,
        },
        {
          id: SYSTEM_IDS.ACC_BANK_MAIN,
          code: '1030-BANK-MAIN',
          name: 'SRA Primary Bank Current Account',
          account_type: 'bank',
          location_id: null,
          is_payment_account: true,
          is_active: true,
          created_at: now,
        },
        {
          id: SYSTEM_IDS.ACC_AR,
          code: '1100-AR',
          name: 'Customer Accounts Receivable',
          account_type: 'accounts_receivable',
          is_payment_account: false,
          is_active: true,
          created_at: now,
        },
        {
          id: SYSTEM_IDS.ACC_INVENTORY,
          code: '1200-INV',
          name: 'Merchandise Inventory',
          account_type: 'inventory',
          is_payment_account: false,
          is_active: true,
          created_at: now,
        },
        {
          id: SYSTEM_IDS.ACC_SUPP_ADV,
          code: '1300-SUPP-ADV',
          name: 'Supplier Advances',
          account_type: 'supplier_advance',
          is_payment_account: false,
          is_active: true,
          created_at: now,
        },
        {
          id: SYSTEM_IDS.ACC_GST_IN,
          code: '1400-GST-IN',
          name: 'Input GST Receivable',
          account_type: 'gst_input',
          is_payment_account: false,
          is_active: true,
          created_at: now,
        },
        {
          id: SYSTEM_IDS.ACC_AP,
          code: '2100-AP',
          name: 'Supplier Accounts Payable',
          account_type: 'accounts_payable',
          is_payment_account: false,
          is_active: true,
          created_at: now,
        },
        {
          id: SYSTEM_IDS.ACC_CUST_ADV,
          code: '2200-CUST-ADV',
          name: 'Customer Advances / Unallocated Credit',
          account_type: 'customer_advance',
          is_payment_account: false,
          is_active: true,
          created_at: now,
        },
        {
          id: SYSTEM_IDS.ACC_GST_OUT,
          code: '2300-GST-OUT',
          name: 'Output GST Payable',
          account_type: 'gst_output',
          is_payment_account: false,
          is_active: true,
          created_at: now,
        },
        {
          id: SYSTEM_IDS.ACC_EQUITY,
          code: '3000-EQUITY',
          name: 'Owner Capital & Opening Equity',
          account_type: 'owner_equity',
          is_payment_account: false,
          is_active: true,
          created_at: now,
        },
        {
          id: SYSTEM_IDS.ACC_REVENUE,
          code: '4000-SALES',
          name: 'Carpet & Furnishing Sales Revenue',
          account_type: 'sales_revenue',
          is_payment_account: false,
          is_active: true,
          created_at: now,
        },
        {
          id: SYSTEM_IDS.ACC_RETURNS,
          code: '4100-RETURNS',
          name: 'Sales Returns & Allowances',
          account_type: 'sales_returns',
          is_payment_account: false,
          is_active: true,
          created_at: now,
        },
        {
          id: SYSTEM_IDS.ACC_COGS,
          code: '5000-COGS',
          name: 'Cost of Goods Sold (FIFO)',
          account_type: 'cogs',
          is_payment_account: false,
          is_active: true,
          created_at: now,
        },
        {
          id: SYSTEM_IDS.ACC_COUNTER_MARGIN,
          code: '4200-COUNTER-MARGIN',
          name: "Shop margin on goods sold through counters",
          account_type: 'inter_branch_margin',
          is_payment_account: false,
          is_active: true,
          created_at: now,
        },
        {
          id: SYSTEM_IDS.ACC_EXPENSE,
          code: '6000-OPEX',
          name: 'Operating Expenses',
          account_type: 'operating_expense',
          is_payment_account: false,
          is_active: true,
          created_at: now,
        },
      ])

      await targetDb.locations.put({
        id: SYSTEM_IDS.MAIN_SHOP_LOC,
        code: 'MAIN',
        name: 'Main Shop',
        location_type: 'main_shop',
        stock_mode: 'independent',
        stock_pool_id: null,
        default_cash_account_id: SYSTEM_IDS.ACC_CASH_MAIN,
        default_upi_account_id: SYSTEM_IDS.ACC_UPI_MAIN,
        default_bank_account_id: SYSTEM_IDS.ACC_BANK_MAIN,
        is_active: true,
        created_at: now,
      })

      await targetDb.staff_counter_assignments.put({
        id: '00000000-0000-4000-8000-000000000099',
        staff_id: SYSTEM_IDS.OWNER_STAFF,
        location_id: SYSTEM_IDS.MAIN_SHOP_LOC,
        is_primary: true,
        assigned_at: now,
      })

      await targetDb.categories.bulkPut([
        {
          id: SYSTEM_IDS.CAT_CARPET,
          name: 'Carpet',
          sku_prefix: 'CAR',
          default_base_unit: 'piece',
          sort_order: 1,
          is_active: true,
          created_at: now,
        },
        {
          id: SYSTEM_IDS.CAT_DOORMAT,
          name: 'Doormat',
          sku_prefix: 'DM',
          default_base_unit: 'piece',
          sort_order: 2,
          is_active: true,
          created_at: now,
        },
        {
          id: SYSTEM_IDS.CAT_RUNNER,
          name: 'Runner',
          sku_prefix: 'RN',
          default_base_unit: 'metre',
          sort_order: 3,
          is_active: true,
          created_at: now,
        },
      ])

      await targetDb.customers.put({
        id: SYSTEM_IDS.WALKIN_CUSTOMER,
        is_walk_in: true,
        name: 'Walk-in Customer',
        customer_type: 'retail',
        is_profile_incomplete: false,
        opening_balance: 0,
        is_active: true,
        created_at: now,
        updated_at: now,
      })

      await targetDb.suppliers.put({
        id: SYSTEM_IDS.UNKNOWN_SUPPLIER,
        is_unknown_placeholder: true,
        name: 'Unknown Supplier (Pending Reconciliation)',
        notes: 'System placeholder when goods arrive before supplier details are confirmed.',
        is_active: true,
        created_at: now,
        updated_at: now,
      })

      const defaultExpenses = ['Rent', 'Wages', 'Transport & Freight', 'Electricity', 'Repairs & Maintenance', 'Miscellaneous']
      for (let i = 0; i < defaultExpenses.length; i++) {
        await targetDb.expense_categories.put({
          id: `00000000-0000-4000-8000-00000000030${i + 1}`,
          name: defaultExpenses[i],
          is_active: true,
          created_at: now,
        })
      }

      await targetDb.app_meta.put({
        key: 'business_settings',
        value: DEFAULT_SETTINGS,
        updated_at: now,
      })

      await targetDb.app_meta.put({
        key: 'bootstrapped_v23',
        value: true,
        updated_at: now,
      })
    }
  )
}
