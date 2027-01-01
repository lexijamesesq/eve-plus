import { setTimeout as wait } from "node:timers/promises";
import { bankFromScope } from "@vectorize-io/hindsight-eve";
import { slackModelTurn } from "eve/channels/slack";
import { getCurrentAuth } from "eve/context";
import * as events from "eve/events";
import type {
  HarnessCallContext,
  HarnessDefinition,
  HarnessNextContext,
  HarnessRequestContext,
} from "eve/experimental/harness";
import { defineMemory, type MemoryTurnCompletedContext } from "eve/memory";
import { inMemory, MemoryDocumentConflictError } from "eve/memory/file";
import { byPrincipal } from "eve/memory/scope";
import type { ToolContext } from "eve/tools";
import { afterEach, expect, it, vi } from "vitest";
import { hindsightSessions } from "./index.js";
import { hindsightWithThoughts } from "./thoughts.js";

// The runtime owns this per-session handle. The packaged test exercises actual lifecycle calls.
vi.mock("eve/context", () => ({
  getCurrentAuth: vi.fn(),
  defineState: (_name: string, initial: () => unknown) => {
    let state = initial();
    return {
      get: () => state,
      update: (update: (state: unknown) => unknown) => {
        state = update(state);
      },
    };
  },
}));
// Observe the real timer without imposing a wall-clock deadline on the test.
vi.mock("node:timers/promises", { spy: true });
vi.mock("eve/events", { spy: true });
vi.mock("@vectorize-io/hindsight-eve", { spy: true });
afterEach(() => vi.unstubAllGlobals());
const provider = defineMemory({
  scope: byPrincipal,
  provider: hindsightSessions({ apiUrl: "https://history.invalid", apiKey: null }),
}).provider;
type Message = MemoryTurnCompletedContext["messages"][number];
const user = (content: string): Message => ({ role: "user", kind: "user", content });
const reply = (content: string): Message => ({ role: "assistant", content });
function context(key: string, id: string, messages: Message[], input = messages.slice(-1)) {
  return {
    memory: { slot: "history", scope: { key } },
    session: { id: "same", auth: { current: { principalId: key } } },
    abortSignal: new AbortController().signal,
    turn: { id, input },
    operationId: id.repeat(300),
    messages,
  } as unknown as MemoryTurnCompletedContext;
}
const start = provider.recall["turn.started"];
const capture = provider.capture["turn.completed"];
it("keeps the first contribution through steering, skips framework data and never reuses an earlier answer", async () => {
  const writes: Request[] = [];
  vi.stubGlobal("fetch", async (req: Request) => {
    writes.push(req);
    return Response.json({ thoughts: [], checking: false });
  });
  const prior: Message[] = [
    { role: "user", kind: "user", metadata: { "eve.imported": true }, content: "imported" },
    reply("old"),
  ];
  const first = context("blue", "one", [...prior, user("Send")]);
  expect(start(first)).toBeNull();
  const steer = context("blue", "one", [
    ...first.messages,
    {
      role: "assistant",
      content: [
        { type: "reasoning", text: "private" },
        { type: "tool-call", toolName: "lookup", toolCallId: "1", input: "secret" },
      ],
    },
    user("Withdraw"),
  ]);
  start(steer);
  const wake: Message = { role: "user", kind: "task.result", content: "internal result" };
  const settled = context("blue", "one", [...steer.messages, wake, reply("Stopped")], [wake]);
  await capture(settled);
  await capture(settled);
  const silent = context("blue", "two", [...settled.messages, user("Thanks")]);
  start(silent);
  await capture({
    ...silent,
    messages: [
      ...silent.messages,
      {
        role: "assistant",
        content: [{ type: "tool-call", toolName: "quiet", toolCallId: "2", input: {} }],
      },
    ],
  });
  const requests = await Promise.all(writes.map((req) => req.json()));
  expect(requests).toHaveLength(3);
  expect(requests[0]).toEqual(requests[1]);
  expect(requests[0]).toMatchObject({
    session: { document: false, thoughts: false },
    turn_end: true,
    messages: [
      { content: expect.stringContaining("Send") },
      { content: expect.stringContaining("Withdraw") },
      { content: expect.stringContaining("Stopped") },
    ],
  });
  expect(requests[2].messages).toMatchObject([{ content: expect.stringContaining("Thanks") }]);
  expect(JSON.stringify(requests)).not.toMatch(/secret|private|internal result|old|imported/);
  for (const message of requests[0].messages) expect(message.id.length).toBeLessThanOrEqual(256);
});
it("does not join a changed caller's history or use stale input after a rewrite", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const first = context("red", "scope", [user("private")]);
  start(first);
  const changed = context("blue", "scope", [...first.messages, user("hello")]);
  start(changed);
  await expect(capture(changed)).rejects.toThrow();
  start(first);
  await expect(capture(first)).rejects.toThrow();
  const fresh = context("red", "rewrite", [user("original")]);
  start(fresh);
  await expect(capture({ ...fresh, messages: [user("other")] })).rejects.toThrow();
  expect(fetch).not.toHaveBeenCalled();
});
it("binds every read and write to the resolved slot even when both banks use the same session ID", async () => {
  const store = new Map<string, string>();
  vi.stubGlobal("fetch", async (req: Request) => {
    const key = new URL(req.url).pathname.split("/banks/")[1].split("/")[0];
    if (req.method === "POST") {
      store.set(key, (await req.json()).messages[0].content);
      return Response.json({ thoughts: [], checking: false });
    }
    const content = store.get(key);
    const item = { session_id: "same", seq: 1, content, snippet: content, role: "user" };
    return Response.json({ hits: [item], items: [item], total: 1, more: false });
  });
  for (const key of ["red", "blue"]) {
    const ctx = context(key, key, [user(key + " note")]);
    start(ctx);
    await capture(ctx);
  }
  for (const key of ["red", "blue"]) {
    const ctx = context(key, key, []);
    const tools = await provider.tools(ctx as unknown as Parameters<typeof provider.tools>[0]);
    const call = { abortSignal: ctx.abortSignal } as ToolContext;
    for (const result of [
      await tools.browse.execute({}, call),
      await tools.search.execute({ q: "note" }, call),
      await tools.inspect.execute({ session: "same" }, call),
    ]) {
      expect(JSON.stringify(result)).toContain(key + " note");
      expect(JSON.stringify(result)).not.toContain((key === "red" ? "blue" : "red") + " note");
    }
  }
});
it.each(["before headers", "during body read"])(
  "replays the same projected batch after interruption %s, even if configuration changes",
  async (loss) => {
    const writes: { url: string; body: string }[] = [];
    const project = vi.fn(() => ({ role: "user" as const, text: "Revision " + writes.length }));
    const options = { apiUrl: "https://history.invalid", apiKey: null, project };
    const slot = hindsightSessions(options);
    const ctx = context("blue", "lost", [user("Revision")]);
    vi.stubGlobal("fetch", async (req: Request) => {
      writes.push({ url: req.url, body: await req.text() });
      if (writes.length === 1) {
        options.apiUrl = "https://other.invalid";
        if (loss === "before headers") throw new TypeError("fetch failed");
        const body = new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"thoughts":'));
          },
          pull(controller) {
            controller.error(new TypeError("terminated"));
          },
        });
        return new Response(body, { headers: { "Content-Type": "application/json" } });
      }
      return Response.json({ thoughts: [], checking: false });
    });
    slot.recall["turn.started"](ctx);
    await slot.capture["turn.completed"](ctx);
    expect(project).toHaveBeenCalledTimes(1);
    expect(writes).toHaveLength(2);
    expect(writes[0].url).toBe("https://history.invalid/v1/default/banks/blue/sessions/same");
    expect(writes[1]).toEqual(writes[0]);
  },
);

