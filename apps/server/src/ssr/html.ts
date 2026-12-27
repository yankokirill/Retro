import type { Column } from "@retro/crdt";
import type { ExportResponse } from "@retro/protocol";

export interface BoardSummary {
  readonly title: string;
  readonly columns: ExportResponse["columns"];
  readonly actionItems: ExportResponse["actionItems"];
  readonly memberNames: Readonly<Record<string, string>>;
}

const COLUMN_ORDER: readonly Column[] = ["start", "stop", "continue"];

const COLUMN_LABELS: Readonly<Record<Column, string>> = {
  start: "start — начать делать",
  stop: "stop — перестать делать",
  continue: "continue — продолжать",
};

/** Экранирует спецсимволы HTML для безопасного текстового вывода без JS. */
export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function pageLayout(options: { readonly title: string; readonly bodyHtml: string }): string {
  return [
    "<!doctype html>",
    '<html lang="ru">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${escapeHtml(options.title)}</title>`,
    "</head>",
    "<body>",
    `<main>${options.bodyHtml}</main>`,
    "</body>",
    "</html>",
  ].join("\n");
}

function renderTextVariants(variants: readonly string[]): string {
  if (variants.length === 0) return "";
  if (variants.length === 1) {
    return `<p>${escapeHtml(variants[0] ?? "")}</p>`;
  }
  const paragraphs = variants.map((variant) => `<p>${escapeHtml(variant)}</p>`).join("");
  return `<p><strong>Конфликт правок:</strong></p>${paragraphs}`;
}

function renderHeadingVariants(variants: readonly string[]): string {
  if (variants.length === 0) return "";
  if (variants.length === 1) {
    return escapeHtml(variants[0] ?? "");
  }
  return `Конфликт правок: ${variants.map((variant) => escapeHtml(variant)).join(" / ")}`;
}

function renderCard(
  card: {
    readonly id: string;
    readonly text: readonly string[];
    readonly author: string;
    readonly votes: number;
  },
  tag: "li" | "article" = "li",
): string {
  const textHtml = renderTextVariants(card.text);
  const authorHtml = escapeHtml(card.author);
  return `<${tag}>${textHtml}<p>Автор: ${authorHtml} · Голосов: ${card.votes}</p></${tag}>`;
}

/** Главная страница `GET /` (работает без JS). */
export function renderLandingPage(): string {
  return pageLayout({
    title: "Retro — доска для ретроспектив",
    bodyHtml: [
      "<h1>Retro — доска для ретроспектив в реальном времени</h1>",
      "<p>Сервис командных ретроспектив на основе delta-CRDT: одновременные правки не теряются и сходятся к единому состоянию у всех участников.</p>",
      "<section>",
      "<h2>Фазы ретроспективы</h2>",
      "<ol>",
      "<li><strong>collect</strong> — сбор стикеров (чужие стикеры скрыты до reveal).</li>",
      "<li><strong>group</strong> — обсуждение и группировка стикеров по темам.</li>",
      "<li><strong>vote</strong> — голосование с лимитом голосов на участника.</li>",
      "<li><strong>discuss</strong> — разбор популярных тем с рекомендательным таймером.</li>",
      "<li><strong>actions</strong> — фиксация action items и ответственных.</li>",
      "</ol>",
      "</section>",
      "<section>",
      "<h2>Итоги доски без JavaScript</h2>",
      "<p>После фазы <code>collect</code> (reveal) участники доски могут получить HTML-сводку по маршруту <code>/b/:boardId/summary</code> с заголовком <code>X-Guest-Id</code>.</p>",
      "</section>",
      "<nav>",
      "<ul>",
      '<li><a href="/healthz">Проверка состояния (/healthz)</a></li>',
      '<li><a href="/robots.txt">robots.txt</a></li>',
      '<li><a href="/llms.txt">llms.txt</a></li>',
      "</ul>",
      "</nav>",
    ].join("\n"),
  });
}

/** Страница ошибок SSR (`400`, `404`, `409`) без утечки данных доски. */
export function renderErrorPage(status: number, heading: string, message: string): string {
  return pageLayout({
    title: `${status} — ${heading}`,
    bodyHtml: [
      `<h1>${status} — ${escapeHtml(heading)}</h1>`,
      `<p>${escapeHtml(message)}</p>`,
      '<p><a href="/">На главную</a></p>',
    ].join("\n"),
  });
}

