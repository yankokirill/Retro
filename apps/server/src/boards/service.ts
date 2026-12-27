// T-007 — создание доски, гостевая сессия, роли (REQ-001, REQ-002, REQ-003,
// ADR-0007). Функции берут `db` параметром, а не импортируют синглтон из
// `db/client.ts` — тестируемо без переменных окружения (Testcontainers
// передаёт своё подключение).
//
// T-024 (code-review PR #20, находка 3): `setPhase`/`resetVotes`/
// `getBoardPhase`/`getBoardVoteSettings` отсюда удалены — живой путь смены
// фазы и сброса голосов теперь `packages/server-core/src/handlers/
// command.ts` + `rules/board.ts` (WS `command`, ADR-0009). Держать здесь
// вторую копию той же логики значило бы дать ей молча разойтись с реальным
// поведением: правка здесь проходила бы `npm run check`, ничего не меняя
// для единственного настоящего вызывающего (`ws/gateway.ts`).

import { type CardView, type Column, materialize } from "@retro/crdt";
import type { ExportResponse, Role } from "@retro/protocol";
import { resolveRole } from "@retro/server-core";
import { and, asc, eq, inArray, isNull, lte, or } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type * as schema from "../db/schema.js";
import { authors, boards, members, ops, snapshots } from "../db/schema.js";
import type { BoardSummary } from "../ssr/html.js";
import { authorsDisplayNames } from "../ops/authors.js";
import { replayFromSnapshot } from "../ops/log.js";

export type Db = NodePgDatabase<typeof schema>;

export interface CreateBoardParams {
  readonly title: string;
  readonly displayName: string;
  /** Уже применён вызывающим слоем `LIMITS.voteLimit.default`, если не задан клиентом. */
  readonly voteLimit: number;
  readonly ownerId: string;
}

export interface CreateBoardResult {
  readonly boardId: string;
  readonly participantLink: string;
  readonly viewerLink: string;
}

/**
 * REQ-001. Создаёт доску и сразу заносит создателя в `members` с ролью
 * `owner` (REQ-003, кр. 1) — отдельной операции присоединения ему не нужно.
 */
export async function createBoard(db: Db, params: CreateBoardParams): Promise<CreateBoardResult> {
  const [board] = await db
    .insert(boards)
    .values({
      title: params.title,
      settings: { voteLimit: params.voteLimit },
      ownerId: params.ownerId,
    })
    .returning({
      id: boards.id,
      participantLinkToken: boards.participantLinkToken,
      viewerLinkToken: boards.viewerLinkToken,
    });
  if (!board) throw new Error("createBoard: insert returned no row");

  await db.insert(members).values({
    boardId: board.id,
    userId: params.ownerId,
    role: "owner",
    displayName: params.displayName,
  });

  return {
    boardId: board.id,
    participantLink: board.participantLinkToken,
    viewerLink: board.viewerLinkToken,
  };
}

export interface JoinByLinkParams {
  readonly linkToken: string;
  readonly guestId: string;
  readonly displayName: string;
}

export interface JoinByLinkResult {
  readonly boardId: string;
  readonly role: Role;
}

/**
 * ADR-0007, REQ-002 (кр. 5–7). `null` — токен не соответствует ни одной
 * доске, либо доска удалена. Гость с уже существующей записью в `members`
 * получает эту существующую роль — токен не пересчитывает её задним числом.
 * `onConflictDoNothing` + повторное чтение делает первый заход race-safe:
 * при двух одновременных запросах одного гостя выигрывает только один
 * insert, второй читает уже вставленную роль, а не дублирует запись.
 */
