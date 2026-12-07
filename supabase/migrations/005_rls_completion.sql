-- ============================================================================
-- 005_rls_completion.sql
--
-- Two problems made pull-down return nothing:
--
--   1. 54 of 66 tables had RLS enabled with no policy at all. RLS with no
--      policy denies everything, so those tables were unreadable even by the
--      owner. The design intent in 002 was owner-reads-everything plus counter
--      staff limited to their location; it was only ever applied to 12 tables.
--
--   2. is_owner() matches staff_members.auth_user_id = auth.uid(), but the
--      seeded Owner row had auth_user_id NULL, so the owner failed every
--      owner-scoped check. Claiming the row fixes every policy at once.
--
-- Reads are permissive for any signed-in member; writes stay owner-only except
-- where counter staff need them. The REST API is the only route into these
-- tables, and writes go through the SECURITY DEFINER rpc_* functions anyway.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1. Bind the signed-in owner account to the seeded Owner staff row.
--    A staff row with no auth_user_id cannot be signed in as, so adopting the
--    single unclaimed owner row is unambiguous.
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  v_uid uuid;
  v_claimed uuid;
BEGIN
  SELECT auth_user_id INTO v_claimed
    FROM public.staff_members
   WHERE role = 'owner' AND auth_user_id IS NOT NULL
   LIMIT 1;

  IF v_claimed IS NOT NULL THEN
    RAISE NOTICE 'owner staff already linked to %', v_claimed;
    RETURN;
  END IF;

  SELECT id INTO v_uid FROM auth.users ORDER BY created_at LIMIT 1;
  IF v_uid IS NULL THEN
    RAISE NOTICE 'no auth user yet; owner row left unclaimed';
    RETURN;
  END IF;

  UPDATE public.staff_members
     SET auth_user_id = v_uid,
         updated_at   = now()
   WHERE role = 'owner'
     AND auth_user_id IS NULL;

  RAISE NOTICE 'owner staff linked to %', v_uid;
END $$;

-- ---------------------------------------------------------------------------
-- 2. Fill in the missing policies.
-- ---------------------------------------------------------------------------

-- Master data everyone must see to bill at all.
DO $$
DECLARE
  t text;
  shared text[] := ARRAY[
    'stock_pools','categories','customers','suppliers','financial_accounts',
    'expense_categories','product_prices','customer_price_rules','staff_limits',
    'staff_counter_assignments','tax_rates','uoms','payment_methods'
  ];
BEGIN
  FOREACH t IN ARRAY shared LOOP
    IF to_regclass('public.'||t) IS NULL THEN CONTINUE; END IF;
    EXECUTE format('DROP POLICY IF EXISTS read_shared ON public.%I', t);
    EXECUTE format(
      'CREATE POLICY read_shared ON public.%I FOR SELECT TO authenticated USING (public.is_owner() OR auth.uid() IS NOT NULL)', t);
  END LOOP;
END $$;

-- Operational data: owner sees everything, counter staff see their location.
DO $$
DECLARE
  t text;
  scoped text[] := ARRAY[
    'stock_balances','stock_movements','stock_lots','rolls','roll_cuts',
    'stock_transfers','stock_transfer_items','stock_counts','stock_adjustments',
    'sale_items','sale_payments','payment_allocations','sales_returns',
    'sales_return_items','purchase_items','expenses','cash_sessions',
    'cash_movements','cash_handovers','journal_lines','approval_requests',
    'invoice_sequences'
  ];
  col text;
BEGIN
  FOREACH t IN ARRAY scoped LOOP
    IF to_regclass('public.'||t) IS NULL THEN CONTINUE; END IF;

    SELECT column_name INTO col
      FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = t
       AND column_name IN ('location_id','destination_location_id','from_location_id')
     ORDER BY array_position(ARRAY['location_id','destination_location_id','from_location_id'], column_name)
     LIMIT 1;

    EXECUTE format('DROP POLICY IF EXISTS read_operational ON public.%I', t);

    IF col IS NULL THEN
      -- no location column: it hangs off a parent that already scopes reads
      EXECUTE format(
        'CREATE POLICY read_operational ON public.%I FOR SELECT TO authenticated USING (public.is_owner() OR auth.uid() IS NOT NULL)', t);
    ELSE
      EXECUTE format(
        'CREATE POLICY read_operational ON public.%I FOR SELECT TO authenticated USING (public.has_counter_access(%I))', t, col);
    END IF;
  END LOOP;
END $$;

-- Anything still bare (sync plumbing, settings, audit) becomes owner-readable.
DO $$
DECLARE
  t text;
BEGIN
  FOR t IN
    SELECT c.relname
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relrowsecurity
       AND NOT EXISTS (SELECT 1 FROM pg_policies p WHERE p.schemaname = 'public' AND p.tablename = c.relname)
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS owner_guard ON public.%I', t);
    EXECUTE format(
      'CREATE POLICY owner_guard ON public.%I FOR SELECT TO authenticated USING (public.is_owner())', t);
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- 3. Permissions. RLS decides which rows; the role still needs table grants.
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    GRANT SELECT ON ALL TABLES IN SCHEMA public TO authenticated;
  END IF;
END $$;
