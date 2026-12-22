# Personal Finance Manager — Claude Code context

Read `docs/SPEC.md` for the domain spec. This file describes **v3**, a full
rewrite. `HANDOFF.md` lists what is done and what is not.

> **v2 is still on `main`.** This is branch `rebuild/v3`. To see how the old
> engine did something: `git show main:lib/cycles.js`.

## What this is

A personal finance app for one person (Farooq). Credit-card statement tracking,
spending analytics, ledgers for money lent and borrowed, EMI plans, voice
entry, and a plain-English question interface. Currency INR, locale en-IN,
timezone IST, used mostly on a phone.

Next 16 App Router, React 19, Server Components and Server Actions, Tailwind
v4, TypeScript strict. Supabase Postgres over PostgREST with plain `fetch` —
there is no Supabase SDK in the dependency tree.

## Architecture

```
src/
  lib/            the engine: money logic, data access, auth, write path
    ai/           local-parser, providers, parse-entry, ask, tools
  components/     ui/ primitives, layout/, charts/, entry/
  contexts/       client-side providers (theme, privacy)
  types/          database.ts — GENERATED, do not hand-edit
  app/            App Router pages, server actions, API routes
  proxy.ts        PIN lock (see the rules below — it must import nothing)
db/
  schema.sql      tables, unchanged from v2
  migrations/     001_integrity.sql — constraints, indexes, audit, RLS;
                  003 places, 004 merchant (each optional until run)
tests/            vitest; stubs/ aliases `server-only`, integration/ is opt-in
scripts/          sheet sync, type generation, the privacy build gate
```

**Supabase Postgres is the source of truth.** The rewrite never migrated the
data, only the code that reads it, plus one additive integrity migration.

### The four rules that shape everything

1. **The money logic is pure.** `time`, `classify`, `cycles`, `statement`,
   `credit`, `debts`, `emi`, `analytics`, `forecast`, `balances`, `entry`,
   `money` and `reconcile` take a `Snapshot` and return a value. No network, no
   filesystem, no clock, no framework imports. That is why the engine is
   testable with plain objects and no database. `snapshot.ts`, `supabase.ts`,
   `config.ts` and `views.ts` are the only modules that touch the network.

2. **Derived columns in Postgres are a cache, not truth.** `kind`,
   `card_affected`, `card_direction` and `tags` are re-derived on load from the
   raw fields the user entered (`method`, `category`, `remarks`). Reading them
   back would freeze whichever app version wrote them into the data forever —
   exactly what left 2,468 historical rows classified by v2's rules. See the
   comment on `toTransaction` in `src/lib/snapshot.ts`.

3. **No `Date` in date arithmetic.** Timestamps are IST wall-clock strings
   (`YYYY-MM-DDTHH:MM:SS`, naive, no offset) and sort lexicographically. All
   calendar maths runs on integer y/m/d via `src/lib/time.ts`. `nowIST()` is the
   only function in the codebase that reads the host clock. A UTC Vercel box and
   an IST laptop agree by construction.

4. **Every write goes through `guardedAction`.** See below. This is not a
   convention — the type system enforces it.

### The write path

`src/lib/actions.ts` exports `guardedAction(opts, handler)`. The handler's
signature demands an `Actor`, and **only `requireSession()` produces one**, so
an action that skips the guard does not compile. Around every handler it does:
session check, Zod-free field validation (`validation.ts`), the mutation, an
audit `logEvent`, then `revalidatePath` over `MONEY_PATHS`.

Actions return `ActionResult<T>` (`src/lib/action-result.ts`) — never throw to
the client, never leak a SQLSTATE. `readable()` maps constraint violations to
sentences a person can act on.

Creates are idempotent: the id is derived from a client key minted once per
dialog opening, so a double-tap or a retry upserts instead of double-counting.

### Data flow

