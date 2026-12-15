# Plan — MCP: the hub as a workspace for AI agents

Started 2026-12-11 (M.J. + Claude). Goal: an agent works **on** the hub instead of next to it — builds
quotes from a brief and a client mail with M.J.'s prices and structure, and reads and writes marketing,
finance, calendar, clients, crew and gear without anybody pasting reports into a chat.

## 1. Decisions (interview, 2026-12-11)

| # | Topic | Decision |
|---|---|---|
| 1 | Clients | Claude on the Mac today (chat or Claude Code, the same server serves both). Must stay **agent-agnostic** (plain MCP, no Claude-only features in the core). Phone/remote is parked but must not be blocked: the tools live in a transport-independent module, stdio today, HTTP later. |
| 2 | Hub open | Yes — the hub is open during the conversation and M.J. wants to see changes at once. Live external writes are therefore a requirement, not an option (stage 3). |
| 3 | Autonomy | Quotes are saved directly as drafts. Money facts (invoices, payments, costs) are also written **directly**, without Skrzynka — the agent gets hard data. Safety fuse instead of review: every record an agent writes is marked (`source.type = 'mcp'`), listed in an agent journal, filterable in the hub and reversible. |
| 4 | Quote brief | Client mail + M.J.'s comments; both vary. The agent must anchor on history: similar past quotes, the same client's earlier jobs, recurring patterns, price ranges. It may point out a weak past quote, but M.J.'s own style is the default. |
| 4b | Compact memory | A small, evolving „pricing playbook" (rules and patterns per client and per job type) distilled from history, so a fresh agent reads one short place instead of every past quote. See §4. |
| 5 | End of a quote | (1) one or two draft variants (cheaper / dearer) → M.J. reviews → (2) PDF, where the agent writes the row descriptions in M.J.'s style, learnt from past PDFs → (3) a draft reply mail with the PDF. |
| 6 | Marketing | Beta in practice. The agent should join hub data with live Google Ads and GA4 (connectors M.J. already has) — the MCP only has to expose the hub side cleanly (campaign ids, lead click ids, dates). |
| 7 | Finance | KSeF sales invoices are reliable; purchase invoices need rejecting / commenting (e.g. fuel, 50 % VAT). Plus bank CSV statements handed to the agent to mark when invoices were paid and taxes transferred. |
| 8 | Analysis | Ready metrics by default, raw rows (CSV) on request. |
| 9 | Privacy | Client names, crew rates, tax ids may go to the model; never tokens or passwords. |
| 10 | Scope | **Every tab read and write** in the end: whatever M.J. can do in the hub (an event on any day, a new client, a new crew member…) the agent can do too. Order: read first, then write tab by tab. |
| 11 | Schedules | None for now. |

## 2. Architecture

```
Claude (chat / Code)  ──stdio──►  mcp/server.mts ──►  mcp/views.ts  (compact answers)
other agents, later   ──HTTP───►        │        ──►  mcp/hub-data.ts (reads the data folder)
                                        └────────►  lib/*  (the same schemas and calculations as the app)
```

- The server is a small Node process in this repo. It imports `lib/` directly, so every number an agent
  sees is the hub's number. An agent never computes money itself: it sends a draft, the server answers
  with the breakdown.
- **Token rule:** `projects.json` is ~700 KB and `events.json` ~300 KB (≈ 250–300 k tokens raw). A tool never
  returns a raw file — only derived, compact views with ids for drilling down, a `limit`, and rounded
  money.