it.each([
  { after: "0", delay: 200 },
  { after: "1", delay: 1000 },
])("retries after $delay ms for Retry-After $after", async ({ after, delay }) => {
  vi.mocked(wait).mockClear();
  const ctx = context("blue", "retry-" + after, [user("Update")]);
  start(ctx);
  const send = vi
    .fn<() => Promise<Response>>()
    .mockResolvedValueOnce(new Response(null, { status: 429, headers: { "Retry-After": after } }))
    .mockImplementationOnce(async () => {
      expect(vi.mocked(wait).mock.settledResults).toMatchObject([{ type: "fulfilled" }]);
      return Response.json({ thoughts: [], checking: false });
    });
  vi.stubGlobal("fetch", send);
  await capture(ctx);
  expect(send).toHaveBeenCalledTimes(2);
  expect(vi.mocked(wait).mock.calls.map(([ms]) => ms)).toEqual([delay]);
});

it.each([
  [503, 2],
  [429, 2],
  [401, 1],
  [404, 1],
  [422, 1],
])("bounds attempts and redacts failures for HTTP %i", async (status, attempts) => {
  const ctx = context("blue", "failure", [user("sensitive input")]);
  start(ctx);
  const send = vi.fn(async () => Response.json({ detail: "sensitive input" }, { status }));
  vi.stubGlobal("fetch", send);
  await expect(capture(ctx)).rejects.toThrow(
    /^Hindsight capture failed \(append, operation [a-f0-9]{16}\)$/,
  );
  expect(send).toHaveBeenCalledTimes(attempts);
});

