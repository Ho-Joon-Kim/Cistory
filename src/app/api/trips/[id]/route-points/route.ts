import { type NextRequest, NextResponse } from "next/server";
import { getDb } from "@/db";
import { getAuthenticatedUser } from "@/lib/auth-helpers";
import { logger } from "@/lib/logger";
import { DETAIL_MIN_ZOOM, parseBbox, parseDetailZoom } from "@/modules/travel/route-detail";
import { loadTripRoute, loadTripRouteDetail } from "@/modules/travel/route-points-query";

interface RouteContext {
  params: Promise<{ id: string }>;
}

const NOT_FOUND = "여행을 찾을 수 없어요";

/**
 * GET /api/trips/:id/route-points — the whole trip's route (≤ MAX_ROUTE_POINTS).
 * GET /api/trips/:id/route-points?bbox=minLon,minLat,maxLon,maxLat&zoom=Z — the
 * route inside that area at that (integer, ≥ DETAIL_MIN_ZOOM) zoom, for the
 * live map once it is zoomed in (see route-detail.ts).
 */
export async function GET(request: NextRequest, context: RouteContext) {
  try {
    const { user, error: authError } = await getAuthenticatedUser(request);
    if (authError) return authError;

    const { id } = await context.params;
    const params = request.nextUrl.searchParams;
    const db = getDb();

    if (params.has("bbox") || params.has("zoom")) {
      const bbox = parseBbox(params.get("bbox"));
      const zoom = parseDetailZoom(params.get("zoom"));
      if (!bbox || zoom === null) {
        return NextResponse.json(
          {
            error: `bbox(최소경도,최소위도,최대경도,최대위도)와 ${DETAIL_MIN_ZOOM} 이상의 정수 zoom이 필요해요`,
          },
          { status: 400 }
        );
      }
      const detail = await loadTripRouteDetail(db, user.id, id, bbox, zoom);
      if (!detail) return NextResponse.json({ error: NOT_FOUND }, { status: 404 });
      return NextResponse.json(detail, { headers: { "Cache-Control": "private, no-store" } });
    }

    const route = await loadTripRoute(db, user.id, id);
    if (!route) return NextResponse.json({ error: NOT_FOUND }, { status: 404 });
    return NextResponse.json(route);
  } catch (error) {
    logger.error("Trip route points GET error", {
      error: error instanceof Error ? error.message : String(error),
    });
    return NextResponse.json(
      { error: "여행 경로를 불러오지 못했어요. 잠시 후 다시 시도해 주세요." },
      { status: 500 }
    );
  }
}
