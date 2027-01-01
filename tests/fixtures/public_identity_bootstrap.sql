-- Disposable PostgreSQL fixture for the narrow public QR bootstrap resolver.
-- This is CI-only test data. It is NOT a production/Supabase migration.
CREATE ROLE public_identity_owner
  NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;

CREATE TABLE public.rls_bootstrap_smart_qr (
  "id" TEXT PRIMARY KEY,
  "businessId" TEXT NOT NULL,
  "slug" TEXT NOT NULL UNIQUE,
  "isActive" BOOLEAN NOT NULL DEFAULT TRUE
);
CREATE TABLE public.rls_bootstrap_menu (
  "id" TEXT PRIMARY KEY,
  "businessId" TEXT NOT NULL,
  "isPublished" BOOLEAN NOT NULL DEFAULT FALSE
);
CREATE TABLE public.rls_bootstrap_menu_item (
  "id" TEXT PRIMARY KEY,
  "menuId" TEXT NOT NULL,
  "available" BOOLEAN NOT NULL DEFAULT TRUE
);

ALTER TABLE public.rls_bootstrap_smart_qr ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.rls_bootstrap_smart_qr FORCE ROW LEVEL SECURITY;
ALTER TABLE public.rls_bootstrap_menu ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.rls_bootstrap_menu FORCE ROW LEVEL SECURITY;
ALTER TABLE public.rls_bootstrap_menu_item ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.rls_bootstrap_menu_item FORCE ROW LEVEL SECURITY;

GRANT SELECT ("id", "businessId", "slug", "isActive") ON public.rls_bootstrap_smart_qr TO public_identity_owner;
GRANT SELECT ("id", "businessId", "isPublished") ON public.rls_bootstrap_menu TO public_identity_owner;
GRANT SELECT ("id", "menuId", "available") ON public.rls_bootstrap_menu_item TO public_identity_owner;

CREATE POLICY public_identity_owner_qr_read ON public.rls_bootstrap_smart_qr
  FOR SELECT TO public_identity_owner USING (current_user = 'public_identity_owner');
CREATE POLICY public_identity_owner_menu_read ON public.rls_bootstrap_menu
  FOR SELECT TO public_identity_owner USING (current_user = 'public_identity_owner');
CREATE POLICY public_identity_owner_item_read ON public.rls_bootstrap_menu_item
  FOR SELECT TO public_identity_owner USING (current_user = 'public_identity_owner');

CREATE OR REPLACE FUNCTION private.resolve_public_qr_identity(p_slug TEXT)
RETURNS TABLE(qr_id TEXT, business_id TEXT, menus JSONB)
LANGUAGE SQL
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, private, public
AS $function$
  SELECT
    qr."id" AS qr_id,
    qr."businessId" AS business_id,
    COALESCE(
      jsonb_agg(
        jsonb_build_object(
          'id', menu."id",
          'itemIds', COALESCE(items.item_ids, '[]'::jsonb)
        )
        ORDER BY menu."id"
      ) FILTER (WHERE menu."id" IS NOT NULL),
      '[]'::jsonb
    ) AS menus
  FROM public.rls_bootstrap_smart_qr AS qr
  LEFT JOIN public.rls_bootstrap_menu AS menu
    ON menu."businessId" = qr."businessId"
   AND menu."isPublished" = TRUE
  LEFT JOIN LATERAL (
    SELECT jsonb_agg(item."id" ORDER BY item."id") AS item_ids
      FROM public.rls_bootstrap_menu_item AS item
     WHERE item."menuId" = menu."id"
       AND item."available" = TRUE
  ) AS items ON TRUE
  WHERE qr."slug" = p_slug
    AND qr."isActive" = TRUE
  GROUP BY qr."id", qr."businessId"
$function$;

GRANT CREATE ON SCHEMA private TO public_identity_owner;
ALTER FUNCTION private.resolve_public_qr_identity(TEXT) OWNER TO public_identity_owner;
REVOKE CREATE ON SCHEMA private FROM public_identity_owner;
REVOKE ALL ON FUNCTION private.resolve_public_qr_identity(TEXT) FROM PUBLIC;
GRANT USAGE ON SCHEMA private TO repute_app_runtime;
GRANT EXECUTE ON FUNCTION private.resolve_public_qr_identity(TEXT) TO repute_app_runtime;

INSERT INTO public.rls_bootstrap_smart_qr ("id", "businessId", "slug", "isActive") VALUES
  ('qr-public-a', 'business-a', 'public-slug-a', TRUE),
  ('qr-public-inactive', 'business-a', 'inactive-slug', FALSE),
  ('qr-public-b', 'business-b', 'public-slug-b', TRUE);
INSERT INTO public.rls_bootstrap_menu ("id", "businessId", "isPublished") VALUES
  ('menu-a-published', 'business-a', TRUE),
  ('menu-a-unpublished', 'business-a', FALSE),
  ('menu-b-published', 'business-b', TRUE);
INSERT INTO public.rls_bootstrap_menu_item ("id", "menuId", "available") VALUES
  ('item-a-available', 'menu-a-published', TRUE),
  ('item-a-unavailable', 'menu-a-published', FALSE),
  ('item-a-unpublished-menu', 'menu-a-unpublished', TRUE),
  ('item-b-available', 'menu-b-published', TRUE);
