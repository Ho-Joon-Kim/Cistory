"use client";

import type { Map as MapboxMap } from "mapbox-gl";
import { useEffect, useState } from "react";

/**
 * The page-calmed Mapbox basemap every GL map in the app draws on (the
 * timeline's DayMap, the trip detail route map): the same light/dark styles,
 * Korean labels and palette-matched land.
 */
export const LIGHT_STYLE = "mapbox://styles/mapbox/light-v11";
export const DARK_STYLE = "mapbox://styles/mapbox/dark-v11";

export function mapStyleFor(theme: string | undefined): string {
  return theme === "dark" ? DARK_STYLE : LIGHT_STYLE;
}

/** The canvas's accessible name (Mapbox defaults to English "Map"). */
export const MAP_LOCALE = { "Map.Title": "지도" };

export interface Palette {
  place: string;
  brand: string;
  sunken: string;
  surface: string;
  ink: string;
  ink2: string;
  ink3: string;
  health: string;
}

export function readPalette(): Palette {
  const css = getComputedStyle(document.documentElement);
  const v = (name: string, fallback: string) => css.getPropertyValue(name).trim() || fallback;
  return {
    place: v("--place", "#B4521A"),
    brand: v("--brand", "#0E6B47"),
    sunken: v("--sunken", "#F3F4F2"),
    surface: v("--surface", "#FFFFFF"),
    ink: v("--ink", "#141714"),
    ink2: v("--ink2", "#4F5752"),
    ink3: v("--ink3", "#5E6661"),
    health: v("--health", "#6446CF"),
  };
}

/**
 * The design tokens as the map needs them, re-read whenever the theme lands.
 * The tokens only change once the theme class lands on <html> — which
 * next-themes applies in ITS effect, after a consumer's effects have run.
 * Reading on `resolvedTheme` alone therefore kept the previous theme's colors
 * after a runtime toggle, so re-read whenever <html>'s theme attributes change.
 */
export function usePalette(resolvedTheme: string | undefined): Palette | null {
  const [palette, setPalette] = useState<Palette | null>(null);
  useEffect(() => {
    if (!resolvedTheme) return;
    const sync = () =>
      setPalette((prev) => {
        const next = readPalette();
        return prev && JSON.stringify(prev) === JSON.stringify(next) ? prev : next;
      });
    sync();
    if (typeof MutationObserver === "undefined") return;
    const observer = new MutationObserver(sync);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "data-theme", "style"],
    });
    return () => observer.disconnect();
  }, [resolvedTheme]);
  return palette;
}

/**
 * Calms the Mapbox base style to the page: the land takes the sunken token;
 * POI, road and transit labels go; place names switch to Korean and fade a
 * step. Layers matching `own` (the map's own overlays) are left alone.
 */
export function calmStyle(map: MapboxMap, palette: Palette, own: RegExp = /^(day-|subway-)/) {
  const style = map.getStyle();
  for (const layer of style?.layers ?? []) {
    if (own.test(layer.id)) continue;
    try {
      if (layer.type === "background") {
        map.setPaintProperty(layer.id, "background-color", palette.sunken);
      } else if (layer.type === "symbol") {
        if (
          /poi|road|path|shield|airport|natural-point|water-point|ferry|transit|building|golf/.test(
            layer.id
          )
        ) {
          map.setLayoutProperty(layer.id, "visibility", "none");
        } else {
          // Place names in Korean where the tiles carry them.
          map.setLayoutProperty(layer.id, "text-field", [
            "coalesce",
            ["get", "name_ko"],
            ["get", "name"],
          ]);
          if (!/settlement-major|country|state/.test(layer.id)) {
            map.setPaintProperty(layer.id, "text-opacity", 0.7);
          }
        }
      } else if (layer.type === "fill" && /landuse|park|national-park|landcover/.test(layer.id)) {
        map.setPaintProperty(layer.id, "fill-opacity", 0.35);
      } else if (layer.type === "fill" && /building/.test(layer.id)) {
        map.setPaintProperty(layer.id, "fill-opacity", 0.4);
      }
    } catch {
      // A layer without the property — leave it as the style ships it.
    }
  }
}
