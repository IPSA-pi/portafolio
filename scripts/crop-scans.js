/**
 * Cut the loose sheets out of multi-sheet scans, one fixed-size PNG per drawing.
 *
 * Every crop is the whole sheet, straightened and centred on one canvas, so all
 * files of a notebook have exactly the same size. Torn edge and rounded corners
 * stay in. The manifest (JSON) says where each sheet is:
 *
 *   { "notebook": "260909", "scanDir": "<abs path>",
 *     "outDir": "src/lib/assets/drawings/260909",
 *     "canvas": { "width": 3840, "height": 6240 },
 *     "sheets": [ { "n": 1, "scan": "260909_1-4.png", "cx": 2035, "cy": 3310, "angle": 0.0 } ] }
 *
 *   cx, cy   centre of the paper in scan pixels
 *   angle    degrees the crop is rotated clockwise to make the ruled lines square
 *   turn     optional, 0|90|180|270: clockwise quarter-turn after the deskew
 *   skip     optional, true: not part of the notebook (greyed, never written)
 *
 * Usage:
 *   node scripts/crop-scans.js <manifest.json> [scan.png ...] [--detect]
 *                              [--preview <out.jpg>] [--write] [--force]
 *                              [--only <numbers>] [--jobs <n>]
 *
 *   --detect    propose cx, cy, angle (and turn, for new sheets) for the scans
 *               named on the command line; with none named, for every scan
 *               already in the manifest. Hand-set n, turn and skip survive.
 *               Never writes a PNG.
 *   --preview   contact sheet of the crops; the frame is the canvas border.
 *   --write     write <outDir>/<notebook>_<NN>.png (--force to overwrite).
 *   --only      limit --preview and --write to these drawing numbers
 *               ("32-35", "15", "1-4,15"): adding to a notebook, or redoing one.
 *   --jobs      scans handled at once by --detect and --write (default 4).
 *               Each one holds a whole scan in memory.
 *
 * Numbers come from the scan's file name when it ends in _<a>-<b> or _<a>
 * (261130_13-16.png holds drawings 13 to 16), in reading order: top left, top
 * right, bottom left, bottom right. A count that differs from the name is
 * reported and the run exits 2: the numbers are then a guess to be checked.
 * Other names get the lowest unused numbers.
 *
 * Detection is a proposal: look at the preview before writing.
 * Sheet size is 3 x 5 in at the scan's own DPI. No env file, no database.
 */

import sharp from 'sharp';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';

const SELF = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(SELF), '..');

const SHEET_IN = { width: 3, height: 5 };
const CANVAS_IN = { width: 3.2, height: 5.2 }; // default canvas of a new manifest
const DETECT_DPI = 150; // detection runs on a copy this fine
const PREVIEW_WIDTH = 480;

const USAGE = `Usage: node scripts/crop-scans.js <manifest.json> [scan.png ...] [--detect] [--preview <out.jpg>] [--write] [--force] [--only <numbers>] [--jobs <n>]

  --detect          find the sheets and write the proposal into the manifest
                    (the scans named, or every scan in the manifest if none)
  --preview <jpg>   contact sheet of the crops
  --write           write the PNGs to the manifest's outDir
  --force           let --write overwrite existing files
  --only <numbers>  limit --preview and --write to these drawings: 32-35 or 1-4,15
  --jobs <n>        scans handled at once by --detect and --write (default 4)`;

function fail(message) {
    console.error(message);
    process.exit(1);
}

// ---------------------------------------------------------------- arguments

/** "32-35" or "1-4,15" as a set of drawing numbers; null if it is not that. */
function parseNumbers(text) {
    const numbers = new Set();
    for (const part of String(text ?? '').split(',')) {
        const m = part.trim().match(/^(\d+)(?:-(\d+))?$/);
        if (!m) return null;
        const from = Number(m[1]);
        const to = Number(m[2] ?? m[1]);
        if (from < 1 || to < from) return null;
        for (let n = from; n <= to; n++) numbers.add(n);
    }
    return numbers.size ? numbers : null;
}

function parseArgs(argv) {
    const opts = {
        manifest: null, scans: [], detect: false, preview: null, write: false, force: false,
        only: null, onlyText: null, jobs: Math.min(4, os.cpus().length),
        childDetect: null, childWrite: null
    };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--detect') opts.detect = true;
        else if (a === '--write') opts.write = true;
        else if (a === '--force') opts.force = true;
        // Internal: one scan per child process, started by --detect and --write.
        else if (a === '--child-detect') opts.childDetect = argv[++i];
        else if (a === '--child-write') opts.childWrite = argv[++i];
        else if (a === '--only') {
            opts.onlyText = argv[++i];
            opts.only = parseNumbers(opts.onlyText);
            if (!opts.only) fail(`--only needs drawing numbers such as 32-35 or 1-4,15.\n\n${USAGE}`);
        } else if (a === '--jobs') {
            opts.jobs = Number(argv[++i]);
            if (!Number.isInteger(opts.jobs) || opts.jobs < 1) fail(`--jobs needs a whole number of 1 or more.\n\n${USAGE}`);
        } else if (a === '--preview') {
            opts.preview = argv[++i];
            if (!opts.preview || opts.preview.startsWith('--')) fail(`--preview needs an output path.\n\n${USAGE}`);
        } else if (a.startsWith('--')) fail(`Unknown flag: ${a}\n\n${USAGE}`);
        else if (!opts.manifest) opts.manifest = a;
        else opts.scans.push(a);
    }
    if (opts.childDetect) return opts;
    if (!opts.manifest || !(opts.detect || opts.preview || opts.write || opts.childWrite)) fail(USAGE);
    // Detection is a proposal: it must be looked at before anything is written.
    if (opts.detect && opts.write) {
        fail(`--detect and --write cannot be combined: detect, check the preview, then write.\n\n${USAGE}`);
    }
    if (opts.scans.length && !opts.detect) fail(`Scan arguments are only used with --detect.\n\n${USAGE}`);
    return opts;
}

