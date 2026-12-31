# @thelioo/opencode-balancer

## 0.5.7

### Patch Changes

- ada16e4: Carry a rolling or trim cut forward into every new turn instead of letting the low measured prompt from the trimmed request re-expand the next turn to the full history, so conversations no longer alternate between trimmed and full-context requests and repeatedly lose prompt-cache hits.
- ada16e4: Send freeform tools to compatible targets as function tools instead of OpenAI Chat `type: "custom"`, so providers such as OrcaRouter accept Code Mode requests rather than refusing them as invalid.

## 0.5.6

### Patch Changes

- a586322: Make `use` adoption read the provider's routable models and rebuild the catalogue once for the whole batch instead of reloading once per chain row, so clicking `use` no longer stalls the balancer on large catalogues.

## 0.5.5

### Patch Changes

- c46ad89: Apply a provider's live published `(latest)` name to a host-declared model before grouping, so the declared id joins the rolling candidate group instead of staying a versionless variant that outranks the plain latest model.

## 0.5.4

### Patch Changes

- bfc2c60: Keep rolling `(latest)` variants such as `Fast (latest)` in their shared base family instead of promoting a versionless variant into a separate base row, and prevent an older pinned chain from falling through to a provider's unrelated versionless variant (such as `Ultrafast`) when that provider's rolling alias is excluded by the build ceiling.

## 0.5.3

### Patch Changes

- 332ef36: Treat a provider's rolling `(latest)` model name as the newest build in that model family when matching chains, so a chain for a build such as `1214` picks the provider's plain latest model ahead of a faster variant; keep rolling-only models as their own rows and fold duplicate rolling rows into the newest explicit build.

## 0.5.2

### Patch Changes

- 548290e: Save each trimmed tool call request in a separate companion artifact beside its saved result and include both paths in the stub, and leave a tool result whole when its file paths or stub would not be shorter than the output it replaces.

## 0.5.1

### Patch Changes

- 7dd9992: Make model chains provider-agnostic: rows group by exposed model, every target keeps its own provider package, and a local dispatch provider encodes each hop and fails over across protocols.
- 7dd9992: Let rolling and trim prune inside an active tool turn, and optionally save trimmed tool results to recoverable temp files with a stub left in the request.

## 0.5.0

### Minor Changes

- 3766c12: Model chains now identify a target by provider and model: a chain may repeat a provider when the model differs (for example p1/m1 → p1/m2), while an exact duplicate target within one chain is rejected and the same provider/model may appear in different chains. The schema migrates existing chains in place, commands and RPC accept an optional model for move/remove, the Desktop and terminal editors address targets by provider and model, and routing, failover, sticky memory, compaction and trim use each target's own model id, window and existing model-limit behavior.
- 3766c12: `use` is now a toggle: activating the same pending credential again clears the pending pick, returning its credential and chain rows to their normal state without restoring a cooldown, trail, or park. Activating a different credential still moves the pick. The `use` RPC result reports whether the credential is pending, the Desktop and terminal panels show `cancel` while a pick is pending, and `/balancer use` follows the same toggle.

### Patch Changes

