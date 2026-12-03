# Admin access security setup

This feature is implemented on the `feature/admin-access-security` branch. It is not enabled in production until the branch is reviewed, merged, and deliberately deployed.

## Invitation email composition

Admin invitations are created by the authenticated Super Admin and stored with a cryptographically random, single-use token. The Admin page opens the owner’s configured email app with the recipient, subject, and secure invitation link pre-filled. The owner reviews the message and taps Send manually; the application does not send email through Resend or another email provider.

The raw token is never stored in the database. Only its HMAC digest is stored. The invitation URL uses HTTPS and places the token in the URL fragment so it is not sent in the HTTP request URL or ordinary access logs.

## Owner Super Admin bootstrap

The one-time script promotes exactly two existing accounts to Super Admin using their exact email addresses. It does not create accounts, replace passwords, change `User.role`, or alter business memberships.

Run only after both existing owner accounts have been verified in the database and after explicit production approval:

```env
ADMIN_SUPER_ADMIN_EMAILS=<owner-email-1>,<owner-email-2>
ADMIN_SUPER_ADMIN_BOOTSTRAP_CONFIRM=YES
```

Then run `npm run admin:bootstrap-super-admins` from a controlled environment with the intended production `DATABASE_URL`. The script stops before changing anything if either account is missing. Do not add this command to the normal application start or build process.

Both Super Admin accounts must complete authenticator-based 2FA before opening the Admin dashboard.

## Invitation lifecycle

- A Super Admin creates an invitation for a name and email; the email app opens with a secure link pre-filled for manual sending.
- A cryptographically random, single-use token is created; only its HMAC digest is stored.
- Invitations expire after 24 hours.
- Resending revokes the previous pending link before creating a new link and opening a replacement email draft.
- Revocation makes a pending link unusable.
- The invitee accepts the link; the account is created or matched, but AdminAccess remains inactive while awaiting approval.
- A Super Admin explicitly approves or rejects each accepted request. Approval activates the AdminAccess grant; rejection removes the pending grant and preserves the underlying user account and business memberships.
- Existing password-bearing accounts must be signed in as the invited account before acceptance; their password, owner role, and business memberships are preserved.
- Existing passwordless accounts may set a password while accepting; their account and memberships are preserved.
- New invitees receive an account with Owner role retained as the base account role plus an inactive AdminAccess record while approval is pending.
- Newly approved Admins receive no payment permissions and must enroll in 2FA before Admin dashboard access.

Invitation tokens are placed in the URL fragment, not the query string, so they are not sent in the HTTP request URL or ordinary access logs.

## Permission model

Super Admins receive all permission keys. Ordinary Admins receive no payment permissions by default. Super Admins can grant only these delegated permissions:

- `PAYMENTS_VIEW`
- `PAYMENTS_CONFIGURE_UPI`
- `PAYMENTS_VERIFY`
- `PAYMENTS_APPROVE`
- `PAYMENTS_REFUND`
- `SUBSCRIPTIONS_ACTIVATE`
- `PAYMENTS_EXPORT`

`PAYMENT_PERMISSIONS_MANAGE` remains Super Admin-only. The existing subscription ledger, payment verification, refund, custom-plan pricing, plan pricing, and subscription activation routes enforce their corresponding permissions server-side. UPI configuration is available for the manual subscription-payment workflow. No external payment gateway is included or configured.

## Review and deployment checklist

- Review the draft pull request and wait for automated checks.
- Verify the Resend domain and environment configuration.
- Verify the exact two existing owner accounts before running the bootstrap script.
- Test invitation, expiry, resend, revocation, existing-owner acceptance, new-account acceptance, 2FA enrollment, permission grants, and permission denial in staging.
- Confirm the business-owner dashboard and memberships remain unchanged.
- Deploy only after explicit approval. No production database changes or deployment have been performed by this branch work.


## Dashboard-level Admin RBAC

The Admin permission store is extensible and default-deny. Each Admin receives only explicitly stored permission keys in `AdminPermission`; an empty grant means no dashboard access. The Super Admin role resolves to the complete permission catalog. The application does not use the legacy `User.role` value as a fallback grant when an `AdminAccess` record is missing.

The permission catalog is code-defined and grouped by dashboard and action. Each permission is a stable key, for example `TENANTS_VIEW`, `TENANTS_MANAGE`, `PLATFORM_ANALYTICS_VIEW`, or `WEBHOOKS_MANAGE`. New dashboard permissions are not automatically assigned to existing Admins. New or unknown Admin API routes fail closed unless an explicit route-to-permission mapping is added.

Built-in permission templates are Support Admin, Operations Admin, Finance Admin, Technical Admin, Analyst Admin, and Custom Admin. A template is applied as an explicit snapshot of permission keys; Super Admins may then customise individual permissions. Updating a template does not silently change existing Admin grants.

Payment permissions remain a separate group and are not implied by ordinary dashboard access. Payment approval, refund, subscription activation, UPI configuration, and payment export remain individually controlled. Payment permission delegation is Super Admin only.

Platform Settings, Admin Accounts & RBAC, Dangerous Actions, Emergency Kill Switch, and administration of other users' 2FA remain Super Admin-only. An Admin may access their own authenticator enrollment and recovery-code workflows.

The Admin sidebar hides dashboards without view permissions, but this is only a presentation layer. Admin API handlers independently check the corresponding permission on every request. The central Admin Management route map is explicit and denies unknown endpoints. Sensitive destructive workflows retain their existing fresh-password, 2FA, and second-Super-Admin approval requirements.

Existing `User`, `BusinessMember`, business, subscription, and payment records are not migrated or rewritten by this permission design. Existing Admin permission rows remain intact; no dashboard permissions are auto-granted during deployment. Normal business-software access remains scoped to existing `BusinessMember` memberships. The two Super Admin owners retain global platform access only through their explicit active `AdminAccess` grants; a legacy `User.role` label alone never grants global access. Deactivating an Admin grant does not delete the person's business memberships or prevent normal business-account login.