`getSnapshot()` (`src/lib/snapshot.ts`) loads transactions, income and
`app_config` into a plain object and caches it in module scope. Freshness costs
one query: a Postgres trigger bumps `app_state.version` on every write, and if
that number has not moved the cache is still exactly right. The version check
itself is throttled to 30s — it was costing ~2s per request against a remote
region. **After a write, `revalidatePath` runs, so nothing stale survives a
mutation.** `views.ts` wraps the derived views in React `cache()` for
per-request dedupe.

## Engine modules

| Module | What it owns |
|---|---|
| `time.ts` | Wall-clock instants, civil-date arithmetic, formatting |
| `types.ts` | `Transaction`, `Income`, `Card`, `Account`, `Snapshot` |
| `money.ts` | `parseUserAmount` (integer paise), `round2`, `MAX_AMOUNT` |
| `classify.ts` | Three timestamp formats, remarks tags, row classification |
| `cycles.ts` | Statement cycle geometry, due dates, status, boundary |
| `statement.ts` | The statement view; per-card detail; credit exclusion |
| `reconcile.ts` | Deducing the month's cut-off from the bank's own figure |
| `credit.ts` | Credit Given ledger, FIFO repayment allocation |
| `debts.ts` | Credit Taken (manual, from `app_config`) |
| `emi.ts` | Instalment plans regrouped from `n/m` remarks |
| `analytics.ts` | Spend definitions, breakdowns, series |
| `forecast.ts` | Run-rate projection, Recommended Bank Reserve |
| `balances.ts` | Account balances, net worth |
| `entry.ts` | Normalising a new entry from the Shortcut or the app |
| `validation.ts` | Field-level rules shared by every write |
| `statement-report.ts` | One card statement explained (`/cards/<card>/report`): own spend vs lent, categories, days, and whether each lending came back |

### Cirqle, Unknown, and entries from statements

- **`Cirqle`** is a payment SOURCE (in `BANK_METHODS`), not one of the
  owner's accounts: his freelance business's HDFC and Kotak accounts
  sometimes pay his card bills directly (via CRED). It is deliberately absent
  from `accounts`, so it never enters his balances or net worth, while a card
  bill it paid still clears that card.
- **`Unknown`** (a spend category): money a statement proves left, for a
  reason no longer remembered — counted as spending, shown by name, and not
  asked about again by "needs a detail".
- Entries added after checking a statement carry source **`statement`**
  (`STATEMENT_SOURCE`) and join photo and SMS entries in "needs a detail"
  (`AUTO_SOURCES`) when their category is blank.

### Definitions that are easy to get wrong

- **Spend means money consumed.** It excludes card bill payments (the charge
  was already counted), money lent to others, and transfers into savings or
  investments. Without this, a month with three bill payments looks like a
  spending disaster.
- **`totalDebtLive` can be negative.** An overpaid card is real; clamping it
  would misstate the reserve.
- **`remainingDueBill + unbilled === totalDebtLive`** is an accounting identity
  asserted across every card in the fixture. If it breaks, the dashboard is
  showing three numbers that cannot all be true.
- **Excluding credit given** means the part of the *currently unpaid* balance
  that was lent out and has not come back. Payments settle charges oldest-first;
  the unpaid tail is the balance. Summing every credit-given charge ever made is
  wrong once a bill has been paid.
- **The opening balance replaces history.** Rows older than a card's
  `openingDate` are skipped, not added.
- **Round once, at the data boundary.** `snapshot.ts` and `csv.ts` round on
  ingest; nothing downstream rounds again. Rounding twice made ten live
  groupings disagree with their own totals by a paisa.
- **Statement cycles chain.** If last month's statement *excluded* its own bill
  date, that day was never billed, so this cycle starts **on** it, not after it.
  No day may fall between two statements; a tiling invariant test asserts this.

### Family costs shared between brothers

