# @eve-plus/hindsight

Give an eve agent tools to browse, search and read previous conversations. A completed
turn appends to [Hindsight Sessions](https://hindsight.ai/oss/developer/sessions).
The provider returns no automatic recall. It leaves eve in charge of sessions.

## Install

Use Node 24 or later, eve 1.28.0, and a compatible AI SDK (tested with 7.1.20).
Install from the release tag with pnpm. The package builds its JavaScript and
declarations from source during Git preparation.

```sh
pnpm add 'github:lexijamesesq/eve-plus#hindsight--v0.1.0&path:packages/hindsight'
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

```ts
// agent/memory/history.ts
import { hindsightSessions } from "@eve-plus/hindsight";
import { defineMemory } from "eve/memory";
import { byPrincipal } from "eve/memory/scope";

export default defineMemory({
  description: "Find and read previous conversations.",
  scope: byPrincipal,
  provider: hindsightSessions(),
});
```

Set HINDSIGHT_API_URL to your server's base URL and HINDSIGHT_API_KEY to its
API key. With no URL, the official integration defaults to Hindsight Cloud and
requires a key. Options `apiUrl` and `apiKey` override the environment. Pass
`apiKey: null` for an isolated server without authentication. To require a
specific destination, validate your URL before supplying it. Test with a
disposable server before sending conversations. Import, build and tool
registration require neither a network connection nor credentials.

[Choose a scope](https://eve.dev/docs/memory) for the audience that may read
the entire history. Each resolved key maps to one bank. Choose an explicit,
stable namespace per application and environment if paths can change. Returning
null from scope disables the slot. A session ID grants no access. For read-only
access, bind just the provider's tools with a null recall. For capture only,
bind its recall and capture together. Use identical namespaces and scopes on
corresponding readers and writers. Mount only one writer for an exchange.

Separate private and shared audiences even when the same person participates.
A principal alone cannot distinguish a direct message from a shared channel.
Check the authenticated caller and the conversation space in your scope
resolver. Disable the slot when the audience is unknown. A hook continuation
can inherit the caller’s identity. Use trusted application metadata on the
opening turn to identify automated input, and omit or label it in `project`.
If the application cannot distinguish it, disable capture for that context.
Do not treat inherited identity as evidence that a person spoke or approved
an action.

## Find an exchange

- `history__browse` returns recent sessions with a dated preview. Pass
  `nextOffset` as `offset` for another page.
- `history__search` takes `q` and an optional `session`. Each hit includes
  its sequence, time, matching snippet and the start of the message for
  attribution. Refine the words or session when `more` is true.
- `history__inspect` takes `session` and an optional one-based `from`.
  Start a few messages before a hit and pass `nextFrom` to continue.

Use `limit` from 1 to 8. Previews and snippets show up to 400 characters,
inspection up to 1,800 per message. Check `truncated` and follow the source
when you need the full text. The server stamps receipt time. Results are
historical evidence. Check current instructions, withdrawals, authorization
and delivery at the original source.

## Decide what to keep

Plain text input and assistant text are captured by default. Sender and source
labels travel with each message. An assistant's text does not establish delivery.
A mixed-principal steer has uncertain authorship. Framework messages, imported
history, reasoning and raw tool traffic are excluded. Text can still contain
sensitive information, including quotes from another conversation.

Use `project(message, ctx, { opening })` to replace a contribution with
`{ role, speaker, source, text }` or a list of contributions. Return null to
omit it, or undefined to keep the default. Roles are user and assistant.
For a communication tool select only the intended message and its safe receipt.
Never replay arbitrary results. For a channel that wraps input in prompts,
supply the original text and attribution from verified channel data. Slack
requires projection even under a custom channel name because its rendered
input can include earlier posts. Use trusted adapter data, never parse the
rendered prompt to recover the sender.
In this example the application’s verified adapter supplies `author`, `link`
and `body` as metadata when sending the opening message. These are
application fields. The standard Slack adapter does not populate them.
Read them on `ctx.session.turn.metadata`. They describe only the opening
message, so a later contribution needs its own verified source.

```ts
hindsightSessions({
  project(message, ctx, { opening }) {
    if (message.role !== "user") return undefined;
    const post = ctx.session.turn.metadata;
    if (!opening || typeof post?.body !== "string" ||
        typeof post.author !== "string" || typeof post.link !== "string") {
      throw new Error("Missing verified post");
    }
    return { role: "user", speaker: post.author, source: post.link, text: post.body };
  },
});
```

## Failure and retention

A native eve state marker records the opening position, scope and input digest
for the turn. Capture checks that marker before reading the settled history.
An absent marker, changed scope or rewritten opening block (including some
compactions) can leave a gap. There is no compaction writer. Cancelled or
failed turns and routines without a turn leave no record. A completed turn
can also outlive a failed append. Check eve's capture diagnostics for the
stage and opaque operation reference. A later successful search cannot
certify completeness.

Operations use an eight-second timeout and honor cancellation. Tools distinguish
missing banks or sessions, interrupted requests, timeout and unavailability
from a successful empty result. Missing previews or sequence gaps can give
partial results. Browse shows the first surviving message and its actual
sequence when an earlier message has expired. Search attaches a beginning
only when it belongs to the exact hit.

The provider requests neither documents nor background thoughts. Use dedicated
banks. Hindsight retention is independent of eve. Clearing or ending a session
does not erase the copy. Stable message IDs protect retries only while the server
remembers those IDs. Expiry can leave session metadata and a late replay may
restore expired text. Verify deletion separately, including any logs, backups
and derived records created by other integrations.
