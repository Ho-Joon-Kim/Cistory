import type { Pool } from "pg";

/**
 * Some integration tests own a private schema and drop it when they finish,
 * while Better Auth's introspection calls has_schema_privilege() on every
 * schema in the database. A schema dropped between that query's snapshot and
 * the call fails it with `schema "…" does not exist`. Files run in parallel
 * against one database, so both sides take this advisory lock.
 */
const SCHEMA_DDL_LOCK = 1_784_707_300;

export async function dropTestSchema(admin: Pool, namespace: string): Promise<void> {
  // One simple-protocol query is one implicit transaction: the lock is held
  // until the DROP commits.
  await admin.query(
    `SELECT pg_advisory_xact_lock(${SCHEMA_DDL_LOCK}); DROP SCHEMA IF EXISTS "${namespace}" CASCADE`
  );
}

/** Runs `fn` while no test schema can be dropped. */
export async function withStableSchemas<T>(admin: Pool, fn: () => Promise<T>): Promise<T> {
  const client = await admin.connect();
  try {
    await client.query(`SELECT pg_advisory_lock(${SCHEMA_DDL_LOCK})`);
    return await fn();
  } finally {
    await client.query(`SELECT pg_advisory_unlock(${SCHEMA_DDL_LOCK})`);
    client.release();
  }
}
