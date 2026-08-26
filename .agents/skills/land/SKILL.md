---
name: land
description:
  The merge step for this repo — merge a feature branch into develop, or write the message and
  open the develop→main pull request. Use when a branch is complete, when opening a develop→main
  PR, or when someone says "land this", "merge this branch", "open the PR", "ready to merge", or
  "ship it". It is the merge step only, and it does not decide policy.
---

# land — the merge step

**Scope: merging.** Review, quality gates and documentation still apply. If they have not been
done, say so before merging.

**Policy: [`AGENTS.md`](../../../AGENTS.md) § Branch Landing Policy.** Follow it; do not restate it
here.

**§1 is `feature → develop`. §2–5 are `develop → main`.** Separate jobs; you are usually asked for
one. **If a merge conflicts, stop and hand it to the human.**

---

## 0 · Preconditions

```bash
git status --porcelain     # must be EMPTY
git fetch origin
```

Confirm the base is current, where the base is `develop` for §1 and `main` for §2:

```bash
git merge-base --is-ancestor origin/<base> <base> && echo "base current"
```

> **⚠ Never pipe a command whose exit status you rely on.** `bun run check | tail` reports
> **`tail`'s** status, not the gate's — `sh -c 'exit 7' | tail -5; echo $?` prints `0` in both bash
> and zsh with `pipefail` off. Redirect and read `$?` instead:
> `bun run check > /tmp/gate.log 2>&1; echo $?`. (`&&` is fine — it propagates failure correctly.
> Pipes are the problem, not chaining.)

## 1 · feature → develop

**Write the message before merging** — `git merge` without `-F` takes a default message.

**1.1 — gate the branch you are about to land**, standing on it:

```bash
git checkout <branch>
bun run check > /tmp/gate.log 2>&1; echo $?   # must print 0
```

**1.2 — compute the facts, which go in the body:**

```bash
git log develop..<branch> --oneline
git log develop..<branch> --format='%an' | sort -u
git diff develop..<branch> --stat | tail -1
```

**1.3 — write the merge body to a file** — say what the branch _did_ and what it left open, not a
list of its commits:

```bash
cat > /tmp/merge-body.txt <<'BODY'
<subject line>

<what the branch did, and anything it left open>
BODY
```

**1.4 — merge with that message, then re-gate the result:**

```bash
git checkout develop
git merge --no-ff --no-edit -F /tmp/merge-body.txt <branch>
bun run check > /tmp/gate.log 2>&1; echo $?   # the MERGE RESULT, not the branch — must print 0
git push origin develop
```

Both gates are needed: a clean branch can still break `develop`.

## 2 · develop → main: the message, written by a FRESH agent

```bash
git checkout develop && git push origin develop   # the PR can only see what is pushed
```

Dispatch a subagent that has not been part of the work. Point it at the repo; do not summarize
the work for it:

> Read `git log main..develop` and `git diff main..develop --stat`. Write a PR title and body
> describing what changed and why it matters to someone installing this plugin. Do not describe
> the process that produced it. Return the title on the first line, then a blank line, then the
> body.

Do not write it yourself — you would describe what you remember, not what the diff shows.

Split the reply into `/tmp/pr-title.txt` and `/tmp/pr-body.md`.

## 3 · Claims check — done by you, not the fresh agent

The subagent wrote the body from the tree; only you know what was actually run. **The PR body must
not claim more than was verified.**

- Does it say a behaviour works? Was it tested, or reasoned about? If the latter, say so.
- Does it touch event delivery (`src/events.ts`, `src/command.ts`, `src/websocket.ts`)? Say
  whether the acceptance scenario in [`docs/design.md`](../../../docs/design.md) was re-run, or
  why not.
- Does it describe a default? Was that default exercised, or only a value chosen for a test?

## 4 · Cold-read it

Read the finished body once as someone who has never seen this repo. Cut anything that only makes
sense with the session in your head. If a sentence cannot be checked against the diff, it is
either a claim for §3 or it does not belong.

## 5 · Open or update the PR — the agent opens, the human merges

A `develop → main` PR is often already open. Check first:

```bash
gh pr list --base main --head develop --state open --json number
```

```bash
# none open:
gh pr create --base main --head develop \
  --title "$(cat /tmp/pr-title.txt)" --body-file /tmp/pr-body.md

# already open:
gh pr edit <number> --title "$(cat /tmp/pr-title.txt)" --body-file /tmp/pr-body.md
```

Then stop. **Do not merge** — merging `main` is the human's call.

## 6 · Hand over the merge command, ready to run

Write a merge note with the subject on line 1, a blank line, then the body, and hand over both the
link and the command:

```bash
gh pr merge <n> --merge \
  --subject "$(head -1 /tmp/merge-note.md)" \
  --body-file <(tail -n +3 /tmp/merge-note.md)
```

The subject must be a Conventional Commit. **Merge or rebase, never squash** — a squash resolves
its headline to the PR title, collapsing the branch's commits and the version signal in them.

> **⛔ The body is the half that gets skipped, and the half that survives.** GitHub pre-fills the
> subject as `Merge pull request #NN from …` and the body as the PR's **title**. The PR
> description never enters git — it lives only in GitHub's database, so `git log`, a fresh clone
> and `git bisect` never see it.

> **⛔ Never `git merge -m "subject" -F body`.** git joins them with no blank line, so the whole
> first paragraph becomes the subject.

Merging it triggers release-please, which opens a release PR carrying the version bump and
changelog. That PR is also the human's to merge, and publishing is manual — see
[`AGENTS.md`](../../../AGENTS.md) § Releasing.

---

## Feedback

If a step here is wrong, or the gate passes something it should have caught, fix this file in the
same branch.
