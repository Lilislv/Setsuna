import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { TabSyncBadgeInfo, TabSyncConflict, TabSyncConflictChoice } from './tabSyncModel';
import type { TabSyncSnapshotMeta } from './tabSyncSnapshots';
import './TabSyncModals.css';

/** Compact per-tab cloud status icon rendered on each row in the tab list. */
export function TabSyncBadge({
    badge,
    language = 'ru',
    onClick,
}: {
    badge: TabSyncBadgeInfo | null | undefined;
    language?: 'ru' | 'en';
    onClick?: (event: React.MouseEvent) => void;
}) {
    if (!badge) return null;
    const isEn = language === 'en';
    const timeStr = badge.lastSyncedAt
        ? new Date(badge.lastSyncedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
        : '';

    const title = (() => {
        switch (badge.state) {
            case 'conflict':
                return isEn
                    ? 'Sync conflict — click to choose which version to keep'
                    : 'Конфликт синхронизации — нажми, чтобы выбрать версию';
            case 'syncing':
                return isEn ? 'Syncing tab with Google Drive…' : 'Синхронизация вкладки с Google Drive…';
            case 'pending':
                return isEn
                    ? 'Local changes waiting to sync — click to sync now'
                    : 'Есть локальные изменения — скоро уйдёт в Drive (нажми для синка)';
            case 'error':
                return isEn
                    ? 'Sync error — click to open Google Drive settings'
                    : 'Ошибка синхронизации — нажми, чтобы проверить Google Drive';
            case 'disconnected':
                return isEn ? 'Google Drive disconnected' : 'Google Drive не подключён';
            case 'synced':
            default:
                return isEn
                    ? `Synced with Google Drive${timeStr ? ` (${timeStr})` : ''}`
                    : `Синхронизировано с Google Drive${timeStr ? ` (${timeStr})` : ''}`;
        }
    })();

    const clickable = Boolean(onClick && badge.state !== 'synced' && badge.state !== 'syncing');

    return (
        <span
            className={`tsync-tab-badge is-${badge.state}${clickable ? ' is-clickable' : ''}`}
            title={title}
            aria-label={title}
            role={clickable ? 'button' : undefined}
            tabIndex={clickable ? 0 : undefined}
            onClick={clickable ? (e) => { e.stopPropagation(); onClick?.(e); } : undefined}
            onKeyDown={clickable ? (e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    e.stopPropagation();
                    onClick?.(e as unknown as React.MouseEvent);
                }
            } : undefined}
        >
            {badge.state === 'conflict' ? (
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0Z" />
                    <line x1="12" y1="9" x2="12" y2="13" />
                    <line x1="12" y1="17" x2="12.01" y2="17" />
                </svg>
            ) : badge.state === 'syncing' ? (
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M21 12a9 9 0 1 1-2.64-6.36" />
                    <polyline points="21 3 21 9 15 9" />
                </svg>
            ) : badge.state === 'pending' ? (
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z" />
                    <path d="M12 16v-5" />
                    <path d="m9.5 13.5 2.5-2.5 2.5 2.5" />
                </svg>
            ) : badge.state === 'error' || badge.state === 'disconnected' ? (
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M22.61 16.95A5 5 0 0 0 18 10h-1.26a8 8 0 0 0-7.05-6" />
                    <path d="M5 5a8 8 0 0 0 4 15h9a5 5 0 0 0 1.7-.3" />
                    <line x1="1" y1="1" x2="23" y2="23" />
                </svg>
            ) : (
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z" />
                    <path d="m9.5 14 1.8 1.8 3.7-3.8" />
                </svg>
            )}
        </span>
    );
}

function formatDuration(seconds: number, isEn: boolean): string {
    const total = Math.max(0, Math.floor(seconds || 0));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    if (h > 0) return isEn ? `${h}h ${m}m` : `${h} ч ${m} м`;
    if (m > 0) return isEn ? `${m}m` : `${m} м`;
    return isEn ? `${total}s` : `${total} с`;
}

