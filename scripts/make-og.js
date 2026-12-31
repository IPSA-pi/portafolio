/**
 * Make a notebook's link-preview (Open Graph) image from one of its drawings.
 *
 * The whole sheet, 630 px tall, centred on a white 1200 x 630 canvas, saved as
 * a progressive JPG at static/og/<notebook>.jpg. JPG on purpose: social
 * crawlers handle it everywhere (see CLAUDE.md, "Static media").
 *
 * Usage:
 *   node scripts/make-og.js <drawing slug> [--force]
 *
 *   node scripts/make-og.js 261130_23          # writes static/og/261130.jpg
 *   node scripts/make-og.js 261130_07 --force  # replace the one already there
 *
 * The source is src/lib/assets/drawings/<notebook>/<slug>.png (or .webp).
 * Filesystem only: no env file, no database. The image goes live with the next
 * deploy of `main`, like everything else in static/.
 */

import sharp from 'sharp';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WIDTH = 1200;
const HEIGHT = 630;

const args = process.argv.slice(2);
const force = args.includes('--force');
const [slug, ...rest] = args.filter((a) => a !== '--force');
const match = slug?.match(/^(.+)_(\d{2})$/);
if (!match || rest.length) {
    console.error('Usage: node scripts/make-og.js <drawing slug> [--force]   e.g. 261130_23');
    process.exit(1);
}
const notebook = match[1];

const dir = path.join(ROOT, 'src/lib/assets/drawings', notebook);
const source = ['.png', '.webp'].map((ext) => path.join(dir, slug + ext)).find((f) => fs.existsSync(f));
if (!source) {
    console.error(`No source for ${slug}: looked for ${path.join(dir, slug)}.png and .webp`);
    process.exit(1);
}

const out = path.join(ROOT, 'static/og', `${notebook}.jpg`);
if (fs.existsSync(out) && !force) {
    console.error(`${out} already exists. Use --force to replace it.`);
    process.exit(1);
}

const sheet = await sharp(source).flatten({ background: '#ffffff' }).resize({ height: HEIGHT }).toBuffer();
const info = await sharp({ create: { width: WIDTH, height: HEIGHT, channels: 3, background: '#ffffff' } })
    .composite([{ input: sheet, gravity: 'centre' }])
    .jpeg({ quality: 85, progressive: true })
    .toFile(out);

console.log(`${out}  ${info.width} x ${info.height}  ${(info.size / 1024).toFixed(0)} kB  (from ${path.basename(source)})`);
