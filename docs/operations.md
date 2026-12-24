# Operations and security

Staging, database migrations, sign-in security, rate limits, the software supply chain and email
authentication. Services, secrets and scheduled jobs are in [production-readiness.md](production-readiness.md).

## Staging

Staging has its own Worker, D1, KV, Durable Objects and Pages project. It deploys from the `staging` branch or a
manual **Deploy Staging** run (`.github/workflows/deploy-staging.yml`). It has no cron triggers, so billing,
retention and reminders never run there unattended.

### Create the resources

```sh
npx wrangler d1 create mogi-platform-staging
npx wrangler kv namespace create mogi-cache-staging
npx wrangler kv namespace create mogi-cart-staging
npx wrangler pages project create avery-admin-staging --production-branch staging
```

Durable Object storage is created on the first deploy. Create a Cloudflare API token for staging only, with
Workers Scripts, D1, Workers KV and Pages edit permissions. Don't reuse the production token.

### Configure GitHub

Create a protected GitHub environment named `staging`, with approval rules if it can reach real providers.

| Variable | Value |
|---|---|
| `STAGING_WORKER_NAME` | Unique Worker name, e.g. `mogi-platform-staging` |
| `STAGING_WORKER_URL` | Worker base URL (HTTPS) |
| `STAGING_D1_DATABASE_NAME`, `STAGING_D1_DATABASE_ID` | The staging D1 database |
| `STAGING_CACHE_KV_ID`, `STAGING_CART_KV_ID` | The staging KV namespaces |
| `STAGING_PAGES_PROJECT` | Pages project name |
| `STAGING_WEB_URL` | Pages URL for the smoke test |

| Secret | Value |
|---|---|
| `STAGING_CLOUDFLARE_ACCOUNT_ID`, `STAGING_CLOUDFLARE_API_TOKEN` | Account and staging-only token |
| `STAGING_WORKER_SECRETS_JSON` | JSON object of Worker secrets: at least `TOKEN_SECRET`, `CUSTOMER_HASH_SALT` and `ADMIN_SECRET`, all staging-only values |

Add provider keys only for what you test, using sandbox accounts and staging webhook URLs. Never copy production
keys, customer data or database ids.

### Deploy and check

The workflow runs CI, refuses known production names, validates and applies migrations, deploys the Worker and its
secrets, requires D1 and KV to be healthy, then deploys Pages. Afterwards:

```sh
curl --fail --show-error "$STAGING_WORKER_URL/health?deep=1"   # expect "db":"ok" and "kv":"ok"
curl --fail --show-error --head "$STAGING_WEB_URL"
```

Sign in and try one flow that costs nothing. Confirm that no production number, billing account, recipient list or
calendar is connected. To roll back, redeploy an earlier commit only if it works with the migrations already
applied; otherwise fix forward.

## Database migrations

Migrations in `worker/drizzle` run **before** the new Worker is deployed, so each must be safe while the old Worker
is still serving calls.

### Rules

- Name files `NNNN_lowercase_description.sql` with an unused number. Gaps are fine; reuse is not.
- Never edit or reorder a migration that has been applied to a shared environment. Never put credentials in one.
- `worker/schema.sql` is the baseline for a new database; every migration applies on top of it.
- Make incompatible changes over several releases:
  1. **Expand:** add nullable columns, tables or indexes. Defaults keep today's behaviour.
  2. **Transition:** deploy code that handles both forms. Backfill in small batches that can be restarted.
  3. **Contract:** remove the old form later, once nothing uses it and the backfill is verified.
- Table rebuilds, deletes, renames, `NOT NULL` and uniqueness changes need a written rollout and recovery plan in
  the pull request.

### Check and roll out

From `worker/`, run `npm run db:validate` and `npm run check`. `db:validate` checks names and order, then applies
everything twice to a throwaway local database. Merging to `main` applies the migrations and deploys. Then check
`/health?deep=1` and the affected feature.

### When something fails

Migrations only go forward. Note the last applied migration, the Worker version and the health output first.

| Failure | Do this |
|---|---|
| Migration fails | Stop the release. Add a corrective migration, or fix this one if it was never applied to a shared environment |
| Worker deploy fails after the migration | Leave the old Worker running, fix the deploy and roll forward |
| New Worker is unhealthy | Redeploy the previous version if it works with the new schema; otherwise deploy a fix |
| Backfill fails | Stop it, keep its checkpoint, fix and resume |
| Contract step breaks something | Deploy a corrective migration and Worker; restore lost data with D1 time travel |