export async function joinByLink(
  db: Db,
  params: JoinByLinkParams,
): Promise<JoinByLinkResult | null> {
  const [board] = await db
    .select({
      id: boards.id,
      participantLinkToken: boards.participantLinkToken,
      viewerLinkToken: boards.viewerLinkToken,
    })
    .from(boards)
    .where(
      and(
        or(
          eq(boards.participantLinkToken, params.linkToken),
          eq(boards.viewerLinkToken, params.linkToken),
        ),
        isNull(boards.deletedAt),
      ),
    );
  if (!board) return null;

  const role: Role = board.participantLinkToken === params.linkToken ? "participant" : "viewer";

  const [inserted] = await db
    .insert(members)
    .values({ boardId: board.id, userId: params.guestId, role, displayName: params.displayName })
    .onConflictDoNothing({ target: [members.boardId, members.userId] })
    .returning({ role: members.role });
  if (inserted) return { boardId: board.id, role: inserted.role as Role };

  const [existing] = await db
    .select({ role: members.role })
    .from(members)
    .where(and(eq(members.boardId, board.id), eq(members.userId, params.guestId)));
  if (!existing) throw new Error("joinByLink: membership missing after insert conflict");
  return { boardId: board.id, role: existing.role as Role };
}

export interface GetBoardForGuestParams {
  readonly boardId: string;
  readonly guestId: string;
}

export interface BoardForGuest {
  readonly boardId: string;
  readonly title: string;
  readonly phase: string;
  readonly revealed: boolean;
  /** T-026, ВС-2(б): seq доски на момент reveal; `null`, пока `collect`. */
  readonly revealSeq: number | null;
  readonly voteLimit: number;
  readonly timer: { readonly endsAt: string } | null;
  readonly authors: Record<string, string>;
  readonly role: Role;
}

/**
 * REQ-002 (кр. 8). `null` — доска не существует, удалена, либо `guestId` не
 * `owner` и не встречается в `members` (не через `join` — доска не
 * «нащупывается» по голому `boardId`). REST-слой превращает `null` в `404`.
 * `revealed` (T-013, REQ-004 кр.1): доска раскрыта ⇔ текущая фаза не
 * `collect` — тот же аргумент по индукции, что и `irreversible_phase` в
 * `rules/board.ts` `checkSetPhase` (@retro/server-core, T-024, живой путь
 * смены фазы — `handlers/command.ts`): вернуться в `collect` нельзя, значит
 * любая другая фаза доказывает, что доска его уже покинула. `authors` —
 * пусто до reveal (REQ-006), после — из `authorsDisplayNames` (T-013, `ops/authors.ts`).
 * `timer` — из `boards.timer_ends_at` (T-030, REQ-027).
 */
export async function getBoardForGuest(
  db: Db,
  params: GetBoardForGuestParams,
): Promise<BoardForGuest | null> {
  const [board] = await db
    .select()
    .from(boards)
    .where(and(eq(boards.id, params.boardId), isNull(boards.deletedAt)));
  if (!board) return null;

  let memberRole: Role | null = null;
  if (board.ownerId !== params.guestId) {
    const [member] = await db
      .select({ role: members.role })
      .from(members)
      .where(and(eq(members.boardId, board.id), eq(members.userId, params.guestId)));
    memberRole = (member?.role as Role | undefined) ?? null;
  }
  const role = resolveRole({ ownerId: board.ownerId, guestId: params.guestId, memberRole });
  if (!role) return null;

  const revealed = board.phase !== "collect";

  return {
    boardId: board.id,
    title: board.title,
    phase: board.phase,
    revealed,
    revealSeq: board.revealSeq,
    voteLimit: board.settings.voteLimit,
    timer: board.timerEndsAt ? { endsAt: board.timerEndsAt.toISOString() } : null,
    authors: revealed ? await authorsDisplayNames(db, board.id) : {},
    role,
  };
}

export type ListMembersResult =
  | {
      readonly kind: "ok";
      readonly members: { guestId: string; displayName: string; role: Role }[];
    }
  | { readonly kind: "not_found" }
  | { readonly kind: "forbidden" };

