/**
 * Finish and upload the high-resolution PNG masters that back the digital copy.
 *
 * For each master it:
 *   1. flattens the (fully opaque) alpha channel away,
 *   2. converts to a named sRGB profile — scanners tend to embed an unnamed
 *      lcms profile that print shops then have to guess at,
 *   3. re-encodes losslessly at maximum compression (typically 7.7 MB -> 3.2 MB
 *      at identical pixels; the source files are written with weak compression),
 *   4. writes the finished PNG back to disk, next to the source in a `finished/`
 *      subdirectory — a local copy of exactly what was uploaded,
 *   5. uploads it to the PRIVATE Cloudflare R2 bucket (`wrangler r2 object put`),
 *      and only then
 *   6. records the object key on drawings.digital_object_path (object first,
 *      DB second, so a row never points at a missing object).
 *
 * The density tag is left exactly as scanned (600 DPI for 260619, 1200 DPI for
 * the later notebooks),
 * so a print dialog defaults to the drawing's real physical size. The buyer can
 * print any size they like; the tag only sets the default.
 *
 * The bucket is PRIVATE and the R2 key equals digital_object_path
 * (260619/260619_01.png). Nothing here ever writes a public URL — the app mints
 * time-limited /api/master/<token> links instead. Bucket by DB_LABEL (set in the
 * env file next to the credentials): dev -> drawings-masters-dev,
 * prod -> drawings-masters. Any other / missing label aborts before any write.
 * Uploads use the owner's `wrangler login` (no R2 S3 keys); wrangler is spawned
 * without a shell.
 *
 * Skip rule: a file is skipped when its row's digital_object_path already equals
 * the key (wrangler overwrites silently), unless --force.
 * --verify: after the run, `wrangler r2 object get --pipe` streams each key
 * handled in this run back (--pipe, bytes counted, nothing written to disk)
 * and compares the size to the finished PNG. Costs one download per file.
 *
 * Usage:
 *   npm run upload-masters -- --notebook 260619
 *   npm run upload-masters -- --notebook 260619 --dir /mnt/c/Users/me/scans
 *   npm run upload-masters -- --notebook 260619 --dry-run
 *   npm run upload-masters -- --notebook 260619 --force   # re-upload existing
 *   npm run upload-masters -- --notebook 260619 --verify  # check sizes in R2
 *
 * Sources are read from masters/<notebook>/ by default (gitignored). Files may
 * be named either <slug>.png (260619_01.png) or bare <NN>.png (01.png) — the
 * slug is derived from --notebook either way, so scans can be used where they
 * sit without a rename pass.
 *
 * Required env vars (.env.local):
 *   SUPABASE_URL
 *   SUPABASE_SERVICE_ROLE_KEY
 *   DB_LABEL   dev | prod: picks the bucket
 */

import { createClient } from '@supabase/supabase-js';
import { logDbTarget } from './db-target.js';
import sharp from 'sharp';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { execFile, spawn } from 'child_process';
import { promisify } from 'util';

const execFileP = promisify(execFile);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BUCKETS = { dev: 'drawings-masters-dev', prod: 'drawings-masters' };

const args = process.argv.slice(2);
const flag = (name) => {
    const i = args.indexOf(name);
    return i !== -1 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : null;
};
const DRY_RUN  = args.includes('--dry-run');
const FORCE    = args.includes('--force');
const VERIFY   = args.includes('--verify');
const NOTEBOOK = flag('--notebook');
const DIR      = flag('--dir');

if (!NOTEBOOK) {
    console.error('Missing --notebook. Usage: npm run upload-masters -- --notebook 260619');
    process.exit(1);
}

const sourceDir = DIR
    ? path.resolve(DIR)
    : path.resolve(__dirname, '..', 'masters', NOTEBOOK);

if (!fs.existsSync(sourceDir)) {
    console.error(`Source directory not found: ${sourceDir}`);
    process.exit(1);
}

const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY } = process.env;
if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
    console.error('Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY in environment.');
    process.exit(1);
}

// Never default to a bucket: an unknown or missing label aborts before any write.
const BUCKET = BUCKETS[(process.env.DB_LABEL ?? '').toLowerCase()];
if (!BUCKET) {
    console.error(`DB_LABEL must be "dev" or "prod" (got ${JSON.stringify(process.env.DB_LABEL ?? null)}). Aborting; nothing written.`);
    process.exit(1);
}

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
logDbTarget(SUPABASE_URL);
console.log(`R2 bucket: ${BUCKET}`);
console.log(`Notebook: ${NOTEBOOK}`);
console.log(`Sources:  ${sourceDir}`);
if (DRY_RUN) console.log('DRY RUN — nothing will be written or uploaded.\n');

// Accept <notebook>_<NN>.png or a bare <NN>.png; the slug comes from --notebook
// either way, so a folder of scans named 01.png works untouched.
const sources = [];
for (const file of fs.readdirSync(sourceDir).sort()) {
    if (!/\.png$/i.test(file)) continue;
    const base = path.basename(file, path.extname(file));
    const match = base.match(new RegExp(`^(?:${NOTEBOOK}_)?(\\d{2})$`));
    if (!match) {
        console.warn(`  skip (unrecognized name): ${file}`);
        continue;
    }
    sources.push({ file, slug: `${NOTEBOOK}_${match[1]}` });
}

