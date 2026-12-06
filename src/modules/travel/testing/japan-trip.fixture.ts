/**
 * A synthetic overseas trip shaped like the real one that rendered badly
 * (Japan, 2026-11-27..30): home → Incheon → a flight with two mid-air fixes →
 * Narita → rail into Tokyo, a Yokohama day, a Shibuya day, then Tokyo →
 * Narita → a flight whose straight line passes over Tokyo → Incheon → home.
 * Days are full of 3–9 minute stops, as the visit detector reports them.
 * Shared by the unit tests and the browser regression spec; imports types only.
 */
import type { TravelRoute, TravelRoutePoint, TravelTripDetail, TravelTripVisit } from "../hooks";

const iso = (day: string, hm: string) => new Date(`${day}T${hm}:00+09:00`).toISOString();

function addMinutes(day: string, hm: string, minutes: number): string {
  return new Date(Date.parse(iso(day, hm)) + minutes * 60_000).toISOString();
}

let seq = 0;
function visit(
  day: string,
  hm: string,
  minutes: number,
  name: string,
  lat: number,
  lon: number,
  extra: Partial<TravelTripVisit> = {}
): TravelTripVisit {
  seq += 1;
  return {
    id: `jp-${seq}`,
    centerLat: lat,
    centerLon: lon,
    startTime: iso(day, hm),
    endTime: addMinutes(day, hm, minutes),
    durationSeconds: minutes * 60,
    placeName: name,
    address: null,
    category: null,
    city: extra.city ?? "Tokyo",
    countryName: "日本",
    savedPlaceName: null,
    savedPlaceCategory: null,
    ...extra,
  };
}

function point(day: string, hm: string, lat: number, lon: number): TravelRoutePoint {
  return { lat, lon, accuracy: 10, timestamp: iso(day, hm) };
}

/** Points every `step` minutes along a straight line (ground travel). */
function line(
  day: string,
  from: string,
  minutes: number,
  a: [number, number],
  b: [number, number],
  steps: number
): TravelRoutePoint[] {
  return Array.from({ length: steps + 1 }, (_, i) => {
    const t = i / steps;
    return {
      lat: a[0] + (b[0] - a[0]) * t,
      lon: a[1] + (b[1] - a[1]) * t,
      accuracy: 10,
      timestamp: new Date(Date.parse(iso(day, from)) + t * minutes * 60_000).toISOString(),
    };
  });
}

const HOME: [number, number] = [37.5085, 127.0312];
const ICN: [number, number] = [37.4602, 126.4407];
const NRT: [number, number] = [35.7649, 140.3858];
const SHINJUKU: [number, number] = [35.6896, 139.7006];
const YOKOHAMA: [number, number] = [35.4537, 139.6323];
const SHIBUYA: [number, number] = [35.658, 139.7016];

/** Short stops strolling away from a centre, `gap` minutes apart. */
function stroll(
  day: string,
  start: string,
  center: [number, number],
  names: string[],
  minutes: number[],
  city = "Tokyo"
): TravelTripVisit[] {
  let clock = Date.parse(iso(day, start));
  return names.map((name, i) => {
    const d = new Date(clock);
    const hm = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Asia/Seoul",
      hour: "2-digit",
      minute: "2-digit",
    }).format(d);
    const m = minutes[i % minutes.length];
    clock += (m + 6) * 60_000;
    return visit(
      day,
      hm,
      m,
      name,
      center[0] + Math.sin(i) * 0.004,
      center[1] + Math.cos(i) * 0.005,
      { city }
    );
  });
}

