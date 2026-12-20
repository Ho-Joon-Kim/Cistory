/**
 * Shared GET handler for /api/eink/{week,month,dashboard}.png?token={key}[&refresh=1]
 *
 * The e-ink panel (reTerminal E1003, 16 gray levels) only downloads an image; the
 * screen is composed here: dashboard HTML → headless Chromium → 16-level grayscale
 * PNG, landscape 1872×1404. Cached in memory (60 s by default, EINK_CACHE_TTL_SECONDS;
 * `X-Cache: HIT|MISS`); `refresh=1` re-renders. Missing/wrong token → 401.
 */

import { type NextRequest, NextResponse } from "next/server";
import { enforceRateLimit, verifyApiKey } from "@/lib/api-auth";
import { logger } from "@/lib/logger";
import { loadDashboardData } from "@/modules/eink/data";
import { type Layout, renderDashboardHtml } from "@/modules/eink/html";
import { getCachedPng, renderHtmlToPng } from "@/modules/eink/png";

export async function handleEinkRequest(
  request: NextRequest,
  fixedLayout?: Layout
): Promise<NextResponse> {
  const rate = enforceRateLimit(request, "eink-dashboard", 30);
  if (!rate.allowed) {
    return NextResponse.json(
      { error: "요청이 너무 많아요." },
      { status: 429, headers: { "Retry-After": String(Math.ceil(rate.retryAfterMs / 1000)) } }
    );
  }

  const params = request.nextUrl.searchParams;
  const authed = await verifyApiKey(params.get("token"), "einkApiKey");
  if (!authed) {
    return NextResponse.json({ error: "유효하지 않은 토큰이에요." }, { status: 401 });
  }

  const layout: Layout = fixedLayout ?? (params.get("layout") === "month" ? "month" : "week");
  try {
    const { png, hit, age } = await getCachedPng(
      `${authed.id}:${layout}`,
      async () => {
        const data = await loadDashboardData(authed.id);
        return renderHtmlToPng(renderDashboardHtml(data, layout));
      },
      { refresh: params.get("refresh") === "1" }
    );
    return new NextResponse(new Uint8Array(png), {
      headers: {
        "Content-Type": "image/png",
        "Cache-Control": "private, no-store",
        "X-Cache": hit ? "HIT" : "MISS",
        Age: String(age),
      },
    });
  } catch (error) {
    logger.error("[Eink] render failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    return NextResponse.json({ error: "이미지를 만들지 못했어요." }, { status: 500 });
  }
}
