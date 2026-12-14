"use client";

import { Minus, Plus, RotateCcw } from "lucide-react";
import type { Map as MapboxMap } from "mapbox-gl";
import { useTheme } from "next-themes";
import { useCallback, useEffect, useRef, useState } from "react";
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
import "mapbox-gl/dist/mapbox-gl.css";

const MAPBOX_TOKEN = process.env.NEXT_PUBLIC_MAPBOX_TOKEN || "";
/** Closest a trip map zooms (street level). */
export const LIVE_MAX_ZOOM = 17;
/** How far past the whole-trip view the map may zoom out. */
export const LIVE_ZOOM_OUT_SLACK = 0.5;

const LOCALE = {
  ...MAP_LOCALE,
  "ScrollZoomBlocker.CtrlMessage": "Ctrl 키를 누른 채 스크롤하면 지도를 확대하거나 축소해요",
  "ScrollZoomBlocker.CmdMessage": "⌘ 키를 누른 채 스크롤하면 지도를 확대하거나 축소해요",
  "TouchPanBlocker.Message": "두 손가락으로 지도를 움직여요",
};

export type LiveMapState = "pending" | "loaded" | "error";

export interface LiveView {
  /** Screen position of a point in the map's current camera (container px). */
  project: (p: { lat: number; lon: number }) => { x: number; y: number };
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
 * Gestures are cooperative (⌘/Ctrl + scroll, two fingers on touch) so the page
 * still scrolls past it; rotation and pitch are off.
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
  const minZoom = Math.max(0, frame.zoom - LIVE_ZOOM_OUT_SLACK);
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

  // Send the current camera's projection. Mapbox fires `move` once per
  // rendered frame (gestures are applied in its own animation frame), and
  // React batches the update, so the overlay is laid out for the frame the
  // map is about to paint rather than one behind it.
  const emit = useCallback(() => {
    const map = mapRef.current?.getMap();
    if (!map) return;
    const isMoved = !sameView(map, frameRef.current);
    setMoved(isMoved);
    setZoom(map.getZoom());
    onViewRef.current({
      project: (p) => {
        const { x, y } = map.project([p.lon, p.lat]);
        return { x, y };
      },
      moved: isMoved,
    });
  }, []);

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
          locale={LOCALE}
          {...MAPBOX_PRIVACY_OPTIONS}
          minZoom={minZoom}
          maxZoom={maxZoom}
          maxPitch={0}
          dragRotate={false}
          pitchWithRotate={false}
          touchPitch={false}
          cooperativeGestures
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
