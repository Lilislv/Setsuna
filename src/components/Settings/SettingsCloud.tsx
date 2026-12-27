import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { getVersion } from '@tauri-apps/api/app';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { openUrl } from '@tauri-apps/plugin-opener';
import {
    assertGoogleOAuthConfigured,
    bytesAvailableInDrive,
    createDictFileMetadata,
    createGooglePkceSession,
    deleteDriveFile,
    deleteStoredGoogleRefreshToken,
    downloadFromDrive,
    exchangeCodeForToken,
    getAccessToken,
    getAuthUrl,
    getDictDriveInfo,
    getDriveQuota,
    hasDriveSpace,
    listBackups,
    loadStoredGoogleRefreshToken,
    startDictionaryResumableUpload,
    storeGoogleRefreshToken,
    uploadToDrive,
    type DriveFileInfo,
    type DriveQuotaInfo,
    type GooglePkceSession,
} from '../../utils/gdrive';
import type { AppSettings } from '../SettingsModal';
import type { TabSyncController } from '../../features/tab-sync/useTabSync';
import './SettingsCloud.css';

type PickerTab = { id: string | number; name?: string; lines?: unknown[]; status?: string; archived?: boolean };

const PICKER_STATUS_COLORS: Record<string, string> = {
    reading: '#4CAF50',
    paused: '#d6a84f',
    completed: '#8bdeff',
    planned: '#8b8f98',
};

/** Searchable list of tabs with select-all / none, used for backup and restore. */
function DriveTabPicker({ title, tabs, selected, onChange, labels, alwaysShowSearch = false }: {
    title: string;
    tabs: PickerTab[];
    selected: Record<string, boolean>;
    onChange: (next: Record<string, boolean>) => void;
    labels: { selectAll: string; selectNone: string; searchTabs: string; nothingFound: string; archived: string; lines: (count: number) => string; pickerCount: (selected: number, total: number) => string };
    alwaysShowSearch?: boolean;
}) {
    const [query, setQuery] = useState('');
    const normalized = query.trim().toLowerCase();
    const visible = normalized ? tabs.filter((tab) => String(tab.name || `#${tab.id}`).toLowerCase().includes(normalized)) : tabs;
    const selectedCount = tabs.filter((tab) => selected[String(tab.id)]).length;
    const setMany = (value: boolean) => {
        const next = { ...selected };
        for (const tab of visible) next[String(tab.id)] = value;
        onChange(next);
    };

    return (
        <div className="drive-picker">
            <div className="drive-picker-toolbar">
                <div className="drive-picker-title">
                    <span>{title}</span>
                    <span className="drive-picker-count">{labels.pickerCount(selectedCount, tabs.length)}</span>
                </div>
                <div className="drive-picker-actions">
                    {(alwaysShowSearch || tabs.length > 8) && (
                        <input
                            className="drive-picker-search"
                            value={query}
                            onChange={(event) => setQuery(event.target.value)}
                            placeholder={labels.searchTabs}
                            aria-label={labels.searchTabs}
                        />
                    )}
                    <button type="button" className="drive-chip-button" onClick={() => setMany(true)}>{labels.selectAll}</button>
                    <button type="button" className="drive-chip-button" onClick={() => setMany(false)}>{labels.selectNone}</button>
                </div>
            </div>
            <div className="drive-picker-list">
                {visible.length === 0 && <div className="drive-picker-empty">{labels.nothingFound}</div>}
                {visible.map((tab) => {
                    const key = String(tab.id);
                    const checked = Boolean(selected[key]);
                    const lineCount = Array.isArray(tab.lines) ? tab.lines.length : null;
                    return (
                        <label key={key} className={`drive-pick-row${checked ? ' is-checked' : ''}`}>
                            <input type="checkbox" checked={checked} onChange={(event) => onChange({ ...selected, [key]: event.target.checked })} />
                            <span className="drive-pick-dot" style={{ background: PICKER_STATUS_COLORS[tab.status || 'planned'] || PICKER_STATUS_COLORS.planned }} aria-hidden="true" />
                            <span className="drive-pick-name">{tab.name || `#${tab.id}`}</span>
                            {tab.archived && <span className="drive-pick-badge">{labels.archived}</span>}
                            {lineCount !== null && <span className="drive-pick-meta">{labels.lines(lineCount)}</span>}
                        </label>
                    );
                })}
            </div>
        </div>
    );
}

interface SettingsCloudProps {
    settings: AppSettings;
    updateSetting: <K extends keyof AppSettings>(key: K, value: AppSettings[K]) => void;
    onSettingsChange: (newSettings: AppSettings) => void;
    tabs: any[];
    setTabs: (tabs: any[]) => void;
    syncDictionaries: () => Promise<void>;
    highlightedSection: string | null;
    isOpen: boolean;
    tabSync?: TabSyncController;
}

interface OAuthServerStart {
    port: number;
    redirect_uri: string;
    reused: boolean;
}

interface DictionaryStorageInfo {
    path: string;
    size: number;
    availableBytes: number | null;
}

interface DriveTransferProgress {
    operation: 'upload' | 'download';
    transferred: number;
    total: number;
    percent: number;
    phase?: string;
}

