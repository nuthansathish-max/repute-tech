const RESEND_API_URL = 'https://api.resend.com/emails';

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[character]);
}

function requiredEnv(env, key) {
  const value = env[key];
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`Email configuration missing: ${key}`);
  }
  return value.trim();
}

async function sendEmail({ to, subject, text, html }, { env = process.env, fetchImpl = globalThis.fetch } = {}) {
  const apiKey = requiredEnv(env, 'RESEND_API_KEY');
  const from = requiredEnv(env, 'RESEND_FROM');
  const replyTo = requiredEnv(env, 'RESEND_REPLY_TO');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(replyTo)) throw new Error('A valid reply-to email address is required');
  if (typeof to !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) throw new Error('A valid recipient email is required');
  if (typeof fetchImpl !== 'function') throw new Error('Email transport is unavailable');
  const response = await fetchImpl(RESEND_API_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from, reply_to: replyTo, to: [to.trim()], subject, text, html })
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = typeof payload.message === 'string' ? payload.message.slice(0, 300) : 'Resend rejected the email request';
    throw new Error(`Password recovery email failed: ${message}`);
  }
  if (!payload || typeof payload.id !== 'string' || !payload.id) throw new Error('Resend returned no email ID');
  return { id: payload.id };
}

export async function sendAdminPasswordResetEmail({ to, name, resetUrl, expiresAt }, options = {}) {
  if (typeof name !== 'string' || !name.trim()) throw new Error('A recipient name is required');
  let parsedUrl;
  try { parsedUrl = new URL(resetUrl); } catch { throw new Error('A valid reset URL is required'); }
  if (parsedUrl.protocol !== 'https:') throw new Error('Password reset links must use HTTPS');
  if (!(expiresAt instanceof Date) || Number.isNaN(expiresAt.getTime())) throw new Error('A valid reset expiry is required');
  const safeName = escapeHtml(name.trim());
  const safeUrl = escapeHtml(parsedUrl.toString());
  const expiry = expiresAt.toUTCString();
  return sendEmail({
    to,
    subject: 'Reset your Repute Tech Admin password',
    text: `Hello ${name.trim()},\n\nUse this secure link to reset your Repute Tech Admin password:\n${parsedUrl.toString()}\n\nThis link expires on ${expiry}. If you did not request this, you can ignore this email.`,
    html: `<p>Hello ${safeName},</p><p>We received a request to reset your Repute Tech Admin password.</p><p><a href="${safeUrl}">Reset Admin password</a></p><p>This link expires on ${escapeHtml(expiry)}. If you did not request this, you can ignore this email.</p>`
  }, options);
}

export async function sendAdminPasswordChangedEmail({ to, name }, options = {}) {
  const safeName = escapeHtml(String(name || 'Admin'));
  return sendEmail({
    to,
    subject: 'Your Repute Tech Admin password was changed',
    text: `Hello ${name || 'Admin'},\n\nYour Repute Tech Admin password was successfully changed. If you did not make this change, contact platform support immediately.`,
    html: `<p>Hello ${safeName},</p><p>Your Repute Tech Admin password was successfully changed.</p><p>If you did not make this change, contact platform support immediately.</p>`
  }, options);
}