function formatBytesShort(bytes: number): string {
    if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatConflictReason(reason: TabSyncConflict['reason'], isEn: boolean): string {
    if (reason === 'first_sync_match') {
        return isEn ? 'Matched by name on first sync' : 'Первое совпадение по названию';
    }
    if (reason === 'local_emptied') {
        return isEn ? 'Local tab became empty' : 'Вкладка очищена на этом устройстве';
    }
    return isEn ? 'Modified on both devices' : 'Изменено на обоих устройствах';
}

function formatSnapshotReason(reason: string, isEn: boolean): string {
    switch (reason) {
        case 'before_pull':
            return isEn ? 'Before cloud update' : 'Перед обновлением из облака';
        case 'before_conflict_cloud':
            return isEn ? 'Replaced by cloud in conflict' : 'Заменена облачной в конфликте';
        case 'before_conflict_local':
            return isEn ? 'Cloud version replaced by local' : 'Облачная версия перед заменой локальной';
        case 'before_remote_archive':
            return isEn ? 'Archived after delete on other device' : 'Перед архивацией (удалена на другом ПК)';
        case 'before_restore_snapshot':
            return isEn ? 'Before snapshot rollback' : 'Перед откатом снимка';
        default:
            return reason;
    }
}

export function TabSyncConflictModal({
    open,
    conflicts,
    resolving,
    language = 'ru',
    onResolve,
    onClose,
}: {
    open: boolean;
    conflicts: TabSyncConflict[];
    resolving: boolean;
    language?: 'ru' | 'en';
    onResolve: (choices: Record<string, TabSyncConflictChoice>) => Promise<void>;
    onClose: () => void;
}) {
    const isEn = language === 'en';
    const [choices, setChoices] = useState<Record<string, TabSyncConflictChoice>>({});
    const backdropDownRef = useRef(false);

    // Pre-select the side with more lines by default (user always confirms explicitly).
    useEffect(() => {
        if (!open) return;
        setChoices((prev) => {
            const next: Record<string, TabSyncConflictChoice> = {};
            for (const c of conflicts) {
                if (prev[c.uid]) {
                    next[c.uid] = prev[c.uid];
                } else if (c.reason === 'local_emptied') {
                    next[c.uid] = 'cloud';
                } else {
                    next[c.uid] = c.remote.lineCount >= c.local.lineCount ? 'cloud' : 'local';
                }
            }
            return next;
        });
    }, [open, conflicts]);

    useEffect(() => {
        if (!open) return;
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key !== 'Escape' || resolving) return;
            event.preventDefault();
            event.stopPropagation();
            onClose();
        };
        window.addEventListener('keydown', onKeyDown, true);
        return () => window.removeEventListener('keydown', onKeyDown, true);
    }, [open, resolving, onClose]);

    if (!open || conflicts.length === 0) return null;

    const setAll = (choice: TabSyncConflictChoice) => {
        const next: Record<string, TabSyncConflictChoice> = {};
        for (const c of conflicts) next[c.uid] = choice;
        setChoices(next);
    };

    const locale = isEn ? 'en-US' : 'ru-RU';

    return createPortal(
        <div
            className="tsync-modal-overlay"
            onMouseDown={(e) => { backdropDownRef.current = e.target === e.currentTarget; }}
            onClick={(e) => {
                if (backdropDownRef.current && e.target === e.currentTarget && !resolving) onClose();
                backdropDownRef.current = false;
            }}
        >
            <div className="tsync-modal" role="dialog" aria-modal="true" aria-label={isEn ? 'Resolve tab sync conflicts' : 'Конфликт синхронизации вкладок'}>
                <header className="tsync-modal-head">
                    <div>
                        <p className="tsync-eyebrow">GOOGLE DRIVE · {isEn ? 'TAB SYNC CONFLICTS' : 'КОНФЛИКТ СИНХРОНИЗАЦИИ'}</p>
                        <h2>{isEn ? `Choose which tabs to keep (${conflicts.length})` : `Выбери, какие версии вкладок оставить (${conflicts.length})`}</h2>
                        <p className="tsync-sub">
                            {isEn
                                ? 'These tabs exist with different lines on this device and in Google Drive. Before replacing anything, Setsuna automatically saves a local safety snapshot.'
                                : 'Эти вкладки отличаются на этом устройстве и в Google Drive. Перед любой заменой Setsuna автоматически сохранит старую версию в Автоснимках.'}
                        </p>
                    </div>
                    <button
                        type="button"
                        className="tsync-close-btn"
                        disabled={resolving}
                        onClick={onClose}
                        aria-label={isEn ? 'Close' : 'Закрыть'}
                    >
                        ×
                    </button>
                </header>

                {conflicts.length > 1 && (
                    <div className="tsync-bulk-bar">
                        <span>{isEn ? 'Apply to all:' : 'Для всех сразу:'}</span>
                        <button type="button" className="tsync-chip" disabled={resolving} onClick={() => setAll('cloud')}>
                            {isEn ? 'All from Cloud' : 'Везде из облака'}
                        </button>
                        <button type="button" className="tsync-chip" disabled={resolving} onClick={() => setAll('local')}>
                            {isEn ? 'All Local' : 'Везде с этого ПК'}
                        </button>
                        <button type="button" className="tsync-chip" disabled={resolving} onClick={() => setAll('both')}>
                            {isEn ? 'Keep Both' : 'Оставить обе'}
                        </button>
                    </div>
                )}

                <div className="tsync-modal-body">
                    {conflicts.map((conflict) => {
                        const chosen = choices[conflict.uid] || 'cloud';
                        const remoteDate = conflict.remote.updatedAt
                            ? new Date(conflict.remote.updatedAt).toLocaleString(locale, { dateStyle: 'short', timeStyle: 'short' })
                            : '';
                        return (
                            <article className="tsync-conflict-card" key={conflict.uid}>
                                <div className="tsync-conflict-top">
                                    <strong>{conflict.local.name}</strong>
                                    <span className={`tsync-reason-pill${conflict.reason === 'local_emptied' ? ' is-danger' : ''}`}>
                                        {formatConflictReason(conflict.reason, isEn)}
                                    </span>
                                </div>

                                <div className="tsync-sides-grid">
                                    <button
                                        type="button"
                                        className={`tsync-side${chosen === 'local' ? ' is-selected' : ''}`}
                                        disabled={resolving}
                                        onClick={() => setChoices((prev) => ({ ...prev, [conflict.uid]: 'local' }))}
                                    >
                                        <div className="tsync-side-head">
                                            <span className="tsync-side-badge is-local">{isEn ? 'This device' : 'На этом устройстве'}</span>
                                            <span className="tsync-side-device">{conflict.local.deviceName}</span>
                                        </div>
                                        <div className="tsync-side-stats">
                                            <span><b>{conflict.local.lineCount.toLocaleString(locale)}</b> {isEn ? 'lines' : 'строк'}</span>
                                            <span><b>{conflict.local.chars.toLocaleString(locale)}</b> {isEn ? 'chars' : 'симв.'}</span>
                                            <span>{formatDuration(conflict.local.time, isEn)}</span>
                                            {conflict.local.boardCount > 0 && (
                                                <span>{isEn ? `Board: ${conflict.local.boardCount}` : `Доска: ${conflict.local.boardCount}`}</span>
                                            )}
                                        </div>
                                        <div className="tsync-preview">
                                            {conflict.local.tailPreview.length > 0 ? (
                                                conflict.local.tailPreview.map((line, i) => <div key={i} className="tsync-preview-line">{line}</div>)
                                            ) : (
                                                <div className="tsync-preview-empty">{isEn ? 'No lines' : 'Нет строк'}</div>
                                            )}
                                        </div>
                                    </button>

                                    <button
                                        type="button"
                                        className={`tsync-side${chosen === 'cloud' ? ' is-selected' : ''}`}
                                        disabled={resolving}
                                        onClick={() => setChoices((prev) => ({ ...prev, [conflict.uid]: 'cloud' }))}
                                    >
                                        <div className="tsync-side-head">
                                            <span className="tsync-side-badge is-cloud">{isEn ? 'Google Drive' : 'В облаке'}</span>
                                            <span className="tsync-side-device">
                                                {conflict.remote.deviceName}{remoteDate ? ` · ${remoteDate}` : ''}
                                            </span>
                                        </div>
                                        <div className="tsync-side-stats">
                                            <span><b>{conflict.remote.lineCount.toLocaleString(locale)}</b> {isEn ? 'lines' : 'строк'}</span>
                                            <span><b>{conflict.remote.chars.toLocaleString(locale)}</b> {isEn ? 'chars' : 'симв.'}</span>
                                            <span>{formatDuration(conflict.remote.time, isEn)}</span>
                                            {conflict.remote.boardCount > 0 && (
                                                <span>{isEn ? `Board: ${conflict.remote.boardCount}` : `Доска: ${conflict.remote.boardCount}`}</span>
                                            )}
                                        </div>
                                        <div className="tsync-preview">
                                            {conflict.remote.tailPreview.length > 0 ? (
                                                conflict.remote.tailPreview.map((line, i) => <div key={i} className="tsync-preview-line">{line}</div>)
                                            ) : (
                                                <div className="tsync-preview-empty">{isEn ? 'No lines' : 'Нет строк'}</div>
                                            )}
                                        </div>
                                    </button>
                                </div>

                                <div className="tsync-choice-row" role="radiogroup" aria-label={conflict.local.name}>
                                    <button
                                        type="button"
                                        className={`tsync-choice-btn${chosen === 'cloud' ? ' is-active' : ''}`}
                                        disabled={resolving}
                                        onClick={() => setChoices((prev) => ({ ...prev, [conflict.uid]: 'cloud' }))}
                                    >
                                        {isEn ? 'Use Cloud (replace local)' : 'Взять из облака (заменить локальную)'}
                                    </button>
                                    <button
                                        type="button"
                                        className={`tsync-choice-btn${chosen === 'local' ? ' is-active' : ''}`}
                                        disabled={resolving}
                                        onClick={() => setChoices((prev) => ({ ...prev, [conflict.uid]: 'local' }))}
                                    >
                                        {isEn ? 'Keep Local (overwrite cloud)' : 'Оставить с этого ПК (перезаписать облако)'}
                                    </button>
                                    <button
                                        type="button"
                                        className={`tsync-choice-btn${chosen === 'both' ? ' is-active' : ''}`}
                                        disabled={resolving}
                                        onClick={() => setChoices((prev) => ({ ...prev, [conflict.uid]: 'both' }))}
                                    >
                                        {isEn ? 'Keep Both (separate copy)' : 'Оставить обе (копией)'}
                                    </button>
                                </div>
                            </article>
                        );
                    })}
                </div>

                <footer className="tsync-modal-foot">
                    <span className="tsync-foot-hint">
                        {isEn
                            ? 'Local Hari .exe paths and screenshot windows are preserved.'
                            : 'Локальные пути .exe в Hari и окна скриншотов сохранятся.'}
                    </span>
                    <div className="tsync-foot-actions">
                        <button type="button" className="btn-secondary" disabled={resolving} onClick={onClose}>
                            {isEn ? 'Later' : 'Позже'}
                        </button>
                        <button
                            type="button"
                            className="btn-primary"
                            disabled={resolving}
                            onClick={() => void onResolve(choices)}
                        >
                            {resolving
                                ? (isEn ? 'Applying…' : 'Применяю…')
                                : (isEn ? `Apply (${conflicts.length})` : `Применить (${conflicts.length})`)}
                        </button>
                    </div>
                </footer>
            </div>
        </div>,
        document.body,
    );
}

