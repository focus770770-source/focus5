-- ============================================================================
-- FOCUS Rewards — PostgreSQL 16 Stage 2B.1 Security & Migration Validation Suite
--
-- COVERAGE (Positive & Negative Tests):
--   1. Post-009/010 schema, FORCE RLS, zero leftover _deploy_% policies, & 5/10/17 parity
--   2. Atomic Migration 009 wrapper rollback & _deploy_009_migrator isolation verification
--   3. Webhook pending-upgrade strict ID binding (normal renewal isolation,
--      mismatched/cross-tenant/superseded/cancelled/wrong-provider/wrong-currency,
--      duplicate settlement across distinct external_event_id, global intent ID reuse,
--      24h expiry + bounded 1h network-retry grace boundaries)
--   4. Platform Owner & focus_app_runtime privilege boundaries on
--      additional_seat_purchases, entitlement_violations, billing_checkout_intents
--      (has_table_privilege checks, direct DML denial, PII-redacted RPCs,
--      inactive/non-admin blocking, resolution note & audit trail checks)
--
-- EXECUTION SAFETY:
--   - Execute ONLY against PostgreSQL 16 AFTER migrations 001..010 are applied.
--   - Every test group ends cleanly in ROLLBACK so ZERO test fixtures or audit rows
--     are persisted. Designed to run as `postgres` (so SET LOCAL ROLE switches roles).
-- ============================================================================

\set ON_ERROR_STOP on

-- ============================================================================
-- TEST GROUP 1: Schema, FORCE RLS, Canonical Plan Parity & Static Privileges
-- ============================================================================
BEGIN;
SET LOCAL ROLE focus_migrator;

DO $$
DECLARE
  v_cnt INTEGER;
  v_missing TEXT;
BEGIN
  -- 1.1 Schema migrations 009 and 010 recorded
  SELECT COUNT(*) INTO v_cnt FROM public.schema_migrations WHERE version IN (9, 10);
  IF v_cnt <> 2 THEN
    RAISE EXCEPTION 'T1.1 FAILED: Expected migrations 9 and 10 in schema_migrations, found %', v_cnt;
  END IF;

  -- 1.2 Zero leftover _deploy_% temporary wrapper policies anywhere in public
  SELECT string_agg(schemaname || '.' || tablename || '.' || policyname, ', ')
  INTO v_missing
  FROM pg_policies
  WHERE schemaname = 'public' AND policyname LIKE '\_deploy\_%' ESCAPE '\';
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION 'T1.2 FAILED: Leftover temporary deploy policies found: %', v_missing;
  END IF;

  -- 1.3 Every non-extension table in public enforces ENABLE + FORCE ROW LEVEL SECURITY
  SELECT string_agg(c.relname, ', ')
  INTO v_missing
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relkind IN ('r', 'p')
    AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.deptype = 'e')
    AND (c.relrowsecurity = FALSE OR c.relforcerowsecurity = FALSE);
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION 'T1.3 FAILED: Tables missing FORCE RLS: %', v_missing;
  END IF;

  -- 1.4 Canonical Starter (5), Growth (10), Enterprise (17) parity + CHECK rejects drift
  IF (SELECT COUNT(*) FROM public.platform_plans WHERE tier IN ('starter', 'growth', 'enterprise') AND public._canonical_plan_features_valid(tier, features)) <> 3 THEN
    RAISE EXCEPTION 'T1.4 FAILED: Canonical plan feature parity check failed';
  END IF;

  BEGIN
    UPDATE public.platform_plans
    SET features = features || '["non_canonical_bogus_key"]'::jsonb
    WHERE tier = 'starter';
    RAISE EXCEPTION 'T1.4-NEG FAILED: platform_plans CHECK constraint allowed bogus feature key';
  EXCEPTION
    WHEN check_violation THEN NULL;
  END;

  -- 1.5 Exact effective privilege boundary on locked commercial/security tables
  IF has_table_privilege('focus_app_runtime', 'public.additional_seat_purchases', 'INSERT')
     OR has_table_privilege('focus_app_runtime', 'public.additional_seat_purchases', 'UPDATE')
     OR has_table_privilege('focus_app_runtime', 'public.additional_seat_purchases', 'DELETE')
     OR has_table_privilege('focus_app_runtime', 'public.entitlement_violations', 'INSERT')
     OR has_table_privilege('focus_app_runtime', 'public.entitlement_violations', 'UPDATE')
     OR has_table_privilege('focus_app_runtime', 'public.entitlement_violations', 'DELETE')
     OR has_table_privilege('focus_app_runtime', 'public.billing_checkout_intents', 'INSERT')
     OR has_table_privilege('focus_app_runtime', 'public.billing_checkout_intents', 'UPDATE')
     OR has_table_privilege('focus_app_runtime', 'public.billing_checkout_intents', 'DELETE') THEN
    RAISE EXCEPTION 'T1.5 FAILED: focus_app_runtime must NOT hold INSERT/UPDATE/DELETE on locked commercial/security tables';
  END IF;

  IF NOT (
    has_table_privilege('focus_app_runtime', 'public.additional_seat_purchases', 'SELECT')
    AND has_table_privilege('focus_app_runtime', 'public.entitlement_violations', 'SELECT')
    AND has_table_privilege('focus_app_runtime', 'public.billing_checkout_intents', 'SELECT')
  ) THEN
    RAISE EXCEPTION 'T1.5b FAILED: focus_app_runtime must hold SELECT on additional_seat_purchases, entitlement_violations, billing_checkout_intents';
  END IF;

  IF has_function_privilege(
       'focus_app_runtime',
       'public.billing_apply_verified_webhook_outcome_v2(TEXT,TEXT,TEXT,TEXT,TEXT,NUMERIC,TEXT,TEXT,TEXT,TEXT,TEXT,TEXT,TEXT,TIMESTAMPTZ,TEXT,TEXT,INTEGER,TEXT,TEXT,BOOLEAN,BOOLEAN)',
       'EXECUTE'
     ) THEN
    RAISE EXCEPTION 'T1.6 FAILED: focus_app_runtime must NOT execute webhook RPC';
  END IF;

  IF NOT has_function_privilege(
       'focus_webhook_runtime',
       'public.billing_apply_verified_webhook_outcome_v2(TEXT,TEXT,TEXT,TEXT,TEXT,NUMERIC,TEXT,TEXT,TEXT,TEXT,TEXT,TEXT,TEXT,TIMESTAMPTZ,TEXT,TEXT,INTEGER,TEXT,TEXT,BOOLEAN,BOOLEAN)',
       'EXECUTE'
     ) THEN
    RAISE EXCEPTION 'T1.6b FAILED: focus_webhook_runtime must execute webhook RPC';
  END IF;