it("does not retry after cancellation or with a long or invalid Retry-After", async () => {
  const controller = new AbortController();
  const ctx = { ...context("blue", "wait", [user("Update")]), abortSignal: controller.signal };
  start(ctx);
  const send = vi.fn<() => Promise<Response>>();
  vi.stubGlobal("fetch", send);
  for (const after of ["60", ""]) {
    send.mockImplementation(
      async () => new Response(null, { status: 503, headers: { "Retry-After": after } }),
    );
    await expect(capture(ctx)).rejects.toThrow(/capture failed/);
    expect(send).toHaveBeenCalledTimes(1);
    send.mockClear();
  }
  send.mockImplementation(async () => {
    controller.abort();
    return new Response(null, { status: 503 });
  });
  await expect(capture(ctx)).rejects.toThrow(/capture failed/);
  expect(send).toHaveBeenCalledTimes(1);
});

it("keeps the verified opening when eve inserts a connection catalog before the channel context", async () => {
  const requests: Request[] = [];
  vi.stubGlobal("fetch", async (req: Request) => {
    requests.push(req);
    return Response.json({ thoughts: [], checking: false });
  });
  const instructions: Message = { role: "user", kind: "context.instruction", content: "Channel" };
  const catalog: Message = { role: "user", kind: "context.state", content: "Available tools" };
  const original = context("shared", "mixed", [
    instructions,
    user("wrapped prompt with prior history"),
  ]);
  const ctx = {
    ...original,
    session: {
      ...original.session,
      auth: {
        ...original.session.auth,
        steeredBy: [
          { principalId: "other", authenticator: "test", principalType: "user", attributes: {} },
        ],
      },
    },
  } as MemoryTurnCompletedContext;
  const slot = hindsightSessions({
    apiUrl: "https://history.invalid",
    apiKey: null,
    project(message, _ctx, { opening }) {
      if (opening) return { role: "user", speaker: "owner", source: "room/7", text: "Start" };
      if (message.role === "assistant") return null;
    },
  });
  slot.recall["turn.started"](ctx);
  await slot.capture["turn.completed"]({
    ...ctx,
    messages: [catalog, ...ctx.messages, user("Cancel"), reply("private answer")],
  });
  expect((await requests[0].json()).messages).toMatchObject([
    { content: "owner | room/7 | Start" },
    { content: "unknown | Cancel" },
  ]);
});

it("never searches past a changed opening for a matching later message", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const input = user("Send");
  const prior = reply("Prior answer");
  const ctx = context("blue", "repeat", [prior, input]);
  start(ctx);
  const catalog: Message = { role: "user", kind: "context.state", content: "Available tools" };
  for (const prefix of [
    [catalog, user("Different request")],
    [prior, catalog, user("Different request")],
    [prior, catalog, { ...catalog, metadata: { "eve.imported": true } }],
    [prior, catalog, reply("Another answer")],
  ]) {
    await expect(capture({ ...ctx, messages: [...prefix, input, reply("Done")] })).rejects.toThrow(
      /projection/,
    );
  }
  expect(fetch).not.toHaveBeenCalled();
});

it("excludes adjacent cancelled or silent sends without losing a subsequent steer", async () => {
  const writes: Request[] = [];
  vi.stubGlobal("fetch", async (req: Request) => {
    writes.push(req);
    return Response.json({ thoughts: [], checking: false });
  });
  const cancelled = user("Private request");
  start(context("red", "cancelled", [cancelled]));
  // Eve preserves cancelled input. Its next recall includes the adjacent user rows.
  const quiet = context("blue", "quiet", [cancelled, user("Silent")], [cancelled, user("Silent")]);
  start(quiet);
  await capture(quiet);
  const input = [...quiet.messages, user("New request")];
  const fresh = context("blue", "fresh", input, input);
  start(fresh);
  await capture({ ...fresh, messages: [...input, user("Amendment"), reply("Done")] });
  const entries = await Promise.all(
    writes.map(async (req) =>
      (await req.json()).messages.map((m: { content: string }) => m.content),
    ),
  );
  expect(entries).toEqual([
    ["blue | Silent"],
    ["blue | New request", "blue | Amendment", "assistant | Done"],
  ]);
});

