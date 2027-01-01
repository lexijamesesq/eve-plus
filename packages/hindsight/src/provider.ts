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
import {
  append,
  complete,
  digest,
  type Recovery,
  recover,
  retry,
  type SessionMessage,
  sessionId,
} from "./sessions.js";
import { discovery, request } from "./tools.js";

interface Entry {
  role: "user" | "assistant";
  text: string;
  speaker?: string;
  source?: string;
}
export interface Options extends ConnectionOptions {
  /** Retry failed captures on later activity in this scope. Off by default. */
  recovery?: Recovery;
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
  started: string;
  live?: {
    caller: string;
    bank: string;
    target: string;
    opened: boolean;
    sent: string[];
    delivered?: number;
  };
};
export const boundary = defineState<Record<string, Boundary>>(
  "eve-plus.hindsight.turn",
  () => ({}),
);
function mark(ctx: MemoryTurnStartedContext) {
  const { slot, scope } = ctx.memory;
  try {
    const first = boundary.get()[slot]?.turn !== ctx.turn.id;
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
          started: new Date().toISOString(),
          fingerprint: opening ? digest(JSON.stringify(opening)) : "",
        },
      };
    });
    return first;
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
    const req = request(options, ctx);
    const { data, response } = await retry(req.signal, () =>
      sdk.recallMemories({
        ...req,
        body: {
          query: buildRecallQuery(ctx.turn.input.slice(-1).filter(isConversation)),
          budget,
          max_tokens: maxTokens,
          types,
        },
      }),
    );
    if (!data && response?.status !== 404) throw Error("Recall unavailable");
    const results = data?.results.map(({ id, text }) => ({ id, text })) ?? [];
    return { messages: [{ id: RECALL_MESSAGE_ID, content: buildRecallContent(results) }] };
  } catch {
    if (!ctx.abortSignal.aborted) console.error("Hindsight recall unavailable");
    return null;
  }
}

export function toolCall(id: string, name: string, input: unknown) {
  return { id, type: "function" as const, function: { name, arguments: JSON.stringify(input) } };
}

// Structured content can carry file bytes. Only its text parts are conversation.
export function toolText(kind: string | undefined, value: unknown) {
  if (kind === "content")
    return Array.isArray(value)
      ? value.map((p) => (p?.type === "text" ? p.text : "")).join("")
      : "";
  return typeof value === "string" ? value : JSON.stringify(value);
}

function project(ctx: MemoryTurnCompletedContext, options: Options, live = false) {
  const marker = boundary.get()[ctx.memory.slot];
  if (
    !marker ||
    marker.turn !== ctx.turn.id ||
    marker.key !== ctx.memory.scope.key ||
    !marker.fingerprint ||
    marker.start < 0
  )
    throw Error("Turn boundary unavailable");

  // A first model call can insert a catalog before the channel's instructions.
  // Advance only through framework context. Never search past a different
  // contribution for a later message with the same content.
  let start = marker.start;
  for (;;) {
    const opening = ctx.messages[start];
    if (!opening) throw Error("Turn boundary unavailable");
    if (marker.fingerprint === digest(JSON.stringify(opening))) break;
    if (
      opening.role !== "user" ||
      opening.metadata?.["eve.imported"] ||
      (opening.kind !== "context.state" && opening.kind !== "context.instruction")
    )
      throw Error("Turn boundary unavailable");
    start++;
  }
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
  for (const [i, message] of ctx.messages.slice(start).entries()) {
    if (!isConversation(message)) continue;
    const custom = options.project?.(message, ctx, { opening: i === 0 });
    if (custom !== undefined) {
      if (custom) {
        for (const { role, speaker, source, text } of Array.isArray(custom) ? custom : [custom])
          entries.push({ role, content: [speaker, source, text].filter(Boolean).join(" | ") });
      }
      continue;
    }
    const calls: NonNullable<SessionMessage["tool_calls"]> = [];
    if (message.role === "assistant" && typeof message.content !== "string") {
      for (const part of message.content) {
        if (part.type !== "tool-call" || !options.includeTools?.includes(part.toolName)) continue;
        selected.set(part.toolCallId, part.toolName);
        calls.push(toolCall(part.toolCallId, part.toolName, part.input));
      }
    }
    const results: Omit<SessionMessage, "id">[] = [];
    if (
      (message.role === "tool" || message.role === "assistant") &&
      typeof message.content !== "string"
    ) {
      for (const part of message.content) {
        if (part.type !== "tool-result" || selected.get(part.toolCallId) !== part.toolName)
          continue;
        const { output } = part;
        results.push({
          role: "tool",
          tool_call_id: part.toolCallId,
          is_error: output.type === "execution-denied" || output.type.startsWith("error-"),
          content:
            output.type === "execution-denied"
              ? (output.reason ?? "Denied")
              : toolText(output.type, output.value),
        });
      }
    }
    if (message.role === "tool") {
      entries.push(...results);
      continue;
    }
    const text =
      typeof message.content === "string"
        ? message.content
        : message.content.map((p) => (p.type === "text" ? p.text : "")).join("");
    if (live && calls.length) {
      for (const call of calls)
        entries.push({ role: "assistant", content: "", tool_calls: [call] });
      calls.length = 0;
    }
    if (!text.trim() && !calls.length) {
      entries.push(...results);
      continue;
    }
    const speaker = message.role === "assistant" ? "assistant" : inputSpeaker;
    entries.push(
      {
        role: message.role,
        content: text.trim() ? [speaker, source, text].filter(Boolean).join(" | ") : "",
        ...(calls.length && { tool_calls: calls }),
      },
      ...results,
    );
  }
  return entries;
}

