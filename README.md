# @josxa/opencode-recall

[![npm](https://img.shields.io/npm/v/%40josxa%2Fopencode-recall.svg)](https://www.npmjs.com/package/@josxa/opencode-recall)
[![CI](https://github.com/JosXa/opencode-recall/actions/workflows/ci.yml/badge.svg)](https://github.com/JosXa/opencode-recall/actions/workflows/ci.yml)
[![license](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

> 🧠 **Searchable memory for [OpenCode](https://opencode.ai).** Ask *"what did we figure out about X last month?"* and the agent actually finds it.

Every OpenCode session is already saved locally. Recall makes them searchable, so the agent can pull the right slice of a past conversation back into context on demand, instead of you re-explaining yourself or dumping whole sessions into the prompt.

```text
          you ask                             you (or the agent) follow up
  "what did we figure out                    "show me more around that one"
   about rate limiting?"                        "what came right before?"
             │                                              │
             ▼                                              ▼
   ┌────────────────────┐                      ┌──────────────────────────┐
   │   search history   │ ─ hits + cursors ──► │   ranked snippets        │
   └────────────────────┘                      └────────────┬─────────────┘
                                                            │
                                                      pick a cursor
                                                            │
                                                            ▼
                                               ┌──────────────────────────┐
                                       ┌──────►│   read transcript        │
                                       │       └────────────┬─────────────┘
                                       │                    │
                                       │          transcript + cursors
                                       │                    │
                                       │                    ▼
                                       │       ┌──────────────────────────┐
                                      next page
                                       └──────►│   pull surrounding       │
                                               │   messages (ChatML)      │
                                               └──────────────────────────┘
```

## Why Recall?

Semantic search scores existing embeddings with the native `sqlite-vec` extension
inside SQLite. Only the best candidate rows cross into JavaScript. The scan keeps
cosine similarity, Unicode keyword boosts, and date/directory/session filters;
existing sidecars need no rebuild. Vectors with a different model or dimension
are excluded. This shared engine serves the SDK and OpenCode history tools.

To compare speed, peak process memory, and top-result overlap against a built
baseline checkout, run `node scripts/benchmark-search.mjs BASELINE_ROOT SIDECAR`.
The benchmark starts fresh processes, alternates execution order, reuses each
query embedding, and does not sync history. It measures vector search separately
from embedding generation and lexical search.

You've already solved this problem. You debugged this exact error six weeks ago in another project. You worked out the deploy steps in a session you can't find anymore. The knowledge is *there*, sitting in `opencode.db`, but the agent can't see it.

Recall fixes that:

🔎 **Find the right session in seconds.** Hybrid lexical + semantic search across every project you've used OpenCode in.

📜 **Read the actual conversation, not a summary.** The agent pages a bounded window of messages around the match. Tool calls, patches, and file attachments render as structured ChatML, not a wall of JSON.

🎯 **Explicit by design.** Recall doesn't auto-inject memories. You (or the agent, when you ask) decide when to search. Your context window stays lean and you always know why something showed up in the prompt.

🔒 **Local and read-only.** Your `opencode.db` is never written to. The embedding index lives in a sidecar SQLite file you can delete any time.

## What it looks like

**Simple recall: "remind me how we did this."**

![Recall asking how trusted publishing was set up, agent runs history_search then history_read and returns the workflow config, publish command, and release flow](./assets/screenshot-01.png)

**Iterative recall: agent reformulates the search when the first pass is thin.**

![Recall asking about filenames for match markers, agent runs an initial broad search, then a narrower one with stronger terms and a directory filter, then returns a precise file list](./assets/screenshot-02.png)

## Install

Add the package to your OpenCode V2 config:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["@josxa/opencode-recall"]
}
```

Recall requires OpenCode 2. Install `@josxa/opencode-recall@latest` for the current release.

To run from source, build a checkout with Node.js and pnpm and register its `dist` directory as `file:///path/to/opencode-recall/dist`:

```sh
git clone git@github.com:JosXa/opencode-recall.git
cd opencode-recall
pnpm install --frozen-lockfile
pnpm run build
```

## Prompt autocomplete (opt in)

<!-- Prompt behavior and controls from tui.tsx and src/autocomplete-*.ts -->

Recall suggests text at the cursor. While you type, Recall
pre-warms earlier human prompts with similar prefixes on word boundaries (throttled
so fast typing stays light on CPU), then sends one recall-assisted request to
`autocompleteModel` after a 150 ms typing pause and streams tokens straight into the
ghost overlay as they arrive. Cached suggestions and prefetched continuations stay
reusable across pauses. When a turn ends, the session's model suggests a short next
action in the empty input. After `/undo`, Recall uses `autocompleteModel` with
the visible conversation so reverted messages cannot steer the suggestion.
Suggestions stay outside the edit buffer until you accept
them. After 500 ms without typing, a small gray `•` pulses inside the caret cell while
generation runs without an available suggestion. The dot hides as soon as the first
streamed words appear. Its display delay is separate from autocomplete timing. Edits
to trailing spaces keep the dot visible and preserve its display deadline. Cached
suggestions stay visible while a background refill runs.

Autocomplete is off by default. Turn it on in the server plugin registration
(`opencode.json`):

```jsonc
{
  "plugins": [{
    "package": "@josxa/opencode-recall",
    "options": {
      "autocomplete": true,
      "autocompleteModel": "anthropic/claude-sonnet-5#none"
    }
  }]
}
```

`autocompleteModel` takes `provider/model` with an optional `#variant` (defaults to
`openai/gpt-6-luna-fast` when unset). Recommended models:

- **`anthropic/claude-sonnet-5#none`** — best balance of wording quality and speed (no reasoning overhead).
- **`anthropic/claude-haiku-5-5#none`** — lowest latency when speed matters most.

Typing suggestions use OpenCode's stateless generation by default, or go through a
provider plugin's `josxa.generate.<provider>` RPC when one is registered (streaming
`delta` events live into the prompt and caching both the static system prefix with the
current repository's `AGENTS.md` files up to `.git`—never global `AGENTS.md`—and the
stable turn context across pauses). Other plugins can also report pane presence via
`josxa.recall.autocomplete/setPresence` (`focused`, `visible`, `background`, `unknown`)
so Recall skips idle pre-warming and empty-prompt `next` calls while backgrounded,
pre-warms situation history when visible, and fires `next` on focus; when no presence
plugin reports, Recall behaves as always active.

Also register the same package in the TUI configuration (`cli.json`) so the
prompt can show suggestions. The TUI follows the connected server: while the
server leaves autocomplete off, or does not load Recall at all, the TUI shows
nothing and starts no model requests. Restart the server after changing these
settings.

The preview shows up to three sentences, with the next **Right**-arrow fragment shaded
brighter than the rest of the preview so the stopping point is visible at a glance.
Press **Right** or **Ctrl+Y** to accept the brighter phrase. The model marks places where you
might change direction, such as before a condition or another action. For example,
after `Wait`, one press can add ` for the build to finish` and the next can add
` before merging.` After a heading or in a list, Recall can suggest up to three items.
**Right** accepts one whole item, including its line break and marker.
Press **Escape** to dismiss the rest.
When the prompt is empty, Recall waits for you to accept the suggestion before
requesting more text. As you type, short prose replies start one background
request before the first acceptance.
Longer replies refill as you use the cached chunks.
Adding, deleting, or replacing trailing spaces preserves the debounce deadline,
active generation, and cached chunks. Other edits or dismissal cancel the background request.
Superseded generations abort and close their upstream provider connections.
**Ctrl+Right**, **Alt+Right**, or **Alt+Y** accepts one word. **Enter** submits only
the text you have typed or accepted. Suggestions hide while you select text,
use shell mode or open snippets and native menus.

Moving the cursor hides the suggestion so the arrow keys can navigate. If you
return to the same spot in an unchanged draft and pause for 150 ms, Recall
shows the cached suggestion again. Press **Escape** to dismiss it.
When you type, Recall uses both sides of the cursor to suggest a short insertion.
If the rest of the line is blank and the suggestion fits, Recall shows it inline
where **Right** and **Ctrl+Y** both accept. Whenever text follows the cursor on
the same line, such as a closing `)`, quote, backtick, or later words, all arrow
keys keep moving or selecting text. Recall shows `↳` with a `ctrl+y` hint below
the draft, and **Ctrl+Y** accepts the phrase while **Alt+Y** accepts one word.
Recall hides insertions too wide for that row. For example, accepting `tests` in
`run the unit | before merging` inserts it at `|` and preserves ` before merging`.

At the end of a draft, trailing spaces and blank lines can follow the cursor.
Suggestions wrap inside the prompt using the available rows. Recall
temporarily reserves extra input height within OpenCode's limit and restores it
when the suggestion hides. Longer suggestions are clipped at that limit.

Recall searches past conversations for up to five earlier `(assistant, user)`
exchanges from other sessions. It embeds the draft and a topic-anchored draft
alongside windows of the latest assistant reply, adds role-filtered lexical
matches, and cross-scores each candidate against both the draft and reply so
mid-turn assistant narration is skipped. Retrieval fans out across parallel
worker shards and a dedicated lexical worker while reusing warmed reply
embeddings and candidates for the active turn. Each exchange passes a compact
snippet of the earlier assistant reply alongside your prompt. The model uses
these examples to predict your next request and wording. An earlier approval
gives no permission to act in the current conversation.

Recall uses your wording before snippet expansion. It strips quoted lines,
image markers and skill notices, then skips short acknowledgements, links,
fenced code and examples longer than 400 characters. In a fork or
after `/undo`, Recall skips examples so later messages from the original
conversation cannot influence the completion. For ordinary drafts it excludes
subagents, the active session, and known automated prompts. Typing generation
sends the draft, preceding user message, recent assistant reply, and selected
examples to the configured provider.
An idle suggestion adds no messages to history.

### Evaluate follow-up suggestions

<!-- eval:autocomplete in package.json, scripts/evaluate-autocomplete.ts and scripts/autocomplete-intent.ts -->

`prepare` samples one follow-up per conversation from local OpenCode V2
history. It splits the first paragraph after a premise, a connector such as
"so" or "but", or an opening sentence. It saves the visible context, the
draft and the rest of the paragraph in `cases.json`. Recall keeps only
examples it can also find in submissions from other sessions at least 30
seconds before the draft. It excludes copies of the hidden continuation.

```sh
dir="$HOME/.local/share/opencode-recall/evals/intent-v1"
pnpm run eval:autocomplete prepare --output "$dir"
pnpm run eval:autocomplete run --output "$dir" --name before
# After changing the autocomplete prompt:
pnpm run eval:autocomplete run --output "$dir" --name trial --compare before
```

To measure the effect of history, run the same cases with three settings.
`none` omits examples. `style` and `intent` use the same examples. `style`
limits their use to wording. The default, `intent`, also uses your past
choices to predict what you might ask for next.

```sh
pnpm run eval:autocomplete run --output "$dir" --name none --history none
pnpm run eval:autocomplete run --output "$dir" --name style --history style
pnpm run eval:autocomplete run --output "$dir" --name intent --compare style
```

Keep the directory private. `run` sends the context, examples and draft to
Sonnet 5 through OpenCode. Sonnet 5.5 compares the suggestion with the hidden
text: **2** for the same intent and constraints, **1** for a useful partial
match, **0** for a miss or an empty suggestion. Each report includes reasons,
the number of exact matches and how often the first four words matched.
The replay uses the checkout's typing prompt and skips current `AGENTS.md`
files because they may have changed since the conversation. Models can vary
between runs. Use a new name for each run. Repeat an interrupted command to
resume it. Comparisons require the same cases, judge and rubric.
The provider plugin must expose `josxa.generate.<provider>`
with `textWithCache` for `--model` and `textWithSystem` for `--judge`.

To compare backends against held-out conversations, run
`pnpm run benchmark:autocomplete prepare`, then
`pnpm run benchmark:autocomplete run`. Results contain private prompt text and
are stored outside the repository.

## Set up embeddings (Ollama)

Semantic search uses [Ollama](https://ollama.com) running locally. Install it, that's it:

```sh
ollama --version  # should print a version. install from https://ollama.com/download if not.
```

Everything else is handled for you. The first `history_search` call will start `ollama serve` if it isn't running, pull the default embedding model (`all-minilm`, small and fast) if it isn't installed, and build the sidecar index. Subsequent calls reuse it and synchronize only sessions changed since the previous search.

Lexical search still works without Ollama, but you lose paraphrase recall, which is half the value.

## Add a decision model (optional)

Recall works without one. A decision model is a fast classifier such as [TypeSafe Jev](https://typesafe.ai) or Microsoft Decision-1: it answers yes/no questions about a piece of text with a probability, in a fraction of a second, and writes no prose. Adding one splits the work of a recall run three ways:

| Who | Does |
|---|---|
| Recall agent (your chat model) | Turns the request into search queries and yes/no criteria such as "the session decides which database to use", reads the returned passages, follows their cursors with `history_read` when it needs more context, and writes the answer. |
| `history_find` (plugin code) | Runs the queries through lexical and semantic search, collects about 30 candidate sessions, cuts each into excerpts and segments, sends them to the decision model in parallel, and packs the best passages, with cursors, into one tool result. |
| Decision model | Answers the agent's criteria for every candidate session and every transcript segment of the best sessions. It never sees the original request and never writes text. |

The decision model does the sifting, which used to take the agent several search and read turns. The agent keeps the judgment that needs language: what to look for and what the evidence means.

On an eval of 40 real-world recall requests, compared with the standard tools:

| | Standard tools | With Jev |
|---|---|---|
| Cites the right session | 64% | 79% |
| Key facts found | 56% | 63% |
| Answers with every fact | 18% | 34% |
| Agent turns | 4.1 | 3.4 |
| Tool output the agent reads | 80k chars | 39k chars |
| Cost per recall | $0.005 | $0.024 |

Most of the extra cost is decision-model input at $0.042 per million tokens.

Setup takes two steps:

1. Register a decision model in OpenCode with `"type": "decision"`. OpenCode ships adapters for TypeSafe and OpenAI-compatible decision endpoints; see [the provider example below](#one-call-evidence-search-with-a-decision-model). Check that OpenCode lists it with `opencode api get "/api/model?types=decision"`.
2. Name it in `recall.jsonc`. An ordered list lets one shared config serve machines with different providers; Recall uses the first one OpenCode lists:

   ```jsonc
   {
     "judge": { "model": ["litellm/microsoft-decision-1", "typesafe-ai/jev-latest"] }
   }
   ```

If the decision model is missing, runs out of credits or fails mid-run, Recall falls back to its standard tools, so a broken judge never breaks recall.

## How to actually use it

Recall is explicit. Ask the dedicated subagent when you want old session context:

```text
@recall how did we set up trusted publishing last time?
@recall find the session where we debugged recall lookup accuracy
@recall what did we decide about the rate limiter design?
```

The `recall` subagent starts with fresh context, searches and reads past sessions, then returns only a concise answer to the parent agent. It reports useful source session ids, titles, and directories, but not internal `msg_...` cursors unless you explicitly ask for raw read anchors. That gives you the useful part of session-level querying without dumping raw transcript pages into the main conversation. If you ask a follow-up about the same recalled session, the parent should invoke `@recall` again instead of answering from memory.

The subagent only checks OpenCode history. It does not read current files, run commands, or verify whether old session facts are still true.

Some natural-language prompts that should trigger recall:

- *"Recall how we set up the GitHub Actions release workflow."*
- *"Did we ever debug the Postgres connection pool exhaustion? Find that conversation."*
- *"Pull up the session where we discussed the rate limiter design."*
- *"Search my history for anything about Figma MCP and Azure."*
- *"What were the file names involved when we worked on the timeline component?"*

The recall subagent runs `history_search`, picks a promising hit, calls `history_read` to load the surrounding messages, and can page forward or back if more context is needed.

## Configuration

Recall creates a config file automatically on first use:

```text
<opencode-config-base-path>/recall.jsonc
```

On a normal Linux/macOS setup that is `~/.config/opencode/recall.jsonc`.

Most users never need to edit it. Open it when your OpenCode database lives somewhere unusual, you want the sidecar index somewhere else, or you want to try a different embedding model.

```jsonc
{
  "$schema": "https://raw.githubusercontent.com/JosXa/opencode-recall/main/schema/config.schema.json",

  "database": {
    // OpenCode session database. Opened read-only; recall never writes here.
    // Default: ~/.local/share/opencode/opencode.db
    "path": "~/.local/share/opencode/opencode.db",

    // Sidecar embedding index. Safe to delete; rebuilt on next search.
    // Default: a filename derived from the canonical source path.
    "indexPath": "~/.local/share/opencode/opencode-recall-index.db"
  },

  "embeddings": {
    // Ollama base URL.
    // Default: http://127.0.0.1:11434
    "ollamaUrl": "http://127.0.0.1:11434",

    // Try "mxbai-embed-large" for higher quality at the cost of speed and memory.
    // Default: all-minilm
    "model": "all-minilm"
  }
}
```

Environment variables still work as overrides for CI, MCP, and temporary experiments: `OPENCODE_DB_PATH`, `OPENCODE_RECALL_DB_PATH`, `OPENCODE_RECALL_OLLAMA_URL`, and `OPENCODE_RECALL_EMBED_MODEL`.

### One-call evidence search with a decision model

Set `judge.model` to a decision model such as `typesafe-ai/jev-latest` to give the recall agent the `history_find` tool and a two-turn prompt:

```jsonc
{
  "judge": {
    "model": "typesafe-ai/jev-latest",
    // Optional tuning; see schema/config.schema.json for every knob and its default.
    "maxRunTokens": 800000,
    "scan": { "excludeDirectories": ["/shepherd/topic-agent/", "/oca/jobs/"] }
  }
}
```

`history_find({ queries, criteria, withinDays?, after?, before?, directory?, currentSession?, maxChars? })` runs all queries through one lexical and semantic search. With a time window, or with no queries, it also has the decision model score compact digests of every main session in the window, so sessions described only by a screenshot or a file name still surface. It judges every candidate session against each criterion, reads the whole transcript of the best sessions in segments (tool calls included) and returns the matching sessions with their best segments and passages, cursors and probabilities. Verdicts, segment scores and matching sessions are kept for the rest of the recall run, so a second call is cheap; `judge.maxRunTokens` caps the decision-model input per run. `history_read` gains a `criteria` option that returns only the matching segments of the containing session. `currentSession` works as in `history_search`; with `only`, `history_find` skips search and scan and judges the segments of the calling session directly, or returns a plain window of it when the judge is down.

With a working judge, the recall agent sees `history_find`, `history_read` and `session_save`. Without one, the agent keeps the four original history tools and prompt. The first line of every judged tool result reports decision-model usage as `[jev calls=<n> input_tokens=<t> ms=<wall>]`.

The judge must be registered in OpenCode as a decision model (`"type": "decision"`). OpenCode ships the TypeSafe adapter, so a provider entry is enough:

```jsonc
{
  "providers": {
    "typesafe-ai": {
      "env": ["TYPESAFE_API_KEY"],
      "package": "@opencode/ai/providers/typesafe-ai/decisions",
      "models": {
        "jev-latest": {
          "type": "decision",
          "capabilities": { "tools": false, "input": ["text", "image"], "output": ["decision"], "temperature": false },
          "limit": { "context": 64000, "output": 0 }
        }
      }
    }
  }
}
```

`judge.model` also takes an ordered list such as `["litellm/microsoft-decision-1", "typesafe-ai/jev-latest"]`. Recall uses the first model that OpenCode lists as an enabled decision model, so one shared `recall.jsonc` can serve machines with different providers.

Recall checks the judge at every prompt. When `judge` is unset, names no model that OpenCode lists as an enabled decision model, or the decision API is missing, recall offers the original tools and prompt. When the judge fails during a run (HTTP errors, exhausted credits, timeouts after `judge.timeoutMs`, malformed answers), `history_find` answers the same call with `history_search` results, `history_read` returns a plain window, and the next turn switches to the original tools. Recall retries the judge after 10 minutes. When a run spends `judge.maxRunTokens`, `history_find` also returns `history_search` results for the rest of that run.

OpenCode applies global permission rules after plugin agent transforms, so a global `subagent` or `shell` allow would reach the recall agent. Restate the recall sandbox in your config and list every Recall tool:

```jsonc
{
  "agents": {
    "recall": {
      "permissions": [
        { "action": "*", "resource": "*", "effect": "deny" },
        { "action": "execute", "resource": "*", "effect": "allow" },
        { "action": "history_find", "resource": "*", "effect": "allow" },
        { "action": "history_search", "resource": "*", "effect": "allow" },
        { "action": "history_read", "resource": "*", "effect": "allow" },
        { "action": "session_index", "resource": "*", "effect": "allow" },
        { "action": "session_save", "resource": "*", "effect": "allow" }
      ]
    }
  }
}
```

### Read V1 and V2 history from either runtime

Set the same named sources in both runtimes' `recall.jsonc` files:

```jsonc
{
  "database": {
    "sources": [
      { "id": "v1", "path": "~/.local/share/opencode/opencode.db", "indexPath": "~/.local/share/opencode/recall-v1.db" },
      { "id": "v2", "path": "~/.local/share/opencode/opencode-v2.db", "indexPath": "~/.local/share/opencode/recall-v2.db" }
    ]
  }
}
```

Each source has one sidecar shared by all Recall hosts. Event cursors, embeddings, sync locks and stale-row cleanup remain local to that source. Source databases remain read-only, and the hosts keep their own session databases. Missing sources are skipped without opening or pruning their sidecars. A cursor naming an unavailable source reports an error.

Source IDs must be unique and contain only letters, digits, `_` or `-`. Keep them stable across configs so saved cursors remain usable. Each canonical source path must be unique, each sidecar must be unique, and a sidecar cannot alias any source. Existing symlinks are resolved. A sidecar records its source identity atomically; conflicting configurations fail instead of reconciling the wrong database. Existing unbound indexes are rebuilt when first bound because their source cannot be established reliably. Use fresh per-source sidecars when migrating a previously shared index.

With multiple sources, results include `sourceId`, and cursors are qualified, for example `v1::msg_example` or `v2::ses_example`. Copy these exact values into read and save calls, including navigation cursors. Do not append offsets. Raw `msg_...` and `ses_...` inputs still work when only one available source contains the ID; ambiguous IDs produce an error listing qualified choices. Copies in different sources remain distinct results, and ranking, result limits, recent entries and session lists merge globally. A qualified `excludeSessionId` filters only that source; a raw exclusion applies to every source. Current-session exclusion is scoped to the host database when it matches a configured source.

The SDK accepts the same list as `new OpenCodeRecall({ sources: [...] })` or `searchHistory(query, { sources: [...] })`. Hits and transcript windows retain raw IDs plus `sourceId`; use the `cursor` and navigation fields to read. The worker SDK and direct SDK with a custom embedding provider share the same federation coordinator.

Pass `excludeSubagents: true` to `searchHistory`, `sessionIndex`, or their `OpenCodeRecall` methods to return only main sessions. The `history_search` and `session_index` tools expose the same option. It uses the source session's `parent_id`, across V1 and V2, and filters before lexical and semantic candidate limits so child sessions cannot crowd out main results. The default includes all sessions; titles and agent names do not determine parentage.

`database.path` / `database.indexPath` and SDK `historyDbPath` / `sidecarDbPath` remain supported for one source, with unchanged cursor output. The default source follows `OPENCODE_DB`, or `opencode.db` in the OpenCode data directory. Default sidecars use `opencode-recall-<source-path-hash>.db` so V1 and V2 cannot accidentally share an index. `OPENCODE_DB_PATH` or `OPENCODE_RECALL_DB_PATH` suppresses the configured source list for isolated runs; explicit SDK source lists take precedence. The former `legacyPath` option resolves to a separate `legacy` source; new configurations should use `sources`.

Run `pnpm run eval:embeddings` to compare installed embedding models against the local regression cases in [`docs/real-history-regressions.md`](./docs/real-history-regressions.md).

### Choosing the `recall` subagent model

Recall creates the native OpenCode V2 `recall` agent and preserves settings in `agents.recall`. The plugin supplies its description, subagent mode, system prompt, and history permissions. Other agent settings, including `model` and `request`, stay under your control. If the configured model is unavailable, Recall removes that stale selection and lets OpenCode resolve its normal default model.

For example, configure a fast, low-reasoning model for Recall independently of the parent agent. **`anthropic/claude-haiku-5-5#low`** is recommended for fast two-turn synthesis without overthinking:

```jsonc
// ~/.config/opencode/opencode.json
{
  "$schema": "https://opencode.ai/config.json",
  "agents": {
    "recall": {
      "model": "anthropic/claude-haiku-5-5#low"
    }
  }
}
```

Recall keeps an available configured model when a parent agent uses a different one, matching native OpenCode subagent behavior. Each machine can select a provider and model available in its own OpenCode configuration. When `agents.recall.model` is unset or unavailable, Recall uses OpenCode's normal default model resolution.

## Tool reference

Recall exposes four history tools through Code Mode. Only the `recall` subagent can call them; Recall denies them for every other agent, so history pages stay out of the parent context.

The history reader detects V1 tables and native V2 session projections. V2 transcripts follow the stored session sequence and retain user text, assistant text, tool inputs/results, attachment metadata, and conversation checkpoints. Recall opens the source database read-only and keeps its search index in a separate database. When both schemas exist, V2 sessions take precedence over older copies with the same session ID.

Without an explicit Recall database path, the reader follows the host's `OPENCODE_DB` setting. Relative host paths resolve below the OpenCode data directory. `database.path` in `recall.jsonc` can select a historical V1 database, and `OPENCODE_DB_PATH` remains the highest-priority Recall override.

When V1 and V2 history live in separate files, configure named `database.sources` as described above. Each source retains its own event cursor and embedding index.

<details>
<summary><code>session_index</code>: browse sessions by recency and usefulness</summary>

| Arg      | Type     | Notes                                                                                                  |
| -------- | -------- | ------------------------------------------------------------------------------------------------------ |
| `n`      | number   | Max sessions (default `20`, max `100`).                                                                |
| `title`  | string   | Case-insensitive session title filter.                                                                |
| `directory` | string   | Exact OpenCode session directory filter.                                                               |
| `after`  | ISO date | Only sessions updated at or after this timestamp.                                                      |
| `before` | ISO date | Only sessions updated at or before this timestamp. With `currentSession: exclude`, defaults to *now - 30 s*.  |
| `currentSession` | `exclude` \| `include` \| `only` | The session that called recall. `exclude` (default) leaves it out, `include` searches it with all others, `only` looks only inside it. The recall subagent's own session is always left out. |

Returns newest-first session rows with a `ses_...` cursor for `history_read` and quick usefulness signals:

```jsonc
[
  {
    "cursor": "ses_...",
    "sid": "ses_...",
    "title": "Release debugging notes",
    "directory": "/Users/you/projects/foo",
    "updated": "2026-04-12T08:21:44.000Z",
    "messages": 84,
    "turns": 18,
    "assistantMessages": 32,
    "toolMessages": 9,
    "textParts": 76,
    "approxContextChars": 118420
  }
]
```

Use this when you do not have a search term yet and want to spot substantial past sessions at a glance.

</details>

<details>
<summary><code>session_save</code>: materialize a session file</summary>

| Arg      | Type                             | Notes                                           |
| -------- | -------------------------------- | ----------------------------------------------- |
| `cursor` | string                           | **Required.** An exact session cursor, including source-qualified `ses_...` cursors. |
| `path`   | string                           | **Required.** Workspace-relative destination.   |
| `format` | `chatml` \| `markdown` \| `jsonl` | Transcript encoding. Default `chatml`.          |

Writes the full normalized session transcript and returns a compact receipt:

```jsonc
{
  "path": "recall/ses_....chatml",
  "bytes": 48321,
  "messages": 94
}
```

The destination is always overwritten and must stay inside the active workspace.

</details>

<details>
<summary><code>history_search</code>: return ranked hits for a query</summary>

| Arg      | Type     | Notes                                                                                                  |
| -------- | -------- | ------------------------------------------------------------------------------------------------------ |
| `q`      | string   | **Required.** Free-text query.                                                                         |
| `n`      | number   | Max hits (default `8`, max `25`).                                                                      |
| `directory` | string   | Exact OpenCode session directory filter.                                                               |
| `after`  | ISO date | Only messages at or after this timestamp.                                                              |
| `before` | ISO date | Only messages at or before this timestamp. With `currentSession: exclude`, defaults to *now − 30 s*.  |
| `currentSession` | `exclude` \| `include` \| `only` | The session that called recall. `exclude` (default) leaves it out, `include` searches it with all others, `only` looks only inside it. The recall subagent's own session is always left out. |

Returns a JSON array of compact hits:

```jsonc
[
  {
    "cursor": "msg_…",     // opaque; pass to history_read
    "sid":    "ses_…",     // OpenCode session id
    "dir":    "/Users/you/projects/foo",
    "title":  "Figma MCP server on Azure API Center",
    "time":   "2026-04-12T08:21:44.000Z",
    "role":   "assistant",
    "score":  0.7421,
    "text":   "…snippet capped at 280 chars…"
  }
]
```

</details>

<details>
<summary><code>history_read</code>: read a bounded transcript window around a cursor</summary>

| Arg      | Type   | Notes                                                                                          |
| -------- | ------ | ---------------------------------------------------------------------------------------------- |
| `cursor` | string | **Required.** An exact cursor from search or navigation, including source-qualified cursors; raw `msg_…` and `ses_…` inputs also work when unambiguous. |
| `mode`   | string | `around` (default), `next`, `prev`, `head`, or `tail`. `full` is rejected; page instead.        |
| `n`      | number | Message count. Default `12`, max `50`.                                                         |

Returns a ChatML-like transcript window:

```xml
<hist sid="ses_…" dir="/…" mode="around" range="42-53" anchor="48" total="120" title="…">
<|im_start|>user name="msg_…" index="42" time="2026-04-12T08:21:44.000Z"
…text and tool_call blocks…
<|im_end|>
…more messages…
<nav cur="…" prev="…" head="…" next="…" tail="…" />
</hist>
```

Tool calls, patches, and file attachments render as structured tags with explicit `truncated` / `original_chars` markers when content is capped. The `<nav/>` element gives the agent cursors to keep paging without re-searching. To read from the end upward, start with `mode="tail"`, then pass the returned `prev` cursor back with `mode="prev"` until enough context is loaded. `mode="full"` is intentionally rejected because large transcript responses can still be truncated by the outer tool transport.

</details>

## How it works

```text
┌───────────────────┐    history_search    ┌──────────────────────┐
│     OpenCode      │ ───────────────────► │  Ranked anchors      │
│                   │                      │  (opaque cursors)    │
└───────────────────┘ ◄─────────────┐      └──────────┬───────────┘
         │      history_read        │                 │
         ▼                          │ ChatML window   │
┌───────────────────┐   pagination  │                 │
│  ChatML window    │ ◄─────────────┘                 │
│  with <nav/>      │                                 │
└───────────────────┘                                 │
                                                      ▼
                                     ┌──────────────────────────────┐
                                     │  opencode.db   (read-only)   │
                                     │  + sidecar embedding index   │
                                     └──────────────────────────────┘
```

- **Source of truth.** `opencode.db` is opened read-only. The plugin never writes to it.
- **Sidecar index.** A separate SQLite database (`opencode-recall-index.db`) stores text chunks, content hashes, and `Float32` embedding blobs. Synthetic `session-title:<id>` rows are indexed so proper-noun title queries beat noisy snippet matches.
- **Tool calls.** What the agent wrote into tool calls and what they returned has its own full text index without embeddings. The index stores words only and reads the text for a match from `opencode.db`. Past recall searches are not indexed. After an upgrade, each search indexes older sessions for about 1.5 seconds, newest first, until all are covered.
- **Sync.** Searches use OpenCode's persisted event log to reconcile only changed sessions, including deletions. There is no watcher or background process. Existing sidecars upgrade automatically; custom eventless databases retain the timestamp fallback.
- **Ranking.** Lexical and semantic candidates are merged, scored with title/text/directory term ratios plus phrase boosts, filtered to require enough query-term overlap, and diversified to at most two hits per session. Three or more consecutive query words found in the same order count as an exact phrase and rank higher the longer the phrase is. Tool calls need all query words, tool results need them close together, and both rank below equal chat matches. A small semantic-rescue lane admits paraphrase matches that miss lexical filters but have high embedding similarity.
- **Reads.** Windows are computed by `row_number()` over `(session_id, time_created, id)`, then parts are normalized into `text | tool | patch | file` and capped (tool input 2 000 chars, output 6 000 chars).

## Development

```sh
pnpm install
pnpm run ai:check           # biome + tsc type-check
pnpm test                   # deterministic ranking + cursor tests
pnpm run eval:real-history  # regression suite against your local opencode.db
pnpm run build              # emits dist/
```

Code quality is enforced by `biome` and `tsc --noEmit`. See [`AGENTS.md`](./AGENTS.md) for the style guide.

## License

[MIT](./LICENSE) © JosXa
