# Release And Updates

Setsuna uses the Tauri v2 updater. Release builds attach `latest.json` and signed NSIS artifacts to the newest GitHub release.

## One-Time Setup

1. Add the updater private key to GitHub repository secrets as `TAURI_SIGNING_PRIVATE_KEY`.
2. If the private key has a password, add it as `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`.
3. Keep `.tauri/setsuna-updater.key` local only. It is ignored by git.

## Publishing A Release

1. Choose a semantic version greater than the latest published version, for example `0.2.0`.
2. Set this same version in `src/release-info.json` (`displayVersion`), `package.json`, `package-lock.json`, `src-tauri/Cargo.toml`, `src-tauri/Cargo.lock`, and `src-tauri/tauri.conf.json`. Run `node scripts/verify-release.mjs`.
3. Increase `buildNumber` by one for release diagnostics. Since 0.2.0, updater ordering uses the actual semantic version. Existing 0.0.4 installations can update to 0.2.0.
4. Commit the release changes.
5. Push the matching release tag, for example `v0.2.0`. CI checks the tag and version metadata agree.
6. Wait for the `Release` workflow to finish.
7. Open the draft GitHub release, edit notes, and publish it.

The app checks:

```text
https://github.com/Lilislv/Setsuna/releases/latest/download/latest.json
```

## Local Signed Build

Ordinary local previews use `npm run desktop:local`. They keep the release version
and canonical installer filename. Do not publish artifacts produced by `desktop:local`.

For local release verification:

```powershell
$env:CI="true"
$env:TAURI_SIGNING_PRIVATE_KEY=Get-Content "C:\pr\txthk\.tauri\setsuna-updater.key" -Raw
$env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD=""
npm run desktop:release
```

## Unstable Channel (Micro-Updates)

Settings → Updates has an update channel: **Stable** (default, the GitHub releases above)
or **Unstable**. Unstable installs check
`https://github.com/Lilislv/Setsuna/releases/download/unstable/latest.json` through the
`check_unstable_update` command (`src-tauri/src/update_channel.rs`) and also the stable
endpoint, and are offered whichever build is newer. Windows only.

Publish a local build to the unstable channel:

```bash
node scripts/publish-unstable.mjs --note "Что изменилось в этой сборке"
node scripts/publish-unstable.mjs --dry-run --note "..."   # plan only, nothing written or uploaded
```

- Version: `<stable with patch+1>-unstable.<N>`, e.g. `0.6.1-unstable.3`. It is newer than
  stable `0.6.0` and older than stable `0.6.1`. Nothing in the committed version files changes;
  the build gets a temporary `--config` override in `src-tauri/target/unstable/`.
- Signing: `TAURI_SIGNING_PRIVATE_KEY` from env, otherwise the local `.tauri/setsuna-updater.key`.
- Assets (installer, `.sig`, `latest.json`) go to the fixed GitHub pre-release `unstable`,
  replaced each time. It is not marked latest, so `releases/latest` keeps serving stable.
- `src/unstable-changes.json` collects one line per build: everything that differs from the
  current stable. It is bundled into the app (Settings → Updates on an unstable build) and
  sent as the update notes. When `src/release-info.json` gets a new stable version, the next
  run resets the list and the counter. Commit the file with the build's code.