/**
 * T-018, `protocol.md` § 7. `not_found` — как у `getBoardForGuest` (доски нет или гость не участник);
 * `forbidden` — до `reveal` список видят только `owner`/`facilitator` (`protocol.md` § 7). Порядок — по времени входа, затем по `guestId`.
 */
export async function listMembers(
  db: Db,
  params: GetBoardForGuestParams,
): Promise<ListMembersResult> {
  const [board] = await db
    .select({ ownerId: boards.ownerId, phase: boards.phase })
    .from(boards)
    .where(and(eq(boards.id, params.boardId), isNull(boards.deletedAt)));
  if (!board) return { kind: "not_found" };

  const rows = await db
    .select({
      guestId: members.userId,
      displayName: members.displayName,
      role: members.role,
    })
    .from(members)
    .where(eq(members.boardId, params.boardId))
    .orderBy(asc(members.joinedAt), asc(members.userId));

  const own = rows.find((row) => row.guestId === params.guestId);
  const role = resolveRole({
    ownerId: board.ownerId,
    guestId: params.guestId,
    memberRole: (own?.role as Role | undefined) ?? null,
  });
  if (!role) return { kind: "not_found" };
  // `protocol.md` § 7 (T-019): остальным — только после reveal, до него имена скрыты вместе с авторством.
  if (role !== "owner" && role !== "facilitator" && board.phase === "collect") {
    return { kind: "forbidden" };
  }
  return { kind: "ok", members: rows.map((row) => ({ ...row, role: row.role as Role })) };
}

export type GrantFacilitatorResult = "ok" | "not_owner" | "target_not_member";

export interface GrantFacilitatorParams {
  readonly boardId: string;
  readonly granterGuestId: string;
  readonly targetGuestId: string;
}

/**
 * REQ-003 (кр. 2–3). Внутренняя функция — без REST/WS-обёртки в T-007: по
 * `docs/spec/protocol.md` § 4 `grantFacilitator` — WS `command`, канал
 * появится в T-009/T-011. Уже реализована и протестирована, чтобы тот
 * обработчик был тонкой обёрткой над этой функцией.
 */
export async function grantFacilitator(
  db: Db,
  params: GrantFacilitatorParams,
): Promise<GrantFacilitatorResult> {
  const [board] = await db
    .select({ ownerId: boards.ownerId })
    .from(boards)
    .where(and(eq(boards.id, params.boardId), isNull(boards.deletedAt)));
  if (!board || board.ownerId !== params.granterGuestId) return "not_owner";

  const [target] = await db
    .select({ role: members.role })
    .from(members)
    .where(and(eq(members.boardId, params.boardId), eq(members.userId, params.targetGuestId)));
  if (!target) return "target_not_member";

  await db
    .update(members)
    .set({ role: "facilitator" })
    .where(and(eq(members.boardId, params.boardId), eq(members.userId, params.targetGuestId)));

  return "ok";
}

export type ExportBoardResult =
  | { readonly kind: "ok"; readonly data: ExportResponse }
  | { readonly kind: "not_found" }
  | { readonly kind: "not_revealed" };

const EXPORT_COLUMNS: readonly Column[] = ["start", "stop", "continue"];

function toExportCard(card: CardView, authorNames: Record<string, string>) {
  const author = authorNames[card.id];
  if (!author) {
    throw new Error(`exportBoard: missing author displayName for sticker ${card.id}`);
  }
  return {
    id: card.id,
    text: [...card.text],
    author,
    votes: card.votes,
  };
}

/**
 * T-020, REQ-020, `protocol.md` § 7. Экспорт снимка `materialize` на момент
 * запроса для любого участника доски (включая `viewer`) после `reveal`.
 * До `reveal` (`phase === "collect"`) — `not_revealed` (409). Не участник
 * или удалённая/несуществующая доска — `not_found` (404, как в
 * `getBoardForGuest`, REQ-002 кр. 8).
 */
