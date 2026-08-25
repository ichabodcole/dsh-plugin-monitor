# AGENTS.md

Conventions for agents working in this repo. Policy lives here; procedures live in
`.agents/skills/`.

## Branch Landing Policy

- **`feature → develop`: named merge — `git merge --no-ff` with a hand-written message. Do not
  squash, do not rewrite.** The commit bodies in this
  repo carry reasoning that the diffs do not — why delivery targets `next-step` rather than
  `next-turn`, why the terminal path hangs off `close`, which guard is a documented guess rather
  than a proven fix. Squashing discards exactly the content that makes the history worth keeping.
- **`develop → main`: pull request.** The agent opens it; **a human merges it.**
- **Conventional commits.** `feat`, `fix`, `docs`, `chore`, `refactor`, `test`.
- **Versions are bumped by hand**, at publish time. There is no release automation here, so no
  commit type moves a version on its own.

The procedure that follows this policy is [`.agents/skills/land`](.agents/skills/land/SKILL.md).

## Distribution

Published to npm as `dsh-plugin-monitor`, unscoped, matching the ecosystem's `dsh-plugin-*`
convention. Two discovery surfaces, both of which must stay intact:

- the **`dsh-plugin` GitHub topic** on the repo — dsh's `CONTRIBUTING.md` names this as the way to
  share a plugin, and community marketplaces browse it;
- the **`dsh-plugin` npm keyword** in `package.json` — not official, but what ~2,800 packages use.

`dsh plugin add` forwards to pnpm, so a git install also works — but it fetches sources without
build output, and only runs `prepare` if the consumer allowlists it. **npm is the path that works
without consumer-side setup**, because `dist/` ships in the tarball.

## Things that will bite you

Recorded where they were learned, not restated:

- **Dependency and dist-tag traps** — `@deepseek-ai` publishes its real line under the `next` tag
  while `latest` is stale, and `bun add` fails here. See
  [`docs/design.md` § Dependencies](docs/design.md).
- **Install into the profile you boot**, and rebuild `dist/` first — profiles install this repo as
  a link, so a consumer runs whatever `dist/` holds. See [`README.md`](README.md).
- **Runtime imports must be declared.** Value imports resolve transitively on this machine and
  fail on a consumer's strict tree. `npm pack` and install the tarball into an empty directory
  before believing otherwise.

## Verifying a change

`bun run check` is the gate: typecheck, lint, tests. Husky runs it pre-commit.

Changes to the delivery path should say — in the PR body — whether the acceptance scenario in
[`docs/design.md`](docs/design.md) was re-run, or why it was not. Both acceptance runs found things
unit tests could not.
