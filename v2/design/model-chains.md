# Model chains

Status: implemented. Scope: OpenCode 2 plugin (`v2/`).

> Later changes: an automatic row is **provider-priority**: every loaded eligible provider
> appears once with its closest candidate, in its provider/credential-priority slot. Candidate
> class/tier selects which candidate a provider contributes and orders routes inside that
> provider only; it does not order providers across the row. Stored chains still name providers
> and are still authoritative for a row that has one, in written order. `provider_priority` is
> emptied by `migrateProviderSettings` and no longer consulted.

## Intent

Today a `Balancer · …` picker row is one base *family* with its selectable versions and variants:
the same model line offered by several providers. Its automatic order is provider/credential-priority
authoritative: every loaded eligible provider appears once with its closest candidate in its
provider-priority slot; candidate class/tier selects the candidate within that provider only and
never reorders providers across the row. That answers
"which DeepSeek do I use", not "which model do I use when DeepSeek is unavailable".

The user wants to state a preference across models: *DeepSeek on CommandCode; if that account is
limited, MiMo on Xiaomi Token Plan; if that is gone too, whatever else is available.* They also
want the automatic name matching to be conservative — it may merge spelling variants of one
model, and must never pair unrelated models on its own — and they want a small UI to edit both
the chains and the credential order.

## Goals

1. A picker row resolves to an ordered list of **targets** (provider + that provider's model id),
   not a single family.
2. Automatic linking merges only spelling variants of the same exposed model line and represents
   every loaded eligible provider exactly once in a selected row with its closest candidate group;
   rows are provider-priority authoritative with one closest candidate per provider, and the base
   row stays base-only. Semantic versions such as 5.2/5.3
   and 4/4.1 do not act as automatic fallbacks; build numbers 1017/1214 keep build-family fallback.
   Cross-model substitution outside that sibling pool happens only when the user adds it.
3. The user can reorder, remove, add and reset a row's targets, and reorder providers, from the
   Desktop panel.
4. Failover walks the chain; recovery returns to the head of the chain.
5. A chain outlives the model family it was built from: if DeepSeek disappears, the row still
   exists and serves MiMo.
6. Every row declares the same **1M** context window and the balancer compacts the conversation
   itself, so a session that hops between a 200k and a 1M target is trimmed at a point the
   balancer chooses rather than whenever a small target is reached.
7. A chain may repeat a provider for distinct models (`p1/m1 → p1/m2`); an exact duplicate
   `(provider, model)` target within one chain is rejected, and the same `(provider, model)` may
   appear in different chains. Each target routes with its own model id, published window and
   existing model-limit lookup.

## Non-goals

- Encoding a target request in the plugin. Each target's own provider package builds its body and
  stream; the plugin only chooses the target and forwards the host's identity (the dispatch
  provider is documented below).
- Routing to a package the plugin tree cannot import. The 2.7.0 host loader is internal to
  `ModelResolver`, so host-only packages/versions fail closed (Q7) rather than being guessed.
- Automatic substitution outside the row's own exposed base/version/variant sibling pool; nothing
  pairs unrelated model lines.
