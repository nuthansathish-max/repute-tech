# Supabase backup and restore runbook

## Status

This is a preparation runbook only. No production backup, database export, Storage export, restore, or credential use has been performed. Run it only after the operator confirms the target project and backup window.

The application uses custom `User` and `Session` tables in the application database. A database dump does not include the bytes of objects stored in Supabase Storage; those objects need a separate export.

## Before taking a backup

1. Confirm the exact Supabase project and environment. Never use the production connection string while testing restore commands.
2. Confirm the backup operator has a least-privilege database credential that can read the required schemas and tables. Do not use a browser-exposed key or paste credentials into chat, tickets, Git, or command history.
3. Create a private backup directory outside the repository and restrict filesystem permissions.
4. Record the project reference, UTC start time, dump tool version, schema list, and intended retention location. Do not record the connection string.
5. Check available disk space and ensure the offsite destination is encrypted and access-controlled.

## Logical database export

Use a current PostgreSQL client compatible with the Supabase Postgres version. Export the application-managed schemas, normally `public` and `private` if the latter exists. Confirm the schema list first; do not blindly include or restore Supabase-managed internal schemas such as `auth`, `storage`, or extension-owned schemas into another managed project.

Example for the application schema:

```bash
umask 077
pg_dump --format=custom --no-owner --no-acl \
  --schema=public \
  --file="$BACKUP_DIR/reputetechs-public.dump" \
  "$SUPABASE_DB_URL"
```

If a reviewed application-owned `private` schema exists, export it as a separate archive or add it as an additional `--schema=private` selection after confirming it is application-managed.

After export:

- Confirm the command exited successfully and the archive is non-empty.
- Run `pg_restore --list "$BACKUP_DIR/reputetechs-public.dump"` and save the listing beside the archive.
- Compute a SHA-256 checksum and record it in the backup manifest.
- Encrypt the archive before moving it to offsite storage.
- Never commit dumps, manifests containing sensitive metadata, or encryption keys to Git.

## Supabase Storage object export

Database dumps contain Storage metadata but not the object bytes. Export each required bucket separately using an approved Storage API or S3-compatible client with a short-lived, least-privilege credential.

For each bucket, record:

- Bucket name and whether it is public or private.
- Object count and total bytes.
- Object path list and checksums where practical.
- Export timestamp and tool version.

Keep private bucket exports encrypted. Do not place signed URLs or service-role credentials in the manifest. Restore objects into a dedicated test bucket first and verify representative downloads and access rules.

## Restore drill (testing project only)

1. Confirm the destination is the designated testing Supabase project, not production. Prefer a fresh disposable database/project state.
2. Inspect the archive with `pg_restore --list` before restoring.
3. Restore only the application-owned schemas. Do not overwrite Supabase-managed schemas.
4. Apply any environment-specific migrations only after confirming the restore baseline and migration order.
5. Restore Storage objects into test buckets separately.
6. Verify critical tables and relationships: `User`, `Session`, `Business`, `BusinessMember`, `Subscription`, `Review`, `Order`, `OrderItem`, `Notification`, Admin access/permission tables, and any application-owned worker registry tables that exist.
7. Compare row counts and selected non-sensitive aggregates against the backup manifest. Do not expose user content or secrets in test logs.
8. Run the Admin security workflow and the application smoke tests against the restored test environment.
9. Verify login/session lookup, tenant membership, review sync, orders, billing, notifications, and the worker/RLS test paths that are applicable to the restored schema.
10. Record pass/fail, elapsed time, missing objects, and corrective actions. Do not point production traffic at the restored test database.

## Recovery and retention

- Keep at least one encrypted offsite copy separate from the primary Supabase project.
- Define retention, access owners, and deletion windows before the first production backup.
- Test that the encryption key can be recovered by an authorized second operator without exposing it in the repository.
- Treat a successful dump as unverified until a restore drill succeeds.
- Before any production schema or RLS migration, take a fresh backup and verify that the most recent restore drill is still valid.
- If recovery is required, pause writes or use an approved maintenance window, restore to a controlled target, validate data and app behavior, and obtain explicit operator approval before changing production traffic.

## Current blockers

- No production backup artifact exists in this workstream.
- No Storage object export has been verified.
- No restore drill has been completed.
- The Supabase Free plan does not provide automatic backups; an operator-owned logical export and offsite retention process is required.
