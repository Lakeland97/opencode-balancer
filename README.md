# opencode-balancer

Multiple accounts per provider, automatic failover when one is rate limited, and one picker row
per model family that can be served by any provider you have an account for.

> [!IMPORTANT]
> **This fork is the maintained line.** Upstream
> [`thelioo/opencode-balancer`](https://github.com/thelioo/opencode-balancer) has been dormant
> since July 2026 and still targets the V1 plugin API, which OpenCode 2 refuses to load. Work
> continues here, on OpenCode 2 — this README documents that line.
>
> The original V1 plugin still lives at the repository root for OpenCode 1 users, and its
> documentation has moved to [`README-v1.md`](README-v1.md). It is no longer developed.

| | |
|---|---|
| OpenCode 2 | supported — this README |
| OpenCode 1 | the original V1 plugin, documented in [`README-v1.md`](README-v1.md) |
| Upstream | dormant since 2026-07-17 |

## Why this exists

The published package targets the V1 plugin API (`@opencode-ai/plugin`). OpenCode 2 refuses to
load it:

```
PluginModule.LoadError: Plugin must export a default definition with an id
and an effect or setup function.
```

Upstream `main` still depends on the V1 SDK, and the package's dashboard is a terminal UI, which
OpenCode Desktop does not render. This port keeps the account store and priority logic and
re-implements the integration on the V2 hook surface.

## What was ported

| Part | Status |
|---|---|
| `core/` account store and schema | keeps the upstream store; credential order and provider-priority automatic rows are ours |
| Credential capture | V2 `integration.list` / `connection.resolve`, synced on credential events |
| Credential injection | `session.hook("http.request")` instead of a global `fetch` patch |
| Rate-limit detection | `session.hook("http.response")` |
| Failover | `session.hook("retry")` forces a retry; the next request selects another account or connector |
| Control surface | `/balancer` command + `balancer_command` tool, plus the Desktop and terminal panels |
| Base URL / provider switching | the `balancer` provider, which routing rewrites per request |

## The Balancer provider

A session's model is readonly in V2, so the plugin cannot switch *providers* on an existing
session. It registers its own provider instead:

1. `balancer` exposes one virtual model per model family — `Balancer · DeepSeek V4.1 Flash` —
   collapsing the per-provider spellings (`deepseek/deepseek-v4.1-flash` and
   `deepseek-v4.1-flash`) into a single picker row.
2. Picking it pins the session to `balancer`, permanently.
3. On `model.request` the plugin chooses the credential in the balancer's order, then rewrites
   the API root, that credential's auth, and the body's `model` field to the connector's own id.
4. `http.response` parks a limited credential; `retry` moves the call to the next like-for-like
   target, so failover crosses providers and steps over credentials without the session noticing.

Families never mix wire formats: a model offered as `anthropic-compatible` gets its own row,
because routing only rewrites the `model` field and the request shape stays whatever the package
built.

## Accounts

Accounts are **not** added by hand. OpenCode is the one place credentials are managed: the balancer
reads every provider and credential OpenCode holds on startup and again whenever a credential is
connected, removed, or switched, and keeps its own copy so a request needs no host call.

That includes **two credentials on the same provider** — connect a personal key and a work key to the
same provider and they become two accounts, each with its own `use`, its own park and reason, and its
own line in the log. The account's name is the credential's own label, so nothing has to be typed.

Deleting a credential in OpenCode removes the account on the next sync; renaming one renames the
account, because the two are matched by the credential's id rather than its text.

**The credential is the unit the balancer routes by.** The panel lists one row per credential, in the
order the router walks them, and every row carries its own three switches:

- `enabled` — a switched-off credential is never chosen, and its row still shows what is parked on it;
- `free` — only models that cost nothing may be sent to it, see below;
- a **grip** — drag it to put the row where you want it in the credential order. That order sets the
  automatic rows' provider priority (provider priority is authoritative, see below); a provider's
  earliest credential decides its place, and candidate class only orders routes within one provider.
  Focused, the arrow keys move it one place, so the mouse is not the only way.

`use` tells a provider to serve with that credential: the row moves to the top of that provider's
rows, and picking a parked row is the retry it was waiting for, so `use` clears that credential's
cooldown. It is how you test whether a limit has lifted. Activating the same pending credential a
second time cancels the pending pick: the next request follows the order again, and a cooldown
already cleared stays cleared. Activating a different credential moves the pick.

## Model chains

Each row is an ordered list of **targets**. Each target is a `(provider, model)` pair. A row starts in
**automatic** order, where provider priority is authoritative: every loaded eligible provider appears
once, in its provider-priority slot (the provider's place comes from the earliest credential in the
panel's credential order), with its closest candidate group. Candidate class/tier only selects which
candidate a provider contributes and its order inside that provider (exact, same-version other
variants, lower same variant, versionless same variant, lower other variants, versionless other
variants, base last) — it does not reorder providers across the row. A provider that lacks the
selected version or variant, such as CommandCode without a 1214 model, still appears in its provider
slot with its closest available candidate instead of moving to the end. A provider's other variants or
lower/base models are not automatic fallbacks for that row; add them with a custom chain. Semantic
versions such as `5.2` and `5.3`, `4` and `4.1`, or a semantic version and its unversioned base stay
separate and are custom-chain-only, while build numbers such as `1017` and `1214` keep their
build-family fallback. On a paid credential the chosen group's free spelling is still tried before its
paid route; the free-only gate is unchanged. Editing the order — by adding, moving or removing a
target — stores the list, and from then on the row routes exactly as written until you `reset` it.

A target is any model the provider can actually route, so a chain may hold unrelated models. A chain
may repeat a provider when the models differ (`p1/m1 → p1/m2`); an exact duplicate `(provider, model)`
in one row is rejected, while the same `(provider, model)` may be used by several rows. Each target
routes with its own model id, published window and model-limit behavior. Each provider's credentials
are tried in the order the panel shows them.

```sh
/balancer chain deepseek-v4.1-flash                        # targets, in the order they are tried
/balancer chain deepseek-v4.1-flash add commandcode deepseek-v4.1-flash
/balancer chain deepseek-v4.1-flash add commandcode deepseek-v4.1-flash-eco
/balancer chain deepseek-v4.1-flash up commandcode deepseek-v4.1-flash-eco
/balancer chain deepseek-v4.1-flash remove commandcode deepseek-v4.1-flash-eco
/balancer chain deepseek-v4.1-flash up commandcode          # provider-only works when it appears once
/balancer chain deepseek-v4.1-flash remove commandcode
/balancer chain deepseek-v4.1-flash reset                  # back to automatic provider-priority order
```

`remove`, `up` and `down` take an optional trailing `<model>` after the provider: when that provider
appears more than once in the row the model is required (or the command lists the provider's targets
and writes nothing); when it appears once the old provider-only form still works.

A credential can also be told to use **free models only** — useful when you keep no credits on it. The
balancer then points that credential at its provider's own free spelling of the model the row matched
(`deepseek-v4.1-flash` becomes `deepseek-v4.1-flash-free` where the provider offers one) and skips
that credential when it has none, so the next credential in the order answers instead. A model counts
as free when it is priced at zero or its id carries a `free` marker; unknown pricing is **not** free.
A target a free-only credential has no free spelling for reads `unavailable` rather than advertising
itself as ready, and a `use` pick that cannot start on its row says why in the log and falls through to
the next target instead of reverting in silence.

```sh
/balancer free opencode on           # every credential of opencode: free models only
/balancer free opencode/work off     # just the one named `work`
```

The Desktop panel edits the same chains: drag a target by its grip to move it, `×` to remove it, `+ add
target` with provider and model pickers, and a `reset` on any customised row. With the grip focused, the
arrow keys move the row one place, so reordering does not need a mouse. A target names the model it will actually be sent to —
the `-free` spelling where the credential that would serve is set to spend nothing — and that stays on
screen while the credential sits out a park, because what a row is set up to send does not change just
because its key is briefly out of service. A target whose state includes `in use` (including
`in use, limited`) also shows its full resolved model ID beside the display name, such as
`DeepSeek V4.1 Flash 1214 (deepseek-v4.1-flash-1214)`, in both Desktop and the terminal panel;
expanding the target shows the resolved ID alone. The row's `limit` field stays on the row rather than on a
target (the row's model limit is unchanged). Target limits prefer the target model's own limit when
one is configured: the lookup tries the target model's package-tag row and its free spelling row
before the plain model key, then falls back to the row's limit and the global limit. Whichever
credential answers, the conversation is cut using the serving target's window and that lookup. A
repeated provider's targets are identified by provider and model in the panel, and a refused
duplicate is shown in the message banner. Nested rows are indented one step per level — section,
category, row, target — so a category reads as under the section, a row as under its category, and an
expanded row's targets as inside it rather than beside it.

Routing is **sticky** per model row, within a session: once a target answers for a row, later requests
for that row stay on it while it is healthy. A failure moves forward to a credential that row has not
tried since its last answer, rather than restarting at the top of the order and parking everything on
the way down. When everything has been tried, the order wraps back to the head. A provider's second
credential is a second chance: parking one is what sends the next request to the other, not an error
the session has to see.

Both halves of that are per **row**, because a session may run more than one model: the user switches
models mid-conversation, and the host's own auxiliary calls (a title, a summary, a one-off generation)
may use another row again. A row is a model — it only ever holds the providers that actually offer it —
so "per model" and "per row" are the same statement, and the trickle of state that a conversation
accumulates (the pinned target, the credentials already tried, the count that decides when to give up)
belongs to the row rather than to the session. Keyed by session alone, one model's pin was handed to the
next and silently dropped, since the other row's provider is not in this row's targets, so stickiness
was lost on every switch, and one model's failures spent another model's room to fail over.

When nothing healthy can answer a row at all — every credential in it parked or switched off — the
balancer tries the row's head anyway and says so in the log. Since a row holds only the providers that
offer its model, there is no alternative the park is protecting; leaving the call unrouted would send
it to the stub, and the session would see a transport failure that explains nothing. A park is still
honoured everywhere it can be: this is the last resort, not the first choice.

That trail is not honoured forever. Every `check every` interval (five hours by default) the balancer
starts every row over at the head of its order by forgetting the trail, pin and served note, so a
target that stayed healthy cannot hold a row indefinitely, and probes each credential marked
`limited` with one minimal completion request against the model and endpoint that credential would
serve. A valid completion clears its `limited` park — the reason and refill time go with it — so the
head of the order can serve again. Healthy credentials are never sent a probe; the due check still
restarts routing from the head. The panel line under the title is `check every`:
the toggle says whether the periodic check runs at all, and the field beside it says how often. The
field takes a number and a unit — `90m`, `5h`, `1d 2h` — and an empty field keeps the built-in five
hours; typing `0`, `never` or `off` turns the check off, and typing any interval again turns it back
on, so the two controls never disagree about the same setting. The check is lazy: it runs on the next
balancer request after the interval, not on a background timer, so nothing is sent while OpenCode is
idle. With it off, a limited credential is cleared only when routing next tries it or when a change to
the order starts a session over. A failed probe leaves the credential parked and the current target
serving.

Changing the order — picking a credential, reordering one, switching one on or off, editing a chain,
turning balancing back on — starts every session over at once, not after the current trail expires.
The trail and the pinned route are dropped, so the next request derives its route from the order as
it now stands; the check clock is dropped too, so the next check is a full interval from the next
request rather than one inherited from the order that stopped existing. A pick also clears that
credential's park, so it serves on the very next request. Picking a credential therefore does what the
user asked: the choice applies now, and the session then walks forward from it as it would have on
its own.

`limited` therefore means **failed, and not yet checked again** — it is cleared by a valid answer to
the periodic check, by the next routing attempt, or by picking the credential again, not merely by
its own clock running out. Hovering the marker shows what the endpoint actually reported: the HTTP
status, or the host's typed error when it raised one.

When the endpoint names a time for its own refill, that goes on a subline under the row — `resets
14:21`, or `resets Nov 26 14:21` when it is not today. It is read out of the provider's words, which
arrive in the shapes the log has actually carried: `resets in 12d 23h`, `resets at
2026-11-14T14:21:16.768Z`, and a plain clock time such as `They reset at 11:27 AM.` A time with no date
is the next time that clock comes round; a time already past, or a year out, is refused rather than
shown. This is evidence, not a promise: the marker still clears the moment the credential answers a
check or is tried again, so the two lines say different things and the subline is worded from the
provider's side. A
park with no words in it — a plain `429` with only a `Retry-After` header — gets no subline, because
the endpoint said nothing about its quota and a date carried over from an older failure would be a
claim it never made.

A credential row carries one of four markers. `active` means **the balancer can send here**: it is
switched on and not sitting out a park. `pending` means you picked it with `use` and the next
request starts on it; activating `use` again on that pending credential clears the pick and returns
the row to its normal marker. `in use` means it served the most recent request. `limited` means it
failed and has not been checked or tried since. Two keys on one provider are two rows, so both can
read `active` — the marker is about whether that credential can serve, not about which one is next.

Inside an expanded row the same words mark the **target** the balancer would send the next request to:
the model currently selected for that row. That mark looks forward where the credential's looks back,
and only one target ever carries it — the rest say nothing while healthy, and `limited` or
`unavailable` when they are not.

The panel's segments are separated by hairlines, in the order `Balancer`, `context limit`, `providers`,
`models`, `diagnostics`, `log`. Under the title row sits `check every` — the switch for the periodic
limited-credential check and the field for its interval — then the `context limit` field. `diagnostics` carries the build
stamp, when the values on screen were last read in full, what is loaded, and the `refresh` button —
the plumbing, kept off the name line.

A `log` at the bottom records what the balancer actually did during this run: which model went to
which provider and account, every parking with its reason, and each config change. It is folded away
by default, and is refreshed every two seconds together with the `pending` and `in use` markers, which
name the credential picked for the next request and the one that served the most recent request.

The panel lists only rows that route between providers, or that you built by hand. Rows are grouped
under their brand where a brand has more than one, and every row, group and the whole section can be
folded away; `collapse all` / `expand all` folds the lot at once. The panel opens folded.

The `context limit` field at the top is where the balancer acts on a conversation at its limit, and the number beside
it is what it **actually cuts at** — the limit with the buffer already taken off. It takes either a **size
in thousands** — `200` is two hundred thousand, `0.5` is five hundred — or a **share of the 1M** window
every balancer model declares, like `20%`. It is stored in the plugin's own database, never in
`opencode.json`, and nothing needs to reload for it to take effect: the balancer watches the conversation
and, in compact mode, asks the host to compact when it reaches the threshold; rolling and trim drop the
oldest turns on the way out instead (see below). A model that needs its own limit overrides it,
see below. An empty field restores the default limit of `20%` — 200k, cut at 180k.

### Context and compaction

Every balancer model declares `context: 1000000`, whatever the connector behind it really holds. A host
that knew the real window would compact on its own at a moment the balancer cannot choose; declaring
one large window hands that decision to the balancer, which is what lets a session that hops between a
200k model and a 1M model be trimmed at a sensible point rather than whenever the smallest hop happens
to be reached. The declared **output** stays real: it caps one answer, not the conversation, so it is
the smallest output limit among the row's targets.

Two limits pick the cut, and they measure different windows on purpose:

- the **global limit** is a slice of the declared 1M, so `20%` always means 200k whatever is serving; a
  **size** is that many tokens outright, wherever it is set;
- a **model's own limit** (the field on the row, not on a target) is a slice of that model's **own**
  window, so `50%` on a 200k model is 100k. It *overrides* the global rather than being capped against
  it, and it follows the model: whichever credential answers, the conversation is cut at the same place.

What the serving model can actually hold is the outer bound: a global `30%` means 300k on a 1M model, but
on a 200k model the cut starts from 200k instead, because you cannot tell the host to cut past what the
connector holds.

The **buffer** comes off that. It is the room compacting itself needs — compacting is another request
against the same model and carries the conversation with it, so a cut on the model's last token is how a
compaction trips the very overflow failure it exists to prevent. So a `250k` limit with a `5%` buffer cuts
at `237.5k`, and the same limit on a 200k model cuts at `187.5k`: the buffer is a share of the *limit*,
taken off whatever the model's window leaves. It takes the same grammar as the limit — a size in
thousands (`20` is 20k, `0.5` is five hundred) or a share of the limit — and empty means the built-in
rule: a tenth of the limit or 20k, whichever is larger. It is capped at a quarter of what the model can
take, so a small window still has room to hold a conversation, and it is held to a floor of the size of
the summary request's own instruction. The summary sends the conversation *plus* that instruction, so a
reserve below it would leave the summary request itself over the window — the same overflow by another
road. That size is not guessed: the balancer sees the compaction request go past, measures the
instruction the host appended, rounds it to the nearest thousand, and remembers it, so the floor follows
the host if its prompt changes; until a compaction has been watched it stands at the figure measured from
the host's prompt when this was written. `1%` of a small model's window therefore reserves the
instruction's room rather than its own arithmetic. Setting the buffer to `0` is the explicit opt-out:
it keeps no room free at all, which is what `rolling` and `trim` modes want because they cut the request
rather than sending a summary request. Any other buffer below the floor is lifted to it, and the
quarter-of-the-ceiling cap still wins on a window too small to keep anything free. The panel is
unchanged: it shows the limit and the buffer you typed, and the floor only makes the compaction trigger
land slightly earlier when it has to.

The **enforce** choice beside it says when that reserve is taken. `always` takes it off every cut.
`when necessary` takes it only where the limit has reached what the model can hold — where there is no
longer room to give — so a limit that already leaves plenty stands alone. At or past the model's own
window the reserve is kept whatever the setting, because that is the one place a cut with nothing left
behind it trips the overflow it prevents.

A session that runs more than one model is measured against **all** of them: every row it has had a
conversation on is weighed, and the tightest cut of them is the one that fires, because the
conversation has to fit whichever model comes next. Auxiliary calls are not part of that — a title, a
summary or a one-off generation runs in the session but is not the conversation, so its model never
becomes the one the conversation is cut for.

The **context mode** chooses what a conversation at its limit does: `compact` (the default) asks the
host to summarise it, `rolling` drops the older turns on the way out and keeps only the newest
`context_keep` tokens, and `trim` drops only the oldest turns needed to stay at the limit — keeping
more of the conversation than rolling when the limit has room for it. Rolling and trim never ask the
host to compact and never change the stored history; both cut whole turns at user-message boundaries,
so tool calls and their results stay together. The panel's context mode select switches between the
three, and shows the rolling keep only while rolling is selected.

Normal rolling and trim cuts happen only when a genuinely new user/agent request starts. Tool
continuations, assistant continuations, retries, duplicates, compaction re-prepares and other
mid-turn requests never shrink the active turn, even when the request is over the target's window
(those requests are sent unchanged; the cut is evaluated again at the next new user prompt).
Synthetic/control notices the host delivers as user-role text — including an output-limit
continuation, skill, shell or system notice — are not new requests, and a matched active-message id
whose type is unknown or missing also defers. A per-session turn guard remembers the last genuine
user prompt across retries and compaction re-prepares; the prior kept subset is replayed when every
kept message is still present under its raw id or derived key — top-level message ids, and id-less
tool results keyed by the preceding assistant message id plus matching tool-call id and system
notices keyed by a chained content digest — with leading instruction ids intact; an id-less
user/assistant/instruction message or malformed tool/system shape still defers unchanged. The trigger
uses OpenCode's measured prompt plus the host-style estimate of messages added after it (images are
charged 1,500 tokens each, never the serialized wire JSON/4 estimate). A normal rolling cut keeps
at least the configured keep floor; trim has no rolling floor and may keep less than its message
budget at a turn boundary, because it drops only whole turns that exceed the limit. The old
inner-turn trim is gone. If a new
request is already over the hard window, the cut keeps the oldest whole-turn suffix that fits; when
no boundary fits, the hook logs one `emergency (hard window)` cannot-fit line, applies the ordinary
whole-turn cut if one exists, and otherwise leaves the request unchanged. The outgoing HTTP trim is
compact-mode only, plus a hard-window emergency for the host's separate `compaction` request, which
never passes through a tool continuation; a rolling/trim primary request is never wire-trimmed.
Compact-mode wire trimming still uses the serialized estimate and media safety there is a follow-up,
not covered by this behavior.

When the stored or in-memory session rows are stale or empty, the context hook resolves the current
request's model family from the live catalog and uses that family's published route windows, rather
than giving up and sending the whole conversation. The published window is the conservative cap: a
host-declared window (which may be a placeholder) is not blindly preferred; the unpublished-window
rule below decides routes no catalogue publishes a window for.

The balancer watches `session.step.ended`, whose token counts are the same per-request figure the host
shows against the model's limit, and sums input, output, reasoning, and both cache fields. A session
the balancer never routed is never compacted, and a compaction already in flight is never doubled: the
guard re-arms only once the conversation is back under the threshold, or a failed compaction is
retried. The limits and the buffer are stored in the plugin's `settings` table (`context_limit`,
`model_limit:<row>`, `context_buffer`, `context_buffer_enforce`, `context_mode`, `context_keep`); a
bare number an earlier version left under the old names is read as the share it then meant.

There is no `compaction.buffer` any more: if you have one in your config, the balancer ignores it and
you can delete it.

### Unpublished windows

Some connectors publish no context window for a model (or the host only carries its own placeholder).
The **unpublished window** setting decides what those routes use:

- `dynamic (auto)` — the default. Uses the published window the most providers agree on, with the
  smallest value winning a tie; when no other provider publishes a matching model, the window stays
  unknown rather than inventing a value.
- `borrow largest published` / `borrow smallest published` — uses that extreme among the matching
  published windows.
- `custom` (stored as `manual`) — applies one custom token size to every unpublished window. The
  custom size field is shown only in this mode; leaving the mode keeps the stored value for later, and
  `/balancer unknown` accepts `custom` as an alias for `manual`.

Only a provider's own **published** window is borrowing evidence, and only for the same normalized
model on another provider: free spellings (`-free`, `:free`) never lend or borrow, declared host
placeholders are not evidence, declared and published windows are always used as-is, and custom sizes
apply only to unknown routes. Older per-provider `assume_windows` keys are ignored.

In `dynamic (auto)`, when a route using a **borrowed** (`assumed`) window overflows, the balancer
remembers that provider and normalized model and uses the smallest published window for that pair
from then on; it logs it once and refreshes the cached catalog immediately. The learned fallback
survives reloads and mode switches, and retires when the provider publishes its own paid window for
that pair, or when `/balancer unknown default` clears learned fallbacks (refreshing the cached
catalog immediately). Overflow recovery and compaction itself are unchanged, and non-auto modes and
declared, published or custom windows never record a fallback.

## What counts as a failure

A provider failure is intercepted in the `retry` hook, before the session records a cut-off, so the
conversation only ever sees one when no other target is left. The host classifies each failure
itself and will not retry a deterministic one — a quota cap is exactly that — so the balancer sets
the retry decision rather than relying on it.

Anything unrecognised, arriving without a status, is treated as the account's fault. Providers
invent a new way to say "this account is spent" every few months, so a keyword list can never be the
test; a park is bounded and `use` clears it, whereas the opposite guess hands the message to the
user. Only two shapes are positively rejected, because another account would refuse them in the
same words:

- context overflow, which the compaction watcher handles instead;
- a content refusal.

The endpoint's own words, and its `retryAfterMs` when it gives one, are what the panel shows and how
long the account sits out — capped at an hour, so a mis-parsed value cannot strand it.

## The log

The panel's log records the first route a session takes and then every change, naming where it came
from and whether the previous target was parked. A failure that is *not* failed over is logged as
well, with its reason, so a cut-off in the conversation is always explained here.

## Deliberate limits

- **One model at a time.** The session is pinned to a family; the connector behind it changes,
  the model does not.
- **Pre-stream failover only.** A retry can hop connectors until the first token arrives; a
  stream already in progress cannot move.

## Commands

```
/balancer help                        command list
/balancer status                      balancing state, account totals, rate-limited count
/balancer errors                      parked credentials, refills and last attempt
/balancer list [provider]             credentials in tried order, with markers
/balancer settings                    limits, buffer and the cut they produce
/balancer use <provider> <alias>      serve this provider with that credential; repeat while pending to clear
/balancer import                      re-read the credentials OpenCode holds
/balancer on | off                    toggle automatic failover
/balancer limit <value|default>       context limit as a size or a share
/balancer buffer <value|default> [always|necessary]
/balancer buffer <always|necessary>   when the buffer applies
/balancer unknown auto|largest|smallest|manual|custom|<value>|default
                                      unpublished-window rule: dynamic consensus, largest/smallest published, or one custom size
/balancer check on [length] | off | <length> | default
/balancer priority                    credential order (sets automatic provider priority) with each one's switches
/balancer chains                      custom rows, or automatic rows with several targets
/balancer chain <model>               targets for a row, in the order they are tried
/balancer chain <model> add <provider> <model>
/balancer chain <model> remove|up|down <provider> [model]
                                      optional model names the target when the provider repeats
/balancer chain <model> limit <value|default>
/balancer chain <model> reset         hand the row back to automatic provider-priority order
/balancer create <provider> <model>   start a custom row from one model
/balancer log [n] | log clear         recent decisions, or clear the log
/balancer diag                        store path, counts and settings
/balancer enable <credential> | disable <credential>
/balancer free <credential> on | off  use only that credential's free models
/balancer up <credential> | down <credential>

`<credential>` is `<provider>`, meaning every credential that provider has, or `<provider>/<alias>`
for one of them.
```

Balancing defaults to **off**. Run `/balancer on` once accounts exist.

## Install

Clone this repository, then register the `v2` directory in `~/.config/opencode/opencode.json`:

```jsonc
{
  "plugins": [{ "package": "/absolute/path/to/opencode-balancer/v2" }]
}
```

OpenCode loads the server part from `exports["."]`. It provides `@opencode/plugin` at runtime, so
`node_modules` is not required to use the plugin.

## Develop

```sh
npx --yes bun test        # unit tests: account store, selection, failover marking, commands
```

## Desktop and terminal panels

OpenCode Desktop 2.6+ loads the `./gui-experimental` part automatically, giving a Balancer side
panel with a balancing toggle, the accounts OpenCode holds, a chain editor per model, and the
credential order. The panel is a Psychoscript plugin in `v2/gui-plugin/`: `plugin.toml` declares the
manifest and `init.js` is the entry, loaded from source with no build step:

Open it from the command palette (**Open Balancer**), the **Balancer** pill in the titlebar, the
**Balancer** tab in the side region, the side region's **+** menu, or by running `/balancer gui`.

A terminal session renders the same panel from the `./tui` part (`v2/tui.tsx`). Open it from the
command palette (**Open Balancer**), `ctrl+shift+b`, or `/balancer gui`. The TUI reads and writes
through the same RPC as Desktop, and commands go through the same shared setters, so switches,
order, chains, limits and the log are one state with three surfaces.

## Upstream sync

`core/` files began as unmodified copies of the upstream plugin. Upstream has stopped moving, so
this is no longer a port: fixes and features land here first. If upstream ever resumes, diff
those files against its release before merging — everything in `server/` is V2-only and will
conflict by design.

## License

MIT. Derived from `@thelioo/opencode-balancer`, Copyright (c) the upstream author. See `LICENSE`.
