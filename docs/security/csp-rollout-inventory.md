# Content Security Policy rollout inventory

## Current runtime state

The configured production bootstrap is server (1).js. It imports Helmet and applies:

```js
app.use(helmet({ contentSecurityPolicy: false }));
```

Helmet's other default protections remain enabled, but Content Security Policy is explicitly disabled. Do not enable a strict CSP by changing this flag alone: the current Admin and business pages still contain inline script, style and event-handler usage that would be blocked by a strict policy.

## Initial source scan (2027-01-01)

A static source scan of the active page sources found:

| File | Script tags | Inline script tags | Style blocks | Inline style attributes | Inline event-handler attributes |
|---|---:|---:|---:|---:|---:|
| admin-management.js | 5 | 3 | 1 | 197 | 25 |
| index.html | 8 | 2 | 1 | 49 | 10 |
| admin-dangerous-actions-ui.js | 0 | 0 | 0 | 1 | 2 |

The scan also found no javascript: URLs in these three files. External scripts referenced by the first two files are same-origin paths. This is an initial targeted scan, not a complete inventory of every served HTML template, route-generated response, third-party asset, inline style assignment, or dynamically created script.

## Required rollout sequence

1. Inventory all HTML responses and browser-loaded resources across Admin login, Admin dashboard, invitation acceptance, recovery, 2FA (currently paused), dangerous actions, business dashboard and public menu/order pages.
2. Extract inline script blocks into same-origin versioned JavaScript files, preserving load order and DOM-ready behavior.
3. Replace inline event-handler attributes with addEventListener handlers and explicit data attributes.
4. Move large inline style blocks and style attributes to classes. For unavoidable dynamic styles, use narrowly scoped style properties rather than allowing arbitrary inline CSS.
5. Inventory external fonts, image hosts, payment/Google integrations and any other required origins. Add only verified origins to the policy.
6. Add CSP in report-only mode and collect browser violation reports in a non-production environment. Verify login, navigation, QR/menu, ordering, billing, Admin dashboard, exports, invitations and recovery flows.
7. Enforce the policy only after report-only testing shows no required violations. Keep a rollback path and add automated header assertions.

## Acceptance checks

- CSP header is present on all HTML responses and uses a nonce/hash strategy for any unavoidable inline scripts.
- No broad unsafe-inline or unsafe-eval exception is introduced as a shortcut.
- Only verified script, style, image, font, connect, frame and form-action origins are allowed.
- Browser console and report-only endpoint show no unexplained violations.
- All core Admin and business workflows remain functional under the enforced policy.

## Safety boundary

This inventory does not change Helmet configuration, production headers, Render environment variables or any deployment. CSP remains disabled pending the source cleanup and non-production report-only validation.
