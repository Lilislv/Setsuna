import { useCallback, useEffect, useRef, useState } from 'react';
import { getVersion } from '@tauri-apps/api/app';
import type { Tab } from '../../utils/constants';
import {
    downloadAppDataJson,
    downloadDriveFileBytes,
    getAccessToken,
    resolveGoogleRefreshToken,
    uploadAppDataBytes,
    uploadAppDataJson,
    uploadAutoBackupToDrive,
} from '../../utils/gdrive';
import { decodeSyncJsonPayload, encodeSyncJsonPayload } from './tabSyncCodec';
import {
    applyCloudTabToLocal,
    buildTabSyncFingerprint,
    createLedgerEntryFromManifest,
    emptyTabSyncManifest,
    generateTabSyncUid,
    getTabSyncBadgeState,
    hashTabLines,
    isSyncableTextTab,
    mergeEqualContentMetadata,
    normalizeTabSyncManifest,
    planTabSync,
    TAB_SYNC_DELETED_UIDS_KEY,
    TAB_SYNC_DEVICE_ID_KEY,
    TAB_SYNC_LAST_AUTO_BACKUP_KEY,
    TAB_SYNC_LEDGER_STORAGE_KEY,
    TAB_SYNC_MANIFEST_FILENAME,
    tabToManifestEntry,
    tabToSyncPayload,
    type TabSyncBadgeInfo,
    type TabSyncConflict,
    type TabSyncConflictChoice,
    type TabSyncLedger,
    type TabSyncManifest,
    type TabSyncPayload,
} from './tabSyncModel';
import {
    deleteLocalTabSnapshot,
    listLocalTabSnapshots,
    loadLocalTabSnapshot,
    saveLocalTabSnapshot,
    type TabSyncSnapshotMeta,
} from './tabSyncSnapshots';

export type TabSyncStatus = 'idle' | 'syncing' | 'synced' | 'conflict' | 'disconnected' | 'error';

export interface UseTabSyncOptions {
    enabled: boolean;
    dailyAutoBackup: boolean;
    deviceName: string;
    appLanguage: 'ru' | 'en';
    workspaceHydrated: boolean;
    fallbackRefreshToken?: string;
    tabs: Tab[];
    tabsRef: React.MutableRefObject<Tab[]>;
    activeTabIdRef: React.MutableRefObject<number>;
    setTabs: React.Dispatch<React.SetStateAction<Tab[]>>;
    allocateTabId: () => number;
}

export interface TabSyncController {
    enabled: boolean;
    status: TabSyncStatus;
    lastSyncedAt: number | null;
    error: string | null;
    syncedCount: number;
    conflicts: TabSyncConflict[];
    conflictModalOpen: boolean;
    setConflictModalOpen: (open: boolean) => void;
    snapshotsModalOpen: boolean;
    setSnapshotsModalOpen: (open: boolean) => void;
    resolvingConflicts: boolean;
    deviceName: string;
    getTabBadge: (tab: Tab) => TabSyncBadgeInfo | null;
    syncNow: (opts?: { silent?: boolean; forcePush?: boolean; openConflictsOnDetect?: boolean }) => Promise<void>;
    resolveConflicts: (choices: Record<string, TabSyncConflictChoice>) => Promise<void>;
    notifyTabDeleted: (uid?: string | null) => void;
    listSnapshots: () => Promise<TabSyncSnapshotMeta[]>;
    restoreSnapshot: (snapshotId: string, mode: 'copy' | 'replace') => Promise<boolean>;
    deleteSnapshot: (snapshotId: string) => Promise<boolean>;
}

const TOKEN_TTL_MS = 45 * 60 * 1000;
const FOCUS_THROTTLE_MS = 25_000;
const AUTO_PUSH_DEBOUNCE_MS = 15_000;
const PERIODIC_SYNC_MS = 180_000;
const ACTIVE_READING_QUIET_MS = 5_000;
const DAILY_AUTO_BACKUP_MS = 24 * 60 * 60 * 1000;

let cachedTabSyncToken: { refreshToken: string; token: Promise<string>; expiresAt: number } | null = null;

async function getValidTabSyncAccessToken(fallbackRefreshToken?: string): Promise<string | null> {
    const now = Date.now();
    const refreshToken = await resolveGoogleRefreshToken(fallbackRefreshToken);
    if (!refreshToken) {
        cachedTabSyncToken = null;
        return null;
    }
    if (cachedTabSyncToken?.refreshToken === refreshToken && now < cachedTabSyncToken.expiresAt) {
        return cachedTabSyncToken.token;
    }
    const token = getAccessToken(refreshToken);
    cachedTabSyncToken = { refreshToken, token, expiresAt: now + TOKEN_TTL_MS };
    try {
        return await token;
    } catch (error) {
        if (cachedTabSyncToken?.token === token) cachedTabSyncToken = null;
        throw error;
    }
}

