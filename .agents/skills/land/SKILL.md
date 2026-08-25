---
name: land
description:
  The merge step for this repo — merge a feature branch into develop, or write the message and
  open the develop→main pull request. Use when a branch is complete, when opening a develop→main
  PR, or when someone says "land this", "merge this branch", "open the PR", "ready to merge", or
  "ship it". It is the merge step only, and it does not decide policy.
---

# land — the merge step

**Scope: merging.** Review, quality gates and documentation are separate work that still applies.
If it has not been done, say so before merging rather than merging quietly.

**Policy: [`AGENTS.md`](../../../AGENTS.md) § Branch Landing Policy.** Follow it; do not restate it
here.

**§1 is `feature → develop`. §2–5 are `develop → main`.** Separate jobs. You are usually asked for
one, not both. **If a merge conflicts at any point, stop and hand it to the human** — resolving a
conflict is a judgement call this procedure does not cover.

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

**Order matters. The message is written before the merge, because `git merge` with no `-F` takes
the default `Merge branch '<x>'` and the policy exists to prevent exactly that.**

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

Gating twice is deliberate: 1.1 proves the branch is sound, 1.4 proves the combination is. A clean
branch can still break `develop`.

## 2 · develop → main: the message, written by a FRESH agent

```bash
git checkout develop && git push origin develop   # the PR can only see what is pushed
```

Dispatch a subagent that has not been part of the work. Give it the tree, not the conversation:

> Read `git log main..develop` and `git diff main..develop --stat`. Write a PR title and body
> describing what changed and why it matters to someone installing this plugin. Do not describe
> the process that produced it. Return the title on the first line, then a blank line, then the
> body.

Do not write it yourself. An agent that lived through the work writes the story it remembers
rather than the change that shipped.

Split the reply into `/tmp/pr-title.txt` and `/tmp/pr-body.md`.

## 3 · Claims check — done by you, not the fresh agent

The subagent wrote the body from the tree; only you know what was actually run. **The PR body must
not claim more than was verified.**

- Does it say a behaviour works? Was it tested, or reasoned about? If the latter, say so.
- Does it touch event delivery (`src/events.ts`, `src/command.ts`, `src/websocket.ts`)? Say
  whether the acceptance scenario in [`docs/design.md`](../../../docs/design.md) was re-run, or
  why not.
- Does it describe a default? Was that default exercised, or only a value chosen for a test?

Landing is where an unverified claim becomes a promise to a stranger.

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

Then stop and hand the human the link. **Do not merge.** Merging `main` is the human's call.

---

## Feedback

If a step here is wrong, or the gate passes something it should have caught, fix this file in the
same branch.
