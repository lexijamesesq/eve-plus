# @eve-plus/hindsight

Give an eve agent tools to browse, search and read previous conversations. A completed
turn appends to [Hindsight Sessions](https://hindsight.ai/oss/developer/sessions).
By default there is no automatic recall or extraction. eve runs the conversation.

## Install

Use Node 24 or later, eve 1.28.0, and a compatible AI SDK (tested with 7.1.20).
Install from the release tag with pnpm. The package builds its JavaScript and
declarations from source during Git preparation.

```sh
pnpm add 'github:lexijamesesq/eve-plus#hindsight--v0.1.1&path:packages/hindsight'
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

The slot sends one batch after a successful turn. It keeps ordinary user and
assistant text, including incoming peer messages. Labels use the caller
identity and available channel, space or schedule. They identify context.
A hook can inherit a caller, and a steer can mix speakers. Neither the caller
label nor an assistant reply proves who approved or delivered an action.
Framework input, separate imported history rows and reasoning are excluded.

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
  request and model context. Background thoughts stay off in all modes.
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

## Failure and retention

A native eve state marker records the opening position, scope and input digest.
A missing or rewritten boundary (including some compactions), cancelled or
failed turn, or failed append can leave a gap. Capture errors log the stage
and opaque operation reference without suppressing the answer. Hindsight
1.4.1 accepts up to 500 messages per append and keeps at most 100,000
characters of each message's content, including labels.

Capture retries the same Sessions batch once after a fetch interruption
or HTTP 408, 429, 500, 502, 503 or 504. Both attempts share one eight-second
deadline and honor cancellation. The usual delay is 200 ms. A one-second
`Retry-After` raises it to one second. Longer or unrecognized delays stop
the retry. There is no queue or fallback destination.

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
