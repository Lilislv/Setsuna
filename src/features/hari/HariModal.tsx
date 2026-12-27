import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { open as openDialog } from '@tauri-apps/plugin-dialog';
import type { CaptureSourceBinding } from '../../utils/constants';
import { HariIcon } from './HariIcon';
import type { HariScriptsUpdatedNotice } from './useHari';
import {
    formatHariStatusText,
    isHariConfigured,
    resolveTabHariState,
    type HariBinding,
    type HariDownloadProgress,
    type HariScriptItem,
    type HariStatusSnapshot,
} from './hariTypes';
import './HariModal.css';

interface RunningProcessItem {
    name: string;
    path: string;
    pid: number;
    icon?: string | null;
    windowTitle?: string;
}

interface PickHoverInfo {
    pid: number;
    exeName: string;
    exePath: string;
    windowTitle: string;
}

interface PickedWindowResult extends PickHoverInfo {
    icon?: string | null;
}

interface HariModalProps {
    open: boolean;
    onClose: () => void;
    isEn: boolean;
    tabId: number | undefined;
    tabName: string;
    binding: HariBinding | null | undefined;
    captureSource?: CaptureSourceBinding | null;
    status: HariStatusSnapshot;
    onSave: (tabId: number, binding: HariBinding | null) => void;
    onUpdateScripts: () => Promise<{ scriptCount: number; status: HariStatusSnapshot; warning?: string | null }>;
    onClearLogs: () => Promise<void>;
    autoSyncScripts?: boolean;
    onToggleAutoSyncScripts?: (next: boolean) => void;
    onCheckScriptsUpdate?: (forceCheck?: boolean) => Promise<unknown>;
    lastScriptsUpdate?: HariScriptsUpdatedNotice | null;
    onDismissScriptsUpdate?: () => void;
}

const EMULATOR_OPTIONS = ['Auto', 'Yuzu', 'Eden', 'Ryujinx'] as const;

function normalizeIconSrc(icon?: string | null): string {
    if (!icon) return '';
    const trimmed = icon.trim();
    if (!trimmed) return '';
    return trimmed.startsWith('data:') ? trimmed : `data:image/png;base64,${trimmed}`;
}

function formatBytesShort(bytes: number, isEn: boolean): string {
    if (!Number.isFinite(bytes) || bytes <= 0) return '';
    if (bytes < 1024 * 1024) {
        return `${Math.max(1, Math.round(bytes / 1024))} ${isEn ? 'KB' : 'КБ'}`;
    }
    return `${(bytes / (1024 * 1024)).toFixed(1)} ${isEn ? 'MB' : 'МБ'}`;
}

