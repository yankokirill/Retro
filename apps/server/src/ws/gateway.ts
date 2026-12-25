// T-009…T-013, T-026 — WS-синхронизация (protocol.md § 4–6). T-024: вся
// логика приёма/валидации/рассылки переехала в `@retro/server-core`
// (`createBoardServer`, docs/design/T-005-simulator.md § 3) — этот файл
// теперь только маршрутизация: настоящий сокет ↔ `BoardServer.receive`/
// `.close`. Порядок и атомарность сообщений одного соединения и одной
// доски (H2, находка 1 code-review PR #19) — теперь встроенное свойство
// `createBoardServer` (SIM-05), а не заплатки здесь.

import { randomUUID } from "node:crypto";
import type { WebSocket } from "@fastify/websocket";
import { clientMessageSchema } from "@retro/protocol";
import { type ConnectionId, createBoardServer } from "@retro/server-core";
import type { FastifyInstance } from "fastify";
import type { Db } from "../boards/service.js";
import { PgBoardStore } from "../store/pg-store.js";
import {
  createSlidingWindowLimiter,
  DEFAULT_WS_LIMITS,
  isAllowedOrigin,
  type RateLimiter,
  rawDataByteLength,
  type WsLimits,
} from "./limits.js";
import { computeVoterToken } from "./voter-token.js";

export interface WsGatewayDeps {
  readonly db: Db;
  readonly voterTokenSecret: string;
  readonly allowedOrigins?: readonly string[];
  readonly limits?: Partial<WsLimits>;
  readonly now?: () => number;
}

/** Безопасная отправка в сокет: пропускает CLOSING/CLOSED, чтобы не бросать при разрыве. */
function safeSend(socket: WebSocket, raw: string): boolean {
  if (socket.readyState !== socket.OPEN) return false;
  socket.send(raw);
  return true;
}

/** Извлекает `guestId` только из первого (`hello`) сообщения для привязки rate limiter. */
function extractHelloGuestId(raw: string): string | null {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return null;
  }
  const parsed = clientMessageSchema.safeParse(json);
  if (!parsed.success || parsed.data.type !== "hello") return null;
  return parsed.data.guestId;
}

/**
 * Регистрирует `GET /api/boards/:boardId/ws`. Один сокет = один актор одной
 * доски на время соединения; идентичность приходит первым сообщением
 * (`hello`), не заголовком — у браузерного `WebSocket` нет произвольных
 * заголовков (protocol.md § 4).
 */
