import type { CaptureSourceBinding, ReadingSpeedSample, Tab, TabStats } from '../../utils/constants';
import type { HariBinding } from '../hari/hariTypes';
import { mergeBoardNotes, sanitizeBoardNote, type TabBoardNote } from '../board/boardTypes';

export const TAB_SYNC_MANIFEST_FILENAME = 'setsuna_tabs_sync.json';
export const TAB_SYNC_SCHEMA_VERSION = 1;
export const TAB_SYNC_LEDGER_STORAGE_KEY = 'setsuna-tab-sync-ledger-v1';
export const TAB_SYNC_DEVICE_ID_KEY = 'setsuna-tab-sync-device-id-v1';
export const TAB_SYNC_DELETED_UIDS_KEY = 'setsuna-tab-sync-deleted-uids-v1';
export const TAB_SYNC_LAST_AUTO_BACKUP_KEY = 'setsuna-tab-sync-last-auto-backup-v1';
const EMPTY_WIPE_GUARD_MIN_LINES = 50;

export interface TabSyncHariHint {
    exeName?: string;
    scriptPath?: string;
    scriptName?: string;
    runtime?: 'qjs' | 'v8';
}

export interface TabSyncManifestEntry {
    uid: string;
    name: string;
    status: NonNullable<Tab['status']>;
    archived: boolean;
    lineCount: number;
    contentHash: string;
    metaHash: string;
    rev: number;
    updatedAt: number;
    updatedBy: string;
    updatedByDeviceId: string;
    stats: TabStats;
    ankiDeck: string | null;
    hariHint?: TabSyncHariHint | null;
    captureSourceName?: string | null;
    boardNotes?: TabBoardNote[];
    driveFileId?: string;
    tailPreview: string[];
    deletedAt?: number | null;
    deletedBy?: string | null;
}

export interface TabSyncManifest {
    schemaVersion: number;
    updatedAt: number;
    tabs: Record<string, TabSyncManifestEntry>;
}

export interface TabSyncPayload {
    version: 1;
    uid: string;
    rev: number;
    contentHash: string;
    lines: string[];
    lineFurigana?: unknown[];
    speedSamples?: ReadingSpeedSample[];
}

export interface TabSyncLedgerEntry {
    uid: string;
    lastSyncedRev: number;
    lastSyncedContentHash: string;
    lastSyncedMetaHash: string;
    lastSyncedLineCount: number;
    lastSyncedAt: number;
    lastRemoteDeletedAt?: number | null;
}

export type TabSyncLedger = Record<string, TabSyncLedgerEntry>;

export type TabSyncConflictReason = 'first_sync_match' | 'both_modified' | 'local_emptied';

export interface TabSyncSideSummary {
    name: string;
    status: NonNullable<Tab['status']>;
    archived: boolean;
    lineCount: number;
    chars: number;
    time: number;
    boardCount: number;
    tailPreview: string[];
    updatedAt: number;
    deviceName: string;
}

export interface TabSyncConflict {
    /** Stable key for this conflict entry (remote.uid). */
    uid: string;
    localTabId: number;
    localUid: string;
    reason: TabSyncConflictReason;
    local: TabSyncSideSummary;
    remote: TabSyncSideSummary;
    remoteEntry: TabSyncManifestEntry;
}

export type TabSyncConflictChoice = 'cloud' | 'local' | 'both';

export interface TabSyncPushAction {
    localTabId: number;
    uid: string;
    uploadPayload: boolean;
    reason: 'new_local' | 'local_changed' | 'meta_merged';
    prevRemoteRev: number;
    prevDriveFileId?: string;
    clearRemoteDeleted?: boolean;
}

export interface TabSyncPullAction {
    localTabId: number | null;
    uid: string;
    remote: TabSyncManifestEntry;
    mergeLocalMeta: boolean;
}

export interface TabSyncArchiveAction {
    localTabId: number;
    uid: string;
    remote: TabSyncManifestEntry;
}

export interface TabSyncRemoteDeleteAction {
    uid: string;
    remote: TabSyncManifestEntry;
}

export interface TabSyncLinkOnlyAction {
    localTabId: number;
    uid: string;
    remote: TabSyncManifestEntry;
}

export interface TabSyncPlan {
    pushes: TabSyncPushAction[];
    pulls: TabSyncPullAction[];
    archiveFromRemoteDelete: TabSyncArchiveAction[];
    markRemoteDeleted: TabSyncRemoteDeleteAction[];
    linkOnly: TabSyncLinkOnlyAction[];
    conflicts: TabSyncConflict[];
}

export function emptyTabSyncManifest(): TabSyncManifest {
    return {
        schemaVersion: TAB_SYNC_SCHEMA_VERSION,
        updatedAt: 0,
        tabs: {},
    };
}

