import { useCallback, useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { isTabLocked, type Tab } from '../../utils/constants';
import {
    EMPTY_HARI_STATUS,
    isHariConfigured,
    type HariBinding,
    type HariDownloadProgress,
    type HariLogEntry,
    type HariStatusSnapshot,
} from './hariTypes';

interface UseHariOptions {
    enabled: boolean;
    activeTab: Tab | null | undefined;
    isTextWorkspace: boolean;
    onIncomingText: (text: string, furigana?: unknown) => void;
    onUpdateTabHari: (tabId: number, updater: (prev: Tab) => Tab) => void;
}

export function useHari({
    enabled,
    activeTab,
    isTextWorkspace,
    onIncomingText,
    onUpdateTabHari,
}: UseHariOptions) {
    const [status, setStatus] = useState<HariStatusSnapshot>(EMPTY_HARI_STATUS);
    const [downloadProgress, setDownloadProgress] = useState<HariDownloadProgress | null>(null);

    const onIncomingTextRef = useRef(onIncomingText);
    onIncomingTextRef.current = onIncomingText;
    const onUpdateTabHariRef = useRef(onUpdateTabHari);
    onUpdateTabHariRef.current = onUpdateTabHari;
    const activeTabIdRef = useRef<number | undefined>(activeTab?.id);
    activeTabIdRef.current = activeTab?.id;

    const refreshStatus = useCallback(async () => {
        if (!enabled) return;
        try {
            const snap = await invoke<HariStatusSnapshot>('hari_get_status');
            setStatus(snap);
        } catch {
            // desktop-only command
        }
    }, [enabled]);

    // Subscribe to backend Hari events
    useEffect(() => {
        if (!enabled) return;
        let disposed = false;
        const unsubs: Array<() => void> = [];

        void refreshStatus();

        void Promise.all([
            listen<HariStatusSnapshot>('hari://status', (event) => {
                if (!disposed && event.payload) {
                    setStatus(event.payload);
                }
            }),
            listen<{ tabId: number; text: string; furigana?: unknown }>('hari://text', (event) => {
                if (disposed || !event.payload?.text) return;
                const { tabId, text, furigana } = event.payload;
                if (activeTabIdRef.current === tabId) {
                    onIncomingTextRef.current(text, furigana);
                }
            }),
            listen<HariLogEntry>('hari://log', (event) => {
                if (disposed || !event.payload) return;
                const entry = event.payload;
                setStatus((prev) => ({
                    ...prev,
                    logs: [...prev.logs.slice(-119), entry],
                }));
            }),
            listen<HariDownloadProgress>('hari://download', (event) => {
                if (disposed || !event.payload) return;
                const p = event.payload;
                setDownloadProgress(p);
                if (p.phase === 'done' || p.phase === 'error') {
                    window.setTimeout(() => {
                        if (!disposed) setDownloadProgress(null);
                    }, p.phase === 'done' ? 2200 : 4500);
                }
            }),
        ]).then((fns) => {
            if (disposed) {
                fns.forEach((fn) => fn());
            } else {
                unsubs.push(...fns);
            }
        }).catch(() => {});

        return () => {
            disposed = true;
            unsubs.forEach((fn) => fn());
        };
    }, [enabled, refreshStatus]);

    // Sync active tab's Hari target to Rust whenever active tab or its Hari binding changes
    const tabId = activeTab?.id;
    const tabMode = activeTab?.mode || 'text';
    const tabLocked = isTabLocked(activeTab);
    const hariEnabled = Boolean(activeTab?.hari?.enabled);
    const hariExeName = activeTab?.hari?.exeName || '';
    const hariExePath = activeTab?.hari?.exePath || '';
    const hariScriptPath = activeTab?.hari?.scriptPath || '';
    const hariScriptName = activeTab?.hari?.scriptName || '';
    const hariRuntime = activeTab?.hari?.runtime || 'qjs';

    useEffect(() => {
        if (!enabled) return;
        const shouldRun = isTextWorkspace && tabMode === 'text' && !tabLocked && tabId !== undefined && hariEnabled;
        const payload = shouldRun
            ? {
                tabId,
                enabled: true,
                exeName: hariExeName,
                exePath: hariExePath || null,
                scriptPath: hariScriptPath,
                scriptName: hariScriptName || null,
                runtime: hariRuntime,
            }
            : tabId !== undefined && activeTab?.hari
                ? {
                    tabId,
                    enabled: false,
                    exeName: hariExeName,
                    exePath: hariExePath || null,
                    scriptPath: hariScriptPath,
                    scriptName: hariScriptName || null,
                    runtime: hariRuntime,
                }
                : null;

        void invoke<HariStatusSnapshot>('hari_sync_target', { target: payload })
            .then((snap) => setStatus(snap))
            .catch(() => {});
    }, [
        enabled,
        isTextWorkspace,
        tabId,
        tabMode,
        tabLocked,
        hariEnabled,
        hariExeName,
        hariExePath,
        hariScriptPath,
        hariScriptName,
        hariRuntime,
        Boolean(activeTab?.hari),
    ]);

    const saveTabHari = useCallback((targetTabId: number, binding: HariBinding | null) => {
        onUpdateTabHariRef.current(targetTabId, (tab) => ({
            ...tab,
            hari: binding,
            lastHookSource: binding && (binding.enabled || isHariConfigured(binding))
                ? { kind: 'hari' }
                : tab.lastHookSource,
        }));
    }, []);

    const toggleActiveTabHari = useCallback(() => {
        if (!activeTab) return false;
        const binding = activeTab.hari;
        if (!binding || !isHariConfigured(binding)) {
            return false;
        }
        const nextEnabled = !binding.enabled;
        onUpdateTabHariRef.current(activeTab.id, (tab) => ({
            ...tab,
            hari: { ...binding, enabled: nextEnabled },
            lastHookSource: { kind: 'hari' },
        }));
        return true;
    }, [activeTab]);

    const setAgentDir = useCallback(async (dir: string | null) => {
        const snap = await invoke<HariStatusSnapshot>('hari_set_agent_dir', { dir });
        setStatus(snap);
        return snap;
    }, []);

    const installEngine = useCallback(async () => {
        const snap = await invoke<HariStatusSnapshot>('hari_install_engine');
        setStatus(snap);
        return snap;
    }, []);

    const updateScripts = useCallback(async () => {
        const res = await invoke<{ scriptCount: number; status: HariStatusSnapshot }>('hari_update_scripts');
        if (res?.status) setStatus(res.status);
        return res;
    }, []);

    const clearLogs = useCallback(async () => {
        const snap = await invoke<HariStatusSnapshot>('hari_clear_logs');
        setStatus(snap);
    }, []);

    return {
        status,
        downloadProgress,
        refreshStatus,
        saveTabHari,
        toggleActiveTabHari,
        setAgentDir,
        installEngine,
        updateScripts,
        clearLogs,
    };
}
