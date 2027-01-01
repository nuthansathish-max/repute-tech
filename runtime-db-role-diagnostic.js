export async function inspectRuntimeDatabaseRole(prisma) {
  if (!prisma || typeof prisma.$queryRaw !== 'function') {
    throw new Error('A Prisma client with tagged $queryRaw support is required.');
  }

  const rows = await prisma.$queryRaw`
    SELECT
      current_database() AS database_name,
      session_user AS session_user,
      current_user AS current_user,
      COALESCE(role.rolsuper, FALSE) AS is_superuser,
      COALESCE(role.rolbypassrls, FALSE) AS bypasses_rls,
      COALESCE((
        SELECT COUNT(*)::INTEGER
          FROM pg_class table_entry
          JOIN pg_namespace namespace ON namespace.oid = table_entry.relnamespace
         WHERE namespace.nspname = 'public'
           AND table_entry.relkind IN ('r', 'p')
           AND table_entry.relowner = role.oid
      ), 0) AS owned_public_table_count,
      EXISTS (
        SELECT 1 FROM pg_namespace WHERE nspname = 'private'
      ) AS private_schema_exists,
      to_regprocedure('private.resolve_public_qr_identity(text)') IS NOT NULL
        AS public_qr_resolver_exists,
      CASE
        WHEN to_regprocedure('private.resolve_public_qr_identity(text)') IS NULL THEN FALSE
        ELSE has_function_privilege(
          current_user,
          to_regprocedure('private.resolve_public_qr_identity(text)'),
          'EXECUTE'
        )
      END AS can_execute_public_qr_resolver
    FROM pg_roles role
   WHERE role.rolname = current_user
  `;

  if (!Array.isArray(rows) || rows.length !== 1) {
    throw new Error('Database role diagnostic returned an unexpected result.');
  }

  const row = rows[0];
  const currentUser = String(row.current_user || '');
  const superuser = row.is_superuser === true;
  const bypassRls = row.bypasses_rls === true;
  const ownedPublicTableCount = Number(row.owned_public_table_count || 0);
  const privateSchemaExists = row.private_schema_exists === true;
  const resolverExists = row.public_qr_resolver_exists === true;
  const canExecuteResolver = row.can_execute_public_qr_resolver === true;

  return Object.freeze({
    database: String(row.database_name || ''),
    sessionUser: String(row.session_user || ''),
    currentUser,
    isSuperuser: superuser,
    bypassesRls: bypassRls,
    ownedPublicTableCount,
    privateSchemaExists,
    publicQrResolverExists: resolverExists,
    canExecutePublicQrResolver: canExecuteResolver,
    isExpectedRuntimeRole: currentUser === 'repute_app_runtime',
    safeForRestrictedRls: currentUser === 'repute_app_runtime'
      && !superuser
      && !bypassRls
      && ownedPublicTableCount === 0
      && privateSchemaExists
      && resolverExists
      && canExecuteResolver
  });
}