- **Transport-independent:** `mcp/views.ts` and the tool list know nothing about stdio. Remote access
  (phone, another vendor's agent) = the same tools behind Streamable HTTP with a token; needs a machine
  that is on (the Mac with a tunnel, or the data folder synced to a small server). Parked.
- **Instructions:** `mcp/GUIDE.md` is sent as the server's `instructions` and by `hub_guide` — glossary,
  the four money layers, the rules („never change a number silently"), how to walk the tools.

## 3. Stages

### Stage 1 — read-only server (this session)
No write path at all; safe with the hub open. Tools: `hub_guide`, `hub_overview`, `hub_projects`,
`hub_project`, `hub_report` (the S5 period report as Markdown), `hub_clients`, `hub_marketing`,
`hub_calendar`, `hub_price_list`, `hub_rows` (CSV rows for the agent's own analysis).
Tests run on a fixture folder; a read-only smoke run on the real data folder.

### Stage 2 — quotes
- `quote_brief` schema: a compact, described input (shoot days, crew roles, gear kit, deliverables,
  travel, extras, margin) translated to `QuoteData` by the server — the agent never writes the 70-field
  shape by hand.
- `quote_preview` (no save): breakdown by phase, totals, margin — iterate until right.
- `quote_similar`: past quotes ranked by client, job type, size; returns compact cards (what was priced,
  PDF total, final price, margin, won/lost).
- `quote_save`: a new project in status „Wycena" or a variant A/B/C of an existing one, marked as written
  by an agent.
- First write path. Until stage 3 is in, it goes through the existing `project_new` proposal in Skrzynka.

### Stage 3 — live writes with the hub open
- Hub: reload projects (and the other collections that do not yet) when the window regains focus; the quote
  document store drops a cached document whose file copy is newer; a write checks the file revision first.
  The hub already flushes pending edits on blur, so the hand-over „hub → chat → hub" is clean.
- Server: one write function for all collections — strict schema parse (as `npm run data -- apply`),
  backup, tmp + rename, `source: { type: 'mcp', agent, at, note }`, a line in `agent-journal.json`.
- Hub: a subtle „dodane przez agenta" mark, a filter, and a journal view with undo (soft delete /
  restore previous value).
- Then write tools tab by tab: calendar events, leads and campaigns, invoices / payments / fixed costs,
  clients and client details, crew, gear, Realizacja costs, KSeF decisions (reject / comment a purchase
  invoice), bank statement matching.

### Stage 4 — PDF and mail
- `pdf_examples`: past PDF drafts (row titles and descriptions) for the same client / job type — the
  material the agent learns the tone from.
- `pdf_draft_save`: the agent writes row descriptions and texts into `pdfDraft`; M.J. opens the PDF tab
  and exports. The PDF file itself is rendered in the app window (html2canvas + jsPDF) — an automatic
  „export on request" is a later option (the app watching a request file, or a headless render).
- The reply mail is drafted with the Gmail connector; the MCP only supplies the facts.

### Stage 5 — playbook and polish
See §4; ready-made prompts („wycena z briefu", „analiza marketingu kwartału"); remote transport if wanted.

## 4. The pricing playbook (compact memory)

Two layers, both small and both visible to M.J.:

1. **Derived cards — computed, never stored.** `quote_similar` and a per-client / per-job-type summary
   (count, typical PDF total and range, typical day rates and margin, won / lost) are calculated from the
   data on every call. They cannot go stale and follow rule §3.4-1 „facts stored, stats derived".
2. **Written rules — stored, edited by M.J. and the agent.** `playbook.json`: short notes with a scope
   (`client`, `jobType` or `general`), text, date, and the projects they came from („Klient X zawsze
   dostaje montaż w cenie", „reportaż 1 dzień: 4–5 tys."). The agent proposes a new rule after a quote is
   accepted, changed by M.J. or lost; M.J. confirms. Rules are soft-deleted, never silently rewritten.

A fresh agent reads the guide, the rules in scope and 3–5 similar cards — a few thousand tokens instead
of the whole history. Job type needs a field on the project (free text with suggestions) — to decide in
stage 2.

## 5. Housekeeping found on the way (not blocking)

- Root docs describing the old app (`HANDOFF.md`, `progress.md`, `mid-apr-plan.md`, `context.md`,
  `PDFgen-plan.md`) mislead a new agent — move to `docs/legacy/`.
- `package.json` name `my-project`; two lockfiles (npm + pnpm); leftover Rust command `safe_local_action`.

## 6. As built

### Stage 1 (2026-12-11) — read-only server

- `mcp/hub-data.ts` — `loadHub(dir)`: reads the data folder through the app's schemas (deleted and unreadable
  records skipped, a missing file = empty collection) and assembles what the screens assemble in React:
  the money loop per project, live fixed costs, the company price list, leads. No write function exists.
- `mcp/views.ts` — transport-free compact views; every money number comes from `lib/` (money loop,
  `buildPeriodReport`, `clientListRows`, `summarizeCampaign`). `mcp/GUIDE.md` — the agent guide, sent as the
  server `instructions` and by `hub_guide`.
- `mcp/server.mts` — stdio server, ten read tools: `hub_guide`, `hub_overview`, `hub_projects`, `hub_project`
  (`parts`: money / quote / pdf / thread / costs), `hub_report`, `hub_clients`, `hub_marketing`,
  `hub_calendar`, `hub_price_list`, `hub_rows` (CSV: projects / invoices / leads / fixed_costs / events).
  The folder is re-read on every call, so answers follow the hub's latest save. `HUB_DIR` overrides the folder.
- Sizes on a copy of the real data (150 projects, 494 events): overview 2 kB, a year's project list 9 kB,
  one project with quote and PDF 3 kB, the year report 24 kB (the trailing JSON block of the S5 export is cut
  unless `withJson`; with it 101 kB), marketing 11 kB.
- Naming trap handled in the views: the hub's `ProjectMoney.marginPct` is profit AFTER tax / revenue; the
  server calls it `profitAfterTaxPct`.
- The report uses the „spread gear purchases" view (the screen's toggle is a UI preference the server cannot see);
  the report text says which view it is.
- Tests: `mcp/views.test.ts` (fixture folder in tmp; one test proves the folder is byte-identical after every
  view). `npm test` now runs `lib/*.test.ts mcp/*.test.ts`.
- Not verified in a real client yet: the server was driven with the SDK's own stdio client, not from Claude.

**Connecting.** Claude Code in this repo picks the server up from `.mcp.json` (asks once for approval).
Claude desktop chat: Settings → Developer → Edit Config, add under `mcpServers` (absolute paths — the chat
app does not start in the repo and may not see the shell's `node`):

```json
"nonoise-hub": {
  "command": "/absolute/path/to/node",
  "args": ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--import", "./scripts/register-ts.mjs", "mcp/server.mts"],
  "cwd": "/Users/michal/Documents/VibeCoding/QuoteGen"
}
```

If the chat app ignores `cwd`, use absolute paths for both files in `args`.

### Stage 2 (2026-12-11) — quotes

Three tools, server version 0.2.0 (13 tools in total):

- `quote_similar` — past jobs ranked by same client (or client group), shared words, shoot days and
  price range; compact cards with crew, deliverables, margin, PDF total, revenue and costs.
- `quote_preview` — brief → what the hub calculator would compute (phases, total, cost plan, own work,
  margin, profit). Read-only.
- `quote_save` — appends ONE new project in status „Wycena" with one quote or 2–3 variants (first is
  the chosen one). The only write in the server.

Files: `mcp/quote-brief.ts` (the brief schema and its translation into a `QuoteDoc`),
`mcp/quote-tools.ts` (preview, similar, planning the project record), `mcp/hub-write.ts` (the write),
`mcp/quote-tools.test.ts`, `lib/project-adopt.ts` (+ test).

Decisions made while building:

- **The brief says WHAT is in the job, the hub supplies the rates.** Crew lines, gear lines and kits
  go through the same helpers as the calculator (`createQuoteCrewLine`, `setQuoteGearLine`,
  `addKitToQuoteGear`), so a brief and a hand-made quote with the same content give the same total
  (checked: a real one-day quote rebuilt from a brief matched the calculator to the złoty).
  A rate override is allowed, marked like a manual edit and reported back in `notes`.
- **Nothing silently.** Unknown or ambiguous role / person / gear / format is an error listing the
  options; a new deliverable format needs an explicit price; contradictory input (both ways of pricing
  prepro or postpro) is an error.
- **Direct write instead of Skrzynka** (M.J.: drafts are saved directly). Add-only is safe with the hub
  open today because every hub write re-reads the file; changing existing records still waits for
  stage 3. Guards: unreadable file stops the write, strict schema round-trip, backup first, temp file +
  rename, retry when the hub wrote in between, refusal of a same-name twin.
- **Agent mark:** the record carries `agentSource {type: 'mcp', tool, at, note}` (schema passthrough).
  The hub does not show or filter it yet — that UI is stage 3.
- **Hub side:** `ProjectHubProvider` adopts unknown records from the file when the window regains
  focus (`adoptNewProjects`) — only new ids, nothing on screen is replaced. Needs a hub release.
- `hub-data.ts` now resolves built-in crew roles (`resolveCrewRoles`) like the app does.

Not done here, still open: the „job type" field (similarity works on client + words for now),
editing a saved quote through MCP, the playbook (§4), PDF row descriptions (stage 4).

Verified: `tsc` clean, `npm test` 1217 pass; end-to-end through the stdio server on a COPY of the
real data: save of a two-variant quote added one row (154 → 155), all earlier rows byte-identical,
year report differed only in „Wyceny w toku" (2 → 3, +5 801 zł), a repeated save was refused.
Not verified: the focus-adopt in the built desktop app (needs a release).

### Stage 3a (2026-12-11) — writes for events, projects and crew; journal and undo

Server 0.3.0, 21 tools. New: `event_add` (batch of up to 30), `event_update`, `event_delete`,
`project_add`, `project_update`, `crew_save`, `agent_journal`, `agent_undo`.

- **One write function** (`mcp/hub-write.ts`, `applyChanges`): a change is „add a record" or „set these
  fields of a record" (delete = `deletedAt`). All changes of a call are dry-run on fresh files before the
  first write; per file: strict schema check of the touched fields (the rest of the record stays byte for
  byte), backup `backups/mcp-<file>.<stamp>.json` (own backups pruned to 40 per file), temp file +
  rename, retry when the hub wrote in between. Writable collections are listed in `WRITABLE`
  (`projects.json`, `events.json`, `crew.json`) — a new tab = a new entry there plus its planner.
- **Journal** `agent-journal.json` (new file in the data folder, written only by the server): one entry
  per call with tool, note and, per record, the changed fields before and after. `agent_undo` reverts an
  entry: added records are soft-deleted, changed fields restored; it refuses when those fields were
  changed later or the record was deleted since. An undo is itself a journal entry.
- **Agent mark:** added events carry `source {type: 'mcp', tool, note, ref}`; added projects and people
  `agentSource`; every record the server changes gets `agentRev` (ISO time).
- **Planners** (`mcp/write-tools.ts`) reuse the app's rules: the event-kind registry (allowed `data`
  fields per kind, plus the fields imports already write for invoices), scope (project / business),
  one-day vs range, timed kinds; `statusChangePatch` (acceptance freezes the approved price) and
  `wonEventToAdd`; a project with several quote variants cannot be accepted through MCP (M.J. picks the
  variant in the hub). An event never changes the project status — the answer carries a hint.
