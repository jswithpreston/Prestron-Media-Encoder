# Releasing

Releases are published by `.github/workflows/release.yml` when a `v*.*.*` tag is pushed. Never
run `npm publish` by hand.

## What the workflow checks before publishing

1. The tagged commit is on `main`.
2. The `CI` workflow succeeded for that exact commit. The separate `macOS` workflow is advisory
   and does not block a release.
3. The tag matches `package.json` (`v1.0.0-rc.1` needs `"version": "1.0.0-rc.1"`).
4. Typecheck, lint and unit tests pass with real ffmpeg, then `dist/` is built and verified
   (shebang, executable bit, `--version`, tarball contents).
5. It publishes that verified `dist/` with npm provenance and `--ignore-scripts`.

## npm dist-tags

| Tag suffix          | npm dist-tag | Install with                            |
| ------------------- | ------------ | --------------------------------------- |
| `-alpha.N`          | `alpha`      | `npm i -g prestron-media-encoder@alpha` |
| `-beta.N`, `-rc.N`  | `next`       | `npm i -g prestron-media-encoder@next`  |
| none (e.g. `1.0.0`) | `latest`     | `npm i -g prestron-media-encoder`       |

## One-time setup (repository owner)

1. **Protect publishing.** GitHub → Settings → Environments → New environment `npm-publish`.
   Add yourself under "Required reviewers". Under "Deployment branches and tags", allow only
   tags matching `v*.*.*`.
2. **Trusted Publishing.** On npmjs.com → the `prestron-media-encoder` package → Settings →
   Trusted Publisher → GitHub Actions, enter: owner `jswithpreston`, repository
   `Prestron-Media-Encoder`, workflow file `release.yml`, environment `npm-publish`.
   The workflow already installs npm 11.5.1+ and has `id-token: write`.
3. After the first release that succeeds through Trusted Publishing, remove the
   `NODE_AUTH_TOKEN` line from `release.yml` and delete the `NPM_TOKEN` secret.

## Cutting a release

```bash
git checkout main && git pull
# package.json "version" must already equal the tag without the "v"
git tag v1.0.0-rc.1
git push origin v1.0.0-rc.1
```

Then open the Actions tab, approve the `npm-publish` deployment, and check the result:

```bash
npm view prestron-media-encoder dist-tags
npm i -g prestron-media-encoder@next && prestron --version && prestron doctor
```

For the final release, bump `package.json` to `1.0.0` in a PR (move the CHANGELOG entries
under a `## 1.0.0` heading), merge it, wait for CI on `main`, then tag `v1.0.0`.

A failed or wrong tag can be removed with `git push --delete origin <tag>` before approval.
A version published to npm cannot be reused; publish the next number instead.
