import { createHash } from "node:crypto";
import { sdk } from "@vectorize-io/hindsight-client";
import type { ConnectionOptions } from "@vectorize-io/hindsight-eve";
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
interface Options extends ConnectionOptions {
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
  return null;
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
  const entries: Entry[] = [];
  const auth = ctx.session.auth;
  const inputSpeaker = auth.steeredBy?.length
    ? "unknown"
    : (auth.current?.principalId ?? "unknown");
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
  for (const [i, message] of ctx.messages.slice(marker.start).entries()) {
    if (
      message.role === "system" ||
      (message.role === "user" && (message.kind !== "user" || message.metadata?.["eve.imported"]))
    )
      continue;
    const custom = options.project?.(message, ctx, { opening: i === 0 });
    if (custom !== undefined) {
      if (custom) entries.push(...(Array.isArray(custom) ? custom : [custom]));
      continue;
    }
    if (message.role === "tool") continue;
    // A Slack message can contain a rendered thread, user profiles and channel guidance.
    if (message.role === "user" && slack) throw Error("Channel projection required");
    const text =
      typeof message.content === "string"
        ? message.content
        : message.content.map((p) => (p.type === "text" ? p.text : "")).join("");
    if (!text.trim()) continue;
    entries.push({
      role: message.role,
      text,
      speaker: message.role === "user" ? inputSpeaker : "assistant",
      source,
    });
  }
  return entries;
}

/** Searchable conversation history with no automatic recall or document extraction. */
export function hindsightSessions(options: Options = {}) {
  return defineMemoryProvider({
    recall: { "turn.started": mark },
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
          req.signal.throwIfAborted();
          const session_id = ctx.session.id.length <= 256 ? ctx.session.id : digest(ctx.session.id);
          const messages = entries.map(({ role, text, speaker, source }, i) => ({
            id: `${id}-${i}`,
            role,
            content: [speaker, source, text].filter(Boolean).join(" | "),
          }));
          await sdk.appendSession({
            ...req,
            throwOnError: true,
            path: { ...req.path, session_id },
            body: { session: { document: false, thoughts: false }, messages, turn_end: true },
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
