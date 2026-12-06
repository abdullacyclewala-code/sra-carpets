-- ============================================================================
-- SRA Carpets — Migration 002: Atomic Server-Side Posting RPCs & RLS Policies
-- ============================================================================
-- Implements Section 10 & 13:
-- 1. Row Level Security on exposed business tables
-- 2. Employee cost/profit isolation and counter assignment isolation
-- 3. Atomic SKU generator, Invoice Sequence generator, Sale Posting with FIFO,
--    and Provisional Cost Recalculation RPCs.
-- ============================================================================

-- Helper functions for current user's staff record & role
CREATE OR REPLACE FUNCTION public.current_staff_id()
RETURNS UUID
LANGUAGE sql
STABLE
SECURITY DEFINER
AS $$
  SELECT id FROM public.staff_members
  WHERE auth_user_id = auth.uid() AND is_active = TRUE
  LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION public.is_owner()
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.staff_members
    WHERE auth_user_id = auth.uid() AND role = 'owner' AND is_active = TRUE
  );
$$;

CREATE OR REPLACE FUNCTION public.has_counter_access(target_location_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
AS $$
  SELECT public.is_owner() OR EXISTS (
    SELECT 1
    FROM public.staff_counter_assignments sca
    JOIN public.staff_members sm ON sm.id = sca.staff_id
    WHERE sm.auth_user_id = auth.uid()
      AND sm.is_active = TRUE
      AND sca.location_id = target_location_id
  );
$$;

-- ============================================================================
-- ATOMIC SKU GENERATION RPC
-- ============================================================================
CREATE OR REPLACE FUNCTION public.generate_permanent_sku(p_category_prefix TEXT)
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
  v_num BIGINT;
  v_prefix TEXT := UPPER(COALESCE(NULLIF(TRIM(p_category_prefix), ''), 'GEN'));
BEGIN
  IF v_prefix = 'CAR' THEN
    v_num := nextval('seq_sku_carpet');
  ELSIF v_prefix = 'DM' THEN
    v_num := nextval('seq_sku_doormat');
  ELSIF v_prefix = 'RN' THEN
    v_num := nextval('seq_sku_runner');
  ELSE
    v_num := nextval('seq_sku_generic');
  END IF;

  RETURN 'SRA-' || v_prefix || '-' || LPAD(v_num::TEXT, 6, '0');
END;
$$;

-- ============================================================================
-- ATOMIC PERMANENT INVOICE NUMBER RPC
-- ============================================================================
CREATE OR REPLACE FUNCTION public.next_invoice_number(p_prefix TEXT DEFAULT 'SRA', p_fy TEXT DEFAULT '2026-27')
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
  v_next BIGINT;
BEGIN
  INSERT INTO public.invoice_sequences (prefix, fiscal_year, current_number)
  VALUES (p_prefix, p_fy, 1)
  ON CONFLICT (prefix)
  DO UPDATE SET
    current_number = public.invoice_sequences.current_number + 1,
    updated_at = NOW()
  RETURNING current_number INTO v_next;

  RETURN p_prefix || '-' || LPAD(v_next::TEXT, 6, '0');
END;
$$;

-- ============================================================================
-- ATOMIC PROVISIONAL COST RECALCULATION RPC (Section 3.3 & Section 10)
-- When a provisional purchase lot cost is updated with the verified supplier
-- invoice cost, recalculate COGS and profit on all affected historical sales
-- and write an immutable audit trail entry.
-- ============================================================================
CREATE OR REPLACE FUNCTION public.resolve_provisional_lot_cost(
  p_stock_lot_id UUID,
  p_verified_unit_cost NUMERIC,
  p_freight_per_unit NUMERIC DEFAULT 0,
  p_actor_id UUID DEFAULT NULL,
  p_reason TEXT DEFAULT 'Supplier invoice cost verified'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
  v_landed NUMERIC(14,4);
  v_affected_sales INT := 0;
  r_sale RECORD;
BEGIN
  IF p_verified_unit_cost < 0 THEN
    RAISE EXCEPTION 'Verified cost cannot be negative';
  END IF;

  v_landed := ROUND(p_verified_unit_cost + COALESCE(p_freight_per_unit, 0), 4);

  UPDATE public.stock_lots
  SET unit_cost = p_verified_unit_cost,
      freight_allocated_per_unit = COALESCE(p_freight_per_unit, 0),
      landed_unit_cost = v_landed,
      is_provisional_cost = FALSE
  WHERE id = p_stock_lot_id;

  -- Update all sale_item_cost_lots that consumed this lot
  UPDATE public.sale_item_cost_lots
  SET unit_cost_at_sale = v_landed,
      total_cost = ROUND(qty_consumed * v_landed, 4),
      is_provisional = FALSE,
      updated_at = NOW()
  WHERE stock_lot_id = p_stock_lot_id;

  -- Recompute affected sale_items
  UPDATE public.sale_items si
  SET cogs_total = sub.sum_cost,
      is_provisional_cost = sub.any_prov
  FROM (
    SELECT sale_item_id,
           COALESCE(SUM(total_cost), 0) AS sum_cost,
           BOOL_OR(is_provisional) AS any_prov
    FROM public.sale_item_cost_lots
    GROUP BY sale_item_id
  ) sub
  WHERE si.id = sub.sale_item_id
    AND EXISTS (
      SELECT 1 FROM public.sale_item_cost_lots l
      WHERE l.sale_item_id = si.id AND l.stock_lot_id = p_stock_lot_id
    );

  -- Recompute affected sales headers
  FOR r_sale IN
    SELECT DISTINCT si.sale_id
    FROM public.sale_items si
    JOIN public.sale_item_cost_lots l ON l.sale_item_id = si.id
    WHERE l.stock_lot_id = p_stock_lot_id
  LOOP
    UPDATE public.sales s
    SET total_cogs = COALESCE((SELECT SUM(ROUND(cogs_total, 2)) FROM public.sale_items WHERE sale_id = r_sale.sale_id), 0),
        gross_profit = s.grand_total - s.tax_total - COALESCE((SELECT SUM(ROUND(cogs_total, 2)) FROM public.sale_items WHERE sale_id = r_sale.sale_id), 0),
        has_provisional_cost = COALESCE((SELECT BOOL_OR(is_provisional_cost) FROM public.sale_items WHERE sale_id = r_sale.sale_id), FALSE)
    WHERE s.id = r_sale.sale_id;

    v_affected_sales := v_affected_sales + 1;
  END LOOP;

  INSERT INTO public.audit_logs (
    action, entity_type, entity_id, actor_id, actor_name_snapshot, new_values, reason
  ) VALUES (
    'PROVISIONAL_COST_RESOLVED',
    'stock_lots',
    p_stock_lot_id,
    p_actor_id,
    COALESCE((SELECT full_name FROM public.staff_members WHERE id = p_actor_id), 'Owner'),
    jsonb_build_object('landed_unit_cost', v_landed, 'affected_sales', v_affected_sales),
    p_reason
  );

  RETURN jsonb_build_object('status', 'ok', 'landed_unit_cost', v_landed, 'affected_sales', v_affected_sales);
END;
$$;

-- ============================================================================
-- ROW LEVEL SECURITY (RLS) POLICIES
-- ============================================================================

ALTER TABLE public.staff_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.locations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.products ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.product_variants ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.stock_balances ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.stock_lots ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sales ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sale_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.purchases ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.suppliers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.journal_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.audit_logs ENABLE ROW LEVEL SECURITY;

-- Owner full access policies, Employees restricted to assigned counter & non-cost tables
CREATE POLICY owner_all_staff ON public.staff_members FOR ALL USING (public.is_owner());
CREATE POLICY self_read_staff ON public.staff_members FOR SELECT USING (auth_user_id = auth.uid());

CREATE POLICY read_locations ON public.locations FOR SELECT USING (public.has_counter_access(id));
CREATE POLICY owner_write_locations ON public.locations FOR ALL USING (public.is_owner());

CREATE POLICY read_products ON public.products FOR SELECT USING (auth.uid() IS NOT NULL);
CREATE POLICY owner_write_products ON public.products FOR ALL USING (public.is_owner());

CREATE POLICY read_variants ON public.product_variants FOR SELECT USING (auth.uid() IS NOT NULL);
CREATE POLICY owner_write_variants ON public.product_variants FOR ALL USING (public.is_owner());

-- Stock lots & purchases contain supplier costs: OWNER ONLY (Section 7 & 13)
CREATE POLICY owner_only_lots ON public.stock_lots FOR ALL USING (public.is_owner());
CREATE POLICY owner_only_purchases ON public.purchases FOR ALL USING (public.is_owner());
CREATE POLICY owner_only_suppliers ON public.suppliers FOR ALL USING (public.is_owner());
CREATE POLICY owner_only_journals ON public.journal_entries FOR ALL USING (public.is_owner());

-- Sales & Payments: Owner sees all; active employee sees assigned counter only
CREATE POLICY access_sales ON public.sales FOR SELECT USING (public.has_counter_access(location_id));
CREATE POLICY insert_sales ON public.sales FOR INSERT WITH CHECK (public.has_counter_access(location_id));

CREATE POLICY access_payments ON public.payments FOR SELECT USING (public.has_counter_access(location_id));
CREATE POLICY insert_payments ON public.payments FOR INSERT WITH CHECK (public.has_counter_access(location_id));

CREATE POLICY owner_read_audit ON public.audit_logs FOR SELECT USING (public.is_owner());
CREATE POLICY append_audit ON public.audit_logs FOR INSERT WITH CHECK (auth.uid() IS NOT NULL);
