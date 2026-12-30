# @eve-plus/postgres-schedules

Let users and agents schedule one-time work on self-hosted eve. PostgreSQL keeps
the deadline and eve's opaque payload across restarts. An ordinary eve cron
handler runs the due callbacks. No separate worker or polling process is needed.

Use a delay or a UTC minute. Keep fixed recurring jobs in
[static schedules](https://eve.dev/docs/schedules). For runtime recurrence or
local wall-clock rules choose a provider that implements those expressions.

## Install

Use Node 24 or later, eve 1.28.0 and its AI SDK peer (tested with 7.1.20).
The sample uses Zod 4. Review the commit behind the annotated tag and substitute
its full ID for COMMIT in pnpm-workspace.yaml.

```yaml
allowBuilds:
  "@eve-plus/postgres-schedules@https://codeload.github.com/lexijamesesq/eve-plus/tar.gz/COMMIT#path:packages/postgres-schedules": true
```

```sh
pnpm add 'github:lexijamesesq/eve-plus#postgres-schedules--v0.1.0&path:packages/postgres-schedules'
```

Git preparation builds the package from source. Update the permission with
the lockfile. Recursive pnpm can also prepare siblings inside that checkout.
With pnpm 12.31.0 use `PNPM_CONFIG_RECURSIVE_INSTALL=false` for the install and
offline deployment to limit nested preparation. Use an explicit outer
`pnpm -r install --frozen-lockfile` in a workspace.

## Bind a collection

Create one instance in `agent/lib/timers.ts`. Supply a private PostgreSQL URL
at runtime. The first operation initializes storage.

```ts
import { postgresSchedules } from "@eve-plus/postgres-schedules";

export const timers = postgresSchedules({
  connectionString: process.env.SCHEDULE_DATABASE_URL,
});
```

Pass its provider to [defineDynamicSchedules](https://eve.dev/docs/dynamic-schedules).
The application owns identity and destinations. In this single-owner example
`isOwner` checks the full authenticated identity, `currentOwner` returns the
current authorized creator or null, and `checkOrder` is application work
that deduplicates by execution ID. Keep eve's default tool approvals.

```ts
// agent/schedules/orders.ts
import { defineDynamicSchedules } from "eve/schedules";
import { z } from "zod";
import { checkOrder, currentOwner, isOwner } from "../lib/orders";
import { timers } from "../lib/timers";

export default defineDynamicSchedules({
  provider: timers.provider,
  inputSchema: z.strictObject({ order: z.string().min(1) }),
  scope({ session, operation }) {
    const who = session.auth.current;
    if (!who && session.schedule?.definition === "clock" && operation === "list") {
      return "orders";
    }
    return who && isOwner(who) ? "orders" : null;
  },
  async auth({ principal, schedule }) {
    const owner = await currentOwner(principal);
    if (!owner) await schedule.disable();
    return owner;
  },
  async run({ auth, payload, occurrence }) {
    await checkOrder(auth, payload.order, occurrence.executionId);
  },
});
```

```ts
// agent/schedules/clock.ts
import { defineSchedule, schedules } from "eve/schedules";
import { timers } from "../lib/timers";
import orders from "./orders";

export default defineSchedule({
  cron: "* * * * *",
  async run() {
    await timers.tick(await schedules(orders));
  },
});
```

The tick calls `list({ limit: 1 })` to obtain the current process's delivery
target through an authorized provider call. The page size does not limit
delivery. The scope must authorize this clock to list precisely the namespace
it serves. An anonymous clock cannot discover every user's `byPrincipal`
scope. Bind each authorized scope separately. Never grant arbitrary callers
the clock's access. Keep the application, collection ID and scope stable
when moving files or replacing a worker.

Use the generated management tools or call the client in an authorized eve
context. A delay starts when the approved write runs and eve rounds it up
to a minute. Retain the returned unique name for edits and cancellation.

```ts
const client = await schedules(orders);
const receipt = await client.create({
  name: "shipping",
  expression: { type: "delay", minutes: 15 },
  payload: { order: "A17" },
});
await client.update(receipt.name, { expression: { type: "delay", minutes: 30 } });
```

Timing edits keep the creator. Replacing the complete payload changes the
creator to the editing caller. A list returns metadata only. A client get
can also expose the editable input within the scope. Keep permission checks
and payload preparation in eve.

### Sending to a channel

In eve 1.28.0 a clock's client can rebind the occurrence after a restart
while the dynamic callback's own sender cannot resolve a registered channel.
For channel work, pass the static handler's `to` as the second argument to
`timers.tick(await schedules(orders), to)`. During that dispatch
`timers.clockTo()` exposes the same public sender. Supply the creator eve
just revalidated and a stable target and key. A manual invocation uses the
dynamic callback's own sender.

```ts
async run({ auth, occurrence, payload, to }) {
  const target = { thread: occurrence.executionId };
  const idempotencyKey = occurrence.executionId;
  const clock = timers.clockTo();
  if (clock) {
    await clock(inbox, target).send(payload.note, { auth, idempotencyKey });
  } else {
    await to(inbox, target).send(payload.note, { idempotencyKey });
  }
}
```

The static sender can continue an existing conversation. For isolation,
use a dedicated channel address per occurrence, as above. Forward the
revalidated creator and use a separate key for each intended effect.
A channel's session key can cease to deduplicate after the
session ends. Check the destination before repeating an uncertain effect.

## Delivery and recovery

- A tick considers up to 50 due timers in deadline and name order. Overdue
  work waits for the next tick. Each timer is claimed immediately before
  dispatch. A competing edit, delete or claim invalidates the earlier read.
- eve checks the creator for every delivery. Disable the schedule before
  returning null on permanent denial, as above. Throw for a temporary
  lookup failure. The public delivery target exposes a rejected promise
  without a typed permanent failure. An unpaused rejection is retried on
  later ticks, up to three attempts with the same execution ID. A disabled
  or deleted schedule cannot retry automatically.
- A callback may have acted before rejecting. Use the execution ID at the
  destination. Editing a failed timer preserves that ID. Reconcile the
  original effect before retrying. Create a new timer for distinct work. A completed
  callback cannot be rearmed. Completion confirms dispatch only. Verify any
  downstream session and its result separately.
- If cancellation arrives before dispatch, the provider releases the unsent
  reservation when storage is available. Check the destination if cleanup
  fails or the sender has already started.
- A crash after claim or an uncertain completion write leaves the schedule
  inactive and claimed. Reconcile the original ID and destination before
  deleting it. Only create a replacement when the effect is still owed.
  Deletion cannot undo an in-flight callback.
- Manual invocation is an extra occurrence. It also works on paused timers.
  It cannot consume a deadline or invoke completed or unresolved work. An
  interrupted manual request leaves an unconfirmed receipt. Check its effect
  before making a new request.

## Storage

Use a trusted application role with permission to create a schema in its
own database. PostgreSQL 17 is the tested version. The pool is lazy. Call
`await timers.close()` after draining work in tests or on graceful shutdown.

- `eve_schedules.once_v1` holds the timing, state, claim and original eve
  payload, including creator and prepared fields. The provider partitions
  by application target, collection and namespace. These rows are outside
  Workflow encryption. Keep sensitive content at its source.
- `eve_schedules.receipts_v1` holds operation IDs and results without the
  payload. A repeated operation returns its original receipt, even after
  deletion. A new client call with the same label is a new operation.
  Management names are retained in metadata. Avoid sensitive labels.
- Completed schedules remain readable until deleted. Receipts outlive
  deletion to prevent delayed writes from recreating work. Plan retention
  for both tables. Only prune receipts once the caller can no longer replay
  those operations. Retiring a collection includes its receipts and backups.
- Stop all workers, verify the database identity and restore both tables
  together before restarting. An empty database initializes as new. The
  pool checks for missing tables in an existing schema at initialization
  only. Check the original destination
  before resuming from an older snapshot.

Inspect state without selecting the payload. Times are milliseconds since
the Unix epoch. A claimed row can be in progress or unresolved.

```sql
SELECT id, state, claimed, failures, to_timestamp(due / 1000.0) AS deadline
FROM eve_schedules.once_v1
ORDER BY due;
```

## Verification

From the repository root, run `pnpm --filter @eve-plus/postgres-schedules test`.
Set `SCHEDULE_TEST_DATABASE_URL` to a **disposable** PostgreSQL database
and run `pnpm --filter @eve-plus/postgres-schedules test:integration`.
The tests use independent pools and inject a failed completion write
through a temporary constraint. Discard the test database afterward.

The [sample agent](../../.github/scripts/schedule-agent) uses a synthetic
owner and eve's scripted model. Copy its `agent` and `evals` directories into
an empty installed consumer with Zod 4. Use a fresh test database. Keep
the same application name and database for both commands.

```sh
pnpm exec eve build
pnpm exec eve eval request --strict
# Wait for the requested minute. A one-minute delay rounds up.
sleep 121
pnpm exec eve eval deliver --strict
```

The second process starts without the creator's session. Check the
authenticated receive, one reply, no new session on another tick and the
completed database row. The eval dispatches eve's static schedule directly.
Check actual cron operation separately in a running built app. Keep the
replacement test when upgrading eve.