export function normalizeTabSyncManifest(raw: unknown): TabSyncManifest {
    if (!raw || typeof raw !== 'object') return emptyTabSyncManifest();
    const obj = raw as Record<string, unknown>;
    const rawTabs = obj.tabs && typeof obj.tabs === 'object' ? (obj.tabs as Record<string, unknown>) : {};
    const tabs: Record<string, TabSyncManifestEntry> = {};
    for (const [key, value] of Object.entries(rawTabs)) {
        if (!value || typeof value !== 'object') continue;
        const entry = value as Record<string, unknown>;
        const uid = typeof entry.uid === 'string' && entry.uid.trim() ? entry.uid.trim() : key.trim();
        if (!uid) continue;
        const rawStats = entry.stats && typeof entry.stats === 'object' ? (entry.stats as Record<string, unknown>) : {};
        const rawBoard = Array.isArray(entry.boardNotes)
            ? entry.boardNotes.map(sanitizeBoardNote).filter((n): n is TabBoardNote => Boolean(n))
            : [];
        const rawStatus = typeof entry.status === 'string' ? entry.status : 'reading';
        const status: NonNullable<Tab['status']> =
            rawStatus === 'planned' || rawStatus === 'reading' || rawStatus === 'paused' || rawStatus === 'completed'
                ? rawStatus
                : 'reading';
        const rawHari = entry.hariHint && typeof entry.hariHint === 'object'
            ? (entry.hariHint as Record<string, unknown>)
            : null;
        const hariHint: TabSyncHariHint | null = rawHari
            ? sanitizeHariHint({
                exeName: typeof rawHari.exeName === 'string' ? rawHari.exeName : undefined,
                scriptPath: typeof rawHari.scriptPath === 'string' ? rawHari.scriptPath : undefined,
                scriptName: typeof rawHari.scriptName === 'string' ? rawHari.scriptName : undefined,
                runtime: rawHari.runtime === 'v8' ? 'v8' : rawHari.runtime === 'qjs' ? 'qjs' : undefined,
            })
            : null;
        tabs[uid] = {
            uid,
            name: typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : 'Tab',
            status,
            archived: Boolean(entry.archived),
            lineCount: Math.max(0, Number(entry.lineCount) || 0),
            contentHash: typeof entry.contentHash === 'string' ? entry.contentHash : '',
            metaHash: typeof entry.metaHash === 'string' ? entry.metaHash : '',
            rev: Math.max(1, Number(entry.rev) || 1),
            updatedAt: Math.max(0, Number(entry.updatedAt) || 0),
            updatedBy: typeof entry.updatedBy === 'string' ? entry.updatedBy : '',
            updatedByDeviceId: typeof entry.updatedByDeviceId === 'string' ? entry.updatedByDeviceId : '',
            stats: {
                chars: Math.max(0, Number(rawStats.chars) || 0),
                words: Math.max(0, Number(rawStats.words) || 0),
                sentences: Math.max(0, Number(rawStats.sentences) || 0),
                time: Math.max(0, Number(rawStats.time) || 0),
            },
            ankiDeck: typeof entry.ankiDeck === 'string' && entry.ankiDeck.trim() ? entry.ankiDeck.trim() : null,
            hariHint,
            captureSourceName:
                typeof entry.captureSourceName === 'string' && entry.captureSourceName.trim()
                    ? entry.captureSourceName.trim()
                    : null,
            boardNotes: rawBoard,
            driveFileId: typeof entry.driveFileId === 'string' && entry.driveFileId.trim() ? entry.driveFileId.trim() : undefined,
            tailPreview: Array.isArray(entry.tailPreview)
                ? entry.tailPreview.filter((v): v is string => typeof v === 'string').slice(-3)
                : [],
            deletedAt: typeof entry.deletedAt === 'number' && entry.deletedAt > 0 ? entry.deletedAt : null,
            deletedBy: typeof entry.deletedBy === 'string' && entry.deletedBy.trim() ? entry.deletedBy.trim() : null,
        };
    }
    return {
        schemaVersion: Number(obj.schemaVersion) || TAB_SYNC_SCHEMA_VERSION,
        updatedAt: Math.max(0, Number(obj.updatedAt) || 0),
        tabs,
    };
}

export function normalizeTabSyncName(name: string): string {
    return (name || '').normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
}

export function isSyncableTextTab(tab: Tab | null | undefined): tab is Tab {
    if (!tab) return false;
    if (tab.mode && tab.mode !== 'text') return false;
    if (tab.shared?.role === 'viewer') return false;
    if (tab.historyTail) return false;
    return true;
}