`/family` (`lib/family`, pure; `app/family`). People in the split, each with
the day they joined, and cost groups of two kinds: **shared** (each payment
split equally among whoever was in the split that day) and **pledge** (a
fixed amount a month each from a start date — the car, ₹5,000). The
owner's payments are ledger entries found by a group's tags or whole words
(`matchesGroup`; a wrong match is left out via `exclude`); a brother's are
typed in on the page. Everything is in `family` in `app_config` — nothing on
the page changes the ledger. A group can be kept out of the summary
(`inTotal`, e.g. Uppa's hospital). Until saved, the page shows `FAMILY_START`
as a suggestion.

### Splitting with friends

`/splits` (`lib/splits`, pure; `app/splits`). A split is one occasion — a
trip, a meal out — with the owner (`ME`) and friends. Each expense is shared
equally among the people it was for (`among`, everyone by default); the
owner's are ledger entries found by the split's tag or words (reusing
`matchesGroup`, with `exclude`), friends' are typed in. `settleUp` gives the
fewest payments that settle everyone. **Settle** records one as received,
or **written off** (`kind: 'writeoff'` — never coming back, shown as the
owner's loss). The owner's Credit Given entries — how he logs paying for the
group first — can be picked in one by one (`include`). All in `splits` in
`app_config`; the page itself never changes the ledger.

**From a Shortcut: `/api/share`** (INGEST_TOKEN, PIN-exempt). GET lists the
names for the Shortcut's menus; POST adds a family payment or a split expense
by name (`lib/share-intake`). A brother's or friend's payment goes on the page
only; the OWNER's is money that left his account, so it becomes an entry — a
Family entry tagged with the group's name (a group always takes entries
tagged with its own name), or a Credit Given entry picked into the split.

### Marking a card bill as paid

**Mark as paid** on Today's "Needs attention" and beside each bill on Cards
(`components/mark-bill-paid`) asks only which account paid, the one this
card was last paid from already chosen (`lib/bill-pay`'s `billPayers`), with
the amount set to what is due (editable for a part payment) and the time now.
It saves an ordinary entry through `createTransactionAction` — method = the
account, category = the card, remarks "<Card> bill" — which `classify` reads
as `card_payment`, and the statement view applies it to the bill first.

### Checking statements against the app

`/reconcile` checks one statement line by line; it now takes the statement
PDF itself ("Choose the statement PDF" — read through `/api/import/pdf`,
password-locked ones too, nothing stored). **`/reconcile/all`** checks many at
once: a card's statement PDFs go to `/api/reconcile/check` (read-only), which
runs `lib/statement-check` per statement — the same parser, matcher,
wrong-account finder and bill arithmetic as the checker — and adds what used
to be worked out by hand: **which app bill** a statement is (the cycle whose
period ends nearest the printed one, ±4 days — Scapia prints "16 Sep – 15 Oct"
for a bill the app cuts on the 14th), **charges the bank cancelled** (a
surcharge and its waiver, an order and its refund, netted only when the app
recorded neither), and **the bank's own rounding** (its lines not adding up to
its printed totals). Each verdict comes with its fix: Add a missing charge
(the ordinary entry form), Move one filed under another account
(`reassignMethodAction`), edit an app-only entry, Save the bank's figures
(`recordSummaryAction`, so the card's statement history shows them), or open
the statement in the full checker (`RECONCILE_HANDOFF_KEY`).

### Marking a lending as paid back

The statement report lists every lending on a bill with its status from the
credit ledger's FIFO allocation (`lib/statement-report`), and **Mark as paid**
records the return the way the app already records one: INCOME, source
"Credit Return", in the account the owner names ("None" if it never reached
one), plus `assignRepayment` naming the person — `recordReturnAction`. The
ledger then settles that person's OLDEST lendings with it, not necessarily the
row whose button was pressed, so the form shows `planReturn`'s preview of
exactly what an amount settles before saving. Money that arrived but was never
linked to anyone (`ledger.unattached`) is offered as "It was this" so it is
linked instead of recorded twice.

## Integrations that are live — do not break these

- **`POST /api/entry`** — the iPhone "Daily Spent" Shortcut posts here.
  Form-encoded or JSON: `amount`, `method`, `category`, `remarks`, optional
  `type=income`. Auth via `INGEST_TOKEN` in the **`x-token` header** (query
  strings land in Vercel request logs). Ids are content-derived, so a retry
  upserts instead of double-counting.
- **`src/proxy.ts`** — the PIN lock (`APP_ACCESS_KEY`; unset = no lock).
  Next 16 renamed the `middleware` file convention to `proxy`. **Two rules,
  both from real deploy failures, asserted by `tests/proxy.test.ts`:**
  1. It must **import nothing**. `next/server` broke both runtimes.
  2. It must **not declare `runtime`**. On Next 15 `nodejs` was experimental
     and the deploy failed; on Next 16 Proxy defaults to Node and setting the
     option *throws*. Same rule, new reason.
  The session cookie holds a SHA-256 derivation, never the PIN itself.
- **Face ID / fingerprint (passkeys) and the idle lock.** Settings → "Face
  ID & fingerprint" adds a passkey for the device (`/api/passkey/register`,
  behind the PIN and `requireSession`); the lock screen then offers "Unlock
  with Face ID" (`/api/lock/passkey`, public under `/api/lock` because it
  proves itself: the phone signs a one-off challenge, checked by
  `@simplewebauthn/server` against the public key in `passkeys` in
  `app_config`). A device with a passkey carries `app_relock` and needs
  `app_awake` as well as the session — a signed expiry `APP_RELOCK_MINUTES`
  (default 5) ahead, renewed by every request in `src/proxy.ts` and by
  `components/lock/app-lock`'s heartbeat (`/api/awake`), which also covers the
  page the moment the phone returns after too long (`lib/unlock`). A device
  without a passkey behaves exactly as before. The PIN always works; the last
  passkey removed turns the idle lock off. The expiry is the one place
  besides `nowIST()` that reads the host clock (epoch seconds, not a date).