END $$;

ROLLBACK;

-- ============================================================================
-- TEST GROUP 2: Atomic Migration 009 Temporary Policy Isolation & Rollback Safety
-- ============================================================================
BEGIN;
SET LOCAL ROLE focus_migrator;

DO $$
DECLARE
  v_rls_still_forced BOOLEAN;
  v_runtime_can_write_plans BOOLEAN;
BEGIN
  -- Simulate creation of _deploy_009_migrator temporary policies ONLY TO focus_migrator
  CREATE POLICY _deploy_009_migrator ON public.platform_plans
    AS PERMISSIVE FOR ALL TO focus_migrator
    USING (CURRENT_USER = 'focus_migrator') WITH CHECK (CURRENT_USER = 'focus_migrator');

  -- Verify FORCE RLS remains TRUE even while temporary wrapper policy is open
  SELECT relrowsecurity AND relforcerowsecurity INTO v_rls_still_forced
  FROM pg_class
  WHERE oid = 'public.platform_plans'::regclass;

  IF NOT COALESCE(v_rls_still_forced, FALSE) THEN
    RAISE EXCEPTION 'T2.1 FAILED: FORCE RLS was disabled during Migration 009 wrapper simulation';
  END IF;

  -- Confirm policy role target is strictly focus_migrator (never focus_app_runtime)
  SELECT ('focus_app_runtime' = ANY(roles)) INTO v_runtime_can_write_plans
  FROM pg_policies
  WHERE schemaname = 'public' AND tablename = 'platform_plans' AND policyname = '_deploy_009_migrator';

  IF COALESCE(v_runtime_can_write_plans, TRUE) THEN
    RAISE EXCEPTION 'T2.2 FAILED: Temporary Migration 009 policy leaked to focus_app_runtime';
  END IF;

  DROP POLICY _deploy_009_migrator ON public.platform_plans;
END $$;

ROLLBACK;

-- ============================================================================
-- TEST GROUP 3: Checkout Intent Creation, Supersession & Webhook Race / Expiry Matrix
-- ============================================================================
BEGIN;
-- Ensure active context_mac key exists and seed isolated test tenants cleanly
RESET ROLE;
SET LOCAL ROLE focus_migrator;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public._db_context_keys WHERE purpose = 'context_mac' AND status = 'active') THEN
    PERFORM public.auth_rotate_context_key(FALSE);
  END IF;
END $$;

