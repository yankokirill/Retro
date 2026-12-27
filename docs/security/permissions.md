# Матрица прав

- **Статус:** актуально для вехи В5 (сверяется машиной через `npm run check:perms` / `tools/check-perms/index.mjs`)
- **Источники:** `docs/spec/requirements.md`, `docs/spec/protocol.md`, `docs/spec/consistency-model.md` § 7 (V6, V7), `AGENTS.md` § 5
- **Реализация:**
  - операции CRDT (V6): `packages/server-core/src/rules/permissions.ts` (`classifyAction`, `checkPermission`);
  - голоса (V7): `packages/server-core/src/rules/votes.ts` (`checkVotePermission`, `checkVoteLimit`, `checkVoteOwnership`);
  - команды метаданных доски: `packages/server-core/src/rules/board.ts` (`resolveRole`, `checkSetPhase`, `checkResetVotes`) и `packages/server-core/src/handlers/command.ts` (`handleGrantFacilitator`, `handleTimer`);
  - видимость авторов до `reveal`: `packages/server-core/src/rules/visibility.ts` (`projectVisible`, `projectHidden`), `packages/server-core/src/handlers/hello.ts`, `packages/server-core/src/handlers/op.ts`, `packages/server-core/src/handlers/command.ts`;
  - REST-эндпоинты: `apps/server/src/app.ts` и `apps/server/src/boards/service.ts` (`listMembers`, `exportBoard`, `deleteBoard`, `restoreBoard`).

## Роли

- `owner` — создатель доски (`boards.owner_id`). Единственная роль, которой доступны `grantFacilitator`, `deleteBoard` и `restoreBoard`.
- `facilitator` — назначается владельцем (REQ-003). В остальном совпадает с `owner`.
- `participant` — ограничена фазой и (для правки стикера и перемещения в `collect`) владением сущностью.
- `viewer` — только чтение. Ни одна мутация доски или команда ей не разрешена.

## Машинно-проверяемая матрица

Блок между маркерами парсится `tools/check-perms/index.mjs` и проверяется против реальных функций и обработчиков `@retro/server-core` по всем сочетаниям `роль × фаза × владение`.

Формат ячеек: `deny` | `any` | `phase:a,b` | `phase:a,b;own` | `phase:collect(own),group`.

<!-- PERMS_MATRIX_START -->
| action | kind | owner | facilitator | participant | viewer |
| --- | --- | --- | --- | --- | --- |
| createSticker | crdt | any | any | phase:collect,group | deny |
| createAction | crdt | any | any | phase:discuss,actions | deny |
| editAction | crdt | any | any | phase:discuss,actions | deny |
| editSticker | crdt | any | any | phase:collect,group;own | deny |
| moveSticker | crdt | any | any | phase:collect(own),group | deny |
| assignGroup | crdt | any | any | phase:group | deny |
| createGroup | crdt | any | any | phase:group | deny |
| editGroup | crdt | any | any | phase:group | deny |
| vote | vote | any | any | phase:vote | deny |
| unvote | vote | any | any | phase:vote | deny |
| setPhase | command | any | any | deny | deny |
| resetVotes | command | any | any | deny | deny |
| grantFacilitator | command | any | deny | deny | deny |
| startTimer | command | phase:discuss | phase:discuss | deny | deny |
| stopTimer | command | any | any | deny | deny |
| revealHiddenAuthor | invariant | deny | deny | deny | deny |
| export | rest | phase:group,vote,discuss,actions | phase:group,vote,discuss,actions | phase:group,vote,discuss,actions | phase:group,vote,discuss,actions |
| listMembers | rest | any | any | phase:group,vote,discuss,actions | phase:group,vote,discuss,actions |
| deleteBoard | rest | any | deny | deny | deny |
| restoreBoard | rest | any | deny | deny | deny |
<!-- PERMS_MATRIX_END -->

## Пояснения и причины отказа

Причины отказа (`docs/spec/protocol.md` § 5):

- роль не позволяет действие в принципе (`viewer` — на любую мутацию; `participant` — на `setPhase`, `resetVotes`, `grantFacilitator`, `startTimer`, `stopTimer`; `facilitator` — на `grantFacilitator`, `deleteBoard`, `restoreBoard`) → `forbidden`;
- роль позволяет действие, но не в текущей фазе → `wrong_phase`;
- `participant` правит чужой стикер или перемещает чужой стикер в фазе `collect` → `forbidden`;
- попытка вернуть фазу в `collect` после ухода из неё (необратимость `reveal`, REQ-004 кр. 2) → `irreversible_phase`.

Дополнительные инварианты, проверяемые вне простой таблицы `роль × фаза`:

- **«Свой стикер»** — автор записывается один раз на сервере при создании (`apps/server/src/ops/authors.ts`, таблица `authors`). CRDT-состояние авторства не несёт (`protocol.md` § 2).
- **Голоса (V7)** — `checkVoteLimit` проверяет лимит `voteLimit` активных голосов на `voterToken` **и** совпадение `WireDelta.votes[0].user` с `voterToken` соединения; `checkVoteOwnership` проверяет, что `unvote` отзывает существующий активный голос этого же `voterToken` (ADR-0008).
- **Раскрытие автора скрытого стикера до `reveal`** — запрещено всем, включая `owner`: `projectVisible` фильтрует чужие стикеры из `welcome` и живой рассылки в фазе `collect`, `BoardMeta.authors` пуст до `reveal`, `GET /api/boards/:boardId/export` и SSR `GET /b/:boardId/summary` возвращают `409 not_revealed` (HTML для `/summary`), `GET /api/boards/:boardId/members` возвращает `403` для `participant`/`viewer` до `reveal`.
- **SSR-итоги (`GET /b/:boardId/summary`)** — переиспользуют гейт `exportBoard` (те же проверки `400` без/с невалидным `X-Guest-Id`, `404` не участнику или для удалённой доски, `409` до `reveal`, `200` для любой роли после `reveal`). HTML экранирует все пользовательские строки и отдаётся с `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'`.
- **Удаление/восстановление доски (REQ-021)** — `DELETE /api/boards/:boardId` требует подтверждение `{ confirm: boardId }`; soft delete на 7 дней, затем фоновая очистка `purgeDeletedBoards`. Постороннему (не участнику) все REST-эндпоинты доски возвращают `404` (доска не «нащупывается» по `boardId`, ADR-0007).
