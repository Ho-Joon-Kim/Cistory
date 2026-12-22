import sharp from "sharp";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { cacheTtlMs, clearEinkCache, GRAY_LEVELS, getCachedPng, toSixteenGray } from "./png";

describe("toSixteenGray", () => {
  it("keeps size and uses at most 16 distinct gray values", async () => {
    const width = 64;
    const height = 8;
    const rgb = Buffer.alloc(width * height * 3);
    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; x++) {
        const v = Math.round((x / (width - 1)) * 255);
        rgb.set([v, 255 - v, (v * 3) % 256], (y * width + x) * 3);
      }
    const src = await sharp(rgb, { raw: { width, height, channels: 3 } })
      .png()
      .toBuffer();
    const out = await toSixteenGray(src);
    const meta = await sharp(out).metadata();
    expect([meta.width, meta.height, meta.channels]).toEqual([width, height, 1]);
    const { data } = await sharp(out)
      .toColourspace("b-w")
      .raw()
      .toBuffer({ resolveWithObject: true });
    const values = new Set(data);
    expect(values.size).toBeLessThanOrEqual(GRAY_LEVELS);
    expect(values.size).toBeGreaterThan(4);
    for (const v of values) expect(v % 17).toBe(0);
  });
});

describe("getCachedPng", () => {
  beforeEach(() => clearEinkCache());

  it("renders once within the TTL, again after it or on refresh", async () => {
    const render = vi.fn(async () => Buffer.from("png"));
    const a = await getCachedPng("k", render, { now: 1000 });
    const b = await getCachedPng("k", render, { now: 2000 });
    expect([a.hit, b.hit]).toEqual([false, true]);
    expect(render).toHaveBeenCalledTimes(1);
    await getCachedPng("k", render, { now: 2000, refresh: true });
    expect(render).toHaveBeenCalledTimes(2);
    const c = await getCachedPng("k", render, { now: 2000 + cacheTtlMs() + 1 });
    expect(c.hit).toBe(false);
    expect(render).toHaveBeenCalledTimes(3);
  });

  it("shares one render between concurrent misses", async () => {
    const render = vi.fn(async () => Buffer.from("png"));
    await Promise.all([getCachedPng("k2", render), getCachedPng("k2", render)]);
    expect(render).toHaveBeenCalledTimes(1);
  });
});

describe("cacheTtlMs", () => {
  it("defaults to 60 s and reads EINK_CACHE_TTL_SECONDS", () => {
    delete process.env.EINK_CACHE_TTL_SECONDS;
    expect(cacheTtlMs()).toBe(60_000);
    process.env.EINK_CACHE_TTL_SECONDS = "300";
    expect(cacheTtlMs()).toBe(300_000);
    process.env.EINK_CACHE_TTL_SECONDS = "x";
    expect(cacheTtlMs()).toBe(60_000);
    delete process.env.EINK_CACHE_TTL_SECONDS;
  });
});