export function isUntouchedDefaultTab(tab: Tab): boolean {
    return (
        tab.lines.length === 0
        && !tab.archived
        && (tab.stats?.chars || 0) === 0
        && (tab.stats?.time || 0) === 0
        && (!tab.boardNotes || tab.boardNotes.length === 0)
        && !tab.ankiDeck
        && !tab.hari?.exeName
        && !tab.hari?.scriptPath
    );
}

export function generateTabSyncUid(): string {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
        return crypto.randomUUID();
    }
    return `tab-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

const ABSOLUTE_PATH_RE = /^([a-zA-Z]:[\\/]|\/|\\\\)/;

export function sanitizeHariHint(hint: TabSyncHariHint | null | undefined): TabSyncHariHint | null {
    if (!hint) return null;
    const rawExe = (hint.exeName || '').trim();
    const exeName = rawExe ? (rawExe.split(/[\\/]/).pop() || rawExe).trim() : '';
    const rawScriptPath = (hint.scriptPath || '').trim();
    // Only sync relative built-in Hari script paths; machine-specific absolute paths stay local.
    const scriptPath = rawScriptPath && !ABSOLUTE_PATH_RE.test(rawScriptPath) ? rawScriptPath : '';
    const scriptName = (hint.scriptName || '').trim();
    const runtime = hint.runtime === 'v8' ? 'v8' : hint.runtime === 'qjs' ? 'qjs' : undefined;
    if (!exeName && !scriptPath && !scriptName) return null;
    return {
        ...(exeName ? { exeName } : {}),
        ...(scriptPath ? { scriptPath } : {}),
        ...(scriptName ? { scriptName } : {}),
        ...(runtime ? { runtime } : {}),
    };
}

export function extractSyncHariHint(hari: HariBinding | null | undefined): TabSyncHariHint | null {
    if (!hari) return null;
    return sanitizeHariHint({
        exeName: hari.exeName,
        scriptPath: hari.scriptPath,
        scriptName: hari.scriptName,
        runtime: hari.runtime,
    });
}

export function extractSyncCaptureName(captureSource: CaptureSourceBinding | null | undefined): string | null {
    if (!captureSource || captureSource.sourceType === 'remote') return null;
    const raw = (captureSource.name || '').trim();
    if (!raw) return null;
    return (raw.split(/[\\/]/).pop() || raw).trim() || null;
}

const lineHashCache = new WeakMap<readonly string[], string>();

/** Fast deterministic dual-FNV-1a hash of a tab's full line array (cached by array reference). */
export function hashTabLines(lines: readonly string[]): string {
    const cached = lineHashCache.get(lines);
    if (cached) return cached;

    let h1 = 0x811c9dc5;
    let h2 = 0x01000193;
    let totalChars = 0;

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i] || '';
        totalChars += line.length;
        for (let j = 0; j < line.length; j++) {
            const c = line.charCodeAt(j);
            h1 ^= c;
            h1 = Math.imul(h1, 0x01000193) >>> 0;
            h2 ^= (c + i + 1) & 0xffff;
            h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
        }
        // Line boundary separator so ["ab","c"] != ["a","bc"]
        h1 ^= 0x1f;
        h1 = Math.imul(h1, 0x01000193) >>> 0;
        h2 ^= 0x1f;
        h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
    }

    const digest = `v1:${lines.length}:${totalChars}:${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
    lineHashCache.set(lines, digest);
    return digest;
}

