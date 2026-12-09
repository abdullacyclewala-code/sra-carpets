/**
 * SRA Carpets — Core Domain Types (v2.3 Specification)
 * All monetary & quantity arithmetic is computed using Decimal.js and stored
 * as exact rounded numbers / ISO strings without float drift.
 */

export type StockUnit = 'piece' | 'metre' | 'sqft'
export type DimensionUnit = 'ft' | 'metre' | 'inch'
export type ProductShape = 'rectangle' | 'runner' | 'round' | 'oval' | 'custom'
export type StaffRole = 'owner' | 'manager' | 'employee'
export type LocationType = 'main_shop' | 'counter' | 'warehouse'
export type StockMode = 'independent' | 'shared_pool'
export type HolderType = 'location' | 'pool'
export type PriceType = 'net_rate' | 'wholesale' | 'retail'
export type PriceSource = 'customer_rule' | 'wholesale_default' | 'retail_default' | 'manual_override'
export type SaleType = 'retail' | 'wholesale'
export type PaymentMethod = 'cash' | 'upi' | 'bank_transfer'
export type SyncStatus = 'local_draft' | 'waiting_sync' | 'synced' | 'needs_review'
export type RecordState = 'draft' | 'pending_approval' | 'posted' | 'rejected' | 'reversed'

export interface StaffMember {
  id: string
  auth_user_id?: string | null
  full_name: string
  phone?: string
  email?: string
  role: StaffRole
  pin_code?: string // 4-digit PIN for counter switching
  is_active: boolean
  created_at: string
  updated_at: string
}

export interface StaffLimit {
  id: string
  staff_id: string
  max_discount_percent: number
  max_price_floor_percent: number // max % below suggested retail allowed without approval
  allow_credit_sale: boolean
  allow_return_approval: boolean
  /** this person's own rule; when absent the shop default applies */
  counter_profit_mode?: 'manual' | 'percent' | null
  counter_profit_percent?: number | null
  updated_by?: string
  updated_at: string
}

export interface StaffCounterAssignment {
  id: string
  staff_id: string
  location_id: string
  is_primary: boolean
  assigned_at: string
}

export interface StockPool {
  id: string
  name: string
  description?: string
  is_active: boolean
  created_at: string
}

export interface Location {
  id: string
  code: string
  name: string
  location_type: LocationType
  stock_mode: StockMode
  stock_pool_id?: string | null
  address?: string
  phone?: string
  default_cash_account_id?: string
  default_upi_account_id?: string
  default_bank_account_id?: string
  /**
   * Counters only: the extra the shop adds on top of true cost, written as a
   * percentage. 20 means a ₹1,000 piece is charged at ₹1,200.
   */
  counter_markup_pct?: number | null
  is_active: boolean
  created_at: string
}

export interface Category {
  id: string
  name: string
  sku_prefix: string // e.g., CAR, DM, RN
  default_base_unit: StockUnit
  sort_order: number
  is_active: boolean
  created_at: string
}

export interface Product {
  id: string
  sku: string
  local_temp_sku?: string | null
  category_id: string
  name: string
  brand?: string
  material?: string
  description?: string
  track_rolls: boolean
  tax_rate_percent: number
  hsn_code?: string
  is_active: boolean
  /** created from a quick bill, before the goods reached the stock book */
  is_quick_bill?: boolean
  quick_source?: 'bill' | 'manual'
  created_by?: string
  created_at: string
  updated_at: string
}

export interface ProductVariant {
  id: string
  product_id: string
  variant_sku: string
  local_temp_sku?: string | null
  design?: string
  colour?: string
  material_override?: string
  thickness_mm?: number | null
  shape: ProductShape
  width_ft?: number | null
  length_ft?: number | null
  diameter_ft?: number | null
  area_sqft?: number | null
  size_display?: string | null
  base_unit: StockUnit
  default_sale_unit: StockUnit
  allowed_sale_units: StockUnit[]
  barcode?: string
  net_rate_reference?: number | null
  wholesale_price?: number | null
  retail_price?: number | null
  /**
   * The area rate this carpet is quoted at, e.g. ₹88 a square foot. The retail
   * price is then the whole price for one piece (88 × 15 = ₹1,320 for 3×5),
   * and this is kept so the shop can quote either way without guessing.
   */
  retail_rate_per_sqft?: number | null
  wholesale_rate_per_sqft?: number | null
  reorder_threshold: number
  is_active: boolean
  created_at: string
  updated_at: string
}

