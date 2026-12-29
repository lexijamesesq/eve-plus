import { calls } from "eve/events";
import {
  defineHarness,
  type HarnessNextContext,
  type HarnessObserverContext,
} from "eve/experimental/harness";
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
  const receipt = `eve-plus.hindsight.${slot}`;
  // Eve can retain the caller and list the slot's tools while holding their
  // execution. Check the current session on both sides of the live exchange.
  function active(ctx: HarnessObserverContext) {
    if (!ctx.turn || ctx.session.auth.steeredBy?.length) return;
    const marker = boundary.get()[slot];
    const live = marker?.live;
    if (
      !marker?.key ||
      marker.turn !== ctx.turn.id ||
      !live?.opened ||
      caller(ctx.session.auth) !== live.caller
    )
      return;
    return { marker, live, key: marker.key };
  }

  const harness = defineHarness({
    async next(ctx, below) {
      const action = await below();
      if (!options.includeTools?.length || !action.model) return action;
      try {
        const current = active(ctx);
        if (!current) return action;
        const { marker, live, key } = current;
        const messages = selectedWork(ctx, options.includeTools, live.sent, marker.start);
        if (!messages.length) return action;
        const req = connection(options, key, AbortSignal.timeout(1500), ctx.abortSignal);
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
    async request(ctx, below) {
      const request = await below();
      if (ctx.purpose !== "turn" || !request.tools[`${slot}__browse`]) return request;
      try {
        const current = active(ctx);
        if (!current) return request;
        const { live, key } = current;
        const req = connection(options, key, AbortSignal.timeout(1500), ctx.abortSignal);
        if (digest(req.client.getConfig().baseUrl ?? "") !== live.target) return request;
        const { data } = await append(req, sessionId(ctx.session.id), {
          messages: [],
          acked_thought: live.delivered,
        });
        if (!data) throw Error();
        const last = data.thoughts.at(-1);
        if (!last) return request;
        const content =
          "Hindsight suggestions from prior work. Verify or disregard as appropriate.\n" +
          data.thoughts
            .map(
              (n) =>
                `Hindsight thought #${n.number}: ${n.text}` +
                (n.source ? `\nSource: ${JSON.stringify(n.source)}` : ""),
            )
            .join("\n");
        return {
          ...request,
          messages: [
            ...request.messages,
            {
              role: "user",
              kind: "context.state",
              content,
              metadata: { [receipt]: last.seq },
            },
          ],
        };
      } catch {
        if (!ctx.abortSignal?.aborted) console.error("Hindsight live check unavailable");
        return request;
      }
    },
    async call(ctx, below) {
      // The request stage is read-only. Record only the sequence of a hint
      // delivered to a successful model call, never the hint itself.
      const result = await below();
      const last = ctx.request.messages.at(-1);
      const delivered = last?.metadata?.[receipt];
      if (
        ctx.purpose !== "turn" ||
        last?.role !== "user" ||
        last.kind !== "context.state" ||
        typeof delivered !== "number"
      )
        return result;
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