// ---------------------------------------------------------------- scans

/** Decode a scan once, as 8-bit sRGB without alpha, keeping its density. */
async function loadScan(file) {
    if (!fs.existsSync(file)) fail(`Scan not found: ${file}`);
    const { density } = await sharp(file).metadata();
    if (!density) fail(`${file} has no density tag, so the sheet size in pixels is unknown.`);
    const { data, info } = await sharp(file)
        .flatten({ background: '#ffffff' })
        .toColourspace('srgb')
        .raw()
        .toBuffer({ resolveWithObject: true });
    return { data, width: info.width, height: info.height, dpi: density };
}

const fromRaw = (img) => sharp(img.data, { raw: { width: img.width, height: img.height, channels: 3 } });

async function resizeScan(img, width) {
    const { data, info } = await fromRaw(img)
        .resize({ width: Math.round(width) })
        .raw()
        .toBuffer({ resolveWithObject: true });
    return { data, width: info.width, height: info.height, dpi: img.dpi };
}

// ---------------------------------------------------------------- geometry

const rad = (deg) => (deg * Math.PI) / 180;

/** Rotate a point clockwise on screen (y points down). */
function rotate(x, y, deg) {
    const c = Math.cos(rad(deg));
    const s = Math.sin(rad(deg));
    return [x * c - y * s, x * s + y * c];
}

const rotationOf = (sheet) => sheet.angle + (sheet.turn ?? 0);

/** Is a scan point on this sheet's paper (grown by `pad` px)? */
function onSheet(sheet, x, y, dpi, pad) {
    const [u, v] = rotate(x - sheet.cx, y - sheet.cy, rotationOf(sheet));
    return (
        Math.abs(u) <= (SHEET_IN.width * dpi) / 2 + pad &&
        Math.abs(v) <= (SHEET_IN.height * dpi) / 2 + pad
    );
}

// ---------------------------------------------------------------- lid colour

/** Median colour of the flattest half-inch patch that no sheet covers. */
function lidColour(img, sheets, dpi) {
    const scale = img.dpi / dpi; // img may be a reduced copy; sheets are full size
    const size = Math.max(8, Math.round(dpi * scale * 0.5));
    let best = null;
    for (let y0 = 0; y0 + size <= img.height; y0 += size) {
        for (let x0 = 0; x0 + size <= img.width; x0 += size) {
            const covered = [0, 0.5, 1].some((fx) =>
                [0, 0.5, 1].some((fy) =>
                    sheets.some((s) =>
                        onSheet(s, (x0 + fx * size) / scale, (y0 + fy * size) / scale, dpi, dpi * 0.15)
                    )
                )
            );
            if (covered) continue;
            const channels = [[], [], []];
            for (let y = y0; y < y0 + size; y += 2) {
                for (let x = x0; x < x0 + size; x += 2) {
                    const i = (y * img.width + x) * 3;
                    for (let c = 0; c < 3; c++) channels[c].push(img.data[i + c]);
                }
            }
            channels.forEach((v) => v.sort((a, b) => a - b));
            const spread = channels.reduce(
                (sum, v) => sum + v[Math.floor(v.length * 0.98)] - v[Math.floor(v.length * 0.02)],
                0
            );
            const median = channels.map((v) => v[v.length >> 1]);
            const brightness = median[0] + median[1] + median[2];
            // Flattest first; brightness breaks ties. A dark patch is not the lid.
            const score = brightness - spread * 4;
            if (brightness > 600 && (!best || score > best.score)) best = { score, median };
        }
    }
    const [r, g, b] = best ? best.median : [255, 255, 255];
    return { r, g, b };
}

// ---------------------------------------------------------------- cropping

/**
 * Cut one canvas out of a scan. `scale` maps full-scan coordinates to `img`
 * (1 for the real crop, smaller for the preview). Returns raw RGB.
 */
