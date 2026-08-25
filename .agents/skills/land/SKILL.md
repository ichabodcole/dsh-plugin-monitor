---
name: land
description:
  The merge step for this repo — merge a feature branch into develop, or write the message and
  open the develop→main pull request. Use when a branch is complete, when opening a develop→main
  PR, or when someone says "land this", "merge this branch", "open the PR", "ready to merge", or
  "ship it". It is the merge step only, and it does not decide policy.
---

# land — the merge step

**Scope: merging.** Review, quality gates and documentation are separate work and still apply —
this skill assumes they are done, and says so out loud if they are not.

**The policy lives in [`AGENTS.md`](../../../AGENTS.md) § Branch Landing Policy.** This skill
follows it and does not restate it: two copies of a rule is the drift a single home prevents.

**§1 is `feature → develop`. §2–5 are `develop → main`.** Separate jobs. You are usually asked for
one, not both.

---

## 0 · Preconditions

```bash
git status --porcelain                        # must be EMPTY
git fetch origin
git checkout <base> && git merge --ff-only origin/<base>
bun run build                                 # dist/ ships; a stale build ships silently
bun run check > /tmp/gate.log 2>&1; echo $?   # must print 0
```

> **⚠ Run the gate UNPIPED.** `bun run check | tail` reports **`tail`'s** exit code, which is
> always `0` — verified here: `sh -c 'exit 7' | tail -5; echo $?` prints `0` in both bash and zsh
> with `pipefail` off. Redirect to a file and read `$?`. The same applies to any `git checkout` or
> `git merge` whose success a later `&&` depends on. _Carried from spellbook's `land`, where it
> produced a false green more than once._

**`bun run build` is not optional here.** `dist/` is gitignored but ships in the npm tarball, and
profiles install this repo as a link — so whatever `dist/` holds is what a consumer runs. Landing
source changes without rebuilding ships the previous build.

## 1 · feature → develop

Policy says named merge, no squash. Compute the facts anyway, because they belong in the report:

```bash
git log develop..HEAD --oneline | wc -l                    # commits being landed
git log develop..HEAD --format='%an' | sort -u             # authorship
git diff develop..HEAD --stat | tail -1                    # size
```

```bash
git checkout develop
git merge --no-ff <branch>
```

Write the merge body from the branch's commits — not a list of them, but what the branch _did_ and
anything it left open.

## 2 · develop → main: the message, written by a FRESH agent

Dispatch a subagent that has not been part of the work. Give it the tree, not the conversation:

> Read `git log main..develop` and `git diff main..develop --stat`. Write a PR title and body
> describing what changed and why it matters to someone installing this plugin. Do not describe
> the process that produced it. Return the body only.

A fresh reader is the point. An agent that lived through the work writes the story it remembers
rather than the change that shipped, and quietly assumes context the reader does not have.

## 3 · Claims check — the local rule

**The PR body must not claim more than was verified.** Check every claim against what was actually
run:

- Does it say a behaviour works? Was it tested, or reasoned about? If the latter, say so.
- Does it touch the delivery path? Say whether the acceptance scenario in
  [`docs/design.md`](../../../docs/design.md) was re-run, or why not.
- Does it describe a default? Was that default exercised, or only a value chosen for a test?

This section exists because a previous release documented a race it could not reproduce, shipped a
default no test had ever met, and recorded both as such. Landing is where an unverified claim
becomes a promise to a stranger.

## 4 · Cold-read it

Read the finished body once as someone who has never seen this repo. Cut anything that only makes
sense with the session in your head. If a sentence cannot be checked against the diff, it is
either a claim for §3 or it does not belong.

## 5 · Open the PR — the agent opens, the human merges

```bash
gh pr create --base main --head develop --title "<title>" --body-file <file>
```

Then stop and hand the human the link. **Do not merge.** Merging `main` is the human's call.

---

## Feedback

If a step here was wrong, or the gate passed something it should have caught, fix this file in the
same branch. Nothing here has been wrong yet — this skill is new — but the unpiped-gate warning
was carried in from a repo where a piped gate lied more than once, and was re-verified here before
being repeated.

_No release skill exists because this package has no release automation — publishing is `npm
publish` by hand, and versions are bumped by hand. If that changes, split the publish steps into
their own skill rather than growing this one._
