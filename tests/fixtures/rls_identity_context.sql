-- Test-only signed request identity helper. Never apply this fixture to Supabase.
CREATE SCHEMA IF NOT EXISTS extensions;
CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions;

CREATE ROLE repute_app_runtime LOGIN PASSWORD 'test-only-password'
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
CREATE ROLE rls_context_owner
  NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;

CREATE SCHEMA IF NOT EXISTS private;
REVOKE ALL ON SCHEMA private FROM PUBLIC;
GRANT USAGE ON SCHEMA private TO repute_app_runtime, rls_context_owner;
GRANT USAGE ON SCHEMA extensions TO rls_context_owner;

CREATE TABLE private.request_signing_keys (
  key_id TEXT PRIMARY KEY,
  secret TEXT NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT TRUE
);
REVOKE ALL ON TABLE private.request_signing_keys FROM PUBLIC, repute_app_runtime;
GRANT SELECT ON TABLE private.request_signing_keys TO rls_context_owner;

-- Worker key IDs are pinned to one identity and a database-owned scope allowlist.
-- A valid HMAC alone is insufficient to choose a worker identity or add scopes.
CREATE TABLE private.worker_identity_keys (
  key_id TEXT PRIMARY KEY REFERENCES private.request_signing_keys(key_id) ON DELETE CASCADE,
  worker_name TEXT NOT NULL,
  allowed_scopes TEXT[] NOT NULL CHECK (cardinality(allowed_scopes) BETWEEN 1 AND 16),
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  CHECK (worker_name <> ''),
  CHECK (array_position(allowed_scopes, '') IS NULL),
  CHECK (array_position(allowed_scopes, NULL) IS NULL)
);
REVOKE ALL ON TABLE private.worker_identity_keys FROM PUBLIC, repute_app_runtime;
GRANT SELECT ON TABLE private.worker_identity_keys TO rls_context_owner;

-- Fixed-length HMAC hex strings are compared without an early exit on the first
-- differing byte. This is a test-fixture mitigation, not a substitute for review
-- of PostgreSQL/platform timing behavior.
CREATE OR REPLACE FUNCTION private.constant_time_text_equal(p_left TEXT, p_right TEXT)
RETURNS BOOLEAN
LANGUAGE plpgsql
IMMUTABLE
STRICT
SET search_path = pg_catalog
AS $function$
DECLARE
  v_left BYTEA := convert_to(p_left, 'UTF8');
  v_right BYTEA := convert_to(p_right, 'UTF8');
  v_difference INTEGER := 0;
  v_index INTEGER;
BEGIN
  IF octet_length(v_left) <> octet_length(v_right) THEN
    RETURN FALSE;
  END IF;
  IF octet_length(v_left) = 0 THEN
    RETURN TRUE;
  END IF;
  FOR v_index IN 0..octet_length(v_left) - 1 LOOP
    v_difference := v_difference | (get_byte(v_left, v_index) # get_byte(v_right, v_index));
  END LOOP;
  RETURN v_difference = 0;
END;
$function$;
REVOKE ALL ON FUNCTION private.constant_time_text_equal(TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.constant_time_text_equal(TEXT, TEXT) TO rls_context_owner;

-- This SECURITY DEFINER helper only verifies a signed assertion and returns
-- non-secret claims. Its NOLOGIN owner can read only the private signing-key table.
CREATE OR REPLACE FUNCTION private.assertion_claims()
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, extensions, private
AS $function$
DECLARE
  v_assertion TEXT;
  v_parts TEXT[];
  v_payload_segment TEXT;
  v_payload JSONB;
  v_key_id TEXT;
  v_secret TEXT;
  v_expected_signature TEXT;
  v_issued_at BIGINT;
  v_expires_at BIGINT;
  v_now BIGINT;
  v_actor_type TEXT;
  v_worker_allowed_scopes TEXT[];
BEGIN
  v_assertion := current_setting('app.request_assertion', TRUE);
  IF v_assertion IS NULL OR length(v_assertion) > 4096 THEN
    RETURN NULL;
  END IF;

  v_parts := string_to_array(v_assertion, '.');
  IF array_length(v_parts, 1) IS DISTINCT FROM 2 THEN
    RETURN NULL;
  END IF;

  v_payload_segment := v_parts[1];
  v_payload := convert_from(
    decode(
      translate(v_payload_segment, '-_', '+/') ||
      repeat('=', (4 - length(v_payload_segment) % 4) % 4),
      'base64'
    ),
    'UTF8'
  )::JSONB;

  IF jsonb_typeof(v_payload) IS DISTINCT FROM 'object'
     OR v_payload->>'iss' IS DISTINCT FROM 'reputetechs.in'
     OR v_payload->>'aud' IS DISTINCT FROM 'repute-db' THEN
    RETURN NULL;
  END IF;

  IF jsonb_typeof(v_payload->'actor_type') IS DISTINCT FROM 'string'
     OR v_payload->>'kid' IS NULL THEN
    RETURN NULL;
  END IF;

  v_actor_type := v_payload->>'actor_type';
  IF v_actor_type = 'user' THEN
    IF jsonb_typeof(v_payload->'sub') IS DISTINCT FROM 'string'
       OR jsonb_typeof(v_payload->'sids') IS DISTINCT FROM 'array' THEN
      RETURN NULL;
    END IF;
    IF jsonb_array_length(v_payload->'sids') = 0
       OR jsonb_array_length(v_payload->'sids') > 8 THEN
      RETURN NULL;
    END IF;
    IF EXISTS (
      SELECT 1
        FROM jsonb_array_elements(v_payload->'sids') AS elements(value)
       WHERE jsonb_typeof(elements.value) IS DISTINCT FROM 'string'
          OR elements.value = '""'::jsonb
    ) THEN
      RETURN NULL;
    END IF;
  ELSIF v_actor_type = 'worker' THEN
    IF jsonb_typeof(v_payload->'worker') IS DISTINCT FROM 'string'
       OR v_payload->>'worker' IS NULL
       OR jsonb_typeof(v_payload->'scopes') IS DISTINCT FROM 'array' THEN
      RETURN NULL;
    END IF;
    IF jsonb_array_length(v_payload->'scopes') = 0
       OR jsonb_array_length(v_payload->'scopes') > 16 THEN
      RETURN NULL;
    END IF;
    IF EXISTS (
      SELECT 1
        FROM jsonb_array_elements(v_payload->'scopes') AS elements(value)
       WHERE jsonb_typeof(elements.value) IS DISTINCT FROM 'string'
          OR elements.value = '""'::jsonb
    ) THEN
      RETURN NULL;
    END IF;
  ELSIF v_actor_type = 'public' THEN
    IF jsonb_typeof(v_payload->'public_scope') IS DISTINCT FROM 'string'
       OR v_payload->>'public_scope' NOT IN ('qr_scan', 'public_menu', 'public_order')
       OR jsonb_typeof(v_payload->'qr_id') IS DISTINCT FROM 'string'
       OR jsonb_typeof(v_payload->'business_id') IS DISTINCT FROM 'string' THEN
      RETURN NULL;
    END IF;
    IF v_payload->>'public_scope' IN ('public_menu', 'public_order')
       AND jsonb_typeof(v_payload->'menu_id') IS DISTINCT FROM 'string' THEN
      RETURN NULL;
    END IF;
    IF v_payload->>'public_scope' = 'public_order'
       AND (
         jsonb_typeof(v_payload->'menu_ids') IS DISTINCT FROM 'array'
         OR CASE WHEN jsonb_typeof(v_payload->'menu_ids') = 'array' THEN jsonb_array_length(v_payload->'menu_ids') NOT BETWEEN 1 AND 32 ELSE TRUE END
         OR NOT (COALESCE(v_payload->'menu_ids', '[]'::jsonb) @> jsonb_build_array(v_payload->>'menu_id'))
         OR EXISTS (
           SELECT 1
             FROM jsonb_array_elements(CASE WHEN jsonb_typeof(v_payload->'menu_ids') = 'array' THEN v_payload->'menu_ids' ELSE '[]'::jsonb END) AS menu_id(value)
            WHERE jsonb_typeof(menu_id.value) IS DISTINCT FROM 'string'
               OR menu_id.value #>> '{}' = ''
         )
         OR jsonb_typeof(v_payload->'customer_phone_hash') IS DISTINCT FROM 'string'
         OR v_payload->>'customer_phone_hash' !~ '^[a-fA-F0-9]{64} IS DISTINCT FROM 'string'
         OR COALESCE(v_payload->>'order_id', '') = ''
         OR jsonb_typeof(v_payload->'interaction_id') IS DISTINCT FROM 'string'
         OR COALESCE(v_payload->>'interaction_id', '') = ''
       ) THEN
      RETURN NULL;
    END IF;

  END IF;

  v_key_id := v_payload->>'kid';
  v_issued_at := (v_payload->>'iat')::BIGINT;
  v_expires_at := (v_payload->>'exp')::BIGINT;
  v_now := floor(extract(epoch FROM statement_timestamp()))::BIGINT;

  IF v_issued_at > v_now + 5
     OR v_expires_at <= v_now
     OR v_expires_at <= v_issued_at
     OR v_expires_at - v_issued_at > 60 THEN
    RETURN NULL;
  END IF;

  SELECT secret
    INTO v_secret
    FROM private.request_signing_keys
   WHERE key_id = v_key_id AND enabled = TRUE;

  IF v_secret IS NULL THEN
    RETURN NULL;
  END IF;

  v_expected_signature := encode(
    extensions.hmac(v_payload_segment, v_secret, 'sha256'),
    'hex'
  );

  IF NOT private.constant_time_text_equal(v_expected_signature, v_parts[2]) THEN
    RETURN NULL;
  END IF;

  IF v_actor_type = 'worker' THEN
    SELECT allowed_scopes
      INTO v_worker_allowed_scopes
      FROM private.worker_identity_keys
     WHERE key_id = v_key_id
       AND worker_name = v_payload->>'worker'
       AND enabled = TRUE;
    IF v_worker_allowed_scopes IS NULL
       OR NOT (ARRAY(SELECT jsonb_array_elements_text(v_payload->'scopes')) <@ v_worker_allowed_scopes) THEN
      RETURN NULL;
    END IF;
  END IF;

  RETURN v_payload;
EXCEPTION
  WHEN OTHERS THEN
    RETURN NULL;
END;
$function$;

GRANT CREATE ON SCHEMA private TO rls_context_owner;
ALTER FUNCTION private.assertion_claims() OWNER TO rls_context_owner;
REVOKE CREATE ON SCHEMA private FROM rls_context_owner;
REVOKE ALL ON FUNCTION private.assertion_claims() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.assertion_claims() TO repute_app_runtime;

-- Session access remains invoker-scoped: the runtime role can see only the
-- session matching the signed subject. The helper owner does not bypass RLS.
ALTER TABLE public."Session" ENABLE ROW LEVEL SECURITY;
GRANT SELECT ON public."Session" TO repute_app_runtime, rls_context_owner;
CREATE POLICY session_read_signed_subject
  ON public."Session"
  FOR SELECT TO repute_app_runtime
  USING (
    private.assertion_claims()->>'actor_type' = 'user'
    AND "userId" = (private.assertion_claims()->>'sub')
    AND "id" IN (SELECT jsonb_array_elements_text(private.assertion_claims()->'sids'))
  );
CREATE POLICY session_read_for_context_owner
  ON public."Session"
  FOR SELECT TO rls_context_owner
  USING (
    current_user = 'rls_context_owner'
    AND (
      (
        "userId" = private.assertion_claims()->>'sub'
        AND "id" IN (SELECT jsonb_array_elements_text(private.assertion_claims()->'sids'))
      )
      OR "tokenHash" = current_setting('app.session_bootstrap_token_hash', TRUE)
    )
  );

GRANT DELETE ON public."Session" TO rls_context_owner;

CREATE OR REPLACE FUNCTION private.lookup_session_identity(p_token_hash TEXT)
RETURNS TABLE(user_id TEXT, session_id TEXT, expires_at TIMESTAMP(3))
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
BEGIN
  PERFORM set_config('app.session_bootstrap_token_hash', p_token_hash, TRUE);
  RETURN QUERY
    SELECT s."userId", s."id", s."expiresAt"
      FROM public."Session" s
     WHERE s."tokenHash" = p_token_hash
       AND s."expiresAt" > statement_timestamp()
     LIMIT 1;
END;
$function$;

GRANT CREATE ON SCHEMA private TO rls_context_owner;
ALTER FUNCTION private.lookup_session_identity(TEXT) OWNER TO rls_context_owner;
REVOKE CREATE ON SCHEMA private FROM rls_context_owner;
REVOKE ALL ON FUNCTION private.lookup_session_identity(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.lookup_session_identity(TEXT) TO repute_app_runtime;

CREATE OR REPLACE FUNCTION private.current_request_user_id()
RETURNS TEXT
LANGUAGE SQL
STABLE
SET search_path = pg_catalog, private, public
AS $function$
  SELECT s."userId"
    FROM public."Session" s
   WHERE private.assertion_claims()->>'actor_type' = 'user'
     AND s."id" IN (SELECT jsonb_array_elements_text(private.assertion_claims()->'sids'))
     AND s."userId" = (private.assertion_claims()->>'sub')
     AND s."expiresAt" > statement_timestamp()
   LIMIT 1
$function$;

REVOKE ALL ON FUNCTION private.current_request_user_id() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.current_request_user_id() TO repute_app_runtime;

CREATE OR REPLACE FUNCTION private.current_worker_name()
RETURNS TEXT
LANGUAGE SQL
STABLE
SET search_path = pg_catalog, private
AS $function$
  SELECT CASE WHEN claims->>'actor_type' = 'worker' THEN claims->>'worker' ELSE NULL END
    FROM (SELECT private.assertion_claims() AS claims) verified
$function$;

CREATE OR REPLACE FUNCTION private.worker_has_scope(p_scope TEXT)
RETURNS BOOLEAN
LANGUAGE SQL
STABLE
SET search_path = pg_catalog, private
AS $function$
  SELECT COALESCE(
    claims->>'actor_type' = 'worker'
    AND EXISTS (
      SELECT 1
        FROM jsonb_array_elements_text(claims->'scopes') AS allowed(scope)
       WHERE allowed.scope = p_scope
    ),
    FALSE
  )
    FROM (SELECT private.assertion_claims() AS claims) verified
$function$;

REVOKE ALL ON FUNCTION private.current_worker_name() FROM PUBLIC;
REVOKE ALL ON FUNCTION private.worker_has_scope(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.current_worker_name() TO repute_app_runtime;
GRANT EXECUTE ON FUNCTION private.worker_has_scope(TEXT) TO repute_app_runtime;

CREATE OR REPLACE FUNCTION private.current_public_scope()
RETURNS TEXT
LANGUAGE SQL
STABLE
SET search_path = pg_catalog, private
AS $function$
  SELECT CASE WHEN claims->>'actor_type' = 'public' THEN claims->>'public_scope' ELSE NULL END
    FROM (SELECT private.assertion_claims() AS claims) verified
$function$;

CREATE OR REPLACE FUNCTION private.current_public_qr_id()
RETURNS TEXT
LANGUAGE SQL
STABLE
SET search_path = pg_catalog, private
AS $function$
  SELECT CASE WHEN claims->>'actor_type' = 'public' THEN claims->>'qr_id' ELSE NULL END
    FROM (SELECT private.assertion_claims() AS claims) verified
$function$;

CREATE OR REPLACE FUNCTION private.current_public_business_id()
RETURNS TEXT
LANGUAGE SQL
STABLE
SET search_path = pg_catalog, private
AS $function$
  SELECT CASE WHEN claims->>'actor_type' = 'public' THEN claims->>'business_id' ELSE NULL END
    FROM (SELECT private.assertion_claims() AS claims) verified
$function$;

CREATE OR REPLACE FUNCTION private.current_public_menu_id()
RETURNS TEXT
LANGUAGE SQL
STABLE
SET search_path = pg_catalog, private
AS $function$
  SELECT CASE WHEN claims->>'actor_type' = 'public' THEN claims->>'menu_id' ELSE NULL END
    FROM (SELECT private.assertion_claims() AS claims) verified
$function$;

REVOKE ALL ON FUNCTION private.current_public_scope() FROM PUBLIC;
REVOKE ALL ON FUNCTION private.current_public_qr_id() FROM PUBLIC;
REVOKE ALL ON FUNCTION private.current_public_business_id() FROM PUBLIC;
CREATE OR REPLACE FUNCTION private.current_public_customer_phone_hash()
RETURNS TEXT
LANGUAGE SQL
STABLE
SET search_path = pg_catalog, private
AS $function$
  SELECT CASE WHEN claims->>'actor_type' = 'public' THEN claims->>'customer_phone_hash' ELSE NULL END
    FROM (SELECT private.assertion_claims() AS claims) verified
$function$;

CREATE OR REPLACE FUNCTION private.current_public_customer_phone_hash_version()
RETURNS TEXT
LANGUAGE SQL
STABLE
SET search_path = pg_catalog, private
AS $function$
  SELECT CASE WHEN claims->>'actor_type' = 'public' THEN claims->>'customer_phone_hash_version' ELSE NULL END
    FROM (SELECT private.assertion_claims() AS claims) verified
$function$;

REVOKE ALL ON FUNCTION private.current_public_menu_id() FROM PUBLIC;
REVOKE ALL ON FUNCTION private.current_public_customer_phone_hash() FROM PUBLIC;
REVOKE ALL ON FUNCTION private.current_public_customer_phone_hash_version() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.current_public_scope() TO repute_app_runtime;
GRANT EXECUTE ON FUNCTION private.current_public_qr_id() TO repute_app_runtime;
GRANT EXECUTE ON FUNCTION private.current_public_business_id() TO repute_app_runtime;
GRANT EXECUTE ON FUNCTION private.current_public_menu_id() TO repute_app_runtime;
GRANT EXECUTE ON FUNCTION private.current_public_customer_phone_hash() TO repute_app_runtime;
GRANT EXECUTE ON FUNCTION private.current_public_customer_phone_hash_version() TO repute_app_runtime;

CREATE OR REPLACE FUNCTION private.current_public_order_id()
RETURNS TEXT
LANGUAGE SQL
STABLE
SET search_path = pg_catalog, private
AS $function$
  SELECT CASE WHEN claims->>'actor_type' = 'public' AND claims->>'public_scope' = 'public_order'
    THEN claims->>'order_id' ELSE NULL END
    FROM (SELECT private.assertion_claims() AS claims) verified
$function$;

CREATE OR REPLACE FUNCTION private.current_public_interaction_id()
RETURNS TEXT
LANGUAGE SQL
STABLE
SET search_path = pg_catalog, private
AS $function$
  SELECT CASE WHEN claims->>'actor_type' = 'public' AND claims->>'public_scope' = 'public_order'
    THEN claims->>'interaction_id' ELSE NULL END
    FROM (SELECT private.assertion_claims() AS claims) verified
$function$;

CREATE OR REPLACE FUNCTION private.current_public_menu_ids()
RETURNS TEXT[]
LANGUAGE SQL
STABLE
SET search_path = pg_catalog, private
AS $function$
  SELECT CASE
    WHEN claims->>'actor_type' = 'public' AND claims->>'public_scope' = 'public_order'
      THEN ARRAY(SELECT jsonb_array_elements_text(claims->'menu_ids'))
    ELSE ARRAY[]::TEXT[]
  END
    FROM (SELECT private.assertion_claims() AS claims) verified
$function$;

REVOKE ALL ON FUNCTION private.current_public_menu_ids() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.current_public_menu_ids() TO repute_app_runtime;

REVOKE ALL ON FUNCTION private.current_public_order_id() FROM PUBLIC;
REVOKE ALL ON FUNCTION private.current_public_interaction_id() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.current_public_order_id() TO repute_app_runtime;
GRANT EXECUTE ON FUNCTION private.current_public_interaction_id() TO repute_app_runtime;

-- Minimal RLS-protected table proving that a raw user-id GUC cannot grant access.
CREATE TABLE public.rls_test_resource (
  id TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL,
  body TEXT NOT NULL
);
ALTER TABLE public.rls_test_resource ENABLE ROW LEVEL SECURITY;
CREATE POLICY rls_test_resource_owner_select
  ON public.rls_test_resource
  FOR SELECT TO repute_app_runtime
  USING (owner_user_id = private.current_request_user_id());
CREATE POLICY rls_test_resource_owner_insert
  ON public.rls_test_resource
  FOR INSERT TO repute_app_runtime
  WITH CHECK (owner_user_id = private.current_request_user_id());
GRANT SELECT, INSERT ON public.rls_test_resource TO repute_app_runtime;

-- Worker-only queue/resource table proves signed worker allowlists.
CREATE TABLE public.rls_test_worker_resource (
  id TEXT PRIMARY KEY,
  worker_name TEXT NOT NULL,
  body TEXT NOT NULL
);
ALTER TABLE public.rls_test_worker_resource ENABLE ROW LEVEL SECURITY;
CREATE POLICY rls_test_worker_resource_select
  ON public.rls_test_worker_resource
  FOR SELECT TO repute_app_runtime
  USING (
    worker_name = private.current_worker_name()
    AND private.worker_has_scope('TrialReminderDelivery')
  );
CREATE POLICY rls_test_worker_resource_insert
  ON public.rls_test_worker_resource
  FOR INSERT TO repute_app_runtime
  WITH CHECK (
    worker_name = private.current_worker_name()
    AND private.worker_has_scope('TrialReminderDelivery')
  );
GRANT SELECT, INSERT ON public.rls_test_worker_resource TO repute_app_runtime;
 
-- Announcement publisher has a separate table/action proof, not just a scope
-- claim check. Its policy is independent from the trial-reminder queue above.
CREATE TABLE public.rls_test_announcement_resource (
  id TEXT PRIMARY KEY,
  worker_name TEXT NOT NULL,
  body TEXT NOT NULL
);
ALTER TABLE public.rls_test_announcement_resource ENABLE ROW LEVEL SECURITY;
CREATE POLICY rls_test_announcement_resource_select
  ON public.rls_test_announcement_resource
  FOR SELECT TO repute_app_runtime
  USING (
    worker_name = private.current_worker_name()
    AND private.worker_has_scope('AdminAnnouncement')
  );
CREATE POLICY rls_test_announcement_resource_insert
  ON public.rls_test_announcement_resource
  FOR INSERT TO repute_app_runtime
  WITH CHECK (
    worker_name = private.current_worker_name()
    AND private.worker_has_scope('AdminAnnouncement')
  );
GRANT SELECT, INSERT ON public.rls_test_announcement_resource TO repute_app_runtime;

-- Platform trial alert scan is a read-only worker capability. Push recipient
-- selection and outbox insertion remain outside this worker's database scope.
CREATE TABLE public.rls_test_platform_trial_resource (
  id TEXT PRIMARY KEY,
  worker_name TEXT NOT NULL,
  body TEXT NOT NULL
);
ALTER TABLE public.rls_test_platform_trial_resource ENABLE ROW LEVEL SECURITY;
CREATE POLICY rls_test_platform_trial_resource_select
  ON public.rls_test_platform_trial_resource
  FOR SELECT TO repute_app_runtime
  USING (
    worker_name = private.current_worker_name()
    AND private.worker_has_scope('PlatformTrialAlertScan')
  );
GRANT SELECT ON public.rls_test_platform_trial_resource TO repute_app_runtime;

-- Admin push delivery may read/update its delivery outbox, but it cannot
-- create arbitrary outbox entries or edit/delete push subscriptions.
CREATE TABLE public.rls_test_admin_push_delivery_resource (
  id TEXT PRIMARY KEY,
  worker_name TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  endpoint TEXT NOT NULL,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  payload TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING',
  attempts INTEGER NOT NULL DEFAULT 0,
  "lastError" TEXT,
  "acceptedAt" TIMESTAMP(3),
  "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
ALTER TABLE public.rls_test_admin_push_delivery_resource ENABLE ROW LEVEL SECURITY;
CREATE POLICY rls_test_admin_push_delivery_select
  ON public.rls_test_admin_push_delivery_resource
  FOR SELECT TO repute_app_runtime
  USING (
    worker_name = private.current_worker_name()
    AND private.worker_has_scope('AdminPushDelivery')
  );
CREATE POLICY rls_test_admin_push_delivery_update
  ON public.rls_test_admin_push_delivery_resource
  FOR UPDATE TO repute_app_runtime
  USING (
    worker_name = private.current_worker_name()
    AND private.worker_has_scope('AdminPushDelivery')
  )
  WITH CHECK (
    worker_name = private.current_worker_name()
    AND private.worker_has_scope('AdminPushDelivery')
  );
GRANT SELECT ("id","worker_name","userId","endpoint","p256dh","auth","payload","status","attempts"), UPDATE ("status","attempts","lastError","acceptedAt","nextAttemptAt","updatedAt") ON public.rls_test_admin_push_delivery_resource TO repute_app_runtime;

CREATE TABLE public.rls_test_admin_push_subscription_resource (
  id TEXT PRIMARY KEY,
  endpoint TEXT NOT NULL
);
ALTER TABLE public.rls_test_admin_push_subscription_resource ENABLE ROW LEVEL SECURITY;
CREATE POLICY rls_test_admin_push_subscription_delete
  ON public.rls_test_admin_push_subscription_resource
  FOR DELETE TO repute_app_runtime
  USING (
    private.current_worker_name() = 'admin_push_delivery'
    AND private.worker_has_scope('AdminPushSubscriptionCleanup')
    AND EXISTS (
      SELECT 1
        FROM public.rls_test_admin_push_delivery_resource AS delivery
       WHERE delivery.endpoint = rls_test_admin_push_subscription_resource.endpoint
         AND delivery.status = 'EXPIRED'
         AND delivery.worker_name = private.current_worker_name()
    )
  );
CREATE POLICY rls_test_admin_push_subscription_identity
  ON public.rls_test_admin_push_subscription_resource
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_worker_name() = 'admin_push_delivery'
    AND private.worker_has_scope('AdminPushSubscriptionCleanup')
    AND EXISTS (
      SELECT 1
        FROM public.rls_test_admin_push_delivery_resource AS delivery
       WHERE delivery.endpoint = rls_test_admin_push_subscription_resource.endpoint
         AND delivery.status = 'EXPIRED'
         AND delivery.worker_name = private.current_worker_name()
    )
  );
GRANT SELECT (endpoint), DELETE ON public.rls_test_admin_push_subscription_resource TO repute_app_runtime;

-- Apply the same worker boundary to the real Admin push tables created by
-- migrations, so the test proves production-shaped columns and query paths.
ALTER TABLE public."AdminPushDelivery" ENABLE ROW LEVEL SECURITY;
CREATE POLICY admin_push_delivery_worker_select
  ON public."AdminPushDelivery"
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_worker_name() = 'admin_push_delivery'
    AND private.worker_has_scope('AdminPushDelivery')
  );
CREATE POLICY admin_push_delivery_worker_update
  ON public."AdminPushDelivery"
  FOR UPDATE TO repute_app_runtime
  USING (
    private.current_worker_name() = 'admin_push_delivery'
    AND private.worker_has_scope('AdminPushDelivery')
  )
  WITH CHECK (
    private.current_worker_name() = 'admin_push_delivery'
    AND private.worker_has_scope('AdminPushDelivery')
  );
GRANT SELECT ("id","userId","endpoint","p256dh","auth","payload","status","attempts","nextAttemptAt","createdAt","updatedAt"),
      UPDATE ("status","attempts","lastError","acceptedAt","nextAttemptAt","updatedAt")
  ON public."AdminPushDelivery" TO repute_app_runtime;

ALTER TABLE public."AdminPushSubscription" ENABLE ROW LEVEL SECURITY;
CREATE POLICY admin_push_subscription_expired_select
  ON public."AdminPushSubscription"
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_worker_name() = 'admin_push_delivery'
    AND private.worker_has_scope('AdminPushSubscriptionCleanup')
    AND EXISTS (
      SELECT 1
        FROM public."AdminPushDelivery" AS delivery
       WHERE delivery."endpoint" = public."AdminPushSubscription"."endpoint"
         AND delivery."status" = 'EXPIRED'
    )
  );
CREATE POLICY admin_push_subscription_expired_delete
  ON public."AdminPushSubscription"
  FOR DELETE TO repute_app_runtime
  USING (
    private.current_worker_name() = 'admin_push_delivery'
    AND private.worker_has_scope('AdminPushSubscriptionCleanup')
    AND EXISTS (
      SELECT 1
        FROM public."AdminPushDelivery" AS delivery
       WHERE delivery."endpoint" = public."AdminPushSubscription"."endpoint"
         AND delivery."status" = 'EXPIRED'
    )
  );
GRANT SELECT ("endpoint"), DELETE ON public."AdminPushSubscription" TO repute_app_runtime;


-- A separate worker may fan out Admin push events, but only to active Admins
-- with enabled subscriptions. It cannot inspect or mutate the delivery outbox.
CREATE POLICY admin_push_enqueue_access_select
  ON public."AdminAccess"
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_worker_name() = 'admin_push_enqueue'
    AND private.worker_has_scope('AdminPushEnqueue')
    AND "isActive" = TRUE
    AND "role" IN ('ADMIN','SUPER_ADMIN')
  );
GRANT SELECT ("userId","isActive","role")
  ON public."AdminAccess" TO repute_app_runtime;

CREATE POLICY admin_push_enqueue_subscription_select
  ON public."AdminPushSubscription"
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_worker_name() = 'admin_push_enqueue'
    AND private.worker_has_scope('AdminPushEnqueue')
    AND "enabled" = TRUE
  );
GRANT SELECT ("userId","endpoint","p256dh","auth","enabled")
  ON public."AdminPushSubscription" TO repute_app_runtime;

CREATE OR REPLACE FUNCTION private.admin_push_enqueue_recipient_allowed(
  p_user_id TEXT,
  p_endpoint TEXT,
  p_p256dh TEXT,
  p_auth TEXT
)
RETURNS BOOLEAN
LANGUAGE SQL
STABLE
SET search_path = pg_catalog
AS $function$
  SELECT private.current_worker_name() = 'admin_push_enqueue'
     AND private.worker_has_scope('AdminPushEnqueue')
     AND EXISTS (
       SELECT 1
         FROM public."AdminPushSubscription" AS subscription
         JOIN public."AdminAccess" AS access
           ON access."userId" = subscription."userId"
        WHERE subscription."userId" = p_user_id
          AND subscription."endpoint" = p_endpoint
          AND subscription."p256dh" = p_p256dh
          AND subscription."auth" = p_auth
          AND subscription."enabled" = TRUE
          AND access."isActive" = TRUE
          AND access."role" IN ('ADMIN','SUPER_ADMIN')
     )
$function$;
REVOKE ALL ON FUNCTION private.admin_push_enqueue_recipient_allowed(TEXT,TEXT,TEXT,TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.admin_push_enqueue_recipient_allowed(TEXT,TEXT,TEXT,TEXT) TO repute_app_runtime;

CREATE POLICY admin_push_enqueue_delivery_insert
  ON public."AdminPushDelivery"
  FOR INSERT TO repute_app_runtime
  WITH CHECK (
    private.admin_push_enqueue_recipient_allowed("userId","endpoint","p256dh","auth")
    AND "status" = 'PENDING'
    AND "attempts" = 0
    AND "lastError" IS NULL
    AND "acceptedAt" IS NULL
  );
GRANT INSERT ("id","eventKey","userId","endpoint","p256dh","auth","payload")
  ON public."AdminPushDelivery" TO repute_app_runtime;
GRANT SELECT ("eventKey","endpoint","userId","p256dh","auth","status","attempts","lastError","acceptedAt")
  ON public."AdminPushDelivery" TO repute_app_runtime;
-- ON CONFLICT needs SELECT on its unique-key columns; RLS still hides all rows.
GRANT SELECT ("eventKey","endpoint","userId","p256dh","auth")
  ON public."AdminPushDelivery" TO repute_app_runtime;


-- Minimal production-shaped review-sync tables for the disposable policy proof.
ALTER TABLE public."BusinessMember"
  ADD COLUMN IF NOT EXISTS "userId" TEXT,
  ADD COLUMN IF NOT EXISTS "businessId" TEXT,
  ADD COLUMN IF NOT EXISTS "role" TEXT,
  ADD COLUMN IF NOT EXISTS "permissions" JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE public."Notification"
  ADD COLUMN IF NOT EXISTS "userId" TEXT,
  ADD COLUMN IF NOT EXISTS "type" TEXT,
  ADD COLUMN IF NOT EXISTS "title" TEXT,
  ADD COLUMN IF NOT EXISTS "message" TEXT,
  ADD COLUMN IF NOT EXISTS "readAt" TIMESTAMP(3);

CREATE TABLE IF NOT EXISTS public."GoogleConnection" (
  "id" TEXT PRIMARY KEY,
  "userId" TEXT NOT NULL,
  "businessId" TEXT,
  "googleAccountId" TEXT,
  "accessTokenEnc" TEXT NOT NULL,
  "refreshTokenEnc" TEXT,
  "expiresAt" TIMESTAMP(3),
  "scope" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS public."Location" (
  "id" TEXT PRIMARY KEY,
  "businessId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "address" TEXT,
  "googleLocationId" TEXT,
  "googleAccountId" TEXT,
  "lastReviewSyncAt" TIMESTAMP(3)
);
CREATE TABLE IF NOT EXISTS public."Review" (
  "id" TEXT PRIMARY KEY,
  "businessId" TEXT NOT NULL,
  "locationId" TEXT,
  "googleReviewId" TEXT,
  "authorName" TEXT NOT NULL,
  "rating" INTEGER NOT NULL,
  "text" TEXT,
  "sentiment" TEXT,
  "topics" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  "source" TEXT NOT NULL DEFAULT 'MANUAL',
  "replyStatus" TEXT NOT NULL DEFAULT 'DRAFT',
  "replyState" TEXT,
  "policyViolation" TEXT,
  "reviewReplyUrl" TEXT,
  "googleUpdatedAt" TIMESTAMP(3),
  "syncedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS public."ReviewSyncLog" (
  "id" TEXT PRIMARY KEY,
  "businessId" TEXT NOT NULL,
  "locationId" TEXT,
  "status" TEXT NOT NULL,
  "provider" TEXT NOT NULL DEFAULT 'GOOGLE',
  "imported" INTEGER NOT NULL DEFAULT 0,
  "updated" INTEGER NOT NULL DEFAULT 0,
  "error" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);



CREATE OR REPLACE FUNCTION private.trial_reminder_is_due(p_trial_ends_at TIMESTAMP(3))
RETURNS BOOLEAN
LANGUAGE SQL
STABLE
SET search_path = pg_catalog
AS $function$
  SELECT p_trial_ends_at IS NOT NULL
     AND (
       (p_trial_ends_at AT TIME ZONE 'UTC') <= CURRENT_TIMESTAMP
       OR (
         (((p_trial_ends_at AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata')::date
           - (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::date) IN (0,1,2,4)
       )
     )
$function$;
REVOKE ALL ON FUNCTION private.trial_reminder_is_due(TIMESTAMP(3)) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.trial_reminder_is_due(TIMESTAMP(3)) TO repute_app_runtime;

-- Trial reminder worker uses a narrow subscription/member/notification path.
ALTER TABLE public."Subscription"
  ADD COLUMN IF NOT EXISTS "businessId" TEXT,
  ADD COLUMN IF NOT EXISTS "status" TEXT,
  ADD COLUMN IF NOT EXISTS "trialEndsAt" TIMESTAMP(3);

ALTER TABLE public."Subscription" ENABLE ROW LEVEL SECURITY;
CREATE POLICY trial_reminder_subscription_select
  ON public."Subscription"
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_worker_name() = 'trial_reminder'
    AND private.worker_has_scope('TrialReminderDelivery')
    AND "status" = 'TRIAL'
    AND private.trial_reminder_is_due("trialEndsAt")
  );
GRANT SELECT ("businessId","status","trialEndsAt")
  ON public."Subscription" TO repute_app_runtime;

CREATE POLICY trial_reminder_business_member_select
  ON public."BusinessMember"
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_worker_name() = 'trial_reminder'
    AND private.worker_has_scope('TrialReminderDelivery')
    AND "role" = 'OWNER'
    AND EXISTS (
      SELECT 1 FROM public."Subscription" AS subscription
       WHERE subscription."businessId" = public."BusinessMember"."businessId"
         AND subscription."status" = 'TRIAL'
         AND private.trial_reminder_is_due(subscription."trialEndsAt")
    )
  );
GRANT SELECT ("userId","businessId","role")
  ON public."BusinessMember" TO repute_app_runtime;

ALTER TABLE public."TrialReminderDelivery" ENABLE ROW LEVEL SECURITY;
CREATE POLICY trial_reminder_delivery_select
  ON public."TrialReminderDelivery"
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_worker_name() = 'trial_reminder'
    AND private.worker_has_scope('TrialReminderDelivery')
    AND "reminderKey" IN ('TRIAL_D4','TRIAL_D2','TRIAL_D1','TRIAL_D0','TRIAL_EXPIRED')
    AND EXISTS (
      SELECT 1 FROM public."Subscription" AS subscription
       WHERE subscription."businessId" = public."TrialReminderDelivery"."businessId"
         AND subscription."status" = 'TRIAL'
         AND private.trial_reminder_is_due(subscription."trialEndsAt")
    )
  );
CREATE POLICY trial_reminder_delivery_insert
  ON public."TrialReminderDelivery"
  FOR INSERT TO repute_app_runtime
  WITH CHECK (
    private.current_worker_name() = 'trial_reminder'
    AND private.worker_has_scope('TrialReminderDelivery')
    AND "reminderKey" IN ('TRIAL_D4','TRIAL_D2','TRIAL_D1','TRIAL_D0','TRIAL_EXPIRED')
    AND EXISTS (
      SELECT 1 FROM public."Subscription" AS subscription
       WHERE subscription."businessId" = public."TrialReminderDelivery"."businessId"
         AND subscription."status" = 'TRIAL'
         AND private.trial_reminder_is_due(subscription."trialEndsAt")
    )
  );
GRANT SELECT ("businessId","reminderKey"),
      INSERT ("businessId","reminderKey")
  ON public."TrialReminderDelivery" TO repute_app_runtime;

CREATE POLICY trial_reminder_notification_insert
  ON public."Notification"
  FOR INSERT TO repute_app_runtime
  WITH CHECK (
    private.current_worker_name() = 'trial_reminder'
    AND private.worker_has_scope('TrialReminderDelivery')
    AND "type" = 'TRIAL_REMINDER'
    AND "businessId" IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM public."BusinessMember" AS member
       WHERE member."businessId" = public."Notification"."businessId"
         AND member."userId" = public."Notification"."userId"
         AND member."role" = 'OWNER'
    )
    AND EXISTS (
      SELECT 1 FROM public."Subscription" AS subscription
       WHERE subscription."businessId" = public."Notification"."businessId"
         AND subscription."status" = 'TRIAL'
         AND private.trial_reminder_is_due(subscription."trialEndsAt")
    )
  );
GRANT INSERT ("id","userId","businessId","type","title","message","createdAt")
  ON public."Notification" TO repute_app_runtime;


-- Announcement publisher audience lookup columns and PlanRequest fixture.
ALTER TABLE public."Business"
  ADD COLUMN IF NOT EXISTS "type" TEXT,
  ADD COLUMN IF NOT EXISTS "name" TEXT,
  ADD COLUMN IF NOT EXISTS "slug" TEXT,
  ADD COLUMN IF NOT EXISTS "logoUrl" TEXT,
  ADD COLUMN IF NOT EXISTS "phone" TEXT,
  ADD COLUMN IF NOT EXISTS "website" TEXT,
  ADD COLUMN IF NOT EXISTS "isOpen" BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS "adminFeatureFlags" JSONB,
  ADD COLUMN IF NOT EXISTS "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE public."Subscription"
  ADD COLUMN IF NOT EXISTS "plan" TEXT,
  ADD COLUMN IF NOT EXISTS "monthlyPrice" NUMERIC(10,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "billingInterval" TEXT NOT NULL DEFAULT 'MONTH',
  ADD COLUMN IF NOT EXISTS "currentPeriodEnd" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "trialStartedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "trialEndsAt" TIMESTAMP(3);
CREATE TABLE IF NOT EXISTS public."PlanRequest" (
  "id" TEXT PRIMARY KEY,
  "businessId" TEXT NOT NULL,
  "isCustom" BOOLEAN NOT NULL DEFAULT FALSE,
  "status" TEXT NOT NULL DEFAULT 'PENDING'
);
ALTER TABLE public."PlanRequest"
  ADD COLUMN IF NOT EXISTS "businessId" TEXT,
  ADD COLUMN IF NOT EXISTS "planCode" TEXT,
  ADD COLUMN IF NOT EXISTS "planName" TEXT,
  ADD COLUMN IF NOT EXISTS "price" NUMERIC(10,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "billingInterval" TEXT NOT NULL DEFAULT 'MONTH',
  ADD COLUMN IF NOT EXISTS "paymentStatus" TEXT NOT NULL DEFAULT 'MANUAL',
  ADD COLUMN IF NOT EXISTS "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  ADD COLUMN IF NOT EXISTS "approvedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "rejectedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "isCustom" BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS "status" TEXT NOT NULL DEFAULT 'PENDING';

-- Announcement publisher may read due announcements and update publication state only.
ALTER TABLE public."AdminAnnouncement" ENABLE ROW LEVEL SECURITY;
CREATE POLICY announcement_publisher_select
  ON public."AdminAnnouncement"
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_worker_name() = 'announcement_publisher'
    AND private.worker_has_scope('AdminAnnouncement')
  );
CREATE POLICY announcement_publisher_update
  ON public."AdminAnnouncement"
  FOR UPDATE TO repute_app_runtime
  USING (
    private.current_worker_name() = 'announcement_publisher'
    AND private.worker_has_scope('AdminAnnouncement')
    AND "status" IN ('SCHEDULED','PUBLISHED')
  )
  WITH CHECK (
    private.current_worker_name() = 'announcement_publisher'
    AND private.worker_has_scope('AdminAnnouncement')
    AND "status" IN ('PUBLISHED','EXPIRED')
  );
GRANT SELECT ("id","status","publishAt","expiresAt","audience","businessIds","title","message","publishedAt"),
      UPDATE ("status","publishedAt","updatedAt")
  ON public."AdminAnnouncement" TO repute_app_runtime;

ALTER TABLE public."Business" ENABLE ROW LEVEL SECURITY;
CREATE POLICY announcement_publisher_business_select
  ON public."Business"
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_worker_name() = 'announcement_publisher'
    AND private.worker_has_scope('AdminAnnouncement')
  );
GRANT SELECT ("id","type") ON public."Business" TO repute_app_runtime;

CREATE POLICY announcement_publisher_subscription_select
  ON public."Subscription"
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_worker_name() = 'announcement_publisher'
    AND private.worker_has_scope('AdminAnnouncement')
  );
GRANT SELECT ("businessId","status","trialEndsAt","currentPeriodEnd")
  ON public."Subscription" TO repute_app_runtime;

ALTER TABLE public."PlanRequest" ENABLE ROW LEVEL SECURITY;
CREATE POLICY announcement_publisher_plan_request_select
  ON public."PlanRequest"
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_worker_name() = 'announcement_publisher'
    AND private.worker_has_scope('AdminAnnouncement')
  );
GRANT SELECT ("businessId","isCustom","status")
  ON public."PlanRequest" TO repute_app_runtime;

CREATE POLICY announcement_publisher_business_member_select
  ON public."BusinessMember"
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_worker_name() = 'announcement_publisher'
    AND private.worker_has_scope('AdminAnnouncement')
    AND "role" = 'OWNER'
  );

CREATE POLICY announcement_publisher_notification_select
  ON public."Notification"
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_worker_name() = 'announcement_publisher'
    AND private.worker_has_scope('AdminAnnouncement')
    AND "type" LIKE 'ANNOUNCEMENT:%'
  );
CREATE POLICY announcement_publisher_notification_insert
  ON public."Notification"
  FOR INSERT TO repute_app_runtime
  WITH CHECK (
    private.current_worker_name() = 'announcement_publisher'
    AND private.worker_has_scope('AdminAnnouncement')
    AND "type" LIKE 'ANNOUNCEMENT:%'
    AND "businessId" IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM public."BusinessMember" AS member
       WHERE member."businessId" = public."Notification"."businessId"
         AND member."userId" = public."Notification"."userId"
         AND member."role" = 'OWNER'
    )
  );
GRANT SELECT ("type","userId","businessId"),
      INSERT ("id","userId","businessId","type","title","message","createdAt")
  ON public."Notification" TO repute_app_runtime;

-- Platform trial alert scan is read-only and sees only trials ending within 24 hours.
CREATE POLICY platform_trial_alert_subscription_select
  ON public."Subscription"
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_worker_name() = 'platform_trial_alert'
    AND private.worker_has_scope('PlatformTrialAlertScan')
    AND "status" = 'TRIAL'
    AND "trialEndsAt" > CURRENT_TIMESTAMP
    AND "trialEndsAt" <= CURRENT_TIMESTAMP + INTERVAL '24 hours'
  );
GRANT SELECT ("businessId","status","trialEndsAt")
  ON public."Subscription" TO repute_app_runtime;

CREATE POLICY platform_trial_alert_business_select
  ON public."Business"
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_worker_name() = 'platform_trial_alert'
    AND private.worker_has_scope('PlatformTrialAlertScan')
    AND EXISTS (
      SELECT 1
        FROM public."Subscription" AS subscription
       WHERE subscription."businessId" = public."Business"."id"
         AND subscription."status" = 'TRIAL'
         AND subscription."trialEndsAt" > CURRENT_TIMESTAMP
         AND subscription."trialEndsAt" <= CURRENT_TIMESTAMP + INTERVAL '24 hours'
    )
  );
GRANT SELECT ("id","name") ON public."Business" TO repute_app_runtime;

-- Review sync worker: tenant relationships and column-level capabilities.
ALTER TABLE public."Location" ENABLE ROW LEVEL SECURITY;
CREATE POLICY review_sync_location_select
  ON public."Location"
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_worker_name() = 'review_sync'
    AND private.worker_has_scope('ReviewSync')
    AND "googleLocationId" IS NOT NULL
    AND "googleAccountId" IS NOT NULL
  );
CREATE POLICY review_sync_location_update
  ON public."Location"
  FOR UPDATE TO repute_app_runtime
  USING (
    private.current_worker_name() = 'review_sync'
    AND private.worker_has_scope('ReviewSync')
    AND "googleLocationId" IS NOT NULL
    AND "googleAccountId" IS NOT NULL
  )
  WITH CHECK (
    private.current_worker_name() = 'review_sync'
    AND private.worker_has_scope('ReviewSync')
    AND "googleLocationId" IS NOT NULL
    AND "googleAccountId" IS NOT NULL
  );
GRANT SELECT ("id","businessId","name","googleLocationId","googleAccountId"),
      UPDATE ("lastReviewSyncAt")
  ON public."Location" TO repute_app_runtime;

ALTER TABLE public."BusinessMember" ENABLE ROW LEVEL SECURITY;
CREATE POLICY review_sync_business_member_select
  ON public."BusinessMember"
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_worker_name() = 'review_sync'
    AND private.worker_has_scope('ReviewSync')
    AND EXISTS (
      SELECT 1 FROM public."Location" AS location
       WHERE location."businessId" = public."BusinessMember"."businessId"
         AND location."googleLocationId" IS NOT NULL
         AND location."googleAccountId" IS NOT NULL
    )
  );
GRANT SELECT ("userId","businessId") ON public."BusinessMember" TO repute_app_runtime;

ALTER TABLE public."GoogleConnection" ENABLE ROW LEVEL SECURITY;
CREATE POLICY review_sync_google_connection_select
  ON public."GoogleConnection"
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_worker_name() = 'review_sync'
    AND private.worker_has_scope('ReviewSync')
    AND (
      EXISTS (
        SELECT 1 FROM public."Location" AS location
         WHERE location."businessId" = public."GoogleConnection"."businessId"
           AND location."googleLocationId" IS NOT NULL
           AND location."googleAccountId" IS NOT NULL
      )
      OR (
        public."GoogleConnection"."businessId" IS NULL
        AND EXISTS (
          SELECT 1
            FROM public."BusinessMember" AS member
            JOIN public."Location" AS location
              ON location."businessId" = member."businessId"
           WHERE member."userId" = public."GoogleConnection"."userId"
             AND location."googleLocationId" IS NOT NULL
             AND location."googleAccountId" IS NOT NULL
        )
      )
    )
  );
CREATE POLICY review_sync_google_connection_update
  ON public."GoogleConnection"
  FOR UPDATE TO repute_app_runtime
  USING (
    private.current_worker_name() = 'review_sync'
    AND private.worker_has_scope('ReviewSync')
    AND (
      EXISTS (
        SELECT 1 FROM public."Location" AS location
         WHERE location."businessId" = public."GoogleConnection"."businessId"
           AND location."googleLocationId" IS NOT NULL
           AND location."googleAccountId" IS NOT NULL
      )
      OR (
        public."GoogleConnection"."businessId" IS NULL
        AND EXISTS (
          SELECT 1
            FROM public."BusinessMember" AS member
            JOIN public."Location" AS location
              ON location."businessId" = member."businessId"
           WHERE member."userId" = public."GoogleConnection"."userId"
             AND location."googleLocationId" IS NOT NULL
             AND location."googleAccountId" IS NOT NULL
        )
      )
    )
  )
  WITH CHECK (
    private.current_worker_name() = 'review_sync'
    AND private.worker_has_scope('ReviewSync')
  );
GRANT SELECT ("id","userId","businessId","accessTokenEnc","refreshTokenEnc","expiresAt","createdAt"),
      UPDATE ("accessTokenEnc","expiresAt","updatedAt")
  ON public."GoogleConnection" TO repute_app_runtime;

ALTER TABLE public."Review" ENABLE ROW LEVEL SECURITY;
CREATE POLICY review_sync_review_select
  ON public."Review"
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_worker_name() = 'review_sync'
    AND private.worker_has_scope('ReviewSync')
    AND "locationId" IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM public."Location" AS location
       WHERE location."id" = public."Review"."locationId"
         AND location."businessId" = public."Review"."businessId"
    )
  );
CREATE POLICY review_sync_review_insert
  ON public."Review"
  FOR INSERT TO repute_app_runtime
  WITH CHECK (
    private.current_worker_name() = 'review_sync'
    AND private.worker_has_scope('ReviewSync')
    AND "locationId" IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM public."Location" AS location
       WHERE location."id" = public."Review"."locationId"
         AND location."businessId" = public."Review"."businessId"
    )
  );
CREATE POLICY review_sync_review_update
  ON public."Review"
  FOR UPDATE TO repute_app_runtime
  USING (
    private.current_worker_name() = 'review_sync'
    AND private.worker_has_scope('ReviewSync')
    AND "locationId" IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM public."Location" AS location
       WHERE location."id" = public."Review"."locationId"
         AND location."businessId" = public."Review"."businessId"
    )
  )
  WITH CHECK (
    private.current_worker_name() = 'review_sync'
    AND private.worker_has_scope('ReviewSync')
    AND "locationId" IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM public."Location" AS location
       WHERE location."id" = public."Review"."locationId"
         AND location."businessId" = public."Review"."businessId"
    )
  );
GRANT SELECT ("id","businessId","locationId","googleReviewId"),
      INSERT ("id","businessId","locationId","googleReviewId","authorName","rating","text","source","sentiment","topics","replyState","policyViolation","reviewReplyUrl","googleUpdatedAt","syncedAt"),
      UPDATE ("businessId","locationId","googleReviewId","authorName","rating","text","source","sentiment","topics","replyState","policyViolation","reviewReplyUrl","googleUpdatedAt","syncedAt")
  ON public."Review" TO repute_app_runtime;

ALTER TABLE public."ReviewSyncLog" ENABLE ROW LEVEL SECURITY;
CREATE POLICY review_sync_log_insert
  ON public."ReviewSyncLog"
  FOR INSERT TO repute_app_runtime
  WITH CHECK (
    private.current_worker_name() = 'review_sync'
    AND private.worker_has_scope('ReviewSync')
    AND "locationId" IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM public."Location" AS location
       WHERE location."id" = public."ReviewSyncLog"."locationId"
         AND location."businessId" = public."ReviewSyncLog"."businessId"
    )
  );
GRANT INSERT ("id","businessId","locationId","status","provider","imported","updated","error","createdAt")
  ON public."ReviewSyncLog" TO repute_app_runtime;

ALTER TABLE public."Notification" ENABLE ROW LEVEL SECURITY;
CREATE POLICY review_sync_notification_insert
  ON public."Notification"
  FOR INSERT TO repute_app_runtime
  WITH CHECK (
    private.current_worker_name() = 'review_sync'
    AND private.worker_has_scope('ReviewSync')
    AND "type" = 'NEW_REVIEWS'
    AND "businessId" IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM public."BusinessMember" AS member
       WHERE member."businessId" = public."Notification"."businessId"
         AND member."userId" = public."Notification"."userId"
    )
  );
GRANT INSERT ("id","userId","businessId","type","title","message","createdAt")
  ON public."Notification" TO repute_app_runtime;

-- Production-shaped Admin webhook worker policies and column grants.
ALTER TABLE public."AdminWebhookEndpoint" ENABLE ROW LEVEL SECURITY;
CREATE POLICY admin_webhook_endpoint_select
  ON public."AdminWebhookEndpoint"
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_worker_name() = 'admin_webhook'
    AND private.worker_has_scope('AdminWebhookDelivery')
    AND "enabled" = TRUE
  );
CREATE POLICY admin_webhook_endpoint_update
  ON public."AdminWebhookEndpoint"
  FOR UPDATE TO repute_app_runtime
  USING (
    private.current_worker_name() = 'admin_webhook'
    AND private.worker_has_scope('AdminWebhookDelivery')
    AND "enabled" = TRUE
  )
  WITH CHECK (
    private.current_worker_name() = 'admin_webhook'
    AND private.worker_has_scope('AdminWebhookDelivery')
    AND "enabled" = TRUE
  );
GRANT SELECT ("id","url","secret","enabled","lastEventAt"),
      UPDATE ("lastEventAt","updatedAt")
  ON public."AdminWebhookEndpoint" TO repute_app_runtime;

ALTER TABLE public."AdminWebhookDelivery" ENABLE ROW LEVEL SECURITY;
CREATE POLICY admin_webhook_delivery_select
  ON public."AdminWebhookDelivery"
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_worker_name() = 'admin_webhook'
    AND private.worker_has_scope('AdminWebhookDelivery')
    AND EXISTS (
      SELECT 1 FROM public."AdminWebhookEndpoint" AS endpoint
       WHERE endpoint."id" = public."AdminWebhookDelivery"."endpointId"
         AND endpoint."enabled" = TRUE
    )
  );
CREATE POLICY admin_webhook_delivery_insert
  ON public."AdminWebhookDelivery"
  FOR INSERT TO repute_app_runtime
  WITH CHECK (
    private.current_worker_name() = 'admin_webhook'
    AND private.worker_has_scope('AdminWebhookDelivery')
    AND EXISTS (
      SELECT 1 FROM public."AdminWebhookEndpoint" AS endpoint
       WHERE endpoint."id" = public."AdminWebhookDelivery"."endpointId"
         AND endpoint."enabled" = TRUE
    )
  );
CREATE POLICY admin_webhook_delivery_update
  ON public."AdminWebhookDelivery"
  FOR UPDATE TO repute_app_runtime
  USING (
    private.current_worker_name() = 'admin_webhook'
    AND private.worker_has_scope('AdminWebhookDelivery')
    AND EXISTS (
      SELECT 1 FROM public."AdminWebhookEndpoint" AS endpoint
       WHERE endpoint."id" = public."AdminWebhookDelivery"."endpointId"
         AND endpoint."enabled" = TRUE
    )
  )
  WITH CHECK (
    private.current_worker_name() = 'admin_webhook'
    AND private.worker_has_scope('AdminWebhookDelivery')
    AND EXISTS (
      SELECT 1 FROM public."AdminWebhookEndpoint" AS endpoint
       WHERE endpoint."id" = public."AdminWebhookDelivery"."endpointId"
         AND endpoint."enabled" = TRUE
    )
  );
GRANT SELECT ("id","endpointId","auditId","eventType","payload","status","attempts","responseCode","error","nextAttemptAt","deliveredAt","createdAt","updatedAt"),
      INSERT ("id","endpointId","auditId","eventType","payload"),
      UPDATE ("status","attempts","responseCode","error","nextAttemptAt","deliveredAt","updatedAt")
  ON public."AdminWebhookDelivery" TO repute_app_runtime;

CREATE TABLE IF NOT EXISTS public."AuditLog" (
  "id" TEXT PRIMARY KEY,
  "actorUserId" TEXT,
  "action" TEXT NOT NULL,
  "entity" TEXT NOT NULL,
  "entityId" TEXT,
  "metadata" JSONB,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
ALTER TABLE public."AuditLog" ENABLE ROW LEVEL SECURITY;
CREATE POLICY admin_webhook_audit_select
  ON public."AuditLog"
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_worker_name() = 'admin_webhook'
    AND private.worker_has_scope('AdminWebhookDelivery')
  );
GRANT SELECT ("id","action","createdAt","entity","entityId","actorUserId","metadata")
  ON public."AuditLog" TO repute_app_runtime;



-- A minimal webhook delivery resource for two-session SKIP LOCKED testing.
CREATE TABLE public.rls_test_webhook_delivery_claim (
  id TEXT PRIMARY KEY,
  worker_name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING',
  attempts INTEGER NOT NULL DEFAULT 0
);
ALTER TABLE public.rls_test_webhook_delivery_claim ENABLE ROW LEVEL SECURITY;
CREATE POLICY rls_test_webhook_delivery_select
  ON public.rls_test_webhook_delivery_claim
  FOR SELECT TO repute_app_runtime
  USING (
    worker_name = private.current_worker_name()
    AND private.worker_has_scope('AdminWebhookDelivery')
  );
CREATE POLICY rls_test_webhook_delivery_update
  ON public.rls_test_webhook_delivery_claim
  FOR UPDATE TO repute_app_runtime
  USING (
    worker_name = private.current_worker_name()
    AND private.worker_has_scope('AdminWebhookDelivery')
  )
  WITH CHECK (
    worker_name = private.current_worker_name()
    AND private.worker_has_scope('AdminWebhookDelivery')
  );
GRANT SELECT (id, worker_name, status, attempts),
      UPDATE (status, attempts)
  ON public.rls_test_webhook_delivery_claim TO repute_app_runtime;





-- Public QR scan context is constrained to one active QR and its business.
CREATE TABLE public.rls_test_public_qr (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  scan_count INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE public.rls_test_public_scan (
  id TEXT PRIMARY KEY,
  qr_id TEXT NOT NULL,
  business_id TEXT NOT NULL
);
ALTER TABLE public.rls_test_public_qr ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.rls_test_public_scan ENABLE ROW LEVEL SECURITY;
CREATE POLICY rls_test_public_qr_select
  ON public.rls_test_public_qr
  FOR SELECT TO repute_app_runtime
  USING (
    active
    AND private.current_public_scope() IN ('qr_scan', 'public_menu', 'public_order')
    AND id = private.current_public_qr_id()
    AND business_id = private.current_public_business_id()
  );
CREATE POLICY rls_test_public_qr_update
  ON public.rls_test_public_qr
  FOR UPDATE TO repute_app_runtime
  USING (
    active
    AND private.current_public_scope() = 'qr_scan'
    AND id = private.current_public_qr_id()
    AND business_id = private.current_public_business_id()
  )
  WITH CHECK (
    active
    AND private.current_public_scope() = 'qr_scan'
    AND id = private.current_public_qr_id()
    AND business_id = private.current_public_business_id()
  );
CREATE POLICY rls_test_public_scan_insert
  ON public.rls_test_public_scan
  FOR INSERT TO repute_app_runtime
  WITH CHECK (
    private.current_public_scope() = 'qr_scan'
    AND business_id = private.current_public_business_id()
    AND EXISTS (
      SELECT 1
        FROM public.rls_test_public_qr q
       WHERE q.id = qr_id
         AND q.business_id = public.rls_test_public_scan.business_id
         AND q.active = TRUE
    )
  );
GRANT SELECT, UPDATE ON public.rls_test_public_qr TO repute_app_runtime;
GRANT INSERT ON public.rls_test_public_scan TO repute_app_runtime;


-- Published-menu reads are bound to one active QR, business, and selected menu.
CREATE TABLE public.rls_test_public_menu (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL,
  is_published BOOLEAN NOT NULL DEFAULT FALSE
);
CREATE TABLE public.rls_test_public_menu_item (
  id TEXT PRIMARY KEY,
  menu_id TEXT NOT NULL,
  available BOOLEAN NOT NULL DEFAULT TRUE
);
ALTER TABLE public.rls_test_public_menu ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.rls_test_public_menu_item ENABLE ROW LEVEL SECURITY;
CREATE POLICY rls_test_public_menu_select
  ON public.rls_test_public_menu
  FOR SELECT TO repute_app_runtime
  USING (
    is_published = TRUE
    AND private.current_public_scope() IN ('public_menu', 'public_order')
    AND (
      (private.current_public_scope() = 'public_menu' AND id = private.current_public_menu_id())
      OR (private.current_public_scope() = 'public_order' AND id = ANY(private.current_public_menu_ids()))
    )
    AND business_id = private.current_public_business_id()
    AND EXISTS (
      SELECT 1 FROM public.rls_test_public_qr q
       WHERE q.id = private.current_public_qr_id()
         AND q.business_id = public.rls_test_public_menu.business_id
         AND q.active = TRUE
    )
  );
CREATE POLICY rls_test_public_menu_item_select
  ON public.rls_test_public_menu_item
  FOR SELECT TO repute_app_runtime
  USING (
    available = TRUE
    AND EXISTS (
      SELECT 1 FROM public.rls_test_public_menu m
       WHERE m.id = menu_id
    )
  );
GRANT SELECT ON public.rls_test_public_menu, public.rls_test_public_menu_item TO repute_app_runtime;

-- Public checkout can identify only the customer who supplied the verified phone hash.
CREATE TABLE public.rls_test_public_customer (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL,
  phone_hash TEXT NOT NULL,
  phone_hash_version TEXT NOT NULL DEFAULT 'v1',
  name TEXT,
  last_interaction_at TIMESTAMPTZ
);
ALTER TABLE public.rls_test_public_customer ENABLE ROW LEVEL SECURITY;
CREATE POLICY rls_test_public_customer_select
  ON public.rls_test_public_customer
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_public_scope() = 'public_order'
    AND business_id = private.current_public_business_id()
    AND phone_hash = private.current_public_customer_phone_hash()
    AND phone_hash_version = private.current_public_customer_phone_hash_version()
  );
CREATE POLICY rls_test_public_customer_insert
  ON public.rls_test_public_customer
  FOR INSERT TO repute_app_runtime
  WITH CHECK (
    private.current_public_scope() = 'public_order'
    AND business_id = private.current_public_business_id()
    AND phone_hash = private.current_public_customer_phone_hash()
    AND phone_hash_version = private.current_public_customer_phone_hash_version()
    AND EXISTS (
      SELECT 1 FROM public.rls_test_public_menu m
       WHERE m.id = ANY(private.current_public_menu_ids())
         AND m.business_id = public.rls_test_public_customer.business_id
    )
    AND EXISTS (
      SELECT 1 FROM public.rls_test_public_qr q
       WHERE q.id = private.current_public_qr_id()
         AND q.business_id = public.rls_test_public_customer.business_id
         AND q.active = TRUE
    )
  );
CREATE POLICY rls_test_public_customer_update
  ON public.rls_test_public_customer
  FOR UPDATE TO repute_app_runtime
  USING (
    private.current_public_scope() = 'public_order'
    AND business_id = private.current_public_business_id()
    AND phone_hash = private.current_public_customer_phone_hash()
    AND phone_hash_version = private.current_public_customer_phone_hash_version()
  )
  WITH CHECK (
    private.current_public_scope() = 'public_order'
    AND business_id = private.current_public_business_id()
    AND phone_hash = private.current_public_customer_phone_hash()
    AND phone_hash_version = private.current_public_customer_phone_hash_version()
  );
GRANT SELECT, INSERT ON public.rls_test_public_customer TO repute_app_runtime;
GRANT UPDATE (name, last_interaction_at) ON public.rls_test_public_customer TO repute_app_runtime;

CREATE TABLE public.rls_test_public_order (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL,
  menu_id TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  order_number TEXT NOT NULL
);
ALTER TABLE public.rls_test_public_order ENABLE ROW LEVEL SECURITY;
CREATE POLICY rls_test_public_order_select
  ON public.rls_test_public_order
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_public_scope() = 'public_order'
    AND id = private.current_public_order_id()
    AND business_id = private.current_public_business_id()
    AND menu_id = private.current_public_menu_id()
    AND EXISTS (
      SELECT 1 FROM public.rls_test_public_customer c
       WHERE c.id = public.rls_test_public_order.customer_id
         AND c.business_id = public.rls_test_public_order.business_id
         AND c.phone_hash = private.current_public_customer_phone_hash()
         AND c.phone_hash_version = private.current_public_customer_phone_hash_version()
    AND phone_hash_version = private.current_public_customer_phone_hash_version()
    )
    AND EXISTS (
      SELECT 1 FROM public.rls_test_public_menu m
       WHERE m.id = public.rls_test_public_order.menu_id
         AND m.business_id = public.rls_test_public_order.business_id
    )
    AND EXISTS (
      SELECT 1 FROM public.rls_test_public_qr q
       WHERE q.id = private.current_public_qr_id()
         AND q.business_id = public.rls_test_public_order.business_id
         AND q.active = TRUE
    )
  );
CREATE POLICY rls_test_public_order_insert
  ON public.rls_test_public_order
  FOR INSERT TO repute_app_runtime
  WITH CHECK (
    private.current_public_scope() = 'public_order'
    AND id = private.current_public_order_id()
    AND business_id = private.current_public_business_id()
    AND menu_id = private.current_public_menu_id()
    AND EXISTS (
      SELECT 1 FROM public.rls_test_public_customer c
       WHERE c.id = public.rls_test_public_order.customer_id
         AND c.business_id = public.rls_test_public_order.business_id
         AND c.phone_hash = private.current_public_customer_phone_hash()
         AND c.phone_hash_version = private.current_public_customer_phone_hash_version()
    AND phone_hash_version = private.current_public_customer_phone_hash_version()
    )
    AND EXISTS (
      SELECT 1 FROM public.rls_test_public_menu m
       WHERE m.id = public.rls_test_public_order.menu_id
         AND m.business_id = public.rls_test_public_order.business_id
    )
    AND EXISTS (
      SELECT 1 FROM public.rls_test_public_qr q
       WHERE q.id = private.current_public_qr_id()
         AND q.business_id = public.rls_test_public_order.business_id
         AND q.active = TRUE
    )
  );
GRANT SELECT, INSERT ON public.rls_test_public_order TO repute_app_runtime;

CREATE TABLE public.rls_test_public_order_item (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL,
  menu_item_id TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK (quantity > 0 AND quantity <= 50)
);
ALTER TABLE public.rls_test_public_order_item ENABLE ROW LEVEL SECURITY;
CREATE POLICY rls_test_public_order_item_select
  ON public.rls_test_public_order_item
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_public_scope() = 'public_order'
    AND order_id = private.current_public_order_id()
    AND EXISTS (
      SELECT 1 FROM public.rls_test_public_order o
       WHERE o.id = public.rls_test_public_order_item.order_id
    )
    AND EXISTS (
      SELECT 1 FROM public.rls_test_public_menu_item mi
       WHERE mi.id = public.rls_test_public_order_item.menu_item_id
         AND mi.menu_id = ANY(private.current_public_menu_ids())
         AND mi.available = TRUE
    )
  );
CREATE POLICY rls_test_public_order_item_insert
  ON public.rls_test_public_order_item
  FOR INSERT TO repute_app_runtime
  WITH CHECK (
    private.current_public_scope() = 'public_order'
    AND order_id = private.current_public_order_id()
    AND EXISTS (
      SELECT 1 FROM public.rls_test_public_order o
       WHERE o.id = public.rls_test_public_order_item.order_id
    )
    AND EXISTS (
      SELECT 1 FROM public.rls_test_public_menu_item mi
       WHERE mi.id = public.rls_test_public_order_item.menu_item_id
         AND mi.menu_id = ANY(private.current_public_menu_ids())
         AND mi.available = TRUE
    )
  );
GRANT SELECT, INSERT ON public.rls_test_public_order_item TO repute_app_runtime;

CREATE TABLE public.rls_test_public_interaction (
  id TEXT PRIMARY KEY,
  customer_id TEXT NOT NULL,
  interaction_type TEXT NOT NULL,
  metadata JSONB
);
ALTER TABLE public.rls_test_public_interaction ENABLE ROW LEVEL SECURITY;
CREATE POLICY rls_test_public_interaction_select
  ON public.rls_test_public_interaction
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_public_scope() = 'public_order'
    AND id = private.current_public_interaction_id()
    AND metadata->>'orderId' = private.current_public_order_id()
    AND EXISTS (
      SELECT 1 FROM public.rls_test_public_order o
       WHERE o.id = public.rls_test_public_interaction.metadata->>'orderId'
         AND o.customer_id = public.rls_test_public_interaction.customer_id
    )
    AND EXISTS (
      SELECT 1 FROM public.rls_test_public_customer c
       WHERE c.id = public.rls_test_public_interaction.customer_id
    )
  );
CREATE POLICY rls_test_public_interaction_insert
  ON public.rls_test_public_interaction
  FOR INSERT TO repute_app_runtime
  WITH CHECK (
    private.current_public_scope() = 'public_order'
    AND id = private.current_public_interaction_id()
    AND metadata->>'orderId' = private.current_public_order_id()
    AND EXISTS (
      SELECT 1 FROM public.rls_test_public_order o
       WHERE o.id = public.rls_test_public_interaction.metadata->>'orderId'
         AND o.customer_id = public.rls_test_public_interaction.customer_id
    )
    AND EXISTS (
      SELECT 1 FROM public.rls_test_public_customer c
       WHERE c.id = public.rls_test_public_interaction.customer_id
    )
  );
GRANT SELECT, INSERT ON public.rls_test_public_interaction TO repute_app_runtime;

-- AdminAccess and AdminInvitation use their production table/column names.
CREATE TABLE IF NOT EXISTS public."AdminAccess" (
  "id" TEXT PRIMARY KEY,
  "userId" TEXT NOT NULL UNIQUE REFERENCES public."User"("id") ON DELETE CASCADE,
  "role" TEXT NOT NULL CHECK ("role" IN ('ADMIN', 'SUPER_ADMIN')),
  "isActive" BOOLEAN NOT NULL DEFAULT TRUE,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
ALTER TABLE public."User" ADD COLUMN IF NOT EXISTS "email" TEXT;
ALTER TABLE public."User" ADD COLUMN IF NOT EXISTS "name" TEXT;
ALTER TABLE public."User" ADD COLUMN IF NOT EXISTS "role" TEXT;
ALTER TABLE public."User" ADD COLUMN IF NOT EXISTS "passwordHash" TEXT;
ALTER TABLE public."User" ADD COLUMN IF NOT EXISTS "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE public."AdminAccess" ENABLE ROW LEVEL SECURITY;
CREATE OR REPLACE FUNCTION private.current_admin_role()
RETURNS TEXT
LANGUAGE SQL
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
  SELECT a."role"
    FROM public."AdminAccess" a
   WHERE a."userId" = private.current_request_user_id()
     AND a."isActive" = TRUE
   LIMIT 1
$function$;
CREATE POLICY rls_admin_access_owner_read
  ON public."AdminAccess"
  FOR SELECT TO rls_context_owner
  USING ("userId" = private.current_request_user_id());
CREATE POLICY rls_admin_access_read
  ON public."AdminAccess"
  FOR SELECT TO repute_app_runtime
  USING (
    "userId" = private.current_request_user_id()
    OR private.current_admin_role() = 'SUPER_ADMIN'
  );
CREATE POLICY rls_admin_access_manage
  ON public."AdminAccess"
  FOR INSERT TO repute_app_runtime
  WITH CHECK (private.current_admin_role() = 'SUPER_ADMIN');
CREATE POLICY rls_admin_access_update
  ON public."AdminAccess"
  FOR UPDATE TO repute_app_runtime
  USING (private.current_admin_role() = 'SUPER_ADMIN')
  WITH CHECK (private.current_admin_role() = 'SUPER_ADMIN');
GRANT SELECT, INSERT, UPDATE ON public."AdminAccess" TO repute_app_runtime;
GRANT SELECT ON public."AdminAccess" TO rls_context_owner;
GRANT INSERT, UPDATE ON public."AdminAccess" TO rls_context_owner;
GRANT SELECT ("id","email","name") ON public."User" TO rls_context_owner;
GRANT SELECT ("adminAccessId","permission") ON public."AdminPermission" TO rls_context_owner;
GRANT DELETE ON public."AdminPermission" TO rls_context_owner;

ALTER FUNCTION private.current_admin_role() OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.current_admin_role() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.current_admin_role() TO repute_app_runtime;
GRANT EXECUTE ON FUNCTION private.current_request_user_id() TO rls_context_owner;

-- Admin request sessions may manage only their own push subscription.
CREATE POLICY admin_push_subscription_request_self_select
  ON public."AdminPushSubscription"
  FOR SELECT TO repute_app_runtime
  USING (
    "userId" = private.current_request_user_id()
    AND private.current_admin_role() IN ('ADMIN','SUPER_ADMIN')
  );
CREATE POLICY admin_push_subscription_request_self_insert
  ON public."AdminPushSubscription"
  FOR INSERT TO repute_app_runtime
  WITH CHECK (
    "userId" = private.current_request_user_id()
    AND private.current_admin_role() IN ('ADMIN','SUPER_ADMIN')
  );
CREATE POLICY admin_push_subscription_request_self_update
  ON public."AdminPushSubscription"
  FOR UPDATE TO repute_app_runtime
  USING (
    "userId" = private.current_request_user_id()
    AND private.current_admin_role() IN ('ADMIN','SUPER_ADMIN')
  )
  WITH CHECK (
    "userId" = private.current_request_user_id()
    AND private.current_admin_role() IN ('ADMIN','SUPER_ADMIN')
  );
CREATE POLICY admin_push_subscription_request_self_delete
  ON public."AdminPushSubscription"
  FOR DELETE TO repute_app_runtime
  USING (
    "userId" = private.current_request_user_id()
    AND private.current_admin_role() IN ('ADMIN','SUPER_ADMIN')
  );
GRANT SELECT ("userId","enabled","endpoint","p256dh","auth")
  ON public."AdminPushSubscription" TO repute_app_runtime;
GRANT INSERT ("id","userId","endpoint","p256dh","auth","expirationTime","userAgent","enabled","updatedAt")
  ON public."AdminPushSubscription" TO repute_app_runtime;
GRANT UPDATE ("userId","p256dh","auth","expirationTime","userAgent","enabled","updatedAt")
  ON public."AdminPushSubscription" TO repute_app_runtime;

-- The Admin status endpoint exposes only the latest status fields. Keep the
-- delivery payload and transport keys unavailable to request sessions.
CREATE POLICY admin_push_delivery_owner_self_status_select
  ON public."AdminPushDelivery"
  FOR SELECT TO rls_context_owner
  USING (
    "userId" = private.current_request_user_id()
    AND private.current_admin_role() IN ('ADMIN','SUPER_ADMIN')
  );
GRANT SELECT ("userId","status","createdAt","lastError")
  ON public."AdminPushDelivery" TO rls_context_owner;

CREATE OR REPLACE FUNCTION private.get_own_admin_push_delivery_status()
RETURNS TABLE ("status" TEXT, "createdAt" TIMESTAMP(3), "lastError" TEXT)
LANGUAGE SQL
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
  SELECT delivery."status", delivery."createdAt", delivery."lastError"
    FROM public."AdminPushDelivery" AS delivery
   WHERE delivery."userId" = private.current_request_user_id()
   ORDER BY delivery."createdAt" DESC
   LIMIT 1
$function$;
ALTER FUNCTION private.get_own_admin_push_delivery_status() OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.get_own_admin_push_delivery_status() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.get_own_admin_push_delivery_status() TO repute_app_runtime;


ALTER TABLE public."AdminAccess"
  ADD COLUMN IF NOT EXISTS "grantedByUserId" TEXT;

CREATE TABLE IF NOT EXISTS public."AdminPermission" (
  "id" TEXT PRIMARY KEY,
  "adminAccessId" TEXT NOT NULL REFERENCES public."AdminAccess"("id") ON DELETE CASCADE,
  "permission" TEXT NOT NULL,
  "grantedByUserId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE ("adminAccessId","permission")
);
ALTER TABLE public."AdminPermission" ENABLE ROW LEVEL SECURITY;
CREATE POLICY rls_admin_permission_read
  ON public."AdminPermission"
  FOR SELECT TO repute_app_runtime
  USING (
    EXISTS (
      SELECT 1
        FROM public."AdminAccess" AS access
       WHERE access."id" = public."AdminPermission"."adminAccessId"
         AND (
           (access."userId" = private.current_request_user_id() AND access."isActive" = TRUE)
           OR private.current_admin_role() = 'SUPER_ADMIN'
         )
    )
  );
CREATE POLICY rls_admin_permission_super_admin_insert
  ON public."AdminPermission"
  FOR INSERT TO repute_app_runtime
  WITH CHECK (private.current_admin_role() = 'SUPER_ADMIN');
CREATE POLICY rls_admin_permission_super_admin_update
  ON public."AdminPermission"
  FOR UPDATE TO repute_app_runtime
  USING (private.current_admin_role() = 'SUPER_ADMIN')
  WITH CHECK (private.current_admin_role() = 'SUPER_ADMIN');
CREATE POLICY rls_admin_permission_super_admin_delete
  ON public."AdminPermission"
  FOR DELETE TO repute_app_runtime
  USING (private.current_admin_role() = 'SUPER_ADMIN');
GRANT SELECT, INSERT, UPDATE, DELETE ON public."AdminPermission" TO repute_app_runtime;

CREATE POLICY rls_admin_permission_owner_read
  ON public."AdminPermission"
  FOR SELECT TO rls_context_owner
  USING (
    EXISTS (
      SELECT 1
        FROM public."AdminAccess" AS access
       WHERE access."id" = public."AdminPermission"."adminAccessId"
         AND access."userId" = private.current_request_user_id()
         AND access."isActive" = TRUE
    )
  );

CREATE OR REPLACE FUNCTION private.current_admin_has_permission(p_permission TEXT)
RETURNS BOOLEAN
LANGUAGE SQL
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
  SELECT EXISTS (
    SELECT 1
      FROM public."AdminAccess" AS access
     WHERE access."userId" = private.current_request_user_id()
       AND access."isActive" = TRUE
       AND (
         access."role" = 'SUPER_ADMIN'
         OR EXISTS (
           SELECT 1
             FROM public."AdminPermission" AS permission
            WHERE permission."adminAccessId" = access."id"
              AND permission."permission" = p_permission
         )
       )
  )
$function$;
ALTER FUNCTION private.current_admin_has_permission(TEXT) OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.current_admin_has_permission(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.current_admin_has_permission(TEXT) TO repute_app_runtime;

-- Tenant owner session access is granted only after the Admin permission
-- function exists, and only for owner accounts attached to a business.
CREATE POLICY admin_tenant_owner_session_select
  ON public."Session"
  FOR SELECT TO rls_context_owner
  USING (
    private.current_admin_has_permission('TENANTS_MANAGE')
    AND EXISTS (
      SELECT 1 FROM public."BusinessMember" AS member
       WHERE member."userId" = public."Session"."userId"
         AND member."role" = 'OWNER'
         AND member."businessId" = NULLIF(current_setting('app.admin_business_id', TRUE), '')
    )
  );
CREATE POLICY admin_tenant_owner_session_delete
  ON public."Session"
  FOR DELETE TO rls_context_owner
  USING (
    private.current_admin_has_permission('TENANTS_MANAGE')
    AND EXISTS (
      SELECT 1 FROM public."BusinessMember" AS member
       WHERE member."userId" = public."Session"."userId"
         AND member."role" = 'OWNER'
         AND member."businessId" = NULLIF(current_setting('app.admin_business_id', TRUE), '')
    )
  );


-- Request-side webhook dashboard reads are exposed through a narrow summary.
-- Secrets, delivery payloads and audit metadata are not selected or returned.
CREATE POLICY admin_webhook_endpoint_owner_summary_select
  ON public."AdminWebhookEndpoint"
  FOR SELECT TO rls_context_owner
  USING (
    private.current_admin_has_permission('WEBHOOKS_VIEW')
    OR private.current_admin_has_permission('WEBHOOKS_MANAGE')
  );
CREATE POLICY admin_webhook_delivery_owner_summary_select
  ON public."AdminWebhookDelivery"
  FOR SELECT TO rls_context_owner
  USING (
    private.current_admin_has_permission('WEBHOOKS_VIEW')
    OR private.current_admin_has_permission('WEBHOOKS_MANAGE')
  );
CREATE POLICY admin_webhook_audit_owner_summary_select
  ON public."AuditLog"
  FOR SELECT TO rls_context_owner
  USING (
    private.current_admin_has_permission('WEBHOOKS_VIEW')
    OR private.current_admin_has_permission('WEBHOOKS_MANAGE')
  );
CREATE POLICY admin_audit_owner_select
  ON public."AuditLog"
  FOR SELECT TO rls_context_owner
  USING (private.current_admin_has_permission('AUDIT_LOGS_VIEW'));
CREATE POLICY admin_webhook_endpoint_owner_manage_insert
  ON public."AdminWebhookEndpoint"
  FOR INSERT TO rls_context_owner
  WITH CHECK (private.current_admin_has_permission('WEBHOOKS_MANAGE'));
CREATE POLICY admin_webhook_endpoint_owner_manage_update
  ON public."AdminWebhookEndpoint"
  FOR UPDATE TO rls_context_owner
  USING (private.current_admin_has_permission('WEBHOOKS_MANAGE'))
  WITH CHECK (private.current_admin_has_permission('WEBHOOKS_MANAGE'));
CREATE POLICY admin_webhook_delivery_owner_test_insert
  ON public."AdminWebhookDelivery"
  FOR INSERT TO rls_context_owner
  WITH CHECK (
    private.current_admin_has_permission('WEBHOOKS_MANAGE')
    AND "eventType" = 'WEBHOOK_TEST'
    AND "attempts" = 1
    AND "auditId" = "payload"->>'id'
    AND "payload"->>'event' = 'WEBHOOK_TEST'
    AND EXISTS (
      SELECT 1 FROM public."AdminWebhookEndpoint" AS endpoint
       WHERE endpoint."id" = public."AdminWebhookDelivery"."endpointId"
    )
  );
GRANT SELECT ("id","url","secret","enabled","createdAt")
  ON public."AdminWebhookEndpoint" TO rls_context_owner;
GRANT INSERT ("id","url","secret","enabled","lastEventAt")
  ON public."AdminWebhookEndpoint" TO rls_context_owner;
GRANT UPDATE ("url","secret","enabled","updatedAt")
  ON public."AdminWebhookEndpoint" TO rls_context_owner;
GRANT SELECT ("endpointId","eventType","status","attempts","responseCode","error","createdAt","nextAttemptAt")
  ON public."AdminWebhookDelivery" TO rls_context_owner;
GRANT INSERT ("id","endpointId","auditId","eventType","payload","status","attempts","responseCode","error","deliveredAt")
  ON public."AdminWebhookDelivery" TO rls_context_owner;
GRANT SELECT ("id","action","entity","entityId","actorUserId","metadata","createdAt")
  ON public."AuditLog" TO rls_context_owner;

CREATE OR REPLACE FUNCTION private.get_admin_webhook_event_bus_summary()
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
DECLARE
  summary JSONB;
BEGIN
  IF NOT (
    private.current_admin_has_permission('WEBHOOKS_VIEW')
    OR private.current_admin_has_permission('WEBHOOKS_MANAGE')
  ) THEN
    RAISE EXCEPTION 'webhook view permission required' USING ERRCODE = '42501';
  END IF;

  SELECT jsonb_build_object(
    'eventCount24h', (
      SELECT COUNT(*)::INTEGER
        FROM public."AuditLog"
       WHERE "createdAt" >= CURRENT_TIMESTAMP - INTERVAL '24 hours'
    ),
    'webhookConfigured', COALESCE((
      SELECT endpoint."enabled"
        FROM public."AdminWebhookEndpoint" AS endpoint
       ORDER BY endpoint."createdAt" DESC
       LIMIT 1
    ), FALSE),
    'endpoint', (
      SELECT jsonb_build_object('url', endpoint."url", 'enabled', endpoint."enabled")
        FROM public."AdminWebhookEndpoint" AS endpoint
       ORDER BY endpoint."createdAt" DESC
       LIMIT 1
    ),
    'retryQueue', (
      SELECT COUNT(*)::INTEGER
        FROM public."AdminWebhookDelivery" AS delivery
        JOIN public."AdminWebhookEndpoint" AS endpoint
          ON endpoint."id" = delivery."endpointId"
       WHERE endpoint."enabled" = TRUE
         AND delivery."status" = 'FAILED'
         AND delivery."nextAttemptAt" <= CURRENT_TIMESTAMP
    ),
    'gateway', TRUE,
    'recentDeliveries', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'eventType', recent."eventType",
          'status', recent."status",
          'attempts', recent."attempts",
          'responseCode', recent."responseCode",
          'error', recent."error",
          'createdAt', recent."createdAt"
        ) ORDER BY recent."createdAt" DESC
      )
        FROM (
          SELECT "eventType","status","attempts","responseCode","error","createdAt"
            FROM public."AdminWebhookDelivery"
           ORDER BY "createdAt" DESC
           LIMIT 25
        ) AS recent
    ), '[]'::JSONB),
    'recentEvents', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'action', recent."action",
          'entity', recent."entity",
          'entityId', recent."entityId",
          'actor', CASE
            WHEN recent."actorUserId" IS NULL THEN 'System'
            ELSE COALESCE(NULLIF(actor."name", ''), actor."email", 'Unknown')
          END,
          'createdAt', recent."createdAt"
        ) ORDER BY recent."createdAt" DESC
      )
        FROM (
          SELECT "action","entity","entityId","actorUserId","createdAt"
            FROM public."AuditLog"
           ORDER BY "createdAt" DESC
           LIMIT 25
        ) AS recent
        LEFT JOIN public."User" AS actor ON actor."id" = recent."actorUserId"
    ), '[]'::JSONB)
  ) INTO summary;
  RETURN summary;
END;
$function$;
ALTER FUNCTION private.get_admin_webhook_event_bus_summary() OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.get_admin_webhook_event_bus_summary() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.get_admin_webhook_event_bus_summary() TO repute_app_runtime;

CREATE OR REPLACE FUNCTION private.configure_admin_webhook_endpoint(
  p_id TEXT,
  p_url TEXT,
  p_secret TEXT,
  p_generated_secret TEXT
)
RETURNS BOOLEAN
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
DECLARE
  existing_endpoint RECORD;
  selected_secret TEXT;
BEGIN
  IF NOT private.current_admin_has_permission('WEBHOOKS_MANAGE') THEN
    RAISE EXCEPTION 'webhook manage permission required' USING ERRCODE = '42501';
  END IF;
  IF p_url IS NULL OR left(lower(btrim(p_url)), 8) <> 'https://' THEN
    RAISE EXCEPTION 'valid HTTPS webhook URL required' USING ERRCODE = '22023';
  END IF;
  SELECT endpoint."id", endpoint."secret"
    INTO existing_endpoint
    FROM public."AdminWebhookEndpoint" AS endpoint
   ORDER BY endpoint."createdAt" DESC
   LIMIT 1
   FOR UPDATE;
  IF existing_endpoint."id" IS NULL THEN
    selected_secret := COALESCE(NULLIF(btrim(p_secret), ''), NULLIF(p_generated_secret, ''));
    IF selected_secret IS NULL OR p_id IS NULL OR length(p_id) = 0 THEN
      RAISE EXCEPTION 'webhook endpoint id and secret required' USING ERRCODE = '22023';
    END IF;
    INSERT INTO public."AdminWebhookEndpoint"
      ("id","url","secret","enabled","lastEventAt")
    VALUES (p_id, btrim(p_url), selected_secret, TRUE, CURRENT_TIMESTAMP);
  ELSE
    selected_secret := COALESCE(NULLIF(btrim(p_secret), ''), existing_endpoint."secret");
    UPDATE public."AdminWebhookEndpoint"
       SET "url" = btrim(p_url),
           "secret" = selected_secret,
           "enabled" = TRUE,
           "updatedAt" = CURRENT_TIMESTAMP
     WHERE "id" = existing_endpoint."id";
  END IF;
  RETURN TRUE;
END;
$function$;
ALTER FUNCTION private.configure_admin_webhook_endpoint(TEXT,TEXT,TEXT,TEXT) OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.configure_admin_webhook_endpoint(TEXT,TEXT,TEXT,TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.configure_admin_webhook_endpoint(TEXT,TEXT,TEXT,TEXT) TO repute_app_runtime;

CREATE OR REPLACE FUNCTION private.disable_admin_webhook_endpoint()
RETURNS INTEGER
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
DECLARE
  affected_count INTEGER;
BEGIN
  IF NOT private.current_admin_has_permission('WEBHOOKS_MANAGE') THEN
    RAISE EXCEPTION 'webhook manage permission required' USING ERRCODE = '42501';
  END IF;
  UPDATE public."AdminWebhookEndpoint"
     SET "enabled" = FALSE, "updatedAt" = CURRENT_TIMESTAMP
   WHERE "enabled" = TRUE;
  GET DIAGNOSTICS affected_count = ROW_COUNT;
  RETURN affected_count;
END;
$function$;
ALTER FUNCTION private.disable_admin_webhook_endpoint() OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.disable_admin_webhook_endpoint() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.disable_admin_webhook_endpoint() TO repute_app_runtime;

CREATE OR REPLACE FUNCTION private.get_admin_webhook_test_credentials()
RETURNS TABLE ("id" TEXT, "url" TEXT, "secret" TEXT)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
BEGIN
  IF NOT private.current_admin_has_permission('WEBHOOKS_MANAGE') THEN
    RAISE EXCEPTION 'webhook manage permission required' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT endpoint."id", endpoint."url", endpoint."secret"
      FROM public."AdminWebhookEndpoint" AS endpoint
     WHERE endpoint."enabled" = TRUE
     ORDER BY endpoint."createdAt" DESC
     LIMIT 1;
END;
$function$;
ALTER FUNCTION private.get_admin_webhook_test_credentials() OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.get_admin_webhook_test_credentials() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.get_admin_webhook_test_credentials() TO repute_app_runtime;

CREATE OR REPLACE FUNCTION private.record_admin_webhook_test_delivery(
  p_id TEXT,
  p_endpoint_id TEXT,
  p_audit_id TEXT,
  p_payload JSONB,
  p_status TEXT,
  p_response_code INTEGER,
  p_error TEXT,
  p_delivered_at TIMESTAMPTZ
)
RETURNS BOOLEAN
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
BEGIN
  IF NOT private.current_admin_has_permission('WEBHOOKS_MANAGE') THEN
    RAISE EXCEPTION 'webhook manage permission required' USING ERRCODE = '42501';
  END IF;
  IF p_id IS NULL OR length(p_id) = 0
     OR p_endpoint_id IS NULL OR length(p_endpoint_id) = 0
     OR p_audit_id IS NULL OR length(p_audit_id) = 0
     OR p_payload IS NULL
     OR p_payload->>'event' IS DISTINCT FROM 'WEBHOOK_TEST'
     OR p_payload->>'id' IS DISTINCT FROM p_audit_id
     OR p_status IS NULL OR p_status NOT IN ('DELIVERED','FAILED')
     OR NOT EXISTS (
       SELECT 1 FROM public."AdminWebhookEndpoint" AS endpoint
        WHERE endpoint."id" = p_endpoint_id
     ) THEN
    RAISE EXCEPTION 'invalid webhook test delivery' USING ERRCODE = '22023';
  END IF;
  INSERT INTO public."AdminWebhookDelivery"
    ("id","endpointId","auditId","eventType","payload","status","attempts","responseCode","error","deliveredAt")
  VALUES
    (p_id,p_endpoint_id,p_audit_id,'WEBHOOK_TEST',p_payload,p_status,1,p_response_code,p_error,p_delivered_at);
  RETURN TRUE;
END;
$function$;
ALTER FUNCTION private.record_admin_webhook_test_delivery(TEXT,TEXT,TEXT,JSONB,TEXT,INTEGER,TEXT,TIMESTAMPTZ) OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.record_admin_webhook_test_delivery(TEXT,TEXT,TEXT,JSONB,TEXT,INTEGER,TEXT,TIMESTAMPTZ) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.record_admin_webhook_test_delivery(TEXT,TEXT,TEXT,JSONB,TEXT,INTEGER,TEXT,TIMESTAMPTZ) TO repute_app_runtime;

CREATE OR REPLACE FUNCTION private.get_admin_audit_logs()
RETURNS TABLE (
  "id" TEXT,
  "actorUserId" TEXT,
  "action" TEXT,
  "entity" TEXT,
  "entityId" TEXT,
  "metadata" JSONB,
  "createdAt" TIMESTAMP(3),
  "actor" TEXT
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
BEGIN
  IF NOT private.current_admin_has_permission('AUDIT_LOGS_VIEW') THEN
    RAISE EXCEPTION 'audit log view permission required' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT log."id", log."actorUserId", log."action", log."entity", log."entityId",
           log."metadata", log."createdAt",
           CASE
             WHEN log."actorUserId" IS NULL THEN 'System'
             ELSE COALESCE(NULLIF(actor."name", ''), actor."email", 'Unknown')
           END
      FROM public."AuditLog" AS log
      LEFT JOIN public."User" AS actor ON actor."id" = log."actorUserId"
     ORDER BY log."createdAt" DESC
     LIMIT 100;
END;
$function$;
ALTER FUNCTION private.get_admin_audit_logs() OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.get_admin_audit_logs() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.get_admin_audit_logs() TO repute_app_runtime;

-- Platform tenant overview is exposed through a permission-checked helper.
CREATE POLICY admin_business_overview_owner_select
  ON public."Business"
  FOR SELECT TO rls_context_owner
  USING (
    private.current_admin_has_permission('TENANTS_VIEW')
    OR private.current_admin_has_permission('TENANTS_MANAGE')
  );
CREATE POLICY admin_business_announcement_owner_select
  ON public."Business"
  FOR SELECT TO rls_context_owner
  USING (
    private.current_admin_has_permission('ANNOUNCEMENTS_VIEW')
    OR private.current_admin_has_permission('ANNOUNCEMENTS_MANAGE')
  );
CREATE POLICY admin_announcement_owner_select
  ON public."AdminAnnouncement"
  FOR SELECT TO rls_context_owner
  USING (
    private.current_admin_has_permission('ANNOUNCEMENTS_VIEW')
    OR private.current_admin_has_permission('ANNOUNCEMENTS_MANAGE')
  );
GRANT SELECT ("id","title","message","audience","businessIds","status","publishAt","expiresAt","publishedAt","createdByUserId","createdAt","updatedAt")
  ON public."AdminAnnouncement" TO rls_context_owner;
CREATE POLICY admin_business_member_overview_owner_select
  ON public."BusinessMember"
  FOR SELECT TO rls_context_owner
  USING (
    private.current_admin_has_permission('TENANTS_VIEW')
    OR private.current_admin_has_permission('TENANTS_MANAGE')
  );
CREATE POLICY admin_subscription_overview_owner_select
  ON public."Subscription"
  FOR SELECT TO rls_context_owner
  USING (
    private.current_admin_has_permission('TENANTS_VIEW')
    OR private.current_admin_has_permission('TENANTS_MANAGE')
  );
CREATE POLICY admin_plan_request_overview_owner_select
  ON public."PlanRequest"
  FOR SELECT TO rls_context_owner
  USING (
    private.current_admin_has_permission('TENANTS_VIEW')
    OR private.current_admin_has_permission('TENANTS_MANAGE')
  );
CREATE POLICY admin_plan_request_billing_owner_select
  ON public."PlanRequest"
  FOR SELECT TO rls_context_owner
  USING (
    private.current_admin_has_permission('BILLING_TIERS_VIEW')
    OR private.current_admin_has_permission('BILLING_TIERS_MANAGE')
  );
GRANT SELECT ("id","name","type","slug","isOpen","createdAt","adminFeatureFlags")
  ON public."Business" TO rls_context_owner;
GRANT SELECT ("id","businessId","userId","role")
  ON public."BusinessMember" TO rls_context_owner;
GRANT SELECT ("businessId","plan","status","billingInterval","monthlyPrice","currentPeriodEnd")
  ON public."Subscription" TO rls_context_owner;
GRANT SELECT ("status") ON public."PlanRequest" TO rls_context_owner;

CREATE OR REPLACE FUNCTION private.get_admin_businesses_overview()
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
DECLARE
  summary JSONB;
BEGIN
  IF NOT (
    private.current_admin_has_permission('TENANTS_VIEW')
    OR private.current_admin_has_permission('TENANTS_MANAGE')
  ) THEN
    RAISE EXCEPTION 'tenant view permission required' USING ERRCODE = '42501';
  END IF;

  SELECT jsonb_build_object(
    'businesses', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'id', business."id",
          'name', business."name",
          'type', business."type",
          'slug', business."slug",
          'isOpen', business."isOpen",
          'createdAt', business."createdAt",
          'memberCount', (
            SELECT COUNT(*)::INTEGER
              FROM public."BusinessMember" AS member
             WHERE member."businessId" = business."id"
          ),
          'ownerName', (
            SELECT owner."name"
              FROM public."BusinessMember" AS member
              JOIN public."User" AS owner ON owner."id" = member."userId"
             WHERE member."businessId" = business."id"
               AND member."role" = 'OWNER'
             ORDER BY member."id"
             LIMIT 1
          ),
          'ownerEmail', (
            SELECT owner."email"
              FROM public."BusinessMember" AS member
              JOIN public."User" AS owner ON owner."id" = member."userId"
             WHERE member."businessId" = business."id"
               AND member."role" = 'OWNER'
             ORDER BY member."id"
             LIMIT 1
          ),
          'featureFlags', COALESCE(business."adminFeatureFlags", '{}'::JSONB),
          'subscription', (
            SELECT jsonb_build_object(
              'plan', subscription."plan",
              'status', subscription."status",
              'billingInterval', subscription."billingInterval",
              'monthlyPrice', subscription."monthlyPrice",
              'currentPeriodEnd', subscription."currentPeriodEnd"
            )
              FROM public."Subscription" AS subscription
             WHERE subscription."businessId" = business."id"
          )
        ) ORDER BY business."createdAt" DESC
      )
        FROM public."Business" AS business
    ), '[]'::JSONB),
    'pendingPlanRequests', (
      SELECT COUNT(*)::INTEGER
        FROM public."PlanRequest"
       WHERE "status" = 'PENDING'
    ),
    'adminRole', private.current_admin_role()
  ) INTO summary;
  RETURN summary;
END;
$function$;
ALTER FUNCTION private.get_admin_businesses_overview() OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.get_admin_businesses_overview() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.get_admin_businesses_overview() TO repute_app_runtime;

-- Plan catalogue is platform-visible but returned to Admin routes only after
-- the explicit billing-tier permission check in this helper.
CREATE TABLE IF NOT EXISTS public."PlanCatalog" (
  "id" TEXT PRIMARY KEY,
  "code" TEXT NOT NULL UNIQUE,
  "name" TEXT NOT NULL,
  "price" NUMERIC(10,2) NOT NULL,
  "billingInterval" TEXT NOT NULL DEFAULT 'MONTH',
  "description" TEXT,
  "features" JSONB,
  "providerPlanId" TEXT,
  "active" BOOLEAN NOT NULL DEFAULT TRUE,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
GRANT SELECT ("id","code","name","price","billingInterval","description","features","providerPlanId","active","updatedAt","createdAt")
  ON public."PlanCatalog" TO rls_context_owner;
CREATE OR REPLACE FUNCTION private.get_admin_plan_catalog()
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
DECLARE
  catalog JSONB;
BEGIN
  IF NOT (
    private.current_admin_has_permission('BILLING_TIERS_VIEW')
    OR private.current_admin_has_permission('BILLING_TIERS_MANAGE')
  ) THEN
    RAISE EXCEPTION 'billing tier view permission required' USING ERRCODE = '42501';
  END IF;
  SELECT jsonb_build_object(
    'plans', COALESCE(
      jsonb_agg(to_jsonb(plan) ORDER BY plan."price" ASC),
      '[]'::JSONB
    ),
    'pending', (
      SELECT COUNT(*)::INTEGER
        FROM public."PlanRequest"
       WHERE "status" = 'PENDING'
    )
  )
    INTO catalog
    FROM public."PlanCatalog" AS plan;
  RETURN catalog;
END;
$function$;
ALTER FUNCTION private.get_admin_plan_catalog() OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.get_admin_plan_catalog() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.get_admin_plan_catalog() TO repute_app_runtime;

CREATE OR REPLACE FUNCTION private.get_admin_announcements_overview()
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
DECLARE
  summary JSONB;
BEGIN
  IF NOT (
    private.current_admin_has_permission('ANNOUNCEMENTS_VIEW')
    OR private.current_admin_has_permission('ANNOUNCEMENTS_MANAGE')
  ) THEN
    RAISE EXCEPTION 'announcement view permission required' USING ERRCODE = '42501';
  END IF;
  SELECT jsonb_build_object(
    'announcements', COALESCE((
      SELECT jsonb_agg(to_jsonb(recent) ORDER BY recent."createdAt" DESC)
        FROM (
          SELECT * FROM public."AdminAnnouncement"
           ORDER BY "createdAt" DESC
           LIMIT 100
        ) AS recent
    ), '[]'::JSONB),
    'businesses', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object('id', business."id", 'name', business."name", 'type', business."type")
        ORDER BY business."name" ASC
      )
        FROM public."Business" AS business
    ), '[]'::JSONB)
  ) INTO summary;
  RETURN summary;
END;
$function$;
ALTER FUNCTION private.get_admin_announcements_overview() OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.get_admin_announcements_overview() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.get_admin_announcements_overview() TO repute_app_runtime;

-- Platform settings are readable only by an active Super Admin. Writes
-- are performed through a narrow SECURITY DEFINER helper, not table grants.
ALTER TABLE public."AdminPlatformSetting" ENABLE ROW LEVEL SECURITY;
CREATE POLICY admin_platform_setting_super_admin_select
  ON public."AdminPlatformSetting"
  FOR SELECT TO repute_app_runtime
  USING (private.current_admin_has_permission('PLATFORM_SETTINGS_MANAGE'));
CREATE POLICY admin_platform_setting_owner_manage
  ON public."AdminPlatformSetting"
  FOR ALL TO rls_context_owner
  USING (private.current_admin_has_permission('PLATFORM_SETTINGS_MANAGE'))
  WITH CHECK (private.current_admin_has_permission('PLATFORM_SETTINGS_MANAGE'));
GRANT SELECT ("key","value","updatedAt")
  ON public."AdminPlatformSetting" TO repute_app_runtime;
GRANT SELECT, INSERT, UPDATE ON public."AdminPlatformSetting" TO rls_context_owner;

CREATE OR REPLACE FUNCTION private.set_admin_platform_setting(p_key TEXT, p_value TEXT)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
DECLARE
  actor_user_id TEXT := private.current_request_user_id();
BEGIN
  IF NOT private.current_admin_has_permission('PLATFORM_SETTINGS_MANAGE') THEN
    RAISE EXCEPTION 'platform settings permission required' USING ERRCODE = '42501';
  END IF;
  IF p_key = 'platformName' AND (char_length(p_value) < 1 OR char_length(p_value) > 80) THEN
    RAISE EXCEPTION 'invalid platform name' USING ERRCODE = '22023';
  ELSIF p_key = 'platformTagline' AND char_length(p_value) > 160 THEN
    RAISE EXCEPTION 'invalid platform tagline' USING ERRCODE = '22023';
  ELSIF p_key NOT IN ('platformName','platformTagline') THEN
    RAISE EXCEPTION 'unsupported platform setting' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public."AdminPlatformSetting" ("key","value","updatedByUserId","updatedAt")
  VALUES (p_key,p_value,actor_user_id,CURRENT_TIMESTAMP)
  ON CONFLICT ("key") DO UPDATE
    SET "value"=EXCLUDED."value",
        "updatedByUserId"=EXCLUDED."updatedByUserId",
        "updatedAt"=CURRENT_TIMESTAMP;
  RETURN TRUE;
END;
$function$;
ALTER FUNCTION private.set_admin_platform_setting(TEXT,TEXT) OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.set_admin_platform_setting(TEXT,TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.set_admin_platform_setting(TEXT,TEXT) TO repute_app_runtime;

CREATE OR REPLACE FUNCTION private.get_admin_platform_settings()
RETURNS TABLE ("key" TEXT, "value" TEXT, "updatedAt" TIMESTAMP(3))
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
BEGIN
  IF NOT private.current_admin_has_permission('PLATFORM_SETTINGS_MANAGE') THEN
    RAISE EXCEPTION 'platform settings permission required' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT setting."key", setting."value", setting."updatedAt"
      FROM public."AdminPlatformSetting" AS setting
     WHERE setting."key" IN ('platformName','platformTagline')
     ORDER BY setting."key";
END;
$function$;
ALTER FUNCTION private.get_admin_platform_settings() OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.get_admin_platform_settings() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.get_admin_platform_settings() TO repute_app_runtime;

CREATE POLICY admin_platform_setting_audit_insert
  ON public."AuditLog"
  FOR INSERT TO repute_app_runtime
  WITH CHECK (
    "actorUserId" = private.current_request_user_id()
    AND "action" = 'PLATFORM_SETTINGS_UPDATED'
    AND "entity" = 'AdminPlatformSetting'
    AND "entityId" = 'platform'
    AND private.current_admin_has_permission('PLATFORM_SETTINGS_MANAGE')
  );
GRANT INSERT ("id","actorUserId","action","entity","entityId","metadata")
  ON public."AuditLog" TO repute_app_runtime;

-- The restricted helper owner may resolve active Admin assignees and the
-- historical actors referenced by alert actions. It is NOLOGIN and returns
-- only id/name/email through the guarded helper below.
CREATE POLICY rls_admin_access_owner_active_roster
  ON public."AdminAccess"
  FOR SELECT TO rls_context_owner
  USING ("isActive" = TRUE);
GRANT SELECT ("userId","isActive") ON public."AdminAccess" TO rls_context_owner;

ALTER TABLE public."AdminAlertAction" ENABLE ROW LEVEL SECURITY;
CREATE POLICY admin_alert_action_request_select
  ON public."AdminAlertAction"
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_admin_has_permission('TENANTS_VIEW')
    OR private.current_admin_has_permission('NOTIFICATIONS_VIEW')
  );
CREATE POLICY admin_alert_action_owner_read
  ON public."AdminAlertAction"
  FOR SELECT TO rls_context_owner
  USING (
    private.current_admin_has_permission('TENANTS_VIEW')
    OR private.current_admin_has_permission('NOTIFICATIONS_VIEW')
  );
CREATE POLICY admin_alert_action_owner_manage
  ON public."AdminAlertAction"
  FOR ALL TO rls_context_owner
  USING (private.current_admin_has_permission('NOTIFICATIONS_MANAGE'))
  WITH CHECK (private.current_admin_has_permission('NOTIFICATIONS_MANAGE'));
GRANT SELECT ("alertKey","status","assignedToUserId","notes","updatedByUserId","updatedAt")
  ON public."AdminAlertAction" TO repute_app_runtime;
GRANT SELECT, INSERT, UPDATE ON public."AdminAlertAction" TO rls_context_owner;


CREATE OR REPLACE FUNCTION private.upsert_admin_alert_action(
  p_alert_key TEXT,
  p_status TEXT,
  p_assigned_to_user_id TEXT,
  p_notes TEXT
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
DECLARE
  actor_user_id TEXT := private.current_request_user_id();
BEGIN
  IF NOT private.current_admin_has_permission('NOTIFICATIONS_MANAGE') THEN
    RAISE EXCEPTION 'notification management permission required' USING ERRCODE = '42501';
  END IF;
  IF p_alert_key IS NULL OR char_length(p_alert_key) < 1 OR char_length(p_alert_key) > 500 THEN
    RAISE EXCEPTION 'invalid alert key' USING ERRCODE = '22023';
  END IF;
  IF p_status IS NULL OR p_status NOT IN ('OPEN','ACKNOWLEDGED','RESOLVED') THEN
    RAISE EXCEPTION 'invalid alert status' USING ERRCODE = '22023';
  END IF;
  IF char_length(COALESCE(p_notes,'')) > 1000 THEN
    RAISE EXCEPTION 'alert notes are too long' USING ERRCODE = '22023';
  END IF;
  IF p_assigned_to_user_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public."AdminAccess" AS access
     WHERE access."userId" = p_assigned_to_user_id
       AND access."isActive" = TRUE
  ) THEN
    RETURN FALSE;
  END IF;

  INSERT INTO public."AdminAlertAction" (
    "alertKey","status","assignedToUserId","notes","updatedByUserId","updatedAt"
  )
  VALUES (
    p_alert_key,p_status,p_assigned_to_user_id,COALESCE(p_notes,''),actor_user_id,CURRENT_TIMESTAMP
  )
  ON CONFLICT ("alertKey") DO UPDATE
    SET "status"=EXCLUDED."status",
        "assignedToUserId"=EXCLUDED."assignedToUserId",
        "notes"=EXCLUDED."notes",
        "updatedByUserId"=EXCLUDED."updatedByUserId",
        "updatedAt"=CURRENT_TIMESTAMP;
  RETURN TRUE;
END;
$function$;
ALTER FUNCTION private.upsert_admin_alert_action(TEXT,TEXT,TEXT,TEXT) OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.upsert_admin_alert_action(TEXT,TEXT,TEXT,TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.upsert_admin_alert_action(TEXT,TEXT,TEXT,TEXT) TO repute_app_runtime;

CREATE OR REPLACE FUNCTION private.get_admin_alert_user_names()
RETURNS TABLE ("id" TEXT, "name" TEXT, "email" TEXT, "isActiveAdmin" BOOLEAN)
LANGUAGE SQL
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
  SELECT DISTINCT user_row."id",
         user_row."name",
         user_row."email",
         EXISTS (
           SELECT 1 FROM public."AdminAccess" AS access
            WHERE access."userId" = user_row."id" AND access."isActive" = TRUE
         ) AS "isActiveAdmin"
    FROM public."User" AS user_row
   WHERE private.current_admin_has_permission('NOTIFICATIONS_VIEW')
     AND (
       EXISTS (
         SELECT 1 FROM public."AdminAccess" AS access
          WHERE access."userId" = user_row."id" AND access."isActive" = TRUE
       )
       OR EXISTS (
         SELECT 1 FROM public."AdminAlertAction" AS action
          WHERE action."updatedByUserId" = user_row."id"
       )
     )
   ORDER BY "name" ASC, user_row."email" ASC
$function$;
ALTER FUNCTION private.get_admin_alert_user_names() OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.get_admin_alert_user_names() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.get_admin_alert_user_names() TO repute_app_runtime;

CREATE OR REPLACE FUNCTION private.get_admin_alert_actions()
RETURNS TABLE (
  "alertKey" TEXT,
  "status" TEXT,
  "assignedToUserId" TEXT,
  "notes" TEXT,
  "updatedByUserId" TEXT,
  "updatedAt" TIMESTAMP(3),
  "updatedBy" TEXT
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
BEGIN
  IF NOT private.current_admin_has_permission('NOTIFICATIONS_VIEW') THEN
    RAISE EXCEPTION 'notification view permission required' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT action."alertKey", action."status", action."assignedToUserId",
           action."notes", action."updatedByUserId", action."updatedAt",
           COALESCE(NULLIF(actor."name", ''), actor."email", '')
      FROM public."AdminAlertAction" AS action
      LEFT JOIN public."User" AS actor ON actor."id" = action."updatedByUserId"
     ORDER BY action."updatedAt" DESC, action."alertKey" ASC;
END;
$function$;
ALTER FUNCTION private.get_admin_alert_actions() OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.get_admin_alert_actions() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.get_admin_alert_actions() TO repute_app_runtime;

CREATE POLICY admin_alert_action_audit_insert
  ON public."AuditLog"
  FOR INSERT TO repute_app_runtime
  WITH CHECK (
    "actorUserId" = private.current_request_user_id()
    AND "action" = 'ADMIN_ALERT_HANDLING_UPDATED'
    AND "entity" = 'AdminAlertAction'
    AND private.current_admin_has_permission('NOTIFICATIONS_MANAGE')
  );





-- Admin invitation acceptance uses a token-hash-only bootstrap surface.
CREATE TABLE IF NOT EXISTS public."AdminInvitation" (
  "id" TEXT PRIMARY KEY,
  "email" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "tokenHash" TEXT NOT NULL UNIQUE,
  "status" TEXT NOT NULL DEFAULT 'PENDING' CHECK ("status" IN ('PENDING','ACCEPTED','EXPIRED','REVOKED')),
  "invitedByUserId" TEXT NOT NULL,
  "acceptedUserId" TEXT,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "acceptedAt" TIMESTAMP(3),
  "revokedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
ALTER TABLE public."AdminInvitation" ENABLE ROW LEVEL SECURITY;
CREATE POLICY rls_admin_invitation_bootstrap_owner
  ON public."AdminInvitation"
  FOR ALL TO rls_context_owner
  USING (
    current_user = 'rls_context_owner'
    AND "tokenHash" = current_setting('app.admin_invitation_token_hash', TRUE)
  )
  WITH CHECK (
    current_user = 'rls_context_owner'
    AND "tokenHash" = current_setting('app.admin_invitation_token_hash', TRUE)
  );
CREATE POLICY rls_admin_invitation_super_admin
  ON public."AdminInvitation"
  FOR ALL TO repute_app_runtime
  USING (private.current_admin_role() = 'SUPER_ADMIN')
  WITH CHECK (private.current_admin_role() = 'SUPER_ADMIN');
GRANT SELECT ("id", "email", "name", "status", "invitedByUserId", "acceptedUserId", "expiresAt", "acceptedAt", "revokedAt", "createdAt", "updatedAt")
  ON public."AdminInvitation" TO repute_app_runtime;
GRANT INSERT ON public."AdminInvitation" TO repute_app_runtime;
GRANT UPDATE ("status", "acceptedUserId", "acceptedAt", "revokedAt", "updatedAt")
  ON public."AdminInvitation" TO repute_app_runtime;
GRANT SELECT, UPDATE ON public."AdminInvitation" TO rls_context_owner;
CREATE POLICY session_invitation_bootstrap_insert
  ON public."Session"
  FOR INSERT TO rls_context_owner
  WITH CHECK (
    current_user = 'rls_context_owner'
    AND "tokenHash" = current_setting('app.session_bootstrap_token_hash', TRUE)
    AND EXISTS (
      SELECT 1 FROM public."AdminInvitation" AS invitation
       WHERE invitation."tokenHash" = current_setting('app.admin_invitation_token_hash', TRUE)
         AND invitation."status" = 'ACCEPTED'
         AND invitation."acceptedUserId" = public."Session"."userId"
    )
  );
GRANT INSERT ON public."Session" TO rls_context_owner;

-- Token-scoped invitation helpers may create only a pending Admin row and clear its old grants.
CREATE POLICY rls_admin_access_invitation_bootstrap_read
  ON public."AdminAccess"
  FOR SELECT TO rls_context_owner
  USING (
    current_user = 'rls_context_owner'
    AND EXISTS (
      SELECT 1 FROM public."AdminInvitation" AS invitation
       WHERE invitation."tokenHash" = current_setting('app.admin_invitation_token_hash', TRUE)
         AND invitation."status" = 'ACCEPTED'
         AND invitation."acceptedUserId" = public."AdminAccess"."userId"
    )
  );
CREATE POLICY rls_admin_access_invitation_bootstrap_insert
  ON public."AdminAccess"
  FOR INSERT TO rls_context_owner
  WITH CHECK (
    current_user = 'rls_context_owner'
    AND "role" = 'ADMIN'
    AND "isActive" = FALSE
    AND EXISTS (
      SELECT 1 FROM public."AdminInvitation" AS invitation
       WHERE invitation."tokenHash" = current_setting('app.admin_invitation_token_hash', TRUE)
         AND invitation."status" = 'ACCEPTED'
         AND invitation."acceptedUserId" = public."AdminAccess"."userId"
         AND invitation."invitedByUserId" = public."AdminAccess"."grantedByUserId"
    )
  );
CREATE POLICY rls_admin_access_invitation_bootstrap_update
  ON public."AdminAccess"
  FOR UPDATE TO rls_context_owner
  USING (
    current_user = 'rls_context_owner'
    AND "role" = 'ADMIN'
    AND "isActive" = FALSE
    AND EXISTS (
      SELECT 1 FROM public."AdminInvitation" AS invitation
       WHERE invitation."tokenHash" = current_setting('app.admin_invitation_token_hash', TRUE)
         AND invitation."status" = 'ACCEPTED'
         AND invitation."acceptedUserId" = public."AdminAccess"."userId"
         AND invitation."invitedByUserId" = public."AdminAccess"."grantedByUserId"
    )
  )
  WITH CHECK (
    current_user = 'rls_context_owner'
    AND "role" = 'ADMIN'
    AND "isActive" = FALSE
    AND EXISTS (
      SELECT 1 FROM public."AdminInvitation" AS invitation
       WHERE invitation."tokenHash" = current_setting('app.admin_invitation_token_hash', TRUE)
         AND invitation."status" = 'ACCEPTED'
         AND invitation."acceptedUserId" = public."AdminAccess"."userId"
         AND invitation."invitedByUserId" = public."AdminAccess"."grantedByUserId"
    )
  );
-- The invitation helper exposes only the permission rows for the exact
-- pending AdminAccess row it has resolved from the verified invitation token.
CREATE OR REPLACE FUNCTION private.current_invitation_cleanup_access_id()
RETURNS TEXT
LANGUAGE SQL
VOLATILE
SET search_path = pg_catalog
AS $function$
  SELECT NULLIF(current_setting('app.admin_invitation_access_id', TRUE), '')
$function$;
REVOKE ALL ON FUNCTION private.current_invitation_cleanup_access_id() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.current_invitation_cleanup_access_id() TO rls_context_owner;

CREATE POLICY rls_admin_permission_invitation_bootstrap_read
  ON public."AdminPermission"
  FOR SELECT TO rls_context_owner
  USING ("adminAccessId" = private.current_invitation_cleanup_access_id());
CREATE POLICY rls_admin_permission_invitation_bootstrap_delete
  ON public."AdminPermission"
  FOR DELETE TO rls_context_owner
  USING ("adminAccessId" = private.current_invitation_cleanup_access_id());
CREATE POLICY rls_audit_invitation_bootstrap_insert
  ON public."AuditLog"
  FOR INSERT TO rls_context_owner
  WITH CHECK (
    current_user = 'rls_context_owner'
    AND "action" = 'ADMIN_INVITATION_ACCEPTED_PENDING_APPROVAL'
    AND "entity" = 'AdminInvitation'
    AND EXISTS (
      SELECT 1 FROM public."AdminInvitation" AS invitation
       WHERE invitation."tokenHash" = current_setting('app.admin_invitation_token_hash', TRUE)
         AND invitation."status" = 'ACCEPTED'
         AND invitation."acceptedUserId" = public."AuditLog"."actorUserId"
         AND invitation."id" = public."AuditLog"."entityId"
    )
  );
CREATE POLICY admin_tenant_owner_password_audit_insert
  ON public."AuditLog"
  FOR INSERT TO rls_context_owner
  WITH CHECK (
    private.current_admin_has_permission('TENANTS_MANAGE')
    AND "actorUserId" = private.current_request_user_id()
    AND "action" = 'ADMIN_OWNER_PASSWORD_CHANGED'
    AND "entity" = 'Business'
  );
GRANT INSERT ("id","actorUserId","action","entity","entityId","metadata","createdAt")
  ON public."AuditLog" TO rls_context_owner;


CREATE OR REPLACE FUNCTION private.lookup_admin_invitation(p_token_hash TEXT)
RETURNS TABLE (
  "id" TEXT,
  "email" TEXT,
  "name" TEXT,
  "invitedByUserId" TEXT
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
BEGIN
  PERFORM set_config('app.admin_invitation_token_hash', p_token_hash, TRUE);
  RETURN QUERY
    SELECT i."id", i."email", i."name", i."invitedByUserId"
      FROM public."AdminInvitation" i
     WHERE i."tokenHash" = p_token_hash
       AND i."status" = 'PENDING'
       AND i."expiresAt" > CURRENT_TIMESTAMP
     LIMIT 1;
END;
$function$;

CREATE OR REPLACE FUNCTION private.accept_admin_invitation(
  p_token_hash TEXT,
  p_user_id TEXT,
  p_access_id TEXT,
  p_audit_id TEXT
)
RETURNS TABLE ("id" TEXT, "invitedByUserId" TEXT, "adminAccessId" TEXT, "permissionCleanupCount" INTEGER)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
DECLARE
  invitation_row RECORD;
  access_id TEXT;
  affected_count INTEGER;
  deleted_count INTEGER;
BEGIN
  PERFORM set_config('app.admin_invitation_token_hash', p_token_hash, TRUE);
  SELECT i."id", i."email", i."invitedByUserId"
    INTO invitation_row
    FROM public."AdminInvitation" AS i
   WHERE i."tokenHash" = p_token_hash
     AND i."status" = 'PENDING'
     AND i."expiresAt" > CURRENT_TIMESTAMP
   FOR UPDATE;
  IF NOT FOUND OR p_user_id IS NULL OR length(p_user_id) = 0 OR p_access_id IS NULL OR length(p_access_id) = 0 OR p_audit_id IS NULL OR length(p_audit_id) = 0 THEN
    RETURN;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public."User" AS account
     WHERE account."id" = p_user_id
       AND lower(account."email") = lower(invitation_row."email")
  ) THEN
    RETURN;
  END IF;

  UPDATE public."AdminInvitation" AS i
     SET "status" = 'ACCEPTED',
         "acceptedUserId" = p_user_id,
         "acceptedAt" = CURRENT_TIMESTAMP,
         "updatedAt" = CURRENT_TIMESTAMP
   WHERE i."id" = invitation_row."id"
     AND i."tokenHash" = p_token_hash
     AND i."status" = 'PENDING'
     AND i."expiresAt" > CURRENT_TIMESTAMP;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  INSERT INTO public."AdminAccess" AS target ("id","userId","role","isActive","grantedByUserId")
  VALUES (p_access_id,p_user_id,'ADMIN',FALSE,invitation_row."invitedByUserId")
  ON CONFLICT ("userId") DO UPDATE
    SET "role" = 'ADMIN',
        "isActive" = FALSE,
        "grantedByUserId" = EXCLUDED."grantedByUserId",
        "updatedAt" = CURRENT_TIMESTAMP
    WHERE target."role" = 'ADMIN';
  GET DIAGNOSTICS affected_count = ROW_COUNT;
  IF affected_count <> 1 THEN
    RAISE EXCEPTION 'Pending Admin access could not be created.';
  END IF;
  SELECT access."id"
    INTO access_id
    FROM public."AdminAccess" AS access
   WHERE access."userId" = p_user_id
     AND access."role" = 'ADMIN'
     AND access."isActive" = FALSE
     AND access."grantedByUserId" = invitation_row."invitedByUserId"
   LIMIT 1;
  IF access_id IS NULL THEN
    RAISE EXCEPTION 'Pending Admin access could not be read back.';
  END IF;
  PERFORM set_config('app.admin_invitation_access_id', access_id, TRUE);
  IF current_setting('app.admin_invitation_access_id', TRUE) IS DISTINCT FROM access_id THEN
    RAISE EXCEPTION 'Invitation permission cleanup context could not be established.';
  END IF;
  DELETE FROM public."AdminPermission" AS permission
   WHERE permission."adminAccessId" = access_id;
  GET DIAGNOSTICS deleted_count = ROW_COUNT;
  INSERT INTO public."AuditLog" ("id","actorUserId","action","entity","entityId","metadata","createdAt")
  VALUES (
    p_audit_id,
    p_user_id,
    'ADMIN_INVITATION_ACCEPTED_PENDING_APPROVAL',
    'AdminInvitation',
    invitation_row."id",
    jsonb_build_object('invitedByUserId', invitation_row."invitedByUserId"),
    CURRENT_TIMESTAMP
  );
  RETURN QUERY SELECT invitation_row."id", invitation_row."invitedByUserId", access_id, deleted_count;
END;
$function$;

CREATE OR REPLACE FUNCTION private.create_invitation_session(
  p_invitation_token_hash TEXT,
  p_user_id TEXT,
  p_session_id TEXT,
  p_session_token_hash TEXT,
  p_expires_at TIMESTAMPTZ
)
RETURNS BOOLEAN
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
BEGIN
  PERFORM set_config('app.admin_invitation_token_hash', p_invitation_token_hash, TRUE);
  PERFORM set_config('app.session_bootstrap_token_hash', p_session_token_hash, TRUE);
  IF p_user_id IS NULL OR length(p_user_id) = 0
     OR p_session_id IS NULL OR length(p_session_id) = 0
     OR p_session_token_hash IS NULL OR length(p_session_token_hash) <> 64
     OR p_expires_at <= CURRENT_TIMESTAMP
     OR p_expires_at > CURRENT_TIMESTAMP + INTERVAL '14 days'
     OR NOT EXISTS (
       SELECT 1 FROM public."AdminInvitation" AS invitation
        WHERE invitation."tokenHash" = p_invitation_token_hash
          AND invitation."status" = 'ACCEPTED'
          AND invitation."acceptedUserId" = p_user_id
     ) THEN
    RETURN FALSE;
  END IF;
  INSERT INTO public."Session" ("id","userId","tokenHash","expiresAt")
  VALUES (p_session_id,p_user_id,p_session_token_hash,p_expires_at AT TIME ZONE 'UTC');
  RETURN TRUE;
END;
$function$;

ALTER FUNCTION private.lookup_admin_invitation(TEXT) OWNER TO rls_context_owner;
ALTER FUNCTION private.accept_admin_invitation(TEXT, TEXT, TEXT, TEXT) OWNER TO rls_context_owner;
ALTER FUNCTION private.create_invitation_session(TEXT, TEXT, TEXT, TEXT, TIMESTAMPTZ) OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.lookup_admin_invitation(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION private.accept_admin_invitation(TEXT, TEXT, TEXT, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION private.create_invitation_session(TEXT, TEXT, TEXT, TEXT, TIMESTAMPTZ) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.lookup_admin_invitation(TEXT) TO repute_app_runtime;
GRANT EXECUTE ON FUNCTION private.accept_admin_invitation(TEXT, TEXT, TEXT, TEXT) TO repute_app_runtime;
GRANT EXECUTE ON FUNCTION private.create_invitation_session(TEXT, TEXT, TEXT, TEXT, TIMESTAMPTZ) TO repute_app_runtime;




-- Minimal tenant-detail tables for the clean migration_test database.
-- The fixture is intentionally disposable and these definitions are not migrations.
CREATE TABLE IF NOT EXISTS public."BusinessDetails" (
  "business_id" TEXT PRIMARY KEY,
  "address" TEXT
);
CREATE TABLE IF NOT EXISTS public."Customer" (
  "id" TEXT PRIMARY KEY,
  "businessId" TEXT NOT NULL,
  "name" TEXT,
  "phone" TEXT,
  "email" TEXT,
  "lastInteractionAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS public."CustomerInteraction" (
  "id" TEXT PRIMARY KEY,
  "customerId" TEXT NOT NULL,
  "type" TEXT NOT NULL,
  "channel" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS public."Order" (
  "id" TEXT PRIMARY KEY,
  "businessId" TEXT NOT NULL,
  "orderNumber" TEXT NOT NULL UNIQUE,
  "customerId" TEXT,
  "customerName" TEXT NOT NULL,
  "customerPhone" TEXT,
  "total" NUMERIC(10,2) NOT NULL DEFAULT 0,
  "status" TEXT NOT NULL DEFAULT 'PENDING',
  "paymentStatus" TEXT NOT NULL DEFAULT 'UNPAID',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Admin tenant-detail reads use a single business-bound SECURITY DEFINER helper.
-- The helper owner receives only the columns used by the existing detail response.
ALTER TABLE public."BusinessDetails" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."Customer" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."CustomerInteraction" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."Order" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."Location" ENABLE ROW LEVEL SECURITY;

CREATE POLICY admin_business_details_detail_owner_select
  ON public."BusinessDetails" FOR SELECT TO rls_context_owner
  USING (
    (private.current_admin_has_permission('TENANTS_VIEW')
     OR private.current_admin_has_permission('TENANTS_MANAGE'))
    AND "business_id" = NULLIF(current_setting('app.admin_business_id', TRUE), '')
  );
CREATE POLICY admin_customer_detail_owner_select
  ON public."Customer" FOR SELECT TO rls_context_owner
  USING (
    (private.current_admin_has_permission('TENANTS_VIEW')
     OR private.current_admin_has_permission('TENANTS_MANAGE'))
    AND "businessId" = NULLIF(current_setting('app.admin_business_id', TRUE), '')
  );
CREATE POLICY admin_customer_interaction_detail_owner_select
  ON public."CustomerInteraction" FOR SELECT TO rls_context_owner
  USING (
    (private.current_admin_has_permission('TENANTS_VIEW')
     OR private.current_admin_has_permission('TENANTS_MANAGE'))
    AND EXISTS (
      SELECT 1 FROM public."Customer" AS customer
       WHERE customer."id" = public."CustomerInteraction"."customerId"
         AND customer."businessId" = NULLIF(current_setting('app.admin_business_id', TRUE), '')
    )
  );
CREATE POLICY admin_order_detail_owner_select
  ON public."Order" FOR SELECT TO rls_context_owner
  USING (
    (private.current_admin_has_permission('TENANTS_VIEW')
     OR private.current_admin_has_permission('TENANTS_MANAGE'))
    AND "businessId" = NULLIF(current_setting('app.admin_business_id', TRUE), '')
  );
CREATE POLICY admin_location_detail_owner_select
  ON public."Location" FOR SELECT TO rls_context_owner
  USING (
    (private.current_admin_has_permission('TENANTS_VIEW')
     OR private.current_admin_has_permission('TENANTS_MANAGE'))
    AND "businessId" = NULLIF(current_setting('app.admin_business_id', TRUE), '')
  );

GRANT SELECT ("business_id","address") ON public."BusinessDetails" TO rls_context_owner;
GRANT SELECT ("id","businessId","name","phone","email","lastInteractionAt","createdAt") ON public."Customer" TO rls_context_owner;
GRANT SELECT ("id","customerId","type","channel","createdAt") ON public."CustomerInteraction" TO rls_context_owner;
GRANT SELECT ("id","businessId","orderNumber","customerId","customerName","customerPhone","total","status","paymentStatus","createdAt") ON public."Order" TO rls_context_owner;
GRANT SELECT ("id","businessId","address") ON public."Location" TO rls_context_owner;
GRANT SELECT ("id","name","type","slug","logoUrl","phone","website","isOpen","createdAt","adminFeatureFlags") ON public."Business" TO rls_context_owner;

-- Tenant status changes are exposed only through a permission-checked helper.
CREATE POLICY admin_business_status_owner_update
  ON public."Business"
  FOR UPDATE TO rls_context_owner
  USING (private.current_admin_has_permission('TENANTS_MANAGE'))
  WITH CHECK (private.current_admin_has_permission('TENANTS_MANAGE'));
GRANT UPDATE ("isOpen") ON public."Business" TO rls_context_owner;
CREATE POLICY admin_business_feature_flags_owner_update
  ON public."Business"
  FOR UPDATE TO rls_context_owner
  USING (private.current_admin_has_permission('FEATURE_FLAGS_MANAGE'))
  WITH CHECK (private.current_admin_has_permission('FEATURE_FLAGS_MANAGE'));
GRANT UPDATE ("adminFeatureFlags") ON public."Business" TO rls_context_owner;
GRANT SELECT ("id","role","businessId","userId") ON public."BusinessMember" TO rls_context_owner;
GRANT SELECT ("id","name","email","role","createdAt") ON public."User" TO rls_context_owner;
GRANT UPDATE ("passwordHash") ON public."User" TO rls_context_owner;
GRANT SELECT ("businessId","plan","status","billingInterval","currentPeriodEnd","trialStartedAt","trialEndsAt") ON public."Subscription" TO rls_context_owner;
GRANT SELECT ("id","businessId","planCode","planName","price","billingInterval","status","paymentStatus","createdAt","approvedAt","rejectedAt") ON public."PlanRequest" TO rls_context_owner;

CREATE OR REPLACE FUNCTION private.get_admin_business_detail(p_business_id TEXT)
RETURNS JSONB
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
DECLARE
  detail JSONB;
BEGIN
  IF p_business_id IS NULL OR length(p_business_id) = 0 OR length(p_business_id) > 128 THEN
    RAISE EXCEPTION 'invalid business id' USING ERRCODE = '22023';
  END IF;
  IF NOT (
    private.current_admin_has_permission('TENANTS_VIEW')
    OR private.current_admin_has_permission('TENANTS_MANAGE')
  ) THEN
    RAISE EXCEPTION 'tenant detail permission required' USING ERRCODE = '42501';
  END IF;

  PERFORM set_config('app.admin_business_id', p_business_id, TRUE);

  SELECT jsonb_build_object(
    'id', business."id",
    'name', business."name",
    'type', business."type",
    'slug', business."slug",
    'logoUrl', business."logoUrl",
    'phone', business."phone",
    'website', business."website",
    'isOpen', business."isOpen",
    'createdAt', business."createdAt",
    'address', COALESCE(
      (SELECT details.address FROM public."BusinessDetails" AS details WHERE details.business_id = business."id" LIMIT 1),
      (SELECT location."address" FROM public."Location" AS location WHERE location."businessId" = business."id" ORDER BY location."id" LIMIT 1)
    ),
    'subscription', (
      SELECT jsonb_build_object(
        'plan', subscription."plan",
        'status', subscription."status",
        'billingInterval', subscription."billingInterval",
        'currentPeriodEnd', subscription."currentPeriodEnd",
        'trialStartedAt', subscription."trialStartedAt",
        'trialEndsAt', subscription."trialEndsAt"
      ) FROM public."Subscription" AS subscription WHERE subscription."businessId" = business."id"
    ),
    'members', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'id', member."id",
        'role', member."role",
        'user', jsonb_build_object(
          'id', member_user."id",
          'name', member_user."name",
          'email', member_user."email",
          'role', member_user."role",
          'createdAt', member_user."createdAt"
        )
      ) ORDER BY member."id")
      FROM public."BusinessMember" AS member
      JOIN public."User" AS member_user ON member_user."id" = member."userId"
      WHERE member."businessId" = business."id"
    ), '[]'::JSONB),
    'featureFlags', COALESCE(business."adminFeatureFlags", '{}'::JSONB),
    'pendingPlanRequest', (
      SELECT jsonb_build_object(
        'id', request."id", 'planCode', request."planCode", 'planName', request."planName",
        'price', request."price", 'billingInterval', request."billingInterval",
        'paymentStatus', request."paymentStatus", 'createdAt', request."createdAt"
      ) FROM public."PlanRequest" AS request
      WHERE request."businessId" = business."id" AND request."status" = 'PENDING'
      ORDER BY request."createdAt" ASC LIMIT 1
    ),
    'latestPlanRequest', (
      SELECT jsonb_build_object(
        'id', request."id", 'planCode', request."planCode", 'planName', request."planName",
        'price', request."price", 'billingInterval', request."billingInterval",
        'status', request."status", 'paymentStatus', request."paymentStatus",
        'createdAt', request."createdAt", 'approvedAt', request."approvedAt", 'rejectedAt', request."rejectedAt"
      ) FROM public."PlanRequest" AS request
      WHERE request."businessId" = business."id"
      ORDER BY request."createdAt" DESC LIMIT 1
    ),
    'planRequests', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'id', request."id", 'planCode', request."planCode", 'planName', request."planName",
        'price', request."price", 'billingInterval', request."billingInterval",
        'status', request."status", 'paymentStatus', request."paymentStatus",
        'createdAt', request."createdAt", 'approvedAt', request."approvedAt", 'rejectedAt', request."rejectedAt"
      ) ORDER BY request."createdAt" DESC)
      FROM LATERAL (SELECT "id","businessId","planCode","planName","price","billingInterval","status","paymentStatus","createdAt","approvedAt","rejectedAt" FROM public."PlanRequest" WHERE "businessId" = business."id" ORDER BY "createdAt" DESC LIMIT 50) AS request
    ), '[]'::JSONB),
    'revenue', jsonb_build_object(
      'orderCount', (SELECT COUNT(*)::INTEGER FROM public."Order" AS orders WHERE orders."businessId" = business."id"),
      'paidOrderCount', (SELECT COUNT(*)::INTEGER FROM public."Order" AS orders WHERE orders."businessId" = business."id" AND orders."paymentStatus" = 'PAID'),
      'totalOrderValue', COALESCE((SELECT SUM(orders."total") FROM public."Order" AS orders WHERE orders."businessId" = business."id"), 0),
      'paidRevenue', COALESCE((SELECT SUM(orders."total") FROM public."Order" AS orders WHERE orders."businessId" = business."id" AND orders."paymentStatus" = 'PAID'), 0),
      'subscriptionRevenue', COALESCE((SELECT SUM(request."price") FROM public."PlanRequest" AS request WHERE request."businessId" = business."id" AND request."status" = 'APPROVED' AND request."paymentStatus" = 'PAID'), 0),
      'totalRevenue', COALESCE((SELECT SUM(orders."total") FROM public."Order" AS orders WHERE orders."businessId" = business."id" AND orders."paymentStatus" = 'PAID'), 0)
        + COALESCE((SELECT SUM(request."price") FROM public."PlanRequest" AS request WHERE request."businessId" = business."id" AND request."status" = 'APPROVED' AND request."paymentStatus" = 'PAID'), 0)
    ),
    'customerCount', (SELECT COUNT(*)::INTEGER FROM public."Customer" AS customer WHERE customer."businessId" = business."id"),
    'customers', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'id', customer."id", 'name', customer."name", 'phone', customer."phone", 'email', customer."email",
        'lastInteractionAt', customer."lastInteractionAt", 'createdAt', customer."createdAt",
        '_count', jsonb_build_object('orders', (
          SELECT COUNT(*)::INTEGER FROM public."Order" AS orders WHERE orders."customerId" = customer."id" AND orders."businessId" = business."id"
        ))
      ) ORDER BY customer."lastInteractionAt" DESC NULLS LAST, customer."createdAt" DESC)
      FROM LATERAL (SELECT "id","businessId","name","phone","email","lastInteractionAt","createdAt" FROM public."Customer" WHERE "businessId" = business."id" ORDER BY "lastInteractionAt" DESC NULLS LAST, "createdAt" DESC LIMIT 100) AS customer
    ), '[]'::JSONB),
    'recentActivity', COALESCE((
      SELECT jsonb_agg(activity ORDER BY activity->>'createdAt' DESC)
      FROM (
        SELECT jsonb_build_object(
          'type','ORDER','createdAt', orders."createdAt",'customerId',orders."customerId",
          'customerName',orders."customerName",'customerPhone',orders."customerPhone",
          'orderNumber',orders."orderNumber",'total',orders."total",
          'status',orders."status",'paymentStatus',orders."paymentStatus"
        ) AS activity
        FROM LATERAL (SELECT "id","businessId","orderNumber","customerId","customerName","customerPhone","total","status","paymentStatus","createdAt" FROM public."Order" WHERE "businessId" = business."id" ORDER BY "createdAt" DESC LIMIT 10) AS orders
        UNION ALL
        SELECT jsonb_build_object(
          'type','CUSTOMER_ACTIVITY','createdAt', interaction."createdAt",'customerId',customer."id",
          'customerName',customer."name",'customerPhone',customer."phone",
          'channel',interaction."channel",'activity',interaction."type"
        ) AS activity
        FROM LATERAL (
          SELECT "id","customerId","type","channel","createdAt" FROM public."CustomerInteraction"
          WHERE "customerId" IN (SELECT "id" FROM public."Customer" WHERE "businessId" = business."id")
          ORDER BY "createdAt" DESC LIMIT 10
        ) AS interaction
        JOIN public."Customer" AS customer ON customer."id" = interaction."customerId"
      ) AS activity_rows
    ), '[]'::JSONB),
    'googleConnections', 0,
    'whatsappConnected', FALSE,
    'whatsappStatus', 'NOT CONNECTED'
  )
  INTO detail
  FROM public."Business" AS business
  WHERE business."id" = p_business_id;

  PERFORM set_config('app.admin_business_id', '', TRUE);
  RETURN detail;
EXCEPTION WHEN OTHERS THEN
  PERFORM set_config('app.admin_business_id', '', TRUE);
  RAISE;
END;
$function$;
ALTER FUNCTION private.get_admin_business_detail(TEXT) OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.get_admin_business_detail(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.get_admin_business_detail(TEXT) TO repute_app_runtime;

CREATE OR REPLACE FUNCTION private.set_admin_business_status(p_business_id TEXT, p_is_open BOOLEAN)
RETURNS JSONB
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
DECLARE
  updated_business JSONB;
BEGIN
  IF p_business_id IS NULL OR length(p_business_id) = 0 OR length(p_business_id) > 128 OR p_is_open IS NULL THEN
    RAISE EXCEPTION 'invalid tenant status request' USING ERRCODE = '22023';
  END IF;
  IF NOT private.current_admin_has_permission('TENANTS_MANAGE') THEN
    RAISE EXCEPTION 'tenant manage permission required' USING ERRCODE = '42501';
  END IF;

  UPDATE public."Business"
     SET "isOpen" = p_is_open
   WHERE "id" = p_business_id
   RETURNING jsonb_build_object('id', "id", 'name', "name", 'isOpen', "isOpen")
        INTO updated_business;

  RETURN updated_business;
END;
$function$;
ALTER FUNCTION private.set_admin_business_status(TEXT, BOOLEAN) OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.set_admin_business_status(TEXT, BOOLEAN) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.set_admin_business_status(TEXT, BOOLEAN) TO repute_app_runtime;

CREATE OR REPLACE FUNCTION private.set_admin_business_feature_flag(
  p_business_id TEXT,
  p_feature TEXT,
  p_enabled BOOLEAN
)
RETURNS JSONB
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
DECLARE
  updated_business JSONB;
  feature_key TEXT;
BEGIN
  feature_key := upper(COALESCE(p_feature, ''));
  IF p_business_id IS NULL OR length(p_business_id) = 0 OR length(p_business_id) > 128
     OR p_enabled IS NULL
     OR feature_key NOT IN ('GOOGLE','WHATSAPP','AI','REVIEWS','ORDERS','MENU','QR','BILLING') THEN
    RAISE EXCEPTION 'invalid tenant feature request' USING ERRCODE = '22023';
  END IF;
  IF NOT private.current_admin_has_permission('FEATURE_FLAGS_MANAGE') THEN
    RAISE EXCEPTION 'feature flags manage permission required' USING ERRCODE = '42501';
  END IF;

  UPDATE public."Business"
     SET "adminFeatureFlags" = jsonb_set(
       COALESCE("adminFeatureFlags", '{}'::JSONB),
       ARRAY[feature_key],
       to_jsonb(p_enabled),
       TRUE
     )
   WHERE "id" = p_business_id
   RETURNING jsonb_build_object(
     'id', "id",
     'name', "name",
     'featureFlags', COALESCE("adminFeatureFlags", '{}'::JSONB)
   ) INTO updated_business;

  RETURN updated_business;
END;
$function$;
ALTER FUNCTION private.set_admin_business_feature_flag(TEXT, TEXT, BOOLEAN) OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.set_admin_business_feature_flag(TEXT, TEXT, BOOLEAN) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.set_admin_business_feature_flag(TEXT, TEXT, BOOLEAN) TO repute_app_runtime;

CREATE OR REPLACE FUNCTION private.reset_admin_business_owner_password(
  p_business_id TEXT,
  p_password_hash TEXT,
  p_keep_session_token_hash TEXT,
  p_audit_id TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
DECLARE
  business_exists BOOLEAN;
  owner_count INTEGER := 0;
  revoked_session_count INTEGER := 0;
  actor_id TEXT;
BEGIN
  IF p_business_id IS NULL OR length(p_business_id) = 0 OR length(p_business_id) > 128
     OR p_password_hash IS NULL OR p_password_hash !~ '^[0-9a-f]{32}:[0-9a-f]{128}' OR length(p_password_hash) <> 161
     OR p_audit_id IS NULL OR length(p_audit_id) = 0 OR length(p_audit_id) > 128
     OR (p_keep_session_token_hash IS NOT NULL AND (
       p_keep_session_token_hash !~ '^[0-9a-f]{64}' OR length(p_keep_session_token_hash) <> 64
     )) THEN
    RAISE EXCEPTION 'invalid owner password reset request' USING ERRCODE = '22023';
  END IF;
  IF NOT private.current_admin_has_permission('TENANTS_MANAGE') THEN
    RAISE EXCEPTION 'tenant manage permission required' USING ERRCODE = '42501';
  END IF;

  SELECT EXISTS(SELECT 1 FROM public."Business" AS business WHERE business."id" = p_business_id)
    INTO business_exists;
  IF NOT business_exists THEN
    RETURN NULL;
  END IF;

  PERFORM set_config('app.admin_business_id', p_business_id, TRUE);
  actor_id := private.current_request_user_id();
  UPDATE public."User" AS account
     SET "passwordHash" = p_password_hash
   WHERE account."id" IN (
     SELECT member."userId"
       FROM public."BusinessMember" AS member
      WHERE member."businessId" = p_business_id
        AND member."role" = 'OWNER'
        AND member."userId" IS NOT NULL
   );
  GET DIAGNOSTICS owner_count = ROW_COUNT;

  IF owner_count = 0 THEN
    PERFORM set_config('app.admin_business_id', '', TRUE);
    RETURN jsonb_build_object('businessId', p_business_id, 'ownerCount', 0, 'revokedSessionCount', 0);
  END IF;

  DELETE FROM public."Session" AS session
   WHERE session."userId" IN (
     SELECT member."userId"
       FROM public."BusinessMember" AS member
      WHERE member."businessId" = p_business_id
        AND member."role" = 'OWNER'
        AND member."userId" IS NOT NULL
   )
     AND session."tokenHash" IS DISTINCT FROM p_keep_session_token_hash;
  GET DIAGNOSTICS revoked_session_count = ROW_COUNT;

  INSERT INTO public."AuditLog" ("id","actorUserId","action","entity","entityId","metadata")
  VALUES (
    p_audit_id,
    actor_id,
    'ADMIN_OWNER_PASSWORD_CHANGED',
    'Business',
    p_business_id,
    jsonb_build_object('ownerCount', owner_count, 'revokedSessionCount', revoked_session_count)
  );

  PERFORM set_config('app.admin_business_id', '', TRUE);
  RETURN jsonb_build_object(
    'businessId', p_business_id,
    'ownerCount', owner_count,
    'revokedSessionCount', revoked_session_count
  );
EXCEPTION WHEN OTHERS THEN
  PERFORM set_config('app.admin_business_id', '', TRUE);
  RAISE;
END;
$function$;
ALTER FUNCTION private.reset_admin_business_owner_password(TEXT, TEXT, TEXT, TEXT) OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.reset_admin_business_owner_password(TEXT, TEXT, TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.reset_admin_business_owner_password(TEXT, TEXT, TEXT, TEXT) TO repute_app_runtime;

-- Tenant-export fixture schema. These are disposable, minimal production-shaped
-- tables used only by the signed-identity integration test database.
ALTER TABLE public."Business"
  ADD COLUMN IF NOT EXISTS "aiTone" TEXT,
  ADD COLUMN IF NOT EXISTS "aiLanguage" TEXT,
  ADD COLUMN IF NOT EXISTS "aiAutoDraft" BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS "aiRequireApproval" BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE public."Customer"
  ADD COLUMN IF NOT EXISTS "notes" TEXT;
ALTER TABLE public."Location"
  ADD COLUMN IF NOT EXISTS "googleLocationId" TEXT,
  ADD COLUMN IF NOT EXISTS "googleAccountId" TEXT,
  ADD COLUMN IF NOT EXISTS "lastReviewSyncAt" TIMESTAMP(3);
ALTER TABLE public."Review"
  ADD COLUMN IF NOT EXISTS "sentiment" TEXT,
  ADD COLUMN IF NOT EXISTS "publishedAt" TIMESTAMP(3);
ALTER TABLE public."Order"
  ADD COLUMN IF NOT EXISTS "fulfilmentType" TEXT,
  ADD COLUMN IF NOT EXISTS "paymentMethod" TEXT,
  ADD COLUMN IF NOT EXISTS "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE public."Subscription"
  ADD COLUMN IF NOT EXISTS "provider" TEXT;

CREATE TABLE IF NOT EXISTS public."Menu" (
  "id" TEXT PRIMARY KEY, "businessId" TEXT NOT NULL, "name" TEXT NOT NULL,
  "isPublished" BOOLEAN NOT NULL DEFAULT FALSE,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS public."MenuItem" (
  "id" TEXT PRIMARY KEY, "menuId" TEXT NOT NULL, "name" TEXT NOT NULL,
  "description" TEXT, "price" NUMERIC(10,2) NOT NULL DEFAULT 0,
  "available" BOOLEAN NOT NULL DEFAULT TRUE, "category" TEXT
);
CREATE TABLE IF NOT EXISTS public."SmartQr" (
  "id" TEXT PRIMARY KEY, "businessId" TEXT NOT NULL, "name" TEXT NOT NULL,
  "slug" TEXT NOT NULL, "destination" JSONB NOT NULL DEFAULT '{}'::JSONB,
  "scanCount" INTEGER NOT NULL DEFAULT 0, "isActive" BOOLEAN NOT NULL DEFAULT TRUE
);
CREATE TABLE IF NOT EXISTS public."QrScan" (
  "id" TEXT PRIMARY KEY, "qrId" TEXT NOT NULL,
  "scannedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "source" TEXT, "userAgent" TEXT, "referrer" TEXT
);
CREATE TABLE IF NOT EXISTS public."Consent" (
  "id" TEXT PRIMARY KEY, "customerId" TEXT NOT NULL, "type" TEXT NOT NULL,
  "granted" BOOLEAN NOT NULL DEFAULT FALSE, "grantedAt" TIMESTAMP(3), "revokedAt" TIMESTAMP(3)
);
CREATE TABLE IF NOT EXISTS public."Campaign" (
  "id" TEXT PRIMARY KEY, "businessId" TEXT NOT NULL, "name" TEXT NOT NULL,
  "message" TEXT NOT NULL, "status" TEXT NOT NULL DEFAULT 'DRAFT',
  "scheduledAt" TIMESTAMP(3), "sentCount" INTEGER NOT NULL DEFAULT 0,
  "deliveredCount" INTEGER NOT NULL DEFAULT 0, "failedCount" INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS public."WhatsAppConnection" (
  "id" TEXT PRIMARY KEY, "businessId" TEXT NOT NULL UNIQUE,
  "phoneNumberId" TEXT, "wabaId" TEXT, "displayPhone" TEXT,
  "accessTokenEnc" TEXT, "tokenExpiresAt" TIMESTAMP(3),
  "connectedAt" TIMESTAMP(3), "status" TEXT NOT NULL DEFAULT 'DISCONNECTED'
);
CREATE TABLE IF NOT EXISTS public."CampaignMessage" (
  "id" TEXT PRIMARY KEY, "campaignId" TEXT NOT NULL, "customerId" TEXT,
  "toPhone" TEXT NOT NULL, "status" TEXT NOT NULL DEFAULT 'QUEUED',
  "sentAt" TIMESTAMP(3), "deliveredAt" TIMESTAMP(3), "readAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS public."OrderItem" (
  "id" TEXT PRIMARY KEY, "orderId" TEXT NOT NULL, "menuItemId" TEXT,
  "itemName" TEXT NOT NULL, "quantity" INTEGER NOT NULL DEFAULT 1,
  "unitPrice" NUMERIC(10,2) NOT NULL DEFAULT 0,
  "lineTotal" NUMERIC(10,2) NOT NULL DEFAULT 0
);

-- Export helper reads are constrained to the requested tenant. Indirect tables
-- are bound through their parent relation, never by caller-supplied IDs alone.
DO $block$
DECLARE
  item RECORD;
BEGIN
  FOR item IN SELECT * FROM (VALUES
    ('Business','"id" = NULLIF(current_setting(''app.admin_business_id'', TRUE), '''')'),
    ('BusinessMember','"businessId" = NULLIF(current_setting(''app.admin_business_id'', TRUE), '''')'),
    ('Location','"businessId" = NULLIF(current_setting(''app.admin_business_id'', TRUE), '''')'),
    ('Review','"businessId" = NULLIF(current_setting(''app.admin_business_id'', TRUE), '''')'),
    ('Menu','"businessId" = NULLIF(current_setting(''app.admin_business_id'', TRUE), '''')'),
    ('SmartQr','"businessId" = NULLIF(current_setting(''app.admin_business_id'', TRUE), '''')'),
    ('Customer','"businessId" = NULLIF(current_setting(''app.admin_business_id'', TRUE), '''')'),
    ('Campaign','"businessId" = NULLIF(current_setting(''app.admin_business_id'', TRUE), '''')'),
    ('Subscription','"businessId" = NULLIF(current_setting(''app.admin_business_id'', TRUE), '''')'),
    ('PlanRequest','"businessId" = NULLIF(current_setting(''app.admin_business_id'', TRUE), '''')'),
    ('GoogleConnection','"businessId" = NULLIF(current_setting(''app.admin_business_id'', TRUE), '''')'),
    ('WhatsAppConnection','"businessId" = NULLIF(current_setting(''app.admin_business_id'', TRUE), '''')'),
    ('Notification','"businessId" = NULLIF(current_setting(''app.admin_business_id'', TRUE), '''')'),
    ('ReviewSyncLog','"businessId" = NULLIF(current_setting(''app.admin_business_id'', TRUE), '''')')
  ) AS t(table_name, predicate)
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', item.table_name);
    EXECUTE format('DROP POLICY IF EXISTS admin_tenant_export_owner_select ON public.%I', item.table_name);
    EXECUTE format(
      'CREATE POLICY admin_tenant_export_owner_select ON public.%I FOR SELECT TO rls_context_owner USING (private.current_admin_has_permission(''TENANTS_EXPORT'') AND %s)',
      item.table_name, item.predicate
    );
  END LOOP;
END
$block$;

ALTER TABLE public."MenuItem" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."QrScan" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."Consent" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."CampaignMessage" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."OrderItem" ENABLE ROW LEVEL SECURITY;
CREATE POLICY admin_tenant_export_menu_item_select ON public."MenuItem" FOR SELECT TO rls_context_owner
  USING (private.current_admin_has_permission('TENANTS_EXPORT') AND EXISTS (
    SELECT 1 FROM public."Menu" AS parent WHERE parent."id" = "MenuItem"."menuId"
      AND parent."businessId" = NULLIF(current_setting('app.admin_business_id', TRUE), '')
  ));
CREATE POLICY admin_tenant_export_qr_scan_select ON public."QrScan" FOR SELECT TO rls_context_owner
  USING (private.current_admin_has_permission('TENANTS_EXPORT') AND EXISTS (
    SELECT 1 FROM public."SmartQr" AS parent WHERE parent."id" = "QrScan"."qrId"
      AND parent."businessId" = NULLIF(current_setting('app.admin_business_id', TRUE), '')
  ));
CREATE POLICY admin_tenant_export_consent_select ON public."Consent" FOR SELECT TO rls_context_owner
  USING (private.current_admin_has_permission('TENANTS_EXPORT') AND EXISTS (
    SELECT 1 FROM public."Customer" AS parent WHERE parent."id" = "Consent"."customerId"
      AND parent."businessId" = NULLIF(current_setting('app.admin_business_id', TRUE), '')
  ));
CREATE POLICY admin_tenant_export_campaign_message_select ON public."CampaignMessage" FOR SELECT TO rls_context_owner
  USING (private.current_admin_has_permission('TENANTS_EXPORT') AND EXISTS (
    SELECT 1 FROM public."Campaign" AS parent WHERE parent."id" = "CampaignMessage"."campaignId"
      AND parent."businessId" = NULLIF(current_setting('app.admin_business_id', TRUE), '')
  ));
CREATE POLICY admin_tenant_export_order_item_select ON public."OrderItem" FOR SELECT TO rls_context_owner
  USING (private.current_admin_has_permission('TENANTS_EXPORT') AND EXISTS (
    SELECT 1 FROM public."Order" AS parent WHERE parent."id" = "OrderItem"."orderId"
      AND parent."businessId" = NULLIF(current_setting('app.admin_business_id', TRUE), '')
  ));

GRANT SELECT ("id","name","type","slug","phone","website","isOpen","createdAt","aiTone","aiLanguage","aiAutoDraft","aiRequireApproval") ON public."Business" TO rls_context_owner;
GRANT SELECT ("id","businessId","userId","role") ON public."BusinessMember" TO rls_context_owner;
GRANT SELECT ("id","name","email","role","createdAt") ON public."User" TO rls_context_owner;
GRANT SELECT ("id","businessId","name","address","googleLocationId","googleAccountId","lastReviewSyncAt") ON public."Location" TO rls_context_owner;
GRANT SELECT ("id","businessId","locationId","authorName","rating","text","sentiment","replyStatus","source","createdAt","publishedAt") ON public."Review" TO rls_context_owner;
GRANT SELECT ("id","businessId","name","isPublished","createdAt","updatedAt") ON public."Menu" TO rls_context_owner;
GRANT SELECT ("id","menuId","name","description","price","available","category") ON public."MenuItem" TO rls_context_owner;
GRANT SELECT ("id","businessId","name","slug","destination","scanCount","isActive") ON public."SmartQr" TO rls_context_owner;
GRANT SELECT ("id","qrId","scannedAt","source","userAgent","referrer") ON public."QrScan" TO rls_context_owner;
GRANT SELECT ("id","businessId","name","phone","email","notes","lastInteractionAt","createdAt") ON public."Customer" TO rls_context_owner;
GRANT SELECT ("id","customerId","type","channel","createdAt") ON public."CustomerInteraction" TO rls_context_owner;
GRANT SELECT ("id","customerId","type","granted","grantedAt","revokedAt") ON public."Consent" TO rls_context_owner;
GRANT SELECT ("id","businessId","name","message","status","scheduledAt","sentCount","deliveredCount","failedCount") ON public."Campaign" TO rls_context_owner;
GRANT SELECT ("id","campaignId","customerId","toPhone","status","sentAt","deliveredAt","readAt","createdAt") ON public."CampaignMessage" TO rls_context_owner;
GRANT SELECT ("id","orderNumber","customerId","customerName","customerPhone","fulfilmentType","status","paymentStatus","paymentMethod","total","createdAt","updatedAt") ON public."Order" TO rls_context_owner;
GRANT SELECT ("id","orderId","menuItemId","itemName","quantity","unitPrice","lineTotal") ON public."OrderItem" TO rls_context_owner;
GRANT SELECT ("id","plan","status","monthlyPrice","billingInterval","provider","currentPeriodEnd","trialStartedAt","trialEndsAt","businessId") ON public."Subscription" TO rls_context_owner;
GRANT SELECT ("id","businessId","planCode","planName","price","billingInterval","status","paymentStatus","createdAt","approvedAt","rejectedAt") ON public."PlanRequest" TO rls_context_owner;
GRANT SELECT ("id","businessId","phoneNumberId","wabaId","displayPhone","tokenExpiresAt","connectedAt","status") ON public."WhatsAppConnection" TO rls_context_owner;
GRANT SELECT ("id","userId","businessId","googleAccountId","expiresAt","scope","createdAt","updatedAt") ON public."GoogleConnection" TO rls_context_owner;
GRANT SELECT ("id","businessId","userId","type","title","message","readAt","createdAt") ON public."Notification" TO rls_context_owner;
GRANT SELECT ("id","businessId","locationId","status","provider","imported","updated","error","createdAt") ON public."ReviewSyncLog" TO rls_context_owner;

-- Export access to customer interactions is bound through the tenant's Customer.
CREATE POLICY admin_tenant_export_customer_interaction_select
  ON public."CustomerInteraction" FOR SELECT TO rls_context_owner
  USING (private.current_admin_has_permission('TENANTS_EXPORT') AND EXISTS (
    SELECT 1 FROM public."Customer" AS parent
     WHERE parent."id" = "CustomerInteraction"."customerId"
       AND parent."businessId" = NULLIF(current_setting('app.admin_business_id', TRUE), '')
  ));

CREATE OR REPLACE FUNCTION private.get_admin_business_export(p_business_id TEXT)
RETURNS JSONB
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
DECLARE
  export_data JSONB;
BEGIN
  IF p_business_id IS NULL OR length(p_business_id) = 0 OR length(p_business_id) > 128 THEN
    RAISE EXCEPTION 'invalid tenant export request' USING ERRCODE = '22023';
  END IF;
  IF NOT private.current_admin_has_permission('TENANTS_EXPORT') THEN
    RAISE EXCEPTION 'tenant export permission required' USING ERRCODE = '42501';
  END IF;

  PERFORM set_config('app.admin_business_id', p_business_id, TRUE);

  SELECT jsonb_build_object(
    'business', (
      SELECT jsonb_build_object(
        'id', b."id", 'name', b."name", 'type', b."type", 'slug', b."slug",
        'phone', b."phone", 'website', b."website", 'isOpen', b."isOpen",
        'createdAt', b."createdAt", 'aiTone', b."aiTone", 'aiLanguage', b."aiLanguage",
        'aiAutoDraft', b."aiAutoDraft", 'aiRequireApproval', b."aiRequireApproval"
      ) FROM public."Business" b WHERE b."id" = p_business_id
    ),
    'members', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'id', m."id", 'userId', m."userId", 'role', m."role",
        'user', jsonb_build_object('id', u."id", 'name', u."name", 'email', u."email",
          'role', u."role", 'createdAt', u."createdAt")
      ) ORDER BY m."id")
      FROM public."BusinessMember" m JOIN public."User" u ON u."id" = m."userId"
      WHERE m."businessId" = p_business_id
    ), '[]'::JSONB),
    'locations', COALESCE((SELECT jsonb_agg(to_jsonb(x) ORDER BY x."id") FROM (
      SELECT "id","name","address","googleLocationId","googleAccountId","lastReviewSyncAt"
      FROM public."Location" WHERE "businessId" = p_business_id
    ) x), '[]'::JSONB),
    'reviews', COALESCE((SELECT jsonb_agg(to_jsonb(x) ORDER BY x."id") FROM (
      SELECT "id","locationId","authorName","rating","text","sentiment","replyStatus","source","createdAt","publishedAt"
      FROM public."Review" WHERE "businessId" = p_business_id
    ) x), '[]'::JSONB),
    'menus', COALESCE((SELECT jsonb_agg(to_jsonb(x) ORDER BY x."id") FROM (
      SELECT "id","name","isPublished","createdAt","updatedAt" FROM public."Menu" WHERE "businessId" = p_business_id
    ) x), '[]'::JSONB),
    'menuItems', COALESCE((SELECT jsonb_agg(to_jsonb(x) ORDER BY x."id") FROM (
      SELECT item."id",item."menuId",item."name",item."description",item."price",item."available",item."category"
      FROM public."MenuItem" item JOIN public."Menu" parent ON parent."id" = item."menuId"
      WHERE parent."businessId" = p_business_id
    ) x), '[]'::JSONB),
    'qrCodes', COALESCE((SELECT jsonb_agg(to_jsonb(x) ORDER BY x."id") FROM (
      SELECT "id","name","slug","destination","scanCount","isActive" FROM public."SmartQr" WHERE "businessId" = p_business_id
    ) x), '[]'::JSONB),
    'qrScans', COALESCE((SELECT jsonb_agg(to_jsonb(x) ORDER BY x."id") FROM (
      SELECT scan."id",scan."qrId",scan."scannedAt",scan."source",scan."userAgent",scan."referrer"
      FROM public."QrScan" scan JOIN public."SmartQr" parent ON parent."id" = scan."qrId"
      WHERE parent."businessId" = p_business_id
    ) x), '[]'::JSONB),
    'customers', COALESCE((SELECT jsonb_agg(to_jsonb(x) ORDER BY x."id") FROM (
      SELECT "id","name","phone","email","notes","lastInteractionAt","createdAt"
      FROM public."Customer" WHERE "businessId" = p_business_id
    ) x), '[]'::JSONB),
    'customerInteractions', COALESCE((SELECT jsonb_agg(to_jsonb(x) ORDER BY x."id") FROM (
      SELECT activity."id",activity."customerId",activity."type",activity."channel",activity."createdAt"
      FROM public."CustomerInteraction" activity JOIN public."Customer" parent ON parent."id" = activity."customerId"
      WHERE parent."businessId" = p_business_id
    ) x), '[]'::JSONB),
    'consents', COALESCE((SELECT jsonb_agg(to_jsonb(x) ORDER BY x."id") FROM (
      SELECT consent."id",consent."customerId",consent."type",consent."granted",consent."grantedAt",consent."revokedAt"
      FROM public."Consent" consent JOIN public."Customer" parent ON parent."id" = consent."customerId"
      WHERE parent."businessId" = p_business_id
    ) x), '[]'::JSONB),
    'campaigns', COALESCE((SELECT jsonb_agg(to_jsonb(x) ORDER BY x."id") FROM (
      SELECT "id","name","message","status","scheduledAt","sentCount","deliveredCount","failedCount"
      FROM public."Campaign" WHERE "businessId" = p_business_id
    ) x), '[]'::JSONB),
    'whatsappConnection', (
      SELECT jsonb_build_object('id',"id",'businessId',"businessId",'phoneNumberId',"phoneNumberId",
        'wabaId',"wabaId",'displayPhone',"displayPhone",'tokenExpiresAt',"tokenExpiresAt",
        'connectedAt',"connectedAt",'status',"status")
      FROM public."WhatsAppConnection" WHERE "businessId" = p_business_id
    ),
    'campaignMessages', COALESCE((SELECT jsonb_agg(to_jsonb(x) ORDER BY x."id") FROM (
      SELECT message."id",message."campaignId",message."customerId",message."toPhone",message."status",
        message."sentAt",message."deliveredAt",message."readAt",message."createdAt"
      FROM public."CampaignMessage" message JOIN public."Campaign" parent ON parent."id" = message."campaignId"
      WHERE parent."businessId" = p_business_id
    ) x), '[]'::JSONB),
    'planRequests', COALESCE((SELECT jsonb_agg(to_jsonb(x) ORDER BY x."id") FROM (
      SELECT "id","planCode","planName","price","billingInterval","status","paymentStatus","createdAt","approvedAt","rejectedAt"
      FROM public."PlanRequest" WHERE "businessId" = p_business_id
    ) x), '[]'::JSONB),
    'subscription', (
      SELECT jsonb_build_object('id',"id",'plan',"plan",'status',"status",'monthlyPrice',"monthlyPrice",
        'billingInterval',"billingInterval",'provider',"provider",'currentPeriodEnd',"currentPeriodEnd",
        'trialStartedAt',"trialStartedAt",'trialEndsAt',"trialEndsAt")
      FROM public."Subscription" WHERE "businessId" = p_business_id
    ),
    'notifications', COALESCE((SELECT jsonb_agg(to_jsonb(x) ORDER BY x."id") FROM (
      SELECT "id","userId","type","title","message","readAt","createdAt"
      FROM public."Notification" WHERE "businessId" = p_business_id
    ) x), '[]'::JSONB),
    'reviewSyncLogs', COALESCE((SELECT jsonb_agg(to_jsonb(x) ORDER BY x."id") FROM (
      SELECT "id","locationId","status","provider","imported","updated","error","createdAt"
      FROM public."ReviewSyncLog" WHERE "businessId" = p_business_id
    ) x), '[]'::JSONB),
    'orders', COALESCE((SELECT jsonb_agg(to_jsonb(x) ORDER BY x."id") FROM (
      SELECT "id","orderNumber","customerId","customerName","customerPhone","fulfilmentType","status",
        "paymentStatus","paymentMethod","total","createdAt","updatedAt"
      FROM public."Order" WHERE "businessId" = p_business_id
    ) x), '[]'::JSONB),
    'orderItems', COALESCE((SELECT jsonb_agg(to_jsonb(x) ORDER BY x."id") FROM (
      SELECT item."id",item."orderId",item."menuItemId",item."itemName",item."quantity",item."unitPrice",item."lineTotal"
      FROM public."OrderItem" item JOIN public."Order" parent ON parent."id" = item."orderId"
      WHERE parent."businessId" = p_business_id
    ) x), '[]'::JSONB),
    'googleConnections', COALESCE((SELECT jsonb_agg(to_jsonb(x) ORDER BY x."id") FROM (
      SELECT "id","userId","businessId","googleAccountId","expiresAt","scope","createdAt","updatedAt"
      FROM public."GoogleConnection" WHERE "businessId" = p_business_id
    ) x), '[]'::JSONB)
  )
  INTO export_data;

  PERFORM set_config('app.admin_business_id', '', TRUE);
  IF export_data->'business' IS NULL OR export_data->'business' = 'null'::JSONB THEN
    RETURN NULL;
  END IF;
  RETURN export_data;
EXCEPTION WHEN OTHERS THEN
  PERFORM set_config('app.admin_business_id', '', TRUE);
  RAISE;
END;
$function$;
ALTER FUNCTION private.get_admin_business_export(TEXT) OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.get_admin_business_export(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.get_admin_business_export(TEXT) TO repute_app_runtime;

         OR jsonb_typeof(v_payload->'customer_phone_hash_version') IS DISTINCT FROM 'string'
         OR v_payload->>'customer_phone_hash_version' !~ '^[a-zA-Z0-9][a-zA-Z0-9._-]{0,31} IS DISTINCT FROM 'string'
         OR COALESCE(v_payload->>'order_id', '') = ''
         OR jsonb_typeof(v_payload->'interaction_id') IS DISTINCT FROM 'string'
         OR COALESCE(v_payload->>'interaction_id', '') = ''
       ) THEN
      RETURN NULL;
    END IF;

  END IF;

  v_key_id := v_payload->>'kid';
  v_issued_at := (v_payload->>'iat')::BIGINT;
  v_expires_at := (v_payload->>'exp')::BIGINT;
  v_now := floor(extract(epoch FROM statement_timestamp()))::BIGINT;

  IF v_issued_at > v_now + 5
     OR v_expires_at <= v_now
     OR v_expires_at <= v_issued_at
     OR v_expires_at - v_issued_at > 60 THEN
    RETURN NULL;
  END IF;

  SELECT secret
    INTO v_secret
    FROM private.request_signing_keys
   WHERE key_id = v_key_id AND enabled = TRUE;

  IF v_secret IS NULL THEN
    RETURN NULL;
  END IF;

  v_expected_signature := encode(
    extensions.hmac(v_payload_segment, v_secret, 'sha256'),
    'hex'
  );

  IF NOT private.constant_time_text_equal(v_expected_signature, v_parts[2]) THEN
    RETURN NULL;
  END IF;

  IF v_actor_type = 'worker' THEN
    SELECT allowed_scopes
      INTO v_worker_allowed_scopes
      FROM private.worker_identity_keys
     WHERE key_id = v_key_id
       AND worker_name = v_payload->>'worker'
       AND enabled = TRUE;
    IF v_worker_allowed_scopes IS NULL
       OR NOT (ARRAY(SELECT jsonb_array_elements_text(v_payload->'scopes')) <@ v_worker_allowed_scopes) THEN
      RETURN NULL;
    END IF;
  END IF;

  RETURN v_payload;
EXCEPTION
  WHEN OTHERS THEN
    RETURN NULL;
END;
$function$;

GRANT CREATE ON SCHEMA private TO rls_context_owner;
ALTER FUNCTION private.assertion_claims() OWNER TO rls_context_owner;
REVOKE CREATE ON SCHEMA private FROM rls_context_owner;
REVOKE ALL ON FUNCTION private.assertion_claims() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.assertion_claims() TO repute_app_runtime;

-- Session access remains invoker-scoped: the runtime role can see only the
-- session matching the signed subject. The helper owner does not bypass RLS.
ALTER TABLE public."Session" ENABLE ROW LEVEL SECURITY;
GRANT SELECT ON public."Session" TO repute_app_runtime, rls_context_owner;
CREATE POLICY session_read_signed_subject
  ON public."Session"
  FOR SELECT TO repute_app_runtime
  USING (
    private.assertion_claims()->>'actor_type' = 'user'
    AND "userId" = (private.assertion_claims()->>'sub')
    AND "id" IN (SELECT jsonb_array_elements_text(private.assertion_claims()->'sids'))
  );
CREATE POLICY session_read_for_context_owner
  ON public."Session"
  FOR SELECT TO rls_context_owner
  USING (
    current_user = 'rls_context_owner'
    AND (
      (
        "userId" = private.assertion_claims()->>'sub'
        AND "id" IN (SELECT jsonb_array_elements_text(private.assertion_claims()->'sids'))
      )
      OR "tokenHash" = current_setting('app.session_bootstrap_token_hash', TRUE)
    )
  );

GRANT DELETE ON public."Session" TO rls_context_owner;

CREATE OR REPLACE FUNCTION private.lookup_session_identity(p_token_hash TEXT)
RETURNS TABLE(user_id TEXT, session_id TEXT, expires_at TIMESTAMP(3))
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
BEGIN
  PERFORM set_config('app.session_bootstrap_token_hash', p_token_hash, TRUE);
  RETURN QUERY
    SELECT s."userId", s."id", s."expiresAt"
      FROM public."Session" s
     WHERE s."tokenHash" = p_token_hash
       AND s."expiresAt" > statement_timestamp()
     LIMIT 1;
END;
$function$;

GRANT CREATE ON SCHEMA private TO rls_context_owner;
ALTER FUNCTION private.lookup_session_identity(TEXT) OWNER TO rls_context_owner;
REVOKE CREATE ON SCHEMA private FROM rls_context_owner;
REVOKE ALL ON FUNCTION private.lookup_session_identity(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.lookup_session_identity(TEXT) TO repute_app_runtime;

CREATE OR REPLACE FUNCTION private.current_request_user_id()
RETURNS TEXT
LANGUAGE SQL
STABLE
SET search_path = pg_catalog, private, public
AS $function$
  SELECT s."userId"
    FROM public."Session" s
   WHERE private.assertion_claims()->>'actor_type' = 'user'
     AND s."id" IN (SELECT jsonb_array_elements_text(private.assertion_claims()->'sids'))
     AND s."userId" = (private.assertion_claims()->>'sub')
     AND s."expiresAt" > statement_timestamp()
   LIMIT 1
$function$;

REVOKE ALL ON FUNCTION private.current_request_user_id() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.current_request_user_id() TO repute_app_runtime;

CREATE OR REPLACE FUNCTION private.current_worker_name()
RETURNS TEXT
LANGUAGE SQL
STABLE
SET search_path = pg_catalog, private
AS $function$
  SELECT CASE WHEN claims->>'actor_type' = 'worker' THEN claims->>'worker' ELSE NULL END
    FROM (SELECT private.assertion_claims() AS claims) verified
$function$;

CREATE OR REPLACE FUNCTION private.worker_has_scope(p_scope TEXT)
RETURNS BOOLEAN
LANGUAGE SQL
STABLE
SET search_path = pg_catalog, private
AS $function$
  SELECT COALESCE(
    claims->>'actor_type' = 'worker'
    AND EXISTS (
      SELECT 1
        FROM jsonb_array_elements_text(claims->'scopes') AS allowed(scope)
       WHERE allowed.scope = p_scope
    ),
    FALSE
  )
    FROM (SELECT private.assertion_claims() AS claims) verified
$function$;

REVOKE ALL ON FUNCTION private.current_worker_name() FROM PUBLIC;
REVOKE ALL ON FUNCTION private.worker_has_scope(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.current_worker_name() TO repute_app_runtime;
GRANT EXECUTE ON FUNCTION private.worker_has_scope(TEXT) TO repute_app_runtime;

CREATE OR REPLACE FUNCTION private.current_public_scope()
RETURNS TEXT
LANGUAGE SQL
STABLE
SET search_path = pg_catalog, private
AS $function$
  SELECT CASE WHEN claims->>'actor_type' = 'public' THEN claims->>'public_scope' ELSE NULL END
    FROM (SELECT private.assertion_claims() AS claims) verified
$function$;

CREATE OR REPLACE FUNCTION private.current_public_qr_id()
RETURNS TEXT
LANGUAGE SQL
STABLE
SET search_path = pg_catalog, private
AS $function$
  SELECT CASE WHEN claims->>'actor_type' = 'public' THEN claims->>'qr_id' ELSE NULL END
    FROM (SELECT private.assertion_claims() AS claims) verified
$function$;

CREATE OR REPLACE FUNCTION private.current_public_business_id()
RETURNS TEXT
LANGUAGE SQL
STABLE
SET search_path = pg_catalog, private
AS $function$
  SELECT CASE WHEN claims->>'actor_type' = 'public' THEN claims->>'business_id' ELSE NULL END
    FROM (SELECT private.assertion_claims() AS claims) verified
$function$;

CREATE OR REPLACE FUNCTION private.current_public_menu_id()
RETURNS TEXT
LANGUAGE SQL
STABLE
SET search_path = pg_catalog, private
AS $function$
  SELECT CASE WHEN claims->>'actor_type' = 'public' THEN claims->>'menu_id' ELSE NULL END
    FROM (SELECT private.assertion_claims() AS claims) verified
$function$;

REVOKE ALL ON FUNCTION private.current_public_scope() FROM PUBLIC;
REVOKE ALL ON FUNCTION private.current_public_qr_id() FROM PUBLIC;
REVOKE ALL ON FUNCTION private.current_public_business_id() FROM PUBLIC;
CREATE OR REPLACE FUNCTION private.current_public_customer_phone_hash()
RETURNS TEXT
LANGUAGE SQL
STABLE
SET search_path = pg_catalog, private
AS $function$
  SELECT CASE WHEN claims->>'actor_type' = 'public' THEN claims->>'customer_phone_hash' ELSE NULL END
    FROM (SELECT private.assertion_claims() AS claims) verified
$function$;

REVOKE ALL ON FUNCTION private.current_public_menu_id() FROM PUBLIC;
REVOKE ALL ON FUNCTION private.current_public_customer_phone_hash() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.current_public_scope() TO repute_app_runtime;
GRANT EXECUTE ON FUNCTION private.current_public_qr_id() TO repute_app_runtime;
GRANT EXECUTE ON FUNCTION private.current_public_business_id() TO repute_app_runtime;
GRANT EXECUTE ON FUNCTION private.current_public_menu_id() TO repute_app_runtime;
GRANT EXECUTE ON FUNCTION private.current_public_customer_phone_hash() TO repute_app_runtime;

CREATE OR REPLACE FUNCTION private.current_public_order_id()
RETURNS TEXT
LANGUAGE SQL
STABLE
SET search_path = pg_catalog, private
AS $function$
  SELECT CASE WHEN claims->>'actor_type' = 'public' AND claims->>'public_scope' = 'public_order'
    THEN claims->>'order_id' ELSE NULL END
    FROM (SELECT private.assertion_claims() AS claims) verified
$function$;

CREATE OR REPLACE FUNCTION private.current_public_interaction_id()
RETURNS TEXT
LANGUAGE SQL
STABLE
SET search_path = pg_catalog, private
AS $function$
  SELECT CASE WHEN claims->>'actor_type' = 'public' AND claims->>'public_scope' = 'public_order'
    THEN claims->>'interaction_id' ELSE NULL END
    FROM (SELECT private.assertion_claims() AS claims) verified
$function$;

CREATE OR REPLACE FUNCTION private.current_public_menu_ids()
RETURNS TEXT[]
LANGUAGE SQL
STABLE
SET search_path = pg_catalog, private
AS $function$
  SELECT CASE
    WHEN claims->>'actor_type' = 'public' AND claims->>'public_scope' = 'public_order'
      THEN ARRAY(SELECT jsonb_array_elements_text(claims->'menu_ids'))
    ELSE ARRAY[]::TEXT[]
  END
    FROM (SELECT private.assertion_claims() AS claims) verified
$function$;

REVOKE ALL ON FUNCTION private.current_public_menu_ids() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.current_public_menu_ids() TO repute_app_runtime;

REVOKE ALL ON FUNCTION private.current_public_order_id() FROM PUBLIC;
REVOKE ALL ON FUNCTION private.current_public_interaction_id() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.current_public_order_id() TO repute_app_runtime;
GRANT EXECUTE ON FUNCTION private.current_public_interaction_id() TO repute_app_runtime;

-- Minimal RLS-protected table proving that a raw user-id GUC cannot grant access.
CREATE TABLE public.rls_test_resource (
  id TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL,
  body TEXT NOT NULL
);
ALTER TABLE public.rls_test_resource ENABLE ROW LEVEL SECURITY;
CREATE POLICY rls_test_resource_owner_select
  ON public.rls_test_resource
  FOR SELECT TO repute_app_runtime
  USING (owner_user_id = private.current_request_user_id());
CREATE POLICY rls_test_resource_owner_insert
  ON public.rls_test_resource
  FOR INSERT TO repute_app_runtime
  WITH CHECK (owner_user_id = private.current_request_user_id());
GRANT SELECT, INSERT ON public.rls_test_resource TO repute_app_runtime;

-- Worker-only queue/resource table proves signed worker allowlists.
CREATE TABLE public.rls_test_worker_resource (
  id TEXT PRIMARY KEY,
  worker_name TEXT NOT NULL,
  body TEXT NOT NULL
);
ALTER TABLE public.rls_test_worker_resource ENABLE ROW LEVEL SECURITY;
CREATE POLICY rls_test_worker_resource_select
  ON public.rls_test_worker_resource
  FOR SELECT TO repute_app_runtime
  USING (
    worker_name = private.current_worker_name()
    AND private.worker_has_scope('TrialReminderDelivery')
  );
CREATE POLICY rls_test_worker_resource_insert
  ON public.rls_test_worker_resource
  FOR INSERT TO repute_app_runtime
  WITH CHECK (
    worker_name = private.current_worker_name()
    AND private.worker_has_scope('TrialReminderDelivery')
  );
GRANT SELECT, INSERT ON public.rls_test_worker_resource TO repute_app_runtime;
 
-- Announcement publisher has a separate table/action proof, not just a scope
-- claim check. Its policy is independent from the trial-reminder queue above.
CREATE TABLE public.rls_test_announcement_resource (
  id TEXT PRIMARY KEY,
  worker_name TEXT NOT NULL,
  body TEXT NOT NULL
);
ALTER TABLE public.rls_test_announcement_resource ENABLE ROW LEVEL SECURITY;
CREATE POLICY rls_test_announcement_resource_select
  ON public.rls_test_announcement_resource
  FOR SELECT TO repute_app_runtime
  USING (
    worker_name = private.current_worker_name()
    AND private.worker_has_scope('AdminAnnouncement')
  );
CREATE POLICY rls_test_announcement_resource_insert
  ON public.rls_test_announcement_resource
  FOR INSERT TO repute_app_runtime
  WITH CHECK (
    worker_name = private.current_worker_name()
    AND private.worker_has_scope('AdminAnnouncement')
  );
GRANT SELECT, INSERT ON public.rls_test_announcement_resource TO repute_app_runtime;

-- Platform trial alert scan is a read-only worker capability. Push recipient
-- selection and outbox insertion remain outside this worker's database scope.
CREATE TABLE public.rls_test_platform_trial_resource (
  id TEXT PRIMARY KEY,
  worker_name TEXT NOT NULL,
  body TEXT NOT NULL
);
ALTER TABLE public.rls_test_platform_trial_resource ENABLE ROW LEVEL SECURITY;
CREATE POLICY rls_test_platform_trial_resource_select
  ON public.rls_test_platform_trial_resource
  FOR SELECT TO repute_app_runtime
  USING (
    worker_name = private.current_worker_name()
    AND private.worker_has_scope('PlatformTrialAlertScan')
  );
GRANT SELECT ON public.rls_test_platform_trial_resource TO repute_app_runtime;

-- Admin push delivery may read/update its delivery outbox, but it cannot
-- create arbitrary outbox entries or edit/delete push subscriptions.
CREATE TABLE public.rls_test_admin_push_delivery_resource (
  id TEXT PRIMARY KEY,
  worker_name TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  endpoint TEXT NOT NULL,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  payload TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING',
  attempts INTEGER NOT NULL DEFAULT 0,
  "lastError" TEXT,
  "acceptedAt" TIMESTAMP(3),
  "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
ALTER TABLE public.rls_test_admin_push_delivery_resource ENABLE ROW LEVEL SECURITY;
CREATE POLICY rls_test_admin_push_delivery_select
  ON public.rls_test_admin_push_delivery_resource
  FOR SELECT TO repute_app_runtime
  USING (
    worker_name = private.current_worker_name()
    AND private.worker_has_scope('AdminPushDelivery')
  );
CREATE POLICY rls_test_admin_push_delivery_update
  ON public.rls_test_admin_push_delivery_resource
  FOR UPDATE TO repute_app_runtime
  USING (
    worker_name = private.current_worker_name()
    AND private.worker_has_scope('AdminPushDelivery')
  )
  WITH CHECK (
    worker_name = private.current_worker_name()
    AND private.worker_has_scope('AdminPushDelivery')
  );
GRANT SELECT ("id","worker_name","userId","endpoint","p256dh","auth","payload","status","attempts"), UPDATE ("status","attempts","lastError","acceptedAt","nextAttemptAt","updatedAt") ON public.rls_test_admin_push_delivery_resource TO repute_app_runtime;

CREATE TABLE public.rls_test_admin_push_subscription_resource (
  id TEXT PRIMARY KEY,
  endpoint TEXT NOT NULL
);
ALTER TABLE public.rls_test_admin_push_subscription_resource ENABLE ROW LEVEL SECURITY;
CREATE POLICY rls_test_admin_push_subscription_delete
  ON public.rls_test_admin_push_subscription_resource
  FOR DELETE TO repute_app_runtime
  USING (
    private.current_worker_name() = 'admin_push_delivery'
    AND private.worker_has_scope('AdminPushSubscriptionCleanup')
    AND EXISTS (
      SELECT 1
        FROM public.rls_test_admin_push_delivery_resource AS delivery
       WHERE delivery.endpoint = rls_test_admin_push_subscription_resource.endpoint
         AND delivery.status = 'EXPIRED'
         AND delivery.worker_name = private.current_worker_name()
    )
  );
CREATE POLICY rls_test_admin_push_subscription_identity
  ON public.rls_test_admin_push_subscription_resource
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_worker_name() = 'admin_push_delivery'
    AND private.worker_has_scope('AdminPushSubscriptionCleanup')
    AND EXISTS (
      SELECT 1
        FROM public.rls_test_admin_push_delivery_resource AS delivery
       WHERE delivery.endpoint = rls_test_admin_push_subscription_resource.endpoint
         AND delivery.status = 'EXPIRED'
         AND delivery.worker_name = private.current_worker_name()
    )
  );
GRANT SELECT (endpoint), DELETE ON public.rls_test_admin_push_subscription_resource TO repute_app_runtime;

-- Apply the same worker boundary to the real Admin push tables created by
-- migrations, so the test proves production-shaped columns and query paths.
ALTER TABLE public."AdminPushDelivery" ENABLE ROW LEVEL SECURITY;
CREATE POLICY admin_push_delivery_worker_select
  ON public."AdminPushDelivery"
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_worker_name() = 'admin_push_delivery'
    AND private.worker_has_scope('AdminPushDelivery')
  );
CREATE POLICY admin_push_delivery_worker_update
  ON public."AdminPushDelivery"
  FOR UPDATE TO repute_app_runtime
  USING (
    private.current_worker_name() = 'admin_push_delivery'
    AND private.worker_has_scope('AdminPushDelivery')
  )
  WITH CHECK (
    private.current_worker_name() = 'admin_push_delivery'
    AND private.worker_has_scope('AdminPushDelivery')
  );
GRANT SELECT ("id","userId","endpoint","p256dh","auth","payload","status","attempts","nextAttemptAt","createdAt","updatedAt"),
      UPDATE ("status","attempts","lastError","acceptedAt","nextAttemptAt","updatedAt")
  ON public."AdminPushDelivery" TO repute_app_runtime;

ALTER TABLE public."AdminPushSubscription" ENABLE ROW LEVEL SECURITY;
CREATE POLICY admin_push_subscription_expired_select
  ON public."AdminPushSubscription"
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_worker_name() = 'admin_push_delivery'
    AND private.worker_has_scope('AdminPushSubscriptionCleanup')
    AND EXISTS (
      SELECT 1
        FROM public."AdminPushDelivery" AS delivery
       WHERE delivery."endpoint" = public."AdminPushSubscription"."endpoint"
         AND delivery."status" = 'EXPIRED'
    )
  );
CREATE POLICY admin_push_subscription_expired_delete
  ON public."AdminPushSubscription"
  FOR DELETE TO repute_app_runtime
  USING (
    private.current_worker_name() = 'admin_push_delivery'
    AND private.worker_has_scope('AdminPushSubscriptionCleanup')
    AND EXISTS (
      SELECT 1
        FROM public."AdminPushDelivery" AS delivery
       WHERE delivery."endpoint" = public."AdminPushSubscription"."endpoint"
         AND delivery."status" = 'EXPIRED'
    )
  );
GRANT SELECT ("endpoint"), DELETE ON public."AdminPushSubscription" TO repute_app_runtime;


-- A separate worker may fan out Admin push events, but only to active Admins
-- with enabled subscriptions. It cannot inspect or mutate the delivery outbox.
CREATE POLICY admin_push_enqueue_access_select
  ON public."AdminAccess"
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_worker_name() = 'admin_push_enqueue'
    AND private.worker_has_scope('AdminPushEnqueue')
    AND "isActive" = TRUE
    AND "role" IN ('ADMIN','SUPER_ADMIN')
  );
GRANT SELECT ("userId","isActive","role")
  ON public."AdminAccess" TO repute_app_runtime;

CREATE POLICY admin_push_enqueue_subscription_select
  ON public."AdminPushSubscription"
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_worker_name() = 'admin_push_enqueue'
    AND private.worker_has_scope('AdminPushEnqueue')
    AND "enabled" = TRUE
  );
GRANT SELECT ("userId","endpoint","p256dh","auth","enabled")
  ON public."AdminPushSubscription" TO repute_app_runtime;

CREATE OR REPLACE FUNCTION private.admin_push_enqueue_recipient_allowed(
  p_user_id TEXT,
  p_endpoint TEXT,
  p_p256dh TEXT,
  p_auth TEXT
)
RETURNS BOOLEAN
LANGUAGE SQL
STABLE
SET search_path = pg_catalog
AS $function$
  SELECT private.current_worker_name() = 'admin_push_enqueue'
     AND private.worker_has_scope('AdminPushEnqueue')
     AND EXISTS (
       SELECT 1
         FROM public."AdminPushSubscription" AS subscription
         JOIN public."AdminAccess" AS access
           ON access."userId" = subscription."userId"
        WHERE subscription."userId" = p_user_id
          AND subscription."endpoint" = p_endpoint
          AND subscription."p256dh" = p_p256dh
          AND subscription."auth" = p_auth
          AND subscription."enabled" = TRUE
          AND access."isActive" = TRUE
          AND access."role" IN ('ADMIN','SUPER_ADMIN')
     )
$function$;
REVOKE ALL ON FUNCTION private.admin_push_enqueue_recipient_allowed(TEXT,TEXT,TEXT,TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.admin_push_enqueue_recipient_allowed(TEXT,TEXT,TEXT,TEXT) TO repute_app_runtime;

CREATE POLICY admin_push_enqueue_delivery_insert
  ON public."AdminPushDelivery"
  FOR INSERT TO repute_app_runtime
  WITH CHECK (
    private.admin_push_enqueue_recipient_allowed("userId","endpoint","p256dh","auth")
    AND "status" = 'PENDING'
    AND "attempts" = 0
    AND "lastError" IS NULL
    AND "acceptedAt" IS NULL
  );
GRANT INSERT ("id","eventKey","userId","endpoint","p256dh","auth","payload")
  ON public."AdminPushDelivery" TO repute_app_runtime;
GRANT SELECT ("eventKey","endpoint","userId","p256dh","auth","status","attempts","lastError","acceptedAt")
  ON public."AdminPushDelivery" TO repute_app_runtime;
-- ON CONFLICT needs SELECT on its unique-key columns; RLS still hides all rows.
GRANT SELECT ("eventKey","endpoint","userId","p256dh","auth")
  ON public."AdminPushDelivery" TO repute_app_runtime;


-- Minimal production-shaped review-sync tables for the disposable policy proof.
ALTER TABLE public."BusinessMember"
  ADD COLUMN IF NOT EXISTS "userId" TEXT,
  ADD COLUMN IF NOT EXISTS "businessId" TEXT,
  ADD COLUMN IF NOT EXISTS "role" TEXT,
  ADD COLUMN IF NOT EXISTS "permissions" JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE public."Notification"
  ADD COLUMN IF NOT EXISTS "userId" TEXT,
  ADD COLUMN IF NOT EXISTS "type" TEXT,
  ADD COLUMN IF NOT EXISTS "title" TEXT,
  ADD COLUMN IF NOT EXISTS "message" TEXT,
  ADD COLUMN IF NOT EXISTS "readAt" TIMESTAMP(3);

CREATE TABLE IF NOT EXISTS public."GoogleConnection" (
  "id" TEXT PRIMARY KEY,
  "userId" TEXT NOT NULL,
  "businessId" TEXT,
  "googleAccountId" TEXT,
  "accessTokenEnc" TEXT NOT NULL,
  "refreshTokenEnc" TEXT,
  "expiresAt" TIMESTAMP(3),
  "scope" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS public."Location" (
  "id" TEXT PRIMARY KEY,
  "businessId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "address" TEXT,
  "googleLocationId" TEXT,
  "googleAccountId" TEXT,
  "lastReviewSyncAt" TIMESTAMP(3)
);
CREATE TABLE IF NOT EXISTS public."Review" (
  "id" TEXT PRIMARY KEY,
  "businessId" TEXT NOT NULL,
  "locationId" TEXT,
  "googleReviewId" TEXT,
  "authorName" TEXT NOT NULL,
  "rating" INTEGER NOT NULL,
  "text" TEXT,
  "sentiment" TEXT,
  "topics" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  "source" TEXT NOT NULL DEFAULT 'MANUAL',
  "replyStatus" TEXT NOT NULL DEFAULT 'DRAFT',
  "replyState" TEXT,
  "policyViolation" TEXT,
  "reviewReplyUrl" TEXT,
  "googleUpdatedAt" TIMESTAMP(3),
  "syncedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS public."ReviewSyncLog" (
  "id" TEXT PRIMARY KEY,
  "businessId" TEXT NOT NULL,
  "locationId" TEXT,
  "status" TEXT NOT NULL,
  "provider" TEXT NOT NULL DEFAULT 'GOOGLE',
  "imported" INTEGER NOT NULL DEFAULT 0,
  "updated" INTEGER NOT NULL DEFAULT 0,
  "error" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);



CREATE OR REPLACE FUNCTION private.trial_reminder_is_due(p_trial_ends_at TIMESTAMP(3))
RETURNS BOOLEAN
LANGUAGE SQL
STABLE
SET search_path = pg_catalog
AS $function$
  SELECT p_trial_ends_at IS NOT NULL
     AND (
       (p_trial_ends_at AT TIME ZONE 'UTC') <= CURRENT_TIMESTAMP
       OR (
         (((p_trial_ends_at AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata')::date
           - (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::date) IN (0,1,2,4)
       )
     )
$function$;
REVOKE ALL ON FUNCTION private.trial_reminder_is_due(TIMESTAMP(3)) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.trial_reminder_is_due(TIMESTAMP(3)) TO repute_app_runtime;

-- Trial reminder worker uses a narrow subscription/member/notification path.
ALTER TABLE public."Subscription"
  ADD COLUMN IF NOT EXISTS "businessId" TEXT,
  ADD COLUMN IF NOT EXISTS "status" TEXT,
  ADD COLUMN IF NOT EXISTS "trialEndsAt" TIMESTAMP(3);

ALTER TABLE public."Subscription" ENABLE ROW LEVEL SECURITY;
CREATE POLICY trial_reminder_subscription_select
  ON public."Subscription"
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_worker_name() = 'trial_reminder'
    AND private.worker_has_scope('TrialReminderDelivery')
    AND "status" = 'TRIAL'
    AND private.trial_reminder_is_due("trialEndsAt")
  );
GRANT SELECT ("businessId","status","trialEndsAt")
  ON public."Subscription" TO repute_app_runtime;

CREATE POLICY trial_reminder_business_member_select
  ON public."BusinessMember"
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_worker_name() = 'trial_reminder'
    AND private.worker_has_scope('TrialReminderDelivery')
    AND "role" = 'OWNER'
    AND EXISTS (
      SELECT 1 FROM public."Subscription" AS subscription
       WHERE subscription."businessId" = public."BusinessMember"."businessId"
         AND subscription."status" = 'TRIAL'
         AND private.trial_reminder_is_due(subscription."trialEndsAt")
    )
  );
GRANT SELECT ("userId","businessId","role")
  ON public."BusinessMember" TO repute_app_runtime;

ALTER TABLE public."TrialReminderDelivery" ENABLE ROW LEVEL SECURITY;
CREATE POLICY trial_reminder_delivery_select
  ON public."TrialReminderDelivery"
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_worker_name() = 'trial_reminder'
    AND private.worker_has_scope('TrialReminderDelivery')
    AND "reminderKey" IN ('TRIAL_D4','TRIAL_D2','TRIAL_D1','TRIAL_D0','TRIAL_EXPIRED')
    AND EXISTS (
      SELECT 1 FROM public."Subscription" AS subscription
       WHERE subscription."businessId" = public."TrialReminderDelivery"."businessId"
         AND subscription."status" = 'TRIAL'
         AND private.trial_reminder_is_due(subscription."trialEndsAt")
    )
  );
CREATE POLICY trial_reminder_delivery_insert
  ON public."TrialReminderDelivery"
  FOR INSERT TO repute_app_runtime
  WITH CHECK (
    private.current_worker_name() = 'trial_reminder'
    AND private.worker_has_scope('TrialReminderDelivery')
    AND "reminderKey" IN ('TRIAL_D4','TRIAL_D2','TRIAL_D1','TRIAL_D0','TRIAL_EXPIRED')
    AND EXISTS (
      SELECT 1 FROM public."Subscription" AS subscription
       WHERE subscription."businessId" = public."TrialReminderDelivery"."businessId"
         AND subscription."status" = 'TRIAL'
         AND private.trial_reminder_is_due(subscription."trialEndsAt")
    )
  );
GRANT SELECT ("businessId","reminderKey"),
      INSERT ("businessId","reminderKey")
  ON public."TrialReminderDelivery" TO repute_app_runtime;

CREATE POLICY trial_reminder_notification_insert
  ON public."Notification"
  FOR INSERT TO repute_app_runtime
  WITH CHECK (
    private.current_worker_name() = 'trial_reminder'
    AND private.worker_has_scope('TrialReminderDelivery')
    AND "type" = 'TRIAL_REMINDER'
    AND "businessId" IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM public."BusinessMember" AS member
       WHERE member."businessId" = public."Notification"."businessId"
         AND member."userId" = public."Notification"."userId"
         AND member."role" = 'OWNER'
    )
    AND EXISTS (
      SELECT 1 FROM public."Subscription" AS subscription
       WHERE subscription."businessId" = public."Notification"."businessId"
         AND subscription."status" = 'TRIAL'
         AND private.trial_reminder_is_due(subscription."trialEndsAt")
    )
  );
GRANT INSERT ("id","userId","businessId","type","title","message","createdAt")
  ON public."Notification" TO repute_app_runtime;


-- Announcement publisher audience lookup columns and PlanRequest fixture.
ALTER TABLE public."Business"
  ADD COLUMN IF NOT EXISTS "type" TEXT,
  ADD COLUMN IF NOT EXISTS "name" TEXT,
  ADD COLUMN IF NOT EXISTS "slug" TEXT,
  ADD COLUMN IF NOT EXISTS "logoUrl" TEXT,
  ADD COLUMN IF NOT EXISTS "phone" TEXT,
  ADD COLUMN IF NOT EXISTS "website" TEXT,
  ADD COLUMN IF NOT EXISTS "isOpen" BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS "adminFeatureFlags" JSONB,
  ADD COLUMN IF NOT EXISTS "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE public."Subscription"
  ADD COLUMN IF NOT EXISTS "plan" TEXT,
  ADD COLUMN IF NOT EXISTS "monthlyPrice" NUMERIC(10,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "billingInterval" TEXT NOT NULL DEFAULT 'MONTH',
  ADD COLUMN IF NOT EXISTS "currentPeriodEnd" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "trialStartedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "trialEndsAt" TIMESTAMP(3);
CREATE TABLE IF NOT EXISTS public."PlanRequest" (
  "id" TEXT PRIMARY KEY,
  "businessId" TEXT NOT NULL,
  "isCustom" BOOLEAN NOT NULL DEFAULT FALSE,
  "status" TEXT NOT NULL DEFAULT 'PENDING'
);
ALTER TABLE public."PlanRequest"
  ADD COLUMN IF NOT EXISTS "businessId" TEXT,
  ADD COLUMN IF NOT EXISTS "planCode" TEXT,
  ADD COLUMN IF NOT EXISTS "planName" TEXT,
  ADD COLUMN IF NOT EXISTS "price" NUMERIC(10,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "billingInterval" TEXT NOT NULL DEFAULT 'MONTH',
  ADD COLUMN IF NOT EXISTS "paymentStatus" TEXT NOT NULL DEFAULT 'MANUAL',
  ADD COLUMN IF NOT EXISTS "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  ADD COLUMN IF NOT EXISTS "approvedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "rejectedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "isCustom" BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS "status" TEXT NOT NULL DEFAULT 'PENDING';

-- Announcement publisher may read due announcements and update publication state only.
ALTER TABLE public."AdminAnnouncement" ENABLE ROW LEVEL SECURITY;
CREATE POLICY announcement_publisher_select
  ON public."AdminAnnouncement"
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_worker_name() = 'announcement_publisher'
    AND private.worker_has_scope('AdminAnnouncement')
  );
CREATE POLICY announcement_publisher_update
  ON public."AdminAnnouncement"
  FOR UPDATE TO repute_app_runtime
  USING (
    private.current_worker_name() = 'announcement_publisher'
    AND private.worker_has_scope('AdminAnnouncement')
    AND "status" IN ('SCHEDULED','PUBLISHED')
  )
  WITH CHECK (
    private.current_worker_name() = 'announcement_publisher'
    AND private.worker_has_scope('AdminAnnouncement')
    AND "status" IN ('PUBLISHED','EXPIRED')
  );
GRANT SELECT ("id","status","publishAt","expiresAt","audience","businessIds","title","message","publishedAt"),
      UPDATE ("status","publishedAt","updatedAt")
  ON public."AdminAnnouncement" TO repute_app_runtime;

ALTER TABLE public."Business" ENABLE ROW LEVEL SECURITY;
CREATE POLICY announcement_publisher_business_select
  ON public."Business"
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_worker_name() = 'announcement_publisher'
    AND private.worker_has_scope('AdminAnnouncement')
  );
GRANT SELECT ("id","type") ON public."Business" TO repute_app_runtime;

CREATE POLICY announcement_publisher_subscription_select
  ON public."Subscription"
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_worker_name() = 'announcement_publisher'
    AND private.worker_has_scope('AdminAnnouncement')
  );
GRANT SELECT ("businessId","status","trialEndsAt","currentPeriodEnd")
  ON public."Subscription" TO repute_app_runtime;

ALTER TABLE public."PlanRequest" ENABLE ROW LEVEL SECURITY;
CREATE POLICY announcement_publisher_plan_request_select
  ON public."PlanRequest"
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_worker_name() = 'announcement_publisher'
    AND private.worker_has_scope('AdminAnnouncement')
  );
GRANT SELECT ("businessId","isCustom","status")
  ON public."PlanRequest" TO repute_app_runtime;

CREATE POLICY announcement_publisher_business_member_select
  ON public."BusinessMember"
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_worker_name() = 'announcement_publisher'
    AND private.worker_has_scope('AdminAnnouncement')
    AND "role" = 'OWNER'
  );

CREATE POLICY announcement_publisher_notification_select
  ON public."Notification"
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_worker_name() = 'announcement_publisher'
    AND private.worker_has_scope('AdminAnnouncement')
    AND "type" LIKE 'ANNOUNCEMENT:%'
  );
CREATE POLICY announcement_publisher_notification_insert
  ON public."Notification"
  FOR INSERT TO repute_app_runtime
  WITH CHECK (
    private.current_worker_name() = 'announcement_publisher'
    AND private.worker_has_scope('AdminAnnouncement')
    AND "type" LIKE 'ANNOUNCEMENT:%'
    AND "businessId" IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM public."BusinessMember" AS member
       WHERE member."businessId" = public."Notification"."businessId"
         AND member."userId" = public."Notification"."userId"
         AND member."role" = 'OWNER'
    )
  );
GRANT SELECT ("type","userId","businessId"),
      INSERT ("id","userId","businessId","type","title","message","createdAt")
  ON public."Notification" TO repute_app_runtime;

-- Platform trial alert scan is read-only and sees only trials ending within 24 hours.
CREATE POLICY platform_trial_alert_subscription_select
  ON public."Subscription"
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_worker_name() = 'platform_trial_alert'
    AND private.worker_has_scope('PlatformTrialAlertScan')
    AND "status" = 'TRIAL'
    AND "trialEndsAt" > CURRENT_TIMESTAMP
    AND "trialEndsAt" <= CURRENT_TIMESTAMP + INTERVAL '24 hours'
  );
GRANT SELECT ("businessId","status","trialEndsAt")
  ON public."Subscription" TO repute_app_runtime;

CREATE POLICY platform_trial_alert_business_select
  ON public."Business"
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_worker_name() = 'platform_trial_alert'
    AND private.worker_has_scope('PlatformTrialAlertScan')
    AND EXISTS (
      SELECT 1
        FROM public."Subscription" AS subscription
       WHERE subscription."businessId" = public."Business"."id"
         AND subscription."status" = 'TRIAL'
         AND subscription."trialEndsAt" > CURRENT_TIMESTAMP
         AND subscription."trialEndsAt" <= CURRENT_TIMESTAMP + INTERVAL '24 hours'
    )
  );
GRANT SELECT ("id","name") ON public."Business" TO repute_app_runtime;

-- Review sync worker: tenant relationships and column-level capabilities.
ALTER TABLE public."Location" ENABLE ROW LEVEL SECURITY;
CREATE POLICY review_sync_location_select
  ON public."Location"
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_worker_name() = 'review_sync'
    AND private.worker_has_scope('ReviewSync')
    AND "googleLocationId" IS NOT NULL
    AND "googleAccountId" IS NOT NULL
  );
CREATE POLICY review_sync_location_update
  ON public."Location"
  FOR UPDATE TO repute_app_runtime
  USING (
    private.current_worker_name() = 'review_sync'
    AND private.worker_has_scope('ReviewSync')
    AND "googleLocationId" IS NOT NULL
    AND "googleAccountId" IS NOT NULL
  )
  WITH CHECK (
    private.current_worker_name() = 'review_sync'
    AND private.worker_has_scope('ReviewSync')
    AND "googleLocationId" IS NOT NULL
    AND "googleAccountId" IS NOT NULL
  );
GRANT SELECT ("id","businessId","name","googleLocationId","googleAccountId"),
      UPDATE ("lastReviewSyncAt")
  ON public."Location" TO repute_app_runtime;

ALTER TABLE public."BusinessMember" ENABLE ROW LEVEL SECURITY;
CREATE POLICY review_sync_business_member_select
  ON public."BusinessMember"
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_worker_name() = 'review_sync'
    AND private.worker_has_scope('ReviewSync')
    AND EXISTS (
      SELECT 1 FROM public."Location" AS location
       WHERE location."businessId" = public."BusinessMember"."businessId"
         AND location."googleLocationId" IS NOT NULL
         AND location."googleAccountId" IS NOT NULL
    )
  );
GRANT SELECT ("userId","businessId") ON public."BusinessMember" TO repute_app_runtime;

ALTER TABLE public."GoogleConnection" ENABLE ROW LEVEL SECURITY;
CREATE POLICY review_sync_google_connection_select
  ON public."GoogleConnection"
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_worker_name() = 'review_sync'
    AND private.worker_has_scope('ReviewSync')
    AND (
      EXISTS (
        SELECT 1 FROM public."Location" AS location
         WHERE location."businessId" = public."GoogleConnection"."businessId"
           AND location."googleLocationId" IS NOT NULL
           AND location."googleAccountId" IS NOT NULL
      )
      OR (
        public."GoogleConnection"."businessId" IS NULL
        AND EXISTS (
          SELECT 1
            FROM public."BusinessMember" AS member
            JOIN public."Location" AS location
              ON location."businessId" = member."businessId"
           WHERE member."userId" = public."GoogleConnection"."userId"
             AND location."googleLocationId" IS NOT NULL
             AND location."googleAccountId" IS NOT NULL
        )
      )
    )
  );
CREATE POLICY review_sync_google_connection_update
  ON public."GoogleConnection"
  FOR UPDATE TO repute_app_runtime
  USING (
    private.current_worker_name() = 'review_sync'
    AND private.worker_has_scope('ReviewSync')
    AND (
      EXISTS (
        SELECT 1 FROM public."Location" AS location
         WHERE location."businessId" = public."GoogleConnection"."businessId"
           AND location."googleLocationId" IS NOT NULL
           AND location."googleAccountId" IS NOT NULL
      )
      OR (
        public."GoogleConnection"."businessId" IS NULL
        AND EXISTS (
          SELECT 1
            FROM public."BusinessMember" AS member
            JOIN public."Location" AS location
              ON location."businessId" = member."businessId"
           WHERE member."userId" = public."GoogleConnection"."userId"
             AND location."googleLocationId" IS NOT NULL
             AND location."googleAccountId" IS NOT NULL
        )
      )
    )
  )
  WITH CHECK (
    private.current_worker_name() = 'review_sync'
    AND private.worker_has_scope('ReviewSync')
  );
GRANT SELECT ("id","userId","businessId","accessTokenEnc","refreshTokenEnc","expiresAt","createdAt"),
      UPDATE ("accessTokenEnc","expiresAt","updatedAt")
  ON public."GoogleConnection" TO repute_app_runtime;

ALTER TABLE public."Review" ENABLE ROW LEVEL SECURITY;
CREATE POLICY review_sync_review_select
  ON public."Review"
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_worker_name() = 'review_sync'
    AND private.worker_has_scope('ReviewSync')
    AND "locationId" IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM public."Location" AS location
       WHERE location."id" = public."Review"."locationId"
         AND location."businessId" = public."Review"."businessId"
    )
  );
CREATE POLICY review_sync_review_insert
  ON public."Review"
  FOR INSERT TO repute_app_runtime
  WITH CHECK (
    private.current_worker_name() = 'review_sync'
    AND private.worker_has_scope('ReviewSync')
    AND "locationId" IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM public."Location" AS location
       WHERE location."id" = public."Review"."locationId"
         AND location."businessId" = public."Review"."businessId"
    )
  );
CREATE POLICY review_sync_review_update
  ON public."Review"
  FOR UPDATE TO repute_app_runtime
  USING (
    private.current_worker_name() = 'review_sync'
    AND private.worker_has_scope('ReviewSync')
    AND "locationId" IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM public."Location" AS location
       WHERE location."id" = public."Review"."locationId"
         AND location."businessId" = public."Review"."businessId"
    )
  )
  WITH CHECK (
    private.current_worker_name() = 'review_sync'
    AND private.worker_has_scope('ReviewSync')
    AND "locationId" IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM public."Location" AS location
       WHERE location."id" = public."Review"."locationId"
         AND location."businessId" = public."Review"."businessId"
    )
  );
GRANT SELECT ("id","businessId","locationId","googleReviewId"),
      INSERT ("id","businessId","locationId","googleReviewId","authorName","rating","text","source","sentiment","topics","replyState","policyViolation","reviewReplyUrl","googleUpdatedAt","syncedAt"),
      UPDATE ("businessId","locationId","googleReviewId","authorName","rating","text","source","sentiment","topics","replyState","policyViolation","reviewReplyUrl","googleUpdatedAt","syncedAt")
  ON public."Review" TO repute_app_runtime;

ALTER TABLE public."ReviewSyncLog" ENABLE ROW LEVEL SECURITY;
CREATE POLICY review_sync_log_insert
  ON public."ReviewSyncLog"
  FOR INSERT TO repute_app_runtime
  WITH CHECK (
    private.current_worker_name() = 'review_sync'
    AND private.worker_has_scope('ReviewSync')
    AND "locationId" IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM public."Location" AS location
       WHERE location."id" = public."ReviewSyncLog"."locationId"
         AND location."businessId" = public."ReviewSyncLog"."businessId"
    )
  );
GRANT INSERT ("id","businessId","locationId","status","provider","imported","updated","error","createdAt")
  ON public."ReviewSyncLog" TO repute_app_runtime;

ALTER TABLE public."Notification" ENABLE ROW LEVEL SECURITY;
CREATE POLICY review_sync_notification_insert
  ON public."Notification"
  FOR INSERT TO repute_app_runtime
  WITH CHECK (
    private.current_worker_name() = 'review_sync'
    AND private.worker_has_scope('ReviewSync')
    AND "type" = 'NEW_REVIEWS'
    AND "businessId" IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM public."BusinessMember" AS member
       WHERE member."businessId" = public."Notification"."businessId"
         AND member."userId" = public."Notification"."userId"
    )
  );
GRANT INSERT ("id","userId","businessId","type","title","message","createdAt")
  ON public."Notification" TO repute_app_runtime;

-- Production-shaped Admin webhook worker policies and column grants.
ALTER TABLE public."AdminWebhookEndpoint" ENABLE ROW LEVEL SECURITY;
CREATE POLICY admin_webhook_endpoint_select
  ON public."AdminWebhookEndpoint"
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_worker_name() = 'admin_webhook'
    AND private.worker_has_scope('AdminWebhookDelivery')
    AND "enabled" = TRUE
  );
CREATE POLICY admin_webhook_endpoint_update
  ON public."AdminWebhookEndpoint"
  FOR UPDATE TO repute_app_runtime
  USING (
    private.current_worker_name() = 'admin_webhook'
    AND private.worker_has_scope('AdminWebhookDelivery')
    AND "enabled" = TRUE
  )
  WITH CHECK (
    private.current_worker_name() = 'admin_webhook'
    AND private.worker_has_scope('AdminWebhookDelivery')
    AND "enabled" = TRUE
  );
GRANT SELECT ("id","url","secret","enabled","lastEventAt"),
      UPDATE ("lastEventAt","updatedAt")
  ON public."AdminWebhookEndpoint" TO repute_app_runtime;

ALTER TABLE public."AdminWebhookDelivery" ENABLE ROW LEVEL SECURITY;
CREATE POLICY admin_webhook_delivery_select
  ON public."AdminWebhookDelivery"
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_worker_name() = 'admin_webhook'
    AND private.worker_has_scope('AdminWebhookDelivery')
    AND EXISTS (
      SELECT 1 FROM public."AdminWebhookEndpoint" AS endpoint
       WHERE endpoint."id" = public."AdminWebhookDelivery"."endpointId"
         AND endpoint."enabled" = TRUE
    )
  );
CREATE POLICY admin_webhook_delivery_insert
  ON public."AdminWebhookDelivery"
  FOR INSERT TO repute_app_runtime
  WITH CHECK (
    private.current_worker_name() = 'admin_webhook'
    AND private.worker_has_scope('AdminWebhookDelivery')
    AND EXISTS (
      SELECT 1 FROM public."AdminWebhookEndpoint" AS endpoint
       WHERE endpoint."id" = public."AdminWebhookDelivery"."endpointId"
         AND endpoint."enabled" = TRUE
    )
  );
CREATE POLICY admin_webhook_delivery_update
  ON public."AdminWebhookDelivery"
  FOR UPDATE TO repute_app_runtime
  USING (
    private.current_worker_name() = 'admin_webhook'
    AND private.worker_has_scope('AdminWebhookDelivery')
    AND EXISTS (
      SELECT 1 FROM public."AdminWebhookEndpoint" AS endpoint
       WHERE endpoint."id" = public."AdminWebhookDelivery"."endpointId"
         AND endpoint."enabled" = TRUE
    )
  )
  WITH CHECK (
    private.current_worker_name() = 'admin_webhook'
    AND private.worker_has_scope('AdminWebhookDelivery')
    AND EXISTS (
      SELECT 1 FROM public."AdminWebhookEndpoint" AS endpoint
       WHERE endpoint."id" = public."AdminWebhookDelivery"."endpointId"
         AND endpoint."enabled" = TRUE
    )
  );
GRANT SELECT ("id","endpointId","auditId","eventType","payload","status","attempts","responseCode","error","nextAttemptAt","deliveredAt","createdAt","updatedAt"),
      INSERT ("id","endpointId","auditId","eventType","payload"),
      UPDATE ("status","attempts","responseCode","error","nextAttemptAt","deliveredAt","updatedAt")
  ON public."AdminWebhookDelivery" TO repute_app_runtime;

CREATE TABLE IF NOT EXISTS public."AuditLog" (
  "id" TEXT PRIMARY KEY,
  "actorUserId" TEXT,
  "action" TEXT NOT NULL,
  "entity" TEXT NOT NULL,
  "entityId" TEXT,
  "metadata" JSONB,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
ALTER TABLE public."AuditLog" ENABLE ROW LEVEL SECURITY;
CREATE POLICY admin_webhook_audit_select
  ON public."AuditLog"
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_worker_name() = 'admin_webhook'
    AND private.worker_has_scope('AdminWebhookDelivery')
  );
GRANT SELECT ("id","action","createdAt","entity","entityId","actorUserId","metadata")
  ON public."AuditLog" TO repute_app_runtime;



-- A minimal webhook delivery resource for two-session SKIP LOCKED testing.
CREATE TABLE public.rls_test_webhook_delivery_claim (
  id TEXT PRIMARY KEY,
  worker_name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING',
  attempts INTEGER NOT NULL DEFAULT 0
);
ALTER TABLE public.rls_test_webhook_delivery_claim ENABLE ROW LEVEL SECURITY;
CREATE POLICY rls_test_webhook_delivery_select
  ON public.rls_test_webhook_delivery_claim
  FOR SELECT TO repute_app_runtime
  USING (
    worker_name = private.current_worker_name()
    AND private.worker_has_scope('AdminWebhookDelivery')
  );
CREATE POLICY rls_test_webhook_delivery_update
  ON public.rls_test_webhook_delivery_claim
  FOR UPDATE TO repute_app_runtime
  USING (
    worker_name = private.current_worker_name()
    AND private.worker_has_scope('AdminWebhookDelivery')
  )
  WITH CHECK (
    worker_name = private.current_worker_name()
    AND private.worker_has_scope('AdminWebhookDelivery')
  );
GRANT SELECT (id, worker_name, status, attempts),
      UPDATE (status, attempts)
  ON public.rls_test_webhook_delivery_claim TO repute_app_runtime;





-- Public QR scan context is constrained to one active QR and its business.
CREATE TABLE public.rls_test_public_qr (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  scan_count INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE public.rls_test_public_scan (
  id TEXT PRIMARY KEY,
  qr_id TEXT NOT NULL,
  business_id TEXT NOT NULL
);
ALTER TABLE public.rls_test_public_qr ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.rls_test_public_scan ENABLE ROW LEVEL SECURITY;
CREATE POLICY rls_test_public_qr_select
  ON public.rls_test_public_qr
  FOR SELECT TO repute_app_runtime
  USING (
    active
    AND private.current_public_scope() IN ('qr_scan', 'public_menu', 'public_order')
    AND id = private.current_public_qr_id()
    AND business_id = private.current_public_business_id()
  );
CREATE POLICY rls_test_public_qr_update
  ON public.rls_test_public_qr
  FOR UPDATE TO repute_app_runtime
  USING (
    active
    AND private.current_public_scope() = 'qr_scan'
    AND id = private.current_public_qr_id()
    AND business_id = private.current_public_business_id()
  )
  WITH CHECK (
    active
    AND private.current_public_scope() = 'qr_scan'
    AND id = private.current_public_qr_id()
    AND business_id = private.current_public_business_id()
  );
CREATE POLICY rls_test_public_scan_insert
  ON public.rls_test_public_scan
  FOR INSERT TO repute_app_runtime
  WITH CHECK (
    private.current_public_scope() = 'qr_scan'
    AND business_id = private.current_public_business_id()
    AND EXISTS (
      SELECT 1
        FROM public.rls_test_public_qr q
       WHERE q.id = qr_id
         AND q.business_id = public.rls_test_public_scan.business_id
         AND q.active = TRUE
    )
  );
GRANT SELECT, UPDATE ON public.rls_test_public_qr TO repute_app_runtime;
GRANT INSERT ON public.rls_test_public_scan TO repute_app_runtime;


-- Published-menu reads are bound to one active QR, business, and selected menu.
CREATE TABLE public.rls_test_public_menu (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL,
  is_published BOOLEAN NOT NULL DEFAULT FALSE
);
CREATE TABLE public.rls_test_public_menu_item (
  id TEXT PRIMARY KEY,
  menu_id TEXT NOT NULL,
  available BOOLEAN NOT NULL DEFAULT TRUE
);
ALTER TABLE public.rls_test_public_menu ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.rls_test_public_menu_item ENABLE ROW LEVEL SECURITY;
CREATE POLICY rls_test_public_menu_select
  ON public.rls_test_public_menu
  FOR SELECT TO repute_app_runtime
  USING (
    is_published = TRUE
    AND private.current_public_scope() IN ('public_menu', 'public_order')
    AND (
      (private.current_public_scope() = 'public_menu' AND id = private.current_public_menu_id())
      OR (private.current_public_scope() = 'public_order' AND id = ANY(private.current_public_menu_ids()))
    )
    AND business_id = private.current_public_business_id()
    AND EXISTS (
      SELECT 1 FROM public.rls_test_public_qr q
       WHERE q.id = private.current_public_qr_id()
         AND q.business_id = public.rls_test_public_menu.business_id
         AND q.active = TRUE
    )
  );
CREATE POLICY rls_test_public_menu_item_select
  ON public.rls_test_public_menu_item
  FOR SELECT TO repute_app_runtime
  USING (
    available = TRUE
    AND EXISTS (
      SELECT 1 FROM public.rls_test_public_menu m
       WHERE m.id = menu_id
    )
  );
GRANT SELECT ON public.rls_test_public_menu, public.rls_test_public_menu_item TO repute_app_runtime;

-- Public checkout can identify only the customer who supplied the verified phone hash.
CREATE TABLE public.rls_test_public_customer (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL,
  phone_hash TEXT NOT NULL,
  name TEXT,
  last_interaction_at TIMESTAMPTZ
);
ALTER TABLE public.rls_test_public_customer ENABLE ROW LEVEL SECURITY;
CREATE POLICY rls_test_public_customer_select
  ON public.rls_test_public_customer
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_public_scope() = 'public_order'
    AND business_id = private.current_public_business_id()
    AND phone_hash = private.current_public_customer_phone_hash()
    AND phone_hash_version = private.current_public_customer_phone_hash_version()
  );
CREATE POLICY rls_test_public_customer_insert
  ON public.rls_test_public_customer
  FOR INSERT TO repute_app_runtime
  WITH CHECK (
    private.current_public_scope() = 'public_order'
    AND business_id = private.current_public_business_id()
    AND phone_hash = private.current_public_customer_phone_hash()
    AND phone_hash_version = private.current_public_customer_phone_hash_version()
    AND EXISTS (
      SELECT 1 FROM public.rls_test_public_menu m
       WHERE m.id = ANY(private.current_public_menu_ids())
         AND m.business_id = public.rls_test_public_customer.business_id
    )
    AND EXISTS (
      SELECT 1 FROM public.rls_test_public_qr q
       WHERE q.id = private.current_public_qr_id()
         AND q.business_id = public.rls_test_public_customer.business_id
         AND q.active = TRUE
    )
  );
CREATE POLICY rls_test_public_customer_update
  ON public.rls_test_public_customer
  FOR UPDATE TO repute_app_runtime
  USING (
    private.current_public_scope() = 'public_order'
    AND business_id = private.current_public_business_id()
    AND phone_hash = private.current_public_customer_phone_hash()
    AND phone_hash_version = private.current_public_customer_phone_hash_version()
  )
  WITH CHECK (
    private.current_public_scope() = 'public_order'
    AND business_id = private.current_public_business_id()
    AND phone_hash = private.current_public_customer_phone_hash()
    AND phone_hash_version = private.current_public_customer_phone_hash_version()
  );
GRANT SELECT, INSERT ON public.rls_test_public_customer TO repute_app_runtime;
GRANT UPDATE (name, last_interaction_at) ON public.rls_test_public_customer TO repute_app_runtime;

CREATE TABLE public.rls_test_public_order (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL,
  menu_id TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  order_number TEXT NOT NULL
);
ALTER TABLE public.rls_test_public_order ENABLE ROW LEVEL SECURITY;
CREATE POLICY rls_test_public_order_select
  ON public.rls_test_public_order
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_public_scope() = 'public_order'
    AND id = private.current_public_order_id()
    AND business_id = private.current_public_business_id()
    AND menu_id = private.current_public_menu_id()
    AND EXISTS (
      SELECT 1 FROM public.rls_test_public_customer c
       WHERE c.id = public.rls_test_public_order.customer_id
         AND c.business_id = public.rls_test_public_order.business_id
         AND c.phone_hash = private.current_public_customer_phone_hash()
         AND c.phone_hash_version = private.current_public_customer_phone_hash_version()
    AND phone_hash_version = private.current_public_customer_phone_hash_version()
    )
    AND EXISTS (
      SELECT 1 FROM public.rls_test_public_menu m
       WHERE m.id = public.rls_test_public_order.menu_id
         AND m.business_id = public.rls_test_public_order.business_id
    )
    AND EXISTS (
      SELECT 1 FROM public.rls_test_public_qr q
       WHERE q.id = private.current_public_qr_id()
         AND q.business_id = public.rls_test_public_order.business_id
         AND q.active = TRUE
    )
  );
CREATE POLICY rls_test_public_order_insert
  ON public.rls_test_public_order
  FOR INSERT TO repute_app_runtime
  WITH CHECK (
    private.current_public_scope() = 'public_order'
    AND id = private.current_public_order_id()
    AND business_id = private.current_public_business_id()
    AND menu_id = private.current_public_menu_id()
    AND EXISTS (
      SELECT 1 FROM public.rls_test_public_customer c
       WHERE c.id = public.rls_test_public_order.customer_id
         AND c.business_id = public.rls_test_public_order.business_id
         AND c.phone_hash = private.current_public_customer_phone_hash()
         AND c.phone_hash_version = private.current_public_customer_phone_hash_version()
    AND phone_hash_version = private.current_public_customer_phone_hash_version()
    )
    AND EXISTS (
      SELECT 1 FROM public.rls_test_public_menu m
       WHERE m.id = public.rls_test_public_order.menu_id
         AND m.business_id = public.rls_test_public_order.business_id
    )
    AND EXISTS (
      SELECT 1 FROM public.rls_test_public_qr q
       WHERE q.id = private.current_public_qr_id()
         AND q.business_id = public.rls_test_public_order.business_id
         AND q.active = TRUE
    )
  );
GRANT SELECT, INSERT ON public.rls_test_public_order TO repute_app_runtime;

CREATE TABLE public.rls_test_public_order_item (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL,
  menu_item_id TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK (quantity > 0 AND quantity <= 50)
);
ALTER TABLE public.rls_test_public_order_item ENABLE ROW LEVEL SECURITY;
CREATE POLICY rls_test_public_order_item_select
  ON public.rls_test_public_order_item
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_public_scope() = 'public_order'
    AND order_id = private.current_public_order_id()
    AND EXISTS (
      SELECT 1 FROM public.rls_test_public_order o
       WHERE o.id = public.rls_test_public_order_item.order_id
    )
    AND EXISTS (
      SELECT 1 FROM public.rls_test_public_menu_item mi
       WHERE mi.id = public.rls_test_public_order_item.menu_item_id
         AND mi.menu_id = ANY(private.current_public_menu_ids())
         AND mi.available = TRUE
    )
  );
CREATE POLICY rls_test_public_order_item_insert
  ON public.rls_test_public_order_item
  FOR INSERT TO repute_app_runtime
  WITH CHECK (
    private.current_public_scope() = 'public_order'
    AND order_id = private.current_public_order_id()
    AND EXISTS (
      SELECT 1 FROM public.rls_test_public_order o
       WHERE o.id = public.rls_test_public_order_item.order_id
    )
    AND EXISTS (
      SELECT 1 FROM public.rls_test_public_menu_item mi
       WHERE mi.id = public.rls_test_public_order_item.menu_item_id
         AND mi.menu_id = ANY(private.current_public_menu_ids())
         AND mi.available = TRUE
    )
  );
GRANT SELECT, INSERT ON public.rls_test_public_order_item TO repute_app_runtime;

CREATE TABLE public.rls_test_public_interaction (
  id TEXT PRIMARY KEY,
  customer_id TEXT NOT NULL,
  interaction_type TEXT NOT NULL,
  metadata JSONB
);
ALTER TABLE public.rls_test_public_interaction ENABLE ROW LEVEL SECURITY;
CREATE POLICY rls_test_public_interaction_select
  ON public.rls_test_public_interaction
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_public_scope() = 'public_order'
    AND id = private.current_public_interaction_id()
    AND metadata->>'orderId' = private.current_public_order_id()
    AND EXISTS (
      SELECT 1 FROM public.rls_test_public_order o
       WHERE o.id = public.rls_test_public_interaction.metadata->>'orderId'
         AND o.customer_id = public.rls_test_public_interaction.customer_id
    )
    AND EXISTS (
      SELECT 1 FROM public.rls_test_public_customer c
       WHERE c.id = public.rls_test_public_interaction.customer_id
    )
  );
CREATE POLICY rls_test_public_interaction_insert
  ON public.rls_test_public_interaction
  FOR INSERT TO repute_app_runtime
  WITH CHECK (
    private.current_public_scope() = 'public_order'
    AND id = private.current_public_interaction_id()
    AND metadata->>'orderId' = private.current_public_order_id()
    AND EXISTS (
      SELECT 1 FROM public.rls_test_public_order o
       WHERE o.id = public.rls_test_public_interaction.metadata->>'orderId'
         AND o.customer_id = public.rls_test_public_interaction.customer_id
    )
    AND EXISTS (
      SELECT 1 FROM public.rls_test_public_customer c
       WHERE c.id = public.rls_test_public_interaction.customer_id
    )
  );
GRANT SELECT, INSERT ON public.rls_test_public_interaction TO repute_app_runtime;

-- AdminAccess and AdminInvitation use their production table/column names.
CREATE TABLE IF NOT EXISTS public."AdminAccess" (
  "id" TEXT PRIMARY KEY,
  "userId" TEXT NOT NULL UNIQUE REFERENCES public."User"("id") ON DELETE CASCADE,
  "role" TEXT NOT NULL CHECK ("role" IN ('ADMIN', 'SUPER_ADMIN')),
  "isActive" BOOLEAN NOT NULL DEFAULT TRUE,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
ALTER TABLE public."User" ADD COLUMN IF NOT EXISTS "email" TEXT;
ALTER TABLE public."User" ADD COLUMN IF NOT EXISTS "name" TEXT;
ALTER TABLE public."User" ADD COLUMN IF NOT EXISTS "role" TEXT;
ALTER TABLE public."User" ADD COLUMN IF NOT EXISTS "passwordHash" TEXT;
ALTER TABLE public."User" ADD COLUMN IF NOT EXISTS "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE public."AdminAccess" ENABLE ROW LEVEL SECURITY;
CREATE OR REPLACE FUNCTION private.current_admin_role()
RETURNS TEXT
LANGUAGE SQL
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
  SELECT a."role"
    FROM public."AdminAccess" a
   WHERE a."userId" = private.current_request_user_id()
     AND a."isActive" = TRUE
   LIMIT 1
$function$;
CREATE POLICY rls_admin_access_owner_read
  ON public."AdminAccess"
  FOR SELECT TO rls_context_owner
  USING ("userId" = private.current_request_user_id());
CREATE POLICY rls_admin_access_read
  ON public."AdminAccess"
  FOR SELECT TO repute_app_runtime
  USING (
    "userId" = private.current_request_user_id()
    OR private.current_admin_role() = 'SUPER_ADMIN'
  );
CREATE POLICY rls_admin_access_manage
  ON public."AdminAccess"
  FOR INSERT TO repute_app_runtime
  WITH CHECK (private.current_admin_role() = 'SUPER_ADMIN');
CREATE POLICY rls_admin_access_update
  ON public."AdminAccess"
  FOR UPDATE TO repute_app_runtime
  USING (private.current_admin_role() = 'SUPER_ADMIN')
  WITH CHECK (private.current_admin_role() = 'SUPER_ADMIN');
GRANT SELECT, INSERT, UPDATE ON public."AdminAccess" TO repute_app_runtime;
GRANT SELECT ON public."AdminAccess" TO rls_context_owner;
GRANT INSERT, UPDATE ON public."AdminAccess" TO rls_context_owner;
GRANT SELECT ("id","email","name") ON public."User" TO rls_context_owner;
GRANT SELECT ("adminAccessId","permission") ON public."AdminPermission" TO rls_context_owner;
GRANT DELETE ON public."AdminPermission" TO rls_context_owner;

ALTER FUNCTION private.current_admin_role() OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.current_admin_role() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.current_admin_role() TO repute_app_runtime;
GRANT EXECUTE ON FUNCTION private.current_request_user_id() TO rls_context_owner;

-- Admin request sessions may manage only their own push subscription.
CREATE POLICY admin_push_subscription_request_self_select
  ON public."AdminPushSubscription"
  FOR SELECT TO repute_app_runtime
  USING (
    "userId" = private.current_request_user_id()
    AND private.current_admin_role() IN ('ADMIN','SUPER_ADMIN')
  );
CREATE POLICY admin_push_subscription_request_self_insert
  ON public."AdminPushSubscription"
  FOR INSERT TO repute_app_runtime
  WITH CHECK (
    "userId" = private.current_request_user_id()
    AND private.current_admin_role() IN ('ADMIN','SUPER_ADMIN')
  );
CREATE POLICY admin_push_subscription_request_self_update
  ON public."AdminPushSubscription"
  FOR UPDATE TO repute_app_runtime
  USING (
    "userId" = private.current_request_user_id()
    AND private.current_admin_role() IN ('ADMIN','SUPER_ADMIN')
  )
  WITH CHECK (
    "userId" = private.current_request_user_id()
    AND private.current_admin_role() IN ('ADMIN','SUPER_ADMIN')
  );
CREATE POLICY admin_push_subscription_request_self_delete
  ON public."AdminPushSubscription"
  FOR DELETE TO repute_app_runtime
  USING (
    "userId" = private.current_request_user_id()
    AND private.current_admin_role() IN ('ADMIN','SUPER_ADMIN')
  );
GRANT SELECT ("userId","enabled","endpoint","p256dh","auth")
  ON public."AdminPushSubscription" TO repute_app_runtime;
GRANT INSERT ("id","userId","endpoint","p256dh","auth","expirationTime","userAgent","enabled","updatedAt")
  ON public."AdminPushSubscription" TO repute_app_runtime;
GRANT UPDATE ("userId","p256dh","auth","expirationTime","userAgent","enabled","updatedAt")
  ON public."AdminPushSubscription" TO repute_app_runtime;

-- The Admin status endpoint exposes only the latest status fields. Keep the
-- delivery payload and transport keys unavailable to request sessions.
CREATE POLICY admin_push_delivery_owner_self_status_select
  ON public."AdminPushDelivery"
  FOR SELECT TO rls_context_owner
  USING (
    "userId" = private.current_request_user_id()
    AND private.current_admin_role() IN ('ADMIN','SUPER_ADMIN')
  );
GRANT SELECT ("userId","status","createdAt","lastError")
  ON public."AdminPushDelivery" TO rls_context_owner;

CREATE OR REPLACE FUNCTION private.get_own_admin_push_delivery_status()
RETURNS TABLE ("status" TEXT, "createdAt" TIMESTAMP(3), "lastError" TEXT)
LANGUAGE SQL
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
  SELECT delivery."status", delivery."createdAt", delivery."lastError"
    FROM public."AdminPushDelivery" AS delivery
   WHERE delivery."userId" = private.current_request_user_id()
   ORDER BY delivery."createdAt" DESC
   LIMIT 1
$function$;
ALTER FUNCTION private.get_own_admin_push_delivery_status() OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.get_own_admin_push_delivery_status() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.get_own_admin_push_delivery_status() TO repute_app_runtime;


ALTER TABLE public."AdminAccess"
  ADD COLUMN IF NOT EXISTS "grantedByUserId" TEXT;

CREATE TABLE IF NOT EXISTS public."AdminPermission" (
  "id" TEXT PRIMARY KEY,
  "adminAccessId" TEXT NOT NULL REFERENCES public."AdminAccess"("id") ON DELETE CASCADE,
  "permission" TEXT NOT NULL,
  "grantedByUserId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE ("adminAccessId","permission")
);
ALTER TABLE public."AdminPermission" ENABLE ROW LEVEL SECURITY;
CREATE POLICY rls_admin_permission_read
  ON public."AdminPermission"
  FOR SELECT TO repute_app_runtime
  USING (
    EXISTS (
      SELECT 1
        FROM public."AdminAccess" AS access
       WHERE access."id" = public."AdminPermission"."adminAccessId"
         AND (
           (access."userId" = private.current_request_user_id() AND access."isActive" = TRUE)
           OR private.current_admin_role() = 'SUPER_ADMIN'
         )
    )
  );
CREATE POLICY rls_admin_permission_super_admin_insert
  ON public."AdminPermission"
  FOR INSERT TO repute_app_runtime
  WITH CHECK (private.current_admin_role() = 'SUPER_ADMIN');
CREATE POLICY rls_admin_permission_super_admin_update
  ON public."AdminPermission"
  FOR UPDATE TO repute_app_runtime
  USING (private.current_admin_role() = 'SUPER_ADMIN')
  WITH CHECK (private.current_admin_role() = 'SUPER_ADMIN');
CREATE POLICY rls_admin_permission_super_admin_delete
  ON public."AdminPermission"
  FOR DELETE TO repute_app_runtime
  USING (private.current_admin_role() = 'SUPER_ADMIN');
GRANT SELECT, INSERT, UPDATE, DELETE ON public."AdminPermission" TO repute_app_runtime;

CREATE POLICY rls_admin_permission_owner_read
  ON public."AdminPermission"
  FOR SELECT TO rls_context_owner
  USING (
    EXISTS (
      SELECT 1
        FROM public."AdminAccess" AS access
       WHERE access."id" = public."AdminPermission"."adminAccessId"
         AND access."userId" = private.current_request_user_id()
         AND access."isActive" = TRUE
    )
  );

CREATE OR REPLACE FUNCTION private.current_admin_has_permission(p_permission TEXT)
RETURNS BOOLEAN
LANGUAGE SQL
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
  SELECT EXISTS (
    SELECT 1
      FROM public."AdminAccess" AS access
     WHERE access."userId" = private.current_request_user_id()
       AND access."isActive" = TRUE
       AND (
         access."role" = 'SUPER_ADMIN'
         OR EXISTS (
           SELECT 1
             FROM public."AdminPermission" AS permission
            WHERE permission."adminAccessId" = access."id"
              AND permission."permission" = p_permission
         )
       )
  )
$function$;
ALTER FUNCTION private.current_admin_has_permission(TEXT) OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.current_admin_has_permission(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.current_admin_has_permission(TEXT) TO repute_app_runtime;

-- Tenant owner session access is granted only after the Admin permission
-- function exists, and only for owner accounts attached to a business.
CREATE POLICY admin_tenant_owner_session_select
  ON public."Session"
  FOR SELECT TO rls_context_owner
  USING (
    private.current_admin_has_permission('TENANTS_MANAGE')
    AND EXISTS (
      SELECT 1 FROM public."BusinessMember" AS member
       WHERE member."userId" = public."Session"."userId"
         AND member."role" = 'OWNER'
         AND member."businessId" = NULLIF(current_setting('app.admin_business_id', TRUE), '')
    )
  );
CREATE POLICY admin_tenant_owner_session_delete
  ON public."Session"
  FOR DELETE TO rls_context_owner
  USING (
    private.current_admin_has_permission('TENANTS_MANAGE')
    AND EXISTS (
      SELECT 1 FROM public."BusinessMember" AS member
       WHERE member."userId" = public."Session"."userId"
         AND member."role" = 'OWNER'
         AND member."businessId" = NULLIF(current_setting('app.admin_business_id', TRUE), '')
    )
  );


-- Request-side webhook dashboard reads are exposed through a narrow summary.
-- Secrets, delivery payloads and audit metadata are not selected or returned.
CREATE POLICY admin_webhook_endpoint_owner_summary_select
  ON public."AdminWebhookEndpoint"
  FOR SELECT TO rls_context_owner
  USING (
    private.current_admin_has_permission('WEBHOOKS_VIEW')
    OR private.current_admin_has_permission('WEBHOOKS_MANAGE')
  );
CREATE POLICY admin_webhook_delivery_owner_summary_select
  ON public."AdminWebhookDelivery"
  FOR SELECT TO rls_context_owner
  USING (
    private.current_admin_has_permission('WEBHOOKS_VIEW')
    OR private.current_admin_has_permission('WEBHOOKS_MANAGE')
  );
CREATE POLICY admin_webhook_audit_owner_summary_select
  ON public."AuditLog"
  FOR SELECT TO rls_context_owner
  USING (
    private.current_admin_has_permission('WEBHOOKS_VIEW')
    OR private.current_admin_has_permission('WEBHOOKS_MANAGE')
  );
CREATE POLICY admin_audit_owner_select
  ON public."AuditLog"
  FOR SELECT TO rls_context_owner
  USING (private.current_admin_has_permission('AUDIT_LOGS_VIEW'));
CREATE POLICY admin_webhook_endpoint_owner_manage_insert
  ON public."AdminWebhookEndpoint"
  FOR INSERT TO rls_context_owner
  WITH CHECK (private.current_admin_has_permission('WEBHOOKS_MANAGE'));
CREATE POLICY admin_webhook_endpoint_owner_manage_update
  ON public."AdminWebhookEndpoint"
  FOR UPDATE TO rls_context_owner
  USING (private.current_admin_has_permission('WEBHOOKS_MANAGE'))
  WITH CHECK (private.current_admin_has_permission('WEBHOOKS_MANAGE'));
CREATE POLICY admin_webhook_delivery_owner_test_insert
  ON public."AdminWebhookDelivery"
  FOR INSERT TO rls_context_owner
  WITH CHECK (
    private.current_admin_has_permission('WEBHOOKS_MANAGE')
    AND "eventType" = 'WEBHOOK_TEST'
    AND "attempts" = 1
    AND "auditId" = "payload"->>'id'
    AND "payload"->>'event' = 'WEBHOOK_TEST'
    AND EXISTS (
      SELECT 1 FROM public."AdminWebhookEndpoint" AS endpoint
       WHERE endpoint."id" = public."AdminWebhookDelivery"."endpointId"
    )
  );
GRANT SELECT ("id","url","secret","enabled","createdAt")
  ON public."AdminWebhookEndpoint" TO rls_context_owner;
GRANT INSERT ("id","url","secret","enabled","lastEventAt")
  ON public."AdminWebhookEndpoint" TO rls_context_owner;
GRANT UPDATE ("url","secret","enabled","updatedAt")
  ON public."AdminWebhookEndpoint" TO rls_context_owner;
GRANT SELECT ("endpointId","eventType","status","attempts","responseCode","error","createdAt","nextAttemptAt")
  ON public."AdminWebhookDelivery" TO rls_context_owner;
GRANT INSERT ("id","endpointId","auditId","eventType","payload","status","attempts","responseCode","error","deliveredAt")
  ON public."AdminWebhookDelivery" TO rls_context_owner;
GRANT SELECT ("id","action","entity","entityId","actorUserId","metadata","createdAt")
  ON public."AuditLog" TO rls_context_owner;

CREATE OR REPLACE FUNCTION private.get_admin_webhook_event_bus_summary()
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
DECLARE
  summary JSONB;
BEGIN
  IF NOT (
    private.current_admin_has_permission('WEBHOOKS_VIEW')
    OR private.current_admin_has_permission('WEBHOOKS_MANAGE')
  ) THEN
    RAISE EXCEPTION 'webhook view permission required' USING ERRCODE = '42501';
  END IF;

  SELECT jsonb_build_object(
    'eventCount24h', (
      SELECT COUNT(*)::INTEGER
        FROM public."AuditLog"
       WHERE "createdAt" >= CURRENT_TIMESTAMP - INTERVAL '24 hours'
    ),
    'webhookConfigured', COALESCE((
      SELECT endpoint."enabled"
        FROM public."AdminWebhookEndpoint" AS endpoint
       ORDER BY endpoint."createdAt" DESC
       LIMIT 1
    ), FALSE),
    'endpoint', (
      SELECT jsonb_build_object('url', endpoint."url", 'enabled', endpoint."enabled")
        FROM public."AdminWebhookEndpoint" AS endpoint
       ORDER BY endpoint."createdAt" DESC
       LIMIT 1
    ),
    'retryQueue', (
      SELECT COUNT(*)::INTEGER
        FROM public."AdminWebhookDelivery" AS delivery
        JOIN public."AdminWebhookEndpoint" AS endpoint
          ON endpoint."id" = delivery."endpointId"
       WHERE endpoint."enabled" = TRUE
         AND delivery."status" = 'FAILED'
         AND delivery."nextAttemptAt" <= CURRENT_TIMESTAMP
    ),
    'gateway', TRUE,
    'recentDeliveries', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'eventType', recent."eventType",
          'status', recent."status",
          'attempts', recent."attempts",
          'responseCode', recent."responseCode",
          'error', recent."error",
          'createdAt', recent."createdAt"
        ) ORDER BY recent."createdAt" DESC
      )
        FROM (
          SELECT "eventType","status","attempts","responseCode","error","createdAt"
            FROM public."AdminWebhookDelivery"
           ORDER BY "createdAt" DESC
           LIMIT 25
        ) AS recent
    ), '[]'::JSONB),
    'recentEvents', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'action', recent."action",
          'entity', recent."entity",
          'entityId', recent."entityId",
          'actor', CASE
            WHEN recent."actorUserId" IS NULL THEN 'System'
            ELSE COALESCE(NULLIF(actor."name", ''), actor."email", 'Unknown')
          END,
          'createdAt', recent."createdAt"
        ) ORDER BY recent."createdAt" DESC
      )
        FROM (
          SELECT "action","entity","entityId","actorUserId","createdAt"
            FROM public."AuditLog"
           ORDER BY "createdAt" DESC
           LIMIT 25
        ) AS recent
        LEFT JOIN public."User" AS actor ON actor."id" = recent."actorUserId"
    ), '[]'::JSONB)
  ) INTO summary;
  RETURN summary;
END;
$function$;
ALTER FUNCTION private.get_admin_webhook_event_bus_summary() OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.get_admin_webhook_event_bus_summary() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.get_admin_webhook_event_bus_summary() TO repute_app_runtime;

CREATE OR REPLACE FUNCTION private.configure_admin_webhook_endpoint(
  p_id TEXT,
  p_url TEXT,
  p_secret TEXT,
  p_generated_secret TEXT
)
RETURNS BOOLEAN
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
DECLARE
  existing_endpoint RECORD;
  selected_secret TEXT;
BEGIN
  IF NOT private.current_admin_has_permission('WEBHOOKS_MANAGE') THEN
    RAISE EXCEPTION 'webhook manage permission required' USING ERRCODE = '42501';
  END IF;
  IF p_url IS NULL OR left(lower(btrim(p_url)), 8) <> 'https://' THEN
    RAISE EXCEPTION 'valid HTTPS webhook URL required' USING ERRCODE = '22023';
  END IF;
  SELECT endpoint."id", endpoint."secret"
    INTO existing_endpoint
    FROM public."AdminWebhookEndpoint" AS endpoint
   ORDER BY endpoint."createdAt" DESC
   LIMIT 1
   FOR UPDATE;
  IF existing_endpoint."id" IS NULL THEN
    selected_secret := COALESCE(NULLIF(btrim(p_secret), ''), NULLIF(p_generated_secret, ''));
    IF selected_secret IS NULL OR p_id IS NULL OR length(p_id) = 0 THEN
      RAISE EXCEPTION 'webhook endpoint id and secret required' USING ERRCODE = '22023';
    END IF;
    INSERT INTO public."AdminWebhookEndpoint"
      ("id","url","secret","enabled","lastEventAt")
    VALUES (p_id, btrim(p_url), selected_secret, TRUE, CURRENT_TIMESTAMP);
  ELSE
    selected_secret := COALESCE(NULLIF(btrim(p_secret), ''), existing_endpoint."secret");
    UPDATE public."AdminWebhookEndpoint"
       SET "url" = btrim(p_url),
           "secret" = selected_secret,
           "enabled" = TRUE,
           "updatedAt" = CURRENT_TIMESTAMP
     WHERE "id" = existing_endpoint."id";
  END IF;
  RETURN TRUE;
END;
$function$;
ALTER FUNCTION private.configure_admin_webhook_endpoint(TEXT,TEXT,TEXT,TEXT) OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.configure_admin_webhook_endpoint(TEXT,TEXT,TEXT,TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.configure_admin_webhook_endpoint(TEXT,TEXT,TEXT,TEXT) TO repute_app_runtime;

CREATE OR REPLACE FUNCTION private.disable_admin_webhook_endpoint()
RETURNS INTEGER
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
DECLARE
  affected_count INTEGER;
BEGIN
  IF NOT private.current_admin_has_permission('WEBHOOKS_MANAGE') THEN
    RAISE EXCEPTION 'webhook manage permission required' USING ERRCODE = '42501';
  END IF;
  UPDATE public."AdminWebhookEndpoint"
     SET "enabled" = FALSE, "updatedAt" = CURRENT_TIMESTAMP
   WHERE "enabled" = TRUE;
  GET DIAGNOSTICS affected_count = ROW_COUNT;
  RETURN affected_count;
END;
$function$;
ALTER FUNCTION private.disable_admin_webhook_endpoint() OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.disable_admin_webhook_endpoint() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.disable_admin_webhook_endpoint() TO repute_app_runtime;

CREATE OR REPLACE FUNCTION private.get_admin_webhook_test_credentials()
RETURNS TABLE ("id" TEXT, "url" TEXT, "secret" TEXT)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
BEGIN
  IF NOT private.current_admin_has_permission('WEBHOOKS_MANAGE') THEN
    RAISE EXCEPTION 'webhook manage permission required' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT endpoint."id", endpoint."url", endpoint."secret"
      FROM public."AdminWebhookEndpoint" AS endpoint
     WHERE endpoint."enabled" = TRUE
     ORDER BY endpoint."createdAt" DESC
     LIMIT 1;
END;
$function$;
ALTER FUNCTION private.get_admin_webhook_test_credentials() OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.get_admin_webhook_test_credentials() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.get_admin_webhook_test_credentials() TO repute_app_runtime;

CREATE OR REPLACE FUNCTION private.record_admin_webhook_test_delivery(
  p_id TEXT,
  p_endpoint_id TEXT,
  p_audit_id TEXT,
  p_payload JSONB,
  p_status TEXT,
  p_response_code INTEGER,
  p_error TEXT,
  p_delivered_at TIMESTAMPTZ
)
RETURNS BOOLEAN
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
BEGIN
  IF NOT private.current_admin_has_permission('WEBHOOKS_MANAGE') THEN
    RAISE EXCEPTION 'webhook manage permission required' USING ERRCODE = '42501';
  END IF;
  IF p_id IS NULL OR length(p_id) = 0
     OR p_endpoint_id IS NULL OR length(p_endpoint_id) = 0
     OR p_audit_id IS NULL OR length(p_audit_id) = 0
     OR p_payload IS NULL
     OR p_payload->>'event' IS DISTINCT FROM 'WEBHOOK_TEST'
     OR p_payload->>'id' IS DISTINCT FROM p_audit_id
     OR p_status IS NULL OR p_status NOT IN ('DELIVERED','FAILED')
     OR NOT EXISTS (
       SELECT 1 FROM public."AdminWebhookEndpoint" AS endpoint
        WHERE endpoint."id" = p_endpoint_id
     ) THEN
    RAISE EXCEPTION 'invalid webhook test delivery' USING ERRCODE = '22023';
  END IF;
  INSERT INTO public."AdminWebhookDelivery"
    ("id","endpointId","auditId","eventType","payload","status","attempts","responseCode","error","deliveredAt")
  VALUES
    (p_id,p_endpoint_id,p_audit_id,'WEBHOOK_TEST',p_payload,p_status,1,p_response_code,p_error,p_delivered_at);
  RETURN TRUE;
END;
$function$;
ALTER FUNCTION private.record_admin_webhook_test_delivery(TEXT,TEXT,TEXT,JSONB,TEXT,INTEGER,TEXT,TIMESTAMPTZ) OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.record_admin_webhook_test_delivery(TEXT,TEXT,TEXT,JSONB,TEXT,INTEGER,TEXT,TIMESTAMPTZ) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.record_admin_webhook_test_delivery(TEXT,TEXT,TEXT,JSONB,TEXT,INTEGER,TEXT,TIMESTAMPTZ) TO repute_app_runtime;

CREATE OR REPLACE FUNCTION private.get_admin_audit_logs()
RETURNS TABLE (
  "id" TEXT,
  "actorUserId" TEXT,
  "action" TEXT,
  "entity" TEXT,
  "entityId" TEXT,
  "metadata" JSONB,
  "createdAt" TIMESTAMP(3),
  "actor" TEXT
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
BEGIN
  IF NOT private.current_admin_has_permission('AUDIT_LOGS_VIEW') THEN
    RAISE EXCEPTION 'audit log view permission required' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT log."id", log."actorUserId", log."action", log."entity", log."entityId",
           log."metadata", log."createdAt",
           CASE
             WHEN log."actorUserId" IS NULL THEN 'System'
             ELSE COALESCE(NULLIF(actor."name", ''), actor."email", 'Unknown')
           END
      FROM public."AuditLog" AS log
      LEFT JOIN public."User" AS actor ON actor."id" = log."actorUserId"
     ORDER BY log."createdAt" DESC
     LIMIT 100;
END;
$function$;
ALTER FUNCTION private.get_admin_audit_logs() OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.get_admin_audit_logs() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.get_admin_audit_logs() TO repute_app_runtime;

-- Platform tenant overview is exposed through a permission-checked helper.
CREATE POLICY admin_business_overview_owner_select
  ON public."Business"
  FOR SELECT TO rls_context_owner
  USING (
    private.current_admin_has_permission('TENANTS_VIEW')
    OR private.current_admin_has_permission('TENANTS_MANAGE')
  );
CREATE POLICY admin_business_announcement_owner_select
  ON public."Business"
  FOR SELECT TO rls_context_owner
  USING (
    private.current_admin_has_permission('ANNOUNCEMENTS_VIEW')
    OR private.current_admin_has_permission('ANNOUNCEMENTS_MANAGE')
  );
CREATE POLICY admin_announcement_owner_select
  ON public."AdminAnnouncement"
  FOR SELECT TO rls_context_owner
  USING (
    private.current_admin_has_permission('ANNOUNCEMENTS_VIEW')
    OR private.current_admin_has_permission('ANNOUNCEMENTS_MANAGE')
  );
GRANT SELECT ("id","title","message","audience","businessIds","status","publishAt","expiresAt","publishedAt","createdByUserId","createdAt","updatedAt")
  ON public."AdminAnnouncement" TO rls_context_owner;
CREATE POLICY admin_business_member_overview_owner_select
  ON public."BusinessMember"
  FOR SELECT TO rls_context_owner
  USING (
    private.current_admin_has_permission('TENANTS_VIEW')
    OR private.current_admin_has_permission('TENANTS_MANAGE')
  );
CREATE POLICY admin_subscription_overview_owner_select
  ON public."Subscription"
  FOR SELECT TO rls_context_owner
  USING (
    private.current_admin_has_permission('TENANTS_VIEW')
    OR private.current_admin_has_permission('TENANTS_MANAGE')
  );
CREATE POLICY admin_plan_request_overview_owner_select
  ON public."PlanRequest"
  FOR SELECT TO rls_context_owner
  USING (
    private.current_admin_has_permission('TENANTS_VIEW')
    OR private.current_admin_has_permission('TENANTS_MANAGE')
  );
CREATE POLICY admin_plan_request_billing_owner_select
  ON public."PlanRequest"
  FOR SELECT TO rls_context_owner
  USING (
    private.current_admin_has_permission('BILLING_TIERS_VIEW')
    OR private.current_admin_has_permission('BILLING_TIERS_MANAGE')
  );
GRANT SELECT ("id","name","type","slug","isOpen","createdAt","adminFeatureFlags")
  ON public."Business" TO rls_context_owner;
GRANT SELECT ("id","businessId","userId","role")
  ON public."BusinessMember" TO rls_context_owner;
GRANT SELECT ("businessId","plan","status","billingInterval","monthlyPrice","currentPeriodEnd")
  ON public."Subscription" TO rls_context_owner;
GRANT SELECT ("status") ON public."PlanRequest" TO rls_context_owner;

CREATE OR REPLACE FUNCTION private.get_admin_businesses_overview()
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
DECLARE
  summary JSONB;
BEGIN
  IF NOT (
    private.current_admin_has_permission('TENANTS_VIEW')
    OR private.current_admin_has_permission('TENANTS_MANAGE')
  ) THEN
    RAISE EXCEPTION 'tenant view permission required' USING ERRCODE = '42501';
  END IF;

  SELECT jsonb_build_object(
    'businesses', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'id', business."id",
          'name', business."name",
          'type', business."type",
          'slug', business."slug",
          'isOpen', business."isOpen",
          'createdAt', business."createdAt",
          'memberCount', (
            SELECT COUNT(*)::INTEGER
              FROM public."BusinessMember" AS member
             WHERE member."businessId" = business."id"
          ),
          'ownerName', (
            SELECT owner."name"
              FROM public."BusinessMember" AS member
              JOIN public."User" AS owner ON owner."id" = member."userId"
             WHERE member."businessId" = business."id"
               AND member."role" = 'OWNER'
             ORDER BY member."id"
             LIMIT 1
          ),
          'ownerEmail', (
            SELECT owner."email"
              FROM public."BusinessMember" AS member
              JOIN public."User" AS owner ON owner."id" = member."userId"
             WHERE member."businessId" = business."id"
               AND member."role" = 'OWNER'
             ORDER BY member."id"
             LIMIT 1
          ),
          'featureFlags', COALESCE(business."adminFeatureFlags", '{}'::JSONB),
          'subscription', (
            SELECT jsonb_build_object(
              'plan', subscription."plan",
              'status', subscription."status",
              'billingInterval', subscription."billingInterval",
              'monthlyPrice', subscription."monthlyPrice",
              'currentPeriodEnd', subscription."currentPeriodEnd"
            )
              FROM public."Subscription" AS subscription
             WHERE subscription."businessId" = business."id"
          )
        ) ORDER BY business."createdAt" DESC
      )
        FROM public."Business" AS business
    ), '[]'::JSONB),
    'pendingPlanRequests', (
      SELECT COUNT(*)::INTEGER
        FROM public."PlanRequest"
       WHERE "status" = 'PENDING'
    ),
    'adminRole', private.current_admin_role()
  ) INTO summary;
  RETURN summary;
END;
$function$;
ALTER FUNCTION private.get_admin_businesses_overview() OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.get_admin_businesses_overview() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.get_admin_businesses_overview() TO repute_app_runtime;

-- Plan catalogue is platform-visible but returned to Admin routes only after
-- the explicit billing-tier permission check in this helper.
CREATE TABLE IF NOT EXISTS public."PlanCatalog" (
  "id" TEXT PRIMARY KEY,
  "code" TEXT NOT NULL UNIQUE,
  "name" TEXT NOT NULL,
  "price" NUMERIC(10,2) NOT NULL,
  "billingInterval" TEXT NOT NULL DEFAULT 'MONTH',
  "description" TEXT,
  "features" JSONB,
  "providerPlanId" TEXT,
  "active" BOOLEAN NOT NULL DEFAULT TRUE,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
GRANT SELECT ("id","code","name","price","billingInterval","description","features","providerPlanId","active","updatedAt","createdAt")
  ON public."PlanCatalog" TO rls_context_owner;
CREATE OR REPLACE FUNCTION private.get_admin_plan_catalog()
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
DECLARE
  catalog JSONB;
BEGIN
  IF NOT (
    private.current_admin_has_permission('BILLING_TIERS_VIEW')
    OR private.current_admin_has_permission('BILLING_TIERS_MANAGE')
  ) THEN
    RAISE EXCEPTION 'billing tier view permission required' USING ERRCODE = '42501';
  END IF;
  SELECT jsonb_build_object(
    'plans', COALESCE(
      jsonb_agg(to_jsonb(plan) ORDER BY plan."price" ASC),
      '[]'::JSONB
    ),
    'pending', (
      SELECT COUNT(*)::INTEGER
        FROM public."PlanRequest"
       WHERE "status" = 'PENDING'
    )
  )
    INTO catalog
    FROM public."PlanCatalog" AS plan;
  RETURN catalog;
END;
$function$;
ALTER FUNCTION private.get_admin_plan_catalog() OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.get_admin_plan_catalog() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.get_admin_plan_catalog() TO repute_app_runtime;

CREATE OR REPLACE FUNCTION private.get_admin_announcements_overview()
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
DECLARE
  summary JSONB;
BEGIN
  IF NOT (
    private.current_admin_has_permission('ANNOUNCEMENTS_VIEW')
    OR private.current_admin_has_permission('ANNOUNCEMENTS_MANAGE')
  ) THEN
    RAISE EXCEPTION 'announcement view permission required' USING ERRCODE = '42501';
  END IF;
  SELECT jsonb_build_object(
    'announcements', COALESCE((
      SELECT jsonb_agg(to_jsonb(recent) ORDER BY recent."createdAt" DESC)
        FROM (
          SELECT * FROM public."AdminAnnouncement"
           ORDER BY "createdAt" DESC
           LIMIT 100
        ) AS recent
    ), '[]'::JSONB),
    'businesses', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object('id', business."id", 'name', business."name", 'type', business."type")
        ORDER BY business."name" ASC
      )
        FROM public."Business" AS business
    ), '[]'::JSONB)
  ) INTO summary;
  RETURN summary;
END;
$function$;
ALTER FUNCTION private.get_admin_announcements_overview() OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.get_admin_announcements_overview() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.get_admin_announcements_overview() TO repute_app_runtime;

-- Platform settings are readable only by an active Super Admin. Writes
-- are performed through a narrow SECURITY DEFINER helper, not table grants.
ALTER TABLE public."AdminPlatformSetting" ENABLE ROW LEVEL SECURITY;
CREATE POLICY admin_platform_setting_super_admin_select
  ON public."AdminPlatformSetting"
  FOR SELECT TO repute_app_runtime
  USING (private.current_admin_has_permission('PLATFORM_SETTINGS_MANAGE'));
CREATE POLICY admin_platform_setting_owner_manage
  ON public."AdminPlatformSetting"
  FOR ALL TO rls_context_owner
  USING (private.current_admin_has_permission('PLATFORM_SETTINGS_MANAGE'))
  WITH CHECK (private.current_admin_has_permission('PLATFORM_SETTINGS_MANAGE'));
GRANT SELECT ("key","value","updatedAt")
  ON public."AdminPlatformSetting" TO repute_app_runtime;
GRANT SELECT, INSERT, UPDATE ON public."AdminPlatformSetting" TO rls_context_owner;

CREATE OR REPLACE FUNCTION private.set_admin_platform_setting(p_key TEXT, p_value TEXT)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
DECLARE
  actor_user_id TEXT := private.current_request_user_id();
BEGIN
  IF NOT private.current_admin_has_permission('PLATFORM_SETTINGS_MANAGE') THEN
    RAISE EXCEPTION 'platform settings permission required' USING ERRCODE = '42501';
  END IF;
  IF p_key = 'platformName' AND (char_length(p_value) < 1 OR char_length(p_value) > 80) THEN
    RAISE EXCEPTION 'invalid platform name' USING ERRCODE = '22023';
  ELSIF p_key = 'platformTagline' AND char_length(p_value) > 160 THEN
    RAISE EXCEPTION 'invalid platform tagline' USING ERRCODE = '22023';
  ELSIF p_key NOT IN ('platformName','platformTagline') THEN
    RAISE EXCEPTION 'unsupported platform setting' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public."AdminPlatformSetting" ("key","value","updatedByUserId","updatedAt")
  VALUES (p_key,p_value,actor_user_id,CURRENT_TIMESTAMP)
  ON CONFLICT ("key") DO UPDATE
    SET "value"=EXCLUDED."value",
        "updatedByUserId"=EXCLUDED."updatedByUserId",
        "updatedAt"=CURRENT_TIMESTAMP;
  RETURN TRUE;
END;
$function$;
ALTER FUNCTION private.set_admin_platform_setting(TEXT,TEXT) OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.set_admin_platform_setting(TEXT,TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.set_admin_platform_setting(TEXT,TEXT) TO repute_app_runtime;

CREATE OR REPLACE FUNCTION private.get_admin_platform_settings()
RETURNS TABLE ("key" TEXT, "value" TEXT, "updatedAt" TIMESTAMP(3))
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
BEGIN
  IF NOT private.current_admin_has_permission('PLATFORM_SETTINGS_MANAGE') THEN
    RAISE EXCEPTION 'platform settings permission required' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT setting."key", setting."value", setting."updatedAt"
      FROM public."AdminPlatformSetting" AS setting
     WHERE setting."key" IN ('platformName','platformTagline')
     ORDER BY setting."key";
END;
$function$;
ALTER FUNCTION private.get_admin_platform_settings() OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.get_admin_platform_settings() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.get_admin_platform_settings() TO repute_app_runtime;

CREATE POLICY admin_platform_setting_audit_insert
  ON public."AuditLog"
  FOR INSERT TO repute_app_runtime
  WITH CHECK (
    "actorUserId" = private.current_request_user_id()
    AND "action" = 'PLATFORM_SETTINGS_UPDATED'
    AND "entity" = 'AdminPlatformSetting'
    AND "entityId" = 'platform'
    AND private.current_admin_has_permission('PLATFORM_SETTINGS_MANAGE')
  );
GRANT INSERT ("id","actorUserId","action","entity","entityId","metadata")
  ON public."AuditLog" TO repute_app_runtime;

-- The restricted helper owner may resolve active Admin assignees and the
-- historical actors referenced by alert actions. It is NOLOGIN and returns
-- only id/name/email through the guarded helper below.
CREATE POLICY rls_admin_access_owner_active_roster
  ON public."AdminAccess"
  FOR SELECT TO rls_context_owner
  USING ("isActive" = TRUE);
GRANT SELECT ("userId","isActive") ON public."AdminAccess" TO rls_context_owner;

ALTER TABLE public."AdminAlertAction" ENABLE ROW LEVEL SECURITY;
CREATE POLICY admin_alert_action_request_select
  ON public."AdminAlertAction"
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_admin_has_permission('TENANTS_VIEW')
    OR private.current_admin_has_permission('NOTIFICATIONS_VIEW')
  );
CREATE POLICY admin_alert_action_owner_read
  ON public."AdminAlertAction"
  FOR SELECT TO rls_context_owner
  USING (
    private.current_admin_has_permission('TENANTS_VIEW')
    OR private.current_admin_has_permission('NOTIFICATIONS_VIEW')
  );
CREATE POLICY admin_alert_action_owner_manage
  ON public."AdminAlertAction"
  FOR ALL TO rls_context_owner
  USING (private.current_admin_has_permission('NOTIFICATIONS_MANAGE'))
  WITH CHECK (private.current_admin_has_permission('NOTIFICATIONS_MANAGE'));
GRANT SELECT ("alertKey","status","assignedToUserId","notes","updatedByUserId","updatedAt")
  ON public."AdminAlertAction" TO repute_app_runtime;
GRANT SELECT, INSERT, UPDATE ON public."AdminAlertAction" TO rls_context_owner;


CREATE OR REPLACE FUNCTION private.upsert_admin_alert_action(
  p_alert_key TEXT,
  p_status TEXT,
  p_assigned_to_user_id TEXT,
  p_notes TEXT
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
DECLARE
  actor_user_id TEXT := private.current_request_user_id();
BEGIN
  IF NOT private.current_admin_has_permission('NOTIFICATIONS_MANAGE') THEN
    RAISE EXCEPTION 'notification management permission required' USING ERRCODE = '42501';
  END IF;
  IF p_alert_key IS NULL OR char_length(p_alert_key) < 1 OR char_length(p_alert_key) > 500 THEN
    RAISE EXCEPTION 'invalid alert key' USING ERRCODE = '22023';
  END IF;
  IF p_status IS NULL OR p_status NOT IN ('OPEN','ACKNOWLEDGED','RESOLVED') THEN
    RAISE EXCEPTION 'invalid alert status' USING ERRCODE = '22023';
  END IF;
  IF char_length(COALESCE(p_notes,'')) > 1000 THEN
    RAISE EXCEPTION 'alert notes are too long' USING ERRCODE = '22023';
  END IF;
  IF p_assigned_to_user_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public."AdminAccess" AS access
     WHERE access."userId" = p_assigned_to_user_id
       AND access."isActive" = TRUE
  ) THEN
    RETURN FALSE;
  END IF;

  INSERT INTO public."AdminAlertAction" (
    "alertKey","status","assignedToUserId","notes","updatedByUserId","updatedAt"
  )
  VALUES (
    p_alert_key,p_status,p_assigned_to_user_id,COALESCE(p_notes,''),actor_user_id,CURRENT_TIMESTAMP
  )
  ON CONFLICT ("alertKey") DO UPDATE
    SET "status"=EXCLUDED."status",
        "assignedToUserId"=EXCLUDED."assignedToUserId",
        "notes"=EXCLUDED."notes",
        "updatedByUserId"=EXCLUDED."updatedByUserId",
        "updatedAt"=CURRENT_TIMESTAMP;
  RETURN TRUE;
END;
$function$;
ALTER FUNCTION private.upsert_admin_alert_action(TEXT,TEXT,TEXT,TEXT) OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.upsert_admin_alert_action(TEXT,TEXT,TEXT,TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.upsert_admin_alert_action(TEXT,TEXT,TEXT,TEXT) TO repute_app_runtime;

CREATE OR REPLACE FUNCTION private.get_admin_alert_user_names()
RETURNS TABLE ("id" TEXT, "name" TEXT, "email" TEXT, "isActiveAdmin" BOOLEAN)
LANGUAGE SQL
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
  SELECT DISTINCT user_row."id",
         user_row."name",
         user_row."email",
         EXISTS (
           SELECT 1 FROM public."AdminAccess" AS access
            WHERE access."userId" = user_row."id" AND access."isActive" = TRUE
         ) AS "isActiveAdmin"
    FROM public."User" AS user_row
   WHERE private.current_admin_has_permission('NOTIFICATIONS_VIEW')
     AND (
       EXISTS (
         SELECT 1 FROM public."AdminAccess" AS access
          WHERE access."userId" = user_row."id" AND access."isActive" = TRUE
       )
       OR EXISTS (
         SELECT 1 FROM public."AdminAlertAction" AS action
          WHERE action."updatedByUserId" = user_row."id"
       )
     )
   ORDER BY "name" ASC, user_row."email" ASC
$function$;
ALTER FUNCTION private.get_admin_alert_user_names() OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.get_admin_alert_user_names() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.get_admin_alert_user_names() TO repute_app_runtime;

CREATE OR REPLACE FUNCTION private.get_admin_alert_actions()
RETURNS TABLE (
  "alertKey" TEXT,
  "status" TEXT,
  "assignedToUserId" TEXT,
  "notes" TEXT,
  "updatedByUserId" TEXT,
  "updatedAt" TIMESTAMP(3),
  "updatedBy" TEXT
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
BEGIN
  IF NOT private.current_admin_has_permission('NOTIFICATIONS_VIEW') THEN
    RAISE EXCEPTION 'notification view permission required' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT action."alertKey", action."status", action."assignedToUserId",
           action."notes", action."updatedByUserId", action."updatedAt",
           COALESCE(NULLIF(actor."name", ''), actor."email", '')
      FROM public."AdminAlertAction" AS action
      LEFT JOIN public."User" AS actor ON actor."id" = action."updatedByUserId"
     ORDER BY action."updatedAt" DESC, action."alertKey" ASC;
END;
$function$;
ALTER FUNCTION private.get_admin_alert_actions() OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.get_admin_alert_actions() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.get_admin_alert_actions() TO repute_app_runtime;

CREATE POLICY admin_alert_action_audit_insert
  ON public."AuditLog"
  FOR INSERT TO repute_app_runtime
  WITH CHECK (
    "actorUserId" = private.current_request_user_id()
    AND "action" = 'ADMIN_ALERT_HANDLING_UPDATED'
    AND "entity" = 'AdminAlertAction'
    AND private.current_admin_has_permission('NOTIFICATIONS_MANAGE')
  );





-- Admin invitation acceptance uses a token-hash-only bootstrap surface.
CREATE TABLE IF NOT EXISTS public."AdminInvitation" (
  "id" TEXT PRIMARY KEY,
  "email" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "tokenHash" TEXT NOT NULL UNIQUE,
  "status" TEXT NOT NULL DEFAULT 'PENDING' CHECK ("status" IN ('PENDING','ACCEPTED','EXPIRED','REVOKED')),
  "invitedByUserId" TEXT NOT NULL,
  "acceptedUserId" TEXT,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "acceptedAt" TIMESTAMP(3),
  "revokedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
ALTER TABLE public."AdminInvitation" ENABLE ROW LEVEL SECURITY;
CREATE POLICY rls_admin_invitation_bootstrap_owner
  ON public."AdminInvitation"
  FOR ALL TO rls_context_owner
  USING (
    current_user = 'rls_context_owner'
    AND "tokenHash" = current_setting('app.admin_invitation_token_hash', TRUE)
  )
  WITH CHECK (
    current_user = 'rls_context_owner'
    AND "tokenHash" = current_setting('app.admin_invitation_token_hash', TRUE)
  );
CREATE POLICY rls_admin_invitation_super_admin
  ON public."AdminInvitation"
  FOR ALL TO repute_app_runtime
  USING (private.current_admin_role() = 'SUPER_ADMIN')
  WITH CHECK (private.current_admin_role() = 'SUPER_ADMIN');
GRANT SELECT ("id", "email", "name", "status", "invitedByUserId", "acceptedUserId", "expiresAt", "acceptedAt", "revokedAt", "createdAt", "updatedAt")
  ON public."AdminInvitation" TO repute_app_runtime;
GRANT INSERT ON public."AdminInvitation" TO repute_app_runtime;
GRANT UPDATE ("status", "acceptedUserId", "acceptedAt", "revokedAt", "updatedAt")
  ON public."AdminInvitation" TO repute_app_runtime;
GRANT SELECT, UPDATE ON public."AdminInvitation" TO rls_context_owner;
CREATE POLICY session_invitation_bootstrap_insert
  ON public."Session"
  FOR INSERT TO rls_context_owner
  WITH CHECK (
    current_user = 'rls_context_owner'
    AND "tokenHash" = current_setting('app.session_bootstrap_token_hash', TRUE)
    AND EXISTS (
      SELECT 1 FROM public."AdminInvitation" AS invitation
       WHERE invitation."tokenHash" = current_setting('app.admin_invitation_token_hash', TRUE)
         AND invitation."status" = 'ACCEPTED'
         AND invitation."acceptedUserId" = public."Session"."userId"
    )
  );
GRANT INSERT ON public."Session" TO rls_context_owner;

-- Token-scoped invitation helpers may create only a pending Admin row and clear its old grants.
CREATE POLICY rls_admin_access_invitation_bootstrap_read
  ON public."AdminAccess"
  FOR SELECT TO rls_context_owner
  USING (
    current_user = 'rls_context_owner'
    AND EXISTS (
      SELECT 1 FROM public."AdminInvitation" AS invitation
       WHERE invitation."tokenHash" = current_setting('app.admin_invitation_token_hash', TRUE)
         AND invitation."status" = 'ACCEPTED'
         AND invitation."acceptedUserId" = public."AdminAccess"."userId"
    )
  );
CREATE POLICY rls_admin_access_invitation_bootstrap_insert
  ON public."AdminAccess"
  FOR INSERT TO rls_context_owner
  WITH CHECK (
    current_user = 'rls_context_owner'
    AND "role" = 'ADMIN'
    AND "isActive" = FALSE
    AND EXISTS (
      SELECT 1 FROM public."AdminInvitation" AS invitation
       WHERE invitation."tokenHash" = current_setting('app.admin_invitation_token_hash', TRUE)
         AND invitation."status" = 'ACCEPTED'
         AND invitation."acceptedUserId" = public."AdminAccess"."userId"
         AND invitation."invitedByUserId" = public."AdminAccess"."grantedByUserId"
    )
  );
CREATE POLICY rls_admin_access_invitation_bootstrap_update
  ON public."AdminAccess"
  FOR UPDATE TO rls_context_owner
  USING (
    current_user = 'rls_context_owner'
    AND "role" = 'ADMIN'
    AND "isActive" = FALSE
    AND EXISTS (
      SELECT 1 FROM public."AdminInvitation" AS invitation
       WHERE invitation."tokenHash" = current_setting('app.admin_invitation_token_hash', TRUE)
         AND invitation."status" = 'ACCEPTED'
         AND invitation."acceptedUserId" = public."AdminAccess"."userId"
         AND invitation."invitedByUserId" = public."AdminAccess"."grantedByUserId"
    )
  )
  WITH CHECK (
    current_user = 'rls_context_owner'
    AND "role" = 'ADMIN'
    AND "isActive" = FALSE
    AND EXISTS (
      SELECT 1 FROM public."AdminInvitation" AS invitation
       WHERE invitation."tokenHash" = current_setting('app.admin_invitation_token_hash', TRUE)
         AND invitation."status" = 'ACCEPTED'
         AND invitation."acceptedUserId" = public."AdminAccess"."userId"
         AND invitation."invitedByUserId" = public."AdminAccess"."grantedByUserId"
    )
  );
-- The invitation helper exposes only the permission rows for the exact
-- pending AdminAccess row it has resolved from the verified invitation token.
CREATE OR REPLACE FUNCTION private.current_invitation_cleanup_access_id()
RETURNS TEXT
LANGUAGE SQL
VOLATILE
SET search_path = pg_catalog
AS $function$
  SELECT NULLIF(current_setting('app.admin_invitation_access_id', TRUE), '')
$function$;
REVOKE ALL ON FUNCTION private.current_invitation_cleanup_access_id() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.current_invitation_cleanup_access_id() TO rls_context_owner;

CREATE POLICY rls_admin_permission_invitation_bootstrap_read
  ON public."AdminPermission"
  FOR SELECT TO rls_context_owner
  USING ("adminAccessId" = private.current_invitation_cleanup_access_id());
CREATE POLICY rls_admin_permission_invitation_bootstrap_delete
  ON public."AdminPermission"
  FOR DELETE TO rls_context_owner
  USING ("adminAccessId" = private.current_invitation_cleanup_access_id());
CREATE POLICY rls_audit_invitation_bootstrap_insert
  ON public."AuditLog"
  FOR INSERT TO rls_context_owner
  WITH CHECK (
    current_user = 'rls_context_owner'
    AND "action" = 'ADMIN_INVITATION_ACCEPTED_PENDING_APPROVAL'
    AND "entity" = 'AdminInvitation'
    AND EXISTS (
      SELECT 1 FROM public."AdminInvitation" AS invitation
       WHERE invitation."tokenHash" = current_setting('app.admin_invitation_token_hash', TRUE)
         AND invitation."status" = 'ACCEPTED'
         AND invitation."acceptedUserId" = public."AuditLog"."actorUserId"
         AND invitation."id" = public."AuditLog"."entityId"
    )
  );
CREATE POLICY admin_tenant_owner_password_audit_insert
  ON public."AuditLog"
  FOR INSERT TO rls_context_owner
  WITH CHECK (
    private.current_admin_has_permission('TENANTS_MANAGE')
    AND "actorUserId" = private.current_request_user_id()
    AND "action" = 'ADMIN_OWNER_PASSWORD_CHANGED'
    AND "entity" = 'Business'
  );
GRANT INSERT ("id","actorUserId","action","entity","entityId","metadata","createdAt")
  ON public."AuditLog" TO rls_context_owner;


CREATE OR REPLACE FUNCTION private.lookup_admin_invitation(p_token_hash TEXT)
RETURNS TABLE (
  "id" TEXT,
  "email" TEXT,
  "name" TEXT,
  "invitedByUserId" TEXT
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
BEGIN
  PERFORM set_config('app.admin_invitation_token_hash', p_token_hash, TRUE);
  RETURN QUERY
    SELECT i."id", i."email", i."name", i."invitedByUserId"
      FROM public."AdminInvitation" i
     WHERE i."tokenHash" = p_token_hash
       AND i."status" = 'PENDING'
       AND i."expiresAt" > CURRENT_TIMESTAMP
     LIMIT 1;
END;
$function$;

CREATE OR REPLACE FUNCTION private.accept_admin_invitation(
  p_token_hash TEXT,
  p_user_id TEXT,
  p_access_id TEXT,
  p_audit_id TEXT
)
RETURNS TABLE ("id" TEXT, "invitedByUserId" TEXT, "adminAccessId" TEXT, "permissionCleanupCount" INTEGER)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
DECLARE
  invitation_row RECORD;
  access_id TEXT;
  affected_count INTEGER;
  deleted_count INTEGER;
BEGIN
  PERFORM set_config('app.admin_invitation_token_hash', p_token_hash, TRUE);
  SELECT i."id", i."email", i."invitedByUserId"
    INTO invitation_row
    FROM public."AdminInvitation" AS i
   WHERE i."tokenHash" = p_token_hash
     AND i."status" = 'PENDING'
     AND i."expiresAt" > CURRENT_TIMESTAMP
   FOR UPDATE;
  IF NOT FOUND OR p_user_id IS NULL OR length(p_user_id) = 0 OR p_access_id IS NULL OR length(p_access_id) = 0 OR p_audit_id IS NULL OR length(p_audit_id) = 0 THEN
    RETURN;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public."User" AS account
     WHERE account."id" = p_user_id
       AND lower(account."email") = lower(invitation_row."email")
  ) THEN
    RETURN;
  END IF;

  UPDATE public."AdminInvitation" AS i
     SET "status" = 'ACCEPTED',
         "acceptedUserId" = p_user_id,
         "acceptedAt" = CURRENT_TIMESTAMP,
         "updatedAt" = CURRENT_TIMESTAMP
   WHERE i."id" = invitation_row."id"
     AND i."tokenHash" = p_token_hash
     AND i."status" = 'PENDING'
     AND i."expiresAt" > CURRENT_TIMESTAMP;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  INSERT INTO public."AdminAccess" AS target ("id","userId","role","isActive","grantedByUserId")
  VALUES (p_access_id,p_user_id,'ADMIN',FALSE,invitation_row."invitedByUserId")
  ON CONFLICT ("userId") DO UPDATE
    SET "role" = 'ADMIN',
        "isActive" = FALSE,
        "grantedByUserId" = EXCLUDED."grantedByUserId",
        "updatedAt" = CURRENT_TIMESTAMP
    WHERE target."role" = 'ADMIN';
  GET DIAGNOSTICS affected_count = ROW_COUNT;
  IF affected_count <> 1 THEN
    RAISE EXCEPTION 'Pending Admin access could not be created.';
  END IF;
  SELECT access."id"
    INTO access_id
    FROM public."AdminAccess" AS access
   WHERE access."userId" = p_user_id
     AND access."role" = 'ADMIN'
     AND access."isActive" = FALSE
     AND access."grantedByUserId" = invitation_row."invitedByUserId"
   LIMIT 1;
  IF access_id IS NULL THEN
    RAISE EXCEPTION 'Pending Admin access could not be read back.';
  END IF;
  PERFORM set_config('app.admin_invitation_access_id', access_id, TRUE);
  IF current_setting('app.admin_invitation_access_id', TRUE) IS DISTINCT FROM access_id THEN
    RAISE EXCEPTION 'Invitation permission cleanup context could not be established.';
  END IF;
  DELETE FROM public."AdminPermission" AS permission
   WHERE permission."adminAccessId" = access_id;
  GET DIAGNOSTICS deleted_count = ROW_COUNT;
  INSERT INTO public."AuditLog" ("id","actorUserId","action","entity","entityId","metadata","createdAt")
  VALUES (
    p_audit_id,
    p_user_id,
    'ADMIN_INVITATION_ACCEPTED_PENDING_APPROVAL',
    'AdminInvitation',
    invitation_row."id",
    jsonb_build_object('invitedByUserId', invitation_row."invitedByUserId"),
    CURRENT_TIMESTAMP
  );
  RETURN QUERY SELECT invitation_row."id", invitation_row."invitedByUserId", access_id, deleted_count;
END;
$function$;

CREATE OR REPLACE FUNCTION private.create_invitation_session(
  p_invitation_token_hash TEXT,
  p_user_id TEXT,
  p_session_id TEXT,
  p_session_token_hash TEXT,
  p_expires_at TIMESTAMPTZ
)
RETURNS BOOLEAN
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
BEGIN
  PERFORM set_config('app.admin_invitation_token_hash', p_invitation_token_hash, TRUE);
  PERFORM set_config('app.session_bootstrap_token_hash', p_session_token_hash, TRUE);
  IF p_user_id IS NULL OR length(p_user_id) = 0
     OR p_session_id IS NULL OR length(p_session_id) = 0
     OR p_session_token_hash IS NULL OR length(p_session_token_hash) <> 64
     OR p_expires_at <= CURRENT_TIMESTAMP
     OR p_expires_at > CURRENT_TIMESTAMP + INTERVAL '14 days'
     OR NOT EXISTS (
       SELECT 1 FROM public."AdminInvitation" AS invitation
        WHERE invitation."tokenHash" = p_invitation_token_hash
          AND invitation."status" = 'ACCEPTED'
          AND invitation."acceptedUserId" = p_user_id
     ) THEN
    RETURN FALSE;
  END IF;
  INSERT INTO public."Session" ("id","userId","tokenHash","expiresAt")
  VALUES (p_session_id,p_user_id,p_session_token_hash,p_expires_at AT TIME ZONE 'UTC');
  RETURN TRUE;
END;
$function$;

ALTER FUNCTION private.lookup_admin_invitation(TEXT) OWNER TO rls_context_owner;
ALTER FUNCTION private.accept_admin_invitation(TEXT, TEXT, TEXT, TEXT) OWNER TO rls_context_owner;
ALTER FUNCTION private.create_invitation_session(TEXT, TEXT, TEXT, TEXT, TIMESTAMPTZ) OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.lookup_admin_invitation(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION private.accept_admin_invitation(TEXT, TEXT, TEXT, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION private.create_invitation_session(TEXT, TEXT, TEXT, TEXT, TIMESTAMPTZ) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.lookup_admin_invitation(TEXT) TO repute_app_runtime;
GRANT EXECUTE ON FUNCTION private.accept_admin_invitation(TEXT, TEXT, TEXT, TEXT) TO repute_app_runtime;
GRANT EXECUTE ON FUNCTION private.create_invitation_session(TEXT, TEXT, TEXT, TEXT, TIMESTAMPTZ) TO repute_app_runtime;




-- Minimal tenant-detail tables for the clean migration_test database.
-- The fixture is intentionally disposable and these definitions are not migrations.
CREATE TABLE IF NOT EXISTS public."BusinessDetails" (
  "business_id" TEXT PRIMARY KEY,
  "address" TEXT
);
CREATE TABLE IF NOT EXISTS public."Customer" (
  "id" TEXT PRIMARY KEY,
  "businessId" TEXT NOT NULL,
  "name" TEXT,
  "phone" TEXT,
  "email" TEXT,
  "lastInteractionAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS public."CustomerInteraction" (
  "id" TEXT PRIMARY KEY,
  "customerId" TEXT NOT NULL,
  "type" TEXT NOT NULL,
  "channel" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS public."Order" (
  "id" TEXT PRIMARY KEY,
  "businessId" TEXT NOT NULL,
  "orderNumber" TEXT NOT NULL UNIQUE,
  "customerId" TEXT,
  "customerName" TEXT NOT NULL,
  "customerPhone" TEXT,
  "total" NUMERIC(10,2) NOT NULL DEFAULT 0,
  "status" TEXT NOT NULL DEFAULT 'PENDING',
  "paymentStatus" TEXT NOT NULL DEFAULT 'UNPAID',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Admin tenant-detail reads use a single business-bound SECURITY DEFINER helper.
-- The helper owner receives only the columns used by the existing detail response.
ALTER TABLE public."BusinessDetails" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."Customer" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."CustomerInteraction" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."Order" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."Location" ENABLE ROW LEVEL SECURITY;

CREATE POLICY admin_business_details_detail_owner_select
  ON public."BusinessDetails" FOR SELECT TO rls_context_owner
  USING (
    (private.current_admin_has_permission('TENANTS_VIEW')
     OR private.current_admin_has_permission('TENANTS_MANAGE'))
    AND "business_id" = NULLIF(current_setting('app.admin_business_id', TRUE), '')
  );
CREATE POLICY admin_customer_detail_owner_select
  ON public."Customer" FOR SELECT TO rls_context_owner
  USING (
    (private.current_admin_has_permission('TENANTS_VIEW')
     OR private.current_admin_has_permission('TENANTS_MANAGE'))
    AND "businessId" = NULLIF(current_setting('app.admin_business_id', TRUE), '')
  );
CREATE POLICY admin_customer_interaction_detail_owner_select
  ON public."CustomerInteraction" FOR SELECT TO rls_context_owner
  USING (
    (private.current_admin_has_permission('TENANTS_VIEW')
     OR private.current_admin_has_permission('TENANTS_MANAGE'))
    AND EXISTS (
      SELECT 1 FROM public."Customer" AS customer
       WHERE customer."id" = public."CustomerInteraction"."customerId"
         AND customer."businessId" = NULLIF(current_setting('app.admin_business_id', TRUE), '')
    )
  );
CREATE POLICY admin_order_detail_owner_select
  ON public."Order" FOR SELECT TO rls_context_owner
  USING (
    (private.current_admin_has_permission('TENANTS_VIEW')
     OR private.current_admin_has_permission('TENANTS_MANAGE'))
    AND "businessId" = NULLIF(current_setting('app.admin_business_id', TRUE), '')
  );
CREATE POLICY admin_location_detail_owner_select
  ON public."Location" FOR SELECT TO rls_context_owner
  USING (
    (private.current_admin_has_permission('TENANTS_VIEW')
     OR private.current_admin_has_permission('TENANTS_MANAGE'))
    AND "businessId" = NULLIF(current_setting('app.admin_business_id', TRUE), '')
  );

GRANT SELECT ("business_id","address") ON public."BusinessDetails" TO rls_context_owner;
GRANT SELECT ("id","businessId","name","phone","email","lastInteractionAt","createdAt") ON public."Customer" TO rls_context_owner;
GRANT SELECT ("id","customerId","type","channel","createdAt") ON public."CustomerInteraction" TO rls_context_owner;
GRANT SELECT ("id","businessId","orderNumber","customerId","customerName","customerPhone","total","status","paymentStatus","createdAt") ON public."Order" TO rls_context_owner;
GRANT SELECT ("id","businessId","address") ON public."Location" TO rls_context_owner;
GRANT SELECT ("id","name","type","slug","logoUrl","phone","website","isOpen","createdAt","adminFeatureFlags") ON public."Business" TO rls_context_owner;

-- Tenant status changes are exposed only through a permission-checked helper.
CREATE POLICY admin_business_status_owner_update
  ON public."Business"
  FOR UPDATE TO rls_context_owner
  USING (private.current_admin_has_permission('TENANTS_MANAGE'))
  WITH CHECK (private.current_admin_has_permission('TENANTS_MANAGE'));
GRANT UPDATE ("isOpen") ON public."Business" TO rls_context_owner;
CREATE POLICY admin_business_feature_flags_owner_update
  ON public."Business"
  FOR UPDATE TO rls_context_owner
  USING (private.current_admin_has_permission('FEATURE_FLAGS_MANAGE'))
  WITH CHECK (private.current_admin_has_permission('FEATURE_FLAGS_MANAGE'));
GRANT UPDATE ("adminFeatureFlags") ON public."Business" TO rls_context_owner;
GRANT SELECT ("id","role","businessId","userId") ON public."BusinessMember" TO rls_context_owner;
GRANT SELECT ("id","name","email","role","createdAt") ON public."User" TO rls_context_owner;
GRANT UPDATE ("passwordHash") ON public."User" TO rls_context_owner;
GRANT SELECT ("businessId","plan","status","billingInterval","currentPeriodEnd","trialStartedAt","trialEndsAt") ON public."Subscription" TO rls_context_owner;
GRANT SELECT ("id","businessId","planCode","planName","price","billingInterval","status","paymentStatus","createdAt","approvedAt","rejectedAt") ON public."PlanRequest" TO rls_context_owner;

CREATE OR REPLACE FUNCTION private.get_admin_business_detail(p_business_id TEXT)
RETURNS JSONB
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
DECLARE
  detail JSONB;
BEGIN
  IF p_business_id IS NULL OR length(p_business_id) = 0 OR length(p_business_id) > 128 THEN
    RAISE EXCEPTION 'invalid business id' USING ERRCODE = '22023';
  END IF;
  IF NOT (
    private.current_admin_has_permission('TENANTS_VIEW')
    OR private.current_admin_has_permission('TENANTS_MANAGE')
  ) THEN
    RAISE EXCEPTION 'tenant detail permission required' USING ERRCODE = '42501';
  END IF;

  PERFORM set_config('app.admin_business_id', p_business_id, TRUE);

  SELECT jsonb_build_object(
    'id', business."id",
    'name', business."name",
    'type', business."type",
    'slug', business."slug",
    'logoUrl', business."logoUrl",
    'phone', business."phone",
    'website', business."website",
    'isOpen', business."isOpen",
    'createdAt', business."createdAt",
    'address', COALESCE(
      (SELECT details.address FROM public."BusinessDetails" AS details WHERE details.business_id = business."id" LIMIT 1),
      (SELECT location."address" FROM public."Location" AS location WHERE location."businessId" = business."id" ORDER BY location."id" LIMIT 1)
    ),
    'subscription', (
      SELECT jsonb_build_object(
        'plan', subscription."plan",
        'status', subscription."status",
        'billingInterval', subscription."billingInterval",
        'currentPeriodEnd', subscription."currentPeriodEnd",
        'trialStartedAt', subscription."trialStartedAt",
        'trialEndsAt', subscription."trialEndsAt"
      ) FROM public."Subscription" AS subscription WHERE subscription."businessId" = business."id"
    ),
    'members', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'id', member."id",
        'role', member."role",
        'user', jsonb_build_object(
          'id', member_user."id",
          'name', member_user."name",
          'email', member_user."email",
          'role', member_user."role",
          'createdAt', member_user."createdAt"
        )
      ) ORDER BY member."id")
      FROM public."BusinessMember" AS member
      JOIN public."User" AS member_user ON member_user."id" = member."userId"
      WHERE member."businessId" = business."id"
    ), '[]'::JSONB),
    'featureFlags', COALESCE(business."adminFeatureFlags", '{}'::JSONB),
    'pendingPlanRequest', (
      SELECT jsonb_build_object(
        'id', request."id", 'planCode', request."planCode", 'planName', request."planName",
        'price', request."price", 'billingInterval', request."billingInterval",
        'paymentStatus', request."paymentStatus", 'createdAt', request."createdAt"
      ) FROM public."PlanRequest" AS request
      WHERE request."businessId" = business."id" AND request."status" = 'PENDING'
      ORDER BY request."createdAt" ASC LIMIT 1
    ),
    'latestPlanRequest', (
      SELECT jsonb_build_object(
        'id', request."id", 'planCode', request."planCode", 'planName', request."planName",
        'price', request."price", 'billingInterval', request."billingInterval",
        'status', request."status", 'paymentStatus', request."paymentStatus",
        'createdAt', request."createdAt", 'approvedAt', request."approvedAt", 'rejectedAt', request."rejectedAt"
      ) FROM public."PlanRequest" AS request
      WHERE request."businessId" = business."id"
      ORDER BY request."createdAt" DESC LIMIT 1
    ),
    'planRequests', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'id', request."id", 'planCode', request."planCode", 'planName', request."planName",
        'price', request."price", 'billingInterval', request."billingInterval",
        'status', request."status", 'paymentStatus', request."paymentStatus",
        'createdAt', request."createdAt", 'approvedAt', request."approvedAt", 'rejectedAt', request."rejectedAt"
      ) ORDER BY request."createdAt" DESC)
      FROM LATERAL (SELECT "id","businessId","planCode","planName","price","billingInterval","status","paymentStatus","createdAt","approvedAt","rejectedAt" FROM public."PlanRequest" WHERE "businessId" = business."id" ORDER BY "createdAt" DESC LIMIT 50) AS request
    ), '[]'::JSONB),
    'revenue', jsonb_build_object(
      'orderCount', (SELECT COUNT(*)::INTEGER FROM public."Order" AS orders WHERE orders."businessId" = business."id"),
      'paidOrderCount', (SELECT COUNT(*)::INTEGER FROM public."Order" AS orders WHERE orders."businessId" = business."id" AND orders."paymentStatus" = 'PAID'),
      'totalOrderValue', COALESCE((SELECT SUM(orders."total") FROM public."Order" AS orders WHERE orders."businessId" = business."id"), 0),
      'paidRevenue', COALESCE((SELECT SUM(orders."total") FROM public."Order" AS orders WHERE orders."businessId" = business."id" AND orders."paymentStatus" = 'PAID'), 0),
      'subscriptionRevenue', COALESCE((SELECT SUM(request."price") FROM public."PlanRequest" AS request WHERE request."businessId" = business."id" AND request."status" = 'APPROVED' AND request."paymentStatus" = 'PAID'), 0),
      'totalRevenue', COALESCE((SELECT SUM(orders."total") FROM public."Order" AS orders WHERE orders."businessId" = business."id" AND orders."paymentStatus" = 'PAID'), 0)
        + COALESCE((SELECT SUM(request."price") FROM public."PlanRequest" AS request WHERE request."businessId" = business."id" AND request."status" = 'APPROVED' AND request."paymentStatus" = 'PAID'), 0)
    ),
    'customerCount', (SELECT COUNT(*)::INTEGER FROM public."Customer" AS customer WHERE customer."businessId" = business."id"),
    'customers', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'id', customer."id", 'name', customer."name", 'phone', customer."phone", 'email', customer."email",
        'lastInteractionAt', customer."lastInteractionAt", 'createdAt', customer."createdAt",
        '_count', jsonb_build_object('orders', (
          SELECT COUNT(*)::INTEGER FROM public."Order" AS orders WHERE orders."customerId" = customer."id" AND orders."businessId" = business."id"
        ))
      ) ORDER BY customer."lastInteractionAt" DESC NULLS LAST, customer."createdAt" DESC)
      FROM LATERAL (SELECT "id","businessId","name","phone","email","lastInteractionAt","createdAt" FROM public."Customer" WHERE "businessId" = business."id" ORDER BY "lastInteractionAt" DESC NULLS LAST, "createdAt" DESC LIMIT 100) AS customer
    ), '[]'::JSONB),
    'recentActivity', COALESCE((
      SELECT jsonb_agg(activity ORDER BY activity->>'createdAt' DESC)
      FROM (
        SELECT jsonb_build_object(
          'type','ORDER','createdAt', orders."createdAt",'customerId',orders."customerId",
          'customerName',orders."customerName",'customerPhone',orders."customerPhone",
          'orderNumber',orders."orderNumber",'total',orders."total",
          'status',orders."status",'paymentStatus',orders."paymentStatus"
        ) AS activity
        FROM LATERAL (SELECT "id","businessId","orderNumber","customerId","customerName","customerPhone","total","status","paymentStatus","createdAt" FROM public."Order" WHERE "businessId" = business."id" ORDER BY "createdAt" DESC LIMIT 10) AS orders
        UNION ALL
        SELECT jsonb_build_object(
          'type','CUSTOMER_ACTIVITY','createdAt', interaction."createdAt",'customerId',customer."id",
          'customerName',customer."name",'customerPhone',customer."phone",
          'channel',interaction."channel",'activity',interaction."type"
        ) AS activity
        FROM LATERAL (
          SELECT "id","customerId","type","channel","createdAt" FROM public."CustomerInteraction"
          WHERE "customerId" IN (SELECT "id" FROM public."Customer" WHERE "businessId" = business."id")
          ORDER BY "createdAt" DESC LIMIT 10
        ) AS interaction
        JOIN public."Customer" AS customer ON customer."id" = interaction."customerId"
      ) AS activity_rows
    ), '[]'::JSONB),
    'googleConnections', 0,
    'whatsappConnected', FALSE,
    'whatsappStatus', 'NOT CONNECTED'
  )
  INTO detail
  FROM public."Business" AS business
  WHERE business."id" = p_business_id;

  PERFORM set_config('app.admin_business_id', '', TRUE);
  RETURN detail;
EXCEPTION WHEN OTHERS THEN
  PERFORM set_config('app.admin_business_id', '', TRUE);
  RAISE;
END;
$function$;
ALTER FUNCTION private.get_admin_business_detail(TEXT) OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.get_admin_business_detail(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.get_admin_business_detail(TEXT) TO repute_app_runtime;

CREATE OR REPLACE FUNCTION private.set_admin_business_status(p_business_id TEXT, p_is_open BOOLEAN)
RETURNS JSONB
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
DECLARE
  updated_business JSONB;
BEGIN
  IF p_business_id IS NULL OR length(p_business_id) = 0 OR length(p_business_id) > 128 OR p_is_open IS NULL THEN
    RAISE EXCEPTION 'invalid tenant status request' USING ERRCODE = '22023';
  END IF;
  IF NOT private.current_admin_has_permission('TENANTS_MANAGE') THEN
    RAISE EXCEPTION 'tenant manage permission required' USING ERRCODE = '42501';
  END IF;

  UPDATE public."Business"
     SET "isOpen" = p_is_open
   WHERE "id" = p_business_id
   RETURNING jsonb_build_object('id', "id", 'name', "name", 'isOpen', "isOpen")
        INTO updated_business;

  RETURN updated_business;
END;
$function$;
ALTER FUNCTION private.set_admin_business_status(TEXT, BOOLEAN) OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.set_admin_business_status(TEXT, BOOLEAN) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.set_admin_business_status(TEXT, BOOLEAN) TO repute_app_runtime;

CREATE OR REPLACE FUNCTION private.set_admin_business_feature_flag(
  p_business_id TEXT,
  p_feature TEXT,
  p_enabled BOOLEAN
)
RETURNS JSONB
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
DECLARE
  updated_business JSONB;
  feature_key TEXT;
BEGIN
  feature_key := upper(COALESCE(p_feature, ''));
  IF p_business_id IS NULL OR length(p_business_id) = 0 OR length(p_business_id) > 128
     OR p_enabled IS NULL
     OR feature_key NOT IN ('GOOGLE','WHATSAPP','AI','REVIEWS','ORDERS','MENU','QR','BILLING') THEN
    RAISE EXCEPTION 'invalid tenant feature request' USING ERRCODE = '22023';
  END IF;
  IF NOT private.current_admin_has_permission('FEATURE_FLAGS_MANAGE') THEN
    RAISE EXCEPTION 'feature flags manage permission required' USING ERRCODE = '42501';
  END IF;

  UPDATE public."Business"
     SET "adminFeatureFlags" = jsonb_set(
       COALESCE("adminFeatureFlags", '{}'::JSONB),
       ARRAY[feature_key],
       to_jsonb(p_enabled),
       TRUE
     )
   WHERE "id" = p_business_id
   RETURNING jsonb_build_object(
     'id', "id",
     'name', "name",
     'featureFlags', COALESCE("adminFeatureFlags", '{}'::JSONB)
   ) INTO updated_business;

  RETURN updated_business;
END;
$function$;
ALTER FUNCTION private.set_admin_business_feature_flag(TEXT, TEXT, BOOLEAN) OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.set_admin_business_feature_flag(TEXT, TEXT, BOOLEAN) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.set_admin_business_feature_flag(TEXT, TEXT, BOOLEAN) TO repute_app_runtime;

CREATE OR REPLACE FUNCTION private.reset_admin_business_owner_password(
  p_business_id TEXT,
  p_password_hash TEXT,
  p_keep_session_token_hash TEXT,
  p_audit_id TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
DECLARE
  business_exists BOOLEAN;
  owner_count INTEGER := 0;
  revoked_session_count INTEGER := 0;
  actor_id TEXT;
BEGIN
  IF p_business_id IS NULL OR length(p_business_id) = 0 OR length(p_business_id) > 128
     OR p_password_hash IS NULL OR p_password_hash !~ '^[0-9a-f]{32}:[0-9a-f]{128}' OR length(p_password_hash) <> 161
     OR p_audit_id IS NULL OR length(p_audit_id) = 0 OR length(p_audit_id) > 128
     OR (p_keep_session_token_hash IS NOT NULL AND (
       p_keep_session_token_hash !~ '^[0-9a-f]{64}' OR length(p_keep_session_token_hash) <> 64
     )) THEN
    RAISE EXCEPTION 'invalid owner password reset request' USING ERRCODE = '22023';
  END IF;
  IF NOT private.current_admin_has_permission('TENANTS_MANAGE') THEN
    RAISE EXCEPTION 'tenant manage permission required' USING ERRCODE = '42501';
  END IF;

  SELECT EXISTS(SELECT 1 FROM public."Business" AS business WHERE business."id" = p_business_id)
    INTO business_exists;
  IF NOT business_exists THEN
    RETURN NULL;
  END IF;

  PERFORM set_config('app.admin_business_id', p_business_id, TRUE);
  actor_id := private.current_request_user_id();
  UPDATE public."User" AS account
     SET "passwordHash" = p_password_hash
   WHERE account."id" IN (
     SELECT member."userId"
       FROM public."BusinessMember" AS member
      WHERE member."businessId" = p_business_id
        AND member."role" = 'OWNER'
        AND member."userId" IS NOT NULL
   );
  GET DIAGNOSTICS owner_count = ROW_COUNT;

  IF owner_count = 0 THEN
    PERFORM set_config('app.admin_business_id', '', TRUE);
    RETURN jsonb_build_object('businessId', p_business_id, 'ownerCount', 0, 'revokedSessionCount', 0);
  END IF;

  DELETE FROM public."Session" AS session
   WHERE session."userId" IN (
     SELECT member."userId"
       FROM public."BusinessMember" AS member
      WHERE member."businessId" = p_business_id
        AND member."role" = 'OWNER'
        AND member."userId" IS NOT NULL
   )
     AND session."tokenHash" IS DISTINCT FROM p_keep_session_token_hash;
  GET DIAGNOSTICS revoked_session_count = ROW_COUNT;

  INSERT INTO public."AuditLog" ("id","actorUserId","action","entity","entityId","metadata")
  VALUES (
    p_audit_id,
    actor_id,
    'ADMIN_OWNER_PASSWORD_CHANGED',
    'Business',
    p_business_id,
    jsonb_build_object('ownerCount', owner_count, 'revokedSessionCount', revoked_session_count)
  );

  PERFORM set_config('app.admin_business_id', '', TRUE);
  RETURN jsonb_build_object(
    'businessId', p_business_id,
    'ownerCount', owner_count,
    'revokedSessionCount', revoked_session_count
  );
EXCEPTION WHEN OTHERS THEN
  PERFORM set_config('app.admin_business_id', '', TRUE);
  RAISE;
END;
$function$;
ALTER FUNCTION private.reset_admin_business_owner_password(TEXT, TEXT, TEXT, TEXT) OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.reset_admin_business_owner_password(TEXT, TEXT, TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.reset_admin_business_owner_password(TEXT, TEXT, TEXT, TEXT) TO repute_app_runtime;

-- Tenant-export fixture schema. These are disposable, minimal production-shaped
-- tables used only by the signed-identity integration test database.
ALTER TABLE public."Business"
  ADD COLUMN IF NOT EXISTS "aiTone" TEXT,
  ADD COLUMN IF NOT EXISTS "aiLanguage" TEXT,
  ADD COLUMN IF NOT EXISTS "aiAutoDraft" BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS "aiRequireApproval" BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE public."Customer"
  ADD COLUMN IF NOT EXISTS "notes" TEXT;
ALTER TABLE public."Location"
  ADD COLUMN IF NOT EXISTS "googleLocationId" TEXT,
  ADD COLUMN IF NOT EXISTS "googleAccountId" TEXT,
  ADD COLUMN IF NOT EXISTS "lastReviewSyncAt" TIMESTAMP(3);
ALTER TABLE public."Review"
  ADD COLUMN IF NOT EXISTS "sentiment" TEXT,
  ADD COLUMN IF NOT EXISTS "publishedAt" TIMESTAMP(3);
ALTER TABLE public."Order"
  ADD COLUMN IF NOT EXISTS "fulfilmentType" TEXT,
  ADD COLUMN IF NOT EXISTS "paymentMethod" TEXT,
  ADD COLUMN IF NOT EXISTS "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE public."Subscription"
  ADD COLUMN IF NOT EXISTS "provider" TEXT;

CREATE TABLE IF NOT EXISTS public."Menu" (
  "id" TEXT PRIMARY KEY, "businessId" TEXT NOT NULL, "name" TEXT NOT NULL,
  "isPublished" BOOLEAN NOT NULL DEFAULT FALSE,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS public."MenuItem" (
  "id" TEXT PRIMARY KEY, "menuId" TEXT NOT NULL, "name" TEXT NOT NULL,
  "description" TEXT, "price" NUMERIC(10,2) NOT NULL DEFAULT 0,
  "available" BOOLEAN NOT NULL DEFAULT TRUE, "category" TEXT
);
CREATE TABLE IF NOT EXISTS public."SmartQr" (
  "id" TEXT PRIMARY KEY, "businessId" TEXT NOT NULL, "name" TEXT NOT NULL,
  "slug" TEXT NOT NULL, "destination" JSONB NOT NULL DEFAULT '{}'::JSONB,
  "scanCount" INTEGER NOT NULL DEFAULT 0, "isActive" BOOLEAN NOT NULL DEFAULT TRUE
);
CREATE TABLE IF NOT EXISTS public."QrScan" (
  "id" TEXT PRIMARY KEY, "qrId" TEXT NOT NULL,
  "scannedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "source" TEXT, "userAgent" TEXT, "referrer" TEXT
);
CREATE TABLE IF NOT EXISTS public."Consent" (
  "id" TEXT PRIMARY KEY, "customerId" TEXT NOT NULL, "type" TEXT NOT NULL,
  "granted" BOOLEAN NOT NULL DEFAULT FALSE, "grantedAt" TIMESTAMP(3), "revokedAt" TIMESTAMP(3)
);
CREATE TABLE IF NOT EXISTS public."Campaign" (
  "id" TEXT PRIMARY KEY, "businessId" TEXT NOT NULL, "name" TEXT NOT NULL,
  "message" TEXT NOT NULL, "status" TEXT NOT NULL DEFAULT 'DRAFT',
  "scheduledAt" TIMESTAMP(3), "sentCount" INTEGER NOT NULL DEFAULT 0,
  "deliveredCount" INTEGER NOT NULL DEFAULT 0, "failedCount" INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS public."WhatsAppConnection" (
  "id" TEXT PRIMARY KEY, "businessId" TEXT NOT NULL UNIQUE,
  "phoneNumberId" TEXT, "wabaId" TEXT, "displayPhone" TEXT,
  "accessTokenEnc" TEXT, "tokenExpiresAt" TIMESTAMP(3),
  "connectedAt" TIMESTAMP(3), "status" TEXT NOT NULL DEFAULT 'DISCONNECTED'
);
CREATE TABLE IF NOT EXISTS public."CampaignMessage" (
  "id" TEXT PRIMARY KEY, "campaignId" TEXT NOT NULL, "customerId" TEXT,
  "toPhone" TEXT NOT NULL, "status" TEXT NOT NULL DEFAULT 'QUEUED',
  "sentAt" TIMESTAMP(3), "deliveredAt" TIMESTAMP(3), "readAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS public."OrderItem" (
  "id" TEXT PRIMARY KEY, "orderId" TEXT NOT NULL, "menuItemId" TEXT,
  "itemName" TEXT NOT NULL, "quantity" INTEGER NOT NULL DEFAULT 1,
  "unitPrice" NUMERIC(10,2) NOT NULL DEFAULT 0,
  "lineTotal" NUMERIC(10,2) NOT NULL DEFAULT 0
);

-- Export helper reads are constrained to the requested tenant. Indirect tables
-- are bound through their parent relation, never by caller-supplied IDs alone.
DO $block$
DECLARE
  item RECORD;
BEGIN
  FOR item IN SELECT * FROM (VALUES
    ('Business','"id" = NULLIF(current_setting(''app.admin_business_id'', TRUE), '''')'),
    ('BusinessMember','"businessId" = NULLIF(current_setting(''app.admin_business_id'', TRUE), '''')'),
    ('Location','"businessId" = NULLIF(current_setting(''app.admin_business_id'', TRUE), '''')'),
    ('Review','"businessId" = NULLIF(current_setting(''app.admin_business_id'', TRUE), '''')'),
    ('Menu','"businessId" = NULLIF(current_setting(''app.admin_business_id'', TRUE), '''')'),
    ('SmartQr','"businessId" = NULLIF(current_setting(''app.admin_business_id'', TRUE), '''')'),
    ('Customer','"businessId" = NULLIF(current_setting(''app.admin_business_id'', TRUE), '''')'),
    ('Campaign','"businessId" = NULLIF(current_setting(''app.admin_business_id'', TRUE), '''')'),
    ('Subscription','"businessId" = NULLIF(current_setting(''app.admin_business_id'', TRUE), '''')'),
    ('PlanRequest','"businessId" = NULLIF(current_setting(''app.admin_business_id'', TRUE), '''')'),
    ('GoogleConnection','"businessId" = NULLIF(current_setting(''app.admin_business_id'', TRUE), '''')'),
    ('WhatsAppConnection','"businessId" = NULLIF(current_setting(''app.admin_business_id'', TRUE), '''')'),
    ('Notification','"businessId" = NULLIF(current_setting(''app.admin_business_id'', TRUE), '''')'),
    ('ReviewSyncLog','"businessId" = NULLIF(current_setting(''app.admin_business_id'', TRUE), '''')')
  ) AS t(table_name, predicate)
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', item.table_name);
    EXECUTE format('DROP POLICY IF EXISTS admin_tenant_export_owner_select ON public.%I', item.table_name);
    EXECUTE format(
      'CREATE POLICY admin_tenant_export_owner_select ON public.%I FOR SELECT TO rls_context_owner USING (private.current_admin_has_permission(''TENANTS_EXPORT'') AND %s)',
      item.table_name, item.predicate
    );
  END LOOP;
END
$block$;

ALTER TABLE public."MenuItem" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."QrScan" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."Consent" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."CampaignMessage" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."OrderItem" ENABLE ROW LEVEL SECURITY;
CREATE POLICY admin_tenant_export_menu_item_select ON public."MenuItem" FOR SELECT TO rls_context_owner
  USING (private.current_admin_has_permission('TENANTS_EXPORT') AND EXISTS (
    SELECT 1 FROM public."Menu" AS parent WHERE parent."id" = "MenuItem"."menuId"
      AND parent."businessId" = NULLIF(current_setting('app.admin_business_id', TRUE), '')
  ));
CREATE POLICY admin_tenant_export_qr_scan_select ON public."QrScan" FOR SELECT TO rls_context_owner
  USING (private.current_admin_has_permission('TENANTS_EXPORT') AND EXISTS (
    SELECT 1 FROM public."SmartQr" AS parent WHERE parent."id" = "QrScan"."qrId"
      AND parent."businessId" = NULLIF(current_setting('app.admin_business_id', TRUE), '')
  ));
CREATE POLICY admin_tenant_export_consent_select ON public."Consent" FOR SELECT TO rls_context_owner
  USING (private.current_admin_has_permission('TENANTS_EXPORT') AND EXISTS (
    SELECT 1 FROM public."Customer" AS parent WHERE parent."id" = "Consent"."customerId"
      AND parent."businessId" = NULLIF(current_setting('app.admin_business_id', TRUE), '')
  ));
CREATE POLICY admin_tenant_export_campaign_message_select ON public."CampaignMessage" FOR SELECT TO rls_context_owner
  USING (private.current_admin_has_permission('TENANTS_EXPORT') AND EXISTS (
    SELECT 1 FROM public."Campaign" AS parent WHERE parent."id" = "CampaignMessage"."campaignId"
      AND parent."businessId" = NULLIF(current_setting('app.admin_business_id', TRUE), '')
  ));
CREATE POLICY admin_tenant_export_order_item_select ON public."OrderItem" FOR SELECT TO rls_context_owner
  USING (private.current_admin_has_permission('TENANTS_EXPORT') AND EXISTS (
    SELECT 1 FROM public."Order" AS parent WHERE parent."id" = "OrderItem"."orderId"
      AND parent."businessId" = NULLIF(current_setting('app.admin_business_id', TRUE), '')
  ));

GRANT SELECT ("id","name","type","slug","phone","website","isOpen","createdAt","aiTone","aiLanguage","aiAutoDraft","aiRequireApproval") ON public."Business" TO rls_context_owner;
GRANT SELECT ("id","businessId","userId","role") ON public."BusinessMember" TO rls_context_owner;
GRANT SELECT ("id","name","email","role","createdAt") ON public."User" TO rls_context_owner;
GRANT SELECT ("id","businessId","name","address","googleLocationId","googleAccountId","lastReviewSyncAt") ON public."Location" TO rls_context_owner;
GRANT SELECT ("id","businessId","locationId","authorName","rating","text","sentiment","replyStatus","source","createdAt","publishedAt") ON public."Review" TO rls_context_owner;
GRANT SELECT ("id","businessId","name","isPublished","createdAt","updatedAt") ON public."Menu" TO rls_context_owner;
GRANT SELECT ("id","menuId","name","description","price","available","category") ON public."MenuItem" TO rls_context_owner;
GRANT SELECT ("id","businessId","name","slug","destination","scanCount","isActive") ON public."SmartQr" TO rls_context_owner;
GRANT SELECT ("id","qrId","scannedAt","source","userAgent","referrer") ON public."QrScan" TO rls_context_owner;
GRANT SELECT ("id","businessId","name","phone","email","notes","lastInteractionAt","createdAt") ON public."Customer" TO rls_context_owner;
GRANT SELECT ("id","customerId","type","channel","createdAt") ON public."CustomerInteraction" TO rls_context_owner;
GRANT SELECT ("id","customerId","type","granted","grantedAt","revokedAt") ON public."Consent" TO rls_context_owner;
GRANT SELECT ("id","businessId","name","message","status","scheduledAt","sentCount","deliveredCount","failedCount") ON public."Campaign" TO rls_context_owner;
GRANT SELECT ("id","campaignId","customerId","toPhone","status","sentAt","deliveredAt","readAt","createdAt") ON public."CampaignMessage" TO rls_context_owner;
GRANT SELECT ("id","orderNumber","customerId","customerName","customerPhone","fulfilmentType","status","paymentStatus","paymentMethod","total","createdAt","updatedAt") ON public."Order" TO rls_context_owner;
GRANT SELECT ("id","orderId","menuItemId","itemName","quantity","unitPrice","lineTotal") ON public."OrderItem" TO rls_context_owner;
GRANT SELECT ("id","plan","status","monthlyPrice","billingInterval","provider","currentPeriodEnd","trialStartedAt","trialEndsAt","businessId") ON public."Subscription" TO rls_context_owner;
GRANT SELECT ("id","businessId","planCode","planName","price","billingInterval","status","paymentStatus","createdAt","approvedAt","rejectedAt") ON public."PlanRequest" TO rls_context_owner;
GRANT SELECT ("id","businessId","phoneNumberId","wabaId","displayPhone","tokenExpiresAt","connectedAt","status") ON public."WhatsAppConnection" TO rls_context_owner;
GRANT SELECT ("id","userId","businessId","googleAccountId","expiresAt","scope","createdAt","updatedAt") ON public."GoogleConnection" TO rls_context_owner;
GRANT SELECT ("id","businessId","userId","type","title","message","readAt","createdAt") ON public."Notification" TO rls_context_owner;
GRANT SELECT ("id","businessId","locationId","status","provider","imported","updated","error","createdAt") ON public."ReviewSyncLog" TO rls_context_owner;

-- Export access to customer interactions is bound through the tenant's Customer.
CREATE POLICY admin_tenant_export_customer_interaction_select
  ON public."CustomerInteraction" FOR SELECT TO rls_context_owner
  USING (private.current_admin_has_permission('TENANTS_EXPORT') AND EXISTS (
    SELECT 1 FROM public."Customer" AS parent
     WHERE parent."id" = "CustomerInteraction"."customerId"
       AND parent."businessId" = NULLIF(current_setting('app.admin_business_id', TRUE), '')
  ));

CREATE OR REPLACE FUNCTION private.get_admin_business_export(p_business_id TEXT)
RETURNS JSONB
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
DECLARE
  export_data JSONB;
BEGIN
  IF p_business_id IS NULL OR length(p_business_id) = 0 OR length(p_business_id) > 128 THEN
    RAISE EXCEPTION 'invalid tenant export request' USING ERRCODE = '22023';
  END IF;
  IF NOT private.current_admin_has_permission('TENANTS_EXPORT') THEN
    RAISE EXCEPTION 'tenant export permission required' USING ERRCODE = '42501';
  END IF;

  PERFORM set_config('app.admin_business_id', p_business_id, TRUE);

  SELECT jsonb_build_object(
    'business', (
      SELECT jsonb_build_object(
        'id', b."id", 'name', b."name", 'type', b."type", 'slug', b."slug",
        'phone', b."phone", 'website', b."website", 'isOpen', b."isOpen",
        'createdAt', b."createdAt", 'aiTone', b."aiTone", 'aiLanguage', b."aiLanguage",
        'aiAutoDraft', b."aiAutoDraft", 'aiRequireApproval', b."aiRequireApproval"
      ) FROM public."Business" b WHERE b."id" = p_business_id
    ),
    'members', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'id', m."id", 'userId', m."userId", 'role', m."role",
        'user', jsonb_build_object('id', u."id", 'name', u."name", 'email', u."email",
          'role', u."role", 'createdAt', u."createdAt")
      ) ORDER BY m."id")
      FROM public."BusinessMember" m JOIN public."User" u ON u."id" = m."userId"
      WHERE m."businessId" = p_business_id
    ), '[]'::JSONB),
    'locations', COALESCE((SELECT jsonb_agg(to_jsonb(x) ORDER BY x."id") FROM (
      SELECT "id","name","address","googleLocationId","googleAccountId","lastReviewSyncAt"
      FROM public."Location" WHERE "businessId" = p_business_id
    ) x), '[]'::JSONB),
    'reviews', COALESCE((SELECT jsonb_agg(to_jsonb(x) ORDER BY x."id") FROM (
      SELECT "id","locationId","authorName","rating","text","sentiment","replyStatus","source","createdAt","publishedAt"
      FROM public."Review" WHERE "businessId" = p_business_id
    ) x), '[]'::JSONB),
    'menus', COALESCE((SELECT jsonb_agg(to_jsonb(x) ORDER BY x."id") FROM (
      SELECT "id","name","isPublished","createdAt","updatedAt" FROM public."Menu" WHERE "businessId" = p_business_id
    ) x), '[]'::JSONB),
    'menuItems', COALESCE((SELECT jsonb_agg(to_jsonb(x) ORDER BY x."id") FROM (
      SELECT item."id",item."menuId",item."name",item."description",item."price",item."available",item."category"
      FROM public."MenuItem" item JOIN public."Menu" parent ON parent."id" = item."menuId"
      WHERE parent."businessId" = p_business_id
    ) x), '[]'::JSONB),
    'qrCodes', COALESCE((SELECT jsonb_agg(to_jsonb(x) ORDER BY x."id") FROM (
      SELECT "id","name","slug","destination","scanCount","isActive" FROM public."SmartQr" WHERE "businessId" = p_business_id
    ) x), '[]'::JSONB),
    'qrScans', COALESCE((SELECT jsonb_agg(to_jsonb(x) ORDER BY x."id") FROM (
      SELECT scan."id",scan."qrId",scan."scannedAt",scan."source",scan."userAgent",scan."referrer"
      FROM public."QrScan" scan JOIN public."SmartQr" parent ON parent."id" = scan."qrId"
      WHERE parent."businessId" = p_business_id
    ) x), '[]'::JSONB),
    'customers', COALESCE((SELECT jsonb_agg(to_jsonb(x) ORDER BY x."id") FROM (
      SELECT "id","name","phone","email","notes","lastInteractionAt","createdAt"
      FROM public."Customer" WHERE "businessId" = p_business_id
    ) x), '[]'::JSONB),
    'customerInteractions', COALESCE((SELECT jsonb_agg(to_jsonb(x) ORDER BY x."id") FROM (
      SELECT activity."id",activity."customerId",activity."type",activity."channel",activity."createdAt"
      FROM public."CustomerInteraction" activity JOIN public."Customer" parent ON parent."id" = activity."customerId"
      WHERE parent."businessId" = p_business_id
    ) x), '[]'::JSONB),
    'consents', COALESCE((SELECT jsonb_agg(to_jsonb(x) ORDER BY x."id") FROM (
      SELECT consent."id",consent."customerId",consent."type",consent."granted",consent."grantedAt",consent."revokedAt"
      FROM public."Consent" consent JOIN public."Customer" parent ON parent."id" = consent."customerId"
      WHERE parent."businessId" = p_business_id
    ) x), '[]'::JSONB),
    'campaigns', COALESCE((SELECT jsonb_agg(to_jsonb(x) ORDER BY x."id") FROM (
      SELECT "id","name","message","status","scheduledAt","sentCount","deliveredCount","failedCount"
      FROM public."Campaign" WHERE "businessId" = p_business_id
    ) x), '[]'::JSONB),
    'whatsappConnection', (
      SELECT jsonb_build_object('id',"id",'businessId',"businessId",'phoneNumberId',"phoneNumberId",
        'wabaId',"wabaId",'displayPhone',"displayPhone",'tokenExpiresAt',"tokenExpiresAt",
        'connectedAt',"connectedAt",'status',"status")
      FROM public."WhatsAppConnection" WHERE "businessId" = p_business_id
    ),
    'campaignMessages', COALESCE((SELECT jsonb_agg(to_jsonb(x) ORDER BY x."id") FROM (
      SELECT message."id",message."campaignId",message."customerId",message."toPhone",message."status",
        message."sentAt",message."deliveredAt",message."readAt",message."createdAt"
      FROM public."CampaignMessage" message JOIN public."Campaign" parent ON parent."id" = message."campaignId"
      WHERE parent."businessId" = p_business_id
    ) x), '[]'::JSONB),
    'planRequests', COALESCE((SELECT jsonb_agg(to_jsonb(x) ORDER BY x."id") FROM (
      SELECT "id","planCode","planName","price","billingInterval","status","paymentStatus","createdAt","approvedAt","rejectedAt"
      FROM public."PlanRequest" WHERE "businessId" = p_business_id
    ) x), '[]'::JSONB),
    'subscription', (
      SELECT jsonb_build_object('id',"id",'plan',"plan",'status',"status",'monthlyPrice',"monthlyPrice",
        'billingInterval',"billingInterval",'provider',"provider",'currentPeriodEnd',"currentPeriodEnd",
        'trialStartedAt',"trialStartedAt",'trialEndsAt',"trialEndsAt")
      FROM public."Subscription" WHERE "businessId" = p_business_id
    ),
    'notifications', COALESCE((SELECT jsonb_agg(to_jsonb(x) ORDER BY x."id") FROM (
      SELECT "id","userId","type","title","message","readAt","createdAt"
      FROM public."Notification" WHERE "businessId" = p_business_id
    ) x), '[]'::JSONB),
    'reviewSyncLogs', COALESCE((SELECT jsonb_agg(to_jsonb(x) ORDER BY x."id") FROM (
      SELECT "id","locationId","status","provider","imported","updated","error","createdAt"
      FROM public."ReviewSyncLog" WHERE "businessId" = p_business_id
    ) x), '[]'::JSONB),
    'orders', COALESCE((SELECT jsonb_agg(to_jsonb(x) ORDER BY x."id") FROM (
      SELECT "id","orderNumber","customerId","customerName","customerPhone","fulfilmentType","status",
        "paymentStatus","paymentMethod","total","createdAt","updatedAt"
      FROM public."Order" WHERE "businessId" = p_business_id
    ) x), '[]'::JSONB),
    'orderItems', COALESCE((SELECT jsonb_agg(to_jsonb(x) ORDER BY x."id") FROM (
      SELECT item."id",item."orderId",item."menuItemId",item."itemName",item."quantity",item."unitPrice",item."lineTotal"
      FROM public."OrderItem" item JOIN public."Order" parent ON parent."id" = item."orderId"
      WHERE parent."businessId" = p_business_id
    ) x), '[]'::JSONB),
    'googleConnections', COALESCE((SELECT jsonb_agg(to_jsonb(x) ORDER BY x."id") FROM (
      SELECT "id","userId","businessId","googleAccountId","expiresAt","scope","createdAt","updatedAt"
      FROM public."GoogleConnection" WHERE "businessId" = p_business_id
    ) x), '[]'::JSONB)
  )
  INTO export_data;

  PERFORM set_config('app.admin_business_id', '', TRUE);
  IF export_data->'business' IS NULL OR export_data->'business' = 'null'::JSONB THEN
    RETURN NULL;
  END IF;
  RETURN export_data;
EXCEPTION WHEN OTHERS THEN
  PERFORM set_config('app.admin_business_id', '', TRUE);
  RAISE;
END;
$function$;
ALTER FUNCTION private.get_admin_business_export(TEXT) OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.get_admin_business_export(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.get_admin_business_export(TEXT) TO repute_app_runtime;

         OR jsonb_typeof(v_payload->'order_id') IS DISTINCT FROM 'string'
         OR COALESCE(v_payload->>'order_id', '') = ''
         OR jsonb_typeof(v_payload->'interaction_id') IS DISTINCT FROM 'string'
         OR COALESCE(v_payload->>'interaction_id', '') = ''
       ) THEN
      RETURN NULL;
    END IF;

  END IF;

  v_key_id := v_payload->>'kid';
  v_issued_at := (v_payload->>'iat')::BIGINT;
  v_expires_at := (v_payload->>'exp')::BIGINT;
  v_now := floor(extract(epoch FROM statement_timestamp()))::BIGINT;

  IF v_issued_at > v_now + 5
     OR v_expires_at <= v_now
     OR v_expires_at <= v_issued_at
     OR v_expires_at - v_issued_at > 60 THEN
    RETURN NULL;
  END IF;

  SELECT secret
    INTO v_secret
    FROM private.request_signing_keys
   WHERE key_id = v_key_id AND enabled = TRUE;

  IF v_secret IS NULL THEN
    RETURN NULL;
  END IF;

  v_expected_signature := encode(
    extensions.hmac(v_payload_segment, v_secret, 'sha256'),
    'hex'
  );

  IF NOT private.constant_time_text_equal(v_expected_signature, v_parts[2]) THEN
    RETURN NULL;
  END IF;

  IF v_actor_type = 'worker' THEN
    SELECT allowed_scopes
      INTO v_worker_allowed_scopes
      FROM private.worker_identity_keys
     WHERE key_id = v_key_id
       AND worker_name = v_payload->>'worker'
       AND enabled = TRUE;
    IF v_worker_allowed_scopes IS NULL
       OR NOT (ARRAY(SELECT jsonb_array_elements_text(v_payload->'scopes')) <@ v_worker_allowed_scopes) THEN
      RETURN NULL;
    END IF;
  END IF;

  RETURN v_payload;
EXCEPTION
  WHEN OTHERS THEN
    RETURN NULL;
END;
$function$;

GRANT CREATE ON SCHEMA private TO rls_context_owner;
ALTER FUNCTION private.assertion_claims() OWNER TO rls_context_owner;
REVOKE CREATE ON SCHEMA private FROM rls_context_owner;
REVOKE ALL ON FUNCTION private.assertion_claims() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.assertion_claims() TO repute_app_runtime;

-- Session access remains invoker-scoped: the runtime role can see only the
-- session matching the signed subject. The helper owner does not bypass RLS.
ALTER TABLE public."Session" ENABLE ROW LEVEL SECURITY;
GRANT SELECT ON public."Session" TO repute_app_runtime, rls_context_owner;
CREATE POLICY session_read_signed_subject
  ON public."Session"
  FOR SELECT TO repute_app_runtime
  USING (
    private.assertion_claims()->>'actor_type' = 'user'
    AND "userId" = (private.assertion_claims()->>'sub')
    AND "id" IN (SELECT jsonb_array_elements_text(private.assertion_claims()->'sids'))
  );
CREATE POLICY session_read_for_context_owner
  ON public."Session"
  FOR SELECT TO rls_context_owner
  USING (
    current_user = 'rls_context_owner'
    AND (
      (
        "userId" = private.assertion_claims()->>'sub'
        AND "id" IN (SELECT jsonb_array_elements_text(private.assertion_claims()->'sids'))
      )
      OR "tokenHash" = current_setting('app.session_bootstrap_token_hash', TRUE)
    )
  );

GRANT DELETE ON public."Session" TO rls_context_owner;

CREATE OR REPLACE FUNCTION private.lookup_session_identity(p_token_hash TEXT)
RETURNS TABLE(user_id TEXT, session_id TEXT, expires_at TIMESTAMP(3))
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
BEGIN
  PERFORM set_config('app.session_bootstrap_token_hash', p_token_hash, TRUE);
  RETURN QUERY
    SELECT s."userId", s."id", s."expiresAt"
      FROM public."Session" s
     WHERE s."tokenHash" = p_token_hash
       AND s."expiresAt" > statement_timestamp()
     LIMIT 1;
END;
$function$;

GRANT CREATE ON SCHEMA private TO rls_context_owner;
ALTER FUNCTION private.lookup_session_identity(TEXT) OWNER TO rls_context_owner;
REVOKE CREATE ON SCHEMA private FROM rls_context_owner;
REVOKE ALL ON FUNCTION private.lookup_session_identity(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.lookup_session_identity(TEXT) TO repute_app_runtime;

CREATE OR REPLACE FUNCTION private.current_request_user_id()
RETURNS TEXT
LANGUAGE SQL
STABLE
SET search_path = pg_catalog, private, public
AS $function$
  SELECT s."userId"
    FROM public."Session" s
   WHERE private.assertion_claims()->>'actor_type' = 'user'
     AND s."id" IN (SELECT jsonb_array_elements_text(private.assertion_claims()->'sids'))
     AND s."userId" = (private.assertion_claims()->>'sub')
     AND s."expiresAt" > statement_timestamp()
   LIMIT 1
$function$;

REVOKE ALL ON FUNCTION private.current_request_user_id() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.current_request_user_id() TO repute_app_runtime;

CREATE OR REPLACE FUNCTION private.current_worker_name()
RETURNS TEXT
LANGUAGE SQL
STABLE
SET search_path = pg_catalog, private
AS $function$
  SELECT CASE WHEN claims->>'actor_type' = 'worker' THEN claims->>'worker' ELSE NULL END
    FROM (SELECT private.assertion_claims() AS claims) verified
$function$;

CREATE OR REPLACE FUNCTION private.worker_has_scope(p_scope TEXT)
RETURNS BOOLEAN
LANGUAGE SQL
STABLE
SET search_path = pg_catalog, private
AS $function$
  SELECT COALESCE(
    claims->>'actor_type' = 'worker'
    AND EXISTS (
      SELECT 1
        FROM jsonb_array_elements_text(claims->'scopes') AS allowed(scope)
       WHERE allowed.scope = p_scope
    ),
    FALSE
  )
    FROM (SELECT private.assertion_claims() AS claims) verified
$function$;

REVOKE ALL ON FUNCTION private.current_worker_name() FROM PUBLIC;
REVOKE ALL ON FUNCTION private.worker_has_scope(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.current_worker_name() TO repute_app_runtime;
GRANT EXECUTE ON FUNCTION private.worker_has_scope(TEXT) TO repute_app_runtime;

CREATE OR REPLACE FUNCTION private.current_public_scope()
RETURNS TEXT
LANGUAGE SQL
STABLE
SET search_path = pg_catalog, private
AS $function$
  SELECT CASE WHEN claims->>'actor_type' = 'public' THEN claims->>'public_scope' ELSE NULL END
    FROM (SELECT private.assertion_claims() AS claims) verified
$function$;

CREATE OR REPLACE FUNCTION private.current_public_qr_id()
RETURNS TEXT
LANGUAGE SQL
STABLE
SET search_path = pg_catalog, private
AS $function$
  SELECT CASE WHEN claims->>'actor_type' = 'public' THEN claims->>'qr_id' ELSE NULL END
    FROM (SELECT private.assertion_claims() AS claims) verified
$function$;

CREATE OR REPLACE FUNCTION private.current_public_business_id()
RETURNS TEXT
LANGUAGE SQL
STABLE
SET search_path = pg_catalog, private
AS $function$
  SELECT CASE WHEN claims->>'actor_type' = 'public' THEN claims->>'business_id' ELSE NULL END
    FROM (SELECT private.assertion_claims() AS claims) verified
$function$;

CREATE OR REPLACE FUNCTION private.current_public_menu_id()
RETURNS TEXT
LANGUAGE SQL
STABLE
SET search_path = pg_catalog, private
AS $function$
  SELECT CASE WHEN claims->>'actor_type' = 'public' THEN claims->>'menu_id' ELSE NULL END
    FROM (SELECT private.assertion_claims() AS claims) verified
$function$;

REVOKE ALL ON FUNCTION private.current_public_scope() FROM PUBLIC;
REVOKE ALL ON FUNCTION private.current_public_qr_id() FROM PUBLIC;
REVOKE ALL ON FUNCTION private.current_public_business_id() FROM PUBLIC;
CREATE OR REPLACE FUNCTION private.current_public_customer_phone_hash()
RETURNS TEXT
LANGUAGE SQL
STABLE
SET search_path = pg_catalog, private
AS $function$
  SELECT CASE WHEN claims->>'actor_type' = 'public' THEN claims->>'customer_phone_hash' ELSE NULL END
    FROM (SELECT private.assertion_claims() AS claims) verified
$function$;

REVOKE ALL ON FUNCTION private.current_public_menu_id() FROM PUBLIC;
REVOKE ALL ON FUNCTION private.current_public_customer_phone_hash() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.current_public_scope() TO repute_app_runtime;
GRANT EXECUTE ON FUNCTION private.current_public_qr_id() TO repute_app_runtime;
GRANT EXECUTE ON FUNCTION private.current_public_business_id() TO repute_app_runtime;
GRANT EXECUTE ON FUNCTION private.current_public_menu_id() TO repute_app_runtime;
GRANT EXECUTE ON FUNCTION private.current_public_customer_phone_hash() TO repute_app_runtime;

CREATE OR REPLACE FUNCTION private.current_public_order_id()
RETURNS TEXT
LANGUAGE SQL
STABLE
SET search_path = pg_catalog, private
AS $function$
  SELECT CASE WHEN claims->>'actor_type' = 'public' AND claims->>'public_scope' = 'public_order'
    THEN claims->>'order_id' ELSE NULL END
    FROM (SELECT private.assertion_claims() AS claims) verified
$function$;

CREATE OR REPLACE FUNCTION private.current_public_interaction_id()
RETURNS TEXT
LANGUAGE SQL
STABLE
SET search_path = pg_catalog, private
AS $function$
  SELECT CASE WHEN claims->>'actor_type' = 'public' AND claims->>'public_scope' = 'public_order'
    THEN claims->>'interaction_id' ELSE NULL END
    FROM (SELECT private.assertion_claims() AS claims) verified
$function$;

CREATE OR REPLACE FUNCTION private.current_public_menu_ids()
RETURNS TEXT[]
LANGUAGE SQL
STABLE
SET search_path = pg_catalog, private
AS $function$
  SELECT CASE
    WHEN claims->>'actor_type' = 'public' AND claims->>'public_scope' = 'public_order'
      THEN ARRAY(SELECT jsonb_array_elements_text(claims->'menu_ids'))
    ELSE ARRAY[]::TEXT[]
  END
    FROM (SELECT private.assertion_claims() AS claims) verified
$function$;

REVOKE ALL ON FUNCTION private.current_public_menu_ids() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.current_public_menu_ids() TO repute_app_runtime;

REVOKE ALL ON FUNCTION private.current_public_order_id() FROM PUBLIC;
REVOKE ALL ON FUNCTION private.current_public_interaction_id() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.current_public_order_id() TO repute_app_runtime;
GRANT EXECUTE ON FUNCTION private.current_public_interaction_id() TO repute_app_runtime;

-- Minimal RLS-protected table proving that a raw user-id GUC cannot grant access.
CREATE TABLE public.rls_test_resource (
  id TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL,
  body TEXT NOT NULL
);
ALTER TABLE public.rls_test_resource ENABLE ROW LEVEL SECURITY;
CREATE POLICY rls_test_resource_owner_select
  ON public.rls_test_resource
  FOR SELECT TO repute_app_runtime
  USING (owner_user_id = private.current_request_user_id());
CREATE POLICY rls_test_resource_owner_insert
  ON public.rls_test_resource
  FOR INSERT TO repute_app_runtime
  WITH CHECK (owner_user_id = private.current_request_user_id());
GRANT SELECT, INSERT ON public.rls_test_resource TO repute_app_runtime;

-- Worker-only queue/resource table proves signed worker allowlists.
CREATE TABLE public.rls_test_worker_resource (
  id TEXT PRIMARY KEY,
  worker_name TEXT NOT NULL,
  body TEXT NOT NULL
);
ALTER TABLE public.rls_test_worker_resource ENABLE ROW LEVEL SECURITY;
CREATE POLICY rls_test_worker_resource_select
  ON public.rls_test_worker_resource
  FOR SELECT TO repute_app_runtime
  USING (
    worker_name = private.current_worker_name()
    AND private.worker_has_scope('TrialReminderDelivery')
  );
CREATE POLICY rls_test_worker_resource_insert
  ON public.rls_test_worker_resource
  FOR INSERT TO repute_app_runtime
  WITH CHECK (
    worker_name = private.current_worker_name()
    AND private.worker_has_scope('TrialReminderDelivery')
  );
GRANT SELECT, INSERT ON public.rls_test_worker_resource TO repute_app_runtime;
 
-- Announcement publisher has a separate table/action proof, not just a scope
-- claim check. Its policy is independent from the trial-reminder queue above.
CREATE TABLE public.rls_test_announcement_resource (
  id TEXT PRIMARY KEY,
  worker_name TEXT NOT NULL,
  body TEXT NOT NULL
);
ALTER TABLE public.rls_test_announcement_resource ENABLE ROW LEVEL SECURITY;
CREATE POLICY rls_test_announcement_resource_select
  ON public.rls_test_announcement_resource
  FOR SELECT TO repute_app_runtime
  USING (
    worker_name = private.current_worker_name()
    AND private.worker_has_scope('AdminAnnouncement')
  );
CREATE POLICY rls_test_announcement_resource_insert
  ON public.rls_test_announcement_resource
  FOR INSERT TO repute_app_runtime
  WITH CHECK (
    worker_name = private.current_worker_name()
    AND private.worker_has_scope('AdminAnnouncement')
  );
GRANT SELECT, INSERT ON public.rls_test_announcement_resource TO repute_app_runtime;

-- Platform trial alert scan is a read-only worker capability. Push recipient
-- selection and outbox insertion remain outside this worker's database scope.
CREATE TABLE public.rls_test_platform_trial_resource (
  id TEXT PRIMARY KEY,
  worker_name TEXT NOT NULL,
  body TEXT NOT NULL
);
ALTER TABLE public.rls_test_platform_trial_resource ENABLE ROW LEVEL SECURITY;
CREATE POLICY rls_test_platform_trial_resource_select
  ON public.rls_test_platform_trial_resource
  FOR SELECT TO repute_app_runtime
  USING (
    worker_name = private.current_worker_name()
    AND private.worker_has_scope('PlatformTrialAlertScan')
  );
GRANT SELECT ON public.rls_test_platform_trial_resource TO repute_app_runtime;

-- Admin push delivery may read/update its delivery outbox, but it cannot
-- create arbitrary outbox entries or edit/delete push subscriptions.
CREATE TABLE public.rls_test_admin_push_delivery_resource (
  id TEXT PRIMARY KEY,
  worker_name TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  endpoint TEXT NOT NULL,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  payload TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING',
  attempts INTEGER NOT NULL DEFAULT 0,
  "lastError" TEXT,
  "acceptedAt" TIMESTAMP(3),
  "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
ALTER TABLE public.rls_test_admin_push_delivery_resource ENABLE ROW LEVEL SECURITY;
CREATE POLICY rls_test_admin_push_delivery_select
  ON public.rls_test_admin_push_delivery_resource
  FOR SELECT TO repute_app_runtime
  USING (
    worker_name = private.current_worker_name()
    AND private.worker_has_scope('AdminPushDelivery')
  );
CREATE POLICY rls_test_admin_push_delivery_update
  ON public.rls_test_admin_push_delivery_resource
  FOR UPDATE TO repute_app_runtime
  USING (
    worker_name = private.current_worker_name()
    AND private.worker_has_scope('AdminPushDelivery')
  )
  WITH CHECK (
    worker_name = private.current_worker_name()
    AND private.worker_has_scope('AdminPushDelivery')
  );
GRANT SELECT ("id","worker_name","userId","endpoint","p256dh","auth","payload","status","attempts"), UPDATE ("status","attempts","lastError","acceptedAt","nextAttemptAt","updatedAt") ON public.rls_test_admin_push_delivery_resource TO repute_app_runtime;

CREATE TABLE public.rls_test_admin_push_subscription_resource (
  id TEXT PRIMARY KEY,
  endpoint TEXT NOT NULL
);
ALTER TABLE public.rls_test_admin_push_subscription_resource ENABLE ROW LEVEL SECURITY;
CREATE POLICY rls_test_admin_push_subscription_delete
  ON public.rls_test_admin_push_subscription_resource
  FOR DELETE TO repute_app_runtime
  USING (
    private.current_worker_name() = 'admin_push_delivery'
    AND private.worker_has_scope('AdminPushSubscriptionCleanup')
    AND EXISTS (
      SELECT 1
        FROM public.rls_test_admin_push_delivery_resource AS delivery
       WHERE delivery.endpoint = rls_test_admin_push_subscription_resource.endpoint
         AND delivery.status = 'EXPIRED'
         AND delivery.worker_name = private.current_worker_name()
    )
  );
CREATE POLICY rls_test_admin_push_subscription_identity
  ON public.rls_test_admin_push_subscription_resource
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_worker_name() = 'admin_push_delivery'
    AND private.worker_has_scope('AdminPushSubscriptionCleanup')
    AND EXISTS (
      SELECT 1
        FROM public.rls_test_admin_push_delivery_resource AS delivery
       WHERE delivery.endpoint = rls_test_admin_push_subscription_resource.endpoint
         AND delivery.status = 'EXPIRED'
         AND delivery.worker_name = private.current_worker_name()
    )
  );
GRANT SELECT (endpoint), DELETE ON public.rls_test_admin_push_subscription_resource TO repute_app_runtime;

-- Apply the same worker boundary to the real Admin push tables created by
-- migrations, so the test proves production-shaped columns and query paths.
ALTER TABLE public."AdminPushDelivery" ENABLE ROW LEVEL SECURITY;
CREATE POLICY admin_push_delivery_worker_select
  ON public."AdminPushDelivery"
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_worker_name() = 'admin_push_delivery'
    AND private.worker_has_scope('AdminPushDelivery')
  );
CREATE POLICY admin_push_delivery_worker_update
  ON public."AdminPushDelivery"
  FOR UPDATE TO repute_app_runtime
  USING (
    private.current_worker_name() = 'admin_push_delivery'
    AND private.worker_has_scope('AdminPushDelivery')
  )
  WITH CHECK (
    private.current_worker_name() = 'admin_push_delivery'
    AND private.worker_has_scope('AdminPushDelivery')
  );
GRANT SELECT ("id","userId","endpoint","p256dh","auth","payload","status","attempts","nextAttemptAt","createdAt","updatedAt"),
      UPDATE ("status","attempts","lastError","acceptedAt","nextAttemptAt","updatedAt")
  ON public."AdminPushDelivery" TO repute_app_runtime;

ALTER TABLE public."AdminPushSubscription" ENABLE ROW LEVEL SECURITY;
CREATE POLICY admin_push_subscription_expired_select
  ON public."AdminPushSubscription"
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_worker_name() = 'admin_push_delivery'
    AND private.worker_has_scope('AdminPushSubscriptionCleanup')
    AND EXISTS (
      SELECT 1
        FROM public."AdminPushDelivery" AS delivery
       WHERE delivery."endpoint" = public."AdminPushSubscription"."endpoint"
         AND delivery."status" = 'EXPIRED'
    )
  );
CREATE POLICY admin_push_subscription_expired_delete
  ON public."AdminPushSubscription"
  FOR DELETE TO repute_app_runtime
  USING (
    private.current_worker_name() = 'admin_push_delivery'
    AND private.worker_has_scope('AdminPushSubscriptionCleanup')
    AND EXISTS (
      SELECT 1
        FROM public."AdminPushDelivery" AS delivery
       WHERE delivery."endpoint" = public."AdminPushSubscription"."endpoint"
         AND delivery."status" = 'EXPIRED'
    )
  );
GRANT SELECT ("endpoint"), DELETE ON public."AdminPushSubscription" TO repute_app_runtime;


-- A separate worker may fan out Admin push events, but only to active Admins
-- with enabled subscriptions. It cannot inspect or mutate the delivery outbox.
CREATE POLICY admin_push_enqueue_access_select
  ON public."AdminAccess"
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_worker_name() = 'admin_push_enqueue'
    AND private.worker_has_scope('AdminPushEnqueue')
    AND "isActive" = TRUE
    AND "role" IN ('ADMIN','SUPER_ADMIN')
  );
GRANT SELECT ("userId","isActive","role")
  ON public."AdminAccess" TO repute_app_runtime;

CREATE POLICY admin_push_enqueue_subscription_select
  ON public."AdminPushSubscription"
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_worker_name() = 'admin_push_enqueue'
    AND private.worker_has_scope('AdminPushEnqueue')
    AND "enabled" = TRUE
  );
GRANT SELECT ("userId","endpoint","p256dh","auth","enabled")
  ON public."AdminPushSubscription" TO repute_app_runtime;

CREATE OR REPLACE FUNCTION private.admin_push_enqueue_recipient_allowed(
  p_user_id TEXT,
  p_endpoint TEXT,
  p_p256dh TEXT,
  p_auth TEXT
)
RETURNS BOOLEAN
LANGUAGE SQL
STABLE
SET search_path = pg_catalog
AS $function$
  SELECT private.current_worker_name() = 'admin_push_enqueue'
     AND private.worker_has_scope('AdminPushEnqueue')
     AND EXISTS (
       SELECT 1
         FROM public."AdminPushSubscription" AS subscription
         JOIN public."AdminAccess" AS access
           ON access."userId" = subscription."userId"
        WHERE subscription."userId" = p_user_id
          AND subscription."endpoint" = p_endpoint
          AND subscription."p256dh" = p_p256dh
          AND subscription."auth" = p_auth
          AND subscription."enabled" = TRUE
          AND access."isActive" = TRUE
          AND access."role" IN ('ADMIN','SUPER_ADMIN')
     )
$function$;
REVOKE ALL ON FUNCTION private.admin_push_enqueue_recipient_allowed(TEXT,TEXT,TEXT,TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.admin_push_enqueue_recipient_allowed(TEXT,TEXT,TEXT,TEXT) TO repute_app_runtime;

CREATE POLICY admin_push_enqueue_delivery_insert
  ON public."AdminPushDelivery"
  FOR INSERT TO repute_app_runtime
  WITH CHECK (
    private.admin_push_enqueue_recipient_allowed("userId","endpoint","p256dh","auth")
    AND "status" = 'PENDING'
    AND "attempts" = 0
    AND "lastError" IS NULL
    AND "acceptedAt" IS NULL
  );
GRANT INSERT ("id","eventKey","userId","endpoint","p256dh","auth","payload")
  ON public."AdminPushDelivery" TO repute_app_runtime;
GRANT SELECT ("eventKey","endpoint","userId","p256dh","auth","status","attempts","lastError","acceptedAt")
  ON public."AdminPushDelivery" TO repute_app_runtime;
-- ON CONFLICT needs SELECT on its unique-key columns; RLS still hides all rows.
GRANT SELECT ("eventKey","endpoint","userId","p256dh","auth")
  ON public."AdminPushDelivery" TO repute_app_runtime;


-- Minimal production-shaped review-sync tables for the disposable policy proof.
ALTER TABLE public."BusinessMember"
  ADD COLUMN IF NOT EXISTS "userId" TEXT,
  ADD COLUMN IF NOT EXISTS "businessId" TEXT,
  ADD COLUMN IF NOT EXISTS "role" TEXT,
  ADD COLUMN IF NOT EXISTS "permissions" JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE public."Notification"
  ADD COLUMN IF NOT EXISTS "userId" TEXT,
  ADD COLUMN IF NOT EXISTS "type" TEXT,
  ADD COLUMN IF NOT EXISTS "title" TEXT,
  ADD COLUMN IF NOT EXISTS "message" TEXT,
  ADD COLUMN IF NOT EXISTS "readAt" TIMESTAMP(3);

CREATE TABLE IF NOT EXISTS public."GoogleConnection" (
  "id" TEXT PRIMARY KEY,
  "userId" TEXT NOT NULL,
  "businessId" TEXT,
  "googleAccountId" TEXT,
  "accessTokenEnc" TEXT NOT NULL,
  "refreshTokenEnc" TEXT,
  "expiresAt" TIMESTAMP(3),
  "scope" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS public."Location" (
  "id" TEXT PRIMARY KEY,
  "businessId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "address" TEXT,
  "googleLocationId" TEXT,
  "googleAccountId" TEXT,
  "lastReviewSyncAt" TIMESTAMP(3)
);
CREATE TABLE IF NOT EXISTS public."Review" (
  "id" TEXT PRIMARY KEY,
  "businessId" TEXT NOT NULL,
  "locationId" TEXT,
  "googleReviewId" TEXT,
  "authorName" TEXT NOT NULL,
  "rating" INTEGER NOT NULL,
  "text" TEXT,
  "sentiment" TEXT,
  "topics" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  "source" TEXT NOT NULL DEFAULT 'MANUAL',
  "replyStatus" TEXT NOT NULL DEFAULT 'DRAFT',
  "replyState" TEXT,
  "policyViolation" TEXT,
  "reviewReplyUrl" TEXT,
  "googleUpdatedAt" TIMESTAMP(3),
  "syncedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS public."ReviewSyncLog" (
  "id" TEXT PRIMARY KEY,
  "businessId" TEXT NOT NULL,
  "locationId" TEXT,
  "status" TEXT NOT NULL,
  "provider" TEXT NOT NULL DEFAULT 'GOOGLE',
  "imported" INTEGER NOT NULL DEFAULT 0,
  "updated" INTEGER NOT NULL DEFAULT 0,
  "error" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);



CREATE OR REPLACE FUNCTION private.trial_reminder_is_due(p_trial_ends_at TIMESTAMP(3))
RETURNS BOOLEAN
LANGUAGE SQL
STABLE
SET search_path = pg_catalog
AS $function$
  SELECT p_trial_ends_at IS NOT NULL
     AND (
       (p_trial_ends_at AT TIME ZONE 'UTC') <= CURRENT_TIMESTAMP
       OR (
         (((p_trial_ends_at AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata')::date
           - (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::date) IN (0,1,2,4)
       )
     )
$function$;
REVOKE ALL ON FUNCTION private.trial_reminder_is_due(TIMESTAMP(3)) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.trial_reminder_is_due(TIMESTAMP(3)) TO repute_app_runtime;

-- Trial reminder worker uses a narrow subscription/member/notification path.
ALTER TABLE public."Subscription"
  ADD COLUMN IF NOT EXISTS "businessId" TEXT,
  ADD COLUMN IF NOT EXISTS "status" TEXT,
  ADD COLUMN IF NOT EXISTS "trialEndsAt" TIMESTAMP(3);

ALTER TABLE public."Subscription" ENABLE ROW LEVEL SECURITY;
CREATE POLICY trial_reminder_subscription_select
  ON public."Subscription"
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_worker_name() = 'trial_reminder'
    AND private.worker_has_scope('TrialReminderDelivery')
    AND "status" = 'TRIAL'
    AND private.trial_reminder_is_due("trialEndsAt")
  );
GRANT SELECT ("businessId","status","trialEndsAt")
  ON public."Subscription" TO repute_app_runtime;

CREATE POLICY trial_reminder_business_member_select
  ON public."BusinessMember"
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_worker_name() = 'trial_reminder'
    AND private.worker_has_scope('TrialReminderDelivery')
    AND "role" = 'OWNER'
    AND EXISTS (
      SELECT 1 FROM public."Subscription" AS subscription
       WHERE subscription."businessId" = public."BusinessMember"."businessId"
         AND subscription."status" = 'TRIAL'
         AND private.trial_reminder_is_due(subscription."trialEndsAt")
    )
  );
GRANT SELECT ("userId","businessId","role")
  ON public."BusinessMember" TO repute_app_runtime;

ALTER TABLE public."TrialReminderDelivery" ENABLE ROW LEVEL SECURITY;
CREATE POLICY trial_reminder_delivery_select
  ON public."TrialReminderDelivery"
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_worker_name() = 'trial_reminder'
    AND private.worker_has_scope('TrialReminderDelivery')
    AND "reminderKey" IN ('TRIAL_D4','TRIAL_D2','TRIAL_D1','TRIAL_D0','TRIAL_EXPIRED')
    AND EXISTS (
      SELECT 1 FROM public."Subscription" AS subscription
       WHERE subscription."businessId" = public."TrialReminderDelivery"."businessId"
         AND subscription."status" = 'TRIAL'
         AND private.trial_reminder_is_due(subscription."trialEndsAt")
    )
  );
CREATE POLICY trial_reminder_delivery_insert
  ON public."TrialReminderDelivery"
  FOR INSERT TO repute_app_runtime
  WITH CHECK (
    private.current_worker_name() = 'trial_reminder'
    AND private.worker_has_scope('TrialReminderDelivery')
    AND "reminderKey" IN ('TRIAL_D4','TRIAL_D2','TRIAL_D1','TRIAL_D0','TRIAL_EXPIRED')
    AND EXISTS (
      SELECT 1 FROM public."Subscription" AS subscription
       WHERE subscription."businessId" = public."TrialReminderDelivery"."businessId"
         AND subscription."status" = 'TRIAL'
         AND private.trial_reminder_is_due(subscription."trialEndsAt")
    )
  );
GRANT SELECT ("businessId","reminderKey"),
      INSERT ("businessId","reminderKey")
  ON public."TrialReminderDelivery" TO repute_app_runtime;

CREATE POLICY trial_reminder_notification_insert
  ON public."Notification"
  FOR INSERT TO repute_app_runtime
  WITH CHECK (
    private.current_worker_name() = 'trial_reminder'
    AND private.worker_has_scope('TrialReminderDelivery')
    AND "type" = 'TRIAL_REMINDER'
    AND "businessId" IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM public."BusinessMember" AS member
       WHERE member."businessId" = public."Notification"."businessId"
         AND member."userId" = public."Notification"."userId"
         AND member."role" = 'OWNER'
    )
    AND EXISTS (
      SELECT 1 FROM public."Subscription" AS subscription
       WHERE subscription."businessId" = public."Notification"."businessId"
         AND subscription."status" = 'TRIAL'
         AND private.trial_reminder_is_due(subscription."trialEndsAt")
    )
  );
GRANT INSERT ("id","userId","businessId","type","title","message","createdAt")
  ON public."Notification" TO repute_app_runtime;


-- Announcement publisher audience lookup columns and PlanRequest fixture.
ALTER TABLE public."Business"
  ADD COLUMN IF NOT EXISTS "type" TEXT,
  ADD COLUMN IF NOT EXISTS "name" TEXT,
  ADD COLUMN IF NOT EXISTS "slug" TEXT,
  ADD COLUMN IF NOT EXISTS "logoUrl" TEXT,
  ADD COLUMN IF NOT EXISTS "phone" TEXT,
  ADD COLUMN IF NOT EXISTS "website" TEXT,
  ADD COLUMN IF NOT EXISTS "isOpen" BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS "adminFeatureFlags" JSONB,
  ADD COLUMN IF NOT EXISTS "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE public."Subscription"
  ADD COLUMN IF NOT EXISTS "plan" TEXT,
  ADD COLUMN IF NOT EXISTS "monthlyPrice" NUMERIC(10,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "billingInterval" TEXT NOT NULL DEFAULT 'MONTH',
  ADD COLUMN IF NOT EXISTS "currentPeriodEnd" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "trialStartedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "trialEndsAt" TIMESTAMP(3);
CREATE TABLE IF NOT EXISTS public."PlanRequest" (
  "id" TEXT PRIMARY KEY,
  "businessId" TEXT NOT NULL,
  "isCustom" BOOLEAN NOT NULL DEFAULT FALSE,
  "status" TEXT NOT NULL DEFAULT 'PENDING'
);
ALTER TABLE public."PlanRequest"
  ADD COLUMN IF NOT EXISTS "businessId" TEXT,
  ADD COLUMN IF NOT EXISTS "planCode" TEXT,
  ADD COLUMN IF NOT EXISTS "planName" TEXT,
  ADD COLUMN IF NOT EXISTS "price" NUMERIC(10,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "billingInterval" TEXT NOT NULL DEFAULT 'MONTH',
  ADD COLUMN IF NOT EXISTS "paymentStatus" TEXT NOT NULL DEFAULT 'MANUAL',
  ADD COLUMN IF NOT EXISTS "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  ADD COLUMN IF NOT EXISTS "approvedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "rejectedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "isCustom" BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS "status" TEXT NOT NULL DEFAULT 'PENDING';

-- Announcement publisher may read due announcements and update publication state only.
ALTER TABLE public."AdminAnnouncement" ENABLE ROW LEVEL SECURITY;
CREATE POLICY announcement_publisher_select
  ON public."AdminAnnouncement"
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_worker_name() = 'announcement_publisher'
    AND private.worker_has_scope('AdminAnnouncement')
  );
CREATE POLICY announcement_publisher_update
  ON public."AdminAnnouncement"
  FOR UPDATE TO repute_app_runtime
  USING (
    private.current_worker_name() = 'announcement_publisher'
    AND private.worker_has_scope('AdminAnnouncement')
    AND "status" IN ('SCHEDULED','PUBLISHED')
  )
  WITH CHECK (
    private.current_worker_name() = 'announcement_publisher'
    AND private.worker_has_scope('AdminAnnouncement')
    AND "status" IN ('PUBLISHED','EXPIRED')
  );
GRANT SELECT ("id","status","publishAt","expiresAt","audience","businessIds","title","message","publishedAt"),
      UPDATE ("status","publishedAt","updatedAt")
  ON public."AdminAnnouncement" TO repute_app_runtime;

ALTER TABLE public."Business" ENABLE ROW LEVEL SECURITY;
CREATE POLICY announcement_publisher_business_select
  ON public."Business"
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_worker_name() = 'announcement_publisher'
    AND private.worker_has_scope('AdminAnnouncement')
  );
GRANT SELECT ("id","type") ON public."Business" TO repute_app_runtime;

CREATE POLICY announcement_publisher_subscription_select
  ON public."Subscription"
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_worker_name() = 'announcement_publisher'
    AND private.worker_has_scope('AdminAnnouncement')
  );
GRANT SELECT ("businessId","status","trialEndsAt","currentPeriodEnd")
  ON public."Subscription" TO repute_app_runtime;

ALTER TABLE public."PlanRequest" ENABLE ROW LEVEL SECURITY;
CREATE POLICY announcement_publisher_plan_request_select
  ON public."PlanRequest"
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_worker_name() = 'announcement_publisher'
    AND private.worker_has_scope('AdminAnnouncement')
  );
GRANT SELECT ("businessId","isCustom","status")
  ON public."PlanRequest" TO repute_app_runtime;

CREATE POLICY announcement_publisher_business_member_select
  ON public."BusinessMember"
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_worker_name() = 'announcement_publisher'
    AND private.worker_has_scope('AdminAnnouncement')
    AND "role" = 'OWNER'
  );

CREATE POLICY announcement_publisher_notification_select
  ON public."Notification"
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_worker_name() = 'announcement_publisher'
    AND private.worker_has_scope('AdminAnnouncement')
    AND "type" LIKE 'ANNOUNCEMENT:%'
  );
CREATE POLICY announcement_publisher_notification_insert
  ON public."Notification"
  FOR INSERT TO repute_app_runtime
  WITH CHECK (
    private.current_worker_name() = 'announcement_publisher'
    AND private.worker_has_scope('AdminAnnouncement')
    AND "type" LIKE 'ANNOUNCEMENT:%'
    AND "businessId" IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM public."BusinessMember" AS member
       WHERE member."businessId" = public."Notification"."businessId"
         AND member."userId" = public."Notification"."userId"
         AND member."role" = 'OWNER'
    )
  );
GRANT SELECT ("type","userId","businessId"),
      INSERT ("id","userId","businessId","type","title","message","createdAt")
  ON public."Notification" TO repute_app_runtime;

-- Platform trial alert scan is read-only and sees only trials ending within 24 hours.
CREATE POLICY platform_trial_alert_subscription_select
  ON public."Subscription"
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_worker_name() = 'platform_trial_alert'
    AND private.worker_has_scope('PlatformTrialAlertScan')
    AND "status" = 'TRIAL'
    AND "trialEndsAt" > CURRENT_TIMESTAMP
    AND "trialEndsAt" <= CURRENT_TIMESTAMP + INTERVAL '24 hours'
  );
GRANT SELECT ("businessId","status","trialEndsAt")
  ON public."Subscription" TO repute_app_runtime;

CREATE POLICY platform_trial_alert_business_select
  ON public."Business"
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_worker_name() = 'platform_trial_alert'
    AND private.worker_has_scope('PlatformTrialAlertScan')
    AND EXISTS (
      SELECT 1
        FROM public."Subscription" AS subscription
       WHERE subscription."businessId" = public."Business"."id"
         AND subscription."status" = 'TRIAL'
         AND subscription."trialEndsAt" > CURRENT_TIMESTAMP
         AND subscription."trialEndsAt" <= CURRENT_TIMESTAMP + INTERVAL '24 hours'
    )
  );
GRANT SELECT ("id","name") ON public."Business" TO repute_app_runtime;

-- Review sync worker: tenant relationships and column-level capabilities.
ALTER TABLE public."Location" ENABLE ROW LEVEL SECURITY;
CREATE POLICY review_sync_location_select
  ON public."Location"
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_worker_name() = 'review_sync'
    AND private.worker_has_scope('ReviewSync')
    AND "googleLocationId" IS NOT NULL
    AND "googleAccountId" IS NOT NULL
  );
CREATE POLICY review_sync_location_update
  ON public."Location"
  FOR UPDATE TO repute_app_runtime
  USING (
    private.current_worker_name() = 'review_sync'
    AND private.worker_has_scope('ReviewSync')
    AND "googleLocationId" IS NOT NULL
    AND "googleAccountId" IS NOT NULL
  )
  WITH CHECK (
    private.current_worker_name() = 'review_sync'
    AND private.worker_has_scope('ReviewSync')
    AND "googleLocationId" IS NOT NULL
    AND "googleAccountId" IS NOT NULL
  );
GRANT SELECT ("id","businessId","name","googleLocationId","googleAccountId"),
      UPDATE ("lastReviewSyncAt")
  ON public."Location" TO repute_app_runtime;

ALTER TABLE public."BusinessMember" ENABLE ROW LEVEL SECURITY;
CREATE POLICY review_sync_business_member_select
  ON public."BusinessMember"
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_worker_name() = 'review_sync'
    AND private.worker_has_scope('ReviewSync')
    AND EXISTS (
      SELECT 1 FROM public."Location" AS location
       WHERE location."businessId" = public."BusinessMember"."businessId"
         AND location."googleLocationId" IS NOT NULL
         AND location."googleAccountId" IS NOT NULL
    )
  );
GRANT SELECT ("userId","businessId") ON public."BusinessMember" TO repute_app_runtime;

ALTER TABLE public."GoogleConnection" ENABLE ROW LEVEL SECURITY;
CREATE POLICY review_sync_google_connection_select
  ON public."GoogleConnection"
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_worker_name() = 'review_sync'
    AND private.worker_has_scope('ReviewSync')
    AND (
      EXISTS (
        SELECT 1 FROM public."Location" AS location
         WHERE location."businessId" = public."GoogleConnection"."businessId"
           AND location."googleLocationId" IS NOT NULL
           AND location."googleAccountId" IS NOT NULL
      )
      OR (
        public."GoogleConnection"."businessId" IS NULL
        AND EXISTS (
          SELECT 1
            FROM public."BusinessMember" AS member
            JOIN public."Location" AS location
              ON location."businessId" = member."businessId"
           WHERE member."userId" = public."GoogleConnection"."userId"
             AND location."googleLocationId" IS NOT NULL
             AND location."googleAccountId" IS NOT NULL
        )
      )
    )
  );
CREATE POLICY review_sync_google_connection_update
  ON public."GoogleConnection"
  FOR UPDATE TO repute_app_runtime
  USING (
    private.current_worker_name() = 'review_sync'
    AND private.worker_has_scope('ReviewSync')
    AND (
      EXISTS (
        SELECT 1 FROM public."Location" AS location
         WHERE location."businessId" = public."GoogleConnection"."businessId"
           AND location."googleLocationId" IS NOT NULL
           AND location."googleAccountId" IS NOT NULL
      )
      OR (
        public."GoogleConnection"."businessId" IS NULL
        AND EXISTS (
          SELECT 1
            FROM public."BusinessMember" AS member
            JOIN public."Location" AS location
              ON location."businessId" = member."businessId"
           WHERE member."userId" = public."GoogleConnection"."userId"
             AND location."googleLocationId" IS NOT NULL
             AND location."googleAccountId" IS NOT NULL
        )
      )
    )
  )
  WITH CHECK (
    private.current_worker_name() = 'review_sync'
    AND private.worker_has_scope('ReviewSync')
  );
GRANT SELECT ("id","userId","businessId","accessTokenEnc","refreshTokenEnc","expiresAt","createdAt"),
      UPDATE ("accessTokenEnc","expiresAt","updatedAt")
  ON public."GoogleConnection" TO repute_app_runtime;

ALTER TABLE public."Review" ENABLE ROW LEVEL SECURITY;
CREATE POLICY review_sync_review_select
  ON public."Review"
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_worker_name() = 'review_sync'
    AND private.worker_has_scope('ReviewSync')
    AND "locationId" IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM public."Location" AS location
       WHERE location."id" = public."Review"."locationId"
         AND location."businessId" = public."Review"."businessId"
    )
  );
CREATE POLICY review_sync_review_insert
  ON public."Review"
  FOR INSERT TO repute_app_runtime
  WITH CHECK (
    private.current_worker_name() = 'review_sync'
    AND private.worker_has_scope('ReviewSync')
    AND "locationId" IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM public."Location" AS location
       WHERE location."id" = public."Review"."locationId"
         AND location."businessId" = public."Review"."businessId"
    )
  );
CREATE POLICY review_sync_review_update
  ON public."Review"
  FOR UPDATE TO repute_app_runtime
  USING (
    private.current_worker_name() = 'review_sync'
    AND private.worker_has_scope('ReviewSync')
    AND "locationId" IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM public."Location" AS location
       WHERE location."id" = public."Review"."locationId"
         AND location."businessId" = public."Review"."businessId"
    )
  )
  WITH CHECK (
    private.current_worker_name() = 'review_sync'
    AND private.worker_has_scope('ReviewSync')
    AND "locationId" IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM public."Location" AS location
       WHERE location."id" = public."Review"."locationId"
         AND location."businessId" = public."Review"."businessId"
    )
  );
GRANT SELECT ("id","businessId","locationId","googleReviewId"),
      INSERT ("id","businessId","locationId","googleReviewId","authorName","rating","text","source","sentiment","topics","replyState","policyViolation","reviewReplyUrl","googleUpdatedAt","syncedAt"),
      UPDATE ("businessId","locationId","googleReviewId","authorName","rating","text","source","sentiment","topics","replyState","policyViolation","reviewReplyUrl","googleUpdatedAt","syncedAt")
  ON public."Review" TO repute_app_runtime;

ALTER TABLE public."ReviewSyncLog" ENABLE ROW LEVEL SECURITY;
CREATE POLICY review_sync_log_insert
  ON public."ReviewSyncLog"
  FOR INSERT TO repute_app_runtime
  WITH CHECK (
    private.current_worker_name() = 'review_sync'
    AND private.worker_has_scope('ReviewSync')
    AND "locationId" IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM public."Location" AS location
       WHERE location."id" = public."ReviewSyncLog"."locationId"
         AND location."businessId" = public."ReviewSyncLog"."businessId"
    )
  );
GRANT INSERT ("id","businessId","locationId","status","provider","imported","updated","error","createdAt")
  ON public."ReviewSyncLog" TO repute_app_runtime;

ALTER TABLE public."Notification" ENABLE ROW LEVEL SECURITY;
CREATE POLICY review_sync_notification_insert
  ON public."Notification"
  FOR INSERT TO repute_app_runtime
  WITH CHECK (
    private.current_worker_name() = 'review_sync'
    AND private.worker_has_scope('ReviewSync')
    AND "type" = 'NEW_REVIEWS'
    AND "businessId" IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM public."BusinessMember" AS member
       WHERE member."businessId" = public."Notification"."businessId"
         AND member."userId" = public."Notification"."userId"
    )
  );
GRANT INSERT ("id","userId","businessId","type","title","message","createdAt")
  ON public."Notification" TO repute_app_runtime;

-- Production-shaped Admin webhook worker policies and column grants.
ALTER TABLE public."AdminWebhookEndpoint" ENABLE ROW LEVEL SECURITY;
CREATE POLICY admin_webhook_endpoint_select
  ON public."AdminWebhookEndpoint"
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_worker_name() = 'admin_webhook'
    AND private.worker_has_scope('AdminWebhookDelivery')
    AND "enabled" = TRUE
  );
CREATE POLICY admin_webhook_endpoint_update
  ON public."AdminWebhookEndpoint"
  FOR UPDATE TO repute_app_runtime
  USING (
    private.current_worker_name() = 'admin_webhook'
    AND private.worker_has_scope('AdminWebhookDelivery')
    AND "enabled" = TRUE
  )
  WITH CHECK (
    private.current_worker_name() = 'admin_webhook'
    AND private.worker_has_scope('AdminWebhookDelivery')
    AND "enabled" = TRUE
  );
GRANT SELECT ("id","url","secret","enabled","lastEventAt"),
      UPDATE ("lastEventAt","updatedAt")
  ON public."AdminWebhookEndpoint" TO repute_app_runtime;

ALTER TABLE public."AdminWebhookDelivery" ENABLE ROW LEVEL SECURITY;
CREATE POLICY admin_webhook_delivery_select
  ON public."AdminWebhookDelivery"
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_worker_name() = 'admin_webhook'
    AND private.worker_has_scope('AdminWebhookDelivery')
    AND EXISTS (
      SELECT 1 FROM public."AdminWebhookEndpoint" AS endpoint
       WHERE endpoint."id" = public."AdminWebhookDelivery"."endpointId"
         AND endpoint."enabled" = TRUE
    )
  );
CREATE POLICY admin_webhook_delivery_insert
  ON public."AdminWebhookDelivery"
  FOR INSERT TO repute_app_runtime
  WITH CHECK (
    private.current_worker_name() = 'admin_webhook'
    AND private.worker_has_scope('AdminWebhookDelivery')
    AND EXISTS (
      SELECT 1 FROM public."AdminWebhookEndpoint" AS endpoint
       WHERE endpoint."id" = public."AdminWebhookDelivery"."endpointId"
         AND endpoint."enabled" = TRUE
    )
  );
CREATE POLICY admin_webhook_delivery_update
  ON public."AdminWebhookDelivery"
  FOR UPDATE TO repute_app_runtime
  USING (
    private.current_worker_name() = 'admin_webhook'
    AND private.worker_has_scope('AdminWebhookDelivery')
    AND EXISTS (
      SELECT 1 FROM public."AdminWebhookEndpoint" AS endpoint
       WHERE endpoint."id" = public."AdminWebhookDelivery"."endpointId"
         AND endpoint."enabled" = TRUE
    )
  )
  WITH CHECK (
    private.current_worker_name() = 'admin_webhook'
    AND private.worker_has_scope('AdminWebhookDelivery')
    AND EXISTS (
      SELECT 1 FROM public."AdminWebhookEndpoint" AS endpoint
       WHERE endpoint."id" = public."AdminWebhookDelivery"."endpointId"
         AND endpoint."enabled" = TRUE
    )
  );
GRANT SELECT ("id","endpointId","auditId","eventType","payload","status","attempts","responseCode","error","nextAttemptAt","deliveredAt","createdAt","updatedAt"),
      INSERT ("id","endpointId","auditId","eventType","payload"),
      UPDATE ("status","attempts","responseCode","error","nextAttemptAt","deliveredAt","updatedAt")
  ON public."AdminWebhookDelivery" TO repute_app_runtime;

CREATE TABLE IF NOT EXISTS public."AuditLog" (
  "id" TEXT PRIMARY KEY,
  "actorUserId" TEXT,
  "action" TEXT NOT NULL,
  "entity" TEXT NOT NULL,
  "entityId" TEXT,
  "metadata" JSONB,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
ALTER TABLE public."AuditLog" ENABLE ROW LEVEL SECURITY;
CREATE POLICY admin_webhook_audit_select
  ON public."AuditLog"
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_worker_name() = 'admin_webhook'
    AND private.worker_has_scope('AdminWebhookDelivery')
  );
GRANT SELECT ("id","action","createdAt","entity","entityId","actorUserId","metadata")
  ON public."AuditLog" TO repute_app_runtime;



-- A minimal webhook delivery resource for two-session SKIP LOCKED testing.
CREATE TABLE public.rls_test_webhook_delivery_claim (
  id TEXT PRIMARY KEY,
  worker_name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING',
  attempts INTEGER NOT NULL DEFAULT 0
);
ALTER TABLE public.rls_test_webhook_delivery_claim ENABLE ROW LEVEL SECURITY;
CREATE POLICY rls_test_webhook_delivery_select
  ON public.rls_test_webhook_delivery_claim
  FOR SELECT TO repute_app_runtime
  USING (
    worker_name = private.current_worker_name()
    AND private.worker_has_scope('AdminWebhookDelivery')
  );
CREATE POLICY rls_test_webhook_delivery_update
  ON public.rls_test_webhook_delivery_claim
  FOR UPDATE TO repute_app_runtime
  USING (
    worker_name = private.current_worker_name()
    AND private.worker_has_scope('AdminWebhookDelivery')
  )
  WITH CHECK (
    worker_name = private.current_worker_name()
    AND private.worker_has_scope('AdminWebhookDelivery')
  );
GRANT SELECT (id, worker_name, status, attempts),
      UPDATE (status, attempts)
  ON public.rls_test_webhook_delivery_claim TO repute_app_runtime;





-- Public QR scan context is constrained to one active QR and its business.
CREATE TABLE public.rls_test_public_qr (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  scan_count INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE public.rls_test_public_scan (
  id TEXT PRIMARY KEY,
  qr_id TEXT NOT NULL,
  business_id TEXT NOT NULL
);
ALTER TABLE public.rls_test_public_qr ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.rls_test_public_scan ENABLE ROW LEVEL SECURITY;
CREATE POLICY rls_test_public_qr_select
  ON public.rls_test_public_qr
  FOR SELECT TO repute_app_runtime
  USING (
    active
    AND private.current_public_scope() IN ('qr_scan', 'public_menu', 'public_order')
    AND id = private.current_public_qr_id()
    AND business_id = private.current_public_business_id()
  );
CREATE POLICY rls_test_public_qr_update
  ON public.rls_test_public_qr
  FOR UPDATE TO repute_app_runtime
  USING (
    active
    AND private.current_public_scope() = 'qr_scan'
    AND id = private.current_public_qr_id()
    AND business_id = private.current_public_business_id()
  )
  WITH CHECK (
    active
    AND private.current_public_scope() = 'qr_scan'
    AND id = private.current_public_qr_id()
    AND business_id = private.current_public_business_id()
  );
CREATE POLICY rls_test_public_scan_insert
  ON public.rls_test_public_scan
  FOR INSERT TO repute_app_runtime
  WITH CHECK (
    private.current_public_scope() = 'qr_scan'
    AND business_id = private.current_public_business_id()
    AND EXISTS (
      SELECT 1
        FROM public.rls_test_public_qr q
       WHERE q.id = qr_id
         AND q.business_id = public.rls_test_public_scan.business_id
         AND q.active = TRUE
    )
  );
GRANT SELECT, UPDATE ON public.rls_test_public_qr TO repute_app_runtime;
GRANT INSERT ON public.rls_test_public_scan TO repute_app_runtime;


-- Published-menu reads are bound to one active QR, business, and selected menu.
CREATE TABLE public.rls_test_public_menu (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL,
  is_published BOOLEAN NOT NULL DEFAULT FALSE
);
CREATE TABLE public.rls_test_public_menu_item (
  id TEXT PRIMARY KEY,
  menu_id TEXT NOT NULL,
  available BOOLEAN NOT NULL DEFAULT TRUE
);
ALTER TABLE public.rls_test_public_menu ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.rls_test_public_menu_item ENABLE ROW LEVEL SECURITY;
CREATE POLICY rls_test_public_menu_select
  ON public.rls_test_public_menu
  FOR SELECT TO repute_app_runtime
  USING (
    is_published = TRUE
    AND private.current_public_scope() IN ('public_menu', 'public_order')
    AND (
      (private.current_public_scope() = 'public_menu' AND id = private.current_public_menu_id())
      OR (private.current_public_scope() = 'public_order' AND id = ANY(private.current_public_menu_ids()))
    )
    AND business_id = private.current_public_business_id()
    AND EXISTS (
      SELECT 1 FROM public.rls_test_public_qr q
       WHERE q.id = private.current_public_qr_id()
         AND q.business_id = public.rls_test_public_menu.business_id
         AND q.active = TRUE
    )
  );
CREATE POLICY rls_test_public_menu_item_select
  ON public.rls_test_public_menu_item
  FOR SELECT TO repute_app_runtime
  USING (
    available = TRUE
    AND EXISTS (
      SELECT 1 FROM public.rls_test_public_menu m
       WHERE m.id = menu_id
    )
  );
GRANT SELECT ON public.rls_test_public_menu, public.rls_test_public_menu_item TO repute_app_runtime;

-- Public checkout can identify only the customer who supplied the verified phone hash.
CREATE TABLE public.rls_test_public_customer (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL,
  phone_hash TEXT NOT NULL,
  name TEXT,
  last_interaction_at TIMESTAMPTZ
);
ALTER TABLE public.rls_test_public_customer ENABLE ROW LEVEL SECURITY;
CREATE POLICY rls_test_public_customer_select
  ON public.rls_test_public_customer
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_public_scope() = 'public_order'
    AND business_id = private.current_public_business_id()
    AND phone_hash = private.current_public_customer_phone_hash()
    AND phone_hash_version = private.current_public_customer_phone_hash_version()
  );
CREATE POLICY rls_test_public_customer_insert
  ON public.rls_test_public_customer
  FOR INSERT TO repute_app_runtime
  WITH CHECK (
    private.current_public_scope() = 'public_order'
    AND business_id = private.current_public_business_id()
    AND phone_hash = private.current_public_customer_phone_hash()
    AND phone_hash_version = private.current_public_customer_phone_hash_version()
    AND EXISTS (
      SELECT 1 FROM public.rls_test_public_menu m
       WHERE m.id = ANY(private.current_public_menu_ids())
         AND m.business_id = public.rls_test_public_customer.business_id
    )
    AND EXISTS (
      SELECT 1 FROM public.rls_test_public_qr q
       WHERE q.id = private.current_public_qr_id()
         AND q.business_id = public.rls_test_public_customer.business_id
         AND q.active = TRUE
    )
  );
CREATE POLICY rls_test_public_customer_update
  ON public.rls_test_public_customer
  FOR UPDATE TO repute_app_runtime
  USING (
    private.current_public_scope() = 'public_order'
    AND business_id = private.current_public_business_id()
    AND phone_hash = private.current_public_customer_phone_hash()
    AND phone_hash_version = private.current_public_customer_phone_hash_version()
  )
  WITH CHECK (
    private.current_public_scope() = 'public_order'
    AND business_id = private.current_public_business_id()
    AND phone_hash = private.current_public_customer_phone_hash()
    AND phone_hash_version = private.current_public_customer_phone_hash_version()
  );
GRANT SELECT, INSERT ON public.rls_test_public_customer TO repute_app_runtime;
GRANT UPDATE (name, last_interaction_at) ON public.rls_test_public_customer TO repute_app_runtime;

CREATE TABLE public.rls_test_public_order (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL,
  menu_id TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  order_number TEXT NOT NULL
);
ALTER TABLE public.rls_test_public_order ENABLE ROW LEVEL SECURITY;
CREATE POLICY rls_test_public_order_select
  ON public.rls_test_public_order
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_public_scope() = 'public_order'
    AND id = private.current_public_order_id()
    AND business_id = private.current_public_business_id()
    AND menu_id = private.current_public_menu_id()
    AND EXISTS (
      SELECT 1 FROM public.rls_test_public_customer c
       WHERE c.id = public.rls_test_public_order.customer_id
         AND c.business_id = public.rls_test_public_order.business_id
         AND c.phone_hash = private.current_public_customer_phone_hash()
         AND c.phone_hash_version = private.current_public_customer_phone_hash_version()
    AND phone_hash_version = private.current_public_customer_phone_hash_version()
    )
    AND EXISTS (
      SELECT 1 FROM public.rls_test_public_menu m
       WHERE m.id = public.rls_test_public_order.menu_id
         AND m.business_id = public.rls_test_public_order.business_id
    )
    AND EXISTS (
      SELECT 1 FROM public.rls_test_public_qr q
       WHERE q.id = private.current_public_qr_id()
         AND q.business_id = public.rls_test_public_order.business_id
         AND q.active = TRUE
    )
  );
CREATE POLICY rls_test_public_order_insert
  ON public.rls_test_public_order
  FOR INSERT TO repute_app_runtime
  WITH CHECK (
    private.current_public_scope() = 'public_order'
    AND id = private.current_public_order_id()
    AND business_id = private.current_public_business_id()
    AND menu_id = private.current_public_menu_id()
    AND EXISTS (
      SELECT 1 FROM public.rls_test_public_customer c
       WHERE c.id = public.rls_test_public_order.customer_id
         AND c.business_id = public.rls_test_public_order.business_id
         AND c.phone_hash = private.current_public_customer_phone_hash()
         AND c.phone_hash_version = private.current_public_customer_phone_hash_version()
    AND phone_hash_version = private.current_public_customer_phone_hash_version()
    )
    AND EXISTS (
      SELECT 1 FROM public.rls_test_public_menu m
       WHERE m.id = public.rls_test_public_order.menu_id
         AND m.business_id = public.rls_test_public_order.business_id
    )
    AND EXISTS (
      SELECT 1 FROM public.rls_test_public_qr q
       WHERE q.id = private.current_public_qr_id()
         AND q.business_id = public.rls_test_public_order.business_id
         AND q.active = TRUE
    )
  );
GRANT SELECT, INSERT ON public.rls_test_public_order TO repute_app_runtime;

CREATE TABLE public.rls_test_public_order_item (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL,
  menu_item_id TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK (quantity > 0 AND quantity <= 50)
);
ALTER TABLE public.rls_test_public_order_item ENABLE ROW LEVEL SECURITY;
CREATE POLICY rls_test_public_order_item_select
  ON public.rls_test_public_order_item
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_public_scope() = 'public_order'
    AND order_id = private.current_public_order_id()
    AND EXISTS (
      SELECT 1 FROM public.rls_test_public_order o
       WHERE o.id = public.rls_test_public_order_item.order_id
    )
    AND EXISTS (
      SELECT 1 FROM public.rls_test_public_menu_item mi
       WHERE mi.id = public.rls_test_public_order_item.menu_item_id
         AND mi.menu_id = ANY(private.current_public_menu_ids())
         AND mi.available = TRUE
    )
  );
CREATE POLICY rls_test_public_order_item_insert
  ON public.rls_test_public_order_item
  FOR INSERT TO repute_app_runtime
  WITH CHECK (
    private.current_public_scope() = 'public_order'
    AND order_id = private.current_public_order_id()
    AND EXISTS (
      SELECT 1 FROM public.rls_test_public_order o
       WHERE o.id = public.rls_test_public_order_item.order_id
    )
    AND EXISTS (
      SELECT 1 FROM public.rls_test_public_menu_item mi
       WHERE mi.id = public.rls_test_public_order_item.menu_item_id
         AND mi.menu_id = ANY(private.current_public_menu_ids())
         AND mi.available = TRUE
    )
  );
GRANT SELECT, INSERT ON public.rls_test_public_order_item TO repute_app_runtime;

CREATE TABLE public.rls_test_public_interaction (
  id TEXT PRIMARY KEY,
  customer_id TEXT NOT NULL,
  interaction_type TEXT NOT NULL,
  metadata JSONB
);
ALTER TABLE public.rls_test_public_interaction ENABLE ROW LEVEL SECURITY;
CREATE POLICY rls_test_public_interaction_select
  ON public.rls_test_public_interaction
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_public_scope() = 'public_order'
    AND id = private.current_public_interaction_id()
    AND metadata->>'orderId' = private.current_public_order_id()
    AND EXISTS (
      SELECT 1 FROM public.rls_test_public_order o
       WHERE o.id = public.rls_test_public_interaction.metadata->>'orderId'
         AND o.customer_id = public.rls_test_public_interaction.customer_id
    )
    AND EXISTS (
      SELECT 1 FROM public.rls_test_public_customer c
       WHERE c.id = public.rls_test_public_interaction.customer_id
    )
  );
CREATE POLICY rls_test_public_interaction_insert
  ON public.rls_test_public_interaction
  FOR INSERT TO repute_app_runtime
  WITH CHECK (
    private.current_public_scope() = 'public_order'
    AND id = private.current_public_interaction_id()
    AND metadata->>'orderId' = private.current_public_order_id()
    AND EXISTS (
      SELECT 1 FROM public.rls_test_public_order o
       WHERE o.id = public.rls_test_public_interaction.metadata->>'orderId'
         AND o.customer_id = public.rls_test_public_interaction.customer_id
    )
    AND EXISTS (
      SELECT 1 FROM public.rls_test_public_customer c
       WHERE c.id = public.rls_test_public_interaction.customer_id
    )
  );
GRANT SELECT, INSERT ON public.rls_test_public_interaction TO repute_app_runtime;

-- AdminAccess and AdminInvitation use their production table/column names.
CREATE TABLE IF NOT EXISTS public."AdminAccess" (
  "id" TEXT PRIMARY KEY,
  "userId" TEXT NOT NULL UNIQUE REFERENCES public."User"("id") ON DELETE CASCADE,
  "role" TEXT NOT NULL CHECK ("role" IN ('ADMIN', 'SUPER_ADMIN')),
  "isActive" BOOLEAN NOT NULL DEFAULT TRUE,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
ALTER TABLE public."User" ADD COLUMN IF NOT EXISTS "email" TEXT;
ALTER TABLE public."User" ADD COLUMN IF NOT EXISTS "name" TEXT;
ALTER TABLE public."User" ADD COLUMN IF NOT EXISTS "role" TEXT;
ALTER TABLE public."User" ADD COLUMN IF NOT EXISTS "passwordHash" TEXT;
ALTER TABLE public."User" ADD COLUMN IF NOT EXISTS "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE public."AdminAccess" ENABLE ROW LEVEL SECURITY;
CREATE OR REPLACE FUNCTION private.current_admin_role()
RETURNS TEXT
LANGUAGE SQL
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
  SELECT a."role"
    FROM public."AdminAccess" a
   WHERE a."userId" = private.current_request_user_id()
     AND a."isActive" = TRUE
   LIMIT 1
$function$;
CREATE POLICY rls_admin_access_owner_read
  ON public."AdminAccess"
  FOR SELECT TO rls_context_owner
  USING ("userId" = private.current_request_user_id());
CREATE POLICY rls_admin_access_read
  ON public."AdminAccess"
  FOR SELECT TO repute_app_runtime
  USING (
    "userId" = private.current_request_user_id()
    OR private.current_admin_role() = 'SUPER_ADMIN'
  );
CREATE POLICY rls_admin_access_manage
  ON public."AdminAccess"
  FOR INSERT TO repute_app_runtime
  WITH CHECK (private.current_admin_role() = 'SUPER_ADMIN');
CREATE POLICY rls_admin_access_update
  ON public."AdminAccess"
  FOR UPDATE TO repute_app_runtime
  USING (private.current_admin_role() = 'SUPER_ADMIN')
  WITH CHECK (private.current_admin_role() = 'SUPER_ADMIN');
GRANT SELECT, INSERT, UPDATE ON public."AdminAccess" TO repute_app_runtime;
GRANT SELECT ON public."AdminAccess" TO rls_context_owner;
GRANT INSERT, UPDATE ON public."AdminAccess" TO rls_context_owner;
GRANT SELECT ("id","email","name") ON public."User" TO rls_context_owner;
GRANT SELECT ("adminAccessId","permission") ON public."AdminPermission" TO rls_context_owner;
GRANT DELETE ON public."AdminPermission" TO rls_context_owner;

ALTER FUNCTION private.current_admin_role() OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.current_admin_role() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.current_admin_role() TO repute_app_runtime;
GRANT EXECUTE ON FUNCTION private.current_request_user_id() TO rls_context_owner;

-- Admin request sessions may manage only their own push subscription.
CREATE POLICY admin_push_subscription_request_self_select
  ON public."AdminPushSubscription"
  FOR SELECT TO repute_app_runtime
  USING (
    "userId" = private.current_request_user_id()
    AND private.current_admin_role() IN ('ADMIN','SUPER_ADMIN')
  );
CREATE POLICY admin_push_subscription_request_self_insert
  ON public."AdminPushSubscription"
  FOR INSERT TO repute_app_runtime
  WITH CHECK (
    "userId" = private.current_request_user_id()
    AND private.current_admin_role() IN ('ADMIN','SUPER_ADMIN')
  );
CREATE POLICY admin_push_subscription_request_self_update
  ON public."AdminPushSubscription"
  FOR UPDATE TO repute_app_runtime
  USING (
    "userId" = private.current_request_user_id()
    AND private.current_admin_role() IN ('ADMIN','SUPER_ADMIN')
  )
  WITH CHECK (
    "userId" = private.current_request_user_id()
    AND private.current_admin_role() IN ('ADMIN','SUPER_ADMIN')
  );
CREATE POLICY admin_push_subscription_request_self_delete
  ON public."AdminPushSubscription"
  FOR DELETE TO repute_app_runtime
  USING (
    "userId" = private.current_request_user_id()
    AND private.current_admin_role() IN ('ADMIN','SUPER_ADMIN')
  );
GRANT SELECT ("userId","enabled","endpoint","p256dh","auth")
  ON public."AdminPushSubscription" TO repute_app_runtime;
GRANT INSERT ("id","userId","endpoint","p256dh","auth","expirationTime","userAgent","enabled","updatedAt")
  ON public."AdminPushSubscription" TO repute_app_runtime;
GRANT UPDATE ("userId","p256dh","auth","expirationTime","userAgent","enabled","updatedAt")
  ON public."AdminPushSubscription" TO repute_app_runtime;

-- The Admin status endpoint exposes only the latest status fields. Keep the
-- delivery payload and transport keys unavailable to request sessions.
CREATE POLICY admin_push_delivery_owner_self_status_select
  ON public."AdminPushDelivery"
  FOR SELECT TO rls_context_owner
  USING (
    "userId" = private.current_request_user_id()
    AND private.current_admin_role() IN ('ADMIN','SUPER_ADMIN')
  );
GRANT SELECT ("userId","status","createdAt","lastError")
  ON public."AdminPushDelivery" TO rls_context_owner;

CREATE OR REPLACE FUNCTION private.get_own_admin_push_delivery_status()
RETURNS TABLE ("status" TEXT, "createdAt" TIMESTAMP(3), "lastError" TEXT)
LANGUAGE SQL
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
  SELECT delivery."status", delivery."createdAt", delivery."lastError"
    FROM public."AdminPushDelivery" AS delivery
   WHERE delivery."userId" = private.current_request_user_id()
   ORDER BY delivery."createdAt" DESC
   LIMIT 1
$function$;
ALTER FUNCTION private.get_own_admin_push_delivery_status() OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.get_own_admin_push_delivery_status() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.get_own_admin_push_delivery_status() TO repute_app_runtime;


ALTER TABLE public."AdminAccess"
  ADD COLUMN IF NOT EXISTS "grantedByUserId" TEXT;

CREATE TABLE IF NOT EXISTS public."AdminPermission" (
  "id" TEXT PRIMARY KEY,
  "adminAccessId" TEXT NOT NULL REFERENCES public."AdminAccess"("id") ON DELETE CASCADE,
  "permission" TEXT NOT NULL,
  "grantedByUserId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE ("adminAccessId","permission")
);
ALTER TABLE public."AdminPermission" ENABLE ROW LEVEL SECURITY;
CREATE POLICY rls_admin_permission_read
  ON public."AdminPermission"
  FOR SELECT TO repute_app_runtime
  USING (
    EXISTS (
      SELECT 1
        FROM public."AdminAccess" AS access
       WHERE access."id" = public."AdminPermission"."adminAccessId"
         AND (
           (access."userId" = private.current_request_user_id() AND access."isActive" = TRUE)
           OR private.current_admin_role() = 'SUPER_ADMIN'
         )
    )
  );
CREATE POLICY rls_admin_permission_super_admin_insert
  ON public."AdminPermission"
  FOR INSERT TO repute_app_runtime
  WITH CHECK (private.current_admin_role() = 'SUPER_ADMIN');
CREATE POLICY rls_admin_permission_super_admin_update
  ON public."AdminPermission"
  FOR UPDATE TO repute_app_runtime
  USING (private.current_admin_role() = 'SUPER_ADMIN')
  WITH CHECK (private.current_admin_role() = 'SUPER_ADMIN');
CREATE POLICY rls_admin_permission_super_admin_delete
  ON public."AdminPermission"
  FOR DELETE TO repute_app_runtime
  USING (private.current_admin_role() = 'SUPER_ADMIN');
GRANT SELECT, INSERT, UPDATE, DELETE ON public."AdminPermission" TO repute_app_runtime;

CREATE POLICY rls_admin_permission_owner_read
  ON public."AdminPermission"
  FOR SELECT TO rls_context_owner
  USING (
    EXISTS (
      SELECT 1
        FROM public."AdminAccess" AS access
       WHERE access."id" = public."AdminPermission"."adminAccessId"
         AND access."userId" = private.current_request_user_id()
         AND access."isActive" = TRUE
    )
  );

CREATE OR REPLACE FUNCTION private.current_admin_has_permission(p_permission TEXT)
RETURNS BOOLEAN
LANGUAGE SQL
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
  SELECT EXISTS (
    SELECT 1
      FROM public."AdminAccess" AS access
     WHERE access."userId" = private.current_request_user_id()
       AND access."isActive" = TRUE
       AND (
         access."role" = 'SUPER_ADMIN'
         OR EXISTS (
           SELECT 1
             FROM public."AdminPermission" AS permission
            WHERE permission."adminAccessId" = access."id"
              AND permission."permission" = p_permission
         )
       )
  )
$function$;
ALTER FUNCTION private.current_admin_has_permission(TEXT) OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.current_admin_has_permission(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.current_admin_has_permission(TEXT) TO repute_app_runtime;

-- Tenant owner session access is granted only after the Admin permission
-- function exists, and only for owner accounts attached to a business.
CREATE POLICY admin_tenant_owner_session_select
  ON public."Session"
  FOR SELECT TO rls_context_owner
  USING (
    private.current_admin_has_permission('TENANTS_MANAGE')
    AND EXISTS (
      SELECT 1 FROM public."BusinessMember" AS member
       WHERE member."userId" = public."Session"."userId"
         AND member."role" = 'OWNER'
         AND member."businessId" = NULLIF(current_setting('app.admin_business_id', TRUE), '')
    )
  );
CREATE POLICY admin_tenant_owner_session_delete
  ON public."Session"
  FOR DELETE TO rls_context_owner
  USING (
    private.current_admin_has_permission('TENANTS_MANAGE')
    AND EXISTS (
      SELECT 1 FROM public."BusinessMember" AS member
       WHERE member."userId" = public."Session"."userId"
         AND member."role" = 'OWNER'
         AND member."businessId" = NULLIF(current_setting('app.admin_business_id', TRUE), '')
    )
  );


-- Request-side webhook dashboard reads are exposed through a narrow summary.
-- Secrets, delivery payloads and audit metadata are not selected or returned.
CREATE POLICY admin_webhook_endpoint_owner_summary_select
  ON public."AdminWebhookEndpoint"
  FOR SELECT TO rls_context_owner
  USING (
    private.current_admin_has_permission('WEBHOOKS_VIEW')
    OR private.current_admin_has_permission('WEBHOOKS_MANAGE')
  );
CREATE POLICY admin_webhook_delivery_owner_summary_select
  ON public."AdminWebhookDelivery"
  FOR SELECT TO rls_context_owner
  USING (
    private.current_admin_has_permission('WEBHOOKS_VIEW')
    OR private.current_admin_has_permission('WEBHOOKS_MANAGE')
  );
CREATE POLICY admin_webhook_audit_owner_summary_select
  ON public."AuditLog"
  FOR SELECT TO rls_context_owner
  USING (
    private.current_admin_has_permission('WEBHOOKS_VIEW')
    OR private.current_admin_has_permission('WEBHOOKS_MANAGE')
  );
CREATE POLICY admin_audit_owner_select
  ON public."AuditLog"
  FOR SELECT TO rls_context_owner
  USING (private.current_admin_has_permission('AUDIT_LOGS_VIEW'));
CREATE POLICY admin_webhook_endpoint_owner_manage_insert
  ON public."AdminWebhookEndpoint"
  FOR INSERT TO rls_context_owner
  WITH CHECK (private.current_admin_has_permission('WEBHOOKS_MANAGE'));
CREATE POLICY admin_webhook_endpoint_owner_manage_update
  ON public."AdminWebhookEndpoint"
  FOR UPDATE TO rls_context_owner
  USING (private.current_admin_has_permission('WEBHOOKS_MANAGE'))
  WITH CHECK (private.current_admin_has_permission('WEBHOOKS_MANAGE'));
CREATE POLICY admin_webhook_delivery_owner_test_insert
  ON public."AdminWebhookDelivery"
  FOR INSERT TO rls_context_owner
  WITH CHECK (
    private.current_admin_has_permission('WEBHOOKS_MANAGE')
    AND "eventType" = 'WEBHOOK_TEST'
    AND "attempts" = 1
    AND "auditId" = "payload"->>'id'
    AND "payload"->>'event' = 'WEBHOOK_TEST'
    AND EXISTS (
      SELECT 1 FROM public."AdminWebhookEndpoint" AS endpoint
       WHERE endpoint."id" = public."AdminWebhookDelivery"."endpointId"
    )
  );
GRANT SELECT ("id","url","secret","enabled","createdAt")
  ON public."AdminWebhookEndpoint" TO rls_context_owner;
GRANT INSERT ("id","url","secret","enabled","lastEventAt")
  ON public."AdminWebhookEndpoint" TO rls_context_owner;
GRANT UPDATE ("url","secret","enabled","updatedAt")
  ON public."AdminWebhookEndpoint" TO rls_context_owner;
GRANT SELECT ("endpointId","eventType","status","attempts","responseCode","error","createdAt","nextAttemptAt")
  ON public."AdminWebhookDelivery" TO rls_context_owner;
GRANT INSERT ("id","endpointId","auditId","eventType","payload","status","attempts","responseCode","error","deliveredAt")
  ON public."AdminWebhookDelivery" TO rls_context_owner;
GRANT SELECT ("id","action","entity","entityId","actorUserId","metadata","createdAt")
  ON public."AuditLog" TO rls_context_owner;

CREATE OR REPLACE FUNCTION private.get_admin_webhook_event_bus_summary()
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
DECLARE
  summary JSONB;
BEGIN
  IF NOT (
    private.current_admin_has_permission('WEBHOOKS_VIEW')
    OR private.current_admin_has_permission('WEBHOOKS_MANAGE')
  ) THEN
    RAISE EXCEPTION 'webhook view permission required' USING ERRCODE = '42501';
  END IF;

  SELECT jsonb_build_object(
    'eventCount24h', (
      SELECT COUNT(*)::INTEGER
        FROM public."AuditLog"
       WHERE "createdAt" >= CURRENT_TIMESTAMP - INTERVAL '24 hours'
    ),
    'webhookConfigured', COALESCE((
      SELECT endpoint."enabled"
        FROM public."AdminWebhookEndpoint" AS endpoint
       ORDER BY endpoint."createdAt" DESC
       LIMIT 1
    ), FALSE),
    'endpoint', (
      SELECT jsonb_build_object('url', endpoint."url", 'enabled', endpoint."enabled")
        FROM public."AdminWebhookEndpoint" AS endpoint
       ORDER BY endpoint."createdAt" DESC
       LIMIT 1
    ),
    'retryQueue', (
      SELECT COUNT(*)::INTEGER
        FROM public."AdminWebhookDelivery" AS delivery
        JOIN public."AdminWebhookEndpoint" AS endpoint
          ON endpoint."id" = delivery."endpointId"
       WHERE endpoint."enabled" = TRUE
         AND delivery."status" = 'FAILED'
         AND delivery."nextAttemptAt" <= CURRENT_TIMESTAMP
    ),
    'gateway', TRUE,
    'recentDeliveries', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'eventType', recent."eventType",
          'status', recent."status",
          'attempts', recent."attempts",
          'responseCode', recent."responseCode",
          'error', recent."error",
          'createdAt', recent."createdAt"
        ) ORDER BY recent."createdAt" DESC
      )
        FROM (
          SELECT "eventType","status","attempts","responseCode","error","createdAt"
            FROM public."AdminWebhookDelivery"
           ORDER BY "createdAt" DESC
           LIMIT 25
        ) AS recent
    ), '[]'::JSONB),
    'recentEvents', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'action', recent."action",
          'entity', recent."entity",
          'entityId', recent."entityId",
          'actor', CASE
            WHEN recent."actorUserId" IS NULL THEN 'System'
            ELSE COALESCE(NULLIF(actor."name", ''), actor."email", 'Unknown')
          END,
          'createdAt', recent."createdAt"
        ) ORDER BY recent."createdAt" DESC
      )
        FROM (
          SELECT "action","entity","entityId","actorUserId","createdAt"
            FROM public."AuditLog"
           ORDER BY "createdAt" DESC
           LIMIT 25
        ) AS recent
        LEFT JOIN public."User" AS actor ON actor."id" = recent."actorUserId"
    ), '[]'::JSONB)
  ) INTO summary;
  RETURN summary;
END;
$function$;
ALTER FUNCTION private.get_admin_webhook_event_bus_summary() OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.get_admin_webhook_event_bus_summary() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.get_admin_webhook_event_bus_summary() TO repute_app_runtime;

CREATE OR REPLACE FUNCTION private.configure_admin_webhook_endpoint(
  p_id TEXT,
  p_url TEXT,
  p_secret TEXT,
  p_generated_secret TEXT
)
RETURNS BOOLEAN
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
DECLARE
  existing_endpoint RECORD;
  selected_secret TEXT;
BEGIN
  IF NOT private.current_admin_has_permission('WEBHOOKS_MANAGE') THEN
    RAISE EXCEPTION 'webhook manage permission required' USING ERRCODE = '42501';
  END IF;
  IF p_url IS NULL OR left(lower(btrim(p_url)), 8) <> 'https://' THEN
    RAISE EXCEPTION 'valid HTTPS webhook URL required' USING ERRCODE = '22023';
  END IF;
  SELECT endpoint."id", endpoint."secret"
    INTO existing_endpoint
    FROM public."AdminWebhookEndpoint" AS endpoint
   ORDER BY endpoint."createdAt" DESC
   LIMIT 1
   FOR UPDATE;
  IF existing_endpoint."id" IS NULL THEN
    selected_secret := COALESCE(NULLIF(btrim(p_secret), ''), NULLIF(p_generated_secret, ''));
    IF selected_secret IS NULL OR p_id IS NULL OR length(p_id) = 0 THEN
      RAISE EXCEPTION 'webhook endpoint id and secret required' USING ERRCODE = '22023';
    END IF;
    INSERT INTO public."AdminWebhookEndpoint"
      ("id","url","secret","enabled","lastEventAt")
    VALUES (p_id, btrim(p_url), selected_secret, TRUE, CURRENT_TIMESTAMP);
  ELSE
    selected_secret := COALESCE(NULLIF(btrim(p_secret), ''), existing_endpoint."secret");
    UPDATE public."AdminWebhookEndpoint"
       SET "url" = btrim(p_url),
           "secret" = selected_secret,
           "enabled" = TRUE,
           "updatedAt" = CURRENT_TIMESTAMP
     WHERE "id" = existing_endpoint."id";
  END IF;
  RETURN TRUE;
END;
$function$;
ALTER FUNCTION private.configure_admin_webhook_endpoint(TEXT,TEXT,TEXT,TEXT) OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.configure_admin_webhook_endpoint(TEXT,TEXT,TEXT,TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.configure_admin_webhook_endpoint(TEXT,TEXT,TEXT,TEXT) TO repute_app_runtime;

CREATE OR REPLACE FUNCTION private.disable_admin_webhook_endpoint()
RETURNS INTEGER
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
DECLARE
  affected_count INTEGER;
BEGIN
  IF NOT private.current_admin_has_permission('WEBHOOKS_MANAGE') THEN
    RAISE EXCEPTION 'webhook manage permission required' USING ERRCODE = '42501';
  END IF;
  UPDATE public."AdminWebhookEndpoint"
     SET "enabled" = FALSE, "updatedAt" = CURRENT_TIMESTAMP
   WHERE "enabled" = TRUE;
  GET DIAGNOSTICS affected_count = ROW_COUNT;
  RETURN affected_count;
END;
$function$;
ALTER FUNCTION private.disable_admin_webhook_endpoint() OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.disable_admin_webhook_endpoint() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.disable_admin_webhook_endpoint() TO repute_app_runtime;

CREATE OR REPLACE FUNCTION private.get_admin_webhook_test_credentials()
RETURNS TABLE ("id" TEXT, "url" TEXT, "secret" TEXT)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
BEGIN
  IF NOT private.current_admin_has_permission('WEBHOOKS_MANAGE') THEN
    RAISE EXCEPTION 'webhook manage permission required' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT endpoint."id", endpoint."url", endpoint."secret"
      FROM public."AdminWebhookEndpoint" AS endpoint
     WHERE endpoint."enabled" = TRUE
     ORDER BY endpoint."createdAt" DESC
     LIMIT 1;
END;
$function$;
ALTER FUNCTION private.get_admin_webhook_test_credentials() OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.get_admin_webhook_test_credentials() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.get_admin_webhook_test_credentials() TO repute_app_runtime;

CREATE OR REPLACE FUNCTION private.record_admin_webhook_test_delivery(
  p_id TEXT,
  p_endpoint_id TEXT,
  p_audit_id TEXT,
  p_payload JSONB,
  p_status TEXT,
  p_response_code INTEGER,
  p_error TEXT,
  p_delivered_at TIMESTAMPTZ
)
RETURNS BOOLEAN
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
BEGIN
  IF NOT private.current_admin_has_permission('WEBHOOKS_MANAGE') THEN
    RAISE EXCEPTION 'webhook manage permission required' USING ERRCODE = '42501';
  END IF;
  IF p_id IS NULL OR length(p_id) = 0
     OR p_endpoint_id IS NULL OR length(p_endpoint_id) = 0
     OR p_audit_id IS NULL OR length(p_audit_id) = 0
     OR p_payload IS NULL
     OR p_payload->>'event' IS DISTINCT FROM 'WEBHOOK_TEST'
     OR p_payload->>'id' IS DISTINCT FROM p_audit_id
     OR p_status IS NULL OR p_status NOT IN ('DELIVERED','FAILED')
     OR NOT EXISTS (
       SELECT 1 FROM public."AdminWebhookEndpoint" AS endpoint
        WHERE endpoint."id" = p_endpoint_id
     ) THEN
    RAISE EXCEPTION 'invalid webhook test delivery' USING ERRCODE = '22023';
  END IF;
  INSERT INTO public."AdminWebhookDelivery"
    ("id","endpointId","auditId","eventType","payload","status","attempts","responseCode","error","deliveredAt")
  VALUES
    (p_id,p_endpoint_id,p_audit_id,'WEBHOOK_TEST',p_payload,p_status,1,p_response_code,p_error,p_delivered_at);
  RETURN TRUE;
END;
$function$;
ALTER FUNCTION private.record_admin_webhook_test_delivery(TEXT,TEXT,TEXT,JSONB,TEXT,INTEGER,TEXT,TIMESTAMPTZ) OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.record_admin_webhook_test_delivery(TEXT,TEXT,TEXT,JSONB,TEXT,INTEGER,TEXT,TIMESTAMPTZ) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.record_admin_webhook_test_delivery(TEXT,TEXT,TEXT,JSONB,TEXT,INTEGER,TEXT,TIMESTAMPTZ) TO repute_app_runtime;

CREATE OR REPLACE FUNCTION private.get_admin_audit_logs()
RETURNS TABLE (
  "id" TEXT,
  "actorUserId" TEXT,
  "action" TEXT,
  "entity" TEXT,
  "entityId" TEXT,
  "metadata" JSONB,
  "createdAt" TIMESTAMP(3),
  "actor" TEXT
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
BEGIN
  IF NOT private.current_admin_has_permission('AUDIT_LOGS_VIEW') THEN
    RAISE EXCEPTION 'audit log view permission required' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT log."id", log."actorUserId", log."action", log."entity", log."entityId",
           log."metadata", log."createdAt",
           CASE
             WHEN log."actorUserId" IS NULL THEN 'System'
             ELSE COALESCE(NULLIF(actor."name", ''), actor."email", 'Unknown')
           END
      FROM public."AuditLog" AS log
      LEFT JOIN public."User" AS actor ON actor."id" = log."actorUserId"
     ORDER BY log."createdAt" DESC
     LIMIT 100;
END;
$function$;
ALTER FUNCTION private.get_admin_audit_logs() OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.get_admin_audit_logs() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.get_admin_audit_logs() TO repute_app_runtime;

-- Platform tenant overview is exposed through a permission-checked helper.
CREATE POLICY admin_business_overview_owner_select
  ON public."Business"
  FOR SELECT TO rls_context_owner
  USING (
    private.current_admin_has_permission('TENANTS_VIEW')
    OR private.current_admin_has_permission('TENANTS_MANAGE')
  );
CREATE POLICY admin_business_announcement_owner_select
  ON public."Business"
  FOR SELECT TO rls_context_owner
  USING (
    private.current_admin_has_permission('ANNOUNCEMENTS_VIEW')
    OR private.current_admin_has_permission('ANNOUNCEMENTS_MANAGE')
  );
CREATE POLICY admin_announcement_owner_select
  ON public."AdminAnnouncement"
  FOR SELECT TO rls_context_owner
  USING (
    private.current_admin_has_permission('ANNOUNCEMENTS_VIEW')
    OR private.current_admin_has_permission('ANNOUNCEMENTS_MANAGE')
  );
GRANT SELECT ("id","title","message","audience","businessIds","status","publishAt","expiresAt","publishedAt","createdByUserId","createdAt","updatedAt")
  ON public."AdminAnnouncement" TO rls_context_owner;
CREATE POLICY admin_business_member_overview_owner_select
  ON public."BusinessMember"
  FOR SELECT TO rls_context_owner
  USING (
    private.current_admin_has_permission('TENANTS_VIEW')
    OR private.current_admin_has_permission('TENANTS_MANAGE')
  );
CREATE POLICY admin_subscription_overview_owner_select
  ON public."Subscription"
  FOR SELECT TO rls_context_owner
  USING (
    private.current_admin_has_permission('TENANTS_VIEW')
    OR private.current_admin_has_permission('TENANTS_MANAGE')
  );
CREATE POLICY admin_plan_request_overview_owner_select
  ON public."PlanRequest"
  FOR SELECT TO rls_context_owner
  USING (
    private.current_admin_has_permission('TENANTS_VIEW')
    OR private.current_admin_has_permission('TENANTS_MANAGE')
  );
CREATE POLICY admin_plan_request_billing_owner_select
  ON public."PlanRequest"
  FOR SELECT TO rls_context_owner
  USING (
    private.current_admin_has_permission('BILLING_TIERS_VIEW')
    OR private.current_admin_has_permission('BILLING_TIERS_MANAGE')
  );
GRANT SELECT ("id","name","type","slug","isOpen","createdAt","adminFeatureFlags")
  ON public."Business" TO rls_context_owner;
GRANT SELECT ("id","businessId","userId","role")
  ON public."BusinessMember" TO rls_context_owner;
GRANT SELECT ("businessId","plan","status","billingInterval","monthlyPrice","currentPeriodEnd")
  ON public."Subscription" TO rls_context_owner;
GRANT SELECT ("status") ON public."PlanRequest" TO rls_context_owner;

CREATE OR REPLACE FUNCTION private.get_admin_businesses_overview()
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
DECLARE
  summary JSONB;
BEGIN
  IF NOT (
    private.current_admin_has_permission('TENANTS_VIEW')
    OR private.current_admin_has_permission('TENANTS_MANAGE')
  ) THEN
    RAISE EXCEPTION 'tenant view permission required' USING ERRCODE = '42501';
  END IF;

  SELECT jsonb_build_object(
    'businesses', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'id', business."id",
          'name', business."name",
          'type', business."type",
          'slug', business."slug",
          'isOpen', business."isOpen",
          'createdAt', business."createdAt",
          'memberCount', (
            SELECT COUNT(*)::INTEGER
              FROM public."BusinessMember" AS member
             WHERE member."businessId" = business."id"
          ),
          'ownerName', (
            SELECT owner."name"
              FROM public."BusinessMember" AS member
              JOIN public."User" AS owner ON owner."id" = member."userId"
             WHERE member."businessId" = business."id"
               AND member."role" = 'OWNER'
             ORDER BY member."id"
             LIMIT 1
          ),
          'ownerEmail', (
            SELECT owner."email"
              FROM public."BusinessMember" AS member
              JOIN public."User" AS owner ON owner."id" = member."userId"
             WHERE member."businessId" = business."id"
               AND member."role" = 'OWNER'
             ORDER BY member."id"
             LIMIT 1
          ),
          'featureFlags', COALESCE(business."adminFeatureFlags", '{}'::JSONB),
          'subscription', (
            SELECT jsonb_build_object(
              'plan', subscription."plan",
              'status', subscription."status",
              'billingInterval', subscription."billingInterval",
              'monthlyPrice', subscription."monthlyPrice",
              'currentPeriodEnd', subscription."currentPeriodEnd"
            )
              FROM public."Subscription" AS subscription
             WHERE subscription."businessId" = business."id"
          )
        ) ORDER BY business."createdAt" DESC
      )
        FROM public."Business" AS business
    ), '[]'::JSONB),
    'pendingPlanRequests', (
      SELECT COUNT(*)::INTEGER
        FROM public."PlanRequest"
       WHERE "status" = 'PENDING'
    ),
    'adminRole', private.current_admin_role()
  ) INTO summary;
  RETURN summary;
END;
$function$;
ALTER FUNCTION private.get_admin_businesses_overview() OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.get_admin_businesses_overview() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.get_admin_businesses_overview() TO repute_app_runtime;

-- Plan catalogue is platform-visible but returned to Admin routes only after
-- the explicit billing-tier permission check in this helper.
CREATE TABLE IF NOT EXISTS public."PlanCatalog" (
  "id" TEXT PRIMARY KEY,
  "code" TEXT NOT NULL UNIQUE,
  "name" TEXT NOT NULL,
  "price" NUMERIC(10,2) NOT NULL,
  "billingInterval" TEXT NOT NULL DEFAULT 'MONTH',
  "description" TEXT,
  "features" JSONB,
  "providerPlanId" TEXT,
  "active" BOOLEAN NOT NULL DEFAULT TRUE,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
GRANT SELECT ("id","code","name","price","billingInterval","description","features","providerPlanId","active","updatedAt","createdAt")
  ON public."PlanCatalog" TO rls_context_owner;
CREATE OR REPLACE FUNCTION private.get_admin_plan_catalog()
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
DECLARE
  catalog JSONB;
BEGIN
  IF NOT (
    private.current_admin_has_permission('BILLING_TIERS_VIEW')
    OR private.current_admin_has_permission('BILLING_TIERS_MANAGE')
  ) THEN
    RAISE EXCEPTION 'billing tier view permission required' USING ERRCODE = '42501';
  END IF;
  SELECT jsonb_build_object(
    'plans', COALESCE(
      jsonb_agg(to_jsonb(plan) ORDER BY plan."price" ASC),
      '[]'::JSONB
    ),
    'pending', (
      SELECT COUNT(*)::INTEGER
        FROM public."PlanRequest"
       WHERE "status" = 'PENDING'
    )
  )
    INTO catalog
    FROM public."PlanCatalog" AS plan;
  RETURN catalog;
END;
$function$;
ALTER FUNCTION private.get_admin_plan_catalog() OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.get_admin_plan_catalog() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.get_admin_plan_catalog() TO repute_app_runtime;

CREATE OR REPLACE FUNCTION private.get_admin_announcements_overview()
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
DECLARE
  summary JSONB;
BEGIN
  IF NOT (
    private.current_admin_has_permission('ANNOUNCEMENTS_VIEW')
    OR private.current_admin_has_permission('ANNOUNCEMENTS_MANAGE')
  ) THEN
    RAISE EXCEPTION 'announcement view permission required' USING ERRCODE = '42501';
  END IF;
  SELECT jsonb_build_object(
    'announcements', COALESCE((
      SELECT jsonb_agg(to_jsonb(recent) ORDER BY recent."createdAt" DESC)
        FROM (
          SELECT * FROM public."AdminAnnouncement"
           ORDER BY "createdAt" DESC
           LIMIT 100
        ) AS recent
    ), '[]'::JSONB),
    'businesses', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object('id', business."id", 'name', business."name", 'type', business."type")
        ORDER BY business."name" ASC
      )
        FROM public."Business" AS business
    ), '[]'::JSONB)
  ) INTO summary;
  RETURN summary;
END;
$function$;
ALTER FUNCTION private.get_admin_announcements_overview() OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.get_admin_announcements_overview() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.get_admin_announcements_overview() TO repute_app_runtime;

-- Platform settings are readable only by an active Super Admin. Writes
-- are performed through a narrow SECURITY DEFINER helper, not table grants.
ALTER TABLE public."AdminPlatformSetting" ENABLE ROW LEVEL SECURITY;
CREATE POLICY admin_platform_setting_super_admin_select
  ON public."AdminPlatformSetting"
  FOR SELECT TO repute_app_runtime
  USING (private.current_admin_has_permission('PLATFORM_SETTINGS_MANAGE'));
CREATE POLICY admin_platform_setting_owner_manage
  ON public."AdminPlatformSetting"
  FOR ALL TO rls_context_owner
  USING (private.current_admin_has_permission('PLATFORM_SETTINGS_MANAGE'))
  WITH CHECK (private.current_admin_has_permission('PLATFORM_SETTINGS_MANAGE'));
GRANT SELECT ("key","value","updatedAt")
  ON public."AdminPlatformSetting" TO repute_app_runtime;
GRANT SELECT, INSERT, UPDATE ON public."AdminPlatformSetting" TO rls_context_owner;

CREATE OR REPLACE FUNCTION private.set_admin_platform_setting(p_key TEXT, p_value TEXT)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
DECLARE
  actor_user_id TEXT := private.current_request_user_id();
BEGIN
  IF NOT private.current_admin_has_permission('PLATFORM_SETTINGS_MANAGE') THEN
    RAISE EXCEPTION 'platform settings permission required' USING ERRCODE = '42501';
  END IF;
  IF p_key = 'platformName' AND (char_length(p_value) < 1 OR char_length(p_value) > 80) THEN
    RAISE EXCEPTION 'invalid platform name' USING ERRCODE = '22023';
  ELSIF p_key = 'platformTagline' AND char_length(p_value) > 160 THEN
    RAISE EXCEPTION 'invalid platform tagline' USING ERRCODE = '22023';
  ELSIF p_key NOT IN ('platformName','platformTagline') THEN
    RAISE EXCEPTION 'unsupported platform setting' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public."AdminPlatformSetting" ("key","value","updatedByUserId","updatedAt")
  VALUES (p_key,p_value,actor_user_id,CURRENT_TIMESTAMP)
  ON CONFLICT ("key") DO UPDATE
    SET "value"=EXCLUDED."value",
        "updatedByUserId"=EXCLUDED."updatedByUserId",
        "updatedAt"=CURRENT_TIMESTAMP;
  RETURN TRUE;
END;
$function$;
ALTER FUNCTION private.set_admin_platform_setting(TEXT,TEXT) OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.set_admin_platform_setting(TEXT,TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.set_admin_platform_setting(TEXT,TEXT) TO repute_app_runtime;

CREATE OR REPLACE FUNCTION private.get_admin_platform_settings()
RETURNS TABLE ("key" TEXT, "value" TEXT, "updatedAt" TIMESTAMP(3))
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
BEGIN
  IF NOT private.current_admin_has_permission('PLATFORM_SETTINGS_MANAGE') THEN
    RAISE EXCEPTION 'platform settings permission required' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT setting."key", setting."value", setting."updatedAt"
      FROM public."AdminPlatformSetting" AS setting
     WHERE setting."key" IN ('platformName','platformTagline')
     ORDER BY setting."key";
END;
$function$;
ALTER FUNCTION private.get_admin_platform_settings() OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.get_admin_platform_settings() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.get_admin_platform_settings() TO repute_app_runtime;

CREATE POLICY admin_platform_setting_audit_insert
  ON public."AuditLog"
  FOR INSERT TO repute_app_runtime
  WITH CHECK (
    "actorUserId" = private.current_request_user_id()
    AND "action" = 'PLATFORM_SETTINGS_UPDATED'
    AND "entity" = 'AdminPlatformSetting'
    AND "entityId" = 'platform'
    AND private.current_admin_has_permission('PLATFORM_SETTINGS_MANAGE')
  );
GRANT INSERT ("id","actorUserId","action","entity","entityId","metadata")
  ON public."AuditLog" TO repute_app_runtime;

-- The restricted helper owner may resolve active Admin assignees and the
-- historical actors referenced by alert actions. It is NOLOGIN and returns
-- only id/name/email through the guarded helper below.
CREATE POLICY rls_admin_access_owner_active_roster
  ON public."AdminAccess"
  FOR SELECT TO rls_context_owner
  USING ("isActive" = TRUE);
GRANT SELECT ("userId","isActive") ON public."AdminAccess" TO rls_context_owner;

ALTER TABLE public."AdminAlertAction" ENABLE ROW LEVEL SECURITY;
CREATE POLICY admin_alert_action_request_select
  ON public."AdminAlertAction"
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_admin_has_permission('TENANTS_VIEW')
    OR private.current_admin_has_permission('NOTIFICATIONS_VIEW')
  );
CREATE POLICY admin_alert_action_owner_read
  ON public."AdminAlertAction"
  FOR SELECT TO rls_context_owner
  USING (
    private.current_admin_has_permission('TENANTS_VIEW')
    OR private.current_admin_has_permission('NOTIFICATIONS_VIEW')
  );
CREATE POLICY admin_alert_action_owner_manage
  ON public."AdminAlertAction"
  FOR ALL TO rls_context_owner
  USING (private.current_admin_has_permission('NOTIFICATIONS_MANAGE'))
  WITH CHECK (private.current_admin_has_permission('NOTIFICATIONS_MANAGE'));
GRANT SELECT ("alertKey","status","assignedToUserId","notes","updatedByUserId","updatedAt")
  ON public."AdminAlertAction" TO repute_app_runtime;
GRANT SELECT, INSERT, UPDATE ON public."AdminAlertAction" TO rls_context_owner;


CREATE OR REPLACE FUNCTION private.upsert_admin_alert_action(
  p_alert_key TEXT,
  p_status TEXT,
  p_assigned_to_user_id TEXT,
  p_notes TEXT
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
DECLARE
  actor_user_id TEXT := private.current_request_user_id();
BEGIN
  IF NOT private.current_admin_has_permission('NOTIFICATIONS_MANAGE') THEN
    RAISE EXCEPTION 'notification management permission required' USING ERRCODE = '42501';
  END IF;
  IF p_alert_key IS NULL OR char_length(p_alert_key) < 1 OR char_length(p_alert_key) > 500 THEN
    RAISE EXCEPTION 'invalid alert key' USING ERRCODE = '22023';
  END IF;
  IF p_status IS NULL OR p_status NOT IN ('OPEN','ACKNOWLEDGED','RESOLVED') THEN
    RAISE EXCEPTION 'invalid alert status' USING ERRCODE = '22023';
  END IF;
  IF char_length(COALESCE(p_notes,'')) > 1000 THEN
    RAISE EXCEPTION 'alert notes are too long' USING ERRCODE = '22023';
  END IF;
  IF p_assigned_to_user_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public."AdminAccess" AS access
     WHERE access."userId" = p_assigned_to_user_id
       AND access."isActive" = TRUE
  ) THEN
    RETURN FALSE;
  END IF;

  INSERT INTO public."AdminAlertAction" (
    "alertKey","status","assignedToUserId","notes","updatedByUserId","updatedAt"
  )
  VALUES (
    p_alert_key,p_status,p_assigned_to_user_id,COALESCE(p_notes,''),actor_user_id,CURRENT_TIMESTAMP
  )
  ON CONFLICT ("alertKey") DO UPDATE
    SET "status"=EXCLUDED."status",
        "assignedToUserId"=EXCLUDED."assignedToUserId",
        "notes"=EXCLUDED."notes",
        "updatedByUserId"=EXCLUDED."updatedByUserId",
        "updatedAt"=CURRENT_TIMESTAMP;
  RETURN TRUE;
END;
$function$;
ALTER FUNCTION private.upsert_admin_alert_action(TEXT,TEXT,TEXT,TEXT) OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.upsert_admin_alert_action(TEXT,TEXT,TEXT,TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.upsert_admin_alert_action(TEXT,TEXT,TEXT,TEXT) TO repute_app_runtime;

CREATE OR REPLACE FUNCTION private.get_admin_alert_user_names()
RETURNS TABLE ("id" TEXT, "name" TEXT, "email" TEXT, "isActiveAdmin" BOOLEAN)
LANGUAGE SQL
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
  SELECT DISTINCT user_row."id",
         user_row."name",
         user_row."email",
         EXISTS (
           SELECT 1 FROM public."AdminAccess" AS access
            WHERE access."userId" = user_row."id" AND access."isActive" = TRUE
         ) AS "isActiveAdmin"
    FROM public."User" AS user_row
   WHERE private.current_admin_has_permission('NOTIFICATIONS_VIEW')
     AND (
       EXISTS (
         SELECT 1 FROM public."AdminAccess" AS access
          WHERE access."userId" = user_row."id" AND access."isActive" = TRUE
       )
       OR EXISTS (
         SELECT 1 FROM public."AdminAlertAction" AS action
          WHERE action."updatedByUserId" = user_row."id"
       )
     )
   ORDER BY "name" ASC, user_row."email" ASC
$function$;
ALTER FUNCTION private.get_admin_alert_user_names() OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.get_admin_alert_user_names() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.get_admin_alert_user_names() TO repute_app_runtime;

CREATE OR REPLACE FUNCTION private.get_admin_alert_actions()
RETURNS TABLE (
  "alertKey" TEXT,
  "status" TEXT,
  "assignedToUserId" TEXT,
  "notes" TEXT,
  "updatedByUserId" TEXT,
  "updatedAt" TIMESTAMP(3),
  "updatedBy" TEXT
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
BEGIN
  IF NOT private.current_admin_has_permission('NOTIFICATIONS_VIEW') THEN
    RAISE EXCEPTION 'notification view permission required' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT action."alertKey", action."status", action."assignedToUserId",
           action."notes", action."updatedByUserId", action."updatedAt",
           COALESCE(NULLIF(actor."name", ''), actor."email", '')
      FROM public."AdminAlertAction" AS action
      LEFT JOIN public."User" AS actor ON actor."id" = action."updatedByUserId"
     ORDER BY action."updatedAt" DESC, action."alertKey" ASC;
END;
$function$;
ALTER FUNCTION private.get_admin_alert_actions() OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.get_admin_alert_actions() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.get_admin_alert_actions() TO repute_app_runtime;

CREATE POLICY admin_alert_action_audit_insert
  ON public."AuditLog"
  FOR INSERT TO repute_app_runtime
  WITH CHECK (
    "actorUserId" = private.current_request_user_id()
    AND "action" = 'ADMIN_ALERT_HANDLING_UPDATED'
    AND "entity" = 'AdminAlertAction'
    AND private.current_admin_has_permission('NOTIFICATIONS_MANAGE')
  );





-- Admin invitation acceptance uses a token-hash-only bootstrap surface.
CREATE TABLE IF NOT EXISTS public."AdminInvitation" (
  "id" TEXT PRIMARY KEY,
  "email" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "tokenHash" TEXT NOT NULL UNIQUE,
  "status" TEXT NOT NULL DEFAULT 'PENDING' CHECK ("status" IN ('PENDING','ACCEPTED','EXPIRED','REVOKED')),
  "invitedByUserId" TEXT NOT NULL,
  "acceptedUserId" TEXT,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "acceptedAt" TIMESTAMP(3),
  "revokedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
ALTER TABLE public."AdminInvitation" ENABLE ROW LEVEL SECURITY;
CREATE POLICY rls_admin_invitation_bootstrap_owner
  ON public."AdminInvitation"
  FOR ALL TO rls_context_owner
  USING (
    current_user = 'rls_context_owner'
    AND "tokenHash" = current_setting('app.admin_invitation_token_hash', TRUE)
  )
  WITH CHECK (
    current_user = 'rls_context_owner'
    AND "tokenHash" = current_setting('app.admin_invitation_token_hash', TRUE)
  );
CREATE POLICY rls_admin_invitation_super_admin
  ON public."AdminInvitation"
  FOR ALL TO repute_app_runtime
  USING (private.current_admin_role() = 'SUPER_ADMIN')
  WITH CHECK (private.current_admin_role() = 'SUPER_ADMIN');
GRANT SELECT ("id", "email", "name", "status", "invitedByUserId", "acceptedUserId", "expiresAt", "acceptedAt", "revokedAt", "createdAt", "updatedAt")
  ON public."AdminInvitation" TO repute_app_runtime;
GRANT INSERT ON public."AdminInvitation" TO repute_app_runtime;
GRANT UPDATE ("status", "acceptedUserId", "acceptedAt", "revokedAt", "updatedAt")
  ON public."AdminInvitation" TO repute_app_runtime;
GRANT SELECT, UPDATE ON public."AdminInvitation" TO rls_context_owner;
CREATE POLICY session_invitation_bootstrap_insert
  ON public."Session"
  FOR INSERT TO rls_context_owner
  WITH CHECK (
    current_user = 'rls_context_owner'
    AND "tokenHash" = current_setting('app.session_bootstrap_token_hash', TRUE)
    AND EXISTS (
      SELECT 1 FROM public."AdminInvitation" AS invitation
       WHERE invitation."tokenHash" = current_setting('app.admin_invitation_token_hash', TRUE)
         AND invitation."status" = 'ACCEPTED'
         AND invitation."acceptedUserId" = public."Session"."userId"
    )
  );
GRANT INSERT ON public."Session" TO rls_context_owner;

-- Token-scoped invitation helpers may create only a pending Admin row and clear its old grants.
CREATE POLICY rls_admin_access_invitation_bootstrap_read
  ON public."AdminAccess"
  FOR SELECT TO rls_context_owner
  USING (
    current_user = 'rls_context_owner'
    AND EXISTS (
      SELECT 1 FROM public."AdminInvitation" AS invitation
       WHERE invitation."tokenHash" = current_setting('app.admin_invitation_token_hash', TRUE)
         AND invitation."status" = 'ACCEPTED'
         AND invitation."acceptedUserId" = public."AdminAccess"."userId"
    )
  );
CREATE POLICY rls_admin_access_invitation_bootstrap_insert
  ON public."AdminAccess"
  FOR INSERT TO rls_context_owner
  WITH CHECK (
    current_user = 'rls_context_owner'
    AND "role" = 'ADMIN'
    AND "isActive" = FALSE
    AND EXISTS (
      SELECT 1 FROM public."AdminInvitation" AS invitation
       WHERE invitation."tokenHash" = current_setting('app.admin_invitation_token_hash', TRUE)
         AND invitation."status" = 'ACCEPTED'
         AND invitation."acceptedUserId" = public."AdminAccess"."userId"
         AND invitation."invitedByUserId" = public."AdminAccess"."grantedByUserId"
    )
  );
CREATE POLICY rls_admin_access_invitation_bootstrap_update
  ON public."AdminAccess"
  FOR UPDATE TO rls_context_owner
  USING (
    current_user = 'rls_context_owner'
    AND "role" = 'ADMIN'
    AND "isActive" = FALSE
    AND EXISTS (
      SELECT 1 FROM public."AdminInvitation" AS invitation
       WHERE invitation."tokenHash" = current_setting('app.admin_invitation_token_hash', TRUE)
         AND invitation."status" = 'ACCEPTED'
         AND invitation."acceptedUserId" = public."AdminAccess"."userId"
         AND invitation."invitedByUserId" = public."AdminAccess"."grantedByUserId"
    )
  )
  WITH CHECK (
    current_user = 'rls_context_owner'
    AND "role" = 'ADMIN'
    AND "isActive" = FALSE
    AND EXISTS (
      SELECT 1 FROM public."AdminInvitation" AS invitation
       WHERE invitation."tokenHash" = current_setting('app.admin_invitation_token_hash', TRUE)
         AND invitation."status" = 'ACCEPTED'
         AND invitation."acceptedUserId" = public."AdminAccess"."userId"
         AND invitation."invitedByUserId" = public."AdminAccess"."grantedByUserId"
    )
  );
-- The invitation helper exposes only the permission rows for the exact
-- pending AdminAccess row it has resolved from the verified invitation token.
CREATE OR REPLACE FUNCTION private.current_invitation_cleanup_access_id()
RETURNS TEXT
LANGUAGE SQL
VOLATILE
SET search_path = pg_catalog
AS $function$
  SELECT NULLIF(current_setting('app.admin_invitation_access_id', TRUE), '')
$function$;
REVOKE ALL ON FUNCTION private.current_invitation_cleanup_access_id() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.current_invitation_cleanup_access_id() TO rls_context_owner;

CREATE POLICY rls_admin_permission_invitation_bootstrap_read
  ON public."AdminPermission"
  FOR SELECT TO rls_context_owner
  USING ("adminAccessId" = private.current_invitation_cleanup_access_id());
CREATE POLICY rls_admin_permission_invitation_bootstrap_delete
  ON public."AdminPermission"
  FOR DELETE TO rls_context_owner
  USING ("adminAccessId" = private.current_invitation_cleanup_access_id());
CREATE POLICY rls_audit_invitation_bootstrap_insert
  ON public."AuditLog"
  FOR INSERT TO rls_context_owner
  WITH CHECK (
    current_user = 'rls_context_owner'
    AND "action" = 'ADMIN_INVITATION_ACCEPTED_PENDING_APPROVAL'
    AND "entity" = 'AdminInvitation'
    AND EXISTS (
      SELECT 1 FROM public."AdminInvitation" AS invitation
       WHERE invitation."tokenHash" = current_setting('app.admin_invitation_token_hash', TRUE)
         AND invitation."status" = 'ACCEPTED'
         AND invitation."acceptedUserId" = public."AuditLog"."actorUserId"
         AND invitation."id" = public."AuditLog"."entityId"
    )
  );
CREATE POLICY admin_tenant_owner_password_audit_insert
  ON public."AuditLog"
  FOR INSERT TO rls_context_owner
  WITH CHECK (
    private.current_admin_has_permission('TENANTS_MANAGE')
    AND "actorUserId" = private.current_request_user_id()
    AND "action" = 'ADMIN_OWNER_PASSWORD_CHANGED'
    AND "entity" = 'Business'
  );
GRANT INSERT ("id","actorUserId","action","entity","entityId","metadata","createdAt")
  ON public."AuditLog" TO rls_context_owner;


CREATE OR REPLACE FUNCTION private.lookup_admin_invitation(p_token_hash TEXT)
RETURNS TABLE (
  "id" TEXT,
  "email" TEXT,
  "name" TEXT,
  "invitedByUserId" TEXT
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
BEGIN
  PERFORM set_config('app.admin_invitation_token_hash', p_token_hash, TRUE);
  RETURN QUERY
    SELECT i."id", i."email", i."name", i."invitedByUserId"
      FROM public."AdminInvitation" i
     WHERE i."tokenHash" = p_token_hash
       AND i."status" = 'PENDING'
       AND i."expiresAt" > CURRENT_TIMESTAMP
     LIMIT 1;
END;
$function$;

CREATE OR REPLACE FUNCTION private.accept_admin_invitation(
  p_token_hash TEXT,
  p_user_id TEXT,
  p_access_id TEXT,
  p_audit_id TEXT
)
RETURNS TABLE ("id" TEXT, "invitedByUserId" TEXT, "adminAccessId" TEXT, "permissionCleanupCount" INTEGER)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
DECLARE
  invitation_row RECORD;
  access_id TEXT;
  affected_count INTEGER;
  deleted_count INTEGER;
BEGIN
  PERFORM set_config('app.admin_invitation_token_hash', p_token_hash, TRUE);
  SELECT i."id", i."email", i."invitedByUserId"
    INTO invitation_row
    FROM public."AdminInvitation" AS i
   WHERE i."tokenHash" = p_token_hash
     AND i."status" = 'PENDING'
     AND i."expiresAt" > CURRENT_TIMESTAMP
   FOR UPDATE;
  IF NOT FOUND OR p_user_id IS NULL OR length(p_user_id) = 0 OR p_access_id IS NULL OR length(p_access_id) = 0 OR p_audit_id IS NULL OR length(p_audit_id) = 0 THEN
    RETURN;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public."User" AS account
     WHERE account."id" = p_user_id
       AND lower(account."email") = lower(invitation_row."email")
  ) THEN
    RETURN;
  END IF;

  UPDATE public."AdminInvitation" AS i
     SET "status" = 'ACCEPTED',
         "acceptedUserId" = p_user_id,
         "acceptedAt" = CURRENT_TIMESTAMP,
         "updatedAt" = CURRENT_TIMESTAMP
   WHERE i."id" = invitation_row."id"
     AND i."tokenHash" = p_token_hash
     AND i."status" = 'PENDING'
     AND i."expiresAt" > CURRENT_TIMESTAMP;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  INSERT INTO public."AdminAccess" AS target ("id","userId","role","isActive","grantedByUserId")
  VALUES (p_access_id,p_user_id,'ADMIN',FALSE,invitation_row."invitedByUserId")
  ON CONFLICT ("userId") DO UPDATE
    SET "role" = 'ADMIN',
        "isActive" = FALSE,
        "grantedByUserId" = EXCLUDED."grantedByUserId",
        "updatedAt" = CURRENT_TIMESTAMP
    WHERE target."role" = 'ADMIN';
  GET DIAGNOSTICS affected_count = ROW_COUNT;
  IF affected_count <> 1 THEN
    RAISE EXCEPTION 'Pending Admin access could not be created.';
  END IF;
  SELECT access."id"
    INTO access_id
    FROM public."AdminAccess" AS access
   WHERE access."userId" = p_user_id
     AND access."role" = 'ADMIN'
     AND access."isActive" = FALSE
     AND access."grantedByUserId" = invitation_row."invitedByUserId"
   LIMIT 1;
  IF access_id IS NULL THEN
    RAISE EXCEPTION 'Pending Admin access could not be read back.';
  END IF;
  PERFORM set_config('app.admin_invitation_access_id', access_id, TRUE);
  IF current_setting('app.admin_invitation_access_id', TRUE) IS DISTINCT FROM access_id THEN
    RAISE EXCEPTION 'Invitation permission cleanup context could not be established.';
  END IF;
  DELETE FROM public."AdminPermission" AS permission
   WHERE permission."adminAccessId" = access_id;
  GET DIAGNOSTICS deleted_count = ROW_COUNT;
  INSERT INTO public."AuditLog" ("id","actorUserId","action","entity","entityId","metadata","createdAt")
  VALUES (
    p_audit_id,
    p_user_id,
    'ADMIN_INVITATION_ACCEPTED_PENDING_APPROVAL',
    'AdminInvitation',
    invitation_row."id",
    jsonb_build_object('invitedByUserId', invitation_row."invitedByUserId"),
    CURRENT_TIMESTAMP
  );
  RETURN QUERY SELECT invitation_row."id", invitation_row."invitedByUserId", access_id, deleted_count;
END;
$function$;

CREATE OR REPLACE FUNCTION private.create_invitation_session(
  p_invitation_token_hash TEXT,
  p_user_id TEXT,
  p_session_id TEXT,
  p_session_token_hash TEXT,
  p_expires_at TIMESTAMPTZ
)
RETURNS BOOLEAN
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
BEGIN
  PERFORM set_config('app.admin_invitation_token_hash', p_invitation_token_hash, TRUE);
  PERFORM set_config('app.session_bootstrap_token_hash', p_session_token_hash, TRUE);
  IF p_user_id IS NULL OR length(p_user_id) = 0
     OR p_session_id IS NULL OR length(p_session_id) = 0
     OR p_session_token_hash IS NULL OR length(p_session_token_hash) <> 64
     OR p_expires_at <= CURRENT_TIMESTAMP
     OR p_expires_at > CURRENT_TIMESTAMP + INTERVAL '14 days'
     OR NOT EXISTS (
       SELECT 1 FROM public."AdminInvitation" AS invitation
        WHERE invitation."tokenHash" = p_invitation_token_hash
          AND invitation."status" = 'ACCEPTED'
          AND invitation."acceptedUserId" = p_user_id
     ) THEN
    RETURN FALSE;
  END IF;
  INSERT INTO public."Session" ("id","userId","tokenHash","expiresAt")
  VALUES (p_session_id,p_user_id,p_session_token_hash,p_expires_at AT TIME ZONE 'UTC');
  RETURN TRUE;
END;
$function$;

ALTER FUNCTION private.lookup_admin_invitation(TEXT) OWNER TO rls_context_owner;
ALTER FUNCTION private.accept_admin_invitation(TEXT, TEXT, TEXT, TEXT) OWNER TO rls_context_owner;
ALTER FUNCTION private.create_invitation_session(TEXT, TEXT, TEXT, TEXT, TIMESTAMPTZ) OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.lookup_admin_invitation(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION private.accept_admin_invitation(TEXT, TEXT, TEXT, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION private.create_invitation_session(TEXT, TEXT, TEXT, TEXT, TIMESTAMPTZ) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.lookup_admin_invitation(TEXT) TO repute_app_runtime;
GRANT EXECUTE ON FUNCTION private.accept_admin_invitation(TEXT, TEXT, TEXT, TEXT) TO repute_app_runtime;
GRANT EXECUTE ON FUNCTION private.create_invitation_session(TEXT, TEXT, TEXT, TEXT, TIMESTAMPTZ) TO repute_app_runtime;




-- Minimal tenant-detail tables for the clean migration_test database.
-- The fixture is intentionally disposable and these definitions are not migrations.
CREATE TABLE IF NOT EXISTS public."BusinessDetails" (
  "business_id" TEXT PRIMARY KEY,
  "address" TEXT
);
CREATE TABLE IF NOT EXISTS public."Customer" (
  "id" TEXT PRIMARY KEY,
  "businessId" TEXT NOT NULL,
  "name" TEXT,
  "phone" TEXT,
  "email" TEXT,
  "lastInteractionAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS public."CustomerInteraction" (
  "id" TEXT PRIMARY KEY,
  "customerId" TEXT NOT NULL,
  "type" TEXT NOT NULL,
  "channel" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS public."Order" (
  "id" TEXT PRIMARY KEY,
  "businessId" TEXT NOT NULL,
  "orderNumber" TEXT NOT NULL UNIQUE,
  "customerId" TEXT,
  "customerName" TEXT NOT NULL,
  "customerPhone" TEXT,
  "total" NUMERIC(10,2) NOT NULL DEFAULT 0,
  "status" TEXT NOT NULL DEFAULT 'PENDING',
  "paymentStatus" TEXT NOT NULL DEFAULT 'UNPAID',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Admin tenant-detail reads use a single business-bound SECURITY DEFINER helper.
-- The helper owner receives only the columns used by the existing detail response.
ALTER TABLE public."BusinessDetails" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."Customer" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."CustomerInteraction" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."Order" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."Location" ENABLE ROW LEVEL SECURITY;

CREATE POLICY admin_business_details_detail_owner_select
  ON public."BusinessDetails" FOR SELECT TO rls_context_owner
  USING (
    (private.current_admin_has_permission('TENANTS_VIEW')
     OR private.current_admin_has_permission('TENANTS_MANAGE'))
    AND "business_id" = NULLIF(current_setting('app.admin_business_id', TRUE), '')
  );
CREATE POLICY admin_customer_detail_owner_select
  ON public."Customer" FOR SELECT TO rls_context_owner
  USING (
    (private.current_admin_has_permission('TENANTS_VIEW')
     OR private.current_admin_has_permission('TENANTS_MANAGE'))
    AND "businessId" = NULLIF(current_setting('app.admin_business_id', TRUE), '')
  );
CREATE POLICY admin_customer_interaction_detail_owner_select
  ON public."CustomerInteraction" FOR SELECT TO rls_context_owner
  USING (
    (private.current_admin_has_permission('TENANTS_VIEW')
     OR private.current_admin_has_permission('TENANTS_MANAGE'))
    AND EXISTS (
      SELECT 1 FROM public."Customer" AS customer
       WHERE customer."id" = public."CustomerInteraction"."customerId"
         AND customer."businessId" = NULLIF(current_setting('app.admin_business_id', TRUE), '')
    )
  );
CREATE POLICY admin_order_detail_owner_select
  ON public."Order" FOR SELECT TO rls_context_owner
  USING (
    (private.current_admin_has_permission('TENANTS_VIEW')
     OR private.current_admin_has_permission('TENANTS_MANAGE'))
    AND "businessId" = NULLIF(current_setting('app.admin_business_id', TRUE), '')
  );
CREATE POLICY admin_location_detail_owner_select
  ON public."Location" FOR SELECT TO rls_context_owner
  USING (
    (private.current_admin_has_permission('TENANTS_VIEW')
     OR private.current_admin_has_permission('TENANTS_MANAGE'))
    AND "businessId" = NULLIF(current_setting('app.admin_business_id', TRUE), '')
  );

GRANT SELECT ("business_id","address") ON public."BusinessDetails" TO rls_context_owner;
GRANT SELECT ("id","businessId","name","phone","email","lastInteractionAt","createdAt") ON public."Customer" TO rls_context_owner;
GRANT SELECT ("id","customerId","type","channel","createdAt") ON public."CustomerInteraction" TO rls_context_owner;
GRANT SELECT ("id","businessId","orderNumber","customerId","customerName","customerPhone","total","status","paymentStatus","createdAt") ON public."Order" TO rls_context_owner;
GRANT SELECT ("id","businessId","address") ON public."Location" TO rls_context_owner;
GRANT SELECT ("id","name","type","slug","logoUrl","phone","website","isOpen","createdAt","adminFeatureFlags") ON public."Business" TO rls_context_owner;

-- Tenant status changes are exposed only through a permission-checked helper.
CREATE POLICY admin_business_status_owner_update
  ON public."Business"
  FOR UPDATE TO rls_context_owner
  USING (private.current_admin_has_permission('TENANTS_MANAGE'))
  WITH CHECK (private.current_admin_has_permission('TENANTS_MANAGE'));
GRANT UPDATE ("isOpen") ON public."Business" TO rls_context_owner;
CREATE POLICY admin_business_feature_flags_owner_update
  ON public."Business"
  FOR UPDATE TO rls_context_owner
  USING (private.current_admin_has_permission('FEATURE_FLAGS_MANAGE'))
  WITH CHECK (private.current_admin_has_permission('FEATURE_FLAGS_MANAGE'));
GRANT UPDATE ("adminFeatureFlags") ON public."Business" TO rls_context_owner;
GRANT SELECT ("id","role","businessId","userId") ON public."BusinessMember" TO rls_context_owner;
GRANT SELECT ("id","name","email","role","createdAt") ON public."User" TO rls_context_owner;
GRANT UPDATE ("passwordHash") ON public."User" TO rls_context_owner;
GRANT SELECT ("businessId","plan","status","billingInterval","currentPeriodEnd","trialStartedAt","trialEndsAt") ON public."Subscription" TO rls_context_owner;
GRANT SELECT ("id","businessId","planCode","planName","price","billingInterval","status","paymentStatus","createdAt","approvedAt","rejectedAt") ON public."PlanRequest" TO rls_context_owner;

CREATE OR REPLACE FUNCTION private.get_admin_business_detail(p_business_id TEXT)
RETURNS JSONB
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
DECLARE
  detail JSONB;
BEGIN
  IF p_business_id IS NULL OR length(p_business_id) = 0 OR length(p_business_id) > 128 THEN
    RAISE EXCEPTION 'invalid business id' USING ERRCODE = '22023';
  END IF;
  IF NOT (
    private.current_admin_has_permission('TENANTS_VIEW')
    OR private.current_admin_has_permission('TENANTS_MANAGE')
  ) THEN
    RAISE EXCEPTION 'tenant detail permission required' USING ERRCODE = '42501';
  END IF;

  PERFORM set_config('app.admin_business_id', p_business_id, TRUE);

  SELECT jsonb_build_object(
    'id', business."id",
    'name', business."name",
    'type', business."type",
    'slug', business."slug",
    'logoUrl', business."logoUrl",
    'phone', business."phone",
    'website', business."website",
    'isOpen', business."isOpen",
    'createdAt', business."createdAt",
    'address', COALESCE(
      (SELECT details.address FROM public."BusinessDetails" AS details WHERE details.business_id = business."id" LIMIT 1),
      (SELECT location."address" FROM public."Location" AS location WHERE location."businessId" = business."id" ORDER BY location."id" LIMIT 1)
    ),
    'subscription', (
      SELECT jsonb_build_object(
        'plan', subscription."plan",
        'status', subscription."status",
        'billingInterval', subscription."billingInterval",
        'currentPeriodEnd', subscription."currentPeriodEnd",
        'trialStartedAt', subscription."trialStartedAt",
        'trialEndsAt', subscription."trialEndsAt"
      ) FROM public."Subscription" AS subscription WHERE subscription."businessId" = business."id"
    ),
    'members', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'id', member."id",
        'role', member."role",
        'user', jsonb_build_object(
          'id', member_user."id",
          'name', member_user."name",
          'email', member_user."email",
          'role', member_user."role",
          'createdAt', member_user."createdAt"
        )
      ) ORDER BY member."id")
      FROM public."BusinessMember" AS member
      JOIN public."User" AS member_user ON member_user."id" = member."userId"
      WHERE member."businessId" = business."id"
    ), '[]'::JSONB),
    'featureFlags', COALESCE(business."adminFeatureFlags", '{}'::JSONB),
    'pendingPlanRequest', (
      SELECT jsonb_build_object(
        'id', request."id", 'planCode', request."planCode", 'planName', request."planName",
        'price', request."price", 'billingInterval', request."billingInterval",
        'paymentStatus', request."paymentStatus", 'createdAt', request."createdAt"
      ) FROM public."PlanRequest" AS request
      WHERE request."businessId" = business."id" AND request."status" = 'PENDING'
      ORDER BY request."createdAt" ASC LIMIT 1
    ),
    'latestPlanRequest', (
      SELECT jsonb_build_object(
        'id', request."id", 'planCode', request."planCode", 'planName', request."planName",
        'price', request."price", 'billingInterval', request."billingInterval",
        'status', request."status", 'paymentStatus', request."paymentStatus",
        'createdAt', request."createdAt", 'approvedAt', request."approvedAt", 'rejectedAt', request."rejectedAt"
      ) FROM public."PlanRequest" AS request
      WHERE request."businessId" = business."id"
      ORDER BY request."createdAt" DESC LIMIT 1
    ),
    'planRequests', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'id', request."id", 'planCode', request."planCode", 'planName', request."planName",
        'price', request."price", 'billingInterval', request."billingInterval",
        'status', request."status", 'paymentStatus', request."paymentStatus",
        'createdAt', request."createdAt", 'approvedAt', request."approvedAt", 'rejectedAt', request."rejectedAt"
      ) ORDER BY request."createdAt" DESC)
      FROM LATERAL (SELECT "id","businessId","planCode","planName","price","billingInterval","status","paymentStatus","createdAt","approvedAt","rejectedAt" FROM public."PlanRequest" WHERE "businessId" = business."id" ORDER BY "createdAt" DESC LIMIT 50) AS request
    ), '[]'::JSONB),
    'revenue', jsonb_build_object(
      'orderCount', (SELECT COUNT(*)::INTEGER FROM public."Order" AS orders WHERE orders."businessId" = business."id"),
      'paidOrderCount', (SELECT COUNT(*)::INTEGER FROM public."Order" AS orders WHERE orders."businessId" = business."id" AND orders."paymentStatus" = 'PAID'),
      'totalOrderValue', COALESCE((SELECT SUM(orders."total") FROM public."Order" AS orders WHERE orders."businessId" = business."id"), 0),
      'paidRevenue', COALESCE((SELECT SUM(orders."total") FROM public."Order" AS orders WHERE orders."businessId" = business."id" AND orders."paymentStatus" = 'PAID'), 0),
      'subscriptionRevenue', COALESCE((SELECT SUM(request."price") FROM public."PlanRequest" AS request WHERE request."businessId" = business."id" AND request."status" = 'APPROVED' AND request."paymentStatus" = 'PAID'), 0),
      'totalRevenue', COALESCE((SELECT SUM(orders."total") FROM public."Order" AS orders WHERE orders."businessId" = business."id" AND orders."paymentStatus" = 'PAID'), 0)
        + COALESCE((SELECT SUM(request."price") FROM public."PlanRequest" AS request WHERE request."businessId" = business."id" AND request."status" = 'APPROVED' AND request."paymentStatus" = 'PAID'), 0)
    ),
    'customerCount', (SELECT COUNT(*)::INTEGER FROM public."Customer" AS customer WHERE customer."businessId" = business."id"),
    'customers', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'id', customer."id", 'name', customer."name", 'phone', customer."phone", 'email', customer."email",
        'lastInteractionAt', customer."lastInteractionAt", 'createdAt', customer."createdAt",
        '_count', jsonb_build_object('orders', (
          SELECT COUNT(*)::INTEGER FROM public."Order" AS orders WHERE orders."customerId" = customer."id" AND orders."businessId" = business."id"
        ))
      ) ORDER BY customer."lastInteractionAt" DESC NULLS LAST, customer."createdAt" DESC)
      FROM LATERAL (SELECT "id","businessId","name","phone","email","lastInteractionAt","createdAt" FROM public."Customer" WHERE "businessId" = business."id" ORDER BY "lastInteractionAt" DESC NULLS LAST, "createdAt" DESC LIMIT 100) AS customer
    ), '[]'::JSONB),
    'recentActivity', COALESCE((
      SELECT jsonb_agg(activity ORDER BY activity->>'createdAt' DESC)
      FROM (
        SELECT jsonb_build_object(
          'type','ORDER','createdAt', orders."createdAt",'customerId',orders."customerId",
          'customerName',orders."customerName",'customerPhone',orders."customerPhone",
          'orderNumber',orders."orderNumber",'total',orders."total",
          'status',orders."status",'paymentStatus',orders."paymentStatus"
        ) AS activity
        FROM LATERAL (SELECT "id","businessId","orderNumber","customerId","customerName","customerPhone","total","status","paymentStatus","createdAt" FROM public."Order" WHERE "businessId" = business."id" ORDER BY "createdAt" DESC LIMIT 10) AS orders
        UNION ALL
        SELECT jsonb_build_object(
          'type','CUSTOMER_ACTIVITY','createdAt', interaction."createdAt",'customerId',customer."id",
          'customerName',customer."name",'customerPhone',customer."phone",
          'channel',interaction."channel",'activity',interaction."type"
        ) AS activity
        FROM LATERAL (
          SELECT "id","customerId","type","channel","createdAt" FROM public."CustomerInteraction"
          WHERE "customerId" IN (SELECT "id" FROM public."Customer" WHERE "businessId" = business."id")
          ORDER BY "createdAt" DESC LIMIT 10
        ) AS interaction
        JOIN public."Customer" AS customer ON customer."id" = interaction."customerId"
      ) AS activity_rows
    ), '[]'::JSONB),
    'googleConnections', 0,
    'whatsappConnected', FALSE,
    'whatsappStatus', 'NOT CONNECTED'
  )
  INTO detail
  FROM public."Business" AS business
  WHERE business."id" = p_business_id;

  PERFORM set_config('app.admin_business_id', '', TRUE);
  RETURN detail;
EXCEPTION WHEN OTHERS THEN
  PERFORM set_config('app.admin_business_id', '', TRUE);
  RAISE;
END;
$function$;
ALTER FUNCTION private.get_admin_business_detail(TEXT) OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.get_admin_business_detail(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.get_admin_business_detail(TEXT) TO repute_app_runtime;

CREATE OR REPLACE FUNCTION private.set_admin_business_status(p_business_id TEXT, p_is_open BOOLEAN)
RETURNS JSONB
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
DECLARE
  updated_business JSONB;
BEGIN
  IF p_business_id IS NULL OR length(p_business_id) = 0 OR length(p_business_id) > 128 OR p_is_open IS NULL THEN
    RAISE EXCEPTION 'invalid tenant status request' USING ERRCODE = '22023';
  END IF;
  IF NOT private.current_admin_has_permission('TENANTS_MANAGE') THEN
    RAISE EXCEPTION 'tenant manage permission required' USING ERRCODE = '42501';
  END IF;

  UPDATE public."Business"
     SET "isOpen" = p_is_open
   WHERE "id" = p_business_id
   RETURNING jsonb_build_object('id', "id", 'name', "name", 'isOpen', "isOpen")
        INTO updated_business;

  RETURN updated_business;
END;
$function$;
ALTER FUNCTION private.set_admin_business_status(TEXT, BOOLEAN) OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.set_admin_business_status(TEXT, BOOLEAN) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.set_admin_business_status(TEXT, BOOLEAN) TO repute_app_runtime;

CREATE OR REPLACE FUNCTION private.set_admin_business_feature_flag(
  p_business_id TEXT,
  p_feature TEXT,
  p_enabled BOOLEAN
)
RETURNS JSONB
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
DECLARE
  updated_business JSONB;
  feature_key TEXT;
BEGIN
  feature_key := upper(COALESCE(p_feature, ''));
  IF p_business_id IS NULL OR length(p_business_id) = 0 OR length(p_business_id) > 128
     OR p_enabled IS NULL
     OR feature_key NOT IN ('GOOGLE','WHATSAPP','AI','REVIEWS','ORDERS','MENU','QR','BILLING') THEN
    RAISE EXCEPTION 'invalid tenant feature request' USING ERRCODE = '22023';
  END IF;
  IF NOT private.current_admin_has_permission('FEATURE_FLAGS_MANAGE') THEN
    RAISE EXCEPTION 'feature flags manage permission required' USING ERRCODE = '42501';
  END IF;

  UPDATE public."Business"
     SET "adminFeatureFlags" = jsonb_set(
       COALESCE("adminFeatureFlags", '{}'::JSONB),
       ARRAY[feature_key],
       to_jsonb(p_enabled),
       TRUE
     )
   WHERE "id" = p_business_id
   RETURNING jsonb_build_object(
     'id', "id",
     'name', "name",
     'featureFlags', COALESCE("adminFeatureFlags", '{}'::JSONB)
   ) INTO updated_business;

  RETURN updated_business;
END;
$function$;
ALTER FUNCTION private.set_admin_business_feature_flag(TEXT, TEXT, BOOLEAN) OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.set_admin_business_feature_flag(TEXT, TEXT, BOOLEAN) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.set_admin_business_feature_flag(TEXT, TEXT, BOOLEAN) TO repute_app_runtime;

CREATE OR REPLACE FUNCTION private.reset_admin_business_owner_password(
  p_business_id TEXT,
  p_password_hash TEXT,
  p_keep_session_token_hash TEXT,
  p_audit_id TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
DECLARE
  business_exists BOOLEAN;
  owner_count INTEGER := 0;
  revoked_session_count INTEGER := 0;
  actor_id TEXT;
BEGIN
  IF p_business_id IS NULL OR length(p_business_id) = 0 OR length(p_business_id) > 128
     OR p_password_hash IS NULL OR p_password_hash !~ '^[0-9a-f]{32}:[0-9a-f]{128}' OR length(p_password_hash) <> 161
     OR p_audit_id IS NULL OR length(p_audit_id) = 0 OR length(p_audit_id) > 128
     OR (p_keep_session_token_hash IS NOT NULL AND (
       p_keep_session_token_hash !~ '^[0-9a-f]{64}' OR length(p_keep_session_token_hash) <> 64
     )) THEN
    RAISE EXCEPTION 'invalid owner password reset request' USING ERRCODE = '22023';
  END IF;
  IF NOT private.current_admin_has_permission('TENANTS_MANAGE') THEN
    RAISE EXCEPTION 'tenant manage permission required' USING ERRCODE = '42501';
  END IF;

  SELECT EXISTS(SELECT 1 FROM public."Business" AS business WHERE business."id" = p_business_id)
    INTO business_exists;
  IF NOT business_exists THEN
    RETURN NULL;
  END IF;

  PERFORM set_config('app.admin_business_id', p_business_id, TRUE);
  actor_id := private.current_request_user_id();
  UPDATE public."User" AS account
     SET "passwordHash" = p_password_hash
   WHERE account."id" IN (
     SELECT member."userId"
       FROM public."BusinessMember" AS member
      WHERE member."businessId" = p_business_id
        AND member."role" = 'OWNER'
        AND member."userId" IS NOT NULL
   );
  GET DIAGNOSTICS owner_count = ROW_COUNT;

  IF owner_count = 0 THEN
    PERFORM set_config('app.admin_business_id', '', TRUE);
    RETURN jsonb_build_object('businessId', p_business_id, 'ownerCount', 0, 'revokedSessionCount', 0);
  END IF;

  DELETE FROM public."Session" AS session
   WHERE session."userId" IN (
     SELECT member."userId"
       FROM public."BusinessMember" AS member
      WHERE member."businessId" = p_business_id
        AND member."role" = 'OWNER'
        AND member."userId" IS NOT NULL
   )
     AND session."tokenHash" IS DISTINCT FROM p_keep_session_token_hash;
  GET DIAGNOSTICS revoked_session_count = ROW_COUNT;

  INSERT INTO public."AuditLog" ("id","actorUserId","action","entity","entityId","metadata")
  VALUES (
    p_audit_id,
    actor_id,
    'ADMIN_OWNER_PASSWORD_CHANGED',
    'Business',
    p_business_id,
    jsonb_build_object('ownerCount', owner_count, 'revokedSessionCount', revoked_session_count)
  );

  PERFORM set_config('app.admin_business_id', '', TRUE);
  RETURN jsonb_build_object(
    'businessId', p_business_id,
    'ownerCount', owner_count,
    'revokedSessionCount', revoked_session_count
  );
EXCEPTION WHEN OTHERS THEN
  PERFORM set_config('app.admin_business_id', '', TRUE);
  RAISE;
END;
$function$;
ALTER FUNCTION private.reset_admin_business_owner_password(TEXT, TEXT, TEXT, TEXT) OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.reset_admin_business_owner_password(TEXT, TEXT, TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.reset_admin_business_owner_password(TEXT, TEXT, TEXT, TEXT) TO repute_app_runtime;

-- Tenant-export fixture schema. These are disposable, minimal production-shaped
-- tables used only by the signed-identity integration test database.
ALTER TABLE public."Business"
  ADD COLUMN IF NOT EXISTS "aiTone" TEXT,
  ADD COLUMN IF NOT EXISTS "aiLanguage" TEXT,
  ADD COLUMN IF NOT EXISTS "aiAutoDraft" BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS "aiRequireApproval" BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE public."Customer"
  ADD COLUMN IF NOT EXISTS "notes" TEXT;
ALTER TABLE public."Location"
  ADD COLUMN IF NOT EXISTS "googleLocationId" TEXT,
  ADD COLUMN IF NOT EXISTS "googleAccountId" TEXT,
  ADD COLUMN IF NOT EXISTS "lastReviewSyncAt" TIMESTAMP(3);
ALTER TABLE public."Review"
  ADD COLUMN IF NOT EXISTS "sentiment" TEXT,
  ADD COLUMN IF NOT EXISTS "publishedAt" TIMESTAMP(3);
ALTER TABLE public."Order"
  ADD COLUMN IF NOT EXISTS "fulfilmentType" TEXT,
  ADD COLUMN IF NOT EXISTS "paymentMethod" TEXT,
  ADD COLUMN IF NOT EXISTS "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE public."Subscription"
  ADD COLUMN IF NOT EXISTS "provider" TEXT;

CREATE TABLE IF NOT EXISTS public."Menu" (
  "id" TEXT PRIMARY KEY, "businessId" TEXT NOT NULL, "name" TEXT NOT NULL,
  "isPublished" BOOLEAN NOT NULL DEFAULT FALSE,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS public."MenuItem" (
  "id" TEXT PRIMARY KEY, "menuId" TEXT NOT NULL, "name" TEXT NOT NULL,
  "description" TEXT, "price" NUMERIC(10,2) NOT NULL DEFAULT 0,
  "available" BOOLEAN NOT NULL DEFAULT TRUE, "category" TEXT
);
CREATE TABLE IF NOT EXISTS public."SmartQr" (
  "id" TEXT PRIMARY KEY, "businessId" TEXT NOT NULL, "name" TEXT NOT NULL,
  "slug" TEXT NOT NULL, "destination" JSONB NOT NULL DEFAULT '{}'::JSONB,
  "scanCount" INTEGER NOT NULL DEFAULT 0, "isActive" BOOLEAN NOT NULL DEFAULT TRUE
);
CREATE TABLE IF NOT EXISTS public."QrScan" (
  "id" TEXT PRIMARY KEY, "qrId" TEXT NOT NULL,
  "scannedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "source" TEXT, "userAgent" TEXT, "referrer" TEXT
);
CREATE TABLE IF NOT EXISTS public."Consent" (
  "id" TEXT PRIMARY KEY, "customerId" TEXT NOT NULL, "type" TEXT NOT NULL,
  "granted" BOOLEAN NOT NULL DEFAULT FALSE, "grantedAt" TIMESTAMP(3), "revokedAt" TIMESTAMP(3)
);
CREATE TABLE IF NOT EXISTS public."Campaign" (
  "id" TEXT PRIMARY KEY, "businessId" TEXT NOT NULL, "name" TEXT NOT NULL,
  "message" TEXT NOT NULL, "status" TEXT NOT NULL DEFAULT 'DRAFT',
  "scheduledAt" TIMESTAMP(3), "sentCount" INTEGER NOT NULL DEFAULT 0,
  "deliveredCount" INTEGER NOT NULL DEFAULT 0, "failedCount" INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS public."WhatsAppConnection" (
  "id" TEXT PRIMARY KEY, "businessId" TEXT NOT NULL UNIQUE,
  "phoneNumberId" TEXT, "wabaId" TEXT, "displayPhone" TEXT,
  "accessTokenEnc" TEXT, "tokenExpiresAt" TIMESTAMP(3),
  "connectedAt" TIMESTAMP(3), "status" TEXT NOT NULL DEFAULT 'DISCONNECTED'
);
CREATE TABLE IF NOT EXISTS public."CampaignMessage" (
  "id" TEXT PRIMARY KEY, "campaignId" TEXT NOT NULL, "customerId" TEXT,
  "toPhone" TEXT NOT NULL, "status" TEXT NOT NULL DEFAULT 'QUEUED',
  "sentAt" TIMESTAMP(3), "deliveredAt" TIMESTAMP(3), "readAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS public."OrderItem" (
  "id" TEXT PRIMARY KEY, "orderId" TEXT NOT NULL, "menuItemId" TEXT,
  "itemName" TEXT NOT NULL, "quantity" INTEGER NOT NULL DEFAULT 1,
  "unitPrice" NUMERIC(10,2) NOT NULL DEFAULT 0,
  "lineTotal" NUMERIC(10,2) NOT NULL DEFAULT 0
);

-- Export helper reads are constrained to the requested tenant. Indirect tables
-- are bound through their parent relation, never by caller-supplied IDs alone.
DO $block$
DECLARE
  item RECORD;
BEGIN
  FOR item IN SELECT * FROM (VALUES
    ('Business','"id" = NULLIF(current_setting(''app.admin_business_id'', TRUE), '''')'),
    ('BusinessMember','"businessId" = NULLIF(current_setting(''app.admin_business_id'', TRUE), '''')'),
    ('Location','"businessId" = NULLIF(current_setting(''app.admin_business_id'', TRUE), '''')'),
    ('Review','"businessId" = NULLIF(current_setting(''app.admin_business_id'', TRUE), '''')'),
    ('Menu','"businessId" = NULLIF(current_setting(''app.admin_business_id'', TRUE), '''')'),
    ('SmartQr','"businessId" = NULLIF(current_setting(''app.admin_business_id'', TRUE), '''')'),
    ('Customer','"businessId" = NULLIF(current_setting(''app.admin_business_id'', TRUE), '''')'),
    ('Campaign','"businessId" = NULLIF(current_setting(''app.admin_business_id'', TRUE), '''')'),
    ('Subscription','"businessId" = NULLIF(current_setting(''app.admin_business_id'', TRUE), '''')'),
    ('PlanRequest','"businessId" = NULLIF(current_setting(''app.admin_business_id'', TRUE), '''')'),
    ('GoogleConnection','"businessId" = NULLIF(current_setting(''app.admin_business_id'', TRUE), '''')'),
    ('WhatsAppConnection','"businessId" = NULLIF(current_setting(''app.admin_business_id'', TRUE), '''')'),
    ('Notification','"businessId" = NULLIF(current_setting(''app.admin_business_id'', TRUE), '''')'),
    ('ReviewSyncLog','"businessId" = NULLIF(current_setting(''app.admin_business_id'', TRUE), '''')')
  ) AS t(table_name, predicate)
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', item.table_name);
    EXECUTE format('DROP POLICY IF EXISTS admin_tenant_export_owner_select ON public.%I', item.table_name);
    EXECUTE format(
      'CREATE POLICY admin_tenant_export_owner_select ON public.%I FOR SELECT TO rls_context_owner USING (private.current_admin_has_permission(''TENANTS_EXPORT'') AND %s)',
      item.table_name, item.predicate
    );
  END LOOP;
END
$block$;

ALTER TABLE public."MenuItem" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."QrScan" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."Consent" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."CampaignMessage" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."OrderItem" ENABLE ROW LEVEL SECURITY;
CREATE POLICY admin_tenant_export_menu_item_select ON public."MenuItem" FOR SELECT TO rls_context_owner
  USING (private.current_admin_has_permission('TENANTS_EXPORT') AND EXISTS (
    SELECT 1 FROM public."Menu" AS parent WHERE parent."id" = "MenuItem"."menuId"
      AND parent."businessId" = NULLIF(current_setting('app.admin_business_id', TRUE), '')
  ));
CREATE POLICY admin_tenant_export_qr_scan_select ON public."QrScan" FOR SELECT TO rls_context_owner
  USING (private.current_admin_has_permission('TENANTS_EXPORT') AND EXISTS (
    SELECT 1 FROM public."SmartQr" AS parent WHERE parent."id" = "QrScan"."qrId"
      AND parent."businessId" = NULLIF(current_setting('app.admin_business_id', TRUE), '')
  ));
CREATE POLICY admin_tenant_export_consent_select ON public."Consent" FOR SELECT TO rls_context_owner
  USING (private.current_admin_has_permission('TENANTS_EXPORT') AND EXISTS (
    SELECT 1 FROM public."Customer" AS parent WHERE parent."id" = "Consent"."customerId"
      AND parent."businessId" = NULLIF(current_setting('app.admin_business_id', TRUE), '')
  ));
CREATE POLICY admin_tenant_export_campaign_message_select ON public."CampaignMessage" FOR SELECT TO rls_context_owner
  USING (private.current_admin_has_permission('TENANTS_EXPORT') AND EXISTS (
    SELECT 1 FROM public."Campaign" AS parent WHERE parent."id" = "CampaignMessage"."campaignId"
      AND parent."businessId" = NULLIF(current_setting('app.admin_business_id', TRUE), '')
  ));
CREATE POLICY admin_tenant_export_order_item_select ON public."OrderItem" FOR SELECT TO rls_context_owner
  USING (private.current_admin_has_permission('TENANTS_EXPORT') AND EXISTS (
    SELECT 1 FROM public."Order" AS parent WHERE parent."id" = "OrderItem"."orderId"
      AND parent."businessId" = NULLIF(current_setting('app.admin_business_id', TRUE), '')
  ));

GRANT SELECT ("id","name","type","slug","phone","website","isOpen","createdAt","aiTone","aiLanguage","aiAutoDraft","aiRequireApproval") ON public."Business" TO rls_context_owner;
GRANT SELECT ("id","businessId","userId","role") ON public."BusinessMember" TO rls_context_owner;
GRANT SELECT ("id","name","email","role","createdAt") ON public."User" TO rls_context_owner;
GRANT SELECT ("id","businessId","name","address","googleLocationId","googleAccountId","lastReviewSyncAt") ON public."Location" TO rls_context_owner;
GRANT SELECT ("id","businessId","locationId","authorName","rating","text","sentiment","replyStatus","source","createdAt","publishedAt") ON public."Review" TO rls_context_owner;
GRANT SELECT ("id","businessId","name","isPublished","createdAt","updatedAt") ON public."Menu" TO rls_context_owner;
GRANT SELECT ("id","menuId","name","description","price","available","category") ON public."MenuItem" TO rls_context_owner;
GRANT SELECT ("id","businessId","name","slug","destination","scanCount","isActive") ON public."SmartQr" TO rls_context_owner;
GRANT SELECT ("id","qrId","scannedAt","source","userAgent","referrer") ON public."QrScan" TO rls_context_owner;
GRANT SELECT ("id","businessId","name","phone","email","notes","lastInteractionAt","createdAt") ON public."Customer" TO rls_context_owner;
GRANT SELECT ("id","customerId","type","channel","createdAt") ON public."CustomerInteraction" TO rls_context_owner;
GRANT SELECT ("id","customerId","type","granted","grantedAt","revokedAt") ON public."Consent" TO rls_context_owner;
GRANT SELECT ("id","businessId","name","message","status","scheduledAt","sentCount","deliveredCount","failedCount") ON public."Campaign" TO rls_context_owner;
GRANT SELECT ("id","campaignId","customerId","toPhone","status","sentAt","deliveredAt","readAt","createdAt") ON public."CampaignMessage" TO rls_context_owner;
GRANT SELECT ("id","orderNumber","customerId","customerName","customerPhone","fulfilmentType","status","paymentStatus","paymentMethod","total","createdAt","updatedAt") ON public."Order" TO rls_context_owner;
GRANT SELECT ("id","orderId","menuItemId","itemName","quantity","unitPrice","lineTotal") ON public."OrderItem" TO rls_context_owner;
GRANT SELECT ("id","plan","status","monthlyPrice","billingInterval","provider","currentPeriodEnd","trialStartedAt","trialEndsAt","businessId") ON public."Subscription" TO rls_context_owner;
GRANT SELECT ("id","businessId","planCode","planName","price","billingInterval","status","paymentStatus","createdAt","approvedAt","rejectedAt") ON public."PlanRequest" TO rls_context_owner;
GRANT SELECT ("id","businessId","phoneNumberId","wabaId","displayPhone","tokenExpiresAt","connectedAt","status") ON public."WhatsAppConnection" TO rls_context_owner;
GRANT SELECT ("id","userId","businessId","googleAccountId","expiresAt","scope","createdAt","updatedAt") ON public."GoogleConnection" TO rls_context_owner;
GRANT SELECT ("id","businessId","userId","type","title","message","readAt","createdAt") ON public."Notification" TO rls_context_owner;
GRANT SELECT ("id","businessId","locationId","status","provider","imported","updated","error","createdAt") ON public."ReviewSyncLog" TO rls_context_owner;

-- Export access to customer interactions is bound through the tenant's Customer.
CREATE POLICY admin_tenant_export_customer_interaction_select
  ON public."CustomerInteraction" FOR SELECT TO rls_context_owner
  USING (private.current_admin_has_permission('TENANTS_EXPORT') AND EXISTS (
    SELECT 1 FROM public."Customer" AS parent
     WHERE parent."id" = "CustomerInteraction"."customerId"
       AND parent."businessId" = NULLIF(current_setting('app.admin_business_id', TRUE), '')
  ));

CREATE OR REPLACE FUNCTION private.get_admin_business_export(p_business_id TEXT)
RETURNS JSONB
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
DECLARE
  export_data JSONB;
BEGIN
  IF p_business_id IS NULL OR length(p_business_id) = 0 OR length(p_business_id) > 128 THEN
    RAISE EXCEPTION 'invalid tenant export request' USING ERRCODE = '22023';
  END IF;
  IF NOT private.current_admin_has_permission('TENANTS_EXPORT') THEN
    RAISE EXCEPTION 'tenant export permission required' USING ERRCODE = '42501';
  END IF;

  PERFORM set_config('app.admin_business_id', p_business_id, TRUE);

  SELECT jsonb_build_object(
    'business', (
      SELECT jsonb_build_object(
        'id', b."id", 'name', b."name", 'type', b."type", 'slug', b."slug",
        'phone', b."phone", 'website', b."website", 'isOpen', b."isOpen",
        'createdAt', b."createdAt", 'aiTone', b."aiTone", 'aiLanguage', b."aiLanguage",
        'aiAutoDraft', b."aiAutoDraft", 'aiRequireApproval', b."aiRequireApproval"
      ) FROM public."Business" b WHERE b."id" = p_business_id
    ),
    'members', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'id', m."id", 'userId', m."userId", 'role', m."role",
        'user', jsonb_build_object('id', u."id", 'name', u."name", 'email', u."email",
          'role', u."role", 'createdAt', u."createdAt")
      ) ORDER BY m."id")
      FROM public."BusinessMember" m JOIN public."User" u ON u."id" = m."userId"
      WHERE m."businessId" = p_business_id
    ), '[]'::JSONB),
    'locations', COALESCE((SELECT jsonb_agg(to_jsonb(x) ORDER BY x."id") FROM (
      SELECT "id","name","address","googleLocationId","googleAccountId","lastReviewSyncAt"
      FROM public."Location" WHERE "businessId" = p_business_id
    ) x), '[]'::JSONB),
    'reviews', COALESCE((SELECT jsonb_agg(to_jsonb(x) ORDER BY x."id") FROM (
      SELECT "id","locationId","authorName","rating","text","sentiment","replyStatus","source","createdAt","publishedAt"
      FROM public."Review" WHERE "businessId" = p_business_id
    ) x), '[]'::JSONB),
    'menus', COALESCE((SELECT jsonb_agg(to_jsonb(x) ORDER BY x."id") FROM (
      SELECT "id","name","isPublished","createdAt","updatedAt" FROM public."Menu" WHERE "businessId" = p_business_id
    ) x), '[]'::JSONB),
    'menuItems', COALESCE((SELECT jsonb_agg(to_jsonb(x) ORDER BY x."id") FROM (
      SELECT item."id",item."menuId",item."name",item."description",item."price",item."available",item."category"
      FROM public."MenuItem" item JOIN public."Menu" parent ON parent."id" = item."menuId"
      WHERE parent."businessId" = p_business_id
    ) x), '[]'::JSONB),
    'qrCodes', COALESCE((SELECT jsonb_agg(to_jsonb(x) ORDER BY x."id") FROM (
      SELECT "id","name","slug","destination","scanCount","isActive" FROM public."SmartQr" WHERE "businessId" = p_business_id
    ) x), '[]'::JSONB),
    'qrScans', COALESCE((SELECT jsonb_agg(to_jsonb(x) ORDER BY x."id") FROM (
      SELECT scan."id",scan."qrId",scan."scannedAt",scan."source",scan."userAgent",scan."referrer"
      FROM public."QrScan" scan JOIN public."SmartQr" parent ON parent."id" = scan."qrId"
      WHERE parent."businessId" = p_business_id
    ) x), '[]'::JSONB),
    'customers', COALESCE((SELECT jsonb_agg(to_jsonb(x) ORDER BY x."id") FROM (
      SELECT "id","name","phone","email","notes","lastInteractionAt","createdAt"
      FROM public."Customer" WHERE "businessId" = p_business_id
    ) x), '[]'::JSONB),
    'customerInteractions', COALESCE((SELECT jsonb_agg(to_jsonb(x) ORDER BY x."id") FROM (
      SELECT activity."id",activity."customerId",activity."type",activity."channel",activity."createdAt"
      FROM public."CustomerInteraction" activity JOIN public."Customer" parent ON parent."id" = activity."customerId"
      WHERE parent."businessId" = p_business_id
    ) x), '[]'::JSONB),
    'consents', COALESCE((SELECT jsonb_agg(to_jsonb(x) ORDER BY x."id") FROM (
      SELECT consent."id",consent."customerId",consent."type",consent."granted",consent."grantedAt",consent."revokedAt"
      FROM public."Consent" consent JOIN public."Customer" parent ON parent."id" = consent."customerId"
      WHERE parent."businessId" = p_business_id
    ) x), '[]'::JSONB),
    'campaigns', COALESCE((SELECT jsonb_agg(to_jsonb(x) ORDER BY x."id") FROM (
      SELECT "id","name","message","status","scheduledAt","sentCount","deliveredCount","failedCount"
      FROM public."Campaign" WHERE "businessId" = p_business_id
    ) x), '[]'::JSONB),
    'whatsappConnection', (
      SELECT jsonb_build_object('id',"id",'businessId',"businessId",'phoneNumberId',"phoneNumberId",
        'wabaId',"wabaId",'displayPhone',"displayPhone",'tokenExpiresAt',"tokenExpiresAt",
        'connectedAt',"connectedAt",'status',"status")
      FROM public."WhatsAppConnection" WHERE "businessId" = p_business_id
    ),
    'campaignMessages', COALESCE((SELECT jsonb_agg(to_jsonb(x) ORDER BY x."id") FROM (
      SELECT message."id",message."campaignId",message."customerId",message."toPhone",message."status",
        message."sentAt",message."deliveredAt",message."readAt",message."createdAt"
      FROM public."CampaignMessage" message JOIN public."Campaign" parent ON parent."id" = message."campaignId"
      WHERE parent."businessId" = p_business_id
    ) x), '[]'::JSONB),
    'planRequests', COALESCE((SELECT jsonb_agg(to_jsonb(x) ORDER BY x."id") FROM (
      SELECT "id","planCode","planName","price","billingInterval","status","paymentStatus","createdAt","approvedAt","rejectedAt"
      FROM public."PlanRequest" WHERE "businessId" = p_business_id
    ) x), '[]'::JSONB),
    'subscription', (
      SELECT jsonb_build_object('id',"id",'plan',"plan",'status',"status",'monthlyPrice',"monthlyPrice",
        'billingInterval',"billingInterval",'provider',"provider",'currentPeriodEnd',"currentPeriodEnd",
        'trialStartedAt',"trialStartedAt",'trialEndsAt',"trialEndsAt")
      FROM public."Subscription" WHERE "businessId" = p_business_id
    ),
    'notifications', COALESCE((SELECT jsonb_agg(to_jsonb(x) ORDER BY x."id") FROM (
      SELECT "id","userId","type","title","message","readAt","createdAt"
      FROM public."Notification" WHERE "businessId" = p_business_id
    ) x), '[]'::JSONB),
    'reviewSyncLogs', COALESCE((SELECT jsonb_agg(to_jsonb(x) ORDER BY x."id") FROM (
      SELECT "id","locationId","status","provider","imported","updated","error","createdAt"
      FROM public."ReviewSyncLog" WHERE "businessId" = p_business_id
    ) x), '[]'::JSONB),
    'orders', COALESCE((SELECT jsonb_agg(to_jsonb(x) ORDER BY x."id") FROM (
      SELECT "id","orderNumber","customerId","customerName","customerPhone","fulfilmentType","status",
        "paymentStatus","paymentMethod","total","createdAt","updatedAt"
      FROM public."Order" WHERE "businessId" = p_business_id
    ) x), '[]'::JSONB),
    'orderItems', COALESCE((SELECT jsonb_agg(to_jsonb(x) ORDER BY x."id") FROM (
      SELECT item."id",item."orderId",item."menuItemId",item."itemName",item."quantity",item."unitPrice",item."lineTotal"
      FROM public."OrderItem" item JOIN public."Order" parent ON parent."id" = item."orderId"
      WHERE parent."businessId" = p_business_id
    ) x), '[]'::JSONB),
    'googleConnections', COALESCE((SELECT jsonb_agg(to_jsonb(x) ORDER BY x."id") FROM (
      SELECT "id","userId","businessId","googleAccountId","expiresAt","scope","createdAt","updatedAt"
      FROM public."GoogleConnection" WHERE "businessId" = p_business_id
    ) x), '[]'::JSONB)
  )
  INTO export_data;

  PERFORM set_config('app.admin_business_id', '', TRUE);
  IF export_data->'business' IS NULL OR export_data->'business' = 'null'::JSONB THEN
    RETURN NULL;
  END IF;
  RETURN export_data;
EXCEPTION WHEN OTHERS THEN
  PERFORM set_config('app.admin_business_id', '', TRUE);
  RAISE;
END;
$function$;
ALTER FUNCTION private.get_admin_business_export(TEXT) OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.get_admin_business_export(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.get_admin_business_export(TEXT) TO repute_app_runtime;