export default function HariModal({
    open,
    onClose,
    isEn,
    tabId,
    tabName,
    binding,
    captureSource,
    status,
    onSave,
    onUpdateScripts,
    onClearLogs,
    autoSyncScripts = true,
    onToggleAutoSyncScripts,
    onCheckScriptsUpdate,
    lastScriptsUpdate,
    onDismissScriptsUpdate,
}: HariModalProps) {
    const L = (en: string, ru: string) => (isEn ? en : ru);

    const [exeName, setExeName] = useState('');
    const [exePath, setExePath] = useState('');
    const [exeIcon, setExeIcon] = useState('');
    const [scriptPath, setScriptPath] = useState('');
    const [scriptName, setScriptName] = useState('');
    const [enabled, setEnabled] = useState(false);

    const [processes, setProcesses] = useState<RunningProcessItem[]>([]);
    const [loadingProcs, setLoadingProcs] = useState(false);
    const [procQuery, setProcQuery] = useState('');

    const [pickingWindow, setPickingWindow] = useState(false);
    const [pickHover, setPickHover] = useState<PickHoverInfo | null>(null);
    const [pickHint, setPickHint] = useState<string | null>(null);

    const [scripts, setScripts] = useState<HariScriptItem[]>([]);
    const [loadingScripts, setLoadingScripts] = useState(false);
    const [scriptQuery, setScriptQuery] = useState('');

    const [downloadProgress, setDownloadProgress] = useState<HariDownloadProgress | null>(null);
    const [busyAction, setBusyAction] = useState<string | null>(null);
    const [actionError, setActionError] = useState<string | null>(null);
    const [showLogs, setShowLogs] = useState(false);

    const autoSyncedScriptsRef = useRef(false);
    const logsEndRef = useRef<HTMLDivElement>(null);

    const loadProcesses = useCallback(async () => {
        setLoadingProcs(true);
        try {
            const [windows, procs] = await Promise.all([
                invoke<any[]>('get_capture_windows').catch(() => []),
                invoke<any[]>('get_running_processes').catch(() => []),
            ]);
            const byKey = new Map<string, RunningProcessItem>();
            for (const w of windows || []) {
                const name = String(w.process_name || w.name || '').trim();
                const path = String(w.path || '').trim();
                if (!name) continue;
                const key = (path || name).toLowerCase();
                if (!byKey.has(key)) {
                    byKey.set(key, {
                        name,
                        path,
                        pid: Number(w.pid || 0),
                        icon: normalizeIconSrc(w.icon),
                        windowTitle: String(w.title || '').trim() || undefined,
                    });
                }
            }
            for (const p of procs || []) {
                const name = String(p.name || '').trim();
                const path = String(p.path || '').trim();
                if (!name) continue;
                const key = (path || name).toLowerCase();
                const existing = byKey.get(key);
                if (!existing) {
                    byKey.set(key, {
                        name,
                        path,
                        pid: Number(p.pid || 0),
                        icon: normalizeIconSrc(p.icon),
                    });
                } else if (!existing.icon && p.icon) {
                    existing.icon = normalizeIconSrc(p.icon);
                }
            }
            const list = Array.from(byKey.values()).sort((a, b) => {
                const aWin = a.windowTitle ? 0 : 1;
                const bWin = b.windowTitle ? 0 : 1;
                if (aWin !== bWin) return aWin - bWin;
                return a.name.toLowerCase().localeCompare(b.name.toLowerCase());
            });
            setProcesses(list);
        } finally {
            setLoadingProcs(false);
        }
    }, []);

    const loadScripts = useCallback(async (): Promise<HariScriptItem[]> => {
        setLoadingScripts(true);
        try {
            const list = await invoke<HariScriptItem[]>('hari_list_scripts');
            const normalized = Array.isArray(list) ? list : [];
            setScripts(normalized);
            return normalized;
        } catch {
            setScripts([]);
            return [];
        } finally {
            setLoadingScripts(false);
        }
    }, []);

    const onUpdateScriptsRef = useRef(onUpdateScripts);
    onUpdateScriptsRef.current = onUpdateScripts;
    const onCheckScriptsUpdateRef = useRef(onCheckScriptsUpdate);
    onCheckScriptsUpdateRef.current = onCheckScriptsUpdate;
    const autoSyncScriptsRef = useRef(autoSyncScripts);
    autoSyncScriptsRef.current = autoSyncScripts;

    // Live-reload scripts list whenever background auto-sync downloads new scripts while the modal is open
    useEffect(() => {
        if (!open) return;
        let disposed = false;
        let unlisten: (() => void) | null = null;
        void listen('hari://scripts-updated', () => {
            if (!disposed) void loadScripts();
        }).then((fn) => {
            if (disposed) fn();
            else unlisten = fn;
        }).catch(() => {});
        return () => {
            disposed = true;
            unlisten?.();
        };
    }, [open, loadScripts]);

    // Keep download progress local to this modal so the main App tree never re-renders while syncing scripts
    useEffect(() => {
        if (!open) {
            setDownloadProgress(null);
            return;
        }
        let disposed = false;
        let clearTimer: number | null = null;
        let unlisten: (() => void) | null = null;
        void listen<HariDownloadProgress>('hari://download', (event) => {
            if (disposed || !event.payload) return;
            const p = event.payload;
            if (clearTimer !== null) {
                window.clearTimeout(clearTimer);
                clearTimer = null;
            }
            if (p.phase === 'idle' || p.phase === 'error') {
                setDownloadProgress(null);
                return;
            }
            setDownloadProgress(p);
            if (p.phase === 'done') {
                clearTimer = window.setTimeout(() => {
                    if (!disposed) setDownloadProgress(null);
                }, 1600);
            }
        }).then((fn) => {
            if (disposed) fn();
            else unlisten = fn;
        }).catch(() => {});

        return () => {
            disposed = true;
            if (clearTimer !== null) window.clearTimeout(clearTimer);
            unlisten?.();
        };
    }, [open]);

    useEffect(() => {
        if (!open) return;
        setExeName(binding?.exeName || '');
        setExePath(binding?.exePath || '');
        setExeIcon('');
        setScriptPath(binding?.scriptPath || '');
        setScriptName(binding?.scriptName || '');
        setEnabled(Boolean(binding?.enabled));
        setProcQuery('');
        setScriptQuery('');
        setActionError(null);
        setPickHint(null);
        void loadProcesses();
        void loadScripts().then((list) => {
            // Auto-pull scripts from both repos (0xDC00/scripts + Lilislv/sdfdsfs) on first open
            if (list.length === 0 && !autoSyncedScriptsRef.current && !status.downloading) {
                autoSyncedScriptsRef.current = true;
                setBusyAction('scripts');
                void onUpdateScriptsRef.current()
                    .then((res) => {
                        if (res?.warning) {
                            setActionError(
                                L(
                                    `Base scripts loaded, but custom scripts failed: ${res.warning}`,
                                    `Базовые скрипты загружены, но не удалось скачать кастомные: ${res.warning}`,
                                ),
                            );
                        }
                        return loadScripts();
                    })
                    .catch((err) => setActionError(err instanceof Error ? err.message : String(err)))
                    .finally(() => setBusyAction((cur) => (cur === 'scripts' ? null : cur)));
            } else if (list.length > 0 && autoSyncScriptsRef.current && !status.downloading) {
                // Quiet ETag/SHA check (respects 30m cooldown in Rust — zero traffic if recently checked)
                void onCheckScriptsUpdateRef.current?.(false);
            }
        });
    }, [open, tabId]); // eslint-disable-line react-hooks/exhaustive-deps

    // Resolve icon for currently selected exe from the loaded process list
    useEffect(() => {
        if (!exeName || exeIcon) return;
        const match = processes.find((p) =>
            (exePath && p.path && p.path.toLowerCase() === exePath.toLowerCase())
            || p.name.toLowerCase() === exeName.toLowerCase(),
        );
        if (match?.icon) setExeIcon(match.icon);
    }, [exeName, exePath, exeIcon, processes]);

    // Live hover preview events while dragging the crosshair over windows
    useEffect(() => {
        if (!pickingWindow) {
            setPickHover(null);
            document.body.style.cursor = '';
            document.body.style.userSelect = '';
            return;
        }
        document.body.style.cursor = 'crosshair';
        document.body.style.userSelect = 'none';
        let disposed = false;
        let unlisten: (() => void) | null = null;
        void listen<PickHoverInfo | null>('hari://pick-hover', (ev) => {
            if (!disposed) setPickHover(ev.payload || null);
        }).then((fn) => {
            if (disposed) fn();
            else unlisten = fn;
        });
        return () => {
            disposed = true;
            unlisten?.();
            document.body.style.cursor = '';
            document.body.style.userSelect = '';
        };
    }, [pickingWindow]);

    useEffect(() => {
        if (!open) return;
        const onKeyDown = (e: KeyboardEvent) => {
            if (e.key === 'Escape' && !pickingWindow) {
                e.preventDefault();
                e.stopPropagation();
                onClose();
            }
        };
        window.addEventListener('keydown', onKeyDown, true);
        return () => window.removeEventListener('keydown', onKeyDown, true);
    }, [open, pickingWindow, onClose]);

    useEffect(() => {
        if (showLogs) {
            logsEndRef.current?.scrollIntoView({ block: 'end' });
        }
    }, [showLogs, status.logs.length]);

    const filteredProcesses = useMemo(() => {
        const q = procQuery.trim().toLowerCase();
        if (!q) return processes.slice(0, 60);
        return processes
            .filter((p) =>
                p.name.toLowerCase().includes(q)
                || (p.windowTitle && p.windowTitle.toLowerCase().includes(q))
                || p.path.toLowerCase().includes(q),
            )
            .slice(0, 60);
    }, [processes, procQuery]);

    const filteredScripts = useMemo(() => {
        const q = scriptQuery.trim().toLowerCase();
        if (!q) return scripts.slice(0, 140);
        return scripts
            .filter((s) => s.name.toLowerCase().includes(q) || s.relativePath.toLowerCase().includes(q))
            .slice(0, 140);
    }, [scripts, scriptQuery]);

    if (!open || tabId === undefined) return null;

    const draftBinding: HariBinding = {
        enabled,
        exeName: exeName.trim(),
        exePath: exePath.trim() || undefined,
        scriptPath: scriptPath.trim(),
        scriptName: scriptName.trim() || undefined,
    };
    const canActivate = isHariConfigured(draftBinding);
    const liveState = resolveTabHariState(tabId, binding, status);

    const commitBinding = (next: HariBinding, nextIcon?: string) => {
        setEnabled(next.enabled);
        setExeName(next.exeName);
        setExePath(next.exePath || '');
        if (nextIcon !== undefined) setExeIcon(nextIcon);
        setScriptPath(next.scriptPath);
        setScriptName(next.scriptName || '');
        onSave(tabId, next);
    };

    const handleCrosshairPointerDown = (e: React.PointerEvent<HTMLButtonElement>) => {
        if (e.button !== 0 || pickingWindow) return;
        e.preventDefault();
        setPickHint(null);
        setActionError(null);
        setPickingWindow(true);
        void invoke<PickedWindowResult | null>('hari_pick_window_drag')
            .then((picked) => {
                if (picked && picked.exeName) {
                    commitBinding(
                        {
                            ...draftBinding,
                            exeName: picked.exeName,
                            exePath: picked.exePath || undefined,
                            enabled: draftBinding.scriptPath ? true : draftBinding.enabled,
                        },
                        normalizeIconSrc(picked.icon),
                    );
                } else {
                    setPickHint(
                        L(
                            'Hold the crosshair and release it over the game window',
                            'Зажми прицел и отпусти его прямо на окне игры',
                        ),
                    );
                    window.setTimeout(() => setPickHint(null), 2600);
                }
            })
            .catch((err) => setActionError(err instanceof Error ? err.message : String(err)))
            .finally(() => setPickingWindow(false));
    };

    const handlePickProcess = (proc: RunningProcessItem) => {
        commitBinding(
            {
                ...draftBinding,
                exeName: proc.name,
                exePath: proc.path || undefined,
                enabled: draftBinding.scriptPath ? true : draftBinding.enabled,
            },
            proc.icon || '',
        );
    };

    const handleBrowseExe = async () => {
        try {
            const picked = await openDialog({
                multiple: false,
                directory: false,
                filters: [{ name: 'Executable', extensions: ['exe', 'app', 'bin'] }],
            });
            if (typeof picked === 'string' && picked.trim()) {
                const leaf = picked.split(/[\\/]/).pop() || picked;
                commitBinding(
                    {
                        ...draftBinding,
                        exeName: leaf,
                        exePath: picked,
                        enabled: draftBinding.scriptPath ? true : draftBinding.enabled,
                    },
                    '',
                );
            }
        } catch (err) {
            setActionError(String(err));
        }
    };

    const handleUseCaptureExe = () => {
        if (!captureSource?.name && !captureSource?.path) return;
        const leaf = captureSource.path
            ? (captureSource.path.split(/[\\/]/).pop() || captureSource.name)
            : captureSource.name;
        commitBinding(
            {
                ...draftBinding,
                exeName: leaf,
                exePath: captureSource.path || undefined,
                enabled: draftBinding.scriptPath ? true : draftBinding.enabled,
            },
            normalizeIconSrc(captureSource.icon),
        );
    };

    const handlePickScript = (item: HariScriptItem) => {
        commitBinding({
            ...draftBinding,
            scriptPath: item.relativePath,
            scriptName: item.name,
            enabled: draftBinding.exeName ? true : draftBinding.enabled,
        });
    };

    const handleBrowseScript = async () => {
        try {
            const picked = await openDialog({
                multiple: false,
                directory: false,
                filters: [{ name: 'Hook Script', extensions: ['js'] }],
            });
            if (typeof picked === 'string' && picked.trim()) {
                const leaf = picked.split(/[\\/]/).pop()?.replace(/\.js$/i, '') || picked;
                commitBinding({
                    ...draftBinding,
                    scriptPath: picked,
                    scriptName: leaf,
                    enabled: draftBinding.exeName ? true : draftBinding.enabled,
                });
            }
        } catch (err) {
            setActionError(String(err));
        }
    };

    const handleToggleFavorite = async (item: HariScriptItem) => {
        try {
            const fav = await invoke<boolean>('hari_toggle_favorite', { scriptKey: item.key });
            setScripts((prev) =>
                prev
                    .map((s) => (s.key === item.key ? { ...s, favorite: fav } : s))
                    .sort((a, b) => Number(b.favorite) - Number(a.favorite) || a.name.toLowerCase().localeCompare(b.name.toLowerCase())),
            );
        } catch (err) {
            setActionError(String(err));
        }
    };

    const handleSetEmulator = async (item: HariScriptItem, emulator: string) => {
        try {
            await invoke('hari_set_script_emulator', { scriptKey: item.key, emulator });
            setScripts((prev) => prev.map((s) => (s.key === item.key ? { ...s, emulator } : s)));
        } catch (err) {
            setActionError(String(err));
        }
    };

    const handleUpdateScripts = async () => {
        setActionError(null);
        setBusyAction('scripts');
        try {
            const res = await onUpdateScripts();
            if (res?.warning) {
                setActionError(
                    L(
                        `Base scripts loaded, but custom scripts failed: ${res.warning}`,
                        `Базовые скрипты загружены, но не удалось скачать кастомные: ${res.warning}`,
                    ),
                );
            }
            await loadScripts();
        } catch (err) {
            setActionError(err instanceof Error ? err.message : String(err));
        } finally {
            setBusyAction(null);
        }
    };

    const progressPct = downloadProgress && downloadProgress.total > 0
        ? Math.min(100, Math.round((downloadProgress.downloaded / downloadProgress.total) * 100))
        : null;
    const progressDetail = progressPct !== null
        ? `${progressPct}%`
        : downloadProgress && downloadProgress.downloaded > 0
            ? formatBytesShort(downloadProgress.downloaded, isEn)
            : '';

    return (
        <div className="hari-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget && !pickingWindow) onClose(); }}>
            <div className={`hari-modal${pickingWindow ? ' is-picking' : ''}`} role="dialog" aria-modal="true" aria-label="Hari">
                <header className="hari-head">
                    <div className={`hari-brand-circle is-${liveState}`}>
                        <HariIcon size={20} />
                    </div>
                    <div className="hari-head-text">
                        <div className="hari-head-title-row">
                            <h2>Hari</h2>
                            <span className={`hari-status-pill is-${liveState}`}>
                                <span className="hari-status-dot" aria-hidden="true" />
                                {formatHariStatusText(liveState, isEn)}
                                {liveState === 'connected' && status.pid ? ` · PID ${status.pid}` : ''}
                            </span>
                        </div>
                        <p className="hari-head-sub">
                            {L(`Direct VN hook for “${tabName}”`, `Захват ВН для вкладки «${tabName}»`)}
                        </p>
                    </div>
                    <div className="hari-head-actions">
                        <button type="button" className="hari-close-btn" onClick={onClose} aria-label={L('Close', 'Закрыть')}>
                            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round"><path d="M18 6 6 18M6 6l12 12" /></svg>
                        </button>
                    </div>
                </header>

                {!status.runtimeInstalled && (
                    <section className="hari-engine-card is-missing">
                        <div className="hari-engine-info">
                            <strong>{L('Built-in Hari engine (Frida) is missing', 'Встроенный движок Hari (Frida) не найден')}</strong>
                            <small>
                                {L(
                                    'Reinstall Setsuna or check that bin/hari-engine.exe was not quarantined by antivirus.',
                                    'Переустанови Setsuna или проверь, что антивирус не убрал bin/hari-engine.exe в карантин.',
                                )}
                            </small>
                        </div>
                    </section>
                )}

                {actionError && <div className="hari-error-banner">{actionError}</div>}
                {status.error && liveState === 'error' && (
                    <div className="hari-error-banner">{status.error}</div>
                )}

                <div className="hari-columns">
                    {/* Column 1: Game window crosshair + .exe picker */}
                    <section className="hari-col">
                        <div className="hari-col-head">
                            <span className="hari-col-label">
                                1. {L('Game window / .exe', 'Игра (.exe)')}
                            </span>
                            <div className="hari-col-actions">
                                {captureSource && (captureSource.path || captureSource.name) && (
                                    <button type="button" className="hari-mini-btn" onClick={handleUseCaptureExe} title={captureSource.path || captureSource.name}>
                                        {L('From Capture', 'Из Захвата')}
                                    </button>
                                )}
                                <button type="button" className="hari-mini-btn" onClick={handleBrowseExe}>
                                    {L('File…', 'Файл…')}
                                </button>
                                <button type="button" className="hari-mini-btn" onClick={() => void loadProcesses()} disabled={loadingProcs} title={L('Refresh', 'Обновить')}>
                                    ↻
                                </button>
                            </div>
                        </div>

                        {/* Crosshair drag target — drag straight onto the game window */}
                        <button
                            type="button"
                            className={`hari-crosshair-card${pickingWindow ? ' is-active' : ''}`}
                            onPointerDown={handleCrosshairPointerDown}
                            title={L('Press and drag onto the game window, then release', 'Зажми и перетяни на окно игры, затем отпусти')}
                        >
                            <span className="hari-crosshair-icon" aria-hidden="true">
                                <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                                    <circle cx="12" cy="12" r="7" />
                                    <circle cx="12" cy="12" r="2" fill="currentColor" stroke="none" />
                                    <path d="M12 2v4M12 18v4M2 12h4M18 12h4" />
                                </svg>
                            </span>
                            <span className="hari-crosshair-text">
                                {pickingWindow ? (
                                    pickHover ? (
                                        <>
                                            <strong>{pickHover.exeName}</strong>
                                            <small>{pickHover.windowTitle || L('Release to bind this window', 'Отпусти, чтобы выбрать это окно')}</small>
                                        </>
                                    ) : (
                                        <>
                                            <strong>{L('Drag onto the game window…', 'Наведи на окно игры и отпусти…')}</strong>
                                            <small>{L('You can Alt+Tab while holding · Esc to cancel', 'Можно переключиться Alt+Tab · Esc — отмена')}</small>
                                        </>
                                    )
                                ) : (
                                    <>
                                        <strong>{L('Drag crosshair to game window', 'Перетяни прицел на окно игры')}</strong>
                                        <small>{pickHint || L('Hold left click and drop on the game', 'Зажми ЛКМ и отпусти на окне игры')}</small>
                                    </>
                                )}
                            </span>
                        </button>

                        <div className={`hari-selected-box${exeName ? ' is-set' : ''}`}>
                            {exeIcon && <img src={exeIcon} alt="" className="hari-proc-icon" />}
                            <div className="hari-selected-main">
                                <strong>{exeName || L('Not selected', 'Не выбран')}</strong>
                                {exePath && <small title={exePath}>{exePath}</small>}
                            </div>
                            {exeName && (
                                <button
                                    type="button"
                                    className="hari-clear-chip"
                                    onClick={() => commitBinding({ ...draftBinding, exeName: '', exePath: undefined, enabled: false }, '')}
                                    title={L('Clear', 'Очистить')}
                                >
                                    ×
                                </button>
                            )}
                        </div>

                        <input
                            type="search"
                            className="hari-search"
                            value={procQuery}
                            onChange={(e) => setProcQuery(e.target.value)}
                            placeholder={L('Or pick from running processes…', 'Или выбери из процессов…')}
                        />

                        <div className="hari-list">
                            {loadingProcs && processes.length === 0 ? (
                                <div className="hari-empty">{L('Scanning processes…', 'Ищу процессы…')}</div>
                            ) : filteredProcesses.length === 0 ? (
                                <div className="hari-empty">
                                    {L('No matching processes', 'Процессы не найдены')}
                                </div>
                            ) : (
                                filteredProcesses.map((proc) => {
                                    const selected =
                                        (exePath && proc.path && exePath.toLowerCase() === proc.path.toLowerCase())
                                        || (!exePath && exeName.toLowerCase() === proc.name.toLowerCase());
                                    return (
                                        <button
                                            key={`${proc.pid}-${proc.name}-${proc.path}`}
                                            type="button"
                                            className={`hari-row${selected ? ' is-selected' : ''}`}
                                            onClick={() => handlePickProcess(proc)}
                                            title={proc.path || proc.name}
                                        >
                                            {proc.icon ? (
                                                <img src={proc.icon} alt="" className="hari-proc-icon" />
                                            ) : (
                                                <span className="hari-proc-icon-fallback" aria-hidden="true">▸</span>
                                            )}
                                            <span className="hari-row-text">
                                                <strong>{proc.name}</strong>
                                                {proc.windowTitle && <small>{proc.windowTitle}</small>}
                                            </span>
                                            {selected && <span className="hari-row-check">✓</span>}
                                        </button>
                                    );
                                })
                            )}
                        </div>
                    </section>

                    {/* Column 2: Hook script picker (auto-synced from 0xDC00/scripts + Lilislv/sdfdsfs) */}
                    <section className="hari-col">
                        <div className="hari-col-head">
                            <span className="hari-col-label">
                                2. {L('Script', 'Скрипт')} {scripts.length > 0 ? `(${scripts.length})` : ''}
                            </span>
                            <div className="hari-col-actions">
                                {onToggleAutoSyncScripts && (
                                    <button
                                        type="button"
                                        className={`hari-mini-btn hari-autosync-btn${autoSyncScripts ? ' is-active' : ''}`}
                                        onClick={() => {
                                            const next = !autoSyncScripts;
                                            onToggleAutoSyncScripts(next);
                                            if (next) void onCheckScriptsUpdate?.(true);
                                        }}
                                        aria-pressed={autoSyncScripts}
                                        title={autoSyncScripts
                                            ? L('Auto-sync ON: checks 0xDC00/scripts + Lilislv/sdfdsfs for new scripts automatically', 'Автосинк включён: сам проверяет и докачивает новые скрипты из 0xDC00/scripts и Lilislv/sdfdsfs')
                                            : L('Auto-sync OFF: click to enable automatic script updates', 'Автосинк выключен: нажми, чтобы включить автообновление скриптов')}
                                    >
                                        {L('Auto', 'Авто')}
                                    </button>
                                )}
                                <button
                                    type="button"
                                    className="hari-mini-btn"
                                    disabled={busyAction === 'scripts' || status.downloading}
                                    onClick={handleUpdateScripts}
                                    title={L('Update scripts from official + custom repositories', 'Обновить скрипты из двух репозиториев')}
                                >
                                    {busyAction === 'scripts' ? L('Updating…', 'Обновляю…') : L('↻ Update', '↻ Обновить')}
                                </button>
                                <button type="button" className="hari-mini-btn" onClick={handleBrowseScript}>
                                    {L('File…', 'Файл…')}
                                </button>
                            </div>
                        </div>

                        {lastScriptsUpdate && (lastScriptsUpdate.addedCount > 0 || lastScriptsUpdate.updatedCount > 0) && (
                            <div
                                className="hari-sync-notice"
                                title={lastScriptsUpdate.addedNames.length > 0 ? lastScriptsUpdate.addedNames.join(', ') : undefined}
                            >
                                <span>
                                    ✓ {lastScriptsUpdate.auto ? L('Auto-updated', 'Автосинк') : L('Updated', 'Обновлено')}:{' '}
                                    {[
                                        lastScriptsUpdate.addedCount > 0
                                            ? L(`+${lastScriptsUpdate.addedCount} new`, `+${lastScriptsUpdate.addedCount} новых`)
                                            : null,
                                        lastScriptsUpdate.updatedCount > 0
                                            ? L(`${lastScriptsUpdate.updatedCount} updated`, `${lastScriptsUpdate.updatedCount} обновл.`)
                                            : null,
                                    ].filter(Boolean).join(', ')}
                                </span>
                                {onDismissScriptsUpdate && (
                                    <button type="button" className="hari-clear-chip" onClick={onDismissScriptsUpdate} aria-label={L('Close', 'Скрыть')}>×</button>
                                )}
                            </div>
                        )}

                        {downloadProgress && (
                            <div className="hari-scripts-progress">
                                <div className="hari-progress-head">
                                    <span>{downloadProgress.message}</span>
                                    {progressDetail && <span>{progressDetail}</span>}
                                </div>
                                <div className="hari-progress-track">
                                    <div
                                        className={`hari-progress-fill${progressPct === null ? ' is-unknown' : ''}`}
                                        style={progressPct !== null ? { width: `${progressPct}%` } : undefined}
                                    />
                                </div>
                            </div>
                        )}

                        <div className={`hari-selected-box${scriptPath ? ' is-set' : ''}`}>
                            <div className="hari-selected-main">
                                <strong>{scriptName || (scriptPath ? scriptPath.split(/[\\/]/).pop() : L('Not selected', 'Не выбран'))}</strong>
                                {scriptPath && <small title={scriptPath}>{scriptPath}</small>}
                            </div>
                            {scriptPath && (
                                <button
                                    type="button"
                                    className="hari-clear-chip"
                                    onClick={() => commitBinding({ ...draftBinding, scriptPath: '', scriptName: undefined, enabled: false })}
                                    title={L('Clear', 'Очистить')}
                                >
                                    ×
                                </button>
                            )}
                        </div>

                        <input
                            type="search"
                            className="hari-search"
                            value={scriptQuery}
                            onChange={(e) => setScriptQuery(e.target.value)}
                            placeholder={L('Search script by title or engine…', 'Поиск скрипта по названию игры…')}
                        />

                        <div className="hari-list hari-list-tall">
                            {busyAction === 'scripts' && scripts.length === 0 ? (
                                <div className="hari-empty">
                                    {L('Loading scripts from repositories…', 'Загружаю скрипты из репозиториев…')}
                                </div>
                            ) : loadingScripts && scripts.length === 0 ? (
                                <div className="hari-empty">{L('Loading scripts…', 'Загружаю скрипты…')}</div>
                            ) : scripts.length === 0 ? (
                                <div className="hari-empty">
                                    <p style={{ margin: '0 0 10px' }}>
                                        {L('Could not load scripts yet.', 'Скрипты ещё не загружены.')}
                                    </p>
                                    <button type="button" className="hari-btn is-primary" onClick={handleUpdateScripts}>
                                        {L('Load scripts', 'Загрузить скрипты')}
                                    </button>
                                </div>
                            ) : filteredScripts.length === 0 ? (
                                <div className="hari-empty">{L('No matching scripts', 'Ничего не найдено')}</div>
                            ) : (
                                filteredScripts.map((item) => {
                                    const selected =
                                        scriptPath.replace(/\\/g, '/').toLowerCase() === item.relativePath.toLowerCase()
                                        || scriptPath.replace(/\\/g, '/').toLowerCase() === item.fullPath.replace(/\\/g, '/').toLowerCase();
                                    const isSwitchScript = item.name.startsWith('NS_');
                                    return (
                                        <div key={item.key} className={`hari-row hari-script-row${selected ? ' is-selected' : ''}`}>
                                            <button
                                                type="button"
                                                className="hari-script-pick"
                                                onClick={() => handlePickScript(item)}
                                                title={item.relativePath}
                                            >
                                                <span className="hari-row-text">
                                                    <strong>{item.name}</strong>
                                                    {item.category !== 'script' && <small>{item.category}</small>}
                                                </span>
                                            </button>
                                            {isSwitchScript && (
                                                <select
                                                    className="hari-emu-select"
                                                    value={item.emulator}
                                                    onChange={(e) => void handleSetEmulator(item, e.target.value)}
                                                    title={L('Emulator', 'Эмулятор')}
                                                >
                                                    {EMULATOR_OPTIONS.map((opt) => (
                                                        <option key={opt} value={opt}>{opt}</option>
                                                    ))}
                                                </select>
                                            )}
                                            <button
                                                type="button"
                                                className={`hari-star-btn${item.favorite ? ' is-fav' : ''}`}
                                                onClick={() => void handleToggleFavorite(item)}
                                                title={item.favorite ? L('Remove favorite', 'Убрать из избранного') : L('Add favorite', 'В избранное')}
                                                aria-pressed={item.favorite}
                                            >
                                                {item.favorite ? '★' : '☆'}
                                            </button>
                                        </div>
                                    );
                                })
                            )}
                        </div>
                    </section>
                </div>

                {showLogs && (
                    <div className="hari-logs-panel">
                        <div className="hari-logs-head">
                            <span>{L('Hari Console', 'Журнал Hari')}</span>
                            <button type="button" className="hari-mini-btn" onClick={() => void onClearLogs()}>
                                {L('Clear', 'Очистить')}
                            </button>
                        </div>
                        <div className="hari-logs-body">
                            {status.logs.length === 0 ? (
                                <div className="hari-logs-empty">{L('No messages yet', 'Сообщений пока нет')}</div>
                            ) : (
                                status.logs.map((entry, idx) => (
                                    <div key={`${entry.at}-${idx}`} className={`hari-log-line is-${entry.level}`}>
                                        {entry.message}
                                    </div>
                                ))
                            )}
                            <div ref={logsEndRef} />
                        </div>
                    </div>
                )}

                <footer className="hari-footer">
                    <div className="hari-footer-left">
                        <button
                            type="button"
                            className={`hari-btn hari-btn-ghost${showLogs ? ' is-active' : ''}`}
                            onClick={() => setShowLogs((v) => !v)}
                        >
                            {L('Console', 'Журнал')} {status.logs.length > 0 ? `(${status.logs.length})` : ''}
                        </button>
                        {binding && (
                            <button
                                type="button"
                                className="hari-btn hari-btn-ghost is-danger"
                                onClick={() => {
                                    setExeName('');
                                    setExePath('');
                                    setExeIcon('');
                                    setScriptPath('');
                                    setScriptName('');
                                    setEnabled(false);
                                    onSave(tabId, null);
                                }}
                            >
                                {L('Reset', 'Сбросить')}
                            </button>
                        )}
                    </div>
                    <div className="hari-footer-right">
                        <button
                            type="button"
                            className={`hari-btn ${enabled ? 'is-stop' : 'is-primary'}`}
                            disabled={!canActivate}
                            onClick={() => commitBinding({ ...draftBinding, enabled: !enabled })}
                        >
                            {enabled
                                ? L('Disable Hari', 'Выключить Hari')
                                : L('Enable Hari', 'Включить Hari')}
                        </button>
                        <button type="button" className="hari-btn" onClick={onClose}>
                            {L('Done', 'Готово')}
                        </button>
                    </div>
                </footer>
            </div>
        </div>
    );
}