async function cropSheet(img, sheet, sheets, canvas, lid, scale) {
    const width = Math.round(canvas.width * scale);
    const height = Math.round(canvas.height * scale);
    const cx = Math.round(sheet.cx * scale);
    const cy = Math.round(sheet.cy * scale);

    // A square around the centre that still covers the canvas once rotated.
    const half = Math.ceil(Math.hypot(width, height) / 2) + 4;
    const left = Math.max(0, cx - half);
    const top = Math.max(0, cy - half);
    const right = Math.min(img.width, cx + half);
    const bottom = Math.min(img.height, cy + half);
    const square = await fromRaw(img)
        .extract({ left, top, width: right - left, height: bottom - top })
        .extend({
            left: left - (cx - half),
            top: top - (cy - half),
            right: cx + half - right,
            bottom: cy + half - bottom,
            background: lid
        })
        .raw()
        .toBuffer();

    const turned = await sharp(square, { raw: { width: half * 2, height: half * 2, channels: 3 } })
        .rotate(rotationOf(sheet), { background: lid })
        .raw()
        .toBuffer({ resolveWithObject: true });

    const out = await sharp(turned.data, {
        raw: { width: turned.info.width, height: turned.info.height, channels: 3 }
    })
        .extract({
            left: Math.round((turned.info.width - width) / 2),
            top: Math.round((turned.info.height - height) / 2),
            width,
            height
        })
        .raw()
        .toBuffer();

    blankNeighbours(out, width, height, sheet, sheets, img.dpi, scale, lid);
    return { data: out, width, height };
}

/** Paint the lid colour over any part of a neighbouring sheet inside the canvas. */
function blankNeighbours(data, width, height, sheet, sheets, dpi, scale, lid) {
    const reach = Math.hypot(width, height) / scale + Math.hypot(SHEET_IN.width, SHEET_IN.height) * dpi;
    const near = sheets.filter(
        (s) =>
            s !== sheet &&
            s.scan === sheet.scan &&
            Math.hypot(s.cx - sheet.cx, s.cy - sheet.cy) < reach / 2
    );
    if (!near.length) return;
    const margin = dpi * 0.01;
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const [dx, dy] = rotate(
                (x + 0.5 - width / 2) / scale,
                (y + 0.5 - height / 2) / scale,
                -rotationOf(sheet)
            );
            const sx = sheet.cx + dx;
            const sy = sheet.cy + dy;
            // The perforated (left) side can fall short of 3 in, so a close neighbour
            // may show just inside it: that band is not protected.
            const u = rotate(dx, dy, rotationOf(sheet))[0];
            if (u > -(SHEET_IN.width / 2 - 0.1) * dpi && onSheet(sheet, sx, sy, dpi, margin)) continue;
            if (!near.some((s) => onSheet(s, sx, sy, dpi, margin))) continue;
            const i = (y * width + x) * 3;
            data[i] = lid.r;
            data[i + 1] = lid.g;
            data[i + 2] = lid.b;
        }
    }
}

// ---------------------------------------------------------------- detection

/** Darkest channel per pixel: blue and red ink both show against white. */
function minChannel(img) {
    const out = new Uint8Array(img.width * img.height);
    for (let i = 0; i < out.length; i++) {
        out[i] = Math.min(img.data[i * 3], img.data[i * 3 + 1], img.data[i * 3 + 2]);
    }
    return out;
}

function transpose(gray, width, height) {
    const out = new Uint8Array(gray.length);
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) out[x * height + y] = gray[y * width + x];
    }
    return out;
}

/** Long thin dark runs that are close to horizontal: pieces of ruled lines. */
function lineSegments(gray, width, height) {
    const dark = new Uint8Array(gray.length);
    for (let y = 3; y < height - 3; y++) {
        for (let x = 0; x < width; x++) {
            const i = y * width + x;
            if (Math.min(gray[i - 3 * width], gray[i + 3 * width]) - gray[i] > 10) dark[i] = 1;
        }
    }

    // Keep only pixels inside a near-horizontal stroke, so that the torn edge and
    // hatching cannot chain one ruled line to the next.
    const reach = Math.round(DETECT_DPI * 0.04);
    const mask = new Uint8Array(gray.length);
    for (let y = 1; y < height - 1; y++) {
        for (let x = reach; x < width - reach; x++) {
            const i = y * width + x;
            if (!dark[i]) continue;
            let columns = 0;
            for (let j = i - reach; j <= i + reach; j++) {
                if (dark[j - width] || dark[j] || dark[j + width]) columns++;
            }
            if (columns > reach * 1.6) mask[i] = 1;
        }
    }

    const parent = new Int32Array(gray.length).map((_, i) => i);
    const find = (i) => {
        while (parent[i] !== i) i = parent[i] = parent[parent[i]];
        return i;
    };
    const gap = Math.round(DETECT_DPI * 0.04);
    for (let y = 1; y < height - 1; y++) {
        for (let x = 0; x < width; x++) {
            const i = y * width + x;
            if (!mask[i]) continue;
            for (let dx = 1; dx <= gap && x + dx < width; dx++) {
                for (let dy = -1; dy <= 1; dy++) {
                    const j = i + dy * width + dx;
                    if (mask[j]) parent[find(j)] = find(i);
                }
            }
        }
    }

    const found = new Map();
    for (let i = 0; i < mask.length; i++) {
        if (!mask[i]) continue;
        const root = find(i);
        if (!found.has(root)) found.set(root, []);
        found.get(root).push([i % width, Math.floor(i / width)]);
    }

    const segments = [];
    for (const points of found.values()) {
        let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity, sy = 0;
        for (const [x, y] of points) {
            x0 = Math.min(x0, x);
            x1 = Math.max(x1, x);
            y0 = Math.min(y0, y);
            y1 = Math.max(y1, y);
            sy += y;
        }
        const length = x1 - x0 + 1;
        if (length < DETECT_DPI * 0.5) continue;
        if (y1 - y0 > length * 0.07 + 3 || points.length > length * 4) continue;
        segments.push({ points, x0, x1, y: sy / points.length });
    }
    return segments;
}