/** HTML-сводка доски `GET /b/:boardId/summary` (без JS, все строки экранированы). */
export function renderSummaryPage(summary: BoardSummary): string {
  const columnsHtml = COLUMN_ORDER.map((column) => {
    const entries = summary.columns[column] ?? [];
    const itemsHtml =
      entries.length === 0
        ? "<p>Нет записей.</p>"
        : `<ul>${entries
            .map((entry) => {
              if (entry.kind === "group") {
                const titleHtml = renderHeadingVariants(entry.title);
                const cardsHtml =
                  entry.cards.length === 0
                    ? ""
                    : `<ul>${entry.cards.map((card) => renderCard(card, "li")).join("")}</ul>`;
                return `<li><h3>${titleHtml}</h3><p>Голосов за группу: ${entry.votes}</p>${cardsHtml}</li>`;
              }
              return renderCard(entry.card, "li");
            })
            .join("")}</ul>`;
    return `<section data-column="${column}"><h2>${escapeHtml(COLUMN_LABELS[column])}</h2>${itemsHtml}</section>`;
  }).join("\n");

  const actionsHtml =
    summary.actionItems.length === 0
      ? "<p>Нет action items.</p>"
      : `<ul>${summary.actionItems
          .map((item) => {
            const textHtml = renderTextVariants(item.text);
            const status = item.done ? "выполнено" : "не выполнено";
            const assigneeName =
              item.assignee === null
                ? "—"
                : (summary.memberNames[item.assignee] ?? "Неизвестный участник");
            return `<li>${textHtml}<p>Статус: ${status} · Ответственный: ${escapeHtml(assigneeName)}</p></li>`;
          })
          .join("")}</ul>`;

  return pageLayout({
    title: `${summary.title} — итоги ретро`,
    bodyHtml: [
      `<h1>${escapeHtml(summary.title)}</h1>`,
      columnsHtml,
      `<section><h2>Action items</h2>${actionsHtml}</section>`,
      '<p><a href="/">На главную</a></p>',
    ].join("\n"),
  });
}

export const ROBOTS_TXT = [
  "User-agent: *",
  "Disallow: /api/",
  "Disallow: /b/",
  "Allow: /",
  "",
].join("\n");

export const LLMS_TXT = [
  "# Retro",
  "",
  "Retro is a real-time retrospective board built on a state-based delta-CRDT.",
  "Concurrent edits by multiple participants converge deterministically to the same state regardless of delivery order or duplicates.",
  "",
  "## Public endpoints",
  "- / — HTML landing page describing the retrospective workflow (no JavaScript required)",
  "- /healthz — JSON health check",
  "- /robots.txt — crawler policy",
  "- /llms.txt — this description",
  "",
  "## Access control",
  "Board contents and summaries (/b/:boardId/summary) are private to board members and unavailable until the reveal phase ends (collect -> group/vote/discuss/actions).",
  "",
].join("\n");

/**
 * Определяет, запрашивает ли клиент явно `application/json` с более высоким
 * приоритетом, чем `text/html` (обратная совместимость В1 для `GET /`).
 */
export function prefersJsonAccept(acceptHeader: string | string[] | undefined): boolean {
  const raw = Array.isArray(acceptHeader) ? acceptHeader.join(",") : acceptHeader;
  if (!raw) return false;

  let jsonQ = -1;
  let htmlQ = -1;

  for (const part of raw.split(",")) {
    const [mediaTypeRaw, ...params] = part.trim().split(";");
    const mediaType = mediaTypeRaw?.trim().toLowerCase();
    if (!mediaType) continue;

    let q = 1;
    for (const param of params) {
      const [key, value] = param.trim().split("=");
      if (key?.toLowerCase() === "q" && value !== undefined) {
        const parsed = Number(value);
        if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 1) {
          q = parsed;
        }
      }
    }

    if (mediaType === "application/json") {
      jsonQ = Math.max(jsonQ, q);
    } else if (mediaType === "text/html") {
      htmlQ = Math.max(htmlQ, q);
    }
  }

  return jsonQ > 0 && jsonQ > htmlQ;
}
