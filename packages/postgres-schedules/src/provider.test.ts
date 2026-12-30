import { expect, it } from "vitest";
import { postgresSchedules } from "./index.js";

const { provider, tick } = postgresSchedules({ connectionString: undefined });
it("accepts eve's UTC forms and rejects ambiguous or unsupported timing before storage", () => {
  for (const at of ["2028-02-29T04:00", "2028-02-29T04:00:00"]) {
    expect(() => provider.validateExpression?.({ type: "single", at })).not.toThrow();
  }
  for (const at of [
    "2027-02-29T04:00",
    "2027-09-03T03:00:59",
    "2027-09-03T03:00Z",
    "2027-01-01T24:00",
  ]) {
    expect(() => provider.validateExpression?.({ type: "single", at })).toThrow("Invalid");
  }
  expect(() =>
    provider.validateExpression?.({
      type: "single",
      at: "2027-09-03T03:00",
      timezone: "Asia/Tokyo",
    }),
  ).toThrow("UTC");
  expect(() => provider.validateExpression?.({ type: "cron", cron: "* * * * *" })).toThrow("delay");
});
it("requires an authorized list from the same provider and never falls back to ambient pg settings", async () => {
  await expect(tick({ list: async () => ({ data: [], cursor: null }) })).rejects.toThrow("bound");
  const ctx = {
    target: { key: "test" },
    collection: "reminders",
    namespace: "one",
    operationId: "one",
    abortSignal: new AbortController().signal,
  };
  await expect(provider.get(ctx, "test")).rejects.toThrow("Missing schedule database");
  await expect(
    provider.get({ ...ctx, abortSignal: AbortSignal.abort() }, "test"),
  ).rejects.toMatchObject({ name: "AbortError" });
});
