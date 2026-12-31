---
name: personal-update
description: Update the `personal` branch and what runs from it - merge an upstream release, build the server image and Mac app, rehearse on a backup, switch after approval, tag. Use when asked to update, deploy, roll back or tag `personal`, or to rebuild its Mac app.
---

# Update `personal`

The rules for the branch are in `AGENTS.md`. A change that only touches the Mac app skips the server parts of steps 3 to 5, and the reverse. A new merge is not required to ship a fix: start at step 2.

## 1. Merge

Work on a branch from `personal` and bring it in through a fork pull request, as `AGENTS.md` describes.

```sh
git fetch upstream --tags && git fetch origin
release="$(git tag -l 'v[0-9]*' --sort=-v:refname | head -1)"
git merge --no-ff "$release"
```

Then go through `docs/personal-changes.md` row by row:

- **Open upstream pull requests:** compare “Contains” with the pull request's head (`gh pr view <n> -R <upstream> --json state,headRefOid`) and bring in the commits after it. Where upstream has merged one, resolve to upstream's version and drop what only the older copy needed.
- **Upstream commits ahead of a release:** delete the rows the release contains.
- **Only on `personal`:** confirm each “Check”.

Update the release named at the top of the list.

The pull request's “PR metadata” check refuses any change to `CHANGELOG.md`, which a release merge always makes. That one message is expected; fix anything else it reports.

Compare migration folders with the release. For a pull request upstream has merged, check whether it landed under another folder name or with other SQL: the live database has already run `personal`'s copy. Keep that folder as it is and make the upstream one safe to apply on top.

Done when every row matches the branch, every open pull request is contained at its current head or has a stated reason to wait, and every migration that differs has a plan step 4 can prove.

## 2. Test

Run typecheck, `pnpm lint`, `pnpm checks`, `pnpm test`, `CONTENT_ENCRYPTION=on pnpm test:integration` (a development `.env` turns encryption off, which fails the encryption tests), then the web E2E suite on GitHub with `gh workflow run playwright.yml -R <fork> --ref personal` after pushing. `publish-image.smoke.sh` needs Bash 4 or later, so run it in a Linux container on a Mac.

Done when each suite passes, or each failure is shown to fail the same way on the plain release.

## 3. Build

**Server:** the workflow stays disabled between updates, because its inherited two-hour schedule helped get Actions switched off for the fork. Enable it, start it, and disable it again once the run has finished:

```sh
gh workflow enable publish-server-image.yml -R <fork>
gh workflow run publish-server-image.yml -R <fork> --ref personal
gh workflow disable publish-server-image.yml -R <fork>
```

It publishes `ghcr.io/<fork>/app:sha-<full commit>` for `linux/amd64` only. Verify anonymous access and the platform before deployment. If GitHub answers “Actions has been disabled for this repository”, the owner has to re-enable it on the fork's Actions page.

**Mac app:**

Use the same Keychain code signing identity for every build. On first setup, save its 40-character uppercase SHA-1 fingerprint from `security find-identity -v -p codesigning` in `~/.config/rakazo/mac-signing-identity`. Keep the private key in Keychain. If the identity is missing, stop and restore it before building.

```sh
unset CSC_IDENTITY_AUTO_DISCOVERY
RAKAZO_ALLOW_DEV_SECRETS=1 pnpm --filter @rakazo/web build
pnpm --filter @rakazo/desktop build
RAKAZO_ALLOW_DEV_SECRETS=1 pnpm --filter @rakazo/desktop exec electron-builder \
  --mac zip --arm64 --publish never --config electron-builder.personal.cjs
```

Setting `CSC_IDENTITY_AUTO_DISCOVERY` to `false` leaves the Node inspector enabled. Keep the zip and its SHA-256 in `artifacts/rakazo-personal/<short commit>/mac/`. Extract the zip and set `app` to the extracted `Rakazo.app` path. Verify the signature and Electron fuses before installing.

```sh
identity="$(cat "$HOME/.config/rakazo/mac-signing-identity")"
codesign --verify --deep --strict \
  -R="identifier \"dev.rakazo.desktop\" and certificate leaf = H\"$identity\"" "$app"
node apps/desktop/scripts/verify-fuses.cjs "$app"
test ! -e "$app/Contents/Resources/app-update.yml"
```

## 4. Back up and rehearse

Copy to the owner's computer, outside any repository and readable only by them: a `pg_dump -Fc`, the `rakazo_appdata` volume, and the install directory. The install directory holds `.env`, so the copy contains the encryption key.

Restore the dump into a throwaway Postgres of the same major version. Run the new image's `pnpm db:deploy` against it with `RAKAZO_DEPLOYED_MIGRATIONS` listing the running image's migrations. On Apple silicon, pass `--platform linux/amd64` to `docker pull` and `docker run` for the app image. Postgres can run natively. Use the real dump: a schema-only copy lacks the rows that track deferred migrations and the job queue, and gives a different result.

Done when the restored row counts match the live ones, the migration succeeds and the counts are unchanged after it.

## 5. Switch, after approval

Report the version, the changes, the rehearsal result, the expected downtime and the way back. Then stop. Continue only once the owner approves this switch, and confirms no bot is working.

**Server:** follow “升级与回退” in `docs/zh-CN/telegram-client.md`, with these additions:

- Check that no run is active, stop `web`, `api` and `worker`, and take a final dump plus the files changed since the backup.
- Save `.env` under a dated name, then change `RAKAZO_IMAGE_TAG`. Keep the official computer image, on the release just merged, unless `personal` changes `infra/sandboxes/computer`.
- Name `supervisor` along with `api`, `worker` and `web` in `up`.

Done when the row counts match the final dump, every service is healthy without restarts, the public address answers, and the logs show no new errors.

**Mac app:** quit the app, replace it in `/Applications` and open it. Done when it signs in and its requests succeed on the server.

If a check fails, go back: restore the saved `.env` and run `up` again, or reinstall the previous zip. Restore the database only if its data is damaged.

## 6. Tag

Tag what now runs, and only that:

```sh
git tag -a personal-vX.Y.Z-N <commit> -m "Server: ... / Mac app: ..."
git push origin personal-vX.Y.Z-N
```

`X.Y.Z` is the merged upstream release. `N` counts up from 1 for each release. The message says where the build runs and what changed.

Done when the tag is pushed and the previous image, zip and backup are still in place. Then remove older ones only with the owner's approval.
