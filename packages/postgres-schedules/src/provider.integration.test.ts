import { randomUUID } from "node:crypto";
import type { ScheduleDelivery, ScheduleProviderContext } from "eve/schedules";
import { Client } from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import { postgresSchedules } from "./index.js";

const connectionString = process.env.SCHEDULE_TEST_DATABASE_URL;
const start = Date.parse("2032-01-01T00:00Z");
const at = (minute: number) => ({
  type: "single" as const,
  at: new Date(start + 60000 * minute).toISOString().slice(0, 16),
});
const item = { name: "digest", expression: at(1), payload: { private: "unpublished" } };

function fixture() {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(start);
  const collection = randomUUID();
  function ctx(deliver?: (d: ScheduleDelivery) => Promise<void>): ScheduleProviderContext {
    return {
      abortSignal: new AbortController().signal,
      namespace: "personal",
      collection,
      operationId: randomUUID(),
      target: { key: "app", deliver },
    };
  }
  const open = () => {
    const store = postgresSchedules({ connectionString });
    const { provider } = store;
    return {
      ...store,
      tick: (context: ScheduleProviderContext) =>
        store.tick({ list: (q) => provider.list(context, q ?? {}) }),
    };
  };
  const a = open(),
    b = open();
  return {
    ctx,
    a,
    b,
    advance: (minute = 1) => vi.setSystemTime(start + minute * 60000),
    async [Symbol.asyncDispose]() {
      await Promise.all([a.close(), b.close()]);
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

if (!connectionString) throw Error("Set SCHEDULE_TEST_DATABASE_URL to a disposable database");
describe("PostgreSQL", () => {
  it("commits a single receipt even when concurrent creates use fresh names and a late replay follows deletion", async () => {
    await using f = fixture();
    const { ctx, a, b } = f;
    const op = ctx();
    const [first, second] = await Promise.all([
      a.provider.create(op, item),
      b.provider.create(op, { ...item, name: "renamed" }),
    ]);
    expect(second).toEqual(first);
    expect((await b.provider.list(ctx(), {})).data).toEqual([first]);
    expect(first).not.toHaveProperty("payload");
    await expect(a.provider.create(ctx(), { ...item, name: first.name })).rejects.toThrow(
      "Duplicate",
    );
    const remove = ctx();
    expect(await b.provider.delete(remove, first.name)).toBe(true);
    f.advance(5);
    expect(await a.provider.create(op, item)).toEqual(first);
    expect(await a.provider.get(ctx(), first.name)).toBeNull();
    const fresh = await a.provider.create(ctx(), { ...item, name: first.name, expression: at(10) });
    expect(await a.provider.delete(remove, first.name)).toBe(true);
    expect(await a.provider.get(ctx(), first.name)).toEqual(fresh);
  });
  it("binds one target, collection and namespace, pages metadata and observes edits on a new worker", async () => {
    await using f = fixture();
    const { ctx, a, b } = f,
      p = a.provider;
    const other = [
      { ...ctx(), collection: "elsewhere" },
      { ...ctx(), namespace: "other" },
      { ...ctx(), target: { key: "other" } },
    ];
    for (const peer of other) await p.create(peer, { ...item, payload: "other" });
    const record = await p.create(ctx(), item);
    await p.create(ctx(), { ...item, name: "cancel" });
    const first = await p.list(ctx(), { limit: 1 });
    expect(first.data.map((r) => r.name)).toEqual(["cancel"]);
    expect(await p.list(ctx(), { cursor: first.cursor ?? "", limit: 1 })).toEqual({
      data: [record],
      cursor: null,
    });
    await p.delete(ctx(), "cancel");
    const edit = ctx();
    await p.update(edit, item.name, { expression: at(3) });
    expect(await p.getPayload?.(ctx(), item.name)).toEqual(item.payload);
    await p.update(ctx(), item.name, { payload: { updated: true } });
    await p.update(edit, item.name, { expression: at(2) });
    await a.close();
    const send = vi.fn(async (_: ScheduleDelivery) => {});
    f.advance(2);
    await b.tick(ctx(send));
    expect(send).not.toHaveBeenCalled();
    f.advance(4);
    await b.tick(ctx(send));
    await b.tick(ctx(send));
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith({
      payload: { updated: true },
      occurrence: {
        name: item.name,
        scheduleId: record.scheduleId,
        executionId: record.scheduleId,
        scheduledAt: "2032-01-01T00:03:00.000Z",
      },
    });
    for (const peer of other) expect(await b.provider.getPayload?.(peer, item.name)).toBe("other");
    await b.provider.disable(ctx(), item.name);
    await expect(b.provider.enable(ctx(), item.name)).rejects.toThrow("completed");
    await expect(b.provider.invoke(ctx(send), item.name)).rejects.toThrow("unavailable");
    await expect(b.provider.create(ctx(), item)).rejects.toThrow("future");
  });
  it("isolates overlapping claims and retries the same occurrence at most three times with redacted diagnostics", async () => {
    await using f = fixture();
    const { ctx, a, b } = f;
    const started = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const send = vi.fn(async (_: ScheduleDelivery) => {
      started.resolve();
      await release.promise;
      throw Error("unpublished");
    });
    const row = await a.provider.create(ctx(), item);
    f.advance();
    const running = a.tick(ctx(send));
    await started.promise;
    try {
      await b.tick(ctx(send));
      await expect(b.provider.enable(ctx(), item.name)).rejects.toThrow("unresolved");
      await expect(b.provider.invoke(ctx(send), item.name)).rejects.toThrow("unavailable");
    } finally {
      release.resolve();
      await running;
    }
    for (let i = 0; i < 3; i++) await b.tick(ctx(send));
    expect(send).toHaveBeenCalledTimes(3);
    expect(new Set(send.mock.calls.map(([d]) => d.occurrence.executionId))).toEqual(
      new Set([row.scheduleId]),
    );
    expect(JSON.stringify(log.mock.calls)).not.toContain("unpublished");
    expect(await a.provider.get(ctx(), item.name)).toMatchObject({ state: "inactive" });
    await b.provider.enable(ctx(), item.name);
    await b.tick(ctx(send));
    await b.tick(ctx(send));
    expect(send).toHaveBeenCalledTimes(5);
    expect(await a.provider.get(ctx(), item.name)).toMatchObject({ state: "active" });
    await b.tick(ctx(async () => {}));
    expect(await a.provider.get(ctx(), item.name)).toMatchObject({ state: "completed" });
  });
  it("respects a creator denial that disables its own occurrence and deletion during a callback", async () => {
    await using f = fixture();
    const { a, b, ctx } = f;
    vi.spyOn(console, "error").mockImplementation(() => {});
    await a.provider.create(ctx(), item);
    await a.provider.create(ctx(), { ...item, name: "remove" });
    f.advance();
    const send = vi.fn(async ({ occurrence: { name } }: ScheduleDelivery) => {
      if (name === "remove") await b.provider.delete(ctx(), name);
      else await b.provider.disable(ctx(), name);
      throw Error("refused");
    });
    await a.tick(ctx(send));
    await b.tick(ctx(send));
    expect(send).toHaveBeenCalledTimes(2);
    expect(await b.provider.get(ctx(), "remove")).toBeNull();
    expect(await b.provider.get(ctx(), item.name)).toMatchObject({ state: "inactive" });
  });
  it("manual invocation of an inactive schedule is extra and a retried request cannot invoke it twice", async () => {
    await using f = fixture();
    const { a, b, ctx } = f;
    await a.provider.create(ctx(), item);
    await a.provider.disable(ctx(), item.name);
    const send = vi.fn(async (_: ScheduleDelivery) => {});
    const op = ctx(send);
    await a.provider.invoke(op, item.name);
    await b.provider.invoke(op, item.name);
    f.advance();
    await b.tick(ctx(send));
    expect(send).toHaveBeenCalledTimes(1);
    await b.provider.enable(ctx(), item.name);
    await b.tick(ctx(send));
    expect(new Set(send.mock.calls.map(([d]) => d.occurrence.executionId)).size).toBe(2);
  });
  it("never replays a manual invocation that may already have acted", async () => {
    await using f = fixture();
    const { a, b, ctx } = f;
    await a.provider.create(ctx(), item);
    const send = vi.fn(async () => {
      throw Error("response lost");
    });
    const op = ctx(send);
    await expect(a.provider.invoke(op, item.name)).rejects.toThrow("Invocation failed");
    await a.close();
    await expect(b.provider.invoke(op, item.name)).rejects.toThrow("Unconfirmed invocation");
    expect(send).toHaveBeenCalledTimes(1);
  });
  it.each(["clock", "manual"])(
    "releases a cancelled %s reservation before dispatch",
    async (mode) => {
      await using f = fixture();
      const { a, b, ctx } = f;
      const row = await a.provider.create(ctx(), item);
      f.advance();
      const send = vi.fn(async (_: ScheduleDelivery) => {});
      const op = ctx(send);
      const stop = new AbortController();
      // Let the actual reservation commit, cancelling while the driver awaits its result.
      const query = Client.prototype.query;
      const spy = vi.spyOn(Client.prototype, "query").mockImplementation(function (
        this: Client,
        ...args
      ) {
        const result = Reflect.apply(query, this, args);
        if (mode === "manual" ? args[0] === "COMMIT" : /claimed=true/.test(String(args[0])))
          stop.abort();
        return result;
      });
      const cancelled = { ...op, abortSignal: stop.signal };
      await expect(
        mode === "manual" ? a.provider.invoke(cancelled, item.name) : a.tick(cancelled),
      ).rejects.toMatchObject({ name: "AbortError" });
      spy.mockRestore();
      expect(send).not.toHaveBeenCalled();
      await a.close();
      if (mode === "manual") await b.provider.invoke(op, item.name);
      else await b.tick(op);
      expect(send).toHaveBeenCalledTimes(1);
      expect(send.mock.calls[0][0].occurrence.executionId).toBe(
        mode === "manual" ? `manual-${op.operationId}` : row.scheduleId,
      );
    },
  );
  it("keeps an uncertain handoff inactive after a failed completion write and replacement", async () => {
    await using f = fixture();
    const { ctx, a, b } = f;
    const db = new Client({ connectionString });
    await db.connect();
    const id = randomUUID().replaceAll("-", "");
    await a.provider.create(ctx(), { ...item, name: id });
    f.advance();
    const send = vi.fn(async () => {});
    try {
      await db.query(
        `ALTER TABLE eve_schedules.once_v1 ADD CONSTRAINT reject_${id} CHECK (name<>'${id}' OR state<>'completed') NOT VALID`,
      );
      await expect(a.tick(ctx(send))).rejects.toThrow(/^Schedule storage unavailable/);
    } finally {
      await db.query(`ALTER TABLE eve_schedules.once_v1 DROP CONSTRAINT IF EXISTS reject_${id}`);
      await db.end();
    }
    await a.close();
    await b.tick(ctx(send));
    expect(send).toHaveBeenCalledTimes(1);
    await expect(b.provider.update(ctx(), id, { expression: at(3) })).rejects.toThrow("unresolved");
    expect(await b.provider.get(ctx(), id)).toMatchObject({ state: "inactive" });
  });
  it("skips stale batch entries after another worker edits or cancels them", async () => {
    await using f = fixture();
    const { a, b, ctx } = f;
    for (const name of ["a", "b", "c"]) await a.provider.create(ctx(), { ...item, name });
    f.advance();
    const send = vi.fn(async ({ occurrence: { name } }: ScheduleDelivery) => {
      if (name === "a") {
        await b.provider.update(ctx(), "b", { expression: at(2) });
        await b.provider.delete(ctx(), "c");
      }
    });
    await a.tick(ctx(send));
    expect(send).toHaveBeenCalledTimes(1);
    f.advance(2);
    await b.tick(ctx(send));
    expect(send.mock.calls.map(([d]) => d.occurrence.name)).toEqual(["a", "b"]);
  });
  it("will not dispatch another timer after cancellation or replay the uncertain one", async () => {
    await using f = fixture();
    const { a, b, ctx } = f;
    await a.provider.create(ctx(), { ...item, name: "a" });
    await a.provider.create(ctx(), { ...item, name: "b" });
    f.advance();
    const stop = new AbortController();
    const send = vi.fn(async (_: ScheduleDelivery) => stop.abort());
    await expect(a.tick({ ...ctx(send), abortSignal: stop.signal })).rejects.toMatchObject({
      name: "AbortError",
    });
    await b.tick(ctx(send));
    expect(send.mock.calls.map(([d]) => d.occurrence.name)).toEqual(["a", "b"]);
    await expect(b.provider.enable(ctx(), "a")).rejects.toThrow("unresolved");
  });
});
