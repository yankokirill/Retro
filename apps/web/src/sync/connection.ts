// WebSocket-адаптер: строки ядра клиента ↔ сокет, переподключение с экспоненциальной задержкой
// (REQ-023, protocol.md § 6). Логики синхронизации здесь нет — она в @retro/client-core.

import type { SyncClient } from "@retro/client-core";

export interface SocketLike {
  send(data: string): void;
  close(): void;
  onopen: (() => void) | null;
  onmessage: ((event: { data: string }) => void) | null;
  onclose: (() => void) | null;
  onerror: (() => void) | null;
}

export interface ConnectOptions {
  readonly client: SyncClient;
  readonly url: string;
  readonly createSocket: (url: string) => SocketLike;
  readonly setTimer: (fn: () => void, ms: number) => unknown;
  readonly clearTimer: (handle: unknown) => void;
  readonly onChange?: () => void;
  readonly backoff?: { readonly baseMs: number; readonly maxMs: number };
  /**
   * Ограничение скорости отправки пачек `op` (в т.ч. при переподключении с
   * длинной офлайн-очередью), чтобы не упираться в серверный лимит 20 ops/s (В5).
   */
  readonly opRateLimit?: { readonly maxPerWindow: number; readonly windowMs: number };
}

export interface Connection {
  send(strings: readonly string[]): void;
  close(): void;
}

export function buildWsUrl(location: { protocol: string; host: string }, boardId: string): string {
  const scheme = location.protocol === "https:" ? "wss:" : "ws:";
  return `${scheme}//${location.host}/api/boards/${encodeURIComponent(boardId)}/ws`;
}

export function connectSync(opts: ConnectOptions): Connection {
  const { client } = opts;
  const baseMs = opts.backoff?.baseMs ?? 500;
  const maxMs = opts.backoff?.maxMs ?? 30000;
  const maxOpsPerWindow = opts.opRateLimit?.maxPerWindow ?? 10;
  const opWindowMs = opts.opRateLimit?.windowMs ?? 1000;
  let socket: SocketLike | null = null;
  let isOpen = false;
  let closed = false;
  let failures = 0;
  let timer: unknown = null;
  let windowTimer: unknown = null;
  let opsSentInWindow = 0;
  let queuedOps: string[] = [];

  const notify = () => opts.onChange?.();

  function clearOpWindow(): void {
    if (windowTimer !== null) {
      opts.clearTimer(windowTimer);
      windowTimer = null;
    }
    opsSentInWindow = 0;
    queuedOps = [];
  }

  function isOpLine(line: string): boolean {
    return line.startsWith('{"type":"op",') || line.startsWith('{"type": "op",');
  }

  function scheduleOpFlush(): void {
    if (windowTimer !== null) return;
    windowTimer = opts.setTimer(() => {
      windowTimer = null;
      opsSentInWindow = 0;
      if (!isOpen || socket === null || queuedOps.length === 0) return;
      const batch = queuedOps.slice(0, maxOpsPerWindow);
      queuedOps = queuedOps.slice(maxOpsPerWindow);
      for (const line of batch) {
        socket.send(line);
        opsSentInWindow += 1;
      }
      if (queuedOps.length > 0) scheduleOpFlush();
    }, opWindowMs);
  }

  function sendLines(target: SocketLike, lines: readonly string[]): void {
    for (const line of lines) {
      if (!isOpLine(line)) {
        target.send(line);
        continue;
      }
      if (queuedOps.length === 0 && opsSentInWindow < maxOpsPerWindow) {
        target.send(line);
        opsSentInWindow += 1;
      } else {
        queuedOps.push(line);
        scheduleOpFlush();
      }
    }
  }

  function open(): void {
    const current = opts.createSocket(opts.url);
    socket = current;
    current.onopen = () => {
      if (socket !== current) return;
      isOpen = true;
      sendLines(current, client.connected());
      notify();
    };
    current.onmessage = (event) => {
      if (socket !== current) return;
      try {
        sendLines(current, client.receive(event.data));
        if (client.inspect().status === "welcomed") failures = 0;
      } catch {
        // Ошибка протокола: рвём соединение, дальше — обычное переподключение.
        current.close();
      }
      notify();
    };
    current.onclose = () => {
      if (socket !== current) return;
      isOpen = false;
      socket = null;
      clearOpWindow();
      client.disconnected();
      notify();
      if (closed) return;
      const delay = Math.min(maxMs, baseMs * 2 ** failures);
      failures += 1;
      timer = opts.setTimer(() => {
        timer = null;
        if (!closed) open();
      }, delay);
    };
    current.onerror = () => {};
  }

  open();

  return {
    send(strings) {
      if (!isOpen || socket === null) return;
      sendLines(socket, strings);
    },
    close() {
      closed = true;
      if (timer !== null) {
        opts.clearTimer(timer);
        timer = null;
      }
      clearOpWindow();
      const current = socket;
      socket = null;
      isOpen = false;
      current?.close();
      client.disconnected();
    },
  };
}