/** Group parallel segments that belong to the same ruled page. */
function groupSegments(segments) {
    const parent = segments.map((_, i) => i);
    const find = (i) => {
        while (parent[i] !== i) i = parent[i] = parent[parent[i]];
        return i;
    };
    for (let i = 0; i < segments.length; i++) {
        for (let j = i + 1; j < segments.length; j++) {
            const a = segments[i];
            const b = segments[j];
            const overlap = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0);
            const apart = Math.abs(a.y - b.y);
            const stacked = overlap > DETECT_DPI * 0.3 && apart < DETECT_DPI * 0.7;
            const inLine = overlap > -DETECT_DPI * 0.1 && apart < DETECT_DPI * 0.04;
            if (stacked || inLine) parent[find(j)] = find(i);
        }
    }
    const groups = new Map();
    segments.forEach((s, i) => {
        const root = find(i);
        if (!groups.has(root)) groups.set(root, []);
        groups.get(root).push(s);
    });

    return [...groups.values()].filter((group) => {
        const width = Math.max(...group.map((s) => s.x1)) - Math.min(...group.map((s) => s.x0));
        const height = Math.max(...group.map((s) => s.y)) - Math.min(...group.map((s) => s.y));
        return group.length >= 6 && width > DETECT_DPI * 1.5 && height > DETECT_DPI * 1.5;
    });
}

/** The rotation that collapses the lines into the sharpest rows. */
function deskewAngle(points) {
    let best = { score: -1, angle: 0 };
    for (let step = -100; step <= 100; step++) {
        const angle = step * 0.05;
        const s = Math.sin(rad(angle));
        const c = Math.cos(rad(angle));
        const rows = new Map();
        for (const [x, y] of points) {
            const v = Math.round(x * s + y * c);
            rows.set(v, (rows.get(v) ?? 0) + 1);
        }
        let score = 0;
        for (const n of rows.values()) score += n * n;
        if (score > best.score) best = { score, angle };
    }
    return best.angle;
}

const percentile = (values, p) => {
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.round((sorted.length - 1) * p)];
};

/**
 * Turn one group of ruled-line segments into a sheet: centre, tilt, turn.
 * The paper's edge and the punched holes are grey shadows, unlike the blue
 * ruled lines and the ink, so only near-neutral pixels are read for them.
 */
