-- Test-only signed request identity helper. Never apply this fixture to Supabase.
CREATE SCHEMA IF NOT EXISTS extensions;
CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions;

CREATE ROLE repute_app_runtime
  NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;

CREATE SCHEMA IF NOT EXISTS private;
REVOKE ALL ON SCHEMA private FROM PUBLIC;

CREATE TABLE private.request_signing_keys (
  key_id TEXT PRIMARY KEY,
  secret TEXT NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT TRUE
);
REVOKE ALL ON TABLE private.request_signing_keys FROM PUBLIC, repute_app_runtime;

CREATE OR REPLACE FUNCTION private.current_request_user_id()
RETURNS TEXT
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
  v_user_id TEXT;
  v_session_id TEXT;
  v_issued_at BIGINT;
  v_expires_at BIGINT;
  v_now BIGINT;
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

  v_user_id := v_payload->>'sub';
  v_session_id := v_payload->>'sid';
  v_key_id := v_payload->>'kid';
  IF v_user_id IS NULL OR v_session_id IS NULL OR v_key_id IS NULL THEN
    RETURN NULL;
  END IF;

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

  IF v_expected_signature <> v_parts[2] THEN
    RETURN NULL;
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM public."Session" s
     WHERE s."id" = v_session_id
       AND s."userId" = v_user_id
       AND s."expiresAt" > statement_timestamp()
  ) THEN
    RETURN NULL;
  END IF;

  RETURN v_user_id;
EXCEPTION
  WHEN OTHERS THEN
    RETURN NULL;
END;
$function$;

REVOKE ALL ON FUNCTION private.current_request_user_id() FROM PUBLIC;
GRANT USAGE ON SCHEMA private TO repute_app_runtime;
GRANT EXECUTE ON FUNCTION private.current_request_user_id() TO repute_app_runtime;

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
