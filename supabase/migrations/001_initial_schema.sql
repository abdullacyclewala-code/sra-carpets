-- ============================================================================
-- SRA Carpets — Business Management System (v2.3 Specification)
-- Migration 001: Complete PostgreSQL Schema (62 Normalised Tables + Constraints)
-- ============================================================================
-- Confirmed Section 16 Decisions:
-- 1. Net rate = reference only; real COGS comes from purchase_lots (FIFO).
-- 2. Opening price = Wholesale price, stored with effective-dated history.
-- 3. Retail price = suggested only; actual selling price adjustable per bill.
-- 4. Costing method = FIFO.
-- 5. Negative stock = blocked by default; owner-approved exceptions flagged.
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- Atomic SKU sequences per category prefix
CREATE SEQUENCE IF NOT EXISTS seq_sku_carpet START 100001;
CREATE SEQUENCE IF NOT EXISTS seq_sku_doormat START 100001;
CREATE SEQUENCE IF NOT EXISTS seq_sku_runner START 100001;
CREATE SEQUENCE IF NOT EXISTS seq_sku_generic START 100001;

-- ============================================================================
-- DOMAIN 1: STAFF & ROLES (Needed early for foreign keys)
-- ============================================================================

CREATE TABLE IF NOT EXISTS staff_members (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  auth_user_id UUID UNIQUE,
  full_name TEXT NOT NULL,
  phone TEXT,
  email TEXT,
  role TEXT NOT NULL CHECK (role IN ('owner', 'manager', 'employee')),
  pin_hash TEXT,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS role_permissions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  role TEXT NOT NULL CHECK (role IN ('owner', 'manager', 'employee')),
  permission_key TEXT NOT NULL,
  allowed BOOLEAN NOT NULL DEFAULT FALSE,
  UNIQUE(role, permission_key)
);

CREATE TABLE IF NOT EXISTS staff_limits (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  staff_id UUID NOT NULL UNIQUE REFERENCES staff_members(id) ON DELETE CASCADE,
  max_discount_percent NUMERIC(6,2) NOT NULL DEFAULT 0 CHECK (max_discount_percent >= 0 AND max_discount_percent <= 100),
  max_price_floor_percent NUMERIC(6,2) NOT NULL DEFAULT 0 CHECK (max_price_floor_percent >= 0 AND max_price_floor_percent <= 100),
  allow_credit_sale BOOLEAN NOT NULL DEFAULT FALSE,
  allow_return_approval BOOLEAN NOT NULL DEFAULT FALSE,
  updated_by UUID REFERENCES staff_members(id),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ============================================================================
-- DOMAIN 2: LOCATIONS & STOCK POOLS
-- ============================================================================

CREATE TABLE IF NOT EXISTS stock_pools (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL UNIQUE,
  description TEXT,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS locations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  location_type TEXT NOT NULL CHECK (location_type IN ('main_shop', 'counter', 'warehouse')),
  stock_mode TEXT NOT NULL DEFAULT 'independent' CHECK (stock_mode IN ('independent', 'shared_pool')),
  stock_pool_id UUID REFERENCES stock_pools(id),
  address TEXT,
  phone TEXT,
  default_cash_account_id UUID,
  default_upi_account_id UUID,
  default_bank_account_id UUID,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_pool_required CHECK (
    (stock_mode = 'independent') OR (stock_mode = 'shared_pool' AND stock_pool_id IS NOT NULL)
  )
);

CREATE TABLE IF NOT EXISTS staff_counter_assignments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  staff_id UUID NOT NULL REFERENCES staff_members(id) ON DELETE CASCADE,
  location_id UUID NOT NULL REFERENCES locations(id) ON DELETE CASCADE,
  is_primary BOOLEAN NOT NULL DEFAULT FALSE,
  assigned_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(staff_id, location_id)
);

-- ============================================================================
-- DOMAIN 3: CATALOGUE, UNITS & PRICING
-- ============================================================================

