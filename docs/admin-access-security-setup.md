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
