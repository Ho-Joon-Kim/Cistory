import { NextRequest } from "next/server";
import sharp from "sharp";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { verifyApiKey, render, load } = vi.hoisted(() => ({
  verifyApiKey: vi.fn(),
  render: vi.fn(),
  load: vi.fn(),
}));

vi.mock("@/lib/api-auth", () => ({
  verifyApiKey,
  enforceRateLimit: () => ({ allowed: true }),
}));
vi.mock("@/modules/eink/html", () => ({
  renderDashboardHtml: (_d: unknown, layout: string) => `<html>${layout}</html>`,
}));
vi.mock("@/modules/eink/data", () => ({ loadDashboardData: load }));
vi.mock("@/modules/eink/png", async (orig) => ({
  ...(await orig<typeof import("@/modules/eink/png")>()),
  renderHtmlToPng: render,
}));

import { clearEinkCache } from "@/modules/eink/png";
import { GET as monthGET } from "../month.png/route";
import { GET as weekGET } from "../week.png/route";
import { GET } from "./route";

const req = (qs: string) => new NextRequest(`http://localhost/api/eink/dashboard.png${qs}`);

async function png(width: number, height: number) {
  return sharp({ create: { width, height, channels: 3, background: "#fff" } })
    .png()
    .toBuffer();
}

describe("GET /api/eink/dashboard.png", () => {
  beforeEach(() => {
    clearEinkCache();
    load.mockResolvedValue({});
    render.mockImplementation(async () => png(1872, 1404));
    verifyApiKey.mockImplementation(async (t: string | null) =>
      t === "ei_ok" ? { id: "u1" } : null
    );
  });

  it("rejects a missing or wrong token with 401", async () => {
    expect((await GET(req(""))).status).toBe(401);
    expect((await GET(req("?token=nope"))).status).toBe(401);
    expect(render).not.toHaveBeenCalled();
  });

  it("returns a 1872×1404 PNG by default, then serves it from cache", async () => {
    render.mockImplementation(async () => png(1872, 1404) as never);
    const first = await GET(req("?token=ei_ok"));
    expect(first.status).toBe(200);
    expect(first.headers.get("content-type")).toBe("image/png");
    expect(first.headers.get("x-cache")).toBe("MISS");
    const meta = await sharp(Buffer.from(await first.arrayBuffer())).metadata();
    expect([meta.width, meta.height]).toEqual([1872, 1404]);

    const second = await GET(req("?token=ei_ok"));
    expect(second.headers.get("x-cache")).toBe("HIT");
    expect(render).toHaveBeenCalledTimes(1);

    const refreshed = await GET(req("?token=ei_ok&refresh=1"));
    expect(refreshed.headers.get("x-cache")).toBe("MISS");
  });

  it("defaults to week on dashboard.png, honours layout=month, caches layouts separately", async () => {
    await GET(req("?token=ei_ok"));
    expect(render.mock.calls[0][0]).toContain("week");
    const month = await GET(req("?token=ei_ok&layout=month"));
    expect(month.headers.get("x-cache")).toBe("MISS");
    expect(render.mock.calls[1][0]).toContain("month");
    expect(render).toHaveBeenCalledTimes(2);
  });

  it("week.png and month.png fix their layout and share cache with the same layout", async () => {
    const w = await weekGET(req("?token=ei_ok&layout=month"));
    expect(w.headers.get("x-cache")).toBe("MISS");
    expect(render.mock.calls[0][0]).toContain("week");
    const m = await monthGET(req("?token=ei_ok"));
    expect(m.headers.get("x-cache")).toBe("MISS");
    expect(render.mock.calls[1][0]).toContain("month");
    expect((await GET(req("?token=ei_ok"))).headers.get("x-cache")).toBe("HIT");
    expect((await monthGET(req("?token=nope"))).status).toBe(401);
  });
});
