"use client";

import { Minus, Plus, RotateCcw } from "lucide-react";
import type { Map as MapboxMap } from "mapbox-gl";
import { useTheme } from "next-themes";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { MapRef } from "react-map-gl/mapbox";
import { default as MapGL } from "react-map-gl/mapbox";
import {
  calmStyle,
  MAP_LOCALE,
  mapStyleFor,
  readPalette,
  usePalette,
} from "@/components/map/calm-style";
import { MAPBOX_PRIVACY_OPTIONS } from "@/lib/mapbox-options";
import { cn } from "@/lib/utils";
import { cameraDuration } from "@/modules/location/camera";
import { centralAngle } from "../great-circle";
import "mapbox-gl/dist/mapbox-gl.css";

const MAPBOX_TOKEN = process.env.NEXT_PUBLIC_MAPBOX_TOKEN || "";
/** Closest a trip map zooms (street level). */
export const LIVE_MAX_ZOOM = 17;
/** Farthest it zooms out: the whole globe. */
export const LIVE_MIN_ZOOM = 0;
/**
 * A point whose projection unprojects back further than this (as an angle on
 * the sphere, ~25 km) is on the far side of the globe: its screen position is
 * where the near side shows.
 */
const HIDDEN_ANGLE = 25 / 6371;

export type LiveMapState = "pending" | "loaded" | "error";

export interface LiveView {
  /** Screen position of a point in the map's current camera (container px). */
  project: (p: { lat: number; lon: number }) => { x: number; y: number };
  /** Whether a point faces the camera (false on the far side of the globe). */
  visible: (p: { lat: number; lon: number }) => boolean;
  /** The camera's centre. */
  center: { lat: number; lon: number };
  /** The camera has left the initial whole-trip frame. */
  moved: boolean;
}

export interface LiveFrame {
  center: { lat: number; lon: number };
  zoom: number;
}

function sameView(map: MapboxMap, frame: LiveFrame): boolean {
  if (Math.abs(map.getZoom() - frame.zoom) > 0.01) return false;
  const c = map.project([frame.center.lon, frame.center.lat]);
  const canvas = map.getCanvas();
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  return Math.hypot(c.x - w / 2, c.y - h / 2) < 1.5;
}

/**
 * The trip route map's interactive basemap: a Mapbox GL map opened on exactly
 * the frame the static sketch fits (`frame`), calmed and in Korean like the
 * timeline's DayMap. It draws no route itself — the sketch's SVG lies on top
 * and is laid out through `onView`'s projection, re-sent on every move. Only
 * the viewport's tiles are requested; the route never leaves the app.
 *
 * The map is a globe (Mapbox switches it to Mercator as it zooms in), so
 * zooming all the way out shows the trip's flights curving over the earth.
 * Gestures are the timeline DayMap's (Mapbox defaults: the wheel and a pinch
 * zoom, a drag pans); rotation and pitch are off, so north stays up.
 */