export function getDefaultDeviceName(lang: 'ru' | 'en'): string {
    const ua = typeof navigator !== 'undefined' ? navigator.userAgent || '' : '';
    const platform = typeof navigator !== 'undefined' ? navigator.platform || '' : '';
    if (/android/i.test(ua)) return 'Android';
    if (/mac/i.test(platform) || /mac os/i.test(ua)) return 'Mac';
    if (/linux/i.test(platform)) return 'Linux';
    return lang === 'en' ? 'PC' : 'ПК';
}

function getOrCreateDeviceId(): string {
    try {
        const existing = localStorage.getItem(TAB_SYNC_DEVICE_ID_KEY)?.trim();
        if (existing) return existing;
        const created = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
            ? crypto.randomUUID()
            : `dev-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
        localStorage.setItem(TAB_SYNC_DEVICE_ID_KEY, created);
        return created;
    } catch {
        return 'dev-local';
    }
}

function readLedger(): TabSyncLedger {
    try {
        const raw = localStorage.getItem(TAB_SYNC_LEDGER_STORAGE_KEY);
        if (!raw) return {};
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === 'object' ? (parsed as TabSyncLedger) : {};
    } catch {
        return {};
    }
}

function writeLedger(ledger: TabSyncLedger) {
    try {
        localStorage.setItem(TAB_SYNC_LEDGER_STORAGE_KEY, JSON.stringify(ledger));
    } catch {
        // Ignore storage quota errors
    }
}

function readDeletedUids(): Set<string> {
    try {
        const raw = localStorage.getItem(TAB_SYNC_DELETED_UIDS_KEY);
        if (!raw) return new Set();
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? new Set(parsed.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)) : new Set();
    } catch {
        return new Set();
    }
}

function writeDeletedUids(uids: Set<string>) {
    try {
        localStorage.setItem(TAB_SYNC_DELETED_UIDS_KEY, JSON.stringify([...uids]));
    } catch {
        // Ignore storage quota errors
    }
}

async function fetchManifestWithRetry(fallbackRefreshToken?: string): Promise<{ token: string; manifest: TabSyncManifest } | null> {
    let token = await getValidTabSyncAccessToken(fallbackRefreshToken);
    if (!token) return null;
    try {
        const raw = await downloadAppDataJson<TabSyncManifest>(token, TAB_SYNC_MANIFEST_FILENAME, emptyTabSyncManifest());
        return { token, manifest: normalizeTabSyncManifest(raw) };
    } catch (error) {
        if (!(error instanceof Error && 'status' in error && (error as any).status === 401)) throw error;
        cachedTabSyncToken = null;
        token = await getValidTabSyncAccessToken(fallbackRefreshToken);
        if (!token) return null;
        const raw = await downloadAppDataJson<TabSyncManifest>(token, TAB_SYNC_MANIFEST_FILENAME, emptyTabSyncManifest());
        return { token, manifest: normalizeTabSyncManifest(raw) };
    }
}

async function downloadPayload(token: string, driveFileId: string): Promise<TabSyncPayload> {
    const bytes = await downloadDriveFileBytes(token, driveFileId);
    const decoded = await decodeSyncJsonPayload<TabSyncPayload>(bytes);
    if (!decoded || !Array.isArray(decoded.lines)) {
        throw new Error('Cloud tab payload is malformed.');
    }
    return decoded;
}

async function uploadPayload(token: string, tab: Tab, uid: string, rev: number, existingFileId?: string): Promise<string> {
    const payload = tabToSyncPayload(tab, uid, rev);
    const encoded = await encodeSyncJsonPayload(payload);
    const ext = encoded.compressed ? 'json.gz' : 'json';
    const fileName = `setsuna_tab_${uid.slice(0, 48)}.${ext}`;
    return uploadAppDataBytes(token, fileName, encoded.bytes, encoded.contentType, existingFileId, {
        setsunaKind: 'tab-sync-payload',
        tabUid: uid.slice(0, 100),
    });
}

function stripTabForCloudAutoBackup(tab: Tab) {
    const clean: any = {
        ...tab,
        lines: tab.lines,
    };
    delete clean.captureSource;
    delete clean.shared;
    delete clean.historyTail;
    return clean;
}

export function useTabSync({
    enabled,
    dailyAutoBackup,
    deviceName: rawDeviceName,
    appLanguage,
    workspaceHydrated,
    fallbackRefreshToken,
    tabs,
    tabsRef,
    activeTabIdRef,
    setTabs,
    allocateTabId,
}: UseTabSyncOptions): TabSyncController {
    const effectiveDeviceName = rawDeviceName.trim() || getDefaultDeviceName(appLanguage);
    const deviceIdRef = useRef<string>(getOrCreateDeviceId());

    const [status, setStatus] = useState<TabSyncStatus>('idle');
    const [lastSyncedAt, setLastSyncedAt] = useState<number | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [syncedCount, setSyncedCount] = useState(0);
    const [conflicts, setConflicts] = useState<TabSyncConflict[]>([]);
    const [conflictModalOpen, setConflictModalOpen] = useState(false);
    const [snapshotsModalOpen, setSnapshotsModalOpen] = useState(false);
    const [resolvingConflicts, setResolvingConflicts] = useState(false);
    const [ledgerState, setLedgerState] = useState<TabSyncLedger>(() => readLedger());
    const [syncingTabIds, setSyncingTabIds] = useState<ReadonlySet<number>>(() => new Set());

    const persistLedger = useCallback((next: TabSyncLedger) => {
        writeLedger(next);
        setLedgerState({ ...next });
    }, []);

    const enabledRef = useRef(enabled);
    enabledRef.current = enabled;
    const dailyAutoBackupRef = useRef(dailyAutoBackup);
    dailyAutoBackupRef.current = dailyAutoBackup;
    const deviceNameRef = useRef(effectiveDeviceName);
    deviceNameRef.current = effectiveDeviceName;
    const fallbackTokenRef = useRef(fallbackRefreshToken);
    fallbackTokenRef.current = fallbackRefreshToken;
    const allocateTabIdRef = useRef(allocateTabId);
    allocateTabIdRef.current = allocateTabId;

    const syncingRef = useRef(false);
    const queuedSyncRef = useRef(false);
    const lastPullAtRef = useRef(0);
    const lastSyncedFingerprintRef = useRef<string>('');
    const prevActiveLineCountRef = useRef<number>(0);
    const lastLocalLineChangeAtRef = useRef<number>(0);
    const debounceTimerRef = useRef<number | null>(null);
    const autoOpenedConflictsKeyRef = useRef<string>('');

    // Track when the active tab is actively receiving lines so pull never jars live reading.
    const activeLineCount = (() => {
        const active = tabs.find((t) => t.id === activeTabIdRef.current);
        return active?.lines?.length || 0;
    })();
    useEffect(() => {
        if (activeLineCount !== prevActiveLineCountRef.current) {
            prevActiveLineCountRef.current = activeLineCount;
            lastLocalLineChangeAtRef.current = Date.now();
        }
    }, [activeLineCount]);

    const maybeUploadDailyAutoBackup = useCallback(async (token: string) => {
        if (!dailyAutoBackupRef.current) return;
        try {
            const lastAt = Number(localStorage.getItem(TAB_SYNC_LAST_AUTO_BACKUP_KEY) || '0') || 0;
            if (Date.now() - lastAt < DAILY_AUTO_BACKUP_MS) return;
            const textTabs = tabsRef.current.filter((t) => isSyncableTextTab(t) && (t.lines.length > 0 || (t.boardNotes?.length || 0) > 0));
            if (textTabs.length === 0) return;
            const version = await getVersion().catch(() => 'unknown');
            await uploadAutoBackupToDrive(
                token,
                {
                    metadata: {
                        date: new Date().toISOString(),
                        appVersion: version,
                        deviceName: deviceNameRef.current,
                        autoSyncBackup: true,
                    },
                    tabs: textTabs.map(stripTabForCloudAutoBackup),
                },
                7,
            );
            localStorage.setItem(TAB_SYNC_LAST_AUTO_BACKUP_KEY, String(Date.now()));
        } catch (err) {
            console.warn('[tab-sync] Daily auto-backup skipped:', err);
        }
    }, [tabsRef]);

    const syncNow = useCallback(async (opts?: { silent?: boolean; forcePush?: boolean; openConflictsOnDetect?: boolean }): Promise<void> => {
        if (!enabledRef.current || !workspaceHydrated) return;
        if (syncingRef.current) {
            queuedSyncRef.current = true;
            return;
        }
        syncingRef.current = true;
        if (!opts?.silent) {
            setStatus('syncing');
            setError(null);
        }

        try {
            const fetched = await fetchManifestWithRetry(fallbackTokenRef.current);
            if (!fetched) {
                setStatus('disconnected');
                return;
            }
            const { token, manifest: remoteManifest } = fetched;
            const ledger = readLedger();
            const deletedUids = readDeletedUids();
            const now = Date.now();

            const plan = planTabSync({
                localTabs: tabsRef.current,
                remoteManifest,
                ledger,
                locallyDeletedUids: deletedUids,
                deviceName: deviceNameRef.current,
                deviceId: deviceIdRef.current,
                now,
            });

            const activeIds = new Set<number>();
            for (const p of plan.pulls) if (p.localTabId !== null) activeIds.add(p.localTabId);
            for (const p of plan.pushes) activeIds.add(p.localTabId);
            for (const a of plan.archiveFromRemoteDelete) activeIds.add(a.localTabId);
            if (activeIds.size > 0) setSyncingTabIds(activeIds);

            let tabsMutatedLocally = false;
            const uidLinks = new Map<number, string>();
            const archivedTabIds = new Set<number>();
            const updatedLocalTabsById = new Map<number, Tab>();
            const appendedTabs: Tab[] = [];
            let ledgerDirty = false;
            let needFollowUpSync = false;

            // 1. Link-only identical tabs
            for (const link of plan.linkOnly) {
                uidLinks.set(link.localTabId, link.uid);
                ledger[link.uid] = createLedgerEntryFromManifest(link.remote, now);
                ledgerDirty = true;
                tabsMutatedLocally = true;
            }

            // 2. Archive tabs deleted on another device (A1: never silently erase!)
            for (const arch of plan.archiveFromRemoteDelete) {
                const localTab = tabsRef.current.find((t) => t.id === arch.localTabId);
                if (localTab) {
                    if (!localTab.archived) {
                        await saveLocalTabSnapshot(localTab, 'before_remote_archive', deviceNameRef.current);
                        archivedTabIds.add(localTab.id);
                        tabsMutatedLocally = true;
                    }
                    ledger[arch.uid] = createLedgerEntryFromManifest(arch.remote, now);
                    ledgerDirty = true;
                }
            }

            // 3. Pull remote updates & new cloud tabs
            const followUpMetaPushUids = new Set<string>();
            for (const pull of plan.pulls) {
                const existingLocal = pull.localTabId !== null
                    ? tabsRef.current.find((t) => t.id === pull.localTabId) || null
                    : null;

                // Never yank lines out from under the user mid-sentence on the active tab
                if (
                    existingLocal
                    && existingLocal.id === activeTabIdRef.current
                    && Date.now() - lastLocalLineChangeAtRef.current < ACTIVE_READING_QUIET_MS
                ) {
                    needFollowUpSync = true;
                    continue;
                }

                const needPayloadDownload = Boolean(pull.remote.driveFileId)
                    && (!existingLocal || hashTabLines(existingLocal.lines) !== pull.remote.contentHash);

                let payload: TabSyncPayload | null = null;
                if (needPayloadDownload && pull.remote.driveFileId) {
                    payload = await downloadPayload(token, pull.remote.driveFileId);
                }

                if (existingLocal && (needPayloadDownload || existingLocal.archived !== pull.remote.archived)) {
                    await saveLocalTabSnapshot(existingLocal, 'before_pull', deviceNameRef.current);
                }

                const nextTab = applyCloudTabToLocal(existingLocal, pull.remote, payload, {
                    allocateTabId: () => allocateTabIdRef.current(),
                    mergeBoard: pull.mergeLocalMeta,
                });

                if (existingLocal) {
                    updatedLocalTabsById.set(existingLocal.id, nextTab);
                } else {
                    appendedTabs.push(nextTab);
                }
                tabsMutatedLocally = true;
                ledger[pull.uid] = createLedgerEntryFromManifest(pull.remote, now);
                ledgerDirty = true;
                if (pull.mergeLocalMeta) {
                    followUpMetaPushUids.add(pull.uid);
                }
            }

            // 4. Push local changes & remote deletion tombstones
            const stagedManifestUpdates = new Map<string, {
                entry: ReturnType<typeof tabToManifestEntry>;
                expectedPrevRev: number;
            }>();
            const stagedDeletes = new Set<string>();

            for (const push of plan.pushes) {
                const rawLocal = tabsRef.current.find((t) => t.id === push.localTabId);
                if (!rawLocal || !isSyncableTextTab(rawLocal)) continue;

                let workingTab: Tab = rawLocal;
                if (push.reason === 'meta_merged' && remoteManifest.tabs[push.uid]) {
                    workingTab = mergeEqualContentMetadata(rawLocal, remoteManifest.tabs[push.uid]);
                    updatedLocalTabsById.set(rawLocal.id, workingTab);
                    tabsMutatedLocally = true;
                }
                if (workingTab.uid !== push.uid) {
                    workingTab = { ...workingTab, uid: push.uid };
                    uidLinks.set(rawLocal.id, push.uid);
                    tabsMutatedLocally = true;
                }

                const nextRev = push.prevRemoteRev + 1;
                let driveFileId = push.prevDriveFileId;
                if (push.uploadPayload || !driveFileId) {
                    driveFileId = await uploadPayload(token, workingTab, push.uid, nextRev, driveFileId);
                }

                const nextEntry = tabToManifestEntry(workingTab, {
                    uid: push.uid,
                    rev: nextRev,
                    updatedAt: Date.now(),
                    deviceName: deviceNameRef.current,
                    deviceId: deviceIdRef.current,
                    driveFileId,
                    deletedAt: push.clearRemoteDeleted ? null : undefined,
                    deletedBy: push.clearRemoteDeleted ? null : undefined,
                });
                stagedManifestUpdates.set(push.uid, {
                    entry: nextEntry,
                    expectedPrevRev: push.prevRemoteRev,
                });
            }

            for (const del of plan.markRemoteDeleted) {
                stagedManifestUpdates.set(del.uid, {
                    entry: {
                        ...del.remote,
                        rev: del.remote.rev + 1,
                        updatedAt: Date.now(),
                        updatedBy: deviceNameRef.current,
                        updatedByDeviceId: deviceIdRef.current,
                        deletedAt: Date.now(),
                        deletedBy: deviceNameRef.current,
                    },
                    expectedPrevRev: del.remote.rev,
                });
                stagedDeletes.add(del.uid);
            }

            // Apply local tab updates before committing manifest so local state stays consistent
            if (tabsMutatedLocally) {
                setTabs((prev) => {
                    const next = prev.map((tab) => {
                        const replaced = updatedLocalTabsById.get(tab.id);
                        if (replaced) return replaced;
                        const linkedUid = uidLinks.get(tab.id);
                        const shouldArchive = archivedTabIds.has(tab.id);
                        if (!linkedUid && !shouldArchive) return tab;
                        return {
                            ...tab,
                            ...(linkedUid ? { uid: linkedUid } : {}),
                            ...(shouldArchive ? { archived: true } : {}),
                        };
                    });
                    if (appendedTabs.length > 0) {
                        const existingUids = new Set(next.map((t) => t.uid).filter(Boolean));
                        for (const added of appendedTabs) {
                            if (!added.uid || !existingUids.has(added.uid)) {
                                next.push(added);
                            }
                        }
                    }
                    return next;
                });
            }

            // Optimistic concurrency commit for manifest
            let pushedAny = false;
            if (stagedManifestUpdates.size > 0) {
                const latestRaw = await downloadAppDataJson<TabSyncManifest>(token, TAB_SYNC_MANIFEST_FILENAME, emptyTabSyncManifest());
                const latestManifest = normalizeTabSyncManifest(latestRaw);
                let manifestChanged = false;

                for (const [uid, staged] of stagedManifestUpdates.entries()) {
                    const currentRemote = latestManifest.tabs[uid];
                    const currentRev = currentRemote?.rev || 0;
                    if (currentRev !== staged.expectedPrevRev) {
                        // Another device modified this tab mid-flight: abort overwrite and re-sync cleanly!
                        needFollowUpSync = true;
                        continue;
                    }
                    latestManifest.tabs[uid] = staged.entry;
                    manifestChanged = true;
                    pushedAny = true;
                    if (stagedDeletes.has(uid)) {
                        deletedUids.delete(uid);
                        delete ledger[uid];
                    } else {
                        ledger[uid] = createLedgerEntryFromManifest(staged.entry, Date.now());
                    }
                    ledgerDirty = true;
                }

                if (manifestChanged) {
                    latestManifest.updatedAt = Date.now();
                    await uploadAppDataJson(token, TAB_SYNC_MANIFEST_FILENAME, latestManifest);
                }
                const liveCount = Object.values(latestManifest.tabs).filter((e) => !e.deletedAt).length;
                setSyncedCount(liveCount);
            } else {
                const liveCount = Object.values(remoteManifest.tabs).filter((e) => !e.deletedAt).length;
                setSyncedCount(liveCount);
            }

            if (ledgerDirty) persistLedger(ledger);
            if (stagedDeletes.size > 0) writeDeletedUids(deletedUids);

            if (pushedAny) {
                void maybeUploadDailyAutoBackup(token);
            }

            lastPullAtRef.current = Date.now();
            setLastSyncedAt(Date.now());
            setError(null);
            setConflicts(plan.conflicts);

            if (plan.conflicts.length > 0) {
                setStatus('conflict');
                const conflictSig = plan.conflicts.map((c) => `${c.uid}:${c.local.lineCount}:${c.remote.lineCount}`).sort().join('|');
                if (opts?.openConflictsOnDetect || autoOpenedConflictsKeyRef.current !== conflictSig) {
                    autoOpenedConflictsKeyRef.current = conflictSig;
                    setConflictModalOpen(true);
                }
            } else {
                autoOpenedConflictsKeyRef.current = '';
                setStatus('synced');
            }

            // Refresh fingerprint snapshot after local updates settle
            window.setTimeout(() => {
                lastSyncedFingerprintRef.current = buildTabSyncFingerprint(tabsRef.current);
            }, 0);

            if ((needFollowUpSync || followUpMetaPushUids.size > 0) && enabledRef.current) {
                queuedSyncRef.current = true;
            }
        } catch (err: any) {
            setStatus('error');
            setError(err?.message || String(err));
        } finally {
            syncingRef.current = false;
            setSyncingTabIds(new Set());
            if (queuedSyncRef.current && enabledRef.current) {
                queuedSyncRef.current = false;
                window.setTimeout(() => {
                    void syncNow({ silent: true });
                }, 800);
            }
        }
    }, [workspaceHydrated, tabsRef, activeTabIdRef, setTabs, maybeUploadDailyAutoBackup]);

    const resolveConflicts = useCallback(async (choices: Record<string, TabSyncConflictChoice>) => {
        if (conflicts.length === 0) {
            setConflictModalOpen(false);
            return;
        }
        setResolvingConflicts(true);
        setError(null);
        // Wait briefly if a background sync is finishing
        for (let i = 0; i < 40 && syncingRef.current; i++) {
            await new Promise((r) => setTimeout(r, 150));
        }
        syncingRef.current = true;

        try {
            const fetched = await fetchManifestWithRetry(fallbackTokenRef.current);
            if (!fetched) {
                setStatus('disconnected');
                return;
            }
            const { token, manifest } = fetched;
            const ledger = readLedger();
            const now = Date.now();
            const replacements = new Map<number, Tab>();
            const additions: Tab[] = [];
            let manifestDirty = false;
            let pushedAny = false;

            for (const conflict of conflicts) {
                const choice = choices[conflict.uid] || 'cloud';
                const localTab = tabsRef.current.find((t) => t.id === conflict.localTabId) || null;
                const latestRemote = manifest.tabs[conflict.uid] || conflict.remoteEntry;

                if (choice === 'cloud') {
                    if (localTab) {
                        await saveLocalTabSnapshot(localTab, 'before_conflict_cloud', deviceNameRef.current);
                    }
                    const payload = latestRemote.driveFileId
                        ? await downloadPayload(token, latestRemote.driveFileId)
                        : null;
                    const updated = applyCloudTabToLocal(localTab, latestRemote, payload, {
                        allocateTabId: () => allocateTabIdRef.current(),
                        mergeBoard: true,
                    });
                    if (localTab) replacements.set(localTab.id, updated);
                    else additions.push(updated);
                    ledger[latestRemote.uid] = createLedgerEntryFromManifest(latestRemote, now);
                } else if (choice === 'local') {
                    // Preserve previous cloud version in local safety snapshots before overwriting cloud
                    if (latestRemote.driveFileId) {
                        try {
                            const oldCloudPayload = await downloadPayload(token, latestRemote.driveFileId);
                            const oldCloudTab = applyCloudTabToLocal(null, latestRemote, oldCloudPayload, {
                                allocateTabId: () => 0,
                            });
                            await saveLocalTabSnapshot(oldCloudTab, 'before_conflict_local', latestRemote.updatedBy || 'Cloud');
                        } catch {
                            // Best-effort snapshot of overwritten cloud copy
                        }
                    }
                    if (!localTab) continue;
                    const linkedLocal: Tab = { ...localTab, uid: latestRemote.uid };
                    replacements.set(localTab.id, linkedLocal);
                    const nextRev = latestRemote.rev + 1;
                    const driveFileId = await uploadPayload(token, linkedLocal, latestRemote.uid, nextRev, latestRemote.driveFileId);
                    const nextEntry = tabToManifestEntry(linkedLocal, {
                        uid: latestRemote.uid,
                        rev: nextRev,
                        updatedAt: Date.now(),
                        deviceName: deviceNameRef.current,
                        deviceId: deviceIdRef.current,
                        driveFileId,
                        deletedAt: null,
                        deletedBy: null,
                    });
                    manifest.tabs[latestRemote.uid] = nextEntry;
                    ledger[latestRemote.uid] = createLedgerEntryFromManifest(nextEntry, Date.now());
                    manifestDirty = true;
                    pushedAny = true;
                } else {
                    // 'both': keep local tab under a fresh UID and pull cloud tab alongside it
                    if (localTab) {
                        const freshUid = generateTabSyncUid();
                        const localCopy: Tab = { ...localTab, uid: freshUid };
                        replacements.set(localTab.id, localCopy);
                        const driveFileId = await uploadPayload(token, localCopy, freshUid, 1);
                        const newLocalEntry = tabToManifestEntry(localCopy, {
                            uid: freshUid,
                            rev: 1,
                            updatedAt: Date.now(),
                            deviceName: deviceNameRef.current,
                            deviceId: deviceIdRef.current,
                            driveFileId,
                        });
                        manifest.tabs[freshUid] = newLocalEntry;
                        ledger[freshUid] = createLedgerEntryFromManifest(newLocalEntry, Date.now());
                        manifestDirty = true;
                        pushedAny = true;
                    }
                    const payload = latestRemote.driveFileId
                        ? await downloadPayload(token, latestRemote.driveFileId)
                        : null;
                    const cloudLabel = latestRemote.updatedBy?.trim() || (appLanguage === 'en' ? 'Cloud' : 'Облако');
                    const cloudCopy = applyCloudTabToLocal(null, latestRemote, payload, {
                        allocateTabId: () => allocateTabIdRef.current(),
                        forceName: `${latestRemote.name} (${cloudLabel})`,
                    });
                    additions.push(cloudCopy);
                    ledger[latestRemote.uid] = createLedgerEntryFromManifest(latestRemote, now);
                }
            }

            if (manifestDirty) {
                manifest.updatedAt = Date.now();
                await uploadAppDataJson(token, TAB_SYNC_MANIFEST_FILENAME, manifest);
            }
            persistLedger(ledger);

            setTabs((prev) => {
                const next = prev.map((tab) => replacements.get(tab.id) || tab);
                for (const added of additions) next.push(added);
                return next;
            });

            if (pushedAny) {
                void maybeUploadDailyAutoBackup(token);
            }

            setConflicts([]);
            setConflictModalOpen(false);
            autoOpenedConflictsKeyRef.current = '';
            setSyncedCount(Object.values(manifest.tabs).filter((e) => !e.deletedAt).length);
            setLastSyncedAt(Date.now());
            setStatus('synced');
            window.setTimeout(() => {
                lastSyncedFingerprintRef.current = buildTabSyncFingerprint(tabsRef.current);
            }, 0);
        } catch (err: any) {
            setStatus('error');
            setError(err?.message || String(err));
        } finally {
            syncingRef.current = false;
            setResolvingConflicts(false);
        }
    }, [conflicts, tabsRef, setTabs, appLanguage, maybeUploadDailyAutoBackup]);

    const notifyTabDeleted = useCallback((uid?: string | null) => {
        const clean = uid?.trim();
        if (!clean) return;
        const ledger = readLedger();
        if (!ledger[clean]) return;
        const deleted = readDeletedUids();
        deleted.add(clean);
        writeDeletedUids(deleted);
    }, []);

    const restoreSnapshot = useCallback(async (snapshotId: string, mode: 'copy' | 'replace'): Promise<boolean> => {
        const snap = await loadLocalTabSnapshot(snapshotId);
        if (!snap || !Array.isArray(snap.lines)) return false;

        if (mode === 'copy') {
            const copyTab: Tab = {
                id: allocateTabIdRef.current(),
                uid: generateTabSyncUid(),
                name: `${snap.name || 'Tab'} (${appLanguage === 'en' ? 'restored' : 'откат'})`,
                lines: snap.lines.filter((l): l is string => typeof l === 'string'),
                ...(Array.isArray(snap.lineFurigana) ? { lineFurigana: snap.lineFurigana } : {}),
                lineCount: snap.lines.length,
                historyTail: false,
                mode: 'text',
                stats: snap.stats || { chars: 0, words: 0, sentences: 0, time: 0 },
                status: snap.status || 'reading',
                archived: false,
                speedSamples: snap.speedSamples || [],
                ankiDeck: snap.ankiDeck ?? null,
                ...(snap.hari ? { hari: snap.hari } : {}),
                boardNotes: snap.boardNotes || [],
            };
            setTabs((prev) => [...prev, copyTab]);
            return true;
        }

        const existing = snap.uid ? tabsRef.current.find((t) => t.uid === snap.uid) : null;
        if (existing) {
            await saveLocalTabSnapshot(existing, 'before_restore_snapshot', deviceNameRef.current);
            setTabs((prev) => prev.map((t) => (
                t.id === existing.id
                    ? {
                        ...t,
                        name: snap.name || t.name,
                        lines: snap.lines!.filter((l): l is string => typeof l === 'string'),
                        ...(Array.isArray(snap.lineFurigana) ? { lineFurigana: snap.lineFurigana } : { lineFurigana: undefined }),
                        lineCount: snap.lines!.length,
                        historyTail: false,
                        stats: snap.stats || t.stats,
                        status: snap.status || t.status,
                        archived: Boolean(snap.archived),
                        speedSamples: snap.speedSamples || t.speedSamples,
                        boardNotes: snap.boardNotes || t.boardNotes,
                    }
                    : t
            )));
            return true;
        }

        // Original tab no longer exists locally -> add it back preserving its UID
        const restoredTab: Tab = {
            id: allocateTabIdRef.current(),
            uid: snap.uid || generateTabSyncUid(),
            name: snap.name || 'Restored tab',
            lines: snap.lines.filter((l): l is string => typeof l === 'string'),
            ...(Array.isArray(snap.lineFurigana) ? { lineFurigana: snap.lineFurigana } : {}),
            lineCount: snap.lines.length,
            historyTail: false,
            mode: 'text',
            stats: snap.stats || { chars: 0, words: 0, sentences: 0, time: 0 },
            status: snap.status || 'reading',
            archived: false,
            speedSamples: snap.speedSamples || [],
            ankiDeck: snap.ankiDeck ?? null,
            ...(snap.hari ? { hari: snap.hari } : {}),
            boardNotes: snap.boardNotes || [],
        };
        setTabs((prev) => [...prev, restoredTab]);
        return true;
    }, [tabsRef, setTabs, appLanguage]);

    // 1. Initial sync right after workspace finishes hydrating (or when user toggles Auto-Sync ON)
    useEffect(() => {
        if (!enabled) {
            setStatus('idle');
            setConflicts([]);
            setConflictModalOpen(false);
            return;
        }
        if (!workspaceHydrated) return;
        void syncNow({ silent: false, openConflictsOnDetect: true });
    }, [enabled, workspaceHydrated, fallbackRefreshToken, syncNow]);

    // 2. Auto-pull on window focus / visibility regain & flush on hide
    useEffect(() => {
        if (!enabled || !workspaceHydrated) return;
        const onVisibility = () => {
            if (document.visibilityState === 'hidden') {
                const currentFp = buildTabSyncFingerprint(tabsRef.current);
                if (currentFp && currentFp !== lastSyncedFingerprintRef.current) {
                    void syncNow({ silent: true, forcePush: true });
                }
                return;
            }
            if (Date.now() - lastPullAtRef.current < FOCUS_THROTTLE_MS) return;
            void syncNow({ silent: true });
        };
        const onFocus = () => {
            if (Date.now() - lastPullAtRef.current < FOCUS_THROTTLE_MS) return;
            void syncNow({ silent: true });
        };
        document.addEventListener('visibilitychange', onVisibility);
        window.addEventListener('focus', onFocus);
        return () => {
            document.removeEventListener('visibilitychange', onVisibility);
            window.removeEventListener('focus', onFocus);
        };
    }, [enabled, workspaceHydrated, tabsRef, syncNow]);

    // 3. Periodic background sync while reading
    useEffect(() => {
        if (!enabled || !workspaceHydrated) return;
        const interval = window.setInterval(() => {
            if (!document.hidden) {
                void syncNow({ silent: true });
            }
        }, PERIODIC_SYNC_MS);
        return () => window.clearInterval(interval);
    }, [enabled, workspaceHydrated, syncNow]);

    // 4. Debounced auto-push when local texthooker tabs change
    const fingerprint = enabled && workspaceHydrated ? buildTabSyncFingerprint(tabs) : '';
    useEffect(() => {
        if (!enabled || !workspaceHydrated || !fingerprint) return;
        if (!lastSyncedFingerprintRef.current) {
            lastSyncedFingerprintRef.current = fingerprint;
            return;
        }
        if (fingerprint === lastSyncedFingerprintRef.current) return;

        if (debounceTimerRef.current !== null) {
            window.clearTimeout(debounceTimerRef.current);
        }
        debounceTimerRef.current = window.setTimeout(() => {
            debounceTimerRef.current = null;
            void syncNow({ silent: true, forcePush: true });
        }, AUTO_PUSH_DEBOUNCE_MS);

        return () => {
            if (debounceTimerRef.current !== null) {
                window.clearTimeout(debounceTimerRef.current);
                debounceTimerRef.current = null;
            }
        };
    }, [enabled, workspaceHydrated, fingerprint, syncNow]);

    const getTabBadge = useCallback(
        (tab: Tab): TabSyncBadgeInfo | null =>
            getTabSyncBadgeState({
                enabled,
                tab,
                globalStatus: status,
                ledger: ledgerState,
                conflicts,
                syncingTabIds,
            }),
        [enabled, status, ledgerState, conflicts, syncingTabIds],
    );

    return {
        enabled,
        status,
        lastSyncedAt,
        error,
        syncedCount,
        conflicts,
        conflictModalOpen,
        setConflictModalOpen,
        snapshotsModalOpen,
        setSnapshotsModalOpen,
        resolvingConflicts,
        deviceName: effectiveDeviceName,
        getTabBadge,
        syncNow,
        resolveConflicts,
        notifyTabDeleted,
        listSnapshots: listLocalTabSnapshots,
        restoreSnapshot,
        deleteSnapshot: deleteLocalTabSnapshot,
    };
}
