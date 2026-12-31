# Graph Memory — `meanwhile`

## Overview
Minimal TypeScript Fastify + Drizzle ORM + PostgreSQL (Docker) server with auth routes (`routes -> service -> repository`). Messages, conversations, and CLI were excluded during restore.

## Nodes & Edges
- `src/index.ts` → starts server via `buildServer()` (`src/app.ts`), loads `env` (`src/config/env.ts`), handles SIGINT/SIGTERM with `closeDb()` (`src/db/client.ts`).
- `src/config/env.ts` → validates `PORT`, `HOST`, `DATABASE_URL` with Zod (`dotenv/config`).
- `src/app.ts` → creates Fastify instance (redacting `req.headers.authorization`), decorates `request.auth`, exposes `GET /health` and `GET /ready` (`checkDbReady()`), registers `authRoutes`.
- `src/modules/auth/routes.ts` → `GET /v1/me` guarded by `requireAuth` (`hook.ts`).
- `src/modules/auth/hook.ts` → extracts Bearer token, calls `authenticateApiKey()` (`service.ts`), sets `request.auth`, maps DB unavailability to `503`.
- `src/modules/auth/service.ts` → API key generation/hashing, `provisionUser`, `issueApiKeyForUser`, `revokeApiKey`, `authenticateApiKey` using `db.transaction` and `repository.ts`.
- `src/modules/auth/repository.ts` → Drizzle queries over `users` and `apiKeys`.
- `src/db/client.ts` → `pg.Pool` + `drizzle(pool, { schema })` + `checkDbReady()` + `closeDb()`.
- `src/db/schema.ts` → `users` and `api_keys` tables + inferred types.
- `drizzle.config.ts` → PostgreSQL dialect, schema `./src/db/schema.ts`, output `./drizzle`.
- `drizzle/0000_dazzling_skaar.sql` → initial migration creating `users` and `api_keys` tables.
- `docker-compose.yml` → `postgres:16-alpine` on `127.0.0.1:5433:5432`, db/user `meanwhile`.

## Tests
- `vitest.config.ts` → requires `TEST_DATABASE_URL`, runs serially (`fileParallelism: false`).
- `tests/health.test.ts`, `tests/ready.test.ts`, `tests/auth.test.ts`.