- **Duplicates:** the same invoice number, the same `source.ref` (also when the earlier record was
  deleted by the user) and an identical event are refused; `allowDuplicate` overrides the first and last.
- **Hub side:** on window focus the project list also adopts records whose `agentRev` differs from the
  copy in memory (`adoptExternalProjects`), drops their cached quote documents, and skips projects with
  unsaved quote edits. Events and crew already reload on focus.

Verified: `tsc` clean, `npm test` 1228 pass. End-to-end through the stdio server on a COPY of the real
data: three shoot days, a deadline and an invoice added to a real quote, acceptance (price frozen, „won"
event added), a payment, a new person and a new project; the year report moved by exactly that invoice
(revenue +9 974 zł, one quote fewer in progress); undoing all five entries brought the report and the
project back to the starting state, earlier rows byte-identical. A repeated invoice and a misspelled
field were refused.

Not done (stage 3b): the visible „dodane przez agenta" mark, filter and journal view in the hub;
writes for fixed costs and subscriptions, campaigns and leads' campaign links, client details, gear,
Realizacja costs, KSeF decisions, bank-statement matching as one tool; focus reload for the contexts
that still lack it (equipment, finances). Known limit: if the hub saves the SAME record from an edit
form that was open while the agent changed it, the hub's copy wins (the journal still shows the
agent's change).

