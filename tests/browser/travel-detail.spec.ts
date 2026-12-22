import { expect, type Page, test } from "@playwright/test";
import { japanTrip } from "../../src/modules/travel/testing/japan-trip.fixture";

const { detail, route } = japanTrip();

async function fixtures(page: Page) {
  await page.route("**/*", async (r) => {
    const url = new URL(r.request().url());
    if (url.origin !== "http://127.0.0.1:3210") return r.abort();
    if (!url.pathname.startsWith("/api/")) return r.continue();
    switch (url.pathname) {
      case "/api/auth/get-session":
        return r.fulfill({
          json: {
            user: {
              id: "browser",
              name: "Browser",
              email: "browser@example.test",
              emailVerified: true,
              image: null,
              createdAt: "2026-01-01T00:00:00Z",
              updatedAt: "2026-01-01T00:00:00Z",
            },
            session: {
              id: "travel-fixture",
              userId: "browser",
              token: "fixture",
              expiresAt: "2099-01-01T00:00:00.000Z",
            },
          },
        });
      case "/api/sync/status":
        return r.fulfill({
          contentType: "text/event-stream",
          body: 'event: status\ndata: {"hasActiveSync":false,"activeJobs":[],"recentCompleted":[],"lastSyncTime":null}\n\n',
        });
      case "/api/timeline/stats":
        return r.fulfill({ json: { stats: [], maxCount: 0 } });
      case "/api/trips":
        return r.fulfill({ json: { trips: [], nextCursor: null } });
      case `/api/trips/${detail.trip.id}`:
        return r.fulfill({ json: detail });
      case `/api/trips/${detail.trip.id}/route-points`:
        return r.fulfill({ json: route });
    }
    return r.fulfill({ json: {} });
  });
}

test.beforeEach(async ({ page }) => {
  await fixtures(page);
});

