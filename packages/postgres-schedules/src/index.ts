import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type {
  ScheduleClient,
  ScheduleExpression,
  SchedulePatch,
  ScheduleProvider,
  ScheduleProviderContext,
  ScheduleRecord,
  ScheduleToFn,
} from "eve/schedules";
import { ScheduleError, storage } from "./storage.js";

type Context = ScheduleProviderContext;
type Timer = ScheduleRecord & {
  payload: unknown;
  claimed: boolean;
  failures: number;
  revision: string;
};
const fields = `name, id AS "scheduleId", expression, state,
  created::float8 AS "createdAt", updated::float8 AS "updatedAt"`;

function due(expression: ScheduleExpression) {
  if (expression.type !== "single" || (expression.timezone ?? "UTC") !== "UTC") {
    throw new ScheduleError("Use a delay or a one-time UTC minute");
  }
  const time = Date.parse(`${expression.at}Z`);
  if (
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d(:00)?$/.test(expression.at) ||
    !Number.isFinite(time) ||
    new Date(time).toISOString().slice(0, 16) !== expression.at.slice(0, 16)
  ) {
    throw new ScheduleError("Invalid UTC minute");
  }
  return time;
}

function future(expression: ScheduleExpression) {
  const at = due(expression);
  if (at <= Date.now()) throw new ScheduleError("Choose a future minute");
  return at;
}

