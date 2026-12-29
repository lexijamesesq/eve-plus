import { createClient, sdk } from "@vectorize-io/hindsight-client";
import {
  bankFromScope,
  type ConnectionOptions,
  resolveConnection,
} from "@vectorize-io/hindsight-eve";
import type { MemoryToolsContext } from "eve/memory";
import { defineTool } from "eve/tools";
import { z } from "zod";

const sessionId = z
  .string()
  .min(1)
  .max(256)
  .refine((id) => id !== "." && id !== "..");
const page = z.number().int().min(1).max(8).optional();
const caution =
  "Retained history may have gaps. Verify corrections, authority and effects at the source.";

export function request(
  options: ConnectionOptions,
  ctx: Pick<MemoryToolsContext, "memory" | "abortSignal">,
  signal?: AbortSignal,
) {
  return connection(options, bankFromScope(ctx.memory.scope), ctx.abortSignal, signal);
}

export function connection(
  options: ConnectionOptions,
  bank: string,
  abort: AbortSignal,
  signal?: AbortSignal,
) {
  const { apiUrl, apiKey } = resolveConnection(options);
  const client = createClient({
    baseUrl: apiUrl,
    redirect: "error",
    headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
  });
  return {
    client,
    signal: AbortSignal.any([abort, AbortSignal.timeout(8000), ...(signal ? [signal] : [])]),
    path: { bank_id: bank },
  };
}
type RequestOptions = ReturnType<typeof request>;

function excerpt(text = "", max = 400, offset = 0) {
  const chars = Array.from(text);
  return {
    text: chars.slice(offset, offset + max).join(""),
    truncated: chars.length > offset + max,
  };
}

type Turn = NonNullable<Awaited<ReturnType<typeof sdk.listSessionTurns>>["data"]>["items"][number];
function readable(turn: Turn) {
  if (turn.role === "assistant" && turn.tool_calls?.length)
    return [turn.content, JSON.stringify(turn.tool_calls)].filter(Boolean).join("\n");
  return turn.content ?? "";
}

async function preview(req: RequestOptions, session_id: string, from_seq: number, exact: boolean) {
  const { data } = await sdk.listSessionTurns({
    ...req,
    path: { ...req.path, session_id },
    query: { from_seq, limit: 1 },
  });
  const item = data?.items[0];
  if (!item || (exact && item.seq !== from_seq)) return null;
  const text = readable(item);
  return text ? { seq: item.seq, at: item.at, role: item.role, ...excerpt(text) } : null;
}

export function discovery(options: ConnectionOptions, ctx: MemoryToolsContext) {
  async function read<T>(signal: AbortSignal, fn: (req: RequestOptions) => Promise<T>) {
    let req: RequestOptions | undefined;
    try {
      req = request(options, ctx, signal);
      req.signal.throwIfAborted();
      const result = await fn(req);
      req.signal.throwIfAborted();
      return result;
    } catch {
      return {
        status:
          signal?.aborted || ctx.abortSignal.aborted
            ? "interrupted"
            : req?.signal.aborted
              ? "timeout"
              : "unavailable",
      };
    }
  }
  const failure = (response?: Response, missing = "missing_bank") => ({
    status: response?.status === 404 ? missing : "unavailable",
  });
  return {
    browse: defineTool({
      description:
        "Browse recent conversations without a search term. Choose a session to inspect. " +
        caution,
      inputSchema: z.object({ offset: z.number().int().nonnegative().optional(), limit: page }),
      execute: ({ offset = 0, limit = 5 }, tool) =>
        read(tool.abortSignal, async (req) => {
          const { data, response } = await sdk.listSessions({ ...req, query: { offset, limit } });
          if (!data) return failure(response);
          const sessions = await Promise.all(
            data.items.slice(0, limit).map(async (item) => ({
              session: item.session_id,
              at: item.last_event_at ?? item.created_at,
              preview: await preview(req, item.session_id, 1, false).catch(() => null),
            })),
          );
          const end = offset + sessions.length;
          return {
            status: sessions.some((s) => s.preview?.seq !== 1) ? "partial" : "ok",
            sessions,
            nextOffset: sessions.length && end < data.total ? end : null,
            caution,
          };
        }),
    }),
    search: defineTool({
      description:
        "Find words or a reference in conversations. Narrow by session or more specific words. " +
        caution,
      inputSchema: z.object({
        q: z.string().trim().min(1).max(256),
        session: sessionId.optional(),
        limit: page,
      }),
      execute: ({ q, session, limit = 5 }, tool) =>
        read(tool.abortSignal, async (req) => {
          const { data, response } = await sdk.searchSessions({
            ...req,
            query: { q, limit, ...(session ? { session_ids: [session] } : {}) },
          });
          if (!data) return failure(response);
          // A matching snippet can start in the middle of a message, after its attribution.
          const hits = await Promise.all(
            data.hits.slice(0, limit).map(async (hit) => ({
              session: hit.session_id,
              seq: hit.seq,
              at: hit.at,
              role: hit.role,
              ...excerpt(hit.snippet),
              beginning: await preview(req, hit.session_id, hit.seq, true).catch(() => null),
            })),
          );
          return {
            status: hits.some((h) => !h.beginning) ? "partial" : "ok",
            hits,
            more: data.more,
            narrow: data.more ? "Specify a session or more precise words." : undefined,
            caution,
          };
        }),
    }),
    inspect: defineTool({
      description:
        "Read in order. Continue with nextFrom as from and nextOffset as offset until nextFrom is null. " +
        caution,
      inputSchema: z.object({
        session: sessionId,
        from: z.number().int().positive().optional(),
        offset: z.number().int().nonnegative().optional(),
        limit: page,
      }),
      execute: ({ session, from = 1, offset = 0, limit = 8 }, tool) =>
        read(tool.abortSignal, async (req) => {
          const { data, response } = await sdk.listSessionTurns({
            ...req,
            path: { ...req.path, session_id: session },
            query: { from_seq: from, limit },
          });
          if (!data) return failure(response, "missing_session");
          const items = [];
          const size = 1800;
          for (const turn of data.items.slice(0, limit)) {
            const { seq, at, role } = turn;
            // Hindsight returns seq >= from, even when the requested row has expired.
            const part = excerpt(readable(turn), size, seq === from ? offset : 0);
            items.push({
              seq,
              at,
              role,
              ...part,
              ...(role === "tool" && {
                tool_call_id: turn.tool_call_id,
                is_error: turn.is_error,
              }),
            });
            if (part.truncated) break;
          }
          const last = items.at(-1);
          return {
            status: items.some((item, i) => item.seq !== from + i || !item.text) ? "partial" : "ok",
            session,
            items,
            nextFrom: last?.truncated ? last.seq : data.more && last ? last.seq + 1 : null,
            nextOffset: last?.truncated ? (last.seq === from ? offset : 0) + size : 0,
            caution,
          };
        }),
    }),
  };
}
