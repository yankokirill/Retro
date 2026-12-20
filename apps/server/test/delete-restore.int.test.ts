// T-021 — REQ-021: soft delete, restore в течение 7 дней, фоновая очистка purgeDeletedBoards.
// Контракт: docs/spec/requirements.md (REQ-021), docs/spec/protocol.md § 7,
// packages/protocol/src/rest.ts (deleteBoardRequestSchema, errorResponseSchema, GUEST_ID_HEADER).
// Postgres в Testcontainers, по образцу apps/server/test/export.int.test.ts и members.int.test.ts.
import { createSticker, dotKey, empty, merge, newClock, toWire } from "@retro/crdt";
import {
  errorResponseSchema,
  exportResponseSchema,
  getBoardResponseSchema,
  GUEST_ID_HEADER,
  joinBoardResponseSchema,
  membersResponseSchema,
} from "@retro/protocol";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import type { FastifyInstance } from "fastify";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { grantFacilitator, purgeDeletedBoards } from "../src/boards/service.js";
import * as schema from "../src/db/schema.js";
import { appendOp, saveSnapshot } from "../src/ops/log.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const SEVEN_DAYS_MS = 7 * DAY_MS;
const BASE_TIME = Date.UTC(2026, 8, 25, 12, 0, 0);

let container: StartedPostgreSqlContainer;
let pool: Pool;
let db: NodePgDatabase<typeof schema>;
let app: FastifyInstance;
let currentTime = BASE_TIME;

beforeAll(async () => {
  container = await new PostgreSqlContainer("postgres:17-alpine").start();
  pool = new Pool({ connectionString: container.getConnectionUri() });
  db = drizzle(pool, { schema });
  await migrate(db, { migrationsFolder: new URL("../drizzle", import.meta.url).pathname });
  app = buildApp({ db, now: () => currentTime });
  await app.ready();
}, 60_000);

beforeEach(() => {
  currentTime = BASE_TIME;
});

afterAll(async () => {
  await pool.end();
  await container.stop();
});

const newGuestId = () => crypto.randomUUID();
const newActorId = () => crypto.randomUUID();

interface CreateBoardBody {
  boardId: string;
  participantLink: string;
  viewerLink: string;
}

async function createBoard(guestId: string, displayName = "Владелец", voteLimit = 4) {
  const res = await app.inject({
    method: "POST",
    url: "/api/boards",
    headers: { [GUEST_ID_HEADER]: guestId },
    payload: { title: "Ретро удаление", displayName, voteLimit },
  });
  expect(res.statusCode).toBe(201);
  return res.json<CreateBoardBody>();
}

async function join(linkToken: string, guestId: string, displayName: string) {
  return app.inject({
    method: "GET",
    url: `/api/boards/join/${linkToken}?displayName=${encodeURIComponent(displayName)}`,
    headers: { [GUEST_ID_HEADER]: guestId },
  });
}

function getBoard(boardId: string, guestId: string) {
  return app.inject({
    method: "GET",
    url: `/api/boards/${boardId}`,
    headers: { [GUEST_ID_HEADER]: guestId },
  });
}

function getMembers(boardId: string, guestId: string) {
  return app.inject({
    method: "GET",
    url: `/api/boards/${boardId}/members`,
    headers: { [GUEST_ID_HEADER]: guestId },
  });
}

function getExport(boardId: string, guestId: string) {
  return app.inject({
    method: "GET",
    url: `/api/boards/${boardId}/export`,
    headers: { [GUEST_ID_HEADER]: guestId },
  });
}

function deleteBoard(boardId: string, opts: { guestId?: string; payload?: object | string } = {}) {
  return app.inject({
    method: "DELETE",
    url: `/api/boards/${boardId}`,
    headers: opts.guestId === undefined ? {} : { [GUEST_ID_HEADER]: opts.guestId },
    ...(opts.payload === undefined ? {} : { payload: opts.payload }),
  });
}

function restoreBoard(boardId: string, guestId?: string) {
  return app.inject({
    method: "POST",
    url: `/api/boards/${boardId}/restore`,
    headers: guestId === undefined ? {} : { [GUEST_ID_HEADER]: guestId },
  });
}

async function getDeletedAt(boardId: string): Promise<Date | null> {
  const res = await pool.query<{ deleted_at: Date | null }>(
    "SELECT deleted_at FROM boards WHERE id = $1",
    [boardId],
  );
  expect(res.rows).toHaveLength(1);
  return res.rows[0]?.deleted_at ?? null;
}

