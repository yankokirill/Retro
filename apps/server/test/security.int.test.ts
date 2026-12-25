// В5 — интеграционные тесты безопасности (docs/security/threat-model.md):
//   - CSWSH: проверка Origin на WS-шлюзе;
//   - лимит размера WS-сообщения (16 KiB → too_large);
//   - лимит подключений на доску (rate_limited);
//   - rate limit операций/команд в секунду (rate_limited + восстановление через 1 с);
//   - защитные HTTP-заголовки на REST-ответах.

import { createSticker, empty, merge, newClock, toWire } from "@retro/crdt";
import type { ServerMessage } from "@retro/protocol";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import type { FastifyInstance } from "fastify";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { WebSocket } from "ws";
import { buildApp } from "../src/app.js";
import { createBoard, joinByLink } from "../src/boards/service.js";
import * as schema from "../src/db/schema.js";

let container: StartedPostgreSqlContainer;
let pool: Pool;
let db: NodePgDatabase<typeof schema>;

beforeAll(async () => {
  container = await new PostgreSqlContainer("postgres:17-alpine").start();
  pool = new Pool({ connectionString: container.getConnectionUri() });
  db = drizzle(pool, { schema });
  await migrate(db, { migrationsFolder: new URL("../drizzle", import.meta.url).pathname });
}, 60_000);

afterAll(async () => {
  await pool.end();
  await container.stop();
});

function reader(ws: WebSocket) {
  const queue: ServerMessage[] = [];
  const waiters: Array<(msg: ServerMessage) => void> = [];
  ws.on("message", (data) => {
    const msg = JSON.parse(data.toString()) as ServerMessage;
    const w = waiters.shift();
    if (w) w(msg);
    else queue.push(msg);
  });
  return {
    next(): Promise<ServerMessage> {
      const queued = queue.shift();
      if (queued) return Promise.resolve(queued);
      return new Promise((resolve) => waiters.push(resolve));
    },
  };
}

function waitClose(ws: WebSocket): Promise<void> {
  if (ws.readyState === ws.CLOSED) return Promise.resolve();
  return new Promise((resolve) => ws.once("close", () => resolve()));
}

async function createTestApp(opts: {
  allowedOrigins?: string[];
  maxConnectionsPerBoard?: number;
  maxOpsPerSecondPerActor?: number;
  now?: () => number;
}): Promise<FastifyInstance> {
  const app = buildApp({
    db,
    voterTokenSecret: "v5-test-secret",
    allowedOrigins: opts.allowedOrigins,
    now: opts.now,
    wsLimits: {
      ...(opts.maxConnectionsPerBoard !== undefined
        ? { maxConnectionsPerBoard: opts.maxConnectionsPerBoard }
        : {}),
      ...(opts.maxOpsPerSecondPerActor !== undefined
        ? { maxOpsPerSecondPerActor: opts.maxOpsPerSecondPerActor }
        : {}),
    },
  });
  await app.ready();
  return app;
}

