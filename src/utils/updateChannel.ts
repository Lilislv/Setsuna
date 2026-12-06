import { invoke } from '@tauri-apps/api/core';
import { check, Update } from '@tauri-apps/plugin-updater';
import unstableChanges from '../unstable-changes.json';
import { parseUnstableVersion, type UnstableVersionInfo } from './unstableVersion';

/**
 * Update channels.
 * - stable: GitHub releases (endpoint from tauri.conf.json), the default.
 * - unstable: micro-builds published by `scripts/publish-unstable.mjs` to the
 *   fixed `unstable` GitHub pre-release. Rust picks whichever of unstable/stable
 *   is newer (see src-tauri/src/update_channel.rs).
 */
export type UpdateChannel = 'stable' | 'unstable';

export const normalizeUpdateChannel = (value: unknown): UpdateChannel =>
    value === 'unstable' ? 'unstable' : 'stable';

export interface UnstableChangeEntry {
    build: number;
    date?: string;
    /** Short commit hash at publish time, `-dirty` when the tree had uncommitted changes. */
    commit?: string;
    text: string;
}

export interface UnstableChanges {
    /** Stable version these entries are measured against. */
    baseVersion: string;
    /** Last published unstable build number for that base. */
    build: number;
    entries: UnstableChangeEntry[];
}

/** Accumulated "unstable vs stable" list bundled into this build. */
export const UNSTABLE_CHANGES = unstableChanges as UnstableChanges;

/** Set by publish-unstable.mjs at build time; null for stable/local builds. */
export const unstableBuildVersion = (): string | null => {
    const value = import.meta.env.VITE_SETSUNA_UNSTABLE_VERSION;
    return typeof value === 'string' && value.trim() ? value.trim() : null;
};

/** This build's unstable number and stable base, or null on stable/local builds. */
export const installedUnstableInfo = (): UnstableVersionInfo | null => {
    const info = parseUnstableVersion(unstableBuildVersion());
    if (!info) return null;
    const base = typeof UNSTABLE_CHANGES.baseVersion === 'string' && UNSTABLE_CHANGES.baseVersion ? UNSTABLE_CHANGES.baseVersion : info.base;
    return { ...info, base };
};

/** Newest first. */
export const unstableChangeEntries = (): UnstableChangeEntry[] =>
    [...(UNSTABLE_CHANGES.entries || [])].sort((a, b) => (b.build || 0) - (a.build || 0));

type ChannelUpdateMetadata = ConstructorParameters<typeof Update>[0] & { channel?: UpdateChannel };

export async function checkForChannelUpdate(channel: UpdateChannel): Promise<Update | null> {
    if (channel !== 'unstable') return check();
    const metadata = await invoke<ChannelUpdateMetadata | null>('check_unstable_update');
    return metadata ? new Update(metadata) : null;
}
