import { createHash } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { sdk } from "@vectorize-io/hindsight-client";
import {
  buildRecallContent,
  buildRecallQuery,
  type ConnectionOptions,
  RECALL_MESSAGE_ID,
  type RecallOptions,
} from "@vectorize-io/hindsight-eve";
import { defineState, type HistoryMessage } from "eve/context";
import {
  defineMemoryProvider,
  type MemoryToolsContext,
  type MemoryTurnCompletedContext,
  type MemoryTurnStartedContext,
} from "eve/memory";
import { discovery, request } from "./tools.js";

interface Entry {
  role: "user" | "assistant";
  text: string;
  speaker?: string;
  source?: string;
}
type SessionMessage = NonNullable<
  Parameters<typeof sdk.appendSession>[0]["body"]["messages"]
>[number];
interface Options extends ConnectionOptions {
  /** Let Hindsight save the session into its document for knowledge extraction. */
  document?: boolean;
  /** Recall from this scope's bank before each turn. Off by default. */
  recall?: boolean | Omit<RecallOptions, "signal">;
  /** Store the named tools' model-visible arguments and results, including sensitive text. */
  includeTools?: readonly string[];
  /** Return undefined for ordinary text, null to omit, or the entries to keep in its place. */
  project?: (
    message: HistoryMessage,
    ctx: MemoryTurnCompletedContext,
    position: { opening: boolean },
  ) => Entry | Entry[] | null | undefined;
}

