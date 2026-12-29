import { setTimeout as wait } from "node:timers/promises";
import { slackModelTurn } from "eve/channels/slack";
import { defineMemory, type MemoryTurnCompletedContext } from "eve/memory";
import { byPrincipal } from "eve/memory/scope";
import type { ToolContext } from "eve/tools";
import { afterEach, expect, it, vi } from "vitest";
import { hindsightSessions } from "./index.js";

// The runtime owns this per-session handle. The packaged test exercises actual lifecycle calls.
vi.mock("eve/context", () => ({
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

it("projects only the verified opening post and labels a mixed steer without guessing", async () => {
  const requests: Request[] = [];
  vi.stubGlobal("fetch", async (req: Request) => {
    requests.push(req);
    return Response.json({ thoughts: [], checking: false });
  });
  const original = context("shared", "mixed", [user("wrapped prompt with prior history")]);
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
    messages: [...ctx.messages, user("Cancel"), reply("private answer")],
  });
  expect((await requests[0].json()).messages).toMatchObject([
    { content: "owner | room/7 | Start" },
    { content: "unknown | Cancel" },
  ]);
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
