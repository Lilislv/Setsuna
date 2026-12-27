#!/usr/bin/env node
// Download the official Frida 16.7.19 core devkit (if missing), build the native
// `hari-engine` binary, and place it into `src-tauri/bin/` so Tauri bundles it
// directly inside Setsuna installers.
//
// Usage:
//   node scripts/build-hari-engine.mjs

import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, rmSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const FRIDA_VERSION = '16.7.19';
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ENGINE_DIR = join(ROOT, 'src-tauri', 'hari-engine');
const DEVKIT_DIR = join(ENGINE_DIR, '.devkit', FRIDA_VERSION);
const BIN_DIR = join(ROOT, 'src-tauri', 'bin');

function devkitAsset() {
    const plat = process.platform;
    const arch = process.arch;
    if (plat === 'win32' && arch === 'x64') {
        return {
            file: `frida-core-devkit-${FRIDA_VERSION}-windows-x86_64.tar.xz`,
            lib: 'frida-core.lib',
            outBin: 'hari-engine.exe',
        };
    }
    if (plat === 'linux' && arch === 'x64') {
        return {
            file: `frida-core-devkit-${FRIDA_VERSION}-linux-x86_64.tar.xz`,
            lib: 'libfrida-core.a',
            outBin: 'hari-engine',
        };
    }
    if (plat === 'darwin' && (arch === 'arm64' || arch === 'x64')) {
        const fridaArch = arch === 'arm64' ? 'arm64' : 'x86_64';
        return {
            file: `frida-core-devkit-${FRIDA_VERSION}-macos-${fridaArch}.tar.xz`,
            lib: 'libfrida-core.a',
            outBin: 'hari-engine',
        };
    }
    throw new Error(`Unsupported platform for hari-engine: ${plat}/${arch}`);
}

function run(cmd, args, options = {}) {
    const res = spawnSync(cmd, args, { stdio: 'inherit', ...options });
    if (res.error) throw res.error;
    if ((res.status ?? 1) !== 0) {
        process.exit(res.status ?? 1);
    }
}

const asset = devkitAsset();
mkdirSync(DEVKIT_DIR, { recursive: true });
const libPath = join(DEVKIT_DIR, asset.lib);

if (!existsSync(libPath)) {
    const url = `https://github.com/frida/frida/releases/download/${FRIDA_VERSION}/${asset.file}`;
    const archivePath = join(DEVKIT_DIR, asset.file);
    console.log(`[hari-engine] Downloading ${asset.file} …`);
    const curl = process.platform === 'win32' ? 'curl.exe' : 'curl';
    run(curl, ['-fL', '--retry', '3', '--retry-delay', '2', url, '-o', archivePath]);

    console.log(`[hari-engine] Extracting ${asset.file} …`);
    const tar = process.platform === 'win32' ? 'C:\\Windows\\System32\\tar.exe' : 'tar';
    run(tar, ['-xf', archivePath, '-C', DEVKIT_DIR]);
    rmSync(archivePath, { force: true });
}

console.log('[hari-engine] Building release binary …');
run('cargo', ['build', '--release'], {
    cwd: ENGINE_DIR,
    env: {
        ...process.env,
        HARI_FRIDA_DEVKIT_DIR: DEVKIT_DIR,
        CARGO_BUILD_JOBS: process.env.CARGO_BUILD_JOBS || '1',
    },
});

const built = join(ENGINE_DIR, 'target', 'release', asset.outBin);
if (!existsSync(built)) {
    throw new Error(`Expected built binary not found at ${built}`);
}

mkdirSync(BIN_DIR, { recursive: true });
const dest = join(BIN_DIR, asset.outBin);
copyFileSync(built, dest);
const mb = (statSync(dest).size / (1024 * 1024)).toFixed(2);
console.log(`[hari-engine] Ready: ${dest} (${mb} MB)`);