- Per-account targets. A target names a provider; account selection stays as it is today.
- A manual per-target limit field: target limits reuse the existing model-limit lookup
  (package-tag and free-spelling row keys, then the row's limit as fallback) plus each connector
  model's own window.

## Anti-goals

- A chain silently reordering itself after the user edited it.
- The matcher inventing a link between two models with different names.
- A stale target breaking the whole row instead of being skipped and marked.


## Dispatch provider

Every Balancer virtual model declares `package: file://.../server/dispatch-provider.ts`. The 2.7.0
host loads that package and calls `model(familyKey, settings)`, which returns a local 2.7.0-shaped
language model (`kind:"language"`, `api.baseURL`, `api.protocol.body/stream`, `api.transport.prepare/
execute`, `api.endpoint/auth/defaults/with/compact`). The route is a proxy:

- `model.request` chooses the target with the existing sticky/pick/free-only/priority logic and adds
  `x-balancer-dispatch: <token>` plus `x-balancer-kind`; it does not move `baseURL` or sign the
  virtual request.
- `api.protocol.body.from` resolves the token, builds the target request, strips the dispatch/kind
  and stale virtual auth headers, and calls the **target package's** 2.2.5 `body.from`.
- `api.transport.prepare` maps the host's `{middleware, webSocket}` to the target's
  `prepareTransport(body, request, {http: middleware, webSocket})`, so target `http.request` /
  `http.response` hooks still measure, trim, park, and record failures.
- `api.transport.execute` calls the target's `streamPrepared` with the host runtime and forwards its
  `LLMEvent`s through an identity stream object (`{event, initial, step, terminal}`). Before the
  first content event it parks the failed target and asks the registry for the next route, rebuilding
  the next target's body/prepared with the stored middleware. After content, the failure is surfaced
  to the host's retry hook instead of pretending a retry is transparent.
- `served` updates route memory/answered state; `failed` parks the account. `http.response` for a
  dispatch row only parks/notes and never synthesizes a source-protocol replacement.

`model_chain_targets.package` (schema v3) stores the package each stored target is encoded with;
rows written before v3 fall back to `model_chains.package`. The v3 migration marks pre-existing keys
that ended in an old wire suffix (`legacy_key`), and only those keys are folded onto the canonical
row key. A package the plugin tree cannot import throws `UnsupportedTargetPackage`; it is never
replaced by a provider/package table.

## Current state

- `core/models.ts` — `normalizeModel` collapses case, separators, provider prefixes, `:free`;
  `modelFamily` additionally strips a trailing build tag (`-1017`, `-20251001`).
- `server/connectors.ts` — groups connector models by exposed-name containment (nearest exposed
  ancestor; version and variant tokens) only; the package is per route, declares one virtual model
  per group with the local dispatch `file://` package,
  selects one closest candidate group per provider for an automatic row, and orders routes with
  `sortRoutes` by provider priority first, then `candidateClass` within the same provider (closest
  candidate first), then provider id as the fallback; each row's exact group routes stay separate
  from its automatic stand-ins.
- `server/routing.ts` — `chooseRoute` walks automatic candidates in provider/credential priority
  order with each provider's closest candidate first (candidate class/tier only orders routes
  inside one provider; a `use` pin heads the walk at the pinned provider), and returns the first
  route with a healthy account; `hasAlternativeRoute` drives retry.
- `core/priority.ts` — `provider_priority(provider_id, position, model_id, enabled)`.
- `resolveActiveSelection` / `provider_priority.model_id` are V1 leftovers: nothing in `v2/`
  routes by them.
- GUI: one row per account with `use`/`remove`.

## Design

### Targets and chains

A **target** is `{ providerID, modelID, baseURL, package }`. A **chain** is the ordered target
list for one row key, plus the row's label.

Routing resolves the row to its chain, then filters by "provider enabled and has a healthy
account", preserving chain order.

Two sources:

1. **Automatic** (default): provider-priority-authoritative closest-candidate routes built from the
   family's sibling pool — one closest candidate per loaded eligible provider, in its
   provider/credential-priority slot. No new storage; this supersedes the interim ordering that put
   candidate classes ahead of provider priority and the earlier account-major ordering.
2. **Stored**: once the row is edited, the stored order is authoritative. Provider-priority
   changes no longer affect that row, which its editor states.

Editing starts from a snapshot of the row's own exact targets, so the user reorders what they
already see without freezing another group's automatic stand-ins into their chain. A stored chain
keeps its own `label` and `package`, so the row survives even when no connector offers that
family any more — that is the whole point of "DeepSeek gone, use MiMo".

### Base families, variants and fallback order

Group identity is inferred generically from exposed names and ids by containment: the nearest
exposed ancestor of a model id, plus the first 4-8 digit version token in the suffix and the
remaining variant tokens. A parenthesized `(latest)` marker is also a rolling build token, not
provider decoration: it becomes the group's version so a provider can spell the newest build as
either `1214` or `(latest)`. If a name already carries a numeric build next to `(latest)`, the
numeric token wins and the marker is dropped from the variant list. When a provider's live
catalogue publishes a rolling `(latest)` name for a model the host declared without it, that
rolling identity is applied before nodes and groups are built; ordinary display-name updates stay
in place after grouping. A model line's base is an
exposed root, or an exposed prefix that has a version-bearing child; every other exposed sequence
is a selectable version/variant group (`1214`, `1214 TEE`, `1214 Uncensored TEE`, `Fast`,
`1214 Fast`, `1017`, `(latest)`, `Fast (latest)`). Only metadata folds: `free`/declared `$0`,
provider-decoration aliases inferred from the provider's own id/name, and a non-price,
non-version id suffix omitted by the provider's display name. Display groups never split on
`(free)`; explicit `paid` stays a price marker/group.

