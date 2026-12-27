// T-032 — SSR без JS: GET /, GET /robots.txt, GET /llms.txt.
// Контракт: docs/spec/protocol.md § 8.
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";

let app: FastifyInstance;

beforeAll(async () => {
  app = buildApp();
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

function expectStrictHtmlHeaders(headers: Record<string, unknown>) {
  expect(headers["content-type"]).toBe("text/html; charset=utf-8");
  const csp = String(headers["content-security-policy"] ?? "");
  expect(csp).toContain("default-src 'none'");
  expect(csp).toContain("frame-ancestors 'none'");
}

function expectNoJsAndNoInlineStyle(html: string) {
  expect(html.trimStart().toLowerCase().startsWith("<!doctype html>")).toBe(true);
  expect(html.toLowerCase()).not.toContain("<script");
  expect(html.toLowerCase()).not.toContain("<style");
  expect(html).not.toMatch(/\bstyle\s*=/i);
}

describe("SSR без JS: GET /, GET /robots.txt, GET /llms.txt", () => {
  it.each([
    ["без заголовка Accept", {}],
    ["с Accept: text/html", { accept: "text/html" }],
    ["с Accept: */*", { accept: "*/*" }],
  ] as const)("GET / %s возвращает HTML без JS со строгой CSP", async (_label, headers) => {
    const res = await app.inject({ method: "GET", url: "/", headers });
    expect(res.statusCode).toBe(200);
    expectStrictHtmlHeaders(res.headers);

    const body = res.body;
    expectNoJsAndNoInlineStyle(body);
    expect(body).toMatch(/<h1[\s>]/i);
    expect(body.toLowerCase()).toContain("retro");

    for (const phase of ["collect", "group", "vote", "discuss", "actions"]) {
      expect(body).toContain(phase);
    }

    expect(body).toContain('href="/healthz"');
    expect(body).toContain('href="/robots.txt"');
    expect(body).toContain('href="/llms.txt"');
    expect(body).toContain("/summary");
  });

  it("GET / с явным Accept: application/json возвращает JSON (совместимость В1)", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/",
      headers: { accept: "application/json" },
    });
    expect(res.statusCode).toBe(200);
    expect(String(res.headers["content-type"] ?? "")).toContain("application/json");
    expect(res.json()).toEqual({
      service: "retro-server",
      status: "ok",
      healthz: "/healthz",
    });
  });

  it("GET /robots.txt возвращает text/plain с правилами индексации", async () => {
    const res = await app.inject({ method: "GET", url: "/robots.txt" });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("text/plain; charset=utf-8");

    const body = res.body;
    expect(body).toContain("User-agent: *");
    expect(body).toContain("Disallow: /api/");
    expect(body).toContain("Disallow: /b/");
    expect(body).toContain("Allow: /");
  });

  it("GET /llms.txt возвращает описание Retro, delta-CRDT и публичных маршрутов", async () => {
    const res = await app.inject({ method: "GET", url: "/llms.txt" });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("text/plain; charset=utf-8");

    const body = res.body;
    expect(body.trim().length).toBeGreaterThan(0);
    expect(body.toLowerCase()).toContain("retro");
    expect(body.toLowerCase()).toContain("delta-crdt");
    expect(body).toContain("/");
    expect(body).toContain("/healthz");
    expect(body).toContain("/robots.txt");
  });
});
