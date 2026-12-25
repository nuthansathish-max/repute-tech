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
         jsonb_typeof(v_payload->'customer_phone_hash') IS DISTINCT FROM 'string'
         OR v_payload->>'customer_phone_hash' !~ '^[a-fA-F0-9]{64}$'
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
    AND qr_id = private.current_public_qr_id()
    AND business_id = private.current_public_business_id()
    AND EXISTS (
      SELECT 1
        FROM public.rls_test_public_qr q
       WHERE q.id = qr_id
         AND q.business_id = business_id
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
    AND id = private.current_public_menu_id()
    AND business_id = private.current_public_business_id()
    AND EXISTS (
      SELECT 1 FROM public.rls_test_public_qr q
       WHERE q.id = private.current_public_qr_id()
         AND q.business_id = business_id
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
  phone_hash TEXT NOT NULL
);
ALTER TABLE public.rls_test_public_customer ENABLE ROW LEVEL SECURITY;
CREATE POLICY rls_test_public_customer_select
  ON public.rls_test_public_customer
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_public_scope() = 'public_order'
    AND business_id = private.current_public_business_id()
    AND phone_hash = private.current_public_customer_phone_hash()
  );
GRANT SELECT ON public.rls_test_public_customer TO repute_app_runtime;

-- AdminAccess and AdminInvitation use their production table/column names.
CREATE TABLE IF NOT EXISTS public."AdminAccess" (
  "id" TEXT PRIMARY KEY,
  "userId" TEXT NOT NULL UNIQUE REFERENCES public."User"("id") ON DELETE CASCADE,
  "role" TEXT NOT NULL CHECK ("role" IN ('ADMIN', 'SUPER_ADMIN')),
  "isActive" BOOLEAN NOT NULL DEFAULT TRUE,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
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

ALTER FUNCTION private.current_admin_role() OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.current_admin_role() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.current_admin_role() TO repute_app_runtime;
GRANT EXECUTE ON FUNCTION private.current_request_user_id() TO rls_context_owner;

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

CREATE OR REPLACE FUNCTION private.accept_admin_invitation(p_token_hash TEXT, p_user_id TEXT)
RETURNS TABLE ("id" TEXT, "invitedByUserId" TEXT)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
BEGIN
  PERFORM set_config('app.admin_invitation_token_hash', p_token_hash, TRUE);
  RETURN QUERY
    UPDATE public."AdminInvitation" i
       SET "status" = 'ACCEPTED',
           "acceptedUserId" = p_user_id,
           "acceptedAt" = CURRENT_TIMESTAMP,
           "updatedAt" = CURRENT_TIMESTAMP
     WHERE i."tokenHash" = p_token_hash
       AND i."status" = 'PENDING'
       AND i."expiresAt" > CURRENT_TIMESTAMP
       AND p_user_id IS NOT NULL
       AND length(p_user_id) > 0
       AND p_user_id = private.current_request_user_id()
    RETURNING i."id", i."invitedByUserId";
END;
$function$;

ALTER FUNCTION private.lookup_admin_invitation(TEXT) OWNER TO rls_context_owner;
ALTER FUNCTION private.accept_admin_invitation(TEXT, TEXT) OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.lookup_admin_invitation(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION private.accept_admin_invitation(TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.lookup_admin_invitation(TEXT) TO repute_app_runtime;
GRANT EXECUTE ON FUNCTION private.accept_admin_invitation(TEXT, TEXT) TO repute_app_runtime;

       ) THEN
      RETURN NULL;
    END IF;
  ELSE
    RETURN NULL;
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
REVOKE ALL ON FUNCTION private.current_public_menu_id() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.current_public_scope() TO repute_app_runtime;
GRANT EXECUTE ON FUNCTION private.current_public_qr_id() TO repute_app_runtime;
GRANT EXECUTE ON FUNCTION private.current_public_business_id() TO repute_app_runtime;
GRANT EXECUTE ON FUNCTION private.current_public_menu_id() TO repute_app_runtime;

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
    AND qr_id = private.current_public_qr_id()
    AND business_id = private.current_public_business_id()
    AND EXISTS (
      SELECT 1
        FROM public.rls_test_public_qr q
       WHERE q.id = qr_id
         AND q.business_id = business_id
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
    AND id = private.current_public_menu_id()
    AND business_id = private.current_public_business_id()
    AND EXISTS (
      SELECT 1 FROM public.rls_test_public_qr q
       WHERE q.id = private.current_public_qr_id()
         AND q.business_id = business_id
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

-- AdminAccess and AdminInvitation use their production table/column names.
CREATE TABLE IF NOT EXISTS public."AdminAccess" (
  "id" TEXT PRIMARY KEY,
  "userId" TEXT NOT NULL UNIQUE REFERENCES public."User"("id") ON DELETE CASCADE,
  "role" TEXT NOT NULL CHECK ("role" IN ('ADMIN', 'SUPER_ADMIN')),
  "isActive" BOOLEAN NOT NULL DEFAULT TRUE,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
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

ALTER FUNCTION private.current_admin_role() OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.current_admin_role() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.current_admin_role() TO repute_app_runtime;
GRANT EXECUTE ON FUNCTION private.current_request_user_id() TO rls_context_owner;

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

CREATE OR REPLACE FUNCTION private.accept_admin_invitation(p_token_hash TEXT, p_user_id TEXT)
RETURNS TABLE ("id" TEXT, "invitedByUserId" TEXT)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
BEGIN
  PERFORM set_config('app.admin_invitation_token_hash', p_token_hash, TRUE);
  RETURN QUERY
    UPDATE public."AdminInvitation" i
       SET "status" = 'ACCEPTED',
           "acceptedUserId" = p_user_id,
           "acceptedAt" = CURRENT_TIMESTAMP,
           "updatedAt" = CURRENT_TIMESTAMP
     WHERE i."tokenHash" = p_token_hash
       AND i."status" = 'PENDING'
       AND i."expiresAt" > CURRENT_TIMESTAMP
       AND p_user_id IS NOT NULL
       AND length(p_user_id) > 0
       AND p_user_id = private.current_request_user_id()
    RETURNING i."id", i."invitedByUserId";
END;
$function$;

ALTER FUNCTION private.lookup_admin_invitation(TEXT) OWNER TO rls_context_owner;
ALTER FUNCTION private.accept_admin_invitation(TEXT, TEXT) OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.lookup_admin_invitation(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION private.accept_admin_invitation(TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.lookup_admin_invitation(TEXT) TO repute_app_runtime;
GRANT EXECUTE ON FUNCTION private.accept_admin_invitation(TEXT, TEXT) TO repute_app_runtime;

       ) THEN
      RETURN NULL;
    END IF;
  ELSE
    RETURN NULL;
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
    AND qr_id = private.current_public_qr_id()
    AND business_id = private.current_public_business_id()
    AND EXISTS (
      SELECT 1
        FROM public.rls_test_public_qr q
       WHERE q.id = qr_id
         AND q.business_id = business_id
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
    AND id = private.current_public_menu_id()
    AND business_id = private.current_public_business_id()
    AND EXISTS (
      SELECT 1 FROM public.rls_test_public_qr q
       WHERE q.id = private.current_public_qr_id()
         AND q.business_id = business_id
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
  phone_hash TEXT NOT NULL
);
ALTER TABLE public.rls_test_public_customer ENABLE ROW LEVEL SECURITY;
CREATE POLICY rls_test_public_customer_select
  ON public.rls_test_public_customer
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_public_scope() = 'public_order'
    AND business_id = private.current_public_business_id()
    AND phone_hash = private.current_public_customer_phone_hash()
  );
GRANT SELECT ON public.rls_test_public_customer TO repute_app_runtime;

-- AdminAccess and AdminInvitation use their production table/column names.
CREATE TABLE IF NOT EXISTS public."AdminAccess" (
  "id" TEXT PRIMARY KEY,
  "userId" TEXT NOT NULL UNIQUE REFERENCES public."User"("id") ON DELETE CASCADE,
  "role" TEXT NOT NULL CHECK ("role" IN ('ADMIN', 'SUPER_ADMIN')),
  "isActive" BOOLEAN NOT NULL DEFAULT TRUE,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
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

ALTER FUNCTION private.current_admin_role() OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.current_admin_role() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.current_admin_role() TO repute_app_runtime;
GRANT EXECUTE ON FUNCTION private.current_request_user_id() TO rls_context_owner;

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

CREATE OR REPLACE FUNCTION private.accept_admin_invitation(p_token_hash TEXT, p_user_id TEXT)
RETURNS TABLE ("id" TEXT, "invitedByUserId" TEXT)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
BEGIN
  PERFORM set_config('app.admin_invitation_token_hash', p_token_hash, TRUE);
  RETURN QUERY
    UPDATE public."AdminInvitation" i
       SET "status" = 'ACCEPTED',
           "acceptedUserId" = p_user_id,
           "acceptedAt" = CURRENT_TIMESTAMP,
           "updatedAt" = CURRENT_TIMESTAMP
     WHERE i."tokenHash" = p_token_hash
       AND i."status" = 'PENDING'
       AND i."expiresAt" > CURRENT_TIMESTAMP
       AND p_user_id IS NOT NULL
       AND length(p_user_id) > 0
       AND p_user_id = private.current_request_user_id()
    RETURNING i."id", i."invitedByUserId";
END;
$function$;

ALTER FUNCTION private.lookup_admin_invitation(TEXT) OWNER TO rls_context_owner;
ALTER FUNCTION private.accept_admin_invitation(TEXT, TEXT) OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.lookup_admin_invitation(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION private.accept_admin_invitation(TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.lookup_admin_invitation(TEXT) TO repute_app_runtime;
GRANT EXECUTE ON FUNCTION private.accept_admin_invitation(TEXT, TEXT) TO repute_app_runtime;

       ) THEN
      RETURN NULL;
    END IF;
  ELSE
    RETURN NULL;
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
REVOKE ALL ON FUNCTION private.current_public_menu_id() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.current_public_scope() TO repute_app_runtime;
GRANT EXECUTE ON FUNCTION private.current_public_qr_id() TO repute_app_runtime;
GRANT EXECUTE ON FUNCTION private.current_public_business_id() TO repute_app_runtime;
GRANT EXECUTE ON FUNCTION private.current_public_menu_id() TO repute_app_runtime;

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
    AND qr_id = private.current_public_qr_id()
    AND business_id = private.current_public_business_id()
    AND EXISTS (
      SELECT 1
        FROM public.rls_test_public_qr q
       WHERE q.id = qr_id
         AND q.business_id = business_id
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
    AND id = private.current_public_menu_id()
    AND business_id = private.current_public_business_id()
    AND EXISTS (
      SELECT 1 FROM public.rls_test_public_qr q
       WHERE q.id = private.current_public_qr_id()
         AND q.business_id = business_id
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

-- AdminAccess and AdminInvitation use their production table/column names.
CREATE TABLE IF NOT EXISTS public."AdminAccess" (
  "id" TEXT PRIMARY KEY,
  "userId" TEXT NOT NULL UNIQUE REFERENCES public."User"("id") ON DELETE CASCADE,
  "role" TEXT NOT NULL CHECK ("role" IN ('ADMIN', 'SUPER_ADMIN')),
  "isActive" BOOLEAN NOT NULL DEFAULT TRUE,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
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

ALTER FUNCTION private.current_admin_role() OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.current_admin_role() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.current_admin_role() TO repute_app_runtime;
GRANT EXECUTE ON FUNCTION private.current_request_user_id() TO rls_context_owner;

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

CREATE OR REPLACE FUNCTION private.accept_admin_invitation(p_token_hash TEXT, p_user_id TEXT)
RETURNS TABLE ("id" TEXT, "invitedByUserId" TEXT)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
BEGIN
  PERFORM set_config('app.admin_invitation_token_hash', p_token_hash, TRUE);
  RETURN QUERY
    UPDATE public."AdminInvitation" i
       SET "status" = 'ACCEPTED',
           "acceptedUserId" = p_user_id,
           "acceptedAt" = CURRENT_TIMESTAMP,
           "updatedAt" = CURRENT_TIMESTAMP
     WHERE i."tokenHash" = p_token_hash
       AND i."status" = 'PENDING'
       AND i."expiresAt" > CURRENT_TIMESTAMP
       AND p_user_id IS NOT NULL
       AND length(p_user_id) > 0
       AND p_user_id = private.current_request_user_id()
    RETURNING i."id", i."invitedByUserId";
END;
$function$;

ALTER FUNCTION private.lookup_admin_invitation(TEXT) OWNER TO rls_context_owner;
ALTER FUNCTION private.accept_admin_invitation(TEXT, TEXT) OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.lookup_admin_invitation(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION private.accept_admin_invitation(TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.lookup_admin_invitation(TEXT) TO repute_app_runtime;
GRANT EXECUTE ON FUNCTION private.accept_admin_invitation(TEXT, TEXT) TO repute_app_runtime;

       ) THEN
       RETURN NULL;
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
    AND qr_id = private.current_public_qr_id()
    AND business_id = private.current_public_business_id()
    AND EXISTS (
      SELECT 1
        FROM public.rls_test_public_qr q
       WHERE q.id = qr_id
         AND q.business_id = business_id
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
    AND id = private.current_public_menu_id()
    AND business_id = private.current_public_business_id()
    AND EXISTS (
      SELECT 1 FROM public.rls_test_public_qr q
       WHERE q.id = private.current_public_qr_id()
         AND q.business_id = business_id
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
  phone_hash TEXT NOT NULL
);
ALTER TABLE public.rls_test_public_customer ENABLE ROW LEVEL SECURITY;
CREATE POLICY rls_test_public_customer_select
  ON public.rls_test_public_customer
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_public_scope() = 'public_order'
    AND business_id = private.current_public_business_id()
    AND phone_hash = private.current_public_customer_phone_hash()
  );
GRANT SELECT ON public.rls_test_public_customer TO repute_app_runtime;

-- AdminAccess and AdminInvitation use their production table/column names.
CREATE TABLE IF NOT EXISTS public."AdminAccess" (
  "id" TEXT PRIMARY KEY,
  "userId" TEXT NOT NULL UNIQUE REFERENCES public."User"("id") ON DELETE CASCADE,
  "role" TEXT NOT NULL CHECK ("role" IN ('ADMIN', 'SUPER_ADMIN')),
  "isActive" BOOLEAN NOT NULL DEFAULT TRUE,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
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

ALTER FUNCTION private.current_admin_role() OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.current_admin_role() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.current_admin_role() TO repute_app_runtime;
GRANT EXECUTE ON FUNCTION private.current_request_user_id() TO rls_context_owner;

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

CREATE OR REPLACE FUNCTION private.accept_admin_invitation(p_token_hash TEXT, p_user_id TEXT)
RETURNS TABLE ("id" TEXT, "invitedByUserId" TEXT)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
BEGIN
  PERFORM set_config('app.admin_invitation_token_hash', p_token_hash, TRUE);
  RETURN QUERY
    UPDATE public."AdminInvitation" i
       SET "status" = 'ACCEPTED',
           "acceptedUserId" = p_user_id,
           "acceptedAt" = CURRENT_TIMESTAMP,
           "updatedAt" = CURRENT_TIMESTAMP
     WHERE i."tokenHash" = p_token_hash
       AND i."status" = 'PENDING'
       AND i."expiresAt" > CURRENT_TIMESTAMP
       AND p_user_id IS NOT NULL
       AND length(p_user_id) > 0
       AND p_user_id = private.current_request_user_id()
    RETURNING i."id", i."invitedByUserId";
END;
$function$;

ALTER FUNCTION private.lookup_admin_invitation(TEXT) OWNER TO rls_context_owner;
ALTER FUNCTION private.accept_admin_invitation(TEXT, TEXT) OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.lookup_admin_invitation(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION private.accept_admin_invitation(TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.lookup_admin_invitation(TEXT) TO repute_app_runtime;
GRANT EXECUTE ON FUNCTION private.accept_admin_invitation(TEXT, TEXT) TO repute_app_runtime;

       ) THEN
      RETURN NULL;
    END IF;
  ELSE
    RETURN NULL;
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
REVOKE ALL ON FUNCTION private.current_public_menu_id() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.current_public_scope() TO repute_app_runtime;
GRANT EXECUTE ON FUNCTION private.current_public_qr_id() TO repute_app_runtime;
GRANT EXECUTE ON FUNCTION private.current_public_business_id() TO repute_app_runtime;
GRANT EXECUTE ON FUNCTION private.current_public_menu_id() TO repute_app_runtime;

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
    AND qr_id = private.current_public_qr_id()
    AND business_id = private.current_public_business_id()
    AND EXISTS (
      SELECT 1
        FROM public.rls_test_public_qr q
       WHERE q.id = qr_id
         AND q.business_id = business_id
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
    AND id = private.current_public_menu_id()
    AND business_id = private.current_public_business_id()
    AND EXISTS (
      SELECT 1 FROM public.rls_test_public_qr q
       WHERE q.id = private.current_public_qr_id()
         AND q.business_id = business_id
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

-- AdminAccess and AdminInvitation use their production table/column names.
CREATE TABLE IF NOT EXISTS public."AdminAccess" (
  "id" TEXT PRIMARY KEY,
  "userId" TEXT NOT NULL UNIQUE REFERENCES public."User"("id") ON DELETE CASCADE,
  "role" TEXT NOT NULL CHECK ("role" IN ('ADMIN', 'SUPER_ADMIN')),
  "isActive" BOOLEAN NOT NULL DEFAULT TRUE,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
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

ALTER FUNCTION private.current_admin_role() OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.current_admin_role() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.current_admin_role() TO repute_app_runtime;
GRANT EXECUTE ON FUNCTION private.current_request_user_id() TO rls_context_owner;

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

CREATE OR REPLACE FUNCTION private.accept_admin_invitation(p_token_hash TEXT, p_user_id TEXT)
RETURNS TABLE ("id" TEXT, "invitedByUserId" TEXT)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
BEGIN
  PERFORM set_config('app.admin_invitation_token_hash', p_token_hash, TRUE);
  RETURN QUERY
    UPDATE public."AdminInvitation" i
       SET "status" = 'ACCEPTED',
           "acceptedUserId" = p_user_id,
           "acceptedAt" = CURRENT_TIMESTAMP,
           "updatedAt" = CURRENT_TIMESTAMP
     WHERE i."tokenHash" = p_token_hash
       AND i."status" = 'PENDING'
       AND i."expiresAt" > CURRENT_TIMESTAMP
       AND p_user_id IS NOT NULL
       AND length(p_user_id) > 0
       AND p_user_id = private.current_request_user_id()
    RETURNING i."id", i."invitedByUserId";
END;
$function$;

ALTER FUNCTION private.lookup_admin_invitation(TEXT) OWNER TO rls_context_owner;
ALTER FUNCTION private.accept_admin_invitation(TEXT, TEXT) OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.lookup_admin_invitation(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION private.accept_admin_invitation(TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.lookup_admin_invitation(TEXT) TO repute_app_runtime;
GRANT EXECUTE ON FUNCTION private.accept_admin_invitation(TEXT, TEXT) TO repute_app_runtime;

       ) THEN
      RETURN NULL;
    END IF;
  ELSE
    RETURN NULL;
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
    AND qr_id = private.current_public_qr_id()
    AND business_id = private.current_public_business_id()
    AND EXISTS (
      SELECT 1
        FROM public.rls_test_public_qr q
       WHERE q.id = qr_id
         AND q.business_id = business_id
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
    AND id = private.current_public_menu_id()
    AND business_id = private.current_public_business_id()
    AND EXISTS (
      SELECT 1 FROM public.rls_test_public_qr q
       WHERE q.id = private.current_public_qr_id()
         AND q.business_id = business_id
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
  phone_hash TEXT NOT NULL
);
ALTER TABLE public.rls_test_public_customer ENABLE ROW LEVEL SECURITY;
CREATE POLICY rls_test_public_customer_select
  ON public.rls_test_public_customer
  FOR SELECT TO repute_app_runtime
  USING (
    private.current_public_scope() = 'public_order'
    AND business_id = private.current_public_business_id()
    AND phone_hash = private.current_public_customer_phone_hash()
  );
GRANT SELECT ON public.rls_test_public_customer TO repute_app_runtime;

-- AdminAccess and AdminInvitation use their production table/column names.
CREATE TABLE IF NOT EXISTS public."AdminAccess" (
  "id" TEXT PRIMARY KEY,
  "userId" TEXT NOT NULL UNIQUE REFERENCES public."User"("id") ON DELETE CASCADE,
  "role" TEXT NOT NULL CHECK ("role" IN ('ADMIN', 'SUPER_ADMIN')),
  "isActive" BOOLEAN NOT NULL DEFAULT TRUE,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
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

ALTER FUNCTION private.current_admin_role() OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.current_admin_role() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.current_admin_role() TO repute_app_runtime;
GRANT EXECUTE ON FUNCTION private.current_request_user_id() TO rls_context_owner;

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

CREATE OR REPLACE FUNCTION private.accept_admin_invitation(p_token_hash TEXT, p_user_id TEXT)
RETURNS TABLE ("id" TEXT, "invitedByUserId" TEXT)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
BEGIN
  PERFORM set_config('app.admin_invitation_token_hash', p_token_hash, TRUE);
  RETURN QUERY
    UPDATE public."AdminInvitation" i
       SET "status" = 'ACCEPTED',
           "acceptedUserId" = p_user_id,
           "acceptedAt" = CURRENT_TIMESTAMP,
           "updatedAt" = CURRENT_TIMESTAMP
     WHERE i."tokenHash" = p_token_hash
       AND i."status" = 'PENDING'
       AND i."expiresAt" > CURRENT_TIMESTAMP
       AND p_user_id IS NOT NULL
       AND length(p_user_id) > 0
       AND p_user_id = private.current_request_user_id()
    RETURNING i."id", i."invitedByUserId";
END;
$function$;

ALTER FUNCTION private.lookup_admin_invitation(TEXT) OWNER TO rls_context_owner;
ALTER FUNCTION private.accept_admin_invitation(TEXT, TEXT) OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.lookup_admin_invitation(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION private.accept_admin_invitation(TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.lookup_admin_invitation(TEXT) TO repute_app_runtime;
GRANT EXECUTE ON FUNCTION private.accept_admin_invitation(TEXT, TEXT) TO repute_app_runtime;

       ) THEN
      RETURN NULL;
    END IF;
  ELSE
    RETURN NULL;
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
REVOKE ALL ON FUNCTION private.current_public_menu_id() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.current_public_scope() TO repute_app_runtime;
GRANT EXECUTE ON FUNCTION private.current_public_qr_id() TO repute_app_runtime;
GRANT EXECUTE ON FUNCTION private.current_public_business_id() TO repute_app_runtime;
GRANT EXECUTE ON FUNCTION private.current_public_menu_id() TO repute_app_runtime;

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
    AND qr_id = private.current_public_qr_id()
    AND business_id = private.current_public_business_id()
    AND EXISTS (
      SELECT 1
        FROM public.rls_test_public_qr q
       WHERE q.id = qr_id
         AND q.business_id = business_id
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
    AND id = private.current_public_menu_id()
    AND business_id = private.current_public_business_id()
    AND EXISTS (
      SELECT 1 FROM public.rls_test_public_qr q
       WHERE q.id = private.current_public_qr_id()
         AND q.business_id = business_id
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

-- AdminAccess and AdminInvitation use their production table/column names.
CREATE TABLE IF NOT EXISTS public."AdminAccess" (
  "id" TEXT PRIMARY KEY,
  "userId" TEXT NOT NULL UNIQUE REFERENCES public."User"("id") ON DELETE CASCADE,
  "role" TEXT NOT NULL CHECK ("role" IN ('ADMIN', 'SUPER_ADMIN')),
  "isActive" BOOLEAN NOT NULL DEFAULT TRUE,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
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

ALTER FUNCTION private.current_admin_role() OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.current_admin_role() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.current_admin_role() TO repute_app_runtime;
GRANT EXECUTE ON FUNCTION private.current_request_user_id() TO rls_context_owner;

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

CREATE OR REPLACE FUNCTION private.accept_admin_invitation(p_token_hash TEXT, p_user_id TEXT)
RETURNS TABLE ("id" TEXT, "invitedByUserId" TEXT)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
BEGIN
  PERFORM set_config('app.admin_invitation_token_hash', p_token_hash, TRUE);
  RETURN QUERY
    UPDATE public."AdminInvitation" i
       SET "status" = 'ACCEPTED',
           "acceptedUserId" = p_user_id,
           "acceptedAt" = CURRENT_TIMESTAMP,
           "updatedAt" = CURRENT_TIMESTAMP
     WHERE i."tokenHash" = p_token_hash
       AND i."status" = 'PENDING'
       AND i."expiresAt" > CURRENT_TIMESTAMP
       AND p_user_id IS NOT NULL
       AND length(p_user_id) > 0
       AND p_user_id = private.current_request_user_id()
    RETURNING i."id", i."invitedByUserId";
END;
$function$;

ALTER FUNCTION private.lookup_admin_invitation(TEXT) OWNER TO rls_context_owner;
ALTER FUNCTION private.accept_admin_invitation(TEXT, TEXT) OWNER TO rls_context_owner;
REVOKE ALL ON FUNCTION private.lookup_admin_invitation(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION private.accept_admin_invitation(TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.lookup_admin_invitation(TEXT) TO repute_app_runtime;
GRANT EXECUTE ON FUNCTION private.accept_admin_invitation(TEXT, TEXT) TO repute_app_runtime;