async function setupMembers(board: CreateBoardBody, owner: string) {
  const facilitator = newGuestId();
  const participant = newGuestId();
  const viewer = newGuestId();
  expect((await join(board.participantLink, facilitator, "Фаня")).statusCode).toBe(200);
  expect((await join(board.participantLink, participant, "Аня")).statusCode).toBe(200);
  expect((await join(board.viewerLink, viewer, "Боря")).statusCode).toBe(200);
  expect(
    await grantFacilitator(db, {
      boardId: board.boardId,
      granterGuestId: owner,
      targetGuestId: facilitator,
    }),
  ).toBe("ok");
  return { facilitator, participant, viewer };
}

async function populateChildTables(boardId: string, authorGuestId: string, text: string) {
  const clock = newClock(newActorId());
  const sticker = createSticker(empty(), clock, {
    column: "start",
    frac: "a",
    text,
    color: "yellow",
  });
  const entityId = dotKey(sticker.dot);
  const lamport = [...sticker.delta.entries.values()][0]?.stamp.lamport ?? null;
  const { seq } = await appendOp(db, {
    boardId,
    dot: sticker.dot,
    lamport,
    delta: toWire(sticker.delta),
  });
  await pool.query("INSERT INTO authors (board_id, entity_id, guest_id) VALUES ($1, $2, $3)", [
    boardId,
    entityId,
    authorGuestId,
  ]);
  await saveSnapshot(db, boardId, seq, merge(empty(), sticker.delta));
  return entityId;
}

async function countBoardRows(boardId: string) {
  const [boards, members, authors, ops, snapshots] = await Promise.all([
    pool.query<{ count: string }>("SELECT COUNT(*)::text AS count FROM boards WHERE id = $1", [
      boardId,
    ]),
    pool.query<{ count: string }>(
      "SELECT COUNT(*)::text AS count FROM members WHERE board_id = $1",
      [boardId],
    ),
    pool.query<{ count: string }>(
      "SELECT COUNT(*)::text AS count FROM authors WHERE board_id = $1",
      [boardId],
    ),
    pool.query<{ count: string }>("SELECT COUNT(*)::text AS count FROM ops WHERE board_id = $1", [
      boardId,
    ]),
    pool.query<{ count: string }>(
      "SELECT COUNT(*)::text AS count FROM snapshots WHERE board_id = $1",
      [boardId],
    ),
  ]);
  return {
    boards: Number(boards.rows[0]?.count ?? 0),
    members: Number(members.rows[0]?.count ?? 0),
    authors: Number(authors.rows[0]?.count ?? 0),
    ops: Number(ops.rows[0]?.count ?? 0),
    snapshots: Number(snapshots.rows[0]?.count ?? 0),
  };
}