- 3766c12: In rolling and trim modes, pruning cuts only at the start of a genuinely new user/agent request and preserves the exact contiguous leading `system`/`developer` message prefix at the top of the kept list using the original message objects. Instruction tokens are counted once in kept totals, rolling's keep floor, trim's budget and hard-window candidate costs, with whole-list fit checks using the whole-list suffix rather than a double-counted total; host `event.system` stays separate and untouched, while mid-list `system`/`developer` messages and compaction checkpoints remain ordinary conversation content and are never promoted to instructions. The cut boundary is replayed per session across the same turn's tool, assistant, user-role tool-result and synthetic/control-notice continuations, retries, duplicates and compaction re-prepares as two separately validated segments — the leading instruction prefix (possibly empty), keyed only by raw top-level IDs, and the kept-turn segment, keyed by authoritative top-level IDs plus derived stable keys for real-host id-less messages — plus every appended message. A real-host id-less `role:"tool"` local tool result (one `tool-result` part) is keyed by the nearest preceding assistant message id and its matching `tool-call` id, with parallel results after one assistant retaining that anchor; an id-less `role:"system"` notice or effort is keyed by a chained content digest plus the previous key, ignoring volatile `metadata`/`providerMetadata`/`native`/`cache` fields and omitting own `undefined` plain-object properties like JSON, so consecutive identical notices chain to distinct keys. Canonical system content is compact sorted JSON over plain data only: cycles, bigint/function/symbol/non-finite numbers, non-plain objects, accessors, sparse or `undefined` array elements, top-level `undefined`, depth > 64, more than 10,000 visited values or output > 1,000,000 code units are rejected fail-closed without throwing (ignored keys are not traversed). Both segments must be unique, present exactly once, contiguous within themselves, and still carry instruction roles and a user-turn start, with the instruction segment preceding the kept turn; duplicate keys, cross-segment overlap, missing, gapped, reordered, changed or wrong-role messages defer unchanged with no re-cut or log, the gap between segments is dropped history and is ignored, reconstructing instructions plus kept turn plus suffix. Insertions inside either recorded segment defer and a changed head before the prefix is ignored. A cut with an id-less instruction, id-less user/assistant/developer/unknown/malformed message, malformed tool result, or unkeyable/circular/unsupported system content still applies with instructions preserved but stores no partial replay state, so continuations defer unchanged. Continuations with no prior cut remain unchanged even over the target window. When a replayed request with its current system/tools overhead exceeds the cut-time hard window it is sent whole with one `cannot fit` log per turn (and no second log on retries; unknown windows never log it). Rolling keeps its keep floor while trim keeps its floor-free turn-boundary cut; the old inner-turn trim is removed, a new request that cannot fit the hard window logs one cannot-fit emergency (applying the ordinary whole-turn cut when one exists, without dropping instructions to fit), images are counted at 1,500 host-style tokens rather than the wire JSON/4 estimate, and the outgoing HTTP trim is limited to compact mode plus a hard-window `compaction`-kind emergency in rolling/trim. When stored or in-memory session targets are stale or empty, the context hook falls back to the live catalog's current-family routes (never a stored chain), keeping the conservative published window cap rather than blindly preferring a host-declared window.
- 3766c12: Five live fixes. Provider model-list polling now backs off exponentially per provider (1, 2, 5, 10, 30, then 60 minute cap) after a failed `/models` read (401/403/404 included), logs the failure only when the policy state changes rather than on every catalogue rebuild, keeps the 10-minute success TTL and declared models, coalesces `refreshRemoteModels` with an in-flight read, and skips sources whose backoff is still active. Rolling and trim now understand the host's real `SessionMessageInfo[]` shape from `ctx.session.context()` (user `text`, assistant `ModelRef {id, providerID}` plus `tokens`), measure the assistant step only when its id is present in the request as an assistant message (relaxing providerID only for the balancer stub), and still defer tool/assistant continuations, synthetic/system/compaction entries and same-turn replays. A `use` pick stays row-global but is consumed per session under a separate hashed `use_pin_consumed` settings key bounded to 64 entries (pin JSON remains `{providerID, alias, at}`): every known session on the row's family moves on its next request, the pin clears only after all of them have consumed it (or on the next `use`, toggle-off, or routing-memory reset), the newest 256 known `session_rows` sessions win the cap deterministically, and a blocked pick is still spent once its session routes. The consumed set is bounded to 64 entries (overflow evicts the oldest and keeps the pin), so a row with more than 64 known sessions leaves its pin in place until the next `use`, toggle-off, or routing-memory reset rather than clearing automatically. The chain add-target model list and chain add/create/adopt writes now merge the host model list with the live catalog's family routes, so declared-only or remote-catalogue providers such as Deep Infra offer their models to add. Chain add-target and wire checks now treat OpenAI-chat-compatible provider packages (including Deep Infra's own package) as one family, so a provider-specific chat package is listed for and addable to an OpenAI-compatible row and adopted by `use`; Anthropic, Responses and Google packages remain separate families and are still refused on a chat row, exact duplicate targets in the same chain remain refused, and unknown packages still require an exact match. Rows now form generic base families with selectable version/variant groups (1214, 1017, TEE, Fast) inferred by exposed-name containment: the nearest exposed ancestor marks the base, a 4-8 digit suffix token is the version, and remaining tokens are variants; only free/zero-cost, provider decoration and a non-price spelling pin fold. `(free)` never splits a row and is stripped from labels while free stays a target/cost attribute; explicit `paid` stays separate. Automatic rows are provider-standalone and provider/credential-priority authoritative: every loaded eligible provider appears once with its closest candidate group (exact, same-version other variants, lower-version same variant, versionless same variant, lower-version other variants, versionless other variants, base last) in its provider-priority slot, with candidate class/tier only selecting the candidate a provider contributes and its order within that provider; a provider lacking the selected version or variant (such as CommandCode without 1214) still appears in its provider slot with its closest available candidate rather than moving to the end, the selected version is a ceiling, the base row is base-only, and extra same-provider variants, lower builds or base are not automatic fallbacks (custom chains handle those). Semantic versions under a shared exposed root (such as 5.3 vs 5.2 and 4.1 vs 4) stay separate and custom-chain-only, while build numbers 1017/1214 keep their build-family fallback. A free-only credential is hard-gated to a free route or free sibling with no paid fallback (unknown free is not free); on a paid credential the same candidate group's free sibling is tried before its paid route, and a group's free/paid tiers remain one provider entry. Wire-family grouping keeps chat-compatible packages (Deep Infra) on the chat row and keeps Anthropic/Responses/Google rows distinct, with unique group keys for the two Responses protocols. SayGM's declared base/1017/1214 routes are preserved and a remote catalogue updates each route in place by provider+model+wire identity, with remote free entries attaching as free siblings. Editing uses a row's exact owned targets (automatic stand-ins are never snapshotted, refused as duplicates, or chosen as `createChain` owners), `adoptTarget` appends a distinct matched model on a provider that already owns another, automatic rows walk provider/credential priority first with each provider's closest candidate in its slot (a pinned `use` provider starts the walk, including across candidate classes), automatic exclusion is per actual candidate (an excluded free spelling falls through to its paid sibling), and stored/custom chains, exact-duplicate refusal, repeated-provider targets, account semantics and free-variant exclusion keep their existing behavior. In-use chain target rows now show the full resolved model ID in both GUI and TUI through one shared helper (display name plus resolved id), while expanded rows continue showing the resolved id. Known limitation: numeric YY/DD version rollover is not futureproof.

