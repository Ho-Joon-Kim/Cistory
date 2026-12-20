/** HTML → headless Chromium → 16-level grayscale PNG, with a short in-memory cache. */

import { existsSync } from "node:fs";
import puppeteer from "puppeteer-core";
import sharp from "sharp";
import { EINK_VIEWPORT } from "./html";

export const GRAY_LEVELS = 16;
/** Default 60 s; override with EINK_CACHE_TTL_SECONDS (0 disables caching). */
export function cacheTtlMs(): number {
  const raw = Number(process.env.EINK_CACHE_TTL_SECONDS);
  return Number.isFinite(raw) && raw >= 0 && process.env.EINK_CACHE_TTL_SECONDS
    ? raw * 1000
    : 60_000;
}

const CHROMIUM_CANDIDATES = [
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
];

export function chromiumPath(): string {
  const configured = process.env.CHROMIUM_PATH;
  if (configured) return configured;
  const found = CHROMIUM_CANDIDATES.find((p) => existsSync(p));
  if (!found) throw new Error("Chromium을 찾을 수 없어요. CHROMIUM_PATH를 지정하세요.");
  return found;
}

/** 8-bit gray, every value snapped to one of 16 evenly spaced levels (0, 17 … 255). */
export async function toSixteenGray(image: Buffer): Promise<Buffer> {
  const { data, info } = await sharp(image)
    .flatten({ background: "#fff" })
    .grayscale()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const step = 255 / (GRAY_LEVELS - 1);
  const out = Buffer.alloc(data.length);
  for (let i = 0; i < data.length; i++) out[i] = Math.round(Math.round(data[i] / step) * step);
  return sharp(out, { raw: { width: info.width, height: info.height, channels: 1 } })
    .toColourspace("b-w")
    .png({ compressionLevel: 9 })
    .toBuffer();
}

export async function renderHtmlToPng(html: string): Promise<Buffer> {
  const browser = await puppeteer.launch({
    executablePath: chromiumPath(),
    headless: true,
    args: [
      "--no-sandbox",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--font-render-hinting=none",
    ],
  });
  try {
    const page = await browser.newPage();
    await page.setViewport({ ...EINK_VIEWPORT, deviceScaleFactor: 1 });
    await page.setContent(html, { waitUntil: "load" });
    await page.evaluate(() => document.fonts.ready);
    const shot = await page.screenshot({ type: "png" });
    return toSixteenGray(Buffer.from(shot));
  } finally {
    await browser.close();
  }
}

// ── cache ────────────────────────────────────────────────────────────────────

interface Entry {
  png: Buffer;
  at: number;
}
const cache = new Map<string, Entry>();
const inflight = new Map<string, Promise<Buffer>>();

export function clearEinkCache(): void {
  cache.clear();
  inflight.clear();
}

/** Returns the cached PNG while fresh; concurrent misses share one render. */
export async function getCachedPng(
  key: string,
  render: () => Promise<Buffer>,
  opts: { refresh?: boolean; now?: number } = {}
): Promise<{ png: Buffer; hit: boolean; age: number }> {
  const now = opts.now ?? Date.now();
  const hit = cache.get(key);
  if (hit && !opts.refresh && now - hit.at < cacheTtlMs()) {
    return { png: hit.png, hit: true, age: Math.round((now - hit.at) / 1000) };
  }
  let pending = inflight.get(key);
  if (!pending) {
    pending = render().finally(() => inflight.delete(key));
    inflight.set(key, pending);
  }
  const png = await pending;
  cache.set(key, { png, at: now });
  return { png, hit: false, age: 0 };
}
