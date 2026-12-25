import { describe, expect, it } from "vitest";
import {
  createSlidingWindowLimiter,
  isAllowedOrigin,
  parseAllowedOrigins,
  rawDataByteLength,
} from "../src/ws/limits.js";

describe("ws/limits (В5)", () => {
  it("parseAllowedOrigins: нормализует валидные http/https origins и отбрасывает мусор", () => {
    expect(
      parseAllowedOrigins(
        "https://retro.example.com/path, http://localhost:5173 , , ftp://bad, not-a-url",
      ),
    ).toEqual(["https://retro.example.com", "http://localhost:5173"]);
    expect(parseAllowedOrigins(undefined)).toEqual([]);
  });

  it("isAllowedOrigin: защищает от CSWSH", () => {
    // Отсутствие Origin (небраузерные клиенты / injectWS без заголовка) допускается.
    expect(isAllowedOrigin(undefined, "localhost:3000")).toBe(true);
    // Origin: null (sandboxed iframe / file://) и невалидные значения отклоняются.
    expect(isAllowedOrigin("null", "localhost:3000")).toBe(false);
    expect(isAllowedOrigin("", "localhost:3000")).toBe(false);
    expect(isAllowedOrigin("not-a-url", "localhost:3000")).toBe(false);
    // Same-origin по Host проходит.
    expect(isAllowedOrigin("http://localhost:3000", "localhost:3000")).toBe(true);
    expect(isAllowedOrigin("https://retro.example.com", "retro.example.com")).toBe(true);
    // Чужой Origin отклоняется, если его нет в allowlist.
    expect(isAllowedOrigin("https://evil.example", "retro.example.com")).toBe(false);
    // Явный allowlist пропускает.
    expect(
      isAllowedOrigin("http://localhost:5173", "localhost:3000", ["http://localhost:5173"]),
    ).toBe(true);
  });

  it("rawDataByteLength: точно считает байты для Buffer, ArrayBuffer и Buffer[]", () => {
    expect(rawDataByteLength(Buffer.from("привет", "utf8"))).toBe(12);
    expect(rawDataByteLength(new ArrayBuffer(42))).toBe(42);
    expect(rawDataByteLength([Buffer.from("ab"), Buffer.from("cde")])).toBe(5);
  });

  it("createSlidingWindowLimiter: ограничивает частоту в окне и восстанавливается", () => {
    let clock = 1000;
    const limiter = createSlidingWindowLimiter({ max: 2, windowMs: 1000, now: () => clock });
    expect(limiter.allow()).toBe(true);
    expect(limiter.allow()).toBe(true);
    expect(limiter.allow()).toBe(false);

    clock += 999;
    expect(limiter.allow()).toBe(false);

    clock += 1;
    expect(limiter.allow()).toBe(true);
  });
});
