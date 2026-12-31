# iansebelius.com

Personal portfolio and drawing gallery with e-commerce, built with SvelteKit and deployed on Cloudflare Workers.

Live at [iansebelius.com](https://iansebelius.com)

> New to the codebase or learning web dev? See [LEARN.md](./LEARN.md) for a concept-first
> walkthrough of how the site works and the ideas behind it, organized as chapters in
> [`learn/`](./learn) and published at [iansebelius.com/learn](https://iansebelius.com/learn).
> This README covers running and operating the site.

## Stack

- **SvelteKit** — framework (`@sveltejs/adapter-cloudflare`)
- **Tailwind CSS** — styling
- **Cloudflare Workers** — hosting and edge runtime (`nodejs_compat` enabled)
- **Supabase** — image storage (Storage) and drawing metadata (Postgres)
- **Stripe** — payments (all prices in **CAD**)
- **Resend** — transactional email

## Environment variables

Create a `.env.local` file in the project root:

```sh
DB_LABEL=dev         # printed by every data-pipeline script at startup
SUPABASE_URL=https://xxxxxxxxxxxx.supabase.co     # the DEV project — never prod
SUPABASE_SERVICE_ROLE_KEY=eyJ...
STRIPE_SECRET_KEY=sk_test_...   # always the TEST key — the live key lives in .env.prod
STRIPE_WEBHOOK_SECRET=whsec_...
RESEND_API_KEY=re_...
DOWNLOAD_SIGNING_SECRET=...   # random, >= 32 bytes; signs /api/master/<token> download links
ADMIN_DEV_BYPASS=1   # optional — unlocks /admin locally without Cloudflare Access
```

`STRIPE_WEBHOOK_SECRET` comes from the Stripe CLI when you run `stripe listen` locally (see Developing below). The music-pipeline scripts additionally read `TIDAL_CLIENT_ID`/`TIDAL_CLIENT_SECRET` and `SPOTIFY_CLIENT_ID`/`SPOTIFY_CLIENT_SECRET` from `.env.local` — each enrich script skips itself cleanly if its pair is missing.

`.env.local` always points at the **dev** Supabase project. Production database credentials live in a separate `.env.prod` — see the next section.

## Dev and prod databases

Two Supabase projects, two env files:

| File | Contents | Loaded by |
|---|---|---|
| `.env.local` | dev `SUPABASE_URL` + key, `DB_LABEL=dev`, **test** Stripe key, Resend/Tidal/Spotify creds | `npm run dev`, every default script wrapper |
| `.env.prod` | prod `SUPABASE_URL` + key, `DB_LABEL=prod`, **live** Stripe key — nothing else | `:prod` script wrappers only |

Both are gitignored. The safe database is the default everywhere: nothing loads `.env.prod` implicitly, so the only way a local run touches production is an explicit `:prod` wrapper (`seed:prod`, `upload:prod`, `upload-masters:prod`, `set-price:prod`, `set-digital-price:prod`, `scrape:prod`, `enrich:all:prod`), which layers a second `--env-file` on top:

```sh
node --env-file=.env.local --env-file=.env.prod scripts/seed.js
```

Later files win, so `.env.prod` overrides the Supabase pair and `DB_LABEL` while everything else still comes from `.env.local`.

**The overlay swaps Stripe too.** `.env.prod` carries the live `STRIPE_SECRET_KEY`, so a `:prod` run is fully prod: prod database + live Stripe. Conversely, everything default is fully sandboxed — dev database + test Stripe. Never cross the streams: a test price ID written into the prod database breaks live checkout.

**Check the target lines.** Every data-pipeline script prints its Supabase target before writing anything, and the three Stripe-using scripts (`seed`, `set-price`, `set-digital-price`) print the Stripe mode as well (derived from the key prefix — the key itself is never printed):

```
Supabase target: xxxxxxxxxxxx [DEV]
Stripe target: [TEST]
```

The project ref comes from `SUPABASE_URL`; the label comes from `DB_LABEL`, which lives in each env file next to the credentials it describes so the two can't drift apart. Read these lines before trusting what a run did — it's the whole point of the split.

**What the app itself uses.** The deployed Worker reads secrets from the Cloudflare dashboard (Settings → Variables and Secrets) and the daily scraper workflow injects GitHub repo secrets directly, with `DB_LABEL: prod` set inline — neither touches the env files. Consequence for local dev: `npm run dev` serves the **dev** database, so an empty local shop or `/new-music` list means unseeded dev data, not a bug. Populate it with `npm run seed` / `npm run scrape`.

**Rotating a key:** Supabase dashboard → Project Settings → API → regenerate the service role key. The prod key lives in three places — `.env.prod`, the Worker's secrets, and the repo's Actions secrets; update all three. The dev key lives only in `.env.local`. The live Stripe key lives in two — `.env.prod` and the Worker's secrets.

## Developing

Install dependencies:

```sh
npm install
```

Start the dev server and Stripe webhook forwarder in two separate terminals:

**Terminal 1 — dev server:**
```sh
npm run dev
```

**Terminal 2 — Stripe webhooks:**
```sh
stripe login
stripe listen --forward-to localhost:5173/api/webhook
```

`stripe listen` prints a `whsec_...` key on startup — set that as `STRIPE_WEBHOOK_SECRET` in `.env.local`, then restart the dev server.

Use Stripe's test card `4242 4242 4242 4242` (any future expiry, any CVC) for test purchases.

> **Resend test-mode note:** in test mode Resend only delivers to verified addresses. Either verify `iansebelius.com` in the Resend dashboard first, or temporarily point `to` at your verified address while testing.

## Building

```sh
npm run build
```

The build no longer bundles images — they're served from Supabase Storage. Build time is ~8 seconds.

Preview the production build:

```sh
npm run preview
```

## Deploying

Deployment is handled automatically by Cloudflare's Git integration on every push to `main`. For manual deploys: `npx wrangler deploy`.

### Environment variables (Cloudflare)

Add these in the Worker's **Settings → Variables and Secrets** under Production:

```
SUPABASE_URL
SUPABASE_SERVICE_ROLE_KEY
STRIPE_SECRET_KEY
STRIPE_WEBHOOK_SECRET
RESEND_API_KEY
DOWNLOAD_SIGNING_SECRET     # random >= 32 bytes — HMAC key for /api/master/<token> download links
CF_ACCESS_TEAM_DOMAIN     # https://<team>.cloudflareaccess.com — owner-JWT verification
CF_ACCESS_AUD             # the Access application's Audience (AUD) tag
```

Use live keys (`sk_live_...`) for `STRIPE_SECRET_KEY` in production. `CF_ACCESS_*` gate the owner-only `/admin` surfaces (see Project structure). The private PNG masters are read through the `MASTERS` R2 binding declared in `wrangler.jsonc` (top level = prod bucket `drawings-masters`; `npm run dev` uses `env.dev` → `drawings-masters-dev`), so no R2 keys are needed.

### Storage

Supabase Storage now holds only the **public** gallery WebPs (`drawings` bucket). The private PNG masters live in **Cloudflare R2** (`drawings-masters` for prod, `drawings-masters-dev` for dev), served by the Worker at `/api/master/<token>`. R2's free tier is 10 GB-month, 1M writes and 10M reads a month with free egress — roughly 1,000 hi-res masters at ≈9.5 MB each, versus Supabase's 1 GB / 5 GB egress free limits.

### Stripe webhook

In the [Stripe Dashboard](https://dashboard.stripe.com/webhooks), add a webhook endpoint:

- **URL:** `https://iansebelius.com/api/webhook`
- **Events:** `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed`, `checkout.session.expired`

The two `async_payment_*` events matter for delayed payment methods (bank transfer, OXXO) that settle after the redirect. Copy the signing secret and set it as `STRIPE_WEBHOOK_SECRET` in Cloudflare.

One endpoint serves both products. A paid event whose session has `metadata.kind = 'digital'` (the paid digital file, created by `/api/checkout/digital`) goes to `fulfillDigitalOrder`: it writes a `kind = 'digital'` row to `orders` and emails the buyer (a link to the download page) and the owner. Everything else is a physical order (marks sold, writes the row, emails, includes the free file link). Both are idempotent on replay (`stripe events resend <evt>` writes and sends nothing twice). The `expired` / `async_payment_failed` events only ever release physical reservations; a digital session holds none. No new events or env vars are needed for digital files.

### Resend domain

Emails are sent from `no-reply@iansebelius.com`. Verify the domain in the [Resend dashboard](https://resend.com/domains) and add the required DNS records to Cloudflare DNS.

### Going live — checklist

- [ ] **Stripe live keys** — `STRIPE_SECRET_KEY` set to `sk_live_...` in the Worker, and in `.env.prod` so `set-price:prod` / `seed:prod` hit the live Stripe account.
- [ ] **Live products/prices in CAD** — re-run `set-price.js` against the live Stripe account so every for-sale drawing has a live `stripe_price_id`. All prices are **CAD**; never mix currencies (a mixed-currency cart fails at Stripe session creation).
- [ ] **Live webhook** — add the endpoint above in live mode with all four events, and set its signing secret as `STRIPE_WEBHOOK_SECRET`.
- [ ] **Managed Payments (paid digital files)** — in the live Dashboard, Settings → Managed Payments: accept the terms and submit for eligibility review (the long pole; do it first). Keep **"Enable by default" off** (the physical checkout must never be an MP session — the digital endpoint turns MP on per session), refund requests on **"Email me for approval"**, and **"Include tax in prices" = No** (tax added on top). Status reads "Inactive" until an eligible product exists.
- [ ] **Tax codes** — the preset tax category stays **General – Tangible Goods** (`txcd_99999999`; it covers the physical originals). The digital code `txcd_10505001` is written per product by `set-digital-price`, which is what Managed Payments reads; don't set the preset to the digital code.
- [ ] **Support email** — Business details carries an address you watch: Link escalations and refund approvals go there, and with no reply in 48 h Stripe may refund. Also confirm the statement descriptor, terms (`/terms`) and privacy (`/privacy`) URLs, and CAD settlement.
- [ ] **Migration + live digital products** — run `scripts/migrations/2026-10-01-digital-sale.sql` in the **prod** SQL editor *before* deploying the digital-file branch (the gallery loader names the new columns), then `npm run set-digital-price:prod -- --notebook 260619 10`. Nothing is purchasable until the deploy.
- [ ] **Resend domain verified** — `iansebelius.com` verified so mail delivers to real buyers (test mode only delivers to verified addresses).
- [ ] **`pg_cron` sweep** — the stale-reservation cleanup job from `scripts/schema.sql` is installed on the live database (backstop for a missed `expired` webhook).
- [ ] **Cloudflare Access** — the `/admin` Access application exists and `CF_ACCESS_TEAM_DOMAIN` / `CF_ACCESS_AUD` are set.

## Analytics

Visitor numbers come from Cloudflare Web Analytics: Cloudflare dashboard → **Analytics → Web Analytics → iansebelius.com**. The beacon is a static `<script>` tag near the end of `src/app.html`. The site token is in that tag, not in an env var, because it's public and ships in every page anyway. The zone is set to "Enable with JS Snippet installation" because Cloudflare's automatic edge injection never fired for this Worker-served site (see the comment in `app.html`). If automatic injection is ever switched back on and starts working, remove the tag so pageviews aren't counted twice.

It's cookieless (no cookies, no local storage, no fingerprinting), so no consent banner is needed. It's disclosed as a processor in the privacy policy (`src/routes/privacy/`). Ad blockers suppress some share of the beacon, so treat the numbers as a floor.

Campaign links (Instagram bio, newsletters, posters/QR codes) should carry UTM parameters, so a campaign can be told apart from ordinary traffic. This is also the input the deferred "UTM → sale attribution" idea would build on:

```
https://iansebelius.com/drawing?utm_source=instagram&utm_campaign=fall-fair-2026
```

## Adding new drawings

### Naming convention

Files follow this pattern:

```
{color}_{id}_{drawing:02d}.webp
```

| Part | Format | Examples |
|---|---|---|
| color | lowercase word | `negro`, `verde`, `azul`, `rojo` |
| id | sequential int or yymmdd date | `1`, `2`, `260115` |
| drawing | 2-digit zero-padded int | `01`, `15` |

Examples: `negro_1_01.webp`, `negro_7_15.webp`, `negro_260115_01.webp`

Size variants use a `-` suffix before the size: `negro_1_01-sm.webp`, `negro_1_01-md.webp`, `negro_1_01-lg.webp`

### Scanning and exporting

Everything below happens before the pipeline runs. Get it right here and the rest is automatic; get it wrong and the loss is baked into every derived file.

**Scanner settings**

- **600 DPI, 8-bit, colour (RGB).** Not greyscale — it holds the blue of the ink and the warmth of the paper. 16-bit only if you plan heavy curves work, and even then export 8-bit.
- **Auto-levels and sharpening off.** Sharpening haloes a ballpoint stroke and can't be undone later.
- Scanning 4 drawings to a sheet is fine — DPI is per-inch, so each drawing still lands at 600.
- Output PNG or TIFF. An untagged profile is fine; everything downstream reads untagged RGB as sRGB.

600 DPI is chosen by the print size it supports, not because it's a round number. A 3 × 5 in drawing scans to roughly 1640 × 2530, which a buyer can print at:

| Print DPI | Size | ≈ |
|---|---|---|
| 300 (fine-art standard) | 13.9 × 21.4 cm | A5 — 1.8× the original |
| 240 (good inkjet) | 17.3 × 26.7 cm | between A5 and A4 |
| 200 | 20.8 × 32.0 cm | A4 |
| 150 (matted, viewed at arm's length) | 27.7 × 42.7 cm | A3 |

For future notebooks, consider scanning the master pass at **1200 DPI if — and only if — the scanner's *optical* resolution is genuinely 1200** (spec sheets write it as "1200 × 2400 optical"; interpolated figures are just upscaling and buy nothing). It costs 4× the storage and gains nothing today, but originals sell and leave, and a drawing you've mailed to a buyer can never be rescanned.

**Cropping and export**

1. **Flatten before export.** GIMP: Image → Flatten Image. Photoshop: Layer → Flatten Image, or uncheck Transparency in Export As. A scan is opaque, so this is visually a no-op — it just stops the file carrying a dead fourth channel.
2. **PNG, compression level 9.** GIMP has a 0–9 slider; Photoshop offers Smallest/Slow vs Fastest/Large. This is pure file size at identical pixels — a typical crop goes from 7.7 MB to 3.2 MB.
3. **Convert to sRGB on export.** Cropping tools tend to stamp their own unnamed profile; naming sRGB explicitly means a print shop never has to guess at colour.
4. **Crop consistently** — to the paper edge, or to the artwork with a fixed margin, so every file in a notebook has the same size. A single notebook-wide `width_cm` / `height_cm` in the sidecar is only right if they do (`260619` was first cropped by hand, to aspect ratios of 0.554–0.649, and was re-cropped to one size on 2026-12-22).
5. **Name each crop to its slug** (`260619_01.png`, per the convention above) and save it into `src/lib/assets/drawings/{notebook}/`. No rename step, and the pipeline picks it up as-is.

For scans holding several loose sheets, [`crop-scans.js`](#crop-scansjs--cut-the-sheets-out-of-multi-sheet-scans) does all of the above in one pass, with every file the same size.

**Export PNG, not WebP.** `standardize-images.js` accepts `.png` as a source, so the variants get derived from a lossless master in a single encode. Hand it a lossy WebP instead and `-lg` — the file the gallery actually displays full-screen — is a *second* lossy generation over the first. Lossy formats aren't idempotent: re-encoding compounds artifacts, and ballpoint linework is exactly the high-frequency content that suffers. Lossless in, lossy out, once.

The PNGs stay local and are safe to keep there: `.gitignore` covers `/src/lib/assets/drawings`, and `upload.js` matches `.webp` only, so a PNG is never pushed to the public bucket. They double as your print and sale masters.

### Workflow for new scans

```sh
# 1. Scan, crop, and export per "Scanning and exporting" above —
#    lossless PNG named to the convention, under src/lib/assets/drawings/{notebook}/
node scripts/standardize-images.js        # 2. generate -sm/-md/-lg webp variants
npm run upload                            # 3. push images to Supabase Storage
npm run seed                              # 4. create/refresh drawings rows
npm run set-price -- --notebook negro_7 150   # 5. (optional) list for sale, $150 CAD
npm run upload-masters -- --notebook negro_7  # 6. (optional) PNG masters: free copy with an original, and the paid file
npm run set-digital-price -- --notebook negro_7 10  # 7. (optional) the digital file: paid, $10 CAD (use 0 to make it free, by email)
```

For memo-pad scans, the `/add-scans <folder>` skill (`.claude/skills/add-scans/SKILL.md`) runs all of this in a Claude Code session, from cropping to the live site, and stops for your yes before anything is published.

Steps 3–7 hit the dev database by default; repeat with the `:prod` wrappers to publish. Flags, safety notes, and per-script details in [Data-pipeline scripts](#data-pipeline-scripts) below.

## Data-pipeline scripts

Node scripts in `scripts/`, run manually (or by CI) — not part of the app build. Always use the npm wrappers: they pass `--env-file=.env.local`, so a bare `node scripts/X.js` gets no credentials. Default wrappers hit the **dev** database; the `:prod` variants are the only local path to production (see [Dev and prod databases](#dev-and-prod-databases)). Every script prints `Supabase target: <ref> [<label>]` before writing — read it.

Script flags go after `--`: `npm run seed -- --dry-run`.

Two pipelines, in order:

```
Drawings:   rename → standardize-images → upload → seed → set-price
              … → upload-masters → set-digital-price
New music:  scrape → enrich (Tidal) → enrich:spotify → enrich:apple
```

| Script | Wrappers | Writes to |
|---|---|---|
| `crop-scans.js` | *none: run with `node`* | filesystem only |
| `make-og.js` | *none: run with `node`* | `static/og/<notebook>.jpg` |
| `check-notebook.js` | `check-notebook`, `check-notebook:prod` | nothing (read-only) |
| `rename.js` | `rename`, `rename:apply` | filesystem only |
| `upload.js` | `upload`, `upload:prod` | Storage `drawings` bucket |
| `upload-masters.js` | `upload-masters`, `upload-masters:prod` | R2 `drawings-masters` / `drawings-masters-dev` (private, by `DB_LABEL`), `drawings.digital_object_path` |
| `seed.js` | `seed`, `seed:dry`, `seed:prod` | `drawings` table |
| `set-price.js` | `set-price`, `set-price:prod` | Stripe products + prices, `drawings` table |
| `set-digital-price.js` | `set-digital-price`, `set-digital-price:prod` | Stripe products + prices (digital file), `drawings` digital columns |
| `delete-drawing.js` | *none — manual on purpose* | deletes `drawings` rows + storage files |
| `scrape-music.js` | `scrape`, `scrape:dry`, `scrape:prod` | `releases` table |
| `enrich-music.js` | `enrich`, `enrich:dry`; in `enrich:all(:prod)` | `releases` Tidal columns |
| `enrich-spotify.js` | `enrich:spotify`, `enrich:spotify:dry`; in `enrich:all(:prod)` | `releases` Spotify columns |
| `enrich-apple.js` | `enrich:apple`, `enrich:apple:dry`; in `enrich:all(:prod)` | `releases` Apple columns |

### `crop-scans.js` — cut the sheets out of multi-sheet scans

Turns scans of several loose 3 × 5 in sheets into one PNG per drawing: each sheet straightened and centred on a fixed canvas (torn edge and rounded corners kept), flattened, sRGB, compression 9, with the scan's own DPI tag. A JSON manifest records where every sheet is; the scans are only read. No env file and no database, so no npm wrapper.

```sh
# 1. propose a manifest and look at it (scratch/ is wherever you like)
node scripts/crop-scans.js scratch/260909.json /path/to/scans/260909_1-4.png --detect --preview scratch/preview.jpg
# 2. after fixing anything by hand, check again, then write
node scripts/crop-scans.js scratch/260909.json --preview scratch/preview.jpg
node scripts/crop-scans.js scratch/260909.json --write
# adding scans to a notebook that is already cropped: name only the new scans
node scripts/crop-scans.js scripts/crops/261130.json 261130_32-35.png --detect --preview scratch/new.jpg --only 32-35
node scripts/crop-scans.js scripts/crops/261130.json --write --only 32-35
```

A new manifest takes its `notebook` from the file name, `scanDir` from the first scan, `outDir` = `src/lib/assets/drawings/{notebook}` and a 3.2 × 5.2 in canvas (3840 × 6240 px at 1200 DPI). Per sheet it holds `n` (drawing number), `scan`, `cx` / `cy` (centre of the paper, scan pixels), `angle` (degrees clockwise that squares the ruled lines), and optionally `turn` (90 / 180 / 270, a clockwise quarter-turn for sheets scanned sideways or upside down) and `skip: true` (on the scan but not in the notebook).

`--detect` is a proposal and never writes a PNG: always check the preview, which frames each crop at the canvas border. It finds sheets by their ruled lines, so it expects lined paper. It detects the scans named on the command line, or every scan in the manifest when none is named. Re-detecting a scan updates `cx` / `cy` / `angle` and keeps your `n`, `turn` and `skip`; it does overwrite hand-nudged positions, which is why adding scans names only the new ones. `--write` refuses to replace existing files unless `--force`.

**Numbering.** A scan named `<notebook>_<a>-<b>.png` (or `_<a>.png`) holds drawings *a* to *b* in reading order: top left, top right, bottom left, bottom right. A scan that turns out to hold a different number of sheets prints `COUNT MISMATCH` and the run exits 2 (the manifest is still saved). With four to a scan and one missed, the others are numbered by the quarter of the scan they lie in, so only the missing sheet has to be added by hand. A name that is already taken by another scan's sheets stops the run before anything is saved. Scans with other names get the lowest unused numbers.

`--only 32-35` (or `15`, or `1-4,15`) limits `--preview` and `--write` to those drawing numbers. `--jobs <n>` sets how many scans `--detect` and `--write` handle at once (default 4; each holds a whole scan in memory, about 400 MB at 1200 DPI).

### `make-og.js` — a notebook's link-preview image

```sh
node scripts/make-og.js 261130_23          # writes static/og/261130.jpg
node scripts/make-og.js 261130_07 --force  # replace it
```

The whole sheet, 630 px tall, centred on a white 1200 × 630 canvas, as a progressive JPG. Filesystem only; the image goes live with the next deploy of `main`.

### `check-notebook.js` — is a notebook fully published?

Read-only. Compares the notebook's files on disk, its `drawings` rows and the public images in Storage (same byte size), and optionally the page.

```sh
npm run check-notebook -- --notebook 261130 --price 20 --digital 10
npm run check-notebook -- --notebook 261130 --only 32-35 --price 20 --digital 10   # prices checked for the new ones only
npm run check-notebook -- --notebook 261130 --site http://localhost:5173
npm run check-notebook:prod -- --notebook 261130 --site https://iansebelius.com
```

`--price` / `--digital` assert the price (and Stripe price id, and master path) of every drawing in scope; sold drawings are exempt from `--price`. `--site` fetches `/drawing/<notebook>`: it must load, show every drawing, serve `/og/<notebook>.jpg`, and carry no master path in its HTML or `__data.json`. It does not check that the R2 objects exist (`upload-masters --verify` does). Exits 1 on any problem.

### `rename.js` — migrate filenames to the current convention

One-time migration from the old `negro_1_a-1.webp` naming to `negro_1_01.webp`, assigning drawing numbers sequentially per notebook. Dry-run by default; `--apply` executes (two-pass via `.tmp` names, so overlapping renames can't collide) and writes `scripts/rename-map.json`, which `seed.js` needs to link Stripe products created under old slugs.

```sh
npm run rename         # preview
npm run rename:apply   # execute + write rename-map.json
```

Filesystem only — no env vars, no database. Kept for reference; name new scans to the convention directly.

### `upload.js` — push drawing images to Supabase Storage

Uploads every convention-named webp under `src/lib/assets/drawings/` to the `drawings` bucket at `{notebook}/{filename}`. Files that don't match the naming convention are skipped with a warning. Run before `seed` — seed writes storage URLs assuming the files are already live.

```sh
npm run upload               # dev
npm run upload -- --force    # overwrite files that already exist in Storage
npm run upload -- --notebook 260619          # only that notebook's folder
npm run upload -- --notebook 260619 --force  # overwrite only that notebook
npm run upload:prod
```

Needs `SUPABASE_URL` + `SUPABASE_SERVICE_ROLE_KEY`. Idempotent: existing files are skipped unless `--force`. `--notebook <nb>` limits the run to `src/lib/assets/drawings/<nb>/`, so `--force` then overwrites only that notebook; a missing value or an unknown notebook exits 1 before anything is uploaded. Exits 1 if anything failed — check the `Uploaded / Skipped / Failed` summary line.

### `upload-masters.js` — push PNG masters to the **private** R2 bucket

Finishes the high-resolution PNG masters that back both the free digital copy (with an original) and the paid digital file, uploads them to Cloudflare R2, and records `digital_object_path` (= the R2 object key, e.g. `260619/260619_01.png`) on each row. Run after `seed` — it only touches slugs that already have a drawings row, and warns rather than uploading an orphan.

Finishing is: flatten the (opaque) alpha channel, convert to a **named** sRGB profile so print shops don't guess, and re-encode losslessly at maximum compression. Typically 7.7 MB → 3.2 MB at identical pixels. The scanned density tag is preserved exactly, so a print dialog defaults to the drawing's real physical size.

```sh
npx wrangler login                                           # once: uploads use your wrangler session, no R2 keys
npm run upload-masters -- --notebook 260619                  # from masters/260619/
npm run upload-masters -- --notebook 260619 --dir /path/to/scans
npm run upload-masters -- --notebook 260619 --dry-run
npm run upload-masters -- --notebook 260619 --force          # replace existing
npm run upload-masters -- --notebook 260619 --verify         # re-read each object uploaded in this run from R2, compare sizes
npm run upload-masters:prod -- --notebook 260619
```

The bucket follows `DB_LABEL`: `dev` → `drawings-masters-dev`, `prod` → `drawings-masters`; any other or missing label aborts before a write. The object is uploaded **first** and the DB path written second, so a row never points at a missing object (signed links can't detect one — they'd just 404). A file is skipped when its row's path already equals the key, unless `--force`.

Sources default to a gitignored `masters/<notebook>/`. Filenames may be either `<slug>.png` (`260619_01.png`) or bare `<NN>.png` (`01.png`) — the slug comes from `--notebook` either way, so a folder of scans works untouched. Finished PNGs are also written to a `finished/` subdirectory next to the sources — a local copy of exactly what was uploaded.

> **The `drawings-masters` R2 buckets must stay private** (no public access, no `r2.dev` URL). Nothing writes a public URL for them: the app mints HMAC-signed `/api/master/<token>` links instead — one year in the physical-purchase email, one hour on the download page. Create the buckets in the Cloudflare dashboard (or `wrangler r2 bucket create`) before the first run.

### `seed.js` — build the `drawings` table from filesystem + Stripe

Creates one row per original (non-variant) webp on disk, linked to existing Stripe products by `metadata.slug` (translated through `rename-map.json` for pre-migration slugs), and upserts on `slug`. Run after `upload`.

```sh
npm run seed:dry    # preview rows, writes nothing
npm run seed        # dev
npm run seed:prod
```

Needs `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `STRIPE_SECRET_KEY`.

Safe to re-run: upsert-on-slug means no duplicate rows, and rows that already exist keep their DB-side state — `sold` (the webhook marks sales in Supabase only; Stripe `metadata.sold` can add a sold flag but never clear one), `reserved` (an in-flight checkout hold is never released), and `display_order` (manual reordering survives). An existing row also keeps its Stripe product/price link when the Stripe scan finds nothing for its slug, so a missing `rename-map.json` can't de-list drawings. The startup summary reports `N existing rows (DB state preserved), M new`.

A missing `rename-map.json` is still a warning worth heeding for **new** rows: they're created, but Stripe products won't be linked (`stripe_price_id` stays null → no buy button). Same for `no match for Stripe slug` warnings — a product whose slug maps to no file on disk.

### `set-price.js` — create a Stripe product + CAD price

Prices one drawing, every unsold drawing in a notebook (`--notebook`), or the whole table (`--all`). Creates the Stripe product if the drawing has none, creates a new price (Stripe prices are immutable — "updating" means a new price set as default), and mirrors `stripe_price_id` / `price_cents` into Supabase. Already-sold drawings are skipped.

```sh
npm run set-price -- negro_2_09 150            # one drawing, $150 CAD
npm run set-price -- --notebook negro_2 150    # whole notebook
npm run set-price:prod -- --notebook negro_2 150
npm run set-price -- --all --unpriced 20       # backfill only drawings with no price
```

Two flags shape the batch modes. `--unpriced` narrows the selection to drawings with no `stripe_price_id` / `price_cents`, so a backfill doesn't mint a redundant second price for drawings that already have one — the intended pairing for `--all`. `--dry-run` prints the same per-drawing plan and touches neither Stripe nor Supabase; use it before any `:prod` batch.

Needs `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `STRIPE_SECRET_KEY`. Prices are always `cad` — a mixed-currency cart fails at Stripe session creation, so never create prices in anything else. The `:prod` wrapper swaps in the **live** Stripe key along with the prod database; confirm the `Stripe target: [LIVE]` startup line matches your intent.

Write order is deliberate: Supabase is updated before the new price becomes the product default, and a failed Supabase write deactivates the just-created Stripe price so re-runs don't accumulate orphans. Failures are per-drawing — the script keeps going and reports `success/total` at the end; re-run for the stragglers.

### `set-digital-price.js` — create a Stripe product + CAD price for the paid digital file

Same shape as `set-price.js`, but for the high-resolution file sold on its own. Prices one drawing, a notebook (`--notebook`), or everything (`--all`); creates a separate Stripe product (`metadata.kind = 'digital'`, tax code `txcd_10505001`, `tax_behavior: 'exclusive'`, `cad`) and mirrors `digital_stripe_product_id` / `digital_stripe_price_id` / `digital_price_cents` into Supabase.

```sh
npm run set-digital-price -- 260619_01 10                  # one drawing, $10 CAD
npm run set-digital-price -- --notebook 260619 10 --dry-run
npm run set-digital-price -- --all --unpriced 10           # backfill only
npm run set-digital-price -- --notebook 260619 0 --dry-run # price 0 = make free (preview)
npm run set-digital-price:prod -- --notebook 260619 10
```

A drawing is *listed* for sale (digital button shown) once it has a master, a Stripe price and a positive `digital_price_cents`; that is derived, never stored, and independent of `sold`. Drawings with no `digital_object_path` are skipped and listed — run `upload-masters` first. **Sold drawings are not skipped**: the file sells independently of the original. The product uses `metadata.drawing_slug`, never `metadata.slug`, and `seed.js` ignores any product with `kind: 'digital'`, so the two never cross-link (that guard in `seed.js` must stay). **Price `0` makes the file free** (delivered by email; *free* ⇔ master and `digital_price_cents = 0`, derived like *listed*; null still means "not offered"). Per drawing it writes `digital_price_cents = 0` and `digital_stripe_price_id = null` to Supabase first, then deactivates the old Stripe price (clearing the product's default price if Stripe refuses), keeps the product so a later re-price reuses it, and creates nothing in Stripe. With `--unpriced`, 0 only touches rows whose price is null. Write order, failure handling and `--unpriced` / `--dry-run` behave exactly as for `set-price.js`; check the `Stripe target` line before any `:prod` run. Digital checkouts run through Stripe Managed Payments: the buyer sees their local currency and tax on top, but the price and settlement are CAD.

### `delete-drawing.js` — remove drawings everywhere (destructive)

Deletes the `drawings` row and all four storage files (original + `-sm/-md/-lg`) for each slug. Deliberately friction-full: no npm wrapper, no dry-run, and no `:prod` variant — a prod deletion means assembling the double `--env-file` command by hand.

```sh
node --env-file=.env.local scripts/delete-drawing.js negro_2_09 [negro_2_10 ...]
```

Needs `SUPABASE_URL` + `SUPABASE_SERVICE_ROLE_KEY`. All slugs are format-validated up front before anything is touched; then storage is deleted first, rows second. Storage `remove` doesn't error on already-missing paths, so a partially-failed run can be re-run to finish. There is **no sold-check** — a mistyped-but-valid slug deletes a sold drawing's record just as happily. Read the target line before pressing enter on a prod invocation.

### `scrape-music.js` — pull new releases into the `releases` table

Fetches releases from every source module in `scripts/sources/` (nodata.tv, Resident Advisor, Boomkat), dedupes across sources on `dedupe_key` (`lower(artist)|lower(title)`), and inserts. Insert-only: conflicts on `dedupe_key` are ignored, so existing rows — including the owner's manually-set `status` — are never overwritten. Re-runs only add new releases, merge the `sources` array, and fill a missing `release_year` on existing rows.

```sh
npm run scrape:dry   # fetch + preview only — needs no env vars at all
npm run scrape       # dev
npm run scrape:prod  # prod — what the daily CI job effectively does
```

Needs `SUPABASE_URL` + `SUPABASE_SERVICE_ROLE_KEY` (not for `--dry-run`, which exits before connecting). A failing source is logged and skipped; the others still run — so one site being down doesn't kill the daily scrape.

**Boomkat** is read from its RSS feed only (`/new-releases.rss`, 6 pages) — its HTML pages sit behind a bot challenge and must not be scraped. The feed is broad, so `scripts/sources/boomkat.js` keeps only the genres in its `GENRE_ALLOWLIST` constant (electronic-leaning; the owner's decision, edit the `Set` at the top of that file to change it). Anything else, or an item with no genre, is dropped, and one log line tallies the drops by genre — e.g. `boomkat.com: dropped 112 — Indie / Alternative 41, Jazz 11, (none) 3, …` — so a new feed genre shows up in the CI log instead of vanishing. Boomkat is listed last in `SOURCES`, so on a release also found on nodata/RA their richer metadata (catalogue number, year) wins the merge; Boomkat rows carry no `release_year` or `catalog_no`.

### `enrich-music.js` — Tidal availability pre-check

Stage 2 of the music pipeline: searches Tidal for each unchecked release (`tidal_available IS NULL`) and writes `tidal_available` + `tidal_album_url` (`tidal_track_id` is reserved for a future playlist stage). Also re-checks releases marked unavailable within the last 45 days (by `released_at`, falling back to `created_at` when the source gave no date) — sources announce ahead of street dates, so early misses get another look; older misses stay settled, keeping re-runs cheap. Never-checked rows are always taken first (newest first); re-checks only fill whatever room is left under `--limit`, oldest-touched first (`scripts/enrich-rows.js`, shared by all three passes).

```sh
npm run enrich                       # dev
npm run enrich:dry                   # search but write nothing
npm run enrich -- --limit 20 --debug # cap rows (default 200), dump raw API responses
npm run enrich:all                   # Tidal, then Spotify, then Apple
npm run enrich:all:prod              # all three against prod (there is no standalone enrich:prod)
```

Needs `TIDAL_CLIENT_ID`/`TIDAL_CLIENT_SECRET` on top of the Supabase pair — exits 0 with a warning if they're missing, so a pipeline run doesn't fail before creds exist. Matching (`scripts/tidal-client.js`) is deliberately conservative — it only accepts an album whose own title matches ours, since Tidal's search happily returns an artist's *other* albums. A ✗ means "not confidently found", not proof of absence. An individual search failure skips the row; it's retried next run because the column stays null.

### `enrich-spotify.js` — Spotify availability pre-check

Same shape as the Tidal pass: fills `spotify_available` + `spotify_album_url` where `spotify_available IS NULL`, and re-checks unavailable releases within the same 45-day recheck window (same `released_at` → `created_at` fallback). Same `--dry-run` / `--limit` / `--debug` flags; wrappers are `enrich:spotify` and `enrich:spotify:dry`. Needs `SPOTIFY_CLIENT_ID`/`SPOTIFY_CLIENT_SECRET`, exits 0 if missing.

Matching now uses the shared strict ruleset (`scripts/match.js`), requiring the credited artist to line up as well as the title. It previously accepted the first title match with no artist check, which linked "A Made Up Sound — Sunday" to "Sunday Drift" by Osmond Beliér.

```sh
npm run enrich:spotify -- --recheck-all --dry-run   # preview a full re-verification
npm run enrich:spotify -- --recheck-all             # re-check every row, including `true` ones
```

`--recheck-all` drops the row filter so already-settled rows are re-asked — the normal predicate never revisits `spotify_available = true`, so a change to the matching rules is otherwise invisible to existing data. It's the flag to reach for after editing `match.js` or a client's candidate selection, and it's Spotify-only for now (the Tidal and Apple passes have always used the strict matcher, so their stored values don't carry this debt).

### `enrich-apple.js` — Apple Music availability pre-check

Same shape again: fills `apple_available` + `apple_album_url` where `apple_available IS NULL`, same 45-day recheck window, same `--dry-run` / `--limit` / `--debug` flags. Wrappers are `enrich:apple` and `enrich:apple:dry`.

**Needs no credentials at all** — it queries the public iTunes Search API (`itunes.apple.com/search`), so there is nothing to add to `.env.local` or to the repo secrets. Apple's official Music API would be more precise, but it requires a paid Apple Developer Program membership and a signed MusicKit developer token; if that ever happens, `scripts/apple-client.js` is the only file that changes.

Two differences from the other two passes, both because the endpoint is unauthenticated and rate-limited (Apple documents ~20 calls/min and answers a throttle with **403**, not 429): the delay between rows is 1000 ms rather than 300 ms, and the default `--limit` is 100 rather than 200. The pass is meant to walk a backlog across a few nightly runs.

One caveat worth knowing before trusting a ✗: the Search API covers the **iTunes Store** catalog, which overlaps Apple Music heavily but not exactly, so a streaming-only release can be on Apple Music and absent here. `apple_available = false` means "not confidently found in the store catalog" — a slightly weaker claim than the Tidal and Spotify columns make. Matching is the strict Tidal matcher (`scripts/match.js`), requiring both title *and* credited artist to line up: searching "Rrose — Please Touch" returns the right album first and Cardi B's "Please Me" second, and only the artist check rejects the latter.

### Scheduled runs (CI)

`.github/workflows/scrape-music.yml` runs `scrape → enrich → enrich:spotify → enrich:apple` daily at 13:00 UTC (6am Pacific during PDT) against **prod**, plus a manual "Run workflow" button. It injects GitHub repo secrets directly with `DB_LABEL: prod` set inline — it never reads the env files, so local credentials and CI credentials rotate independently. The Tidal and Spotify steps are no-ops until their API secrets are added to the repo; the Apple step needs no secrets and always runs.

### Supporting modules

- `db-target.js` — prints the `Supabase target: <ref> [<label>]` line; imported by every script above.
- `sources/` — one module per scrape source (`ra.js` — Resident Advisor GraphQL, `nodata.js` — nodata.tv RSS, `boomkat.js` — Boomkat RSS with a genre allowlist). `sources/rss.js` holds the RSS helpers (`clean`, `tag`, `tagAll`) shared by `nodata.js` and `boomkat.js`. Each exports `fetch()` returning normalized release objects; to add a source, write a module and list it in `SOURCES` in `scrape-music.js`.
- `enrich-rows.js` — `loadRowsToCheck`, the row selection for the Tidal, Spotify and Apple passes: never-checked first, then re-checks.
- `tidal-client.js` / `spotify-client.js` — minimal catalog-search clients: client-credentials auth with token caching, 429 retry, and conservative title matching.
- `apple-client.js` — the same, over the public iTunes Search API: no auth, bounded 403/429 backoff.
- `match.js` — the shared title/artist matching rules (Unicode + accent-folding normalization, whole-token containment, artist-joiner splitting), used by all three catalog clients. A candidate has to match the release title *and* be credited to the artist we're looking for; every rule in there fixes a specific false match seen in the wild.
- `rename-map.json` — old→new slug map written by `rename:apply`, read by `seed.js`.
- `schema.sql` — DDL for `drawings`, `releases`, `orders` plus the `pg_cron` stale-reservation sweep. Run it in the Supabase SQL editor when standing up a project (dev or prod).

## Project structure

```
src/
  hooks.server.ts             # Runs on every request: session seed + locals.isAdmin
  routes/
    +page.svelte              # Home (binary clock)
    drawing/
      +page.svelte            # Notebook list (+ cart success landing)
      [slug]/
        +page.server.ts       # Loads drawings from Supabase
        +page.svelte          # Gallery grid
      digital/                # Download page for a paid digital file (session id = credential)
    cart/                      # Client-side cart review page (localStorage)
    learn/                    # Learn section: index + [chapter] pages, prerendered
    new-music/                # Public read-only curated release list
    admin/                    # Owner-only surfaces, gated by Cloudflare Access
      new-music/status/       # POST: write a release's status (re-checks isAdmin)
    video/                    # Video section
    api/
      checkout/               # Stripe checkout session creation (1–20 drawings)
      new-music/              # POST: paged, filtered /new-music reads (public)
        cancel/               # Best-effort reservation release on back-out
        session-status/       # Public { paid, slugs } lookup for a session
        digital/              # Managed Payments session for the paid digital file
      master/[token]/         # GET/HEAD: streams a private PNG master from R2 for a signed token (404 on any failure)
      digital/free/           # POST: claim a free digital file by email (mails the download link)
      drawings/status/        # Public sold/reserved/price lookup for a slug list
      webhook/                # Stripe webhook (marks sold, writes orders, emails)
  lib/
    components/               # Gallery, Lightbox, PurchaseButton, etc.
    server/
      supabase.ts             # Supabase client (service role)
      stripe.ts               # Stripe client
      resend.ts               # Resend client
      reservations.ts         # STALE_RESERVATION_MS + shared reservation release
      checkoutSlugs.ts        # The one reader of a session's slug metadata
      digital.ts              # The "Listed" rule for the paid digital file
      masters.ts              # HMAC sign/verify of /api/master/<token> download links
      digitalDelivery.ts      # signDownloads (master links) + download section (free copy and paid file)
      digitalOrders.ts        # Webhook fulfillment for digital sessions
      access.ts               # Cloudflare Access JWT verification
    stores/                   # Theme, fullscreen, cart state
    utils/                    # formatPrice (CAD), checkoutReturn, shuffle, …
scripts/                      # Data-pipeline scripts — see the section above
  standardize-images.js       # Generates sm/md/lg webp variants (also runs in build)
  rename.js                   # One-time filename migration (+ rename-map.json)
  upload.js                   # Uploads drawing images to Supabase Storage
  upload-masters.js           # Finishes + uploads PNG masters to the private R2 bucket
  seed.js                     # Seeds drawings table from filesystem + Stripe
  set-price.js                # Creates Stripe product + CAD price, updates Supabase
  set-digital-price.js        # Same, for the paid digital file (digital_* columns)
  delete-drawing.js           # Deletes drawings from DB + Storage (manual only)
  scrape-music.js             # Scrapes new releases into the releases table
  enrich-music.js             # Tidal availability pre-check
  enrich-spotify.js           # Spotify availability pre-check
  db-target.js                # Prints "Supabase target: ref [LABEL]" at startup
  sources/                    # Scraper source modules (ra.js, nodata.js, boomkat.js, rss.js)
  schema.sql                  # Supabase DDL: drawings, releases, orders + pg_cron sweep
learn/                        # Learn-section chapters (one .md per chapter) — see LEARN.md
```

The `orders` table (see `scripts/schema.sql`) is the durable record of each sale — one row per sold drawing, written by the webhook at fulfillment independently of whether the confirmation emails succeed. `kind` is `original` or `digital`; a digital row has no shipping address and its `amount_total` is the file's pre-tax price. A *free* file claim (`POST /api/digital/free`) is also a `kind = 'digital'` row, with `amount_total = 0`, `customer_email` set, a `stripe_session_id` of `free_<uuid>` and nothing else; admin sales lists these under "Free downloads" and does not count them as orders. `delivered_at` records when Resend accepted the buyer's email for a *paid* digital row: the webhook claims it before mailing and clears it if the send fails, so Stripe's retry sends the email. Admin sales shows "Email not sent" on a paid digital order that still has none after 15 minutes. Existing databases need `scripts/migrations/2026-12-22-orders-delivered-at.sql`: deploy the code first, then run it once.

## How work gets done here

Larger changes are planned first, written as model-tagged tasks into a gitignored `TASKS.md`, and then run by a separate Claude Code session acting as orchestrator (`/orchestrate <part>`): it delegates each task to the model the task names, reviews the result, and commits one task at a time. A part ends in a pull request and is done only when its CI (`npm run check` + `npm run build`, no secrets) is green. The rules are in CLAUDE.md → "Task workflow" and `.claude/skills/orchestrate/SKILL.md`.

## Admin panel

The owner-only `/admin` surface is **partially shipped** — it's gated by
Cloudflare Access (JWT-verified at the origin; `CF_ACCESS_*` env vars, or
`ADMIN_DEV_BYPASS=1` locally) and currently hosts the hub page and the
music-worklist editor (`/admin/new-music/status`). See CLAUDE.md for the
full owner-gate design.

## Roadmap

- **Admin drawing management** — extend `/admin` to upload new drawings, set
  prices, create Stripe products, reorder the gallery, and manage notebooks
  without touching the Supabase or Stripe dashboards.