const text = {
    ru: {
        privateStorage: 'Приватные резервные копии Setsuna',
        privateHint: 'Данные хранятся в скрытой папке приложения. Setsuna не видит остальные файлы Google Drive.',
        connected: 'Google Drive подключён',
        disconnected: 'Google Drive не подключён',
        connect: 'Подключить Google Drive',
        disconnect: 'Отключить',
        opening: 'Открываю Google…',
        waiting: 'Завершите вход в браузере. Setsuna подключится автоматически.',
        fallback: 'Вход не вернулся в приложение',
        fallbackHint: 'Вставьте полный адрес страницы после входа.',
        finish: 'Завершить вход',
        quota: 'Место в Google Drive',
        unlimited: 'Без ограничения',
        available: 'свободно',
        used: 'занято',
        refresh: 'Обновить данные',
        backupTitle: 'Новый бэкап',
        backupHint: 'Сохраните настройки и выбранные вкладки. Старые бэкапы останутся в архиве.',
        settings: 'Общие настройки',
        tabs: 'Вкладки',
        createBackup: 'Создать бэкап',
        archive: 'Архив бэкапов',
        archiveHint: 'Показаны все найденные бэкапы, включая созданные старыми версиями Setsuna.',
        noBackups: 'Бэкапов пока нет.',
        inspect: 'Открыть',
        openingBackup: 'Открываю…',
        delete: 'Удалить',
        restore: 'Восстановить выбранное',
        restoreModalEyebrow: 'GOOGLE DRIVE · ВОССТАНОВЛЕНИЕ',
        restoreModalHint: 'Выберите настройки и вкладки, которые нужно загрузить из этой резервной копии. Существующие вкладки с тем же ID будут обновлены, остальные останутся на месте.',
        nothingSelected: 'Ничего не выбрано',
        cancel: 'Отмена',
        close: 'Закрыть',
        legacy: 'Старый формат',
        dictionary: 'База словарей',
        dictionaryWarning: 'Словари могут занимать несколько гигабайт. Загрузка расходует место Google Drive и интернет-трафик.',
        acknowledge: 'Я проверил размер и свободное место',
        local: 'На компьютере',
        cloud: 'В облаке',
        uploadDictionary: 'Загрузить в Drive',
        restoreDictionary: 'Скачать и применить',
        notFound: 'не найдена',
        selectedTabs: (count: number) => `Выбрано вкладок: ${count}`,
        selectAll: 'Все',
        selectNone: 'Снять',
        searchTabs: 'Найти вкладку',
        lines: (count: number) => `${count} строк`,
        archived: 'в архиве',
        nothingFound: 'Ничего не найдено',
        settingsHint: 'Тема, шрифты, источники, словари, Anki',
        pickerCount: (selected: number, total: number) => `${selected} из ${total}`,
        statusReady: 'Данные Drive обновлены.',
        statusBackupCreated: 'Бэкап добавлен в архив.',
        statusRestored: 'Выбранные данные восстановлены.',
        statusDictionaryUploaded: 'База словарей загружена в Google Drive.',
        statusDictionaryRestored: 'База словарей скачана из Google Drive и применена.',
        statusDeleted: 'Бэкап удалён.',
        notEnoughCloud: 'В Google Drive недостаточно свободного места для этой операции.',
        notEnoughLocal: 'На компьютере недостаточно свободного места для восстановления базы.',
        confirmDelete: 'Удалить этот бэкап без возможности восстановления?',
        phasePreparing: 'Подготовка базы словарей…',
        phaseConnecting: 'Подключение к Google Drive…',
        phaseRetrying: 'Повторное подключение к Google Drive…',
        phaseValidating: 'Проверка и установка базы словарей…',
        autoSyncTitle: 'Автосинхронизация вкладок',
        autoSyncHint: 'Как в EPUB-ридере: вкладки, статистика, Доска грамматики, колода Anki и скрипт Hari синхронизируются между устройствами автоматически. Перед заменой сохраняется локальный снимок; при расхождении откроется окно выбора версии.',
        autoSyncEnable: 'Включить автосинхронизацию вкладок',
        autoSyncEnableHint: 'Запускается при открытии, возврате в окно и через 15 сек после чтения. Удаление на другом ПК переносит вкладку в архив, не стирая её.',
        autoSyncDeviceLabel: 'Имя этого устройства',
        autoSyncDevicePlaceholder: 'Например: Ноут или ПК',
        autoSyncDailyBackup: 'Ежедневный автобэкап в архив Drive',
        autoSyncDailyBackupHint: 'Сохраняет до 7 последних автобэкапов в архиве (ручные бэкапы не трогает).',
        autoSyncNow: 'Синхронизировать сейчас',
        autoSyncSyncing: 'Синхронизация…',
        autoSyncSnapshots: 'Автоснимки (откат)',
        autoSyncConflicts: (count: number) => `Нужен выбор версии для ${count} вкл.`,
        autoSyncResolveBtn: 'Выбрать версии',
        autoSyncSynced: (time: string, count: number) => `Синхронизировано ${time} · в облаке вкладок: ${count}`,
        autoSyncReady: 'Включено — ожидание первой синхронизации',
        autoBackupBadge: 'Авто',
    },
    en: {
        privateStorage: 'Private Setsuna backups',
        privateHint: 'Data is stored in the hidden app folder. Setsuna cannot access your other Google Drive files.',
        connected: 'Google Drive connected',
        disconnected: 'Google Drive is not connected',
        connect: 'Connect Google Drive',
        disconnect: 'Disconnect',
        opening: 'Opening Google…',
        waiting: 'Finish signing in in the browser. Setsuna will connect automatically.',
        fallback: 'Sign-in did not return to the app',
        fallbackHint: 'Paste the full page address shown after signing in.',
        finish: 'Finish sign-in',
        quota: 'Google Drive storage',
        unlimited: 'Unlimited',
        available: 'available',
        used: 'used',
        refresh: 'Refresh data',
        backupTitle: 'New backup',
        backupHint: 'Save settings and selected tabs. Existing backups remain in the archive.',
        settings: 'App settings',
        tabs: 'Tabs',
        createBackup: 'Create backup',
        archive: 'Backup archive',
        archiveHint: 'Every Setsuna backup is listed, including backups made by older versions.',
        noBackups: 'No backups yet.',
        inspect: 'Open',
        openingBackup: 'Opening…',
        delete: 'Delete',
        restore: 'Restore selected',
        restoreModalEyebrow: 'GOOGLE DRIVE · RESTORE',
        restoreModalHint: 'Choose which settings and tabs to load from this backup. Existing tabs with the same ID will be updated; others stay untouched.',
        nothingSelected: 'Nothing selected',
        cancel: 'Cancel',
        close: 'Close',
        legacy: 'Legacy format',
        dictionary: 'Dictionary database',
        dictionaryWarning: 'Dictionaries can use several gigabytes. Uploading consumes Google Drive storage and network traffic.',
        acknowledge: 'I checked the size and available storage',
        local: 'On this computer',
        cloud: 'In the cloud',
        uploadDictionary: 'Upload to Drive',
        restoreDictionary: 'Download and apply',
        notFound: 'not found',
        selectedTabs: (count: number) => `${count} tabs selected`,
        selectAll: 'All',
        selectNone: 'None',
        searchTabs: 'Find a tab',
        lines: (count: number) => `${count} lines`,
        archived: 'archived',
        nothingFound: 'Nothing found',
        settingsHint: 'Theme, fonts, sources, dictionaries, Anki',
        pickerCount: (selected: number, total: number) => `${selected} of ${total}`,
        statusReady: 'Drive data refreshed.',
        statusBackupCreated: 'Backup added to the archive.',
        statusRestored: 'Selected data restored.',
        statusDictionaryUploaded: 'Dictionary database uploaded to Google Drive.',
        statusDictionaryRestored: 'Dictionary database downloaded and applied.',
        statusDeleted: 'Backup deleted.',
        notEnoughCloud: 'Google Drive does not have enough free storage for this operation.',
        notEnoughLocal: 'This computer does not have enough free space to restore the database.',
        confirmDelete: 'Permanently delete this backup?',
        phasePreparing: 'Preparing dictionary database…',
        phaseConnecting: 'Connecting to Google Drive…',
        phaseRetrying: 'Reconnecting to Google Drive…',
        phaseValidating: 'Checking and installing dictionary database…',
        autoSyncTitle: 'Automatic tab sync',
        autoSyncHint: 'Just like EPUB sync: tabs, stats, Grammar Board, Anki deck, and Hari script sync automatically across devices. Local safety snapshots are saved before any overwrite, and conflicts always let you pick which version to keep.',
        autoSyncEnable: 'Enable automatic tab sync',
        autoSyncEnableHint: 'Syncs on launch, window focus, and 15s after reading. Deleting on another PC archives this device’s copy instead of erasing it.',
        autoSyncDeviceLabel: 'This device name',
        autoSyncDevicePlaceholder: 'e.g. Laptop or PC',
        autoSyncDailyBackup: 'Daily automatic backup in Drive archive',
        autoSyncDailyBackupHint: 'Keeps the latest 7 auto-backups in the archive without touching manual backups.',
        autoSyncNow: 'Sync now',
        autoSyncSyncing: 'Syncing…',
        autoSyncSnapshots: 'Safety snapshots',
        autoSyncConflicts: (count: number) => `${count} tab conflict(s) need your choice`,
        autoSyncResolveBtn: 'Resolve conflicts',
        autoSyncSynced: (time: string, count: number) => `Synced ${time} · ${count} cloud tabs`,
        autoSyncReady: 'Enabled — waiting for first sync',
        autoBackupBadge: 'Auto',
    },
};

