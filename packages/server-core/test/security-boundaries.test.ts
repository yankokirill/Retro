// В5 — тесты границ доверия и безопасности ядра сервера (docs/security/threat-model.md,
// docs/security/permissions.md): подмена actorId, инфляция Lamport, подмена voterToken,
// утечка автора до reveal и запрещённые действия по матрице прав.

import { createSticker, dotKey, editText, empty, merge, newClock, toWire, vote } from "@retro/crdt";
import type { Phase, Role, ServerMessage } from "@retro/protocol";
import { describe, expect, it } from "vitest";
import {
  checkVoteLimit,
  createBoardServer,
  createMemoryBoardStore,
  MAX_LAMPORT_AHEAD,
  validateOp,
} from "../src/index.js";

async function setupBoard(phase: Phase = "collect") {
  const store = createMemoryBoardStore();
  const boardId = crypto.randomUUID();
  const ownerId = crypto.randomUUID();
  store.createBoard({
    id: boardId,
    title: "В5 security board",
    ownerId,
    ownerName: "Owner",
    voteLimit: 2,
  });
  await store.updatePhase(boardId, phase, phase === "collect" ? null : 0);
  const roles: Record<Exclude<Role, "owner">, string> = {
    facilitator: crypto.randomUUID(),
    participant: crypto.randomUUID(),
    viewer: crypto.randomUUID(),
  };
  for (const [role, userId] of Object.entries(roles) as [Exclude<Role, "owner">, string][]) {
    store.addMember(boardId, userId, role, role);
  }
  const server = createBoardServer({
    store,
    voterToken: (b, g) => `vt:${b}:${g}`,
    now: () => 1_700_000_000_000,
  });
  return { store, server, boardId, ownerId, ...roles };
}

async function connectAs(
  server: ReturnType<typeof createBoardServer>,
  boardId: string,
  guestId: string,
  actorId: string,
  displayName: string,
) {
  const conn = crypto.randomUUID();
  server.open(conn, boardId);
  const res = await server.receive(
    conn,
    JSON.stringify({
      type: "hello",
      protocol: 1,
      guestId,
      displayName,
      actorId,
      lastSeq: null,
    }),
  );
  const msgs = res.outgoing.map((m) => JSON.parse(m.raw) as ServerMessage);
  const welcome = msgs.find((m) => m.type === "welcome");
  if (welcome?.type !== "welcome") {
    throw new Error(`expected welcome, got ${JSON.stringify(msgs)}`);
  }
  return { conn, welcome };
}

