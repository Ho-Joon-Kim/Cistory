"use client";

import dynamic from "next/dynamic";
import { useTheme } from "next-themes";
import {
  Component,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { formatCount } from "@/lib/format";
import { cn } from "@/lib/utils";
import { fitMercator, type MercatorFrame, mercatorSpans, staticMapUrl } from "../basemap";
import { kstDay, type RouteDay } from "../detail-model";
import { greatCircleBetween, greatCirclePoint } from "../great-circle";
import { DISTRICT_MAX_FRAME_KM, type ReferenceCity } from "../reference-cities";
import { mergeRouteDetail } from "../route-detail";
import { markerPoints, routeLines, skippedFlights } from "../route-features";
import {
  DISTANT_LEG_KM,
  extentKm,
  kmBetween,
  LONG_HOP_KM,
  legEndName,
  median,
  toward,
} from "../sketch-focus";
import { useRouteDetail } from "../use-route-detail";
import type { LiveMapState, LiveProjector, LiveRoute, LiveView } from "./TripLiveMap";

export interface SketchLabel {
  key: string;
  lat: number;
  lon: number;
  text: string;
  /** anchor (default): ringed marker; station: small marker. */
  kind?: "anchor" | "station";
}

/** Faint context label (a city the route passes near); no marker. */
export type SketchReference = ReferenceCity;

export interface SketchHighlight {
  lat: number;
  lon: number;
  title: string;
  sub: string;
}

interface Point {
  lat: number;
  lon: number;
}

/** Web Mercator fit of lat/lon into a box (the projection the basemap is drawn in). */
export function fitProjection(points: Point[], width: number, height: number, pad: number) {
  return fitMercator(points, width, height, pad).project;
}

/** Height a sketch wants for its data at a given width (portrait routes get taller). */
export function sketchHeight(points: Point[], width: number, min: number, max: number): number {
  if (points.length < 2) return min;
  const span = mercatorSpans(points);
  return Math.round(Math.min(max, Math.max(min, (width * span.y) / span.x)));
}

const MAPBOX_TOKEN = process.env.NEXT_PUBLIC_MAPBOX_TOKEN || "";
/** Basemap opacity over the sunken frame: quiet enough that the routes lead. */
const BASEMAP_OPACITY = 0.72;
/** Attribution line set in the frame (the image itself carries none). */
const CREDIT_PX = 10;

type BasemapState = "off" | "pending" | "loaded" | "error";

/**
 * The Mapbox Static Images basemap for a frame. "off" without a token (the
 * plain sketch, as before); otherwise "pending" until the image for the
 * current frame and theme loads, "error" if it fails — then the sketch falls
 * back to its grid and reference cities. The request waits for the frame to
 * settle (a window resize changes the width every frame) and for the theme,
 * which is only known after mount.
 */
function useBasemap(frame: MercatorFrame) {
  const { resolvedTheme } = useTheme();
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  const wanted =
    mounted && resolvedTheme
      ? staticMapUrl(frame, resolvedTheme === "dark" ? "dark" : "light", MAPBOX_TOKEN)
      : null;
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (wanted === null) return;
    const timer = setTimeout(() => setUrl(wanted), 200);
    return () => clearTimeout(timer);
  }, [wanted]);
  const [settled, setSettled] = useState<{ url: string; ok: boolean } | null>(null);
  const current = url !== null && url === wanted ? url : null;
  let state: BasemapState = "pending";
  if (!MAPBOX_TOKEN) state = "off";
  else if (current && settled?.url === current) state = settled.ok ? "loaded" : "error";
  return {
    state,
    url: current,
    onLoad: (u: string) => setSettled({ url: u, ok: true }),
    onError: (u: string) => setSettled({ url: u, ok: false }),
  };
}

type Basemap = ReturnType<typeof useBasemap>;

/** Loaded on demand: mapbox-gl stays out of the page's first bundle and SSR. */
const TripLiveMap = dynamic(() => import("./TripLiveMap").then((m) => m.TripLiveMap), {
  ssr: false,
});

/**
 * A GL map that throws while it is created (a WebGL context the check above
 * let through but the driver refuses) or a chunk that fails to load falls
 * back to the plain sketch instead of taking the page down.
 */
class LiveMapBoundary extends Component<{ onError: () => void; children: ReactNode }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidCatch() {
    this.props.onError();
  }
  render() {
    return this.state.failed ? null : this.props.children;
  }
}

function hasWebGL(): boolean {
  try {
    const canvas = document.createElement("canvas");
    return !!(canvas.getContext("webgl2") ?? canvas.getContext("webgl"));
  } catch {
    return false;
  }
}

/**
 * The trip route map's interactive basemap state. "off" without a token or
 * WebGL (the plain sketch, as before any basemap); otherwise "pending" until
 * the GL map's style loads ("loaded"), "error" when it never does — then the
 * sketch falls back to its grid and reference cities. Before mount it reads
 * "pending" with a token, so SSR and the first client render agree.
 */
function useLiveBasemap() {
  const [mounted, setMounted] = useState(false);
  const [webgl, setWebgl] = useState(true);
  useEffect(() => {
    setWebgl(hasWebGL());
    setMounted(true);
  }, []);
  const [mapState, setMapState] = useState<LiveMapState>("pending");
  const [view, setView] = useState<LiveView | null>(null);
  let state: BasemapState = mapState;
  if (!MAPBOX_TOKEN || !webgl) state = "off";
  return {
    state,
    /** Mount the GL map (it shows nothing until its style has loaded). */
    mount: mounted && state !== "off" && state !== "error",
    /** The live camera's projection, once the map has loaded. */
    view: state === "loaded" ? view : null,
    setMapState,
    setView,
  };
}

/** The basemap image under a sketch's SVG; faded in once loaded. */
function BasemapImage({ basemap }: { basemap: Basemap }) {
  const { url, state, onLoad, onError } = basemap;
  if (!url) return null;
  return (
    // biome-ignore lint/performance/noImgElement: a remote static map, not a Next-optimised asset
    <img
      key={url}
      src={url}
      alt=""
      aria-hidden="true"
      draggable={false}
      onLoad={() => onLoad(url)}
      onError={() => onError(url)}
      className="pointer-events-none absolute inset-0 h-full w-full select-none transition-opacity duration-500 ease-out motion-reduce:transition-none"
      style={{ opacity: state === "loaded" ? BASEMAP_OPACITY : 0 }}
    />
  );
}

/** Mapbox requires attribution; the image has it turned off, so the frame sets it. */
function BasemapCredit({ width, height }: { width: number; height: number }) {
  return (
    <text
      x={width - 8}
      y={height - 7}
      textAnchor="end"
      data-basemap-credit=""
      className="fill-ink-3"
      style={{
        fontSize: CREDIT_PX,
        paintOrder: "stroke",
        stroke: "var(--sunken)",
        strokeWidth: 3,
      }}
    >
      <a
        href="https://www.mapbox.com/about/maps/"
        target="_blank"
        rel="noreferrer"
        style={{ pointerEvents: "auto" }}
      >
        © Mapbox
      </a>{" "}
      <a
        href="https://www.openstreetmap.org/copyright"
        target="_blank"
        rel="noreferrer"
        style={{ pointerEvents: "auto" }}
      >
        © OpenStreetMap
      </a>
    </text>
  );
}

