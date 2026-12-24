// Lane 72738: iOS ignores the manifest's /icon.svg for Add to Home Screen and reads only an apple-touch-icon.
// Next serves src/app/apple-icon.png at /apple-icon.png, but links file-based icons only when no layout sets
// `metadata.icons` (next/dist/lib/metadata/resolve-metadata.js), and the root layout sets them, so the layout
// names it: `<link rel="apple-touch-icon" href="/apple-icon.png" sizes="180x180">` on every page. iOS fills
// an icon's transparent pixels with black or white, so the file is opaque RGB (PNG color type 2), drawn on the
// app's dark ground (#0a0a0c, globals.css --background) from public/icon.svg.
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/font/google", () => ({ Figtree: () => ({ variable: "" }), Geist_Mono: () => ({ variable: "" }) }));

describe("72738 apple-icon.png", () => {
  it("is a 180x180 PNG with no alpha channel", () => {
    const png = readFileSync(path.join(process.cwd(), "src/app/apple-icon.png"));
    expect(png.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
    expect(png.subarray(12, 16).toString("latin1")).toBe("IHDR");
    expect(png.readUInt32BE(16)).toBe(180);
    expect(png.readUInt32BE(20)).toBe(180);
    expect(png[25]).toBe(2); // color type 2: truecolor, no alpha
  });

  it("is the root layout's apple icon, beside the SVG icon", async () => {
    const { metadata } = await import("@/app/layout");
    expect(metadata.icons).toEqual({
      icon: "/icon.svg",
      apple: { url: "/apple-icon.png", sizes: "180x180", type: "image/png" },
    });
  });
});
