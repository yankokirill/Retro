#!/usr/bin/env node
// check:perms — сверка матрицы прав (docs/security/permissions.md) с реальным кодом
// обработчиков (@retro/server-core и apps/server). Веха В5 (AGENTS.md § 5, § 8).
//
// Падает, если:
//   - в матрице отсутствует любой вариант StickerAction из rules/permissions.ts;
//   - любое запрещённое действие проходит для роли/фазы/владения;
//   - любое разрешённое действие отклоняется для роли/фазы/владения;
//   - в REST-сервисе/роутах пропала проверка ролей или раскрытия.
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  checkPermission,
  checkVotePermission,
  createBoardServer,
  createMemoryBoardStore,
  projectVisible,
} from "../../packages/server-core/dist/index.js";
import { createSticker, dotKey, empty, newClock, toWire } from "../../packages/crdt/dist/index.js";

const root = path.resolve(import.meta.dirname, "../..");
const read = (rel) => readFileSync(path.join(root, rel), "utf8");

const ROLES = ["owner", "facilitator", "participant", "viewer"];
const PHASES = ["collect", "group", "vote", "discuss", "actions"];

function parseMatrix(markdown) {
  const start = markdown.indexOf("<!-- PERMS_MATRIX_START -->");
  const end = markdown.indexOf("<!-- PERMS_MATRIX_END -->");
  if (start === -1 || end === -1 || end <= start) {
    throw new Error("Не найден блок <!-- PERMS_MATRIX_START --> ... <!-- PERMS_MATRIX_END -->");
  }
  const block = markdown.slice(start, end);
  const lines = block
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith("|") && line.endsWith("|"));
  if (lines.length < 3) {
    throw new Error("Таблица матрицы прав пуста или некорректна");
  }
  const splitRow = (line) =>
    line
      .slice(1, -1)
      .split("|")
      .map((cell) => cell.trim());

  const header = splitRow(lines[0]);
  const expectedHeader = ["action", "kind", ...ROLES];
  if (JSON.stringify(header) !== JSON.stringify(expectedHeader)) {
    throw new Error(
      `Заголовок матрицы должен быть ${expectedHeader.join(" | ")}, получено: ${header.join(" | ")}`,
    );
  }

  return lines.slice(2).map((line) => {
    const [action, kind, owner, facilitator, participant, viewer] = splitRow(line);
    return {
      action,
      kind,
      rules: { owner, facilitator, participant, viewer },
    };
  });
}

function isAllowedByRule(rule, phase, isOwn) {
  if (rule === "deny") return false;
  if (rule === "any") return true;
  if (!rule.startsWith("phase:")) {
    throw new Error(`Неизвестный формат правила в матрице: "${rule}"`);
  }
  const rest = rule.slice("phase:".length);
  const [phaseList, flag] = rest.split(";");
  const requireOwnAll = flag === "own";
  for (const part of phaseList.split(",")) {
    const trimmed = part.trim();
    const ownOnly = trimmed.endsWith("(own)");
    const phaseName = ownOnly ? trimmed.slice(0, -"(own)".length) : trimmed;
    if (phaseName === phase) {
      if (requireOwnAll || ownOnly) return isOwn;
      return true;
    }
  }
  return false;
}

