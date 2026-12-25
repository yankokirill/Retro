#!/usr/bin/env node
// check:perms — сверка матрицы прав (docs/security/permissions.md) с реальным кодом
// обработчиков (@retro/server-core и apps/server). Веха В5 (AGENTS.md § 5, § 8).
//
// Падает, если:
//   - в матрице отсутствует любой вариант StickerAction из rules/permissions.ts;
//   - любое запрещённое действие проходит для роли/фазы/владения;
//   - любое разрешённое действие отклоняется для роли/фазы/владения;
//   - в REST-сервисе/роутах пропала проверка ролей или раскрытия.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "../..");
const read = (rel) => readFileSync(path.join(root, rel), "utf8");

function newestSourceMtimeMs(dir) {
  let newest = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      newest = Math.max(newest, newestSourceMtimeMs(full));
    } else if (/\.ts$/.test(entry.name)) {
      newest = Math.max(newest, statSync(full).mtimeMs);
    }
  }
  return newest;
}

function assertFreshDist(pkgName) {
  const pkgDir = path.join(root, "packages", pkgName);
  const srcDir = path.join(pkgDir, "src");
  const distFile = path.join(pkgDir, "dist", "index.js");
  const buildInfoFile = path.join(pkgDir, "tsconfig.tsbuildinfo");
  if (!existsSync(distFile)) {
    console.error(
      `check:perms: отсутствует ${path.relative(root, distFile)} — запустите npm run check:types`,
    );
    process.exit(1);
  }
  const markerFile = existsSync(buildInfoFile) ? buildInfoFile : distFile;
  const srcTime = newestSourceMtimeMs(srcDir);
  const markerTime = statSync(markerFile).mtimeMs;
  if (srcTime > markerTime) {
    console.error(
      `check:perms: сборка packages/${pkgName}/dist устарела (src новее ${path.basename(markerFile)}) — запустите npm run check:types`,
    );
    process.exit(1);
  }
}

assertFreshDist("crdt");
assertFreshDist("server-core");

const { checkPermission, checkVotePermission, createBoardServer, createMemoryBoardStore } =
  await import("../../packages/server-core/dist/index.js");