- **Bulk import.** `/import` — paste many entries at once, preview and edit
  them in a table, then save through `importEntriesAction`. The prompt handed
  to an assistant lives in `lib/import-prompt` and carries the app's own
  method and category lists; `lib/import-parse` reads what comes back. A
  photo can be read straight into the same rows if `IMPORT_AI` is set — see
  Voice entry and the AI layer below. (v2's `/api/import` does not exist in
  v3.) A row is `direction: 'out'` (a spend) or `'in'` (money received,
  saved as INCOME with an account, a source and an optional "repaid by"
  debtor — `assignRepayment`, so the credit ledger pays down that person's
  oldest lendings; a partial return just leaves the rest owed). A "+" amount
  is money received; money received onto a card becomes that card's refund
  (Perks → card). A Google Pay statement is read directly
  (`lib/gpay-statement`), from its PDF via `/api/import/pdf` (unpdf, nothing
  stored) or its copied text; the UPI id is the idempotency key. A Federal
  Bank account statement is read too (`lib/bank-statement`, password-locked
  PDFs supported, the password never stored): direction comes from the
  running BALANCE, since the text loses the withdrawal/deposit column, and
  money between the owner's own accounts (Fi auto-save, FDs, Jupiter, ATM)
  arrives unticked with the reason. Every selectable list uses
  `components/ui/selection` (Shift-click ranges, Ctrl/⌘, Select all, Range
  mode on a phone); a selection never holds rows its filter no longer shows.
- **Reminders.** `/reminders`, `/api/cron/reminders` (Vercel Cron, 08:00 IST)
  and `/api/calendar` (an .ics feed). See `docs/REMINDERS.md` — and note that
  `docs/DEPLOY.md` section 4 describes v2's ntfy alerts, which v3 does not have.
- **The Google Sheet.** `scripts/sheet-diff.mjs` and `scripts/sync-sheet.mjs`
  (dry-run by default; `--apply` to write). Matching is a **day-level multiset**
  on the natural key, not a set — the same amount, method and category twice in
  one day is a real thing that happens, and set matching would drop the second.
  The sync inserts and updates; it never deletes.

