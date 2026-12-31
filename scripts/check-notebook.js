/**
 * Check that a notebook is fully published. READ-ONLY: it writes nothing to
 * Supabase, Stripe, R2 or disk. Run it after the pipeline, on dev and on prod.
 *
 * It compares three things that must agree, drawing by drawing:
 *   disk      src/lib/assets/drawings/<notebook>/ (the sources and their variants)
 *   database  the notebook's rows in `drawings`
 *   storage   the public -sm/-md/-lg WebP files (same byte size as on disk)
 * and, with --site, the notebook page itself.
 *
 * Usage:
 *   npm run check-notebook -- --notebook 261130
 *   npm run check-notebook -- --notebook 261130 --price 20 --digital 10
 *   npm run check-notebook -- --notebook 261130 --only 32-35 --price 20 --digital 10
 *   npm run check-notebook -- --notebook 261130 --site http://localhost:5173
 *   npm run check-notebook:prod -- --notebook 261130 --price 20 --digital 10 --site https://iansebelius.com
 *
 *   --price <dollars>    every unsold drawing in scope has this price and a Stripe price
 *   --digital <dollars>  every drawing in scope has this digital price (0 = free)
 *                        and its master path
 *   --only <numbers>     the scope of --price / --digital: "32-35" or "1-4,15".
 *                        Without it, the whole notebook. Rows, files and the
 *                        page are always checked for the whole notebook.
 *   --site <origin>      also fetch /drawing/<notebook>: 200, every drawing on
 *                        it, the link-preview image, and no master path in the
 *                        HTML or the page data.
 *
 * It does not check that an R2 object exists (upload-masters --verify does) or
 * that a purchase works. Exits 1 if anything is wrong.
 *
 * Required env vars (.env.local): SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY
 */

import { parseArgs } from 'node:util';
import { createClient } from '@supabase/supabase-js';
import { logDbTarget } from './db-target.js';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VARIANTS = ['-sm', '-md', '-lg'];

const { values } = parseArgs({
    options: {
        notebook: { type: 'string' },
        price: { type: 'string' },
        digital: { type: 'string' },
        only: { type: 'string' },
        site: { type: 'string' }
    }
});

function usage(message) {
    console.error(`${message}\nUsage: npm run check-notebook -- --notebook <nb> [--price 20] [--digital 10] [--only 32-35] [--site <origin>]`);
    process.exit(1);
}

const notebook = values.notebook;
if (!notebook) usage('Missing --notebook.');

const cents = (flag) => {
    if (values[flag] === undefined) return null;
    const dollars = Number(values[flag]);
    if (!Number.isFinite(dollars) || dollars < 0) usage(`--${flag} needs a dollar amount.`);
    return Math.round(dollars * 100);
};
const priceCents = cents('price');
const digitalCents = cents('digital');

let only = null;
if (values.only !== undefined) {
    only = new Set();
    for (const part of values.only.split(',')) {
        const m = part.trim().match(/^(\d+)(?:-(\d+))?$/);
        if (!m || Number(m[2] ?? m[1]) < Number(m[1])) usage('--only needs drawing numbers such as 32-35 or 1-4,15.');
        for (let n = Number(m[1]); n <= Number(m[2] ?? m[1]); n++) only.add(n);
    }
}

const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY } = process.env;
if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
    console.error('Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY in environment.');
    process.exit(1);
}
const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
logDbTarget(SUPABASE_URL);
console.log(`Notebook: ${notebook}${only ? `  (prices checked for ${values.only})` : ''}\n`);

const problems = [];
const bad = (message) => problems.push(message);
const list = (slugs) => (slugs.length > 8 ? `${slugs.slice(0, 8).join(', ')} and ${slugs.length - 8} more` : slugs.join(', '));
const report = (label, ok, total, failed) =>
    console.log(`${ok === total ? 'ok  ' : 'FAIL'}  ${label}: ${ok}/${total}${failed?.length ? `  (${list(failed)})` : ''}`);

// ---------------------------------------------------------------- disk