Automatic rows are provider-priority authoritative: every loaded provider with an eligible candidate
appears once, using its closest candidate group from the sibling pool, in its provider-priority slot.
A provider's other variants, lower builds or base are not automatic fallbacks in that row; those
extra same-provider models are custom-chain concerns. For a selected group the classes are: exact
group; same-version other variants by distance, token count, key; lower-version same variant;
versionless non-base same variant; lower-version other variants; versionless non-base other variants;
base last. Provider/credential priority is primary across providers; within one provider the closest
candidate class/tier selects that provider's candidate and orders routes inside it. The selected
version is the ceiling and the base row is base-only. Semantic versions under a shared exposed root
stay separate: `glm-5.3` and `glm-5.2`, `qwen-4.1` and `qwen-4`, and a semantic version versus its
unversioned base never link as automatic fallbacks or stand-ins; mixing them is custom-chain-only.
Build numbers (`1017`, `1214`) keep their existing lower-version/base fallback within the build
family, and same-semantic-version variants (`5.3` vs `5.3 Fast`) keep normal variant ordering.
Rolling `latest` groups are matched as the newest numeric build in that sibling family: a chain for
`1214` treats a provider's variant-less `(latest)` model as the same build and variant, ahead of
`(latest) Fast`, and a `(latest)` row reciprocally treats the newest numeric same-variant build as
equivalent. A rolling `(latest)` child never promotes a versionless variant node into a separate
base family, so `Fast (latest)` remains variant `Fast` under the shared base. A chain capped at an
older build (`1017` when `1214` exists) excludes the newer rolling alias and does not fall through
to that provider's unrelated versionless non-base variants, while a base row accepts a variant-less
rolling alias as its class 1 stand-in. When a newest numeric group with the same variants exists, the rolling model stays in the sibling
candidate pool rather than appearing as a duplicate picker row; when no numeric build exists,
`latest` is its own visible rolling version and still matches its own variants. On a
paid credential the same candidate group's free sibling ranks before its paid route; the same group's
free and paid tiers remain one provider entry, and a free target of a farther variant or lower
version never outranks a closer paid candidate group.

Free is a target/cost attribute and a hard capability. A free-only credential uses only a free
route or a free sibling; a provider that offers neither is skipped with no paid fallback, and an
unknown `free` counts as not free. Provider decoration and `(free)` are stripped from labels but
never from the target identity.

### Ownership, pins and exclusion

`exactRoutes` holds an automatic row's own group routes; `family.routes`/automatic `targets` hold
the provider-priority-ordered closest-candidate list (one closest candidate per provider in provider
priority order; candidate class only orders routes within a provider if more than one exists).
Editing operations (`addTarget`, `removeTarget`,
`shiftTarget`, `shiftTargetTo`, `createChain`, `adoptTarget`) work on `ownedTargets`: the stored
targets for a stored row, the exact group routes for an automatic row. A model that is only an
automatic stand-in never claims ownership, is never snapshotted by an edit, and can be added
explicitly with `addTarget`.

A `use` pick is a pending pin while its provider can serve: it starts the automatic walk at the
pinned provider's candidates first, without turning an automatic row into stored route-major order.
Adopting the picked provider into rows that did not hold it matches its routable models once for
the whole batch and invalidates the catalogue once afterward, never once per row.
Automatic rows walk provider/credential priority first with each provider's closest candidate in its
slot; the old ordering that put candidate classes ahead of providers is superseded. Automatic
exclusion is checked per actual candidate, so an excluded free spelling falls through to its paid
sibling on the same credential while a free-only credential skips it.

### Storage

Schema version 3 is an additive migration:

```sql
CREATE TABLE model_chains (
  family_key  TEXT NOT NULL,
  label       TEXT NOT NULL,
  package     TEXT NOT NULL,
  updated_at  INTEGER NOT NULL,
  legacy_key  INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (family_key)
);

CREATE TABLE model_chain_targets (
  family_key  TEXT NOT NULL,
  position    INTEGER NOT NULL,
  provider_id TEXT NOT NULL,
  model_id    TEXT NOT NULL,
  base_url    TEXT NOT NULL,
  package     TEXT,
  PRIMARY KEY (family_key, provider_id, model_id)
);
```

