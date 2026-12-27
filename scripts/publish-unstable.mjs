#!/usr/bin/env node
// Build a signed Windows NSIS installer and publish it to the "unstable" update channel.
//
// Usage (from the repo root, bash or PowerShell):
//   node scripts/publish-unstable.mjs --note "Что изменилось в этой сборке"
//   node scripts/publish-unstable.mjs --dry-run --note "..."   # nothing is written or uploaded
//   node scripts/publish-unstable.mjs --skip-build              # reuse an already built installer of the next version
//
// Options:
//   --note "text"   Entry for src/unstable-changes.json (repeatable). Without it the script asks.
//   --dry-run       Show the plan and the manifest; do not touch files, do not build, do not upload.
//   --skip-build    Do not run `tauri build`; the installer for the computed version must already exist.
//   --no-publish    Build and prepare latest.json, but do not upload to GitHub.
//   --yes           Do not ask for confirmation before uploading.
//
// What it does:
//   1. Reads the stable version from src/release-info.json. If it differs from the
//      baseVersion in src/unstable-changes.json, a stable release happened: the list resets.
//   2. Next unstable version = <stable with patch+1>-unstable.<N>, N = max(local, published) + 1,
//      so it is newer than the current stable and older than the next stable patch.
//      Setsuna shows it as "Unstable #N · на базе <stable>".
//   3. Appends the entry (build, date, short commit hash + `-dirty` if uncommitted) to src/unstable-changes.json (bundled into the app) and builds
//      with a temporary config override (version + createUpdaterArtifacts). Signing uses
//      TAURI_SIGNING_PRIVATE_KEY from env, or the local .tauri/setsuna-updater.key (gitignored).
//   4. Writes latest.json and uploads installer + .sig + latest.json to the fixed GitHub
//      pre-release `unstable` (not marked latest, so the stable endpoint is unaffected),
//      replacing the previous assets.
//   5. Leaves src/unstable-changes.json modified: commit it with the rest of the work.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';

const REPO = 'Lilislv/Setsuna';
const TAG = 'unstable';
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CHANGES_PATH = join(ROOT, 'src', 'unstable-changes.json');
const RELEASE_INFO_PATH = join(ROOT, 'src', 'release-info.json');
const TAURI_CONF_PATH = join(ROOT, 'src-tauri', 'tauri.conf.json');
const WORK_DIR = join(ROOT, 'src-tauri', 'target', 'unstable');
const NSIS_DIR = join(ROOT, 'src-tauri', 'target', 'release', 'bundle', 'nsis');
const LOCAL_KEY_PATH = join(ROOT, '.tauri', 'setsuna-updater.key');
const MANIFEST_URL = `https://github.com/${REPO}/releases/download/${TAG}/latest.json`;

// ---------- args ----------
const args = process.argv.slice(2);
const flags = new Set();
const notes = [];
for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--note') {
        const value = args[i + 1];
        if (value === undefined) fail('--note needs a text');
        notes.push(value);
        i += 1;
    } else if (arg.startsWith('--note=')) {
        notes.push(arg.slice('--note='.length));
    } else if (['--dry-run', '--skip-build', '--no-publish', '--yes', '--help', '-h'].includes(arg)) {
        flags.add(arg);
    } else {
        fail(`Unknown argument: ${arg}`);
    }
}
if (flags.has('--help') || flags.has('-h')) {
    const header = readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').filter((line) => line.startsWith('//'));
    console.log(header.map((line) => line.replace(/^\/\/ ?/, '')).join('\n'));
    process.exit(0);
}
const dryRun = flags.has('--dry-run');
const skipBuild = flags.has('--skip-build') || dryRun;
const publish = !flags.has('--no-publish') && !dryRun;

// ---------- helpers ----------
function fail(message) {
    console.error(`\n[publish-unstable] ${message}`);
    process.exit(1);
}
function log(message = '') {
    console.log(message);
}
function readJson(path) {
    return JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
}
function writeJson(path, value) {
    writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}