/** The rect the attribution line takes, kept clear of labels. */
function creditRect(width: number, height: number): Rect {
  const w = textWidth("© Mapbox © OpenStreetMap", CREDIT_PX);
  return { x: width - 8 - w, y: height - 18, w, h: 14 };
}

/** The Mapbox wordmark a GL map sets in its bottom-left corner. */
function logoRect(height: number): Rect {
  return { x: 0, y: height - 30, w: 96, h: 30 };
}

/**
 * The zoom/reset controls a live map sets top right (TripLiveMap: two 32 px
 * buttons, a gap, one more, 12 px in).
 */
export function controlsRect(width: number): Rect {
  return { x: width - 46, y: 10, w: 36, h: 110 };
}

/**
 * Move an edge cue that landed under the map's controls along its edge, just
 * past them: down a side edge (up when there's no room below), left along the
 * top. Its heading stays.
 */
export function clearOfControls(
  cue: EdgeCue,
  controls: Rect | null,
  width: number,
  height: number
): EdgeCue {
  const pad = 8;
  if (
    !controls ||
    !inRect(cue, {
      x: controls.x - pad,
      y: controls.y - pad,
      w: controls.w + pad * 2,
      h: controls.h + pad * 2,
    })
  )
    return cue;
  const side = cue.x <= 20 || cue.x >= width - 20;
  if (side) {
    const below = controls.y + controls.h + pad + 6;
    return { ...cue, y: below <= height - 14 ? below : Math.max(14, controls.y - pad - 6) };
  }
  return { ...cue, x: Math.max(14, controls.x - pad - 6) };
}

/** SVG path through the points; a hop listed in `skip` (i → i + 1) is left as a gap. */
function pathOf(
  points: Point[],
  project: (p: Point) => { x: number; y: number },
  skip?: ReadonlySet<number>
): string {
  return points
    .map((p, i) => {
      const { x, y } = project(p);
      return `${i === 0 || skip?.has(i - 1) ? "M" : "L"}${x.toFixed(1)} ${y.toFixed(1)}`;
    })
    .join(" ");
}

function useWidth<T extends HTMLElement>(fallback: number) {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(fallback);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const update = () => setWidth(Math.round(el.getBoundingClientRect().width) || fallback);
    update();
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, [fallback]);
  return { ref, width };
}

type Rect = { x: number; y: number; w: number; h: number };
type Segment = [{ x: number; y: number }, { x: number; y: number }];

/**
 * Approximate rendered width of a label: Hangul/CJK glyphs are about one em,
 * Latin letters and digits a little over half, punctuation and spaces less.
 */