function fitSheet(group, sideways, small) {
    // Segments of a transposed image come back to scan coordinates here.
    const scanPoints = group.flatMap((s) => (sideways ? s.points.map(([x, y]) => [y, x]) : s.points));
    const baseTurn = sideways ? 90 : 0;
    const angle = deskewAngle(scanPoints.map(([x, y]) => rotate(x, y, baseTurn)));
    let turn = baseTurn;

    // How grey-dark the pixel at (u, v) in the sheet's own frame is.
    const shadow = (u, v) => {
        const [x, y] = rotate(u, v, -(angle + turn));
        const px = Math.round(x);
        const py = Math.round(y);
        if (px < 0 || py < 0 || px >= small.width || py >= small.height) return 0;
        const i = (py * small.width + px) * 3;
        const low = Math.min(small.data[i], small.data[i + 1], small.data[i + 2]);
        const high = Math.max(small.data[i], small.data[i + 1], small.data[i + 2]);
        return high - low < 8 ? 255 - low : 0;
    };

    const sheetW = SHEET_IN.width * DETECT_DPI;
    const sheetH = SHEET_IN.height * DETECT_DPI;

    const measure = () => {
        // Rows of the ruled block, each with its full extent.
        const points = scanPoints.map(([x, y]) => rotate(x, y, angle + turn)).sort((a, b) => a[1] - b[1]);
        const rows = [];
        for (const [u, v] of points) {
            let row = rows[rows.length - 1];
            if (!row || v - row.last > 3) rows.push((row = { first: v, last: v, us: [] }));
            row.last = v;
            row.us.push(u);
        }
        const lines = rows
            .map((r) => ({ v: (r.first + r.last) / 2, u0: Math.min(...r.us), u1: Math.max(...r.us), n: r.us.length }))
            .filter((r) => r.n > sheetW * 0.3);
        return {
            u0: percentile(lines.map((l) => l.u0), 0.15),
            u1: percentile(lines.map((l) => l.u1), 0.85),
            first: lines[0].v,
            last: lines[lines.length - 1].v,
            rows: lines.map((l) => l.v)
        };
    };
    let m = measure();

    // The torn, punched edge is the page's left. If the holes are on the right, flip.
    const holes = (end, inward) => {
        let count = 0;
        for (let d = DETECT_DPI * 0.06; d <= DETECT_DPI * 0.2; d++) {
            for (let v = m.first; v <= m.last; v++) {
                // Between the ruled lines only: their soft fringes read as grey.
                if (m.rows.every((row) => Math.abs(row - v) > 5) && shadow(end + d * inward, v) >= 8) count++;
            }
        }
        return count;
    };
    if (holes(m.u1, -1) > holes(m.u0, 1)) {
        turn = (turn + 180) % 360;
        m = measure();
    }

    // Centre of the sheet for the current orientation.
    const locate = () => {
        // Width: between the line ends, unless one side fell short (torn edge).
        let u = (m.u0 + m.u1) / 2;
        if (m.u1 - m.u0 < sheetW * 0.97) u = m.u1 - sheetW / 2;

        // Height: slide the sheet's two ends, a fixed distance apart, to where the
        // paper's edge shadows are. The ruled block says roughly where to look.
        const from = m.u0 + DETECT_DPI * 0.4;
        const to = m.u1 - DETECT_DPI * 0.4;
        const coverage = (v) => {
            let hits = 0;
            let total = 0;
            for (let x = from; x <= to; x++) {
                total++;
                if (shadow(x, v) >= 4) hits++;
            }
            return hits / total;
        };
        const slack = Math.round(DETECT_DPI * 0.04);
        const edgeNear = (v) => {
            let best = { v, coverage: 0 };
            for (let d = -slack; d <= slack; d++) {
                const c = coverage(v + d);
                if (c > best.coverage) best = { v: v + d, coverage: c };
            }
            return best;
        };

        const guess = (m.first + m.last) / 2 - DETECT_DPI * 0.22;
        let best = { score: -Infinity };
        for (let c = guess - DETECT_DPI * 0.6; c <= guess + DETECT_DPI * 0.6; c += 2) {
            const top = edgeNear(c - sheetH / 2);
            const bottom = edgeNear(c + sheetH / 2);
            // A mild pull towards the guess settles near-ties.
            const score = top.coverage + bottom.coverage - (Math.abs(c - guess) / DETECT_DPI) * 0.3;
            if (score > best.score) best = { score, top, bottom };
        }
        const found = [
            [best.top, sheetH / 2],
            [best.bottom, -sheetH / 2]
        ].filter(([edge]) => edge.coverage > 0.35);
        const weight = found.reduce((sum, [edge]) => sum + edge.coverage, 0);
        const v = found.length
            ? found.reduce((sum, [edge, offset]) => sum + (edge.v + offset) * edge.coverage, 0) / weight
            : guess;

        // The right edge is cut clean, so its shadow beats the line ends.
        let edge = { coverage: 0.35 };
        for (let x = m.u1 - DETECT_DPI * 0.04; x <= m.u1 + DETECT_DPI * 0.2; x++) {
            let hits = 0;
            let total = 0;
            for (let y = v - sheetH * 0.4; y <= v + sheetH * 0.4; y++) {
                total++;
                if (shadow(x, y) >= 4) hits++;
            }
            if (hits / total > edge.coverage) edge = { x, coverage: hits / total };
        }
        if (edge.x !== undefined) u = edge.x - sheetW / 2;

        return { u, v, sure: found.length > 0 };
    };
    let at = locate();

    // The blank margin above the first line is much deeper than the one below the
    // last. When the ruling shows that plainly upside down, it overrules the holes.
    const top = m.first - (at.v - sheetH / 2);
    const bottom = at.v + sheetH / 2 - m.last;
    if (bottom - top > DETECT_DPI * 0.3 && bottom - top < DETECT_DPI * 0.8) {
        turn = (turn + 180) % 360;
        m = measure();
        at = locate();
    }
    const { u, v, sure } = at;

    const [cx, cy] = rotate(u, v, -(angle + turn));
    return { cx, cy, angle, turn, sure };
}

async function detectSheets(img) {
    const factor = img.dpi / DETECT_DPI;
    const small = await resizeScan(img, img.width / factor);
    const { width, height } = small;
    const gray = minChannel(small);

    const candidates = [];
    for (const sideways of [false, true]) {
        const segments = sideways
            ? lineSegments(transpose(gray, width, height), height, width)
            : lineSegments(gray, width, height);
        // Ruled lines are coloured. The paper's edge shadows are grey, and taking them
        // for lines would join two sheets that lie close together.
        const ruled = segments.filter((segment) => {
            const blue = segment.points.filter(([x, y]) => {
                const i = (sideways ? x * width + y : y * width + x) * 3;
                const [r, g, b] = small.data.subarray(i, i + 3);
                return Math.max(r, g, b) - Math.min(r, g, b) > 12;
            });
            return blue.length > segment.points.length * 0.5;
        });
        for (const group of groupSegments(ruled)) {
            const weight = group.reduce((sum, s) => sum + s.points.length, 0);
            candidates.push({ ...fitSheet(group, sideways, small), weight });
        }
    }

    // Two candidates on top of each other are one sheet: keep the stronger.
    const sheets = [];
    for (const c of candidates.sort((a, b) => b.weight - a.weight)) {
        if (sheets.every((s) => Math.hypot(s.cx - c.cx, s.cy - c.cy) > DETECT_DPI * 2)) sheets.push(c);
    }

    // Reading order: rows top to bottom, left to right within a row.
    sheets.sort((a, b) => a.cy - b.cy);
    const rows = [];
    for (const s of sheets) {
        const row = rows[rows.length - 1];
        if (row && s.cy - row[0].cy < DETECT_DPI * 2.5) row.push(s);
        else rows.push([s]);
    }
    // Reading order is also the order the owner lays sheets on the scanner.
    return rows
        .flatMap((row) => row.sort((a, b) => a.cx - b.cx))
        .map((s) => ({
            cx: Math.round(s.cx * factor),
            cy: Math.round(s.cy * factor),
            angle: Math.round(s.angle * 100) / 100,
            turn: s.turn,
            sure: s.sure
        }));
}