// Only the opening block is known at recall. At completion turn.input can be a task
// result instead. Keep one marker per slot, never the conversation or a stream cursor.
type Boundary = {
  turn: string;
  key: string | null;
  start: number;
  fingerprint: string;
};
const boundary = defineState<Record<string, Boundary>>("eve-plus.hindsight.turn", () => ({}));
function digest(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

function mark(ctx: MemoryTurnStartedContext) {
  const { slot, scope } = ctx.memory;
  try {
    boundary.update((current) => {
      const saved = current[slot];
      if (saved?.turn === ctx.turn.id) {
        return saved.key === scope.key ? current : { ...current, [slot]: { ...saved, key: null } };
      }
      // In eve 1.28 prepareTurnInput appends one coalesced message after context.
      // Memory input groups adjacent user rows, including a cancelled predecessor.
      // Anchor at first recall, never at completion or a later steer.
      const opening = ctx.turn.input.at(-1);
      const start = ctx.messages.length - 1;
      return {
        ...current,
        [slot]: {
          turn: ctx.turn.id,
          key: scope.key,
          start,
          fingerprint: opening ? digest(JSON.stringify(opening)) : "",
        },
      };
    });
  } catch {
    // Recall must never prevent an answer. Capture will reject a missing or stale marker.
    console.error("Hindsight turn boundary unavailable");
  }
}

function isConversation(message: HistoryMessage) {
  return (
    message.role !== "system" &&
    (message.role !== "user" || (message.kind === "user" && !message.metadata?.["eve.imported"]))
  );
}

// Use the same scoped SDK connection as discovery and the official eve recall format.
async function recall(ctx: MemoryTurnStartedContext, options: Options) {
  try {
    const {
      budget = "mid",
      maxTokens = 1024,
      types,
    } = typeof options.recall === "object" ? options.recall : {};
    const { data, response } = await sdk.recallMemories({
      ...request(options, ctx),
      body: {
        query: buildRecallQuery(ctx.turn.input.slice(-1).filter(isConversation)),
        budget,
        max_tokens: maxTokens,
        types,
      },
    });
    if (!data && response?.status !== 404) throw Error("Recall unavailable");
    const results = data?.results.map(({ id, text }) => ({ id, text })) ?? [];
    return { messages: [{ id: RECALL_MESSAGE_ID, content: buildRecallContent(results) }] };
  } catch {
    if (!ctx.abortSignal.aborted) console.error("Hindsight recall unavailable");
    return null;
  }
}

type ToolPart = Extract<HistoryMessage, { role: "tool" }>["content"][number];
function resultText(output: Extract<ToolPart, { type: "tool-result" }>["output"]) {
  if (output.type === "execution-denied") return output.reason ?? "Denied";
  if (output.type === "content")
    return output.value.map((p) => (p.type === "text" ? p.text : "")).join("");
  return typeof output.value === "string" ? output.value : JSON.stringify(output.value);
}

function project(ctx: MemoryTurnCompletedContext, options: Options) {
  const marker = boundary.get()[ctx.memory.slot];
  if (
    !marker ||
    marker.turn !== ctx.turn.id ||
    marker.key !== ctx.memory.scope.key ||
    !marker.fingerprint ||
    marker.start < 0 ||
    !ctx.messages[marker.start] ||
    marker.fingerprint !== digest(JSON.stringify(ctx.messages[marker.start]))
  )
    throw Error("Turn boundary unavailable");
  const entries: Omit<SessionMessage, "id">[] = [];
  const selected = new Map<string, string>();
  const auth = ctx.session.auth;

  const source =
    ctx.session.schedule?.definition ??
    ctx.conversation?.space?.id ??
    ctx.conversation?.channel.kind;
  const space = ctx.conversation?.space;
  const slack =
    space?.id.startsWith("slack:") ||
    space?.workspaceId?.startsWith("slack:") ||
    auth.current?.authenticator === "slack-webhook" ||
    ctx.conversation?.channel.kind === "channel:slack";
  // Slack supplies a rendering that can include several speakers and channel guidance.
  const inputSpeaker = slack
    ? "eve rendered Slack input"
    : auth.steeredBy?.length
      ? "unknown"
      : (auth.current?.principalId ?? "unknown");
  for (const [i, message] of ctx.messages.slice(marker.start).entries()) {
    if (!isConversation(message)) continue;
    const custom = options.project?.(message, ctx, { opening: i === 0 });
    if (custom !== undefined) {
      if (custom) {
        for (const { role, speaker, source, text } of Array.isArray(custom) ? custom : [custom])
          entries.push({ role, content: [speaker, source, text].filter(Boolean).join(" | ") });
      }
      continue;
    }
    if (message.role === "tool") {
      for (const part of message.content) {
        if (part.type !== "tool-result" || selected.get(part.toolCallId) !== part.toolName)
          continue;
        const { output } = part;
        entries.push({
          role: "tool",
          tool_call_id: part.toolCallId,
          is_error: output.type === "execution-denied" || output.type.startsWith("error-"),
          content: resultText(output),
        });
      }
      continue;
    }
    const text =
      typeof message.content === "string"
        ? message.content
        : message.content.map((p) => (p.type === "text" ? p.text : "")).join("");
    const calls: NonNullable<SessionMessage["tool_calls"]> = [];
    if (message.role === "assistant" && typeof message.content !== "string") {
      for (const part of message.content) {
        if (part.type !== "tool-call" || !options.includeTools?.includes(part.toolName)) continue;
        selected.set(part.toolCallId, part.toolName);
        calls.push({
          id: part.toolCallId,
          type: "function",
          function: { name: part.toolName, arguments: JSON.stringify(part.input) },
        });
      }
    }
    if (!text.trim() && !calls.length) continue;
    const speaker = message.role === "assistant" ? "assistant" : inputSpeaker;
    entries.push({
      role: message.role,
      content: text.trim() ? [speaker, source, text].filter(Boolean).join(" | ") : "",
      ...(calls.length && { tool_calls: calls }),
    });
  }
  return entries;
}

// Sessions deduplicates message IDs within a bank and session. Reuse the entire
// request, including the original deadline, if the acknowledgement was lost.
async function append(
  batch: Parameters<typeof sdk.appendSession<false>>[0] & { signal: AbortSignal },
) {
  batch.signal.throwIfAborted();
  const { error, response, request } = await sdk.appendSession(batch);
  if (!error) return;
  const interrupted = request && (!response || response.ok) && error instanceof TypeError;
  if (!interrupted && ![408, 429, 500, 502, 503, 504].includes(response?.status ?? 0)) throw error;
  const after = response?.headers.get("Retry-After");
  if (after != null && after !== "0" && after !== "1") throw error;
  await wait(after === "1" ? 1000 : 200, undefined, { signal: batch.signal });
  batch.signal.throwIfAborted();
  await sdk.appendSession({ ...batch, throwOnError: true });
}

/** Scoped conversation history. Document saving and automatic recall are opt-in. */
export function hindsightSessions(options: Options = {}) {
  return defineMemoryProvider({
    recall: {
      "turn.started"(ctx: MemoryTurnStartedContext) {
        mark(ctx);
        return options.recall ? recall(ctx, options) : null;
      },
    },
    capture: {
      async "turn.completed"(ctx: MemoryTurnCompletedContext) {
        const id = digest(ctx.operationId);
        let stage = "projection";
        try {
          const entries = project(ctx, options);
          if (!entries.length) return;
          stage = "connection";
          const req = request(options, ctx);
          stage = "append";
          const session_id = ctx.session.id.length <= 256 ? ctx.session.id : digest(ctx.session.id);
          const messages = entries.map((entry, i) => ({
            id: `${id}-${i}`,
            ...entry,
          }));
          await append({
            ...req,
            path: { ...req.path, session_id },
            body: {
              session: { document: options.document ?? false, thoughts: false },
              messages,
              turn_end: true,
            },
          });
        } catch {
          throw Error(`Hindsight capture failed (${stage}, operation ${id.slice(0, 16)})`);
        }
      },
    },
    async tools(ctx: MemoryToolsContext) {
      return discovery(options, ctx);
    },
  });
}