## 0.4.0

### Minor Changes

- 5d03f06: - **The Desktop panel returns as a Psychoscript GUI plugin.** OpenCode 2.6.7 retired Electron `.cjs` bundles, which left the server loaded while the Desktop panel disappeared. The balancer now ships a source-only GUI plugin manifest with the same panel controls, and the Vite bundle and its build dependencies are gone.
  - **Context modes: compact, rolling and trim.** `compact` keeps the host-summary path. `rolling` leaves the host's compaction off and cuts each over-limit request down to the newest whole turns that fit `context_keep`, measured from OpenCode's reported prompt rather than only the raw request. `trim` keeps the conversation at the configured limit and drops only the oldest turns needed to stay there. Both rolling and trim cut on user-message boundaries, keep tool calls and results together, never alter stored history, and trigger from the tightest target the session ran. `keep` accepts sizes or shares of the effective limit and is offered only in rolling mode.
  - **Unpublished context windows are one global setting.** The per-provider `assume windows` switch is replaced by an **unpublished window** setting shared by every connector: borrow the smallest published window from an identically named model on another provider, or apply one manual token size. Published and declared windows are used as-is, old per-provider keys are ignored, and the manual size is hidden unless that mode is selected.
  - **`check every` replaces `rebalance after`.** Each interval (five hours by default), the next balancer request lazily probes every credential marked `limited` with one minimal completion request against the model and endpoint that credential would serve. A valid completion clears its park and resets routing memory for every row it can serve, so routing starts from the first responder; healthy credentials are never probed, and a failed probe leaves the target serving.
  - **Picks and provider catalogues follow the config and the answer.** `use` settles a pending pick on the first request for a row that names the provider even when the target cannot serve it, and picks for providers no row holds are cleared. Provider catalogues named in config are re-read on provider changes without inventing rows from pay-per-use feeds, subscription spellings win over credit-billed ones, unmatched targets are refused with the row and provider named, vendor headers fold by vendor prefix, and the buffer is measured against the window the cut lands in.

