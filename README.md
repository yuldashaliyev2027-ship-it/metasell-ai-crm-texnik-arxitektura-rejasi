# Metasell — CRM platformasi (monorepo)

Bajarilgan: **Prompt 1 — Foundation & RLS** (`packages/db`), **Prompt 2 — Contracts & Core CRM API** (`packages/contracts`, `apps/api`),
**Prompt 3 — Webhook Inbox & Audio Pipeline** (`apps/api`, `apps/worker`).

## Tuzilma

```
packages/db/
  migrations/0001_init.sql   23 jadval, composite (organization_id, id) kalitlar, RLS
  src/withTenant.ts          BEGIN + set_config('app.tenant_id', $1, true) + COMMIT/ROLLBACK
  src/migrate.ts             tartiblangan migratsiya runner (schema_migrations)
  src/migrate-cli.ts         MIGRATOR_DATABASE_URL orqali ishga tushadi
  test/rls.test.ts           haqiqiy PostgreSQL'ga qarshi integration testlar
```

```
packages/contracts/        Zod sxemalari, E.164 telefon normalizatsiyasi (UZ default)
apps/api/src/
  auth.ts                  Bearer JWT (HS256, aud=metasell-api), requirePermission()
  requirements.ts          bosqich talablari: required, min_value, regex, has_task, has_call
  routes/pipelines.ts      GET /api/v1/pipelines, stage requirements CRUD
  routes/contacts.ts       POST/GET contacts, 3-darajali dedup (phone, email, telegram_id)
  routes/leads.ts          leads CRUD, GET /api/v1/kanban, POST /api/v1/leads/:id/move
  routes/tasks.ts          POST /api/v1/tasks, GET /api/v1/today
```

Hali yozilmagan: `apps/web`, `apps/voice-agent`, `packages/integrations`,
login/parol endpointi (hozir JWT tashqaridan beriladi).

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

## API ishga tushirish

```bash
pnpm build                       # @metasell/db va @metasell/contracts dist (apps/api buni ishlatadi)
export RUNTIME_DATABASE_URL=postgres://app_runtime:...@localhost:5432/metasell
export JWT_SECRET=...            # kamida 32 belgi
pnpm --filter @metasell/api start
```

Testlar: `pnpm --filter @metasell/api test` (MIGRATOR_DATABASE_URL va RUNTIME_DATABASE_URL kerak).

Move (`/leads/:id/move`) qoidalari: maqsad bosqich talablari tekshiriladi; yetishmasa 422 va
`details.missing_fields` qaytadi, hech narsa o'zgarmaydi. `field_patch` faqat `amount`, `loss_reason`,
`title`, `currency` va `cf:<kalit>` (custom_data) ni qabul qiladi.

## Webhook va audio pipeline

`POST /webhooks/:provider/:endpointId` -> imzo -> `webhook_inbox` (idempotent) + `jobs` -> 200.
Worker: `webhook.process` -> `call_recordings` -> `audio.ingest` (yuklash -> SHA-256 dedup -> 16 kHz FLAC -> object store).

| Provayder | Imzo |
|---|---|
| `meta` | `X-Hub-Signature-256` |
| `telegram` | `X-Telegram-Bot-Api-Secret-Token` |
| PBX, `web_form` | `X-Signature`: raw body HMAC-SHA256, hex |

```bash
pnpm --filter @metasell/worker start   # RUNTIME_DATABASE_URL; ffmpeg kerak
```

`AUDIO_STORE=local` (default, `AUDIO_LOCAL_ROOT`) yoki `s3` (`S3_BUCKET`, `S3_KMS_KEY_ID`, ixtiyoriy `S3_REGION`, `S3_ENDPOINT`).

Cheklovlar:

- Navbat BullMQ/Redis emas, Postgres (`FOR UPDATE SKIP LOCKED`): inbox va job bitta tranzaksiyada yoziladi.
- PBX payload'i `NormalizedCallEvent` shaklida kutiladi. onlinePBX, Sipuni, Utel, Binotel'ning asl formatlari uchun adapterlar yozilmagan.
- `meta`, `telegram`, `web_form` hodisalari inbox'ga yoziladi, lekin qayta ishlanmaydi (`handler_not_implemented`). Meta'ning GET verification challenge'i ham yo'q.
- `webhook_endpoints.signing_secret` bazada ochiq matnda; production'dan oldin shifrlash kerak.
- `S3ObjectStore` haqiqiy S3/MinIO'da sinalmagan.