- **Assistants over MCP: `POST /api/mcp`** (`lib/mcp`; setup in
  `docs/ASSISTANTS.md`). Claude, ChatGPT or Gemini can use `/ask`'s eight
  read tools and `add_to_inbox`, which leaves a draft in `voice_drafts`
  (`via: 'assistant'`). **No tool may save, edit or delete an entry** — an
  assistant also reads mail and web pages, and those can tell it to do things.
  `protocol.ts` is pure and answers both the `initialize` generation and
  2026-07-28. Sign-in is OAuth written by hand (`oauth.ts`, pure): `/connect`
  asks for the PIN every time, codes go only to known assistants
  (`redirectOwner`, plus `MCP_REDIRECT_HOSTS`), registration stores nothing,
  and tokens are random with only hashes kept in `ai_connections` in
  `app_config`. That key is saved by revision (`store.ts`), never through
  `writeConfigKey`: devices renew at the same moment. With no PIN set it
  refuses everyone.

## Voice entry and the AI layer

Two separate paths, with different requirements:

- **Voice entry needs no key.** `src/lib/ai/local-parser.ts` is deterministic
  and offline: it handles Indian spoken amounts ("four eighty" is 480, not 84),
  method aliases, category keywords, and bill payments. It cannot hallucinate a
  payment method because it can only return one from the app's own list.
  `providers.ts` is an optional fallback for phrasing it cannot read, chosen by
  `ENTRY_AI`; one OpenAI-compatible adapter covers Groq, OpenRouter, Together,
  Mistral and a local Ollama. **A model may only fill fields the local parser
  left null — it never overwrites a deterministic reading**, and a failure or
  timeout leaves the local parse standing.
- **`/ask` needs `ANTHROPIC_API_KEY`.** There is no offline fallback; absent, it
  shows a setup message.
- **Voice notes from the iPhone, English or Malayalam: `POST /api/voice`**
  (INGEST_TOKEN, PIN-exempt exactly like `/api/capture`). A recording goes to
  Whisper's `/audio/translations` (`lib/ai/transcribe`, same provider as
  `IMPORT_AI` by default, with a hint listing the card names) and comes back
  as English; dictated text is used as-is. Either goes through
  `parseSpokenEntry` and waits in the Inbox as a draft (`voice_drafts` in
  `app_config`, `lib/voice-drafts`), shown with what was heard, opened into
  the ordinary form. The recording is never stored. Whisper misreads numbers
  ("fifty for" → 54), which is why this is a draft and not an entry. The
  local parser treats a card after "using/with/via/from/on/by" as the payer,
  not a bill being paid — translated Malayalam reads "paid 250 using Scapia".