## 0.3.1

### Patch Changes

- **Failover belongs to the credential and the host.** A retryable refusal is answered by the next credential of the same row before the session sees it, billing refusals such as "insufficient credits" fail over instead of ending the turn, and every attempt is addressed to its own connector so one provider's key can never reach another provider's host. A target the walk could not reach is recorded, a row that ends with nothing to serve names why each target was skipped, and a model list that is missing a provider is re-read on the next request instead of being cached as "no longer offered".
- **Thinking is three levels on every row.** `low`, `medium` and `high` are declared even when the targets publish nothing, and a target's own ladder is folded onto their tail: its highest rung is `high`, the rung below that is `medium`, and everything earlier is `low`. A target with no levels receives none at all rather than a level it never advertised. A session saved under the previous seven-level list has to choose one of the three once, because the host validates the level before the balancer is consulted.
- **`use` is a one-shot pick.** The picked credential shows `pending` immediately, the next request starts on it, and it hands over to whichever target actually answers; a refusal resumes at the row's true head. `in use` remains the mark of the credential that served the most recent request, so a parked credential is never described as serving.
- **A lost uplink is not a provider failure.** A connection that never reaches the endpoint is checked against Cloudflare's DNS-over-HTTPS first, and it never parks the credential either way: with no uplink the host retries the same target instead of the row walking every target and calling them all unavailable; with an uplink the row moves on without blaming the account for a host that did not answer.

## 0.3.0

### Minor Changes

- **Routing is per credential and fails over inside the call.** A provider key is
  the unit: `use`, `enable`, `free`, parks and cooldowns belong to it. A refusal
  that is worth retrying is answered by the next target of the same row before the
  session sees it; a row with nothing healthy left ends the turn with one message
  naming what is spent and when it returns, instead of retrying a dead host.
  Routing is sticky per row within a session, the target that last answered is
  preferred when the row's bookkeeping went bad, and `use` selects a credential
  inside its provider without moving that provider in the order.

- **Models come from the providers, not from `opencode.json`.** Every connected
  provider's `/models` is read and its entries become routable rows, with the
  provider's own URL and the wire format each entry declares
  (`supported_endpoints`, so a `/messages`-only model is not sent to
  `/chat/completions`). A provider with no declared models is still described.
  The hardcoded catalogue entries are gone; one explicit SayGM anchor
  (`deepseek-v4.1-flash`) remains for the case where every plugin fails to load.

- **A window is only as good as its source.** Each target records whether its
  window is `published` by the provider, `declared` in configuration, `assumed`
  from an identical model on another connector, or `unknown`. A host default is
  never printed as a measurement. An unknown window means no trim and no invented
  200k. The borrow switch is per provider, matches exact ids only (never `-free`
  or `-tee`), and takes the smallest published value.

- **Context is the balancer's decision.** Models are declared at 1M so the host
  does not compact on its own; the cut is the tightest window the session actually
  ran, the buffer comes off it, and a conversation that outgrows the serving
  target is trimmed at a turn boundary instead of being refused. The reserve has a
  20k floor and is capped at a quarter of the window.

- **The panel shows what happened.** Per-credential notes carry the model, the
  applied thinking level, the last answer and whether the target is working;
  `limited` carries the provider's own words and the refill time. The global
  status box is gone, rows show the connector's own model names, a window's
  provenance is printed beside it, and the TUI renders the same data.

- **Matching and lifecycle fixes.** Version punctuation folds
  (`claude-fable-5-2` is `claude-fable-5.2`), one picker row per model, exact ids
  beat folded ones, and `+ add target` offers only models whose wire format the
  row can carry. Providers added or edited in the config are imported without a
  restart, a re-import is not a new credential, and a routed request keeps one
  account across its retries so the wrong provider is not charged.