export interface ProductPriceHistory {
  id: string
  variant_id: string
  price_type: PriceType
  unit: StockUnit
  old_price?: number | null
  new_price?: number | null
  effective_from: string
  effective_to?: string | null
  reason?: string
  changed_by?: string
  changed_by_name?: string
  created_at: string
}

export interface Customer {
  id: string
  is_walk_in: boolean
  name: string
  phone?: string
  address?: string
  city?: string
  customer_type: 'retail' | 'wholesale' | 'both'
  gstin?: string
  is_profile_incomplete: boolean
  opening_balance: number
  credit_limit?: number | null
  notes?: string
  is_active: boolean
  created_by?: string
  created_at: string
  updated_at: string
}

export interface CustomerPriceRule {
  id: string
  customer_id: string
  variant_id?: string | null
  category_id?: string | null
  agreed_price?: number | null
  discount_percent?: number | null
  effective_from: string
  is_active: boolean
}

export interface Supplier {
  id: string
  is_unknown_placeholder: boolean
  name: string
  phone?: string
  email?: string
  address?: string
  gstin?: string
  notes?: string
  is_active: boolean
  created_at: string
  updated_at: string
}

export interface StockBalance {
  id: string
  holder_key: string // `loc:${id}` or `pool:${id}`
  variant_id: string
  holder_type: HolderType
  location_id?: string | null
  stock_pool_id?: string | null
  sellable_qty: number
  damaged_qty: number
  in_transit_qty: number
  has_negative_override: boolean
  updated_at: string
}

export interface StockLot {
  id: string
  variant_id: string
  holder_key: string
  holder_type: HolderType
  location_id?: string | null
  stock_pool_id?: string | null
  source_type: 'opening' | 'purchase' | 'return' | 'transfer' | 'adjustment'
  source_id?: string
  received_at: string
  initial_qty: number
  remaining_qty: number
  unit_cost?: number | null
  freight_allocated_per_unit: number
  landed_unit_cost?: number | null
  is_provisional_cost: boolean
  created_at: string
}

export interface Roll {
  id: string
  roll_code: string
  variant_id: string
  stock_lot_id?: string
  holder_key: string
  holder_type: HolderType
  location_id?: string | null
  stock_pool_id?: string | null
  width_ft: number
  original_length_ft: number
  remaining_length_ft: number
  length_unit_display: 'ft' | 'metre'
  cost_per_sqft?: number | null
  is_provisional_cost: boolean
  status: 'available' | 'partial' | 'exhausted' | 'damaged'
  notes?: string
  created_at: string
}

export interface RollCut {
  id: string
  roll_id: string
  sale_id?: string
  sale_item_id?: string
  movement_id?: string
  cut_length_ft: number
  cut_width_ft: number
  area_sqft: number
  length_before_ft: number
  length_after_ft: number
  is_reversed: boolean
  cut_by?: string
  cut_at: string
}

export interface StockMovement {
  id: string
  variant_id: string
  roll_id?: string | null
  holder_key: string
  holder_type: HolderType
  location_id?: string | null
  stock_pool_id?: string | null
  counter_location_id?: string | null
  movement_type:
    | 'opening_stock'
    | 'purchase_receipt'
    | 'sale'
    | 'transfer_dispatch'
    | 'transfer_receipt'
    | 'customer_return_sellable'
    | 'customer_return_damaged'
    | 'purchase_return'
    | 'damage_loss'
    | 'stock_count_adjustment'
    | 'manual_correction'
    | 'reversal'
  stock_bucket: 'sellable' | 'damaged' | 'in_transit'
  qty_delta: number
  base_unit: StockUnit
  unit_cost_snapshot?: number | null
  is_provisional_cost: boolean
  is_negative_override: boolean
  reference_type: string
  reference_id: string
  reason?: string
  device_id?: string
  created_by?: string
  created_at: string
}