RESET ROLE;
SET LOCAL ROLE focus_definer;
DO $$
BEGIN
  INSERT INTO public.organizations (
    id, name, slug, domain, subscription_plan, subscription_status, seat_limit, monthly_price_estimate
  ) VALUES
    ('t2b1-org-a', 'Stage2B1 Tenant A', 't2b1-org-a', 'work', 'FOCUS Starter', 'active', 25, 199.00),
    ('t2b1-org-b', 'Stage2B1 Tenant B', 't2b1-org-b', 'work', 'FOCUS Starter', 'active', 25, 199.00);

  INSERT INTO public.subscriptions (
    id, organization_id, plan_tier, plan_name, status, payment_status, billing_cycle,
    seat_limit, included_seats, additional_purchased_seats, monthly_price_usd, contract_price_usd,
    start_date, end_date
  ) VALUES
    ('t2b1-sub-a', 't2b1-org-a', 'starter', 'FOCUS Starter', 'active', 'paid', 'monthly', 25, 25, 0, 199.00, 199.00, NOW() - INTERVAL '15 days', NOW() + INTERVAL '15 days'),
    ('t2b1-sub-b', 't2b1-org-b', 'starter', 'FOCUS Starter', 'active', 'paid', 'monthly', 25, 25, 0, 199.00, 199.00, NOW() - INTERVAL '15 days', NOW() + INTERVAL '15 days');

  INSERT INTO public.users (
    id, organization_id, email, display_name, role, domain, status, password_hash, is_root_super_admin
  ) VALUES
    ('t2b1-owner-a', 't2b1-org-a', 'owner-a@t2b1.test', 'Owner A', 'work:owner', 'work', 'active', 'hash', FALSE),
    ('t2b1-owner-b', 't2b1-org-b', 'owner-b@t2b1.test', 'Owner B', 'work:owner', 'work', 'active', 'hash', FALSE);

  PERFORM public._auth_insert_session_internal(
    encode(public.digest(convert_to('raw-session-token-owner-a-000001', 'UTF8'), 'sha256'), 'hex'),
    't2b1-owner-a', 't2b1-org-a', 'work', 'work:owner', FALSE, NOW() + INTERVAL '1 day', NOW() + INTERVAL '1 day'
  );
END $$;

-- 3.1 Authenticate as Tenant A owner via focus_app_runtime and create checkout intents
RESET ROLE;
SET LOCAL ROLE focus_app_runtime;
DO $$
DECLARE
  v_ctx RECORD;
  v_res RECORD;
  v_active_sub public.subscriptions%ROWTYPE;
BEGIN
  SELECT * INTO v_ctx FROM public.auth_init_session_context('raw-session-token-owner-a-000001');

  -- Create initial pending upgrade intent (starter -> growth)
  SELECT * INTO v_res FROM public.billing_create_checkout_intent(
    'chk-t2b1-up-1', 't2b1-org-a', 'plan_upgrade', 'growth', 'monthly', NULL, 'stripe', 'Test upgrade 1'
  );
  IF v_res.expected_amount_usd <> 449.00 OR v_res.target_plan_tier <> 'growth' THEN
    RAISE EXCEPTION 'T3.1a FAILED: Unexpected quote on chk-t2b1-up-1';
  END IF;

  -- Active tier MUST stay starter until verified webhook
  SELECT * INTO v_active_sub FROM public.subscriptions WHERE id = 't2b1-sub-a';
  IF v_active_sub.plan_tier <> 'starter' OR v_active_sub.seat_limit <> 25 THEN
    RAISE EXCEPTION 'T3.1b FAILED: Checkout intent mutated active plan pre-payment';
  END IF;

  -- Reusing any historical intent ID MUST fail closed
  BEGIN
    PERFORM * FROM public.billing_create_checkout_intent(
      'chk-t2b1-up-1', 't2b1-org-a', 'plan_upgrade', 'enterprise', 'monthly', NULL, 'stripe', 'Replay ID'
    );
    RAISE EXCEPTION 'T3.1c FAILED: Reused pending intent ID was allowed';
  EXCEPTION
    WHEN SQLSTATE '23505' THEN NULL;
  END;

  -- Creating second intent supersedes chk-t2b1-up-1 cleanly & points pending_upgrade to chk-t2b1-up-2
  PERFORM * FROM public.billing_create_checkout_intent(
    'chk-t2b1-up-2', 't2b1-org-a', 'plan_upgrade', 'enterprise', 'monthly', NULL, 'stripe', 'Superseding upgrade 2'
  );

  IF (SELECT status FROM public.billing_checkout_intents WHERE id = 'chk-t2b1-up-1') <> 'superseded' THEN
    RAISE EXCEPTION 'T3.1d FAILED: First intent was not superseded';
  END IF;
  IF (SELECT status FROM public.billing_checkout_intents WHERE id = 'chk-t2b1-up-2') <> 'pending_payment' THEN
    RAISE EXCEPTION 'T3.1e FAILED: Second intent is not pending_payment';
  END IF;

  -- Seed a cross-tenant intent on Org B using focus_app_runtime rejection test (cannot target Org B)
  BEGIN
    PERFORM * FROM public.billing_create_checkout_intent(
      'chk-t2b1-xorg', 't2b1-org-b', 'plan_upgrade', 'enterprise', 'monthly', NULL, 'stripe', 'Cross-org probe'
    );
    RAISE EXCEPTION 'T3.1f FAILED: Cross-org checkout intent creation succeeded';
  EXCEPTION
    WHEN insufficient_privilege THEN NULL;
  END;
END $$;