/** Drawing numbers a scan's file name promises: 261130_13-16.png -> [13, 14, 15, 16]. */
function numbersInName(scan) {
    const m = path.basename(scan).match(/_(\d+)(?:-(\d+))?\.[^.]+$/);
    if (!m) return null;
    const from = Number(m[1]);
    const to = Number(m[2] ?? m[1]);
    if (from < 1 || to < from || to - from > 11) return null;
    return Array.from({ length: to - from + 1 }, (_, i) => from + i);
}

/**
 * Merge a fresh detection into the manifest, keeping what a human set.
 * `found` is in reading order. Returns false when the scan's file name promises
 * a different number of sheets than the manifest now holds for it.
 */
function mergeSheets(manifest, scan, found, img) {
    const { dpi } = img;
    const old = manifest.sheets.filter((s) => s.scan === scan);
    const claimed = new Set();
    const used = new Set(manifest.sheets.map((s) => s.n));
    const names = numbersInName(scan);

    if (names) {
        const taken = manifest.sheets.filter((s) => s.scan !== scan && !s.skip && names.includes(s.n));
        if (taken.length) {
            fail(
                `${scan} is named for ${names.length > 1 ? `drawings ${names[0]}-${names[names.length - 1]}` : `drawing ${names[0]}`}, but ` +
                    taken.map((s) => `${s.n} is already on ${s.scan}`).join(', ') +
                    '. Rename the scan or fix the manifest. Nothing was saved.'
            );
        }
    }

    const matches = found.map(({ sure, ...f }) => {
        const match = old.find((s) => !claimed.has(s) && Math.hypot(s.cx - f.cx, s.cy - f.cy) < dpi * 1.5);
        if (match) claimed.add(match);
        return { f, sure, match };
    });
    const fresh = matches.filter((m) => !m.match);

    // Numbers for the new sheets. With four to a scan and one missed, the
    // quarter a sheet lies in still says which of the four it is.
    const quarter = (f) => (f.cy > img.height / 2 ? 2 : 0) + (f.cx > img.width / 2 ? 1 : 0);
    const byQuarter =
        names?.length === 4 &&
        !old.length &&
        fresh.length < 4 &&
        new Set(fresh.map((m) => quarter(m.f))).size === fresh.length;
    const open = names?.filter((n) => !old.some((s) => s.n === n)) ?? [];
    const lowestUnused = () => {
        let n = 1;
        while (used.has(n) || names?.includes(n)) n++;
        return n;
    };
    fresh.forEach((m, i) => {
        m.n = byQuarter ? names[quarter(m.f)] : (open[i] ?? lowestUnused());
        used.add(m.n);
    });

    const added = [];
    for (const { f, sure, match, n } of matches) {
        let entry;
        if (match) {
            // A kept turn keeps the angle meaningful: angle is relative to any quarter-turn.
            Object.assign(match, { cx: f.cx, cy: f.cy, angle: f.angle });
            entry = match;
        } else {
            entry = { n, scan, cx: f.cx, cy: f.cy, angle: f.angle, ...(f.turn ? { turn: f.turn } : {}) };
            added.push(entry);
        }
        console.log(
            `  ${String(entry.n).padStart(2, '0')}  ${scan}  cx ${f.cx}  cy ${f.cy}  angle ${f.angle}` +
                (entry.turn ? `  turn ${entry.turn}` : '') +
                (sure ? '' : '  (no paper edge found: check the height)')
        );
    }
    for (const s of old) {
        if (!claimed.has(s)) console.warn(`  ${s.n}: not found this time, entry left as it was`);
    }
    manifest.sheets.push(...added);

    if (!names) return true;
    const held = manifest.sheets.filter((s) => s.scan === scan && !s.skip);
    if (held.length === names.length && names.every((n) => held.some((s) => s.n === n))) return true;
    const missing = names.filter((n) => !held.some((s) => s.n === n));
    const extra = held.filter((s) => !names.includes(s.n)).map((s) => s.n);
    console.warn(
        `  COUNT MISMATCH: the file name says ${names.length} sheet(s), ${held.length} found.` +
            (missing.length ? ` No sheet for ${missing.join(', ')}.` : '') +
            (extra.length ? ` Not in the name: ${extra.join(', ')}.` : '') +
            (byQuarter ? ' Numbered by position on the scan.' : ' Check every number on this scan.')
    );
    return false;
}

// ---------------------------------------------------------------- manifest

const naturally = (a, b) => a.localeCompare(b, 'en', { numeric: true, sensitivity: 'base' });

function readManifest(opts) {
    if (fs.existsSync(opts.manifest)) {
        const manifest = JSON.parse(fs.readFileSync(opts.manifest, 'utf8'));
        manifest.sheets ??= [];
        return manifest;
    }
    if (!opts.detect || !opts.scans.length) {
        fail(`Manifest not found: ${opts.manifest} (create one with --detect and at least one scan path).`);
    }
    const notebook = path.basename(opts.manifest, '.json');
    return {
        notebook,
        scanDir: path.resolve(path.dirname(opts.scans[0])),
        outDir: `src/lib/assets/drawings/${notebook}`,
        sheets: []
    };
}

