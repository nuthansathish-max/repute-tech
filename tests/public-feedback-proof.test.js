import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createPublicFeedbackProof, verifyPublicFeedbackProof } from '../public-feedback-proof.js';

test('public feedback proof is signed, time-limited, and bound to its business', () => {
  const now = 1_800_000_000_000;
  const token = createPublicFeedbackProof({ businessId: 'business-a', slug: 'shop-qr', now });
  const verified = verifyPublicFeedbackProof(token, 'business-a', now + 1000);
  assert.equal(verified?.businessId, 'business-a');
  assert.equal(verified?.slug, 'shop-qr');
  assert.equal(verifyPublicFeedbackProof(token, 'business-b', now + 1000), null);
  assert.equal(verifyPublicFeedbackProof(token, 'business-a', now + 2 * 60 * 60 * 1000 + 1000), null);
});

test('public feedback proof rejects tampering and malformed tokens', () => {
  const now = 1_800_000_000_000;
  const token = createPublicFeedbackProof({ businessId: 'business-a', slug: 'shop-qr', now });
  const [payload, signature] = token.split('.');
  const tamperedPayload = Buffer.from(JSON.stringify({ businessId: 'business-b', slug: 'shop-qr', exp: 1_800_007_200 })).toString('base64url');
  assert.equal(verifyPublicFeedbackProof(`${tamperedPayload}.${signature}`, 'business-b', now), null);
  assert.equal(verifyPublicFeedbackProof('not-a-token', 'business-a', now), null);
  assert.equal(verifyPublicFeedbackProof(`${payload}.${signature}.extra`, 'business-a', now), null);
});

test('public QR page sends its signed proof and feedback route verifies an active QR', async () => {
  const publicQr = await readFile(new URL('../public-qr.js', import.meta.url), 'utf8');
  const customerJourney = await readFile(new URL('../customerJourney.js', import.meta.url), 'utf8');
  assert.ok(publicQr.includes("import { createPublicFeedbackProof } from './public-feedback-proof.js'"));
  assert.ok(publicQr.includes('const feedbackProof=createPublicFeedbackProof({businessId:qr.business.id,slug:qr.slug})'));
  assert.ok(publicQr.includes('body:JSON.stringify({businessId,feedbackProof,rating:selectedRating'));
  assert.ok(customerJourney.includes('verifyPublicFeedbackProof(req.body?.feedbackProof, businessId)'));
  assert.ok(customerJourney.includes('where: { slug: proof.slug, businessId, isActive: true }'));
});
