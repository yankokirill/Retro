// T-020 — REQ-020 (кр. 1, кр. 2): GET /api/boards/:boardId/export.
// Контракт: docs/spec/requirements.md (REQ-020), docs/spec/protocol.md § 7,
// packages/protocol/src/rest.ts (exportResponseSchema, GUEST_ID_HEADER).
// Postgres в Testcontainers, по образцу apps/server/test/members.int.test.ts.
import {
  assign,
  type Clock,
  type Color,
  type Column,
  createAction,
  createGroup,
  createSticker,
  type Delta,
  deleteEntity,
  dotKey,
  editText,
  empty,
  merge,
  newClock,
  type OpResult,
  setDone,
  setGroup,
  type State,
  toWire,
  unvote,
  vote,
} from "@retro/crdt";
import {
  errorResponseSchema,
  exportResponseSchema,
  GUEST_ID_HEADER,
  type Phase,
  type ServerMessage,
} from "@retro/protocol";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import type { FastifyInstance } from "fastify";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { WebSocket } from "ws";
import { buildApp } from "../src/app.js";
import { grantFacilitator } from "../src/boards/service.js";
import * as schema from "../src/db/schema.js";
import { appendOp, saveSnapshot } from "../src/ops/log.js";

let container: StartedPostgreSqlContainer;
let pool: Pool;
let db: NodePgDatabase<typeof schema>;
let app: FastifyInstance;

beforeAll(async () => {
  container = await new PostgreSqlContainer("postgres:17-alpine").start();
  pool = new Pool({ connectionString: container.getConnectionUri() });
  db = drizzle(pool, { schema });
  await migrate(db, { migrationsFolder: new URL("../drizzle", import.meta.url).pathname });
  app = buildApp({ db, voterTokenSecret: "test-export-secret" });
  await app.ready();
}, 60_000);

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

async function createBoard(guestId: string, displayName = "Владелец", voteLimit = 5) {
  const res = await app.inject({
    method: "POST",
    url: "/api/boards",
    headers: { [GUEST_ID_HEADER]: guestId },
    payload: { title: "Ретро экспорт", displayName, voteLimit },
  });
  expect(res.statusCode).toBe(201);
  return res.json<CreateBoardBody>();
}

async function join(linkToken: string, guestId: string, displayName: string) {
  const res = await app.inject({
    method: "GET",
    url: `/api/boards/join/${linkToken}?displayName=${encodeURIComponent(displayName)}`,
    headers: { [GUEST_ID_HEADER]: guestId },
  });
  expect(res.statusCode).toBe(200);
  return res;
}

function getExport(boardId: string, guestId?: string) {
  return app.inject({
    method: "GET",
    url: `/api/boards/${boardId}/export`,
    headers: guestId === undefined ? {} : { [GUEST_ID_HEADER]: guestId },
  });
}

function messageReader(ws: WebSocket) {
  const queue: ServerMessage[] = [];
  const waiters: Array<(msg: ServerMessage) => void> = [];

  ws.on("message", (data) => {
    const msg = JSON.parse(data.toString()) as ServerMessage;
    const waiter = waiters.shift();
    if (waiter) waiter(msg);
    else queue.push(msg);
  });

  return {
    async next(): Promise<ServerMessage> {
      const queued = queue.shift();
      if (queued) return queued;
      return new Promise((resolve) => waiters.push(resolve));
    },
  };
}

interface WsClient {
  ws: WebSocket;
  reader: ReturnType<typeof messageReader>;
  voterToken: string;
  clock: Clock;
  close: () => void;
}

async function openClient(
  boardId: string,
  guestId: string,
  displayName: string,
): Promise<WsClient> {
  const ws = await app.injectWS(`/api/boards/${boardId}/ws`);
  const reader = messageReader(ws);
  const actorId = newActorId();
  ws.send(
    JSON.stringify({
      type: "hello",
      protocol: 1,
      guestId,
      displayName,
      actorId,
      lastSeq: null,
    }),
  );
  const welcome = await reader.next();
  if (welcome.type !== "welcome") {
    throw new Error(`Expected welcome, got ${welcome.type}`);
  }
  return {
    ws,
    reader,
    voterToken: welcome.voterToken,
    clock: newClock(actorId),
    close: () => ws.close(),
  };
}