const dir = path.join(ROOT, 'src/lib/assets/drawings', notebook);
if (!fs.existsSync(dir)) {
    console.error(`No such folder: ${dir}`);
    process.exit(1);
}
const files = fs.readdirSync(dir);
const slugs = [...new Set(files.map((f) => f.match(/^(.+_\d{2})\.(?:png|webp)$/)?.[1]).filter(Boolean))].sort();
const inScope = (slug) => !only || only.has(Number(slug.slice(-2)));
console.log(`Disk: ${slugs.length} drawing(s) in ${path.relative(ROOT, dir)}`);

const noVariants = slugs.filter((slug) => VARIANTS.some((v) => !files.includes(`${slug}${v}.webp`)));
if (noVariants.length) bad(`missing -sm/-md/-lg on disk (run standardize-images): ${list(noVariants)}`);
report('variants on disk', slugs.length - noVariants.length, slugs.length, noVariants);

// The crop manifest, when there is one, names every drawing the notebook has.
const manifestFile = path.join(ROOT, 'scripts/crops', `${notebook}.json`);
if (fs.existsSync(manifestFile)) {
    const sheets = JSON.parse(fs.readFileSync(manifestFile, 'utf8')).sheets.filter((s) => !s.skip);
    const expected = sheets.map((s) => `${notebook}_${String(s.n).padStart(2, '0')}`);
    const uncropped = expected.filter((slug) => !slugs.includes(slug));
    const unlisted = slugs.filter((slug) => !expected.includes(slug));
    if (uncropped.length) bad(`in the crop manifest but not on disk: ${list(uncropped)}`);
    if (unlisted.length) bad(`on disk but not in the crop manifest: ${list(unlisted)}`);
    report('crop manifest matches disk', expected.length - uncropped.length - unlisted.length, expected.length, [...uncropped, ...unlisted]);
}

// ---------------------------------------------------------------- database

const { data: rows, error } = await supabase
    .from('drawings')
    .select('slug, storage_url, price_cents, stripe_price_id, sold, reserved, digital_object_path, digital_stripe_price_id, digital_price_cents')
    .eq('notebook', notebook);
if (error) {
    console.error(`Could not read drawings: ${error.message}`);
    process.exit(1);
}
const bySlug = new Map(rows.map((r) => [r.slug, r]));

const noRow = slugs.filter((slug) => !bySlug.has(slug));
const noFile = rows.map((r) => r.slug).filter((slug) => !slugs.includes(slug));
if (noRow.length) bad(`on disk with no database row (run seed): ${list(noRow)}`);
if (noFile.length) bad(`database rows with no file on disk: ${list(noFile)}`);
report('database rows', slugs.length - noRow.length, slugs.length, noRow);

const scoped = slugs.filter((slug) => inScope(slug) && bySlug.has(slug)).map((slug) => bySlug.get(slug));
if (only && !scoped.length) bad(`--only ${values.only} matches no drawing`);

if (priceCents !== null) {
    const unsold = scoped.filter((r) => !r.sold);
    const wrong = unsold.filter((r) => r.price_cents !== priceCents || !r.stripe_price_id).map((r) => r.slug);
    if (wrong.length) bad(`original not at $${priceCents / 100}: ${list(wrong)}`);
    report(`original at $${priceCents / 100} (unsold)`, unsold.length - wrong.length, unsold.length, wrong);
}
if (digitalCents !== null) {
    const wrong = scoped
        .filter((r) => r.digital_price_cents !== digitalCents || (digitalCents > 0) !== Boolean(r.digital_stripe_price_id))
        .map((r) => r.slug);
    if (wrong.length) bad(`digital file not at $${digitalCents / 100}: ${list(wrong)}`);
    report(`digital file at $${digitalCents / 100}`, scoped.length - wrong.length, scoped.length, wrong);

    const noPath = scoped.filter((r) => r.digital_object_path !== `${notebook}/${r.slug}.png`).map((r) => r.slug);
    if (noPath.length) bad(`no master path (run upload-masters): ${list(noPath)}`);
    report('master path', scoped.length - noPath.length, scoped.length, noPath);
}
const held = rows.filter((r) => r.sold || r.reserved);
console.log(`      sold or reserved: ${held.length}${held.length ? `  (${list(held.map((r) => r.slug))})` : ''}`);

