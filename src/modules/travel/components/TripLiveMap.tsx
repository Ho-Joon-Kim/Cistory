"use client";

import type { FeatureCollection, Point as GeoPoint, LineString } from "geojson";
import { Minus, Plus, RotateCcw } from "lucide-react";
import type { Map as MapboxMap } from "mapbox-gl";
import { useTheme } from "next-themes";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { LayerProps, MapRef } from "react-map-gl/mapbox";
import { Layer, default as MapGL, Source } from "react-map-gl/mapbox";
import {
  calmStyle,
  MAP_LOCALE,
  mapStyleFor,
  type Palette,
  readPalette,
  usePalette,
} from "@/components/map/calm-style";
import { usePrefersReducedMotion } from "@/lib/hooks/usePrefersReducedMotion";
import { MAPBOX_PRIVACY_OPTIONS } from "@/lib/mapbox-options";
import { cn } from "@/lib/utils";
import { cameraDuration } from "@/modules/location/camera";
import { centralAngle } from "../great-circle";
import type { Bbox } from "../route-detail";
import type { MarkerProps, RouteLineProps } from "../route-features";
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
/**
 * Mapbox's globe has finished turning into Web Mercator by this zoom: from
 * here on nothing is on a far side, so visibility needs no round trip.
 */
const MERCATOR_FROM_ZOOM = 6;
/** Our own layers (calmStyle leaves them alone). */
const OWN_LAYERS = /^trip-/;
const STATION_IMAGE = "trip-station";

export type LiveMapState = "pending" | "loaded" | "error";

/** Where points are on screen in the map's camera right now. */
export interface LiveProjector {
  /** Screen position of a point (container px). */
  project: (p: { lat: number; lon: number }) => { x: number; y: number };
  /** Whether a point faces the camera (false on the far side of the globe). */
  visible: (p: { lat: number; lon: number }) => boolean;
}

/** A settled camera (sent on load, resize and at the end of every move). */
export interface LiveView extends LiveProjector {
  /** The camera's centre. */
  center: { lat: number; lon: number };
  zoom: number;
  /** The viewport's bounds (west may exceed east across the antimeridian). */
  bounds: Bbox;
  /** The camera has left the initial whole-trip frame. */
  moved: boolean;
}

export interface LiveFrame {
  center: { lat: number; lon: number };
  zoom: number;
}

/** What the map draws itself: the route lines and the place markers. */
export interface LiveRoute {
  lines: FeatureCollection<LineString, RouteLineProps>;
  markers: FeatureCollection<GeoPoint, MarkerProps>;
  /** A day to bring forward; the others fade back. */
  activeDay: string | null;
  /** Flight ids the settled view leaves undrawn (it passes over the view). */
  skipped: readonly string[];
  /** Marker keys the settled view draws (the overlay named them). */
  drawn: readonly string[];
}

function sameView(map: MapboxMap, frame: LiveFrame): boolean {
  if (Math.abs(map.getZoom() - frame.zoom) > 0.01) return false;
  const c = map.project([frame.center.lon, frame.center.lat]);
  const canvas = map.getCanvas();
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  return Math.hypot(c.x - w / 2, c.y - h / 2) < 1.5;
}

/** The map's camera as a projector, read live (not a snapshot). */
function projectorOf(map: MapboxMap): LiveProjector {
  return {
    project: (p) => {
      const { x, y } = map.project([p.lon, p.lat]);
      return { x, y };
    },
    visible: (p) => {
      if (map.getZoom() >= MERCATOR_FROM_ZOOM) return true;
      const back = map.unproject(map.project([p.lon, p.lat]));
      return centralAngle(p, { lat: back.lat, lon: back.lng }) < HIDDEN_ANGLE;
    },
  };
}

/**
 * A station's marker: the sketch's small rounded square (surface fill, ink2
 * ring), drawn once per palette at twice the pixel density.
 */
function stationImage(palette: Palette) {
  const ratio = 2;
  const size = 9 * ratio;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  const inset = 1 * ratio;
  const side = 7 * ratio;
  ctx.beginPath();
  ctx.roundRect(inset, inset, side, side, 1.5 * ratio);
  ctx.fillStyle = palette.surface;
  ctx.fill();
  ctx.lineWidth = 1.5 * ratio;
  ctx.strokeStyle = palette.ink2;
  ctx.stroke();
  return { image: ctx.getImageData(0, 0, size, size), ratio };
}