### Stage 3a, KSeF sales (2026-12-11) — refresh, review, apply approved

Asked by M.J.: „poprosić agenta, żeby zassał dane z KSeF-u, przedstawił mi je w czacie i po moim
zatwierdzeniu dodał faktury". Server 0.4.0, 24 tools.

- `ksef_sync` runs the existing `npm run data -- ksef-sync` as a child process against the data folder
  (token from the Keychain inside that script, read-only endpoint allowlist unchanged; NIP from company
  settings, else from the existing copy, as the app does). After 45 s it answers „still running" and the
  process finishes in the background; calling again reports the state.
- `ksef_review` is Finanse → „Zgodność z KSeF" as data: `reconcileKsef` with the same inputs as
  `components/finance/ksef-panel.tsx` (projects, `projectMoney().expected` and extras, all events, the
  sales copy, client details, saved decisions). No matching rule or amount of its own.
- `ksef_apply` turns the rows M.J. approved into the same changes the „Zastosuj" button makes: a new
  `invoice_sent` event with `source {type: 'ksef', ref: 'ksef:<number>', via: 'mcp'}`, an update through
  `applyEventUpdate` (old values kept in `updatedFrom`), the client's details record. `assign` writes
  an `assign:<ksef number>` decision for an invoice without a project. `client-details.json` and
  `ksef-decisions.json` joined `WRITABLE`. Amount differences and client renames are only reported.

