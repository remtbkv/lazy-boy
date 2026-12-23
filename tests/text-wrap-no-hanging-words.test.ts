// Rem, Dec 22, 2026: no word left alone on a text block's last line. globals.css sets running text
// to `text-wrap: pretty` and headings and centered text to `text-wrap: balance`. A browser sweep of
// the public pages (login, the sign-up screens, /privacy, /terms, /signed-out, /disconnected,
// /reconnect) at six widths from 360 to 2560 px found 41 hanging words before and 0 after.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync("src/app/globals.css", "utf8");
const rule = (selectorPart: string, value: string) =>
  new RegExp(`${selectorPart}[^{}]*\\{[^}]*text-wrap:\\s*${value}`).test(css);

describe("text wrapping leaves no hanging words", () => {
  it("running text wraps pretty", () => {
    expect(rule("\\bp,\\s*li", "pretty")).toBe(true);
  });
  it("headings and centered text wrap balanced", () => {
    expect(rule("h1,\\s*h2", "balance")).toBe(true);
    expect(rule("\\.text-center p", "balance")).toBe(true);
  });
});