function extractStickerActions(source) {
  const match = source.match(/export type StickerAction\s*=([\s\S]*?);/);
  if (!match) throw new Error("Не найден тип StickerAction в rules/permissions.ts");
  return [...match[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
}

async function runCommandViaBoardServer(role, phase, command) {
  const store = createMemoryBoardStore();
  const boardId = crypto.randomUUID();
  const ownerId = crypto.randomUUID();
  const actorGuestId = role === "owner" ? ownerId : crypto.randomUUID();
  const targetParticipantId = crypto.randomUUID();
  const actorId = crypto.randomUUID();

  store.createBoard({
    id: boardId,
    title: "check-perms board",
    ownerId,
    ownerName: "Owner",
    voteLimit: 3,
  });
  await store.updatePhase(boardId, phase, phase === "collect" ? null : 0);
  if (role !== "owner") {
    store.addMember(boardId, actorGuestId, role, role);
  }
  store.addMember(boardId, targetParticipantId, "participant", "Target");

  const server = createBoardServer({
    store,
    voterToken: (b, g) => `tok:${b}:${g}`,
    now: () => 1_700_000_000_000,
  });
  const conn = "conn-1";
  server.open(conn, boardId);

  const helloRes = await server.receive(
    conn,
    JSON.stringify({
      type: "hello",
      protocol: 1,
      guestId: actorGuestId,
      displayName: role,
      actorId,
      lastSeq: null,
    }),
  );
  const welcome = helloRes.outgoing.map((m) => JSON.parse(m.raw)).find((m) => m.type === "welcome");
  if (!welcome || welcome.role !== role) {
    throw new Error(`check-perms: unexpected welcome for role=${role}`);
  }

  const payload =
    command === "setPhase"
      ? { type: "setPhase", phase: phase === "group" ? "vote" : "group" }
      : command === "resetVotes"
        ? { type: "resetVotes" }
        : command === "grantFacilitator"
          ? { type: "grantFacilitator", guestId: targetParticipantId }
          : command === "startTimer"
            ? { type: "startTimer", seconds: 60 }
            : { type: "stopTimer" };

  const cmdRes = await server.receive(
    conn,
    JSON.stringify({ type: "command", id: "cmd-1", command: payload }),
  );
  const result = cmdRes.outgoing
    .map((m) => JSON.parse(m.raw))
    .find((m) => m.type === "commandResult" && m.id === "cmd-1");
  if (!result) {
    throw new Error(`check-perms: no commandResult for ${command} (role=${role}, phase=${phase})`);
  }
  return result;
}

const errors = [];
let checks = 0;

const permissionsMd = read("docs/security/permissions.md");
const rows = parseMatrix(permissionsMd);
const matrixByAction = new Map(rows.map((r) => [r.action, r]));

// 1. Все StickerAction из кода должны быть в матрице.
const permissionsSrc = read("packages/server-core/src/rules/permissions.ts");
for (const action of extractStickerActions(permissionsSrc)) {
  checks++;
  if (!matrixByAction.has(action)) {
    errors.push(`StickerAction "${action}" отсутствует в матрице docs/security/permissions.md`);
  }
}

// 2. Динамическая проверка CRDT, vote, command и инварианта скрытого автора.
for (const row of rows) {
  if (row.kind === "crdt") {
    for (const role of ROLES) {
      for (const phase of PHASES) {
        const ownsToCheck =
          row.action === "editSticker" || row.action === "moveSticker" ? [true, false] : [true];
        for (const isOwn of ownsToCheck) {
          checks++;
          const expected = isAllowedByRule(row.rules[role], phase, isOwn);
          const actual = checkPermission({ role, phase, action: row.action, isOwn });
          if (actual.ok !== expected) {
            errors.push(
              `CRDT ${row.action} (role=${role}, phase=${phase}, isOwn=${isOwn}): ожидалось ${expected ? "ALLOW" : "DENY"}, получено ${actual.ok ? "ALLOW" : `DENY(${actual.reason})`}`,
            );
          }
        }
      }
    }
  } else if (row.kind === "vote") {
    for (const role of ROLES) {
      for (const phase of PHASES) {
        checks++;
        const expected = isAllowedByRule(row.rules[role], phase, true);
        const actual = checkVotePermission({ role, phase, action: row.action });
        if (actual.ok !== expected) {
          errors.push(
            `VOTE ${row.action} (role=${role}, phase=${phase}): ожидалось ${expected ? "ALLOW" : "DENY"}, получено ${actual.ok ? "ALLOW" : `DENY(${actual.reason})`}`,
          );
        }
      }
    }
  } else if (row.kind === "command") {
    for (const role of ROLES) {
      const phasesToCheck = row.action === "startTimer" ? ["discuss"] : ["group"];
      for (const phase of phasesToCheck) {
        checks++;
        const expected = isAllowedByRule(row.rules[role], phase, true);
        const actual = await runCommandViaBoardServer(role, phase, row.action);
        if (actual.ok !== expected) {
          errors.push(
            `COMMAND ${row.action} (role=${role}, phase=${phase}): ожидалось ${expected ? "ALLOW" : "DENY"}, получено ${actual.ok ? "ALLOW" : `DENY(${actual.reason})`}`,
          );
        }
      }
    }
  } else if (row.kind === "invariant" && row.action === "revealHiddenAuthor") {
    // Ни одна роль (включая owner) не должна видеть чужой стикер в collect.
    const authorGuestId = crypto.randomUUID();
    const { delta, dot } = createSticker(empty(), newClock(crypto.randomUUID()), {
      text: "secret feedback",
      color: "yellow",
      column: "start",
      frac: "a",
    });
    const stickerId = dotKey(dot);
    const wire = toWire(delta);
    const authorOf = (id) => (id === stickerId ? authorGuestId : undefined);
    for (const role of ROLES) {
      checks++;
      const viewerGuestId = crypto.randomUUID();
      const projected = projectVisible(wire, authorOf, viewerGuestId);
      const leaked = projected.created.length > 0 || projected.entries.length > 0;
      if (leaked) {
        errors.push(`INVARIANT revealHiddenAuthor (role=${role}): чужой стикер утёк до reveal`);
      }
    }
  } else if (row.kind === "rest") {
    // Структурная проверка наличия ролей/гейтов в REST-сервисе.
    const serviceSrc = read("apps/server/src/boards/service.ts");
    checks++;
    if (row.action === "export") {
      if (!/phase\s*===\s*"collect"[\s\S]{0,120}not_revealed/.test(serviceSrc)) {
        errors.push(
          "REST export: в boards/service.ts не найден отказ not_revealed для фазы collect",
        );
      }
    } else if (row.action === "listMembers") {
      if (
        !/role\s*!==\s*"owner"\s*&&\s*role\s*!==\s*"facilitator"\s*&&\s*board\.phase\s*===\s*"collect"/.test(
          serviceSrc,
        )
      ) {
        errors.push(
          "REST listMembers: в boards/service.ts не найден запрет для participant/viewer в collect",
        );
      }
    } else if (row.action === "deleteBoard" || row.action === "restoreBoard") {
      const fnName = row.action;
      const fnStart = serviceSrc.indexOf(`export async function ${fnName}`);
      const fnSlice = fnStart === -1 ? "" : serviceSrc.slice(fnStart, fnStart + 800);
      if (!/role\s*!==\s*"owner"/.test(fnSlice)) {
        errors.push(`REST ${row.action}: в boards/service.ts не найдена проверка role !== "owner"`);
      }
    }
  }
}

console.log(`check:perms: проверено ${rows.length} действий, ${checks} комбинаций/инвариантов`);
if (errors.length > 0) {
  for (const error of errors) console.error(`  ✗ ${error}`);
  process.exit(1);
}