export function TripLiveMap({
  frame,
  opacity,
  onState,
  onView,
}: {
  frame: LiveFrame;
  opacity: number;
  onState: (state: LiveMapState) => void;
  onView: (view: LiveView | null) => void;
}) {
  const { resolvedTheme } = useTheme();
  const palette = usePalette(resolvedTheme);
  const mapRef = useRef<MapRef>(null);
  const [loaded, setLoaded] = useState(false);
  const loadedRef = useRef(false);
  const [zoom, setZoom] = useState(frame.zoom);
  const [moved, setMoved] = useState(false);
  const frameRef = useRef(frame);
  frameRef.current = frame;
  const onViewRef = useRef(onView);
  onViewRef.current = onView;
  const onStateRef = useRef(onState);
  onStateRef.current = onState;
  const minZoom = LIVE_MIN_ZOOM;
  const maxZoom = Math.max(LIVE_MAX_ZOOM, frame.zoom);

  const [initialViewState] = useState(() => ({
    longitude: frame.center.lon,
    latitude: frame.center.lat,
    zoom: frame.zoom,
  }));

  useEffect(() => {
    onStateRef.current("pending");
    return () => onViewRef.current(null);
  }, []);

  // Send the current camera's projection, at most once per animation frame
  // (the globe's re-layout checks every point's visibility, so a burst of
  // move events must not each lay the sketch out again).
  const raf = useRef(0);
  const send = useCallback(() => {
    raf.current = 0;
    const map = mapRef.current?.getMap();
    if (!map) return;
    const isMoved = !sameView(map, frameRef.current);
    const c = map.getCenter();
    setMoved(isMoved);
    setZoom(map.getZoom());
    onViewRef.current({
      project: (p) => {
        const { x, y } = map.project([p.lon, p.lat]);
        return { x, y };
      },
      visible: (p) => {
        const back = map.unproject(map.project([p.lon, p.lat]));
        return centralAngle(p, { lat: back.lat, lon: back.lng }) < HIDDEN_ANGLE;
      },
      center: { lat: c.lat, lon: c.lng },
      moved: isMoved,
    });
  }, []);
  const emit = useCallback(() => {
    if (!raf.current) raf.current = requestAnimationFrame(send);
  }, [send]);
  useEffect(() => () => cancelAnimationFrame(raf.current), []);

  // A quiet atmosphere for the globe in the page's own tones: the haze is the
  // sunken land colour, space the page behind it, no stars.
  const fog = useMemo(() => {
    const p = palette ?? (typeof document === "undefined" ? null : readPalette());
    if (!p) return undefined;
    return {
      color: p.sunken,
      "high-color": p.surface,
      "horizon-blend": 0.04,
      "space-color": p.sunken,
      "star-intensity": 0,
    };
  }, [palette]);

  // Calm every style the map loads (the theme swaps light ↔ dark styles).
  useEffect(() => {
    const map = mapRef.current?.getMap();
    if (!map || !loaded) return;
    const apply = () => calmStyle(map, palette ?? readPalette());
    if (map.isStyleLoaded()) apply();
    map.on("style.load", apply);
    return () => {
      map.off("style.load", apply);
    };
  }, [loaded, palette]);

  // A new fit (the sketch was resized) re-frames an untouched map; a map the
  // user has moved keeps its camera.
  const frameKey = `${frame.center.lat},${frame.center.lon},${frame.zoom}`;
  const fitted = useRef(frameKey);
  // biome-ignore lint/correctness/useExhaustiveDependencies: react to a new fit only
  useEffect(() => {
    const map = mapRef.current?.getMap();
    if (!map || !loaded || fitted.current === frameKey) return;
    fitted.current = frameKey;
    map.resize();
    if (!moved) map.jumpTo({ center: [frame.center.lon, frame.center.lat], zoom: frame.zoom });
    emit();
  }, [frameKey, loaded]);

  const reset = () => {
    const map = mapRef.current?.getMap();
    if (!map) return;
    map.easeTo({
      center: [frame.center.lon, frame.center.lat],
      zoom: frame.zoom,
      duration: cameraDuration(500),
    });
  };
  const zoomBy = (delta: number) => {
    const map = mapRef.current?.getMap();
    if (!map) return;
    map.easeTo({
      zoom: Math.max(minZoom, Math.min(maxZoom, map.getZoom() + delta)),
      duration: cameraDuration(250),
    });
  };

  if (!resolvedTheme) return null;

  return (
    <>
      <div
        className="absolute inset-0 transition-opacity duration-500 ease-out motion-reduce:transition-none"
        style={{ opacity: loaded ? opacity : 0 }}
      >
        <MapGL
          ref={mapRef}
          mapboxAccessToken={MAPBOX_TOKEN}
          initialViewState={initialViewState}
          mapStyle={mapStyleFor(resolvedTheme)}
          fadeDuration={0}
          attributionControl={false}
          style={{ width: "100%", height: "100%" }}
          language="ko"
          locale={MAP_LOCALE}
          projection="globe"
          fog={fog}
          {...MAPBOX_PRIVACY_OPTIONS}
          minZoom={minZoom}
          maxZoom={maxZoom}
          maxPitch={0}
          dragRotate={false}
          pitchWithRotate={false}
          touchPitch={false}
          onLoad={(e) => {
            const map = e.target;
            calmStyle(map, readPalette());
            map.touchZoomRotate.disableRotation();
            map.keyboard.disableRotation();
            loadedRef.current = true;
            setLoaded(true);
            onStateRef.current("loaded");
            emit();
          }}
          onError={() => {
            // Only a map that never loaded falls back; a tile that fails
            // later leaves one blank square, not a broken sketch.
            if (!loadedRef.current) onStateRef.current("error");
          }}
          onMove={emit}
          onResize={emit}
        />
      </div>
      {loaded ? (
        <div className="absolute top-3 right-3 z-[2] flex flex-col gap-2">
          <div className="flex flex-col overflow-hidden rounded-[10px] bg-surface shadow-ring">
            <MapButton
              label="지도 확대"
              disabled={zoom >= maxZoom - 0.01}
              onClick={() => zoomBy(1)}
            >
              <Plus className="size-4" aria-hidden="true" />
            </MapButton>
            <span aria-hidden="true" className="mx-1.5 h-px bg-line" />
            <MapButton
              label="지도 축소"
              disabled={zoom <= minZoom + 0.01}
              onClick={() => zoomBy(-1)}
            >
              <Minus className="size-4" aria-hidden="true" />
            </MapButton>
          </div>
          <div className="overflow-hidden rounded-[10px] bg-surface shadow-ring">
            <MapButton label="경로 전체 보기" disabled={!moved} onClick={reset}>
              <RotateCcw className="size-3.5" aria-hidden="true" />
            </MapButton>
          </div>
        </div>
      ) : null}
    </>
  );
}

function MapButton({
  label,
  disabled,
  onClick,
  children,
}: {
  label: string;
  disabled: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "relative inline-flex size-8 items-center justify-center border-0 bg-transparent text-ink transition-colors duration-150 hover:bg-track focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-brand active:bg-track",
        "disabled:cursor-default disabled:text-ink-3 disabled:opacity-50 disabled:hover:bg-transparent"
      )}
    >
      {children}
    </button>
  );
}