// ---------------------------------------------------------------- storage

async function each(items, limit, fn) {
    let next = 0;
    const worker = async () => {
        while (next < items.length) await fn(items[next++]);
    };
    await Promise.all(Array.from({ length: limit }, worker));
}

const stored = [];
for (const slug of slugs) {
    const row = bySlug.get(slug);
    if (!row) continue;
    for (const v of VARIANTS) {
        const local = path.join(dir, `${slug}${v}.webp`);
        if (fs.existsSync(local)) stored.push({ name: `${slug}${v}.webp`, local, url: row.storage_url.replace(/\.webp$/, `${v}.webp`) });
    }
}
const offStorage = [];
await each(stored, 8, async (f) => {
    try {
        const res = await fetch(f.url, { method: 'HEAD' });
        const size = Number(res.headers.get('content-length'));
        if (!res.ok) offStorage.push(`${f.name} (${res.status})`);
        else if (size !== fs.statSync(f.local).size) offStorage.push(`${f.name} (size differs)`);
    } catch (err) {
        offStorage.push(`${f.name} (${err.message})`);
    }
});
if (offStorage.length) bad(`storage does not match disk (run upload, with --force if a file changed): ${list(offStorage)}`);
report('images in storage, same size as disk', stored.length - offStorage.length, stored.length, offStorage);

// ---------------------------------------------------------------- site

if (values.site) {
    const origin = values.site.replace(/\/$/, '');
    const get = async (pathname) => {
        try {
            const res = await fetch(origin + pathname, { redirect: 'follow' });
            return { status: res.status, type: res.headers.get('content-type') ?? '', body: await res.text() };
        } catch (err) {
            return { status: 0, type: '', body: '', error: err.message };
        }
    };
    console.log(`\nSite: ${origin}`);

    const page = await get(`/drawing/${notebook}`);
    if (page.status !== 200) bad(`/drawing/${notebook} answered ${page.status || page.error}`);
    report(`/drawing/${notebook} loads`, page.status === 200 ? 1 : 0, 1);

    if (page.status === 200) {
        const absent = slugs.filter((slug) => !page.body.includes(`${slug}-`));
        if (absent.length) bad(`not on the notebook page: ${list(absent)}`);
        report('drawings on the page', slugs.length - absent.length, slugs.length, absent);

        // The master path is private: it must never reach a visitor.
        const data = await get(`/drawing/${notebook}/__data.json`);
        const leaks = [['page HTML', page.body], ['__data.json', data.body]]
            .filter(([, body]) => body.includes('digital_object_path') || slugs.some((slug) => body.includes(`${notebook}/${slug}.png`)))
            .map(([where]) => where);
        if (data.status !== 200) bad(`/drawing/${notebook}/__data.json answered ${data.status || data.error}, so the page data was not checked`);
        if (leaks.length) bad(`MASTER PATH LEAKED in ${leaks.join(' and ')}: stop and tell the owner`);
        report('no master path in page or page data', 2 - leaks.length, 2, leaks);
    }

    const og = await fetch(`${origin}/og/${notebook}.jpg`, { method: 'HEAD' }).catch(() => null);
    const ogOk = Boolean(og?.ok && (og.headers.get('content-type') ?? '').startsWith('image/jpeg'));
    if (!ogOk) bad(`/og/${notebook}.jpg is not served (on the live site it arrives with the deploy of main)`);
    report('link-preview image', ogOk ? 1 : 0, 1);
}

// ---------------------------------------------------------------- verdict

if (problems.length) {
    console.error(`\n${problems.length} problem(s):`);
    for (const p of problems) console.error(`  - ${p}`);
    process.exit(1);
}
console.log('\nAll checks passed.');
