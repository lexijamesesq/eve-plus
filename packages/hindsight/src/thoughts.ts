import { getCurrentAuth } from "eve/context";
import { calls } from "eve/events";
import { defineHarness, type HarnessNextContext } from "eve/experimental/harness";
import {
  boundary,
  caller,
  type Options,
  provider,
  toolCall,
  toolId,
  toolText,
} from "./provider.js";
import { append, digest, type SessionMessage, sessionId } from "./sessions.js";
import { connection } from "./tools.js";

// The view identifies current calls. Only the model-visible history supplies
// their contents. A raw call event can include data the tool projected away.
function selectedWork(
  ctx: HarnessNextContext,
  names: readonly string[],
  sent: string[],
  start: number,
) {
  const turn = ctx.turn?.id;
  if (!turn) return [];
  const selected = new Map(
    calls(ctx.view, { turnId: turn })
      .filter((c) => names.includes(c.name))
      .map((c) => [c.callId, c]),
  );
  const messages: SessionMessage[] = [];
  if (!selected.size) return messages;
  for (const message of ctx.history.slice(start)) {
    if (message.role !== "assistant" && message.role !== "tool") continue;
    if (typeof message.content === "string") continue;
    for (const part of message.content) {
      if (part.type !== "tool-call" && part.type !== "tool-result") continue;
      const call = selected.get(part.callId);
      if (!call || call.name !== part.toolName) continue;
      const role = part.type === "tool-call" ? "assistant" : "tool";
      const id = toolId(turn, part.callId, role);
      if (sent.includes(id)) continue;
      if (part.type === "tool-call") {
        messages.push({
          role,
          id,
          timestamp: call.startedAt,
          content: "",
          tool_calls: [toolCall(part.callId, part.toolName, part.input)],
        });
      } else {
        const content = toolText(part.outputKind, part.output);
        messages.push({
          role,
          id,
          timestamp: call.endedAt,
          tool_call_id: part.callId,
          is_error: part.isError,
          content,
        });
      }
    }
  }
  return messages;
}

/** Mount the returned provider in the named memory slot and the harness around eve's defaults. */
export function hindsightWithThoughts(options: Omit<Options, "project"> & { slot: string }) {
  const { slot } = options;
  if (!slot || "project" in options)
    throw Error("Live thoughts need a named slot with standard projection");
  const harness = defineHarness({
    async next(ctx, below) {
      const action = await below();
      if (!ctx.turn || !options.includeTools?.length || !action.model) return action;
      try {
        const marker = boundary.get()[slot];
        const live = marker?.live;
        if (
          !marker?.key ||
          marker.turn !== ctx.turn.id ||
          !live?.opened ||
          caller(ctx.session.auth) !== live.caller
        )
          return action;
        const messages = selectedWork(ctx, options.includeTools, live.sent, marker.start);
        if (!messages.length) return action;
        const req = connection(options, marker.key, AbortSignal.timeout(1500), ctx.abortSignal);
        if (digest(req.client.getConfig().baseUrl ?? "") !== live.target) return action;
        const { data } = await append(req, sessionId(ctx.session.id), { messages });
        if (!data) throw Error();
        const sent = [...live.sent, ...messages.map((m) => m.id)];
        boundary.update((current) => ({
          ...current,
          [slot]: { ...marker, live: { ...live, sent } },
        }));
      } catch {
        if (!ctx.abortSignal?.aborted) console.error("Hindsight live work unavailable");
      }
      return action;
    },
    async call(ctx, below) {
      if (ctx.purpose !== "turn" || !ctx.request.tools[`${slot}__browse`]) return below();
      let note: { seq: number; content: string } | undefined;
      try {
        const marker = boundary.get()[slot];
        const live = marker?.live;
        const auth = getCurrentAuth();
        if (
          marker?.key &&
          auth !== undefined &&
          marker.turn === ctx.turnId &&
          live?.opened &&
          digest(JSON.stringify(auth)) === live.caller
        ) {
          const req = connection(options, marker.key, AbortSignal.timeout(1500), ctx.abortSignal);
          if (digest(req.client.getConfig().baseUrl ?? "") === live.target) {
            const { data } = await append(req, sessionId(ctx.sessionId), {
              messages: [],
              acked_thought: live.delivered,
            });
            if (!data) throw Error();
            const last = data.thoughts.at(-1);
            if (last)
              note = {
                seq: last.seq,
                content:
                  "Hindsight suggestions from prior work. Verify or disregard as appropriate.\n" +
                  data.thoughts
                    .map(
                      (n) =>
                        `Hindsight thought #${n.number}: ${n.text}` +
                        (n.source ? `\nSource: ${JSON.stringify(n.source)}` : ""),
                    )
                    .join("\n"),
              };
          }
        }
      } catch {
        if (!ctx.abortSignal?.aborted) console.error("Hindsight live check unavailable");
      }
      if (!note) return below();
      const result = await below({
        messages: [
          ...ctx.request.messages,
          { role: "user", kind: "context.state", content: note.content },
        ],
      });
      // Only a completed model call confirms delivery. Poll again after a failed call.
      const delivered = note.seq;
      try {
        boundary.update((current) => {
          const marker = current[slot];
          return marker?.live && marker.turn === ctx.turnId && marker.key
            ? { ...current, [slot]: { ...marker, live: { ...marker.live, delivered } } }
            : current;
        });
      } catch {
        console.error("Hindsight acknowledgement unavailable");
      }
      return result;
    },
  });
  return { provider: provider(options, slot), harness };
}