/** One-time dynamic schedules. The database connection opens on first use. */
export function postgresSchedules({ connectionString }: { connectionString: string | undefined }) {
  const { access, once, close } = storage(connectionString);
  const binding = new AsyncLocalStorage<{ context?: Context }>();
  const sender = new AsyncLocalStorage<ScheduleToFn>();

  function change(
    ctx: Context,
    name: string,
    kind: "update" | "enable" | "disable",
    patch: SchedulePatch<unknown> = {},
  ) {
    return once(ctx, kind, async (db, scope) => {
      const at = patch.expression && future(patch.expression);
      const { rows } = await db.query<ScheduleRecord & { claimed: boolean }>(
        `SELECT ${fields}, claimed FROM eve_schedules.once_v1 WHERE scope=$1 AND name=$2 FOR UPDATE`,
        [scope, name],
      );
      if (!rows.length) throw new ScheduleError("Unknown schedule");
      const { claimed, ...current } = rows[0];
      if (kind === "disable" && current.state === "completed") return current;
      if (kind === "enable" && current.state === "completed")
        throw new ScheduleError("Schedule already completed");
      if (claimed && kind !== "disable")
        throw new ScheduleError("Delivery in progress or unresolved");
      const state = kind === "update" ? current.state : kind === "enable" ? "active" : "inactive";
      const result = await db.query<ScheduleRecord>(
        `UPDATE eve_schedules.once_v1 SET
          state=$3, expression=coalesce($4,expression), due=coalesce($5,due),
          payload=coalesce($6,payload), updated=$7, paused=claimed, revision=revision+1,
          failures=CASE WHEN $8 THEN 0 ELSE failures END
         WHERE scope=$1 AND name=$2 RETURNING ${fields}`,
        [
          scope,
          name,
          state,
          patch.expression,
          at,
          JSON.stringify(patch.payload),
          Date.now(),
          kind === "enable" && current.state === "inactive",
        ],
      );
      return result.rows[0];
    });
  }

  const provider: ScheduleProvider = {
    kind: "postgres-schedules",
    validateExpression(expression) {
      due(expression);
    },
    create(ctx, { name, expression, payload }) {
      return once(ctx, "create", async (db, scope) => {
        const { rows } = await db.query<ScheduleRecord>(
          `INSERT INTO eve_schedules.once_v1(scope,name,id,expression,due,payload,created,updated)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$7) ON CONFLICT DO NOTHING RETURNING ${fields}`,
          [
            scope,
            name,
            randomUUID(),
            expression,
            future(expression),
            JSON.stringify(payload),
            Date.now(),
          ],
        );
        if (!rows.length) throw new ScheduleError("Duplicate schedule");
        return rows[0];
      });
    },
    get(ctx, name) {
      return access(ctx, async (db, scope) => {
        const { rows } = await db.query<ScheduleRecord>(
          `SELECT ${fields} FROM eve_schedules.once_v1 WHERE scope=$1 AND name=$2`,
          [scope, name],
        );
        return rows[0] ?? null;
      });
    },
    getPayload(ctx, name) {
      return access(ctx, async (db, scope) => {
        const { rows } = await db.query<{ payload: unknown }>(
          "SELECT payload FROM eve_schedules.once_v1 WHERE scope=$1 AND name=$2",
          [scope, name],
        );
        return rows[0]?.payload ?? null;
      });
    },
    async list(ctx, { cursor = "", limit = 50 }) {
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
        throw new ScheduleError("Invalid schedule page size");
      const page = await access(ctx, async (db, scope) => {
        const { rows } = await db.query<ScheduleRecord>(
          `SELECT ${fields} FROM eve_schedules.once_v1 WHERE scope=$1 AND name>$2 ORDER BY name LIMIT $3`,
          [scope, cursor, limit + 1],
        );
        return {
          data: rows.slice(0, limit),
          cursor: rows.length > limit ? rows[limit - 1].name : null,
        };
      });
      const active = binding.getStore();
      if (active) {
        if (active.context) throw new ScheduleError("Expected one schedule scope per tick");
        active.context = ctx;
      }
      return page;
    },
    update(ctx, name, patch) {
      return change(ctx, name, "update", patch);
    },
    enable(ctx, name) {
      return change(ctx, name, "enable");
    },
    disable(ctx, name) {
      return change(ctx, name, "disable");
    },
    delete(ctx, name) {
      return once(ctx, "delete", async (db, scope) => {
        const result = await db.query(
          "DELETE FROM eve_schedules.once_v1 WHERE scope=$1 AND name=$2",
          [scope, name],
        );
        return result.rowCount === 1;
      });
    },
    async invoke(ctx, name) {
      const deliver = ctx.target.deliver;
      if (!deliver) throw new ScheduleError("Missing eve schedule delivery target");
      // Reserve this extra invocation before leaving PostgreSQL. An uncertain
      // result needs reconciliation, never an automatic second handoff.
      let pending: Pick<Timer, "payload" | "scheduleId" | "claimed" | "state"> | undefined;
      const done = await once(ctx, "invoke", async (db, scope) => {
        const { rows } = await db.query<NonNullable<typeof pending>>(
          'SELECT id AS "scheduleId",state,claimed,payload FROM eve_schedules.once_v1 WHERE scope=$1 AND name=$2 FOR UPDATE',
          [scope, name],
        );
        pending = rows[0];
        if (!pending || pending.state === "completed" || pending.claimed)
          throw new ScheduleError("Schedule unavailable for invocation");
        return false;
      });
      if (done) return;
      if (!pending) throw new ScheduleError("Unconfirmed invocation. Check the destination.");
      if (ctx.abortSignal.aborted) {
        // No handoff started. Only this invocation owns the new reservation.
        await access({ ...ctx, abortSignal: AbortSignal.timeout(5000) }, (db, scope) =>
          db.query(
            "DELETE FROM eve_schedules.receipts_v1 WHERE scope=$1 AND operation=$2 AND kind='invoke' AND result='false'",
            [scope, ctx.operationId],
          ),
        );
        ctx.abortSignal.throwIfAborted();
      }
      try {
        await deliver({
          payload: pending.payload,
          occurrence: {
            name,
            scheduleId: pending.scheduleId,
            executionId: `manual-${ctx.operationId}`,
            scheduledAt: new Date().toISOString(),
          },
        });
      } catch {
        throw new ScheduleError("Invocation failed. Check the destination.");
      }
      await access(ctx, (db, scope) =>
        db.query(
          "UPDATE eve_schedules.receipts_v1 SET result='true' WHERE scope=$1 AND operation=$2",
          [scope, ctx.operationId],
        ),
      );
    },
  };

  // Only an authorized client operation supplies a fresh in-process target.
  // Bind exactly that namespace, never discover other owners by scanning.
  async function tick(client: Pick<ScheduleClient<unknown>, "list">, to?: ScheduleToFn) {
    const slot: { context?: Context } = {};
    await binding.run(slot, () => client.list({ limit: 1 }));
    const ctx = slot.context;
    const deliver = ctx?.target.deliver;
    if (!ctx || !deliver)
      throw new ScheduleError(
        "Expected a client bound to this provider and an eve delivery target",
      );
    const batch = await access(
      ctx,
      async (db, scope) =>
        (
          await db.query<Pick<Timer, "name" | "scheduleId" | "revision">>(
            `SELECT name,id AS "scheduleId",revision FROM eve_schedules.once_v1
       WHERE scope=$1 AND state='active' AND due<=$2 ORDER BY due,name LIMIT 50`,
            [scope, Date.now()],
          )
        ).rows,
    );
    for (const { name, scheduleId, revision } of batch) {
      // Claim one unchanged timer just before delivery. A crash must not
      // strand the other timers in this batch or replay an uncertain effect.
      const timer = await access(
        ctx,
        async (db, scope) =>
          (
            await db.query<Pick<Timer, "expression" | "payload" | "failures">>(
              `UPDATE eve_schedules.once_v1 SET state='inactive', claimed=true, revision=revision+1, updated=$5
         WHERE scope=$1 AND name=$2 AND id=$3 AND revision=$4 AND state='active'
         RETURNING expression,payload,failures`,
              [scope, name, scheduleId, revision, Date.now()],
            )
          ).rows[0],
      );
      if (!timer) continue;
      if (ctx.abortSignal.aborted) {
        // Release only an unsent claim, preserving a concurrent disable or delete.
        await access({ ...ctx, abortSignal: AbortSignal.timeout(5000) }, (db, scope) =>
          db.query(
            `UPDATE eve_schedules.once_v1 SET claimed=false, paused=false,
              state=CASE WHEN paused THEN 'inactive' ELSE 'active' END,
              revision=revision+1, updated=$4
             WHERE scope=$1 AND name=$2 AND id=$3 AND claimed`,
            [scope, name, scheduleId, Date.now()],
          ),
        );
        ctx.abortSignal.throwIfAborted();
      }
      const scheduledAt = new Date(due(timer.expression)).toISOString();
      const send = () =>
        deliver({
          payload: timer.payload,
          occurrence: { scheduleId, executionId: scheduleId, name, scheduledAt },
        });
      let failed = false;
      try {
        if (to) await sender.run(to, send);
        else await send();
      } catch {
        failed = true;
        console.error("One-time schedule delivery failed", scheduleId, timer.failures + 1);
      }
      // A callback may itself disable or delete the schedule. Never recreate it.
      await access(ctx, (db, scope) =>
        db.query(
          `UPDATE eve_schedules.once_v1 SET claimed=false, paused=false, updated=$4,
          failures=failures+CASE WHEN $5 THEN 1 ELSE 0 END,
          state=CASE WHEN NOT $5 THEN 'completed'
                     WHEN paused OR failures>=2 THEN 'inactive' ELSE 'active' END
         WHERE scope=$1 AND name=$2 AND id=$3 AND claimed`,
          [scope, name, scheduleId, Date.now(), failed],
        ),
      );
    }
  }

  return { provider, tick, clockTo: (): ScheduleToFn | undefined => sender.getStore(), close };
}
