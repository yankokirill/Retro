# Модель угроз (STRIDE)

- **Статус:** веха В5 («Границы и цена»), актуально для коммитов ветки `feat/V5-security-boundaries`
- **Связанные документы:** `docs/security/permissions.md`, `docs/spec/protocol.md`, `docs/spec/consistency-model.md` § 7, `AGENTS.md` § 5

## 1. Границы доверия

1. **Браузер (`apps/web`) ↔ Сервер (`apps/server`)** — полностью недоверенная граница. Клиент может подделывать любые поля REST/WS-запросов, `Origin`, `actorId`, `dot`, `lamport`, `voterToken` и `supersedes`.
2. **Сервер (`apps/server`) ↔ Чистые ядра (`packages/server-core`, `packages/crdt`)** — граница адаптера: адаптер отвечает за транспорт, проверку `Origin`, лимиты размера и частоты, секрет `VOTER_TOKEN_SECRET` и транзакции БД; ядро отвечает за V1–V7 и проекцию видимости.
3. **Сервер (`apps/server`) ↔ PostgreSQL** — доверенная внутренняя сеть; запросы параметризованы через Drizzle ORM.
4. **Репозиторий и CI** — контроль утечек секретов, опасных паттернов и уязвимостей зависимостей (`npm run check:security`).

## 2. Анализ STRIDE по компонентам

