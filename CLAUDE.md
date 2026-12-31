# Portfolio — iansebelius.com

SvelteKit app deployed to Cloudflare Workers. Uses Supabase (database),
Stripe (drawing sales), and Resend (email).

## Stack

- **Framework:** SvelteKit with `@sveltejs/adapter-cloudflare`
- **Runtime:** Cloudflare Workers (`nodejs_compat` flag enabled — Buffer,
  streams, and most Node built-ins work, but not all)
- **Database:** Supabase (service role key only — no client-side auth)
- **Payments:** Stripe
- **Email:** Resend

## Development

```bash
npm run dev        # Vite dev server on localhost:5173
npm run check      # svelte-check + tsc
npm run build      # standardize-images.js → vite build (don't call vite build directly)
```

## Deployment

Push to `main` — Cloudflare's Git integration builds and deploys automatically.
For manual deploys: `npx wrangler deploy`.

## Task workflow

Anything bigger than a small fix goes plan → tasks → orchestrator:

1. **Plan** in a planning session, with the owner.
2. **Split the plan into tasks** in `TASKS.md` (repo root, gitignored — never
   commit it): a part letter, an intro with the shared rules and a
   "Must not change" list, then tasks with `Model:`, `Files:`, `Blocked by:`,
   checkboxes and `Verify:`. The planning session stops there.
3. **A new session runs it**: `/orchestrate <part>` (skill in
   `.claude/skills/orchestrate/SKILL.md`, the full rules). That session is the
   orchestrator: it hands each task to a subagent on the task's model, reviews
   the diff itself, runs `npm run check`, commits one task per commit, and
   ticks the task off.

| `Model:` | Used for |
|---|---|
| Haiku 5.5 | mechanical edits: copy, doc lines, renames, a constant |
| Sonnet 5.5 | well-specified work in one or two files; scripts; admin UI |
| Opus 5.5 | multi-file changes; the payment, checkout, webhook or private-bucket path; viewer UI |
| Fable 5.2 | the orchestrator itself: planning, reviewing each task, end-to-end verification |

The orchestrator stops and reports, and never does: a task marked `Owner:`,
any `:prod` script, running a migration, merging a PR, anything destructive.
`scripts/`, `learn/` and docs-only tasks commit to `main`; anything touching
`src/` goes on the part's branch and ends in a PR (Cloudflare deploys `main`).
A part's intro can override that for one task: Part S kept `upload-masters` on
the branch, because the script had to ship with the code that reads R2.
A part is not finished until the PR's CI is green (`gh pr checks`): CI runs
`npm run check` **and `npm run build`** with no secrets and no Cloudflare login,
so it catches what a local run can't (PR #21 passed locally and failed there;
PR #22 was the fix). Config changes (`svelte.config.js`, `wrangler.jsonc`,
`vite.config.ts`) are the usual cause.
The GitHub ruleset `protect main` enforces this: a PR can't merge until the
`check` job is green. Repository admins bypass it so docs and `scripts/` can
still be pushed straight to `main` (the push prints `Bypassed rule violations`,
which is expected). Agents must never use that bypass to merge a PR
(`gh pr merge --admin`), force-push `main` or delete it.
Finished parts move to the gitignored `TASKS-archive.md`.

## Environment variables

**Dev vs prod database:** `.env.local` always targets the **dev** Supabase
project; prod credentials live only in gitignored `.env.prod`, loaded solely
by the explicit `:prod` npm wrappers. Full mechanics (env-file layering,
what CI and the Worker use, key rotation): README → "Dev and prod
databases". Rules for agents: never run a `:prod` script unless the user
explicitly asks for prod; always check the `Supabase target: <ref> [<label>]`
line every data-pipeline script prints at startup (seed/set-price also print
`Stripe target: [TEST|LIVE]`); the `:prod` overlay swaps in the **live**
Stripe key along with the prod Supabase pair — a `:prod` run is fully prod.

**Runtime (Cloudflare Workers / `.env.local` locally):**