Verified: 1231 tests. On a copy of the real data: an invoice removed from the copy was proposed, saved
and the year report returned to the original; a second apply was refused; undo removed it again. A real
`ksef_sync` on the copy fetched 1 new sales and 9 purchase invoices, and the review proposed adding
invoice 1/12/2026 (11 980 zł) to the matching project. Purchase invoices (reject / comment / VAT share)
and bank-statement payments are not covered yet.

### Stage 3a, purchases and bank (2026-12-11)

Server 0.5.0, 29 tools (`mcp/money-in-out-tools.ts`).

- `ksef_purchases` = Sprzęt → „Zakupy KSeF" as data (`purchaseBook`, `purchaseTotals`,
  `purchaseVatShare`). `ksef_purchase_decide` writes the decisions the hub writes: `purchase_category`
  for a line, an invoice or a seller (`categoryDecision`), and `purchase_vat` (0 = „nie dotyczy firmy",
  50, 100). Linking a line to an equipment item is not here (that is a write to `equipment.json`).
- `bank_import` = „Wczytaj wyciąg": `parseMbankList` + `mergeBankFile` into `bank/operacje.json` (own
  backup, temp file + rename; not in the journal — known operations never duplicate, so a repeat is
  harmless). `bank_review` = `matchPayments` + `paymentChanges` + `paymentView` + `taxSummary`.
  `bank_apply` writes what the hub's „Zastosuj" writes for payments (`invoice_paid` with
  `source {type: 'bank', via: 'mcp'}`, or `applyPaymentUpdate`) and the `bank_assign` / `bank_ignore`
  decisions. Taxes and ZUS are derived by the hub from the statement; nothing is written for them.
