"use client";

import { useEffect, useRef, useState } from "react";
import {
  type Bbox,
  bboxParam,
  detailRequest,
  parseRouteDetail,
  type RouteDetail,
} from "./route-detail";

/** Wait this long after a move settles before asking (a quick second gesture cancels it). */
const DETAIL_DEBOUNCE_MS = 250;
/** Responses kept per trip map (a few areas at a few zooms to pan back to). */
const DETAIL_CACHE_SIZE = 16;

/**
 * The live map's zoom-dependent route detail for the settled view: null below
 * DETAIL_MIN_ZOOM (the overview is enough) or until the first response lands.
 * While the next area loads, the last one stays on the map. Stale requests
 * are aborted; responses are cached by tile range and zoom. A failed request
 * leaves the overview in place — the map is still right, just coarser.
 */
export function useRouteDetail(
  tripId: string | null,
  view: { bounds: Bbox; zoom: number } | null
): RouteDetail | null {
  const [detail, setDetail] = useState<RouteDetail | null>(null);
  const cache = useRef(new Map<string, RouteDetail>());
  const request = tripId && view ? detailRequest(view.bounds, view.zoom) : null;
  const key = request?.key ?? null;
  const requestRef = useRef(request);
  requestRef.current = request;

  // biome-ignore lint/correctness/useExhaustiveDependencies: the key is the request
  useEffect(() => {
    const current = requestRef.current;
    if (!tripId || !current) {
      setDetail(null);
      return;
    }
    const hit = cache.current.get(current.key);
    if (hit) {
      // Refresh its place in the cache's recency order.
      cache.current.delete(current.key);
      cache.current.set(current.key, hit);
      setDetail(hit);
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => {
      const url = `/api/trips/${encodeURIComponent(tripId)}/route-points?bbox=${bboxParam(current.bbox)}&zoom=${current.zoom}`;
      fetch(url, { signal: controller.signal })
        .then((response) => {
          if (!response.ok) throw new Error(`route detail ${response.status}`);
          return response.json();
        })
        .then((value) => {
          const parsed = parseRouteDetail(value);
          cache.current.set(current.key, parsed);
          while (cache.current.size > DETAIL_CACHE_SIZE) {
            const oldest = cache.current.keys().next().value;
            if (oldest === undefined) break;
            cache.current.delete(oldest);
          }
          if (!controller.signal.aborted) setDetail(parsed);
        })
        .catch(() => {
          // Aborted or failed: the overview stays.
        });
    }, DETAIL_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [key, tripId]);

  return detail;
}
