# Протокол синхронизации и REST API

- **Статус:** первая версия, 2026-09-13 (веха В2)
- **Источники:** `docs/spec/consistency-model.md` (§ 6 реплики, § 7 правила приёма V1–V7), `docs/spec/requirements.md`
- **Реализация схем:** `packages/protocol` (zod). Схема — источник истины для формы сообщений; этот документ — для смысла и последовательности.

## 1. Транспорт и лимиты

- REST: JSON поверх HTTP, префикс `/api`.
- Синхронизация: один WebSocket на доску — `GET /api/boards/:boardId/ws`.
- Каждое WS-сообщение — JSON-объект с полем `type`. Версия протокола: `1`.
- Сервер проверяет заголовок `Origin` при установке WS-соединения.

| Лимит | Значение | Нарушение |
|---|---|---|
| размер WS-сообщения | ≤ 16 KiB | `too_large`, соединение закрывается |
| текст стикера / action item | 1–2000 символов после обрезки пробелов | `invalid_shape` |
| название группы | 1–200 символов | `invalid_shape` |
| отображаемое имя | 1–50 символов | `invalid_shape` |
| записей в одной дельте | ≤ 16 | `invalid_shape` |
| перекрытий в одной дельте | ≤ 64 | `invalid_shape` |
| `frac` | 1–64 символа `[0-9A-Za-z]` | `invalid_shape` |
| лимит голосов доски | 1–10, по умолчанию 3 | REST 400 |

## 2. Идентификаторы

| Имя | Формат | Время жизни | Кто создаёт |
|---|---|---|---|
| `guestId` | UUID | пока жив localStorage браузера (REQ-002) | клиент |
| `actorId` | UUID | одна загрузка страницы (`consistency-model.md` § 1.1) | клиент |
| `boardId` | UUID | пока доска не удалена окончательно | сервер |
| `EntityId` | `${actorId}:${counter}` | как у сущности | = dot операции создания |
| `voterToken` | непрозрачная строка | как у доски | сервер: HMAC(секрет, `boardId` + `guestId`) |
| `linkToken` | UUID | как у доски | сервер, по одному на роль `participant`/`viewer` (ADR-0007) |

**Анонимность голосов (REQ-015, кр. 5).** В поле `Vote.user` на проводе и в состоянии CRDT лежит `voterToken`, а не `guestId`. Все реплики хранят одно и то же состояние (сходимость не нарушается), но по токену нельзя узнать человека. Свой `voterToken` клиент получает в `welcome` и по нему считает свои голоса.

**Авторство стикеров (REQ-006).** Автор хранится только на сервере, в CRDT его нет. До `reveal` сервер не отправляет чужие сущности вовсе (проекция `proj_u`); после `reveal` имена авторов приходят в метаданных (`BoardMeta.authors`).

## 3. Проводной формат дельты — `WireDelta`

```ts
{
  created:    { id: EntityId, kind: "sticker" | "group" | "action" }[],
  entries:    { key: { entity, field }, dot: { actor, counter }, stamp: { lamport, actor }, value }[],
  supersedes: { key: { entity, field }, dot: { actor, counter } }[],
  votes:      { dot, user: voterToken, target: EntityId }[],
  unvotes:    { dot, target: EntityId }[],
}
```

- Массивы вместо множеств; порядок элементов не значим, повторы допустимы (слияние идемпотентно).
- Домен `value` зависит от `key.field` — таблица `consistency-model.md` § 1.4: `text`/`title` — строка, `color` — палитра, `place` — `{ column, frac }`, `group` — `EntityId | null`, `assignee` — `guestId | null`, `deleted`/`done` — boolean.
- Дельта от клиента содержит **ровно одну** операцию: все элементы несут один dot (V1, V2).

## 4. Сообщения клиент → сервер

| `type` | Поля | Смысл |
|---|---|---|
| `hello` | `protocol: 1`, `guestId`, `displayName`, `actorId`, `lastSeq: number \| null` | первое сообщение после подключения |
| `op` | `delta: WireDelta` | одна операция над доской (§ 3 `consistency-model.md`) |
| `command` | `id` (строка клиента), `command` | действие над метаданными, не CRDT (§ 3.2) |

Варианты `command`:

| `command.type` | Поля | REQ |
|---|---|---|
| `setPhase` | `phase: collect \| group \| vote \| discuss \| actions` | REQ-004 |
| `grantFacilitator` | `guestId` | REQ-003 |
| `resetVotes` | — | REQ-016 |
| `startTimer` | `seconds: 30..3600` | REQ-019 |
| `stopTimer` | — | REQ-019 |

## 5. Сообщения сервер → клиент