- **Reading a photo into `/import` rows needs `IMPORT_AI`.** `src/lib/ai/
  vision.ts` is a separate config from `ENTRY_AI` — a vision-capable model is
  a different, shorter list from a fast free text model. Off by default; the
  "Copy the prompt" panel on `/import` works without it, pasted by hand into
  any assistant. Three ways in: a fresh upload on `/import`
  (`/api/import/vision`), a capture read on demand (`/api/inbox/convert`),
  and — the usual one — **automatically on arrival**: `/api/capture`
  schedules the read with `after()` so the Shortcut's response is not held up,
  and the inbox opens with "3 rows read" already on the tile.
  `src/lib/capture-drafts.ts` stores each reading in `app_config` under
  `capture_drafts` (no migration, and a photo's bytes are immutable so its
  reading is too), pruned when the capture is used or discarded.
  Opened in the inbox, a reading is text handed to `/import` via
  `sessionStorage` (`lib/import-handoff`), with the same read-and-confirm as
  a paste; only a clean import (nothing refused) retires the source photos,
  via `retireCapturesAction`. A one-row reading also fills the inbox's
  single-entry form (`lib/capture-entry`), with the photo shown in its Photo
  field and linked on save. A read date is trusted only within 45 days before
  the photo; an invented year is replaced with the photo's own, because
  payment screens print "September 22" with none.
  **A reading's rows become entries WITHOUT BEING ASKED** — the second
  deliberate exception below, asked for by the owner because drafts waiting
  for a tap were piling up unadded. `lib/draft-entries` (pure) gives every
  row a verdict; `lib/draft-auto` does the writing, right after a photo is
  read (`/api/capture`, `/api/inbox/convert`) and from Entries for anything
  still waiting (`autoAddDraftsAction`, a few rows per call).
  `PHOTO_AUTO_ADD=off` turns it off. A row is added with whatever was read —
  a blank category or payment is allowed (`gapErrors`), saved with source
  `photo`, and listed on Today and Entries as needing that detail until it
  is filled (`components/photo-entries`, `fillEntryAction`, which fills only
  a blank field), each shown with its photo and where it was spent
  (`photoLinks`: the log's `capture`, the used capture, the reading's
  `added`). A row is HELD, never added, when: an entry on file has the same
  amount at the same moment (10 min) with no other card named, or the
  same day and a shared word where one side has no real time — a certain
  duplicate; ANY other entry of that amount that day — a possible one, and, for a row whose date is weak (no time read, or the photo's other rows on another day), an entry of that amount on the same card with a shared word within 45 days — a misread date (`findTwin`'s `photoDays`); the
  date was not trusted (including the prompt's own example moment, which
  models copy out — `PROMPT_EXAMPLE_WHEN`); or neither payment nor category
  was read. Drafts are judged oldest first and each one added counts for the
  next, so two photos of one payment make one entry. Held rows are what
  Entries still lists as drafts (`transactions/draft-entries.tsx`), each with
  its reason: **Same entry** puts the row away and links the photo to the
  entry it matched (`sameEntryAction`, the twin re-derived on the server),
  **Add anyway** saves it, **Finish** opens the ordinary form. Every entry
  added this way is kept in `photo_auto` (`app_config`, with its photo) and
  shown until "OK", which marks it seen rather than dropping it.
  **Categories by name.** A payment to a person or a UPI id cannot say what
  it was for, so it arrives with no category. Two helps, both filling a BLANK
  only: `lib/payee-hint` offers what earlier entries to the same name were
  filed under ("Family · as before", one tap — never filled by itself), and
  `lib/category-rules` holds the owner's own rules (`category_rules` in
  `app_config`: whole words in the name → a category; more words wins),
  edited on Settings or by ticking "Always" on the list. A rule is applied
  to rows as they are read (`draftEntries`'s `rules`), to "Add anyway", and,
  when saved, to photo entries still waiting (`fillFromRules`). An entry
  categorised by a rule says so ("by your rule …", `rule` in `photo_auto`).
  A capture may carry where it was taken (`lat`/`lon`
  or `location`, optional `place`; `x-lat`/`x-lon`/`x-place` headers beside a
  raw photo — `lib/place`), kept as `capture_places` in `app_config`
  and shown on each draft with a Google Maps link; it survives the photo becoming an
  entry (which takes the place — `placeFromPhoto`) and goes when the photo is
  discarded. Whoever adds a row — the app or a tap — the server finds it
  again in the stored reading (`draft-actions`), never trusting the browser's
  values, and the entry's id comes from the photo and the row (`draftKey`),
  so a second pass finds the same entry. Each row added is cut out of the
  reading at once (`consumeDraftRows`), so the inbox cannot offer it again, and
  the photo is linked to the first entry when no row is left. "Hide" only
  takes it off Entries (`hidden` on the draft); the photo stays in the inbox.
  **Several free providers per task** (`lib/ai/chain`): each of photos,
  voice and entry text has its existing setting as the first provider and
  `<TASK>_FALLBACKS` (`provider:model, …`) behind it, tried in order when
  one is at its limit or fails; a `GEMINI_API_KEY` alone adds Gemini behind
  every task that is ALREADY on — a key never switches one on. Voice's Gemini
  backup is sent the audio itself and asked for its English.
  The provider's allowance (`x-ratelimit-*` headers, a 429's own wording) is
  read off every reply by `lib/ai/usage` and kept in `app_config` as
  `ai_usage`, one reading per provider — a provider at its limit is skipped
  without spending a request, and a photo waits only when ALL are; the Inbox and `/import` show "N of 1,000 AI reads left", and
  while a limit is in force no request is spent and photos simply wait
  unread — never marked failed — to be read once it lifts.
  HEIC — what an iPhone camera and a resizing Shortcut both send — is
  converted to JPEG on arrival (`lib/image-convert`, `heic-convert`: libheif
  in embedded WebAssembly; sharp's libheif has no HEVC decoder). Photos stored
  before that are converted when served and when read. Image URLs go through
  `captureSrc()`, versioned, because the route caches as immutable.

Voice never writes: it produces a draft that a person confirms, because
speech recognition mishears numbers routinely and a guessed payment method
silently moves debt onto the wrong card. A photo's reading NEVER GUESSES a
field either — what it could not read stays blank — but it is acted on
without a person in two places, both asked for by the owner, both listed on
Today and Entries until acknowledged. Automatic is acceptable only because
it is never silent; keep it that way.

**Bank SMS alerts become entries too** (`/api/sms`, INGEST_TOKEN,
PIN-exempt; an iPhone Shortcut **Message** automation forwards every alert
containing "debited"). `lib/bank-sms` (pure) reads one — amount, printed
moment, bank and account digits (resolved through `bank_methods`, never
guessed), payee, UPI reference — and refuses anything that is not a payment
going out (OTP, credit, "will be debited", requests), storing nothing.
`lib/sms-inbox` keeps it in `sms_inbox` and WAITS `SMS_WAIT_MINUTES` (30):
the owner usually logs the same payment from Daily Spent a minute later, so
acting at once would double it. After the wait, a SURE twin (`findTwin`) →
matched, nothing added; a possible one → held on Today/Entries ("Add it" /
"Already recorded", `decideSmsAction`); none → added with source `sms`, the
owner's category rule if any, listed as needing a detail and in the
auto-added log. Swept by each new SMS, each `/api/entry` and each Today or
Entries render (`after()`); the entry id comes from the UPI reference.

**The first: a row read off an inbox photo becomes an entry** — described
above (`lib/draft-auto`), and never when it looks like an entry already on
file.

**The second: correcting an entry from its attached photo.** When a photo is attached to an entry (`/api/entry`,
`/api/capture/attach`, or `/api/photo-check` for older ones), `lib/photo-check`
reads it after the reply and may move the entry to another CARD
(`reassignMethod`) and/or another TIME (`retimeTransaction`).
`lib/photo-method` decides. Nothing changes unless: the entry is not
statement-reconciled; the photo shows exactly one payment; the amount matches
to the paisa; and the date passes the inbox's rules (year repaired, not after
the entry, ≤45 days before). The card moves only for a printed bank label
WITH an account number that `bank_methods` resolves to one card — never a
card name the model chose. The time moves when it differs by over 5 minutes.
**Before either, a duplicate check:** another live entry on the photo's date
with the same amount and the same card, category or a shared description
word means NOTHING changes and a question is asked instead
(`photo_questions`: delete this one and move its photo to the other / apply
the change / leave). Corrections (`photo_corrections`) are listed on Today
and Entries until acknowledged, each with one Undo for everything that moved.
Automatic is acceptable only because it is never silent; keep it that way.

