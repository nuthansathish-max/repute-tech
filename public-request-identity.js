import { createHmac, randomUUID } from 'node:crypto';
import { signPublicAssertion } from './db-request-context.js';

const MAX_ID_LENGTH = 200;
const MAX_PUBLISHED_MENUS = 32;
const MAX_SELECTED_ITEMS = 100;

function requiredId(value, label) {
  const id = String(value ?? '').trim();
  if (!id || id.length > MAX_ID_LENGTH) {
    throw new Error(`Public identity resolver returned an invalid ${label}.`);
  }
  return id;
}

function normalizeResolvedQr(result) {
  if (!result || result.isActive !== true) return null;
  const qrId = requiredId(result.qrId, 'QR ID');
  const businessId = requiredId(result.businessId, 'business ID');
  if (!Array.isArray(result.menus) || result.menus.length > MAX_PUBLISHED_MENUS) {
    throw new Error('Public identity resolver returned an invalid published-menu list.');
  }

  const seenMenus = new Set();
  const seenItems = new Set();
  const menus = result.menus.map(menu => {
    const id = requiredId(menu?.id, 'menu ID');
    if (seenMenus.has(id) || !Array.isArray(menu?.itemIds)) {
      throw new Error('Public identity resolver returned duplicate or invalid menu bindings.');
    }
    seenMenus.add(id);
    const itemIds = menu.itemIds.map(value => requiredId(value, 'menu-item ID'));
    for (const itemId of itemIds) {
      if (seenItems.has(itemId)) {
        throw new Error('Public identity resolver returned a menu item in more than one menu.');
      }
      seenItems.add(itemId);
    }
    return { id, itemIds };
  });

  return { qrId, businessId, menus };
}

function normalizePhone(phone) {
  const raw = String(phone ?? '').trim();
  if (raw.length < 3 || raw.length > 40) {
    throw new Error('A valid customer phone number is required for public checkout.');
  }
  const normalized = raw.replace(/[\s()-]/g, '');
  if (!/^\+?[0-9]{7,18}$/.test(normalized)) {
    throw new Error('A valid customer phone number is required for public checkout.');
  }
  return normalized;
}

/**
 * Issues short-lived public DB assertions only after a trusted server-side
 * resolver has bound the slug to an active QR and its published menu/item IDs.
 * The resolver must be a narrow bootstrap capability, not a general Prisma
 * client or a caller-supplied ID lookup.
 */
export function createPublicRequestIdentity({
  resolvePublicQr,
  assertionSecret = process.env.RLS_PUBLIC_HMAC_KEY,
  phoneHashSecret = process.env.RLS_PUBLIC_PHONE_HMAC_KEY,
  phoneHashVersion = process.env.RLS_PUBLIC_PHONE_HMAC_KEY_VERSION || 'v1',
  keyId = process.env.RLS_PUBLIC_IDENTITY_KEY_ID || 'public-primary',
  now = () => Math.floor(Date.now() / 1000)
}) {
  if (typeof resolvePublicQr !== 'function') {
    throw new Error('A trusted public QR resolver is required.');
  }
  if (typeof phoneHashSecret !== 'string' || Buffer.byteLength(phoneHashSecret, 'utf8') < 32) {
    throw new Error('RLS_PUBLIC_PHONE_HMAC_KEY must contain at least 32 bytes.');
  }
  if (!/^[a-z0-9][a-z0-9._-]{0,31}$/i.test(String(phoneHashVersion || ''))) {
    throw new Error('RLS_PUBLIC_PHONE_HMAC_KEY_VERSION must be a valid version identifier.');
  }

  async function resolve(slug) {
    const value = String(slug ?? '').trim();
    if (!value || value.length > 200) return null;
    const raw = await resolvePublicQr(value);
    return normalizeResolvedQr(raw);
  }

  function sign(claims) {
    return signPublicAssertion({
      ...claims,
      secret: assertionSecret,
      keyId,
      issuedAt: now(),
      ttlSeconds: 30
    });
  }

  return Object.freeze({
    async issueQrScan(slug) {
      const qr = await resolve(slug);
      if (!qr) return null;
      return Object.freeze({
        assertion: sign({ scope: 'qr_scan', qrId: qr.qrId, businessId: qr.businessId }),
        qrId: qr.qrId,
        businessId: qr.businessId
      });
    },

    async issueMenu(slug, requestedMenuId) {
      const qr = await resolve(slug);
      if (!qr) return null;
      const menuId = requiredId(requestedMenuId, 'requested menu ID');
      if (!qr.menus.some(menu => menu.id === menuId)) return null;
      return Object.freeze({
        assertion: sign({ scope: 'public_menu', qrId: qr.qrId, businessId: qr.businessId, menuId }),
        qrId: qr.qrId,
        businessId: qr.businessId,
        menuId
      });
    },

    async issueOrder(slug, selectedMenuItemIds, customerPhone) {
      const qr = await resolve(slug);
      if (!qr) return null;
      if (!Array.isArray(selectedMenuItemIds) || selectedMenuItemIds.length === 0 || selectedMenuItemIds.length > MAX_SELECTED_ITEMS) {
        throw new Error('Public checkout requires one to 100 selected menu items.');
      }
      const selected = [...new Set(selectedMenuItemIds.map(value => requiredId(value, 'selected menu-item ID')))];
      if (selected.length !== selectedMenuItemIds.length) {
        throw new Error('Public checkout contains duplicate menu-item IDs.');
      }

      const itemToMenu = new Map();
      for (const menu of qr.menus) {
        for (const itemId of menu.itemIds) itemToMenu.set(itemId, menu.id);
      }
      const selectedMenuIds = selected.map(itemId => {
        const menuId = itemToMenu.get(itemId);
        if (!menuId) throw new Error('Public checkout contains an item outside the QR published-menu allowlist.');
        return menuId;
      });
      const phone = normalizePhone(customerPhone);
      const customerPhoneHash = createHmac('sha256', phoneHashSecret).update(phone, 'utf8').digest('hex');
      const orderId = randomUUID();
      const interactionId = randomUUID();
      const menuIds = qr.menus.map(menu => menu.id);

      return Object.freeze({
        assertion: sign({
          scope: 'public_order',
          qrId: qr.qrId,
          businessId: qr.businessId,
          menuId: selectedMenuIds[0],
          menuIds,
          customerPhoneHash,
          customerPhoneHashVersion: phoneHashVersion,
          orderId,
          interactionId
        }),
        qrId: qr.qrId,
        businessId: qr.businessId,
        menuId: selectedMenuIds[0],
        menuIds: Object.freeze(menuIds),
        customerPhoneHashVersion: phoneHashVersion,
        orderId,
        interactionId
      });
    }
  });
}