Schema version 2 recreates `model_chain_targets` with that primary key, preserving existing rows
and positions (malformed legacy rows are skipped rather than aborting the migration), and records
version 2 alongside version 1 so a second migrate is a no-op. Schema version 3 adds per-target
`package` and the `model_chains.legacy_key` marker. Existing `model_chain_targets` rows are
recreated with a nullable `package` backfilled from their row's `package`; new writes persist the
target's own package so a chain can mix protocols. `base_url` is stored per target because a
target may no longer exist in any catalog family, and routing must not depend on a live lookup.
`ensureLegacyKeyColumn` adds `legacy_key` with a guarded `ALTER TABLE` for existing v2 databases
and marks only rows present at migration whose key ends in a retired wire suffix (or
`-package-*`); only marked rows can be folded onto their canonical key, deterministically
unioned with the canonical row (canonical exact key first, then lexicographic, canonical
label/package preserved, targets deduped base-first). A key created after v3 keeps its suffix
and is never folded.

A chain may hold a repeated provider when the models differ; an exact duplicate target in one
chain is refused with a clear message (`addTarget`, `saveChain`, and the database primary key as
last resort), while the same `(provider, model)` may appear in different chains. Retry exclusion
is target-keyed, so the same credential can try the provider's next model.

Presence of a `model_chains` row makes the chain stored. `reset` deletes both rows.

Targets are validated on write: the provider must have a saved account and the model must be in
that provider's routable set; any package is accepted and persisted per target (no package
equality with the row's package is required). Routing requires a target package resolvable from
the plugin tree, per the Q7 limit above — host-only packages fail closed with
`UnsupportedTargetPackage`, never a provider/package table. A stored target whose provider
account, model, or enabled flag later disappears is retained, skipped at routing time, and shown
as `unavailable`; deleting it is the user's call. `model_chains.package` remains the row's label
metadata and the fallback for pre-v3 targets that carry no package; each target's own package is
what encodes and routes it.

### Registration

`registerBalancerProvider` declares one virtual model per **row**, where rows are the union of:

- catalog families (as today), and
- stored chains, including those with no catalog family left.

For a stored chain the label and package come from `model_chains`; a synthetic source record is
used when the family is gone, so the picker row still renders a name and cost metadata from the
head target where available. `reset` on a row with no surviving family deletes the chain and the
row disappears from the picker; the command says so before doing it.

### Routing

`chooseRoute(db, row, exclude)`:

```
if row is stored:
  for target in written chain order:
    for account in row.provider's credential order:
      for actual in [free sibling of target, target paid route]:
        if excluded or unavailable: continue
        return { ...actual, account }

if a use pin names provider P:
  try P's routes sorted by candidateClass across P's accounts in credential order:
    for actual in [free sibling of candidate, candidate paid route]:
      if excluded or unavailable: continue
      return { ...actual, account }

for account in credential priority order:
  for candidate in account.provider's routes sorted by candidateClass ascending:
    for actual in [free sibling of candidate, candidate paid route]:
      if actual in exclude (target-keyed or legacy account key): continue
      if !isProviderEnabled(db, actual.providerID): continue
      if !modelStillListed(actual): continue
      if actual is free-only-blocked: continue
      return { ...actual, account }
```

- Exclusions are target-keyed: `provider/alias#modelID` skips only that model on that credential,
  while legacy `provider/alias` account keys still exclude every model of the credential. All
  routing walks (stored chain, provider-priority automatic walk, trim, largest, last served,
  at-any-cost) check both. `chooseLastServed` prefers the exact model or its `freeVariant.modelID`,
  falling back to the provider only for legacy notes without a model id.
- Automatic rows walk provider/credential priority order with each provider's closest candidate
  first (candidate class/tier only orders routes inside one provider), and a `use` pin tries its
  provider's candidates first (closest class across that provider's accounts) before the remaining
  provider-priority walk skips the already-tried provider. Stored chains keep their written order.
- Free-only is hard: a free-only credential is served only by a free route or a free sibling; a
  provider with neither is skipped with no paid fallback, and unknown `free` is not free. On a
  paid credential the same candidate group's free sibling is tried before its paid route.
- Automatic exclusion is per actual candidate, so excluding a failed free spelling falls through
  to its paid sibling on the same credential/provider; stored-chain exclusion keeps the existing
  route-level free-spelling behavior.