export interface StockTransfer {
  id: string
  transfer_number: string
  from_location_id: string
  to_location_id: string
  status: 'draft' | 'dispatched' | 'in_transit' | 'received' | 'discrepancy_review' | 'cancelled'
  /**
   * How the counter is paying for these goods: 'paid' means settled at the time
   * (it handed the money over as it took them), 'on_account' means it took them
   * now and pays as it sells. A counter that pays daily is simply the second
   * case, settled a little at a time.
   */
  payment_status?: 'paid' | 'on_account'
  dispatched_by?: string
  dispatched_at?: string
  received_by?: string
  received_at?: string
  reason?: string
  discrepancy_notes?: string
  idempotency_key?: string
  created_at: string
}

export interface StockTransferItem {
  id: string
  transfer_id: string
  variant_id: string
  roll_id?: string | null
  sent_qty: number
  received_qty?: number | null
  discrepancy_qty: number
  unit: StockUnit
  /** the shop's own landed cost, owner-only knowledge */
  unit_cost_snapshot?: number | null
  /**
   * What the counter is charged for this line: the shop cost plus the margin
   * the owner chooses. Becomes the counter's own cost of goods, so a sale at
   * the counter reports profit against this figure, never the shop's cost.
   */
  counter_unit_cost?: number | null
  /**
   * What these goods actually cost the shop (true FIFO draw), in total for the
   * line. Kept so the margin the shop made is a recorded figure, not a
   * recomputation that could drift when costs change.
   */
  shop_cost_total?: number | null
  /** counter_unit_cost × sent quantity — what the counter was charged. */
  counter_total?: number | null
  /**
   * How much the counter has already paid against this line. Goods go out on
   * credit and are paid down as the counter sells, so the balance is
   * counter_total − paid_total, never guessed.
   */
  paid_total?: number | null
}

export interface StockCount {
  id: string
  count_number: string
  location_id: string
  status: 'draft' | 'posted'
  counted_by?: string
  counted_at: string
  notes?: string
}

export interface StockAdjustment {
  id: string
  stock_count_id?: string | null
  location_id: string
  variant_id: string
  adjustment_type: 'count_variance' | 'damage' | 'loss' | 'opening_stock' | 'manual_correction'
  book_qty: number
  physical_qty: number
  variance_qty: number
  reason: string
  created_by?: string
  created_at: string
}

export interface FinancialAccount {
  id: string
  code: string
  name: string
  account_type:
    | 'cash_drawer'
    | 'upi'
    | 'bank'
    | 'accounts_receivable'
    | 'accounts_payable'
    | 'inventory'
    | 'sales_revenue'
    | 'sales_returns'
    | 'cogs'
    | 'operating_expense'
    | 'customer_advance'
    | 'supplier_advance'
    | 'owner_equity'
    | 'gst_output'
    | 'gst_input'
    /** Profit the shop makes by charging a counter more than the goods cost. */
    | 'inter_branch_margin'
  location_id?: string | null
  is_payment_account: boolean
  is_active: boolean
  created_at: string
}

export interface ExpenseCategory {
  id: string
  name: string
  is_active: boolean
  created_at: string
}

export interface JournalEntry {
  id: string
  entry_number: string
  entry_date: string
  reference_type: string
  reference_id: string
  location_id?: string | null
  description: string
  total_debit: number
  total_credit: number
  is_reversal: boolean
  reverses_entry_id?: string | null
  created_by?: string
  created_at: string
}

export interface JournalLine {
  id: string
  journal_entry_id: string
  account_id: string
  debit: number
  credit: number
  party_type?: 'customer' | 'supplier' | null
  party_id?: string | null
  memo?: string
}