| `type` | Поля | Когда |
|---|---|---|
| `welcome` | `role`, `voterToken`, `meta: BoardMeta`, `snapshot: { upToSeq, state: WireDelta } \| null`, `ops: { seq, delta }[]` | ответ на `hello`; всё — уже в проекции `proj_u` |
| `ack` | `dot`, `seq` | своя операция принята (или была принята раньше — повтор: V1 для `create`/`write`/`vote`, V7 для `unvote`, ADR-0008) |
| `reject` | `dot`, `reason`, `message` | своя операция отклонена (REQ-024) |
| `op` | `seq`, `delta` | чужая принятая операция, в проекции получателя |
| `meta` | `meta: BoardMeta`, `role?` | изменились фаза, таймер или авторы; `role` — только если у получателя изменилась собственная роль (`grantFacilitator`) |
| `commandResult` | `id`, `ok`, `reason?`, `message?` | ответ на `command` |
| `error` | `reason`, `message` | фатальная ошибка; сервер закрывает соединение |

`BoardMeta`: `boardId`, `title`, `phase`, `revealed: boolean`, `voteLimit`, `timer: { endsAt: ISO-8601 } | null`, `authors: Record<EntityId, displayName>` (пусто до `reveal`).

`role`: `owner | facilitator | participant | viewer`.

### Причины отказа — `reason`

| `reason` | Правило | Пример |
|---|---|---|
| `stale_dot` | V1 | только для `create`/`write`/`vote`: счётчик не больше последнего принятого (и такого dot в журнале нет — иначе это повтор, `ack`), **или** dot несёт актора, не заявленного этим соединением в `hello` (T-010: `owner(a) = u`). Не применяется к `unvote` (ADR-0008) — см. `not_own_vote` |
| `invalid_shape` | V2 | не одна операция, не одна сущность (записи/создание на разные `entity`), значение вне домена, лимиты § 1 |
| `unknown_target` | V3 | правка несуществующей сущности |
| `unjustified_supersede` | V4 | перекрытие записи, которой нет или которая «новее» |
| `invalid_stamp` | V5 | метка не от этого актора, не растёт или слишком далеко в будущем |
| `forbidden` | V6 | роль не позволяет действие (`CLAUDE.md` § 5) |
| `wrong_phase` | V6 | действие не разрешено в текущей фазе |
| `vote_limit` | V7 | голосов уже N |
| `not_own_vote` | V7 | `unvote`: голос не существует, либо принадлежит другому `voterToken`. Повтор уже отозванного **этого же** голоса (в т.ч. отозванного `resetVotes`) — не ошибка, `ack` с `seq` той записи журнала, что его отозвала (ADR-0008) |
| `irreversible_phase` | REQ-004 | попытка вернуться в `collect` |
| `rate_limited` | В5 | превышен лимит частоты |
| `too_large` | § 1 | сообщение больше лимита |

## 6. Последовательности

**Подключение.** Клиент → `hello`. Сервер связывает `actorId` с `guestId`, считает роль, отвечает `welcome`: если `lastSeq` не задан или старше последнего снапшота — снапшот и хвост журнала, иначе только операции с `seq > lastSeq`.

**Операция.** Клиент применяет дельту локально и кладёт в очередь (`consistency-model.md` § 6) → `op`. Сервер проверяет V1–V7 по порядку; при успехе пишет в журнал, отвечает автору `ack`, остальным — `op` в их проекции. При отказе — `reject` только автору.

**Команды метаданных (T-030).** Не CRDT (`consistency-model.md` § 3.2), обрабатываются сервером в очереди доски; ответ — `commandResult` автору.
- `grantFacilitator {guestId}` (REQ-003 кр. 2–3): только `owner`, иначе `forbidden`; `guestId` не участник доски — `unknown_target`. Успех: роль цели становится `facilitator` (повтор для уже фасилитатора — `ok`, без изменений); каждому подключению цели уходит `meta` с полем `role: "facilitator"`.
- `startTimer {seconds}` (REQ-019 кр. 2): `owner`/`facilitator`, иначе `forbidden`; фаза не `discuss` — `wrong_phase`. `timer.endsAt = now + seconds` (время — порт сервера, § 7 ADR-0009); уже идущий таймер заменяется. Всем подписчикам — `meta`. Таймер только рекомендательный: по истечении сервер ничего не делает.
- `stopTimer`: те же роли; сбрасывает таймер (без таймера — `ok`, ничего не меняется), всем подписчикам — `meta`.
- `setPhase` на любую фазу, кроме `discuss`, сбрасывает таймер (в том же `meta`, что несёт новую фазу). Таймер переживает перезапуск сервера (REQ-027).

**Порядок обработки (ADR-0009).** Сервер обрабатывает сообщения одного соединения строго в порядке прихода, включая `hello`, и в общей очереди доски. `op`, пришедший сразу за `hello`, обрабатывается после `welcome`. Ответ `ack`/`reject` относится к **первой** ещё не подтверждённой дельте клиента с этим `dot` в порядке отправки: у `unvote` тот же `dot`, что у отзываемого `vote`. Клиент применяет `op`, пришедший раньше `welcome`, а не отбрасывает его. После `reject` клиент удаляет или пересобирает зависимые дельты своей очереди (ADR-0010). Ответы сервера на их прежние копии, уже отправленные, не совпадают по `dot` ни с одной дельтой очереди и игнорируются.

