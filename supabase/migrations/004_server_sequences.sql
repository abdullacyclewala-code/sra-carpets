-- ============================================================================
-- 004_server_sequences.sql
-- Multi-device numbering.
--
-- Two devices working offline both start at SRA/2026-27/0001 and both mint
-- SRA-DM-100001. Whichever pushes second used to be rejected on a unique
-- constraint, so its bill was stranded in the outbox forever.
--
-- The server is the only place that can arbitrate numbering, so these helpers
-- let it reassign a permanent number and tell the device what it got. The
-- device keeps its local reference, so nothing is lost and no number is
-- skipped.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- The counter table needs a key the atomic upsert can target.
-- ---------------------------------------------------------------------------
ALTER TABLE public.invoice_sequences
  ADD CONSTRAINT invoice_sequences_prefix_fy_key UNIQUE (prefix, fiscal_year);

-- ---------------------------------------------------------------------------
-- Atomic counter pull for invoice numbers (PREFIX/FY/NNNN)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_next_invoice_number(
  p_prefix      text,
  p_fiscal_year text
) RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_number bigint;
BEGIN
  INSERT INTO public.invoice_sequences (id, prefix, fiscal_year, current_number, updated_at)
  VALUES (gen_random_uuid(), p_prefix, p_fiscal_year, 1, now())
  ON CONFLICT (prefix, fiscal_year)
  DO UPDATE SET current_number = public.invoice_sequences.current_number + 1,
                updated_at     = now()
  RETURNING current_number INTO v_number;

  RETURN v_number;
EXCEPTION
  WHEN unique_violation THEN
    -- concurrent first insert; retry as an update
    UPDATE public.invoice_sequences
       SET current_number = current_number + 1, updated_at = now()
     WHERE prefix = p_prefix AND fiscal_year = p_fiscal_year
    RETURNING current_number INTO v_number;
    RETURN v_number;
END;
$$;

-- ---------------------------------------------------------------------------
-- Is a permanent invoice number already taken by a different bill?
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_invoice_number_available(
  p_invoice_number text,
  p_sale_id        uuid
) RETURNS boolean
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT NOT EXISTS (
    SELECT 1 FROM public.sales
     WHERE invoice_number = p_invoice_number
       AND id <> p_sale_id
  );
$$;

-- ---------------------------------------------------------------------------
-- Renumber a bill the server rejected because another device holds that
-- number. Returns the number the device must now use.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_assign_invoice_number(
  p_sale_id uuid,
  p_prefix  text,
  p_fiscal_year text
) RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_next    bigint;
  v_number  text;
  v_attempt int := 0;
BEGIN
  LOOP
    v_attempt := v_attempt + 1;
    v_next   := public.rpc_next_invoice_number(p_prefix, p_fiscal_year);
    v_number := format('%s/%s/%s', p_prefix, p_fiscal_year, lpad(v_next::text, 4, '0'));

    EXIT WHEN public.rpc_invoice_number_available(v_number, p_sale_id);
    EXIT WHEN v_attempt >= 50;
  END LOOP;

  UPDATE public.sales
     SET invoice_number = v_number
   WHERE id = p_sale_id;

  RETURN v_number;
END;
$$;

-- ---------------------------------------------------------------------------
-- SKU arbitration. When a device's permanent SKU already belongs to another
-- product, hand back the next free number in the same series so the device can
-- rename its row and retry. Both rows survive; neither number is reused.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_assign_sku(
  p_series text,          -- e.g. 'SRA-DM-'
  p_owner_id uuid         -- the product asking for a number
) RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_max    bigint := 100000;
  v_taken  bigint;
  v_next   bigint;
BEGIN
  -- highest number currently in this series, across both tables
  SELECT max(COALESCE(NULLIF(regexp_replace(sku, '^' || p_series, ''), '')::bigint, 0))
    INTO v_taken
    FROM public.products
   WHERE sku LIKE p_series || '%'
     AND sku ~ ('^' || p_series || '\d+$');

  IF v_taken IS NOT NULL AND v_taken > v_max THEN v_max := v_taken; END IF;

  v_next := v_max + 1;
  WHILE EXISTS (SELECT 1 FROM public.products WHERE sku = p_series || v_next::text) LOOP
    v_next := v_next + 1;
  END LOOP;

  RETURN p_series || v_next::text;
END;
$$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    GRANT EXECUTE ON FUNCTION public.rpc_next_invoice_number(text, text)      TO authenticated;
    GRANT EXECUTE ON FUNCTION public.rpc_invoice_number_available(text, uuid) TO authenticated;
    GRANT EXECUTE ON FUNCTION public.rpc_assign_invoice_number(uuid, text, text) TO authenticated;
    GRANT EXECUTE ON FUNCTION public.rpc_assign_sku(text, uuid)               TO authenticated;
  END IF;
END $$;