| Компонент | Категория STRIDE | Угроза | Защита в проекте | Где реализовано / проверяется |
| --- | --- | --- | --- | --- |
| `apps/server` (WS gateway) | **S**poofing | Подмена `actorId` в `op` для записи от чужого актора | V1 проверяет `dot.actor === connectionActorId`, а `counter > lastCounter` | `packages/server-core/src/rules/validate.ts`, `packages/server-core/test/security-boundaries.test.ts` |
| `apps/server` (WS gateway) | **S**poofing | Cross-Site WebSocket Hijacking (CSWSH) с чужого сайта | Проверка заголовка `Origin` (`preValidation` → HTTP `403` + повторно в WS-обработчике); `Origin: null` и неизвестные домены отклоняются; allowlist задаётся через `ALLOWED_ORIGINS` | `apps/server/src/ws/limits.ts`, `apps/server/src/ws/gateway.ts`, `apps/server/test/security.int.test.ts` |
| `apps/server` (WS gateway) | **S**poofing | Подмена `guestId` через `X-Guest-Id` / `hello` | **Принятый риск MVP** (нет учётных записей и паролей, REQ-002): гостевая сессия держится на UUID в `localStorage`. Компенсация: роли выдаются по неугадываемым 128-битным `linkToken`, не-участникам доска отвечает `404` | `docs/adr/0007-invite-links-per-role.md`, `apps/server/src/app.ts` |
| `packages/server-core` (V1–V5) | **T**ampering | Инфляция Lamport-часов (`lamport = 2^53`), после чего запись навсегда побеждает | V5 отклоняет `lamport > boardMaxLamport + MAX_LAMPORT_AHEAD` (`1000`) с причиной `invalid_stamp`; V4 запрещает перекрывать более новые записи | `packages/server-core/src/rules/validate.ts`, `packages/server-core/test/security-boundaries.test.ts` |
| `packages/server-core` (V2, `protocol`) | **T**ampering | Склейка правок к двум сущностям под одним `dot` для обхода проверки владения | `clientDeltaSchema` требует ровно одну операцию и ровно одну сущность (`entities.size <= 1`), лимиты `entries ≤ 16`, `supersedes ≤ 64` | `packages/protocol/src/wire.ts`, `apps/server/test/client-delta-schema.test.ts` |
| `packages/server-core` (V6, команды) | **E**levation of Privilege | Повышение прав: `participant` или `viewer` вызывает `resetVotes`, `setPhase`, `grantFacilitator`, `startTimer`, `stopTimer` или правит чужой стикер | Единая матрица прав `permissions.md`; сверка со всеми ролями/фазами через `npm run check:perms` (динамически проверяет правила и `createBoardServer`) | `packages/server-core/src/rules/permissions.ts`, `rules/board.ts`, `handlers/command.ts`, `tools/check-perms/index.mjs` |
| `packages/server-core` (V7) | **T**ampering / **E**oP | Голосование от чужого `voterToken` для обхода лимита `voteLimit` или отзыв чужого голоса | `checkVoteLimit` сверяет `vote.user === connectionVoterToken` (HMAC от `VOTER_TOKEN_SECRET`); `checkVoteOwnership` проверяет владельца голоса при `unvote` | `packages/server-core/src/rules/votes.ts`, `apps/server/src/ws/voter-token.ts` |
| `apps/server` (WS gateway) | **D**enial of Service | Огромные кадры, раздувание состояния, флуд операций, исчерпание подключений | `ws` `maxPayload: 256 KiB`; проверка `rawDataByteLength > 16 KiB` → `too_large` + закрытие; лимит 50 подключений на доску → `rate_limited`; скользящее окно 20 ops/s на подключение → `reject`/`commandResult` с `rate_limited` | `apps/server/src/ws/limits.ts`, `apps/server/src/ws/gateway.ts`, `apps/server/test/security.int.test.ts` |
| `apps/server` (REST) | **I**nformation Disclosure | Перебор `boardId` и ссылок на доски | UUID v4 (128 бит энтропии) для `boardId` и `linkToken`; не-участник получает `404` на `GET /boards/:id`, `/members`, `/export`, `DELETE`, `/restore` | `apps/server/src/app.ts`, `apps/server/test/boards.int.test.ts` |
| `packages/server-core` (видимость) | **I**nformation Disclosure | Утечка текста или автора чужого стикера до `reveal` (включая запрос от `owner`) | В фазе `collect` `projectVisible` вырезает чужие стикеры из `welcome` и broadcast (пустые дельты не отправляются вовсе — нет утечки факта события); `BoardMeta.authors` пуст до `reveal`; `export` → `409 not_revealed`; `members` → `403` для `participant`/`viewer` | `packages/server-core/src/rules/visibility.ts`, `handlers/hello.ts`, `handlers/op.ts`, `apps/server/test/export.int.test.ts` |
| `apps/web` (React SPA) | **T**ampering (XSS) | Внедрение скриптов через текст стикера, название группы или `displayName` | Только текстовый рендер React (без `dangerouslySetInnerHTML`/`innerHTML`, контролируется `check:security`); API отдаёт защитные заголовки `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy`, `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'` | `apps/web/src/ui/*`, `apps/server/src/app.ts`, `tools/check-security/index.mjs` |
| `apps/server` (БД) | **T**ampering (SQLi) | SQL-инъекция через параметры запросов | Все запросы через типизированный Drizzle ORM (параметризованный SQL); `sql.raw(` запрещён в `check:security` | `apps/server/src/boards/service.ts`, `ops/log.ts`, `ops/authors.ts`, `tools/check-security/index.mjs` |
| `apps/server` (REST) | **R**epudiation / случайное удаление | Случайное или неавторизованное удаление доски | `DELETE /api/boards/:id` доступен только `owner`, требует `{ confirm: boardId }`, делает soft delete на 7 дней с возможностью `POST .../restore`. Таблица `audit` оставлена на следующий этап | `apps/server/src/boards/service.ts`, `apps/server/test/delete-restore.int.test.ts` |
| `CI / Repo` | **I**nformation Disclosure | Коммит секретов (`VOTER_TOKEN_SECRET`, ключи API, `.env`) | В репо только `.env.example`; `check:security` сканирует отслеживаемые файлы на секреты (и запускает `gitleaks`/`semgrep`, если установлены) и проверяет `npm audit --omit=dev --audit-level=high` | `tools/check-security/index.mjs`, `.gitignore` |
| Будущие ИИ-функции | **T**ampering (Prompt Injection) | Вредоносный текст стикера при ИИ-саммари | **Вне MVP** (в проекте пока нет LLM-вызовов). При добавлении: текст передаётся только как данные, без инструментов с побочными эффектами, с дневным бюджетом в таблице `usage` | `AGENTS.md` § 2, § 5 |