**Переподключение (REQ-023).** Клиент открывает соединение, шлёт `hello` с последним известным `seq` (максимум среди полученных: `seq` глобален по доскам и у клиента идёт с пропусками), **после `welcome`** отправляет очередь **в исходном порядке**. Повтор уже принятой операции даёт `ack` с исходным `seq` без повторного применения — по `(actor, counter)` для `create`/`write`/`vote` (V1), по паре `(dot отзываемого голоса, target)` в журнале для `unvote` (V7, ADR-0008: `unvote` не несёт собственного dot операции, привязки к актору соединения нет).

**Reveal (REQ-004, REQ-006).** Первый `setPhase` из `collect` делает `revealed = true`. Сервер рассылает всем `meta` с авторами и `op` с сущностями, которые получатель раньше не видел.

## 7. REST

Идентификация — заголовок `X-Guest-Id: <guestId>` (REQ-002; риск подмены принимается и разбирается на В5). Ошибки — `{ error: <код>, message }`.

| Метод и путь | Тело / ответ | Кто | REQ |
|---|---|---|---|
| `POST /api/boards` | `{ title, displayName, voteLimit? }` → `201 { boardId, participantLink, viewerLink }`; создатель сразу `owner`, ссылки — для остальных (ADR-0007) | любой гость | REQ-001 |
| `GET /api/boards/join/:linkToken?displayName=` | → `200 { boardId, role }`; `displayName` — обязательный query-параметр (у GET нет тела, отсюда query, а не body; клиент отправляет своё уже известное отображаемое имя, REQ-002 кр.1). Первый заход `guestId` по этому токену создаёт запись в `members` с этой ролью и этим именем; повторный — возвращает уже сохранённую роль без изменений, присланное имя функционально игнорируется | любой | REQ-002 |
| `GET /api/boards/:boardId` | → `200 BoardMeta` без `authors` до `reveal`; `404`, если удалена **или** у `guestId` нет записи в `members`/он не `owner` (REQ-002, кр. 8 — не через `join`, доска не «нащупывается» по `boardId`) | участник доски | REQ-002 |
| `GET /api/boards/:boardId/members` | → `200 { members: [{ guestId, displayName, role }] }` (порядок — по времени входа, владелец первым); `404`, если доски нет или у `guestId` нет записи в `members` (как у `GET /api/boards/:boardId`). Доступ: `owner`/`facilitator` — всегда (выбор цели `grantFacilitator`); остальные роли, включая `viewer`, — только после `reveal` (фаза не `collect`), до этого `403 forbidden` (имена участников нужны, чтобы показать ответственного за action item, REQ-018; до `reveal` они скрыты вместе с авторством). Обновлено в T-019 | любой участник, см. доступ | REQ-003, REQ-018 |
| `GET /api/boards/:boardId/export` | → `200 { columns, actionItems }`; `409 not_revealed` до `reveal` | любая роль | REQ-020 |
| `DELETE /api/boards/:boardId` | `{ confirm: boardId }` → `202`; `403` не владельцу | owner | REQ-021 |
| `POST /api/boards/:boardId/restore` | → `200`; `410`, если прошло 7 дней | owner | REQ-021 |

## 8. SSR без JS (`T-032`)

Публичные и итоговые маршруты, работающие без выполнения JavaScript (проверяются `npm run check:nojs`). Все HTML-ответы рендерятся чистыми функциями с обязательным экранированием пользовательских строк (`&`, `<`, `>`, `"`, `'`), не содержат `<script>` и inline-`style`, и отдаются со строгой политикой `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'`.

| Метод и путь | Ответ | Кто | REQ |
| --- | --- | --- | --- |
| `GET /` | по умолчанию `200 text/html; charset=utf-8` (описание сервиса, фазы ретро, ссылки на `/healthz`, `/robots.txt`, `/llms.txt`, пояснение про `/b/:boardId/summary`); при явном `Accept: application/json` без предпочтения HTML — `200 application/json { service, status, healthz }` (обратная совместимость В1) | любой | infra |
| `GET /robots.txt` | `200 text/plain; charset=utf-8` (`User-agent: *`, запрет `/api/` и `/b/`, разрешение `/`) | любой | infra |
| `GET /llms.txt` | `200 text/plain; charset=utf-8` (краткое описание Retro, delta-CRDT и публичных маршрутов) | любой | infra |
| `GET /b/:boardId/summary` | `200 text/html; charset=utf-8` (заголовок доски, колонки `start`/`stop`/`continue`, группы, стикеры с вариантами текста при конфликте, автором и голосами, список action items с именами ответственных); авторизация через заголовок `X-Guest-Id`, те же гейты, что у `GET /api/boards/:boardId/export`: `400` при отсутствующем/невалидном `X-Guest-Id` или `boardId`, `404` для несуществующей/удалённой доски или не участника, `409` до `reveal` (включая `owner`) | любая роль после `reveal` | REQ-020, REQ-006, REQ-002 |