describe("REQ-021: DELETE /api/boards/:boardId", () => {
  it("REQ-021: без заголовка X-Guest-Id — 400 missing_guest_id", async () => {
    const owner = newGuestId();
    const { boardId } = await createBoard(owner);
    const res = await deleteBoard(boardId, { payload: { confirm: boardId } });
    expect(res.statusCode).toBe(400);
    expect(errorResponseSchema.parse(res.json()).error).toBe("missing_guest_id");
    expect(await getDeletedAt(boardId)).toBeNull();
  });

  it("REQ-021: с невалидным (не UUID) X-Guest-Id — 400 missing_guest_id", async () => {
    const owner = newGuestId();
    const { boardId } = await createBoard(owner);
    const res = await deleteBoard(boardId, {
      guestId: "not-a-uuid",
      payload: { confirm: boardId },
    });
    expect(res.statusCode).toBe(400);
    expect(errorResponseSchema.parse(res.json()).error).toBe("missing_guest_id");
    expect(await getDeletedAt(boardId)).toBeNull();
  });

  it("REQ-021: boardId не UUID — 400 invalid_shape", async () => {
    const badId = "not-a-uuid";
    const res = await deleteBoard(badId, {
      guestId: newGuestId(),
      payload: { confirm: badId },
    });
    expect(res.statusCode).toBe(400);
    expect(errorResponseSchema.parse(res.json()).error).toBe("invalid_shape");
  });

  it("REQ-021: отсутствие тела запроса — 400 invalid_shape", async () => {
    const owner = newGuestId();
    const { boardId } = await createBoard(owner);
    const res = await deleteBoard(boardId, { guestId: owner });
    expect(res.statusCode).toBe(400);
    expect(errorResponseSchema.parse(res.json()).error).toBe("invalid_shape");
    expect(await getDeletedAt(boardId)).toBeNull();
  });

  it("REQ-021: невалидный UUID в confirm — 400 invalid_shape", async () => {
    const owner = newGuestId();
    const { boardId } = await createBoard(owner);
    const res = await deleteBoard(boardId, {
      guestId: owner,
      payload: { confirm: "not-a-uuid" },
    });
    expect(res.statusCode).toBe(400);
    expect(errorResponseSchema.parse(res.json()).error).toBe("invalid_shape");
    expect(await getDeletedAt(boardId)).toBeNull();
  });

  it("REQ-021: confirm не совпадает с boardId — 400 invalid_shape", async () => {
    const owner = newGuestId();
    const { boardId } = await createBoard(owner);
    const res = await deleteBoard(boardId, {
      guestId: owner,
      payload: { confirm: crypto.randomUUID() },
    });
    expect(res.statusCode).toBe(400);
    expect(errorResponseSchema.parse(res.json()).error).toBe("invalid_shape");
    expect(await getDeletedAt(boardId)).toBeNull();
  });

  it("REQ-021: несуществующая доска — 404 not_found", async () => {
    const missingId = crypto.randomUUID();
    const res = await deleteBoard(missingId, {
      guestId: newGuestId(),
      payload: { confirm: missingId },
    });
    expect(res.statusCode).toBe(404);
    expect(errorResponseSchema.parse(res.json()).error).toBe("not_found");
  });

  it("REQ-021: посторонний гость (не в members и не owner) — 404 not_found", async () => {
    const owner = newGuestId();
    const { boardId } = await createBoard(owner);
    const res = await deleteBoard(boardId, {
      guestId: newGuestId(),
      payload: { confirm: boardId },
    });
    expect(res.statusCode).toBe(404);
    expect(errorResponseSchema.parse(res.json()).error).toBe("not_found");
    expect(await getDeletedAt(boardId)).toBeNull();
  });

  it.each(["facilitator", "participant", "viewer"] as const)(
    "REQ-021 кр.4: участник с ролью %s получает 403 forbidden, доска не удаляется",
    async (role) => {
      const owner = newGuestId();
      const board = await createBoard(owner);
      const members = await setupMembers(board, owner);

      const res = await deleteBoard(board.boardId, {
        guestId: members[role],
        payload: { confirm: board.boardId },
      });
      expect(res.statusCode).toBe(403);
      expect(errorResponseSchema.parse(res.json()).error).toBe("forbidden");
      expect(await getDeletedAt(board.boardId)).toBeNull();
    },
  );

  it("REQ-021 кр.1: owner с confirm === boardId получает 202, в БД выставляется boards.deleted_at", async () => {
    const owner = newGuestId();
    const { boardId } = await createBoard(owner);
    const res = await deleteBoard(boardId, {
      guestId: owner,
      payload: { confirm: boardId },
    });
    expect(res.statusCode).toBe(202);
    const deletedAt = await getDeletedAt(boardId);
    expect(deletedAt).not.toBeNull();
    expect(deletedAt?.getTime()).toBe(BASE_TIME);
  });

  it("REQ-021 кр.1: повторный DELETE владельцем идемпотентен (202) и не перезаписывает deleted_at", async () => {
    const owner = newGuestId();
    const { boardId } = await createBoard(owner);

    const first = await deleteBoard(boardId, {
      guestId: owner,
      payload: { confirm: boardId },
    });
    expect(first.statusCode).toBe(202);
    const firstDeletedAt = await getDeletedAt(boardId);
    expect(firstDeletedAt?.getTime()).toBe(BASE_TIME);

    currentTime = BASE_TIME + 3 * DAY_MS;
    const second = await deleteBoard(boardId, {
      guestId: owner,
      payload: { confirm: boardId },
    });
    expect(second.statusCode).toBe(202);
    const secondDeletedAt = await getDeletedAt(boardId);
    expect(secondDeletedAt?.getTime()).toBe(firstDeletedAt?.getTime());
  });

  it("REQ-021 кр.1: после soft delete join, GET доски, members и export возвращают 404", async () => {
    const owner = newGuestId();
    const board = await createBoard(owner);
    const { participant } = await setupMembers(board, owner);
    await pool.query("UPDATE boards SET phase = 'group', reveal_seq = 0 WHERE id = $1", [
      board.boardId,
    ]);

    const del = await deleteBoard(board.boardId, {
      guestId: owner,
      payload: { confirm: board.boardId },
    });
    expect(del.statusCode).toBe(202);

    const joinParticipant = await join(board.participantLink, newGuestId(), "Новый");
    expect(joinParticipant.statusCode).toBe(404);
    expect(errorResponseSchema.parse(joinParticipant.json()).error).toBe("not_found");

    const joinViewer = await join(board.viewerLink, newGuestId(), "Зритель");
    expect(joinViewer.statusCode).toBe(404);
    expect(errorResponseSchema.parse(joinViewer.json()).error).toBe("not_found");

    for (const guestId of [owner, participant]) {
      const boardRes = await getBoard(board.boardId, guestId);
      expect(boardRes.statusCode).toBe(404);
      expect(errorResponseSchema.parse(boardRes.json()).error).toBe("not_found");

      const membersRes = await getMembers(board.boardId, guestId);
      expect(membersRes.statusCode).toBe(404);
      expect(errorResponseSchema.parse(membersRes.json()).error).toBe("not_found");

      const exportRes = await getExport(board.boardId, guestId);
      expect(exportRes.statusCode).toBe(404);
      expect(errorResponseSchema.parse(exportRes.json()).error).toBe("not_found");
    }
  });
});

