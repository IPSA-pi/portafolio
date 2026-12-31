---
name: add-scans
description: Take a folder of scanned memo-pad sheets through the whole drawing pipeline - crop, dev site, owner approval, live site, commit. Makes a new notebook or adds drawings to an existing one. Use when the owner types /add-scans <folder>, or says they scanned a notebook or added scans and wants them on the site.
argument-hint: <scan folder> [--to <notebook>] [--price 20] [--digital 10]
---

# Adding scans to the site

You take the owner's scans from a folder to the live site. The owner is an
artist, not a reviewer of your commands: they look at pictures and say yes or
no. Everything else is yours to get right, and to check before you say it is
done.

```
/add-scans C:\...\Memo-pads-sueltos\261130               new notebook, or more scans in its folder
/add-scans C:\...\somewhere-else --to 261130             scans kept in another folder
/add-scans C:\...\261130 --price 30 --digital 15         other prices
```

- **Notebook** = the folder's name (`261130`, a `yymmdd` date), or `--to`.
- **Prices** are CAD dollars: the original (`--price`, default 20) and the
  digital file (`--digital`, default 10; `0` makes the file free by email).
- **New or adding** is not something the owner has to say. If
  `scripts/crops/<notebook>.json` exists, the notebook exists: the scans in the
  folder that the manifest does not name yet are the new ones. No new scans =
  nothing to do; say so and stop.

**Limits.** `crop-scans.js` finds sheets by their ruled lines: lined 3 × 5 in
memo sheets only. The colour notebooks (`negro_*`, `verde_*`, `azul_*`,
`rojo_*`) keep their hand crops and never go through this skill. A notebook
holds at most 99 drawings (slugs are `<notebook>_<NN>`).

## Two rules that outrank the steps

1. **Dev first, then stop.** Steps 1–4 touch only local files, the dev database,
   test Stripe and the dev R2 bucket. Step 5 is the owner's decision. Typing
   `/add-scans` is not that decision: no `:prod` script runs until the owner has
   said yes to the question in step 5, in this session, for this batch.
2. **Every script prints its target.** Read `Supabase target: <ref> [DEV|PROD]`
   and `Stripe target: [TEST|LIVE]` on every run. A line that is not what the
   step expects means stop, whatever else the output says.

Never run `delete-drawing.js`, never use `--force` on an upload or a crop that
is already published, and never rename, move or delete the owner's scan files.
If one of those looks necessary, stop and say why.

## 0. Before any work

Work in the session scratchpad (`$S` below). Convert a Windows path with
`wslpath -u`. Then check, and stop on the first failure:

- `git status -sb`: on `main`, clean, not behind `origin/main`.
- `npx wrangler whoami`: logged in. An expired Cloudflare login blocks the
  digital files **and** the local site (the dev `MASTERS` binding is remote),
  and it used to surface an hour into the run. Only the owner can fix it: ask
  them to type `! npx wrangler login`.
- **File names.** Every scan to be added is `<notebook>_<a>-<b>.png` (or
  `_<a>.png` for one sheet): the drawing numbers it holds, laid on the scanner
  top left, top right, bottom left, bottom right. The ranges must not overlap
  each other or the manifest, and must leave no gap: a new notebook starts at 1,
  an existing one carries on from its highest number. Overlap, gap, or a name
  that is not in this shape: stop and ask, do not guess the order.
- **`--to`**: the scans must end up inside the manifest's `scanDir`, since the
  manifest stores scan names relative to it. Copy them there (`cp -n`, never
  move, never overwrite) once the names pass the check above.
- For an existing notebook, note the highest number, and that the new scans are
  the same DPI as the old ones (`canvas.width / 3.2` in the manifest).

Tell the owner in a line or two what you found: notebook, new or adding, how
many scans, which drawing numbers, which prices.

## 1. Crop

```bash
M=scripts/crops/<notebook>.json
node scripts/crop-scans.js $M "<scanDir>"/<new scans> --detect      # new scans only
node scripts/crop-scans.js $M --preview $S/preview.jpg --only <a-b> # the new numbers
```

Name **only the new scans**: a named scan is detected, the rest of the manifest
is left alone, hand fixes included. Detection runs four scans at a time.

`--detect` exits 2 and prints `COUNT MISMATCH` when a scan does not hold the
number of sheets its name says. That is a sheet it could not find (heavy ink
hiding the ruled lines is the usual cause), not a reason to renumber: add the
missing sheet to the manifest by hand.

Then **look at every new crop**. The preview is tall: cut it into pieces about
1300 px wide with sharp and Read each one. The pink frame is the canvas; a good
crop is the whole sheet inside it with an even margin, upright, holes and torn
edge on the left. Fix in the manifest and preview again until all are right:

| What you see | Fix |
|---|---|
| Upside down or sideways | `"turn": 180` (or 90 / 270) |
| Clipped or off-centre (`no paper edge found` is a hint) | correct `cx` / `cy`, in full-scan pixels |
| Sheet missing | Read a reduced copy of the scan, estimate the paper's centre, add `{ "n", "scan", "cx", "cy", "angle" }` with a neighbour's angle, then nudge with `--preview --only <n>` |
| Wrong number | compare with the scan: position on the glass decides, not detection order |
| On the scan but not a drawing | see below |

Two detections that needed a hand so far: 261020 sheet 1 (upside down) and
sheet 21 (clipped), 261130 sheet 15 (missed under heavy ink).

**A sheet that may not belong.** Handwritten notes, a name or number, a page
that is blank or only test scribbles, the back of a sheet: ask the owner now
(AskUserQuestion, with the number and what you see), because taking a drawing
out after step 3 needs a destructive cleanup. Left out = `"skip": true` in the
manifest, and its file is never written. Anything that is merely unusual waits
for step 5.