if (sources.length === 0) {
    console.error(`\nNo usable masters in ${sourceDir}.`);
    process.exit(1);
}

console.log(`\nFound ${sources.length} masters\n`);

// Only touch rows that exist — a master with no drawing row is a naming
// mistake, and silently uploading it would leave an orphan in the bucket.
const { data: rows, error: rowsError } = await supabase
    .from('drawings')
    .select('slug, digital_object_path')
    .eq('notebook', NOTEBOOK);

if (rowsError) {
    console.error('Could not read drawings:', rowsError.message);
    process.exit(1);
}
const known = new Map((rows ?? []).map((r) => [r.slug, r.digital_object_path]));

const finishedDir = path.join(sourceDir, 'finished');
if (!DRY_RUN) fs.mkdirSync(finishedDir, { recursive: true });

// wrangler, no shell. The key is passed as one argv element, never interpolated.
const wrangler = (...a) => ['wrangler', ...a];
async function r2Put(key, filePath) {
    await execFileP('npx', wrangler('r2', 'object', 'put', `${BUCKET}/${key}`,
        '--file', filePath, '--content-type', 'image/png', '--remote'),
        { maxBuffer: 10 * 1048576 });
}
// Stream the object back with --pipe and count bytes (nothing touches disk).
function r2Size(key) {
    return new Promise((resolve, reject) => {
        const p = spawn('npx', wrangler('r2', 'object', 'get', `${BUCKET}/${key}`, '--remote', '--pipe'),
            { stdio: ['ignore', 'pipe', 'pipe'] });
        let n = 0, err = '';
        p.stdout.on('data', (c) => { n += c.length; });
        p.stderr.on('data', (c) => { err += c; });
        p.on('error', reject);
        p.on('close', (code) => code === 0 ? resolve(n) : reject(new Error(err.trim() || `exit ${code}`)));
    });
}

let done = 0, skipped = 0, failed = 0;
const uploaded = []; // { key, size } for --verify

for (const { file, slug } of sources) {
    if (!known.has(slug)) {
        console.warn(`  skip (no drawings row): ${slug}`);
        skipped++;
        continue;
    }

    const srcPath = path.join(sourceDir, file);
    const objectPath = `${NOTEBOOK}/${slug}.png`;

    if (known.get(slug) === objectPath && !FORCE) {
        console.log(`  skip (exists): ${objectPath} — use --force to replace`);
        skipped++;
        continue;
    }

    try {
        const finished = await sharp(srcPath)
            .removeAlpha()            // the scans are opaque; the channel is dead weight
            .withIccProfile('srgb')   // name the profile instead of the scanner's unnamed one
            .withMetadata()           // keep the density tag exactly as scanned
            .png({ compressionLevel: 9, effort: 10 })
            .toBuffer();

        const before = fs.statSync(srcPath).size;
        const mb = (n) => (n / 1048576).toFixed(2);

        if (DRY_RUN) {
            console.log(`  would upload ${objectPath}  ${mb(before)}MB -> ${mb(finished.length)}MB`);
            done++;
            continue;
        }

        fs.writeFileSync(path.join(finishedDir, `${slug}.png`), finished);

        // Object first; a wrangler failure throws and leaves the row untouched.
        await r2Put(objectPath, path.join(finishedDir, `${slug}.png`));

        const { error: updateError } = await supabase
            .from('drawings')
            .update({ digital_object_path: objectPath })
            .eq('slug', slug);

        if (updateError) throw new Error(`row update: ${updateError.message}`);

        console.log(`  OK: ${objectPath}  ${mb(before)}MB -> ${mb(finished.length)}MB`);
        uploaded.push({ key: objectPath, size: finished.length });
        done++;
    } catch (e) {
        console.error(`  FAIL: ${slug} — ${e.message}`);
        failed++;
    }
}

console.log(`\n${DRY_RUN ? 'Would process' : 'Uploaded'}: ${done}  Skipped: ${skipped}  Failed: ${failed}`);
if (!DRY_RUN && done > 0) {
    console.log(`Finished PNGs written to ${finishedDir}`);
}

let mismatched = 0;
if (VERIFY && !DRY_RUN && uploaded.length > 0) {
    console.log(`\nVerifying ${uploaded.length} objects in ${BUCKET}…`);
    for (const { key, size } of uploaded) {
        try {
            const got = await r2Size(key);
            if (got === size) console.log(`  verified: ${key}  ${size} bytes`);
            else { console.error(`  MISMATCH: ${key} — expected ${size}, R2 has ${got}`); mismatched++; }
        } catch (e) {
            console.error(`  MISMATCH: ${key} — ${e.message}`);
            mismatched++;
        }
    }
    console.log(`Verify mismatches: ${mismatched}`);
}
if (failed > 0 || mismatched > 0) process.exit(1);