describe("В5: защита HTTP и WebSocket на реальном сервере", () => {
  it("выставляет базовые защитные заголовки на HTTP-ответах", async () => {
    const app = await createTestApp({});
    try {
      const res = await app.inject({ method: "GET", url: "/healthz" });
      expect(res.statusCode).toBe(200);
      expect(res.headers["x-content-type-options"]).toBe("nosniff");
      expect(res.headers["x-frame-options"]).toBe("DENY");
      expect(res.headers["referrer-policy"]).toBe("strict-origin-when-cross-origin");
      expect(res.headers["content-security-policy"]).toBe(
        "default-src 'none'; frame-ancestors 'none'",
      );
    } finally {
      await app.close();
    }
  });

  it("отклоняет чужой и null Origin на WS-подключении (CSWSH)", async () => {
    const app = await createTestApp({ allowedOrigins: ["https://allowed.example"] });
    try {
      const ownerId = crypto.randomUUID();
      const { boardId } = await createBoard(db, {
        title: "CSWSH board",
        displayName: "Owner",
        voteLimit: 3,
        ownerId,
      });

      await expect(
        app.injectWS(`/api/boards/${boardId}/ws`, {
          headers: { origin: "https://evil.example", host: "retro.example" },
        }),
      ).rejects.toThrow(/403/);

      await expect(
        app.injectWS(`/api/boards/${boardId}/ws`, {
          headers: { origin: "null", host: "retro.example" },
        }),
      ).rejects.toThrow(/403/);

      // Разрешённый из allowlist проходит до welcome.
      const allowed = await app.injectWS(`/api/boards/${boardId}/ws`, {
        headers: { origin: "https://allowed.example", host: "retro.example" },
      });
      const allowedReader = reader(allowed);
      allowed.send(
        JSON.stringify({
          type: "hello",
          protocol: 1,
          guestId: ownerId,
          displayName: "Owner",
          actorId: crypto.randomUUID(),
          lastSeq: null,
        }),
      );
      expect((await allowedReader.next()).type).toBe("welcome");
      allowed.close();
      await waitClose(allowed);
    } finally {
      await app.close();
    }
  });

  it("отклоняет WS-сообщения больше 16 KiB с reason=too_large и закрывает сокет", async () => {
    const app = await createTestApp({});
    try {
      const ownerId = crypto.randomUUID();
      const { boardId } = await createBoard(db, {
        title: "Size limit board",
        displayName: "Owner",
        voteLimit: 3,
        ownerId,
      });

      const ws = await app.injectWS(`/api/boards/${boardId}/ws`);
      const r = reader(ws);
      ws.send(JSON.stringify({ type: "hello", padding: "x".repeat(17 * 1024) }));

      const msg = await r.next();
      expect(msg).toMatchObject({ type: "error", reason: "too_large" });
      await waitClose(ws);
    } finally {
      await app.close();
    }
  });

  it("ограничивает число подключений на доску и освобождает слот после close", async () => {
    const app = await createTestApp({ maxConnectionsPerBoard: 2 });
    try {
      const ownerId = crypto.randomUUID();
      const { boardId } = await createBoard(db, {
        title: "Conn limit board",
        displayName: "Owner",
        voteLimit: 3,
        ownerId,
      });

      const ws1 = await app.injectWS(`/api/boards/${boardId}/ws`);
      const ws2 = await app.injectWS(`/api/boards/${boardId}/ws`);
      let r3!: ReturnType<typeof reader>;
      const ws3 = await app.injectWS(
        `/api/boards/${boardId}/ws`,
        {},
        {
          onInit: (ws) => {
            r3 = reader(ws);
          },
        },
      );
      expect(await r3.next()).toMatchObject({ type: "error", reason: "rate_limited" });
      await waitClose(ws3);

      // Закрываем ws1 — дожидаемся освобождения слота на сервере.
      ws1.close();
      await waitClose(ws1);

      let ws4: WebSocket | null = null;
      let r4!: ReturnType<typeof reader>;
      for (let attempt = 0; attempt < 20; attempt++) {
        let candidateReader!: ReturnType<typeof reader>;
        const candidate = await app.injectWS(
          `/api/boards/${boardId}/ws`,
          {},
          {
            onInit: (ws) => {
              candidateReader = reader(ws);
            },
          },
        );
        candidate.send(
          JSON.stringify({
            type: "hello",
            protocol: 1,
            guestId: ownerId,
            displayName: "Owner",
            actorId: crypto.randomUUID(),
            lastSeq: null,
          }),
        );
        const reply = await candidateReader.next();
        if (reply.type === "welcome") {
          ws4 = candidate;
          r4 = candidateReader;
          break;
        }
        await waitClose(candidate);
        await new Promise((resolve) => setImmediate(resolve));
      }
      expect(ws4).not.toBeNull();
      expect(r4).toBeDefined();
      ws2.close();
      ws4?.close();
      await Promise.all([waitClose(ws2), ...(ws4 ? [waitClose(ws4)] : [])]);
    } finally {
      await app.close();
    }
  });

  it("ограничивает частоту на (boardId, guestId): закрывает с error=rate_limited, не шлёт reject и не обходится вторым сокетом", async () => {
    let clock = 1_700_000_000_000;
    const app = await createTestApp({ maxOpsPerSecondPerActor: 2, now: () => clock });
    try {
      const ownerId = crypto.randomUUID();
      const actorId = crypto.randomUUID();
      const { boardId } = await createBoard(db, {
        title: "Rate limit board",
        displayName: "Owner",
        voteLimit: 3,
        ownerId,
      });

      const ws1 = await app.injectWS(`/api/boards/${boardId}/ws`);
      const r1 = reader(ws1);
      ws1.send(
        JSON.stringify({
          type: "hello",
          protocol: 1,
          guestId: ownerId,
          displayName: "Owner",
          actorId,
          lastSeq: null,
        }),
      );
      expect((await r1.next()).type).toBe("welcome");

      let state = empty();
      let clk = newClock(actorId);
      const sendSticker = (ws: WebSocket, text: string) => {
        const res = createSticker(state, clk, {
          text,
          color: "yellow",
          column: "start",
          frac: "a",
        });
        state = merge(state, res.delta);
        clk = res.clock;
        ws.send(JSON.stringify({ type: "op", delta: toWire(res.delta) }));
      };

      // Первые 2 операции проходят.
      sendSticker(ws1, "one");
      expect((await r1.next()).type).toBe("ack");
      sendSticker(ws1, "two");
      expect((await r1.next()).type).toBe("ack");

      // Третья в ту же секунду закрывает сокет с error=rate_limited (не reject).
      sendSticker(ws1, "three");
      expect(await r1.next()).toMatchObject({ type: "error", reason: "rate_limited" });
      await waitClose(ws1);

      // Второй сокет с тем же guestId в ту же секунду разделяет бюджет и тоже закрывается.
      const ws2 = await app.injectWS(`/api/boards/${boardId}/ws`);
      const r2 = reader(ws2);
      const actorId2 = crypto.randomUUID();
      ws2.send(
        JSON.stringify({
          type: "hello",
          protocol: 1,
          guestId: ownerId,
          displayName: "Owner",
          actorId: actorId2,
          lastSeq: null,
        }),
      );
      expect((await r2.next()).type).toBe("welcome");
      ws2.send(JSON.stringify({ type: "command", id: "cmd-rl", command: { type: "resetVotes" } }));
      expect(await r2.next()).toMatchObject({ type: "error", reason: "rate_limited" });
      await waitClose(ws2);

      // Через 1 секунду окно очищается и переподключение проходит.
      clock += 1001;
      const ws3 = await app.injectWS(`/api/boards/${boardId}/ws`);
      const r3 = reader(ws3);
      const actorId3 = crypto.randomUUID();
      ws3.send(
        JSON.stringify({
          type: "hello",
          protocol: 1,
          guestId: ownerId,
          displayName: "Owner",
          actorId: actorId3,
          lastSeq: null,
        }),
      );
      expect((await r3.next()).type).toBe("welcome");
      const ok = createSticker(state, newClock(actorId3), {
        text: "after-window",
        color: "yellow",
        column: "start",
        frac: "b",
      });
      ws3.send(JSON.stringify({ type: "op", delta: toWire(ok.delta) }));
      expect((await r3.next()).type).toBe("ack");

      ws3.close();
      await waitClose(ws3);
    } finally {
      await app.close();
    }
  });

  it("REQ-016: participant не может сбросить голоса по WS, viewer не может создать стикер", async () => {
    const app = await createTestApp({});
    try {
      const ownerId = crypto.randomUUID();
      const participantId = crypto.randomUUID();
      const viewerId = crypto.randomUUID();
      const { boardId, participantLink, viewerLink } = await createBoard(db, {
        title: "Forbidden WS board",
        displayName: "Owner",
        voteLimit: 3,
        ownerId,
      });
      await joinByLink(db, {
        linkToken: participantLink,
        guestId: participantId,
        displayName: "P",
      });
      await joinByLink(db, { linkToken: viewerLink, guestId: viewerId, displayName: "V" });

      const pWs = await app.injectWS(`/api/boards/${boardId}/ws`);
      const pR = reader(pWs);
      pWs.send(
        JSON.stringify({
          type: "hello",
          protocol: 1,
          guestId: participantId,
          displayName: "P",
          actorId: crypto.randomUUID(),
          lastSeq: null,
        }),
      );
      expect((await pR.next()).type).toBe("welcome");
      pWs.send(JSON.stringify({ type: "command", id: "rv", command: { type: "resetVotes" } }));
      expect(await pR.next()).toMatchObject({
        type: "commandResult",
        id: "rv",
        ok: false,
        reason: "forbidden",
      });

      const vActor = crypto.randomUUID();
      const vWs = await app.injectWS(`/api/boards/${boardId}/ws`);
      const vR = reader(vWs);
      vWs.send(
        JSON.stringify({
          type: "hello",
          protocol: 1,
          guestId: viewerId,
          displayName: "V",
          actorId: vActor,
          lastSeq: null,
        }),
      );
      expect((await vR.next()).type).toBe("welcome");
      const { delta } = createSticker(empty(), newClock(vActor), {
        text: "viewer attack",
        color: "yellow",
        column: "start",
        frac: "a",
      });
      vWs.send(JSON.stringify({ type: "op", delta: toWire(delta) }));
      expect(await vR.next()).toMatchObject({ type: "reject", reason: "forbidden" });

      pWs.close();
      vWs.close();
      await Promise.all([waitClose(pWs), waitClose(vWs)]);
    } finally {
      await app.close();
    }
  });
});