export interface CashSession {
  id: string
  location_id: string
  staff_id: string
  staff_name_snapshot?: string
  status: 'open' | 'closed'
  opening_cash: number
  opened_at: string
  expected_cash?: number | null
  counted_cash?: number | null
  cash_difference?: number | null
  closing_notes?: string
  closed_at?: string | null
}

export interface CashMovement {
  id: string
  cash_session_id?: string | null
  location_id: string
  account_id: string
  direction: 'in' | 'out'
  amount: number
  movement_reason:
    | 'sale'
    | 'collection'
    | 'refund'
    | 'expense'
    | 'handover'
    | 'opening'
    | 'supplier_payment'
    /** Cash movements logged before a session was opened are swept into the next session. */
    | 'pre_session'
  reference_id?: string
  created_by?: string
  created_at: string
}

export interface CashHandover {
  id: string
  cash_session_id?: string | null
  from_location_id: string
  from_staff_id: string
  to_owner_id?: string
  amount: number
  notes?: string
  handed_over_at: string
}

export interface Purchase {
  id: string
  purchase_number: string
  supplier_id: string
  supplier_name_snapshot: string
  destination_location_id: string
  supplier_invoice_ref?: string
  purchase_date: string
  status: 'draft' | 'partial_received' | 'posted' | 'provisional_cost' | 'reversed'
  subtotal: number
  discount_total: number
  freight_charges: number
  other_charges: number
  freight_allocation_method: 'by_value' | 'by_quantity'
  tax_total: number
  grand_total: number
  amount_paid: number
  balance_payable: number
  has_provisional_cost: boolean
  notes?: string
  idempotency_key?: string
  created_by?: string
  created_at: string
}

export interface PurchaseItem {
  id: string
  purchase_id: string
  variant_id: string
  product_name_snapshot: string
  sku_snapshot: string
  ordered_qty: number
  received_qty: number
  unit: StockUnit
  base_qty_received: number
  unit_cost?: number | null
  is_provisional_cost: boolean
  discount_amount: number
  allocated_freight: number
  landed_unit_cost?: number | null
  line_total: number
  stock_lot_id?: string
  roll_id?: string
}

export interface SupplierPriceHistory {
  id: string
  supplier_id: string
  variant_id: string
  purchase_id?: string
  unit: StockUnit
  unit_cost: number
  recorded_at: string
}

export interface PurchaseReturn {
  id: string
  return_number: string
  purchase_id: string
  supplier_id: string
  location_id: string
  variant_id: string
  qty_returned: number
  unit: StockUnit
  credit_amount: number
  reason: string
  created_by?: string
  created_at: string
}

export interface Sale {
  id: string
  invoice_number?: string | null
  local_receipt_ref: string
  status: RecordState
  sale_type: SaleType
  invoice_format: 'detailed_invoice' | 'cash_memo'
  location_id: string
  customer_id: string
  customer_name_snapshot: string
  customer_phone_snapshot?: string
  sale_date: string
  subtotal: number
  discount_total: number
  tax_enabled_snapshot: boolean
  tax_total: number
  grand_total: number
  amount_paid_at_sale: number
  total_collected: number
  balance_due: number
  total_cogs: number
  gross_profit: number
  has_provisional_cost: boolean
  has_negative_stock_override: boolean
  requires_approval_reason?: string | null
  approved_by?: string | null
  approved_at?: string | null
  reversed_by_id?: string | null
  reversal_reason?: string | null
  notes?: string
  device_id: string
  sync_status: SyncStatus
  idempotency_key: string
  created_by: string
  created_by_name: string
  created_at: string
}

export interface SaleItem {
  id: string
  sale_id: string
  variant_id: string
  roll_id?: string | null
  product_name_snapshot: string
  sku_snapshot: string
  size_display_snapshot?: string | null
  qty: number
  sale_unit: StockUnit
  base_qty_deducted: number
  base_unit_snapshot: StockUnit
  suggested_price_snapshot?: number | null
  price_source: PriceSource
  override_reason?: string
  actual_unit_price: number
  line_discount: number
  tax_rate_snapshot: number
  tax_amount_snapshot: number
  line_total: number
  cogs_total: number
  is_provisional_cost: boolean
}

