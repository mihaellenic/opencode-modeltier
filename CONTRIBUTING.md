# Contributing

Use [bun](https://bun.sh). Commits follow Conventional Commits; release-please derives versions
and the changelog from them.

```sh
bun install
bun run check        # biome check, tsc --noEmit, unit tests
bun run build        # bundle to dist/
bun run check:pack   # npm pack file list (run after build)
bun run test:e2e     # real host + loopback fake provider; needs an opencode binary
```

## End-to-end suite

`bun run test:e2e` rebuilds `dist/` and drives a real `opencode serve` against a loopback fake
provider in an isolated temp root. It makes no network or paid calls and strips credentials from
the host environment. It is pinned to OpenCode **2.1.4**: the harness fails if the binary reports
another version.

Install the exact pinned host into an empty directory (verifies the registry integrity hash and
the reported version, never publishes):

```sh
host="$(bun scripts/install-host.ts /tmp/opencode-host-2.1.4)"
MODELTIER_E2E_OPENCODE="$host" bun run test:e2e
```

To run against another host explicitly (results are then reported as not pinned evidence):

```sh
MODELTIER_E2E_HOST_VERSION=2.2.0 bun run test:e2e   # uses `opencode` from PATH
```

`MODELTIER_E2E_OPENCODE` selects the binary, `MODELTIER_E2E_TMP` the (absolute) scratch root.

## Local install

Installs a built copy outside the repo. The bundles need no `node_modules`.

```sh
bun install
D=~/.config/opencode/local-plugins/opencode-modeltier
MODELTIER_BUILD_OUTDIR="$D/dist" bun run build
cp package.json server.js tui.js LICENSE "$D/"
ln -sfn "$D" ~/.config/opencode/plugins/modeltier
```

Restart OpenCode. A `plugins` entry in `opencode.jsonc` loads only the server half, so no sidebar;
do not use both. To update, rerun the build and restart.

## Manual testing

```sh
scripts/dev-opencode.sh                 # throwaway scratch project
scripts/dev-opencode.sh ~/code/my-app   # existing project
scripts/dev-opencode.sh --doctor        # preflight only
MODELTIER_DEV_MODELS=provider/model-a,provider/model-b scripts/dev-opencode.sh  # replaces `standard`
```

It runs a standalone OpenCode with isolated config and state, and prints the fixture tiers, agents
and log path. **It uses your real credentials and session database, so prompts can cost money.**
Test fallback and exhaustion with the fake provider instead (`bun test test/retry-hook.test.ts`,
`bun run test:e2e`).

## CI and releases

- All third-party actions are pinned to commit SHAs (the tag is in a trailing comment) and Bun to
  `1.4.4`. Update them deliberately; verify a SHA with
  `git ls-remote https://github.com/<owner>/<repo> 'refs/tags/<tag>*'` and use the peeled (`^{}`)
  commit for annotated tags.
- `ci.yml` runs `quality` (check, build, pack check) and `e2e` (pinned 2.1.4 host on
  ubuntu-latest) on pull requests and pushes to `main`, read-only and without persisted
  credentials.
- The pinned host is installed by `scripts/install-host.ts` with `npm ci --ignore-scripts` from the
  committed lock in `scripts/host/<version>/` (the whole graph, including every platform package,
  with per-package sha512 integrity), then the vendor postinstall runs in a sanitized environment
  (no tokens, throwaway HOME). Trust statement: the host binary is third-party code that runs in
  the job. The lock guarantees byte-identical packages from the registry, not that they are
  benign, and the sanitized environment is not a sandbox. Therefore every job that runs it has
  read-only `contents` permission, no `id-token`, no checkout credentials and no secrets.
- `release.yml` runs release-please. Pull requests opened with the default `GITHUB_TOKEN` do not
  trigger `pull_request` workflows, so `validate-release-pr` (read-only) runs the same checks plus
  the e2e on the release branch and the separate `report-release-pr` job (only `statuses: write`,
  no checkout, no repository code) posts the `release-pr-quality` commit status.
- Publishing is split. `verify-release` (read-only, no `id-token`) checks, builds, runs the e2e
  and packs the tarball, uploading it with its sha256. `publish` has only `id-token: write`, does
  no checkout and no install, re-checks the digest, asserts the package name, that the version
  equals the tag and that `repository.url` is `https://github.com/$GITHUB_REPOSITORY`, then
  publishes that exact tarball.

- `CHANGELOG.md` is managed by release-please. Do not edit it by hand.