function putStationImage(map: MapboxMap, palette: Palette) {
  const made = stationImage(palette);
  if (!made) return;
  const { image, ratio } = made;
  if (map.hasImage(STATION_IMAGE)) map.updateImage(STATION_IMAGE, image);
  else map.addImage(STATION_IMAGE, image, { pixelRatio: ratio });
}

type LinePaint = NonNullable<Extract<LayerProps, { type: "line" }>["paint"]>;

/**
 * The trip route map's interactive basemap: a Mapbox GL map opened on exactly
 * the frame the static sketch fits (`frame`), calmed and in Korean like the
 * timeline's DayMap. It draws the route and the place markers as its own
 * layers (`route`), so they move with the map in the same frame; the sketch's
 * SVG on top keeps only the names, the callout and the edge cues. Those are
 * laid out from `onView` (sent once a move settles) and slid along with the
 * camera in between through `onFrame`, called on every map frame with a live
 * projector. Only the viewport's tiles are requested; the route never leaves
 * the app.
 *
 * The map is a globe (Mapbox switches it to Mercator as it zooms in), so
 * zooming all the way out shows the trip's flights curving over the earth.
 * Gestures are the timeline DayMap's (Mapbox defaults: the wheel and a pinch
 * zoom, a drag pans); rotation and pitch are off, so north stays up.
 */
