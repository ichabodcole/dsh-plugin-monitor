# AGENTS.md

Conventions for agents working in this repo. Policy lives here; procedures live in
`.agents/skills/`.

## Branch Landing Policy

- **`feature → develop`: named merge — `git merge --no-ff` with a hand-written message. Do not
  squash, do not rewrite.** Commit bodies here carry reasoning the diffs do not; squashing
  discards them.
- **`develop → main`: pull request.** The agent opens it; **a human merges it.**
- **Conventional commits.** `feat`, `fix`, `docs`, `chore`, `refactor`, `test`.
- **Versions are computed by release-please** from the commit log, not chosen by hand. While on
  `0.x`: `feat` and `fix` bump the patch, a breaking change bumps the minor.

The procedure that follows this policy is [`.agents/skills/land`](.agents/skills/land/SKILL.md).

## Releasing

Merging `develop → main` triggers release-please, which opens a release PR bumping
`package.json` and writing `CHANGELOG.md`. Merging that PR tags the release.

**Publishing is manual and cannot be automated** — `npm publish` requires an interactive OTP.
Publish from the tagged tree, after the guards:

```bash
git status --porcelain            # empty
npm whoami                        # authenticated
npm view dsh-plugin-monitor@$(node -p "require('./package.json').version")   # must 404
bun run build && bun run check > /tmp/gate.log 2>&1; echo $?
npm pack --dry-run                # inspect the file list
npm publish
```

After publishing, `npm view` can 404 for several minutes on a successful publish — the CDN
read-replica lags. Do not treat that as a failed publish.

## Distribution

Published to npm as `dsh-plugin-monitor`, unscoped, matching the ecosystem's `dsh-plugin-*`
convention. Two discovery surfaces, both of which must stay intact:

- the **`dsh-plugin` GitHub topic** on the repo — how dsh's `CONTRIBUTING.md` says to share a
  plugin, and what community marketplaces browse;
- the **`dsh-plugin` npm keyword** in `package.json`.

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
- **Pin the version when installing any `@deepseek-ai` package into a profile.** The stale `latest`
  tag is not only a dependency problem: `dsh plugin add @deepseek-ai/dsh-web-app` resolves
  `0.0.1-rc.1` and fails on a 404 from a transitive package that no longer exists. Add
  `@0.1.1-rc.2` and it installs.
- **Declare host packages as `peerDependencies`, never `dependencies`** — necessary, but not on its
  own sufficient. This is a known upstream bug, reported repeatedly since at least `0.1.0-rc.6` and
  unfixed: deepseek-harness discussions #572, #1486, #1849, #2078, #3033. A peer can duplicate too
  when the host is installed somewhere off the profile's resolution path — a global
  `npm install -g @deepseek-ai/dsh` is the reported case. Under `$DSH_HOME/profiles/node_modules`,
  where the host sits on the profile's path, pnpm treats the peer as satisfied and materialises
  nothing. Verify with `ls $DSH_HOME/profiles/<name>/node_modules/@deepseek-ai` — anything there is
  a rival copy. A profile installs with
  pnpm under `nodeLinker: hoisted`, so a runtime dependency is hoisted into the profile's own
  `node_modules` — ahead of the host on the resolution path for _everything in that profile_. The
  host then resolves our copy of `dsh-tools` instead of its own, and because
  `TOOL_RUNTIME_SCHEDULER` is a module-local `Symbol()` rather than `Symbol.for()`, the two copies
  can never see each other's scheduler. Every tool dispatch in the profile dies with
  `Cannot read properties of undefined (reading 'prepare')` — including tools that have nothing to
  do with this plugin. A link install hides this completely, because a link materialises nothing
  in the profile.
- **Add a bundle to `dsh.profile.bundles`; do not `dsh plugin add` it.** `plugin add` installs into
  `dependencies`, which for a bundle like `@deepseek-ai/dsh-web-app` pulls a second copy of the
  whole harness into the profile — the same shadowing failure at ~90-package scale. Bundles
  resolve from the shared tree. Check `--dump-config` rather than trusting the install.
- **Runtime imports must be declared.** Value imports resolve transitively on this machine and
  fail on a consumer's strict tree. `npm pack` and install the tarball into an empty directory
  before believing otherwise.

## Verifying a change

`bun run check` is the gate: typecheck, lint, tests. Husky runs it pre-commit.

Changes to the delivery path should say — in the PR body — whether the acceptance scenario in
[`docs/design.md`](docs/design.md) was re-run, or why it was not. Both acceptance runs found things
unit tests could not.
