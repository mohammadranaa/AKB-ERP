# AKB ERP: notes for Claude Code

Fertilizer distribution ERP for AKB Group (Pakistan). pnpm monorepo: `apps/api` (Fastify 5, TypeScript, raw SQL via `pg`), `apps/client` (React 19 + Vite), `db/migrations` (PostgreSQL 17).

## Rules that must not be broken
- Never commit client data. `*.xlsx`, `*.xls`, `*.csv`, `data/`, `backups/`, `.env` are git-ignored; do not force-add them. Real files may be read locally only.
- Do not send company data to any third-party service (AKB's own AWS account is the one agreed exception). FBR digital invoicing (a legal duty) sends sale invoices to FBR/PRAL only when the owners set `FBR_MODE=sandbox|production` on the real server; it is `off` by default and `practice` (nothing sent) on the trial. See `docs/FBR_DIGITAL_INVOICING.md`.
- Never edit an applied migration; add a new numbered file. `pnpm migrate` refuses edited files. After adding one, run `node tools/embed-migrations.mjs` (a test fails if the embedded copy drifts).
- Money is `numeric(18,2)` in the database and strings in TypeScript (`lib/money.ts` converts to paisa BigInt). Never use floating point for money.
- Posted journal entries are immutable; corrections are reversals. Business rules live in the database (triggers in `003_ledger.sql`, `006_security.sql`); keep them there.
- The API connects as `akb_app` (row-level security applies, fails closed), or on Neon/Vercel as the owner login with `DB_SET_ROLE=akb_app`. It refuses to start if queries would bypass RLS. Migrations run as the owner.
- The Vercel trial (`docs/DEPLOY_VERCEL_TRIAL.md`) is for made-up data only (`TRIAL_MODE=true`). Never put real company data on it.
- Real data lives only on AKB's own AWS server (owners' decision, Nov 2026; `docs/DEPLOY_AWS.md`, `deploy/aws/`). Keep its guarantees: only ports 80/443 open, no SSH port, no database port, backups encrypted with an age public key whose private key never goes on the server, the server role can add but not delete backups, and the office copy is pulled by the office (`deploy/office/`, `docs/OFFICE_BACKUP_COPY.md`) with a login that can only read `daily/` and write `office-receipts/`. Check AWS changes with `cfn-lint deploy/aws/akb-erp-stack.yaml` and `shellcheck -x deploy/aws/*.sh deploy/office/*.sh`.
- `REQUIRE_TOTP` must stay true in production; demo seed refuses production.

## Commands
- `pnpm install`, `pnpm migrate`, `pnpm seed` (demo data), `pnpm dev:api` (port 4000), `pnpm dev:client` (port 5173, proxies /api)
- `pnpm test` (wipes and rebuilds the `akb_test` database), `pnpm typecheck`
- Docker: `docker compose up -d --build`, then http://localhost:8080
- Settings come from `.env` at the repo root (see `.env.example`).

## Layout
- `apps/api/src/server.ts` starts the API (Vercel's entry point); `build-app.ts` builds it.
- `apps/api/src/routes/*` one file per area; writes go through `app.mutate` (one transaction, idempotency key, audit).
- `apps/api/src/services/posting.ts` the only way to post ledger entries.
- `apps/client/src/pages/*` one file per area; shared bits in `components/ui.tsx`.