export function TripLiveMap({
  frame,
  opacity,
  route,
  onState,
  onView,
  onFrame,
}: {
  frame: LiveFrame;
  /** How strongly the basemap shows over the sunken frame (the route stays full strength). */
  opacity: number;
  route: LiveRoute;
  onState: (state: LiveMapState) => void;
  onView: (view: LiveView | null) => void;
  onFrame: (projector: LiveProjector | null) => void;
}) {
  const { resolvedTheme } = useTheme();
  const palette = usePalette(resolvedTheme);
  const reducedMotion = usePrefersReducedMotion();
  const mapRef = useRef<MapRef>(null);
  const [loaded, setLoaded] = useState(false);
  const loadedRef = useRef(false);
  const [zoom, setZoom] = useState(frame.zoom);
  const [moved, setMoved] = useState(false);
  const frameRef = useRef(frame);
  frameRef.current = frame;
  const onViewRef = useRef(onView);
  onViewRef.current = onView;
  const onFrameRef = useRef(onFrame);
  onFrameRef.current = onFrame;
  const onStateRef = useRef(onState);
  onStateRef.current = onState;
  const paletteRef = useRef(palette);
  paletteRef.current = palette;
  const minZoom = LIVE_MIN_ZOOM;
  const maxZoom = Math.max(LIVE_MAX_ZOOM, frame.zoom);

  const [initialViewState] = useState(() => ({
    longitude: frame.center.lon,
    latitude: frame.center.lat,
    zoom: frame.zoom,
  }));

  useEffect(() => {
    onStateRef.current("pending");
    return () => {
      onViewRef.current(null);
      onFrameRef.current(null);
    };
  }, []);

  // The settled camera: sent once a move ends (and on load and resize), so
  // the overlay's full layout runs once per gesture, not once per frame.
  const send = useCallback(() => {
    const map = mapRef.current?.getMap();
    if (!map) return;
    const isMoved = !sameView(map, frameRef.current);
    const c = map.getCenter();
    const b = map.getBounds();
    const z = map.getZoom();
    setMoved(isMoved);
    setZoom(z);
    onViewRef.current({
      ...projectorOf(map),
      center: { lat: c.lat, lon: c.lng },
      zoom: z,
      bounds: b
        ? { west: b.getWest(), south: b.getSouth(), east: b.getEast(), north: b.getNorth() }
        : { west: c.lng, south: c.lat, east: c.lng, north: c.lat },
      moved: isMoved,
    });
  }, []);

  // Every frame the map draws with a new camera, the overlay slides its
  // names along (a handful of projections, no layout, no React render).
  const lastCamera = useRef("");
  const onRender = useCallback(() => {
    const map = mapRef.current?.getMap();
    if (!map) return;
    const c = map.getCenter();
    const camera = `${c.lng},${c.lat},${map.getZoom()}`;
    if (camera === lastCamera.current) return;
    lastCamera.current = camera;
    onFrameRef.current(projectorOf(map));
  }, []);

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

  // Calm every style the map loads (the theme swaps light ↔ dark styles), and
  // keep the station marker's image in the current palette.
  useEffect(() => {
    const map = mapRef.current?.getMap();
    if (!map || !loaded) return;
    const apply = () => {
      const p = palette ?? readPalette();
      calmStyle(map, p, OWN_LAYERS);
      putStationImage(map, p);
    };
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
    send();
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

  // The sketch's strokes (TripRouteSketch STROKE), with the day in view
  // brought forward and the rest faded back.
  const fade = reducedMotion ? 0 : 300;
  const { activeDay } = route;
  const lineOpacity = useMemo(
    () =>
      activeDay === null
        ? 1
        : (["case", ["==", ["get", "day"], activeDay], 1, 0.22] as unknown as number),
    [activeDay]
  );
  const skipped = useMemo(() => ["literal", [...route.skipped]], [route.skipped]);
  const drawn = useMemo(() => ["literal", [...route.drawn]], [route.drawn]);
  const lineFilter = (role: RouteLineProps["role"]) =>
    [
      "all",
      ["==", ["get", "role"], role],
      ["!", ["in", ["get", "flight"], skipped]],
    ] as unknown as LayerProps["filter"];
  const linePaint = (color: string, width: number, dash?: number[]): LinePaint => ({
    "line-color": color,
    "line-width": width,
    "line-opacity": lineOpacity,
    "line-opacity-transition": { duration: fade, delay: 0 },
    ...(dash ? { "line-dasharray": dash } : {}),
  });

  if (!resolvedTheme) return null;

  return (
    <>
      <div
        className="absolute inset-0 transition-opacity duration-500 ease-out motion-reduce:transition-none"
        style={{ opacity: loaded ? 1 : 0 }}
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
            const p = readPalette();
            calmStyle(map, p, OWN_LAYERS);
            putStationImage(map, p);
            map.on("styleimagemissing", (ev: { id: string }) => {
              if (ev.id === STATION_IMAGE)
                putStationImage(map, paletteRef.current ?? readPalette());
            });
            map.on("render", onRender);
            map.touchZoomRotate.disableRotation();
            map.keyboard.disableRotation();
            loadedRef.current = true;
            setLoaded(true);
            onStateRef.current("loaded");
            send();
          }}
          onError={() => {
            // Only a map that never loaded falls back; a tile that fails
            // later leaves one blank square, not a broken sketch.
            if (!loadedRef.current) onStateRef.current("error");
          }}
          onMoveEnd={send}
          onResize={send}
        >
          {loaded && palette ? (
            <>
              {/* The basemap shows at `opacity` over the sunken frame: a veil
                  of the frame's colour over the base style, under the route. */}
              <Layer
                id="trip-veil"
                type="background"
                paint={{ "background-color": palette.sunken, "background-opacity": 1 - opacity }}
              />
              <Source id="trip-route" type="geojson" data={route.lines}>
                {/* In the sketch's order: the way out, the days between, the way back on top. */}
                <Layer
                  id="trip-route-out"
                  type="line"
                  filter={lineFilter("out")}
                  layout={{ "line-cap": "round", "line-join": "round" }}
                  paint={linePaint(palette.place, 2.5)}
                />
                <Layer
                  id="trip-route-middle"
                  type="line"
                  filter={lineFilter("middle")}
                  layout={{ "line-cap": "round", "line-join": "round" }}
                  paint={linePaint(palette.health, 2)}
                />
                <Layer
                  id="trip-route-back"
                  type="line"
                  filter={lineFilter("back")}
                  layout={{ "line-cap": "round", "line-join": "round" }}
                  paint={linePaint(palette.ink2, 2, [2.5, 2])}
                />
              </Source>
              <Source id="trip-markers" type="geojson" data={route.markers}>
                <Layer
                  id="trip-markers-station"
                  type="symbol"
                  filter={
                    [
                      "all",
                      ["==", ["get", "kind"], "station"],
                      ["in", ["get", "key"], drawn],
                    ] as unknown as LayerProps["filter"]
                  }
                  layout={{
                    "icon-image": STATION_IMAGE,
                    "icon-allow-overlap": true,
                    "icon-ignore-placement": true,
                  }}
                />
                <Layer
                  id="trip-markers-anchor"
                  type="circle"
                  filter={
                    [
                      "all",
                      ["==", ["get", "kind"], "anchor"],
                      ["in", ["get", "key"], drawn],
                    ] as unknown as LayerProps["filter"]
                  }
                  paint={{
                    "circle-radius": 4.5,
                    "circle-color": palette.surface,
                    "circle-stroke-color": palette.ink,
                    "circle-stroke-width": 1.8,
                    "circle-pitch-alignment": "map",
                  }}
                />
              </Source>
            </>
          ) : null}
        </MapGL>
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