describe("REQ-021: POST /api/boards/:boardId/restore", () => {
  it("REQ-021: restore без заголовка X-Guest-Id — 400 missing_guest_id", async () => {
    const owner = newGuestId();
    const { boardId } = await createBoard(owner);
    const res = await restoreBoard(boardId);
    expect(res.statusCode).toBe(400);
    expect(errorResponseSchema.parse(res.json()).error).toBe("missing_guest_id");
  });

  it("REQ-021: restore с невалидным (не UUID) X-Guest-Id — 400 missing_guest_id", async () => {
    const owner = newGuestId();
    const { boardId } = await createBoard(owner);
    const res = await restoreBoard(boardId, "not-a-uuid");
    expect(res.statusCode).toBe(400);
    expect(errorResponseSchema.parse(res.json()).error).toBe("missing_guest_id");
  });

  it("REQ-021: restore с boardId не UUID — 400 invalid_shape", async () => {
    const res = await restoreBoard("not-a-uuid", newGuestId());
    expect(res.statusCode).toBe(400);
    expect(errorResponseSchema.parse(res.json()).error).toBe("invalid_shape");
  });

  it("REQ-021: restore несуществующей доски — 404 not_found", async () => {
    const res = await restoreBoard(crypto.randomUUID(), newGuestId());
    expect(res.statusCode).toBe(404);
    expect(errorResponseSchema.parse(res.json()).error).toBe("not_found");
  });

  it("REQ-021: restore посторонним гостем (не в members и не owner) — 404 not_found", async () => {
    const owner = newGuestId();
    const { boardId } = await createBoard(owner);
    expect(
      (await deleteBoard(boardId, { guestId: owner, payload: { confirm: boardId } })).statusCode,
    ).toBe(202);

    const res = await restoreBoard(boardId, newGuestId());
    expect(res.statusCode).toBe(404);
    expect(errorResponseSchema.parse(res.json()).error).toBe("not_found");
    expect(await getDeletedAt(boardId)).not.toBeNull();
  });

  it.each(["facilitator", "participant", "viewer"] as const)(
    "REQ-021 кр.4: restore участником с ролью %s — 403 forbidden, доска остаётся удалённой",
    async (role) => {
      const owner = newGuestId();
      const board = await createBoard(owner);
      const members = await setupMembers(board, owner);
      expect(
        (
          await deleteBoard(board.boardId, {
            guestId: owner,
            payload: { confirm: board.boardId },
          })
        ).statusCode,
      ).toBe(202);

      const res = await restoreBoard(board.boardId, members[role]);
      expect(res.statusCode).toBe(403);
      expect(errorResponseSchema.parse(res.json()).error).toBe("forbidden");
      expect(await getDeletedAt(board.boardId)).not.toBeNull();
    },
  );

  it("REQ-021 кр.2: restore активной (не удалённой) доски владельцем — идемпотентно 200", async () => {
    const owner = newGuestId();
    const { boardId } = await createBoard(owner);
    const res = await restoreBoard(boardId, owner);
    expect(res.statusCode).toBe(200);
    expect(await getDeletedAt(boardId)).toBeNull();
  });

  it("REQ-021 кр.2: restore до истечения 7 дней (6 д 23 ч) возвращает 200 и прежнюю доску", async () => {
    const owner = newGuestId();
    const board = await createBoard(owner, "Оля", 6);
    const { participant } = await setupMembers(board, owner);
    await pool.query("UPDATE boards SET phase = 'group', reveal_seq = 0 WHERE id = $1", [
      board.boardId,
    ]);
    const stickerId = await populateChildTables(board.boardId, participant, "Сохранить меня");

    expect(
      (
        await deleteBoard(board.boardId, {
          guestId: owner,
          payload: { confirm: board.boardId },
        })
      ).statusCode,
    ).toBe(202);

    // 6 дней 23 часа после удаления — окно восстановления ещё открыто
    currentTime = BASE_TIME + SEVEN_DAYS_MS - 60 * 60 * 1000;
    const res = await restoreBoard(board.boardId, owner);
    expect(res.statusCode).toBe(200);
    expect(await getDeletedAt(board.boardId)).toBeNull();

    const boardRes = await getBoard(board.boardId, owner);
    expect(boardRes.statusCode).toBe(200);
    const meta = getBoardResponseSchema.parse(boardRes.json());
    expect(meta.boardId).toBe(board.boardId);
    expect(meta.phase).toBe("group");
    expect(meta.voteLimit).toBe(6);
    expect(meta.role).toBe("owner");

    const newcomer = newGuestId();
    const joinRes = await join(board.participantLink, newcomer, "Новичок");
    expect(joinRes.statusCode).toBe(200);
    expect(joinBoardResponseSchema.parse(joinRes.json())).toEqual({
      boardId: board.boardId,
      role: "participant",
    });

    const membersRes = await getMembers(board.boardId, owner);
    expect(membersRes.statusCode).toBe(200);
    expect(membersResponseSchema.parse(membersRes.json()).members).toHaveLength(5);

    const exportRes = await getExport(board.boardId, participant);
    expect(exportRes.statusCode).toBe(200);
    const exported = exportResponseSchema.parse(exportRes.json());
    expect(exported.columns.start).toEqual([
      {
        kind: "sticker",
        card: {
          id: stickerId,
          text: ["Сохранить меня"],
          author: "Аня",
          votes: 0,
        },
      },
    ]);
  });

  it("REQ-021 кр.3: restore ровно через 7 дней возвращает 410 expired и не сбрасывает deleted_at", async () => {
    const owner = newGuestId();
    const { boardId } = await createBoard(owner);
    expect(
      (await deleteBoard(boardId, { guestId: owner, payload: { confirm: boardId } })).statusCode,
    ).toBe(202);
    const originalDeletedAt = await getDeletedAt(boardId);

    currentTime = BASE_TIME + SEVEN_DAYS_MS;
    const res = await restoreBoard(boardId, owner);
    expect(res.statusCode).toBe(410);
    expect(errorResponseSchema.parse(res.json()).error).toBe("expired");
    expect((await getDeletedAt(boardId))?.getTime()).toBe(originalDeletedAt?.getTime());
  });

  it("REQ-021 кр.3: restore после 7 дней (7 д 1 ч) возвращает 410 expired и не сбрасывает deleted_at", async () => {
    const owner = newGuestId();
    const { boardId } = await createBoard(owner);
    expect(
      (await deleteBoard(boardId, { guestId: owner, payload: { confirm: boardId } })).statusCode,
    ).toBe(202);
    const originalDeletedAt = await getDeletedAt(boardId);

    currentTime = BASE_TIME + SEVEN_DAYS_MS + 60 * 60 * 1000;
    const res = await restoreBoard(boardId, owner);
    expect(res.statusCode).toBe(410);
    expect(errorResponseSchema.parse(res.json()).error).toBe("expired");
    expect((await getDeletedAt(boardId))?.getTime()).toBe(originalDeletedAt?.getTime());
  });
});

