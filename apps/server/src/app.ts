import websocketPlugin from "@fastify/websocket";
import {
  boardIdSchema,
  createBoardRequestSchema,
  deleteBoardRequestSchema,
  displayNameSchema,
  type ErrorResponse,
  GUEST_ID_HEADER,
  guestIdSchema,
  LIMITS,
  linkTokenSchema,
} from "@retro/protocol";
import Fastify, { type FastifyInstance } from "fastify";
import fp from "fastify-plugin";
import type { Db } from "./boards/service.js";
import * as boardsService from "./boards/service.js";
import {
  LLMS_TXT,
  prefersJsonAccept,
  renderErrorPage,
  renderLandingPage,
  renderSummaryPage,
  ROBOTS_TXT,
} from "./ssr/html.js";
import { registerBoardWebSocket } from "./ws/gateway.js";
import { DEFAULT_WS_LIMITS, type WsLimits } from "./ws/limits.js";

export interface AppDeps {
  readonly db?: Db;
  /** `VOTER_TOKEN_SECRET` — обязателен вместе с `db`, чтобы поднять WS-маршрут (T-009). */
  readonly voterTokenSecret?: string;
  /** Источник времени для окна восстановления доски (T-021) и rate limiter (В5); по умолчанию `Date.now`. */
  readonly now?: () => number;
  /** Явно разрешённые `Origin` для WS-подключений (В5, CSWSH), помимо same-origin. */
  readonly allowedOrigins?: readonly string[];
  /** Переопределение лимитов WS-шлюза (В5); по умолчанию `DEFAULT_WS_LIMITS`. */
  readonly wsLimits?: Partial<WsLimits>;
}

function requireDb(db: Db | undefined): Db {
  if (!db) throw new Error("buildApp: db dependency required for this route");
  return db;
}

const INVALID_SHAPE = (message: string): ErrorResponse => ({ error: "invalid_shape", message });

