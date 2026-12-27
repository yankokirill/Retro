// T-032 — REQ-020, REQ-006, REQ-002 кр. 8: SSR GET /b/:boardId/summary.
// Контракт: docs/spec/protocol.md § 8, docs/spec/requirements.md (REQ-020, REQ-006, REQ-002),
// docs/security/permissions.md.
// Postgres в Testcontainers, по образцу apps/server/test/export.int.test.ts.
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
  toWire,
  unvote,
  vote,
} from "@retro/crdt";
import { GUEST_ID_HEADER, type Phase, type ServerMessage } from "@retro/protocol";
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

let container: StartedPostgreSqlContainer;
let pool: Pool;
let db: NodePgDatabase<typeof schema>;
let app: FastifyInstance;

beforeAll(async () => {
  container = await new PostgreSqlContainer("postgres:17-alpine").start();
  pool = new Pool({ connectionString: container.getConnectionUri() });
  db = drizzle(pool, { schema });
  await migrate(db, { migrationsFolder: new URL("../drizzle", import.meta.url).pathname });
  app = buildApp({ db, voterTokenSecret: "test-summary-secret" });
  await app.ready();
}, 60_000);

afterAll(async () => {
  await app.close();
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

async function createBoard(
  guestId: string,
  options: { title?: string; displayName?: string; voteLimit?: number } = {},
) {
  const { title = "Ретро итоги", displayName = "Владелец", voteLimit = 5 } = options;
  const res = await app.inject({
    method: "POST",
    url: "/api/boards",
    headers: { [GUEST_ID_HEADER]: guestId },
    payload: { title, displayName, voteLimit },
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

function getSummary(boardId: string, guestId?: string) {
  return app.inject({
    method: "GET",
    url: `/b/${boardId}/summary`,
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

function expectStrictHtmlHeaders(headers: Record<string, unknown>) {
  expect(headers["content-type"]).toBe("text/html; charset=utf-8");
  const csp = String(headers["content-security-policy"] ?? "");
  expect(csp).toContain("default-src 'none'");
  expect(csp).toContain("frame-ancestors 'none'");
}

function expectNoJsAndNoInlineStyle(html: string) {
  expect(html.trimStart().toLowerCase().startsWith("<!doctype html>")).toBe(true);
  expect(html.toLowerCase()).not.toContain("<script");
  expect(html.toLowerCase()).not.toContain("<style");
  expect(html).not.toMatch(/\bstyle\s*=/i);
}

function stripTags(html: string): string {
  return html
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function itemTextContaining(html: string, needle: string): string {
  const blocks = html.match(/<(?:li|tr|article)\b[^>]*>[\s\S]*?<\/(?:li|tr|article)>/gi) ?? [];
  const matches = blocks.filter((block) => block.includes(needle));
  if (matches.length > 0) {
    matches.sort((a, b) => a.length - b.length);
    const smallest = matches[0];
    if (smallest !== undefined) return stripTags(smallest);
  }
  const idx = html.indexOf(needle);
  if (idx === -1) return "";
  return stripTags(html.slice(idx, idx + 300));
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let index = 0;
  for (;;) {
    const found = haystack.indexOf(needle, index);
    if (found === -1) return count;
    count += 1;
    index = found + needle.length;
  }
}

describe("REQ-020, REQ-006, REQ-002: GET /b/:boardId/summary (SSR без JS)", () => {
  it("REQ-020: без заголовка x-guest-id возвращает 400 HTML со строгой CSP и без скриптов", async () => {
    const owner = newGuestId();
    const { boardId } = await createBoard(owner, { title: "Скрытое название 400" });

    const res = await getSummary(boardId);
    expect(res.statusCode).toBe(400);
    expectStrictHtmlHeaders(res.headers);
    expectNoJsAndNoInlineStyle(res.body);
    expect(res.body).not.toContain("Скрытое название 400");
  });

  it("REQ-020: с невалидным (не UUID) x-guest-id возвращает 400 HTML со строгой CSP и без скриптов", async () => {
    const owner = newGuestId();
    const { boardId } = await createBoard(owner, { title: "Скрытое название bad-guest" });

    const res = await getSummary(boardId, "not-a-uuid");
    expect(res.statusCode).toBe(400);
    expectStrictHtmlHeaders(res.headers);
    expectNoJsAndNoInlineStyle(res.body);
    expect(res.body).not.toContain("Скрытое название bad-guest");
  });

  it("REQ-020: с невалидным (не UUID) boardId возвращает 400 HTML со строгой CSP и без скриптов", async () => {
    const res = await getSummary("not-a-uuid", newGuestId());
    expect(res.statusCode).toBe(400);
    expectStrictHtmlHeaders(res.headers);
    expectNoJsAndNoInlineStyle(res.body);
  });

  it("REQ-020: для несуществующей доски возвращает 404 HTML без скриптов", async () => {
    const res = await getSummary(crypto.randomUUID(), newGuestId());
    expect(res.statusCode).toBe(404);
    expectStrictHtmlHeaders(res.headers);
    expectNoJsAndNoInlineStyle(res.body);
  });

  it("REQ-020: для удалённой доски (soft delete через DELETE /api/boards/:boardId) возвращает 404 HTML без утечки названия", async () => {
    const owner = newGuestId();
    const secretTitle = "Секретное название удалённой доски";
    const { boardId } = await createBoard(owner, { title: secretTitle });
    await pool.query("UPDATE boards SET phase = 'group', reveal_seq = 0 WHERE id = $1", [boardId]);

    const delRes = await app.inject({
      method: "DELETE",
      url: `/api/boards/${boardId}`,
      headers: { [GUEST_ID_HEADER]: owner },
      payload: { confirm: boardId },
    });
    expect(delRes.statusCode).toBe(202);

    const res = await getSummary(boardId, owner);
    expect(res.statusCode).toBe(404);
    expectStrictHtmlHeaders(res.headers);
    expectNoJsAndNoInlineStyle(res.body);
    expect(res.body).not.toContain(secretTitle);
  });

  it("REQ-002 кр.8: посторонний guestId (не участник доски) получает 404 HTML без утечки названия и стикеров", async () => {
    const owner = newGuestId();
    const secretTitle = "Приватная доска спринта 42";
    const secretSticker = "Секретный стикер только для команды";
    const { boardId } = await createBoard(owner, { title: secretTitle, displayName: "Оля" });

    const ownerWs = await openClient(boardId, owner, "Оля");
    const op = createSticker(empty(), ownerWs.clock, {
      column: "start",
      frac: "a",
      text: secretSticker,
      color: "yellow",
    });
    await sendOp(ownerWs, op.delta);
    await setPhase(ownerWs, "group");
    ownerWs.close();

    const res = await getSummary(boardId, newGuestId());
    expect(res.statusCode).toBe(404);
    expectStrictHtmlHeaders(res.headers);
    expectNoJsAndNoInlineStyle(res.body);
    expect(res.body).not.toContain(secretTitle);
    expect(res.body).not.toContain(secretSticker);
  });

  it("REQ-020 кр.2, REQ-006: до reveal (фаза collect) возвращает 409 HTML без утечки стикеров и авторов для всех ролей, включая owner", async () => {
    const owner = newGuestId();
    const facilitator = newGuestId();
    const participant = newGuestId();
    const viewer = newGuestId();
    const { boardId, participantLink, viewerLink } = await createBoard(owner, {
      title: "Доска в фазе collect",
      displayName: "СекретОля",
    });
    await join(participantLink, facilitator, "СекретФаня");
    await join(participantLink, participant, "СекретАня");
    await join(viewerLink, viewer, "СекретБоря");
    expect(
      await grantFacilitator(db, {
        boardId,
        granterGuestId: owner,
        targetGuestId: facilitator,
      }),
    ).toBe("ok");

    const ownerWs = await openClient(boardId, owner, "СекретОля");
    const participantWs = await openClient(boardId, participant, "СекретАня");

    const ownerStickerText = "Скрытая заметка владельца XYZ";
    const participantStickerText = "Скрытая заметка участника ABC";

    const s1 = createSticker(empty(), ownerWs.clock, {
      column: "start",
      frac: "a",
      text: ownerStickerText,
      color: "yellow",
    });
    await sendOp(ownerWs, s1.delta);

    const s2 = createSticker(empty(), participantWs.clock, {
      column: "stop",
      frac: "a",
      text: participantStickerText,
      color: "pink",
    });
    await sendOp(participantWs, s2.delta);

    ownerWs.close();
    participantWs.close();

    for (const guestId of [owner, facilitator, participant, viewer]) {
      const res = await getSummary(boardId, guestId);
      expect(res.statusCode).toBe(409);
      expectStrictHtmlHeaders(res.headers);
      expectNoJsAndNoInlineStyle(res.body);
      expect(res.body).not.toContain(ownerStickerText);
      expect(res.body).not.toContain(participantStickerText);
      expect(res.body).not.toContain("СекретОля");
      expect(res.body).not.toContain("СекретАня");
      expect(res.body).not.toContain("СекретФаня");
      expect(res.body).not.toContain("СекретБоря");
    }
  });

  it.each(["group", "vote", "discuss", "actions"] as const)(
    "REQ-020 кр.1: после reveal (фаза %s) summary 200 HTML доступен всем ролям (owner, facilitator, participant, viewer)",
    async (phase) => {
      const owner = newGuestId();
      const facilitator = newGuestId();
      const participant = newGuestId();
      const viewer = newGuestId();
      const boardTitle = `Ретро фаза ${phase}`;
      const { boardId, participantLink, viewerLink } = await createBoard(owner, {
        title: boardTitle,
        displayName: "Оля",
      });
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
        const res = await getSummary(boardId, guestId);
        expect(res.statusCode).toBe(200);
        expectStrictHtmlHeaders(res.headers);
        expectNoJsAndNoInlineStyle(res.body);
        expect(res.body).toContain(boardTitle);
        expect(res.body).toContain("start");
        expect(res.body).toContain("stop");
        expect(res.body).toContain("continue");
      }
    },
  );

  it("REQ-020 кр.1: отображает заголовок, колонки, группы с голосами и стикерами, конфликт текста, авторов и action items с displayName", async () => {
    const owner = newGuestId();
    const facilitator = newGuestId();
    const participant = newGuestId();
    const viewer = newGuestId();
    const boardTitle = "Итоги спринта 7";
    const { boardId, participantLink, viewerLink } = await createBoard(owner, {
      title: boardTitle,
      displayName: "ОльгаВладелец",
      voteLimit: 5,
    });
    await join(participantLink, facilitator, "ФаинаФасилитатор");
    await join(participantLink, participant, "АннаОтветственная");
    await join(viewerLink, viewer, "БорисНаблюдатель");
    expect(
      await grantFacilitator(db, {
        boardId,
        granterGuestId: owner,
        targetGuestId: facilitator,
      }),
    ).toBe("ok");

    const ownerWs = await openClient(boardId, owner, "ОльгаВладелец");
    const facilitatorWs = await openClient(boardId, facilitator, "ФаинаФасилитатор");
    const participantWs = await openClient(boardId, participant, "АннаОтветственная");

    let state = empty();
    const apply = async (client: WsClient, res: OpResult) => {
      client.clock = res.clock;
      state = merge(state, res.delta);
      await sendOp(client, res.delta);
      return { id: dotKey(res.dot), delta: res.delta };
    };

    const makeSticker = async (
      client: WsClient,
      params: { column: Column; frac: string; text: string; color: Color },
    ) => {
      const created = await apply(client, createSticker(state, client.clock, params));
      return { id: created.id, base: merge(empty(), created.delta) };
    };

    // Стикер с будущим конфликтом текста в start
    const sConflict = await makeSticker(ownerWs, {
      column: "start",
      frac: "a",
      text: "Черновик старта",
      color: "yellow",
    });

    // Стикер в stop
    await makeSticker(participantWs, {
      column: "stop",
      frac: "a",
      text: "Лишние митинги",
      color: "pink",
    });

    // Стикер в continue (который останется вне группы)
    await makeSticker(facilitatorWs, {
      column: "continue",
      frac: "a",
      text: "Парное программирование",
      color: "green",
    });

    await setPhase(ownerWs, "group");

    // Конкурентные правки текста sConflict — должны быть видны оба варианта
    const editByOwner = editText(sConflict.base, ownerWs.clock, sConflict.id, "ВариантОлиКонфликт");
    ownerWs.clock = editByOwner.clock;
    const editByFacilitator = editText(
      sConflict.base,
      facilitatorWs.clock,
      sConflict.id,
      "ВариантФаниКонфликт",
    );
    facilitatorWs.clock = editByFacilitator.clock;
    await sendOp(ownerWs, editByOwner.delta);
    await sendOp(facilitatorWs, editByFacilitator.delta);
    state = merge(merge(state, editByOwner.delta), editByFacilitator.delta);

    // Активная группа в start с вложенным стикером
    const groupRes = await apply(
      ownerWs,
      createGroup(state, ownerWs.clock, { column: "start", frac: "b", title: "Кластер релизов" }),
    );
    const sInGroup = await makeSticker(ownerWs, {
      column: "start",
      frac: "c",
      text: "Автоматизировать деплой",
      color: "blue",
    });
    await apply(ownerWs, setGroup(state, ownerWs.clock, sInGroup.id, groupRes.id));

    // Удалённые сущности не должны попасть в summary
    const sDeleted = await makeSticker(ownerWs, {
      column: "stop",
      frac: "b",
      text: "УдалённыйСтикерНеПоказывать",
      color: "yellow",
    });
    await apply(ownerWs, deleteEntity(state, ownerWs.clock, sDeleted.id));

    // Голосование: 3 голоса за sConflict, 1 отозван → итого 2; 1 голос за группу
    await setPhase(ownerWs, "vote");
    const v1 = vote(state, ownerWs.clock, sConflict.id, ownerWs.voterToken);
    ownerWs.clock = v1.clock;
    await sendOp(ownerWs, v1.delta);
    state = merge(state, v1.delta);

    await apply(ownerWs, vote(state, ownerWs.clock, sConflict.id, ownerWs.voterToken));
    await apply(
      participantWs,
      vote(state, participantWs.clock, sConflict.id, participantWs.voterToken),
    );
    const revoke = unvote(state, v1.dot, sConflict.id);
    await sendOp(ownerWs, revoke);
    state = merge(state, revoke);

    await apply(ownerWs, vote(state, ownerWs.clock, groupRes.id, ownerWs.voterToken));

    // Action items: один без ответственного (не выполнено), один на Анну (выполнено), один удалённый
    await setPhase(ownerWs, "actions");
    await apply(ownerWs, createAction(state, ownerWs.clock, { text: "Обновить чеклист релиза" }));
    const aDone = await apply(
      ownerWs,
      createAction(state, ownerWs.clock, { text: "Настроить алерты базы" }),
    );
    await apply(ownerWs, assign(state, ownerWs.clock, aDone.id, participant));
    await apply(ownerWs, setDone(state, ownerWs.clock, aDone.id, true));

    const aDeleted = await apply(
      ownerWs,
      createAction(state, ownerWs.clock, { text: "УдалённоеДействиеНеПоказывать" }),
    );
    await apply(ownerWs, deleteEntity(state, ownerWs.clock, aDeleted.id));

    ownerWs.close();
    facilitatorWs.close();
    participantWs.close();

    const res = await getSummary(boardId, viewer);
    expect(res.statusCode).toBe(200);
    expectStrictHtmlHeaders(res.headers);
    expectNoJsAndNoInlineStyle(res.body);

    const body = res.body;
    expect(body).toContain(boardTitle);
    expect(body).toContain("start");
    expect(body).toContain("stop");
    expect(body).toContain("continue");

    // Стикеры, оба варианта при конфликте текста, авторы
    expect(body).toContain("ВариантОлиКонфликт");
    expect(body).toContain("ВариантФаниКонфликт");
    expect(body).toContain("Лишние митинги");
    expect(body).toContain("Парное программирование");
    expect(body).toContain("ОльгаВладелец");
    expect(body).toContain("ФаинаФасилитатор");
    expect(body).toContain("АннаОтветственная");

    // Группа и вложенный стикер (ровно один раз, без дублирования)
    expect(body).toContain("Кластер релизов");
    expect(countOccurrences(body, "Автоматизировать деплой")).toBe(1);

    // Голоса (у sConflict — 2 активных, у группы — 1)
    const conflictText = itemTextContaining(body, "ВариантОлиКонфликт");
    expect(conflictText).toMatch(/(?<!\d)2(?!\d)/);

    const groupText = itemTextContaining(body, "Кластер релизов");
    expect(groupText).toMatch(/(?<!\d)1(?!\d)/);

    // Удалённые сущности отсутствуют
    expect(body).not.toContain("УдалённыйСтикерНеПоказывать");
    expect(body).not.toContain("УдалённоеДействиеНеПоказывать");

    // Action items: текст, статус выполнено/не выполнено, displayName вместо сырого UUID
    expect(body).toContain("Обновить чеклист релиза");
    expect(body).toContain("Настроить алерты базы");
    expect(body).not.toContain(owner);
    expect(body).not.toContain(facilitator);
    expect(body).not.toContain(participant);
    expect(body).not.toContain(viewer);

    const doneText = itemTextContaining(body, "Настроить алерты базы");
    expect(doneText).toContain("АннаОтветственная");
    expect(doneText).toMatch(/(?<!не\s)(?:выполнено|выполнен|готов)|done|✓|☑|\[x\]/i);

    const openText = itemTextContaining(body, "Обновить чеклист релиза");
    expect(openText).toMatch(
      /не\s+выполнено|не\s+выполнен|не\s+готов|в\s+работе|открыт|open|todo|pending|☐|\[\s?\]/i,
    );
  });

  it("REQ-020: экранирует XSS-полезную нагрузку в заголовке доски, стикере, группе, action item и displayName", async () => {
    const xssFull = `<script>alert(1)</script> <img src=x onerror=alert(2)> "quotes" & 'apos'`;
    // displayName ограничен 50 символами (LIMITS.displayName)
    const xssOwnerName = `<script>alert(1)</script> "q" & 'a'`;
    const xssParticipantName = `<img src=x onerror=alert(2)> "q" & 'a'`;

    const owner = newGuestId();
    const participant = newGuestId();
    const { boardId, participantLink } = await createBoard(owner, {
      title: xssFull,
      displayName: xssOwnerName,
      voteLimit: 5,
    });
    await join(participantLink, participant, xssParticipantName);

    const ownerWs = await openClient(boardId, owner, xssOwnerName);
    const participantWs = await openClient(boardId, participant, xssParticipantName);

    let state = empty();
    const apply = async (client: WsClient, res: OpResult) => {
      client.clock = res.clock;
      state = merge(state, res.delta);
      await sendOp(client, res.delta);
      return dotKey(res.dot);
    };

    await apply(
      ownerWs,
      createSticker(state, ownerWs.clock, {
        column: "start",
        frac: "a",
        text: xssFull,
        color: "yellow",
      }),
    );
    await apply(
      participantWs,
      createSticker(state, participantWs.clock, {
        column: "stop",
        frac: "a",
        text: "Обычный стикер для автора",
        color: "pink",
      }),
    );

    await setPhase(ownerWs, "group");
    await apply(
      ownerWs,
      createGroup(state, ownerWs.clock, {
        column: "continue",
        frac: "a",
        title: xssFull,
      }),
    );

    await setPhase(ownerWs, "actions");
    const actionId = await apply(ownerWs, createAction(state, ownerWs.clock, { text: xssFull }));
    await apply(ownerWs, assign(state, ownerWs.clock, actionId, participant));

    ownerWs.close();
    participantWs.close();

    const res = await getSummary(boardId, owner);
    expect(res.statusCode).toBe(200);
    expectStrictHtmlHeaders(res.headers);
    expectNoJsAndNoInlineStyle(res.body);

    const body = res.body;
    expect(body.toLowerCase()).not.toContain("<script");
    expect(body.toLowerCase()).not.toContain("<img");
    expect(body).not.toContain(participant);

    const escapedScript = "&lt;script&gt;alert(1)&lt;/script&gt;";
    const escapedImg = "&lt;img src=x onerror=alert(2)&gt;";
    expect(body).toContain(escapedScript);
    expect(body).toContain(escapedImg);
    expect(body).toContain("&amp;");
    expect(body).toMatch(
      /&quot;quotes&quot;\s*&amp;\s*(?:&#39;|&#x27;|&apos;)apos(?:&#39;|&#x27;|&apos;)/,
    );
    expect(body).toMatch(/&quot;q&quot;\s*&amp;\s*(?:&#39;|&#x27;|&apos;)a(?:&#39;|&#x27;|&apos;)/);

    // Минимум 5 полей несут <script> и <img>: title, sticker/group/action text, displayName
    expect(countOccurrences(body, escapedScript)).toBeGreaterThanOrEqual(5);
    expect(countOccurrences(body, escapedImg)).toBeGreaterThanOrEqual(5);
  });
});