Audio never leaves the device — transcription is the Web Speech API on the
phone, and only the transcript is sent.

**Money coming in is read too** (the same `/api/sms`; a second Message
automation for "credited"). `readBankSms` marks it `direction: 'in'`; anything
that also says debited is a payment OUT, and a refund, a card-bill receipt or
a transfer reaching its beneficiary is refused. After the same wait
`lib/money-in` (pure) decides: a sender named in `return_senders`
(`lib/return-senders`, `app_config`; Settings → "Who pays you back", or
"Always" on a held payment) → INCOME "Credit Return" plus `assignRepayment`,
listed on Today, Entries and Income until OK; already on the income list →
matched, **each recorded payment answering for one SMS only**; anything else →
held and asked about, never guessed. A sender with no person is never
recorded. `/import` uses the same list before `guessDebtor`.

## Merchant — who was paid

`merchant` on `transactions` (`db/migrations/004_merchant.sql`, `lib/merchant`),
apart from the remarks, which say what it was for. Never money. IN the
snapshot, but the app works without the column: `loadTransactions` catches
that one error, reads without it and sets `snap.merchants = false`, which
hides the field everywhere; it looks again after 5 minutes. A create whose
column is missing saves the entry without it; an edit that does not mention
the merchant leaves it alone (`undefined` ≠ `''`). Typed, or read from a bank
SMS, a Google Pay or bank statement, a labelled last column in a paste
("merchant: name" — never by position, since a description may hold a pipe),
or a Shortcut's `merchant` field; never guessed, and not part of an entry's
id. Filter `merchant=` compares by `payeeKey`; category rules and hints look
at the merchant first. Selected entries can be named at once
(`setMerchantAction`, which keeps the verified tick).