function validate(manifest, needCanvas) {
    for (const key of ['notebook', 'scanDir', 'outDir']) {
        if (!manifest[key]) fail(`Manifest is missing "${key}".`);
    }
    if (needCanvas) {
        const { width, height } = manifest.canvas ?? {};
        if (!(Number.isInteger(width) && Number.isInteger(height) && width > 0 && height > width)) {
            fail('Manifest "canvas" must be a portrait { width, height } in whole pixels.');
        }
    }
    const seen = new Set();
    for (const s of manifest.sheets) {
        if (!Number.isInteger(s.n) || s.n < 1) fail(`Sheet number must be a positive integer: ${JSON.stringify(s)}`);
        if (!s.scan || ![s.cx, s.cy, s.angle].every(Number.isFinite)) fail(`Sheet ${s.n} needs scan, cx, cy and angle.`);
        if (![0, 90, 180, 270].includes(s.turn ?? 0)) fail(`Sheet ${s.n}: turn must be 0, 90, 180 or 270.`);
        // A skipped sheet makes no file, so its number cannot collide.
        if (s.skip) continue;
        if (seen.has(s.n)) fail(`Two sheets are numbered ${s.n}.`);
        seen.add(s.n);
    }
}

function saveManifest(file, manifest) {
    const sheets = manifest.sheets.map((s) => `    ${JSON.stringify(s).replace(/([,:])/g, '$1 ').replace('{', '{ ').replace('}', ' }')}`);
    const head = JSON.stringify({ ...manifest, sheets: [] }, null, 2);
    fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
    fs.writeFileSync(file, head.replace('"sheets": []', () => `"sheets": [\n${sheets.join(',\n')}\n  ]`) + '\n');
}

/** Scans holding at least one sheet that `wanted` accepts, in natural order. */
const scansOf = (manifest, wanted) =>
    [...new Set(manifest.sheets.filter(wanted).map((s) => s.scan))].sort(naturally);

/**
 * Run `fn` once per scan that holds a wanted sheet, decoding each scan once.
 * `fn` gets every sheet of the scan: the neighbours matter even when unwanted.
 */
async function eachScan(manifest, wanted, fn) {
    for (const name of scansOf(manifest, wanted)) {
        const img = await loadScan(path.resolve(manifest.scanDir, name));
        const sheets = manifest.sheets.filter((s) => s.scan === name).sort((a, b) => a.n - b.n);
        await fn(img, sheets);
    }
}

// ---------------------------------------------------------------- outputs