describe("В5: границы доверия и защита от угроз (server-core)", () => {
  it("REQ-024: отклоняет подмену actorId в op (V1: stale_dot)", () => {
    const connectionActorId = crypto.randomUUID();
    const spoofedActorId = crypto.randomUUID();
    const { delta } = createSticker(empty(), newClock(spoofedActorId), {
      text: "spoofed",
      color: "yellow",
      column: "start",
      frac: "a",
    });

    const result = validateOp({
      state: empty(),
      connectionActorId,
      delta: toWire(delta),
      actorClock: { lastCounter: 0, lastLamport: 0, boardMaxLamport: 0 },
    });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("stale_dot");
  });

  it("REQ-024: отклоняет инфляцию Lamport-часов (V5: invalid_stamp)", () => {
    const actorId = crypto.randomUUID();
    const created = createSticker(empty(), newClock(actorId), {
      text: "base",
      color: "yellow",
      column: "start",
      frac: "a",
    });
    const baseState = merge(empty(), created.delta);
    const inflated = editText(
      baseState,
      { actor: actorId, counter: 1, lamport: 10 },
      dotKey(created.dot),
      "pwn",
    );
    const wire = toWire(inflated.delta);
    const entry = wire.entries[0];
    if (!entry) throw new Error("expected entry");
    const tampered = {
      ...wire,
      entries: [{ ...entry, stamp: { actor: actorId, lamport: 10 + MAX_LAMPORT_AHEAD + 1 } }],
    };

    const result = validateOp({
      state: baseState,
      connectionActorId: actorId,
      delta: tampered,
      actorClock: { lastCounter: 1, lastLamport: 1, boardMaxLamport: 10 },
    });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("invalid_stamp");
  });

  it("REQ-015: отклоняет голосование от имени чужого voterToken (V7: not_own_vote)", () => {
    const actorId = crypto.randomUUID();
    const created = createSticker(empty(), newClock(actorId), {
      text: "vote target",
      color: "yellow",
      column: "start",
      frac: "a",
    });
    const state = merge(empty(), created.delta);
    const voted = vote(state, created.clock, dotKey(created.dot), "vt:other-user");
    const wire = toWire(voted.delta);

    const result = checkVoteLimit(state, wire.votes[0]?.user ?? "", "vt:my-user", 3);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("not_own_vote");
  });

  it("REQ-006: скрытый стикер и его автор не утекают до reveal даже владельцу", async () => {
    const { server, boardId, ownerId, participant } = await setupBoard("collect");
    const pActor = crypto.randomUUID();
    const oActor = crypto.randomUUID();

    await connectAs(server, boardId, participant, pActor, "Alice");
    const ownerConn = await connectAs(server, boardId, ownerId, oActor, "Owner");

    const { delta } = createSticker(empty(), newClock(pActor), {
      text: "critical anonymous note",
      color: "pink",
      column: "stop",
      frac: "a",
    });

    const opRes = await server.receive(
      ownerConn.conn,
      JSON.stringify({ type: "op", delta: toWire(delta) }),
    );
    // Дополнительно проверяем: чужая операция от имени participant отклонена как stale_dot.
    expect(opRes.outgoing.map((m) => JSON.parse(m.raw) as ServerMessage)[0]).toMatchObject({
      type: "reject",
      reason: "stale_dot",
    });

    // Теперь отправляем от самого participant — owner не должен получить ни broadcast, ни authors.
    const pConn = await connectAs(server, boardId, participant, crypto.randomUUID(), "Alice2");
    const pActor2 = crypto.randomUUID();
    const pConn2 = await connectAs(server, boardId, participant, pActor2, "Alice3");
    const own = createSticker(empty(), newClock(pActor2), {
      text: "secret feedback",
      color: "yellow",
      column: "start",
      frac: "a",
    });
    const accepted = await server.receive(
      pConn2.conn,
      JSON.stringify({ type: "op", delta: toWire(own.delta) }),
    );
    const messagesToOwner = accepted.outgoing.filter((m) => m.to === ownerConn.conn);
    expect(messagesToOwner).toEqual([]);

    // Переподключение owner в collect тоже не раскрывает ни стикер, ни автора.
    const ownerReconnect = await connectAs(server, boardId, ownerId, crypto.randomUUID(), "Owner2");
    expect(ownerReconnect.welcome.meta.revealed).toBe(false);
    expect(ownerReconnect.welcome.meta.authors).toEqual({});
    expect(ownerReconnect.welcome.ops).toEqual([]);
    expect(pConn.welcome.meta.authors).toEqual({});
  });

  it("REQ-016: participant и viewer не могут сбросить голоса (resetVotes → forbidden)", async () => {
    const { server, boardId, participant, viewer, facilitator } = await setupBoard("vote");
    const pConn = await connectAs(server, boardId, participant, crypto.randomUUID(), "P");
    const vConn = await connectAs(server, boardId, viewer, crypto.randomUUID(), "V");
    const fConn = await connectAs(server, boardId, facilitator, crypto.randomUUID(), "F");

    for (const [idx, conn] of [
      [1, pConn.conn],
      [2, vConn.conn],
    ] as const) {
      const res = await server.receive(
        conn,
        JSON.stringify({ type: "command", id: `rv-${idx}`, command: { type: "resetVotes" } }),
      );
      const msgs = res.outgoing.map((m) => JSON.parse(m.raw) as ServerMessage);
      expect(msgs).toContainEqual(
        expect.objectContaining({
          type: "commandResult",
          id: `rv-${idx}`,
          ok: false,
          reason: "forbidden",
        }),
      );
    }

    const okRes = await server.receive(
      fConn.conn,
      JSON.stringify({ type: "command", id: "rv-f", command: { type: "resetVotes" } }),
    );
    expect(okRes.outgoing.map((m) => JSON.parse(m.raw) as ServerMessage)).toContainEqual(
      expect.objectContaining({ type: "commandResult", id: "rv-f", ok: true }),
    );
  });

  it("REQ-003: только owner может назначать фасилитатора (facilitator/participant/viewer → forbidden)", async () => {
    const { server, boardId, ownerId, facilitator, participant, viewer } =
      await setupBoard("group");
    const fConn = await connectAs(server, boardId, facilitator, crypto.randomUUID(), "F");
    const pConn = await connectAs(server, boardId, participant, crypto.randomUUID(), "P");
    const vConn = await connectAs(server, boardId, viewer, crypto.randomUUID(), "V");
    const oConn = await connectAs(server, boardId, ownerId, crypto.randomUUID(), "O");

    for (const [idx, conn] of [
      [1, fConn.conn],
      [2, pConn.conn],
      [3, vConn.conn],
    ] as const) {
      const res = await server.receive(
        conn,
        JSON.stringify({
          type: "command",
          id: `gf-${idx}`,
          command: { type: "grantFacilitator", guestId: participant },
        }),
      );
      expect(res.outgoing.map((m) => JSON.parse(m.raw) as ServerMessage)).toContainEqual(
        expect.objectContaining({
          type: "commandResult",
          id: `gf-${idx}`,
          ok: false,
          reason: "forbidden",
        }),
      );
    }

    const okRes = await server.receive(
      oConn.conn,
      JSON.stringify({
        type: "command",
        id: "gf-o",
        command: { type: "grantFacilitator", guestId: participant },
      }),
    );
    expect(okRes.outgoing.map((m) => JSON.parse(m.raw) as ServerMessage)).toContainEqual(
      expect.objectContaining({ type: "commandResult", id: "gf-o", ok: true }),
    );
  });
});