function nextPatch(version) {
    const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
    if (!match) fail(`Stable version "${version}" in src/release-info.json is not X.Y.Z`);
    return `${match[1]}.${match[2]}.${Number(match[3]) + 1}`;
}
function run(cmd, cmdArgs, options = {}) {
    const result = spawnSync(cmd, cmdArgs, { cwd: ROOT, stdio: 'inherit', ...options });
    if (result.error) throw result.error;
    return result.status ?? 1;
}
function gh(cmdArgs, { capture = false } = {}) {
    const result = spawnSync('gh', [...cmdArgs, '--repo', REPO], {
        cwd: ROOT,
        encoding: 'utf8',
        stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    });
    if (result.error) fail(`gh failed to start: ${result.error.message}. Is GitHub CLI installed and logged in?`);
    return result;
}
async function ask(question) {
    if (!process.stdin.isTTY) return '';
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
        return (await rl.question(question)).trim();
    } finally {
        rl.close();
    }
}
async function fetchPublishedManifest() {
    try {
        const response = await fetch(MANIFEST_URL, { redirect: 'follow' });
        if (response.status === 404) return null;
        if (!response.ok) return { error: `HTTP ${response.status}` };
        return await response.json();
    } catch (error) {
        return { error: error.message };
    }
}
function git(gitArgs) {
    // AGENTS.md: plain `git` may resolve to MSYS2 git on some machines; fall back to native Git.
    for (const cmd of ['git', 'C:\\Program Files\\Git\\cmd\\git.exe']) {
        const result = spawnSync(cmd, gitArgs, { cwd: ROOT, encoding: 'utf8' });
        if (!result.error && result.status === 0) return result.stdout;
    }
    return null;
}
/** Short HEAD hash, `-dirty` when the tree has uncommitted changes (besides the changes file itself). */
function currentCommit() {
    const hash = git(['rev-parse', '--short', 'HEAD'])?.trim();
    if (!hash) return '';
    const status = git(['status', '--porcelain']) ?? '';
    const dirty = status
        .split(/\r?\n/)
        .some((line) => line.trim() && !line.endsWith('src/unstable-changes.json'));
    return dirty ? `${hash}-dirty` : hash;
}
/** "#7 · 06.12 · c615035 · text", same as formatUnstableEntry in src/utils/unstableVersion.ts. */
function formatEntry(entry) {
    const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(entry.date || '');
    const date = match ? `${match[3]}.${match[2]}` : '';
    return [`#${entry.build}`, date, entry.commit || '', entry.text].filter(Boolean).join(' · ');
}
function buildNotes(changes, version) {
    const entries = [...changes.entries].sort((a, b) => b.build - a.build);
    const build = Number(version.split('-unstable.')[1]);
    const header = `Unstable #${build} · на базе ${changes.baseVersion} / based on ${changes.baseVersion} (${version})`;
    if (entries.length === 0) return `${header}\n—`;
    return [header, ...entries.map((entry) => `• ${formatEntry(entry)}`)].join('\n');
}

// ---------- plan ----------
const releaseInfo = readJson(RELEASE_INFO_PATH);
const tauriConf = readJson(TAURI_CONF_PATH);
const stableVersion = String(releaseInfo.displayVersion || '').trim();
const productName = tauriConf.productName || 'Setsuna';
const mainBin = tauriConf.mainBinaryName || productName;
const prefix = `${nextPatch(stableVersion)}-unstable.`;

const originalChangesText = existsSync(CHANGES_PATH) ? readFileSync(CHANGES_PATH, 'utf8') : null;
let changes = originalChangesText
    ? JSON.parse(originalChangesText.replace(/^\uFEFF/, ''))
    : { baseVersion: stableVersion, build: 0, entries: [] };
changes.entries = Array.isArray(changes.entries) ? changes.entries : [];
changes.build = Number.isInteger(changes.build) ? changes.build : 0;

log(`[publish-unstable] stable ${stableVersion}${dryRun ? '  (dry run)' : ''}`);
if (changes.baseVersion !== stableVersion) {
    log(`  stable changed ${changes.baseVersion} -> ${stableVersion}: unstable list resets`);
    changes = { baseVersion: stableVersion, build: 0, entries: [] };
}

