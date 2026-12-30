import type { ScheduleProviderContext } from "eve/schedules";
import { Pool, type PoolClient } from "pg";

// A single simple query runs these statements in one implicit transaction.
const initialize = `
  SELECT pg_advisory_xact_lock(hashtext('eve_schedules.once_v1'));
  DO $$
  BEGIN
    IF to_regnamespace('eve_schedules') IS NOT NULL THEN
      -- Refuse to replace either half of a partially restored store.
      PERFORM 1 FROM eve_schedules.once_v1 LIMIT 0;
      PERFORM 1 FROM eve_schedules.receipts_v1 LIMIT 0;
      RETURN;
    END IF;
    CREATE SCHEMA eve_schedules;
    CREATE TABLE eve_schedules.once_v1 (
      scope text NOT NULL, name text COLLATE "C" NOT NULL, id text NOT NULL,
      expression jsonb NOT NULL, due bigint NOT NULL, payload json NOT NULL,
      created bigint NOT NULL, updated bigint NOT NULL,
      state text NOT NULL DEFAULT 'active' CHECK (state IN ('active','inactive','completed')),
      claimed boolean NOT NULL DEFAULT false, paused boolean NOT NULL DEFAULT false,
      failures integer NOT NULL DEFAULT 0, revision bigint NOT NULL DEFAULT 0,
      PRIMARY KEY (scope, name), UNIQUE (scope, id),
      CHECK (NOT claimed OR state = 'inactive')
    );
    CREATE INDEX once_due ON eve_schedules.once_v1 (scope, due, name)
      WHERE state = 'active';
    CREATE TABLE eve_schedules.receipts_v1 (
      scope text NOT NULL, operation text NOT NULL, kind text NOT NULL,
      result jsonb NOT NULL, created timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (scope, operation)
    );
  END $$;`;

export class ScheduleError extends Error {}

export function storage(connectionString: string | undefined) {
  let database: Promise<Pool> | undefined;
  async function connect() {
    const pool = new Pool({
      connectionString,
      max: 3,
      connectionTimeoutMillis: 5000,
      statement_timeout: 10000,
      allowExitOnIdle: true,
    });
    pool.on("error", () => console.error("Schedule database connection lost"));
    try {
      await pool.query(initialize);
      return pool;
    } catch (error) {
      await pool.end();
      database = undefined;
      throw error;
    }
  }

  // Never include PostgreSQL details (which can contain the whole failing row)
  // or a connection string in an error returned to an eve tool.
  async function access<T>(
    ctx: ScheduleProviderContext,
    work: (db: Pool, scope: string) => Promise<T>,
  ) {
    ctx.abortSignal.throwIfAborted();
    if (!connectionString?.trim()) throw new ScheduleError("Missing schedule database URL");
    const scope = JSON.stringify([ctx.target.key, ctx.collection, ctx.namespace]);
    try {
      database ??= connect();
      const db = await database;
      ctx.abortSignal.throwIfAborted();
      return await work(db, scope);
    } catch (error) {
      if (error instanceof ScheduleError) throw error;
      ctx.abortSignal.throwIfAborted();
      throw new ScheduleError(
        "Schedule storage unavailable. Check the database and reconcile before retrying.",
      );
    }
  }

  // eve can repeat an operation with a different generated name. Commit the
  // metadata receipt together with the write, even for a deletion.
  function once<T>(
    ctx: ScheduleProviderContext,
    kind: string,
    write: (db: PoolClient, scope: string) => Promise<T>,
  ) {
    return access(ctx, async (pool, scope) => {
      const db = await pool.connect();
      let committed = false;
      try {
        await db.query("BEGIN");
        const key = [scope, ctx.operationId];
        await db.query("SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))", key);
        ctx.abortSignal.throwIfAborted();
        const { rows } = await db.query<{ kind: string; result: T }>(
          "SELECT kind,result FROM eve_schedules.receipts_v1 WHERE scope=$1 AND operation=$2",
          key,
        );
        const prior = rows[0];
        if (prior && prior.kind !== kind) throw new ScheduleError("Schedule operation ID reused");
        const result = prior ? prior.result : await write(db, scope);
        if (!prior) {
          await db.query(
            "INSERT INTO eve_schedules.receipts_v1(scope,operation,kind,result) VALUES ($1,$2,$3,$4)",
            [...key, kind, JSON.stringify(result)],
          );
        }
        ctx.abortSignal.throwIfAborted();
        await db.query("COMMIT");
        committed = true;
        return result;
      } finally {
        // Discard an interrupted transaction rather than returning it to the pool.
        db.release(!committed);
      }
    });
  }

  return {
    access,
    once,
    async close() {
      const pool = await database;
      database = undefined;
      await pool?.end();
    },
  };
}
