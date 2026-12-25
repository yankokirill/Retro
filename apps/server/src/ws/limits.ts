// В5 — лимиты, проверка Origin (CSWSH) и ограничитель частоты для WS-шлюза.
// Чистый модуль без Fastify/БД/таймеров: тестируется напрямую без Testcontainers.

import { LIMITS } from "@retro/protocol";

export interface WsLimits {
  /** Лимит размера одного WS-сообщения по protocol.md § 1 (по умолчанию 16 KiB). */
  readonly maxMessageBytes: number;
  /** Жёсткий потолок `ws` maxPayload, чтобы огромные кадры не исчерпывали память до обработчика. */
  readonly maxPayloadBytes: number;
  /** Лимит одновременных WS-подключений на одну доску (AGENTS.md § 5). */
  readonly maxConnectionsPerBoard: number;
  /** Лимит операций/команд в секунду на одно подключение (AGENTS.md § 5). */
  readonly maxOpsPerSecondPerActor: number;
  /** Длина скользящего окна rate limiter в миллисекундах. */
  readonly rateWindowMs: number;
}

export const DEFAULT_WS_LIMITS: WsLimits = {
  maxMessageBytes: LIMITS.messageBytes,
  maxPayloadBytes: 256 * 1024,
  maxConnectionsPerBoard: 50,
  maxOpsPerSecondPerActor: 20,
  rateWindowMs: 1000,
};

/**
 * Разбирает переменную окружения `ALLOWED_ORIGINS` (список через запятую).
 * Пустые элементы и пробелы отбрасываются; каждый нормализованный origin
 * приводится через `new URL(...).origin` (если валидный).
 */
export function parseAllowedOrigins(raw: string | undefined): readonly string[] {
  if (!raw) return [];
  const result: string[] = [];
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        result.push(parsed.origin);
      }
    } catch {
      // Невалидная запись в env игнорируется вместо ослабления проверки.
    }
  }
  return result;
}

/**
 * Защита от Cross-Site WebSocket Hijacking (CSWSH, AGENTS.md § 5, protocol.md § 1):
 *  - отсутствие заголовка `Origin` допускается (небраузерные клиенты / интеграционные
 *    тесты; cookie-авторизации в протоколе нет);
 *  - `Origin: null` и синтаксически невалидные значения всегда отклоняются;
 *  - допускается точное совпадение `new URL(origin).origin` с `allowedOrigins`;
 *  - допускается same-origin: `new URL(origin).host === hostHeader` (с учётом схемы http/https).
 */
export function isAllowedOrigin(
  originHeader: string | string[] | undefined,
  hostHeader: string | string[] | undefined,
  allowedOrigins: readonly string[] = [],
): boolean {
  if (originHeader === undefined) return true;
  if (typeof originHeader !== "string") return false;
  if (originHeader === "null" || originHeader.trim() === "") return false;

  let parsed: URL;
  try {
    parsed = new URL(originHeader);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;

  if (allowedOrigins.includes(parsed.origin)) return true;

  if (typeof hostHeader === "string" && hostHeader.trim() !== "") {
    if (parsed.host.toLowerCase() === hostHeader.trim().toLowerCase()) return true;
  }
  return false;
}

/** Точный размер WS-кадра в байтах для всех вариантов `ws.RawData`. */
export function rawDataByteLength(data: Buffer | ArrayBuffer | Buffer[]): number {
  if (Buffer.isBuffer(data)) return data.byteLength;
  if (Array.isArray(data)) {
    let total = 0;
    for (const chunk of data) total += chunk.byteLength;
    return total;
  }
  return data.byteLength;
}

export interface RateLimiter {
  /** Возвращает `true`, если событие укладывается в лимит, и учитывает его в окне. */
  allow(): boolean;
}

/** Скользящее окно для ограничения частоты операций на подключение. */
export function createSlidingWindowLimiter(params: {
  readonly max: number;
  readonly windowMs: number;
  readonly now: () => number;
}): RateLimiter {
  const timestamps: number[] = [];
  return {
    allow(): boolean {
      const current = params.now();
      const cutoff = current - params.windowMs;
      while (timestamps.length > 0 && (timestamps[0] ?? 0) <= cutoff) {
        timestamps.shift();
      }
      if (timestamps.length >= params.max) return false;
      timestamps.push(current);
      return true;
    },
  };
}