## Browser sign-in

- Owner sessions use a bearer token in per-tab `sessionStorage`, because the admin site and the API are on different
  sites. Closing the tab removes it. Operator keys are stored the same way.
- Owner tokens are short-lived signed JWTs. Each request also checks the user's session version, so signing out
  revokes every outstanding token at once.
- `web/public/_headers` blocks framing, plugins and inline scripts. Scripts load only from the app and Razorpay
  Checkout; API calls go only to the app, the production Worker and Razorpay.

After deploying Pages: check the security headers, that a reload keeps you signed in and a new tab doesn't, that
signing out invalidates a copied token, and that Razorpay Checkout and the voice test work without CSP errors. If the
Worker's domain changes, update `connect-src` in `web/public/_headers` in the same release.

## Rate limiting

Sign-in and routes that cost money use `hitLimit`, `ipRateLimit` or `sessionRateLimit` (`worker/src/middleware.ts`).

- Each limit key has its own `RateLimiter` Durable Object, so simultaneous requests can't exceed the limit.
- The window starts at the first request. Requests over the limit get a 429 until it ends.
- If the limiter is unavailable, the request fails instead of being let through.
- Limits are set beside each route. A changed limit also applies to windows already open.
- Don't rename or remove the deployed class without a Wrangler migration.

Tests: `worker/test/rate-limiter.test.ts`.

## Supply chain

The `Supply chain` workflow runs on pull requests, pushes to `main` and by hand:

- **Audit:** a high or critical vulnerability in a production dependency fails the build.
- **SBOM:** CycloneDX files for both apps, kept as CI artifacts for 30 days. Don't commit them.
- **Secret scan:** Gitleaks over the full history, configured in `.gitleaks.toml`. Campaign paths are excluded because
  of false positives, so never put credentials there.

```sh
(cd worker && npm audit --omit=dev --audit-level=high)
(cd web && npm audit --omit=dev --audit-level=high)
gitleaks git --config .gitleaks.toml --redact
```

**Vulnerable dependency:** upgrade it, or refresh the lockfile, then rerun the audit and tests. Don't run
`npm audit fix --force` without reviewing the major upgrades. If there is no fix, replace the package. A temporary
exception needs a tracked issue with the advisory, why it isn't exploitable, an owner, an expiry date and a removal
plan; add it as a narrow CI step rather than lowering the threshold for everything.

**Leaked secret:** rotate it first, then remove it from the code and history. Deleting it from the latest commit isn't
enough. There are no exceptions. Allowlist a false positive by rule plus exact path or fingerprint, with a reason.

## Email authentication for deskzen.in

Mail from `premkumar@deskzen.in` (Microsoft 365) should pass DKIM, SPF and DMARC. Keep DMARC at `p=quarantine`.

1. **Get the DKIM records.** In [Microsoft Defender](https://security.microsoft.com): Email & collaboration →
   Policies & rules → Threat policies → Email authentication settings → DKIM → **deskzen.in** → **Create DKIM keys**.
   Copy both CNAMEs exactly; don't guess the tenant name:
   - `selector1._domainkey` → `selector1-deskzen-in._domainkey.<tenant>.onmicrosoft.com`
   - `selector2._domainkey` → `selector2-deskzen-in._domainkey.<tenant>.onmicrosoft.com`
2. **Add both CNAMEs in DNS** with the proxy **off** (DNS only). Allow up to an hour.
3. **Turn on signing:** back on the DKIM page, enable **Sign messages for this domain with DKIM signatures**. If it
   can't find the CNAMEs, wait and retry.
4. **Clean up MX:** keep only `deskzen-in.mail.protection.outlook.com`, priority 0. Before deleting the old
   `domain-com` record, check that Microsoft 365 admin center → Settings → Domains shows no MX errors and that no
   other mail provider is used. Leave SPF, DMARC and website records alone.
5. **Verify:** `node campaigns/india-dental-leads/scripts/check-email-auth.mjs --domain deskzen.in` shows no ✗ for
   DKIM or MX. Then send yourself a Gmail message and check **Show original**: DKIM, SPF and DMARC all say `PASS`.

`cloud-email-campaign.mjs` runs the same check before every batch. If DKIM or MX fails, nothing is sent; SPF and DMARC
problems only warn. Optionally, add `rua=mailto:<your address>` to the DMARC record later to receive reports.