- 17d5737: The panel says whether a routed model is answering right now. A row that is
  generating reads `build · open-design/deepseek-v4.1-flash (high) · working`
  instead of a countdown that keeps climbing while it waits, and the countdown
  itself is now measured from the answer rather than from the request, so a slow
  model no longer reads as an idle one.

  Also in this release:

  - When nothing can route a row, the target that last answered it is tried
    instead of an arbitrary one, so a session keeps working on the model it was
    already running rather than stopping because the balancer's own bookkeeping
    went bad.

- 97d64e6: The panel no longer has a status area of its own. What is serving is reported
  on the credential that is serving it, in the note under its name: the model,
  the thinking level actually applied, and when it last answered. A credential
  that is limited keeps showing its reset time and the provider's own words.

  Also in this release:

  - Every target in a chain row shows the connector's own name for the model
    (`DeepSeek V4.1 Flash 1017`, `… Fast`, `… Free`) with the id beside it. Ids
    repeat across a row — six providers spell the same weights
    `deepseek-v4.1-flash` — so the name is what tells them apart.
  - The context readout measures the serving target's own window instead of the
    tightest window in the row, so a 1M model is no longer cut at a 200k
    sibling's figure.
  - A failover walk that produced no answer restores the row's bound target and
    its last-served note, so the next failure is charged to the provider that
    actually answered rather than the one that happened to be tried last.

- 7578d42: Failover now happens inside the call, so a spent credential no longer reaches
  the conversation. A routed request that a provider refuses with a retryable
  status is parked and re-sent to the next target of the same row before the
  session sees it; from the client's side the turn is simply slower. When every
  target is genuinely spent, the session gets the provider's own refusal plus one
  status message naming what is exhausted, when each credential returns, and where
  to add a target.

  Also in this release:

  - One picker row per model, matched on id and title. Version punctuation folds
    (`claude-fable-5-2` and `claude-fable-5.2` are one row), a shared title merges
    rows that differ only in spelling, and a price marker (`paid`/`free`) is never
    merged away. Rows that still share a title are told apart by what their key
    adds, so `Hy3` and `Hy3 (paid)` are distinguishable choices.
  - The panel's in-use readout names the agent, the connector's real model id and
    the thinking level actually applied, instead of the row label and the level
    requested. The TUI renders the same lines.
  - `+ add target` offers only the models whose wire format the row can carry, so
    it can no longer propose a choice the add would refuse. The picker's model list
    loads against the row's own package.
  - Rows are compared field by field across the panel's poll, and unchanged rows
    keep their object identity. A refresh no longer rebuilds the rows, which is
    what closed the model picker before a selection could be made.

- 957555a: Route per credential, and let the panel show and steer the whole thing.

  A **credential** — one provider key, not the provider — is now the unit of
  routing. Each gets its own row in the panel with `use`, `enable`, `free` and
  `↑↓`, so a provider's second key is a second chance rather than a duplicate.
  OpenCode's own credentials are imported on first run instead of added by hand,
  and `use` on a parked credential clears its cooldown.

  **Failover is reactive.** A provider failure is caught before the session sees
  it, the credential that raised it is parked, and the request goes to the next
  one. Routing is sticky **per model row** within a session — a session may run
  more than one model, and each keeps its own pinned target, its own trail of
  tried credentials, and its own give-up count. An idle window (`rebalance after`,
  a toggle and a length in the panel) restarts the order from the head once a
  session has sat still, measured from the last routed request. When nothing
  healthy can answer a row at all, the row's head is tried anyway rather than
  leaving the call pointed at a stub.

  **Context is the balancer's decision.** Every balancer model reports a 1M window
  so the host does not compact at a moment the balancer cannot choose; the cut is
  then the tightest of the models a session actually ran, auxiliary calls (a
  title, a summary, a one-off generation) excluded. The limit takes a size or a
  share, the buffer comes off it, and `enforce` decides whether the reserve is
  taken always or only where the limit has reached what the model can hold.

  **The panel says what happened**: `in use` for the live target, `limited` for a
  credential that failed and has not been retried yet, and the refill a provider
  named (`resets 14:21`, `resets Nov 26 14:21`). Wording is English-only, and a
  model's own field is labelled with the cut it produces (`at 304k`).

