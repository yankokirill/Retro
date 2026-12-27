# Итоговый отчёт по проекту Retro

**Курс:** «Современные методы разработки программных продуктов с помощью методов ИИ» (agentic engineering, 2026)  
**Репозиторий:** https://github.com/yankokirill/Retro  
**Снимок на дату отчёта:** `main` (`4327558`, PR #51)  
**Период разработки:** 13 сентября — 27 декабря 2026 года  
**Полный хронологический лог:** [`docs/report/journal.md`](./journal.md) (101 запись, 1 553 строки)

---

## 1. Резюме

**Retro** — веб-приложение для командных ретроспектив в реальном времени. Несколько участников одновременно создают, редактируют, двигают, группируют стикеры и голосуют за них. Главная инженерная цель задания на оценку 10: **результат не зависит от порядка действий, дублей и временных разрывов сети, и это доказано машиной**, а не показано на одном примере.

### Проект в цифрах

| Метрика | Значение |
|---|---|
| Коммитов в `main` | **295** |
| Влитых Pull Request | **50** (#1–#46, #48–#51; draft PR #47 намеренно открыт как доказательство В5) |
| Объём кода (без `node_modules`, `dist`, `drizzle`) | **15 064** строк исходного кода |
| Объём тестов | **23 544** строк (в **1,56×** больше кода) |
| Документация (`docs/**/*.md`) | **5 011** строк |
| Требования (`docs/spec/requirements.md`) | **27 / 27 REQ** покрыты тестами (`check:trace`) |
| Задачи (`docs/tasks.md`) | **34** задачи (**31 `done`**, **3 `todo`** по итогам второго ревью `spec-reviewer`) |
| ADR (`docs/adr/`) | **11** принятых архитектурных решений (ADR-0001…0011) |
| Независимые ревью (`docs/review/`) | **2** полных отчёта (`2026-09-22`, `2026-12-27`) |
| Финальный CI на `main` (PR #51) | run `52164740153` — **`success`** (`3m3s`) |
| Вехи курса В1–В5 | **В1 ✅ · В2 ✅ · В3 ✅ (1 мелкий хвост в GitHub UI) · В4 ✅ · В5 ✅** |

---

## 2. Закрытие вех курса (В1–В5)

| Веха | Статус | Ключевые доказательства |
|---|---|---|
| **В1** «Продукт поднимается» | ✅ | Монорепо (`npm workspaces`, Node 24), Fastify `/healthz`, Vite + React, PostgreSQL 17 (`docker-compose.yml`), миграции Drizzle, `npm run check`, CI (`.github/workflows/ci.yml`), [`README.md`](../../README.md) (обновлён в PR #51) |
| **В2** «Намерение и спецификация» | ✅ | [`docs/brief.md`](../brief.md), [`docs/spec/requirements.md`](../spec/requirements.md) (27 REQ с Given/When/Then), [`docs/spec/consistency-model.md`](../spec/consistency-model.md) (I1–I6), [`docs/spec/protocol.md`](../spec/protocol.md), [`docs/tasks.md`](../tasks.md), `tools/check-trace`, `T-001` (CRDT MV-регистр + property-тесты) |
| **В3** «Репозиторий готов для агента» | ✅* | [`docs/architecture.md`](../architecture.md), **ADR-0001…0011**, [`AGENTS.md`](../../AGENTS.md), `.opencode/skills/`, `.opencode/agents/`, PR-шаблон, branch protection `protected: true` на `main`. *\*Хвост:* в GitHub API `required_status_checks.contexts` пока пуст — чек `check` нужно отметить галочкой в GitHub UI |
| **В4** «Проверяемость» | ✅ | Полный CRDT + `packages/client-core` + `packages/server-core` + `packages/sim` (S1–S11, 7 мутантов, регрессионные трассы), `apps/web`, `e2e/` (Playwright), экспорт, soft delete, SSR без JS + `check:nojs`, скрипт `test:prop` (PR #51), 2 отчёта `spec-reviewer` (PR #29, PR #50); новые расхождения заведены в `T-033`–`T-035` |
| **В5** «Границы и цена» | ✅ | [`docs/security/threat-model.md`](../security/threat-model.md), [`docs/security/permissions.md`](../security/permissions.md), `tools/check-perms` (20 действий / 356 проверок), `tools/check-security` (`gitleaks` + `semgrep` + `npm audit` в CI), WS-лимиты, защита Origin/CSWSH, защитные HTTP-заголовки — влито в **PR #46** (`f398d74`, CI run `51852665632`). **Доказательство падения конвейера на опасном действии:** draft **PR #47** (`demo/dangerous-action`, **не мёржить**), CI run `51858003695` — **`failure`** на `check:perms` (`resetVotes` для `participant`: `ALLOW` вместо `DENY` во всех 5 фазах) |

---

## 3. Продукт и спецификация

Retro реализует полный цикл ретроспективы по 5 фазам:

1. **`collect`** — участники пишут стикеры; чужие стикеры и их авторы **временно скрыты до `reveal`** (включая от владельца и фасилитатора).
2. **`group`** — необратимый `reveal`, стикеры видны всем, перемещение между колонками и внутри колонки, объединение в группы.
3. **`vote`** — голосование за стикеры и группы с лимитом `N` голосов на участника (обезличенный `voterToken` внутри CRDT сохраняет анонимность голосов).
4. **`discuss`** — обсуждение с рекомендательным таймером (`startTimer`/`stopTimer`, не блокирует смену фазы).
5. **`actions`** — фиксация action items с ответственным и статусом `done`, JSON-экспорт (`GET /api/boards/:boardId/export`) и SSR-сводка без JS (`GET /b/:boardId/summary`).

Ключевые документы спецификации:
- [`docs/brief.md`](../brief.md) — намерение, сценарий, решение о временной (а не постоянной) анонимности и список «Что НЕ делаем».
- [`docs/spec/requirements.md`](../spec/requirements.md) — **27 требований** (`REQ-001`…`REQ-027`) с критериями приёмки Given/When/Then.
- [`docs/spec/consistency-model.md`](../spec/consistency-model.md) — формальная модель **state-based delta-CRDT** `X = (C, E, S, V⁺, V⁻)`, метки `(lamport, actorId)`, независимость полей (§ 1.4), инварианты I1–I6 и теоремы Т1–Т7.
- [`docs/spec/protocol.md`](../spec/protocol.md) — WS-протокол, `WireDelta`, правила приёма V1–V7, 12 кодов отказа, REST-эндпоинты и SSR без JS (§ 8).
- [`docs/spec/simulator.md`](../spec/simulator.md) — модель мира/сети/сбоев, свойства S1–S11, профили, мутанты M1–M7, минимизация трасс.

### Архитектура и распределение кода

| Пакет | Назначение | Исходный код | Тесты |
|---|---|---:|---:|
| `packages/crdt` | чистое ядро CRDT (`merge`, `materialize`, `compact`, `toWire`/`fromWire`) | 4 файла / 1 329 строк | 12 файлов / 3 654 строк |
| `packages/protocol` | zod-схемы WS и REST, общие для клиента и сервера | 4 файла / 399 строк | — |
| `packages/server-core` | чистое ядро сервера (`createBoardServer`, V1–V7, `MemoryBoardStore`, порт `BoardStore`) | 17 файлов / 2 267 строк | 14 файлов / 4 743 строк |
| `packages/client-core` | чистое ядро клиента (`X_c`, очередь `P`, каскад `reject`, порт `resume`) | 5 файлов / 776 строк | 8 файлов / 1 861 строк |
| `packages/sim` | детерминированный симулятор, оракул S1–S11, мутанты M1–M7, CLI (`sim`, `sim:long`) | 26 файлов / 4 814 строк | 44 файла / 3 289 строк |
| `apps/server` | Fastify + WS + REST + SSR без JS + PostgreSQL 17 (Drizzle) | 16 файлов / 2 311 строк | 14 файлов / 6 323 строк |
| `apps/web` | React SPA (Zustand, dnd-kit, IndexedDB outbox + Web Locks) | 29 файлов / 2 013 строк | 28 файлов / 3 470 строк |
| `e2e` | Playwright e2e-тест конкурентности в 3 браузерных контекстах | 1 файл / 38 строк | 1 файл / 204 строки |
| `tools` | `check-trace`, `check-perms`, `check-security`, `check-nojs` | 4 файла / 1 117 строк | — |

### Архитектурные решения (11 ADR)

| ADR | Решение |
|---|---|
| `ADR-0001` | Монорепо на npm workspaces и TypeScript везде |
| `ADR-0002` | Собственный CRDT вместо Yjs/Automerge — чтобы доказывать свойства целиком |
| `ADR-0003` | State-based (дельта) CRDT вместо operation-based |
| `ADR-0004` | Конфликт текста — MV-регистр (все видимые варианты), а не автослияние |
| `ADR-0005` | Append-only журнал операций в PostgreSQL + периодические снапшоты |
| `ADR-0006` | `GroupView` получает поле `votes` (пробел найден при `T-003`) |
| `ADR-0007` | Отдельная ссылка-приглашение на каждую роль (`participant` / `viewer`) |
| `ADR-0008` | V1 не применяется к `unvote`; идемпотентность `unvote` — по `(dot, target)` |
| `ADR-0009` | Чистые ядра (`crdt`, `server-core`, `client-core`, `sim`) с портами и детерминированный симулятор поверх них |
| `ADR-0010` | При `reject` пересобирать зависимые дельты очереди, удалять зависимые по сущности/голосу, откатывать часы Lamport |
| `ADR-0011` | Очередь `P` переживает перезагрузку вкладки в IndexedDB тем же актором (`ClientCorePorts.resume`) |

---

## 4. Машинное доказательство сходимости и отсутствие потерь

Все автоматические проверки объединены в одну команду `npm run check`:

| Шаг | Результат последнего прогона (локально перед мержем PR #51) |
|---|---|
| `check:format` / `check:lint` (Biome) | 261/262 файла, **0 ошибок** (14 warnings, 2 infos) |
| `check:types` (`tsc -b` + все `tsconfig.test.json`) | **OK** |
| `check:trace` | **27 REQ, 34 задач (31 done), 117 тестовых файлов, 27 REQ с тестами** |
| `check:perms` | **20 действий, 356 комбинаций/инвариантов** |
| `check:security` | `secrets=327 files`, `sast=90 files`, `audit=ok`; в CI (`REQUIRE_EXTERNAL_SECURITY=1`) дополнительно **`gitleaks=ok` и `semgrep=ok`** |
| `test:unit` (включая `test:prop`) | **646 passed** (`crdt` 89, `server-core` 219, `client-core` 73, `server` 17, `web` 248) |
| `test:int` (Testcontainers PostgreSQL 17) | **10 файлов, 159 passed** |
| `test:sim` (`packages/sim`) | **42 файла, 174 passed** + `coverage.test.ts` **2 passed** |
| `check:nojs` (Testcontainers + реальный `curl`) | **`ok (/, /robots.txt, /llms.txt, /b/:id/summary)`** |

Отдельно: `npm run test:e2e` — Playwright (`e2e/tests/concurrency.spec.ts`), 3 браузерных контекста: одновременная правка и перемещение одного стикера, один контекст офлайн → одинаковый DOM после восстановления связи.

### Детерминированный симулятор (`packages/sim`)

Симулятор запускает **настоящие** ядра `server-core` и `client-core` поверх детерминированной модели сети (потери, переупорядочивание, дубли, разрывы, перезагрузки вкладок, сбои транзакций хранилища E9) в 6 профилях (`default`, `conflicts`, `chaos`, `reveal`, `votes`, `faults`). Чтобы зелёный прогон не был пустым, добавлены три мета-проверки:

- **Покрытие трудных сценариев (`coverage.test.ts`)**: тест падает, если в матрице прогонов не встретились реальные гонки (reveal при отключённом клиенте, конфликт текста, повтор `ack`, все честные причины отказа и др.).
- **7 мутантов (`M1`–`M7`)** на границах ядер/сети/хранилища (`packages/sim/src/mutants.ts`):
  - `M1` — сеть выбрасывает повторный `op` после `welcome`;
  - `M2` — сеть превращает `reject` в `ack`;
  - `M3` — сервер рассылает полную дельту вместо проекции до `reveal`;
  - `M4` — хранилище теряет идемпотентность (`findOpSeq` → `null`);
  - `M5` — неатомарная транзакция при E9 (`appendOp` фиксируется до падения `recordAuthor`);
  - `M6` — сервер не досылает скрытое после `reveal`;
  - `M7` — `opsSince` возвращает пустой хвост.
- **7 регрессионных трасс** (`packages/sim/test/regressions/M1…M7-*.json`), сжатых встроенным **`ddmin` (`--minimize`)** — например, на трассе `M7` 1 137 решений сжались до 3.

### Реальные ошибки, пойманные проверками и ревью

1. **Гонка конкурентных голосов (`T-012`)**: без FIFO-очереди на `boardId` два одновременных `vote` с разных вкладок одного участника проходили лимит (`ack×2` вместо `ack+reject`, 5/5 воспроизведений). Добавлен `board-queue.ts` (позднее встроен в `server-core`).
2. **`unvote` с чужим `actor` (`T-012`, `ADR-0008`)**: V1 ошибочно блокировал отзыв голоса из другой вкладки, а повторный `unvote` давал `not_own_vote` вместо идемпотентного `ack`.
3. **Утечка прав в `classifyAction` (`T-011`, ревью 2026-09-22)**: права проверялись только по первой записи дельты (закрыто в V2), а `createGroup`/`editGroup`/`editAction` возвращали `null` и пропускались без проверки (даже `viewer` мог создать группу — воспроизведено живьём; закрыто в `T-016`/`T-019`).
4. **Потеря зависимых дельт и разгон часов при `reject` (`T-028`, `ADR-0010`)**: без пересборки зависимых `supersedes` и отката `lamport` серия отказов блокировала клиента навсегда.
5. **Гонка `hello`/`reveal` и миграция `reveal_seq` (`T-026`, `T-024`)**: `hello` выполнялся вне очереди доски; вынос в `server-core` закрыл гонку архитектурно и сделал её прямо тестируемой.
6. **Неатомарность `appendOp`+`recordAuthor` и `resetVotes` (`T-011`, `T-012`)**: обёрнуты в `db.transaction` (проверено триггером Postgres, ломающим транзакцию).
7. **Бюджет досылки на полном `sim:long` (`seed=11, profile=chaos, 10⁴ ops`)**: первое честное падение S9 — одновременный `sendRevealCatchup` всем подписчикам (+2 837 сообщений за шаг) выбивал бюджет; исправлено в `drainBudget` (`packages/sim/src/drain.ts`).
8. **В5 — `rate_limited` как `reject` (`T-031`)**: при переподключении с очередью > 20 операций `reject { reason: "rate_limited" }` удалял ожидающие правки пользователя и запускал каскад `ADR-0010`. Исправлено на `error { reason: "rate_limited" }` + закрытие сокета + порционную отправку на клиенте (`connection.ts`) и игнорирование `rate_limited` в `processReject`.

---

## 5. Независимые проверки (`spec-reviewer`)

Два прогона независимого субагента `spec-reviewer` (правило: «проверяет не тот, кто делал», правка кода запрещена — запись только в `docs/review/`):

### Отчёт #1 — [`docs/review/2026-09-22-full-project.md`](../review/2026-09-22-full-project.md) (4 находки)

| # | Критичность | Суть | Статус |
|---|---|---|---|
| 1 | `high` | `viewer` может создать группу (`classifyAction` → `null`) и править action items | ✅ Закрыто в `T-016` (PR #36) и `T-019` (PR #37) |
| 2 | `low` | ВС-1 (`resume`) был описан в прошедшем времени до реализации `T-014` | ⚠️ Реализовано в PR #31; устарела строка в `simulator.md:393` (заведено в `T-034`) |
| 3 | `low` | Полный перебор перестановок в `convergence.test.ts` проверял `maxOps: 5` вместо `≤ 6` | ✅ Закрыто (`maxOps: 6`, 720 перестановок) |
| 4 | `low` | Устаревшие пути в `docs/security/permissions.md` | ✅ Закрыто в документе (хвост комментариев в `T-034`) |

### Отчёт #2 — [`docs/review/2026-12-27-full-project.md`](../review/2026-12-27-full-project.md) (9 расхождений, заведены в `T-033`–`T-035`)

| # | Критичность | Суть | Задача |
|---|---|---|---|
| 1 | `high` | `REQ-021` кр. 1 обещает доступ владельца к мягко удалённой доске, но код и тесты дают `404` всем | `T-033` |
| 2 | `medium` | `DELETE /api/boards/:boardId` не закрывает активные WS-соединения (следующая операция даёт `board unexpectedly not found`) | `T-033` |
| 3 | `medium` | `threat-model.md` § 2/4 всё ещё описывает per-connection лимит и `reject`/`commandResult` вместо `(boardId, guestId)` + `error` | `T-034` |
| 4 | `low` | `docs/spec/simulator.md:393` пишет «T-014, пока не начата» | `T-034` |
| 5 | `low` | В `package.json` не хватало `test:prop`, имена файлов в `consistency-model.md` § 11 | `T-034` *(скрипт `test:prop` уже добавлен в PR #51)* |
| 6 | `low` | Устаревшие комментарии в `packages/server-core/src/rules/{permissions,votes}.ts` | `T-034` |
| 7 | `low` | `AGENTS.md` § 2 обещает сортировку по голосам в `discuss`, в `BoardView.tsx` — порядок `(frac, id)` | `T-034` |
| 8 | `low` | 6 ссылок на `CLAUDE.md` в `docs/spec/requirements.md` | ✅ Исправлено в PR #51 |
| 9 | `low` | `TimerPanel.tsx` принимает только целые минуты `1..60` вместо `30..3600` с (`protocol.md` § 4) | `T-035` |

---

## 6. Границы и безопасность (В5)

- **Матрица прав** ([`docs/security/permissions.md`](../security/permissions.md)): 20 действий, 356 проверок в `tools/check-perms/index.mjs` (все 5 фаз для команд, свежесть `dist` по `tsconfig.tsbuildinfo`, сквозной `revealHiddenAuthor`, структурная проверка REST-роутов).
- **Модель угроз** ([`docs/security/threat-model.md`](../security/threat-model.md)): STRIDE по компонентам, защита от подмены `actorId` (V1), инфляции Lamport (`MAX_LAMPORT_AHEAD`), раздувания сообщений (16 KiB / `maxPayload` 256 KiB), флуда (20 ops/s на `(boardId, guestId)`, 50 подключений на доску), CSWSH (проверка `Origin`), XSS (экранирование на SSR + `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'` + реальный `curl` в `check:nojs`).
- **CI-сканеры** (`.github/workflows/ci.yml`): `gitleaks` v8.24.2, `semgrep` (`SEMGREP_SEND_METRICS=off`), `npm audit --omit=dev --audit-level=high`, проверка чистоты ядер и поиска секретов во всех 327 файлах.
- **Проверка отказа конвейера**: ветка `demo/dangerous-action` (draft **PR #47**, не мёржить) намеренно разрешает `resetVotes` для `participant` — CI run **`51858003695`** упал за `52s` именно на `check:perms`.

---

## 7. Модели, скиллы, агенты и MCP

### Использованные модели (упоминания по записям `docs/report/journal.md`)

- **Claude Sonnet 5** (122 упоминания) — основная рабочая модель на этапах В1–В4 (каркас, спецификация, `T-001`…`T-030`, симулятор, UI, `e2e`, `T-020`/`T-021`, первый `spec-reviewer`).
- **Claude Opus 5** (17 упоминаний) — архитектура и формальная модель CRDT, протокол, разбор сложных развилок (перепроверка плана `T-005`).
- **Google Gemini (`google/gemini-helium`)** (12 упоминаний, OpenCode V2) — завершение В5 (`T-031`), красный демо-PR #47, SSR и `check:nojs` (`T-032`), повторный `spec-reviewer`, закрытие В4 (PR #50, PR #51) и этот отчёт.
- **Claude Haiku 4.5** (1 упоминание) — вспомогательная задача.

### Скиллы и субагенты

Переход в середине курса с **Claude Code** (`.claude/`, архив) на **OpenCode V2** (`.opencode/`):

- **Скиллы:** `write-spec`, `spec-to-tasks`, `implement-req`, `crdt-op`, `milestone-check`, `journal`; создан, но в бою ещё не понадобился — `debug-convergence`.
- **Субагенты с урезанными правами:**
  - **`test-author`** — писал приёмочные тесты по REQ **до** реализации, не глядя в `src/` (в В2–В3 использовался в Claude Code, в `T-032` — нативно в OpenCode V2 с engine-level `permissions`);
  - **`spec-reviewer`** — два полных независимых отчёта в `docs/review/` без права правки кода;
  - **`adversary`** — описан в `.opencode/agents/adversary.md`, но в сессиях ещё не запускался (Этап 5).
- **Важный урок про среду:** в первых сессиях Claude Code скиллы и агенты `.claude/` не индексировались по имени, поэтому `test-author` запускался как `general-purpose` без хуков frontmatter (позже заработал нативно, а в OpenCode V2 границы задаются движком через `permissions` в `.opencode/agents/*.md`).
- **MCP-серверы:** **не использовались**. Собственный `tools/retro-mcp` остался в списке бонусов и не реализовывался.

---

## 8. Ручные доработки, ошибки и уроки

Самые показательные эпизоды из [`docs/report/journal.md`](./journal.md):

1. **Продуктовые развилки** (принимал человек, агент не додумывал): временная (а не постоянная) анонимность до `reveal`; две отдельные ссылки-приглашения (`ADR-0007`); `GroupView.votes` (`ADR-0006`); каскад зависимых дельт и откат часов при `reject` (`ADR-0010`); сохранение очереди в IndexedDB тем же актором (`ADR-0011`).
2. **Опасная git-команда (`2026-09-13`)**: агент случайно сделал `git reset --hard HEAD~1` без `git status` и затёр не закоммиченную правку хука; восстановлено и задокументировано, после чего в `opencode.json` для `git reset --hard` выставлено `ask`.
3. **Ошибочный план по `T-005` (`2026-09-14`)**: первая модель предложила гонять симулятор поверх реальных Fastify+Postgres; пользователь перепроверил план с Opus 5, исправил на чистые ядра (`ADR-0009`), что и обеспечило детерминизм по `seed`.
4. **Правка тестов только через `test-author` (правило 3)**: когда в `T-001` и `T-003` тесты падали из-за ошибки самого теста (повтор `dot` / старый контракт), реализация не подгонялась — ошибка возвращалась автору тестов.
5. **Оптимизация симулятора**: переработка асимптотики `n² → n·log n` (147 с → 18 с на 1 500 оп; ~89 с на 10⁴ оп) и выявление реальной ошибки формулы бюджета в `drainBudget` на 240-прогонном `sim:long`.
6. **Инфраструктурные сюрпризы**: порядок регистрации `@fastify/websocket` (ошибка avvio в `T-009`), `execFileSync("curl")` в том же процессе с Fastify блокировал event loop (`T-032`, заменено на async `execFile`), ложное срабатывание проверки свежести `dist` при инкрементальной сборке `tsc -b` (`T-031`, переключено на `tsconfig.tsbuildinfo`), два отменённых запуска `spec-reviewer` при попытке гнать полный `npm run check` внутри субагента.
7. **Ручные действия на GitHub**: первоначальное создание remote/branch protection, мерж первых PR до появления `gh` в среде.

---

## 9. Известные ограничения и что осталось (честно)

Чтобы отчёт соответствовал фактам, явно фиксируются незакрытые пункты из [`AGENTS.md`](../../AGENTS.md) § 8–9:

1. **GitHub UI (1 минута вручную):** отметить обязательный status check `check` в branch protection для `main` (`required_status_checks.contexts` сейчас пуст).
2. **Открытый техдолг по итогам ревью `2026-12-27`:** задачи `T-033` (`REQ-021` кр. 1 и закрытие WS при `DELETE`), `T-034` (актуализация `threat-model.md`, `simulator.md`, `consistency-model.md` § 11, комментариев в `rules/`), `T-035` (`TimerPanel` 30–59 с, ключи React в списках конфликтов, решение по UI-кнопкам `resetVotes`/`export`/`delete`).
3. **Неблокирующий харденинг из ревью PR #46:** сброс `opsSentInWindow` при простое в `apps/web/src/sync/connection.ts`; привязка `actorLimiters` после проверки членства в `apps/server/src/ws/gateway.ts`; пин версии `semgrep` / SHA-256 `gitleaks` / `fetch-depth: 0` в `ci.yml`.
4. **Публичный деплой и учения (Этап 6):** `Dockerfile` с приложением, Caddy (TLS), `deploy.yml` (GHCR), VPS-URL в README и документы `docs/ops/{deploy,rollback,failure-drill}.md` ещё не делались (локально поднимается Postgres через `docker-compose.yml` + `npm run dev:server`/`dev:web`, а `npm run check` проверяет стек на Testcontainers).
5. **Этап 5 (расширенные проверки):** прогон агента `adversary` с `**/test/attacks/**` и мутационное тестирование `packages/crdt` (Stryker, `check:mutation`).
6. **Бонусы (не делались):** `tools/retro-mcp`, `security/planted/`, `.github/workflows/agent-loop.yml`, ИИ-саммари с бюджетом.

---

## 10. Быстрая проверка для рецензента

```bash
git clone https://github.com/yankokirill/Retro.git
cd Retro
npm ci
npm run check          # format, lint, types, trace, perms, security, unit, int, sim, nojs
npm run test:prop      # property-тесты CRDT (fast-check)
npm run sim -- --clients=5 --ops=10000 --seed=42
npm run test:e2e       # Playwright в 3 браузерных контекстах (нужен Docker)
```

Ключевые ссылки:
- Весь журнал: [`docs/report/journal.md`](./journal.md)
- Спецификация: [`docs/brief.md`](../brief.md), [`docs/spec/requirements.md`](../spec/requirements.md), [`docs/spec/consistency-model.md`](../spec/consistency-model.md), [`docs/spec/protocol.md`](../spec/protocol.md), [`docs/spec/simulator.md`](../spec/simulator.md)
- Независимые ревью: [`docs/review/2026-09-22-full-project.md`](../review/2026-09-22-full-project.md), [`docs/review/2026-12-27-full-project.md`](../review/2026-12-27-full-project.md)
- Безопасность и доказательство падения CI: [`docs/security/threat-model.md`](../security/threat-model.md), [`docs/security/permissions.md`](../security/permissions.md), draft PR #47 (`demo/dangerous-action`, run `51858003695`)