export function textWidth(text: string, px: number): number {
  let em = 0;
  for (const ch of text) {
    if (/[\u1100-\u11ff\u3000-\u9fff\uac00-\ud7af]/u.test(ch)) em += 1;
    else if (/[\s·.,:'()-]/u.test(ch)) em += 0.32;
    else em += 0.6;
  }
  return Math.ceil(em * px) + 2;
}

function discRect(x: number, y: number): Rect {
  return { x: x - 6, y: y - 6, w: 12, h: 12 };
}

function overlaps(a: Rect, b: Rect, gap: number): boolean {
  return (
    a.x < b.x + b.w + gap && b.x < a.x + a.w + gap && a.y < b.y + b.h + gap && b.y < a.y + a.h + gap
  );
}

/** Liang–Barsky parameters [enter, exit] of a segment inside a rect, or null when it misses. */
function clipParams(
  a: { x: number; y: number },
  b: { x: number; y: number },
  r: Rect
): [number, number] | null {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  let t0 = 0;
  let t1 = 1;
  const edges: [number, number][] = [
    [-dx, a.x - r.x],
    [dx, r.x + r.w - a.x],
    [-dy, a.y - r.y],
    [dy, r.y + r.h - a.y],
  ];
  for (const [p, q] of edges) {
    if (p === 0) {
      if (q < 0) return null;
      continue;
    }
    const t = q / p;
    if (p < 0) {
      if (t > t1) return null;
      if (t > t0) t0 = t;
    } else {
      if (t < t0) return null;
      if (t < t1) t1 = t;
    }
  }
  return [t0, t1];
}

/** Whether a segment passes through (or ends inside) a rect, padded by 1.5px for the stroke. */
export function crosses([a, b]: Segment, r: Rect): boolean {
  const pad = 1.5;
  return (
    clipParams(a, b, { x: r.x - pad, y: r.y - pad, w: r.w + pad * 2, h: r.h + pad * 2 }) !== null
  );
}

type Spot = { tx: number; ty: number; anchor: "start" | "end" | "middle"; rect: Rect };

/** Candidate label positions around a marker, nearest first, then a step further out. */
function labelSpots(x: number, y: number, w: number): Spot[] {
  const h = 14;
  const spots: Spot[] = [];
  for (const d of [0, 10]) {
    const right = x + 8 + d;
    const left = x - 8 - d;
    spots.push(
      { tx: right, ty: y + 4, anchor: "start", rect: { x: right, y: y - 7, w, h } },
      { tx: left, ty: y + 4, anchor: "end", rect: { x: left - w, y: y - 7, w, h } },
      { tx: x, ty: y - 9 - d, anchor: "middle", rect: { x: x - w / 2, y: y - 20 - d, w, h } },
      { tx: x, ty: y + 19 + d, anchor: "middle", rect: { x: x - w / 2, y: y + 8 + d, w, h } },
      { tx: right, ty: y - 6 - d, anchor: "start", rect: { x: right, y: y - 17 - d, w, h } },
      { tx: left, ty: y - 6 - d, anchor: "end", rect: { x: left - w, y: y - 17 - d, w, h } },
      { tx: right, ty: y + 14 + d, anchor: "start", rect: { x: right, y: y + 3 + d, w, h } },
      { tx: left, ty: y + 14 + d, anchor: "end", rect: { x: left - w, y: y + 3 + d, w, h } }
    );
  }
  return spots;
}

/**
 * The hero-day callout: a two-line note up and to the open side of its point,
 * with the text block clamped inside the sketch (a narrow phone sketch used to
 * push it past the left edge) and the leader drawn to the block's near edge.
 */
export function placeCallout(
  p: { x: number; y: number },
  h: { title: string; sub: string },
  width: number,
  height: number
) {
  const w = Math.max(textWidth(h.title, 12), textWidth(h.sub, 11));
  const reach = Math.min(140, Math.max(40, width / 3));
  const left = p.x > width / 2;
  const ly = Math.min(height - 8, Math.max(28, p.y - 24));
  const ideal = left ? p.x - reach - w : p.x + reach;
  const textX = Math.max(8, Math.min(width - 8 - w, ideal));
  const nearEdge = textX + w < p.x ? textX + w : textX > p.x ? textX : textX + w / 2;
  return {
    title: h.title,
    sub: h.sub,
    textX,
    titleY: ly - 10,
    subY: ly + 4,
    lineX: nearEdge,
    lineY: ly + 7,
    box: { x: textX - 2, y: ly - 22, w: w + 4, h: 30 } satisfies Rect,
  };
}

function inRect(p: { x: number; y: number }, r: Rect): boolean {
  return p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h;
}

export interface EdgeCue {
  x: number;
  y: number;
  /** Direction of travel at the edge, degrees (0 = east, 90 = south). */
  angle: number;
}

/** A flight with one end in the frame is cut once it runs this share of the frame's short side inside it. */
const PASS_OVER_INSIDE_SHARE = 0.35;

/** Screen-space options for a live (globe or Mercator) camera. */
export interface PassOverOptions {
  /** Points strictly between a long hop's ends (its great circle), drawn instead of a chord. */
  curve?: (a: Point, b: Point) => Point[];
  /** Whether a point faces the camera (false on the far side of a globe). */
  visible?: (p: Point) => boolean;
  /**
   * A run of flights whose ground ends are both in view is drawn whole (a
   * world view shows the way out and back as lines), not cut.
   */
  keepInView?: boolean;
}

/**
 * Hops a focused sketch leaves undrawn: long ones (≥ LONG_HOP_KM, a flight)
 * that cut across the frame — with both ends outside it, or from an airport
 * inside it across a good part of it (≥ 35% of the short side). The way back
 * from Narita used to slash a straight dashed line through Tokyo; on a narrow
 * phone frame Narita itself lands inside, so "both ends outside" alone missed
 * it. A hop to or from a mid-air fix (a flight on both its sides) is cut too,
 * so no stub of it is left at the edge. A flight that just leaves past the
 * nearby edge (Jeju airport on the island's north coast, toward Seoul) is
 * still drawn. Indices i of the hop points[i] → points[i + 1].
 *
 * On a live map (`options`) a flight is measured along its great circle, only
 * where it faces the camera, and with `keepInView` a run of flights whose
 * ground ends are both in view is kept whole.
 */
export function passOvers(
  points: readonly Point[],
  project: (p: Point) => { x: number; y: number },
  width: number,
  height: number,
  options: PassOverOptions = {}
): Set<number> {
  const { curve, visible, keepInView = false } = options;
  const frame: Rect = { x: 0, y: 0, w: width, h: height };
  const seen = (p: Point) => !visible || visible(p);
  const skip = new Set<number>();
  const long = points.slice(1).map((p, i) => kmBetween(points[i], p) >= LONG_HOP_KM);
  // A fix with a flight on both sides was taken in the air: a hop to or from
  // it is never part of a drawn ground path, however little of it shows.
  const midAir = (j: number) => j > 0 && j < points.length - 1 && long[j - 1] && long[j];
  // Runs of flights whose takeoff and landing are both in view stay drawn.
  const kept = new Set<number>();
  if (keepInView) {
    for (let i = 0; i < long.length; i++) {
      if (!long[i]) continue;
      let e = i;
      while (e + 1 < long.length && long[e + 1]) e++;
      const ends = [points[i], points[e + 1]];
      if (ends.every((p) => seen(p) && inRect(project(p), frame)))
        for (let k = i; k <= e; k++) kept.add(k);
      i = e;
    }
  }
  for (let i = 0; i + 1 < points.length; i++) {
    if (!long[i] || kept.has(i)) continue;
    const samples = [points[i], ...(curve ? curve(points[i], points[i + 1]) : []), points[i + 1]];
    const shown = samples.map(seen);
    const pts = samples.map(project);
    let inside = 0;
    let crossesFrame = false;
    for (let k = 0; k + 1 < pts.length; k++) {
      if (!shown[k] || !shown[k + 1]) continue;
      const t = clipParams(pts[k], pts[k + 1], frame);
      if (!t) continue;
      crossesFrame = true;
      inside += (t[1] - t[0]) * Math.hypot(pts[k + 1].x - pts[k].x, pts[k + 1].y - pts[k].y);
    }
    if (!crossesFrame) continue;
    const inView = (k: number) => shown[k] && inRect(pts[k], frame);
    const pass = !inView(0) && !inView(pts.length - 1);
    const across = inside >= Math.min(width, height) * PASS_OVER_INSIDE_SHARE;
    if (pass || across || midAir(i) || midAir(i + 1)) skip.add(i);
  }
  return skip;
}

/** Slide a cue along the edge it sits on, away from cues already there. */
function slideClear(x: number, y: number, r: Rect, taken: readonly EdgeCue[]) {
  const vertical = Math.abs(x - r.x) < 0.5 || Math.abs(x - (r.x + r.w)) < 0.5;
  let cx = x;
  let cy = y;
  for (let i = 0; i < 3 && taken.some((o) => Math.hypot(o.x - cx, o.y - cy) < 26); i++) {
    if (vertical) cy = cy + 26 <= r.y + r.h ? cy + 26 : cy - 52;
    else cx = cx + 26 <= r.x + r.w ? cx + 26 : cx - 52;
  }
  return { x: cx, y: cy };
}

/**
 * Where a leg whose flight was left undrawn really meets the frame (inset by
 * `inset`): for the way out the first drawn hop that enters it, for the way
 * back the last that leaves it, the arrow along that hop. Null when the drawn
 * leg never crosses the frame (it ends inside, at an airport in the city).
 */
export function legCrossing(
  pts: readonly { x: number; y: number }[],
  skip: ReadonlySet<number>,
  role: "out" | "back",
  width: number,
  height: number,
  inset: number,
  taken: readonly EdgeCue[] = [],
  hidden: ReadonlySet<number> = new Set()
): EdgeCue | null {
  const r: Rect = { x: inset, y: inset, w: width - inset * 2, h: height - inset * 2 };
  const order = pts.slice(1).map((_, i) => (role === "out" ? i : pts.length - 2 - i));
  for (const i of order) {
    if (skip.has(i) || hidden.has(i)) continue;
    const a = pts[i];
    const b = pts[i + 1];
    const entering = role === "out" && !inRect(a, r) && inRect(b, r);
    const leaving = role === "back" && inRect(a, r) && !inRect(b, r);
    if (!entering && !leaving) continue;
    const t = clipParams(a, b, r);
    if (!t) continue;
    const at = entering ? t[0] : t[1];
    const hit = { x: a.x + (b.x - a.x) * at, y: a.y + (b.y - a.y) * at };
    // Head along the path's general course inside the frame, not the last
    // wiggle of one hop (a curve in the rail line pointed the arrow north).
    const inner = alongPath(pts, hit, entering ? i + 1 : i, entering ? 1 : -1, 28);
    const angle = entering
      ? Math.atan2(inner.y - hit.y, inner.x - hit.x)
      : Math.atan2(hit.y - inner.y, hit.x - inner.x);
    const { x, y } = slideClear(hit.x, hit.y, r, taken);
    return { x, y, angle: (angle * 180) / Math.PI };
  }
  return flightCrossing(pts, skip, role, r, taken, hidden);
}

/**
 * The drawn leg ends inside the frame (it landed at an airport there): cue
 * where its undrawn flight would have crossed the frame, headed along it.
 */
function flightCrossing(
  pts: readonly { x: number; y: number }[],
  skip: ReadonlySet<number>,
  role: "out" | "back",
  r: Rect,
  taken: readonly EdgeCue[],
  hidden: ReadonlySet<number>
): EdgeCue | null {
  const hops = [...skip].sort((p, q) => (role === "out" ? q - p : p - q));
  for (const i of hops) {
    if (hidden.has(i)) continue;
    const a = pts[i];
    const b = pts[i + 1];
    // Only a flight that lands (out) or takes off (back) inside the frame,
    // where it crosses the frame (a flight drawn as a great circle is many
    // hops; its last one inside starts inside too).
    const [from, to] = role === "out" ? [a, b] : [b, a];
    if (!inRect(to, r) || inRect(from, r)) continue;
    const t = clipParams(a, b, r);
    if (!t) continue;
    const at = role === "out" ? t[0] : t[1];
    const { x, y } = slideClear(a.x + (b.x - a.x) * at, a.y + (b.y - a.y) * at, r, taken);
    return { x, y, angle: (Math.atan2(b.y - a.y, b.x - a.x) * 180) / Math.PI };
  }
  return null;
}

/** The first path point at least `reach` px from `from`, walking from index `i` by `step`. */
function alongPath(
  pts: readonly { x: number; y: number }[],
  from: { x: number; y: number },
  i: number,
  step: 1 | -1,
  reach: number
) {
  let j = i;
  while (
    j + step >= 0 &&
    j + step < pts.length &&
    Math.hypot(pts[j].x - from.x, pts[j].y - from.y) < reach
  )
    j += step;
  return pts[j];
}

/**
 * Where to point at a leg's far end (where the way out started, where the way
 * back ended) from a focused sketch: the spot on the frame (inset by `inset`)
 * in that end's direction from the centre, the arrow pointing in for the way
 * out and out for the way back. Points along the edge are skipped past the
 * cues already placed (`taken`), so two legs to one city don't stack. Null
 * when the far end is inside the frame (the leg never leaves it).
 */
export function edgeCue(
  far: { x: number; y: number },
  role: "out" | "back",
  width: number,
  height: number,
  inset: number,
  taken: readonly EdgeCue[] = []
): EdgeCue | null {
  const r: Rect = { x: inset, y: inset, w: width - inset * 2, h: height - inset * 2 };
  if (inRect(far, r)) return null;
  const c = { x: width / 2, y: height / 2 };
  const t = clipParams(c, far, r);
  if (!t) return null;
  const ray = Math.atan2(far.y - c.y, far.x - c.x);
  const { x, y } = slideClear(c.x + (far.x - c.x) * t[1], c.y + (far.y - c.y) * t[1], r, taken);
  const deg = (ray * 180) / Math.PI;
  return { x, y, angle: role === "out" ? deg + 180 : deg };
}

/**
 * The rect for a cue's place name: a step inward from the arrow toward the
 * frame centre, anchored to the near side, nudged along the edge until it
 * clears the labels (`cost` null) and preferably every route line (cost 0).
 */
export function placeCueText(
  cue: { x: number; y: number },
  w: number,
  width: number,
  height: number,
  cost: (r: Rect) => number | null
): Rect | null {
  const toCenter = Math.atan2(height / 2 - cue.y, width / 2 - cue.x);
  const cx = cue.x + Math.cos(toCenter) * 18;
  const cy = cue.y + Math.sin(toCenter) * 18;
  const left = cue.x < width / 3 ? cx : cue.x > (width * 2) / 3 ? cx - w : cx - w / 2;
  const x = Math.max(4, Math.min(width - 4 - w, left));
  const free = [0, 16, -16, 32, -32]
    .map((dy) => ({ x, y: Math.max(2, Math.min(height - 16, cy - 7 + dy)), w, h: 14 }))
    .map((r) => ({ r, c: cost(r) }))
    .filter((x): x is { r: Rect; c: number } => x.c !== null);
  return (free.find((x) => x.c === 0) ?? free[0])?.r ?? null;
}

interface LegCue {
  day: string;
  role: "out" | "back";
  cue: EdgeCue;
  text: { value: string; x: number; y: number } | null;
}

/**
 * One marker per spot (two saved places a few px apart read as one blob).
 * Labels arrive in priority order (home first), so the earlier one names it.
 * A focused sketch (`frame` given) drops the labels its frame cut off.
 */
function placeMarkers(
  labels: SketchLabel[],
  project: (p: Point) => { x: number; y: number },
  frame: { width: number; height: number } | null,
  visible: (p: Point) => boolean = () => true
): { label: SketchLabel; x: number; y: number }[] {
  const markers: { label: SketchLabel; x: number; y: number }[] = [];
  for (const label of labels) {
    if (!visible(label)) continue;
    const { x, y } = project(label);
    const cut = frame && (x < 8 || x > frame.width - 8 || y < 8 || y > frame.height - 8);
    if (cut || markers.some((m) => Math.hypot(m.x - x, m.y - y) < 10)) continue;
    markers.push({ label, x, y });
  }
  return markers;
}

/** A day's route as drawn: screen points of its (curved) polyline and the hops left out. */
interface Track {
  pts: { x: number; y: number }[];
  /** Hops (i → i + 1) of a flight left undrawn over the view. */
  skip: Set<number>;
  /** Hops with an end on the far side of the globe. */
  hidden: Set<number>;
}

/**
 * Edge cues for the ways out and back that run off a focused sketch. A leg
 * whose flight over the frame was left undrawn (`skip`) is cued where its
 * drawn part really crosses the frame; any other at the edge toward its far
 * end (`toward`: its screen position, or a direction for one on the far side
 * of a globe).
 */
function legCues(
  days: RouteDay[],
  tracks: ReadonlyMap<string, Track>,
  toward: (end: Point) => { x: number; y: number },
  width: number,
  height: number,
  distant: (end: Point) => boolean,
  textOf: (role: "out" | "back", end: Point) => string | null,
  place: (cue: EdgeCue, w: number) => Rect | null,
  controls: Rect | null = null
): LegCue[] {
  const cues: LegCue[] = [];
  const cueOf = (day: RouteDay & { role: "out" | "back" }, end: Point) => {
    const taken = cues.map((q) => q.cue);
    // An overseas-scale leg is cued where its drawn part really crosses the
    // frame (its flight may land on the "wrong" side, Narita east of Tokyo);
    // a domestic one at the edge toward its far end, as before.
    const track = tracks.get(day.day);
    const crossing =
      distant(end) && track
        ? legCrossing(track.pts, track.skip, day.role, width, height, 14, taken, track.hidden)
        : null;
    return crossing ?? edgeCue(toward(end), day.role, width, height, 14, taken);
  };
  for (const day of days) {
    if (day.role === "middle") continue;
    const end = day.role === "out" ? day.points[0] : day.points[day.points.length - 1];
    const raw = cueOf({ ...day, role: day.role }, end);
    if (!raw) continue;
    const cue = clearOfControls(raw, controls, width, height);
    const value = textOf(day.role, end);
    const spot = place(cue, value ? textWidth(value, 11) : 0);
    const text = value && spot ? { value, x: spot.x, y: spot.y + 11 } : null;
    cues.push({ day: day.day, role: day.role, cue, text });
  }
  return cues;
}

/** Long hops sampled along their great circles, cached per day's points (not per frame). */
const curvedCache = new WeakMap<readonly Point[], { points: Point[]; hop: number[] }>();

/**
 * A day's points with every long hop (≥ LONG_HOP_KM) densified along its great
 * circle, and for each resulting hop k the original hop it belongs to.
 */
export function curvedRoute(points: readonly Point[]): { points: Point[]; hop: number[] } {
  const cached = curvedCache.get(points);
  if (cached) return cached;
  const out: Point[] = points.length > 0 ? [points[0]] : [];
  const hop: number[] = [];
  for (let i = 0; i + 1 < points.length; i++) {
    const a = points[i];
    const b = points[i + 1];
    const mid = kmBetween(a, b) >= LONG_HOP_KM ? greatCircleBetween(a, b) : [];
    for (const p of [...mid, b]) {
      out.push(p);
      hop.push(i);
    }
  }
  const result = { points: out, hop };
  curvedCache.set(points, result);
  return result;
}

const curveOf = (a: Point, b: Point) =>
  kmBetween(a, b) >= LONG_HOP_KM ? greatCircleBetween(a, b) : [];

/**
 * SVG path through screen points (as pathOf): the pen lifts over the hops in
 * `gaps`, and points that don't show (the far side of a globe) are left out.
 */
function pathThrough(
  pts: readonly { x: number; y: number }[],
  gaps: (i: number) => boolean,
  show: (i: number) => boolean
): string {
  const parts: string[] = [];
  for (let i = 0; i < pts.length; i++) {
    if (!show(i)) continue;
    const pen = i === 0 || gaps(i - 1) || !show(i - 1) ? "M" : "L";
    parts.push(`${pen}${pts[i].x.toFixed(1)} ${pts[i].y.toFixed(1)}`);
  }
  return parts.join(" ");
}

/** The non-district reference nearest the median of `points` (within 30 km), if any. */
export function primaryReference(
  references: readonly SketchReference[],
  points: readonly Point[]
): SketchReference | null {
  if (points.length === 0) return null;
  // The median, not the mean: a day trip out of town pulls a mean into the
  // country between (Kawasaki on a Tokyo + Yokohama trip).
  const middle = { lat: median(points.map((p) => p.lat)), lon: median(points.map((p) => p.lon)) };
  const best = references
    .filter((r) => !r.district)
    .map((r) => ({ r, d: kmBetween(r, middle) }))
    .sort((a, b) => a.d - b.d)[0];
  return best && best.d <= 30 ? best.r : null;
}

interface RefSpot {
  rect: Rect;
  tx: number;
  ty: number;
  anchor: "start" | "end" | "middle";
  /** Where a hairline from the dot meets a name set `d` px further out. */
  leader: { x: number; y: number } | null;
}

/** Spots for a reference city's name around its dot: right, left, above, below, `d` px out. */
function refSpots(x: number, y: number, w: number, d: number): RefSpot[] {
  const tie = (lx: number, ly: number) => (d > 0 ? { x: lx, y: ly } : null);
  return [
    {
      rect: { x: x - 3 + d, y: y - 7, w, h: 14 },
      tx: x + 5 + d,
      ty: y + 4,
      anchor: "start",
      leader: tie(x + 3 + d, y),
    },
    {
      rect: { x: x + 3 - w - d, y: y - 7, w, h: 14 },
      tx: x - 5 - d,
      ty: y + 4,
      anchor: "end",
      leader: tie(x - 3 - d, y),
    },
    {
      rect: { x: x - w / 2, y: y - 19 - d, w, h: 14 },
      tx: x,
      ty: y - 8 - d,
      anchor: "middle",
      leader: tie(x, y - 5 - d),
    },
    {
      rect: { x: x - w / 2, y: y + 5 + d, w, h: 14 },
      tx: x,
      ty: y + 16 + d,
      anchor: "middle",
      leader: tie(x, y + 5 + d),
    },
  ];
}

const STROKE: Record<RouteDay["role"], { color: string; width: number; dash?: string }> = {
  out: { color: "var(--place)", width: 2.5 },
  back: { color: "var(--ink2)", width: 2, dash: "5 4" },
  middle: { color: "var(--health)", width: 2 },
};

/**
 * Where a far end lies on screen, for an edge cue toward it. On the far side
 * of a globe its projection means nothing, so the cue points along the great
 * circle from the camera's centre toward it instead: the first point on that
 * way that faces the camera, pushed far out along the same ray.
 */
function towardOnScreen(
  end: Point,
  project: (p: Point) => { x: number; y: number },
  live: { visible: (p: Point) => boolean; center: Point } | null,
  width: number,
  height: number
): { x: number; y: number } {
  if (!live || live.visible(end)) return project(end);
  for (const f of [0.5, 0.25, 0.12, 0.06, 0.03]) {
    const q = greatCirclePoint(live.center, end, f);
    if (!live.visible(q)) continue;
    const s = project(q);
    const c = { x: width / 2, y: height / 2 };
    return { x: c.x + (s.x - c.x) * 1e3, y: c.y + (s.y - c.y) * 1e3 };
  }
  return project(end);
}

export interface RouteLayoutInput {
  days: RouteDay[];
  labels: SketchLabel[];
  references: readonly SketchReference[];
  highlight: SketchHighlight | null;
  /** The points the initial frame fits (the focus, else the whole route). */
  fit: readonly Point[];
  /** The frame fits a focus rather than the whole route. */
  focused: boolean;
  /** Screen position of a point: the static fit's, or a live map's camera. */
  project: (p: Point) => { x: number; y: number };
  width: number;
  height: number;
  /** The fallback's geography: faint reference cities (no basemap names places). */
  showRefs: boolean;
  /** Keep the attribution line's corner clear. */
  reserveCredit: boolean;
  /** Keep a live map's wordmark and controls clear. */
  reserveMapChrome: boolean;
  /**
   * The view may cut the route: drop off-view labels and the callout, leave a
   * flight over the view undrawn and cue the legs that run off it. True for a
   * focused frame and for a live map moved off its initial whole-trip frame.
   */
  clip: boolean;
  /**
   * A live map's camera beyond its projection: which points face it (the far
   * side of a globe doesn't) and its centre. With it, long hops are drawn
   * along their great circles and a run of flights with both ends in view is
   * drawn whole instead of cut.
   */
  live?: { visible: (p: Point) => boolean; center: Point } | null;
  /**
   * Build the SVG path strings (default). A live map draws the route as its
   * own layers, so it only needs the layout around the lines.
   */
  drawPaths?: boolean;
}

/**
 * Where everything in a route sketch goes for one view (a frame size and a
 * projection): the drawn paths' gaps, markers and their names, the callout,
 * edge cues and reference cities, each placed off the route lines and off
 * one another. Pure, so a live map can lay it out again whenever a move settles.
 */
export function layoutRouteSketch({
  days,
  labels,
  references,
  highlight,
  fit,
  focused,
  project,
  width,
  height,
  showRefs,
  reserveCredit,
  reserveMapChrome,
  clip,
  live = null,
  drawPaths = true,
}: RouteLayoutInput) {
  const visible = live?.visible ?? (() => true);
  // A flight that passes over a cut view is left undrawn (see passOvers).
  const skips = new Map(
    clip
      ? days.map((d) => [
          d.day,
          passOvers(
            d.points,
            project,
            width,
            height,
            live ? { curve: curveOf, visible, keepInView: true } : {}
          ),
        ])
      : []
  );
  // Each day as drawn: on a live map with its long hops along great circles,
  // hops of a skipped flight lifted, and points on the far side of a globe
  // left out (a hop touching one is hidden).
  const tracks = new Map<string, Track>();
  const paths = new Map<string, string>();
  for (const day of days) {
    const route = live ? curvedRoute(day.points) : null;
    const geo = route?.points ?? day.points;
    const hopOf = (k: number) => (route ? route.hop[k] : k);
    const pts = geo.map(project);
    const shown = live ? geo.map(visible) : null;
    const show = (i: number) => !shown || shown[i];
    const flight = skips.get(day.day);
    const skip = new Set<number>();
    const hidden = new Set<number>();
    for (let k = 0; k + 1 < pts.length; k++) {
      if (flight?.has(hopOf(k))) skip.add(k);
      if (!show(k) || !show(k + 1)) hidden.add(k);
    }
    tracks.set(day.day, { pts, skip, hidden });
    if (drawPaths)
      paths.set(
        day.day,
        pathThrough(pts, (k) => skip.has(k), show)
      );
  }
  // Route polylines in screen space: labels are placed off them, not just off
  // each other, so no route line strikes through a name. Every rect tested
  // against them lies inside the frame, so a piece wholly outside it (most of
  // a zoomed-in route) can't cross one and is left out up front.
  const M = 40;
  const nearFrame = ([a, b]: Segment) =>
    Math.max(a.x, b.x) >= -M &&
    Math.min(a.x, b.x) <= width + M &&
    Math.max(a.y, b.y) >= -M &&
    Math.min(a.y, b.y) <= height + M;
  const segments: Segment[] = [...tracks.values()].flatMap(({ pts, skip, hidden }) =>
    pts.slice(1).flatMap((b, i) => {
      if (skip.has(i) || hidden.has(i)) return [];
      const sg: Segment = [pts[i], b];
      return nearFrame(sg) ? [sg] : [];
    })
  );
  const fitCenter = {
    lat: (Math.min(...fit.map((p) => p.lat)) + Math.max(...fit.map((p) => p.lat))) / 2,
    lon: (Math.min(...fit.map((p) => p.lon)) + Math.max(...fit.map((p) => p.lon))) / 2,
  };
  const showDistricts = extentKm([...fit]) < DISTRICT_MAX_FRAME_KM;
  const placed: Rect[] = [];
  const hitsLabel = (r: Rect, own?: Rect) => placed.some((p) => p !== own && overlaps(p, r, 3));
  const routeHits = (r: Rect) => segments.reduce((n, sg) => n + (crosses(sg, r) ? 1 : 0), 0);

  const markers = placeMarkers(labels, project, clip ? { width, height } : null, visible);
  // Marker discs and the highlight callout are obstacles for every label.
  const discs = markers.map((m) => discRect(m.x, m.y));
  placed.push(...discs);
  if (reserveCredit) placed.push(creditRect(width, height));
  const controls = reserveMapChrome ? controlsRect(width) : null;
  if (controls) placed.push(logoRect(height), controls);

  // The hero walk's callout, placed before the edge cues so their names keep
  // clear of it; a view that cut the walk off drops it.
  const hlAt = highlight && visible(highlight) ? project(highlight) : null;
  const hl =
    hlAt && (!clip || (hlAt.x >= 8 && hlAt.x <= width - 8 && hlAt.y >= 8 && hlAt.y <= height - 8))
      ? hlAt
      : null;
  const callout = hl && highlight ? placeCallout(hl, highlight, width, height) : null;
  if (hl) placed.push(discRect(hl.x, hl.y));
  if (callout && hl) {
    placed.push(callout.box);
    // The leader is a line like any route: no name sits across it.
    segments.push([hl, { x: callout.lineX, y: callout.lineY }]);
  }

  // Reference cities are faint context: only where they clear every label and route.
  const placeRefs = (pool: readonly SketchReference[], reach: readonly number[] = [0]) =>
    pool
      .filter((r) => showDistricts || !r.district)
      .map((r) => ({ r, ...project(r) }))
      .filter((r) => r.x > 16 && r.x < width - 16 && r.y > 14 && r.y < height - 10)
      .filter((r) => !labels.some((l) => l.text.startsWith(r.r.name)))
      .flatMap((r) => {
        // A small dot at the city with its name to the right, as in the mock,
        // else to the left, above or below. The overseas hub city, which the
        // route tangles around (Tokyo on a Tokyo trip), may step its name
        // further out (`reach`), tied back to the dot by a hairline: a sketch
        // of Tokyo without "도쿄" loses the one name that places it.
        const w = textWidth(r.r.name, 11) + 6;
        const spot = reach
          .flatMap((d) => refSpots(r.x, r.y, w, d))
          .find(
            ({ rect }) =>
              rect.x >= 4 &&
              rect.x + w <= width - 4 &&
              rect.y >= 2 &&
              rect.y + rect.h <= height - 2 &&
              !hitsLabel(rect) &&
              routeHits(rect) === 0
          );
        if (!spot) return [];
        placed.push(spot.rect);
        return [{ ...r, spot }];
      });

  const distant = (end: Point) => kmBetween(end, fitCenter) >= DISTANT_LEG_KM;
  // Abroad the reference cities are the only geography the sketch has: the
  // city the trip centres on (nearest the median of the framed points, which
  // crowd where the time was spent) claims its spot before the edge cues do.
  const overseas =
    focused &&
    days.some(
      (d) =>
        d.role !== "middle" &&
        distant(d.role === "out" ? d.points[0] : d.points[d.points.length - 1])
    );
  const hub = overseas ? primaryReference(references, fit) : null;
  const hubRefs = hub && showRefs ? placeRefs([hub], [0, 14, 28]) : [];

  // Clipped ways out and back: an arrow where they cross the view and the
  // place they come from or go to, set inward from it, clear of the other cue.
  const cues = clip
    ? legCues(
        days,
        tracks,
        (end) => towardOnScreen(end, project, live, width, height),
        width,
        height,
        distant,
        (role, end) => {
          const name = legEndName(end, labels, references);
          if (!name) return null;
          const text = role === "out" ? `${name}에서` : toward(name);
          // An overseas leg also says how far away its far end is.
          const km = kmBetween(end, fitCenter);
          return km >= DISTANT_LEG_KM
            ? `${text} · ${formatCount(Math.round(km / 10) * 10)}km`
            : text;
        },
        (cue, w) => {
          placed.push(discRect(cue.x, cue.y));
          const spot = placeCueText(cue, w, width, height, (r) =>
            hitsLabel(r) ? null : routeHits(r)
          );
          if (spot) placed.push(spot);
          return spot;
        },
        controls
      )
    : [];

  // Saved places first: they always get a name (the free spot crossing the
  // fewest route lines, else the first spot since text draws on top). Stations
  // are optional context: no spot clear of labels and routes, no label and no
  // marker.
  const ordered = markers
    .map((m, i) => ({ ...m, disc: discs[i] }))
    .sort((p, q) => (p.label.kind === "station" ? 1 : 0) - (q.label.kind === "station" ? 1 : 0));
  const markerText = ordered.flatMap((m) => {
    const w = textWidth(m.label.text, 12);
    const spots = labelSpots(m.x, m.y, w).filter(
      (c) =>
        c.rect.x >= 4 &&
        c.rect.x + w <= width - 4 &&
        c.rect.y >= 2 &&
        c.rect.y + c.rect.h <= height - 2
    );
    const station = m.label.kind === "station";
    const scored = spots
      .filter((c) => !hitsLabel(c.rect, m.disc))
      .map((c, i) => ({ c, cost: routeHits(c.rect) * 100 + i }))
      .sort((a, b) => a.cost - b.cost);
    const best = scored[0];
    if (station && (!best || best.cost >= 100)) {
      placed.splice(placed.indexOf(m.disc), 1);
      return [];
    }
    const chosen = best?.c ?? spots[0] ?? labelSpots(m.x, m.y, w)[0];
    placed.push(chosen.rect);
    return [{ ...m, tx: chosen.tx, ty: chosen.ty, anchor: chosen.anchor }];
  });
  const drawn = new Set(markerText.map((m) => m.label.key));

  const refs = showRefs ? [...hubRefs, ...placeRefs(references.filter((r) => r !== hub))] : [];
  return { skips, paths, markers, markerText, drawn, hl, callout, cues, refs };
}

/**
 * The trip route drawn as a quiet SVG sketch: the way out solid in the place
 * color, the way back dashed, days in between in the health color, key stays
 * labelled, and the hero day's walk called out.
 *
 * With `focus` (see sketchFocus) the projection fits those points instead of
 * the whole route: long ways out and back run off the frame and end in an edge
 * arrow naming where they come from or go to, and off-frame labels drop out.
 *
 * With a Mapbox token the sketch lies over an interactive GL map opened on
 * exactly that frame (TripLiveMap). The map then draws the route and the place
 * markers itself, so they move with it in the same frame; the SVG keeps the
 * names, the callout and the edge cues. Those are laid out once a move
 * settles (so a flight leg cut by the view still ends in an edge cue) and slid
 * along with the camera while it moves, without a React render. Zoomed in
 * past DETAIL_MIN_ZOOM (with `tripId`), the area in view is fetched in detail
 * and drawn instead of the coarse whole-trip route. Without a token or WebGL,
 * or when the map fails, it is the plain grid sketch.
 */
export function TripRouteSketch({
  days,
  labels,
  references = [],
  highlight = null,
  focus = null,
  activeDay = null,
  tripId = null,
  minHeight = 360,
  maxHeight = 680,
  ariaLabel,
}: {
  days: RouteDay[];
  labels: SketchLabel[];
  references?: readonly SketchReference[];
  highlight?: SketchHighlight | null;
  /** Points to fit instead of the whole route (the destination of a long-haul trip). */
  focus?: readonly Point[] | null;
  /** A day to bring forward (the itinerary day in view); the others fade back. */
  activeDay?: string | null;
  /** The trip, for the live map's zoomed-in route detail (none without it). */
  tripId?: string | null;
  minHeight?: number;
  maxHeight?: number;
  ariaLabel: string;
}) {
  const { ref, width } = useWidth<HTMLDivElement>(506);
  const all = useMemo<Point[]>(() => [...days.flatMap((d) => d.points), ...labels], [days, labels]);
  const focused = (focus?.length ?? 0) >= 2;
  const fit = useMemo<Point[]>(() => (focused ? [...(focus ?? [])] : all), [focused, focus, all]);
  const height = sketchHeight(fit, width, minHeight, Math.max(minHeight, maxHeight));
  const frame = useMemo(
    () => fitMercator(fit.length > 0 ? fit : [{ lat: 0, lon: 0 }], width, height, 40),
    [fit, width, height]
  );
  const basemap = useLiveBasemap();
  const live = basemap.view;
  // The map draws the route and markers itself once it has loaded.
  const gl = basemap.state === "loaded";
  const detail = useRouteDetail(gl ? tripId : null, live);
  const routeDays = useMemo(
    () => (detail ? mergeRouteDetail(days, detail, kstDay) : days),
    [days, detail]
  );
  // With a basemap on (or coming) the map names the places; the faint
  // reference cities are only the fallback's geography.
  const showRefs = basemap.state === "off" || basemap.state === "error";
  const showGrid = !gl;
  const layout = useMemo(
    () =>
      layoutRouteSketch({
        days: routeDays,
        labels,
        references,
        highlight,
        fit,
        focused,
        project: live?.project ?? frame.project,
        width,
        height,
        showRefs,
        // The attribution's corner is kept clear while the map is coming too, so
        // the labels don't shift when it lands.
        reserveCredit: basemap.state === "pending" || basemap.state === "loaded",
        reserveMapChrome: basemap.state === "pending" || basemap.state === "loaded",
        clip: focused || (live?.moved ?? false),
        live: live ? { visible: live.visible, center: live.center } : null,
        drawPaths: !gl,
      }),
    [
      routeDays,
      labels,
      references,
      highlight,
      fit,
      focused,
      live,
      frame,
      width,
      height,
      showRefs,
      basemap.state,
      gl,
    ]
  );
  const { paths, markers, markerText, drawn, hl, callout, cues, refs } = layout;

  const lines = useMemo(() => routeLines(routeDays), [routeDays]);
  const markerGeo = useMemo(() => markerPoints(labels), [labels]);
  const skipped = useMemo(() => skippedFlights(layout.skips), [layout.skips]);
  const drawnKeys = useMemo(() => [...drawn], [drawn]);
  const liveRoute = useMemo<LiveRoute>(
    () => ({ lines, markers: markerGeo, activeDay, skipped, drawn: drawnKeys }),
    [lines, markerGeo, activeDay, skipped, drawnKeys]
  );

  // While the camera moves, each name (and the callout) slides with the point
  // it belongs to: a handful of projections per map frame, set straight on
  // the SVG. The full layout waits for the move to settle.
  const svgRef = useRef<SVGSVGElement>(null);
  const anchors: Anchor[] = gl
    ? [
        ...markerText.map(({ label, x, y }) => ({ lat: label.lat, lon: label.lon, x, y })),
        ...(hl && highlight ? [{ lat: highlight.lat, lon: highlight.lon, x: hl.x, y: hl.y }] : []),
      ]
    : [];
  const anchorsRef = useRef(anchors);
  anchorsRef.current = anchors;
  const projectorRef = useRef<LiveProjector | null>(null);
  const onFrame = useCallback((projector: LiveProjector | null) => {
    projectorRef.current = projector;
    if (projector && svgRef.current) slideAnchors(svgRef.current, anchorsRef.current, projector);
  }, []);
  // A new layout starts from where its anchors are now (the camera may have
  // moved on since the view it was laid out for).
  useLayoutEffect(() => {
    if (projectorRef.current && svgRef.current)
      slideAnchors(svgRef.current, anchorsRef.current, projectorRef.current);
  });

  if (all.length < 2) {
    return (
      <div className="grid h-60 place-items-center rounded-[14px] bg-sunken text-[13px] text-ink-3 shadow-[inset_0_0_0_1px_var(--line)]">
        표시할 경로가 없어요
      </div>
    );
  }

  const calloutIndex = markerText.length;
  return (
    <div
      ref={ref}
      data-basemap={basemap.state}
      className="relative w-full min-w-0 overflow-hidden rounded-[14px] bg-sunken"
    >
      {basemap.mount ? (
        <LiveMapBoundary onError={() => basemap.setMapState("error")}>
          <TripLiveMap
            frame={frame}
            opacity={BASEMAP_OPACITY}
            route={liveRoute}
            onState={basemap.setMapState}
            onView={basemap.setView}
            onFrame={onFrame}
          />
        </LiveMapBoundary>
      ) : null}
      {/* Gestures pass through the drawing to the map under it. */}
      <svg
        ref={svgRef}
        width={width}
        height={height}
        style={{ width: "100%", height: "auto" }}
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label={ariaLabel}
        data-route-layer={gl ? "map" : "svg"}
        className="pointer-events-none relative block rounded-[14px] shadow-[inset_0_0_0_1px_var(--line)]"
      >
        {showGrid
          ? [0.25, 0.5, 0.75].map((f) => (
              <g key={f}>
                <line x1={0} x2={width} y1={height * f} y2={height * f} stroke="var(--line)" />
                <line x1={width * f} x2={width * f} y1={0} y2={height} stroke="var(--line)" />
              </g>
            ))
          : null}
        {gl
          ? null
          : days.map((day) => {
              const s = STROKE[day.role];
              const dim = activeDay !== null && day.day !== activeDay;
              return (
                <path
                  key={day.day}
                  data-day={day.day}
                  d={paths.get(day.day)}
                  fill="none"
                  stroke={s.color}
                  strokeWidth={s.width}
                  strokeDasharray={s.dash}
                  strokeLinejoin="round"
                  strokeLinecap="round"
                  opacity={dim ? 0.22 : 1}
                  className="transition-opacity duration-300 ease-out motion-reduce:transition-none"
                />
              );
            })}
        {cues.map(({ day, role, cue, text }) => {
          const s = STROKE[role];
          const dim = activeDay !== null && day !== activeDay;
          return (
            <g
              key={`cue-${day}`}
              data-cue={role}
              opacity={dim ? 0.35 : 1}
              className="transition-opacity duration-300 ease-out motion-reduce:transition-none"
            >
              <path
                d="M5 0 L-4 -4.5 L-4 4.5 Z"
                transform={`translate(${cue.x.toFixed(1)} ${cue.y.toFixed(1)}) rotate(${cue.angle.toFixed(1)})`}
                fill={s.color}
                stroke="var(--sunken)"
                strokeWidth={1.5}
                strokeLinejoin="round"
                style={{ paintOrder: "stroke" }}
              />
              {text ? (
                <text
                  x={text.x}
                  y={text.y}
                  className="fill-ink-2 text-[11px]"
                  style={{ paintOrder: "stroke", stroke: "var(--sunken)", strokeWidth: 3 }}
                >
                  {text.value}
                </text>
              ) : null}
            </g>
          );
        })}
        {refs.map(({ r, x, y, spot }) => (
          <g key={`ref-${r.name}`} data-ref={r.name}>
            {spot.leader ? (
              <line
                x1={x}
                y1={y}
                x2={spot.leader.x}
                y2={spot.leader.y}
                stroke="var(--ink3)"
                strokeWidth={0.75}
                opacity={0.6}
              />
            ) : null}
            <circle cx={x} cy={y} r={1.8} className="fill-ink-3" />
            <text
              x={spot.tx}
              y={spot.ty}
              textAnchor={spot.anchor}
              className="fill-ink-3 text-[11px] tracking-[0.04em]"
              style={{ paintOrder: "stroke", stroke: "var(--sunken)", strokeWidth: 3 }}
            >
              {r.name}
            </text>
          </g>
        ))}
        {gl
          ? null
          : markers
              .filter(({ label }) => drawn.has(label.key))
              .map(({ label, x, y }) =>
                label.kind === "station" ? (
                  <rect
                    key={label.key}
                    x={x - 3.5}
                    y={y - 3.5}
                    width={7}
                    height={7}
                    rx={1.5}
                    fill="var(--surface)"
                    stroke="var(--ink2)"
                    strokeWidth={1.5}
                  />
                ) : (
                  <circle
                    key={label.key}
                    cx={x}
                    cy={y}
                    r={4.5}
                    fill="var(--surface)"
                    stroke="var(--ink)"
                    strokeWidth={1.8}
                  />
                )
              )}
        {hl && callout ? (
          <g data-anchor={gl ? calloutIndex : undefined}>
            <line
              x1={hl.x}
              y1={hl.y}
              x2={callout.lineX}
              y2={callout.lineY}
              stroke="var(--ink2)"
              strokeWidth={1}
            />
            <circle cx={hl.x} cy={hl.y} r={5} fill="var(--health)" />
            <text
              x={callout.textX}
              y={callout.titleY}
              className="fill-ink text-xs font-semibold"
              style={{ paintOrder: "stroke", stroke: "var(--sunken)", strokeWidth: 3 }}
            >
              {callout.title}
            </text>
            <text
              x={callout.textX}
              y={callout.subY}
              className="num fill-ink-2 text-[11px]"
              style={{ paintOrder: "stroke", stroke: "var(--sunken)", strokeWidth: 3 }}
            >
              {callout.sub}
            </text>
          </g>
        ) : null}
        {/* Label text last, so a marker or callout never covers a name. */}
        {markerText.map(({ label, tx, ty, anchor }, i) => (
          <g key={`t-${label.key}`} data-anchor={gl ? i : undefined}>
            <text
              x={tx}
              y={ty}
              textAnchor={anchor}
              className={cn(
                "text-xs font-medium",
                label.kind === "station" ? "fill-ink-2" : "fill-ink"
              )}
              style={{ paintOrder: "stroke", stroke: "var(--sunken)", strokeWidth: 3 }}
            >
              {label.text}
            </text>
          </g>
        ))}
        {gl ? <BasemapCredit width={width} height={height} /> : null}
      </svg>
    </div>
  );
}

/** A point the overlay pins something to, and where the last layout put it. */
interface Anchor {
  lat: number;
  lon: number;
  x: number;
  y: number;
}

/**
 * Slide each pinned group (`data-anchor` = its index in `anchors`) by how far
 * its point has moved on screen since the layout, hiding it while the point is
 * on the far side of the globe.
 */
function slideAnchors(svg: SVGSVGElement, anchors: readonly Anchor[], projector: LiveProjector) {
  for (const el of svg.querySelectorAll<SVGGElement>("g[data-anchor]")) {
    const a = anchors[Number(el.dataset.anchor)];
    if (!a) continue;
    if (!projector.visible(a)) {
      el.setAttribute("visibility", "hidden");
      continue;
    }
    el.removeAttribute("visibility");
    const p = projector.project(a);
    const dx = p.x - a.x;
    const dy = p.y - a.y;
    if (Math.abs(dx) < 0.05 && Math.abs(dy) < 0.05) el.removeAttribute("transform");
    else el.setAttribute("transform", `translate(${dx.toFixed(2)} ${dy.toFixed(2)})`);
  }
}

/** Small single-color sketch of one walk (hero day): path + stop circles. */
export function WalkSketch({
  points,
  stops,
  ariaLabel,
  width = 200,
  height = 232,
}: {
  points: Point[];
  stops: Point[];
  ariaLabel: string;
  width?: number;
  height?: number;
}) {
  const all = [...points, ...stops];
  const frame = fitMercator(all.length > 0 ? all : [{ lat: 0, lon: 0 }], width, height, 18);
  const basemap = useBasemap(frame);
  if (all.length < 2) return null;
  const project = frame.project;
  return (
    <div
      data-basemap={basemap.state}
      className="relative shrink-0 overflow-hidden rounded-xl bg-sunken"
      style={{ width, height }}
    >
      <BasemapImage basemap={basemap} />
      <svg
        width={width}
        height={height}
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label={ariaLabel}
        className="relative block rounded-xl shadow-[inset_0_0_0_1px_var(--line)]"
      >
        {points.length >= 2 ? (
          <path
            d={pathOf(points, project)}
            fill="none"
            stroke="var(--health)"
            strokeWidth={2}
            strokeLinejoin="round"
            strokeLinecap="round"
            opacity={0.9}
          />
        ) : null}
        {stops.map((stop, i) => {
          const { x, y } = project(stop);
          return (
            <circle
              // biome-ignore lint/suspicious/noArrayIndexKey: stops are positional
              key={i}
              cx={x}
              cy={y}
              r={3}
              fill="var(--surface)"
              stroke="var(--health)"
              strokeWidth={1.5}
            />
          );
        })}
        {basemap.state === "loaded" ? <BasemapCredit width={width} height={height} /> : null}
      </svg>
    </div>
  );
}