test("an overseas trip frames the destination, names it, and keeps a long itinerary readable", async ({
  page,
}, testInfo) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`/travel/${detail.trip.id}`);
  await expect(page.getByRole("heading", { name: "일정", exact: true })).toBeVisible();
  const sketch = page.getByRole("img", { name: /여행 경로 지도/ });
  await expect(sketch).toBeVisible();

  // The destination days are drawn inside the frame (not squashed into a
  // corner by the flights): the Yokohama day spans a real part of it.
  const geometry = await sketch.evaluate((svg) => {
    const vb = (svg as SVGSVGElement).viewBox.baseVal;
    const middle = svg.querySelector<SVGPathElement>('path[data-day="2026-11-28"]');
    const box = middle?.getBBox();
    return {
      vb: { w: vb.width, h: vb.height },
      box: box && { x: box.x, y: box.y, w: box.width, h: box.height },
    };
  });
  expect(geometry.box).toBeTruthy();
  const box = geometry.box as { x: number; y: number; w: number; h: number };
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.x + box.w).toBeLessThanOrEqual(geometry.vb.w);
  expect(box.y + box.h).toBeLessThanOrEqual(geometry.vb.h);
  expect(Math.max(box.w, box.h)).toBeGreaterThan(Math.min(geometry.vb.w, geometry.vb.h) * 0.25);

  // No flight is drawn across the frame at this width: every straight piece
  // of the dashed way back (and of every other day) shows at most a short
  // stretch inside it — a flight line once slashed edge to edge on phones.
  const slashes = await sketch.evaluate((svg) => {
    const vb = (svg as SVGSVGElement).viewBox.baseVal;
    const limit = Math.min(vb.width, vb.height) * 0.35;
    const found: string[] = [];
    for (const path of svg.querySelectorAll<SVGPathElement>("path[data-day]")) {
      const cmds = [...(path.getAttribute("d") ?? "").matchAll(/([ML])([\d.-]+) ([\d.-]+)/g)];
      for (let i = 1; i < cmds.length; i++) {
        if (cmds[i][1] !== "L") continue;
        const ax = Number(cmds[i - 1][2]);
        const ay = Number(cmds[i - 1][3]);
        const bx = Number(cmds[i][2]);
        const by = Number(cmds[i][3]);
        const len = Math.hypot(bx - ax, by - ay);
        let inside = 0;
        for (let s = 0; s < 100; s++) {
          const x = ax + ((bx - ax) * (s + 0.5)) / 100;
          const y = ay + ((by - ay) * (s + 0.5)) / 100;
          if (x > 0 && x < vb.width && y > 0 && y < vb.height) inside += len / 100;
        }
        if (inside >= limit) found.push(`${path.getAttribute("data-day")} ${Math.round(inside)}px`);
      }
    }
    return found;
  });
  expect(slashes).toEqual([]);

  // The browser server has no Mapbox token: the sketch draws without a
  // basemap (and asks Mapbox for nothing), exactly as before one existed.
  await expect(sketch.locator("xpath=..")).toHaveAttribute("data-basemap", "off");
  await expect(page.locator('img[src*="api.mapbox.com"]')).toHaveCount(0);
  // Without a map the SVG draws the routes itself (a live map draws them as
  // its own layers), and no zoomed-in route detail is asked for.
  await expect(sketch).toHaveAttribute("data-route-layer", "svg");

  // Japanese reference cities give the bare lines a place, and the clipped
  // flights say where they lead and how far.
  await expect(sketch.locator("g[data-ref]")).not.toHaveCount(0);
  const refs = await sketch
    .locator("g[data-ref]")
    .evaluateAll((gs) => gs.map((g) => g.getAttribute("data-ref")));
  expect(refs.some((name) => name === "도쿄" || name === "요코하마")).toBe(true);
  await expect(sketch.locator('[data-cue="out"]')).toContainText("집에서");
  await expect(sketch.locator('[data-cue="out"]')).toContainText("km");
  await expect(sketch.locator('[data-cue="back"]')).toContainText("집으로");

  // Runs of short stops fold into one row that opens inline.
  const brief = page.locator('li[data-row="brief"]').first();
  await expect(brief).toBeVisible();
  const toggle = brief.getByRole("button", { name: /짧게 들른 곳/ });
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(brief.locator("ol li").first()).toBeVisible();

  // No horizontal scroll at any width.
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth
  );
  expect(overflow).toBeLessThanOrEqual(0);

  // Let the staged entrance finish before the full-page capture.
  await page.waitForTimeout(1200);
  await page.screenshot({
    path: testInfo.outputPath(`travel-overseas-${testInfo.project.name}.png`),
    fullPage: true,
  });
  await sketch.screenshot({
    path: testInfo.outputPath(`travel-overseas-${testInfo.project.name}-sketch.png`),
  });

  const aside = page.getByTestId("trip-aside");
  const figure = page.getByTestId("trip-route-figure");
  // The column never scrolls on its own: no scrollbar between the map and the
  // itinerary, and no inner scroll for the map's gestures to fight.
  const innerScroll = await aside.evaluate((el) => ({
    overflowY: getComputedStyle(el).overflowY,
    extra: el.scrollHeight - el.clientHeight,
  }));
  expect(innerScroll).toEqual({ overflowY: "visible", extra: 0 });
  if (testInfo.project.name === "desktop") {
    // The sketch and its legend fit the viewport…
    const box = await figure.boundingBox();
    expect((box?.height ?? Infinity) + 48).toBeLessThanOrEqual(page.viewportSize()?.height ?? 0);
    // …and stay beside the itinerary while it scrolls. Put the Yokohama day's
    // heading at 30% of the viewport: past the column's own top, short of the
    // grid's end.
    await page.evaluate(() => {
      const day = document.querySelector('div[data-day="2026-11-28"]');
      if (day) window.scrollBy(0, day.getBoundingClientRect().top - window.innerHeight * 0.3);
    });
    await expect.poll(async () => Math.round((await figure.boundingBox())?.y ?? -1)).toBe(24);
    await expect(sketch).toBeInViewport();
    // …and bring the day in view forward.
    await expect
      .poll(() =>
        sketch.evaluate((svg) =>
          [...svg.querySelectorAll("path[data-day]")].map(
            (p) => `${p.getAttribute("data-day")}:${p.getAttribute("opacity")}`
          )
        )
      )
      .toContain("2026-11-28:1");
    expect(await sketch.locator('path[data-day="2026-11-27"]').getAttribute("opacity")).not.toBe(
      "1"
    );
    await page.screenshot({
      path: testInfo.outputPath(`travel-overseas-${testInfo.project.name}-scrolled.png`),
    });
  } else {
    expect(await figure.evaluate((el) => getComputedStyle(el).position)).toBe("static");
  }
  expect(errors).toEqual([]);
});
