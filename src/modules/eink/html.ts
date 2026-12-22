/** Pure HTML for the e-ink screen: landscape only, calendar + today's to-dos, grayscale. */

import { shiftDateKey } from "@/lib/date-key";
import type { Block, DashboardData } from "./data";
import type { CalendarEvent } from "./ical";
import type { DueIssue } from "./linear";

export type Layout = "month" | "week";

/** reTerminal E1003 is 1404×1872 portrait; this screen is always used rotated. */
export const EINK_VIEWPORT = { width: 1872, height: 1404 } as const;

const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const WEEKDAYS = ["일", "월", "화", "수", "목", "금", "토"];

function kstParts(d: Date) {
  const w = new Date(d.getTime() + 9 * 3_600_000);
  return { day: w.toISOString().slice(0, 10), hm: w.toISOString().slice(11, 16) };
}

const dowOf = (day: string) => new Date(`${day}T00:00:00Z`).getUTCDay();

function dayLabel(day: string): string {
  const [, m, d] = day.split("-").map(Number);
  return `${m}월 ${d}일 (${WEEKDAYS[dowOf(day)]})`;
}

/** Sunday on or before the given day. */
export function weekStart(day: string): string {
  return shiftDateKey(day, -dowOf(day));
}

/** First cell of the 6-week month grid for the month containing `today`. */
export function monthGridStart(today: string): string {
  return weekStart(`${today.slice(0, 8)}01`);
}

/** Calendar range the dashboard needs: the whole 6-week month grid. */
export function calendarRange(today: string): { from: string; toExclusive: string } {
  const from = monthGridStart(today);
  return { from, toExclusive: shiftDateKey(from, 42) };
}

function eventsOn(data: DashboardData, day: string): CalendarEvent[] {
  if (data.calendar.state !== "ok") return [];
  return data.calendar.value
    .filter((e) => {
      const first = kstParts(e.start).day;
      const last = e.end > e.start ? kstParts(new Date(e.end.getTime() - 1)).day : first;
      return day >= first && day <= last;
    })
    .sort((a, b) => Number(b.allDay) - Number(a.allDay) || a.start.getTime() - b.start.getTime());
}

function note(b: Block<unknown>): string | null {
  if (b.state === "unconfigured") return "연결 안 됨";
  if (b.state === "error") return "불러오지 못함";
  return null;
}

const evTime = (e: CalendarEvent) => (e.allDay ? "종일" : kstParts(e.start).hm);

function monthCell(data: DashboardData, day: string, month: string): string {
  const evs = eventsOn(data, day);
  const MAX = 3;
  const shown = evs
    .slice(0, MAX)
    .map(
      (e) =>
        `<div class="ev${e.allDay ? " allday" : ""}">${
          e.allDay ? "" : `<b>${esc(kstParts(e.start).hm)}</b> `
        }${esc(e.title)}</div>`
    )
    .join("");
  const more = evs.length > MAX ? `<div class="more">+${evs.length - MAX}</div>` : "";
  const cls = [
    "cell",
    day.slice(0, 7) !== month ? "out" : "",
    day === data.today ? "today" : "",
    dowOf(day) === 0 ? "sun" : "",
  ]
    .filter(Boolean)
    .join(" ");
  return `<div class="${cls}"><div class="dn">${Number(day.slice(8))}</div>${shown}${more}</div>`;
}

function monthCalendar(data: DashboardData): string {
  const msg = note(data.calendar);
  const start = monthGridStart(data.today);
  const month = data.today.slice(0, 7);
  const head = WEEKDAYS.map((w) => `<div class="wd">${w}</div>`).join("");
  const cells = Array.from({ length: 42 }, (_, i) =>
    monthCell(data, shiftDateKey(start, i), month)
  ).join("");
  return `<div class="mgrid">${head}${cells}</div>${
    msg ? `<p class="empty">일정: ${esc(msg)}</p>` : ""
  }`;
}