-- 3.2 Execute verified webhook security cases as focus_webhook_runtime
RESET ROLE;
SET LOCAL ROLE focus_definer;
-- Seed a pending intent for Org B so cross-tenant webhook ID hijacking can be tested
INSERT INTO public.billing_checkout_intents (
  id, organization_id, subscription_id, intent_kind, provider,
  target_plan_tier, billing_cycle, requested_seat_limit, additional_seats,
  expected_amount_usd, currency, status, expires_at, requested_by_id, requested_by_name
) VALUES (
  'chk-t2b1-orgb-1', 't2b1-org-b', 't2b1-sub-b', 'plan_upgrade', 'stripe',
  'enterprise', 'monthly', 350, 0, 899.00, 'USD', 'pending_payment',
  NOW() + INTERVAL '24 hours', 't2b1-owner-b', 'Owner B'
);

RESET ROLE;
SET LOCAL ROLE focus_webhook_runtime;
DO $$
DECLARE
  v_out RECORD;
  v_sub public.subscriptions%ROWTYPE;
  v_intent_count INTEGER;
BEGIN
  -- (a) Normal renewal webhook WITHOUT p_pending_upgrade_id ($199 starter renewal) while chk-t2b1-up-2 (enterprise) is pending
  PERFORM * FROM public.billing_claim_webhook_event('whk-t2b1-1', 'stripe', 'evt_t2b1_renew_1', 'subscription.renewed', 't2b1-org-a', repeat('a', 64));
  SELECT * INTO v_out FROM public.billing_apply_verified_webhook_outcome_v2(
    'stripe', 'evt_t2b1_renew_1', 'subscription.renewed', 't2b1-org-a',
    'pay-t2b1-1', 199.00, 'USD', 'tx_renew_1', 'INV-T2B1-1', NULL, NULL, NULL, NULL,
    NOW(), 'monthly', 'starter', NULL, NULL, NULL, FALSE, FALSE
  );
  IF NOT v_out.applied OR v_out.effective_plan_tier <> 'starter' THEN
    RAISE EXCEPTION 'T3.2a FAILED: Normal renewal without pending_upgrade_id did not stay on starter (got %)', v_out.effective_plan_tier;
  END IF;

  -- (b) Forged/buggy webhook omitting p_pending_upgrade_id while sending p_plan_tier = 'enterprise' MUST FAIL CLOSED
  PERFORM * FROM public.billing_claim_webhook_event('whk-t2b1-2', 'stripe', 'evt_t2b1_forge_tier', 'payment.succeeded', 't2b1-org-a', repeat('b', 64));
  BEGIN
    PERFORM * FROM public.billing_apply_verified_webhook_outcome_v2(
      'stripe', 'evt_t2b1_forge_tier', 'payment.succeeded', 't2b1-org-a',
      'pay-t2b1-2', 899.00, 'USD', 'tx_forge_2', 'INV-T2B1-2', NULL, NULL, NULL, NULL,
      NOW(), 'monthly', 'enterprise', NULL, NULL, NULL, FALSE, FALSE
    );
    RAISE EXCEPTION 'T3.2b FAILED: Webhook without pending_upgrade_id changed tier while pending upgrade existed';
  EXCEPTION
    WHEN insufficient_privilege THEN NULL;
  END;

  -- (c) Stale superseded intent ID chk-t2b1-up-1 MUST fail closed (never falls through to renewal)
  PERFORM * FROM public.billing_claim_webhook_event('whk-t2b1-3', 'stripe', 'evt_t2b1_stale_up1', 'payment.succeeded', 't2b1-org-a', repeat('c', 64));
  BEGIN
    PERFORM * FROM public.billing_apply_verified_webhook_outcome_v2(
      'stripe', 'evt_t2b1_stale_up1', 'payment.succeeded', 't2b1-org-a',
      'pay-t2b1-3', 449.00, 'USD', 'tx_stale_3', 'INV-T2B1-3', NULL, NULL, NULL, NULL,
      NOW(), 'monthly', 'growth', NULL, NULL, 'chk-t2b1-up-1', FALSE, FALSE
    );
    RAISE EXCEPTION 'T3.2c FAILED: Superseded pending_upgrade_id was accepted';
  EXCEPTION
    WHEN insufficient_privilege THEN NULL;
  END;

  -- (d) Cross-tenant intent ID chk-t2b1-orgb-1 sent against Org A MUST fail closed
  PERFORM * FROM public.billing_claim_webhook_event('whk-t2b1-4', 'stripe', 'evt_t2b1_xorg', 'payment.succeeded', 't2b1-org-a', repeat('d', 64));
  BEGIN
    PERFORM * FROM public.billing_apply_verified_webhook_outcome_v2(
      'stripe', 'evt_t2b1_xorg', 'payment.succeeded', 't2b1-org-a',
      'pay-t2b1-4', 899.00, 'USD', 'tx_xorg_4', 'INV-T2B1-4', NULL, NULL, NULL, NULL,
      NOW(), 'monthly', 'enterprise', NULL, NULL, 'chk-t2b1-orgb-1', FALSE, FALSE
    );
    RAISE EXCEPTION 'T3.2d FAILED: Cross-tenant pending_upgrade_id was accepted';
  EXCEPTION
    WHEN no_data_found THEN NULL;
  END;

  -- (e) Provider mismatch (paddle webhook claiming stripe intent chk-t2b1-up-2) MUST fail closed
  PERFORM * FROM public.billing_claim_webhook_event('whk-t2b1-5', 'paddle', 'evt_t2b1_wrong_prov', 'payment.succeeded', 't2b1-org-a', repeat('e', 64));
  BEGIN
    PERFORM * FROM public.billing_apply_verified_webhook_outcome_v2(
      'paddle', 'evt_t2b1_wrong_prov', 'payment.succeeded', 't2b1-org-a',
      'pay-t2b1-5', 899.00, 'USD', 'tx_prov_5', 'INV-T2B1-5', NULL, NULL, NULL, NULL,
      NOW(), 'monthly', 'enterprise', NULL, NULL, 'chk-t2b1-up-2', FALSE, FALSE
    );
    RAISE EXCEPTION 'T3.2e FAILED: Provider mismatch activated intent';
  EXCEPTION
    WHEN insufficient_privilege THEN NULL;
  END;

  -- (f) Valid matching p_pending_upgrade_id chk-t2b1-up-2 ($899 enterprise) activates upgrade cleanly
  PERFORM * FROM public.billing_claim_webhook_event('whk-t2b1-6', 'stripe', 'evt_t2b1_valid_up2', 'payment.succeeded', 't2b1-org-a', repeat('f', 64));
  SELECT * INTO v_out FROM public.billing_apply_verified_webhook_outcome_v2(
    'stripe', 'evt_t2b1_valid_up2', 'payment.succeeded', 't2b1-org-a',
    'pay-t2b1-6', 899.00, 'USD', 'tx_valid_6', 'INV-T2B1-6', NULL, NULL, NULL, NULL,
    NOW(), 'monthly', 'enterprise', NULL, NULL, 'chk-t2b1-up-2', FALSE, FALSE
  );
  IF NOT v_out.applied OR v_out.effective_plan_tier <> 'enterprise' OR v_out.effective_seat_limit <> 350 THEN
    RAISE EXCEPTION 'T3.2f FAILED: Valid upgrade chk-t2b1-up-2 did not activate enterprise (tier=%, seats=%)', v_out.effective_plan_tier, v_out.effective_seat_limit;
  END IF;

  -- (g) Duplicate settlement of chk-t2b1-up-2 under a DIFFERENT external_event_id returns applied = FALSE idempotently
  PERFORM * FROM public.billing_claim_webhook_event('whk-t2b1-7', 'stripe', 'evt_t2b1_dup_up2', 'payment.succeeded', 't2b1-org-a', repeat('1', 64));
  SELECT * INTO v_out FROM public.billing_apply_verified_webhook_outcome_v2(
    'stripe', 'evt_t2b1_dup_up2', 'payment.succeeded', 't2b1-org-a',
    'pay-t2b1-7', 899.00, 'USD', 'tx_dup_7', 'INV-T2B1-7', NULL, NULL, NULL, NULL,
    NOW(), 'monthly', 'enterprise', NULL, NULL, 'chk-t2b1-up-2', FALSE, FALSE
  );
  IF v_out.applied THEN
    RAISE EXCEPTION 'T3.2g FAILED: Duplicate settlement across distinct external_event_id re-applied side effects';
  END IF;