export interface SaleItemCostLot {
  id: string
  sale_item_id: string
  stock_lot_id?: string | null
  qty_consumed: number
  unit_cost_at_sale: number
  total_cost: number
  is_provisional: boolean
  updated_at: string
}

export interface Payment {
  id: string
  payment_number: string
  direction: 'inbound' | 'outbound'
  party_type: 'customer' | 'supplier' | 'expense'
  customer_id?: string | null
  supplier_id?: string | null
  location_id: string
  account_id: string
  payment_method: PaymentMethod
  upi_app?: string // GPay, PhonePe, Paytm, BHIM, Other
  transaction_ref?: string
  amount: number
  unallocated_amount: number
  payment_date: string
  cash_session_id?: string | null
  notes?: string
  is_reversal: boolean
  idempotency_key: string
  created_by: string
  created_at: string
}

export interface PaymentAllocation {
  id: string
  payment_id: string
  sale_id?: string | null
  purchase_id?: string | null
  allocated_amount: number
  allocated_at: string
}

export interface SalePayment {
  id: string
  sale_id: string
  payment_id: string
  method: PaymentMethod
  upi_app?: string
  transaction_ref?: string
  amount: number
}

export interface SalesReturn {
  id: string
  return_number: string
  sale_id: string
  customer_id: string
  location_id: string
  status: 'requested' | 'approved' | 'posted' | 'rejected'
  return_type: 'return' | 'full_cancellation'
  settlement_mode: 'cash_refund' | 'upi_refund' | 'bank_refund' | 'customer_credit'
  refund_account_id?: string | null
  total_return_amount: number
  reason: string
  requested_by: string
  approved_by?: string | null
  created_at: string
}

export interface SalesReturnItem {
  id: string
  sales_return_id: string
  sale_item_id: string
  variant_id: string
  qty_returned: number
  base_qty_returned: number
  inspection_result: 'sellable' | 'damaged'
  refund_amount: number
}

export interface Expense {
  id: string
  expense_number: string
  category_id: string
  category_name_snapshot: string
  location_id: string
  account_id: string
  payment_method: PaymentMethod
  amount: number
  payee?: string
  expense_date: string
  notes?: string
  cash_session_id?: string | null
  idempotency_key: string
  created_by: string
  created_at: string
}

export interface ApprovalRequest {
  id: string
  request_type: 'price_override' | 'discount_limit' | 'return_cancellation' | 'negative_stock'
  reference_type: string
  reference_id: string
  location_id: string
  requested_by: string
  requested_by_name: string
  reason: string
  payload: Record<string, unknown>
  status: 'pending' | 'approved' | 'rejected'
  reviewed_by?: string | null
  review_notes?: string
  created_at: string
  reviewed_at?: string | null
}

export interface AuditLog {
  id: string
  action: string
  entity_type: string
  entity_id: string
  location_id?: string | null
  actor_id?: string | null
  actor_name_snapshot: string
  old_values?: Record<string, unknown> | null
  new_values?: Record<string, unknown> | null
  reason?: string
  device_id?: string
  created_at: string
}

export interface SyncOutboxItem {
  id: string
  device_code: string
  sequence_num: number
  dependency_tier: 1 | 2 | 3 | 4 // 1: Master, 2: Purchases/Stock, 3: Sales/Payments, 4: Summaries
  action_type: string
  idempotency_key: string
  payload: Record<string, unknown>
  status: 'pending' | 'processing' | 'synced' | 'conflict' | 'failed'
  retry_count: number
  error_message?: string
  local_created_at: string
  server_accepted_at?: string | null
}

export interface SyncConflict {
  id: string
  outbox_id?: string
  device_code: string
  conflict_type: 'insufficient_stock' | 'price_limit_exceeded' | 'disabled_staff' | 'record_version_mismatch'
  entity_type: string
  entity_id: string
  local_payload: Record<string, unknown>
  server_state?: Record<string, unknown> | null
  resolution_status: 'needs_review' | 'approved_override' | 'reversed' | 'resolved'
  resolved_by?: string | null
  resolution_notes?: string
  created_at: string
  resolved_at?: string | null
}