function weekCalendar(data: DashboardData): string {
  const msg = note(data.calendar);
  const start = weekStart(data.today);
  const cols = Array.from({ length: 7 }, (_, i) => {
    const day = shiftDateKey(start, i);
    const evs = eventsOn(data, day);
    const rows = evs.length
      ? evs
          .slice(0, 8)
          .map(
            (e) =>
              `<div class="wev${e.allDay ? " allday" : ""}"><span>${esc(evTime(e))}</span>${esc(
                e.title
              )}</div>`
          )
          .join("") + (evs.length > 8 ? `<div class="more">+${evs.length - 8}</div>` : "")
      : "";
    const cls = ["wcol", day === data.today ? "today" : "", dowOf(day) === 0 ? "sun" : ""]
      .filter(Boolean)
      .join(" ");
    return `<div class="${cls}"><div class="wh">${WEEKDAYS[dowOf(day)]} <b>${Number(
      day.slice(8)
    )}</b></div>${rows}</div>`;
  }).join("");
  return `<div class="wgrid">${cols}</div>${msg ? `<p class="empty">일정: ${esc(msg)}</p>` : ""}`;
}

function issueRow(i: DueIssue, today: string): string {
  const label = i.overdue
    ? `지연 ${i.dueDate.slice(5).replace("-", "/")}`
    : i.dueDate === today
      ? "오늘"
      : i.dueDate.slice(5).replace("-", "/");
  const labels = i.labels ?? [];
  const chips =
    labels
      .slice(0, 2)
      .map((l) => `<span class="lb">${esc(l)}</span>`)
      .join("") + (labels.length > 2 ? `<span class="lb">+${labels.length - 2}</span>` : "");
  return `<li class="${i.overdue ? "late" : ""}"><span class="t">${esc(label)}</span><span class="n">${esc(
    i.title
  )}</span>${chips}</li>`;
}

function todoPanel(data: DashboardData, limit: number): string {
  const msg = note(data.issues);
  if (msg || data.issues.state !== "ok") return `<p class="empty">${esc(msg ?? "")}</p>`;
  const list = data.issues.value;
  if (!list.length) return `<p class="empty">기한이 임박한 할 일 없음</p>`;
  const urgent = list.filter((i) => i.dueDate <= data.today);
  const later = list.filter((i) => i.dueDate > data.today);
  const block = (title: string, items: DueIssue[]) =>
    items.length
      ? `<h3>${title}</h3><ul>${items.map((i) => issueRow(i, data.today)).join("")}</ul>`
      : "";
  const urgentShown = urgent.slice(0, limit);
  const laterShown = later.slice(0, Math.max(0, limit - urgentShown.length));
  const hidden = list.length - urgentShown.length - laterShown.length;
  return (
    block("오늘·지연", urgentShown) +
    block("이번 주", laterShown) +
    (hidden > 0 ? `<p class="more">외 ${hidden}개</p>` : "")
  );
}

function todayEvents(data: DashboardData): string {
  const evs = eventsOn(data, data.today);
  if (!evs.length) return `<p class="empty">오늘 일정 없음</p>`;
  return `<ul>${evs
    .slice(0, 6)
    .map(
      (e) =>
        `<li><span class="t">${esc(evTime(e))}</span><span class="n">${esc(e.title)}</span></li>`
    )
    .join("")}</ul>`;
}