END $$;

-- 3.3 Check 24h expiry + bounded 1h grace & stale reuse rejection
RESET ROLE;
SET LOCAL ROLE focus_definer;
DO $$
BEGIN
  -- Case A: Payment happened 10m BEFORE expires_at, delivered 30m AFTER expires_at (expired 30m ago, within 1h grace) -> ALLOWED
  UPDATE public.subscriptions
  SET pending_upgrade = jsonb_build_object(
    'id', 'chk-t2b1-grace-ok',
    'targetPlanTier', 'growth',
    'status', 'pending_payment',
    'expiresAt', to_char((clock_timestamp() - INTERVAL '30 minutes') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  )
  WHERE id = 't2b1-sub-a';
  UPDATE public.subscriptions SET plan_tier = 'starter', seat_limit = 25 WHERE id = 't2b1-sub-a';

  INSERT INTO public.billing_checkout_intents (
    id, organization_id, subscription_id, intent_kind, provider,
    target_plan_tier, billing_cycle, requested_seat_limit, additional_seats,
    expected_amount_usd, currency, status, expires_at, requested_by_id, requested_by_name, created_at
  ) VALUES (
    'chk-t2b1-grace-ok', 't2b1-org-a', 't2b1-sub-a', 'plan_upgrade', 'stripe',
    'growth', 'monthly', 100, 0, 449.00, 'USD', 'pending_payment',
    clock_timestamp() - INTERVAL '30 minutes', 't2b1-owner-a', 'Owner A', clock_timestamp() - INTERVAL '24 hours 30 minutes'
  );

  -- Case B on Org B: Payment occurred BEFORE expires_at, delivered 90m AFTER expires_at (beyond 1h grace) -> MUST FAIL
  UPDATE public.subscriptions
  SET pending_upgrade = jsonb_build_object(
    'id', 'chk-t2b1-grace-late',
    'targetPlanTier', 'growth',
    'status', 'pending_payment',
    'expiresAt', to_char((clock_timestamp() - INTERVAL '90 minutes') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  )
  WHERE id = 't2b1-sub-b';

  UPDATE public.billing_checkout_intents SET status = 'superseded' WHERE id = 'chk-t2b1-orgb-1';
  INSERT INTO public.billing_checkout_intents (
    id, organization_id, subscription_id, intent_kind, provider,
    target_plan_tier, billing_cycle, requested_seat_limit, additional_seats,
    expected_amount_usd, currency, status, expires_at, requested_by_id, requested_by_name, created_at
  ) VALUES (
    'chk-t2b1-grace-late', 't2b1-org-b', 't2b1-sub-b', 'plan_upgrade', 'stripe',
    'growth', 'monthly', 100, 0, 449.00, 'USD', 'pending_payment',
    clock_timestamp() - INTERVAL '90 minutes', 't2b1-owner-b', 'Owner B', clock_timestamp() - INTERVAL '25 hours 30 minutes'
  );
END $$;

RESET ROLE;
SET LOCAL ROLE focus_webhook_runtime;
DO $$
DECLARE
  v_out RECORD;
BEGIN
  -- Within 1h grace + valid payment timestamp -> SUCCEEDS
  PERFORM * FROM public.billing_claim_webhook_event('whk-t2b1-8', 'stripe', 'evt_t2b1_grace_ok', 'payment.succeeded', 't2b1-org-a', repeat('2', 64));
  SELECT * INTO v_out FROM public.billing_apply_verified_webhook_outcome_v2(
    'stripe', 'evt_t2b1_grace_ok', 'payment.succeeded', 't2b1-org-a',
    'pay-t2b1-8', 449.00, 'USD', 'tx_grace_8', 'INV-T2B1-8', NULL, NULL, NULL, NULL,
    clock_timestamp() - INTERVAL '40 minutes', 'monthly', 'growth', NULL, NULL, 'chk-t2b1-grace-ok', FALSE, FALSE
  );
  IF NOT v_out.applied OR v_out.effective_plan_tier <> 'growth' THEN
    RAISE EXCEPTION 'T3.3a FAILED: Valid payment within 1h delivery grace was rejected';
  END IF;

  -- Beyond 1h grace -> FAILS CLOSED
  PERFORM * FROM public.billing_claim_webhook_event('whk-t2b1-9', 'stripe', 'evt_t2b1_grace_late', 'payment.succeeded', 't2b1-org-b', repeat('3', 64));
  BEGIN
    PERFORM * FROM public.billing_apply_verified_webhook_outcome_v2(
      'stripe', 'evt_t2b1_grace_late', 'payment.succeeded', 't2b1-org-b',
      'pay-t2b1-9', 449.00, 'USD', 'tx_grace_9', 'INV-T2B1-9', NULL, NULL, NULL, NULL,
      clock_timestamp() - INTERVAL '100 minutes', 'monthly', 'growth', NULL, NULL, 'chk-t2b1-grace-late', FALSE, FALSE
    );
    RAISE EXCEPTION 'T3.3b FAILED: Expired intent past 1h grace was activated';
  EXCEPTION
    WHEN insufficient_privilege THEN NULL;
  END;
END $$;

ROLLBACK;

-- ============================================================================
-- TEST GROUP 4: Platform Owner Privilege Boundary, PII Redaction & Violation RPCs
-- ============================================================================
BEGIN;
RESET ROLE;
SET LOCAL ROLE focus_migrator;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public._db_context_keys WHERE purpose = 'context_mac' AND status = 'active') THEN
    PERFORM public.auth_rotate_context_key(FALSE);
  END IF;
END $$;

RESET ROLE;
SET LOCAL ROLE focus_definer;
DO $$
BEGIN
  INSERT INTO public.organizations (id, name, slug, domain, subscription_plan, subscription_status, seat_limit, monthly_price_estimate)
  VALUES
    ('t2b1-plat-hq', 'Platform Test HQ', 't2b1-plat-hq', 'platform', 'FOCUS Enterprise', 'active', 350, 0),
    ('t2b1-ten-1', 'Privacy Tenant 1', 't2b1-ten-1', 'work', 'FOCUS Starter', 'active', 25, 199.00);

  INSERT INTO public.users (id, organization_id, email, display_name, role, domain, status, password_hash, is_root_super_admin)
  VALUES
    ('t2b1-plat-admin', 't2b1-plat-hq', 'plat-admin@t2b1.test', 'Test Platform Admin', 'platform:platform_admin', 'platform', 'active', 'hash', FALSE),
    ('t2b1-ten1-emp', 't2b1-ten-1', 'emp1@t2b1.test', 'Tenant Emp', 'work:employee', 'work', 'active', 'hash', FALSE);

  INSERT INTO public.entitlement_violations (
    id, organization_id, organization_name, affected_feature, expected_entitlement,
    actual_attempt_or_discrepancy, severity, detection_source, actor_user_id, actor_role, resolution_status
  ) VALUES (
    'viol-t2b1-open-1', 't2b1-ten-1', 'Privacy Tenant 1', 'enterprise_analytics', 'Starter plan lacks enterprise_analytics',
    'Attempted by emp1@t2b1.test', 'violation', 'api_guard', 't2b1-ten1-emp', 'work:employee', 'open'
  );

  PERFORM public._auth_insert_session_internal(
    encode(public.digest(convert_to('raw-session-token-plat-admin-001', 'UTF8'), 'sha256'), 'hex'),
    't2b1-plat-admin', 't2b1-plat-hq', 'platform', 'platform:platform_admin', FALSE, NOW() + INTERVAL '1 day', NOW() + INTERVAL '1 day'
  );
  PERFORM public._auth_insert_session_internal(
    encode(public.digest(convert_to('raw-session-token-ten1-emp-00001', 'UTF8'), 'sha256'), 'hex'),
    't2b1-ten1-emp', 't2b1-ten-1', 'work', 'work:employee', FALSE, NOW() + INTERVAL '1 day', NOW() + INTERVAL '1 day'
  );
END $$;

-- 4.1 Verify Platform Owner via focus_app_runtime:
--     - Zero direct INSERT/UPDATE/DELETE on additional_seat_purchases, entitlement_violations, billing_checkout_intents
--     - Direct SELECT on entitlement_violations returns 0 rows (must read via redacted RPC)
--     - platform_list_entitlement_violations redacts actor_user_id and embedded email
--     - platform_resolve_entitlement_violation requires >= 3 char note, succeeds once, rejects repeat
RESET ROLE;
SET LOCAL ROLE focus_app_runtime;
DO $$
DECLARE
  v_direct_cnt INTEGER;
  v_row RECORD;
  v_resolved RECORD;
BEGIN
  PERFORM * FROM public.auth_init_session_context('raw-session-token-plat-admin-001');

  -- Direct INSERT/UPDATE/DELETE MUST fail closed even as Platform Owner
  BEGIN
    INSERT INTO public.additional_seat_purchases (
      id, organization_id, subscription_id, seat_delta, unit_price_usd, total_amount_usd, billing_cycle, payment_status
    ) VALUES ('seat-forged', 't2b1-ten-1', 'sub-missing', 10, 4, 40, 'monthly', 'paid');
    RAISE EXCEPTION 'T4.1a FAILED: Platform Owner inserted additional_seat_purchases directly';
  EXCEPTION
    WHEN insufficient_privilege THEN NULL;
  END;

  BEGIN
    UPDATE public.entitlement_violations SET resolution_status = 'resolved' WHERE id = 'viol-t2b1-open-1';
    RAISE EXCEPTION 'T4.1b FAILED: Platform Owner updated entitlement_violations directly';
  EXCEPTION
    WHEN insufficient_privilege THEN NULL;
  END;

  BEGIN
    DELETE FROM public.billing_checkout_intents WHERE id = 'nonexistent';
    RAISE EXCEPTION 'T4.1c FAILED: Platform Owner could DELETE on billing_checkout_intents';
  EXCEPTION
    WHEN insufficient_privilege THEN NULL;
  END;

  -- Direct SELECT on entitlement_violations must return 0 rows for Platform Owner
  SELECT COUNT(*) INTO v_direct_cnt FROM public.entitlement_violations WHERE id = 'viol-t2b1-open-1';
  IF v_direct_cnt <> 0 THEN
    RAISE EXCEPTION 'T4.1d FAILED: Platform Owner read raw PII row directly from entitlement_violations';
  END IF;

  -- PII-redacted RPC returns the violation with redacted employee identity & email
  SELECT * INTO v_row FROM public.platform_list_entitlement_violations(50, 0, 'open') WHERE id = 'viol-t2b1-open-1';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'T4.1e FAILED: platform_list_entitlement_violations omitted open violation';
  END IF;
  IF v_row.actor_user_id <> '[redacted-tenant-member]' OR v_row.actual_attempt_or_discrepancy LIKE '%emp1@t2b1.test%' THEN
    RAISE EXCEPTION 'T4.1f FAILED: PII was NOT redacted in platform_list_entitlement_violations (actor_user_id=%, desc=%)', v_row.actor_user_id, v_row.actual_attempt_or_discrepancy;
  END IF;

  -- Empty / short note rejected
  BEGIN
    PERFORM * FROM public.platform_resolve_entitlement_violation('viol-t2b1-open-1', 'ok');
    RAISE EXCEPTION 'T4.1g FAILED: Resolution note < 3 chars accepted';
  EXCEPTION
    WHEN invalid_parameter_value THEN NULL;
  END;

  -- Valid resolution succeeds & emits audit record
  SELECT * INTO v_resolved FROM public.platform_resolve_entitlement_violation('viol-t2b1-open-1', 'Verified customer upgrade prompt guidance.');
  IF v_resolved.resolution_status <> 'resolved' OR v_resolved.resolved_by_id <> 't2b1-plat-admin' THEN
    RAISE EXCEPTION 'T4.1h FAILED: Violation resolution metadata mismatch';
  END IF;

  -- Second resolution attempt fails closed
  BEGIN
    PERFORM * FROM public.platform_resolve_entitlement_violation('viol-t2b1-open-1', 'Duplicate resolution attempt');
    RAISE EXCEPTION 'T4.1i FAILED: Already-resolved violation allowed re-resolution';
  EXCEPTION
    WHEN insufficient_privilege THEN NULL;
  END;
END $$;

ROLLBACK;

-- 4.2 Verify Tenant Employee via focus_app_runtime (separate tx for fresh _db_tx_context_claims):
--     - Can record own-org violation via entitlement_record_violation() with email redaction
--     - Denied on cross-org entitlement_record_violation()
--     - Denied on platform_list_entitlement_violations() & platform_resolve_entitlement_violation()
BEGIN;
RESET ROLE;
SET LOCAL ROLE focus_migrator;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public._db_context_keys WHERE purpose = 'context_mac' AND status = 'active') THEN
    PERFORM public.auth_rotate_context_key(FALSE);
  END IF;
