# Watome API v2 — plan

Written 2027-01-02. The founder asked: fix the server (reviewed line by line, the first agent is not trusted), add everything the mobile app needs, then connect the app to `https://watome-backend.vercel.app`.

## Stack (kept)

Express 5, Prisma 6, PostgreSQL (Neon in production), zod 4, Firebase Auth ID tokens (`Authorization: Bearer`), S3 presigned uploads (files never pass through the API, which runs on Vercel functions).

Tests: Vitest + Supertest against a real PostgreSQL 17 (`embedded-postgres`, started by the tests, never the Neon database). Firebase tokens in tests are signed by a local key (`setFirebaseKeySet`).

## Rules

- Every route checks who asks: project routes through `Membership`, property routes through `PropertyMember` or the tenant's lease, services through the request's client or the quoting artisan.
- Money (budget, expenses, transfers, fund requests, orders' amounts, invoices, payments) is shown only to `OWNER`, `ADMIN`, `PROJECT_MANAGER`, `ACCOUNTANT` and `SITE_MANAGER`, and to a `GUEST` only when the owner allowed it (`financeAccess`). Experts, workers and tenants never see it.
- A fund transfer is confirmed (received or disputed) only by its receiver.
- A new project starts with its stages at 0 %.
- Errors: `{ error: { code, message } }`, French messages, UTF-8 (no double-encoded text).
- Lists are newest first and capped (`take`), with `?cursor=` where lists grow.
- Payments in escrow (services) are recorded states: no Mobile Money provider is wired yet.

## Domains and resources

1. **Accounts** — `GET/PATCH /me` (name, photo, city, profiles chosen at sign-up), `GET /me/spaces` (projects with role, organisations, properties, tenancy, artisan profile).
2. **Invitations** — by link or 8-character code, for a project role, an organisation role or a tenancy: create, preview (`GET /invitations/:code`, no login), accept, revoke.
3. **Organisations** — company or expert firm: members and roles, their projects.
4. **Projects** (existing, fixed) — plus place (lat/lng), photos (journal), fund requests, workers and attendance, documents with versions and plan review, quality checks and reserves, invoices and payments, building (levels, rooms, hidden networks photos), land (title, boundary markers), notifications.
5. **Properties** — property, units, leases, rent due and payments (receipts), inspections, equipment and preventive maintenance, maintenance requests, meter readings, co-owners and votes, value and taxes, building issues; a project becomes a property at the keys handover.
6. **Listings** — sale or rent, photos and optional video, features, favourites, saved searches, contacts and visit requests, pause and sold states, counters, video feed.
7. **Services** — trades catalogue, artisan profiles, service requests, quotes, jobs with escrow states, disputes, reviews; the artisan's space (requests near him, his quotes, his jobs, earnings).

## Phases

- **A. Foundations and fixes** — test harness; encoding; money visibility; transfer receipt by the receiver; new projects at 0 %; auth writes only on change; rate limit per user; Prisma errors mapped; tests for every existing route.
- **B. New domains** — migrations (additive only: the Neon database already holds the first two), routers and tests, domain by domain, in the order above.
- **C. App** — Firebase start and sign-in (SMS, Google), API client with the ID token, the stores load from and write to the API when signed in, the demo stays when signed out.
- **D. Release** — the founder reviews, then push to `github.com/lenzLLL/watome-backend` (Vercel deploys) and `prisma migrate deploy` on Neon; new app bundle.