- **Hard delete for decisions.** The hub removes records from `ksef-decisions.json` and
  `client-details.json` for real and does not know `deletedAt` there, so a soft-deleted decision would
  still apply. `applyChanges` got a `remove` operation for these two files (`HARD_DELETE`): the whole
  record is kept in the journal, undoing an add removes the record, undoing a remove restores it. This
  also fixes undo of `ksef_apply … assign`, which until now left the decision in force.

Verified: 1234 tests. On a copy of the real data through the server: three purchase decisions (one
„nie dotyczy firmy", one seller rule, one line) moved 8 lines out of „do decyzji" and company cost from
40 458,67 to 40 381,50 zł; the year report did not change (purchases do not feed it); undo restored the
totals. A bank payment removed from the copy was proposed, saved (year report back to the original),
refused the second time and undone. `bank_import` was tested on a synthetic mBank file only.
Open: decisions and the bank copy show in the hub after re-entering the screen (no focus reload there).

### Stage 3b (2026-12-14) — the remaining tabs, quote updates, journal in the hub

Server 0.6.0, 39 tools (tool list ≈ 61 kB, up from 42 kB). New files: `mcp/tab-tools.ts`,
`mcp/realization-tools.ts`; `planQuoteUpdate` in `mcp/quote-tools.ts`.

- **Fixed costs** (`cost_save`): `createFixedCost` / `categoryFields` as the form; a month range writes
  one record per month. `subscription` writes a correction (`subscriptionCorrection`) or changes the one
  that month already has; `campaign` keeps one spend row per campaign and month. A manual cost that
  looks like a subscription charge of that month is refused (subscription name in the label, ZUS next to
  a ZUS subscription, or same category with an amount within 15 % of the charge); same category alone
  is only a hint. This is the ZUS doubling of 2026-11-14 turned into a rule.
- **Subscriptions** (`subscription_save`): a new price needs `priceFrom` — `now` writes
  `pastChargesToKeep` so past months keep the old price, `all` rewrites them. Soft delete with a warning.
- **Campaigns** (`campaign_save`): budget steps from a day; hard delete only with no leads and no spend
  rows (the hub removes campaigns for real — `campaigns.json` and `equipment.json` joined `HARD_DELETE`).
- **Clients** (`client_save`): `client-details.json` (id `Nip:<nip>`, one NIP = one display name) and
  group membership through `addGroupMembers` / `removeGroupMember`. No rename or merge.
- **Gear** (`hub_gear`, `gear_save`): catalogue items, `newItemFromLine` / `linkLine` / `unlinkLine` for
  KSeF purchase lines, `adoptPrice` only when `invoicesCoverItem`, sale needs day and price.
- **Realizacja** (`hub_realization`, `realization_save`): the same patches as the screen (`editPatch`,
  `makeCost`, `softDeleteCost`, `costRowPersonPatch`, `rebalanceRental`). In draft mode the first change
  runs `startFromQuote` (all plan rows saved, `costsFromQuoteAt`, days saved). Refused for a lost project
  and for a „Wycena” project whose Realizacja is still the draft.
- **Quote update** (`quote_update`): replaces the chosen quote (`planProjectSave`) or one variant, or
  adds a variant; status `quote` only. An edited `pdfDraft` needs `pdf: keep | reset`.
- **Undo of an added record in a hard-delete file** now keeps what was added in the journal and refuses
  when the record was changed afterwards (it used to remove it with the later edits).
- **Hub**: `lib/agent-journal.ts` (pure reader) and Skrzynka → „Zapisy agenta” (read-only list with an
  area filter and the entry number to give the agent for undo); `AgentMark` on events (calendar day,
  project thread) and fixed-cost rows; `useReloadOnReturn` for fixed costs, subscriptions, the gear
  catalogue and both KSeF screens.

Verified: 1246 tests. On a copy of the real data through the server, 21 writes across all new tools;
after each group the 2026 year report moved by exactly the written amounts (e.g. ZUS correction
+83 zł, three months of insurance +150 zł, campaign spend +1 800 zł, Realizacja costs −4 080 zł when a
draft became real rows), and undoing all 21 entries returned the report to the byte.
Not verified: the hub screens in the running app (journal panel, marks, reload on focus) — web build
passes, the desktop click-through is M.J.'s.
Deviation from the plan: undo stays with the agent (`agent_undo`); the hub shows the journal but does
not undo, because the conflict checks live in the server. Not covered by any tool: crew roles, gear
kits, call sheets, company settings, client rename / merge, PDF texts (stage 4).


### Stage 3c (2026-12-14) — slimmer tool list, guide on demand, the last settings writes

**Context cost.** Before: 39 tools, 60 867 bytes of schemas plus 11 860 bytes of instructions (the whole
`GUIDE.md`) in every conversation. After: 43 tools, 54 551 bytes plus 3 422 bytes.
- The quote brief schema (≈6,5 kB) is now carried once, by `quote_preview`. `quote_save` and
  `quote_update` take `brief` as an open object and validate it in the handler with the same
  `quoteBriefSchema` (`parseBrief` in `server.mts`; the error names the field).
- `mcp/guide.ts` splits `GUIDE.md` at `## ` headings: a section preceded by `<!-- topic: key -->` is a
  topic, the rest is the core. The core plus a topic index is the server's `instructions`;
  `hub_guide({topic})` returns one procedure (`all` = everything). Ten topics: wycena, fakty, realizacja,
  koszty, marketing, klienci, sprzet, ustawienia, ksef, bank. A test checks that every registered tool
  is named somewhere in the guide and that the core stays under 4,5 kB.
- What is left is mostly field schemas of the write tools; cutting further means dropping field
  descriptions the agent needs to fill them correctly.

**New writes** (`mcp/setup-tools.ts`):
- `crew_role_save` — `crew-roles.json`. A built-in role that was never edited has no record; the first
  change adds one under the built-in id (as the hub does), later changes update it. Roles are retired,
  not deleted; the file is in `HARD_DELETE` only so that undoing an added role removes it.
- `gear_kit_save` — `gear-kits.json` (hard delete, as in the hub). `items` and `crew` replace the lists.
- `client_rename` — one name = rename, several = merge: `planClientMerge` for the projects,
  `groupsAfterClientMerge` for groups, `renameDetails` for invoice data — one journal entry, so undo
  restores all three. Refuses when the new name is another existing client that was not listed.
- `company_save` — `company.json`: prices of the default price list by key (a new `Format: …` key adds a
  deliverable format), gear spread threshold and months, name and contact. A price of a built-in role
  that has a stored record is refused (the record wins; `crew_role_save` is the right tool).
- `HubData.storedRoleIds` tells built-in roles with and without a record apart.

**Hub**: `reloadCompanySettings` (`lib/company-settings.ts`) re-reads `company.json` on window focus
unless one of the hub's own writes is in flight, and fires `USER_DEFAULT_PRICING_EVENT` when it changed
(`components/app-root.tsx`); gear kits reload on focus (`lib/equipment-context.tsx`); journal labels and
areas for the new tools and files.

Verified: 1251 tests. On a copy of the real data through the server: new role, built-in role rate,
kit add / delete, price change plus a new format (visible in the next `quote_preview`), client rename,
`quote_save` and `quote_update` with the open brief, gear spread 36 → 24 months (2026 gear cost
43 130 → 30 024 zł, as intended); refusals for a duplicate role, unknown gear, a role price through
the price list, a rename onto an existing client, a malformed brief. Undoing all nine entries returned
the 2026 report, the price list and the four files to the starting state.
Not verified: the hub picking up `company.json` and kits on focus in the running app.
Still not covered by any tool: call sheets, PDF texts and export (stage 4), PDF text templates and the
portfolio list in company settings.
