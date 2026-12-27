#!/usr/bin/env node
// check:nojs — проверка страниц без JS (AGENTS.md § 6 п. 10, T-032):
//   GET /, GET /robots.txt, GET /llms.txt, GET /b/:boardId/summary.
//
// По умолчанию поднимает временный PostgreSQL (Testcontainers) и сервер Fastify
// на 127.0.0.1:0, проверяет ответы реальным `curl` и парсит HTML/заголовки.
// Если задан CHECK_NOJS_BASE_URL — проверяет уже запущенный инстанс.
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const root = path.resolve(import.meta.dirname, "../..");
const errors = [];

function newestSourceMtimeMs(dir) {
  let newest = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      newest = Math.max(newest, newestSourceMtimeMs(full));
    } else if (/\.ts$/.test(entry.name) && !entry.name.endsWith(".test.ts")) {
      newest = Math.max(newest, statSync(full).mtimeMs);
    }
  }
  return newest;
}

function assertFreshDist(relDir, label) {
  const pkgDir = path.join(root, relDir);
  const srcDir = path.join(pkgDir, "src");
  const distDir = path.join(pkgDir, "dist");
  const buildInfoFile = path.join(pkgDir, "tsconfig.tsbuildinfo");
  if (!existsSync(distDir)) {
    console.error(`check:nojs: отсутствует ${relDir}/dist — запустите npm run check:types`);
    process.exit(1);
  }
  const markerFile = existsSync(buildInfoFile) ? buildInfoFile : distDir;
  if (newestSourceMtimeMs(srcDir) > statSync(markerFile).mtimeMs) {
    console.error(
      `check:nojs: сборка ${label} устарела (src новее ${path.basename(markerFile)}) — запустите npm run check:types`,
    );
    process.exit(1);
  }
}