export function TabSyncSnapshotsModal({
    open,
    language = 'ru',
    listSnapshots,
    restoreSnapshot,
    deleteSnapshot,
    onClose,
}: {
    open: boolean;
    language?: 'ru' | 'en';
    listSnapshots: () => Promise<TabSyncSnapshotMeta[]>;
    restoreSnapshot: (snapshotId: string, mode: 'copy' | 'replace') => Promise<boolean>;
    deleteSnapshot: (snapshotId: string) => Promise<boolean>;
    onClose: () => void;
}) {
    const isEn = language === 'en';
    const [snapshots, setSnapshots] = useState<TabSyncSnapshotMeta[]>([]);
    const [loading, setLoading] = useState(false);
    const [busyId, setBusyId] = useState<string | null>(null);
    const [feedback, setFeedback] = useState<string>('');
    const backdropDownRef = useRef(false);

    useEffect(() => {
        if (!open) return;
        let cancelled = false;
        setLoading(true);
        setFeedback('');
        void listSnapshots()
            .then((items) => { if (!cancelled) setSnapshots(items); })
            .finally(() => { if (!cancelled) setLoading(false); });
        return () => { cancelled = true; };
    }, [open, listSnapshots]);

    useEffect(() => {
        if (!open) return;
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key !== 'Escape' || busyId) return;
            event.preventDefault();
            event.stopPropagation();
            onClose();
        };
        window.addEventListener('keydown', onKeyDown, true);
        return () => window.removeEventListener('keydown', onKeyDown, true);
    }, [open, busyId, onClose]);

    if (!open) return null;

    const locale = isEn ? 'en-US' : 'ru-RU';

    const handleRestore = async (snap: TabSyncSnapshotMeta, mode: 'copy' | 'replace') => {
        setBusyId(snap.id);
        setFeedback('');
        try {
            const ok = await restoreSnapshot(snap.id, mode);
            setFeedback(
                ok
                    ? (mode === 'copy'
                        ? (isEn ? `Restored "${snap.tabName}" as a new copy.` : `Вкладка «${snap.tabName}» восстановлена отдельной копией.`)
                        : (isEn ? `Replaced "${snap.tabName}" from snapshot.` : `Вкладка «${snap.tabName}» откачена к снимку.`))
                    : (isEn ? 'Failed to restore snapshot.' : 'Не удалось восстановить снимок.'),
            );
            setSnapshots(await listSnapshots());
        } finally {
            setBusyId(null);
        }
    };

    const handleDelete = async (snap: TabSyncSnapshotMeta) => {
        setBusyId(snap.id);
        try {
            await deleteSnapshot(snap.id);
            setSnapshots((prev) => prev.filter((item) => item.id !== snap.id));
        } finally {
            setBusyId(null);
        }
    };

    return createPortal(
        <div
            className="tsync-modal-overlay"
            onMouseDown={(e) => { backdropDownRef.current = e.target === e.currentTarget; }}
            onClick={(e) => {
                if (backdropDownRef.current && e.target === e.currentTarget && !busyId) onClose();
                backdropDownRef.current = false;
            }}
        >
            <div className="tsync-modal tsync-modal-snapshots" role="dialog" aria-modal="true" aria-label={isEn ? 'Local safety snapshots' : 'Локальные автоснимки'}>
                <header className="tsync-modal-head">
                    <div>
                        <p className="tsync-eyebrow">{isEn ? 'SAFETY SNAPSHOTS' : 'СТРАХОВОЧНЫЕ АВТОСНИМКИ'}</p>
                        <h2>{isEn ? 'Tab Rollback History' : 'История автоснимков вкладок'}</h2>
                        <p className="tsync-sub">
                            {isEn
                                ? 'Setsuna automatically saves a compressed snapshot on this device before cloud sync overwrites or archives a tab (last 30 snapshots kept).'
                                : 'Setsuna автоматически сохраняет сжатый снимок на этом устройстве перед каждой заменой или архивацией при синке (хранятся последние 30 снимков).'}
                        </p>
                    </div>
                    <button
                        type="button"
                        className="tsync-close-btn"
                        disabled={Boolean(busyId)}
                        onClick={onClose}
                        aria-label={isEn ? 'Close' : 'Закрыть'}
                    >
                        ×
                    </button>
                </header>

                <div className="tsync-modal-body">
                    {feedback && <div className="tsync-feedback">{feedback}</div>}
                    {loading ? (
                        <div className="tsync-empty">{isEn ? 'Loading snapshots…' : 'Загрузка снимков…'}</div>
                    ) : snapshots.length === 0 ? (
                        <div className="tsync-empty">
                            {isEn
                                ? 'No safety snapshots yet. They appear automatically whenever auto-sync replaces or archives a tab.'
                                : 'Автоснимков пока нет. Они создаются автоматически, когда автосинк заменяет или архивирует вкладку.'}
                        </div>
                    ) : (
                        <div className="tsync-snap-list">
                            {snapshots.map((snap) => (
                                <div className="tsync-snap-row" key={snap.id}>
                                    <div className="tsync-snap-info">
                                        <div className="tsync-snap-title">
                                            <strong>{snap.tabName}</strong>
                                            <span className="tsync-snap-reason">{formatSnapshotReason(snap.reason, isEn)}</span>
                                        </div>
                                        <div className="tsync-snap-meta">
                                            <span>{new Date(snap.createdAt).toLocaleString(locale, { dateStyle: 'short', timeStyle: 'short' })}</span>
                                            <span>·</span>
                                            <span>{snap.lineCount.toLocaleString(locale)} {isEn ? 'lines' : 'строк'}</span>
                                            <span>·</span>
                                            <span>{snap.chars.toLocaleString(locale)} {isEn ? 'chars' : 'симв.'}</span>
                                            <span>·</span>
                                            <span>{formatBytesShort(snap.compressedBytes)}</span>
                                        </div>
                                    </div>
                                    <div className="tsync-snap-actions">
                                        <button
                                            type="button"
                                            className="btn-secondary"
                                            disabled={Boolean(busyId)}
                                            onClick={() => void handleRestore(snap, 'copy')}
                                        >
                                            {isEn ? 'Restore copy' : 'Как копию'}
                                        </button>
                                        <button
                                            type="button"
                                            className="btn-primary"
                                            disabled={Boolean(busyId)}
                                            onClick={() => void handleRestore(snap, 'replace')}
                                        >
                                            {isEn ? 'Rollback' : 'Откатить'}
                                        </button>
                                        <button
                                            type="button"
                                            className="drive-icon-danger"
                                            disabled={Boolean(busyId)}
                                            onClick={() => void handleDelete(snap)}
                                            title={isEn ? 'Delete snapshot' : 'Удалить снимок'}
                                            aria-label={isEn ? 'Delete snapshot' : 'Удалить снимок'}
                                        >
                                            ×
                                        </button>
                                    </div>
                                </div>
                            ))}
                        </div>
                    )}
                </div>

                <footer className="tsync-modal-foot">
                    <span className="tsync-foot-hint">
                        {isEn ? `${snapshots.length} snapshots stored locally` : `Хранится локально: ${snapshots.length}`}
                    </span>
                    <button type="button" className="btn-secondary" disabled={Boolean(busyId)} onClick={onClose}>
                        {isEn ? 'Close' : 'Закрыть'}
                    </button>
                </footer>
            </div>
        </div>,
        document.body,
    );
}
