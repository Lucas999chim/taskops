import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

const globalsPath = path.join(process.cwd(), "app", "globals.css");
const css = readFileSync(globalsPath, "utf8").replace(
  /@import "\.\/([^"]+)";/g,
  (_match, rel: string) => readFileSync(path.join(path.dirname(globalsPath), rel), "utf8"),
);
const lightBlock = css.slice(0, css.indexOf(".dark {"));
const darkBlock = css.slice(css.indexOf(".dark {"), css.indexOf("@theme inline"));

function blockValue(block: string, name: string): string {
  const match = block.match(new RegExp(`${name}:\\s*([^;]+);`));
  if (!match) throw new Error(`missing ${name}`);
  return match[1].trim();
}

function parseColor(value: string): [number, number, number, number?] {
  const hex = value.match(/^#([0-9a-fA-F]{6})$/);
  if (hex) {
    const raw = hex[1];
    return [
      parseInt(raw.slice(0, 2), 16),
      parseInt(raw.slice(2, 4), 16),
      parseInt(raw.slice(4, 6), 16),
    ];
  }
  const rgba = value.match(/^rgba?\(([^)]+)\)$/);
  if (rgba) {
    const parts = rgba[1].split(",").map((part) => Number(part.trim()));
    return [parts[0], parts[1], parts[2], parts[3] ?? 1];
  }
  throw new Error(`unsupported color ${value}`);
}

function over(fg: [number, number, number, number?], bg: [number, number, number]): [number, number, number] {
  const alpha = fg[3] ?? 1;
  return [
    fg[0] * alpha + bg[0] * (1 - alpha),
    fg[1] * alpha + bg[1] * (1 - alpha),
    fg[2] * alpha + bg[2] * (1 - alpha),
  ];
}

function luminance([r, g, b]: [number, number, number]): number {
  const channel = (value: number) => {
    const scaled = value / 255;
    return scaled <= 0.03928 ? scaled / 12.92 : ((scaled + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

function contrast(a: [number, number, number], b: [number, number, number]): number {
  const [lighter, darker] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (lighter + 0.05) / (darker + 0.05);
}

describe("skipped status theme contrast", () => {
  it("keeps pill text at 4.5:1 or higher in light and dark themes", () => {
    const lightBg = parseColor(blockValue(lightBlock, "--tone-skipped-bg"));
    const lightText = parseColor(blockValue(lightBlock, "--tone-skipped-text"));
    expect(contrast(lightBg as [number, number, number], lightText as [number, number, number])).toBeGreaterThanOrEqual(4.5);

    const card = [0x11, 0x11, 0x15] as [number, number, number];
    const darkBgRaw = parseColor(blockValue(darkBlock, "--tone-skipped-bg"));
    const darkBg = over(darkBgRaw, card);
    const darkText = parseColor(blockValue(darkBlock, "--tone-skipped-text"));
    expect(contrast(darkBg, darkText as [number, number, number])).toBeGreaterThanOrEqual(4.5);
  });

  it("keeps DAG card text readable on its card surface in both themes", () => {
    const lightText = parseColor(blockValue(lightBlock, "--tone-skipped-text"));
    const darkText = parseColor(blockValue(darkBlock, "--tone-skipped-text"));
    expect(contrast([0xff, 0xff, 0xff], lightText as [number, number, number])).toBeGreaterThanOrEqual(4.5);
    expect(contrast([0x11, 0x11, 0x15], darkText as [number, number, number])).toBeGreaterThanOrEqual(4.5);
  });
});