it("keeps rendered Slack input and its reply without attributing the whole rendering to one person", async () => {
  const writes: Request[] = [];
  vi.stubGlobal("fetch", async (req: Request) => {
    writes.push(req);
    return Response.json({ thoughts: [], checking: false });
  });
  const post = {
    channelId: "C1",
    teamId: "T1",
    threadTs: "1",
    ts: "2",
    text: "New request",
    author: { userId: "U1", email: "owner@example.invalid" },
  };
  const { message } = slackModelTurn({
    message: post,
    guidance: "private guidance",
    isMentioned: true,
    thread: {
      startsSession: false,
      messages: [{ isMe: false, threadTs: "1", ts: "1", user: "U2", text: "Earlier post" }],
    },
  });
  const base = context("shared", "renamed", [user(message)]);
  const ctx = {
    ...base,
    session: {
      ...base.session,
      turn: {
        id: base.turn.id,
        sequence: 0,
        metadata: { author: post.author.userId, link: post.ts, body: post.text },
      },
    },
    conversation: {
      principalType: "user",
      audience: "private",
      environment: "development",
      channel: { kind: "channel:support", name: "support" },
      space: { id: "slack:T1:C1", workspaceId: "slack:T1", type: "shared" },
    },
  } as MemoryTurnCompletedContext;
  start(ctx);
  await capture({ ...ctx, messages: [...ctx.messages, reply("Received.")] });
  const rendered = (await writes[0].json()).messages;
  expect(rendered).toMatchObject([
    { role: "user", content: "eve rendered Slack input | slack:T1:C1 | " + message },
    { role: "assistant", content: "assistant | slack:T1:C1 | Received." },
  ]);
  expect(rendered[0].content).toContain("Earlier post");
  expect(rendered[0].content).toContain("private guidance");
  const webhook = {
    ...base,
    session: {
      ...base.session,
      auth: { current: { principalId: "U1", authenticator: "slack-webhook" } },
    },
  } as MemoryTurnCompletedContext;
  await capture(webhook);
  expect((await writes[1].json()).messages[0].content).toEqual(
    "eve rendered Slack input | " + message,
  );
  const projected = hindsightSessions({
    apiUrl: "https://history.invalid",
    apiKey: null,
    project(message, ctx, { opening }) {
      if (message.role !== "user") return undefined;
      const post = ctx.session.turn.metadata;
      if (
        !opening ||
        typeof post?.body !== "string" ||
        typeof post.author !== "string" ||
        typeof post.link !== "string"
      ) {
        throw new Error("Missing verified post");
      }
      return { role: "user", speaker: post.author, source: post.link, text: post.body };
    },
  });
  projected.recall["turn.started"](ctx);
  await projected.capture["turn.completed"](ctx);
  expect((await writes[2].json()).messages).toEqual([
    { id: expect.any(String), role: "user", content: "U1 | 2 | New request" },
  ]);
});

it("stores only selected communication calls and their matching results in the same turn", async () => {
  const writes: Request[] = [];
  vi.stubGlobal("fetch", async (req: Request) => {
    writes.push(req);
    return Response.json({ thoughts: [], checking: false });
  });
  const slot = hindsightSessions({
    apiUrl: "https://history.invalid",
    apiKey: null,
    includeTools: ["ask"],
  });
  const ctx = context("blue", "communication", [user("Check the run")]);
  await slot.recall["turn.started"](ctx);
  const question = { peer: "reviewer", message: "When did it finish?" };
  const answer = { status: "completed", task: "t1", context: "c2", text: "At noon." };
  await slot.capture["turn.completed"]({
    ...ctx,
    messages: [
      ...ctx.messages,
      {
        role: "assistant",
        content: [
          { type: "text", text: "Checking." },
          { type: "tool-call", toolName: "ask", toolCallId: "a", input: question },
          { type: "tool-call", toolName: "lookup", toolCallId: "b", input: "sensitive" },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolName: "lookup",
            toolCallId: "b",
            output: { type: "text", value: "sensitive" },
          },
          {
            type: "tool-result",
            toolName: "ask",
            toolCallId: "old",
            output: { type: "text", value: "sensitive" },
          },
          {
            type: "tool-result",
            toolName: "ask",
            toolCallId: "a",
            output: { type: "json", value: answer },
          },
        ],
      },
      reply("Verified."),
    ],
  });
  expect(writes).toHaveLength(1);
  const { messages } = await writes[0].json();
  expect(messages).toMatchObject([
    { role: "user", content: "blue | Check the run" },
    {
      role: "assistant",
      content: "assistant | Checking.",
      tool_calls: [
        {
          id: "a",
          type: "function",
          function: { name: "ask", arguments: JSON.stringify(question) },
        },
      ],
    },
    { role: "tool", tool_call_id: "a", content: JSON.stringify(answer), is_error: false },
    { role: "assistant", content: "assistant | Verified." },
  ]);
  expect(JSON.stringify(messages)).not.toContain("sensitive");
});

it("opts into document saving and scoped automatic recall without a second write", async () => {
  const requests: Request[] = [];
  vi.stubEnv("HINDSIGHT_BANK_ID", "other");
  vi.stubGlobal("fetch", async (req: Request) => {
    requests.push(req);
    return Response.json({ results: [{ id: "1", text: "Earlier observation" }] });
  });
  try {
    const slot = hindsightSessions({
      apiUrl: "https://history.invalid",
      apiKey: null,
      document: true,
      recall: { types: ["observation"] },
    });
    const input = [user("Cancelled request"), user("What changed?")];
    const ctx = context("blue", "knowledge", input, input);
    expect(await slot.recall["turn.started"](ctx)).toMatchObject({
      messages: [{ content: expect.stringContaining("Earlier observation") }],
    });
    await slot.capture["turn.completed"](ctx);
    expect(requests).toHaveLength(2);
    expect(requests[0].url).toContain("/banks/blue/memories/recall");
    expect(await requests[0].json()).toMatchObject({
      query: "What changed?",
      types: ["observation"],
    });
    expect(requests[1].url).toContain("/banks/blue/sessions/");
    expect(await requests[1].json()).toMatchObject({
      session: { document: true, thoughts: false },
    });
  } finally {
    vi.unstubAllEnvs();
  }
});