export function japanTrip(): { detail: TravelTripDetail; route: TravelRoute } {
  seq = 0;
  const visits: TravelTripVisit[] = [
    visit("2026-11-27", "06:30", 40, "집", HOME[0], HOME[1], {
      savedPlaceName: "집",
      savedPlaceCategory: "home",
      city: "서울특별시",
      countryName: "대한민국",
    }),
    visit("2026-11-27", "08:10", 95, "인천국제공항 제2여객터미널", ICN[0], ICN[1], {
      city: "인천광역시",
      countryName: "대한민국",
    }),
    visit("2026-11-27", "13:00", 30, "Narita Airport Terminal 2", NRT[0], NRT[1], {
      city: "Chiba",
    }),
    ...stroll(
      "2026-11-27",
      "15:00",
      SHINJUKU,
      [
        "Shinjuku Station South Exit",
        "Lumine 2",
        "NewDays Shinjuku",
        "Uniqlo Shinjuku",
        "Kinokuniya",
        "Omoide Yokocho",
        "FamilyMart Nishi-Shinjuku",
        "Tokyo Metropolitan Government Building",
        "Shinjuku Gyoen Gate",
        "Isetan",
      ],
      [4, 6, 3, 25, 5, 40, 3, 30, 7, 5]
    ),
    visit("2026-11-27", "21:30", 600, "Hotel Shinjuku", 35.6938, 139.7034, {
      category: "숙박",
    }),
    ...stroll(
      "2026-11-28",
      "09:30",
      YOKOHAMA,
      [
        "Yokohama Station",
        "Bank of Yokohama ATM",
        "Minato Mirai",
        "Cup Noodles Museum",
        "Red Brick Warehouse",
        "Osanbashi Pier",
        "Yamashita Park",
        "Chinatown Gate",
        "Motomachi",
        "Shin-Yokohama Ramen Museum",
        "Kohoku Ward",
        "Yokohama Customs",
      ],
      [5, 3, 45, 70, 4, 6, 8, 3, 50, 4, 7, 5],
      "Yokohama"
    ),
    visit("2026-11-28", "22:00", 540, "Hotel Shinjuku", 35.6938, 139.7034, {
      category: "숙박",
    }),
    ...stroll(
      "2026-11-29",
      "10:00",
      SHIBUYA,
      [
        "Shibuya Scramble",
        "Shibuya Hikawa Shrine",
        "Tower Records",
        "Miyashita Park",
        "Cat Street",
        "Omotesando Hills",
        "Meiji Jingu",
        "Yoyogi Park",
      ],
      [4, 30, 5, 6, 3, 60, 8, 40]
    ),
    visit("2026-11-29", "21:00", 720, "Hotel Shinjuku", 35.6938, 139.7034, {
      category: "숙박",
    }),
    visit("2026-11-30", "11:20", 70, "ANA Lounge Narita", NRT[0], NRT[1], { city: "Chiba" }),
    visit("2026-11-30", "17:30", 25, "인천국제공항 제2여객터미널", ICN[0], ICN[1], {
      city: "인천광역시",
      countryName: "대한민국",
    }),
    visit("2026-11-30", "19:10", 600, "집", HOME[0], HOME[1], {
      savedPlaceName: "집",
      savedPlaceCategory: "home",
      city: "서울특별시",
      countryName: "대한민국",
    }),
  ];

  const around = (day: string, from: string, c: [number, number], km: number, n: number) =>
    Array.from({ length: n }, (_, i) => {
      const a = (i / n) * Math.PI * 2;
      const r = km / 111.32;
      return {
        lat: c[0] + Math.sin(a) * r,
        lon: c[1] + Math.cos(a) * r * 1.2,
        accuracy: 10,
        timestamp: new Date(Date.parse(iso(day, from)) + i * 6 * 60_000).toISOString(),
      };
    });

  const points: TravelRoutePoint[] = [
    // Way out: home → Incheon by road, the flight (two fixes north of the
    // frame), Narita, rail into Shinjuku, an evening around it.
    ...line("2026-11-27", "07:10", 50, HOME, ICN, 10),
    point("2026-11-27", "11:00", 36.3763, 135.3071),
    point("2026-11-27", "11:40", 36.4004, 140.6392),
    point("2026-11-27", "12:50", NRT[0], NRT[1]),
    ...line("2026-11-27", "13:40", 70, NRT, SHINJUKU, 14),
    ...around("2026-11-27", "15:00", SHINJUKU, 1.6, 12),
    // Yokohama and back.
    ...line("2026-11-28", "08:40", 40, SHINJUKU, YOKOHAMA, 10),
    ...around("2026-11-28", "09:30", YOKOHAMA, 2.5, 16),
    ...line("2026-11-28", "20:30", 40, YOKOHAMA, SHINJUKU, 10),
    // Shibuya day.
    ...around("2026-11-29", "10:00", SHIBUYA, 1.4, 14),
    // Way back: Shinjuku → Narita by rail, a flight whose straight line from
    // Narita to the next fix (over Shizuoka) cuts across the Tokyo frame, Incheon,
    // home.
    ...line("2026-11-30", "09:30", 80, SHINJUKU, NRT, 14),
    point("2026-11-30", "13:40", 35.3, 138.7),
    point("2026-11-30", "15:20", 37.6339, 126.616),
    ...line("2026-11-30", "18:00", 60, ICN, HOME, 10),
  ];

  const detail: TravelTripDetail = {
    trip: {
      id: "trip-japan",
      userId: "browser",
      name: "일본 여행",
      startDate: "2026-11-27",
      endDate: "2026-11-30",
      totalDistanceMeters: 3_786_000,
      visitedCities: ["Chiba", "Tokyo", "Kanagawa"],
      visitedCountries: ["日本"],
      isOverseas: true,
      autoDetected: true,
      notes: null,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    },
    visits,
    spending: {
      total: 30800,
      dailyAverage: 7700,
      categories: [{ category: "food", total: 30800, count: 1 }],
      transactions: [
        {
          id: "tx-1",
          amount: 30800,
          merchant: "쿠팡이츠",
          accountName: "내 토스뱅크 통장",
          category: "food",
          transactedAt: iso("2026-11-30", "19:57"),
        },
      ],
    },
    transport: { totalDistanceMeters: 0, modes: [] },
    routine: { codingSeconds: 0, commitCount: 0, comparison: null },
    health: [],
    spendingSince: "2026-03-03",
  };
  return {
    detail,
    route: { points, count: points.length, rawSampledCount: points.length, maxPoints: 1000 },
  };
}