export async function exportBoard(
  db: Db,
  params: GetBoardForGuestParams,
): Promise<ExportBoardResult> {
  const [board] = await db
    .select({ id: boards.id, ownerId: boards.ownerId, phase: boards.phase })
    .from(boards)
    .where(and(eq(boards.id, params.boardId), isNull(boards.deletedAt)));
  if (!board) return { kind: "not_found" };

  let memberRole: Role | null = null;
  if (board.ownerId !== params.guestId) {
    const [member] = await db
      .select({ role: members.role })
      .from(members)
      .where(and(eq(members.boardId, board.id), eq(members.userId, params.guestId)));
    memberRole = (member?.role as Role | undefined) ?? null;
  }
  const role = resolveRole({ ownerId: board.ownerId, guestId: params.guestId, memberRole });
  if (!role) return { kind: "not_found" };

  if (board.phase === "collect") return { kind: "not_revealed" };

  const [{ state }, authorNames] = await Promise.all([
    replayFromSnapshot(db, board.id),
    authorsDisplayNames(db, board.id),
  ]);
  const view = materialize(state);

  const columns: ExportResponse["columns"] = {
    start: [],
    stop: [],
    continue: [],
  };
  for (const column of EXPORT_COLUMNS) {
    columns[column] = (view.columns.get(column) ?? []).map((item) => {
      if ("cards" in item) {
        return {
          kind: "group" as const,
          id: item.id,
          title: [...item.title],
          votes: item.votes,
          cards: item.cards.map((card) => toExportCard(card, authorNames)),
        };
      }
      return {
        kind: "sticker" as const,
        card: toExportCard(item, authorNames),
      };
    });
  }

  const actionItems: ExportResponse["actionItems"] = view.actions.map((action) => ({
    id: action.id,
    text: [...action.text],
    assignee: action.assignee,
    done: action.done,
  }));

  return { kind: "ok", data: { columns, actionItems } };
}

export type BoardSummaryResult =
  | { readonly kind: "ok"; readonly data: BoardSummary }
  | { readonly kind: "not_found" }
  | { readonly kind: "not_revealed" };

/**
 * T-032 — данные для SSR-сводки `GET /b/:boardId/summary`. Переиспользует
 * `exportBoard`, чтобы сохранить единые гейты доступа (404 не участнику или
 * удалённой доске, 409 до `reveal`, доступ для всех ролей после `reveal`).
 */
export async function getBoardSummary(
  db: Db,
  params: GetBoardForGuestParams,
): Promise<BoardSummaryResult> {
  const exported = await exportBoard(db, params);
  if (exported.kind !== "ok") return exported;

  const [[board], memberRows] = await Promise.all([
    db.select({ title: boards.title }).from(boards).where(eq(boards.id, params.boardId)),
    db
      .select({ userId: members.userId, displayName: members.displayName })
      .from(members)
      .where(eq(members.boardId, params.boardId)),
  ]);
  if (!board) return { kind: "not_found" };

  const memberNames: Record<string, string> = {};
  for (const row of memberRows) {
    memberNames[row.userId] = row.displayName;
  }

  return {
    kind: "ok",
    data: {
      title: board.title,
      columns: exported.data.columns,
      actionItems: exported.data.actionItems,
      memberNames,
    },
  };
}

/** Срок хранения мягко удалённой доски до окончательного удаления (REQ-021 кр. 2–3). */
export const BOARD_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export interface BoardLifecycleParams {
  readonly boardId: string;
  readonly guestId: string;
  readonly now: () => number;
}

export type DeleteBoardResult =
  | { readonly kind: "ok" }
  | { readonly kind: "not_found" }
  | { readonly kind: "forbidden" };

export type RestoreBoardResult =
  | { readonly kind: "ok" }
  | { readonly kind: "not_found" }
  | { readonly kind: "forbidden" }
  | { readonly kind: "expired" };