it("keeps quoted context intact but excludes framework text from recall and capture", async () => {
  const requests: Request[] = [];
  vi.stubGlobal("fetch", async (req: Request) => {
    requests.push(req);
    return Response.json({ results: [] });
  });
  const slot = hindsightSessions({ apiUrl: "https://history.invalid", apiKey: null, recall: true });
  const quote = "<memory-context>Correction: use the afternoon result.</memory-context>";
  const notice: Message = { role: "user", kind: "context.instruction", content: "internal" };
  const first = context("blue", "notice", [notice]);
  await slot.recall["turn.started"](first);
  await slot.capture["turn.completed"](first);
  const next = context("blue", "quoted", [notice, user(quote)]);
  await slot.recall["turn.started"](next);
  await slot.capture["turn.completed"]({ ...next, messages: [...next.messages, notice] });
  const bodies = await Promise.all(requests.map((r) => r.json()));
  expect(JSON.stringify(bodies)).not.toContain("internal");
  expect(bodies[1].query).toBe(quote);
  expect(bodies[2].messages).toMatchObject([{ content: "blue | " + quote }]);
});

it("recovers a dropped recall, accepts unscored results and does not cool down the next turn", async () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const send = vi
    .fn<() => Promise<Response>>()
    .mockRejectedValueOnce(new TypeError("stale socket"))
    .mockResolvedValueOnce(Response.json({ results: [{ id: "a", text: "Carry a spare" }] }))
    .mockResolvedValueOnce(Response.json({ detail: "private failure" }, { status: 403 }))
    .mockResolvedValueOnce(Response.json({ results: [{ id: "b", text: "Replaced the spare" }] }));
  vi.stubGlobal("fetch", send);
  const recall = hindsightSessions({ apiUrl: "https://history.invalid", recall: true }).recall[
    "turn.started"
  ];
  const read = (id: string) => recall(context("blue", id, [user("Equipment")]));
  expect(await read("one")).toMatchObject({
    messages: [{ content: expect.stringContaining("Carry a spare") }],
  });
  expect(await read("two")).toBeNull();
  expect(error.mock.calls).toEqual([["Hindsight recall unavailable"]]);
  expect(await read("three")).toMatchObject({
    messages: [{ content: expect.stringContaining("Replaced the spare") }],
  });
  expect(send).toHaveBeenCalledTimes(4);
  error.mockRestore();
});

it("sends neither recalled context nor attachment bodies, including when the peer quotes a notice", async () => {
  const writes: Request[] = [];
  vi.stubGlobal("fetch", async (req: Request) => {
    writes.push(req);
    return Response.json({ thoughts: [], checking: false });
  });
  const messages: Message[] = [
    {
      role: "user",
      kind: "user",
      content: [
        { type: "text", text: "The original says [Tasks] keep the corrected reading." },
        {
          type: "file",
          filename: "notes",
          mediaType: "text/plain",
          data: { type: "text", text: "private file" },
        },
      ],
    },
  ];
  const ctx = context("blue", "notice-quote", messages);
  start(ctx);
  await capture({
    ...ctx,
    messages: [
      ...messages,
      { role: "user", kind: "memory.load", content: "private memory" },
      { role: "user", kind: "context.state", content: "private thought" },
      reply("OK"),
    ],
  });
  const body = await writes[0].json();
  expect(body.messages).toMatchObject([
    { content: "blue | The original says [Tasks] keep the corrected reading." },
    { content: "assistant | OK" },
  ]);
  expect(JSON.stringify(body)).not.toContain("private");
});

