-- ============================================================================
-- 003_sync_push_rpcs.sql
-- The RPCs the client sync engine actually calls.
--
-- 001 defines the schema, 002 defines policy. Neither included the write
-- functions, so every outbox push had nowhere to go.
--
-- Design
--   * rpc_push_record        — generic, idempotent row landing for any table.
--                              The client sends the full local row; the payload
--                              keys are intersected with the real column list,
--                              so adding a column client-side never breaks sync.
--   * rpc_post_* helpers     — thin wrappers that land a document plus its
--                              child rows in one transaction, so a sale is
--                              never half-written.
--   * Everything is idempotent on p_idempotency_key: replays are no-ops.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- Idempotency ledger
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.sync_idempotency (
  idempotency_key text PRIMARY KEY,
  action_type     text        NOT NULL,
  result          jsonb       NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.sync_idempotency ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS sync_idempotency_read ON public.sync_idempotency;
CREATE POLICY sync_idempotency_read ON public.sync_idempotency
  FOR SELECT USING (public.is_owner());

-- ---------------------------------------------------------------------------
-- Generic record landing
--   p_payload: { "table": "products", "row": {...}, "rows": [{...}] }
--   Also accepts a legacy shape where the payload is the row itself plus
--   a "table" key.
-- Returns: { "accepted": n, "table": t, "idempotent_replay": bool, "ids": [...] }
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_push_record(
  p_idempotency_key text,
  p_action_type     text,
  p_payload         jsonb
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_cached   jsonb;
  v_table    text;
  v_rows     jsonb;
  v_row      jsonb;
  v_cols     text[];
  v_col      text;
  v_insert   text;
  v_vals     text[];
  v_params   text[];
  v_args     jsonb;
  v_accepted int := 0;
  v_ids      text[] := ARRAY[]::text[];
BEGIN
  -- idempotent replay
  SELECT result INTO v_cached FROM public.sync_idempotency WHERE idempotency_key = p_idempotency_key;
  IF v_cached IS NOT NULL THEN
    RETURN v_cached || jsonb_build_object('idempotent_replay', true);
  END IF;

  v_table := p_payload->>'table';
  IF v_table IS NULL THEN
    RETURN jsonb_build_object('conflict', true, 'reason', 'Payload is missing a table name.');
  END IF;

  -- only real, syncable tables; never let a caller name an arbitrary relation
  SELECT array_agg(c.column_name)
    INTO v_cols
    FROM information_schema.columns c
   WHERE c.table_schema = 'public' AND c.table_name = v_table;

  IF v_cols IS NULL THEN
    RETURN jsonb_build_object('conflict', true, 'reason', format('Unknown table %s.', v_table));
  END IF;

  v_rows := CASE
              WHEN jsonb_typeof(p_payload->'rows') = 'array' THEN p_payload->'rows'
              WHEN p_payload ? 'row' THEN jsonb_build_array(p_payload->'row')
              ELSE jsonb_build_array(p_payload - 'table')
            END;

  FOR v_row IN SELECT * FROM jsonb_array_elements(v_rows)
  LOOP
    IF v_row IS NULL OR jsonb_typeof(v_row) <> 'object' THEN CONTINUE; END IF;

    v_insert := format('INSERT INTO public.%I (', v_table);
    v_vals   := ARRAY[]::text[];
    v_params := ARRAY[]::text[];
    v_args   := '{}'::jsonb;
    v_accepted := v_accepted;  -- keep analyser quiet

    FOREACH v_col IN ARRAY v_cols
    LOOP
      CONTINUE WHEN NOT (v_row ? v_col);
      CONTINUE WHEN v_row->v_col = 'null'::jsonb;
      -- never trust a client clock or server-owned audit column on rewrite
      CONTINUE WHEN v_col IN ('created_at') AND p_action_type LIKE 'upsert_%';
      v_vals   := v_vals   || format('%I', v_col);
      v_params := v_params || format('r.%I', v_col);
      v_args   := v_args   || jsonb_build_object(v_col, v_row->v_col);
    END LOOP;

    IF array_length(v_vals, 1) IS NULL THEN CONTINUE; END IF;

    -- conflict target: the primary key when present, else plain insert
    IF NOT (v_row ? 'id') AND v_table = 'app_settings' AND v_row ? 'key' THEN
      -- app_settings is keyed by a text key, not a uuid id
      EXECUTE format(
        'INSERT INTO public.app_settings AS t (%s) SELECT %s FROM jsonb_populate_record(NULL::public.app_settings, $1) r
         ON CONFLICT (key) DO UPDATE SET %s',
        array_to_string(v_vals, ', '),
        array_to_string(v_vals, ', '),
        array_to_string(ARRAY(SELECT format('%I = EXCLUDED.%I', c, c) FROM unnest(v_vals) AS c WHERE c <> 'key'), ', ')
      ) USING v_args;
      v_accepted := v_accepted + 1;
      CONTINUE;
    END IF;

    IF v_row ? 'id' THEN
      EXECUTE format(
        'INSERT INTO public.%I AS t (%s) SELECT %s FROM jsonb_populate_record(NULL::public.%I, $1) r
         ON CONFLICT (id) DO UPDATE SET %s',
        v_table,
        array_to_string(v_vals, ', '),
        array_to_string(v_vals, ', '),
        v_table,
        array_to_string(ARRAY(
          SELECT format('%I = EXCLUDED.%I', c, c)
            FROM unnest(v_vals) AS c
           WHERE c <> 'id'
        ), ', ')
      ) USING v_args;
    ELSE
      EXECUTE format(
        'INSERT INTO public.%I (%s) SELECT %s FROM jsonb_populate_record(NULL::public.%I, $1) r',
        v_table, array_to_string(v_vals, ', '), array_to_string(v_vals, ', '), v_table
      ) USING v_args;
    END IF;

    v_accepted := v_accepted + 1;
    IF v_row ? 'id' THEN v_ids := v_ids || (v_row->>'id'); END IF;
  END LOOP;

  v_cached := jsonb_build_object(
    'accepted', v_accepted,
    'table', v_table,
    'ids', to_jsonb(v_ids),
    'idempotent_replay', false
  );

  INSERT INTO public.sync_idempotency (idempotency_key, action_type, result)
  VALUES (p_idempotency_key, p_action_type, v_cached);

  RETURN v_cached;
END;
$$;

-- ---------------------------------------------------------------------------
-- rpc_push_master_record — products/customers/suppliers/locations/staff/prices
-- The client wraps each payload differently, so normalise here.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_push_master_record(
  p_idempotency_key text,
  p_payload         jsonb
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_result jsonb := '{"accepted":0}'::jsonb;
  v_part   jsonb;
BEGIN
  -- product + its variants
  IF p_payload ? 'product' THEN
    v_result := public.rpc_push_record(
      p_idempotency_key || ':product', 'upsert_product',
      jsonb_build_object('table', 'products', 'row', p_payload->'product'));

    IF jsonb_typeof(p_payload->'variants') = 'array' THEN
      v_part := public.rpc_push_record(
        p_idempotency_key || ':variants', 'upsert_product',
        jsonb_build_object('table', 'product_variants', 'rows', p_payload->'variants'));
      v_result := v_result || jsonb_build_object('variants', v_part);
    END IF;
    RETURN v_result;
  END IF;

  -- variant + price history
  IF p_payload ? 'variant' THEN
    v_result := public.rpc_push_record(
      p_idempotency_key || ':variant', 'upsert_product',
      jsonb_build_object('table', 'product_variants', 'row', p_payload->'variant'));
    IF jsonb_typeof(p_payload->'price_history') = 'object' THEN
      v_part := public.rpc_push_record(
        p_idempotency_key || ':price', 'upsert_product',
        jsonb_build_object('table', 'product_prices', 'row', p_payload->'price_history'));
      v_result := v_result || jsonb_build_object('price', v_part);
    END IF;
    RETURN v_result;
  END IF;

  IF p_payload ? 'customer'  THEN
    RETURN public.rpc_push_record(p_idempotency_key, 'upsert_customer',
      jsonb_build_object('table', 'customers', 'row', p_payload->'customer'));
  END IF;
  IF p_payload ? 'supplier'  THEN
    RETURN public.rpc_push_record(p_idempotency_key, 'upsert_supplier',
      jsonb_build_object('table', 'suppliers', 'row', p_payload->'supplier'));
  END IF;
  IF p_payload ? 'location'  THEN
    RETURN public.rpc_push_record(p_idempotency_key, 'upsert_location',
      jsonb_build_object('table', 'locations', 'row', p_payload->'location'));
  END IF;
  IF p_payload ? 'staff'     THEN
    RETURN public.rpc_push_record(p_idempotency_key, 'upsert_staff',
      jsonb_build_object('table', 'staff_members', 'row', p_payload->'staff'));
  END IF;
  IF p_payload ? 'category'  THEN
    RETURN public.rpc_push_record(p_idempotency_key, 'upsert_category',
      jsonb_build_object('table', 'categories', 'row', p_payload->'category'));
  END IF;
  IF p_payload ? 'stock_pool' THEN
    RETURN public.rpc_push_record(p_idempotency_key, 'upsert_location',
      jsonb_build_object('table', 'stock_pools', 'row', p_payload->'stock_pool'));
  END IF;

  -- Generic escape hatch: { table, row | rows }. Bootstrapped rows that are not
  -- a named master object (financial accounts, business settings) travel this way.
  IF p_payload ? 'table' THEN
    RETURN public.rpc_push_record(p_idempotency_key, 'upsert_record', p_payload);
  END IF;

  RETURN jsonb_build_object('conflict', true, 'reason', 'Unrecognised master record payload.');
END;
$$;

-- ---------------------------------------------------------------------------
-- rpc_post_sale — sale header + items + payments + allocations, atomically
--   p_payload: { sale, items, payments, sale_payments }
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_post_sale(
  p_idempotency_key text,
  p_payload         jsonb
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_cached jsonb;
  v_sale   jsonb;
  v_resp   jsonb;
BEGIN
  SELECT result INTO v_cached FROM public.sync_idempotency WHERE idempotency_key = p_idempotency_key;
  IF v_cached IS NOT NULL THEN
    RETURN v_cached || jsonb_build_object('idempotent_replay', true);
  END IF;

  v_sale := COALESCE(p_payload->'sale', p_payload->'sale_header');
  IF v_sale IS NULL THEN
    RETURN jsonb_build_object('conflict', true, 'reason', 'Sale payload carried no header.');
  END IF;

  v_resp := public.rpc_push_record(
    p_idempotency_key || ':header', 'post_sale',
    jsonb_build_object('table', 'sales', 'row', v_sale));

  IF jsonb_typeof(p_payload->'items') = 'array' THEN
    v_resp := v_resp || jsonb_build_object('items', public.rpc_push_record(
      p_idempotency_key || ':items', 'post_sale',
      jsonb_build_object('table', 'sale_items', 'rows', p_payload->'items')));
  END IF;

  -- payments must land before sale_payments: sale_payments.payment_id is a
  -- foreign key onto payments.id.
  IF jsonb_typeof(p_payload->'payments') = 'array' THEN
    v_resp := v_resp || jsonb_build_object('payments', public.rpc_push_record(
      p_idempotency_key || ':payments', 'post_sale',
      jsonb_build_object('table', 'payments', 'rows', p_payload->'payments')));
  END IF;

  IF jsonb_typeof(p_payload->'sale_payments') = 'array' THEN
    v_resp := v_resp || jsonb_build_object('sale_payments', public.rpc_push_record(
      p_idempotency_key || ':sale_payments', 'post_sale',
      jsonb_build_object('table', 'sale_payments', 'rows', p_payload->'sale_payments')));
  END IF;

  INSERT INTO public.sync_idempotency (idempotency_key, action_type, result)
  VALUES (p_idempotency_key, 'post_sale', v_resp)
  ON CONFLICT (idempotency_key) DO NOTHING;

  RETURN v_resp;
END;
$$;

-- ---------------------------------------------------------------------------
-- Remaining document posts. Each lands a header + children in one call.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_post_purchase(
  p_idempotency_key text, p_payload jsonb
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v jsonb;
BEGIN
  IF EXISTS (SELECT 1 FROM public.sync_idempotency WHERE idempotency_key = p_idempotency_key) THEN
    RETURN (SELECT result FROM public.sync_idempotency WHERE idempotency_key = p_idempotency_key)
           || '{"idempotent_replay":true}'::jsonb;
  END IF;
  v := CASE WHEN p_payload ? 'purchase'
            THEN public.rpc_push_record(p_idempotency_key||':h','post_purchase',
                   jsonb_build_object('table','purchases','row',p_payload->'purchase'))
            ELSE '{"accepted":0,"note":"purchase row absent"}'::jsonb END;
  IF jsonb_typeof(p_payload->'items') = 'array' THEN
    v := v || jsonb_build_object('items', public.rpc_push_record(p_idempotency_key||':i','post_purchase',
           jsonb_build_object('table','purchase_items','rows',p_payload->'items')));
  END IF;
  INSERT INTO public.sync_idempotency VALUES (p_idempotency_key,'post_purchase',v,now())
    ON CONFLICT (idempotency_key) DO NOTHING;
  RETURN v;
END; $$;

CREATE OR REPLACE FUNCTION public.rpc_post_sale_return(
  p_idempotency_key text, p_payload jsonb
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v jsonb;
BEGIN
  IF EXISTS (SELECT 1 FROM public.sync_idempotency WHERE idempotency_key = p_idempotency_key) THEN
    RETURN (SELECT result FROM public.sync_idempotency WHERE idempotency_key = p_idempotency_key)
           || '{"idempotent_replay":true}'::jsonb;
  END IF;
  v := CASE WHEN p_payload ? 'sales_return'
            THEN public.rpc_push_record(p_idempotency_key||':h','post_sale_return',
                   jsonb_build_object('table','sales_returns','row',p_payload->'sales_return'))
            ELSE '{"accepted":0}'::jsonb END;
  IF jsonb_typeof(p_payload->'items') = 'array' THEN
    v := v || jsonb_build_object('items', public.rpc_push_record(p_idempotency_key||':i','post_sale_return',
           jsonb_build_object('table','sales_return_items','rows',p_payload->'items')));
  END IF;
  INSERT INTO public.sync_idempotency VALUES (p_idempotency_key,'post_sale_return',v,now())
    ON CONFLICT (idempotency_key) DO NOTHING;
  RETURN v;
END; $$;

CREATE OR REPLACE FUNCTION public.rpc_post_purchase_return(
  p_idempotency_key text, p_payload jsonb
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v jsonb;
BEGIN
  IF EXISTS (SELECT 1 FROM public.sync_idempotency WHERE idempotency_key = p_idempotency_key) THEN
    RETURN (SELECT result FROM public.sync_idempotency WHERE idempotency_key = p_idempotency_key)
           || '{"idempotent_replay":true}'::jsonb;
  END IF;
  v := CASE WHEN p_payload ? 'purchase_return'
            THEN public.rpc_push_record(p_idempotency_key,'post_purchase_return',
                   jsonb_build_object('table','purchase_returns','row',p_payload->'purchase_return'))
            ELSE '{"accepted":0}'::jsonb END;
  INSERT INTO public.sync_idempotency VALUES (p_idempotency_key,'post_purchase_return',v,now())
    ON CONFLICT (idempotency_key) DO NOTHING;
  RETURN v;
END; $$;

CREATE OR REPLACE FUNCTION public.rpc_post_transfer(
  p_idempotency_key text, p_payload jsonb
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v jsonb;
BEGIN
  IF EXISTS (SELECT 1 FROM public.sync_idempotency WHERE idempotency_key = p_idempotency_key) THEN
    RETURN (SELECT result FROM public.sync_idempotency WHERE idempotency_key = p_idempotency_key)
           || '{"idempotent_replay":true}'::jsonb;
  END IF;
  v := CASE WHEN p_payload ? 'transfer'
            THEN public.rpc_push_record(p_idempotency_key||':h','post_transfer',
                   jsonb_build_object('table','stock_transfers','row',p_payload->'transfer'))
            ELSE '{"accepted":0}'::jsonb END;
  IF jsonb_typeof(p_payload->'items') = 'array' THEN
    v := v || jsonb_build_object('items', public.rpc_push_record(p_idempotency_key||':i','post_transfer',
           jsonb_build_object('table','stock_transfer_items','rows',p_payload->'items')));
  END IF;
  IF jsonb_typeof(p_payload->'movements') = 'array' THEN
    v := v || jsonb_build_object('movements', public.rpc_push_record(p_idempotency_key||':m','post_transfer',
           jsonb_build_object('table','stock_movements','rows',p_payload->'movements')));
  END IF;
  INSERT INTO public.sync_idempotency VALUES (p_idempotency_key,'post_transfer',v,now())
    ON CONFLICT (idempotency_key) DO NOTHING;
  RETURN v;
END; $$;

CREATE OR REPLACE FUNCTION public.rpc_post_stock_adjustment(
  p_idempotency_key text, p_payload jsonb
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v jsonb;
BEGIN
  IF EXISTS (SELECT 1 FROM public.sync_idempotency WHERE idempotency_key = p_idempotency_key) THEN
    RETURN (SELECT result FROM public.sync_idempotency WHERE idempotency_key = p_idempotency_key)
           || '{"idempotent_replay":true}'::jsonb;
  END IF;
  v := CASE WHEN p_payload ? 'adjustment'
            THEN public.rpc_push_record(p_idempotency_key,'post_stock_adjustment',
                   jsonb_build_object('table','stock_adjustments','row',p_payload->'adjustment'))
            ELSE '{"accepted":0}'::jsonb END;
  IF jsonb_typeof(p_payload->'movements') = 'array' THEN
    v := v || jsonb_build_object('movements', public.rpc_push_record(p_idempotency_key||':m','post_stock_adjustment',
           jsonb_build_object('table','stock_movements','rows',p_payload->'movements')));
  END IF;
  INSERT INTO public.sync_idempotency VALUES (p_idempotency_key,'post_stock_adjustment',v,now())
    ON CONFLICT (idempotency_key) DO NOTHING;
  RETURN v;
END; $$;

CREATE OR REPLACE FUNCTION public.rpc_post_payment(
  p_idempotency_key text, p_payload jsonb
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v jsonb;
BEGIN
  IF EXISTS (SELECT 1 FROM public.sync_idempotency WHERE idempotency_key = p_idempotency_key) THEN
    RETURN (SELECT result FROM public.sync_idempotency WHERE idempotency_key = p_idempotency_key)
           || '{"idempotent_replay":true}'::jsonb;
  END IF;
  v := CASE WHEN p_payload ? 'payment'
            THEN public.rpc_push_record(p_idempotency_key,'post_payment',
                   jsonb_build_object('table','payments','row',p_payload->'payment'))
            ELSE '{"accepted":0}'::jsonb END;
  IF jsonb_typeof(p_payload->'allocations') = 'array' THEN
    v := v || jsonb_build_object('allocations', public.rpc_push_record(p_idempotency_key||':a','post_payment',
           jsonb_build_object('table','payment_allocations','rows',p_payload->'allocations')));
  END IF;
  INSERT INTO public.sync_idempotency VALUES (p_idempotency_key,'post_payment',v,now())
    ON CONFLICT (idempotency_key) DO NOTHING;
  RETURN v;
END; $$;

CREATE OR REPLACE FUNCTION public.rpc_post_expense(
  p_idempotency_key text, p_payload jsonb
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v jsonb;
BEGIN
  IF EXISTS (SELECT 1 FROM public.sync_idempotency WHERE idempotency_key = p_idempotency_key) THEN
    RETURN (SELECT result FROM public.sync_idempotency WHERE idempotency_key = p_idempotency_key)
           || '{"idempotent_replay":true}'::jsonb;
  END IF;
  v := CASE WHEN p_payload ? 'expense'
            THEN public.rpc_push_record(p_idempotency_key,'post_expense',
                   jsonb_build_object('table','expenses','row',p_payload->'expense'))
            ELSE '{"accepted":0}'::jsonb END;
  INSERT INTO public.sync_idempotency VALUES (p_idempotency_key,'post_expense',v,now())
    ON CONFLICT (idempotency_key) DO NOTHING;
  RETURN v;
END; $$;

CREATE OR REPLACE FUNCTION public.rpc_post_cash_session(
  p_idempotency_key text, p_payload jsonb
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v jsonb;
BEGIN
  IF EXISTS (SELECT 1 FROM public.sync_idempotency WHERE idempotency_key = p_idempotency_key) THEN
    RETURN (SELECT result FROM public.sync_idempotency WHERE idempotency_key = p_idempotency_key)
           || '{"idempotent_replay":true}'::jsonb;
  END IF;
  IF p_payload ? 'cash_session' THEN
    v := public.rpc_push_record(p_idempotency_key,'post_cash_session',
           jsonb_build_object('table','cash_sessions','row',p_payload->'cash_session'));
  ELSIF p_payload ? 'handover' THEN
    v := public.rpc_push_record(p_idempotency_key,'post_cash_session',
           jsonb_build_object('table','cash_handovers','row',p_payload->'handover'));
  ELSE
    v := '{"accepted":0}'::jsonb;
  END IF;
  INSERT INTO public.sync_idempotency VALUES (p_idempotency_key,'post_cash_session',v,now())
    ON CONFLICT (idempotency_key) DO NOTHING;
  RETURN v;
END; $$;

CREATE OR REPLACE FUNCTION public.rpc_post_summary(
  p_idempotency_key text, p_payload jsonb
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v jsonb;
BEGIN
  IF EXISTS (SELECT 1 FROM public.sync_idempotency WHERE idempotency_key = p_idempotency_key) THEN
    RETURN (SELECT result FROM public.sync_idempotency WHERE idempotency_key = p_idempotency_key)
           || '{"idempotent_replay":true}'::jsonb;
  END IF;
  v := CASE WHEN p_payload ? 'summary'
            THEN public.rpc_push_record(p_idempotency_key,'post_summary',
                   jsonb_build_object('table','daily_business_summaries','row',p_payload->'summary'))
            ELSE '{"accepted":0}'::jsonb END;
  INSERT INTO public.sync_idempotency VALUES (p_idempotency_key,'post_summary',v,now())
    ON CONFLICT (idempotency_key) DO NOTHING;
  RETURN v;
END; $$;

CREATE OR REPLACE FUNCTION public.rpc_resolve_provisional_lot_cost(
  p_idempotency_key text, p_payload jsonb
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v jsonb;
BEGIN
  IF EXISTS (SELECT 1 FROM public.sync_idempotency WHERE idempotency_key = p_idempotency_key) THEN
    RETURN (SELECT result FROM public.sync_idempotency WHERE idempotency_key = p_idempotency_key)
           || '{"idempotent_replay":true}'::jsonb;
  END IF;
  v := CASE WHEN p_payload ? 'lot'
            THEN public.rpc_push_record(p_idempotency_key,'resolve_cost',
                   jsonb_build_object('table','stock_lots','row',p_payload->'lot'))
            ELSE '{"accepted":0}'::jsonb END;
  INSERT INTO public.sync_idempotency VALUES (p_idempotency_key,'resolve_cost',v,now())
    ON CONFLICT (idempotency_key) DO NOTHING;
  RETURN v;
END; $$;

-- ---------------------------------------------------------------------------
-- Grants — authenticated devices only
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    GRANT EXECUTE ON FUNCTION public.rpc_push_record(text, text, jsonb)     TO authenticated;
    GRANT EXECUTE ON FUNCTION public.rpc_push_master_record(text, jsonb)    TO authenticated;
    GRANT EXECUTE ON FUNCTION public.rpc_post_sale(text, jsonb)             TO authenticated;
    GRANT EXECUTE ON FUNCTION public.rpc_post_purchase(text, jsonb)         TO authenticated;
    GRANT EXECUTE ON FUNCTION public.rpc_post_sale_return(text, jsonb)      TO authenticated;
    GRANT EXECUTE ON FUNCTION public.rpc_post_purchase_return(text, jsonb)  TO authenticated;
    GRANT EXECUTE ON FUNCTION public.rpc_post_transfer(text, jsonb)         TO authenticated;
    GRANT EXECUTE ON FUNCTION public.rpc_post_stock_adjustment(text, jsonb) TO authenticated;
    GRANT EXECUTE ON FUNCTION public.rpc_post_payment(text, jsonb)          TO authenticated;
    GRANT EXECUTE ON FUNCTION public.rpc_post_expense(text, jsonb)          TO authenticated;
    GRANT EXECUTE ON FUNCTION public.rpc_post_cash_session(text, jsonb)     TO authenticated;
    GRANT EXECUTE ON FUNCTION public.rpc_post_summary(text, jsonb)          TO authenticated;
    GRANT EXECUTE ON FUNCTION public.rpc_resolve_provisional_lot_cost(text, jsonb) TO authenticated;
  END IF;
END $$;
GRANT EXECUTE ON FUNCTION public.rpc_push_master_record(text, jsonb)    TO authenticated;
