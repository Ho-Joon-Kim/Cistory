/**
 * Reference cities drawn faintly on the trip route sketch for geographic
 * context (the sketch has no map tiles). City-centre coordinates; only the ones
 * that fall inside a trip's projected box are shown, and only where they clear
 * every label and route line.
 *
 * Labels, not a coastline: a Natural Earth outline simplified enough to ship
 * (even 1:110m is ~800 KB of GeoJSON for Asia alone) reads as a crude blob at
 * city scale, while a handful of names tells you where you are at any zoom.
 */
export interface ReferenceCity {
  name: string;
  lat: number;
  lon: number;
  /**
   * A district inside a big city (신주쿠, 난바): only drawn when the sketch
   * spans a city rather than a region, so it never crowds a country-wide frame.
   */
  district?: true;
}

/** The sketch shows districts only when its frame is narrower than this (km, bbox diagonal). */
export const DISTRICT_MAX_FRAME_KM = 60;

export const REFERENCE_CITIES: readonly ReferenceCity[] = [
  { name: "서울", lat: 37.5665, lon: 126.978 },
  { name: "인천", lat: 37.4563, lon: 126.7052 },
  { name: "수원", lat: 37.2636, lon: 127.0286 },
  { name: "성남", lat: 37.42, lon: 127.1265 },
  { name: "고양", lat: 37.6584, lon: 126.832 },
  { name: "용인", lat: 37.2411, lon: 127.1776 },
  { name: "평택", lat: 36.9921, lon: 127.1129 },
  { name: "천안", lat: 36.8151, lon: 127.1139 },
  { name: "청주", lat: 36.6424, lon: 127.489 },
  { name: "충주", lat: 36.991, lon: 127.9259 },
  { name: "세종", lat: 36.48, lon: 127.289 },
  { name: "대전", lat: 36.3504, lon: 127.3845 },
  { name: "군산", lat: 35.9676, lon: 126.7368 },
  { name: "전주", lat: 35.8242, lon: 127.148 },
  { name: "광주", lat: 35.1595, lon: 126.8526 },
  { name: "목포", lat: 34.8118, lon: 126.3922 },
  { name: "순천", lat: 34.9507, lon: 127.4872 },
  { name: "여수", lat: 34.7604, lon: 127.6622 },
  { name: "대구", lat: 35.8714, lon: 128.6014 },
  { name: "구미", lat: 36.1195, lon: 128.3446 },
  { name: "안동", lat: 36.5684, lon: 128.7294 },
  { name: "포항", lat: 36.019, lon: 129.3435 },
  { name: "경주", lat: 35.8562, lon: 129.2247 },
  { name: "울산", lat: 35.5384, lon: 129.3114 },
  { name: "부산", lat: 35.1796, lon: 129.0756 },
  { name: "김해", lat: 35.2285, lon: 128.8894 },
  { name: "창원", lat: 35.228, lon: 128.6811 },
  { name: "진주", lat: 35.18, lon: 128.1076 },
  { name: "춘천", lat: 37.8813, lon: 127.7298 },
  { name: "원주", lat: 37.3422, lon: 127.9202 },
  { name: "강릉", lat: 37.7519, lon: 128.8761 },
  { name: "속초", lat: 38.207, lon: 128.5918 },
  { name: "제주", lat: 33.4996, lon: 126.5312 },
  { name: "서귀포", lat: 33.2541, lon: 126.56 },
  // Japan — Kantō
  { name: "도쿄", lat: 35.6812, lon: 139.7671 },
  { name: "요코하마", lat: 35.4437, lon: 139.638 },
  { name: "가와사키", lat: 35.5309, lon: 139.703 },
  { name: "사이타마", lat: 35.8617, lon: 139.6455 },
  { name: "지바", lat: 35.6074, lon: 140.1065 },
  { name: "나리타", lat: 35.7767, lon: 140.3183 },
  { name: "하치오지", lat: 35.6664, lon: 139.316 },
  { name: "가마쿠라", lat: 35.3192, lon: 139.5467 },
  { name: "하코네", lat: 35.2324, lon: 139.1069 },
  { name: "닛코", lat: 36.7199, lon: 139.6982 },
  { name: "고후", lat: 35.6623, lon: 138.5683 },
  { name: "가와구치코", lat: 35.5007, lon: 138.7601 },
  { name: "신주쿠", lat: 35.6896, lon: 139.7006, district: true },
  { name: "시부야", lat: 35.658, lon: 139.7016, district: true },
  { name: "긴자", lat: 35.6717, lon: 139.765, district: true },
  { name: "우에노", lat: 35.7141, lon: 139.7774, district: true },
  { name: "아사쿠사", lat: 35.7148, lon: 139.7967, district: true },
  { name: "이케부쿠로", lat: 35.7295, lon: 139.7109, district: true },
  { name: "오다이바", lat: 35.627, lon: 139.776, district: true },
  { name: "하네다", lat: 35.5494, lon: 139.7798, district: true },
  // Japan — elsewhere
  { name: "오사카", lat: 34.6937, lon: 135.5023 },
  { name: "교토", lat: 35.0116, lon: 135.7681 },
  { name: "고베", lat: 34.6901, lon: 135.1955 },
  { name: "나라", lat: 34.6851, lon: 135.8048 },
  { name: "간사이공항", lat: 34.4347, lon: 135.244 },
  { name: "우메다", lat: 34.7025, lon: 135.4959, district: true },
  { name: "난바", lat: 34.6659, lon: 135.5013, district: true },
  { name: "나고야", lat: 35.1815, lon: 136.9066 },
  { name: "시즈오카", lat: 34.9756, lon: 138.3828 },
  { name: "가나자와", lat: 36.5613, lon: 136.6562 },
  { name: "후쿠오카", lat: 33.5902, lon: 130.4017 },
  { name: "기타큐슈", lat: 33.8834, lon: 130.8752 },
  { name: "벳푸", lat: 33.2846, lon: 131.4912 },
  { name: "구마모토", lat: 32.8031, lon: 130.7079 },
  { name: "나가사키", lat: 32.7503, lon: 129.8779 },
  { name: "가고시마", lat: 31.5966, lon: 130.5571 },
  { name: "히로시마", lat: 34.3853, lon: 132.4553 },
  { name: "마쓰야마", lat: 33.8392, lon: 132.7657 },
  { name: "다카마쓰", lat: 34.3428, lon: 134.0466 },
  { name: "센다이", lat: 38.2682, lon: 140.8694 },
  { name: "니가타", lat: 37.9162, lon: 139.0364 },
  { name: "삿포로", lat: 43.0618, lon: 141.3545 },
  { name: "오타루", lat: 43.1907, lon: 140.9947 },
  { name: "하코다테", lat: 41.7687, lon: 140.7288 },
  { name: "나하", lat: 26.2124, lon: 127.6809 },
  // Greater China
  { name: "타이베이", lat: 25.033, lon: 121.5654 },
  { name: "타이중", lat: 24.1477, lon: 120.6736 },
  { name: "타이난", lat: 22.9999, lon: 120.227 },
  { name: "가오슝", lat: 22.6273, lon: 120.3014 },
  { name: "홍콩", lat: 22.3193, lon: 114.1694 },
  { name: "마카오", lat: 22.1987, lon: 113.5439 },
  { name: "선전", lat: 22.5431, lon: 114.0579 },
  { name: "상하이", lat: 31.2304, lon: 121.4737 },
  { name: "베이징", lat: 39.9042, lon: 116.4074 },
  { name: "칭다오", lat: 36.0671, lon: 120.3826 },
  { name: "다롄", lat: 38.914, lon: 121.6147 },
  // Southeast Asia
  { name: "방콕", lat: 13.7563, lon: 100.5018 },
  { name: "파타야", lat: 12.9236, lon: 100.8825 },
  { name: "치앙마이", lat: 18.7883, lon: 98.9853 },
  { name: "푸껫", lat: 7.8804, lon: 98.3923 },
  { name: "싱가포르", lat: 1.3521, lon: 103.8198 },
  { name: "쿠알라룸푸르", lat: 3.139, lon: 101.6869 },
  { name: "코타키나발루", lat: 5.9804, lon: 116.0735 },
  { name: "하노이", lat: 21.0278, lon: 105.8342 },
  { name: "다낭", lat: 16.0544, lon: 108.2022 },
  { name: "호이안", lat: 15.8801, lon: 108.338 },
  { name: "나트랑", lat: 12.2388, lon: 109.1967 },
  { name: "호찌민", lat: 10.8231, lon: 106.6297 },
  { name: "푸꾸옥", lat: 10.2899, lon: 103.984 },
  { name: "세부", lat: 10.3157, lon: 123.8854 },
  { name: "마닐라", lat: 14.5995, lon: 120.9842 },
  { name: "보라카이", lat: 11.9674, lon: 121.9248 },
  { name: "발리", lat: -8.6705, lon: 115.2126 },
  // Pacific
  { name: "괌", lat: 13.4443, lon: 144.7937 },
  { name: "사이판", lat: 15.1778, lon: 145.7508 },
  { name: "호놀룰루", lat: 21.3069, lon: -157.8583 },
  // Europe
  { name: "런던", lat: 51.5074, lon: -0.1278 },
  { name: "파리", lat: 48.8566, lon: 2.3522 },
  { name: "암스테르담", lat: 52.3676, lon: 4.9041 },
  { name: "프랑크푸르트", lat: 50.1109, lon: 8.6821 },
  { name: "뮌헨", lat: 48.1351, lon: 11.582 },
  { name: "취리히", lat: 47.3769, lon: 8.5417 },
  { name: "빈", lat: 48.2082, lon: 16.3738 },
  { name: "프라하", lat: 50.0755, lon: 14.4378 },
  { name: "로마", lat: 41.9028, lon: 12.4964 },
  { name: "피렌체", lat: 43.7696, lon: 11.2558 },
  { name: "베네치아", lat: 45.4408, lon: 12.3155 },
  { name: "밀라노", lat: 45.4642, lon: 9.19 },
  { name: "바르셀로나", lat: 41.3874, lon: 2.1686 },
  { name: "마드리드", lat: 40.4168, lon: -3.7038 },
  { name: "리스본", lat: 38.7223, lon: -9.1393 },
  { name: "이스탄불", lat: 41.0082, lon: 28.9784 },
  // North America
  { name: "뉴욕", lat: 40.7128, lon: -74.006 },
  { name: "보스턴", lat: 42.3601, lon: -71.0589 },
  { name: "워싱턴", lat: 38.9072, lon: -77.0369 },
  { name: "시카고", lat: 41.8781, lon: -87.6298 },
  { name: "LA", lat: 34.0522, lon: -118.2437 },
  { name: "샌프란시스코", lat: 37.7749, lon: -122.4194 },
  { name: "시애틀", lat: 47.6062, lon: -122.3321 },
  { name: "라스베이거스", lat: 36.1699, lon: -115.1398 },
  { name: "밴쿠버", lat: 49.2827, lon: -123.1207 },
  { name: "토론토", lat: 43.6532, lon: -79.3832 },
  // Oceania
  { name: "시드니", lat: -33.8688, lon: 151.2093 },
  { name: "멜버른", lat: -37.8136, lon: 144.9631 },
];