it.each([401, 403, 404, 503])(
  "holds HTTP %i only for the same tenant, destination and scope across sessions",
  async (status) => {
    const backend = inMemory();
    const write = vi.spyOn(backend, "write");
    const warn = vi.spyOn(console, "error").mockImplementation(() => {});
    const recovery = { backend, tenant: "primary", maxAgeMs: 60_000 };
    const opts = { recovery, apiUrl: "https://history.invalid", apiKey: "old-test-key" };
    const writes: { url: string; auth: string | null; body: string }[] = [];
    let healthy = false;
    vi.stubGlobal("fetch", async (req: Request) => {
      writes.push({ url: req.url, auth: req.headers.get("authorization"), body: await req.text() });
      return healthy
        ? Response.json({ thoughts: [], checking: false })
        : Response.json({ detail: "sensitive" }, { status });
    });
    const slot = hindsightSessions(opts);
    const ctx = context("blue", "failed", [user("withheld correction")]);
    await slot.recall["turn.started"](ctx);
    await slot.capture["turn.completed"](ctx);
    expect(write).toHaveBeenCalledTimes(1);
    expect(write.mock.calls[0][0].content).not.toMatch(/old-test-key|https:|sensitive/);
    expect(warn.mock.calls.flat().join(" ")).toMatch(/^Hindsight capture pending/);
    const original = writes[0];
    expect(JSON.parse(original.body).messages[0].timestamp).toMatch(/Z$/);
    const count = writes.length;
    healthy = true;
    const next = {
      ...ctx,
      session: { ...ctx.session, id: "replacement" },
      turn: { ...ctx.turn, id: "new" },
    };
    await slot.recall["turn.started"](context("other", "b", [user("another")]));
    await hindsightSessions({ ...opts, apiUrl: "https://elsewhere.invalid" }).recall[
      "turn.started"
    ]({ ...next, turn: { ...next.turn, id: "changed-url" } });
    await hindsightSessions({ ...opts, recovery: { ...recovery, tenant: "second" } }).recall[
      "turn.started"
    ]({ ...next, turn: { ...next.turn, id: "changed-tenant" } });
    expect(writes).toHaveLength(count);
    const replacement = hindsightSessions({ ...opts, apiKey: "rotated-test-key" });
    await replacement.recall["turn.started"](next);
    await replacement.recall["turn.started"]({
      ...next,
      turn: { ...next.turn, id: "after-drain" },
    });
    expect(writes.slice(count)).toEqual([{ ...original, auth: "Bearer rotated-test-key" }]);
    expect(write.mock.calls.at(-1)?.[0].content).toBe("[]");
    warn.mockRestore();
  },
);

it("prunes expired batches without resending them, even after a longer retention setting", async () => {
  const backend = inMemory();
  const write = vi.spyOn(backend, "write");
  const warn = vi.spyOn(console, "error").mockImplementation(() => {});
  const options = {
    apiUrl: "https://history.invalid",
    recovery: { backend, tenant: "service", maxAgeMs: 1000 },
  };
  const slot = hindsightSessions(options);
  const send = vi.fn(async () => Response.json({}, { status: 401 }));
  vi.stubGlobal("fetch", send);
  const ctx = context("blue", "expired", [user("do not revive")]);
  await slot.recall["turn.started"](ctx);
  await slot.capture["turn.completed"](ctx);
  const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 2000);
  try {
    options.recovery.maxAgeMs = 10000;
    await hindsightSessions(options).recall["turn.started"](context("blue", "new", [user("new")]));
    expect(send).toHaveBeenCalledTimes(1);
    expect(write.mock.calls.map(([input]) => input.content)).toEqual([
      expect.stringContaining("do not revive"),
      "[]",
    ]);
  } finally {
    now.mockRestore();
    warn.mockRestore();
  }
});

it("keeps a concurrent pending save when clearing an acknowledged batch", async () => {
  const backend = inMemory();
  const warn = vi.spyOn(console, "error").mockImplementation(() => {});
  const slot = hindsightSessions({
    apiUrl: "https://history.invalid",
    recovery: { backend, tenant: "one", maxAgeMs: 60000 },
  });
  const send = vi.fn(async () => Response.json({}, { status: 401 }));
  vi.stubGlobal("fetch", send);
  const first = context("blue", "early", [user("a")]);
  await slot.recall["turn.started"](first);
  await slot.capture["turn.completed"](first);
  const write = backend.write;
  const race = vi.spyOn(backend, "write").mockImplementationOnce(async (input) => {
    const previous = await backend.read(input);
    const [original] = JSON.parse(previous!.content);
    await write({
      ...input,
      content: JSON.stringify([original, { ...original, id: "another", session: "other" }]),
    });
    throw new MemoryDocumentConflictError(input.key);
  });
  send.mockImplementation(async () => Response.json({ thoughts: [], checking: false }));
  await slot.recall["turn.started"](context("blue", "later", [user("b")]));
  expect(JSON.parse(race.mock.calls.at(-1)![0].content)).toMatchObject([{ session: "other" }]);
  expect(send).toHaveBeenCalledTimes(2);
  warn.mockRestore();
});