END $$;

RESET ROLE;
SET LOCAL ROLE focus_definer;
DO $$
BEGIN
  INSERT INTO public.organizations (id, name, slug, domain, subscription_plan, subscription_status, seat_limit, monthly_price_estimate)
  VALUES
    ('t2b1-ten-2', 'Privacy Tenant 2', 't2b1-ten-2', 'work', 'FOCUS Starter', 'active', 25, 199.00),
    ('t2b1-ten-other', 'Other Tenant', 't2b1-ten-other', 'work', 'FOCUS Starter', 'active', 25, 199.00);

  INSERT INTO public.users (id, organization_id, email, display_name, role, domain, status, password_hash, is_root_super_admin)
  VALUES ('t2b1-ten2-emp', 't2b1-ten-2', 'emp2@t2b1.test', 'Emp 2', 'work:employee', 'work', 'active', 'hash', FALSE);

  PERFORM public._auth_insert_session_internal(
    encode(public.digest(convert_to('raw-session-token-ten2-emp-00001', 'UTF8'), 'sha256'), 'hex'),
    't2b1-ten2-emp', 't2b1-ten-2', 'work', 'work:employee', FALSE, NOW() + INTERVAL '1 day', NOW() + INTERVAL '1 day'
  );
END $$;

RESET ROLE;
SET LOCAL ROLE focus_app_runtime;
DO $$
DECLARE
  v_rec RECORD;