async function sendOp(client: WsClient, delta: Delta): Promise<number> {
  client.ws.send(JSON.stringify({ type: "op", delta: toWire(delta) }));
  for (;;) {
    const msg = await client.reader.next();
    if (msg.type === "ack") return msg.seq;
    if (msg.type === "reject") {
      throw new Error(`Unexpected reject: ${msg.reason} (${msg.message})`);
    }
    if (msg.type === "op" || msg.type === "meta") continue;
    throw new Error(`Unexpected message while waiting for ack: ${msg.type}`);
  }
}

async function setPhase(client: WsClient, phase: Phase, cmdId = `phase-${phase}`) {
  client.ws.send(
    JSON.stringify({
      type: "command",
      id: cmdId,
      command: { type: "setPhase", phase },
    }),
  );
  let gotResult = false;
  let gotMeta = false;
  while (!gotResult || !gotMeta) {
    const msg = await client.reader.next();
    if (msg.type === "commandResult" && msg.id === cmdId) {
      if (!msg.ok) {
        throw new Error(`setPhase(${phase}) failed: ${msg.reason} (${msg.message})`);
      }
      gotResult = true;
      continue;
    }
    if (msg.type === "meta" && msg.meta.phase === phase) {
      gotMeta = true;
      continue;
    }
    if (msg.type === "op" || msg.type === "meta") continue;
    throw new Error(`Unexpected message while waiting for setPhase(${phase}): ${msg.type}`);
  }
}

async function appendWithDot(
  boardId: string,
  delta: State,
  dot: { actor: string; counter: number },
) {
  const lamport = [...delta.entries.values()][0]?.stamp.lamport ?? null;
  return appendOp(db, { boardId, dot, lamport, delta: toWire(delta) });
}