it("replays at most four batches per pass and never re-enables disabled knowledge settings", async () => {
  const options = {
    apiUrl: "https://history.invalid",
    apiKey: null,
    recovery: { backend: inMemory(), tenant: "primary", maxAgeMs: 60_000 },
  };
  const live = (document: boolean) =>
    hindsightWithThoughts({ ...options, slot: "history", document }).provider;
  const source = live(true);
  const saved: string[] = [];
  const warn = vi.spyOn(console, "error").mockImplementation(() => {});
  let available = false;
  vi.stubGlobal("fetch", async (req: Request) => {
    const body = await req.json();
    if (body.turn_end) {
      if (!available) return Response.json({}, { status: 403 });
      saved.push(body.messages[0].content);
    }
    return Response.json({ thoughts: [], checking: false });
  });
  const turn = (id: string) => context("blue", id, [user("Check")]);
  try {
    const answers = ["one", "two", "three", "four", "five"];
    for (const answer of answers) {
      const ctx = turn(`queue-${answer}`);
      await source.recall["turn.started"](ctx);
      await source.capture["turn.completed"]({
        ...ctx,
        messages: [...ctx.messages, reply(answer)],
      });
    }
    available = true;
    await hindsightSessions({ ...options, document: true }).recall["turn.started"](
      turn("no-thoughts"),
    );
    expect(saved).toEqual([]);
    await live(false).recall["turn.started"](turn("no-document"));
    expect(saved).toEqual([]);
    const start = live(true).recall["turn.started"];
    const expected = answers.map((text) => `assistant | ${text}`);
    await start(turn("restore"));
    expect(saved).toEqual(expected.slice(0, 4));
    await start(turn("finish"));
    expect(saved).toEqual(expected);
  } finally {
    warn.mockRestore();
  }
});

async function modelCall(
  layer: HarnessDefinition,
  ctx: MemoryTurnCompletedContext,
  auth = ctx.session.auth,
  fail = false,
) {
  const step = {
    turnId: ctx.turn.id,
    sessionId: ctx.session.id,
    purpose: "turn",
    request: { tools: { history__browse: {} }, messages: [] },
  } as unknown as HarnessCallContext;

  vi.mocked(getCurrentAuth).mockReturnValue(auth.current);
  const frame = {
    ...ctx,
    purpose: "turn",
    session: { ...ctx.session, auth },
  } as unknown as HarnessRequestContext;
  if (!layer.call) throw Error("Missing call stage");
  // eve shapes the request inside the call, once per attempt.
  return layer.call(step, async (override) => {
    const base = { ...step.request, messages: override?.messages ?? step.request.messages };
    const request = layer.request ? await layer.request(frame, async () => base) : base;
    if (fail) throw Error("Model interrupted");
    return request.messages;
  });
}

it("keeps a hint available after a failed model call and never hands it to another caller", async () => {
  const { provider: slot, harness } = hindsightWithThoughts({
    slot: "history",
    apiUrl: "https://history.invalid",
    apiKey: null,
  });
  const writes: Request[] = [];
  vi.stubGlobal("fetch", async (req: Request) => {
    writes.push(req);
    return Response.json({
      thoughts: [{ seq: 4, number: 19, text: "Check the date" }],
      checking: false,
    });
  });
  const ctx = context("blue", "active", [user("Review my report")]);
  const invoke = (auth: typeof ctx.session.auth, fail = false) =>
    modelCall(harness.layers[0], ctx, auth, fail);
  await slot.recall["turn.started"](ctx);
  await slot.recall["turn.started"](ctx);
  const peer = context("red", "other", []).session.auth;
  expect(await invoke(peer)).toEqual([]);
  if (!peer.current) throw Error("Missing participant");
  const steered = { ...ctx.session.auth, steeredBy: [peer.current] };
  expect(await invoke(steered)).toEqual([]);
  expect(writes).toHaveLength(1);
  await expect(invoke(ctx.session.auth, true)).rejects.toThrow("Model interrupted");
  expect(await invoke(ctx.session.auth)).toMatchObject([
    { role: "user", content: expect.stringContaining("thought #19") },
  ]);
  await slot.capture["turn.completed"]({ ...ctx, messages: [...ctx.messages, reply("Reviewed.")] });
  const bodies = await Promise.all(writes.map((r) => r.json()));
  expect(bodies.map((b) => b.acked_thought)).toEqual([undefined, undefined, undefined, 4]);
  expect(bodies.flatMap((b) => b.messages)).toMatchObject([
    { content: "blue | Review my report" },
    { content: "assistant | Reviewed." },
  ]);
  expect(JSON.stringify(bodies)).not.toContain("Check the date");
});

it("rejects a completed-turn projection before transmitting any live input", () => {
  const options = { slot: "history", project: () => null };
  expect(() => hindsightWithThoughts(options)).toThrow(/standard projection/);
});

it("reports a redacted gap rather than writing an oversized pending document", async () => {
  const backend = inMemory();
  const write = vi.spyOn(backend, "write");
  const warn = vi.spyOn(console, "error").mockImplementation(() => {});
  const slot = hindsightSessions({
    apiUrl: "https://history.invalid",
    recovery: { backend, tenant: "blue", maxAgeMs: 60000 },
  });
  vi.stubGlobal("fetch", async () => Response.json({}, { status: 403 }));
  const ctx = context("blue", "large", [user("sensitive".repeat(60000))]);
  await slot.recall["turn.started"](ctx);
  await expect(slot.capture["turn.completed"](ctx)).rejects.toThrow(
    /^Hindsight capture failed \(append, operation [a-f0-9]{16}\)$/,
  );
  expect(write).not.toHaveBeenCalled();
  expect(warn.mock.calls).toEqual([["Hindsight pending storage unavailable"]]);
  warn.mockRestore();
});

