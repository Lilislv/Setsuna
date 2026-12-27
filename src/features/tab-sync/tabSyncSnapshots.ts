import { invoke } from '@tauri-apps/api/core';
import type { Tab } from '../../utils/constants';

export type TabSyncSnapshotReason =
    | 'before_pull'
    | 'before_conflict_cloud'
    | 'before_conflict_local'
    | 'before_remote_archive'
    | 'before_restore_snapshot';

export interface TabSyncSnapshotMeta {
    id: string;
    createdAt: number;
    reason: TabSyncSnapshotReason | string;
    tabUid: string;
    tabName: string;
    lineCount: number;
    chars: number;
    time: number;
    deviceName: string;
    compressedBytes: number;
}

const isTauriRuntime = () => typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

function createSnapshotId(): string {
    const rand = Math.random().toString(36).slice(2, 8);
    return `snap_${Date.now()}_${rand}`;
}

export async function saveLocalTabSnapshot(
    tab: Pick<Tab, 'uid' | 'name' | 'lines' | 'lineFurigana' | 'stats' | 'status' | 'archived' | 'speedSamples' | 'ankiDeck' | 'hari' | 'boardNotes'>,
    reason: TabSyncSnapshotReason,
    deviceName: string,
): Promise<TabSyncSnapshotMeta | null> {
    if (!isTauriRuntime()) return null;
    const now = Date.now();
    const lines = Array.isArray(tab.lines) ? tab.lines : [];
    const safeTab = {
        uid: tab.uid || '',
        name: tab.name || 'Tab',
        lines,
        ...(Array.isArray(tab.lineFurigana) && tab.lineFurigana.length === lines.length
            ? { lineFurigana: tab.lineFurigana }
            : {}),
        stats: tab.stats || { chars: 0, words: 0, sentences: 0, time: 0 },
        status: tab.status || 'reading',
        archived: Boolean(tab.archived),
        ...(Array.isArray(tab.speedSamples) ? { speedSamples: tab.speedSamples.slice(-500) } : {}),
        ankiDeck: tab.ankiDeck ?? null,
        ...(tab.hari ? { hari: tab.hari } : {}),
        boardNotes: tab.boardNotes || [],
    };
    const meta = {
        id: createSnapshotId(),
        createdAt: now,
        reason,
        tabUid: safeTab.uid || 'unknown',
        tabName: safeTab.name,
        lineCount: lines.length,
        chars: Math.max(0, Number(safeTab.stats?.chars) || 0),
        time: Math.max(0, Number(safeTab.stats?.time) || 0),
        deviceName: deviceName || '',
    };
    try {
        return await invoke<TabSyncSnapshotMeta>('save_tab_sync_snapshot', {
            meta,
            tabJson: JSON.stringify(safeTab),
        });
    } catch (error) {
        console.warn('[tab-sync] Failed to save local safety snapshot:', error);
        return null;
    }
}

export async function listLocalTabSnapshots(): Promise<TabSyncSnapshotMeta[]> {
    if (!isTauriRuntime()) return [];
    try {
        return await invoke<TabSyncSnapshotMeta[]>('list_tab_sync_snapshots');
    } catch (error) {
        console.warn('[tab-sync] Failed to list local snapshots:', error);
        return [];
    }
}

export async function loadLocalTabSnapshot(snapshotId: string): Promise<Partial<Tab> | null> {
    if (!isTauriRuntime()) return null;
    try {
        const raw = await invoke<string | null>('load_tab_sync_snapshot', { snapshotId });
        if (!raw) return null;
        return JSON.parse(raw) as Partial<Tab>;
    } catch (error) {
        console.warn('[tab-sync] Failed to load local snapshot:', error);
        return null;
    }
}

export async function deleteLocalTabSnapshot(snapshotId: string): Promise<boolean> {
    if (!isTauriRuntime()) return false;
    try {
        return await invoke<boolean>('delete_tab_sync_snapshot', { snapshotId });
    } catch (error) {
        console.warn('[tab-sync] Failed to delete local snapshot:', error);
        return false;
    }
}
