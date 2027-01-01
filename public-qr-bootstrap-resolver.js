/**
 * Narrow adapter for the database-owned public QR bootstrap function.
 * The supplied Prisma client must use the restricted application runtime role.
 */
export function createDatabasePublicQrResolver({ prisma }) {
  if (!prisma || typeof prisma.$queryRaw !== 'function') {
    throw new Error('A Prisma client with tagged $queryRaw support is required.');
  }

  return async function resolvePublicQr(slug) {
    const value = String(slug ?? '').trim();
    if (!value || value.length > 200) return null;

    const rows = await prisma.$queryRaw`
      SELECT qr_id, business_id, menus
        FROM private.resolve_public_qr_identity(${value})
    `;
    if (!Array.isArray(rows) || rows.length === 0) return null;
    if (rows.length !== 1) {
      throw new Error('Public QR resolver returned an unexpected number of rows.');
    }

    const row = rows[0];
    return {
      qrId: row.qr_id,
      businessId: row.business_id,
      isActive: true,
      menus: row.menus
    };
  };
}