- Sticky memory is a target pin (`providerID`, `alias`, `modelID`, window): a free-only answer
  recorded as the free spelling matches the paid stored route through `freeVariant.modelID`. On a
  successful in-request failover the winning route updates the shared pin and session target
  record (primary calls only; side calls and abandoned walks keep the original pin).
- `enabled` becomes meaningful for the first time: a disabled provider is skipped in automatic
  and stored chains alike, and its targets show `unavailable`. This makes the existing
  `/balancer enable|disable` and the new panel toggle real instead of decorative.
- `modelStillListed` checks the provider's current routable set; a withdrawn model is skipped
  without dropping the target.

Every virtual model is declared with the local `file://` dispatch provider package, and each
target persists its own package (`model_chain_targets.package`, schema v3). Routing encodes each
hop with that target's package, so a chain may mix chat, Anthropic, Responses, Google and Vercel
models; plugin-resolvable packages only (Q7), host-only packages fail closed.

### Context windows and compaction

A session stays pinned to the virtual row while the hop underneath changes, so the row can only
declare one window. Every row therefore declares the same `limit.context` of **1M**, whatever its
targets really hold. A host that knew the real window would compact on its own at a moment the
balancer cannot choose; declaring one large window hands that decision to the balancer.

The balancer then compacts the conversation itself, from a watcher on `session.step.ended` (whose
token counts are the per-request figure the host shows against the model's limit). Two shares decide
the point, and they measure different windows on purpose:

- the **global share** (`context_percent`) is a slice of the declared 1M, so `20%` always means 200k
  whatever is serving;
- a **per-model share** (`model_limit:<key>`) is a slice of that model's own window, so `50%` on
  a 200k model is 100k; it *overrides* the global rather than being capped against it. For a
  target, the lookup tries the target model's package-tag row and free spelling row keys
  (`${family}-${tag}`, `${freeBase}-${tag}`, then `${family}`, `${freeBase}`), then falls back to
  the row's limit and the global limit.

The serving model's real window is the hard ceiling under either one, so a global `30%` means 300k on
a 1M model but clamps to 200k when a 200k model is serving. A model whose window is unreported has no
ceiling, so the share stands alone. Nothing is written to `opencode.json`; the shares live in the
plugin's `settings` table.

Because the declaration is 1M, routing never has to hold a request back for being too large for one
of the row's targets — the conversation is trimmed before it can reach that point. A session the
balancer never routed is never compacted, and a compaction already in flight is never doubled.

`limit.output` is the smallest output limit among the targets, since that is the most a hop can be
asked to return; the declaration stays real because output caps one answer, not the conversation.

Per-target windows and limits are kept distinct by `(providerID, familyKey, modelID, free)`:
`withPublishedWindows` looks up `sessionWindowKey(providerID, familyKey, modelID)`, session rows
store `modelID` and `package`, and free-window entries are keyed by `freeVariant.modelID` so a free
spelling updates its own target only. Unavailable stored targets are skipped when building
catalog windows, so a missing key keeps the recorded window instead of zeroing it; an available
target with an unknown window still means zero.

### Panel

Each account row keeps its markers (`in use`, `active`, `limited`) and buttons. A new **models**
section lists one line per row:

```
DeepSeek V4.1 Flash
  1  commandcode · deepseek/deepseek-v4-flash    [  ]   in use   ↑ ↓ ×
  2  xiaomi-token-plan-sgp · mimo-v2.6-flash     [ 50]  limited  ↑ ↓ ×
  [+ add target]  [reset]
  compacts at the global share, or this model's own
```

The `%` field on a target is that model's own share of its real window; empty follows the global
share set at the top of the panel.

- `+ add target` reveals two selects: provider (any provider with accounts, including one already
  in the chain) and model (that provider's routable models, whatever their package). Adding
  appends the target with the model's own package; an exact duplicate target is refused and the
  refusal is visible (Desktop keeps the inline form open and shows a message banner; the TUI shows
  its rendered message banner and keeps the chain state). Targets are keyed by provider and model,
  so repeated-provider targets stay distinct.
- `↑`/`↓` move a target; the first move snapshots the automatic chain, and move/remove payloads
  name both provider and model.
- `×` removes a target; removing the last is refused with a message.
- `reset` returns the row to automatic provider-priority order.
- A target row whose state includes `in use` (including `in use, limited`) shows the full resolved
  model ID beside its display name through the shared `targetRowLabel` helper — for example
  `DeepSeek V4.1 Flash 1214 (deepseek-v4.1-flash-1214)` — in both Desktop and TUI. Expanded rows
  show the resolved ID alone, non-in-use rows keep the compact display name, and commands already
  print the target model id/resolved spelling.
- A compact **providers** section reuses the existing `move` RPC, adds `↑`/`↓`, and an `enabled`
  toggle that now actually gates routing.
- The served-context lookup picks the serving target by provider and model (`matchingTarget`),
  not the first target of a repeated provider.

The panel stays a single scrolling list; no nested modal.

### Commands

```
/balancer chain <model>                       show the ordered targets (provider and model)
/balancer chain <model> add <provider> <model>  <model> may be multiple words
/balancer chain <model> remove|up|down <provider> [model]
/balancer chain <model> reset
/balancer up|down <provider>                  credential order (sets provider priority; exists)
/balancer enable|disable <provider>           now gates routing (exists)
```

`<model>` accepts a row key or the picker's label, including a stored-only row's label.

### Retired surface

`/balancer model`, `/balancer equivalents`, the `setModel` RPC and
`provider_priority.model_id` all describe V1 behaviour that V2 never routed by, and a second
notion of "which model runs" would contradict chains. They are removed; `/balancer model`'s
useful part (accepting a picker label) moves into chain target resolution. The `model_id` column
stays in the schema for upstream compatibility but is no longer written or read.

### RPC

Add `chains`, `chainAdd`, `chainRemove`, `chainMove`, `chainReset`; extend `priority` output with
provider names and `enabled`. Drop `setModel`. All mutations call `invalidateCatalog()`.
`chainMove` and `chainRemove` take an optional `modelID`: provider-only addressing still works
when that provider appears once in the chain, while a repeated provider without a model id is
refused with an ambiguity message listing its targets and no write. `chainAdd` is unchanged and
accepts a second model from the same provider (exact duplicates refused).

### Matching

The catalog groups by exposed-name containment, not by a fixed model-family list: the nearest
exposed ancestor, the first 4-8 digit version token in the suffix, and the remaining variant
tokens. Namespaced ids are base aliases (their display names do not carry version evidence);
bare ids may take version/variant evidence from a display name that contains their tokens in
order. `modelFamily` still folds spelling and trailing build tags for legacy keys, and stored
chains keep their own keys. A non-price, non-version id suffix omitted by the provider's own
display name folds into the ancestor (the `Muse Wonder` spelling pin); explicit `paid` never
folds. `/balancer chain` still reports near-miss rows as *possible links* the user can add by
hand; nothing pairs unrelated models automatically.

## Edge cases

| Case | Behaviour |
|---|---|
| Target's provider loses all accounts | skipped, shown `unavailable` |
| Target's model withdraws | skipped, shown `unavailable` |
| Provider disabled | skipped in every chain, shown `unavailable` |
| All targets unavailable | row is unusable; picker keeps it, routing returns none, retry does not loop |
| Family disappears, chain stored | row survives on its stored label and targets |
| Chain edited mid-stream | next request uses the new chain |
| Different package on add | allowed; the target stores its own package |
| Second target from one provider, different model | allowed, ordered by position |
| Exact duplicate `(provider, model)` in one chain | refused with `already in this chain`; database PK rejects direct insert |
| Same `(provider, model)` in two different chains | allowed; each chain owns its order |
| Repeated provider, provider-only remove/up/down | refused with ambiguity message listing the provider's targets; no write |
| Target's own model limit row (package-tag or free spelling) | target lookup wins before the row's limit fallback |
| Paid target with free variant | free-window entry keyed by `freeVariant.modelID`; paid and free targets keep their own windows |
| Selected version with no exact route on a provider | provider appears once with its closest candidate group (same-version other variants, lower-version same variant, versionless same variant, lower-version other variants, versionless other variants, base last); extra same-provider models are not automatic fallbacks; version ceiling never crossed |
| Semantic versions under a shared exposed root (`5.3` vs `5.2`, `4.1` vs `4`, semantic vs base) | separate rows; never automatic fallbacks or stand-ins; custom-chain only |
| Build numbers (`1017`, `1214`) | keep build-family lower-version/base fallback inside the provider's closest-candidate selection and provider slot; the version ceiling still forbids higher builds; stored custom chains may mix any groups |
| Free/paid tiers of one candidate group | one provider entry; paid credentials try the group's free spelling before its paid route; free-only stays hard-gated |
| Free-only credential whose provider has no free route/sibling | provider skipped with no paid fallback; unknown `free` counts as not free |
| Provider holds only a versionless non-base variant (`Fast`) | it stays its own row and appears once as the closest stand-in where eligible |
| Same exposed model on different packages (chat, Anthropic, Responses, Google, Vercel, Deep Infra) | one family with per-target packages; no wire-suffixed row |
| Unavailable stored target in catalog refresh | skipped; recorded window kept (not zeroed) |
| Chain mixes 200k and 1M targets | every row declares 1M; the balancer compacts itself, clamped by whichever target is serving |
| Global share past a target's window | the share is clamped to that model's real window |
| Target window metadata missing | that model still compacts, on the share alone |

## Tests

- `model_chains` / `model_chain_targets` migration applies to an existing database.
- Generic containment families: `[alpha]`, `[alpha,beta]` and `[alpha,beta,8812]` make base rows
  `alpha`/`alpha-beta` and a variant `alpha-beta-8812`, never `alpha-8812-beta`.
- Automatic rows order distinct providers by provider/credential priority with each provider's
  closest candidate class (exact, same-version variant, lower same variant, versionless same, lower
  other, versionless other, base last) once per provider; no same-provider fallback; candidate class
  only selects the candidate within a provider; version ceiling, base-only base row, and same-group
  free sibling before paid.
- Provider-once/closest-candidate rows (screenshot-like fixture, multi-model provider, TEE/Fast/
  lower/base stand-ins once, free/paid single entry), semantic-version separation (shared root and
  standalone, semantic vs base, build-number `1017`/`1214` regression, stored custom semantic
  mixture), and generic containment.
- Free-only/unknown-free hard gating across every routing entry point; per-actual-candidate
  exclusion falls through to the paid sibling; stored-chain free-variant exclusion and stored
  written order unchanged.
- Automatic-row edits own exact group routes only: stand-ins are never snapshotted, refused as
  duplicates, or chosen as `createChain` owners; `adoptTarget` appends a distinct matched model.
- Automatic rows walk provider/credential priority with each provider's closest candidate; a `use`
  pin starts at the pinned provider (including across candidate classes), with no same-provider
  stand-in after its exact candidate; stored chain pins rotate stored targets.
- Remote overlay updates a declared route in place by provider+model (the provider's own entry is
  the newest evidence about that id, including its package) and a remote free entry attaches as a
  free sibling rather than replacing the paid route.
- Stored chain order is authoritative and unchanged; `reset` restores automatic provider-priority order.
- In-use chain target rows show the full resolved model ID through the shared `targetRowLabel`
  helper in GUI and TUI; expanded rows show the resolved ID and non-in-use rows stay compact.
- `chooseRoute` skips a target with no healthy account and returns the next target's model id.
- A stored row with no catalog family still registers and routes.
- A disabled provider is skipped in automatic and stored chains.
- Target-keyed exclusion lets the same credential try the next model of a repeated provider while
  legacy account exclusion still excludes every model of that provider/credential.
- `model_chain_targets` version 2 migration preserves rows/positions, allows same-provider
  distinct models, rejects exact duplicates, and is a no-op on a second migrate.
- Same target in two chains, reorder/remove by model, provider-only ambiguity errors, and per-target
  window/limit/freeVariant tests.
- Chain snapshot on first move (pure function, tested outside the component).
- Row window declarations: every model claims 1M, and `output` is the smallest target's.
- A conversation is compacted at the lower of the requested share and the serving model's window,
  and never for a session the balancer did not route.

## Decisions taken here (mine, not the user's)

- Stored chains are fully explicit rather than auto-plus-overrides, so "what will run" is one
  inspectable list.
- Provider priority stops applying to an edited row, stated in its editor.
- The row keeps its label when its head target changes; the label is the user's handle.
- Target identity is `(provider, model)` within a chain, so distinct models from one provider can
  be ordered and the same target can appear in different chains; only exact duplicates are refused.
- `enabled` gates routing, restoring the meaning of an existing command.
- The dead V1 model-selection surface is removed rather than kept alongside chains.
- Targets are added only from the provider's routable models, so the editor cannot create a
  target that will 404.