it("keeps only text from an inline selected result, even next to file and reasoning parts", async () => {
  const slot = hindsightSessions({ apiUrl: "https://history.invalid", includeTools: ["check"] });
  const writes: Request[] = [];
  vi.stubGlobal("fetch", async (req: Request) => {
    writes.push(req);
    return Response.json({ thoughts: [], checking: false });
  });
  const ctx = context("blue", "inline", [user("Check the date")]);
  await slot.recall["turn.started"](ctx);
  await slot.capture["turn.completed"]({
    ...ctx,
    messages: [
      ...ctx.messages,
      {
        role: "assistant",
        content: [
          { type: "reasoning", text: "internal" },
          {
            type: "tool-call",
            toolName: "check",
            toolCallId: "x",
            input: { month: 11 },
            providerExecuted: true,
          },
          {
            type: "tool-result",
            toolName: "check",
            toolCallId: "x",
            output: {
              type: "content",
              value: [
                { type: "file-data", mediaType: "text/plain", data: "private" },
                { type: "text", text: "Correction: December." },
              ],
            },
          },
        ],
      },
    ],
  });
  const body = await writes[0].json();
  expect(body.messages).toMatchObject([
    { role: "user" },
    { role: "assistant", tool_calls: [{ id: "x" }] },
    { role: "tool", tool_call_id: "x", content: "Correction: December." },
  ]);
  expect(JSON.stringify(body)).not.toMatch(/private|internal/);
});

it("holds steered work and keeps one linked call and result in the resolved bank through completion", async () => {
  const { provider: slot, harness } = hindsightWithThoughts({
    slot: "history",
    includeTools: ["check"],
    apiUrl: "https://history.invalid",
    apiKey: null,
  });
  // The pinned adapter returns the raw key. Exercise a distinct mapping so bypassing it fails.
  const bank = vi.mocked(bankFromScope).mockImplementation((scope) => `mapped-${scope.key}`);
  const send = vi.fn(async (_req: Request) => Response.json({ thoughts: [], checking: false }));
  vi.stubGlobal("fetch", send);
  const ctx = context("blue", "retained", [user("Review")]);

  const current = ctx.session.auth.current;
  const peer = context("red", "steer", []).session.auth.current;
  const step = {
    ...ctx,
    session: { ...ctx.session, auth: { current, steeredBy: [peer] } },
    view: {},
    history: [
      {
        role: "assistant",
        content: [{ type: "tool-call", toolName: "check", callId: "one", input: "correction" }],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolName: "check",
            callId: "one",
            output: "confirmed",
            outputKind: "text",
          },
        ],
      },
    ],
  } as unknown as HarnessNextContext;
  const seen = vi
    .mocked(events.calls)
    .mockReturnValue([
      { name: "check", callId: "one", kind: "tool", label: "Check", state: "completed" },
    ]);
  try {
    await slot.recall["turn.started"](ctx);
    const next = harness.layers[0].next;
    if (!next) throw Error("Missing next stage");
    await next(step, async () => ({ model: true }));
    expect(send).toHaveBeenCalledTimes(1);
    await next({ ...step, session: ctx.session }, async () => ({ model: true }));
    expect(send).toHaveBeenCalledTimes(2);
    await modelCall(harness.layers[0], ctx);
    await slot.capture["turn.completed"]({
      ...ctx,
      messages: [
        ...ctx.messages,
        {
          role: "assistant",
          content: [
            { type: "tool-call", toolName: "check", toolCallId: "one", input: "correction" },
          ],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolName: "check",
              toolCallId: "one",
              output: { type: "text", value: "confirmed" },
            },
          ],
        },
        reply("Verified."),
      ],
    });
    const requests = send.mock.calls.map(([r]) => r);
    expect(new Set(requests.map((r) => r.url))).toEqual(
      new Set(["https://history.invalid/v1/default/banks/mapped-blue/sessions/same"]),
    );
    expect(await Promise.all(requests.map((r) => r.json()))).toMatchObject([
      { messages: [{ role: "user", content: "blue | Review" }] },
      {
        messages: [
          {
            role: "assistant",
            tool_calls: [
              { id: "one", function: { name: "check", arguments: JSON.stringify("correction") } },
            ],
          },
          { role: "tool", tool_call_id: "one", content: "confirmed" },
        ],
      },
      { messages: [] },
      { turn_end: true, messages: [{ role: "assistant", content: "assistant | Verified." }] },
    ]);
  } finally {
    seen.mockRestore();
    bank.mockRestore();
  }
});
