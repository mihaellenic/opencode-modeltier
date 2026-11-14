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

## CI and releases

None of the workflows below has run on GitHub yet; they are untested there. The only e2e evidence
is a local run on 2.1.4 in a Linux container (Debian 12, aarch64, Node 24, Bun 1.4.4).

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
  and packs the tarball, uploading it with its sha256. `publish` has only `id-token: write`, runs
  in the `npm-publish` environment, does no checkout and no install, re-checks the digest, asserts
  the package name, that the version equals the tag and that `repository.url` is
  `https://github.com/$GITHUB_REPOSITORY`, then publishes that exact tarball.

### Before the first release (maintainer checklist)

- `package.json` has no `repository` field because no repository URL has been decided. Add the
  real one before publishing; the `publish` job refuses to publish until it matches the repository
  the workflow runs in (npm trusted publishing and provenance need it as well).
- Branch protection on `main`: require `quality` and `e2e`. Do **not** require `release-pr-quality`
  (it only exists on release PRs, so ordinary PRs would wait forever). Because release PRs
  created with `GITHUB_TOKEN` never get `quality`/`e2e`, requiring them also blocks the release
  PR. Resolve it one of two ways: let a maintainer or the repository admin role bypass the rule
  to merge the release PR after `release-pr-quality` is green (ruleset bypass list), or give
  release-please a PAT/GitHub App token via the action's `token` input (adds a secret, not done
  here) so ordinary checks run on release PRs.
- Create the `npm-publish` environment with required reviewers and configure npm trusted
  publishing for the package against `release.yml` and that environment.
- Verify all of the above on GitHub; none of it has run there.
- `CHANGELOG.md` is managed by release-please. Do not edit it by hand.