## Places — where each entry was spent

`place_lat`, `place_lon`, `place_name` on `transactions`
(`db/migrations/003_places.sql`). **Not in the snapshot**: `TX_COLUMNS` is
what every page loads, and these columns missing would take the app down, so
`lib/places` loads them apart (`loadPlaces(snap.version)`, cached on the
version) and returns `{}` before 003 is run. Written apart from the entry,
after it saves, like a photo (`setPlaceAction`, `setTransactionPlace`) — a
place that fails never costs the entry, and it never clears the verified tick.
Sources: `/api/entry` and `/api/capture` (`x-lat`/`x-lon`/`x-place` headers or
fields, read by `lib/place`'s `parsePlace`), the entry form (browser
geolocation, only for a plain new entry — never one made from a photo,
statement or voice note), and the photo an entry came from. A nameless place
is named from OpenStreetMap Nominatim in `after()` (`lib/geocode`; only the
two numbers are sent). Shown on each Entries row, in the form, and on `/map`
(Leaflet + OSM tiles, one pin per place — `lib/map-pins`, spend by the usual
definition). Under the map, **Where you spend** (`lib/place-analytics`): spend
by AREA (the locality at the end of a place's name), each area's main
categories, the biggest located purchases — and how much of the period's
spend has a location at all (all time counts from the first located entry),
with a pointer to adding location to the Shortcut when that share is low.

## Conventions

- TypeScript strict with `erasableSyntaxOnly`: **no enums, no parameter
  properties, no namespaces.**
- `src/types/database.ts` is **generated** from the live schema by
  `npm run gen:types`. Do not hand-edit it, and do not hand-roll row types
  beside it — four latent bugs were found the day the client became typed.
- Every money figure on screen uses the `.num` class (tabular numerals) and the
  `.sensitive` class so privacy mode can blur it. **`npm run build` fails if a
  money figure is missing `.sensitive`** — see `scripts/check-privacy.mjs`.
  Privacy mode is a CSS class driven by a `data-privacy` attribute, so it works
  inside SVG too.
- Card colours are **palette slots**, not hex — resolved to a themed CSS
  variable so they follow light/dark. The set is validated for colour-vision
  deficiency; do not hand-pick replacements without re-running the validator.
- Charts are hand-written SVG in `src/components/charts/charts.tsx`. No
  charting library.

## Commands

```bash
npm test          # vitest; 149 passing, 4 skipped (live tests are opt-in)
npm run typecheck
npm run lint
npm run build     # runs the privacy gate first, then next build
npm run gen:types # regenerate src/types/database.ts from the live schema
```

`RUN_LIVE_TESTS=1` enables `tests/integration/`, which talks to real Supabase.

`.claude/launch.json` has `next-dev` (respects the PIN) and `next-dev-open`
(runs with `APP_ACCESS_KEY=` so local verification is not gated).

## Environment

See `.env.example` for the full list with notes. The essentials:

- `SUPABASE_URL`, `SUPABASE_SERVICE_KEY` — required; without them the app
  renders empty states rather than crashing. The service key is **server-only**.
- `INGEST_TOKEN` — guards `/api/entry`.
- `APP_ACCESS_KEY` — the PIN. Unset locally = no lock.
- `ENTRY_AI` — optional model fallback for voice entry. Default `off`.
- `ANTHROPIC_API_KEY` — required for `/ask` only.

<!-- BEGIN:nextjs-agent-rules -->

# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