const published = await fetchPublishedManifest();
let publishedBuild = 0;
if (published?.version && String(published.version).startsWith(prefix)) {
    publishedBuild = Number(String(published.version).slice(prefix.length)) || 0;
}
if (published?.error) {
    // Guessing 0 could reuse a number that is already published; only a dry run may go on.
    if (!dryRun) fail(`Could not read the published unstable manifest (${published.error}). Check the network and retry.`);
    log(`  ! could not read published manifest (${published.error}), assuming none for the dry run`);
}
log(`  published unstable: ${published?.version || 'none'}; local counter: ${changes.build}`);
const build = Math.max(changes.build, publishedBuild) + 1;
const version = `${prefix}${build}`;
log(`  next unstable version: ${version}`);

if (notes.length === 0 && !dryRun) {
    const answer = await ask('Что нового в этой сборке? (Enter — без записи): ');
    if (answer) notes.push(answer);
}
const today = new Date().toISOString().slice(0, 10);
const commit = currentCommit();
log(`  commit: ${commit || 'unknown'}`);
for (const text of notes.map((note) => note.trim()).filter(Boolean)) {
    changes.entries.push({ build, date: today, ...(commit ? { commit } : {}), text });
}
changes.build = build;
if (notes.length === 0) log('  ! no entry for this build: the list stays as it is');

const installerName = `${productName}_${version}_x64-setup.exe`;
const installerPath = join(NSIS_DIR, installerName);
const signaturePath = `${installerPath}.sig`;
const overridePath = join(WORK_DIR, 'tauri.unstable.conf.json');
const manifestPath = join(WORK_DIR, 'latest.json');
const notesPath = join(WORK_DIR, 'release-notes.md');
const notesText = buildNotes(changes, version);

log('\n--- accumulated list (shown in Setsuna) ---');
log(notesText);
log('-------------------------------------------\n');

// ---------- write + build ----------
if (dryRun) {
    log(`[dry run] would write ${CHANGES_PATH}`);
    log(`[dry run] would build: npm run tauri -- build --bundles nsis --config ${overridePath} -- --bin ${mainBin}`);
    log(`          env: CARGO_BUILD_JOBS=1 CARGO_PROFILE_RELEASE_CODEGEN_UNITS=2 VITE_SETSUNA_UNSTABLE_VERSION=${version}`);
    const keySource = process.env.TAURI_SIGNING_PRIVATE_KEY ? 'env TAURI_SIGNING_PRIVATE_KEY' : existsSync(LOCAL_KEY_PATH) ? '.tauri/setsuna-updater.key' : 'MISSING';
    log(`          signing key: ${keySource}`);
} else {
    mkdirSync(WORK_DIR, { recursive: true });
    writeJson(CHANGES_PATH, changes);
    if (!skipBuild) {
        if (process.platform === 'win32' && !existsSync(join(ROOT, 'src-tauri', 'bin', 'hari-engine.exe'))) {
            if (originalChangesText !== null) writeFileSync(CHANGES_PATH, originalChangesText, 'utf8');
            fail('Missing src-tauri/bin/hari-engine.exe. Run `node scripts/build-hari-engine.mjs` first.');
        }
        writeJson(overridePath, { version, bundle: { createUpdaterArtifacts: true } });
        const env = {
            ...process.env,
            CARGO_BUILD_JOBS: '1',
            CARGO_PROFILE_RELEASE_CODEGEN_UNITS: '2',
            VITE_SETSUNA_UNSTABLE_VERSION: version,
        };
        if (!env.TAURI_SIGNING_PRIVATE_KEY) {
            if (!existsSync(LOCAL_KEY_PATH)) {
                if (originalChangesText !== null) writeFileSync(CHANGES_PATH, originalChangesText, 'utf8');
                fail('No TAURI_SIGNING_PRIVATE_KEY in env and no .tauri/setsuna-updater.key: cannot sign the update.');
            }
            env.TAURI_SIGNING_PRIVATE_KEY = readFileSync(LOCAL_KEY_PATH, 'utf8');
        }
        if (env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD === undefined) env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD = '';
        log(`[build] ${version} …`);
        const status = run(
            'npm',
            ['run', 'tauri', '--', 'build', '--bundles', 'nsis', '--config', overridePath, '--', '--bin', mainBin],
            { env, shell: process.platform === 'win32' },
        );
        if (status !== 0) {
            if (originalChangesText !== null) writeFileSync(CHANGES_PATH, originalChangesText, 'utf8');
            fail(`tauri build failed (exit ${status}); src/unstable-changes.json restored.`);
        }
    }
}