const formatBytes = (value?: number | string | null) => {
    if (value == null || !Number.isFinite(Number(value))) return '—';
    const bytes = Number(value);
    if (bytes <= 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    const index = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
    return `${(bytes / 1024 ** index).toFixed(index > 1 ? 1 : 0)} ${units[index]}`;
};

const stripLocalTabFields = (tab: any) => {
    const clean = structuredClone(tab);
    delete clean.captureSource;
    // A room's host key stays on this device.
    delete clean.shared;
    return clean;
};

const stripCloudSettingsFields = (settings: AppSettings) => {
    const clean = structuredClone(settings);
    delete clean.gdriveRefreshToken;
    return clean;
};

export default function SettingsCloud({
    settings,
    updateSetting,
    onSettingsChange,
    tabs,
    setTabs,
    syncDictionaries,
    highlightedSection,
    isOpen,
    tabSync,
}: SettingsCloudProps) {
    const t = text[settings.appLanguage === 'en' ? 'en' : 'ru'];
    const [refreshToken, setRefreshToken] = useState('');
    const [initializing, setInitializing] = useState(true);
    const [busy, setBusy] = useState(false);
    const [status, setStatus] = useState('');
    const [authUrl, setAuthUrl] = useState('');
    const [authRedirectUri, setAuthRedirectUri] = useState('');
    const [manualCallback, setManualCallback] = useState('');
    const pkceRef = useRef<GooglePkceSession | null>(null);
    const redirectRef = useRef('');
    const [quota, setQuota] = useState<DriveQuotaInfo | null>(null);
    const [backups, setBackups] = useState<DriveFileInfo[]>([]);
    const [dictionaryCloud, setDictionaryCloud] = useState<DriveFileInfo | null>(null);
    const [dictionaryLocal, setDictionaryLocal] = useState<DictionaryStorageInfo | null>(null);
    const [dictionaryAcknowledged, setDictionaryAcknowledged] = useState(false);
    const [transfer, setTransfer] = useState<DriveTransferProgress | null>(null);
    const [includeSettings, setIncludeSettings] = useState(true);
    const [selectedTabs, setSelectedTabs] = useState<Record<string, boolean>>({});
    const [openedBackup, setOpenedBackup] = useState<any | null>(null);
    const [openedBackupFile, setOpenedBackupFile] = useState<DriveFileInfo | null>(null);
    const [openingBackupId, setOpeningBackupId] = useState<string | null>(null);
    const [restoreSettings, setRestoreSettings] = useState(false);
    const [restoreTabs, setRestoreTabs] = useState<Record<string, boolean>>({});
    const [statusError, setStatusError] = useState(false);
    const restoreBackdropPressRef = useRef(false);

    const setInfoStatus = useCallback((message: string) => {
        setStatusError(false);
        setStatus(message);
    }, []);
    const setErrorStatus = useCallback((error: unknown) => {
        setStatusError(true);
        const msg = (error as any)?.message || String(error);
        setStatus(msg);
    }, []);

    useEffect(() => {
        if (!openedBackup) return;
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key !== 'Escape') return;
            event.preventDefault();
            event.stopPropagation();
            if (!busy) {
                setOpenedBackup(null);
                setOpenedBackupFile(null);
            }
        };
        window.addEventListener('keydown', onKeyDown, true);
        return () => window.removeEventListener('keydown', onKeyDown, true);
    }, [openedBackup, busy]);

    useEffect(() => {
        setSelectedTabs((previous) => {
            const next = { ...previous };
            tabs.forEach((tab) => { if (next[String(tab.id)] == null) next[String(tab.id)] = true; });
            return next;
        });
    }, [tabs]);

    useEffect(() => {
        if (!isOpen) return;
        let cancelled = false;
        const initialize = async () => {
            setInitializing(true);
            try {
                let token = await loadStoredGoogleRefreshToken();
                if (!token && settings.gdriveRefreshToken) {
                    await storeGoogleRefreshToken(settings.gdriveRefreshToken);
                    token = settings.gdriveRefreshToken;
                    updateSetting('gdriveRefreshToken', '');
                }
                if (!cancelled) setRefreshToken(token || '');
            } catch (error: any) {
                if (!cancelled) setErrorStatus(error);
            } finally {
                if (!cancelled) setInitializing(false);
            }
        };
        void initialize();
        return () => { cancelled = true; };
    }, [isOpen]);

    useEffect(() => {
        if (!isOpen) return;
        let unlisten: (() => void) | undefined;
        listen<string>('oauth_code', (event) => { void finishAuthorization(event.payload); })
            .then((dispose) => { unlisten = dispose; });
        return () => unlisten?.();
    }, [isOpen]);

    useEffect(() => {
        if (!isOpen) return;
        let unlisten: (() => void) | undefined;
        listen<DriveTransferProgress>('drive_dictionary_progress', (event) => setTransfer(event.payload))
            .then((dispose) => { unlisten = dispose; });
        return () => unlisten?.();
    }, [isOpen]);

    const accessToken = useCallback(async () => {
        if (!refreshToken) throw new Error(t.disconnected);
        return getAccessToken(refreshToken);
    }, [refreshToken, t.disconnected]);

    const refreshDriveData = useCallback(async (providedAccessToken?: string, statusMessage?: string) => {
        if (!refreshToken && !providedAccessToken) return;
        setBusy(true);
        try {
            const token = providedAccessToken || await accessToken();
            const [nextQuota, nextBackups, nextDictionary, nextLocal] = await Promise.all([
                getDriveQuota(token),
                listBackups(token),
                getDictDriveInfo(token),
                invoke<DictionaryStorageInfo>('get_dictionary_storage_info'),
            ]);
            setQuota(nextQuota);
            setBackups(nextBackups);
            setDictionaryCloud(nextDictionary);
            setDictionaryLocal(nextLocal);
            setInfoStatus(statusMessage || t.statusReady);
        } catch (error: any) {
            setErrorStatus(error);
        } finally {
            setBusy(false);
        }
    }, [accessToken, refreshToken, setErrorStatus, setInfoStatus, t.statusReady]);

    useEffect(() => {
        if (isOpen && refreshToken) void refreshDriveData();
    }, [isOpen, refreshToken]);

    const startAuthorization = async () => {
        if (busy) return;
        setBusy(true);
        setInfoStatus(t.opening);
        try {
            assertGoogleOAuthConfigured();
            setAuthUrl('');
            setManualCallback('');
            pkceRef.current = null;
            const server = await invoke<OAuthServerStart>('start_oauth_server');
            const pkce = await createGooglePkceSession();
            pkceRef.current = pkce;
            redirectRef.current = server.redirect_uri;
            setAuthRedirectUri(server.redirect_uri);
            const url = getAuthUrl(server.redirect_uri, pkce);
            setAuthUrl(url);
            await openUrl(url);
            setInfoStatus(t.waiting);
        } catch (error: any) {
            setErrorStatus(error);
        } finally {
            setBusy(false);
        }
    };

    async function finishAuthorization(callback = manualCallback) {
        const pkce = pkceRef.current;
        if (!callback.trim() || !pkce) return;
        setBusy(true);
        try {
            const tokenData = await exchangeCodeForToken(
                callback,
                redirectRef.current || authRedirectUri,
                pkce.verifier,
                pkce.state,
            );
            if (!tokenData.refresh_token) throw new Error('Google did not return a refresh token. Revoke Setsuna access and sign in again.');
            await storeGoogleRefreshToken(tokenData.refresh_token);
            setRefreshToken(tokenData.refresh_token);
            updateSetting('gdriveRefreshToken', '');
            setAuthUrl('');
            setManualCallback('');
            pkceRef.current = null;
            await refreshDriveData(tokenData.access_token);
            if (settings.tabAutoSync) {
                void tabSync?.syncNow({ openConflictsOnDetect: true });
            }
        } catch (error: any) {
            setErrorStatus(error);
        } finally {
            setBusy(false);
        }
    }

    const disconnect = async () => {
        setBusy(true);
        try {
            await deleteStoredGoogleRefreshToken();
            updateSetting('gdriveRefreshToken', '');
            setRefreshToken('');
            setQuota(null);
            setBackups([]);
            setDictionaryCloud(null);
            setOpenedBackup(null);
            setOpenedBackupFile(null);
            setInfoStatus(t.disconnected);
        } catch (error: any) {
            setErrorStatus(error);
        } finally {
            setBusy(false);
        }
    };

    const backupPayload = async () => {
        const chosenTabs = tabs.filter((tab) => selectedTabs[String(tab.id)]).map(stripLocalTabFields);
        const version = await getVersion().catch(() => 'unknown');
        return {
            metadata: { date: new Date().toISOString(), appVersion: version },
            ...(includeSettings ? { settings: stripCloudSettingsFields(settings) } : {}),
            ...(chosenTabs.length ? { tabs: chosenTabs } : {}),
        };
    };

    const createBackup = async () => {
        setBusy(true);
        try {
            const token = await accessToken();
            const payload = await backupPayload();
            const size = new Blob([JSON.stringify(payload)]).size;
            const currentQuota = quota || await getDriveQuota(token);
            if (!hasDriveSpace(currentQuota, size)) throw new Error(t.notEnoughCloud);
            await uploadToDrive(token, payload);
            await refreshDriveData(token, t.statusBackupCreated);
        } catch (error: any) {
            setErrorStatus(error);
        } finally {
            setBusy(false);
        }
    };

    const openBackup = async (file: DriveFileInfo) => {
        setBusy(true);
        setOpeningBackupId(file.id);
        try {
            const token = await accessToken();
            const data = await downloadFromDrive(token, file.id);
            const normalized = {
                ...data,
                tabs: [
                    ...(data.tabs || []),
                    ...(data.archive || []).map((tab: any) => ({ ...tab, archived: true })),
                ],
            };
            const selections: Record<string, boolean> = {};
            normalized.tabs?.forEach((tab: any) => { selections[String(tab.id)] = true; });
            setRestoreTabs(selections);
            setRestoreSettings(Boolean(normalized.settings));
            setOpenedBackup(normalized);
            setOpenedBackupFile(file);
            setStatusError(false);
        } catch (error: any) {
            setErrorStatus(error);
        } finally {
            setOpeningBackupId(null);
            setBusy(false);
        }
    };

    const sanitizeRestoredSettings = async (restored: AppSettings) => {
        try {
            const installed = await invoke<string[]>('get_installed_dicts');
            const restoredMap = new Map((restored.dictionaries || []).map((dictionary) => [dictionary.name, dictionary]));
            const localMap = new Map((settings.dictionaries || []).map((dictionary) => [dictionary.name, dictionary]));
            return {
                ...restored,
                gdriveRefreshToken: '',
                dictionaries: installed.map((name) => restoredMap.get(name) || localMap.get(name) || { name, active: true }),
            };
        } catch {
            return { ...restored, gdriveRefreshToken: '', dictionaries: settings.dictionaries || [] };
        }
    };

    const restoreOpenedBackup = async () => {
        if (!openedBackup) return;
        setBusy(true);
        try {
            const chosen = (openedBackup.tabs || []).filter((tab: any) => restoreTabs[String(tab.id)]);
            if (chosen.length) {
                const nextTabs = [...tabs];
                chosen.forEach((restoredTab: any) => {
                    const clean = stripLocalTabFields(restoredTab);
                    const index = nextTabs.findIndex((tab) => tab.id === restoredTab.id);
                    if (index >= 0) {
                        if (nextTabs[index].captureSource) clean.captureSource = nextTabs[index].captureSource;
                        nextTabs[index] = clean;
                    } else {
                        nextTabs.push(clean);
                    }
                });
                setTabs(nextTabs);
            }
            if (restoreSettings && openedBackup.settings) {
                onSettingsChange(await sanitizeRestoredSettings(openedBackup.settings));
            }
            setOpenedBackup(null);
            setOpenedBackupFile(null);
            setInfoStatus(t.statusRestored);
        } catch (error: any) {
            setErrorStatus(error);
        } finally {
            setBusy(false);
        }
    };

    const deleteBackup = async (file: DriveFileInfo) => {
        if (!window.confirm(t.confirmDelete)) return;
        setBusy(true);
        try {
            const token = await accessToken();
            await deleteDriveFile(token, file.id);
            setBackups((current) => current.filter((backup) => backup.id !== file.id));
            if (openedBackupFile?.id === file.id) {
                setOpenedBackup(null);
                setOpenedBackupFile(null);
            }
            setInfoStatus(t.statusDeleted);
        } catch (error: any) {
            setErrorStatus(error);
        } finally {
            setBusy(false);
        }
    };

    const uploadDictionary = async () => {
        if (!dictionaryLocal || !dictionaryAcknowledged) return;
        setBusy(true);
        setStatusError(false);
        setTransfer({ operation: 'upload', transferred: 0, total: dictionaryLocal.size, percent: 0, phase: 'preparing' });
        let accessTokenForCleanup = '';
        let newFileId = '';
        try {
            const token = await accessToken();
            accessTokenForCleanup = token;
            // Checkpoint SQLite WAL *before* initiating the resumable session so
            // X-Upload-Content-Length matches the exact post-checkpoint file size.
            const prepared = await invoke<DictionaryStorageInfo>('prepare_dictionary_for_upload');
            setDictionaryLocal(prepared);
            if (!prepared.size) {
                throw new Error(settings.appLanguage === 'en' ? 'Local dictionary database is empty.' : 'Локальная база словарей пуста.');
            }
            const [currentQuota, latestCloud] = await Promise.all([
                getDriveQuota(token),
                getDictDriveInfo(token),
            ]);
            setQuota(currentQuota);
            const replacedBytes = Number(latestCloud?.size || 0);
            if (!hasDriveSpace(currentQuota, prepared.size, replacedBytes)) throw new Error(t.notEnoughCloud);
            const fileId = latestCloud?.id || await createDictFileMetadata(token);
            if (!latestCloud?.id) newFileId = fileId;
            setTransfer({ operation: 'upload', transferred: 0, total: prepared.size, percent: 0, phase: 'connecting' });
            const sessionUrl = await startDictionaryResumableUpload(token, fileId, prepared.size);
            await invoke('upload_db_to_drive', { url: sessionUrl, token });
            newFileId = '';
            setInfoStatus(t.statusDictionaryUploaded);
            const [nextCloud, nextQuota] = await Promise.all([getDictDriveInfo(token), getDriveQuota(token)]);
            setDictionaryCloud(nextCloud);
            setQuota(nextQuota);
        } catch (error: any) {
            if (newFileId && accessTokenForCleanup) {
                await deleteDriveFile(accessTokenForCleanup, newFileId).catch(() => undefined);
            }
            setErrorStatus(error);
        } finally {
            setTransfer(null);
            setBusy(false);
        }
    };

    const restoreDictionary = async () => {
        if (!dictionaryCloud?.id) return;
        setBusy(true);
        setStatusError(false);
        setTransfer({ operation: 'download', transferred: 0, total: Number(dictionaryCloud.size || 0), percent: 0, phase: 'connecting' });
        try {
            const token = await accessToken();
            const [latestCloud, localInfo] = await Promise.all([
                getDictDriveInfo(token),
                invoke<DictionaryStorageInfo>('get_dictionary_storage_info'),
            ]);
            setDictionaryCloud(latestCloud);
            setDictionaryLocal(localInfo);
            const expectedSize = Number(latestCloud?.size || 0);
            if (!latestCloud?.id || expectedSize <= 0) {
                throw new Error(settings.appLanguage === 'en' ? 'No dictionary database found in Google Drive.' : 'В Google Drive нет базы словарей.');
            }
            if (localInfo?.availableBytes != null) {
                const margin = Math.max(32 * 1024 * 1024, Math.ceil(expectedSize * 0.02));
                if (localInfo.availableBytes < expectedSize + margin) {
                    throw new Error(t.notEnoughLocal);
                }
            }
            setTransfer({ operation: 'download', transferred: 0, total: expectedSize, percent: 0, phase: 'connecting' });
            await invoke('download_db_from_drive', {
                url: `https://www.googleapis.com/drive/v3/files/${latestCloud.id}?alt=media`,
                token,
                expectedSize,
            });
            await syncDictionaries();
            setDictionaryLocal(await invoke<DictionaryStorageInfo>('get_dictionary_storage_info'));
            setInfoStatus(t.statusDictionaryRestored);
        } catch (error: any) {
            setErrorStatus(error);
        } finally {
            setTransfer(null);
            setBusy(false);
        }
    };

    const selectedTabCount = useMemo(
        () => tabs.filter((tab) => selectedTabs[String(tab.id)]).length,
        [tabs, selectedTabs],
    );
    const openedBackupTabList: PickerTab[] = openedBackup?.tabs || [];
    const selectedRestoreTabCount = useMemo(
        () => openedBackupTabList.filter((tab) => restoreTabs[String(tab.id)]).length,
        [openedBackupTabList, restoreTabs],
    );
    const hasCloudDictionary = Boolean(dictionaryCloud?.id && Number(dictionaryCloud.size || 0) > 0);
    const transferLabel = (() => {
        if (!transfer) return '';
        if (transfer.phase === 'preparing') return t.phasePreparing;
        if (transfer.phase === 'connecting') return t.phaseConnecting;
        if (transfer.phase === 'retrying') return t.phaseRetrying;
        if (transfer.phase === 'validating') return t.phaseValidating;
        return transfer.operation === 'upload' ? t.uploadDictionary : t.restoreDictionary;
    })();
    const driveAvailable = quota ? bytesAvailableInDrive(quota) : null;
    const quotaPercent = quota?.limit
        ? Math.min(100, Number(quota.usage || 0) / Number(quota.limit) * 100)
        : 0;

    if (!isOpen) return null;

    return (
        <div className="tab-content-anim drive-settings" id="cloud-main">
            <section id="cloud-connection" data-drive-state={initializing ? 'loading' : refreshToken ? 'connected' : 'disconnected'} className={`drive-connection ${highlightedSection === 'cloud-main' ? 'card-highlighted' : ''}`}>
                <div>
                    <span className={`drive-status-dot ${refreshToken ? 'is-online' : ''}`} aria-hidden="true" />
                    <strong>{refreshToken ? t.connected : t.disconnected}</strong>
                    <p>{t.privateHint}</p>
                </div>
                {refreshToken ? (
                    <div className="drive-inline-actions">
                        <button type="button" className="btn-secondary" disabled={busy} onClick={() => void refreshDriveData()}>{t.refresh}</button>
                        <button type="button" className="btn-danger-outline" disabled={busy} onClick={() => void disconnect()}>{t.disconnect}</button>
                    </div>
                ) : (
                    <button type="button" className="btn-primary" disabled={busy || initializing} onClick={() => void startAuthorization()}>{t.connect}</button>
                )}
            </section>

            {!refreshToken && authUrl && (
                <section className="drive-auth-fallback">
                    <strong>{t.waiting}</strong>
                    <details>
                        <summary>{t.fallback}</summary>
                        <p>{t.fallbackHint}</p>
                        <div className="drive-callback-row">
                            <input className="modern-input" value={manualCallback} onChange={(event) => setManualCallback(event.target.value)} placeholder={`${authRedirectUri}/?state=…&code=…`} />
                            <button type="button" className="btn-secondary" disabled={busy || !manualCallback.trim()} onClick={() => void finishAuthorization()}>{t.finish}</button>
                        </div>
                    </details>
                </section>
            )}

            {refreshToken && (
                <>
                    <section id="cloud-quota" className="drive-quota-section">
                        <div className="drive-section-heading">
                            <div><h3>{t.quota}</h3><p>{quota?.unlimited ? t.unlimited : `${formatBytes(driveAvailable)} ${t.available}`}</p></div>
                            <strong>{quota ? `${formatBytes(quota.usage)} ${t.used}` : '—'}</strong>
                        </div>
                        <div className="drive-quota-track" aria-label={`${quotaPercent.toFixed(0)}%`}><span style={{ width: `${quotaPercent}%` }} /></div>
                    </section>

                    {tabSync && (
                        <section id="cloud-autosync" className="drive-section drive-autosync-card">
                            <div className="drive-section-heading">
                                <div><h3>{t.autoSyncTitle}</h3><p>{t.autoSyncHint}</p></div>
                            </div>
                            <label className={`drive-settings-toggle${settings.tabAutoSync ? ' is-checked' : ''}`}>
                                <input
                                    type="checkbox"
                                    checked={Boolean(settings.tabAutoSync)}
                                    onChange={(event) => updateSetting('tabAutoSync', event.target.checked)}
                                />
                                <span><strong>{t.autoSyncEnable}</strong><small>{t.autoSyncEnableHint}</small></span>
                            </label>

                            {settings.tabAutoSync && (
                                <>
                                    <div className="drive-autosync-row">
                                        <div className="drive-autosync-device">
                                            <label htmlFor="tab-sync-device-name">{t.autoSyncDeviceLabel}</label>
                                            <input
                                                id="tab-sync-device-name"
                                                type="text"
                                                className="modern-input"
                                                maxLength={32}
                                                value={settings.tabSyncDeviceName || ''}
                                                placeholder={t.autoSyncDevicePlaceholder}
                                                onChange={(event) => updateSetting('tabSyncDeviceName', event.target.value)}
                                            />
                                        </div>
                                    </div>

                                    <label className={`drive-settings-toggle${settings.tabAutoSyncDailyBackup !== false ? ' is-checked' : ''}`}>
                                        <input
                                            type="checkbox"
                                            checked={settings.tabAutoSyncDailyBackup !== false}
                                            onChange={(event) => updateSetting('tabAutoSyncDailyBackup', event.target.checked)}
                                        />
                                        <span><strong>{t.autoSyncDailyBackup}</strong><small>{t.autoSyncDailyBackupHint}</small></span>
                                    </label>

                                    <div className={`drive-autosync-status${tabSync.conflicts.length > 0 ? ' is-conflict' : tabSync.status === 'error' ? ' is-error' : ''}`}>
                                        <span>
                                            {tabSync.conflicts.length > 0
                                                ? t.autoSyncConflicts(tabSync.conflicts.length)
                                                : tabSync.status === 'syncing'
                                                    ? t.autoSyncSyncing
                                                    : tabSync.status === 'error' && tabSync.error
                                                        ? tabSync.error
                                                        : tabSync.lastSyncedAt
                                                            ? t.autoSyncSynced(
                                                                new Date(tabSync.lastSyncedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
                                                                tabSync.syncedCount,
                                                            )
                                                            : t.autoSyncReady}
                                        </span>
                                        {tabSync.conflicts.length > 0 && (
                                            <button
                                                type="button"
                                                className="btn-primary"
                                                onClick={() => tabSync.setConflictModalOpen(true)}
                                            >
                                                {t.autoSyncResolveBtn}
                                            </button>
                                        )}
                                    </div>
                                </>
                            )}

                            <div className="drive-autosync-actions">
                                {settings.tabAutoSync && (
                                    <button
                                        type="button"
                                        className="btn-primary"
                                        disabled={tabSync.status === 'syncing' || tabSync.resolvingConflicts}
                                        onClick={() => void tabSync.syncNow({ openConflictsOnDetect: true })}
                                    >
                                        {tabSync.status === 'syncing' ? t.autoSyncSyncing : t.autoSyncNow}
                                    </button>
                                )}
                                <button
                                    type="button"
                                    className="btn-secondary"
                                    onClick={() => tabSync.setSnapshotsModalOpen(true)}
                                >
                                    {t.autoSyncSnapshots}
                                </button>
                            </div>
                        </section>
                    )}

                    <section id="cloud-backup" className="drive-section">
                        <div className="drive-section-heading"><div><h3>{t.backupTitle}</h3><p>{t.backupHint}</p></div></div>
                        <label className={`drive-settings-toggle${includeSettings ? ' is-checked' : ''}`}>
                            <input type="checkbox" checked={includeSettings} onChange={(event) => setIncludeSettings(event.target.checked)} />
                            <span><strong>{t.settings}</strong><small>{t.settingsHint}</small></span>
                        </label>
                        <DriveTabPicker title={t.tabs} tabs={tabs} selected={selectedTabs} onChange={setSelectedTabs} labels={{ selectAll: t.selectAll, selectNone: t.selectNone, searchTabs: t.searchTabs, nothingFound: t.nothingFound, archived: t.archived, lines: t.lines, pickerCount: t.pickerCount }} />
                        <button type="button" className="btn-primary drive-primary-action" disabled={busy || (!includeSettings && selectedTabCount === 0)} onClick={() => void createBackup()}>
                            {t.createBackup}{selectedTabCount > 0 ? ` (${selectedTabCount})` : ''}
                        </button>
                    </section>

                    <section id="cloud-archive" className="drive-section">
                        <div className="drive-section-heading"><div><h3>{t.archive}</h3><p>{t.archiveHint}</p></div><span className="drive-count">{backups.length}</span></div>
                        <div className="drive-archive-list">
                            {backups.length === 0 && <div className="drive-empty">{t.noBackups}</div>}
                            {backups.map((backup) => (
                                <div className={`drive-backup-row ${openedBackupFile?.id === backup.id ? 'is-selected' : ''}`} key={backup.id}>
                                    <div>
                                        <strong>
                                            {new Date(backup.createdTime || backup.modifiedTime || Date.now()).toLocaleString()}
                                            {(backup.appProperties?.setsunaAutoBackup === '1' || backup.name.startsWith('setsuna_backup_auto_')) && (
                                                <span className="drive-auto-badge">{t.autoBackupBadge}</span>
                                            )}
                                        </strong>
                                        <span>{formatBytes(backup.size)} · {backup.appProperties?.platform || (backup.name.startsWith('txthk_backup_') ? t.legacy : 'Setsuna')}</span>
                                    </div>
                                    <div className="drive-row-actions"><button type="button" className="btn-secondary" disabled={busy} onClick={() => void openBackup(backup)}>{openingBackupId === backup.id ? t.openingBackup : t.inspect}</button><button type="button" className="drive-icon-danger" disabled={busy} onClick={() => void deleteBackup(backup)} title={t.delete} aria-label={t.delete}>×</button></div>
                                </div>
                            ))}
                        </div>
                    </section>

                    <section id="cloud-dict" className="drive-section drive-dictionary-section">
                        <div className="drive-section-heading"><div><h3>{t.dictionary}</h3><p>{t.dictionaryWarning}</p></div></div>
                        <div className="drive-storage-comparison">
                            <div><span>{t.local}</span><strong>{formatBytes(dictionaryLocal?.size)}</strong><small>{dictionaryLocal?.availableBytes != null ? `${formatBytes(dictionaryLocal.availableBytes)} ${t.available}` : '—'}</small></div>
                            <div><span>{t.cloud}</span><strong>{hasCloudDictionary ? formatBytes(dictionaryCloud?.size) : t.notFound}</strong><small>{hasCloudDictionary && dictionaryCloud?.modifiedTime ? new Date(dictionaryCloud.modifiedTime).toLocaleString() : '—'}</small></div>
                        </div>
                        <label className="drive-warning-check"><input type="checkbox" checked={dictionaryAcknowledged} onChange={(event) => setDictionaryAcknowledged(event.target.checked)} /><span>{t.acknowledge}</span></label>
                        {transfer && busy && <div className="drive-transfer"><div><span>{transferLabel}</span><strong>{Math.round(transfer.percent)}%</strong></div><div className="drive-transfer-track"><span style={{ width: `${Math.max(0, Math.min(100, transfer.percent))}%` }} /></div><small>{formatBytes(transfer.transferred)} / {formatBytes(transfer.total)}</small></div>}
                        <div className="drive-dictionary-actions"><button type="button" className="btn-primary" disabled={busy || !dictionaryAcknowledged || !dictionaryLocal?.size} onClick={() => void uploadDictionary()}>{t.uploadDictionary}</button><button type="button" className="btn-secondary" disabled={busy || !hasCloudDictionary} onClick={() => void restoreDictionary()}>{t.restoreDictionary}</button></div>
                    </section>
                </>
            )}

            {status && <div className={`drive-message${statusError ? ' is-error' : ''}`} role="status">{status}</div>}

            {openedBackup && createPortal(
                <div
                    className="drive-restore-overlay"
                    onMouseDown={(event) => { restoreBackdropPressRef.current = event.target === event.currentTarget; }}
                    onClick={(event) => {
                        if (restoreBackdropPressRef.current && event.target === event.currentTarget && !busy) {
                            setOpenedBackup(null);
                            setOpenedBackupFile(null);
                        }
                        restoreBackdropPressRef.current = false;
                    }}
                >
                    <div className="drive-restore-modal" role="dialog" aria-modal="true" aria-label={t.restore}>
                        <header className="drive-restore-modal-head">
                            <div className="drive-restore-modal-heading">
                                <p className="drive-restore-modal-eyebrow">{t.restoreModalEyebrow}</p>
                                <h2>
                                    {openedBackupFile
                                        ? new Date(openedBackupFile.createdTime || openedBackupFile.modifiedTime || Date.now()).toLocaleString()
                                        : t.restore}
                                    {openedBackupFile?.size && (
                                        <span className="drive-restore-modal-size">{formatBytes(openedBackupFile.size)}</span>
                                    )}
                                </h2>
                                <p className="drive-restore-modal-subtitle" title={openedBackupFile?.name}>{openedBackupFile?.name}</p>
                            </div>
                            <button
                                type="button"
                                className="drive-restore-modal-close"
                                disabled={busy}
                                onClick={() => { setOpenedBackup(null); setOpenedBackupFile(null); }}
                                aria-label={t.close}
                            >
                                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18" /></svg>
                            </button>
                        </header>

                        <div className="drive-restore-modal-body">
                            <p className="drive-restore-modal-hint">{t.restoreModalHint}</p>
                            {openedBackup.settings && (
                                <label className={`drive-settings-toggle${restoreSettings ? ' is-checked' : ''}`}>
                                    <input type="checkbox" checked={restoreSettings} onChange={(event) => setRestoreSettings(event.target.checked)} />
                                    <span><strong>{t.settings}</strong><small>{t.settingsHint}</small></span>
                                </label>
                            )}
                            {openedBackupTabList.length > 0 && (
                                <DriveTabPicker
                                    title={t.tabs}
                                    tabs={openedBackupTabList}
                                    selected={restoreTabs}
                                    onChange={setRestoreTabs}
                                    alwaysShowSearch={openedBackupTabList.length > 4}
                                    labels={{ selectAll: t.selectAll, selectNone: t.selectNone, searchTabs: t.searchTabs, nothingFound: t.nothingFound, archived: t.archived, lines: t.lines, pickerCount: t.pickerCount }}
                                />
                            )}
                        </div>

                        <footer className="drive-restore-modal-foot">
                            <span className="drive-restore-modal-summary">
                                {!restoreSettings && selectedRestoreTabCount === 0
                                    ? t.nothingSelected
                                    : [
                                        restoreSettings ? t.settings : null,
                                        selectedRestoreTabCount > 0 ? t.selectedTabs(selectedRestoreTabCount) : null,
                                    ].filter(Boolean).join(' · ')}
                            </span>
                            <div className="drive-restore-modal-actions">
                                <button
                                    type="button"
                                    className="btn-secondary"
                                    disabled={busy}
                                    onClick={() => { setOpenedBackup(null); setOpenedBackupFile(null); }}
                                >
                                    {t.cancel}
                                </button>
                                <button
                                    type="button"
                                    className="btn-primary"
                                    disabled={busy || (!restoreSettings && selectedRestoreTabCount === 0)}
                                    onClick={() => void restoreOpenedBackup()}
                                >
                                    {t.restore}
                                </button>
                            </div>
                        </footer>
                    </div>
                </div>,
                document.body,
            )}
        </div>
    );
}