CREATE TABLE IF NOT EXISTS categories (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL UNIQUE,
  sku_prefix TEXT NOT NULL,
  default_base_unit TEXT NOT NULL DEFAULT 'piece' CHECK (default_base_unit IN ('piece', 'metre', 'sqft')),
  sort_order INT NOT NULL DEFAULT 0,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS products (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  sku TEXT NOT NULL UNIQUE,
  local_temp_sku TEXT UNIQUE,
  category_id UUID NOT NULL REFERENCES categories(id),
  name TEXT NOT NULL,
  brand TEXT,
  material TEXT,
  description TEXT,
  track_rolls BOOLEAN NOT NULL DEFAULT FALSE,
  tax_rate_percent NUMERIC(6,2) NOT NULL DEFAULT 0,
  hsn_code TEXT,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_by UUID REFERENCES staff_members(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS product_variants (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id UUID NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
  variant_sku TEXT NOT NULL UNIQUE,
  local_temp_sku TEXT UNIQUE,
  design TEXT,
  colour TEXT,
  material_override TEXT,
  thickness_mm NUMERIC(8,2),
  shape TEXT NOT NULL DEFAULT 'rectangle' CHECK (shape IN ('rectangle', 'runner', 'round', 'oval', 'custom')),
  width_ft NUMERIC(10,3) CHECK (width_ft IS NULL OR width_ft > 0),
  length_ft NUMERIC(10,3) CHECK (length_ft IS NULL OR length_ft > 0),
  diameter_ft NUMERIC(10,3) CHECK (diameter_ft IS NULL OR diameter_ft > 0),
  area_sqft NUMERIC(12,4) CHECK (area_sqft IS NULL OR area_sqft > 0),
  size_display TEXT,
  base_unit TEXT NOT NULL CHECK (base_unit IN ('piece', 'metre', 'sqft')),
  default_sale_unit TEXT NOT NULL CHECK (default_sale_unit IN ('piece', 'metre', 'sqft')),
  barcode TEXT,
  net_rate_reference NUMERIC(14,2) CHECK (net_rate_reference IS NULL OR net_rate_reference >= 0),
  wholesale_price NUMERIC(14,2) CHECK (wholesale_price IS NULL OR wholesale_price >= 0),
  retail_price NUMERIC(14,2) CHECK (retail_price IS NULL OR retail_price >= 0),
  reorder_threshold NUMERIC(12,3) NOT NULL DEFAULT 0 CHECK (reorder_threshold >= 0),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_variants_product ON product_variants(product_id);
CREATE INDEX IF NOT EXISTS idx_variants_barcode ON product_variants(barcode);

CREATE TABLE IF NOT EXISTS product_units (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  variant_id UUID NOT NULL REFERENCES product_variants(id) ON DELETE CASCADE,
  unit TEXT NOT NULL CHECK (unit IN ('piece', 'metre', 'sqft')),
  is_base BOOLEAN NOT NULL DEFAULT FALSE,
  allow_sale BOOLEAN NOT NULL DEFAULT TRUE,
  allow_purchase BOOLEAN NOT NULL DEFAULT TRUE,
  UNIQUE(variant_id, unit)
);

CREATE TABLE IF NOT EXISTS unit_conversions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  variant_id UUID NOT NULL REFERENCES product_variants(id) ON DELETE CASCADE,
  from_unit TEXT NOT NULL CHECK (from_unit IN ('piece', 'metre', 'sqft')),
  to_unit TEXT NOT NULL CHECK (to_unit IN ('piece', 'metre', 'sqft')),
  factor NUMERIC(16,6) NOT NULL CHECK (factor > 0),
  requires_dimensions BOOLEAN NOT NULL DEFAULT FALSE,
  UNIQUE(variant_id, from_unit, to_unit)
);

CREATE TABLE IF NOT EXISTS product_prices (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  variant_id UUID NOT NULL REFERENCES product_variants(id) ON DELETE RESTRICT,
  price_type TEXT NOT NULL CHECK (price_type IN ('net_rate', 'wholesale', 'retail')),
  unit TEXT NOT NULL CHECK (unit IN ('piece', 'metre', 'sqft')),
  old_price NUMERIC(14,2),
  new_price NUMERIC(14,2) CHECK (new_price IS NULL OR new_price >= 0),
  effective_from TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  effective_to TIMESTAMPTZ,
  reason TEXT,
  changed_by UUID REFERENCES staff_members(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS product_images (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id UUID NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  variant_id UUID REFERENCES product_variants(id) ON DELETE CASCADE,
  storage_path TEXT NOT NULL,
  is_primary BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ============================================================================
-- DOMAIN 4: CUSTOMERS & SUPPLIERS
-- ============================================================================

CREATE TABLE IF NOT EXISTS customers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  is_walk_in BOOLEAN NOT NULL DEFAULT FALSE,
  name TEXT NOT NULL,
  phone TEXT,
  customer_type TEXT NOT NULL DEFAULT 'retail' CHECK (customer_type IN ('retail', 'wholesale', 'both')),
  gstin TEXT,
  is_profile_incomplete BOOLEAN NOT NULL DEFAULT FALSE,
  opening_balance NUMERIC(14,2) NOT NULL DEFAULT 0,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_by UUID REFERENCES staff_members(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS customer_addresses (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id UUID NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  label TEXT NOT NULL DEFAULT 'Primary',
  address_line TEXT NOT NULL,
  city TEXT,
  state TEXT,
  pincode TEXT,
  is_default BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE TABLE IF NOT EXISTS customer_price_rules (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id UUID NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  variant_id UUID REFERENCES product_variants(id) ON DELETE CASCADE,
  category_id UUID REFERENCES categories(id) ON DELETE CASCADE,
  agreed_price NUMERIC(14,2) CHECK (agreed_price IS NULL OR agreed_price >= 0),
  discount_percent NUMERIC(6,2) CHECK (discount_percent IS NULL OR (discount_percent >= 0 AND discount_percent <= 100)),
  effective_from TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  is_active BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE TABLE IF NOT EXISTS customer_credit_limits (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id UUID NOT NULL UNIQUE REFERENCES customers(id) ON DELETE CASCADE,
  credit_limit NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (credit_limit >= 0),
  due_days INT NOT NULL DEFAULT 30,
  block_above_limit BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS customer_notes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id UUID NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  note TEXT NOT NULL,
  created_by UUID REFERENCES staff_members(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS suppliers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  is_unknown_placeholder BOOLEAN NOT NULL DEFAULT FALSE,
  name TEXT NOT NULL,
  phone TEXT,
  email TEXT,
  address TEXT,
  gstin TEXT,
  notes TEXT,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ============================================================================
-- DOMAIN 5: INVENTORY, LOTS, ROLLS, TRANSFERS & COUNTS
-- ============================================================================

-- Holder key represents EITHER a physical location OR a shared pool (never double counted)
CREATE TABLE IF NOT EXISTS stock_balances (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  variant_id UUID NOT NULL REFERENCES product_variants(id) ON DELETE RESTRICT,
  holder_type TEXT NOT NULL CHECK (holder_type IN ('location', 'pool')),
  location_id UUID REFERENCES locations(id),
  stock_pool_id UUID REFERENCES stock_pools(id),
  sellable_qty NUMERIC(14,4) NOT NULL DEFAULT 0,
  damaged_qty NUMERIC(14,4) NOT NULL DEFAULT 0,
  in_transit_qty NUMERIC(14,4) NOT NULL DEFAULT 0,
  has_negative_override BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_holder_key CHECK (
    (holder_type = 'location' AND location_id IS NOT NULL AND stock_pool_id IS NULL) OR
    (holder_type = 'pool' AND stock_pool_id IS NOT NULL AND location_id IS NULL)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_stock_bal_location ON stock_balances(variant_id, location_id) WHERE holder_type = 'location';
CREATE UNIQUE INDEX IF NOT EXISTS uq_stock_bal_pool ON stock_balances(variant_id, stock_pool_id) WHERE holder_type = 'pool';

CREATE TABLE IF NOT EXISTS stock_lots (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  variant_id UUID NOT NULL REFERENCES product_variants(id) ON DELETE RESTRICT,
  holder_type TEXT NOT NULL CHECK (holder_type IN ('location', 'pool')),
  location_id UUID REFERENCES locations(id),
  stock_pool_id UUID REFERENCES stock_pools(id),
  source_type TEXT NOT NULL CHECK (source_type IN ('opening', 'purchase', 'return', 'transfer', 'adjustment')),
  source_id UUID,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  initial_qty NUMERIC(14,4) NOT NULL CHECK (initial_qty > 0),
  remaining_qty NUMERIC(14,4) NOT NULL CHECK (remaining_qty >= 0),
  unit_cost NUMERIC(14,4) CHECK (unit_cost IS NULL OR unit_cost >= 0),
  freight_allocated_per_unit NUMERIC(14,4) NOT NULL DEFAULT 0,
  landed_unit_cost NUMERIC(14,4) CHECK (landed_unit_cost IS NULL OR landed_unit_cost >= 0),
  is_provisional_cost BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_lots_fifo ON stock_lots(variant_id, received_at ASC) WHERE remaining_qty > 0;

CREATE TABLE IF NOT EXISTS rolls (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  roll_code TEXT NOT NULL UNIQUE,
  variant_id UUID NOT NULL REFERENCES product_variants(id) ON DELETE RESTRICT,
  stock_lot_id UUID REFERENCES stock_lots(id),
  holder_type TEXT NOT NULL CHECK (holder_type IN ('location', 'pool')),
  location_id UUID REFERENCES locations(id),
  stock_pool_id UUID REFERENCES stock_pools(id),
  width_ft NUMERIC(10,3) NOT NULL CHECK (width_ft > 0),
  original_length_ft NUMERIC(12,3) NOT NULL CHECK (original_length_ft > 0),
  remaining_length_ft NUMERIC(12,3) NOT NULL CHECK (remaining_length_ft >= 0),
  length_unit_display TEXT NOT NULL DEFAULT 'ft' CHECK (length_unit_display IN ('ft', 'metre')),
  cost_per_sqft NUMERIC(14,4),
  is_provisional_cost BOOLEAN NOT NULL DEFAULT FALSE,
  status TEXT NOT NULL DEFAULT 'available' CHECK (status IN ('available', 'partial', 'exhausted', 'damaged')),
  notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Append-only immutable stock ledger
CREATE TABLE IF NOT EXISTS stock_movements (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  variant_id UUID NOT NULL REFERENCES product_variants(id) ON DELETE RESTRICT,
  roll_id UUID REFERENCES rolls(id),
  holder_type TEXT NOT NULL CHECK (holder_type IN ('location', 'pool')),
  location_id UUID REFERENCES locations(id),
  stock_pool_id UUID REFERENCES stock_pools(id),
  counter_location_id UUID REFERENCES locations(id),
  movement_type TEXT NOT NULL CHECK (movement_type IN (
    'opening_stock', 'purchase_receipt', 'sale', 'transfer_dispatch',
    'transfer_receipt', 'customer_return_sellable', 'customer_return_damaged',
    'purchase_return', 'damage_loss', 'stock_count_adjustment', 'reversal'
  )),
  stock_bucket TEXT NOT NULL DEFAULT 'sellable' CHECK (stock_bucket IN ('sellable', 'damaged', 'in_transit')),
  qty_delta NUMERIC(14,4) NOT NULL,
  base_unit TEXT NOT NULL,
  unit_cost_snapshot NUMERIC(14,4),
  is_provisional_cost BOOLEAN NOT NULL DEFAULT FALSE,
  is_negative_override BOOLEAN NOT NULL DEFAULT FALSE,
  reference_type TEXT NOT NULL,
  reference_id UUID NOT NULL,
  reason TEXT,
  device_id TEXT,
  created_by UUID REFERENCES staff_members(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_movements_variant ON stock_movements(variant_id, created_at DESC);

CREATE TABLE IF NOT EXISTS roll_cuts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  roll_id UUID NOT NULL REFERENCES rolls(id) ON DELETE RESTRICT,
  sale_id UUID,
  sale_item_id UUID,
  movement_id UUID REFERENCES stock_movements(id),
  cut_length_ft NUMERIC(12,3) NOT NULL CHECK (cut_length_ft > 0),
  cut_width_ft NUMERIC(10,3) NOT NULL CHECK (cut_width_ft > 0),
  area_sqft NUMERIC(12,4) NOT NULL CHECK (area_sqft > 0),
  length_before_ft NUMERIC(12,3) NOT NULL,
  length_after_ft NUMERIC(12,3) NOT NULL CHECK (length_after_ft >= 0),
  is_reversed BOOLEAN NOT NULL DEFAULT FALSE,
  cut_by UUID REFERENCES staff_members(id),
  cut_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS stock_transfers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  transfer_number TEXT NOT NULL UNIQUE,
  from_location_id UUID NOT NULL REFERENCES locations(id),
  to_location_id UUID NOT NULL REFERENCES locations(id),
  status TEXT NOT NULL DEFAULT 'dispatched' CHECK (status IN ('draft', 'dispatched', 'in_transit', 'received', 'discrepancy_review', 'cancelled')),
  dispatched_by UUID REFERENCES staff_members(id),
  dispatched_at TIMESTAMPTZ,
  received_by UUID REFERENCES staff_members(id),
  received_at TIMESTAMPTZ,
  reason TEXT,
  discrepancy_notes TEXT,
  idempotency_key TEXT UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (from_location_id <> to_location_id)
);

CREATE TABLE IF NOT EXISTS stock_transfer_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  transfer_id UUID NOT NULL REFERENCES stock_transfers(id) ON DELETE CASCADE,
  variant_id UUID NOT NULL REFERENCES product_variants(id),
  roll_id UUID REFERENCES rolls(id),
  sent_qty NUMERIC(14,4) NOT NULL CHECK (sent_qty > 0),
  received_qty NUMERIC(14,4) CHECK (received_qty IS NULL OR received_qty >= 0),
  discrepancy_qty NUMERIC(14,4) NOT NULL DEFAULT 0,
  unit TEXT NOT NULL,
  unit_cost_snapshot NUMERIC(14,4)
);

CREATE TABLE IF NOT EXISTS stock_counts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  count_number TEXT NOT NULL UNIQUE,
  location_id UUID NOT NULL REFERENCES locations(id),
  status TEXT NOT NULL DEFAULT 'posted' CHECK (status IN ('draft', 'posted')),
  counted_by UUID REFERENCES staff_members(id),
  counted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  notes TEXT
);

CREATE TABLE IF NOT EXISTS stock_adjustments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  stock_count_id UUID REFERENCES stock_counts(id),
  location_id UUID NOT NULL REFERENCES locations(id),
  variant_id UUID NOT NULL REFERENCES product_variants(id),
  adjustment_type TEXT NOT NULL CHECK (adjustment_type IN ('count_variance', 'damage', 'loss', 'opening_stock', 'manual_correction')),
  book_qty NUMERIC(14,4) NOT NULL,
  physical_qty NUMERIC(14,4) NOT NULL,
  variance_qty NUMERIC(14,4) NOT NULL,
  reason TEXT NOT NULL,
  created_by UUID REFERENCES staff_members(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ============================================================================
-- DOMAIN 6: FINANCE, ACCOUNTS, JOURNALS & CASH SESSIONS
-- ============================================================================

CREATE TABLE IF NOT EXISTS financial_accounts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  account_type TEXT NOT NULL CHECK (account_type IN (
    'cash_drawer', 'upi', 'bank', 'accounts_receivable', 'accounts_payable',
    'inventory', 'sales_revenue', 'sales_returns', 'cogs', 'operating_expense',
    'customer_advance', 'supplier_advance', 'owner_equity', 'gst_output', 'gst_input'
  )),
  location_id UUID REFERENCES locations(id),
  is_payment_account BOOLEAN NOT NULL DEFAULT FALSE,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS expense_categories (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL UNIQUE,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS journal_entries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  entry_number TEXT NOT NULL UNIQUE,
  entry_date TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  reference_type TEXT NOT NULL,
  reference_id UUID NOT NULL,
  location_id UUID REFERENCES locations(id),
  description TEXT NOT NULL,
  total_debit NUMERIC(14,2) NOT NULL CHECK (total_debit >= 0),
  total_credit NUMERIC(14,2) NOT NULL CHECK (total_credit >= 0),
  is_reversal BOOLEAN NOT NULL DEFAULT FALSE,
  reverses_entry_id UUID REFERENCES journal_entries(id),
  created_by UUID REFERENCES staff_members(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_balanced_journal CHECK (total_debit = total_credit)
);

CREATE TABLE IF NOT EXISTS journal_lines (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  journal_entry_id UUID NOT NULL REFERENCES journal_entries(id) ON DELETE CASCADE,
  account_id UUID NOT NULL REFERENCES financial_accounts(id),
  debit NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (debit >= 0),
  credit NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (credit >= 0),
  party_type TEXT CHECK (party_type IN ('customer', 'supplier')),
  party_id UUID,
  memo TEXT,
  CONSTRAINT chk_dr_or_cr CHECK ((debit > 0 AND credit = 0) OR (credit > 0 AND debit = 0))
);

CREATE TABLE IF NOT EXISTS cash_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  location_id UUID NOT NULL REFERENCES locations(id),
  staff_id UUID NOT NULL REFERENCES staff_members(id),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
  opening_cash NUMERIC(14,2) NOT NULL CHECK (opening_cash >= 0),
  opened_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expected_cash NUMERIC(14,2),
  counted_cash NUMERIC(14,2) CHECK (counted_cash IS NULL OR counted_cash >= 0),
  cash_difference NUMERIC(14,2),
  closing_notes TEXT,
  closed_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS cash_movements (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  cash_session_id UUID REFERENCES cash_sessions(id),
  location_id UUID NOT NULL REFERENCES locations(id),
  account_id UUID NOT NULL REFERENCES financial_accounts(id),
  direction TEXT NOT NULL CHECK (direction IN ('in', 'out')),
  amount NUMERIC(14,2) NOT NULL CHECK (amount > 0),
  movement_reason TEXT NOT NULL CHECK (movement_reason IN ('sale', 'collection', 'refund', 'expense', 'handover', 'opening', 'supplier_payment')),
  reference_id UUID,
  created_by UUID REFERENCES staff_members(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS cash_handovers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  cash_session_id UUID REFERENCES cash_sessions(id),
  from_location_id UUID NOT NULL REFERENCES locations(id),
  from_staff_id UUID NOT NULL REFERENCES staff_members(id),
  to_owner_id UUID REFERENCES staff_members(id),
  amount NUMERIC(14,2) NOT NULL CHECK (amount > 0),
  notes TEXT,
  handed_over_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ============================================================================
-- DOMAIN 7: PURCHASES & SUPPLIER MANAGEMENT
-- ============================================================================

CREATE TABLE IF NOT EXISTS purchases (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  purchase_number TEXT NOT NULL UNIQUE,
  supplier_id UUID NOT NULL REFERENCES suppliers(id),
  destination_location_id UUID NOT NULL REFERENCES locations(id),
  supplier_invoice_ref TEXT,
  purchase_date TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  status TEXT NOT NULL DEFAULT 'posted' CHECK (status IN ('draft', 'partial_received', 'posted', 'provisional_cost', 'reversed')),
  subtotal NUMERIC(14,2) NOT NULL DEFAULT 0,
  discount_total NUMERIC(14,2) NOT NULL DEFAULT 0,
  freight_charges NUMERIC(14,2) NOT NULL DEFAULT 0,
  other_charges NUMERIC(14,2) NOT NULL DEFAULT 0,
  freight_allocation_method TEXT NOT NULL DEFAULT 'by_value' CHECK (freight_allocation_method IN ('by_value', 'by_quantity')),
  tax_total NUMERIC(14,2) NOT NULL DEFAULT 0,
  grand_total NUMERIC(14,2) NOT NULL DEFAULT 0,
  amount_paid NUMERIC(14,2) NOT NULL DEFAULT 0,
  balance_payable NUMERIC(14,2) NOT NULL DEFAULT 0,
  has_provisional_cost BOOLEAN NOT NULL DEFAULT FALSE,
  notes TEXT,
  idempotency_key TEXT UNIQUE,
  created_by UUID REFERENCES staff_members(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS purchase_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  purchase_id UUID NOT NULL REFERENCES purchases(id) ON DELETE CASCADE,
  variant_id UUID NOT NULL REFERENCES product_variants(id),
  ordered_qty NUMERIC(14,4) NOT NULL CHECK (ordered_qty > 0),
  received_qty NUMERIC(14,4) NOT NULL CHECK (received_qty >= 0),
  unit TEXT NOT NULL,
  base_qty_received NUMERIC(14,4) NOT NULL CHECK (base_qty_received >= 0),
  unit_cost NUMERIC(14,4) CHECK (unit_cost IS NULL OR unit_cost >= 0),
  is_provisional_cost BOOLEAN NOT NULL DEFAULT FALSE,
  discount_amount NUMERIC(14,2) NOT NULL DEFAULT 0,
  allocated_freight NUMERIC(14,2) NOT NULL DEFAULT 0,
  landed_unit_cost NUMERIC(14,4),
  line_total NUMERIC(14,2) NOT NULL DEFAULT 0,
  stock_lot_id UUID REFERENCES stock_lots(id),
  roll_id UUID REFERENCES rolls(id)
);

CREATE TABLE IF NOT EXISTS supplier_price_history (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  supplier_id UUID NOT NULL REFERENCES suppliers(id),
  variant_id UUID NOT NULL REFERENCES product_variants(id),
  purchase_id UUID REFERENCES purchases(id),
  unit TEXT NOT NULL,
  unit_cost NUMERIC(14,4) NOT NULL,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS purchase_payments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  purchase_id UUID REFERENCES purchases(id),
  supplier_id UUID NOT NULL REFERENCES suppliers(id),
  payment_id UUID NOT NULL,
  allocated_amount NUMERIC(14,2) NOT NULL CHECK (allocated_amount > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS purchase_returns (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  return_number TEXT NOT NULL UNIQUE,
  purchase_id UUID NOT NULL REFERENCES purchases(id),
  supplier_id UUID NOT NULL REFERENCES suppliers(id),
  location_id UUID NOT NULL REFERENCES locations(id),
  variant_id UUID NOT NULL REFERENCES product_variants(id),
  qty_returned NUMERIC(14,4) NOT NULL CHECK (qty_returned > 0),
  unit TEXT NOT NULL,
  credit_amount NUMERIC(14,2) NOT NULL CHECK (credit_amount >= 0),
  reason TEXT NOT NULL,
  created_by UUID REFERENCES staff_members(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ============================================================================
-- DOMAIN 8: SALES, BILLS, PAYMENTS & RETURNS
-- ============================================================================

CREATE TABLE IF NOT EXISTS invoice_sequences (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  prefix TEXT NOT NULL UNIQUE,
  fiscal_year TEXT NOT NULL,
  current_number BIGINT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS sales (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  invoice_number TEXT UNIQUE,
  local_receipt_ref TEXT UNIQUE,
  status TEXT NOT NULL DEFAULT 'posted' CHECK (status IN ('draft', 'pending_approval', 'posted', 'reversed')),
  sale_type TEXT NOT NULL DEFAULT 'retail' CHECK (sale_type IN ('retail', 'wholesale')),
  invoice_format TEXT NOT NULL DEFAULT 'cash_memo' CHECK (invoice_format IN ('detailed_invoice', 'cash_memo')),
  location_id UUID NOT NULL REFERENCES locations(id),
  customer_id UUID NOT NULL REFERENCES customers(id),
  customer_name_snapshot TEXT NOT NULL,
  customer_phone_snapshot TEXT,
  sale_date TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  subtotal NUMERIC(14,2) NOT NULL DEFAULT 0,
  discount_total NUMERIC(14,2) NOT NULL DEFAULT 0,
  tax_enabled_snapshot BOOLEAN NOT NULL DEFAULT FALSE,
  tax_total NUMERIC(14,2) NOT NULL DEFAULT 0,
  grand_total NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (grand_total >= 0),
  amount_paid_at_sale NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (amount_paid_at_sale >= 0),
  total_collected NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (total_collected >= 0),
  balance_due NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (balance_due >= 0),
  total_cogs NUMERIC(14,2) NOT NULL DEFAULT 0,
  gross_profit NUMERIC(14,2) NOT NULL DEFAULT 0,
  has_provisional_cost BOOLEAN NOT NULL DEFAULT FALSE,
  has_negative_stock_override BOOLEAN NOT NULL DEFAULT FALSE,
  requires_approval_reason TEXT,
  approved_by UUID REFERENCES staff_members(id),
  approved_at TIMESTAMPTZ,
  reversed_by_id UUID REFERENCES sales(id),
  reversal_reason TEXT,
  notes TEXT,
  device_id TEXT,
  sync_status TEXT NOT NULL DEFAULT 'synced' CHECK (sync_status IN ('local_draft', 'waiting_sync', 'synced', 'needs_review')),
  idempotency_key TEXT UNIQUE,
  created_by UUID NOT NULL REFERENCES staff_members(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_sales_date ON sales(sale_date DESC);
CREATE INDEX IF NOT EXISTS idx_sales_customer ON sales(customer_id);
CREATE INDEX IF NOT EXISTS idx_sales_location ON sales(location_id);

CREATE TABLE IF NOT EXISTS sale_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  sale_id UUID NOT NULL REFERENCES sales(id) ON DELETE CASCADE,
  variant_id UUID NOT NULL REFERENCES product_variants(id),
  roll_id UUID REFERENCES rolls(id),
  product_name_snapshot TEXT NOT NULL,
  sku_snapshot TEXT NOT NULL,
  size_display_snapshot TEXT,
  qty NUMERIC(14,4) NOT NULL CHECK (qty > 0),
  sale_unit TEXT NOT NULL CHECK (sale_unit IN ('piece', 'metre', 'sqft')),
  base_qty_deducted NUMERIC(14,4) NOT NULL CHECK (base_qty_deducted > 0),
  base_unit_snapshot TEXT NOT NULL,
  suggested_price_snapshot NUMERIC(14,2),
  price_source TEXT NOT NULL CHECK (price_source IN ('customer_rule', 'wholesale_default', 'retail_default', 'manual_override')),
  override_reason TEXT,
  actual_unit_price NUMERIC(14,2) NOT NULL CHECK (actual_unit_price >= 0),
  line_discount NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (line_discount >= 0),
  tax_rate_snapshot NUMERIC(6,2) NOT NULL DEFAULT 0,
  tax_amount_snapshot NUMERIC(14,2) NOT NULL DEFAULT 0,
  line_total NUMERIC(14,2) NOT NULL CHECK (line_total >= 0),
  cogs_total NUMERIC(14,4) NOT NULL DEFAULT 0,
  is_provisional_cost BOOLEAN NOT NULL DEFAULT FALSE
);

CREATE TABLE IF NOT EXISTS sale_item_cost_lots (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  sale_item_id UUID NOT NULL REFERENCES sale_items(id) ON DELETE CASCADE,
  stock_lot_id UUID REFERENCES stock_lots(id),
  qty_consumed NUMERIC(14,4) NOT NULL CHECK (qty_consumed > 0),
  unit_cost_at_sale NUMERIC(14,4) NOT NULL DEFAULT 0,
  total_cost NUMERIC(14,4) NOT NULL DEFAULT 0,
  is_provisional BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS payments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  payment_number TEXT NOT NULL UNIQUE,
  direction TEXT NOT NULL CHECK (direction IN ('inbound', 'outbound')),
  party_type TEXT NOT NULL CHECK (party_type IN ('customer', 'supplier', 'expense')),
  customer_id UUID REFERENCES customers(id),
  supplier_id UUID REFERENCES suppliers(id),
  location_id UUID NOT NULL REFERENCES locations(id),
  account_id UUID NOT NULL REFERENCES financial_accounts(id),
  payment_method TEXT NOT NULL CHECK (payment_method IN ('cash', 'upi', 'bank_transfer')),
  upi_app TEXT,
  transaction_ref TEXT,
  amount NUMERIC(14,2) NOT NULL CHECK (amount > 0),
  unallocated_amount NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (unallocated_amount >= 0),
  payment_date TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  cash_session_id UUID REFERENCES cash_sessions(id),
  notes TEXT,
  is_reversal BOOLEAN NOT NULL DEFAULT FALSE,
  idempotency_key TEXT UNIQUE,
  created_by UUID NOT NULL REFERENCES staff_members(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS payment_allocations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  payment_id UUID NOT NULL REFERENCES payments(id) ON DELETE CASCADE,
  sale_id UUID REFERENCES sales(id),
  purchase_id UUID REFERENCES purchases(id),
  allocated_amount NUMERIC(14,2) NOT NULL CHECK (allocated_amount > 0),
  allocated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS sale_payments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  sale_id UUID NOT NULL REFERENCES sales(id) ON DELETE CASCADE,
  payment_id UUID NOT NULL REFERENCES payments(id) ON DELETE CASCADE,
  method TEXT NOT NULL CHECK (method IN ('cash', 'upi', 'bank_transfer')),
  upi_app TEXT,
  transaction_ref TEXT,
  amount NUMERIC(14,2) NOT NULL CHECK (amount > 0)
);

CREATE TABLE IF NOT EXISTS sales_returns (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  return_number TEXT NOT NULL UNIQUE,
  sale_id UUID NOT NULL REFERENCES sales(id),
  customer_id UUID NOT NULL REFERENCES customers(id),
  location_id UUID NOT NULL REFERENCES locations(id),
  status TEXT NOT NULL DEFAULT 'posted' CHECK (status IN ('requested', 'approved', 'posted', 'rejected')),
  return_type TEXT NOT NULL DEFAULT 'return' CHECK (return_type IN ('return', 'full_cancellation')),
  settlement_mode TEXT NOT NULL CHECK (settlement_mode IN ('cash_refund', 'upi_refund', 'bank_refund', 'customer_credit')),
  refund_account_id UUID REFERENCES financial_accounts(id),
  total_return_amount NUMERIC(14,2) NOT NULL CHECK (total_return_amount >= 0),
  reason TEXT NOT NULL,
  requested_by UUID NOT NULL REFERENCES staff_members(id),
  approved_by UUID REFERENCES staff_members(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS sales_return_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  sales_return_id UUID NOT NULL REFERENCES sales_returns(id) ON DELETE CASCADE,
  sale_item_id UUID NOT NULL REFERENCES sale_items(id),
  variant_id UUID NOT NULL REFERENCES product_variants(id),
  qty_returned NUMERIC(14,4) NOT NULL CHECK (qty_returned > 0),
  base_qty_returned NUMERIC(14,4) NOT NULL CHECK (base_qty_returned > 0),
  inspection_result TEXT NOT NULL CHECK (inspection_result IN ('sellable', 'damaged')),
  refund_amount NUMERIC(14,2) NOT NULL CHECK (refund_amount >= 0)
);

CREATE TABLE IF NOT EXISTS expenses (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  expense_number TEXT NOT NULL UNIQUE,
  category_id UUID NOT NULL REFERENCES expense_categories(id),
  location_id UUID NOT NULL REFERENCES locations(id),
  account_id UUID NOT NULL REFERENCES financial_accounts(id),
  payment_method TEXT NOT NULL CHECK (payment_method IN ('cash', 'upi', 'bank_transfer')),
  amount NUMERIC(14,2) NOT NULL CHECK (amount > 0),
  payee TEXT,
  expense_date TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  notes TEXT,
  attachment_path TEXT,
  cash_session_id UUID REFERENCES cash_sessions(id),
  idempotency_key TEXT UNIQUE,
  created_by UUID NOT NULL REFERENCES staff_members(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ============================================================================
-- DOMAIN 9: APPROVALS, ANALYTICS, OPERATIONS, AUDIT & SYNC
-- ============================================================================

CREATE TABLE IF NOT EXISTS approval_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  request_type TEXT NOT NULL CHECK (request_type IN ('price_override', 'discount_limit', 'return_cancellation', 'negative_stock')),
  reference_type TEXT NOT NULL,
  reference_id UUID NOT NULL,
  location_id UUID NOT NULL REFERENCES locations(id),
  requested_by UUID NOT NULL REFERENCES staff_members(id),
  reason TEXT NOT NULL,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  reviewed_by UUID REFERENCES staff_members(id),
  review_notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  reviewed_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS daily_business_summaries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  summary_date DATE NOT NULL,
  location_id UUID NOT NULL REFERENCES locations(id),
  gross_sales NUMERIC(14,2) NOT NULL DEFAULT 0,
  returns_total NUMERIC(14,2) NOT NULL DEFAULT 0,
  net_sales NUMERIC(14,2) NOT NULL DEFAULT 0,
  confirmed_cogs NUMERIC(14,2) NOT NULL DEFAULT 0,
  confirmed_gross_profit NUMERIC(14,2) NOT NULL DEFAULT 0,
  provisional_sales_count INT NOT NULL DEFAULT 0,
  expenses_total NUMERIC(14,2) NOT NULL DEFAULT 0,
  cash_collected NUMERIC(14,2) NOT NULL DEFAULT 0,
  upi_collected NUMERIC(14,2) NOT NULL DEFAULT 0,
  bank_collected NUMERIC(14,2) NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(summary_date, location_id)
);

CREATE TABLE IF NOT EXISTS product_metrics (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  variant_id UUID NOT NULL UNIQUE REFERENCES product_variants(id) ON DELETE CASCADE,
  total_qty_sold NUMERIC(14,4) NOT NULL DEFAULT 0,
  total_revenue NUMERIC(14,2) NOT NULL DEFAULT 0,
  total_confirmed_profit NUMERIC(14,2) NOT NULL DEFAULT 0,
  last_sold_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS customer_metrics (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id UUID NOT NULL UNIQUE REFERENCES customers(id) ON DELETE CASCADE,
  lifetime_sales NUMERIC(14,2) NOT NULL DEFAULT 0,
  total_paid NUMERIC(14,2) NOT NULL DEFAULT 0,
  outstanding_balance NUMERIC(14,2) NOT NULL DEFAULT 0,
  last_purchase_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS location_metrics (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  location_id UUID NOT NULL UNIQUE REFERENCES locations(id) ON DELETE CASCADE,
  mtd_sales NUMERIC(14,2) NOT NULL DEFAULT 0,
  mtd_collections NUMERIC(14,2) NOT NULL DEFAULT 0,
  mtd_expenses NUMERIC(14,2) NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS business_insights (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  insight_type TEXT NOT NULL,
  title TEXT NOT NULL,
  explanation TEXT NOT NULL,
  source_metrics JSONB NOT NULL DEFAULT '{}'::jsonb,
  date_range_label TEXT NOT NULL,
  is_forecast BOOLEAN NOT NULL DEFAULT FALSE,
  confidence_label TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  action TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id UUID NOT NULL,
  location_id UUID REFERENCES locations(id),
  actor_id UUID REFERENCES staff_members(id),
  actor_name_snapshot TEXT NOT NULL,
  old_values JSONB,
  new_values JSONB,
  reason TEXT,
  device_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS document_files (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  entity_type TEXT NOT NULL,
  entity_id UUID NOT NULL,
  file_name TEXT NOT NULL,
  storage_path TEXT NOT NULL,
  mime_type TEXT,
  uploaded_by UUID REFERENCES staff_members(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS notifications (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  recipient_role TEXT NOT NULL DEFAULT 'owner',
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT 'info' CHECK (severity IN ('info', 'warning', 'action_required')),
  link_path TEXT,
  is_read BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS backup_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  backup_type TEXT NOT NULL CHECK (backup_type IN ('manual_json_export', 'scheduled_snapshot', 'restore_verification')),
  record_count INT NOT NULL DEFAULT 0,
  checksum TEXT,
  notes TEXT,
  created_by UUID REFERENCES staff_members(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS sync_devices (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  device_code TEXT NOT NULL UNIQUE,
  device_name TEXT NOT NULL,
  assigned_location_id UUID REFERENCES locations(id),
  is_primary_billing_device BOOLEAN NOT NULL DEFAULT FALSE,
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS sync_outbox (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  device_code TEXT NOT NULL,
  sequence_num BIGINT NOT NULL,
  dependency_tier INT NOT NULL CHECK (dependency_tier BETWEEN 1 AND 4),
  action_type TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  payload JSONB NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'synced', 'conflict', 'failed')),
  retry_count INT NOT NULL DEFAULT 0,
  error_message TEXT,
  local_created_at TIMESTAMPTZ NOT NULL,
  server_accepted_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS sync_checkpoints (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  device_code TEXT NOT NULL UNIQUE,
  last_pulled_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_pushed_seq BIGINT NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS sync_conflicts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  outbox_id UUID REFERENCES sync_outbox(id),
  device_code TEXT NOT NULL,
  conflict_type TEXT NOT NULL CHECK (conflict_type IN ('insufficient_stock', 'price_limit_exceeded', 'disabled_staff', 'record_version_mismatch')),
  entity_type TEXT NOT NULL,
  entity_id UUID NOT NULL,
  local_payload JSONB NOT NULL,
  server_state JSONB,
  resolution_status TEXT NOT NULL DEFAULT 'needs_review' CHECK (resolution_status IN ('needs_review', 'approved_override', 'reversed', 'resolved')),
  resolved_by UUID REFERENCES staff_members(id),
  resolution_notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  resolved_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value JSONB NOT NULL,
  updated_by UUID REFERENCES staff_members(id),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