const { createSticker, empty, newClock, toWire } = await import(
  "../../packages/crdt/dist/index.js"
);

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
      for (const phase of PHASES) {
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
    // Сквозная проверка через createBoardServer: ни одна роль (включая owner)
    // не должна получить ни live broadcast, ни authors/ops в welcome до reveal.
    for (const role of ROLES) {
      checks++;
      const store = createMemoryBoardStore();
      const boardId = crypto.randomUUID();
      const ownerId = crypto.randomUUID();
      const authorGuestId = crypto.randomUUID();
      const viewerGuestId = role === "owner" ? ownerId : crypto.randomUUID();
      const authorActorId = crypto.randomUUID();

      store.createBoard({
        id: boardId,
        title: "reveal invariant",
        ownerId,
        ownerName: "Owner",
        voteLimit: 3,
      });
      store.addMember(boardId, authorGuestId, "participant", "Alice");
      if (role !== "owner") {
        store.addMember(boardId, viewerGuestId, role, `Viewer-${role}`);
      }

      const server = createBoardServer({
        store,
        voterToken: (b, g) => `tok:${b}:${g}`,
        now: () => 1_700_000_000_000,
      });

      const authorConn = "conn-author";
      const viewerConn = "conn-viewer";
      server.open(authorConn, boardId);
      server.open(viewerConn, boardId);
      await server.receive(
        authorConn,
        JSON.stringify({
          type: "hello",
          protocol: 1,
          guestId: authorGuestId,
          displayName: "Alice",
          actorId: authorActorId,
          lastSeq: null,
        }),
      );
      await server.receive(
        viewerConn,
        JSON.stringify({
          type: "hello",
          protocol: 1,
          guestId: viewerGuestId,
          displayName: `Viewer-${role}`,
          actorId: crypto.randomUUID(),
          lastSeq: null,
        }),
      );

      const { delta } = createSticker(empty(), newClock(authorActorId), {
        text: "secret feedback",
        color: "yellow",
        column: "start",
        frac: "a",
      });
      const opRes = await server.receive(
        authorConn,
        JSON.stringify({ type: "op", delta: toWire(delta) }),
      );
      const liveToViewer = opRes.outgoing.filter((m) => m.to === viewerConn);
      if (liveToViewer.length > 0) {
        errors.push(`INVARIANT revealHiddenAuthor (role=${role}): чужой стикер утёк в broadcast`);
      }

      const reconnectConn = "conn-viewer-reconnect";
      server.open(reconnectConn, boardId);
      const reconnectRes = await server.receive(
        reconnectConn,
        JSON.stringify({
          type: "hello",
          protocol: 1,
          guestId: viewerGuestId,
          displayName: `Viewer-${role}`,
          actorId: crypto.randomUUID(),
          lastSeq: null,
        }),
      );
      const welcome = reconnectRes.outgoing
        .map((m) => JSON.parse(m.raw))
        .find((m) => m.type === "welcome");
      if (
        welcome?.meta.revealed !== false ||
        Object.keys(welcome.meta.authors).length > 0 ||
        welcome.ops.length > 0
      ) {
        errors.push(
          `INVARIANT revealHiddenAuthor (role=${role}): чужой стикер или автор утёк в welcome`,
        );
      }
    }
  } else if (row.kind === "rest") {
    // Структурная проверка ролей/гейтов и кодов ответа в REST-сервисе и роутах app.ts.
    const serviceSrc = read("apps/server/src/boards/service.ts");
    const appSrc = read("apps/server/src/app.ts");
    checks++;
    if (row.action === "export") {
      if (!/phase\s*===\s*"collect"[\s\S]{0,120}not_revealed/.test(serviceSrc)) {
        errors.push(
          "REST export: в boards/service.ts не найден отказ not_revealed для фазы collect",
        );
      }
      if (
        !/\/api\/boards\/:boardId\/export[\s\S]{0,900}not_found[\s\S]{0,160}404[\s\S]{0,300}not_revealed[\s\S]{0,200}409/.test(
          appSrc,
        )
      ) {
        errors.push("REST export: в app.ts не найдена связка 404 (not_found) и 409 (not_revealed)");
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
      if (
        !/\/api\/boards\/:boardId\/members[\s\S]{0,900}not_found[\s\S]{0,160}404[\s\S]{0,300}forbidden[\s\S]{0,200}403/.test(
          appSrc,
        )
      ) {
        errors.push(
          "REST listMembers: в app.ts не найдена связка 404 (not_found) и 403 (forbidden)",
        );
      }
    } else if (row.action === "deleteBoard" || row.action === "restoreBoard") {
      const fnName = row.action;
      const fnStart = serviceSrc.indexOf(`export async function ${fnName}`);
      const fnSlice = fnStart === -1 ? "" : serviceSrc.slice(fnStart, fnStart + 800);
      if (!/role\s*!==\s*"owner"/.test(fnSlice)) {
        errors.push(`REST ${row.action}: в boards/service.ts не найдена проверка role !== "owner"`);
      }
      if (row.action === "deleteBoard") {
        if (
          !/app\.delete[\s\S]{0,700}parsed\.data\.confirm\s*!==\s*boardId\.data[\s\S]{0,700}not_found[\s\S]{0,160}404[\s\S]{0,300}forbidden[\s\S]{0,200}403/.test(
            appSrc,
          )
        ) {
          errors.push(
            "REST deleteBoard: в app.ts не найдена проверка confirm: boardId и связка 404/403",
          );
        }
      } else if (
        !/\/api\/boards\/:boardId\/restore[\s\S]{0,900}not_found[\s\S]{0,160}404[\s\S]{0,300}forbidden[\s\S]{0,200}403/.test(
          appSrc,
        )
      ) {
        errors.push(
          "REST restoreBoard: в app.ts не найдена связка 404 (not_found) и 403 (forbidden)",
        );
      }
    } else {
      errors.push(`Неизвестное REST-действие в матрице: "${row.action}"`);
    }
  } else {
    errors.push(`Неизвестный kind "${row.kind}" для действия "${row.action}"`);
  }
}

console.log(`check:perms: проверено ${rows.length} действий, ${checks} комбинаций/инвариантов`);
if (errors.length > 0) {
  for (const error of errors) console.error(`  ✗ ${error}`);
  process.exit(1);
}