/** `undefined` — заголовок отсутствует или не UUID (docs/spec/protocol.md § 2). */
function requireGuestId(
  headers: Record<string, string | string[] | undefined>,
): string | undefined {
  const value = headers[GUEST_ID_HEADER];
  if (typeof value !== "string") return undefined;
  const parsed = guestIdSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

/**
 * Собирает Fastify-приложение без запуска слушателя порта — так его можно
 * протестировать через `app.inject()` без реальной сети (см. src/app.test.ts)
 * и переиспользовать в src/server.ts для боевого запуска. `deps.db`
 * опционален, чтобы тесты `/healthz` и `/`, которым БД не нужна, не требовали
 * `DATABASE_URL` — маршруты доски требуют его реально (`requireDb`).
 */
export function buildApp(deps: AppDeps = {}): FastifyInstance {
  const app = Fastify({ logger: true });

  // В5: базовые защитные заголовки для всех HTTP-ответов (API отдаёт только JSON).
  app.addHook("onSend", async (_request, reply, payload) => {
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("Referrer-Policy", "strict-origin-when-cross-origin");
    reply.header("X-Frame-Options", "DENY");
    if (!reply.hasHeader("Content-Security-Policy")) {
      reply.header("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'");
    }
    return payload;
  });

  app.get("/healthz", async () => ({ status: "ok" }));

  // T-032: публичные маршруты без JS. Для обратной совместимости В1 при явном
  // `Accept: application/json` (без предпочтения HTML) отдаётся JSON-статус.
  app.get("/", async (request, reply) => {
    if (prefersJsonAccept(request.headers.accept)) {
      return {
        service: "retro-server",
        status: "ok",
        healthz: "/healthz",
      };
    }
    return reply.code(200).type("text/html; charset=utf-8").send(renderLandingPage());
  });

  app.get("/robots.txt", async (_request, reply) => {
    return reply.code(200).type("text/plain; charset=utf-8").send(ROBOTS_TXT);
  });

  app.get("/llms.txt", async (_request, reply) => {
    return reply.code(200).type("text/plain; charset=utf-8").send(LLMS_TXT);
  });

  // T-032, REQ-020, REQ-006, REQ-002 кр. 8 — SSR-сводка доски без JS.
  app.get<{ Params: { boardId: string } }>("/b/:boardId/summary", async (request, reply) => {
    reply.type("text/html; charset=utf-8");
    const guestId = requireGuestId(request.headers);
    if (!guestId) {
      return reply
        .code(400)
        .send(
          renderErrorPage(400, "Требуется идентификатор гостя", "Передайте UUID в X-Guest-Id."),
        );
    }
    const boardId = boardIdSchema.safeParse(request.params.boardId);
    if (!boardId.success) {
      return reply
        .code(400)
        .send(renderErrorPage(400, "Некорректный адрес доски", "boardId должен быть UUID."));
    }
    const result = await boardsService.getBoardSummary(requireDb(deps.db), {
      boardId: boardId.data,
      guestId,
    });
    if (result.kind === "not_found") {
      return reply
        .code(404)
        .send(renderErrorPage(404, "Доска не найдена", "Доска недоступна или удалена."));
    }
    if (result.kind === "not_revealed") {
      return reply
        .code(409)
        .send(
          renderErrorPage(
            409,
            "Итоги ещё скрыты",
            "Сводка доступна только после выхода из фазы collect (reveal).",
          ),
        );
    }
    return reply.code(200).send(renderSummaryPage(result.data));
  });

  // REQ-001, REQ-002, ADR-0007 — docs/spec/protocol.md § 7.
  app.post("/api/boards", async (request, reply) => {
    const guestId = requireGuestId(request.headers);
    if (!guestId) {
      const body: ErrorResponse = { error: "missing_guest_id", message: "X-Guest-Id required" };
      return reply.code(400).send(body);
    }
    const parsed = createBoardRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      const body: ErrorResponse = { error: "invalid_shape", message: parsed.error.message };
      return reply.code(400).send(body);
    }
    const result = await boardsService.createBoard(requireDb(deps.db), {
      title: parsed.data.title,
      displayName: parsed.data.displayName,
      voteLimit: parsed.data.voteLimit ?? LIMITS.voteLimit.default,
      ownerId: guestId,
    });
    return reply.code(201).send(result);
  });

  app.get<{ Params: { linkToken: string }; Querystring: { displayName?: string } }>(
    "/api/boards/join/:linkToken",
    async (request, reply) => {
      const guestId = requireGuestId(request.headers);
      if (!guestId) {
        const body: ErrorResponse = { error: "missing_guest_id", message: "X-Guest-Id required" };
        return reply.code(400).send(body);
      }
      const linkToken = linkTokenSchema.safeParse(request.params.linkToken);
      if (!linkToken.success) {
        return reply.code(400).send(INVALID_SHAPE("linkToken must be a UUID"));
      }
      // Обязательный query-параметр (у GET нет тела); используется только при
      // первом заходе, на повторном — функционально игнорируется (protocol.md § 7).
      const displayName = displayNameSchema.safeParse(request.query.displayName);
      if (!displayName.success) {
        return reply
          .code(400)
          .send(INVALID_SHAPE("displayName query param required and must be 1-50 chars"));
      }
      const result = await boardsService.joinByLink(requireDb(deps.db), {
        linkToken: linkToken.data,
        guestId,
        displayName: displayName.data,
      });
      if (!result) {
        const body: ErrorResponse = { error: "not_found", message: "invalid invite link" };
        return reply.code(404).send(body);
      }
      return reply.code(200).send(result);
    },
  );

  app.get<{ Params: { boardId: string } }>("/api/boards/:boardId", async (request, reply) => {
    const guestId = requireGuestId(request.headers);
    if (!guestId) {
      const body: ErrorResponse = { error: "missing_guest_id", message: "X-Guest-Id required" };
      return reply.code(400).send(body);
    }
    const boardId = boardIdSchema.safeParse(request.params.boardId);
    if (!boardId.success) {
      return reply.code(400).send(INVALID_SHAPE("boardId must be a UUID"));
    }
    const result = await boardsService.getBoardForGuest(requireDb(deps.db), {
      boardId: boardId.data,
      guestId,
    });
    if (!result) {
      const body: ErrorResponse = { error: "not_found", message: "board not found" };
      return reply.code(404).send(body);
    }
    return reply.code(200).send(result);
  });

  // T-018 — docs/spec/protocol.md § 7.
  app.get<{ Params: { boardId: string } }>(
    "/api/boards/:boardId/members",
    async (request, reply) => {
      const guestId = requireGuestId(request.headers);
      if (!guestId) {
        const body: ErrorResponse = { error: "missing_guest_id", message: "X-Guest-Id required" };
        return reply.code(400).send(body);
      }
      const boardId = boardIdSchema.safeParse(request.params.boardId);
      if (!boardId.success) {
        return reply.code(400).send(INVALID_SHAPE("boardId must be a UUID"));
      }
      const result = await boardsService.listMembers(requireDb(deps.db), {
        boardId: boardId.data,
        guestId,
      });
      if (result.kind === "not_found") {
        const body: ErrorResponse = { error: "not_found", message: "board not found" };
        return reply.code(404).send(body);
      }
      if (result.kind === "forbidden") {
        const body: ErrorResponse = { error: "forbidden", message: "facilitator role required" };
        return reply.code(403).send(body);
      }
      return reply.code(200).send({ members: result.members });
    },
  );

  // T-020, REQ-020 — docs/spec/protocol.md § 7.
  app.get<{ Params: { boardId: string } }>(
    "/api/boards/:boardId/export",
    async (request, reply) => {
      const guestId = requireGuestId(request.headers);
      if (!guestId) {
        const body: ErrorResponse = { error: "missing_guest_id", message: "X-Guest-Id required" };
        return reply.code(400).send(body);
      }
      const boardId = boardIdSchema.safeParse(request.params.boardId);
      if (!boardId.success) {
        return reply.code(400).send(INVALID_SHAPE("boardId must be a UUID"));
      }
      const result = await boardsService.exportBoard(requireDb(deps.db), {
        boardId: boardId.data,
        guestId,
      });
      if (result.kind === "not_found") {
        const body: ErrorResponse = { error: "not_found", message: "board not found" };
        return reply.code(404).send(body);
      }
      if (result.kind === "not_revealed") {
        const body: ErrorResponse = {
          error: "not_revealed",
          message: "board has not been revealed yet",
        };
        return reply.code(409).send(body);
      }
      return reply.code(200).send(result.data);
    },
  );

  const now = deps.now ?? Date.now;

  // T-021, REQ-021 — docs/spec/protocol.md § 7.
  app.delete<{ Params: { boardId: string } }>("/api/boards/:boardId", async (request, reply) => {
    const guestId = requireGuestId(request.headers);
    if (!guestId) {
      const body: ErrorResponse = { error: "missing_guest_id", message: "X-Guest-Id required" };
      return reply.code(400).send(body);
    }
    const boardId = boardIdSchema.safeParse(request.params.boardId);
    if (!boardId.success) {
      return reply.code(400).send(INVALID_SHAPE("boardId must be a UUID"));
    }
    const parsed = deleteBoardRequestSchema.safeParse(request.body);
    if (!parsed.success || parsed.data.confirm !== boardId.data) {
      return reply.code(400).send(INVALID_SHAPE("body must include { confirm: boardId }"));
    }
    const result = await boardsService.deleteBoard(requireDb(deps.db), {
      boardId: boardId.data,
      guestId,
      now,
    });
    if (result.kind === "not_found") {
      const body: ErrorResponse = { error: "not_found", message: "board not found" };
      return reply.code(404).send(body);
    }
    if (result.kind === "forbidden") {
      const body: ErrorResponse = { error: "forbidden", message: "owner role required" };
      return reply.code(403).send(body);
    }
    return reply.code(202).send({ status: "deleted" });
  });

  app.post<{ Params: { boardId: string } }>(
    "/api/boards/:boardId/restore",
    async (request, reply) => {
      const guestId = requireGuestId(request.headers);
      if (!guestId) {
        const body: ErrorResponse = { error: "missing_guest_id", message: "X-Guest-Id required" };
        return reply.code(400).send(body);
      }
      const boardId = boardIdSchema.safeParse(request.params.boardId);
      if (!boardId.success) {
        return reply.code(400).send(INVALID_SHAPE("boardId must be a UUID"));
      }
      const result = await boardsService.restoreBoard(requireDb(deps.db), {
        boardId: boardId.data,
        guestId,
        now,
      });
      if (result.kind === "not_found") {
        const body: ErrorResponse = { error: "not_found", message: "board not found" };
        return reply.code(404).send(body);
      }
      if (result.kind === "forbidden") {
        const body: ErrorResponse = { error: "forbidden", message: "owner role required" };
        return reply.code(403).send(body);
      }
      if (result.kind === "expired") {
        const body: ErrorResponse = {
          error: "expired",
          message: "board restore window (7 days) has expired",
        };
        return reply.code(410).send(body);
      }
      return reply.code(200).send({ status: "restored" });
    },
  );

  // T-009. Отдельный `if`, не `requireDb` — WS-маршрут не нужен тестам
  // /healthz и /, которым БД не нужна вовсе (в отличие от REST-маршрутов
  // досок, которые требуют БД безусловно).
  if (deps.db && deps.voterTokenSecret) {
    const db = deps.db;
    const voterTokenSecret = deps.voterTokenSecret;
    const wsLimits = { ...DEFAULT_WS_LIMITS, ...deps.wsLimits };
    // `app.register(websocketPlugin)` асинхронно откладывается в очередь
    // avvio — само тело плагина (в т.ч. его `onRoute`-хук, которым он
    // подменяет обработчик маршрута на настоящий WS-апгрейд) выполняется
    // не раньше `.ready()`. Обычный синхронный `app.get(path, {websocket:
    // true}, handler)` сразу после `app.register(websocketPlugin)` успевает
    // зарегистрировать маршрут и вызвать `onRoute` РАНЬШЕ, чем плагин
    // реально поднимется — хук просто не видит этот маршрут, и `handler`
    // вызывается как обычный HTTP-обработчик `(request, reply)`, а не
    // WS-обработчик `(socket, request)` (проверено эмпирически, не в
    // документации @fastify/websocket). Вложенный `register` с `await`
    // внутри — стандартный способ дождаться реальной загрузки плагина
    // перед регистрацией маршрута, который на него рассчитывает. `fp()`
    // (skip-override) обязателен: без него эта функция сама создаёт новый
    // дочерний контекст инкапсуляции, и декораторы `@fastify/websocket`
    // (`injectWS`, `websocketServer`) осели бы на нём, а не на `app`.
    app.register(
      fp(async (instance) => {
        await instance.register(websocketPlugin, {
          options: { maxPayload: wsLimits.maxPayloadBytes },
        });
        registerBoardWebSocket(instance, {
          db,
          voterTokenSecret,
          allowedOrigins: deps.allowedOrigins,
          limits: wsLimits,
          now,
        });
      }),
    );
  }

  return app;
}