export function registerBoardWebSocket(app: FastifyInstance, deps: WsGatewayDeps): void {
  const limits: WsLimits = { ...DEFAULT_WS_LIMITS, ...deps.limits };
  const allowedOrigins = deps.allowedOrigins ?? [];
  const now = deps.now ?? Date.now;

  // Один BoardServer на весь роут (не на сокет) — очередь общая для всех
  // подключений одной доски, как и требует допущение модели (I6, § 8
  // consistency-model.md; queue.ts в @retro/server-core).
  const store = new PgBoardStore(deps.db);
  const server = createBoardServer({
    store,
    now,
    voterToken: (boardId, guestId) => computeVoterToken(deps.voterTokenSecret, boardId, guestId),
    // Тот же предохранитель, что раньше был в этом файле (T-009): «не
    // реализовано/сломано», не диагноз конкретного правила V1–V7 (те уже
    // обработаны внутри createBoardServer и сюда не долетают).
    onInternalError: (error, ctx) => {
      app.log.error(error, `ws message handling failed (board=${ctx.boardId})`);
    },
  });

  // Реальные сокеты по ConnectionId — общие для всего роута (не на доску:
  // ConnectionId уникален глобально), потому что `ReceiveResult.outgoing`
  // адресует сообщения ЛЮБОМУ соединению доски (рассылка другим
  // подписчикам), не только тому, что вызвало `receive`.
  const sockets = new Map<ConnectionId, WebSocket>();
  // Активные соединения на доску для лимита подключений (В5, AGENTS.md § 5).
  // Храним сами сокеты, а не число: это позволяет не считать сокеты в состоянии
  // CLOSING/CLOSED (например, при медленном TCP FIN или в injectWS/Duplexify,
  // где событие "close" на сервере может приходить после closeTimeout 30 с).
  const connectionsByBoard = new Map<string, Set<WebSocket>>();
  // Rate limiter по (boardId, guestId) — открытие нескольких вкладок/сокетов
  // одним участником не позволяет обойти лимит операций в секунду (В5).
  const actorLimiters = new Map<string, { limiter: RateLimiter; lastSeen: number }>();

  function getActorLimiter(boardId: string, guestId: string): RateLimiter {
    const current = now();
    const staleBefore = current - limits.rateWindowMs * 10;
    for (const [key, entry] of actorLimiters) {
      if (entry.lastSeen < staleBefore) actorLimiters.delete(key);
    }
    const key = `${boardId}:${guestId}`;
    const existing = actorLimiters.get(key);
    if (existing) {
      existing.lastSeen = current;
      return existing.limiter;
    }
    const limiter = createSlidingWindowLimiter({
      max: limits.maxOpsPerSecondPerActor,
      windowMs: limits.rateWindowMs,
      now,
    });
    actorLimiters.set(key, { limiter, lastSeen: current });
    return limiter;
  }

  function pruneClosedConnections(boardId: string): Set<WebSocket> {
    let set = connectionsByBoard.get(boardId);
    if (!set) {
      set = new Set();
      connectionsByBoard.set(boardId, set);
      return set;
    }
    for (const conn of set) {
      if (conn.readyState !== conn.CONNECTING && conn.readyState !== conn.OPEN) {
        set.delete(conn);
      }
    }
    return set;
  }

  app.get<{ Params: { boardId: string } }>(
    "/api/boards/:boardId/ws",
    {
      websocket: true,
      // CSWSH (В5, protocol.md § 1): отклоняем чужой Origin ещё до апгрейда на реальном HTTP.
      preValidation: async (request, reply) => {
        if (!isAllowedOrigin(request.headers.origin, request.headers.host, allowedOrigins)) {
          return reply.code(403).send({ error: "forbidden", message: "origin not allowed" });
        }
      },
    },
    (socket, request) => {
      // Вторая линия защиты (в т.ч. для app.injectWS, если он обходит preValidation).
      if (!isAllowedOrigin(request.headers.origin, request.headers.host, allowedOrigins)) {
        safeSend(
          socket,
          JSON.stringify({
            type: "error",
            reason: "forbidden",
            message: "origin not allowed",
          }),
        );
        socket.close();
        return;
      }

      const boardId = request.params.boardId;
      const boardConnections = pruneClosedConnections(boardId);
      if (boardConnections.size >= limits.maxConnectionsPerBoard) {
        safeSend(
          socket,
          JSON.stringify({
            type: "error",
            reason: "rate_limited",
            message: "board connection limit reached",
          }),
        );
        socket.close();
        return;
      }
      boardConnections.add(socket);

      // ID соединения — внутренний ключ BoardServer, не часть протокола;
      // сокету не нужно (и не должно) быть в курсе своего собственного ID.
      const connection = randomUUID();
      sockets.set(connection, socket);
      server.open(connection, boardId);

      // До валидного `hello` действует fallback-ограничитель на сокет; после
      // `hello` он заменяется общим лимитером `(boardId, guestId)`.
      let limiter: RateLimiter = createSlidingWindowLimiter({
        max: limits.maxOpsPerSecondPerActor,
        windowMs: limits.rateWindowMs,
        now,
      });
      let sawFirstMessage = false;
      let released = false;

      socket.on("close", () => {
        if (released) return;
        released = true;
        sockets.delete(connection);
        const set = connectionsByBoard.get(boardId);
        if (set) {
          set.delete(socket);
          if (set.size === 0) connectionsByBoard.delete(boardId);
        }
        void server.close(connection);
      });

      // Синхронный вызов receive() на каждое сообщение — без обёртки-цепочки
      // промисов (та временная заплатка T-026 для H2 здесь больше не нужна):
      // порядок сообщений одного соединения гарантирует сам BoardServer
      // (receive() встаёт в очередь доски синхронно, до первого await, SIM-05
      // кр. 2). Два message-события этого сокета, пришедшие без await между
      // ними, — то же самое "H2", что теперь чинится архитектурно.
      socket.on("message", (raw) => {
        // В5, protocol.md § 1: проверка размера до преобразования в строку и разбора JSON.
        if (rawDataByteLength(raw) > limits.maxMessageBytes) {
          safeSend(
            socket,
            JSON.stringify({
              type: "error",
              reason: "too_large",
              message: `message exceeds ${limits.maxMessageBytes} bytes`,
            }),
          );
          socket.close();
          return;
        }

        const text = raw.toString();
        // Первое сообщение (`hello`) не расходует бюджет операций в секунду
        // и привязывает сокет к общему лимитеру участника `(boardId, guestId)`.
        if (!sawFirstMessage) {
          sawFirstMessage = true;
          const guestId = extractHelloGuestId(text);
          if (guestId !== null) {
            limiter = getActorLimiter(boardId, guestId);
          }
        } else if (!limiter.allow()) {
          // Закрываем соединение без JSON.parse/zod на флуде и без постоянного
          // `reject` (иначе клиент мог бы удалить pending-операции, REQ-023 / S7).
          safeSend(
            socket,
            JSON.stringify({
              type: "error",
              reason: "rate_limited",
              message: "rate limit exceeded",
            }),
          );
          socket.close();
          return;
        }

        server
          .receive(connection, text)
          .then((result) => {
            // Каждое исходящее сообщение — своему адресату (`message.to`),
            // не обязательно тому же сокету, что прислал raw (broadcast).
            // Изоляция по получателю (code-review PR #20, находка 2): если
            // send одному сокету бросит (например, тот уже в состоянии
            // CLOSING), это не должно ни прервать доставку остальным, ни
            // закрыть чужой сокет-инициатор, который тут вообще ни при чём.
            for (const message of result.outgoing) {
              const target = sockets.get(message.to);
              if (!target) continue;
              try {
                target.send(message.raw);
              } catch (error) {
                app.log.error(error, `ws send failed (board=${boardId}, to=${message.to})`);
              }
            }
            for (const closingConnection of result.close) {
              const target = sockets.get(closingConnection);
              if (!target) continue;
              try {
                target.close();
              } catch (error) {
                app.log.error(error, `ws close failed (board=${boardId}, id=${closingConnection})`);
              }
            }
          })
          .catch((error: unknown) => {
            // Защита в глубину: createBoardServer сам ловит все ошибки
            // обработчиков и превращает их в error+close (см. board-server.ts) —
            // сюда долетает только то, что сломалось уже на границе адаптера
            // (например сама server.receive(), см. board-server.ts "was not
            // open()ed"). Закрываем только СВОЙ сокет — тот, что прислал raw.
            app.log.error(error, `ws adapter failed (board=${boardId})`);
            socket.close();
          });
      });
    },
  );
}