describe("REQ-020: GET /api/boards/:boardId/export", () => {
  it("REQ-020: без заголовка X-Guest-Id — 400 missing_guest_id", async () => {
    const owner = newGuestId();
    const { boardId } = await createBoard(owner);
    const res = await getExport(boardId);
    expect(res.statusCode).toBe(400);
    expect(errorResponseSchema.parse(res.json()).error).toBe("missing_guest_id");
  });

  it("REQ-020: с невалидным (не UUID) X-Guest-Id — 400 missing_guest_id", async () => {
    const owner = newGuestId();
    const { boardId } = await createBoard(owner);
    const res = await getExport(boardId, "not-a-uuid");
    expect(res.statusCode).toBe(400);
    expect(errorResponseSchema.parse(res.json()).error).toBe("missing_guest_id");
  });

  it("REQ-020: boardId не UUID — 400 invalid_shape", async () => {
    const res = await getExport("not-a-uuid", newGuestId());
    expect(res.statusCode).toBe(400);
    expect(errorResponseSchema.parse(res.json()).error).toBe("invalid_shape");
  });

  it("REQ-020: несуществующая доска — 404 not_found", async () => {
    const res = await getExport(crypto.randomUUID(), newGuestId());
    expect(res.statusCode).toBe(404);
    expect(errorResponseSchema.parse(res.json()).error).toBe("not_found");
  });

  it("REQ-020: удалённая доска (deletedAt != null) — 404 not_found", async () => {
    const owner = newGuestId();
    const { boardId } = await createBoard(owner);
    await pool.query(
      "UPDATE boards SET phase = 'group', reveal_seq = 0, deleted_at = NOW() WHERE id = $1",
      [boardId],
    );
    const res = await getExport(boardId, owner);
    expect(res.statusCode).toBe(404);
    expect(errorResponseSchema.parse(res.json()).error).toBe("not_found");
  });

  it("REQ-020: гость без записи в members получает 404 not_found", async () => {
    const owner = newGuestId();
    const { boardId } = await createBoard(owner);
    await pool.query("UPDATE boards SET phase = 'group', reveal_seq = 0 WHERE id = $1", [boardId]);
    const res = await getExport(boardId, newGuestId());
    expect(res.statusCode).toBe(404);
    expect(errorResponseSchema.parse(res.json()).error).toBe("not_found");
  });

  it("REQ-020 кр.2: до reveal (фаза collect) — 409 not_revealed для любой роли, включая owner и facilitator", async () => {
    const owner = newGuestId();
    const facilitator = newGuestId();
    const participant = newGuestId();
    const viewer = newGuestId();
    const { boardId, participantLink, viewerLink } = await createBoard(owner, "Оля");
    await join(participantLink, facilitator, "Фаня");
    await join(participantLink, participant, "Аня");
    await join(viewerLink, viewer, "Боря");
    expect(
      await grantFacilitator(db, {
        boardId,
        granterGuestId: owner,
        targetGuestId: facilitator,
      }),
    ).toBe("ok");

    for (const guestId of [owner, facilitator, participant, viewer]) {
      const res = await getExport(boardId, guestId);
      expect(res.statusCode).toBe(409);
      expect(errorResponseSchema.parse(res.json()).error).toBe("not_revealed");
    }
  });

  it("REQ-020 кр.1: пустая доска после reveal — 200, пустые колонки и actionItems", async () => {
    const owner = newGuestId();
    const { boardId } = await createBoard(owner);
    await pool.query("UPDATE boards SET phase = 'group', reveal_seq = 0 WHERE id = $1", [boardId]);

    const res = await getExport(boardId, owner);
    expect(res.statusCode).toBe(200);
    const parsed = exportResponseSchema.parse(res.json());
    expect(parsed).toEqual({
      columns: {
        start: [],
        stop: [],
        continue: [],
      },
      actionItems: [],
    });
  });

  it.each(["group", "vote", "discuss", "actions"] as const)(
    "REQ-020 кр.1: после reveal (фаза %s) экспорт доступен всем ролям (owner, facilitator, participant, viewer)",
    async (phase) => {
      const owner = newGuestId();
      const facilitator = newGuestId();
      const participant = newGuestId();
      const viewer = newGuestId();
      const { boardId, participantLink, viewerLink } = await createBoard(owner, "Оля");
      await join(participantLink, facilitator, "Фаня");
      await join(participantLink, participant, "Аня");
      await join(viewerLink, viewer, "Боря");
      expect(
        await grantFacilitator(db, {
          boardId,
          granterGuestId: owner,
          targetGuestId: facilitator,
        }),
      ).toBe("ok");
      await pool.query("UPDATE boards SET phase = $1, reveal_seq = 0 WHERE id = $2", [
        phase,
        boardId,
      ]);

      for (const guestId of [owner, facilitator, participant, viewer]) {
        const res = await getExport(boardId, guestId);
        expect(res.statusCode).toBe(200);
        const parsed = exportResponseSchema.parse(res.json());
        expect(parsed).toEqual({
          columns: { start: [], stop: [], continue: [] },
          actionItems: [],
        });
      }
    },
  );

  it("REQ-020 кр.1: стикеры разложены по start/stop/continue, text[] содержит конфликт, author = displayName, votes считает только активные голоса", async () => {
    const owner = newGuestId();
    const facilitator = newGuestId();
    const participant = newGuestId();
    const { boardId, participantLink } = await createBoard(owner, "Оля", 5);
    await join(participantLink, facilitator, "Фаня");
    await join(participantLink, participant, "Аня");
    expect(
      await grantFacilitator(db, {
        boardId,
        granterGuestId: owner,
        targetGuestId: facilitator,
      }),
    ).toBe("ok");

    const ownerWs = await openClient(boardId, owner, "Оля");
    const facilitatorWs = await openClient(boardId, facilitator, "Фаня");
    const participantWs = await openClient(boardId, participant, "Аня");

    let state = empty();

    const makeSticker = async (
      client: WsClient,
      params: { column: Column; frac: string; text: string; color: Color },
    ) => {
      const op = createSticker(state, client.clock, params);
      client.clock = op.clock;
      state = merge(state, op.delta);
      await sendOp(client, op.delta);
      return { id: dotKey(op.dot), base: merge(empty(), op.delta) };
    };

    // Три стикера в разных колонках от разных авторов
    const sStart = await makeSticker(ownerWs, {
      column: "start",
      frac: "a",
      text: "Исходный старт",
      color: "yellow",
    });
    const sStop = await makeSticker(participantWs, {
      column: "stop",
      frac: "a",
      text: "Стоп-идея",
      color: "pink",
    });
    const sContinue = await makeSticker(facilitatorWs, {
      column: "continue",
      frac: "a",
      text: "Продолжать",
      color: "green",
    });

    await setPhase(ownerWs, "group");

    // Конкурентное редактирование sStart от owner и facilitator (без знания о правке друг друга)
    const editByOwner = editText(sStart.base, ownerWs.clock, sStart.id, "Вариант Оли");
    ownerWs.clock = editByOwner.clock;
    const editByFacilitator = editText(sStart.base, facilitatorWs.clock, sStart.id, "Вариант Фани");
    facilitatorWs.clock = editByFacilitator.clock;
    await sendOp(ownerWs, editByOwner.delta);
    await sendOp(facilitatorWs, editByFacilitator.delta);
    state = merge(merge(state, editByOwner.delta), editByFacilitator.delta);

    // Голосование и отзыв одного голоса на sStart
    await setPhase(ownerWs, "vote");

    const vote1 = vote(state, ownerWs.clock, sStart.id, ownerWs.voterToken);
    ownerWs.clock = vote1.clock;
    await sendOp(ownerWs, vote1.delta);
    state = merge(state, vote1.delta);

    const vote2 = vote(state, ownerWs.clock, sStart.id, ownerWs.voterToken);
    ownerWs.clock = vote2.clock;
    await sendOp(ownerWs, vote2.delta);
    state = merge(state, vote2.delta);

    const vote3 = vote(state, participantWs.clock, sStart.id, participantWs.voterToken);
    participantWs.clock = vote3.clock;
    await sendOp(participantWs, vote3.delta);
    state = merge(state, vote3.delta);

    // Отзыв первого голоса владельца — должно остаться 2 активных голоса
    const revoke = unvote(state, vote1.dot, sStart.id);
    await sendOp(ownerWs, revoke);
    state = merge(state, revoke);

    const res = await getExport(boardId, participant);
    expect(res.statusCode).toBe(200);
    const parsed = exportResponseSchema.parse(res.json());

    expect(parsed.columns.start).toHaveLength(1);
    const startItem = parsed.columns.start[0];
    expect(startItem?.kind).toBe("sticker");
    if (startItem?.kind !== "sticker") throw new Error("expected sticker");
    expect(startItem.card.id).toBe(sStart.id);
    expect([...startItem.card.text].sort()).toEqual(["Вариант Оли", "Вариант Фани"]);
    expect(startItem.card.author).toBe("Оля");
    expect(startItem.card.votes).toBe(2);

    expect(parsed.columns.stop).toEqual([
      {
        kind: "sticker",
        card: {
          id: sStop.id,
          text: ["Стоп-идея"],
          author: "Аня",
          votes: 0,
        },
      },
    ]);

    expect(parsed.columns.continue).toEqual([
      {
        kind: "sticker",
        card: {
          id: sContinue.id,
          text: ["Продолжать"],
          author: "Фаня",
          votes: 0,
        },
      },
    ]);

    ownerWs.close();
    facilitatorWs.close();
    participantWs.close();
  });

  it("REQ-020 кр.1: группы содержат вложенные cards и votes без дублирования на верхнем уровне; удалённые стикеры, группы и action items исключаются", async () => {
    const owner = newGuestId();
    const { boardId } = await createBoard(owner, "Оля", 5);
    const ownerWs = await openClient(boardId, owner, "Оля");

    let state = empty();
    const apply = async (res: OpResult) => {
      ownerWs.clock = res.clock;
      state = merge(state, res.delta);
      await sendOp(ownerWs, res.delta);
      return dotKey(res.dot);
    };

    await setPhase(ownerWs, "group");

    // Активная группа + стикер внутри неё
    const gActiveId = await apply(
      createGroup(state, ownerWs.clock, { column: "start", frac: "a", title: "Группа А" }),
    );
    const sInGroupId = await apply(
      createSticker(state, ownerWs.clock, {
        column: "start",
        frac: "b",
        text: "В группе",
        color: "blue",
      }),
    );
    await apply(setGroup(state, ownerWs.clock, sInGroupId, gActiveId));

    // Удалённый стикер
    const sDeletedId = await apply(
      createSticker(state, ownerWs.clock, {
        column: "stop",
        frac: "a",
        text: "В корзину",
        color: "yellow",
      }),
    );
    await apply(deleteEntity(state, ownerWs.clock, sDeletedId));

    // Удалённая группа со стикером внутри (по R3 стикер остаётся видимым напрямую в колонке)
    const gDeletedId = await apply(
      createGroup(state, ownerWs.clock, { column: "continue", frac: "a", title: "Удалённая" }),
    );
    const sOrphanId = await apply(
      createSticker(state, ownerWs.clock, {
        column: "continue",
        frac: "b",
        text: "После удаления группы",
        color: "purple",
      }),
    );
    await apply(setGroup(state, ownerWs.clock, sOrphanId, gDeletedId));
    await apply(deleteEntity(state, ownerWs.clock, gDeletedId));

    // Голос за активную группу
    await setPhase(ownerWs, "vote");
    await apply(vote(state, ownerWs.clock, gActiveId, ownerWs.voterToken));

    // Action items: один живой, один удалённый
    await setPhase(ownerWs, "actions");
    const aAliveId = await apply(createAction(state, ownerWs.clock, { text: "Живое действие" }));
    const aDeletedId = await apply(
      createAction(state, ownerWs.clock, { text: "Удалённое действие" }),
    );
    await apply(deleteEntity(state, ownerWs.clock, aDeletedId));

    const res = await getExport(boardId, owner);
    expect(res.statusCode).toBe(200);
    const parsed = exportResponseSchema.parse(res.json());

    // В start — только группа; sInGroup не дублируется на верхнем уровне
    expect(parsed.columns.start).toEqual([
      {
        kind: "group",
        id: gActiveId,
        title: ["Группа А"],
        votes: 1,
        cards: [
          {
            id: sInGroupId,
            text: ["В группе"],
            author: "Оля",
            votes: 0,
          },
        ],
      },
    ]);

    // Удалённый стикер не попадает в stop
    expect(parsed.columns.stop).toEqual([]);

    // Удалённая группа не попадает в continue, но её стикер остаётся на верхнем уровне (R3)
    expect(parsed.columns.continue).toEqual([
      {
        kind: "sticker",
        card: {
          id: sOrphanId,
          text: ["После удаления группы"],
          author: "Оля",
          votes: 0,
        },
      },
    ]);

    // Удалённый action item не попадает в actionItems
    expect(parsed.actionItems).toEqual([
      {
        id: aAliveId,
        text: ["Живое действие"],
        assignee: null,
        done: false,
      },
    ]);

    ownerWs.close();
  });

  it("REQ-020 кр.1: actionItems содержат id, text, assignee (guestId | null), done", async () => {
    const owner = newGuestId();
    const participant = newGuestId();
    const { boardId, participantLink } = await createBoard(owner, "Оля");
    await join(participantLink, participant, "Аня");

    const ownerWs = await openClient(boardId, owner, "Оля");
    let state = empty();
    const apply = async (res: OpResult) => {
      ownerWs.clock = res.clock;
      state = merge(state, res.delta);
      await sendOp(ownerWs, res.delta);
      return dotKey(res.dot);
    };

    await setPhase(ownerWs, "actions");

    const aUnassignedId = await apply(
      createAction(state, ownerWs.clock, { text: "Без ответственного" }),
    );
    const aAssignedId = await apply(
      createAction(state, ownerWs.clock, { text: "Назначенное и выполненное" }),
    );
    await apply(assign(state, ownerWs.clock, aAssignedId, participant));
    await apply(setDone(state, ownerWs.clock, aAssignedId, true));

    const res = await getExport(boardId, owner);
    expect(res.statusCode).toBe(200);
    const parsed = exportResponseSchema.parse(res.json());

    const byId = new Map(parsed.actionItems.map((item) => [item.id, item]));
    expect(byId.size).toBe(2);
    expect(byId.get(aUnassignedId)).toEqual({
      id: aUnassignedId,
      text: ["Без ответственного"],
      assignee: null,
      done: false,
    });
    expect(byId.get(aAssignedId)).toEqual({
      id: aAssignedId,
      text: ["Назначенное и выполненное"],
      assignee: participant,
      done: true,
    });

    ownerWs.close();
  });

  it("REQ-020 кр.1: со снапшотом в snapshots и хвостом в ops экспорт возвращает полное состояние (replayFromSnapshot)", async () => {
    const owner = newGuestId();
    const { boardId } = await createBoard(owner, "Оля");
    await pool.query("UPDATE boards SET phase = 'discuss', reveal_seq = 0 WHERE id = $1", [
      boardId,
    ]);

    const actor = newClock(newActorId());
    const s1 = createSticker(empty(), actor, {
      column: "start",
      frac: "a",
      text: "До снапшота",
      color: "yellow",
    });
    const s1Id = dotKey(s1.dot);
    const { seq: seq1 } = await appendWithDot(boardId, s1.delta, s1.dot);
    await pool.query("INSERT INTO authors (board_id, entity_id, guest_id) VALUES ($1, $2, $3)", [
      boardId,
      s1Id,
      owner,
    ]);
    const stateAtSnap = merge(empty(), s1.delta);
    await saveSnapshot(db, boardId, seq1, stateAtSnap);

    // Хвост журнала после снапшота: правка стикера из снапшота, новый стикер, голос и action item
    const s1Edited = editText(stateAtSnap, s1.clock, s1Id, "После снапшота");
    await appendWithDot(boardId, s1Edited.delta, s1Edited.dot);
    let state = merge(stateAtSnap, s1Edited.delta);

    const s2 = createSticker(state, s1Edited.clock, {
      column: "continue",
      frac: "a",
      text: "Только в хвосте ops",
      color: "green",
    });
    const s2Id = dotKey(s2.dot);
    await appendWithDot(boardId, s2.delta, s2.dot);
    await pool.query("INSERT INTO authors (board_id, entity_id, guest_id) VALUES ($1, $2, $3)", [
      boardId,
      s2Id,
      owner,
    ]);
    state = merge(state, s2.delta);

    const v = vote(state, s2.clock, s1Id, "opaque-voter-token");
    await appendWithDot(boardId, v.delta, v.dot);
    state = merge(state, v.delta);

    const act = createAction(state, v.clock, { text: "Действие из хвоста" });
    const actId = dotKey(act.dot);
    await appendWithDot(boardId, act.delta, act.dot);

    const res = await getExport(boardId, owner);
    expect(res.statusCode).toBe(200);
    const parsed = exportResponseSchema.parse(res.json());

    expect(parsed).toEqual({
      columns: {
        start: [
          {
            kind: "sticker",
            card: {
              id: s1Id,
              text: ["После снапшота"],
              author: "Оля",
              votes: 1,
            },
          },
        ],
        stop: [],
        continue: [
          {
            kind: "sticker",
            card: {
              id: s2Id,
              text: ["Только в хвосте ops"],
              author: "Оля",
              votes: 0,
            },
          },
        ],
      },
      actionItems: [
        {
          id: actId,
          text: ["Действие из хвоста"],
          assignee: null,
          done: false,
        },
      ],
    });
  });
});