async function writePreview(manifest, out, wanted) {
    const { canvas } = manifest;
    const scale = PREVIEW_WIDTH / canvas.width;
    const tileW = PREVIEW_WIDTH;
    const tileH = Math.round(canvas.height * scale);
    const tiles = [];

    await eachScan(manifest, wanted, async (img, sheets) => {
        const small = await resizeScan(img, img.width * scale);
        const lid = lidColour(small, sheets, img.dpi);
        for (const sheet of sheets.filter(wanted)) {
            const crop = await cropSheet(small, sheet, sheets, canvas, lid, scale);
            let tile = fromRaw(crop).resize(tileW, tileH, { fit: 'fill' });
            if (sheet.skip) tile = tile.linear(0.35, 90);
            tiles.push({ n: sheet.n, skip: sheet.skip, input: await tile.png().toBuffer() });
        }
    });
    if (!tiles.length) fail('Nothing to preview: no sheet has those numbers.');
    tiles.sort((a, b) => a.n - b.n);

    const columns = Math.min(4, tiles.length);
    const gap = 24;
    const label = 44;
    const cellW = tileW + gap;
    const cellH = tileH + label + gap;
    const width = columns * cellW + gap;
    const height = Math.ceil(tiles.length / columns) * cellH + gap;

    const layers = [];
    const marks = [];
    tiles.forEach((tile, i) => {
        const left = gap + (i % columns) * cellW;
        const top = gap + Math.floor(i / columns) * cellH;
        layers.push({ input: tile.input, left, top: top + label });
        const name = String(tile.n).padStart(2, '0') + (tile.skip ? ' (skip)' : '');
        marks.push(
            `<text x="${left}" y="${top + 32}" font-family="sans-serif" font-size="30" fill="#fff">${name}</text>`,
            `<rect x="${left - 1.5}" y="${top + label - 1.5}" width="${tileW + 3}" height="${tileH + 3}" fill="none" stroke="#e0007a" stroke-width="3"/>`
        );
    });
    layers.push({
        input: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${marks.join('')}</svg>`),
        left: 0,
        top: 0
    });

    fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
    await sharp({ create: { width, height, channels: 3, background: '#444444' } })
        .composite(layers)
        .jpeg({ quality: 88 })
        .toFile(out);
    console.log(`Preview: ${path.resolve(out)} (${width} x ${height})`);
}

const cropFile = (manifest, s) =>
    path.join(path.resolve(ROOT, manifest.outDir), `${manifest.notebook}_${String(s.n).padStart(2, '0')}.png`);

/** Write the wanted crops of one scan. Runs in a child process. */
async function writeScan(manifest, scan, wanted) {
    const img = await loadScan(path.resolve(manifest.scanDir, scan));
    const sheets = manifest.sheets.filter((s) => s.scan === scan).sort((a, b) => a.n - b.n);
    const lid = lidColour(img, sheets, img.dpi);
    for (const sheet of sheets) {
        if (sheet.skip || !wanted(sheet)) continue;
        const crop = await cropSheet(img, sheet, sheets, manifest.canvas, lid, 1);
        const file = cropFile(manifest, sheet);
        const info = await fromRaw(crop)
            .withIccProfile('srgb')
            .withMetadata({ density: img.dpi })
            .png({ compressionLevel: 9 })
            .toFile(file);
        console.log(`${file}  ${info.width} x ${info.height}  ${(info.size / 1e6).toFixed(1)} MB`);
    }
}

async function writeCrops(opts, manifest, wanted) {
    const targets = manifest.sheets.filter((s) => !s.skip && wanted(s));
    if (!targets.length) fail('Nothing to write: no sheet has those numbers.');

    // Check everything first, so a refusal leaves nothing half-written.
    const existing = targets.map((s) => cropFile(manifest, s)).filter((f) => fs.existsSync(f));
    if (existing.length && !opts.force) {
        fail(`Refusing to overwrite (use --force, or --only for the new numbers):\n  ${existing.join('\n  ')}`);
    }
    fs.mkdirSync(path.resolve(ROOT, manifest.outDir), { recursive: true });

    const scans = scansOf(manifest, (s) => targets.includes(s));
    await pool(scans, opts.jobs, async (scan) => {
        const only = opts.onlyText ? ['--only', opts.onlyText] : [];
        await runSelf([opts.manifest, '--child-write', scan, ...only], 'inherit');
    });
    console.log(`Wrote ${targets.length} crop(s) from ${scans.length} scan(s).`);
}

// ---------------------------------------------------------------- processes

/** Run this script again as a child; resolves with its stdout (when piped). */
function runSelf(args, stdout) {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [SELF, ...args], { stdio: ['ignore', stdout, 'inherit'] });
        let out = '';
        child.stdout?.on('data', (chunk) => (out += chunk));
        child.on('error', reject);
        child.on('close', (code) =>
            code === 0 ? resolve(out) : reject(new Error(`crop-scans ${args.join(' ')} exited with ${code}`))
        );
    });
}

/** Map `fn` over `items`, at most `limit` at a time, keeping their order. */
async function pool(items, limit, fn) {
    const results = new Array(items.length);
    let next = 0;
    const worker = async () => {
        while (next < items.length) {
            const i = next++;
            results[i] = await fn(items[i]);
        }
    };
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
    return results;
}

// ---------------------------------------------------------------- main

const opts = parseArgs(process.argv.slice(2));

// Child of --detect: one scan in, its sheets out as JSON. No manifest involved.
if (opts.childDetect) {
    const img = await loadScan(opts.childDetect);
    const found = await detectSheets(img);
    process.stdout.write(JSON.stringify({ dpi: img.dpi, width: img.width, height: img.height, found }));
    process.exit(0);
}

const manifest = readManifest(opts);
const wanted = (s) => !opts.only || opts.only.has(s.n);

// Child of --write: the parent has already checked for files in the way.
if (opts.childWrite) {
    validate(manifest, true);
    await writeScan(manifest, opts.childWrite, wanted);
    process.exit(0);
}

validate(manifest, !opts.detect);

if (opts.detect) {
    // Scan arguments may be paths or bare names inside scanDir.
    const named = opts.scans.map((s) => {
        const file = fs.existsSync(s) ? path.resolve(s) : path.resolve(manifest.scanDir, s);
        const name = path.relative(manifest.scanDir, file);
        if (name.startsWith('..')) fail(`${s} is not inside scanDir (${manifest.scanDir}).`);
        return name;
    });
    // Named scans only: re-detecting the others would undo hand-set positions.
    const scans = [...new Set(named.length ? named : manifest.sheets.map((s) => s.scan))].sort(naturally);
    if (!scans.length) fail('Nothing to detect: name a scan on the command line.');
    for (const scan of scans) {
        if (!fs.existsSync(path.resolve(manifest.scanDir, scan))) fail(`Scan not found: ${path.resolve(manifest.scanDir, scan)}`);
    }

    const results = await pool(scans, opts.jobs, async (scan) =>
        JSON.parse(await runSelf(['--child-detect', path.resolve(manifest.scanDir, scan)], 'pipe'))
    );

    let mismatches = 0;
    scans.forEach((scan, i) => {
        const img = results[i];
        manifest.canvas ??= {
            width: Math.round(CANVAS_IN.width * img.dpi),
            height: Math.round(CANVAS_IN.height * img.dpi)
        };
        console.log(`${scan}: ${img.found.length} sheet(s) at ${img.dpi} DPI`);
        if (!mergeSheets(manifest, scan, img.found, img)) mismatches++;
    });
    manifest.sheets.sort((a, b) => a.n - b.n);
    saveManifest(opts.manifest, manifest);
    console.log(`Manifest: ${path.resolve(opts.manifest)}`);
    validate(manifest, true);
    if (mismatches) {
        console.warn(`\n${mismatches} scan(s) do not hold the number of sheets their file name says. Fix the manifest before writing.`);
        process.exitCode = 2;
    }
}

if (opts.preview) await writePreview(manifest, opts.preview, wanted);
if (opts.write) await writeCrops(opts, manifest, wanted);
