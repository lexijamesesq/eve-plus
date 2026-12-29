import type { MemoryToolsContext } from "eve/memory";
import type { ToolContext } from "eve/tools";
import { afterEach, expect, it, vi } from "vitest";
import { hindsightSessions } from "./index.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
const context = (key: string) =>
  ({ memory: { scope: { key } }, abortSignal: new AbortController().signal }) as MemoryToolsContext;
const tool = { abortSignal: new AbortController().signal } as ToolContext;

it("mounts without credentials and distinguishes first use, no matches, interruption and failure", async () => {
  vi.stubEnv("HINDSIGHT_API_KEY", undefined);
  vi.stubEnv("HINDSIGHT_API_URL", undefined);
  const { browse } = await hindsightSessions().tools(context("fresh"));
  expect(await browse.execute({}, tool)).toMatchObject({ status: "unavailable" });
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ detail: "unknown bank" }, { status: 404 }))
    .mockResolvedValueOnce(Response.json({ hits: [], more: false }))
    .mockRejectedValue(new Error("private exception"));
  vi.stubGlobal("fetch", fetch);
  const { search } = await hindsightSessions({
    apiUrl: "https://history.invalid",
    apiKey: null,
  }).tools(context("fresh"));
  expect(await search.execute({ q: "open" }, tool)).toMatchObject({ status: "missing_bank" });
  expect(await search.execute({ q: "open" }, tool)).toMatchObject({ status: "ok", hits: [] });
  expect(await search.execute({ q: "open" }, tool)).toEqual({ status: "unavailable" });
  expect(
    await search.execute({ q: "open" }, { abortSignal: AbortSignal.abort() } as ToolContext),
  ).toEqual({ status: "interrupted" });
});

it("keeps evidence when one preview expires and exposes page boundaries", async () => {
  const provider = hindsightSessions({ apiUrl: "https://history.invalid", apiKey: null });
  const { browse, inspect, search } = await provider.tools(context("board"));
  const session = "report";
  const note = {
    role: "user",
    at: "2026-05-01T00:00:00Z",
    content: "Rae | note-17 | " + "x".repeat(1783) + "🟠".repeat(2010) + " Correction: wait.",
  };
  let expired = false;
  const fetch = vi.fn(async (request: Request) => {
    const url = new URL(request.url);
    const path = url.pathname;
    if (path.endsWith("/sessions"))
      return Response.json({
        items: expired
          ? [{ session_id: session }]
          : [{ session_id: session }, { session_id: "lost" }],
        total: 4,
      });
    if (path.endsWith("/search"))
      return Response.json({
        hits: [{ session_id: session, seq: 2, snippet: "match", role: note.role, at: note.at }],
        more: true,
      });
    if (path.endsWith("/lost/turns")) return Response.json({}, { status: 404 });
    if (path.endsWith("/gap/turns"))
      return Response.json({
        items: [
          { ...note, seq: 1, content: "Begin" },
          { ...note, seq: 3, content: "Withdrawn." },
        ],
        more: false,
      });
    if (expired)
      return Response.json({ items: [{ ...note, seq: 7, content: "Withdrawn." }], more: false });
    const from = Number(url.searchParams.get("from_seq"));
    return Response.json({
      items: [{ ...note, seq: from, content: from === 3 ? "Withdrawn." : note.content }],
      more: from < 3,
    });
  });
  vi.stubGlobal("fetch", fetch);
  expect(await browse.execute({ offset: 1, limit: 2 }, tool)).toMatchObject({
    status: "partial",
    nextOffset: 3,
    sessions: [{ session, preview: { truncated: true } }, { preview: null }],
  });
  expect(await search.execute({ q: "match", session }, tool)).toMatchObject({
    hits: [{ seq: 2, beginning: { text: expect.stringContaining("Rae") } }],
    more: true,
  });
  const first = await inspect.execute({ session, from: 2, limit: 1 }, tool);
  expect(first).toMatchObject({
    items: [{ seq: 2, truncated: true }],
    nextFrom: 2,
    nextOffset: 1800,
  });
  expect(JSON.stringify(first)).not.toContain(note.content);
  const middle = await inspect.execute({ session, from: 2, offset: 1800 }, tool);
  expect(middle).toMatchObject({ nextFrom: 2, nextOffset: 3600 });
  const end = await inspect.execute({ session, from: 2, offset: 3600 }, tool);
  expect(end).toMatchObject({ nextFrom: 3, nextOffset: 0 });
  const pages = [first, middle, end].map((part) =>
    "items" in part && Array.isArray(part.items) ? part.items[0].text : "",
  );
  expect(pages.join("")).toEqual(note.content);
  expect(await inspect.execute({ session, from: 3 }, tool)).toMatchObject({
    items: [{ text: "Withdrawn." }],
    nextFrom: null,
  });

  expect(await inspect.execute({ session: "lost" }, tool)).toEqual({ status: "missing_session" });
  expect(await inspect.execute({ session: "gap" }, tool)).toMatchObject({
    status: "partial",
    items: [{ seq: 1 }, { seq: 3, text: "Withdrawn." }],
  });

  expired = true;
  expect(await inspect.execute({ session, from: 2, offset: 1800 }, tool)).toMatchObject({
    status: "partial",
    items: [{ seq: 7, text: "Withdrawn." }],
  });
  expect(await browse.execute({}, tool)).toMatchObject({
    status: "partial",
    sessions: [{ session, preview: { seq: 7, text: "Withdrawn." } }],
  });
  expect(await search.execute({ q: "match" }, tool)).toMatchObject({
    status: "partial",
    hits: [{ seq: 2, beginning: null }],
  });
});