const CSS = `
*{box-sizing:border-box;margin:0;padding:0}
html,body{width:${EINK_VIEWPORT.width}px;height:${EINK_VIEWPORT.height}px;background:#fff;color:#000;overflow:hidden;
font-family:"Noto Sans CJK KR","Noto Sans KR","Pretendard","Apple SD Gothic Neo",sans-serif}
body{padding:36px 48px;display:flex;flex-direction:column;gap:20px}
header{display:flex;justify-content:space-between;align-items:baseline;border-bottom:6px solid #000;padding-bottom:12px}
header .d{font-size:60px;font-weight:800}header .c{font-size:34px;color:#444;font-variant-numeric:tabular-nums}
.body{flex:1;min-height:0;display:flex;gap:36px}
.cal{display:flex;flex-direction:column;min-height:0}
section h2{font-size:34px;font-weight:800;border-bottom:3px solid #000;padding-bottom:6px;margin-bottom:8px}
h3{font-size:28px;font-weight:700;margin:12px 0 4px;color:#333}
ul{list-style:none}
li{display:flex;gap:16px;font-size:32px;line-height:1.3;padding:7px 0;border-bottom:1px solid #aaa}
li .t{min-width:112px;font-weight:700;font-variant-numeric:tabular-nums}
li .n{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
li.late .t{background:#000;color:#fff;padding:0 8px;min-width:0}
.lb{flex:none;font-size:20px;font-weight:700;border:2px solid #000;border-radius:4px;padding:0 8px;line-height:1.4;align-self:center;white-space:nowrap}
.empty{font-size:30px;color:#555;padding:6px 0}
.more{font-size:22px;color:#444;font-weight:700}
.mgrid{flex:1;min-height:0;display:grid;grid-template-columns:repeat(7,1fr);grid-template-rows:36px repeat(6,1fr);border:3px solid #000}
.wd{font-size:24px;font-weight:800;text-align:center;background:#000;color:#fff;line-height:36px}
.cell{border-right:1px solid #888;border-bottom:1px solid #888;padding:4px 6px;overflow:hidden;min-width:0}
.cell:nth-child(7n+1){border-right:0}
.cell.out{background:#eee;color:#777}
.cell.today{background:#ddd;outline:4px solid #000;outline-offset:-4px}
.dn{font-size:26px;font-weight:800}.cell.sun .dn{text-decoration:underline}
.ev{font-size:21px;line-height:1.25;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ev b{font-weight:800}.ev.allday{background:#000;color:#fff;padding:0 4px;margin:1px 0}
.cell.out .ev.allday{background:#777}
.wgrid{flex:1;min-height:0;display:grid;grid-template-columns:repeat(7,1fr);border:3px solid #000}
.wcol{border-right:1px solid #888;padding:8px 10px;overflow:hidden;min-width:0}
.wcol:last-child{border-right:0}.wcol.today{background:#ddd;outline:4px solid #000;outline-offset:-4px}
.wh{font-size:28px;font-weight:800;border-bottom:2px solid #000;padding-bottom:6px;margin-bottom:8px}
.wh b{font-size:44px}
.wev{font-size:24px;line-height:1.25;padding:6px 0;border-bottom:1px solid #aaa;overflow:hidden}
.wev span{display:block;font-weight:800;font-variant-numeric:tabular-nums}
.wev.allday span{display:inline-block;background:#000;color:#fff;padding:0 6px;margin-bottom:2px}
`;

export function renderDashboardHtml(data: DashboardData, layout: Layout = "week"): string {
  const body =
    layout === "month"
      ? `<div class="body"><div class="cal" style="flex:1.75">${monthCalendar(data)}</div>
<div class="side" style="flex:1;min-width:0"><section><h2>오늘 일정</h2>${todayEvents(data)}</section>
<section style="margin-top:18px"><h2>오늘의 할 일</h2>${todoPanel(data, 9)}</section></div></div>`
      : `<div class="body" style="flex-direction:column;gap:20px"><div class="cal" style="flex:1.5">${weekCalendar(data)}</div>
<section style="flex:1;min-height:0;overflow:hidden"><h2>오늘의 할 일</h2><div style="columns:2;column-gap:48px">${todoPanel(data, 8)}</div></section></div>`;
  const ws = weekStart(data.today);
  const we = shiftDateKey(ws, 6);
  const [wm, wd] = [Number(ws.slice(5, 7)), Number(ws.slice(8))];
  const [em, ed] = [Number(we.slice(5, 7)), Number(we.slice(8))];
  const title =
    layout === "month"
      ? `${data.today.slice(0, 4)}년 ${Number(data.today.slice(5, 7))}월`
      : `${wm}월 ${wd}일 – ${em === wm ? "" : `${em}월 `}${ed}일`;
  return `<!doctype html><html lang="ko"><head><meta charset="utf-8"><style>${CSS}</style></head><body>
<header><div class="d">${esc(title)}</div><div class="c">${esc(dayLabel(data.today))}</div></header>${body}</body></html>`;
}
