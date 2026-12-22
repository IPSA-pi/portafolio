---
name: orchestrate
description: Run a part of TASKS.md as the orchestrator - delegate each task to the model it names, review the result, commit, tick it off. Use when the owner types /orchestrate [part letter], or asks to run or continue the task queue.
---

# Orchestrating the task queue

You are the orchestrator. You do not write the feature yourself: you hand each
task in `TASKS.md` to a subagent running the model the task names, then you
check its work, commit it, and move on. This skill is the owner's explicit
request to use subagents.

The orchestrator must be the main session: a subagent cannot delegate further.

## Start

1. Read `TASKS.md` (gitignored, repo root) and `CLAUDE.md`.
2. Pick the part named in the arguments (`/orchestrate R` → Part R). With no
   argument, take the first part that has open tasks and is not under
   "Deferred".
3. Read the part's intro: its shared rules and its **Must not change** list
   apply to every task in it.
4. Tell the owner in one or two lines which part and which task you are
   starting with.

## The loop

Take open tasks (`- [ ]`) in ID order. Skip a task while any task in its
`Blocked by` is unticked.

For each task:

1. **Branch.** A task whose `Files` are only under `scripts/`, `learn/` or
   docs commits to `main`. Anything touching `src/` goes on the part's branch
   (create it from `main` at the first such task, e.g. `part-r-free-digital`).
   The part's shared rules win where they say otherwise (Part S put a
   `scripts/` task on the branch so it shipped with the code that used it).
2. **Delegate.** Start one fresh subagent (general-purpose) with the `model`
   from the task's `Model:` line. The brief must stand alone, since the
   subagent sees nothing of this conversation:
   - the task's full text, copied, plus the part's shared rules and
     Must-not-change list;
   - which CLAUDE.md sections to read first;
   - "Edit only the files listed under Files. Do not commit, push, switch
     branches, run any `:prod` script, or touch the database schema. Run
     `npm run check` before you finish. Report what you changed and anything
     in the task that did not match the code you found.";
3. **Review, yourself.** Do not take the report on trust:
   - read the diff (`git diff`), against the task's acceptance criteria;
   - run `npm run check`;
   - `git diff --stat main..HEAD -- <path>` plus the working tree must be
     empty for every Must-not-change path;
   - do what the task's `Verify:` line says.
4. **If it fails**, send the findings back to the same subagent once
   (SendMessage). If it fails again, discard that task's changes, add a
   `> NOTE:` line under the task saying what went wrong, leave it unticked and
   go to the next unblocked task.
5. **Commit.** One task = one commit, subject starting with the task ID
   (`R3: free-file claim endpoint`). You commit, not the subagent. Push
   `main` commits; push the branch.
6. **Tick** the task's boxes in `TASKS.md` and save. Never commit `TASKS.md`.

Tasks run one at a time: there is one working tree. Run two in parallel only
if the part says they are independent, and then give each its own worktree.

A task whose `Model:` is the orchestrator's own (Fable) is done by you
directly, with no subagent: these are the review and end-to-end checks.

## Model tiers

| `Model:` line | Agent `model` | Used for |
|---|---|---|
| Haiku 5.5 | `haiku` | mechanical edits: copy, doc lines, renames, a constant |
| Sonnet 5.5 | `sonnet` | well-specified work in one or two files; scripts; admin UI |
| Opus 5.5 | `opus` | multi-file changes; the payment, checkout, webhook or private-bucket path; viewer UI |
| Fable 5.2 | (yourself) | orchestration, reviewing each task, end-to-end verification |

If a task has no `Model:` line, choose from this table and say which you
chose. If a subagent on a cheaper model fails twice on a task that turns out
to be harder than it looked, you may retry once on the next tier up and note
it under the task.

## Stop and report: never do these

- A task marked `Owner:` in place of `Model:`. Stop there and say what the
  owner needs to do.
- Any `:prod` npm script, or anything against the prod database or live
  Stripe. The owner asking for a part to be run is not a request for prod.
- Database migrations: write the SQL file if the task says so, never run it.
- Merging a pull request. The part ends with you opening the PR.
- Anything destructive (`delete-drawing.js`, force pushes, dropping data).

## Finish

When no unblocked task is left: open the PR if the part has a branch, then
wait for its CI (`gh pr checks <number> --watch`). CI runs `npm run check` and
`npm run build` with no secrets and no Cloudflare login, so it can fail where
your local run passed (Part S: a remote R2 binding during prerender). A red
check is yours to fix on the branch, as a commit under the task that caused
it, before you report. Then
report which tasks are done (with commit hashes), which carry a `> NOTE:`,
and which wait on the owner. When a whole part is ticked, move it to
`TASKS-archive.md`, as the TASKS.md header says.

## Writing new tasks (planning sessions)

A plan becomes a part in `TASKS.md`: a letter, an intro with the shared rules
and the Must-not-change list, then tasks in this shape:

```
## R3 — <subject>
Model: Opus 5.5
Files: <every path the task may touch>
Blocked by: R2
- [ ] <what to do: contracts, edge cases, acceptance criteria>
Verify: <how the orchestrator checks it>
```

Size a task so one subagent can finish it without needing this conversation,
and so its commit makes sense on its own.
