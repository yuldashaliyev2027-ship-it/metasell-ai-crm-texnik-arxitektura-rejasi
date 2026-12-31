# Metasell — CRM platformasi (monorepo)

Hozircha bajarilgan qism: **Prompt 1 — Foundation & RLS** (`packages/db`).

## Tuzilma

```
packages/db/
  migrations/0001_init.sql   23 jadval, composite (organization_id, id) kalitlar, RLS
  src/withTenant.ts          BEGIN + set_config('app.tenant_id', $1, true) + COMMIT/ROLLBACK
  src/migrate.ts             tartiblangan migratsiya runner (schema_migrations)
  src/migrate-cli.ts         MIGRATOR_DATABASE_URL orqali ishga tushadi
  test/rls.test.ts           haqiqiy PostgreSQL'ga qarshi integration testlar
```

Rejalashtirilgan, hali yozilmagan: `apps/api`, `apps/worker`, `apps/web`, `apps/voice-agent`,
`packages/contracts`, `packages/integrations`.

## Ishga tushirish

Ikki rol kerak (spetsifikatsiyaga ko'ra):

- `metasell_migrator` — DDL egasi (NOSUPERUSER, NOBYPASSRLS), migratsiyalar shu bilan ishlaydi.
- `app_runtime` — ilova roli: NOSUPERUSER, NOBYPASSRLS, jadvallarga egalik yo'q.

```bash
pnpm install
export MIGRATOR_DATABASE_URL=postgres://metasell_migrator:...@localhost:5432/metasell
export RUNTIME_DATABASE_URL=postgres://app_runtime:...@localhost:5432/metasell
pnpm db:migrate
pnpm --filter @metasell/db test
```

`app_runtime` roli migratsiya tomonidan `NOLOGIN` sifatida yaratiladi; login bilan ulanish
(`LOGIN` + parol) ops tomonidan qo'lda beriladi.

## Qoidalar

- Tenant jadvallarning hammasida `ENABLE` + `FORCE ROW LEVEL SECURITY`, siyosatda `USING` **va** `WITH CHECK`.
- Runtime so'rovlar faqat `withTenant(pool, orgId, fn)` orqali. Sessiya darajasidagi `SET` ishlatilmaydi
  (PgBouncer transaction pooling uchun xavfsiz).
- `audit_logs` append-only: UPDATE/DELETE trigger orqali rad etiladi.
- Composite FK'lar tenantlararo bog'lanishni rad etadi (FK tekshiruvi RLS'ni chetlab o'tadi, shuning uchun
  `organization_id` har bir composite FK'da bor).

## Ma'lum cheklovlar

- PgBouncer bilan haqiqiy transaction-pooling testi qilinmagan (faqat `pg` pool bilan).
- `organizations` jadvalidagi siyosat `id` bo'yicha; tenant yaratish `withTenant` ichida o'z id'si bilan amalga oshiriladi.