function hashStringSimple(input: string): string {
    let h1 = 0x811c9dc5;
    let h2 = 0x9e3779b1;
    for (let i = 0; i < input.length; i++) {
        const c = input.charCodeAt(i);
        h1 ^= c;
        h1 = Math.imul(h1, 0x01000193) >>> 0;
        h2 ^= c + ((i & 0xff) << 1);
        h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
    }
    return `m1:${input.length}:${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

export function hashTabMeta(tab: {
    name: string;
    status?: Tab['status'];
    archived?: boolean;
    ankiDeck?: string | null;
    hariHint?: TabSyncHariHint | null;
    captureSourceName?: string | null;
    stats?: TabStats;
    boardNotes?: readonly TabBoardNote[];
}): string {
    const notes = (tab.boardNotes || [])
        .map((n) => [n.id, n.title, n.body, n.example || '', n.kind, n.pinned ? 1 : 0, n.updatedAt, n.authorName, n.editedByName || ''])
        .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
    const canonical = JSON.stringify([
        (tab.name || '').trim(),
        tab.status || 'reading',
        Boolean(tab.archived),
        (tab.ankiDeck || '').trim(),
        tab.hariHint ? [tab.hariHint.exeName || '', tab.hariHint.scriptPath || '', tab.hariHint.scriptName || '', tab.hariHint.runtime || ''] : null,
        (tab.captureSourceName || '').trim(),
        [tab.stats?.chars || 0, tab.stats?.words || 0, tab.stats?.sentences || 0, tab.stats?.time || 0],
        notes,
    ]);
    return hashStringSimple(canonical);
}

export function buildTailPreview(lines: readonly string[], limit = 3): string[] {
    const preview: string[] = [];
    for (let i = lines.length - 1; i >= 0 && preview.length < limit; i--) {
        const clean = (lines[i] || '').replace(/\s+/g, ' ').trim();
        if (!clean) continue;
        preview.push(clean.length > 140 ? `${clean.slice(0, 139)}…` : clean);
    }
    return preview.reverse();
}

export function tabToManifestEntry(
    tab: Tab,
    opts: {
        uid: string;
        rev: number;
        updatedAt: number;
        deviceName: string;
        deviceId: string;
        driveFileId?: string;
        deletedAt?: number | null;
        deletedBy?: string | null;
    },
): TabSyncManifestEntry {
    const hariHint = extractSyncHariHint(tab.hari);
    const captureSourceName = extractSyncCaptureName(tab.captureSource);
    const status: NonNullable<Tab['status']> = tab.status || 'reading';
    const stats: TabStats = {
        chars: Math.max(0, Number(tab.stats?.chars) || 0),
        words: Math.max(0, Number(tab.stats?.words) || 0),
        sentences: Math.max(0, Number(tab.stats?.sentences) || 0),
        time: Math.max(0, Number(tab.stats?.time) || 0),
    };
    const boardNotes = tab.boardNotes ? tab.boardNotes.map((n) => ({ ...n })) : [];
    const contentHash = hashTabLines(tab.lines);
    const metaHash = hashTabMeta({
        name: tab.name,
        status,
        archived: Boolean(tab.archived),
        ankiDeck: tab.ankiDeck || null,
        hariHint,
        captureSourceName,
        stats,
        boardNotes,
    });

    return {
        uid: opts.uid,
        name: (tab.name || '').trim() || `Tab ${tab.id}`,
        status,
        archived: Boolean(tab.archived),
        lineCount: tab.lines.length,
        contentHash,
        metaHash,
        rev: opts.rev,
        updatedAt: opts.updatedAt,
        updatedBy: opts.deviceName,
        updatedByDeviceId: opts.deviceId,
        stats,
        ankiDeck: tab.ankiDeck?.trim() || null,
        hariHint,
        captureSourceName,
        boardNotes,
        ...(opts.driveFileId ? { driveFileId: opts.driveFileId } : {}),
        tailPreview: buildTailPreview(tab.lines),
        deletedAt: opts.deletedAt ?? null,
        deletedBy: opts.deletedBy ?? null,
    };
}

export function tabToSyncPayload(tab: Tab, uid: string, rev: number): TabSyncPayload {
    const hasFurigana = Array.isArray(tab.lineFurigana)
        && tab.lineFurigana.length === tab.lines.length
        && tab.lineFurigana.some((item) => item != null);
    return {
        version: 1,
        uid,
        rev,
        contentHash: hashTabLines(tab.lines),
        lines: tab.lines,
        ...(hasFurigana ? { lineFurigana: tab.lineFurigana } : {}),
        ...(Array.isArray(tab.speedSamples) && tab.speedSamples.length > 0
            ? { speedSamples: tab.speedSamples.slice(-500) }
            : {}),
    };
}

export function mergeHariWithRemoteHint(
    localHari: HariBinding | null | undefined,
    remoteHint: TabSyncHariHint | null | undefined,
): HariBinding | null | undefined {
    const hint = sanitizeHariHint(remoteHint);
    if (!hint) return localHari;
    if (localHari) {
        return {
            ...localHari,
            exeName: hint.exeName || localHari.exeName,
            scriptPath: hint.scriptPath || localHari.scriptPath,
            ...(hint.scriptName ? { scriptName: hint.scriptName } : {}),
            ...(hint.runtime ? { runtime: hint.runtime } : {}),
        };
    }
    if (!hint.exeName && !hint.scriptPath) return localHari;
    return {
        enabled: false,
        exeName: hint.exeName || '',
        scriptPath: hint.scriptPath || '',
        ...(hint.scriptName ? { scriptName: hint.scriptName } : {}),
        ...(hint.runtime ? { runtime: hint.runtime } : {}),
    };
}

export function mergeCaptureSourceWithRemoteName(
    localCapture: CaptureSourceBinding | null | undefined,
    remoteName: string | null | undefined,
): CaptureSourceBinding | null | undefined {
    if (localCapture?.name) return localCapture;
    const clean = (remoteName || '').trim();
    if (!clean) return localCapture;
    return {
        name: clean,
        active: true,
        sourceType: 'local',
    };
}

/** Applies a pulled cloud tab entry + payload onto an existing local tab or constructs a new local tab. */
export function applyCloudTabToLocal(
    localTab: Tab | null,
    remote: TabSyncManifestEntry,
    payload: TabSyncPayload | null,
    opts: {
        allocateTabId: () => number;
        mergeBoard?: boolean;
        forceName?: string;
    },
): Tab {
    const lines = payload && Array.isArray(payload.lines)
        ? payload.lines.filter((line): line is string => typeof line === 'string')
        : (localTab?.lines || []);
    const lineFurigana = payload?.lineFurigana && payload.lineFurigana.length === lines.length
        ? payload.lineFurigana
        : (localTab && payload == null ? localTab.lineFurigana : undefined);
    const speedSamples = payload?.speedSamples
        ? payload.speedSamples
        : localTab?.speedSamples;

    const mergedBoard = opts.mergeBoard && localTab?.boardNotes?.length
        ? mergeBoardNotes(localTab.boardNotes, remote.boardNotes || [])
        : (remote.boardNotes ? remote.boardNotes.map((n) => ({ ...n })) : []);

    const stats: TabStats = {
        chars: remote.stats?.chars ?? Array.from(lines.join('')).length,
        words: remote.stats?.words ?? 0,
        sentences: remote.stats?.sentences ?? 0,
        time: remote.stats?.time ?? 0,
    };

    if (localTab) {
        return {
            ...localTab,
            uid: remote.uid,
            name: opts.forceName || remote.name,
            lines,
            ...(lineFurigana ? { lineFurigana } : { lineFurigana: undefined }),
            lineCount: lines.length,
            historyTail: false,
            stats,
            status: remote.status,
            archived: remote.archived,
            speedSamples,
            ankiDeck: remote.ankiDeck ?? localTab.ankiDeck ?? null,
            hari: mergeHariWithRemoteHint(localTab.hari, remote.hariHint),
            captureSource: mergeCaptureSourceWithRemoteName(localTab.captureSource, remote.captureSourceName),
            boardNotes: mergedBoard,
        };
    }

    return {
        id: opts.allocateTabId(),
        uid: remote.uid,
        name: opts.forceName || remote.name,
        lines,
        ...(lineFurigana ? { lineFurigana } : {}),
        lineCount: lines.length,
        historyTail: false,
        mode: 'text',
        stats,
        status: remote.status,
        archived: remote.archived,
        speedSamples: speedSamples || [],
        ankiDeck: remote.ankiDeck ?? null,
        hari: mergeHariWithRemoteHint(null, remote.hariHint),
        captureSource: mergeCaptureSourceWithRemoteName(null, remote.captureSourceName),
        boardNotes: mergedBoard,
    };
}

/** Merges metadata/boardNotes when both devices have identical lines (no line conflict). */
export function mergeEqualContentMetadata(
    localTab: Tab,
    remote: TabSyncManifestEntry,
): Tab {
    const mergedBoard = mergeBoardNotes(localTab.boardNotes || [], remote.boardNotes || []);
    const mergedStats: TabStats = {
        chars: Math.max(localTab.stats?.chars || 0, remote.stats?.chars || 0),
        words: Math.max(localTab.stats?.words || 0, remote.stats?.words || 0),
        sentences: Math.max(localTab.stats?.sentences || 0, remote.stats?.sentences || 0),
        time: Math.max(localTab.stats?.time || 0, remote.stats?.time || 0),
    };
    return {
        ...localTab,
        uid: remote.uid,
        stats: mergedStats,
        boardNotes: mergedBoard,
        ankiDeck: localTab.ankiDeck ?? remote.ankiDeck ?? null,
        hari: mergeHariWithRemoteHint(localTab.hari, remote.hariHint),
        captureSource: mergeCaptureSourceWithRemoteName(localTab.captureSource, remote.captureSourceName),
    };
}

function summarizeLocalTab(tab: Tab, deviceName: string, now: number): TabSyncSideSummary {
    return {
        name: (tab.name || '').trim() || `Tab ${tab.id}`,
        status: tab.status || 'reading',
        archived: Boolean(tab.archived),
        lineCount: tab.lines.length,
        chars: Math.max(0, Number(tab.stats?.chars) || 0),
        time: Math.max(0, Number(tab.stats?.time) || 0),
        boardCount: tab.boardNotes?.length || 0,
        tailPreview: buildTailPreview(tab.lines),
        updatedAt: now,
        deviceName,
    };
}

function summarizeRemoteEntry(remote: TabSyncManifestEntry): TabSyncSideSummary {
    return {
        name: remote.name,
        status: remote.status,
        archived: remote.archived,
        lineCount: remote.lineCount,
        chars: remote.stats?.chars || 0,
        time: remote.stats?.time || 0,
        boardCount: remote.boardNotes?.length || 0,
        tailPreview: remote.tailPreview || [],
        updatedAt: remote.updatedAt,
        deviceName: remote.updatedBy || 'Cloud',
    };
}

/**
 * Pure 3-way sync planner comparing local texthooker tabs, cloud manifest, and
 * this device's sync ledger.
 *
 * Design guarantees:
 * - Never auto-overwrites when both sides diverged or on first-sync name collision
 *   with differing content: always surfaces an explicit `TabSyncConflict`.
 * - Never silently deletes a local tab when another device deleted it: moves it to
 *   Archive (`archiveFromRemoteDelete`) after saving a local safety snapshot.
 * - Never pushes an accidental 0-line wipe over a non-empty cloud tab (`local_emptied` conflict).
 */
export function planTabSync(input: {
    localTabs: readonly Tab[];
    remoteManifest: TabSyncManifest;
    ledger: TabSyncLedger;
    locallyDeletedUids: ReadonlySet<string>;
    deviceName: string;
    deviceId: string;
    now?: number;
}): TabSyncPlan {
    const now = input.now ?? Date.now();
    const plan: TabSyncPlan = {
        pushes: [],
        pulls: [],
        archiveFromRemoteDelete: [],
        markRemoteDeleted: [],
        linkOnly: [],
        conflicts: [],
    };

    const syncableLocal = input.localTabs.filter(isSyncableTextTab);
    const remoteByUid = input.remoteManifest.tabs || {};
    const matchedRemoteUids = new Set<string>();
    const matchedLocalIds = new Set<number>();

    const pairs: Array<{ local: Tab; remote: TabSyncManifestEntry; matchedByName: boolean }> = [];

    // Pass 1: exact UID match
    for (const tab of syncableLocal) {
        const uid = tab.uid?.trim();
        if (!uid) continue;
        const remote = remoteByUid[uid];
        if (!remote || matchedRemoteUids.has(remote.uid)) continue;
        matchedRemoteUids.add(remote.uid);
        matchedLocalIds.add(tab.id);
        pairs.push({ local: tab, remote, matchedByName: false });
    }

    // Pass 2: first-sync name match for unlinked local tabs (same archived flag first, then any)
    const unmatchedRemote = Object.values(remoteByUid).filter(
        (entry) => !matchedRemoteUids.has(entry.uid) && !entry.deletedAt,
    );
    const unmatchedLocal = syncableLocal.filter((tab) => !matchedLocalIds.has(tab.id));

    for (const tab of unmatchedLocal) {
        if (isUntouchedDefaultTab(tab)) continue;
        const localUid = tab.uid?.trim();
        if (localUid && input.ledger[localUid]) continue; // Already had its own sync history
        const normName = normalizeTabSyncName(tab.name);
        if (!normName) continue;

        const candidate =
            unmatchedRemote.find(
                (entry) =>
                    !matchedRemoteUids.has(entry.uid)
                    && Boolean(entry.archived) === Boolean(tab.archived)
                    && normalizeTabSyncName(entry.name) === normName,
            )
            || unmatchedRemote.find(
                (entry) =>
                    !matchedRemoteUids.has(entry.uid)
                    && normalizeTabSyncName(entry.name) === normName,
            );

        if (candidate) {
            matchedRemoteUids.add(candidate.uid);
            matchedLocalIds.add(tab.id);
            pairs.push({ local: tab, remote: candidate, matchedByName: true });
        }
    }

    // Evaluate all matched (local, remote) pairs
    for (const { local, remote, matchedByName } of pairs) {
        const base = input.ledger[remote.uid];
        const localEntry = tabToManifestEntry(local, {
            uid: remote.uid,
            rev: remote.rev,
            updatedAt: now,
            deviceName: input.deviceName,
            deviceId: input.deviceId,
            driveFileId: remote.driveFileId,
        });

        // Remote soft-deletion handling (A1: archive locally + snapshot, never hard-delete)
        if (remote.deletedAt) {
            const alreadyHandled = (base?.lastRemoteDeletedAt || 0) >= remote.deletedAt;
            if (!alreadyHandled) {
                plan.archiveFromRemoteDelete.push({ localTabId: local.id, uid: remote.uid, remote });
                continue;
            }
            // User explicitly restored/modified the tab locally after remote deletion → revive it in cloud!
            const localRevived = !local.archived
                || localEntry.contentHash !== base?.lastSyncedContentHash
                || localEntry.metaHash !== base?.lastSyncedMetaHash;
            if (localRevived) {
                plan.pushes.push({
                    localTabId: local.id,
                    uid: remote.uid,
                    uploadPayload: localEntry.contentHash !== remote.contentHash,
                    reason: 'local_changed',
                    prevRemoteRev: remote.rev,
                    prevDriveFileId: remote.driveFileId,
                    clearRemoteDeleted: true,
                });
            }
            continue;
        }

        // First-time match without a ledger anchor (A2: always ask if contents differ!)
        if (!base || matchedByName) {
            if (localEntry.contentHash === remote.contentHash) {
                if (localEntry.metaHash === remote.metaHash) {
                    plan.linkOnly.push({ localTabId: local.id, uid: remote.uid, remote });
                } else {
                    plan.pushes.push({
                        localTabId: local.id,
                        uid: remote.uid,
                        uploadPayload: false,
                        reason: 'meta_merged',
                        prevRemoteRev: remote.rev,
                        prevDriveFileId: remote.driveFileId,
                    });
                }
            } else {
                plan.conflicts.push({
                    uid: remote.uid,
                    localTabId: local.id,
                    localUid: local.uid || remote.uid,
                    reason: 'first_sync_match',
                    local: summarizeLocalTab(local, input.deviceName, now),
                    remote: summarizeRemoteEntry(remote),
                    remoteEntry: remote,
                });
            }
            continue;
        }

        // Accidental empty-wipe guard
        if (
            base.lastSyncedLineCount >= EMPTY_WIPE_GUARD_MIN_LINES
            && local.lines.length === 0
            && remote.lineCount > 0
        ) {
            plan.conflicts.push({
                uid: remote.uid,
                localTabId: local.id,
                localUid: local.uid || remote.uid,
                reason: 'local_emptied',
                local: summarizeLocalTab(local, input.deviceName, now),
                remote: summarizeRemoteEntry(remote),
                remoteEntry: remote,
            });
            continue;
        }

        const localContentChanged = localEntry.contentHash !== base.lastSyncedContentHash;
        const localMetaChanged = localEntry.metaHash !== base.lastSyncedMetaHash;
        const remoteContentChanged = remote.contentHash !== base.lastSyncedContentHash;
        const remoteMetaChanged = remote.rev > base.lastSyncedRev || remote.metaHash !== base.lastSyncedMetaHash;

        if (!localContentChanged && !localMetaChanged && !remoteContentChanged && !remoteMetaChanged) {
            continue;
        }

        // Only remote changed (or remote lines changed while local only edited board/meta)
        if (!localContentChanged && (remoteContentChanged || remoteMetaChanged)) {
            if (localEntry.contentHash === remote.contentHash && localMetaChanged && remoteMetaChanged) {
                plan.pushes.push({
                    localTabId: local.id,
                    uid: remote.uid,
                    uploadPayload: false,
                    reason: 'meta_merged',
                    prevRemoteRev: remote.rev,
                    prevDriveFileId: remote.driveFileId,
                });
            } else {
                plan.pulls.push({
                    localTabId: local.id,
                    uid: remote.uid,
                    remote,
                    mergeLocalMeta: localMetaChanged,
                });
            }
            continue;
        }

        // Only local changed
        if ((localContentChanged || localMetaChanged) && !remoteContentChanged && !remoteMetaChanged) {
            plan.pushes.push({
                localTabId: local.id,
                uid: remote.uid,
                uploadPayload: localContentChanged || !remote.driveFileId,
                reason: 'local_changed',
                prevRemoteRev: remote.rev,
                prevDriveFileId: remote.driveFileId,
            });
            continue;
        }

        // Both sides changed
        if (localEntry.contentHash === remote.contentHash) {
            // Identical lines — merge metadata/board notes cleanly without bothering the user!
            plan.pushes.push({
                localTabId: local.id,
                uid: remote.uid,
                uploadPayload: false,
                reason: 'meta_merged',
                prevRemoteRev: remote.rev,
                prevDriveFileId: remote.driveFileId,
            });
        } else {
            plan.conflicts.push({
                uid: remote.uid,
                localTabId: local.id,
                localUid: local.uid || remote.uid,
                reason: 'both_modified',
                local: summarizeLocalTab(local, input.deviceName, now),
                remote: summarizeRemoteEntry(remote),
                remoteEntry: remote,
            });
        }
    }

    // Remaining local-only tabs → push as new cloud tabs (skip untouched empty default tab if other tabs exist or cloud has tabs)
    const hasCloudTabs = Object.values(remoteByUid).some((e) => !e.deletedAt);
    for (const tab of syncableLocal) {
        if (matchedLocalIds.has(tab.id)) continue;
        if (isUntouchedDefaultTab(tab) && (hasCloudTabs || syncableLocal.length > 1)) continue;
        const uid = tab.uid?.trim() || generateTabSyncUid();
        plan.pushes.push({
            localTabId: tab.id,
            uid,
            uploadPayload: true,
            reason: 'new_local',
            prevRemoteRev: 0,
        });
    }

    // Remaining remote-only entries
    for (const remote of Object.values(remoteByUid)) {
        if (matchedRemoteUids.has(remote.uid)) continue;
        if (remote.deletedAt) continue;

        const wasLocallySyncedBefore = Boolean(input.ledger[remote.uid]);
        if (input.locallyDeletedUids.has(remote.uid) || wasLocallySyncedBefore) {
            // User explicitly deleted this synced tab locally → tombstone it in cloud (other devices will archive it safely).
            plan.markRemoteDeleted.push({ uid: remote.uid, remote });
        } else {
            plan.pulls.push({
                localTabId: null,
                uid: remote.uid,
                remote,
                mergeLocalMeta: false,
            });
        }
    }

    return plan;
}

/** Lightweight fingerprint of all syncable texthooker tabs to drive debounced auto-push. */
export function buildTabSyncFingerprint(tabs: readonly Tab[]): string {
    const parts: string[] = [];
    for (const tab of tabs) {
        if (!isSyncableTextTab(tab)) continue;
        if (isUntouchedDefaultTab(tab) && tabs.length > 1) continue;
        const uid = tab.uid || `id:${tab.id}`;
        const cHash = hashTabLines(tab.lines);
        const mHash = hashTabMeta({
            name: tab.name,
            status: tab.status || 'reading',
            archived: Boolean(tab.archived),
            ankiDeck: tab.ankiDeck || null,
            hariHint: extractSyncHariHint(tab.hari),
            captureSourceName: extractSyncCaptureName(tab.captureSource),
            stats: tab.stats,
            boardNotes: tab.boardNotes,
        });
        parts.push(`${uid}|${cHash}|${mHash}`);
    }
    parts.sort();
    return parts.join('\n');
}

export function createLedgerEntryFromManifest(
    entry: TabSyncManifestEntry,
    syncedAt: number,
): TabSyncLedgerEntry {
    return {
        uid: entry.uid,
        lastSyncedRev: entry.rev,
        lastSyncedContentHash: entry.contentHash,
        lastSyncedMetaHash: entry.metaHash,
        lastSyncedLineCount: entry.lineCount,
        lastSyncedAt: syncedAt,
        lastRemoteDeletedAt: entry.deletedAt ?? null,
    };
}

export type TabSyncItemState = 'conflict' | 'syncing' | 'pending' | 'synced' | 'error' | 'disconnected';

export interface TabSyncBadgeInfo {
    state: TabSyncItemState;
    rev?: number;
    lastSyncedAt?: number;
    conflictUid?: string;
}

/** Computes the per-tab sync icon state shown on every row in the tab list. */
export function getTabSyncBadgeState(input: {
    enabled: boolean;
    tab: Tab;
    globalStatus: 'idle' | 'syncing' | 'synced' | 'conflict' | 'disconnected' | 'error';
    ledger: TabSyncLedger;
    conflicts: readonly TabSyncConflict[];
    syncingTabIds?: ReadonlySet<number>;
}): TabSyncBadgeInfo | null {
    if (!input.enabled) return null;
    const { tab } = input;
    if (!isSyncableTextTab(tab)) return null;
    if (isUntouchedDefaultTab(tab)) return null;

    const conflict = input.conflicts.find(
        (c) => c.localTabId === tab.id || (Boolean(tab.uid) && c.uid === tab.uid),
    );
    if (conflict) {
        return { state: 'conflict', conflictUid: conflict.uid };
    }
    if (input.syncingTabIds?.has(tab.id)) {
        return { state: 'syncing' };
    }
    if (input.globalStatus === 'disconnected') {
        return { state: 'disconnected' };
    }

    const entry = tab.uid ? input.ledger[tab.uid] : undefined;
    if (entry) {
        const contentHash = hashTabLines(tab.lines);
        const metaHash = hashTabMeta({
            name: tab.name,
            status: tab.status || 'reading',
            archived: Boolean(tab.archived),
            ankiDeck: tab.ankiDeck || null,
            hariHint: extractSyncHariHint(tab.hari),
            captureSourceName: extractSyncCaptureName(tab.captureSource),
            stats: tab.stats,
            boardNotes: tab.boardNotes,
        });
        if (entry.lastSyncedContentHash === contentHash && entry.lastSyncedMetaHash === metaHash) {
            return {
                state: 'synced',
                rev: entry.lastSyncedRev,
                lastSyncedAt: entry.lastSyncedAt,
            };
        }
    }

    if (input.globalStatus === 'syncing') {
        return { state: 'syncing', rev: entry?.lastSyncedRev, lastSyncedAt: entry?.lastSyncedAt };
    }
    if (input.globalStatus === 'error') {
        return { state: 'error', rev: entry?.lastSyncedRev, lastSyncedAt: entry?.lastSyncedAt };
    }
    return { state: 'pending', rev: entry?.lastSyncedRev, lastSyncedAt: entry?.lastSyncedAt };
}