export interface BusinessSettings {
  business_name: string
  tagline: string
  phone: string
  address: string
  gstin: string
  gst_enabled: boolean
  default_tax_percent: number
  invoice_prefix: string
  fiscal_year: string
  default_dimension_unit: DimensionUnit
  costing_method: 'FIFO'
  block_negative_stock: boolean
  allow_owner_negative_override: boolean
  allow_unknown_supplier: boolean
  invoice_footer_note: string
  /**
   * How a counter's daily profit is worked out when nobody says otherwise.
   *   'manual'  - the employee writes the profit himself
   *   'percent' - he writes only what he sold and the app takes a share
   */
  counter_profit_mode?: 'manual' | 'percent'
  /** the share that becomes the counter's profit, e.g. 40 means 40% of the sale */
  counter_profit_percent?: number
}

export interface BackupLog {
  id: string
  backup_type: 'manual_json_export' | 'scheduled_snapshot' | 'restore_verification'
  record_count: number
  checksum: string
  notes?: string
  created_by?: string
  created_at: string
}


/**
 * One day's money from a counter.
 *
 * The counter is a till of the main shop, not a separate business: it hands
 * over cash, the shop keeps a percentage of it as profit, and the rest is the
 * cost of the goods that moved. Nothing else is recorded.
 */
export interface CounterDay {
  id: string
  location_id: string
  /** the day these figures belong to, YYYY-MM-DD */
  day: string
  /** the money the counter handed over */
  received: number
  /** the shop's cut, as a fraction (0.15 = 15%) */
  profit_pct: number
  /** received x profit_pct */
  profit: number
  /** received - profit: what the goods truly cost the shop */
  actual_cost: number
  cash: number
  upi: number
  bank: number
  /** selling inventory that came off the counter's shelf */
  selling_reduced: number
  /** actual inventory that came off */
  actual_reduced: number
  notes?: string
  created_by?: string
  created_at: string
  updated_at: string
}

/**
 * A stock value placed on a counter without naming pieces — "the counter is
 * holding ₹1.2 lakh of goods". Stored so the shelf can be valued even when no
 * transfer ever carried the goods.
 */
export interface CounterOpeningValue {
  id: string
  location_id: string
  day: string
  /** the shelf's worth at the selling price */
  selling_value: number
  /** the shop's true cost of the same goods */
  actual_value: number
  /** selling - actual, recognised as the shop's margin */
  margin: number
  notes?: string
  created_by?: string
  created_at: string
}


/**
 * One change to the two amounts a counter is holding. The counter has no named
 * stock of its own — it carries a running cost value and a running selling
 * value, and every movement is one row here.
 */
export interface CounterValueMove {
  id: string
  location_id: string
  kind: 'opening' | 'from_shop' | 'payment'
  day: string
  /** change to what the goods cost the shop */
  actual_delta: number
  /** change to what they will sell for */
  selling_delta: number
  reference_id?: string
  note?: string
  created_by?: string
  created_at: string
  updated_at: string
}


/**
 * A product billed before it reached the stock book.
 *
 * Quick billing lets the shop sell goods the moment they arrive. Nothing is
 * tied to a supplier or a party — only this product's own generated id — so a
 * missing party can never strand the record. When the stock is actually
 * counted in, the pieces are added from here.
 */
export interface QuickPendingProduct {
  id: string
  product_id: string
  variant_id: string
  sale_id: string
  sale_item_id: string
  qty_sold: number
  /** pieces sold that had no stock behind them */
  qty_base_sold: number
  /** how many of the pieces arrived, when the shop knows */
  qty_on_hand?: number | null
  cost_price: number
  selling_price: number
  price_unit: 'piece' | 'sqft'
  area_sqft?: number | null
  day: string
  status: 'pending' | 'stocked'
  notes?: string
  created_at: string
  updated_at: string
}