## 3. Ключевые векторы из `AGENTS.md` § 5 — статус

| Вектор | Статус |
| --- | --- |
| Подмена `actorId` | ✅ Закрыто (V1 + `security-boundaries.test.ts`) |
| Инфляция Lamport-часов | ✅ Закрыто (V5 `MAX_LAMPORT_AHEAD = 1000` + `security-boundaries.test.ts`) |
| Раздувание состояния и флуд | ✅ Закрыто (лимиты `protocol.md` § 1, WS 16 KiB / `maxPayload` 256 KiB, 50 соединений/доску, 20 ops/s на подключение) |
| XSS через текст стикера | ✅ Закрыто на уровне SPA и API-заголовков; при добавлении SSR-страниц (`/b/:id/summary`) нужен отдельный тест с payload и строгим CSP |
| Cross-Site WebSocket Hijacking | ✅ Закрыто (проверка `Origin` в `preValidation` и WS-обработчике) |
| Перебор ссылок на доски | ⚠️ Частично: 128-битные UUID и `404` не-участникам есть; REST rate limit на `/api/boards/join/:linkToken` пока не добавлен (оставлено на харденинг прода) |
| Утечка авторства до `reveal` | ✅ Закрыто (`proj_u`, пустые дельты подавляются, `authors` пуст, `export` 409). Примечание: метаданные времени создания в журнале наружу до `reveal` не отдаются |
| Prompt injection | N/A — ИИ-функций в MVP нет |

## 4. Цена и лимиты

| Ресурс | Лимит | При превышении |
| --- | --- | --- |
| Размер WS-сообщения | 16 KiB (`LIMITS.messageBytes`) | `error { reason: "too_large" }`, закрытие сокета |
| Жёсткий `ws` `maxPayload` | 256 KiB | закрытие сокета библиотекой `ws` |
| WS-подключений на доску | 50 | `error { reason: "rate_limited" }`, закрытие сокета |
| Сообщений (`op`/`command`) на подключение | 20 / сек (скользящее окно 1 с) | `reject` / `commandResult` с `reason: "rate_limited"` (для неразбираемого флуда — `error` + закрытие) |
| Элементов в одной дельте | `entries ≤ 16`, `supersedes ≤ 64` | `error { reason: "invalid_shape" }` |
| Длина текста / названия / имени | 2000 / 200 / 50 символов | `error { reason: "invalid_shape" }` / HTTP `400` |
| `voteLimit` | 1–10 (по умолчанию 3) | HTTP `400` |

## 5. Остаточные риски

1. **Отсутствие учётных записей (`X-Guest-Id`)** — осознанный выбор MVP (REQ-002). В публичном проде потребуется либо cookie-сессия с серверным токеном (`HttpOnly; SameSite=Strict; Secure`), либо внешняя аутентификация.
2. **Нет REST rate limit** на `/api/boards` и `/api/boards/join/:linkToken` — защищаться на уровне reverse-proxy (Caddy) при деплое.
3. **Rate limit WS хранится в памяти процесса** — достаточно для одного инстанса сервера в MVP; при горизонтальном масштабировании нужно выносить в общий store.
4. **Dev-зависимости в `npm audit`** — `check:security` проверяет `--omit=dev --audit-level=high` (продакшн-зависимости); dev-уязвимости (`drizzle-kit`/`esbuild`, `vite`, `vitest`, `testcontainers`) отслеживаются отдельно при обновлении инструментов.
5. **Опциональные внешние сканеры** — `gitleaks` и `semgrep` запускаются автоматически, если присутствуют в `PATH`; в базовом окружении без них работают встроенные проверки `tools/check-security/index.mjs`.