export function toolId(turn: string, id: string, role: string) {
  return digest(JSON.stringify([turn, id, role]));
}

export function caller(auth: MemoryTurnStartedContext["session"]["auth"]) {
  return digest(JSON.stringify(auth.current));
}

async function begin(ctx: MemoryTurnStartedContext, options: Options, live: boolean) {
  if (options.recovery) {
    try {
      await recover(options.recovery, request(options, ctx), {
        document: options.document ?? false,
        thoughts: live,
      });
    } catch {
      if (!ctx.abortSignal.aborted) console.error("Hindsight recovery unavailable");
    }
  }
  if (live && !ctx.session.auth.steeredBy?.length) {
    try {
      const slot = ctx.memory.slot;
      const marker = boundary.get()[slot];
      if (!marker.live && marker.turn === ctx.turn.id && marker.key === ctx.memory.scope.key) {
        const opening = project(ctx, options)[0];
        if (opening?.role === "user") {
          const req = request(options, ctx, AbortSignal.timeout(1500));
          const { data } = await append(req, sessionId(ctx.session.id), {
            session: { document: options.document ?? false, thoughts: true },
            messages: [{ id: digest(ctx.turn.id), ...opening, timestamp: marker.started }],
          });
          const state = {
            caller: caller(ctx.session.auth),
            bank: req.path.bank_id,
            target: digest(req.client.getConfig().baseUrl ?? ""),
            opened: !!data,
            sent: [],
          };
          boundary.update((current) => ({ ...current, [slot]: { ...marker, live: state } }));
          if (!data) throw Error();
        }
      }
    } catch {
      if (!ctx.abortSignal.aborted) console.error("Hindsight live opening unavailable");
    }
  }
  return options.recall ? recall(ctx, options) : null;
}

export function provider(options: Options, liveSlot?: string) {
  const recovery = options.recovery;
  if (
    recovery &&
    (!recovery.tenant.trim() || !Number.isSafeInteger(recovery.maxAgeMs) || recovery.maxAgeMs <= 0)
  ) {
    throw Error("Hindsight recovery needs a tenant and a positive maximum age in milliseconds");
  }
  return defineMemoryProvider({
    recall: {
      "turn.started"(ctx: MemoryTurnStartedContext) {
        if (!mark(ctx)) return options.recall ? recall(ctx, options) : null;
        const live = liveSlot === ctx.memory.slot;
        return live || recovery || options.recall ? begin(ctx, options, live) : null;
      },
    },
    capture: {
      async "turn.completed"(ctx: MemoryTurnCompletedContext) {
        const id = digest(ctx.operationId);
        let stage = "projection";
        try {
          const live = liveSlot === ctx.memory.slot;
          const entries = project(ctx, options, live);
          if (!entries.length) return;
          const marker = boundary.get()[ctx.memory.slot];
          const early = live ? marker.live : undefined;
          stage = "connection";
          const req = request(options, ctx);
          if (early && early.target !== digest(req.client.getConfig().baseUrl ?? "")) throw Error();
          stage = "append";
          const timestamp = new Date().toISOString();
          const messages: SessionMessage[] = [];
          for (const [i, entry] of entries.entries()) {
            const call = entry.tool_call_id ?? entry.tool_calls?.[0].id;
            const opening = i === 0 && entry.role === "user";
            if (opening && early?.opened) continue;
            const key =
              live && call
                ? toolId(ctx.turn.id, call, entry.role)
                : live && opening
                  ? digest(ctx.turn.id)
                  : `${id}-${i}`;
            if (early?.sent.includes(key)) continue;
            messages.push({
              id: key,
              ...entry,
              ...((live || recovery) && { timestamp: opening ? marker.started : timestamp }),
            });
          }
          const result = await complete(
            req,
            sessionId(ctx.session.id),
            {
              session: { document: options.document ?? false, thoughts: live },
              messages,
              acked_thought: early?.delivered,
            },
            id,
            recovery,
            ctx.abortSignal,
          );
          if (result === "pending")
            console.error(`Hindsight capture pending (operation ${id.slice(0, 16)})`);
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
