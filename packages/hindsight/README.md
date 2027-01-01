# @eve-plus/hindsight

Give an eve agent tools to browse, search and read previous conversations. A completed
turn appends to [Hindsight Sessions](https://hindsight.ai/oss/developer/sessions).
Live thoughts, recovery, automatic recall and extraction are off by default. eve runs the conversation.

## Install

Use Node 24 or later, eve 1.28.0, and a compatible AI SDK (tested with 7.1.20).
Install from the release tag with pnpm. The package builds its JavaScript and
declarations from source during Git preparation.

```sh
pnpm add 'github:lexijamesesq/eve-plus#hindsight--v0.2.1&path:packages/hindsight'
```

For pnpm installations that require approval, review the tag's commit and allow
only that preparation in pnpm-workspace.yaml. Replace COMMIT with the full
commit ID behind the annotated tag. Update the permission and lockfile together
on upgrade. A cold Git install with scripts disabled cannot build the package.

```yaml
allowBuilds:
  "@eve-plus/hindsight@https://codeload.github.com/lexijamesesq/eve-plus/tar.gz/COMMIT#path:packages/hindsight": true
```

The key selects a pinned Git source. By default pnpm may also run sibling
packages’ prepare scripts inside that checkout. With pnpm 12.31.0, set
`PNPM_CONFIG_RECURSIVE_INSTALL=false` for installation and deployment to
limit preparation to the selected package. For a consuming workspace, use
`pnpm -r install --frozen-lockfile` explicitly to install its own projects.
Keep the same permission during offline deployment and verify the packaged
import. Disabling scripts can omit the compiled entry point.

## Connect a slot

For an agent with its own history, create one file. Set `HINDSIGHT_API_URL`
and `HINDSIGHT_API_KEY` in its runtime environment.

```ts
// agent/memory/history.ts
import { hindsightSessions } from "@eve-plus/hindsight";
import { defineMemory } from "eve/memory";

export default defineMemory({
  description: "Find and read previous conversations.",
  scope: "self",
  provider: hindsightSessions(),
});
```

This agent can consult its own work while helping different callers. Use this
scope only where the agent has that authority. Callers who receive its replies
need no direct bank access. Consider who can invoke tools or see their results,
including through the channel or session stream.

The bank ID is eve's resolved scope key. A session ID alone grants no access.
[The default namespace](https://eve.dev/docs/memory) distinguishes agents and
deployments. For self-hosted workers with the same application path, set a
stable, distinct `namespace` for each application, environment and agent.
Changing it selects another history. For a separate history per caller,
use `scope: byPrincipal` from `eve/memory/scope`. A scope function can return
`null` to disable the whole slot. Native notes can keep their own slots.

Options `apiUrl` and `apiKey` override the environment. The official integration
defaults to Hindsight Cloud if no URL is configured. For a self-hosted server
set the destination explicitly. Pass `apiKey: null` only for an isolated server
without authentication. Import, build and tool registration need no credentials.

## Find an exchange

- `history__browse` lists recent sessions with dated previews. Pass
  `nextOffset` as `offset` to see more.
- `history__search` takes `q` and an optional `session`. Each hit includes its
  sequence, time, matching snippet and the start of the message. Refine the
  words or session when `more` is true.
- `history__inspect` takes `session` and optional `from` (one-based sequence)
  and `offset` (zero-based Unicode character position). To continue, pass
  `nextFrom` as `from` and `nextOffset` as `offset`. A long message resumes
  at the same sequence. Stop when `nextFrom` is null.

Use `limit` from 1 to 8. Previews show up to 400 characters. Inspection
returns up to 1,800 per message and stops at the first unfinished one.
Hindsight returns whole rows, so continuing a long message reads it again.
In 1.4.1, long content is indexed at the first and last 4,096 characters.
A search can miss a correction in the middle. Inspect the source session.

## Choose what to retain

By default the slot sends one batch after a successful turn. It keeps ordinary user and
assistant text, including incoming peer messages. Labels use the caller
identity and available channel, space or schedule. They identify context.
A hook can inherit a caller, and a steer can mix speakers. Neither the caller
label nor an assistant reply proves who approved or delivered an action.
Framework input, separate imported history rows, reasoning and structured
attachment bodies are excluded. A quotation in ordinary text is still text,
even if it looks like a framework notice. Text rendered inline by a channel
or supplied in tool arguments or JSON can include file contents and paths.

**Slack** supplies the text eve rendered for the agent. It can include earlier
thread messages, channel guidance and configured profile fields. The slot
labels it as rendered Slack input and keeps the reply. It cannot recover a
verified standalone post from that rendering. Exclude a channel via scope or
omit a message with the existing `project` option. Returning `null` from
`project(message, ctx, { opening })` omits the message, `undefined` keeps the
default and `{ role, speaker, source, text }` or an array replaces it.
Projection affects capture only.

**Outgoing peer conversations** often run through a tool. Opt in by its exact
eve name, for example `hindsightSessions({ includeTools: ["ask"] })`. This
retains its model-visible arguments and matching text or JSON results,
including errors and any sensitive fields. Choose only tools whose content
belongs in history. Other tool traffic is excluded by default. The original
call and result stay linked by ID in native Sessions records. Inspection shows
the call with its assistant message and the result as a tool row. Arguments
are outside the text index. The bank's `session_index_tool_output` default
governs result indexing for a new session. Unindexed results remain readable.
Content already omitted by a tool or eve cannot be recovered here.

## Optional knowledge

Enable document saving and automatic recall independently on the same slot.
For example, replace just the provider in the example above.

```ts
provider: hindsightSessions({
  document: true,
  recall: { budget: "low", maxTokens: 512, types: ["world", "experience", "observation"] },
}),
```

- `document` defaults to false. With it on, Hindsight asynchronously saves
  the conversation to its session document. Hindsight owns indexing,
  extraction and consolidation. There is no separate retain call. Its
  document omits tool results and reduces calls to short action lines.
  Inspect tool exchanges in the original Sessions records while retained.
  New sessions inherit the bank's `session_drop_saved_turns` (off by default).
  If you need the originals, check the effective `drop_saved_turns` setting
  on existing sessions too. When enabled it removes original turns on save.
- `recall` defaults to false. Set it to true for the standard medium budget
  and 1,024 tokens, or supply the options above. At turn start the provider
  queries the same bank and uses the official eve integration's memory
  format. The query uses the latest input, which can include channel context.
  For a framework or imported row, it uses the integration's default query
  for preferences and working context. Sessions capture preserves quoted
  text. For the recall query, the official helper normalizes whitespace
  and truncates the text to at most 2,000 characters.
  Recall can read existing knowledge with document saving off. It adds a
  request and model context. Unscored results remain eligible. A transient
  failure gets the same single retry as completed capture. An unavailable
  bank does not block the next turn's lookup. A 404 supplies the official
  empty block. Other failures add no context and eve can keep prior recall.
- Choose graph-assisted retrieval and observation generation through
  Hindsight's bank settings (`enable_graph_retrieval`, `enable_observations`).
  Recall can use existing links and observations. Selecting observation
  results does not create them. The slot exposes no separate graph browser.
  Provision extraction models, workers and retention on the server.

In [Hindsight 1.4.1](https://github.com/hindsightai/hindsight/blob/v1.4.1/hindsight-api-slim/hindsight_api/engine/sessions/service.py),
an append updates the named flags even on an existing session. Turning
document saving on can process previously retained unsaved turns in that
session. Dormant sessions do not all change. A bank default change alone
does not rewrite existing sessions. The native session update API can change
their flags separately. Previously saved or expired ranges are not replayed.
Turning an option off leaves existing data and in-flight work in place.

## Live thoughts

To let a suggestion reach the agent before its next decision, mount the two
parts of one integration. Keep the same connection and scope. The slot name
matches the memory file. Use the harness alongside the existing model in
`agent/agent.ts`.

```ts
// agent/lib/history.ts
import { hindsightWithThoughts } from "@eve-plus/hindsight/thoughts";

export const history = hindsightWithThoughts({
  slot: "history",
  includeTools: ["check"], // optional, use the name of an existing tool
});
```

```ts
// agent/memory/history.ts
import { defineMemory } from "eve/memory";
import { history } from "../lib/history";

export default defineMemory({ scope: "self", provider: history.provider });
```

```ts
// agent/agent.ts
import { defineAgent } from "eve";
import { history } from "./lib/history";

export default defineAgent({
  model: "anthropic/claude-opus-5.5",
  experimental: { harness: history.harness },
});
```

Only this entry point uses [eve's experimental harness](https://eve.dev/docs/experimental/harness).
It wraps the defaults. Check the installed eval on upgrades. The agent needs
the slot's browse tool available to receive suggestions. While another
participant is steering the turn (`session.auth.steeredBy`), the harness
pauses early sends and suggestions even when the caller identity stays the
same. Eve controls completed capture. It skips caller-scoped capture under
the [identity hold](https://eve.dev/docs/concepts/security-model#caller-identity-hold).
Shared scopes can still capture completed work. Configure Hindsight's
watcher and model separately. Document saving and recall remain independent.

- **Before completion**, the opening and selected tool work can leave the worker
  and persist even if the turn later fails or is cancelled. This includes
  rendered channel input (such as earlier Slack posts, guidance and profile
  fields), speaker and source labels, selected arguments, results and errors.
  Exclude unsuitable contexts via scope. Use the standard provider if you
  need `project`. A completed-turn decision comes too late for an early send.
- The provider opens the same Session, appends selected work between steps
  and finishes with the remaining messages and a turn end. A call's text
  commentary can arrive later than its tool record. Before a model call the
  harness checks once for pending thoughts. Each early request has a 1.5 s
  deadline. There is no wait loop. A late thought may reach a later step
  or turn in that session, or never arrive.
- A thought and any source accompany just that model call as user context.
  The agent can check or ignore it. The next check or completed capture
  acknowledges delivery by sequence after the model call succeeds.
  An interrupted delivery can repeat. The integration does not copy the
  hint into conversation history. A reply can still quote it.
- Hindsight can retrieve other memories in the bank and send work and
  evidence to its configured model. Even if no suggestion returns, there
  can be inference charges, server logs and retained history. A delivered
  suggestion also uses the agent's model context.

## Recover a failed save

To keep failed completed batches across sessions, supply a private
[eve document backend](https://eve.dev/docs/memory/file). For example, with
a configured private Blob store, add this option to either provider.

```ts
import { vercelBlob } from "eve/memory/file/vercel";

const recovery = {
  backend: vercelBlob({ prefix: "history/pending" }),
  tenant: "workspace-a",
  maxAgeMs: 15 * 60 * 1000,
};
```

Use `hindsightSessions({ recovery })`, or include `recovery` in
`hindsightWithThoughts`. Keep the tenant identifier stable across key
rotation and distinct for each service account boundary. The document key
also binds the API URL and resolved bank. Changing either selects another
queue. Nothing probes or forwards to a corrected endpoint.

Transport failures, HTTP 401, 403, 404, 408, 429 and server errors can leave
a pending batch. On later turn starts the same owner can recover up to four
batches in order with a two-second replay budget. Replay uses the original
Session, message IDs and timestamps with current credentials. It skips
incompatible document or thought settings. A failed resend stops that pass.
A blocked batch does not prevent new capture. Late arrivals can follow newer
messages in storage order. An interrupted write can leave a gap.

Pending documents contain projected content, including any sensitive tool
fields. They exclude connection credentials. The limit per key is 32 batches
and 512 KiB of JSON. Full or unavailable storage leaves a logged gap.
Conditional writes protect concurrent changes. No process runs in the
background. Expired batches are skipped and pruned on access. Empty queues
are overwritten with `[]`. Configure deletion, old-version cleanup and
retention for idle keys at the backend. Keep `maxAgeMs` shorter than the
server's retention and deduplication windows. Before deleting history,
stop writes and remove pending copies too. A resend can restore deleted
data. Disabling recovery alone leaves those copies in place.

### Before narrowing capture

Recovery resends the previously authorized batch. Removing a tool from
`includeTools` or tightening `project` does not filter pending copies.
Use a dedicated private backend prefix or store for each retention policy,
as in the Blob example above.

1. Stop all workers that use the old policy and let in-flight sends finish.
2. Use the backend's administrative controls to retire the entire old
   prefix or store, including idle keys and prior versions. Verify removal
   or restrict access until the backend's retention period permits deletion.
   Rotating credentials or disabling replay alone does not erase copies.
3. Start the narrower configuration with a fresh, empty private prefix or
   store. Keep old versions and restores out of the new location.

This discards any unsent work under that prefix. Handle existing Sessions
and derived knowledge separately.

## Failure and retention

A native eve state marker records the opening position, scope and input digest.
The position accounts for framework state messages that eve can insert
before the request, such as a connection catalog.
A missing or rewritten boundary (including some compactions), cancelled or
failed turn, or failed append can leave a gap. Capture errors log the stage
and opaque operation reference without suppressing the answer. Hindsight
1.4.1 accepts up to 500 messages per append and keeps at most 100,000
characters of each message's content, including labels.

Capture retries the same Sessions batch once after a fetch interruption
or HTTP 408, 429, 500, 502, 503 or 504. Both attempts share one eight-second
deadline and honor cancellation. The usual delay is 200 ms. A one-second
`Retry-After` raises it to one second. Longer or unrecognized delays stop
the immediate retry. Recovery is optional. There is no fallback destination.

If the first write succeeded but its response was lost, Hindsight 1.4.1
recognizes the same message IDs in that bank and session. This protection
lasts only while the server remembers those IDs. A late replay can restore
expired text.

Reads have an eight-second deadline and honor cancellation. Missing
previews and sequence gaps can yield partial results. A missing session
or bank is different from a successful empty search. A 404 can also mean
the server has Sessions disabled. History cannot certify completeness.

Ending or clearing an eve session leaves Hindsight data intact. Turn expiry
can leave session metadata. Deleting a Session does not remove its document.
Delete derived documents separately and verify pending work, facts,
observations, logs and backups.
