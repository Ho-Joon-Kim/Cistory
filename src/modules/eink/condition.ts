/** Today's condition (sleep, steps, resting HR, weight) from data Cistory already holds. */

import { and, desc, eq, isNotNull } from "drizzle-orm";
import { bodyMeasurements, getDb } from "@/db";
import { getHealthSummary } from "@/modules/health/summary";

export interface Condition {
  sleepMinutes: number | null;
  steps: number | null;
  stepsDay: string | null;
  restingHr: number | null;
  weightKg: number | null;
}

export async function loadCondition(userId: string): Promise<Condition> {
  const db = getDb();
  const [summary, weightRows] = await Promise.all([
    getHealthSummary(userId),
    db
      .select({ weightKg: bodyMeasurements.weightKg })
      .from(bodyMeasurements)
      .where(and(eq(bodyMeasurements.userId, userId), isNotNull(bodyMeasurements.weightKg)))
      .orderBy(desc(bodyMeasurements.measuredAt))
      .limit(1),
  ]);
  const lastPoint = (key: string) => {
    const pts = summary.metrics.find((m) => m.key === key)?.points ?? [];
    return pts.length ? pts[pts.length - 1] : null;
  };
  const steps = lastPoint("steps");
  const rhr = lastPoint("resting_heart_rate");
  const night = summary.sleepSessions
    .filter((s) => !s.nap)
    .sort((a, b) => b.start.localeCompare(a.start))[0];
  const weight = weightRows[0]?.weightKg;
  return {
    sleepMinutes: night?.minutes ?? null,
    steps: steps?.sum ?? null,
    stepsDay: steps?.day ?? null,
    restingHr: rhr?.avg != null ? Math.round(rhr.avg) : null,
    weightKg: weight != null ? Number(weight) : null,
  };
}