When every crop is right:

```bash
node scripts/crop-scans.js $M --write --only <a-b>     # refuses to overwrite
```

Every file must come out at the manifest's canvas size (3840 × 6240 at 1200 DPI).

## 2. Repo files (new notebook only)

- `scripts/metadata/<notebook>.json`: copy the newest `yymmdd` sidecar; set
  `year` from the folder name. No titles unless the owner gave some.
- Add the file to the list in `scripts/metadata/README.md`.
- `node scripts/make-og.js <notebook>_<NN>`: the link-preview image, from the
  drawing that reads best small. Say which one you picked in step 5.

An existing notebook needs none of these; its preview image stays.

## 3. Dev

```bash
node scripts/standardize-images.js                    # -sm/-md/-lg, skips what exists
npm run upload -- --notebook <notebook>               # Failed: 0; Uploaded = 3 × new
npm run seed:dry                                      # "<old> existing rows ..., <new> new"
npm run seed
npm run set-price -- --notebook <notebook> --unpriced <price> --dry-run
npm run set-price -- --notebook <notebook> --unpriced <price>
mkdir -p masters/<notebook> && cp -n src/lib/assets/drawings/<notebook>/<notebook>_<NN>.png masters/<notebook>/   # new numbers only
npm run upload-masters -- --notebook <notebook> --verify
npm run set-digital-price -- --notebook <notebook> --unpriced <digital> --dry-run
npm run set-digital-price -- --notebook <notebook> --unpriced <digital>
npm run check-notebook -- --notebook <notebook> --only <a-b> --price <price> --digital <digital>
```

The gates, each a reason to stop rather than continue:

- **Seed dry run:** the count of new rows is exactly the number of new
  drawings. More means another notebook has unpublished files on disk.
- **Both price dry runs:** the drawings listed are exactly the new ones.
  `--unpriced` is what protects an existing notebook, but it is not the whole
  story: in a notebook whose files are free (`260619`), a non-zero
  `set-digital-price --unpriced` would also price the free ones. If the dry run
  lists anything old, price the new slugs one by one (`-- <slug> <price>`).
- **`check-notebook`** is read-only and compares disk, database and storage. It
  must end in `All checks passed.`

`upload-masters` sends one file at a time and is the slow step. To go faster,
hard-link the new PNGs into four scratch folders, run four copies with
`--dir <folder> --verify`, and copy each `finished/` back to
`masters/<notebook>/finished/`.

Then the pages. Start your own dev server on a spare port, in the background
(the owner may have one on 5173; leave it alone):

```bash
node node_modules/.bin/vite dev --port 5199 --strictPort      # not npx: it orphans the server
npm run check-notebook -- --notebook <notebook> --site http://localhost:5199
```

Open two of the new drawings in a headless browser (recipe in the `verify`
skill; the browser's folder name changes with its version, so find it under
`~/.cache/ms-playwright` instead of trusting the path written there): the
buttons read `BUY · $<price>` and `GET · $<digital>`, no image is broken, and
the console is clean. Look at the screenshots yourself.

## 4. Leave it viewable

Keep the dev server running. Have ready for the owner:

- the local link: `http://localhost:5199/drawing/<notebook>`;
- the contact sheet and the folder of full-size crops, as Windows paths
  (`wslpath -w`) they can paste into File Explorer.

## 5. Stop and ask

One message, in plain words, no command names:

- what is on the dev site: how many drawings, which numbers, both prices;
- which sheets you fixed by hand, and anything unusual a buyer would see;
- for a new notebook, which drawing is the link preview;
- where to look (step 4), and that nothing is live or committed yet;
- last, in a paragraph of its own, the question, for example: *Should I
  publish drawings 32 to 35 of notebook 261130 to the live site at $20 / $10
  and push to main?*

Then wait. If the owner wants a change (leave one out, another price, another
preview image), make it on dev, re-check, and ask again. Leaving a drawing out
at this point also means deleting its local files before any prod step, and a
dev row only `delete-drawing.js` can remove: say so and let the owner decide.

## 6. Publish (after the yes)

Same order as dev, with the `:prod` wrappers. Check `[PROD]` and `[LIVE]` on
every run, and repeat every dry-run gate from step 3 against prod's own numbers.

```bash
npm run upload:prod -- --notebook <notebook>
npm run seed:prod -- --dry-run          # then: npm run seed:prod
npm run set-price:prod -- --notebook <notebook> --unpriced <price> --dry-run          # then without --dry-run
npm run upload-masters:prod -- --notebook <notebook> --verify
npm run set-digital-price:prod -- --notebook <notebook> --unpriced <digital> --dry-run   # then without
npm run check-notebook:prod -- --notebook <notebook> --only <a-b> --price <price> --digital <digital>
```

If a step fails, stop and report what is live and what is not. Every step is
safe to run again; none needs undoing.

Then commit exactly the files this run made (the crop manifest, and for a new
notebook the sidecar, the README line and `static/og/<notebook>.jpg`) to `main`
and push. `Bypassed rule violations` on the push is expected for these paths.
Wait for CI and the Cloudflare build (`gh run list -L 3`, and the commit's
check runs), then:

```bash
npm run check-notebook:prod -- --notebook <notebook> --site https://iansebelius.com
```

Stop the dev server you started (by its process id; not the owner's).

## 7. Report

Short and in plain words: the live link, how many drawings at which prices,
what you checked, the commit, and that no test purchase was made. Mention
anything left for the owner, such as titles.