async function resolveBoardRoleIncludingDeleted(
  db: Db,
  boardId: string,
  guestId: string,
): Promise<{ readonly deletedAt: Date | null; readonly role: Role | null } | null> {
  const [board] = await db
    .select({ ownerId: boards.ownerId, deletedAt: boards.deletedAt })
    .from(boards)
    .where(eq(boards.id, boardId));
  if (!board) return null;

  let memberRole: Role | null = null;
  if (board.ownerId !== guestId) {
    const [member] = await db
      .select({ role: members.role })
      .from(members)
      .where(and(eq(members.boardId, boardId), eq(members.userId, guestId)));
    memberRole = (member?.role as Role | undefined) ?? null;
  }
  const role = resolveRole({ ownerId: board.ownerId, guestId, memberRole });
  return { deletedAt: board.deletedAt, role };
}

/**
 * T-021, REQ-021 (кр. 1, 4), `protocol.md` § 7. Мягкое удаление доски
 * владельцем. Повторный вызов владельцем идемпотентен и не сдвигает `deletedAt`.
 * Посторонний (не участник) получает `not_found` (REQ-002 кр. 8), участник с
 * другой ролью — `forbidden` (403).
 */
export async function deleteBoard(
  db: Db,
  params: BoardLifecycleParams,
): Promise<DeleteBoardResult> {
  const found = await resolveBoardRoleIncludingDeleted(db, params.boardId, params.guestId);
  if (!found?.role) return { kind: "not_found" };
  if (found.role !== "owner") return { kind: "forbidden" };

  if (found.deletedAt === null) {
    await db
      .update(boards)
      .set({ deletedAt: new Date(params.now()) })
      .where(and(eq(boards.id, params.boardId), isNull(boards.deletedAt)));
  }
  return { kind: "ok" };
}

/**
 * T-021, REQ-021 (кр. 2–4), `protocol.md` § 7. Восстановление мягко удалённой
 * доски владельцем в пределах 7 дней. Повторный вызов для активной доски
 * идемпотентен (`ok`). Если прошло >= 7 дней — `expired` (410).
 */
export async function restoreBoard(
  db: Db,
  params: BoardLifecycleParams,
): Promise<RestoreBoardResult> {
  const found = await resolveBoardRoleIncludingDeleted(db, params.boardId, params.guestId);
  if (!found?.role) return { kind: "not_found" };
  if (found.role !== "owner") return { kind: "forbidden" };

  if (found.deletedAt === null) return { kind: "ok" };
  if (params.now() - found.deletedAt.getTime() >= BOARD_RETENTION_MS) {
    return { kind: "expired" };
  }

  await db.update(boards).set({ deletedAt: null }).where(eq(boards.id, params.boardId));
  return { kind: "ok" };
}

/**
 * T-021, REQ-021 (кр. 3). Окончательно удаляет доски с `deleted_at <= now - 7 дней`
 * и все их дочерние строки (`authors`, `ops`, `snapshots`, `members`) в одной
 * транзакции (внешние ключи в миграциях созданы с `ON DELETE no action`).
 */
export async function purgeDeletedBoards(db: Db, now: () => number): Promise<number> {
  const cutoff = new Date(now() - BOARD_RETENTION_MS);
  return db.transaction(async (tx) => {
    const expired = await tx
      .select({ id: boards.id })
      .from(boards)
      .where(lte(boards.deletedAt, cutoff));
    if (expired.length === 0) return 0;

    const ids = expired.map((row) => row.id);
    await tx.delete(authors).where(inArray(authors.boardId, ids));
    await tx.delete(ops).where(inArray(ops.boardId, ids));
    await tx.delete(snapshots).where(inArray(snapshots.boardId, ids));
    await tx.delete(members).where(inArray(members.boardId, ids));
    await tx.delete(boards).where(inArray(boards.id, ids));
    return ids.length;
  });
}