| Variable | Used by |
|---|---|
| `SUPABASE_URL` | app + scripts |
| `SUPABASE_SERVICE_ROLE_KEY` | app + scripts |
| `STRIPE_SECRET_KEY` | checkout, webhook |
| `STRIPE_WEBHOOK_SECRET` | webhook signature verification |
| `RESEND_API_KEY` | email |
| `CF_ACCESS_TEAM_DOMAIN` | owner-JWT verification (`https://<team>.cloudflareaccess.com`) |
| `CF_ACCESS_AUD` | owner-JWT verification (the Access application's Audience/AUD tag) |
| `ADMIN_DEV_BYPASS` | set to `1` locally to unlock `/admin` without Cloudflare Access |
| `DOWNLOAD_SIGNING_SECRET` | HMAC key for `/api/master/<token>` download links (random, >= 32 bytes). A Workers secret in production and in `.env.local` / `.env.prod`; read from `$env/dynamic/private` inside the call path (never at module top level, never `platform.env`) |

The **paid digital file itself needs no new variables**: it uses the same
Stripe, Supabase and Resend keys, and Managed Payments is Dashboard state, not
config. The one addition is `DOWNLOAD_SIGNING_SECRET`, from serving the masters
out of R2 (below). R2 needs no S3 keys: the Worker reads the `MASTERS` binding,
and `upload-masters` uses the owner's `npx wrangler login`.

**Scripts only (not in Workers runtime):**

| Variable | Used by |
|---|---|
| `SPOTIFY_CLIENT_ID` / `SPOTIFY_CLIENT_SECRET` | `enrich-spotify.js` |
| `TIDAL_CLIENT_ID` / `TIDAL_CLIENT_SECRET` | `enrich-music.js` |

## Owner-gated surfaces — `/admin`

`locals.isAdmin` is set in `hooks.server.ts` from the Cloudflare Access
assertion (`Cf-Access-Jwt-Assertion` header / `CF_Authorization` cookie).
Locally, set `ADMIN_DEV_BYPASS=1` in `.env.local` to turn it on.

Everything owner-only lives under **`/admin/*`**, protected in production by a
single Cloudflare Access application (self-hosted, path `admin`). Visiting
`/admin` triggers the Access login, after which Cloudflare sets the
domain-wide `CF_Authorization` cookie — so `locals.isAdmin` then reads true
across the whole site, including public pages. Add new owner features under
`/admin`.

- **`/admin`** — owner hub/dashboard. `admin/+layout.server.ts` is a
  fail-closed 404 backstop for all `/admin` **pages** (layout loads don't run
  for `+server.ts` endpoints — those must re-check `locals.isAdmin` themselves).
- **`/admin/new-music/status`** (POST) — writes a release's status. Re-checks
  `locals.isAdmin` → 403. It lives under `/admin` on purpose: the origin only
  checks for the *presence* of the CF cookie (no JWT verification yet), so the
  write path must stay behind Access at the edge.

The public read surface is separate:

- **`/new-music`** — public, read-only. Anyone can browse the curated release
  list and mark items "heard" (persisted in `localStorage`, per-browser). The
  owner additionally sees editing controls and the full list including
  `dismissed`/`unavailable` items, gated on `data.isAdmin` in the page.
- **Paging:** the page server-renders the newest 200 rows; "Load more" and
  every filter go through `POST /api/new-music`. Both use `queryReleases` in
  `src/lib/server/releases.ts`, the one place the public visibility rule
  (no `dismissed`/`unavailable` unless `locals.isAdmin`) lives. It uses keyset
  paging on `created_at DESC, id DESC`, because a scrape batch shares one
  `created_at`. Filters run on the server so they reach unloaded rows. A
  visitor's status filter sends its localStorage ids, except "unheard", which
  stays client-side over the loaded pages. The source dropdown comes from
  `RELEASE_SOURCES` in `src/lib/newMusic.ts`: add a new scraper source there.

## Contact page — `/contact`

Deliberately minimal: email, Instagram handle, and location, as constants at
the top of `src/routes/contact/+page.svelte`. Editing them is a code change.
It's public (footer link + sitemap entry) — there's no draft gate and no
`/about` page.

## Stripe integration

- `src/routes/api/checkout/+server.ts` — reserves 1–20 drawings atomically
  in Supabase (all-or-nothing; rolls back on any failure — a taken slug, a
  missing price, or Stripe session creation itself failing) and creates ONE
  Checkout session covering all of them
- `src/routes/api/checkout/cancel/+server.ts` — best-effort release for a
  buyer who backs out of Checkout. Expires the Stripe session if still open,
  then releases via the shared `releaseSessionReservations` helper (below)
- `src/routes/api/checkout/session-status/+server.ts` — public
  `{ paid, slugs }` lookup for a session id, used to verify payment before
  showing a purchase-confirmed banner
- `src/routes/api/drawings/status/+server.ts` — public sold/reserved/price
  lookup for a slug list, used by the cart page to re-check availability
- `src/routes/api/digital/free/+server.ts` — claim a **free** digital file by
  email (see "Free file" under Digital files). Writes an `orders` row, no Stripe
- `src/routes/api/checkout/digital/+server.ts` — the paid digital file.
  Body `{ slugs, notebookSlug? }` (1–20, deduped; `notebookSlug` is only used
  if it matches a notebook of the requested drawings, else the cancel URL falls
  back to `/drawing/feed`). **No Supabase writes** — nothing is reserved. Any
  slug that isn't Listed → 409 `{ error, unavailable }`; a Stripe failure → 500.
  Creates a **Managed Payments** session (`managed_payments: { enabled: true }`,
  per session — the Dashboard's "Enable by default" stays off so the physical
  checkout is never MP). MP forbids `shipping_address_collection`,
  `automatic_tax`, `expires_at`, `payment_method_types`, `invoice_creation` and
  `payment_intent_data`; the endpoint's comment lists them — don't add one.
  Success URL is `/drawing/digital?session_id=…`
- `src/routes/api/webhook/+server.ts` — handles `checkout.session.completed`
  (only when `payment_status === 'paid'`), `async_payment_succeeded`,
  `async_payment_failed`, and `expired`. Paid events branch on
  `isDigitalSession(session)`: digital → `fulfillDigitalOrder`
  (`src/lib/server/digitalOrders.ts`), else `fulfillOrder`. `expired` /
  `async_payment_failed` have no digital branch — release is a no-op for a
  digital session by the metadata contract. `fulfillDigitalOrder` is the
  opposite of the physical path on failure, and has two guards. **Recording**:
  the `orders` unique constraint (`upsert … ignoreDuplicates` on
  `stripe_session_id, drawing_slug`); a failed read or insert → 500, so Stripe
  retries. **Mailing**: an atomic claim on `orders.delivered_at` (`UPDATE …
  WHERE delivered_at IS NULL`); no rows claimed = already delivered, so no
  email. The customer email goes first: if it fails, the claim is released
  (`delivered_at` back to null) and the webhook **500s on purpose** so Stripe
  retries. The artist email goes second and is only logged on failure. So a
  retry after a lost insert response still mails the buyer. What remains: if
  the claim commits but the send never runs (lost claim response, Worker
  killed in between, failed release), the row reads as delivered with no
  email. On a DB without the column
  (`scripts/migrations/2026-12-22-orders-delivered-at.sql`) the claim fails
  with PGRST204/42703 and it falls back to mailing the rows just inserted,
  both emails log-only
- `src/lib/server/reservations.ts` — `STALE_RESERVATION_MS` (35 min, the
  single source of truth for "how old is a dead reservation") and
  `releaseSessionReservations(session)`, shared by the webhook and the
  cancel endpoint. Release is scoped to reservations that both (a) aren't
  sold and (b) were taken out at or before the given session's creation
  time — so a stale/replayed session id can never release a *different*,
  newer buyer's live hold, and a paid session's reservation is never
  released by the cancel endpoint
- **Shipping:** everything lives in `src/lib/shipping.ts`, shared by client
  and server. Online checkout ships to `SHIPPING_COUNTRIES` — Canada, the US,
  Japan, the EU 27 + UK/EFTA, and ten Latin American countries (owner decision
  2026-10-02; Canada-only before that). **Canada is free; everywhere else is a
  flat fee per order**: $10 standard (untracked) or $35 registered (tracking
  number), set from Canada Post letter-post rates checked 2026-10-02 ($8.60
  oversize ≤100 g international, $4.29 US, +$26.25 registered). The buyer
  picks the **country before Stripe** (`ShipToPicker.svelte`: inline on
  `/cart`, in a dialog on the viewer's Buy button; state in
  `stores/shipTo.ts`, localStorage `shipto:v1`), because hosted Checkout can't
  reprice shipping after an address is typed. `/api/checkout` requires
  `country` (400 `reason: 'country'` before anything is reserved), locks the
  session to it (`allowed_countries: [country]`) and attaches
  `shippingOptionsFor(country)` as `shipping_options`; the buyer chooses
  standard vs registered at Stripe. "Somewhere else" swaps the pay button for
  `internationalMailto(slugs)` (prefilled with the drawings). `/api/geo`
  (Cloudflare's country, `no-store`, never in cached page data) only
  pre-selects the picker — a hint, never a block. The webhook recovers the
  chosen option from `session.shipping_cost.amount_total`
  (`shippingOptionForAmount`) for the owner's email ("Shipping" row) and the
  buyer's tracked/untracked sentence, and stores it on every `orders` row of
  the session as `shipping_method` (the option id) + `shipping_cents` (the fee
  for the whole order — never sum it across rows). Those two columns come from
  `scripts/migrations/2026-10-02-orders-shipping-method.sql`; until a DB has
  them the webhook's insert retries without them (PGRST204), so the migration
  can run before or after a deploy. Admin sales shows the method on each order
  card (registered in the signal colour) and in the CSV. Copy that must change
  with the list or prices: `SHIPS_ABROAD_TO` (same file; `DrawingFacts.svelte`
  on the notebook and All Drawings pages — the viewer's offer rows carry no
  notes), `/terms` §3 (names the countries by hand; fees described, not
  quoted), and the unused full variant of `PurchaseButton`
- **Metadata contract — two disjoint key sets.** Physical sessions:
  `metadata.slugs` is the JSON-encoded array of every slug in the session
  (what a cart checkout actually needs); `metadata.slug` is kept as the first
  slug for backward compat with older sessions.
  `src/lib/server/checkoutSlugs.ts`'s `getSlugsFromSession(session)` is the
  one place that reads this — falls back to the legacy single-slug field if
  `slugs` is missing or unparseable. `client_reference_id` is also just the
  first slug, not the full cart. Digital sessions: `metadata.kind = 'digital'`
  plus `metadata.digital_slugs` (JSON array), read only through
  `isDigitalSession` / `getDigitalSlugsFromSession`; `client_reference_id` is
  `digital:<first slug>`. **A digital session must never carry `slug`/`slugs`**:
  those mean "physical drawings this session reserved", and
  `releaseSessionReservations` releases by slug, so a digital session carrying
  them could release another buyer's live hold. Keep `getSlugsFromSession`
  blind to `digital_slugs`. Must not change for the digital feature (check
  `git diff --stat main..HEAD -- <path>` is empty): `reservations.ts`,
  `api/checkout/+server.ts`, `api/checkout/cancel/+server.ts`,
  `api/drawings/status/+server.ts`, and `getSlugsFromSession`
- **Success/cancel URLs** differ by flow: a single drawing bought with
  notebook context (the notebook page's Buy button) keeps
  `/drawing/[notebook]?success=…` / `?canceled=…`; everything else (a
  multi-item cart, or a single item with no notebook context) routes
  through `/drawing?success=…` / `/cart?canceled=…`. Digital sessions are a
  third shape: success `/drawing/digital?session_id=…`, cancel
  `/drawing/[notebookSlug]` (or `/drawing/feed`)
- **Orders table** (`scripts/schema.sql`, service-role only): one row per
  sold drawing, written at webhook fulfillment alongside the sold-update and
  the confirmation emails. Durable in a way the emails aren't — a Resend
  failure doesn't lose the buyer's details. `amount_total` is per-drawing
  (that row's price), not the session total. `kind` is `'original'` (default)
  or `'digital'` (CHECK-constrained); a digital row has null
  `shipping_address` / `shipped_at` and `amount_total` = `digital_price_cents`,
  **pre-tax** — the session's own `amount_total` includes tax Stripe withholds,
  so never read it for revenue. A free claim is a digital row with
  `amount_total = 0`, `stripe_session_id = 'free_<uuid>'` and `customer_email`. Admin sales shows a "Digital" chip, no address
  and no ship control for these, a `kind` CSV column, and its "drawings sold"
  tile counts originals only. Free claims are not sales: excluded from the
  order count and average, listed under "Free downloads". `delivered_at` =
  Resend accepted the buyer's email; meaningful for **paid digital rows only**
  (null on originals and new free claims, and nothing reads it there; the
  migration backfilled the digital rows that already existed). A paid digital
  order still null after 15 minutes gets an "Email not sent" chip in admin
  sales, and it is the CSV's last column. `/admin/sales/ship` answers 400 for
  any `kind = 'digital'` session

## Currency

All prices are **CAD** (owner decision — never mix currencies across
`stripe_price_id`s, or a mixed-currency cart 500s at Stripe session
creation). Four places encode this and must stay in sync:

- `src/lib/utils/formatPrice.ts` — the full (non-compact) format uses
  `Intl.NumberFormat('en-CA', { currency: 'CAD' })`. The compact badge
  variant is `'$' + toLocaleString('en-US', …)` — `en-US` there is only
  digit grouping (no currency), so it's fine to leave.
- `src/routes/api/webhook/+server.ts` — the confirmation email formats the
  amount with `en-CA` / `CAD`.
- `scripts/set-price.js` — creates Stripe prices with `currency: 'cad'`.
- `scripts/set-digital-price.js` — same for the digital file's prices, plus
  `tax_behavior: 'exclusive'`.

Digital files differ in one way: under Managed Payments, Stripe/Link is the
merchant of record and **presents the buyer's local currency** (MXN, EUR, USD…)
at Checkout, but the price is CAD and it **settles in CAD** — the webhook's
`currency` is always `cad`. Tax is added **on top** by buyer location (Dashboard
"Include tax in prices" = No, and every price is `exclusive`), so the net is a
flat CAD price; whether tax is collected at all is Stripe's call by country.
Canada and Mexico are both on MP's tax-coverage list, so a Canadian buyer sees
**GST/HST added at Checkout** (seen on the owner's live test purchase,
2026-12-21). That tax is charged, filed and remitted by Stripe/Link as the
seller of record; it is not the owner's GST, and it never reaches the payout or
`orders.amount_total`. The sandbox collected no MX IVA: Stripe's docs say MP
applies each jurisdiction's thresholds, so a covered country can show
`not_subject_to_tax` and MP still owns the compliance (check the first live MX
sale's payment breakdown; TASKS P14). Never add `automatic_tax` to a session;
MP forbids it.

## Drawing data model

Two concepts that are easy to conflate:

- **Notebook** — a physical sketchbook. Slugs like `negro_1`, `verde_3`.
  Defined statically in `src/lib/notebooks.ts` (not in Supabase). One OG
  image per notebook at `static/og/[slug].jpg`.
- **Drawing** — an individual piece within a notebook. Stored in Supabase
  `drawings` table with columns: `slug`, `notebook`, `storage_url`,
  `stripe_price_id`, `price_cents`, `sold`, `reserved`, `display_order`,
  `digital_object_path`, `digital_stripe_product_id`,
  `digital_stripe_price_id`, `digital_price_cents`. The three digital price
  columns are owned by `set-digital-price`, not `seed` (they're in the Insert
  omit-list beside `digital_object_path`).

Drawing images are served from Supabase storage (not `static/`), with four
size variants derived by suffix: original, `-sm.webp`, `-md.webp`, `-lg.webp`.

### Digital files

A drawing's high-resolution PNG is delivered two ways: **free** with the
physical original, and **paid** on its own. Two stores, and the distinction is
the whole security model:

- **`drawings`** (public, Supabase Storage) — the WebP variants the gallery
  serves. This is all Supabase holds now.
- **`drawings-masters`** (**private, Cloudflare R2**) — the finished PNG
  masters. The R2 object key is exactly `digital_object_path`
  (`260619/260619_01.png`). The path is read only server-side, used only as the
  R2 key, and must never be serialized to a client or turned into a public URL
  (no `r2.dev` URL either). `loadNotebook` does select it (for the Listed rule)
  on a publicly cached loader — safe only while `buildImages`/`buildProducts`
  never spread a row; grep the SSR HTML and `__data.json` after touching them.

**Serving masters** — `GET /api/master/<token>`
(`src/routes/api/master/[token]/+server.ts`; token code in
`src/lib/server/masters.ts`). `<token>` = base64url(JSON `{ s: slug, e: expiry
epoch seconds, d: 0|1 }`) + `.` + HMAC-SHA256 of that part, keyed by
`DOWNLOAD_SIGNING_SECRET` (Web Crypto, constant-time verify). The token carries
the **slug, never the path**: the route looks `digital_object_path` up by slug
at request time, so a cleared path revokes every outstanding link. It streams
the object from the `MASTERS` R2 binding (`image/png`, `private, no-store`,
`noindex`; `Content-Disposition: attachment` when `d = 1`). TTLs: **1 year** in
the physical-purchase email, **1 hour** on the download page. **Every failure is
the same 404** (bad/expired/tampered token, unknown slug, no master, missing
object, missing binding or secret) with details only in the server log.
Signing is **pure HMAC**: it can't tell that an object is missing, so a row
whose R2 object is absent gets a link that 404s. `upload-masters` guards this
by writing the object first and the DB path second.

**`MASTERS` binding.** The top level of `wrangler.jsonc` is **prod**
(`drawings-masters`), which is what `wrangler deploy` and the Git build ship.
`vite dev` uses `env.dev` (`svelte.config.js` passes `platformProxy:
{ environment: 'dev' }`): a **remote** binding to `drawings-masters-dev`, authed
by `wrangler login`, so dev can never reach the prod bucket. **`vite dev` only**:
`svelte.config.js` drops the option during `npm run build` (`isBuild`), because
prerendering also starts the platform proxy and a remote binding needs a
Cloudflare login that CI does not have. Nothing prerendered reads `MASTERS`.

**Old prod links are dead.** One-year Supabase signed URLs in emails sent before
the R2 cutover stopped working when the owner deleted the Supabase
`drawings-masters` buckets (prod and dev) on 2026-12-21. Nothing reads Supabase
for masters any more; a buyer with an old link needs a fresh one.

`npm run upload-masters -- --notebook <nb>` finishes and uploads them (flatten,
named sRGB, max lossless compression; the scanned density tag is preserved as-is)
to the R2 bucket for the env's `DB_LABEL` (dev -> `drawings-masters-dev`,
prod -> `drawings-masters`), then writes `digital_object_path`. Needs `npx
wrangler login`. It skips a file when the DB row's path already equals the key
(unless `--force`); `--verify` re-reads each object uploaded in that run from R2 and compares sizes
(a skipped file is not checked; add `--force` to re-upload and check it).
Not every drawing has one, and the null path is normal.

**Free copy** (buyer of the original): a one-year `/api/master/<token>` link in the physical
confirmation email (`signDownloads` / `buildDownloadSection` in
`src/lib/server/digitalDelivery.ts`, shared with the paid path;
`signDownloads(rows, ttl, { download?, origin? })`, origin defaulting to
`SITE_URL`). The webhook passes no origin, so a physical email built on dev
links the **live** site, where a dev-signed token 404s. Signing is
**non-fatal by design**: the product is the original; the file rides along. A
sale that is already recorded must never 500 because a bonus link couldn't be
signed (in practice: a missing secret). No path → the email simply renders no download section.

**Paid file** (anyone, worldwide, via Managed Payments): *Listed* ⇔
`digital_object_path IS NOT NULL AND digital_stripe_price_id IS NOT NULL AND
digital_price_cents > 0`. Derived, never stored — do not add a boolean.
`digitalListing(row)` in `src/lib/server/digital.ts` is the only place the rule
lives, and it never returns the path. Listing is independent of `sold` /
`reserved`: the file sells whether or not the original has. Gallery: the
"Digital file" row in `PurchaseButton` (button "Get · $X", or "Free"; an entry exists when the
original is priced **or** the file is listed; cart, shipping captions and the
Available/Sold filter key off the *original* being priced). The button never
touches the cart or `setPendingCheckout` — **the cart skips digital**.
`set-digital-price` creates the products (`tax_code: txcd_10505001`,
`metadata.kind = 'digital'`, `metadata.drawing_slug` — never `metadata.slug`,
which `seed` matches physical products on).

**Free file** (owner decision 2026-12-20: every file that exists today): *Free* ⇔
`digital_object_path IS NOT NULL AND digital_price_cents = 0`; null price = not
offered. Derived — `digitalIsFree(row)` in `src/lib/server/digital.ts` is the only
place the rule lives; a free file renders no paid row. `set-digital-price … 0` makes
a file free. The visitor types an email in the viewer's dialog and
`POST /api/digital/free` inserts an `orders` row (`kind = 'digital'`,
`amount_total = 0`, `stripe_session_id = 'free_<uuid>'`, `customer_email`, rest null)
and mails the download-page link (`buildFreeDigitalEmail`); the `free_` id is the
bearer credential and is never returned. A failed send deletes the row (502). Limits:
the same email + slug within 24 h → `{ ok: true }`, nothing sent; ≥ 40 free claims
site-wide in 24 h → 429 (Resend's free 100/day is shared with purchase mail). The
download page returns `free` and shows free copy; a `free_` id with no orders row
404s without calling Stripe. `DIGITAL_FILE_DESCRIPTION`
(`src/lib/digitalLicense.ts`) states no pixel size ("at least 600 DPI"): files span
scan generations (260619's masters are 1920 × 3120 at 600 DPI, free; the 1200 DPI notebooks are
~3200 × 5950 to 3840 × 6240, $10) — keep it true for the smallest.

**Download page** `/drawing/digital?session_id=…` (`src/routes/drawing/digital/`):
the session id is the bearer credential, so the page 404s unless it names a
**paid digital** session (`orders` row with `kind = 'digital'`, else a Stripe
retrieve fallback; a physical, unpaid or garbage id → 404; a Stripe outage → 500,
not a 404, since the buyer just paid). It mints **1-hour** `/api/master/<token>` links
(`download: true`, so the button saves; origin is the request's, so dev stays on
dev) on every load, returns titles, tombstones and
URLs only, sends `cache-control: no-store` and `noindex`, and stays valid after
the email: the delivery email links this page, not a file. A refunded sale keeps
its page (accepted for v1). The Cloudflare Web Analytics beacon reports this URL
including `session_id` — accepted (owner decision 2026-10-01).

Licence and seller text live in `src/lib/digitalLicense.ts`
(`DIGITAL_LICENSE`, `DIGITAL_FILE_DESCRIPTION`, `DIGITAL_SELLER_NOTE`),
imported by the confirmation emails, the download page and `/terms`, so what a
buyer is shown at purchase and what the legal page says cannot drift. (`/terms`
§4's merchant-of-record refund sentence is literal copy — keep it in step by
hand.)

Post-purchase flow, single-item (notebook page): Stripe redirects to
`/drawing/[notebook_slug]?success=...&drawing=...&session_id=...`.
`loadNotebook` optimistically marks the drawing sold by retrieving the
session from Stripe directly and checking `payment_status === 'paid'`. The
webhook does the authoritative DB write (sold flag, `orders` row, emails).
These run in parallel — both are needed; the optimistic path is UI-only and
never itself writes to the DB.

Post-purchase flow, cart checkout: Stripe redirects to
`/drawing?success=true&session_id=...`. That page calls
`/api/checkout/session-status` to verify `payment_status === 'paid'` before
showing the confirmation banner — unlike the notebook page, there's no
server-rendered optimistic state to fall back on — then removes exactly the
purchased slugs from the cart store (not the whole cart, which may hold
items added since checkout started).

Post-purchase flow, digital file: Stripe redirects to
`/drawing/digital?session_id=…`, a server-rendered page that verifies and signs
as above. It has no optimistic-sold step, calls no `session-status`, and never
touches the cart store. The webhook writes the `kind = 'digital'` order row and
sends the emails (customer: link to the page + licence, no amounts, "not a
receipt — Link sends that"; artist: per-row prices) in parallel.

Cart contents live client-side only, in `src/lib/stores/cart.ts`
(localStorage, key `cart:v1`, capped at `MAX_CART_ITEMS` = 20 to match
checkout's own limit). See `/cart` (`src/routes/cart/`) for the review page.

## Data-pipeline scripts (`scripts/`)

Node.js scripts, not part of the app build. Always run via the npm script
wrappers — they pass `--env-file=.env.local` automatically; script flags go
after `--` (`npm run seed -- --dry-run`). Per-script reference (flags, what
each writes, failure modes, pipeline ordering): README → "Data-pipeline
scripts".

```bash
npm run seed              # seed drawings to Supabase
npm run upload            # upload drawing assets
npm run upload-masters    # finish + upload PNG masters to the PRIVATE R2 bucket
npm run set-price         # create Stripe product/price + update Supabase
npm run set-digital-price # same for the paid digital file (digital_* columns)
npm run check-notebook    # READ-ONLY: disk vs drawings rows vs Storage (and the page, with --site)
npm run scrape            # scrape new music from sources
npm run enrich            # Tidal enrichment
npm run enrich:spotify    # Spotify enrichment
npm run enrich:apple      # Apple Music enrichment (no credentials needed)
npm run enrich:all        # Tidal + Spotify + Apple in sequence
```

New memo-pad scans go through the **`/add-scans <folder>`** skill
(`.claude/skills/add-scans/SKILL.md`): crop → dev → the owner's yes → prod →
commit. It makes a new notebook or adds drawings to one, and it is the only
place the whole order and its gates are written down. Running the skill is not
a request for prod: the `:prod` steps wait for the owner's yes in that session.
Scans are named `<notebook>_<a>-<b>.png` for the drawing numbers they hold;
`crop-scans.js` numbers the sheets from that. `scripts/make-og.js <slug>` makes
`static/og/<notebook>.jpg`.

Safety rules:

- All of the above hit the **dev** DB. The `:prod` variants (`seed:prod`,
  `upload:prod`, `upload-masters:prod`, `set-price:prod`,
  `set-digital-price:prod`, `check-notebook:prod`, `scrape:prod`, `enrich:all:prod`) are the only local path to production — never run one
  unprompted.
- `delete-drawing.js` is destructive and deliberately has no wrapper, no
  dry-run, and no `:prod` variant; a prod deletion is a manual, careful,
  hand-assembled command.
- `seed` preserves DB-side `sold` / `reserved` / `display_order` (and the
  Stripe link, when its Stripe scan finds none) on rows that already exist —
  keep it that way; the webhook records sales in Supabase only. Its Stripe
  scan also skips any product with `metadata.kind === 'digital'`, so a digital
  product can never be linked to a drawing row as its original — keep that guard.
- `set-digital-price` skips drawings with no `digital_object_path` (run
  `upload-masters` first) and does **not** skip sold ones. Like `set-price`, it
  prints `Stripe target`; `:prod` swaps in the live key. Price `0` makes the
  file free (`digital_price_cents = 0`, price id nulled, Stripe price
  deactivated, product kept).
- `scrape` is insert-only (never clobbers the owner's `status`); the enrich
  passes only fill still-null availability columns.

`scripts/sources/` contains scraper source modules — one file per source:
`ra.js` (Resident Advisor GraphQL), `nodata.js` (nodata.tv RSS), `boomkat.js`
(Boomkat RSS, electronic-genre allowlist — its HTML pages are
challenge-protected and must not be scraped).

A daily GitHub Actions workflow (`.github/workflows/scrape-music.yml`) runs
`scrape` + `enrich` + `enrich:spotify` + `enrich:apple` at 13:00 UTC against
prod, via repo secrets — it doesn't read the env files. The Apple pass needs no
secrets (public iTunes Search API), so it's the only one that can't be a no-op.

## Learn section — `/learn`

Teaching content ("how this site was built") lives as one Markdown file per
chapter in `learn/` at the repo root. `src/lib/learn/chapters.ts` is the
manifest (slug, file, title, part) that drives the `/learn` index, the
`/learn/[chapter]` pages (prev/next, prerender `entries`), and the sitemap;
`src/lib/server/learn.ts` renders the Markdown (marked + Shiki) at build time —
both routes are fully prerendered, nothing runs at the edge. To add a chapter:
add the `.md` file, one manifest entry, and a line in `LEARN.md` (the
repo-facing TOC). Cross-chapter links inside chapters use absolute site paths
(`/learn/<slug>`); repo-relative `.md` links get rewritten to GitHub URLs.

## Static media — `static/`

- `static/drawings/covers/` — WebP thumbnails for the shop listing
- `static/home/` — hero video poster frames (WebP)
- `static/og/` — OG images (**JPG**, not WebP — intentional for social
  crawler compatibility, do not convert these)

`npm run build` runs `scripts/standardize-images.js` first, which converts
source images to WebP. The OG images are the exception.

Drawing sources in `src/lib/assets/drawings/` should be **lossless PNG** for any
new notebook — `standardize-images.js` derives the lossy variants from them, so a
lossy source makes `-lg` a second generation of loss. Scanner and export
settings: README → "Scanning and exporting".

**`260619` was re-cropped from its scans (2026-12-22, owner request).** Its
sources are now lossless PNG like any other notebook: the whole sheet,
straightened and centred on 1920 × 3120 px at 600 DPI, made by
`scripts/crop-scans.js` from `scripts/crops/260619.json` (`260909` is the same
framing at 1200 DPI). The old hand-framed lossy WebP crops are kept outside the
repo in `~/portafolio-backups/260619-crops-2026-12-22/`. Published by the owner
on 2026-12-30: dev and prod both show the new crops, and the free-file masters
in R2 (dev and prod) are the new whole-sheet PNGs. The old masters (hand crops,
1637 × 2523) are in `~/portafolio-backups/260619-masters-old-2026-12-30/`;
anyone who downloaded before that date has the old file. Both `.png` and `.webp`
sources are supported on purpose: `seed.js` discovers either, and
`standardize-images.js` only has to choose when one slug has both.