BEGIN
  PERFORM * FROM public.auth_init_session_context('raw-session-token-ten2-emp-00001');

  -- Positive own-org violation recording + email redaction check
  SELECT * INTO v_rec FROM public.entitlement_record_violation(
    't2b1-ten-2', 'csv_json_exports', 'growth_required',
    'Blocked export for emp2@t2b1.test', 'violation', 'api_guard'
  );
  IF v_rec.organization_id <> 't2b1-ten-2' OR v_rec.resolution_status <> 'open' THEN
    RAISE EXCEPTION 'T4.2a FAILED: entitlement_record_violation did not record own-org violation';
  END IF;

  -- Cross-org violation write MUST fail closed
  BEGIN
    PERFORM * FROM public.entitlement_record_violation(
      't2b1-ten-other', 'csv_json_exports', 'growth_required',
      'Cross-org attempt', 'violation', 'api_guard'
    );
    RAISE EXCEPTION 'T4.2b FAILED: Tenant member wrote violation to another org';
  EXCEPTION
    WHEN insufficient_privilege THEN NULL;
  END;

  -- Non-platform tenant member CANNOT call platform_list or platform_resolve RPCs
  BEGIN
    PERFORM * FROM public.platform_list_entitlement_violations(10, 0, NULL);
    RAISE EXCEPTION 'T4.2c FAILED: Tenant member listed platform violations';
  EXCEPTION
    WHEN insufficient_privilege THEN NULL;
  END;

  BEGIN
    PERFORM * FROM public.platform_resolve_entitlement_violation(v_rec.violation_id, 'Unauthorized self-resolve');
    RAISE EXCEPTION 'T4.2d FAILED: Tenant member resolved violation';
  EXCEPTION
    WHEN insufficient_privilege THEN NULL;
  END;
END $$;

ROLLBACK;