describe("REQ-021: purgeDeletedBoards", () => {
  beforeEach(async () => {
    await pool.query("DELETE FROM authors");
    await pool.query("DELETE FROM ops");
    await pool.query("DELETE FROM snapshots");
    await pool.query("DELETE FROM members");
    await pool.query("DELETE FROM boards");
  });

  it("REQ-021 кр.3: удаляет истёкшие доски со всеми дочерними строками и не трогает активные или недавние", async () => {
    const owner = newGuestId();

    const expiredBoard = await createBoard(owner);
    await populateChildTables(expiredBoard.boardId, owner, "Старый стикер");
    await setupMembers(expiredBoard, owner);
    await pool.query("UPDATE boards SET deleted_at = $1 WHERE id = $2", [
      new Date(BASE_TIME - SEVEN_DAYS_MS - DAY_MS),
      expiredBoard.boardId,
    ]);

    const recentBoard = await createBoard(owner);
    await populateChildTables(recentBoard.boardId, owner, "Недавний стикер");
    await pool.query("UPDATE boards SET deleted_at = $1 WHERE id = $2", [
      new Date(BASE_TIME - SEVEN_DAYS_MS + 60 * 60 * 1000),
      recentBoard.boardId,
    ]);

    const activeBoard = await createBoard(owner);
    await populateChildTables(activeBoard.boardId, owner, "Активный стикер");

    const beforeExpired = await countBoardRows(expiredBoard.boardId);
    expect(beforeExpired.boards).toBe(1);
    expect(beforeExpired.members).toBe(4);
    expect(beforeExpired.authors).toBe(1);
    expect(beforeExpired.ops).toBe(1);
    expect(beforeExpired.snapshots).toBe(1);

    const purged = await purgeDeletedBoards(db, () => BASE_TIME);
    expect(purged).toBe(1);

    expect(await countBoardRows(expiredBoard.boardId)).toEqual({
      boards: 0,
      members: 0,
      authors: 0,
      ops: 0,
      snapshots: 0,
    });

    const afterRecent = await countBoardRows(recentBoard.boardId);
    expect(afterRecent.boards).toBe(1);
    expect(afterRecent.members).toBe(1);
    expect(afterRecent.authors).toBe(1);
    expect(afterRecent.ops).toBe(1);
    expect(afterRecent.snapshots).toBe(1);

    const afterActive = await countBoardRows(activeBoard.boardId);
    expect(afterActive.boards).toBe(1);
    expect(afterActive.members).toBe(1);
    expect(afterActive.authors).toBe(1);
    expect(afterActive.ops).toBe(1);
    expect(afterActive.snapshots).toBe(1);
  });

  it("REQ-021 кр.3: граница ровно 7 дней — deleted_at <= now - 7 дней удаляется, на 1 мс новее остаётся", async () => {
    const owner = newGuestId();

    const exactBoundaryBoard = await createBoard(owner);
    await populateChildTables(exactBoundaryBoard.boardId, owner, "Ровно 7 дней");
    await pool.query("UPDATE boards SET deleted_at = $1 WHERE id = $2", [
      new Date(BASE_TIME - SEVEN_DAYS_MS),
      exactBoundaryBoard.boardId,
    ]);

    const oneMsYoungerBoard = await createBoard(owner);
    await populateChildTables(oneMsYoungerBoard.boardId, owner, "На 1 мс моложе");
    await pool.query("UPDATE boards SET deleted_at = $1 WHERE id = $2", [
      new Date(BASE_TIME - SEVEN_DAYS_MS + 1),
      oneMsYoungerBoard.boardId,
    ]);

    const purged = await purgeDeletedBoards(db, () => BASE_TIME);
    expect(purged).toBe(1);

    expect(await countBoardRows(exactBoundaryBoard.boardId)).toEqual({
      boards: 0,
      members: 0,
      authors: 0,
      ops: 0,
      snapshots: 0,
    });

    const kept = await countBoardRows(oneMsYoungerBoard.boardId);
    expect(kept.boards).toBe(1);
    expect(kept.authors).toBe(1);
    expect(kept.ops).toBe(1);
    expect(kept.snapshots).toBe(1);
    expect(kept.members).toBe(1);
  });

  it("REQ-021 кр.3: повторный вызов purgeDeletedBoards идемпотентен и возвращает 0", async () => {
    const owner = newGuestId();
    const expiredBoard = await createBoard(owner);
    await populateChildTables(expiredBoard.boardId, owner, "Удалить один раз");
    await pool.query("UPDATE boards SET deleted_at = $1 WHERE id = $2", [
      new Date(BASE_TIME - SEVEN_DAYS_MS),
      expiredBoard.boardId,
    ]);

    expect(await purgeDeletedBoards(db, () => BASE_TIME)).toBe(1);
    expect(await purgeDeletedBoards(db, () => BASE_TIME)).toBe(0);
  });
});