// ---------- manifest ----------
const haveArtifacts = existsSync(installerPath) && existsSync(signaturePath);
if (!haveArtifacts && !dryRun) {
    fail(`Missing ${installerName} or its .sig in ${NSIS_DIR}. Build with --skip-build only after a build of ${version}.`);
}
const signature = haveArtifacts ? readFileSync(signaturePath, 'utf8').trim() : '<signature from .sig after build>';
const downloadUrl = `https://github.com/${REPO}/releases/download/${TAG}/${encodeURIComponent(installerName)}`;
const manifest = {
    version,
    notes: notesText,
    pub_date: new Date().toISOString(),
    platforms: {
        'windows-x86_64': { signature, url: downloadUrl },
        'windows-x86_64-nsis': { signature, url: downloadUrl },
    },
};
if (dryRun) {
    log(`\n[dry run] latest.json would be:\n${JSON.stringify(manifest, null, 2)}`);
} else {
    writeJson(manifestPath, manifest);
    writeFileSync(notesPath, `${notesText}\n`, 'utf8');
    log(`[manifest] ${manifestPath}`);
}

// ---------- publish ----------
const uploadPlan = [
    `gh release view ${TAG} (create it as a pre-release on dev if missing, --latest=false)`,
    `gh release upload ${TAG} ${installerName} ${installerName}.sig --clobber`,
    `gh release upload ${TAG} latest.json --clobber   (last, so the manifest never points to a missing file)`,
    `gh release delete-asset ${TAG} <older Setsuna_*-setup.exe(.sig)>`,
];
if (!publish) {
    log(`\n[${dryRun ? 'dry run' : 'no-publish'}] would publish to https://github.com/${REPO}/releases/tag/${TAG}:`);
    for (const step of uploadPlan) log(`  ${step}`);
    if (!dryRun) log(`\nsrc/unstable-changes.json updated (build ${build}). Not uploaded.`);
    process.exit(0);
}

if (!flags.has('--yes')) {
    const answer = await ask(`Опубликовать ${version} в канал unstable на GitHub (${REPO})? [y/N] `);
    if (!/^(y|yes|д|да)$/i.test(answer)) {
        log('Отменено. Сборка и latest.json остались локально; src/unstable-changes.json уже обновлён.');
        process.exit(0);
    }
}

const view = gh(['release', 'view', TAG, '--json', 'assets,isPrerelease'], { capture: true });
let assets = [];
if (view.status === 0) {
    assets = (JSON.parse(view.stdout).assets || []).map((asset) => asset.name);
    if (gh(['release', 'edit', TAG, '--prerelease', '--latest=false', '--title', `Setsuna unstable ${version}`, '--notes-file', notesPath]).status !== 0) {
        fail('gh release edit failed');
    }
} else {
    log(`[gh] creating pre-release ${TAG}`);
    const created = gh(['release', 'create', TAG, '--prerelease', '--latest=false', '--target', 'dev', '--title', `Setsuna unstable ${version}`, '--notes-file', notesPath]);
    if (created.status !== 0) fail('gh release create failed');
}
if (gh(['release', 'upload', TAG, installerPath, signaturePath, '--clobber']).status !== 0) fail('Uploading the installer failed');
if (gh(['release', 'upload', TAG, manifestPath, '--clobber']).status !== 0) fail('Uploading latest.json failed');
for (const name of assets) {
    if (/^.+_x64-setup\.exe(\.sig)?$/.test(name) && name !== installerName && name !== `${installerName}.sig`) {
        gh(['release', 'delete-asset', TAG, name, '--yes']);
    }
}
log(`\nPublished ${version}: https://github.com/${REPO}/releases/tag/${TAG}`);
log('Commit src/unstable-changes.json together with the code of this build.');