function parseHeaders(raw) {
  const blocks = raw
    .split(/\r?\n\r?\n/)
    .map((block) => block.trim())
    .filter((block) => block.startsWith("HTTP/"));
  const lastBlock = blocks[blocks.length - 1] ?? "";
  const headers = new Map();
  for (const line of lastBlock.split(/\r?\n/).slice(1)) {
    const idx = line.indexOf(":");
    if (idx === -1) continue;
    const key = line.slice(0, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim();
    headers.set(key, value);
  }
  return headers;
}

async function curlRequest(url, options = {}) {
  const tempDir = mkdtempSync(path.join(tmpdir(), "retro-nojs-"));
  const headerPath = path.join(tempDir, "headers.txt");
  const bodyPath = path.join(tempDir, "body.txt");
  try {
    const args = [
      "-sS",
      "--max-time",
      "15",
      "-D",
      headerPath,
      "-o",
      bodyPath,
      "-w",
      "%{http_code}",
    ];
    if (options.method) {
      args.push("-X", options.method);
    }
    for (const [key, value] of Object.entries(options.headers ?? {})) {
      args.push("-H", `${key}: ${value}`);
    }
    if (options.body !== undefined) {
      args.push("--data-raw", options.body);
    }
    args.push(url);

    // Асинхронный execFile обязателен: Fastify работает в том же процессе Node,
    // синхронный execFileSync заблокировал бы event loop и повесил бы запрос.
    const { stdout } = await execFileAsync("curl", args, { encoding: "utf8" });
    const status = Number(stdout.trim());
    const headers = parseHeaders(readFileSync(headerPath, "utf8"));
    const body = readFileSync(bodyPath, "utf8");
    return { status, headers, body };
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

function assertStrictHtml(name, res) {
  const contentType = res.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().includes("text/html")) {
    errors.push(`${name}: ожидался Content-Type text/html, получено "${contentType}"`);
  }
  const csp = res.headers.get("content-security-policy") ?? "";
  if (!csp.includes("default-src 'none'") || !csp.includes("frame-ancestors 'none'")) {
    errors.push(`${name}: ослабленная или отсутствующая CSP: "${csp}"`);
  }
  const lower = res.body.trimStart().toLowerCase();
  if (!lower.startsWith("<!doctype html>")) {
    errors.push(`${name}: ответ не начинается с <!doctype html>`);
  }
  if (lower.includes("<script")) {
    errors.push(`${name}: обнаружен запрещённый тег <script>`);
  }
  if (lower.includes("<style") || /\bstyle\s*=/i.test(res.body)) {
    errors.push(`${name}: обнаружен inline-style или <style>`);
  }
}

async function checkPublicEndpoints(baseUrl) {
  const landing = await curlRequest(`${baseUrl}/`);
  if (landing.status !== 200) {
    errors.push(`GET /: ожидался 200, получено ${landing.status}`);
  } else {
    assertStrictHtml("GET /", landing);
    if (!/<h1[\s>]/i.test(landing.body)) errors.push("GET /: отсутствует <h1>");
    for (const marker of ["collect", "group", "vote", "discuss", "actions", "/summary"]) {
      if (!landing.body.includes(marker)) {
        errors.push(`GET /: отсутствует ожидаемый текст "${marker}"`);
      }
    }
    for (const href of ['href="/healthz"', 'href="/robots.txt"', 'href="/llms.txt"']) {
      if (!landing.body.includes(href)) {
        errors.push(`GET /: отсутствует ссылка ${href}`);
      }
    }
  }

  const robots = await curlRequest(`${baseUrl}/robots.txt`);
  if (robots.status !== 200) {
    errors.push(`GET /robots.txt: ожидался 200, получено ${robots.status}`);
  } else {
    const contentType = robots.headers.get("content-type") ?? "";
    if (!contentType.toLowerCase().includes("text/plain")) {
      errors.push(`GET /robots.txt: ожидался text/plain, получено "${contentType}"`);
    }
    for (const line of ["User-agent: *", "Disallow: /api/", "Disallow: /b/", "Allow: /"]) {
      if (!robots.body.includes(line)) {
        errors.push(`GET /robots.txt: отсутствует строка "${line}"`);
      }
    }
  }

  const llms = await curlRequest(`${baseUrl}/llms.txt`);
  if (llms.status !== 200) {
    errors.push(`GET /llms.txt: ожидался 200, получено ${llms.status}`);
  } else {
    const contentType = llms.headers.get("content-type") ?? "";
    if (!contentType.toLowerCase().includes("text/plain")) {
      errors.push(`GET /llms.txt: ожидался text/plain, получено "${contentType}"`);
    }
    const lower = llms.body.toLowerCase();
    if (!lower.includes("retro") || !lower.includes("delta-crdt")) {
      errors.push("GET /llms.txt: отсутствует описание Retro / delta-CRDT");
    }
    for (const token of ["/healthz", "/robots.txt"]) {
      if (!llms.body.includes(token)) {
        errors.push(`GET /llms.txt: отсутствует упоминание "${token}"`);
      }
    }
  }
}

async function runSelfHosted() {
  assertFreshDist("packages/crdt", "packages/crdt");
  assertFreshDist("packages/protocol", "packages/protocol");
  assertFreshDist("packages/server-core", "packages/server-core");
  assertFreshDist("apps/server", "apps/server");

  const [
    { PostgreSqlContainer },
    { Pool },
    { drizzle },
    { migrate },
    { eq },
    { createSticker, dotKey, empty, newClock, toWire },
    { buildApp },
    schema,
    { appendOp },
    { recordAuthor },
  ] = await Promise.all([
    import("@testcontainers/postgresql"),
    import("pg"),
    import("drizzle-orm/node-postgres"),
    import("drizzle-orm/node-postgres/migrator"),
    import("drizzle-orm"),
    import("../../packages/crdt/dist/index.js"),
    import("../../apps/server/dist/app.js"),
    import("../../apps/server/dist/db/schema.js"),
    import("../../apps/server/dist/ops/log.js"),
    import("../../apps/server/dist/ops/authors.js"),
  ]);

  let container;
  let pool;
  let app;
  try {
    container = await new PostgreSqlContainer("postgres:17-alpine").start();
    pool = new Pool({ connectionString: container.getConnectionUri() });
    const db = drizzle(pool, { schema });
    await migrate(db, { migrationsFolder: path.join(root, "apps/server/drizzle") });

    app = buildApp({ db, voterTokenSecret: "check-nojs-secret" });
    const baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });

    await checkPublicEndpoints(baseUrl);

    const ownerId = crypto.randomUUID();
    const createRes = await curlRequest(`${baseUrl}/api/boards`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-guest-id": ownerId,
      },
      body: JSON.stringify({
        title: "NoJS Check Board",
        displayName: "NoJS Owner",
      }),
    });
    if (createRes.status !== 201) {
      errors.push(`POST /api/boards: ожидался 201, получено ${createRes.status}`);
      return;
    }
    const { boardId } = JSON.parse(createRes.body);

    const actorId = crypto.randomUUID();
    const xssPayload = "<script>window.__xss=1</script>";
    const sticker = createSticker(empty(), newClock(actorId), {
      column: "start",
      frac: "a",
      text: xssPayload,
      color: "yellow",
    });
    const entityId = dotKey(sticker.dot);
    await appendOp(db, {
      boardId,
      dot: sticker.dot,
      lamport: sticker.clock.lamport,
      delta: toWire(sticker.delta),
    });
    await recordAuthor(db, boardId, entityId, ownerId);

    // До reveal — 409 для owner
    const collectRes = await curlRequest(`${baseUrl}/b/${boardId}/summary`, {
      headers: { "x-guest-id": ownerId },
    });
    if (collectRes.status !== 409) {
      errors.push(`GET /b/:id/summary (collect): ожидался 409, получено ${collectRes.status}`);
    } else {
      assertStrictHtml("GET /b/:id/summary (409)", collectRes);
    }

    await db
      .update(schema.boards)
      .set({ phase: "discuss", revealSeq: 1 })
      .where(eq(schema.boards.id, boardId));

    // Без заголовка — 400
    const noGuestRes = await curlRequest(`${baseUrl}/b/${boardId}/summary`);
    if (noGuestRes.status !== 400) {
      errors.push(
        `GET /b/:id/summary (без X-Guest-Id): ожидался 400, получено ${noGuestRes.status}`,
      );
    } else {
      assertStrictHtml("GET /b/:id/summary (400)", noGuestRes);
    }

    // Посторонний — 404
    const outsiderRes = await curlRequest(`${baseUrl}/b/${boardId}/summary`, {
      headers: { "x-guest-id": crypto.randomUUID() },
    });
    if (outsiderRes.status !== 404) {
      errors.push(`GET /b/:id/summary (чужой): ожидался 404, получено ${outsiderRes.status}`);
    } else {
      assertStrictHtml("GET /b/:id/summary (404)", outsiderRes);
    }

    // Владелец после reveal — 200 и экранированный XSS
    const summaryRes = await curlRequest(`${baseUrl}/b/${boardId}/summary`, {
      headers: { "x-guest-id": ownerId },
    });
    if (summaryRes.status !== 200) {
      errors.push(`GET /b/:id/summary (owner): ожидался 200, получено ${summaryRes.status}`);
    } else {
      assertStrictHtml("GET /b/:id/summary (200)", summaryRes);
      if (!summaryRes.body.includes("NoJS Check Board")) {
        errors.push("GET /b/:id/summary (200): отсутствует заголовок доски");
      }
      const escaped = "&lt;script&gt;window.__xss=1&lt;/script&gt;";
      if (!summaryRes.body.includes(escaped)) {
        errors.push(`GET /b/:id/summary (200): отсутствует экранированный текст "${escaped}"`);
      }
    }
  } finally {
    if (app) await app.close();
    if (pool) await pool.end();
    if (container) await container.stop();
  }
}

const externalBaseUrl = process.env.CHECK_NOJS_BASE_URL?.replace(/\/+$/, "");
if (externalBaseUrl) {
  await checkPublicEndpoints(externalBaseUrl);
  const summaryPath = process.env.CHECK_NOJS_SUMMARY_PATH;
  const guestId = process.env.CHECK_NOJS_GUEST_ID;
  if (summaryPath && guestId) {
    const res = await curlRequest(`${externalBaseUrl}${summaryPath}`, {
      headers: { "x-guest-id": guestId },
    });
    if (res.status !== 200) {
      errors.push(`GET ${summaryPath}: ожидался 200, получено ${res.status}`);
    } else {
      assertStrictHtml(`GET ${summaryPath}`, res);
    }
  }
} else {
  await runSelfHosted();
}

const mode = externalBaseUrl ? `remote (${externalBaseUrl})` : "self-hosted (Testcontainers)";
if (errors.length > 0) {
  console.error(`check:nojs [${mode}]: FAILED (${errors.length})`);
  for (const error of errors) console.error(`  ✗ ${error}`);
  process.exit(1);
}
console.log(`check:nojs [${mode}]: ok (/, /robots.txt, /llms.txt, /b/:id/summary)`);
