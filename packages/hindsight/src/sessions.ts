import { createHash } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { sdk } from "@vectorize-io/hindsight-client";
import { type MemoryDocumentBackend, MemoryDocumentConflictError } from "eve/memory/file";
import type { request } from "./tools.js";

type Connection = ReturnType<typeof request>;
type Body = Parameters<typeof sdk.appendSession>[0]["body"];
export type SessionMessage = NonNullable<Body["messages"]>[number];
export interface Recovery {
  /** A private backend implementing eve's conditional writes. */
  backend: MemoryDocumentBackend;
  /** Stable service tenant, independent of credential rotation. */
  tenant: string;
  /** Keep shorter than the server's deduplication and retention windows. */
  maxAgeMs: number;
}

export function digest(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

export function sessionId(id: string) {
  return id.length <= 256 ? id : digest(id);
}

type Result = { request?: Request; response?: Response; error?: unknown };

// Keep both attempts on the same SDK client, payload and deadline.
export async function retry<T extends Result>(signal: AbortSignal, send: () => Promise<T>) {
  signal.throwIfAborted();
  const first = await send();
  const { response, request, error } = first;
  const interrupted = request && (!response || response.ok) && error instanceof TypeError;
  if (!interrupted && ![408, 429, 500, 502, 503, 504].includes(response?.status ?? 0)) return first;
  const after = response?.headers.get("Retry-After");
  if (after != null && after !== "0" && after !== "1") return first;
  await wait(after === "1" ? 1000 : 200, undefined, { signal });
  signal.throwIfAborted();
  return send();
}

export function append(req: Connection, session_id: string, body: Body) {
  return sdk.appendSession({ ...req, path: { ...req.path, session_id }, body });
}

interface Pending {
  id: string;
  session: string;
  created: number;
  expires: number;
  body: Body;
}

const maxBytes = 512 * 1024;
const maxBatches = 32;

function queueKey(req: Connection, recovery: Recovery) {
  return digest(
    JSON.stringify([
      "eve-plus.hindsight.pending.v1",
      req.client.getConfig().baseUrl,
      recovery.tenant,
      req.path.bank_id,
    ]),
  );
}

// Never hold a document version across a resend and then blindly overwrite
// another session's changes. Only remove IDs confirmed by this drain.
async function update(
  recovery: Recovery,
  req: Connection,
  signal: AbortSignal,
  change: (pending: Pending[]) => Pending[],
) {
  const { backend } = recovery;
  const key = queueKey(req, recovery);
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    const doc = await backend.read({ key, signal });
    const pending: Pending[] = doc ? JSON.parse(doc.content) : [];
    const next = change(pending.filter((item) => fresh(item, recovery)));
    const content = JSON.stringify(next);
    if (next.length > maxBatches || Buffer.byteLength(content) > maxBytes)
      throw Error("Pending storage full");
    if (content === (doc?.content ?? "[]")) return next;
    try {
      await backend.write({ key, signal, content, expectedVersion: doc?.version ?? null });
      return next;
    } catch (error) {
      if (attempt >= 2 || !MemoryDocumentConflictError.is(error)) throw error;
    }
  }
}

function fresh(item: Pending, recovery: Recovery) {
  const now = Date.now();
  return item.created <= now && now < Math.min(item.expires, item.created + recovery.maxAgeMs);
}

export async function recover(recovery: Recovery, req: Connection, settings: Body["session"]) {
  const signal = AbortSignal.any([req.signal, AbortSignal.timeout(2000)]);
  const pending = await update(recovery, req, signal, (items) => items);
  const saved = new Set<string>();
  // A settings change must never re-enable inference via an older replay.
  const eligible = pending.filter(
    (item) =>
      item.body.session?.thoughts === settings?.thoughts &&
      item.body.session?.document === settings?.document,
  );
  for (const item of eligible.slice(0, 4)) {
    if (!fresh(item, recovery) || signal.aborted) break;
    const { data } = await append({ ...req, signal }, item.session, item.body);
    if (!data) break;
    saved.add(item.id);
  }
  if (saved.size)
    await update(recovery, req, req.signal, (items) => items.filter((p) => !saved.has(p.id)));
  if (eligible.length !== pending.length || saved.size < Math.min(4, pending.length))
    throw Error("Pending capture unavailable");
}

export async function complete(
  req: Connection,
  session: string,
  body: Body,
  id: string,
  recovery: Recovery | undefined,
  abort: AbortSignal,
) {
  // Age from the oldest retained sample, not from a failed transport attempt.
  const created = Math.min(
    Date.now(),
    ...(body.messages ?? []).map((m) => (m.timestamp ? Date.parse(m.timestamp) : Date.now())),
  );
  const batch = { ...body, turn_end: true };
  let status: number | undefined;
  try {
    const result = await retry(req.signal, () => append(req, session, batch));
    if (result.data) return;
    status = result.response?.ok ? undefined : result.response?.status;
  } catch {
    // A transport timeout can also mean that the server accepted the batch.
  }
  if (
    recovery &&
    !abort.aborted &&
    (!status || status >= 500 || [401, 403, 404, 408, 429].includes(status))
  ) {
    const signal = AbortSignal.any([abort, AbortSignal.timeout(2000)]);
    const item = { id, session, body: batch, created, expires: created + recovery.maxAgeMs };
    if (!fresh(item, recovery)) throw Error("Capture expired");
    try {
      await update(recovery, req, signal, (items) =>
        items.some((p) => p.id === id) ? items : [...items, item],
      );
      return "pending";
    } catch {
      console.error("Hindsight pending storage unavailable");
    }
  }
  throw Error("Append failed");
}
