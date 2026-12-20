/** Pure HTML for the e-ink screen: black on white, large type, no colour. */

import { shiftDateKey } from "@/lib/date-key";
import type { Block, DashboardData } from "./data";
import type { CalendarEvent } from "./ical";

export type Orientation = "landscape" | "portrait";

export const EINK_SIZE = { long: 1872, short: 1404 } as const;

export function einkViewport(o: Orientation): { width: number; height: number } {
  return o === "landscape"
    ? { width: EINK_SIZE.long, height: EINK_SIZE.short }
    : { width: EINK_SIZE.short, height: EINK_SIZE.long };
}

const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const WEEKDAYS = ["일", "월", "화", "수", "목", "금", "토"];

function kstParts(d: Date) {
  const w = new Date(d.getTime() + 9 * 3_600_000);
  return {
    day: w.toISOString().slice(0, 10),
    hm: w.toISOString().slice(11, 16),
    dow: w.getUTCDay(),
  };
}

function dayLabel(day: string): string {
  const [, m, d] = day.split("-").map(Number);
  const dow = new Date(`${day}T00:00:00Z`).getUTCDay();
  return `${m}월 ${d}일 (${WEEKDAYS[dow]})`;
}

function note(b: Block<unknown>): string | null {
  if (b.state === "unconfigured") return "연결 안 됨";
  if (b.state === "error") return "불러오지 못함";
  return null;
}

function eventTime(e: CalendarEvent): string {
  if (e.allDay) return "종일";
  return kstParts(e.start).hm;
}

function calendarSection(data: DashboardData): string {
  const msg = note(data.calendar);
  if (msg || data.calendar.state !== "ok") return `<p class="empty">${esc(msg ?? "")}</p>`;
  const tomorrow = shiftDateKey(data.today, 1);
  const group = (day: string, title: string) => {
    const items = (data.calendar as { value: CalendarEvent[] }).value.filter((e) => {
      const first = kstParts(e.start).day;
      const last = e.end > e.start ? kstParts(new Date(e.end.getTime() - 1)).day : first;
      return day >= first && day <= last;
    });
    const rows = items.length
      ? items
          .map(
            (e) =>
              `<li><span class="t">${esc(eventTime(e))}</span><span class="n">${esc(e.title)}</span></li>`
          )
          .join("")
      : `<li class="empty">일정 없음</li>`;
    return `<h3>${esc(title)}</h3><ul>${rows}</ul>`;
  };
  return group(data.today, "오늘") + group(tomorrow, "내일");
}

function issuesSection(data: DashboardData): string {
  const msg = note(data.issues);
  if (msg || data.issues.state !== "ok") return `<p class="empty">${esc(msg ?? "")}</p>`;
  const list = data.issues.value;
  if (!list.length) return `<p class="empty">기한이 임박한 이슈 없음</p>`;
  return `<ul>${list
    .slice(0, 10)
    .map(
      (i) =>
        `<li class="${i.overdue ? "late" : ""}"><span class="t">${
          i.overdue ? "지연 " : ""
        }${esc(i.dueDate.slice(5).replace("-", "/"))}</span><span class="n">${esc(i.title)}</span></li>`
    )
    .join("")}</ul>`;
}

function conditionSection(data: DashboardData): string {
  const msg = note(data.condition);
  if (msg || data.condition.state !== "ok") return `<p class="empty">${esc(msg ?? "")}</p>`;
  const c = data.condition.value;
  const sleep =
    c.sleepMinutes == null
      ? "-"
      : `${Math.floor(c.sleepMinutes / 60)}시간 ${c.sleepMinutes % 60}분`;
  const cell = (label: string, value: string) =>
    `<div class="cell"><div class="v">${esc(value)}</div><div class="l">${esc(label)}</div></div>`;
  return `<div class="grid">${cell("수면", sleep)}${cell(
    "걸음 수",
    c.steps == null ? "-" : Math.round(c.steps).toLocaleString("ko-KR")
  )}${cell("안정시 심박", c.restingHr == null ? "-" : `${c.restingHr} bpm`)}${cell(
    "체중",
    c.weightKg == null ? "-" : `${c.weightKg.toFixed(1)} kg`
  )}</div>`;
}

export function renderDashboardHtml(data: DashboardData, orientation: Orientation): string {
  const { width, height } = einkViewport(orientation);
  const { hm } = kstParts(data.now);
  const cols = orientation === "landscape" ? "1.15fr 1fr" : "1fr";
  return `<!doctype html><html lang="ko"><head><meta charset="utf-8"><style>
*{box-sizing:border-box;margin:0;padding:0}
html,body{width:${width}px;height:${height}px;background:#fff;color:#000;overflow:hidden;
font-family:"Noto Sans CJK KR","Noto Sans KR","Pretendard","Apple SD Gothic Neo",sans-serif}
body{padding:56px 72px;display:flex;flex-direction:column;gap:32px}
header{display:flex;justify-content:space-between;align-items:baseline;border-bottom:6px solid #000;padding-bottom:20px}
header .d{font-size:72px;font-weight:800}header .c{font-size:96px;font-weight:800;font-variant-numeric:tabular-nums}
main{flex:1;display:grid;grid-template-columns:${cols};gap:56px;min-height:0}
.col{display:flex;flex-direction:column;gap:32px;min-height:0}
section h2{font-size:40px;font-weight:800;border-bottom:3px solid #000;padding-bottom:8px;margin-bottom:14px}
h3{font-size:32px;font-weight:700;margin:14px 0 6px;color:#333}
ul{list-style:none}li{display:flex;gap:20px;font-size:38px;line-height:1.35;padding:6px 0;border-bottom:1px solid #999}
li .t{min-width:150px;font-weight:700;font-variant-numeric:tabular-nums}li .n{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
li.late .t{background:#000;color:#fff;padding:0 10px;min-width:0}
.empty{font-size:34px;color:#555;padding:6px 0}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:20px}
.cell{border:3px solid #000;padding:18px 22px}.cell .v{font-size:56px;font-weight:800}.cell .l{font-size:30px;color:#333}
footer{font-size:26px;color:#555;text-align:right}
</style></head><body>
<header><div class="d">${esc(dayLabel(data.today))}</div><div class="c">${esc(hm)}</div></header>
<main>
<div class="col"><section><h2>일정</h2>${calendarSection(data)}</section></div>
<div class="col"><section><h2>기한·지연 이슈</h2>${issuesSection(data)}</section>
<section><h2>컨디션</h2>${conditionSection(data)}</section></div>
</main><footer>${esc(dayLabel(data.today))} ${esc(hm)} 기준</footer></body></html>`;
}