### Patch Changes

- Made the chain RPC tests independent of provider catalogues, so CI and local
  runs agree.

- Fixed the in-use marker to follow the row's own target, restored the row's bound
  target after a failover walk that produced no answer, and kept unchanged rows
  identical across the panel's poll so the picker no longer closes itself.

- e28ea70: When every target in a row has a smaller window than the conversation already fills, the balancer still routes the request (to one of the row's targets) instead of leaving it pointed at the stub. The provider's own refusal then names the size problem, and compaction can shrink the conversation, rather than the call failing as an unreachable host.

- 6202dcf: A row's `in use` marker now comes from the target that row itself last served, rather than from the globally most recently used credential. A limited provider can no longer be shown as in use while another target is answering.

- ada500f: A provider configured with its own key now becomes an account without a restart, and three routing mistakes are fixed.

  - Providers whose key lives in `opencode.json` rather than in OpenCode's credential store are imported during the account sync, so a freshly added provider can serve on the next request instead of never.
  - The plugin also watches `provider.updated` and `config.updated`. Provider edits are debounced, and the echo from the balancer's own model reload is ignored, so adding or removing a provider no longer needs an application restart.
  - A re-import no longer counts as a new credential. That miscount rebuilt the provider on every sync, which interrupted in-flight requests and made the balancer look like it was failing over and parking providers for no reason.
  - Failover skips any target whose own window is smaller than the conversation already fills. Previously a large conversation could be handed to a smaller variant of the same model and be rejected outright.
  - A row's `in use` marker now comes from the target that row itself served, not from whichever credential served any model most recently. A limited provider can no longer be shown as in use while another target is answering.

- 0a5e3ae: Find model variants from the words people actually type, and fail over on a timeout even when the host words it as an abort.

  `deepseek 4.1` now matches `deepseek-v4.1-flash`, `-eco` and `-cloud` instead of returning no match. When several variants tie, the command and panel list their exact ids rather than choosing the first; naming the variant still resolves exactly. A spaced query and the `v` in a version no longer spell a different model.

  A stream cut for taking too long is classified as the account's availability before the user-abort pattern, so a slow model fails over instead of surfacing "The operation was aborted". Bound routes now live for an hour and are refreshed by each HTTP attempt, so an attempt longer than five minutes no longer re-routes its own retry through another account.

- 33d4345: Open the TUI panel from the command palette and `ctrl+shift+b`, and keep each model request on one account.

  The TUI keymap layer now opts into global mode, so its palette entry and shortcut stay reachable while a dialog or the prompt owns input.

  Routing binds the account chosen for a model request to that request's HTTP retries. Re-selecting for every retry let one attempt fail on several providers and charged the wrong account with the last error. Title and one-off generation calls now follow the conversation's account without replacing its failure target.

- 787cfa0: Three panel follow-ups: an error you can read, a draft you can cancel, and an
  all button that reaches everything.

  A parked credential's note is now a disclosure. `▸` opens the provider's message
  in full, wrapped across as many lines as it needs, with `last tried <time>`
  underneath — the moment the router last pointed at the credential, which is the
  attempt that parked it. `▾` folds it back to the single truncated line, and one
  note is open at a time. The time was already in the panel's data, so nothing
  about routing or storage changed.

  `+ new chain` becomes `cancel` while the form is open, so a draft can be
  dismissed rather than re-pressed. Starting a draft now opens the models section
  it lives in, since a click that revealed nothing read as a no-op, and folding
  that section — or completing a chain — drops the draft so no stale provider
  carries into the next form.

  `expand all` / `collapse all` now counts the models section as one more header,
  so one click reaches every fold on the panel and the label describes what will
  actually happen.

  The panel is a built bundle, so a running window needs a reload to show these.

- a9583c0: Make the panel's controls read as controls, and give a credential row two lines.

  Every button is now enclosed — a `currentColor` border, a radius and padding — so
  it reads as something to press rather than as a word that happens to react to a
  click. Each dropdown sits in a frame of its own with a `▾` beside it, because the
  host's native arrow is faint in this panel and the arrow is what says "a list
  opens".

  Section titles are fold controls too: clicking `models`, a brand header such as
  `claude`, or a model's own label opens or closes it. The little chevron buttons
  stay where they were, so a keyboard still has a real control to focus.

  A credential row now has two lines. The first is who it is: the checkbox, the
  name, and its markers. The second is what you can do to it: the refill the
  endpoint named and the error it threw on the left, then a hairline, `free` and
  `use`, and the reorder grip at the far right. Narrow windows used to produce
  that shape only when the flow happened to wrap, and a parked credential's reason
  was reachable only by hovering `limited`. It is now readable in place, cut to the
  line with the full text on hover.

  The panel is a built bundle, so a running window needs a reload to show it.

- a6130e6: Reorder by dragging, instead of with `↑`/`↓` buttons.

  The credential rows and a row's targets each carried a pair of step buttons. Each
  row now has one grip in a right-hand gutter — the same place on every row, and out
  of the flow so a wrapping label cannot push it around: drag it onto the row whose
  place it should take, and it moves all the way there in one gesture.

  Nothing about the order changed. Credentials are still one flat list in the order
  requests take them, a row's targets are still an ordered list of their own, and a
  drop names the slot it landed on rather than a direction. With the grip focused,
  the arrow keys still move the row one place, so reordering does not require a
  mouse.

  The panel is a rebuilt bundle, so the running window needs a reload to show it.

- 0b6d1a6: Hold the compaction reserve to a floor: the size of the summary prompt itself.

  Compacting sends the conversation **plus** a summarization instruction, and the
  buffer is the room reserved for that request. A very small buffer — `1%` on a
  small model — could reserve less than the instruction the request carries,
  leaving the summary request itself over the window it was meant to stay under: the
  same overflow, reached from the other side. A reserve below that size is now
  raised to it, so the cut lands slightly earlier exactly where it has to.

  The size is measured rather than assumed. The balancer sees the compaction request
  go past, reads the instruction the host appended, rounds it to the nearest
  thousand, and remembers it, so the floor follows the host if its prompt ever
  changes; the host's short retry reminder is ignored so it cannot overwrite a real
  measurement. Until the first compaction has been watched the figure stands at what
  the host's own prompt measured when this was written.

  Nothing in the panel changes: the context limit and the buffer are shown as typed,
  and the floor only moves the trigger.

## 0.2.18

### Patch Changes

- 3535f76: Read auth.json from the same directory opencode writes it on Windows (`~/.local/share/opencode`, matching xdg-basedir) instead of `%LOCALAPPDATA%`, so accounts connected through the native provider flow are saved.

## 0.2.17

### Patch Changes

- 293877b: Fix arrow-key navigation in the dashboard and priority screens when the plugin is installed from npm. opencode's route computation could track the screens' selection signals through opentui's runtime bridge, remounting the screen on every key press and resetting the selection; the selection state now lives at module scope so it survives those remounts.

## 0.2.16

### Patch Changes

- d4cd624: Upgrade @opentui/solid to 0.4 so TUI components resolve a real jsx-runtime module when the plugin is installed from npm; 0.2 only shipped jsx-runtime.d.ts, which crashed activation with "Export named 'jsxDEV' not found" whenever the plugin lived under node_modules.

## 0.2.15

### Patch Changes

- 766f207: Skip schema table recreation when the migration is already applied, fixing "database is locked" and "no such table: accounts_new" races between concurrent server and TUI plugin instances.

## 0.2.14

### Patch Changes

- 0e4aabd: Restore Balancer TUI command registration for opencode builds that use the command API.

## 0.2.13

### Patch Changes

- 3d90b41: Register the Balancer dashboard command through OpenCode's current TUI keymap API so `/balancer`, `Ctrl+B`, and the command palette work on OpenCode 1.17.18.

## 0.2.12

### Patch Changes

- 7e29ed3: Fix the Balancer TUI on OpenCode 1.17.18:

  - Register the dashboard command through OpenCode's TUI command shim (`api.command.register`) when available so `/balancer`, `Ctrl+B`, and the "Open Balancer Dashboard" palette entry appear again, keeping the keymap layer as a fallback for newer runtimes.
  - Fix dashboard arrow-key navigation resetting the selection every ~500ms: the dashboard poll re-set its `accounts` and `usage` signals with fresh identities on every tick, which made OpenCode re-render (remount) the route and reset the cursor. The poll now only updates those signals when the underlying data actually changed.
  - Fix the selected-row highlight being invisible on themes with a transparent `backgroundElement`. The selection now uses the theme's `primary` color with an opencode-style selected foreground, matching how opencode highlights its own list selections.
  - Fix the dashboard appearing frozen after adding an account: opencode opens (and briefly keeps re-opening) its native model picker on top of the dashboard after a provider connects, capturing the keyboard until the user pressed Esc. The connect flow now dismisses that lingering picker so control returns to the dashboard automatically.
  - Use Windows-specific environment fallbacks (`USERPROFILE`, `HOMEDRIVE`/`HOMEPATH`, `LOCALAPPDATA`) when resolving the config and data directories so the plugin initializes on Windows.

## 0.2.11

### Patch Changes

- aa105ac: Fix the balancer dashboard crashing with "No renderer found". The TUI components are now shipped as source so opencode's runtime plugin transforms them at load time and they share opencode's `@opentui/solid` renderer context, while the entrypoint stays compiled so the plugin still initializes.

## 0.2.10

### Patch Changes

- 3189ae3: Export the compiled TUI entrypoint so current opencode versions can initialize the dashboard plugin.

## 0.2.9

### Patch Changes

- e4b36ea: Dummy patch release to verify the startup auto-update end to end.

## 0.2.8

### Patch Changes

- a6beec6: Fix the plugin auto-update never running. The check now runs when the plugin
  loads, on every opencode start. Detecting a newer release clears the stale
  cached `@latest` sandbox and opencode reinstalls the new version on its own,
  with no toast or restart prompt.

## 0.2.7

### Patch Changes

- 7538af1: Publish another dummy patch release to test deferred plugin cache auto-update behavior.

## 0.2.6

### Patch Changes

- 4f43755: Run the plugin cache update check after the first root session is created, matching the deferred startup pattern used by other opencode plugins.

## 0.2.5

### Patch Changes

- e483c2d: Publish a dummy patch release to test plugin cache auto-update behavior.

## 0.2.4

### Patch Changes

- 809fdf6: Invalidate only the active outdated `@latest` opencode plugin cache sandbox after detecting a newer npm release, then notify the user to restart opencode.

## 0.2.3

### Patch Changes

- 752d8e9: Show the plugin version in the dashboard title.

## 0.2.2

### Patch Changes

- a3b2716: Mitigate intermittent SQLite lock failures by configuring a connection-level busy timeout during database initialization.

## 0.2.1

### Patch Changes

- 2843fae: Document plugin installation instructions using the unversioned package entry instead of `@latest`.

## 0.2.0

### Minor Changes

- c83caf5: Add the new TUI-driven balancer workflow.

  This release replaces the legacy command-centric balancer with a dedicated opencode TUI dashboard and server/core architecture for managing multiple accounts, provider/model priority, and automatic failover.

  - Add a Balancer dashboard available from `Ctrl+B`, `/balancer`, the command palette, and the sidebar.
  - Add account management from the TUI, including native provider connection, account activation, rename/remove flows, duplicate-account refresh, and selected-account status syncing.
  - Add a provider priority matrix for enabling balancing, choosing one model per provider, reordering failover priority, and disabling providers from automatic routing.
  - Add automatic retry/failover for retryable provider responses, marking rate-limited accounts temporarily unhealthy and switching to another healthy saved account when available.
  - Add local SQLite-backed storage for accounts, provider state, pending native connections, usage snapshots, priority settings, and balancer events.
  - Add usage snapshot support for supported providers and display usage in the dashboard/sidebar status surfaces.
  - Update packaging and docs for the TUI plugin entry point, Bun lockfile workflow, Changesets-based releases, and the new installation/setup guide.
