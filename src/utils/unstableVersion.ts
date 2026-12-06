// Pure helpers for the unstable channel's user-facing labels (no Tauri imports, unit-tested).
// Internal semver: `<stable with patch+1>-unstable.N`, e.g. 0.6.1-unstable.7 for stable 0.6.0.
// scripts/publish-unstable.mjs formats release notes the same way (keep them in step).

export interface UnstableVersionInfo {
    raw: string;
    build: number;
    /** Stable version the build is based on (patch - 1). */
    base: string;
}

export interface UnstableEntryLike {
    build: number;
    date?: string;
    commit?: string;
    text: string;
}

export function parseUnstableVersion(version: string | null | undefined): UnstableVersionInfo | null {
    const match = /^(\d+)\.(\d+)\.(\d+)-unstable\.(\d+)$/.exec(String(version || '').trim());
    if (!match) return null;
    const patch = Number(match[3]);
    if (patch < 1) return null;
    return { raw: match[0], build: Number(match[4]), base: `${match[1]}.${match[2]}.${patch - 1}` };
}

/** "Unstable #7 · на базе 0.6.0" / "Unstable #7 · based on 0.6.0". */
export function unstableVersionLabel(info: Pick<UnstableVersionInfo, 'build' | 'base'>, isEn: boolean): string {
    return `Unstable #${info.build} · ${isEn ? 'based on' : 'на базе'} ${info.base}`;
}

/** Any version string for display: unstable versions get the friendly label, others stay as is. */
export function displayVersion(version: string, isEn: boolean): string {
    const info = parseUnstableVersion(version);
    return info ? unstableVersionLabel(info, isEn) : version;
}

/** "2026-12-06" -> "06.12". */
export function shortEntryDate(date: string | undefined): string {
    const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(date || '');
    return match ? `${match[3]}.${match[2]}` : '';
}

/** "#7 · 06.12 · c615035 · text" (missing parts are skipped). */
export function formatUnstableEntry(entry: UnstableEntryLike): string {
    return [`#${entry.build}`, shortEntryDate(entry.date), entry.commit || '', entry.text]
        .filter(Boolean)
        .join(' · ');
}
