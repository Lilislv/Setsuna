import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { readText } from '@tauri-apps/plugin-clipboard-manager';
import { isMobilePlatform } from './utils/platform';
import { setTouchModeSetting, useTouchMode } from './utils/touchMode';
import { TouchMenuButton } from './components/TouchModeLayer';
import { save, open } from '@tauri-apps/plugin-dialog';
import { invoke } from '@tauri-apps/api/core';
import { getMobileFlowTimer } from './utils/mobileOverlay';
import { cleanupMobileDictionaries, cleanupMobileEpub, openMobileEpubPicker } from './utils/mobileFiles';
import { MOBILE_BACK_PRIORITY, useMobileBackHandler } from './utils/mobileBack';
import { emit, emitTo, listen, UnlistenFn } from '@tauri-apps/api/event';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { Update } from '@tauri-apps/plugin-updater';
import { checkForChannelUpdate, normalizeUpdateChannel } from './utils/updateChannel';
import { displayVersion } from './utils/unstableVersion';
import { relaunch } from '@tauri-apps/plugin-process';
import TextContainer from "./components/TextContainer";
import { SearchBar, MobileLayout } from './components/AppLayout';
import { TopBar } from './components/ReaderChrome';
import StatsPanel from "./components/StatsPanel";
import SettingsModal, { AppSettings, WsConfig } from "./components/SettingsModal";
import { removeGarbageTags } from "./utils/textCleaner";
import { DictEntry, LookupData } from "./components/Lookuper";
import LookupSurface from "./features/lookup/LookupSurface";
import EpubWorkspace from "./features/epub/EpubWorkspace";
import type { EpubBookMetaPatch } from "./features/epub/EpubLibrary";
import { compactCoverDataUrl, getCachedCover, setMemoryCover } from "./features/epub/epubCoverCache";
import { loadCustomShelves, restoreRetainedBookData, saveCustomShelves, saveRetainedBookRecord } from "./features/epub/epubLibraryModel";
import { mergePortableEpubBackup, type EpubPortableBackup } from "./features/epub/epubBackup";
import { saveEpubGoals } from "./features/epub/epubTracker";
import { useEpubSync } from "./features/epub/useEpubSync";
import { useTabSync } from "./features/tab-sync/useTabSync";
import { TabSyncConflictModal, TabSyncSnapshotsModal } from "./features/tab-sync/TabSyncModals";
import { openEpubBook, pruneEpubFiles, scanEpubFolder, storeEpubFile } from "./features/epub/epubApi";
import { convertMangaToCbz, extractMangaArchive, openMangaVolume, scanMangaFolder, storeMangaVolume, type MangaExportResult } from "./features/manga/mangaApi";
import { useRemoteMokuroHost } from "./features/manga/useRemoteMokuroHost";
import { ensurePcOcrServerFromPrefs } from "./features/manga/mangaOcr";
import { cleanMangaSeries, cleanMangaTitle, isMangaFileExtension, isMangaTabData, needsMangaTitleCleanup, type MangaMeta } from "./features/manga/mangaModel";
import {
    isSupportedBookPath,
    resolveEpubOrientation,
    type EpubBookMeta,
    type EpubBookNote,
    type EpubHighlight,
    type EpubOrientationSetting,
    type EpubReadingPoint,
} from "./features/epub/epubModel";
import "./App.css";

import { calculateStats } from "./utils/helpers";
import { countLineStats, sumLineStats } from "./utils/textStats";
import { mergeDailyStatsSnapshot, recordDailyChars, recordDailyLine, recordDailySeconds, resetDailyStatsForTabs } from "./utils/dailyStats";
import { cachedGlyphScale, glyphScaleFor } from "./utils/fontNormalize";
import { appendSpeedSample } from "./utils/speedSamples";
import { listTabHistoryIds, loadTabHistory, markTabHistorySaved, mergeTabHistory, pruneTabHistories, saveChangedTabHistories, slimTabForWorkspace, tailTabForCache } from "./utils/tabHistory";
import { IconPin, IconSearch } from "./components/Icons";
import { DEFAULT_SETTINGS, defaultStats, EMPTY_LINES, EpubBookmark, Tab, themes, ReadingSpeedSample, isTabLocked, type CaptureSourceBinding } from "./utils/constants";
import { lookupStats } from "./utils/lookupStats";
import { useSharedReading } from "./utils/useSharedReading";
import { createTabUid, findMatchingSavedTab } from "./utils/sharedReading";
import SharedReadingDialog, { SharedStreamEndedModal } from "./components/SharedReadingDialog";
import SharedReadingBar from "./components/SharedReadingBar";
import { registerCaptureSourceRequest } from "./utils/captureRequest";
import { getTranslator } from "./utils/i18n";
import { ConfirmDialogModal, ImportProgressModal, ExportModal, NoticeModal } from "./components/AppModals";
import SetupWizard from "./components/SetupWizard";
import StartupSplash from "./components/StartupSplash";
import HomeScreen from "./components/HomeScreen";
import OnboardingLayer from "./features/onboarding/OnboardingLayer";
import { ONBOARDING_SAMPLE_LINES } from "./features/onboarding/guides";
import PlayerWorkspace from "./features/player/PlayerWorkspace";
import { appVersionLabel } from "./utils/appVersion";
import { contentFingerprint, createLatestTaskQueue } from './utils/runtimeMemory';
import { selectActiveLookupResult } from './utils/lookupResults';
import { loadCustomFont } from './utils/customFonts';
import AiPanel, { type AiPanelRequest } from './components/AiPanel';
import { aiConnectionReady, fetchAiStatus, readAiConnection } from './utils/aiAssistant';
import { useHari } from './features/hari/useHari';
import { useHariAutoPause } from './features/hari/useHariAutoPause';
import { readOverlayMode, startFlowOverlay } from './features/flow-overlay/overlayModel';
import { resolveFlowCaptureSource, usePublishFlowAnkiDeck, usePublishFlowCaptureSource, usePublishFlowOverlayTargetExe, usePublishFlowTabContext } from './utils/flowCaptureSource';
import HariModal from './features/hari/HariModal';
import type { TabHookSource } from './features/hari/hariTypes';
import TabBoardView from './features/board/TabBoardView';
import type { TabBoardNote, TabSubView } from './features/board/boardTypes';
import {
    applyTabOrder,
    extractHookPayload,
    buildDiscordActivity,
    normalizeIncomingHookText,
    trimRuntimeLine,
    normalizeJapaneseFontStack,
    normalizeLookupText,
    normalizeWebSocketUrl,
    readStoredTabOrder,
    TAB_ORDER_STORAGE_KEY,
    trimTabForRuntime,
} from "./utils/appRuntime";

type CaptureWindowInfo = {
    id?: number;
    title: string;
    app_name: string;
    process_name: string;
    path: string;
    pid?: number;
    width: number;
    height: number;
    is_focused?: boolean;
    is_recent?: boolean;
    icon?: string | null;
    sourceType?: 'local' | 'remote';
    remoteUrl?: string;
    remoteToken?: string;
};

type UpdateDialogState =
    | { kind: 'available'; update: Update; progress?: number; message?: string; busy?: boolean }
    | { kind: 'none'; message: string }
    | { kind: 'error'; message: string };

const stripRemovedSettings = <T extends Record<string, any>>(settings: T): T => {
    // Font bytes are kept in memory for the current session. Persist only the
    // path so large CJK fonts do not overflow localStorage's quota.
    delete settings.customFontData;
    for (const key of Object.keys(settings)) {
        if ((key.startsWith('jl') && key.includes('Overlay')) || key.startsWith('cambridgeApi') || ['helperUrl', 'searchEngine', 'topbarShowBrowser'].includes(key)) {
            delete settings[key];
        }
    }
    return settings;
};

const APP_LANGUAGE_STORAGE_KEY = 'setsuna-app-language';
const readStoredAppLanguage = (): AppSettings['appLanguage'] | undefined => {
    const value = localStorage.getItem(APP_LANGUAGE_STORAGE_KEY);
    return value === 'ru' || value === 'en' ? value : undefined;
};

const readStoredSettings = (): AppSettings => {
    try {
        const saved = localStorage.getItem('txthk-settings');
        const storedLanguage = readStoredAppLanguage();
        const languageOverride = storedLanguage ? { appLanguage: storedLanguage } : {};
        if (!saved) return stripRemovedSettings({ ...DEFAULT_SETTINGS, ...languageOverride });

        const value = JSON.parse(saved);
        const overrides = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
        return stripRemovedSettings({ ...DEFAULT_SETTINGS, ...overrides, ...languageOverride });
    } catch (error) {
        console.warn('Failed to read saved settings; defaults will be used', error);
        const storedLanguage = readStoredAppLanguage();
        return stripRemovedSettings({
            ...DEFAULT_SETTINGS,
            ...(storedLanguage ? { appLanguage: storedLanguage } : {}),
        });
    }
};

const WORKSPACE_UPDATED_AT_STORAGE_KEY = "txthk-workspace-updated-at";
/** One reversible change to a tab's lines (Ctrl+Z / Ctrl+Shift+Z). */
type LineOp = { tabId: number; kind: 'add' | 'delete' | 'edit'; index: number; before?: string; after?: string; furigana?: unknown };
// Ids of tabs the user deleted. The dev and release builds share the workspace
// file but keep separate local caches; merging the two must not bring deleted
// tabs back, and must not drop tabs that only one of them knows about.
const DELETED_TABS_STORAGE_KEY = "txthk-deleted-tabs";
const readDeletedTabIds = (): number[] => {
    try {
        const value = JSON.parse(localStorage.getItem(DELETED_TABS_STORAGE_KEY) || "[]");
        return Array.isArray(value) ? value.filter((id) => Number.isFinite(id)) : [];
    } catch {
        return [];
    }
};
const writeDeletedTabIds = (ids: Iterable<number>) => {
    try {
        localStorage.setItem(DELETED_TABS_STORAGE_KEY, JSON.stringify([...ids].slice(-500)));
    } catch {
        // Storage can be unavailable; the workspace file keeps the list too.
    }
};
const SKIPPED_UPDATE_VERSION_STORAGE_KEY = "setsuna-skipped-update-version";

const countExportedTextLines = (value: unknown): number => {
    if (Array.isArray(value)) {
        return value.reduce((total, tab) => (
            total + (Array.isArray(tab?.lines) ? tab.lines.length : 0)
        ), 0);
    }

    if (!value || typeof value !== 'object') return 0;
    const lineData = (value as Record<string, unknown>)["bannou-texthooker-lineData"];
    return Array.isArray(lineData) ? lineData.length : 0;
};

const normalizeStoredTabs = (value: unknown, defaultName: string): Tab[] => {
    if (!Array.isArray(value)) return [];
    return value
        .filter((tab): tab is Tab => Boolean(tab && typeof tab === 'object' && Number.isFinite(tab.id)))
        .map((tab) => trimTabForRuntime({
            ...tab,
            name: typeof tab.name === 'string' ? tab.name : defaultName,
            lines: Array.isArray(tab.lines) ? tab.lines : [],
            stats: {
                ...defaultStats,
                ...(tab.stats && typeof tab.stats === 'object' ? tab.stats : {}),
            },
        }));
};

const createStableTextSyncToken = () => {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
};

const FLOW_CLICK_LOOKUP_MIGRATION_KEY = "setsuna-flow-click-lookup-v1";

export default function App() {
    const [isFirstRunWizardOpen, setIsFirstRunWizardOpen] = useState(() => {
        return localStorage.getItem("setsuna-setup-wizard-completed") !== "true";
    });

    const closeFirstRunWizard = useCallback(() => {
        localStorage.setItem("setsuna-setup-wizard-completed", "true");
        setIsFirstRunWizardOpen(false);
    }, []);

    const [settings, setSettings] = useState<AppSettings>(() => {
        const parsed = readStoredSettings();

        if (typeof parsed.hookProcesses === 'string') {
            parsed.hookProcesses = (parsed.hookProcesses as string)
                .split(',')
                .map((s) => s.trim())
                .filter(Boolean)
                .map((name) => ({ name, active: true }));
        }

        if ((parsed as any).wsUrl && (!parsed.websockets || parsed.websockets.length === 0)) {
            parsed.websockets = [{
                id: 'legacy_ws',
                name: 'TextHooker',
                url: (parsed as any).wsUrl,
                active: (parsed as any).useWebsocket ?? true,
            }];
        }

        if (!parsed.discordClientId?.trim()) {
            parsed.discordClientId = DEFAULT_SETTINGS.discordClientId;
        }

        if (!parsed.textSyncServerToken?.trim()) {
            parsed.textSyncServerToken = createStableTextSyncToken();
        }
        if (!parsed.textSyncDeviceId?.trim()) {
            parsed.textSyncDeviceId = createStableTextSyncToken();
        }
        if (localStorage.getItem(FLOW_CLICK_LOOKUP_MIGRATION_KEY) !== "true") {
            if (!parsed.jlModeLookupTrigger || parsed.jlModeLookupTrigger === "hover") {
                parsed.jlModeLookupTrigger = "click";
            }
            localStorage.setItem(FLOW_CLICK_LOOKUP_MIGRATION_KEY, "true");
        }
        if (!parsed.accountDeviceName?.trim()) {
            parsed.accountDeviceName = "";
        }

        return parsed;
    });

    useEffect(() => {
        if (!isMobilePlatform()) {
            void ensurePcOcrServerFromPrefs();
        }
        if (settings.accountDeviceName?.trim()) return;
        invoke<string>("get_windows_device_name")
            .then((name) => {
                const clean = String(name || "").trim();
                if (clean && clean !== settings.accountDeviceName) {
                    setSettings((prev) => ({ ...prev, accountDeviceName: clean }));
                }
            })
            .catch(() => {});
    }, []);

    useEffect(() => {
        const apiBaseUrl = settings.accountApiBaseUrl?.trim();
        const token = settings.accountAccessToken?.trim();
        if (!apiBaseUrl || !token) return;

        const heartbeat = () => {
            void invoke("account_register_device", {
                apiBaseUrl,
                token,
                deviceId: settings.textSyncDeviceId?.trim() || settings.textSyncServerToken?.trim() || "setsuna",
                deviceName: settings.accountDeviceName?.trim() || "Setsuna",
            }).catch(() => {});
        };

        heartbeat();
        const interval = window.setInterval(heartbeat, 45_000);
        return () => window.clearInterval(interval);
    }, [
        settings.accountApiBaseUrl,
        settings.accountAccessToken,
        settings.accountDeviceName,
        settings.textSyncDeviceId,
        settings.textSyncServerToken,
    ]);

    const t = getTranslator(settings.appLanguage || 'ru');
    const isMobileLayout = isMobilePlatform();
    // Desktop touch mode (convertible laptops): finger input gets tap lookup.
    const touchActive = useTouchMode();
    useEffect(() => { setTouchModeSetting(settings.touchMode); }, [settings.touchMode]);

    useEffect(() => {
        const root = document.documentElement;
        const themeName = settings.theme in themes ? settings.theme : DEFAULT_SETTINGS.theme;
        const activeTheme = themes[themeName];

        Object.entries(activeTheme).forEach(([name, value]) => {
            root.style.setProperty(name, value);
        });

        const baseFontSize = settings.fontSize || DEFAULT_SETTINGS.fontSize;
        const textFamily = normalizeJapaneseFontStack(settings.fontFamily || DEFAULT_SETTINGS.fontFamily);
        // Apply the known visual-size factor right away; setting the raw size
        // first made the text jump twice on every size change.
        const knownScale = settings.normalizeFontSize === false
            ? 1
            : (cachedGlyphScale(textFamily, DEFAULT_SETTINGS.fontFamily) ?? 1);
        root.style.setProperty('--txt-font-size', `${(baseFontSize * knownScale).toFixed(2)}px`);
        root.style.setProperty('--txt-font-family', textFamily);
        // Fonts draw kana/kanji at different sizes in the same em box; scale the
        // text so the chosen font looks as large as the reference font.
        let fontCancelled = false;
        void (async () => {
            await loadCustomFont(settings);
            if (settings.normalizeFontSize === false) return;
            const scale = await glyphScaleFor(textFamily, DEFAULT_SETTINGS.fontFamily);
            if (!fontCancelled && scale !== 1) root.style.setProperty('--txt-font-size', `${(baseFontSize * scale).toFixed(2)}px`);
        })();

        root.style.setProperty('--accent', activeTheme['--accent-blue']);
        root.style.setProperty('--accent-bg', themeName === 'light' ? 'rgba(0, 102, 204, 0.12)' : 'rgba(79, 166, 255, 0.14)');
        root.style.setProperty('--bg-secondary', activeTheme['--bg-panel']);
        root.style.setProperty('--border-color', activeTheme['--border-main']);
        root.style.setProperty('--button-bg', activeTheme['--bg-side']);

        // Native form controls (<select> popups, checkboxes, scrollbars) are
        // painted by the engine, not by our CSS, so they need to be told which
        // variant to use or they stay light on the dark themes.
        root.style.colorScheme = themeName === 'light' ? 'light' : 'dark';

        root.dataset.theme = themeName;
        document.body.dataset.theme = themeName;
        return () => { fontCancelled = true; };
    }, [settings.theme, settings.fontSize, settings.fontFamily, settings.customFontData, settings.customFontFamily, settings.customFontPath, settings.normalizeFontSize]);

    const [tabs, setTabs] = useState<Tab[]>(() => {
        const savedTabs = localStorage.getItem('txthk-tabs');
        if (savedTabs) {
            try {
                const sanitizedTabs = savedTabs.includes('"html"')
                    ? savedTabs
                        .replace(/,"html":"(?:\\.|[^"\\])*"/g, "")
                        .replace(/"html":"(?:\\.|[^"\\])*",?/g, "")
                    : savedTabs;
                if (sanitizedTabs !== savedTabs) {
                    localStorage.setItem('txthk-tabs', sanitizedTabs);
                }
                const parsed = JSON.parse(sanitizedTabs);
                const restored = normalizeStoredTabs(parsed, t('tabs.defaultName'));
                if (restored.length > 0) {
                    return applyTabOrder(restored, readStoredTabOrder());
                }
            } catch {}
        }
        // A clean install starts with two lines to try the lookup on (Umineko, EP4).
        return [{ id: 1, name: t('tabs.defaultName'), lines: [...ONBOARDING_SAMPLE_LINES], stats: defaultStats }];
    });

    const [activeTabId, setActiveTabId] = useState(() => {
        const savedActive = localStorage.getItem('txthk-active-tab');
        const parsed = savedActive ? Number.parseInt(savedActive, 10) : Number.NaN;
        const fallback = tabs.find((tab) => !tab.archived)?.id ?? tabs[0]?.id ?? 1;
        return Number.isFinite(parsed) && tabs.some((tab) => tab.id === parsed && !tab.archived) ? parsed : fallback;
    });
    const [activeWorkspace, setActiveWorkspace] = useState<"hub" | "texthooker" | "epub" | "player">("hub");
    const resolvedWorkspace = activeWorkspace === "texthooker" || activeWorkspace === "epub" || activeWorkspace === "player"
        ? activeWorkspace
        : "hub";

    const activeTabIdRef = useRef(activeTabId);
    const nextTabId = useRef(Math.max(...tabs.map((t) => t.id), 0) + 1);
    // New tab ids come from the clock. The dev and release builds share the tab
    // files; with "largest id + 1" both gave id 64 to different tabs and one
    // overwrote the other's lines.
    const allocateTabId = useCallback(() => {
        const id = Math.max(Date.now(), nextTabId.current);
        nextTabId.current = id + 1;
        return id;
    }, []);

    const mainContentRef = useRef<HTMLElement>(null);
    const discordLastPayloadRef = useRef("");
    const discordFailureCountRef = useRef(0);
    const discordDisabledUntilRef = useRef(0);
    const [isInTray, setIsInTray] = useState(false);

    const [isSearchOpen, setIsSearchOpen] = useState(false);
    const [searchQuery, setSearchQuery] = useState("");
    const [searchResults, setSearchResults] = useState<{ lineIdx: number; matchIdx: number }[]>([]);
    const [currentSearchIdx, setCurrentSearchIdx] = useState(-1);
    const [searchTrigger, setSearchTrigger] = useState(0);
    const searchContextRef = useRef<{ tabId: number | null; query: string }>({ tabId: null, query: '' });
    const selectedSearchResultRef = useRef<{ lineIdx: number; matchIdx: number } | null>(null);
    const searchInputRef = useRef<HTMLInputElement>(null);

    const [floatingBtn, setFloatingBtn] = useState<{ x: number; y: number; text: string } | null>(null);
    const [isExportModalOpen, setIsExportModalOpen] = useState(false);
    const [exportTabsSelection, setExportTabsSelection] = useState<number[]>([]);
    const [exportFileName, setExportFileName] = useState("txthk_export");
    const [isCaptureSourcePickerOpen, setIsCaptureSourcePickerOpen] = useState(false);
    const [captureSources, setCaptureSources] = useState<CaptureWindowInfo[]>([]);
    const [captureSourceSearch, setCaptureSourceSearch] = useState("");
    const [isCaptureSourceLoading, setIsCaptureSourceLoading] = useState(false);
    const [hariModalTabId, setHariModalTabId] = useState<number | null>(null);
    const [subViewByTab, setSubViewByTab] = useState<Record<number, TabSubView>>({});
    const [boardUnreadByTab, setBoardUnreadByTab] = useState<Record<number, boolean>>({});
    const subViewByTabRef = useRef(subViewByTab);
    subViewByTabRef.current = subViewByTab;

    const [confirmDialog, setConfirmDialog] = useState<{ title: string; message: string; onConfirm: () => void } | null>(null);
    const [notice, setNotice] = useState<{ title?: string; message: string } | null>(null);
    const [catalogPrompt, setCatalogPrompt] = useState<{ tabIds: number[]; sourceHint?: string; totalFound?: number } | null>(null);

    useEffect(() => {
        const nativeAlert = window.alert;
        window.alert = (message?: any) => {
            setNotice({ title: "Setsuna", message: String(message ?? "") });
        };
        return () => {
            window.alert = nativeAlert;
        };
    }, []);

    useEffect(() => {
        const handleSelection = () => {
            const selection = window.getSelection();

            if (selection && selection.toString().trim().length > 0) {
                const text = normalizeLookupText(selection.toString());

                if (/[\u3040-\u309F\u30A0-\u30FF\u4E00-\u9FAF]/.test(text) || text.length < 30) {
                    const range = selection.getRangeAt(0);
                    const rect = range.getBoundingClientRect();
                    setFloatingBtn({ x: rect.right, y: rect.bottom + window.scrollY, text });
                }
            } else {
                setFloatingBtn(null);
            }
        };

        document.addEventListener('selectionchange', handleSelection);
        return () => document.removeEventListener('selectionchange', handleSelection);
    }, []);

    const runtimeTabs = useMemo(() => tabs.map(trimTabForRuntime), [tabs]);
    const tabsPersistKey = useMemo(() => contentFingerprint(runtimeTabs), [runtimeTabs]);

    const tabOrderPersistKey = useMemo(() => JSON.stringify(tabs.map((tab) => tab.id)), [tabs]);
    const workspacePersistenceRef = useRef({
        tabs: runtimeTabs,
        rawTabs: tabs,
        order: tabOrderPersistKey,
        activeTabId,
    });
    const workspaceHydratedRef = useRef(false);
    const [workspaceHydrated, setWorkspaceHydrated] = useState(false);
    const deletedTabIdsRef = useRef<Set<number>>(new Set(readDeletedTabIds()));
    const knownTabIdsRef = useRef<Set<number> | null>(null);
    const workspaceFileWriteQueueRef = useRef(createLatestTaskQueue<string>(
        (content) => invoke<void>('save_workspace_state', { content }),
        (error) => console.warn('Failed to save file-backed workspace', error),
    ));
    workspacePersistenceRef.current = {
        tabs: runtimeTabs,
        rawTabs: tabs,
        order: tabOrderPersistKey,
        activeTabId,
    };

    const queueWorkspaceFileSave = useCallback((content: string) => {
        void workspaceFileWriteQueueRef.current.push(content);
    }, []);

    const persistWorkspaceNow = useCallback(() => {
        if (!workspaceHydratedRef.current) return;
        const snapshot = workspacePersistenceRef.current;
        // Full line histories go to one file per tab (only changed tabs are
        // rewritten); the workspace file and the cache stay small.
        void saveChangedTabHistories(snapshot.rawTabs);
        const serializedTabs = JSON.stringify(snapshot.tabs.map(slimTabForWorkspace));
        const updatedAt = Date.now();
        try {
            localStorage.setItem('txthk-tabs', JSON.stringify(snapshot.tabs.map(tailTabForCache)));
            localStorage.setItem(TAB_ORDER_STORAGE_KEY, snapshot.order);
            localStorage.setItem('txthk-active-tab', snapshot.activeTabId.toString());
            localStorage.setItem(WORKSPACE_UPDATED_AT_STORAGE_KEY, updatedAt.toString());
        } catch (error) {
            console.warn('Failed to persist workspace', error);
        }
        const deleted = JSON.stringify([...deletedTabIdsRef.current].slice(-500));
        queueWorkspaceFileSave(`{"version":2,"updatedAt":${updatedAt},"activeTabId":${snapshot.activeTabId},"deleted":${deleted},"tabs":${serializedTabs}}`);
    }, [queueWorkspaceFileSave]);

    // Remember tabs that disappear after the workspace loaded (closed, deleted,
    // replaced by a restore), and forget the mark if a tab with that id returns.
    useEffect(() => {
        if (!workspaceHydratedRef.current || !knownTabIdsRef.current) return;
        const current = new Set(tabs.map((tab) => tab.id));
        const deleted = deletedTabIdsRef.current;
        let changed = false;
        knownTabIdsRef.current.forEach((id) => {
            if (!current.has(id)) { deleted.add(id); changed = true; }
        });
        current.forEach((id) => {
            if (deleted.delete(id)) changed = true;
        });
        knownTabIdsRef.current = current;
        if (changed) writeDeletedTabIds(deleted);
    }, [tabs]);

    useEffect(() => {
        let disposed = false;
        let restoredFromFile = false;
        invoke<string | null>('load_workspace_state')
            .then(async (content) => {
                if (disposed) return;
                let fileTabs: Tab[] | null = null;
                let fileActiveId: number | null = null;
                let localNewer = false;
                const deleted = deletedTabIdsRef.current;
                if (content) {
                    const parsed = JSON.parse(content) as {
                        version?: number;
                        updatedAt?: number;
                        activeTabId?: number;
                        deleted?: unknown;
                        tabs?: unknown;
                    };
                    const localUpdatedAt = Number.parseInt(localStorage.getItem(WORKSPACE_UPDATED_AT_STORAGE_KEY) || '0', 10) || 0;
                    const fileUpdatedAt = Number(parsed.updatedAt) || 0;
                    localNewer = localUpdatedAt > fileUpdatedAt;
                    if (Array.isArray(parsed.deleted)) {
                        parsed.deleted.forEach((id) => { if (Number.isFinite(id)) deleted.add(Number(id)); });
                        writeDeletedTabIds(deleted);
                    }
                    if (parsed.version === 1 || parsed.version === 2) {
                        const restored = normalizeStoredTabs(parsed.tabs, t('tabs.defaultName'));
                        if (restored.length > 0) {
                            // Version 2 keeps lines in per-tab history files.
                            fileTabs = parsed.version === 2 ? restored.map((tab) => ({ ...tab, historyTail: true })) : restored;
                            fileActiveId = Number(parsed.activeTabId);
                        }
                    }
                }

                // Merge the shared file with this build's own cache instead of
                // picking one of them: the newer copy wins for tabs both know,
                // tabs only one of them has are kept, deleted tabs stay deleted.
                // (Picking one copy whole let an older release cache erase a
                // tab created in the dev build.)
                const hasLocalCache = localStorage.getItem('txthk-tabs') !== null;
                const localTabs = hasLocalCache ? tabsRef.current : [];
                const fromFile = fileTabs ?? [];
                const primary = localNewer || !fileTabs ? localTabs : fromFile;
                const secondary = primary === localTabs ? fromFile : localTabs;
                const primaryIds = new Set(primary.map((tab) => tab.id));
                let baseTabs = [...primary, ...secondary.filter((tab) => !primaryIds.has(tab.id))]
                    .filter((tab) => !deleted.has(tab.id));
                if (baseTabs.length === 0) baseTabs = tabsRef.current;

                // A history file without a tab means the tab entry was lost:
                // bring it back instead of leaving the lines orphaned.
                const listedIds = new Set(baseTabs.map((tab) => tab.id));
                const orphanIds = (await listTabHistoryIds()).filter((id) => !listedIds.has(id) && !deleted.has(id));
                const recovered: Tab[] = orphanIds.map((id) => ({
                    id,
                    name: `${t('tabs.recovered')} ${id}`,
                    lines: [],
                    stats: { ...defaultStats },
                    historyTail: true,
                } as Tab));

                // Attach the full line history of every tab (falls back to what
                // is already in memory for tabs that have no history file yet).
                const merged = (await Promise.all([...baseTabs, ...recovered].map(async (tab) => {
                    const history = await loadTabHistory(tab.id);
                    const next = mergeTabHistory(tab, history);
                    if (history && next.lines.length === history.lines.length) markTabHistorySaved(next);
                    return next;
                }))).filter((tab) => !recovered.some((item) => item.id === tab.id) || tab.lines.length > 0);
                if (disposed) return;

                restoredFromFile = true;
                knownTabIdsRef.current = new Set(merged.map((tab) => tab.id));
                setTabs(merged);
                if (fileTabs) {
                    const nextActiveId = fileActiveId != null && Number.isFinite(fileActiveId)
                        && merged.some((tab) => tab.id === fileActiveId && !tab.archived)
                        ? fileActiveId
                        : merged.find((tab) => !tab.archived)?.id ?? merged[0].id;
                    setActiveTabId(nextActiveId);
                    activeTabIdRef.current = nextActiveId;
                }
                // New ids never reuse a deleted tab's id.
                nextTabId.current = Math.max(...merged.map((tab) => tab.id), ...deleted, nextTabId.current - 1, 0) + 1;
                void pruneTabHistories(merged, [...deleted]);
                // Persist once so legacy workspaces are split into history files.
                window.setTimeout(persistWorkspaceNow, 0);
            })
            .catch((error) => {
                console.warn('Failed to load file-backed workspace', error);
            })
            .finally(() => {
                if (disposed) return;
                workspaceHydratedRef.current = true;
                setWorkspaceHydrated(true);
                if (!knownTabIdsRef.current) knownTabIdsRef.current = new Set(tabsRef.current.map((tab) => tab.id));
                if (!restoredFromFile) {
                    window.setTimeout(persistWorkspaceNow, 0);
                }
            });
        return () => {
            disposed = true;
        };
    }, [persistWorkspaceNow]);

    useEffect(() => {
        try {
            localStorage.setItem(TAB_ORDER_STORAGE_KEY, tabOrderPersistKey);
        } catch (error) {
            console.warn("Failed to persist tab order", error);
        }
    }, [tabOrderPersistKey]);

    useEffect(() => {
        const timer = window.setTimeout(() => {
            persistWorkspaceNow();
        }, 3000);
        return () => window.clearTimeout(timer);
    }, [tabsPersistKey, persistWorkspaceNow]);

    useEffect(() => {
        // Tab creation/removal and active-tab changes must reach storage together.
        persistWorkspaceNow();
    }, [activeTabId]);

    useEffect(() => {
        const flush = () => persistWorkspaceNow();
        const flushWhenHidden = () => {
            if (document.visibilityState === 'hidden') flush();
        };
        window.addEventListener('beforeunload', flush);
        window.addEventListener('pagehide', flush);
        document.addEventListener('visibilitychange', flushWhenHidden);
        return () => {
            window.removeEventListener('beforeunload', flush);
            window.removeEventListener('pagehide', flush);
            document.removeEventListener('visibilitychange', flushWhenHidden);
            flush();
        };
    }, [persistWorkspaceNow]);

    // An archived tab may be open (read-only); only a missing tab needs a fallback.
    useEffect(() => {
        if (tabs.some((tab) => tab.id === activeTabId)) return;
        const fallback = tabs.find((tab) => !tab.archived)?.id ?? tabs[0]?.id;
        if (fallback === undefined) return;
        setActiveTabId(fallback);
        activeTabIdRef.current = fallback;
    }, [tabs, activeTabId]);

    const [isPaused, setIsPaused] = useState(true);
    useEffect(() => {
        const dismissed = () => {
            setSettings((previous) => ({ ...previous, mobileOverlayEnabled: false }));
            setIsPaused(true);
        };
        window.addEventListener('setsuna-flow-dismissed', dismissed);
        return () => window.removeEventListener('setsuna-flow-dismissed', dismissed);
    }, []);
    const isPausedRef = useRef(isPaused);
    const [timerDisplayOffset, setTimerDisplayOffset] = useState(0);
    const lastReadingActivityRef = useRef(Date.now());
    const recentIncomingTextRef = useRef<Map<string, number>>(new Map());

    useEffect(() => {
        isPausedRef.current = isPaused;
        if (!isPaused) lastReadingActivityRef.current = Date.now();
        invoke('set_flow_timer_state', { paused: isPaused }).catch(() => {});
    }, [isPaused]);

    useEffect(() => {
        let disposed = false;
        const syncFlowTimer = () => {
            invoke<boolean>('get_flow_timer_state')
                .then((paused) => {
                    if (!disposed && paused !== isPausedRef.current) setIsPaused(paused);
                })
                .catch(() => {});
        };
        syncFlowTimer();
        // Desktop: Flow's timer button is announced as an event, polling it 4x/s
        // kept a laptop awake. Android's native overlay can only be polled.
        if (!isMobilePlatform()) {
            let unlisten: UnlistenFn | undefined;
            listen<boolean>('flow_timer_state', (event) => {
                if (!disposed && event.payload !== isPausedRef.current) setIsPaused(event.payload);
            }).then((fn) => { if (disposed) fn(); else unlisten = fn; });
            return () => {
                disposed = true;
                unlisten?.();
            };
        }
        const interval = window.setInterval(syncFlowTimer, 250);
        return () => {
            disposed = true;
            window.clearInterval(interval);
        };
    }, []);

    // The last regular (not archived) tab that was open. New hooked text goes
    // there while an archived tab is being read.
    const undoStackRef = useRef<LineOp[]>([]);
    const redoStackRef = useRef<LineOp[]>([]);
    const recordLineOp = useCallback((op: LineOp) => {
        undoStackRef.current.push(op);
        if (undoStackRef.current.length > 300) undoStackRef.current.shift();
        redoStackRef.current = [];
    }, []);
    const liveTabIdRef = useRef<number | null>(null);
    const textTargetTabId = useCallback(() => {
        const list = tabsRef.current;
        const active = list.find((tab) => tab.id === activeTabIdRef.current);
        if (active && !isTabLocked(active)) return active.id;
        const live = list.find((tab) => tab.id === liveTabIdRef.current && !isTabLocked(tab));
        return (live ?? list.find((tab) => !isTabLocked(tab)))?.id ?? activeTabIdRef.current;
    }, []);
    useEffect(() => {
        const active = tabs.find((tab) => tab.id === activeTabId);
        if (active && !isTabLocked(active)) liveTabIdRef.current = active.id;
    }, [tabs, activeTabId]);

    // The text tab the user was last on: opening a book or a video makes the
    // book's tab active, and coming back must return here, not to the first tab.
    const lastTextTabIdRef = useRef<number | null>((() => {
        try {
            const saved = Number(localStorage.getItem("setsuna-last-text-tab"));
            return Number.isFinite(saved) && saved > 0 ? saved : null;
        } catch {
            return null;
        }
    })());
    useEffect(() => {
        const active = tabs.find((tab) => tab.id === activeTabId);
        if (!active || active.archived || (active.mode && active.mode !== "text")) return;
        if (lastTextTabIdRef.current === active.id) return;
        lastTextTabIdRef.current = active.id;
        try {
            localStorage.setItem("setsuna-last-text-tab", String(active.id));
        } catch {
            /* storage unavailable */
        }
    }, [tabs, activeTabId]);
    const preferredTextTab = useCallback((list: Tab[]) => {
        const isOpenText = (tab: Tab) => !tab.archived && (!tab.mode || tab.mode === "text");
        return list.find((tab) => tab.id === lastTextTabIdRef.current && isOpenText(tab)) ?? list.find(isOpenText);
    }, []);

    const switchTab = useCallback((id: number) => {
        setActiveTabId(id);
        activeTabIdRef.current = id;
        setIsPaused(true);
        setSearchQuery("");
        setIsSearchOpen(false);
    }, []);

    const openSettingsPanel = useCallback((section?: string | null) => {
        setSettingsInitialSection(section || null);
        setIsSettingsOpen(true);
    }, []);
    // The lookup's "no dictionaries" card links straight to Settings → Dictionaries.
    useEffect(() => {
        const onOpen = (event: Event) => openSettingsPanel(String((event as CustomEvent<string>).detail || '') || null);
        window.addEventListener('setsuna:open-settings', onOpen);
        return () => window.removeEventListener('setsuna:open-settings', onOpen);
    }, [openSettingsPanel]);

    const [editingTabId, setEditingTabId] = useState<number | null>(null);
    const [isFlashing, setIsFlashing] = useState(false);
    const [isSettingsOpen, setIsSettingsOpen] = useState(false);
    const [settingsInitialSection, setSettingsInitialSection] = useState<string | null>(null);
    const [lookupStack, setLookupStack] = useState<LookupData[]>([]);
    const [mangaAnkiScreenshot, setMangaAnkiScreenshot] = useState<string | null>(null);
    const closeLookupStack = useCallback(() => setLookupStack([]), []);
    const sentenceLookupRequestRef = useRef(0);
    const [mobileLookupNotice, setMobileLookupNotice] = useState('');
    const [mobileSettingsRequest, setMobileSettingsRequest] = useState({ id: 0, section: 'reading' });
    const mobileSettingsReturnRef = useRef<{ workspace: 'hub' | 'epub' | 'player' | null; tabId: number | null }>({ workspace: null, tabId: null });
    const [jsonImportProgress, setJsonImportProgress] = useState<{ current: number; total: number } | null>(null);
    const [dictImportProgress, setDictImportProgress] = useState<{
        dict_name: string;
        total_dicts: number;
        current_file: number;
        total_files: number;
        words_added: number;
        status?: string;
    } | null>(null);

    useEffect(() => {
        if (!mobileLookupNotice) return;
        const timer = window.setTimeout(() => setMobileLookupNotice(''), 4200);
        return () => window.clearTimeout(timer);
    }, [mobileLookupNotice]);
    const fileInputRef = useRef<HTMLInputElement>(null);
    const [isAppLoaded, setIsAppLoaded] = useState(false);
    const [splashMinimumElapsed, setSplashMinimumElapsed] = useState(false);
    const [splashPhase, setSplashPhase] = useState<'visible' | 'leaving' | 'hidden'>('visible');
    const [updateDialog, setUpdateDialog] = useState<UpdateDialogState | null>(null);
    const [isCheckingUpdate, setIsCheckingUpdate] = useState(false);
    const isCheckingUpdateRef = useRef(false);

    useMobileBackHandler(isMobileLayout && Boolean(confirmDialog), MOBILE_BACK_PRIORITY.POPUP + 5, () => {
        setConfirmDialog(null);
    });
    useMobileBackHandler(isMobileLayout && Boolean(notice), MOBILE_BACK_PRIORITY.POPUP + 4, () => {
        setNotice(null);
    });
    useMobileBackHandler(
        isMobileLayout && Boolean(updateDialog && !(updateDialog.kind === 'available' && updateDialog.busy)),
        MOBILE_BACK_PRIORITY.POPUP + 3,
        () => {
            setUpdateDialog(null);
        },
    );
    useMobileBackHandler(isMobileLayout && lookupStack.length > 0, MOBILE_BACK_PRIORITY.POPUP, () => {
        closeLookupStack();
    });
    useMobileBackHandler(isMobileLayout && isSearchOpen, MOBILE_BACK_PRIORITY.SUBVIEW + 3, () => {
        setIsSearchOpen(false);
        setSearchQuery("");
    });
    useMobileBackHandler(isMobileLayout && isSettingsOpen, MOBILE_BACK_PRIORITY.MODAL, () => {
        setIsSettingsOpen(false);
    });

    useEffect(() => {
        const timer = window.setTimeout(() => setSplashMinimumElapsed(true), 1850);
        return () => window.clearTimeout(timer);
    }, []);

    useEffect(() => {
        if (!isAppLoaded || !splashMinimumElapsed || splashPhase !== 'visible') return;
        setSplashPhase('leaving');
    }, [isAppLoaded, splashMinimumElapsed, splashPhase]);

    useEffect(() => {
        if (splashPhase !== 'leaving') return;
        const timer = window.setTimeout(() => setSplashPhase('hidden'), 720);
        return () => window.clearTimeout(timer);
    }, [splashPhase]);

    const activeTab = tabs.find((t) => t.id === activeTabId);
    const tabsRef = useRef(tabs);
    tabsRef.current = tabs;

    // Words and sentences are derived from the tab's lines with the native
    // Japanese-aware counter, so edits, deletions and old tabs with heuristic
    // counts all converge to the same numbers.
    const activeTabLines = activeTab?.lines;
    useEffect(() => {
        if (!activeTabLines || activeTabId == null) return;
        let cancelled = false;
        const apply = () => {
            const result = sumLineStats(activeTabLines);
            if (result.missing.length > 0) return result.missing;
            setTabs((prev) => prev.map((tab) => {
                if (tab.id !== activeTabId || tab.lines !== activeTabLines) return tab;
                if (tab.mode && tab.mode !== "text") return tab;
                // Tabs from builds that trimmed history keep their full character
                // count but only part of the text; extrapolate words/sentences
                // from the surviving lines instead of collapsing them.
                const ratio = result.chars > 0 && tab.stats.chars > result.chars * 1.05 ? tab.stats.chars / result.chars : 1;
                const words = Math.round(result.words * ratio);
                const sentences = Math.round(result.sentences * ratio);
                return tab.stats.words !== words || tab.stats.sentences !== sentences
                    ? { ...tab, stats: { ...tab.stats, words, sentences } }
                    : tab;
            }));
            return [];
        };
        const missing = apply();
        if (missing.length === 0) return;
        const timer = window.setTimeout(() => {
            countLineStats(missing)
                .then(() => { if (!cancelled) apply(); })
                .catch(() => {});
        }, 120);
        return () => {
            cancelled = true;
            window.clearTimeout(timer);
        };
    }, [activeTabId, activeTabLines]);

    const activeTabForDisplay =activeTab && timerDisplayOffset > 0
        ? { ...activeTab, stats: { ...activeTab.stats, time: activeTab.stats.time + timerDisplayOffset } }
        : activeTab;
    const textHookerTabs = useMemo(
        () => tabs.filter((tab) => !tab.mode || tab.mode === "text"),
        [tabs]
    );
    const filteredCaptureSources = captureSources.filter((source) => {
        const query = captureSourceSearch.trim().toLowerCase();
        if (!query) return true;
        return [
            source.title,
            source.app_name,
            source.process_name,
            source.path,
            source.pid?.toString() || "",
        ].some((value) => value.toLowerCase().includes(query));
    });

    useEffect(() => {
        let unlisten: UnlistenFn | undefined;
        listen<boolean>("setsuna://tray-state", (event) => {
            setIsInTray(event.payload);
            discordLastPayloadRef.current = "";
        }).then((stop) => { unlisten = stop; }).catch(() => {});
        return () => unlisten?.();
    }, []);

    // Latest values for the presence loop, read when an update is sent.
    const discordStateRef = useRef({ settings, activeTab, isPaused, isInTray });
    discordStateRef.current = { settings, activeTab, isPaused, isInTray };
    const discordTimerStartRef = useRef<{ tabId: number; startMs: number } | null>(null);
    // Discord shows a timer on every "Playing" card; without a start time it
    // counts from the last update and restarted on every new line. A stable
    // start is always sent: reading time, time since pause, or app uptime.
    const discordAppStartRef = useRef(Date.now());
    const discordPausedAtRef = useRef<number | null>(null);
    const discordLastSentAtRef = useRef(0);

    useEffect(() => {
        if (!isAppLoaded) return;

        const sendPresence = async () => {
            if (Date.now() < discordDisabledUntilRef.current) return;
            const { settings: current, activeTab: tab, isPaused: paused, isInTray: inTray } = discordStateRef.current;

            if (inTray || !current.discordEnabled || !current.discordClientId?.trim() || !tab) {
                discordTimerStartRef.current = null;
                if (discordLastPayloadRef.current) {
                    discordLastPayloadRef.current = "";
                    await invoke("clear_discord_presence").catch(() => {});
                }
                return;
            }

            const text = buildDiscordActivity(tab, current, paused);

            // The timer shows the tab's reading time (as in the stats panel) and
            // only runs while the reading timer runs. The start is fixed for a
            // running stretch so the payload does not change every second.
            let startTimestampMs: number;
            if (paused) {
                discordTimerStartRef.current = null;
                if (discordPausedAtRef.current === null) discordPausedAtRef.current = Date.now();
            } else {
                discordPausedAtRef.current = null;
            }
            if (current.discordShowTimer === false) {
                startTimestampMs = discordAppStartRef.current;
            } else if (paused) {
                startTimestampMs = discordPausedAtRef.current!;
            } else {
                const known = discordTimerStartRef.current;
                if (!known || known.tabId !== tab.id) {
                    discordTimerStartRef.current = { tabId: tab.id, startMs: Date.now() - (tab.stats?.time || 0) * 1000 };
                }
                startTimestampMs = discordTimerStartRef.current!.startMs;
            }

            const payload = {
                enabled: true,
                clientId: current.discordClientId.trim(),
                details: text.details,
                state: text.state,
                activityType: text.activityType,
                startTimestampMs,
                largeImage: current.discordLargeImage || "setsuna",
                largeText: "Setsuna",
                smallImage: current.discordSmallImage?.trim() || "",
                smallText: text.details,
                statusDisplay: current.discordTitleInMemberList !== false ? "details" : "name",
                buttonLabel: current.discordShowButtons ? current.discordButtonLabel : "",
                buttonUrl: current.discordShowButtons ? current.discordButtonUrl : "",
                secondButtonLabel: current.discordShowButtons ? current.discordSecondButtonLabel : "",
                secondButtonUrl: current.discordShowButtons ? current.discordSecondButtonUrl : "",
            };
            const payloadKey = JSON.stringify(payload);
            if (payloadKey === discordLastPayloadRef.current) return;
            discordLastPayloadRef.current = payloadKey;
            discordLastSentAtRef.current = Date.now();
            await invoke("update_discord_presence", { payload }).then(() => {
                discordFailureCountRef.current = 0;
            }).catch((error) => {
                console.warn("Discord Rich Presence update failed", error);
                discordFailureCountRef.current += 1;
                discordLastPayloadRef.current = "";
                if (discordFailureCountRef.current >= 3) {
                    discordDisabledUntilRef.current = Date.now() + 60_000;
                    invoke("clear_discord_presence").catch(() => {});
                }
            });
        };

        // Discord accepts about one update per 15 s. Counters are refreshed on
        // that cadence; switching tabs, pausing or changing settings is sent
        // right away (but never twice within a few seconds).
        const sinceLast = Date.now() - discordLastSentAtRef.current;
        const initialTimer = window.setTimeout(sendPresence, Math.max(250, 4000 - sinceLast));
        const interval = window.setInterval(sendPresence, 15000);
        return () => {
            window.clearTimeout(initialTimer);
            window.clearInterval(interval);
        };
    }, [
        isAppLoaded,
        isInTray,
        activeTab?.id,
        activeTab?.name,
        activeTab?.mode,
        isPaused,
        settings.discordEnabled,
        settings.discordClientId,
        settings.discordShowTab,
        settings.discordShowStats,
        settings.discordShowSpeed,
        settings.discordShowTimer,
        settings.discordTitleInMemberList,
        settings.discordShowButtons,
        settings.discordTextActivityType,
        settings.discordCustomTextStatus,
        settings.speedMetric,
        settings.speedTimeframe,
        settings.appLanguage,
    ]);

    const checkForUpdates = useCallback(async (manual = false) => {
        if (isCheckingUpdateRef.current) return;
        isCheckingUpdateRef.current = true;
        setIsCheckingUpdate(true);
        try {
            const update = await checkForChannelUpdate(normalizeUpdateChannel(settings.updateChannel));
            if (!update) {
                if (manual) {
                    setUpdateDialog({
                        kind: 'none',
                        message: settings.appLanguage === 'en'
                            ? 'You are already on the latest version.'
                            : 'У тебя уже последняя версия.',
                    });
                }
                return;
            }

            const skippedVersion = localStorage.getItem(SKIPPED_UPDATE_VERSION_STORAGE_KEY);
            if (!manual && skippedVersion === update.version) return;
            setUpdateDialog({ kind: 'available', update });
        } catch (error) {
            if (manual) {
                setUpdateDialog({
                    kind: 'error',
                    message: String(error),
                });
            } else {
                console.warn('Update check failed', error);
            }
        } finally {
            isCheckingUpdateRef.current = false;
            setIsCheckingUpdate(false);
        }
    }, [settings.appLanguage, settings.updateChannel]);

    const installUpdate = useCallback(async () => {
        if (!updateDialog || updateDialog.kind !== 'available') return;
        const currentUpdate = updateDialog.update;
        let downloaded = 0;
        let totalBytes = 0;

        setUpdateDialog({
            kind: 'available',
            update: currentUpdate,
            progress: 0,
            message: settings.appLanguage === 'en' ? 'Downloading update...' : 'Скачиваю обновление...',
            busy: true,
        });

        try {
            await currentUpdate.downloadAndInstall((event) => {
                if (event.event === 'Started') {
                    downloaded = 0;
                    totalBytes = event.data.contentLength || 0;
                    setUpdateDialog({
                        kind: 'available',
                        update: currentUpdate,
                        progress: 0,
                        message: settings.appLanguage === 'en' ? 'Downloading update...' : 'Скачиваю обновление...',
                        busy: true,
                    });
                } else if (event.event === 'Progress') {
                    downloaded += event.data.chunkLength;
                    const percent = totalBytes > 0 ? Math.min(100, Math.round((downloaded / totalBytes) * 100)) : undefined;
                    setUpdateDialog({
                        kind: 'available',
                        update: currentUpdate,
                        progress: percent,
                        busy: true,
                        message: percent !== undefined
                            ? `${settings.appLanguage === 'en' ? 'Downloading' : 'Скачивание'} ${percent}%`
                            : settings.appLanguage === 'en' ? 'Downloading update...' : 'Скачиваю обновление...',
                    });
                } else if (event.event === 'Finished') {
                    setUpdateDialog({
                        kind: 'available',
                        update: currentUpdate,
                        progress: 100,
                        message: settings.appLanguage === 'en' ? 'Installing update...' : 'Устанавливаю обновление...',
                        busy: true,
                    });
                }
            });
            await relaunch();
        } catch (error) {
            setUpdateDialog({
                kind: 'error',
                message: String(error),
            });
        }
    }, [settings.appLanguage, updateDialog]);

    const skipCurrentUpdate = useCallback(() => {
        if (!updateDialog || updateDialog.kind !== 'available' || updateDialog.busy) return;
        localStorage.setItem(SKIPPED_UPDATE_VERSION_STORAGE_KEY, updateDialog.update.version);
        setUpdateDialog(null);
    }, [updateDialog]);

    useEffect(() => {
        if (!isAppLoaded || settings.updateAutoCheck === false) return;
        const timer = window.setTimeout(() => {
            checkForUpdates(false);
        }, 2500);
        return () => window.clearTimeout(timer);
    }, [checkForUpdates, isAppLoaded, settings.updateAutoCheck]);

    const refreshCaptureSources = useCallback(async () => {
        setIsCaptureSourceLoading(true);
        try {
            const [localWindows, localProcesses] = await Promise.all([
                invoke<CaptureWindowInfo[]>("get_capture_windows").catch(() => []),
                invoke<any[]>("get_running_processes").catch(() => []),
            ]);
            let remoteSources: CaptureWindowInfo[] = [];

            if (settings.remoteCaptureAgentUrl?.trim() && settings.remoteCaptureAgentToken?.trim()) {
                try {
                    const remote = await invoke<CaptureWindowInfo[]>("list_remote_capture_sources", {
                        url: settings.remoteCaptureAgentUrl.trim(),
                        token: settings.remoteCaptureAgentToken.trim(),
                    });
                    remoteSources = remote.map((source) => ({
                        ...source,
                        sourceType: 'remote',
                        remoteUrl: settings.remoteCaptureAgentUrl?.trim(),
                        remoteToken: settings.remoteCaptureAgentToken?.trim(),
                    }));
                } catch (error) {
                    console.error("Failed to load remote capture windows", error);
                }
            }

            const localByKey = new Map<string, CaptureWindowInfo>();
            (Array.isArray(localWindows) ? localWindows : []).forEach((source) => {
                const key = source.path || `${source.process_name || source.app_name || source.title}-${source.pid || source.id || ""}`;
                localByKey.set(key, { ...source, sourceType: 'local' });
            });
            (Array.isArray(localProcesses) ? localProcesses : []).forEach((proc) => {
                const key = proc.path || `${proc.name}-${proc.pid || ""}`;
                if (!localByKey.has(key)) {
                    localByKey.set(key, {
                        title: proc.path || proc.name,
                        app_name: proc.name,
                        process_name: proc.name,
                        path: proc.path || "",
                        pid: proc.pid,
                        width: 0,
                        height: 0,
                        icon: proc.icon || null,
                        sourceType: 'local',
                    });
                }
            });

            setCaptureSources([
                ...remoteSources,
                ...Array.from(localByKey.values()),
            ]);
        } catch (error) {
            console.error("Failed to load capture windows", error);
            setCaptureSources([]);
        } finally {
            setIsCaptureSourceLoading(false);
        }
    }, [settings.remoteCaptureAgentUrl, settings.remoteCaptureAgentToken]);

    const openCaptureSourcePicker = useCallback(() => {
        setCaptureSourceSearch("");
        setIsCaptureSourcePickerOpen(true);
        refreshCaptureSources();
    }, [refreshCaptureSources]);

    // Adding a card with a screenshot and no process chosen opens the picker;
    // the choice is bound to the tab and handed back so the card is added at once.
    const captureRequestRef = useRef<((source: CaptureSourceBinding | null) => void) | null>(null);
    const [captureRequestPending, setCaptureRequestPending] = useState(false);
    useEffect(() => registerCaptureSourceRequest(() => new Promise<CaptureSourceBinding | null>((resolve) => {
        captureRequestRef.current?.(null);
        captureRequestRef.current = resolve;
        setCaptureRequestPending(true);
        openCaptureSourcePicker();
    })), [openCaptureSourcePicker]);
    useEffect(() => {
        if (isCaptureSourcePickerOpen || !captureRequestRef.current) return;
        captureRequestRef.current(null);
        captureRequestRef.current = null;
        setCaptureRequestPending(false);
    }, [isCaptureSourcePickerOpen]);

    // Flow window visibility, kept in sync by the backend (it can also be
    // closed from the Flow window itself).
    const [flowOpen, setFlowOpen] = useState(false);
    const [flowOverlaySyncNonce, setFlowOverlaySyncNonce] = useState(0);
    useEffect(() => {
        if (isMobileLayout) return;
        const stops: UnlistenFn[] = [];
        let disposed = false;
        const on = <T,>(event: string, run: (payload: T) => void) =>
            listen<T>(event, (e) => run(e.payload)).then((stop) => { if (disposed) stop(); else stops.push(stop); }).catch(() => {});
        invoke<boolean>("is_jl_mode_window_open").then((open) => { if (!disposed) setFlowOpen(open); }).catch(() => {});
        on<boolean>("setsuna://flow-visibility", (open) => setFlowOpen(Boolean(open)));
        on<boolean>("flow_overlay_active", (active) => { if (active) setFlowOverlaySyncNonce((n) => n + 1); });
        on<boolean>("flow_overlay_hud", (open) => { if (open) setFlowOverlaySyncNonce((n) => n + 1); });
        return () => {
            disposed = true;
            stops.forEach((stop) => stop());
        };
    }, [isMobileLayout]);

    // The Flow window and overlay show the same stats as the panel: send them while open.
    const flowStatsTime = activeTabForDisplay?.stats.time ?? 0;
    useEffect(() => {
        if (!flowOpen || !activeTabForDisplay) return;
        const stats = activeTabForDisplay.stats;
        const payload = {
            tabName: activeTabForDisplay.name || '',
            chars: stats.chars,
            words: stats.words,
            sentences: stats.sentences,
            time: stats.time,
            running: !isPaused,
            speedMetric: settings.speedMetric || 'chars',
            speedTimeframe: settings.speedTimeframe || 'hour',
        };
        emitTo('jl_mode', 'flow_stats', payload).catch(() => {});
        emitTo('flow_overlay', 'flow_stats', payload).catch(() => {});
    }, [flowOpen, flowOverlaySyncNonce, activeTabForDisplay?.id, activeTabForDisplay?.name, activeTabForDisplay?.stats.chars, flowStatsTime, isPaused, settings.speedMetric, settings.speedTimeframe]);

    // AI explanations: the reader passes line indices of the active tab.
    const aiTabRef = useRef<{ id: number | null; name: string; lines: string[] }>({ id: null, name: '', lines: [] });
    aiTabRef.current = { id: activeTab?.id ?? null, name: activeTab?.name || '', lines: activeTab?.lines || [] };
    const [aiPanelOpen, setAiPanelOpen] = useState(false);
    const [aiPanelMounted, setAiPanelMounted] = useState(false);
    const [aiRequest, setAiRequest] = useState<AiPanelRequest | null>(null);
    const openAiPanel = useCallback(() => { setAiPanelMounted(true); setAiPanelOpen(true); }, []);
    const explainLinesWithAi = useCallback((indices: number[]) => {
        const tab = aiTabRef.current;
        const lines = indices.map((index) => removeGarbageTags(tab.lines[index] || '').trim()).filter(Boolean);
        if (!lines.length) return;
        setAiRequest({ id: Date.now(), request: { tabId: tab.id, tabName: tab.name, lines } });
        openAiPanel();
    }, [openAiPanel]);
    // "Open AI chat" in Settings.
    useEffect(() => {
        const onOpen = () => { openAiPanel(); setIsSettingsOpen(false); };
        window.addEventListener('setsuna:open-ai-panel', onOpen);
        return () => window.removeEventListener('setsuna:open-ai-panel', onOpen);
    }, [openAiPanel]);
    // The AI features appear as soon as a provider is connected in Settings (desktop only).
    const [aiReady, setAiReady] = useState(false);
    const { provider: aiProvider, baseUrl: aiBaseUrl, model: aiModel } = readAiConnection(settings);
    useEffect(() => {
        if (isMobileLayout) return;
        let cancelled = false;
        const check = () => {
            fetchAiStatus()
                .then((status) => { if (!cancelled) setAiReady(aiConnectionReady(status, { provider: aiProvider, baseUrl: aiBaseUrl, model: aiModel })); })
                .catch(() => { if (!cancelled) setAiReady(false); });
        };
        check();
        window.addEventListener('setsuna:ai-status-changed', check);
        return () => {
            cancelled = true;
            window.removeEventListener('setsuna:ai-status-changed', check);
        };
    }, [isMobileLayout, aiProvider, aiBaseUrl, aiModel]);
    useEffect(() => { if (!aiReady) setAiPanelOpen(false); }, [aiReady]);

    const openJlModeWindow = useCallback(() => {
        const getLastJlLine = () => {
            const active = tabs.find((tab) => tab.id === activeTabIdRef.current);
            const latestLine = active?.lines?.length ? active.lines[active.lines.length - 1] : '';
            const currentLine = removeGarbageTags(latestLine || '').trim();
            if (currentLine) return currentLine;
            return (localStorage.getItem('setsuna-jl-mode-last-line') || '').trim();
        };

        const resendLastLine = () => {
            const lastLine = getLastJlLine();
            if (lastLine.trim()) {
                localStorage.setItem('setsuna-jl-mode-last-line', lastLine);
                invoke("set_jl_mode_line", { text: lastLine }).catch(() => {});
                emit('jl_mode_line', lastLine).catch(() => {});
                emitTo('jl_mode', 'jl_mode_line', lastLine).catch(() => {});
            }
        };

        const lastLine = getLastJlLine();
        if (lastLine.trim()) {
            localStorage.setItem('setsuna-jl-mode-last-line', lastLine);
        }
        // Invisible Flow: straight onto the game's text, without its own window.
        const open = () => invoke("open_jl_mode_window", { initialText: lastLine });
        if (readOverlayMode().on) resendLastLine();
        (readOverlayMode().on ? startFlowOverlay().catch(open) : open())
            .then(() => {
                resendLastLine();
                window.setTimeout(resendLastLine, 200);
                window.setTimeout(resendLastLine, 800);
                window.setTimeout(resendLastLine, 1600);
            })
            .catch((err) => {
                setNotice({ title: "Setsuna Flow", message: String(err) });
            });
    }, [tabs]);

    const bindCaptureSourceToActiveTab = useCallback((source: CaptureWindowInfo) => {
        const binding: CaptureSourceBinding = {
            name: source.process_name || source.app_name || source.title,
            active: true,
            icon: source.icon || undefined,
            path: source.path || undefined,
            pid: source.pid,
            sourceType: source.sourceType || 'local',
            remoteUrl: source.remoteUrl,
            remoteToken: source.remoteToken,
        };
        setTabs((prev) =>
            prev.map((tab) =>
                tab.id === activeTabIdRef.current ? { ...tab, captureSource: binding } : tab
            )
        );
        captureRequestRef.current?.(binding);
        captureRequestRef.current = null;
        setCaptureRequestPending(false);
        setIsCaptureSourcePickerOpen(false);
    }, []);

    const clearCaptureSourceForActiveTab = useCallback(() => {
        setTabs((prev) =>
            prev.map((tab) =>
                tab.id === activeTabIdRef.current ? { ...tab, captureSource: null } : tab
            )
        );
        setIsCaptureSourcePickerOpen(false);
    }, []);

    useEffect(() => {
        const handleKeyDown = (e: KeyboardEvent) => {
            const key = e.key.toLowerCase();
            const code = e.code;
            const isCtrl = e.ctrlKey || e.metaKey;

            if (isCtrl && (code === 'KeyF' || key === 'f' || key === 'а')) {
                if (resolvedWorkspace === 'epub') return;
                e.preventDefault();
                e.stopPropagation();
                setIsSearchOpen(true);
                setTimeout(() => searchInputRef.current?.focus(), 100);
            } else if (e.code === 'Escape' && isSearchOpen) {
                setIsSearchOpen(false);
                setSearchQuery("");
                setSearchResults([]);
                setCurrentSearchIdx(-1);
            } else if (isCtrl && (code === 'KeyZ' || key === 'z' || key === 'я')) {
                if (isSettingsOpen) return;

                e.preventDefault();

                setTabs((prev) =>
                    prev.map((tab) => {
                        if (tab.id === activeTabIdRef.current && tab.lines.length > 0) {
                            const newLines = [...tab.lines];
                            const removedLine = newLines.pop() || "";
                            const remStats = calculateStats(removedLine, settings.appLanguage);

                            return {
                                ...tab,
                                lines: newLines,
                                stats: {
                                    ...tab.stats,
                                    chars: Math.max(0, tab.stats.chars - remStats.chars),
                                    words: Math.max(0, tab.stats.words - remStats.words),
                                    sentences: Math.max(0, tab.stats.sentences - remStats.sentences),
                                    time: tab.stats.time,
                                },
                            };
                        }
                        return tab;
                    })
                );
            }
        };

        window.addEventListener('keydown', handleKeyDown, { capture: true });
        return () => window.removeEventListener('keydown', handleKeyDown, { capture: true });
    }, [isSearchOpen, isSettingsOpen, resolvedWorkspace, settings.appLanguage]);

    useEffect(() => {
        if (!searchQuery.trim() || !activeTab) {
            setSearchResults([]);
            setCurrentSearchIdx(-1);
            searchContextRef.current = { tabId: activeTab?.id ?? null, query: '' };
            selectedSearchResultRef.current = null;
            return;
        }

        const results: { lineIdx: number; matchIdx: number }[] = [];
        const lowerQuery = searchQuery.trim().toLocaleLowerCase();
        const previousContext = searchContextRef.current;
        const contextChanged = previousContext.tabId !== activeTab.id || previousContext.query !== lowerQuery;
        const previousSelection = contextChanged ? null : selectedSearchResultRef.current;

        activeTab.lines.forEach((line, lineIdx) => {
            let startIndex = 0;
            const lowerLine = line.toLocaleLowerCase();
            let matchIdx = lowerLine.indexOf(lowerQuery, startIndex);

            while (matchIdx !== -1) {
                results.push({ lineIdx, matchIdx });
                startIndex = matchIdx + lowerQuery.length;
                matchIdx = lowerLine.indexOf(lowerQuery, startIndex);
            }
        });

        searchContextRef.current = { tabId: activeTab.id, query: lowerQuery };
        setSearchResults(results);

        if (results.length > 0) {
            const preservedIndex = previousSelection
                ? results.findIndex((result) => (
                    result.lineIdx === previousSelection.lineIdx && result.matchIdx === previousSelection.matchIdx
                ))
                : -1;
            const nextIndex = preservedIndex >= 0 ? preservedIndex : 0;
            selectedSearchResultRef.current = results[nextIndex];
            setCurrentSearchIdx(nextIndex);
            if (contextChanged || preservedIndex < 0) {
                setSearchTrigger((prev) => prev + 1);
            }
        } else {
            setCurrentSearchIdx(-1);
            selectedSearchResultRef.current = null;
        }
    }, [searchQuery, activeTab?.id, activeTab?.lines]);

    const handleSearchNext = () => {
        if (searchResults.length > 0) {
            setCurrentSearchIdx((prev) => {
                const next = (prev + 1) % searchResults.length;
                selectedSearchResultRef.current = searchResults[next];
                return next;
            });
            setSearchTrigger((prev) => prev + 1);
        }
    };

    const handleSearchPrev = () => {
        if (searchResults.length > 0) {
            setCurrentSearchIdx((prev) => {
                const next = (prev - 1 + searchResults.length) % searchResults.length;
                selectedSearchResultRef.current = searchResults[next];
                return next;
            });
            setSearchTrigger((prev) => prev + 1);
        }
    };
    const diagnosticsTabsRef = useRef(tabs);
    const diagnosticsSettingsRef = useRef(settings);
    const diagnosticsLookupStackRef = useRef(lookupStack);
    const diagnosticsActiveTabIdRef = useRef(activeTabId);

    useEffect(() => {
        try {
            localStorage.setItem('txthk-settings', JSON.stringify(stripRemovedSettings({ ...settings })));
            localStorage.setItem(APP_LANGUAGE_STORAGE_KEY, settings.appLanguage || 'ru');
        } catch (error) {
            console.warn('Failed to persist settings', error);
        }
    }, [settings]);

    useEffect(() => {
        diagnosticsTabsRef.current = tabs;
    }, [tabs]);

    useEffect(() => {
        diagnosticsSettingsRef.current = settings;
    }, [settings]);

    useEffect(() => {
        diagnosticsLookupStackRef.current = lookupStack;
    }, [lookupStack]);

    useEffect(() => {
        diagnosticsActiveTabIdRef.current = activeTabId;
    }, [activeTabId]);

    useEffect(() => {
        const storageSize = (key: string) => {
            try {
                return localStorage.getItem(key)?.length || 0;
            } catch {
                return -1;
            }
        };

        const collect = () => {
            const currentTabs = diagnosticsTabsRef.current || [];
            const currentSettings = diagnosticsSettingsRef.current;
            const currentLookupStack = diagnosticsLookupStackRef.current || [];
            const currentActiveTab =
                currentTabs.find((tab) => tab.id === diagnosticsActiveTabIdRef.current) || null;
            const perfMemory = (performance as any).memory;

            const payload = {
                appLoaded: isAppLoaded,
                tabs: currentTabs.length,
                activeTabId: diagnosticsActiveTabIdRef.current,
                activeTabName: currentActiveTab?.name || "",
                activeTabMode: currentActiveTab?.mode || "text",
                activeTabLines: currentActiveTab?.mode === 'epub'
                    ? currentActiveTab?.epub?.lines?.length || 0
                    : currentActiveTab?.lines?.length || 0,
                totalLines: currentTabs.reduce((sum, tab) => sum + (tab.mode === 'epub' ? (tab.epub?.lines?.length || 0) : (tab.lines?.length || 0)), 0),
                totalChars: currentTabs.reduce(
                    (sum, tab) => {
                        const lines = tab.mode === 'epub' ? (tab.epub?.lines || []) : (tab.lines || []);
                        return sum + lines.reduce((lineSum, line) => lineSum + line.length, 0);
                    },
                    0
                ),
                lookupStack: currentLookupStack.length,
                lookup: lookupStats(),
                textOrientation: currentSettings.textOrientation,
                furiganaMode: currentSettings.furiganaMode,
                useClipboard: currentSettings.useClipboard,
                websocketCount: currentSettings.websockets?.length || 0,
                activeWebsocketCount: currentSettings.websockets?.filter((ws: WsConfig) => ws.active).length || 0,
                localStorage: {
                    tabs: storageSize("txthk-tabs"),
                    settings: storageSize("txthk-settings"),
                    furigana: storageSize("furigana"),
                },
                jsHeap: perfMemory
                    ? {
                          used: perfMemory.usedJSHeapSize,
                          total: perfMemory.totalJSHeapSize,
                          limit: perfMemory.jsHeapSizeLimit,
                      }
                    : null,
            };

            invoke("log_frontend_diagnostics", { payload }).catch(() => {});
        };

        const timer = window.setInterval(collect, 10000);
        window.setTimeout(collect, 1500);
        return () => window.clearInterval(timer);
    }, [isAppLoaded]);

    // Finish an import that was interrupted (app closed while building indexes) as a
    // visible step instead of inside the first lookup, which then looked dead.
    const dictionaryRepairStartedRef = useRef(false);
    useEffect(() => {
        if (!isAppLoaded || dictionaryRepairStartedRef.current) return;
        dictionaryRepairStartedRef.current = true;
        invoke<boolean>("repair_dictionary_database")
            .then((repaired) => { if (repaired) void syncDictionaries().catch(() => {}); })
            .catch(() => {});
    }, [isAppLoaded]);

    useEffect(() => {
        syncDictionaries();
    }, []);

    const syncDictionaries = useCallback(async () => {
        try {
            const dbDicts: string[] = await invoke("get_installed_dicts");
            if (!dbDicts || !Array.isArray(dbDicts)) return;

            setSettings((prev) => {
                const currentList = [...(prev.dictionaries || [])];
                let updated = false;

                const getRandomHexColor = () =>
                    '#' + Math.floor(Math.random() * 16777215).toString(16).padStart(6, '0');

                dbDicts.forEach((d: string) => {
                    if (!currentList.find((x) => x.name === d)) {
                        currentList.push({ name: d, active: true, color: getRandomHexColor() });
                        updated = true;
                    }
                });

                const finalDicts = currentList.filter((x) => dbDicts.includes(x.name));
                return updated || finalDicts.length !== currentList.length
                    ? { ...prev, dictionaries: finalDicts }
                    : prev;
            });
        } catch {}
    }, []);

    const dictImportPromiseRef = useRef<Promise<boolean> | null>(null);
    const runDictImport = useCallback(async (filePath: string | string[]) => {
        const paths = Array.isArray(filePath) ? filePath : [filePath];
        if (paths.length === 0) return false;
        if (dictImportPromiseRef.current) {
            return dictImportPromiseRef.current;
        }
        const task = (async () => {
            setDictImportProgress({
                dict_name: t('app.importWaiting'),
                total_dicts: paths.length,
                current_file: 0,
                total_files: 1,
                words_added: 0,
                status: t('app.importPreparing'),
            });
            try {
                await invoke("import_dictionaries", { paths });
                // The native importer emits 100% before returning. Do not keep
                // the modal mounted while rebuilding the settings list: on a
                // large dictionary that follow-up query can take long enough
                // to look like a frozen import (and older WebViews were
                // sometimes restarted by the user at this point).
                setDictImportProgress(null);
                void syncDictionaries().catch(() => {});
                return true;
            } catch (e) {
                alert(t('app.importError', { error: String(e) }));
                return false;
            } finally {
                setDictImportProgress(null);
            }
        })();
        dictImportPromiseRef.current = task;
        try {
            return await task;
        } finally {
            if (dictImportPromiseRef.current === task) dictImportPromiseRef.current = null;
        }
    }, [syncDictionaries]);

    useEffect(() => {
        const showMobileDictionaryCopyProgress = (event: Event) => {
            const total = Math.max(1, Number((event as CustomEvent<unknown>).detail) || 1);
            setDictImportProgress({
                dict_name: t('app.importWaiting'),
                total_dicts: total,
                current_file: 0,
                total_files: total,
                words_added: 0,
                status: t('app.importPreparing'),
            });
        };
        const importMobileDictionaries = (event: Event) => {
            const raw = String((event as CustomEvent<unknown>).detail ?? '');
            try {
                const paths = JSON.parse(raw);
                if (Array.isArray(paths) && paths.length > 0 && paths.every((path) => typeof path === 'string')) {
                    void runDictImport(paths).finally(() => cleanupMobileDictionaries(paths));
                }
            } catch {
                // Ignore malformed data from a third-party Android intent.
            }
        };
        const failMobileDictionaryCopy = (event: Event) => {
            setDictImportProgress(null);
            alert(String((event as CustomEvent<unknown>).detail || t('app.importError', { error: 'unknown error' })));
        };
        const updateCopyProgress = (event: Event) => {
            try { setDictImportProgress(JSON.parse(String((event as CustomEvent).detail))); } catch {}
        };
        window.addEventListener('setsuna-mobile-dictionaries-copy-progress', updateCopyProgress);
        window.addEventListener('setsuna-mobile-dictionaries-copying', showMobileDictionaryCopyProgress);
        window.addEventListener('setsuna-mobile-dictionaries', importMobileDictionaries);
        window.addEventListener('setsuna-mobile-dictionaries-copy-failed', failMobileDictionaryCopy);
        return () => {
            window.removeEventListener('setsuna-mobile-dictionaries-copy-progress', updateCopyProgress);
            window.removeEventListener('setsuna-mobile-dictionaries-copying', showMobileDictionaryCopyProgress);
            window.removeEventListener('setsuna-mobile-dictionaries', importMobileDictionaries);
            window.removeEventListener('setsuna-mobile-dictionaries-copy-failed', failMobileDictionaryCopy);
        };
    }, [runDictImport, t]);

    const importEpubPath = useCallback(async (
        filePath: string,
        targetTabId?: number,
        options?: { activate?: boolean; defaultSeries?: string; skipIfTitleExists?: boolean },
    ): Promise<number | null> => {
        try {
            const meta = await openEpubBook(filePath);
            if (options?.skipIfTitleExists && !targetTabId) {
                const normNew = (meta.title || "").normalize("NFKC").trim().toLowerCase();
                const alreadyExists = normNew.length > 0 && tabsRef.current.some((tab) =>
                    tab.mode === "epub"
                    && !tab.archived
                    && (tab.epub?.title || tab.name || "").normalize("NFKC").trim().toLowerCase() === normNew,
                );
                if (alreadyExists) {
                    return null;
                }
            }
            const tabId = targetTabId ?? nextTabId.current++;
            const storedPath = await storeEpubFile(filePath, tabId);
            if (meta.cover) {
                setMemoryCover(storedPath, meta.cover);
            }

            const retained = restoreRetainedBookData(meta.title);

            setTabs((prev) => {
                const exists = prev.some((tab) => tab.id === tabId);
                const nextEpub = {
                    title: meta.title,
                    author: meta.author || undefined,
                    series: retained?.epub?.series || meta.series || options?.defaultSeries || undefined,
                    seriesPosition: retained?.epub?.seriesPosition ?? meta.seriesPosition ?? null,
                    tags: retained?.epub?.tags,
                    shelves: retained?.epub?.shelves,
                    manualStatus: retained?.epub?.manualStatus,
                    coverBlurred: retained?.epub?.coverBlurred,
                    bookmarks: retained?.epub?.bookmarks,
                    highlights: retained?.epub?.highlights,
                    notes: retained?.epub?.notes,
                    totalChars: meta.totalChars,
                    addedAt: Date.now(),
                    path: storedPath,
                    language: meta.language,
                    defaultVertical: meta.defaultVertical,
                    chapterIndex: retained?.epub?.chapterIndex ?? 0,
                    chapterOffset: retained?.epub?.chapterOffset ?? 0,
                    chapterCount: meta.chapters.length,
                    tocCount: meta.toc && meta.toc.length > 0 ? meta.toc.length : undefined,
                    lastOpenedAt: options?.activate ? Date.now() : 0,
                    lines: [],
                    progress: retained?.epub?.progress ?? 0,
                };
                if (exists) {
                    return prev.map((tab) => (
                        tab.id === tabId
                            ? {
                                  ...tab,
                                  name: meta.title || tab.name,
                                  mode: "epub",
                                  archived: false,
                                  epub: { ...tab.epub, ...nextEpub },
                              }
                            : tab
                    ));
                }
                return [
                    ...prev,
                    {
                        id: tabId,
                        name: meta.title,
                        lines: [],
                        stats: retained?.stats ? { ...defaultStats, ...retained.stats } : { ...defaultStats },
                        status: "reading",
                        speedSamples: [],
                        mode: "epub",
                        readerProgress: 0,
                        epub: nextEpub,
                    },
                ];
            });

            if (options?.activate) {
                switchTab(tabId);
            }
            setLookupStack([]);
            setActiveWorkspace("epub");
            return tabId;
        } catch (error) {
            setNotice({
                title: t("epub.title"),
                message: t("epub.loadError", { error: String(error) }),
            });
            return null;
        }
    }, [switchTab, t]);

    const importMangaPath = useCallback(async (
        filePath: string,
        targetTabId?: number,
        options?: { activate?: boolean; defaultSeries?: string; skipIfTitleExists?: boolean },
    ): Promise<number | null> => {
        try {
            const meta = await openMangaVolume(filePath);
            if (options?.skipIfTitleExists && !targetTabId) {
                const normNew = (meta.title || "").normalize("NFKC").trim().toLowerCase();
                const alreadyExists = normNew.length > 0 && tabsRef.current.some((tab) =>
                    tab.mode === "epub"
                    && !tab.archived
                    && (tab.epub?.title || tab.name || "").normalize("NFKC").trim().toLowerCase() === normNew,
                );
                if (alreadyExists) return null;
            }
            const tabId = targetTabId ?? nextTabId.current++;
            const storedPath = await storeMangaVolume(filePath, tabId);
            if (meta.cover) {
                setMemoryCover(storedPath, meta.cover);
            }
            const retained = restoreRetainedBookData(meta.title);
            const fileExt: "cbz" | "manga-dir" = meta.sourceKind === "folder" ? "manga-dir" : "cbz";

            setTabs((prev) => {
                const exists = prev.some((tab) => tab.id === tabId);
                const nextEpub = {
                    title: meta.title,
                    format: "manga" as const,
                    fileExt,
                    hasMokuro: meta.hasMokuro,
                    series: retained?.epub?.series || meta.series || options?.defaultSeries || undefined,
                    seriesPosition: retained?.epub?.seriesPosition ?? meta.seriesPosition ?? null,
                    tags: retained?.epub?.tags,
                    shelves: retained?.epub?.shelves,
                    manualStatus: retained?.epub?.manualStatus,
                    coverBlurred: retained?.epub?.coverBlurred,
                    totalChars: meta.totalChars,
                    addedAt: Date.now(),
                    path: storedPath,
                    language: "ja" as const,
                    defaultVertical: true,
                    chapterIndex: retained?.epub?.chapterIndex ?? 0,
                    chapterOffset: 0,
                    chapterCount: meta.pageCount,
                    lastOpenedAt: options?.activate ? Date.now() : 0,
                    lines: [],
                    progress: retained?.epub?.progress ?? 0,
                };
                if (exists) {
                    return prev.map((tab) => (
                        tab.id === tabId
                            ? { ...tab, name: meta.title || tab.name, mode: "epub", archived: false, epub: { ...tab.epub, ...nextEpub } }
                            : tab
                    ));
                }
                return [
                    ...prev,
                    {
                        id: tabId,
                        name: meta.title,
                        lines: [],
                        stats: retained?.stats ? { ...defaultStats, ...retained.stats } : { ...defaultStats },
                        status: "reading",
                        speedSamples: [],
                        mode: "epub",
                        readerProgress: 0,
                        epub: nextEpub,
                    },
                ];
            });

            if (options?.activate) {
                switchTab(tabId);
            }
            setLookupStack([]);
            setActiveWorkspace("epub");
            return tabId;
        } catch (error) {
            setNotice({
                title: t("epub.title"),
                message: t("epub.loadError", { error: String(error) }),
            });
            return null;
        }
    }, [switchTab, t]);

    const openEpubFolderPicker = useCallback(async () => {
        try {
            const selected = await open({
                multiple: false,
                directory: true,
            });
            const dirPath = typeof selected === "string" ? selected.trim() : "";
            if (!dirPath) return;
            const [epubEntries, mangaEntries] = await Promise.all([
                scanEpubFolder(dirPath).catch(() => []),
                scanMangaFolder(dirPath).catch(() => []),
            ]);
            const totalFound = epubEntries.length + mangaEntries.length;
            if (totalFound === 0) {
                setNotice({
                    title: t("epub.title"),
                    message: t("epub.folderNoBooks"),
                });
                return;
            }
            const importedIds: number[] = [];
            for (const entry of epubEntries) {
                const tabId = await importEpubPath(entry.path, undefined, {
                    defaultSeries: entry.subfolderSeries || undefined,
                    skipIfTitleExists: true,
                });
                if (tabId !== null) importedIds.push(tabId);
            }
            for (const entry of mangaEntries) {
                const tabId = await importMangaPath(entry.path, undefined, {
                    defaultSeries: entry.subfolderSeries || undefined,
                    skipIfTitleExists: true,
                    activate: false,
                });
                if (tabId !== null) importedIds.push(tabId);
            }
            if (importedIds.length > 0) {
                const dirName = dirPath.split(/[/\\]/).filter(Boolean).pop() || dirPath;
                setCatalogPrompt({
                    tabIds: importedIds,
                    sourceHint: dirName,
                    totalFound,
                });
            } else {
                setNotice({
                    title: t("epub.title"),
                    message: t("epub.folderImported", { imported: 0, total: totalFound }),
                });
            }
        } catch (error) {
            setNotice({
                title: t("epub.title"),
                message: t("epub.loadError", { error: String(error) }),
            });
        }
    }, [importEpubPath, importMangaPath, t]);

    const importMangaArchivePack = useCallback(async (archivePath: string): Promise<number[]> => {
        try {
            const fname = archivePath.split(/[/\\]/).pop() || archivePath;
            setNotice({
                title: t("epub.title"),
                message: settings.appLanguage === "en"
                    ? `Extracting archive "${fname}"…`
                    : `Распаковка архива «${fname}»…`,
            });
            const entries = await extractMangaArchive(archivePath);
            const importedIds: number[] = [];
            for (const entry of entries) {
                const tabId = await importMangaPath(entry.path, undefined, {
                    defaultSeries: entry.subfolderSeries || undefined,
                    skipIfTitleExists: true,
                    activate: false,
                });
                if (tabId !== null) importedIds.push(tabId);
            }
            if (importedIds.length > 0) {
                setActiveWorkspace("epub");
                setNotice(null);
            } else {
                setNotice({
                    title: t("epub.title"),
                    message: t("epub.folderImported", { imported: 0, total: entries.length }),
                });
            }
            return importedIds;
        } catch (error) {
            setNotice({
                title: t("epub.title"),
                message: t("epub.loadError", { error: String(error) }),
            });
            return [];
        }
    }, [importMangaPath, settings.appLanguage, t]);

    const openEpubFilePicker = useCallback(async () => {
        try {
            if (isMobilePlatform() && openMobileEpubPicker()) {
                return;
            }
            const selected = await open({
                multiple: true,
                directory: false,
                filters: [{
                    name: "Books & Manga (EPUB, FB2, PDF, DOCX, MOBI, AZW3, TXT, MD, HTML, CBZ, ZIP, RAR, 7Z, Mokuro)",
                    extensions: ["epub", "fb2", "zip", "pdf", "docx", "mobi", "azw3", "prc", "txt", "md", "markdown", "html", "htm", "xhtml", "htmlz", "cbz", "rar", "cbr", "7z", "cb7", "mokuro"],
                }],
            });
            const selectedPaths = Array.isArray(selected)
                ? selected.filter((p): p is string => typeof p === "string" && p.trim().length > 0)
                : [];
            const importedIds: number[] = [];
            let sawMangaOrArchive = false;
            let firstHint = "";
            for (const bookPath of selectedPaths) {
                const lower = bookPath.toLowerCase();
                const ext = lower.endsWith(".mokuro.gz") ? "mokuro" : lower.split(".").pop() || "";
                const origHint = bookPath.split(/[/\\]/).pop() || bookPath;
                if (ext === "rar" || ext === "cbr" || ext === "7z" || ext === "cb7") {
                    sawMangaOrArchive = true;
                    if (!firstHint) firstHint = origHint;
                    const ids = await importMangaArchivePack(bookPath);
                    importedIds.push(...ids);
                } else if (isMangaFileExtension(ext) && !isSupportedBookPath(bookPath)) {
                    sawMangaOrArchive = true;
                    if (!firstHint) firstHint = origHint;
                    const tabId = await importMangaPath(bookPath, undefined, { activate: false });
                    if (tabId !== null) importedIds.push(tabId);
                } else {
                    if (!firstHint) firstHint = origHint;
                    const tabId = await importEpubPath(bookPath);
                    if (tabId !== null) importedIds.push(tabId);
                }
            }
            if (importedIds.length > 0 && sawMangaOrArchive) {
                setCatalogPrompt({
                    tabIds: importedIds,
                    sourceHint: firstHint || undefined,
                });
            }
        } catch (error) {
            setNotice({
                title: t("epub.title"),
                message: t("epub.loadError", { error: String(error) }),
            });
        }
    }, [importEpubPath, importMangaArchivePack, importMangaPath, t]);

    useEffect(() => {
        if (!isMobilePlatform()) return;
        const onMobileEpubSelected = (event: Event) => {
            const path = String((event as CustomEvent<string>).detail || "").trim();
            if (!path) return;
            const lower = path.toLowerCase();
            const ext = lower.endsWith(".mokuro.gz") ? "mokuro" : lower.split(".").pop() || "";
            const isManga = isMangaFileExtension(ext) && !isSupportedBookPath(path);
            const loader = isManga
                ? importMangaPath(path, undefined, { activate: false }).then((tabId) => {
                    if (tabId !== null) {
                        setCatalogPrompt({
                            tabIds: [tabId],
                            sourceHint: path.split(/[/\\]/).pop() || undefined,
                        });
                    }
                })
                : importEpubPath(path);
            void loader.finally(() => {
                cleanupMobileEpub(path);
            });
        };
        const onMobileEpubFailed = (event: Event) => {
            const detail = String((event as CustomEvent<string>).detail || "");
            setNotice({
                title: t("epub.title"),
                message: t("epub.loadError", { error: detail }),
            });
        };
        window.addEventListener("setsuna-mobile-epub", onMobileEpubSelected);
        window.addEventListener("setsuna-mobile-epub-failed", onMobileEpubFailed);
        return () => {
            window.removeEventListener("setsuna-mobile-epub", onMobileEpubSelected);
            window.removeEventListener("setsuna-mobile-epub-failed", onMobileEpubFailed);
        };
    }, [importEpubPath, importMangaPath, t]);

    const handleMangaUpdateMeta = useCallback((tabId: number, meta: MangaMeta) => {
        setTabs((prev) => prev.map((tab) => {
            if (tab.id !== tabId || tab.mode !== "epub" || !tab.epub) return tab;
            const existingTitle = (tab.epub.title || "").trim();
            const metaTitle = (meta.title || "").trim();
            const shouldAdoptMetaTitle =
                (!existingTitle || existingTitle === "Manga" || needsMangaTitleCleanup(existingTitle))
                && metaTitle.length > 0
                && metaTitle !== "Manga"
                && !needsMangaTitleCleanup(metaTitle);
            const nextTitle = shouldAdoptMetaTitle ? metaTitle : (existingTitle || tab.name);
            const currentSeries = tab.epub.series && !needsMangaTitleCleanup(tab.epub.series) ? tab.epub.series : undefined;
            const metaSeries = cleanMangaSeries(meta.series);
            const nextSeries = currentSeries || (metaSeries && !needsMangaTitleCleanup(metaSeries) ? metaSeries : undefined);
            return {
                ...tab,
                name: nextTitle || tab.name,
                epub: {
                    ...tab.epub,
                    format: "manga",
                    title: nextTitle,
                    hasMokuro: meta.hasMokuro,
                    series: nextSeries,
                    seriesPosition: tab.epub.seriesPosition ?? meta.seriesPosition ?? null,
                    totalChars: meta.totalChars,
                    chapterCount: meta.pageCount,
                    lines: [],
                },
            };
        }));
    }, []);

    // Clean up legacy ugly archive/mokuro temp names in already-imported library cards once on mount.
    useEffect(() => {
        setTabs((prev) => {
            let changed = false;
            const next = prev.map((tab) => {
                if (tab.mode !== "epub" || !tab.epub || !isMangaTabData(tab.epub)) return tab;
                const oldTitle = tab.epub.title || tab.name || "";
                const oldSeries = tab.epub.series;
                if (!needsMangaTitleCleanup(oldTitle) && !needsMangaTitleCleanup(oldSeries)) return tab;
                const nextTitle = cleanMangaTitle(oldTitle, tab.epub.path);
                const nextSeries = oldSeries ? cleanMangaSeries(oldSeries) : undefined;
                if (nextTitle === oldTitle && nextSeries === oldSeries) return tab;
                changed = true;
                return {
                    ...tab,
                    name: nextTitle,
                    epub: {
                        ...tab.epub,
                        title: nextTitle,
                        series: nextSeries,
                    },
                };
            });
            return changed ? next : prev;
        });
    }, []);

    const handleEpubUpdateMeta = useCallback((tabId: number, meta: EpubBookMeta) => {
        setTabs((prev) => prev.map((tab) => {
            if (tab.id !== tabId || tab.mode !== "epub" || !tab.epub) return tab;
            const nextAuthor = meta.author || undefined;
            const nextSeries = tab.epub.series || meta.series || undefined;
            const nextSeriesPos = tab.epub.seriesPosition ?? meta.seriesPosition ?? null;
            const nextTotalChars = meta.totalChars ?? tab.epub.totalChars;
            const nextTocCount = meta.toc && meta.toc.length > 0 ? meta.toc.length : tab.epub.tocCount;
            if (
                tab.epub.title === meta.title
                && tab.epub.author === nextAuthor
                && tab.epub.series === nextSeries
                && (tab.epub.seriesPosition ?? null) === nextSeriesPos
                && tab.epub.totalChars === nextTotalChars
                && tab.epub.language === meta.language
                && tab.epub.defaultVertical === meta.defaultVertical
                && tab.epub.chapterCount === meta.chapters.length
                && tab.epub.tocCount === nextTocCount
            ) {
                return tab;
            }
            return {
                ...tab,
                name: meta.title || tab.name,
                epub: {
                    ...tab.epub,
                    title: meta.title,
                    author: nextAuthor,
                    series: nextSeries,
                    seriesPosition: nextSeriesPos,
                    totalChars: nextTotalChars,
                    language: meta.language,
                    defaultVertical: meta.defaultVertical,
                    chapterCount: meta.chapters.length,
                    tocCount: nextTocCount,
                    lines: [],
                },
            };
        }));
    }, []);

    const handleEpubProgress = useCallback((tabId: number, chapterIndex: number, chapterOffset: number, bookProgress: number) => {
        setTabs((prev) => prev.map((tab) => {
            if (tab.id !== tabId || tab.mode !== "epub" || !tab.epub) return tab;
            return {
                ...tab,
                readerProgress: bookProgress,
                epub: {
                    ...tab.epub,
                    chapterIndex,
                    chapterOffset,
                    progress: bookProgress,
                    lastOpenedAt: Date.now(),
                    syncUpdatedAt: Date.now(),
                    lines: [],
                },
            };
        }));
    }, []);

    const handleEpubOrientationChange = useCallback((tabId: number, orientation: EpubOrientationSetting) => {
        setTabs((prev) => prev.map((tab) => {
            if (tab.id !== tabId || tab.mode !== "epub" || !tab.epub) return tab;
            return {
                ...tab,
                epub: {
                    ...tab.epub,
                    orientation,
                    lines: [],
                },
            };
        }));
    }, []);

    const handleEpubBookmarksChange = useCallback((tabId: number, bookmarks: EpubBookmark[]) => {
        setTabs((prev) => prev.map((tab) => {
            if (tab.id !== tabId || tab.mode !== "epub" || !tab.epub) return tab;
            return {
                ...tab,
                epub: {
                    ...tab.epub,
                    bookmarks,
                    syncUpdatedAt: Date.now(),
                    lines: [],
                },
            };
        }));
    }, []);

    const handleEpubHighlightsChange = useCallback((tabId: number, highlights: EpubHighlight[]) => {
        setTabs((prev) => prev.map((tab) => {
            if (tab.id !== tabId || tab.mode !== "epub" || !tab.epub) return tab;
            return {
                ...tab,
                epub: { ...tab.epub, highlights, syncUpdatedAt: Date.now(), lines: [] },
            };
        }));
    }, []);

    const handleEpubNotesChange = useCallback((tabId: number, notes: EpubBookNote[]) => {
        setTabs((prev) => prev.map((tab) => {
            if (tab.id !== tabId || tab.mode !== "epub" || !tab.epub) return tab;
            return {
                ...tab,
                epub: { ...tab.epub, notes, syncUpdatedAt: Date.now(), lines: [] },
            };
        }));
    }, []);

    const handleEpubReadingPointChange = useCallback((tabId: number, readingPoint: EpubReadingPoint | null) => {
        setTabs((prev) => prev.map((tab) => {
            if (tab.id !== tabId || tab.mode !== "epub" || !tab.epub) return tab;
            return {
                ...tab,
                epub: { ...tab.epub, readingPoint, syncUpdatedAt: Date.now(), lines: [] },
            };
        }));
    }, []);

    const handleEpubPatchBooks = useCallback((tabIds: number[], patch: EpubBookMetaPatch) => {
        const idSet = new Set(tabIds);
        setTabs((prev) => prev.map((tab) => {
            if (!idSet.has(tab.id) || tab.mode !== "epub" || !tab.epub) return tab;
            const nextProgress = patch.manualStatus === "completed"
                ? 1
                : patch.manualStatus === "unread"
                    ? 0
                    : tab.epub.progress;
            return {
                ...tab,
                ...(typeof patch.title === "string" && patch.title.trim() ? { name: patch.title.trim() } : {}),
                readerProgress: nextProgress,
                epub: {
                    ...tab.epub,
                    ...patch,
                    progress: nextProgress,
                    syncUpdatedAt: Date.now(),
                    ...(patch.manualStatus === "unread" ? { chapterIndex: 0, chapterOffset: 0, lastOpenedAt: 0 } : {}),
                },
            };
        }));
    }, []);

    const handleImportEpubBackup = useCallback((backup: EpubPortableBackup) => {
        const result = mergePortableEpubBackup(tabsRef.current, backup);
        setTabs(result.nextTabs);
        for (const entry of result.unmatchedEntries) {
            saveRetainedBookRecord({
                title: entry.title,
                savedAt: entry.updatedAt || Date.now(),
                series: entry.series,
                seriesPosition: entry.seriesPosition,
                tags: entry.tags,
                shelves: entry.shelves,
                manualStatus: entry.manualStatus,
                coverBlurred: entry.coverBlurred,
                chapterIndex: entry.chapterIndex,
                chapterOffset: entry.chapterOffset,
                progress: entry.progress,
                bookmarks: entry.bookmarks,
                highlights: entry.highlights,
                notes: entry.notes,
                stats: entry.stats,
            });
        }
        if (result.mergedShelves.length > 0) {
            const existing = loadCustomShelves();
            saveCustomShelves([...existing, ...result.mergedShelves]);
        }
        if (backup.goals) {
            saveEpubGoals(backup.goals);
        }
        if (backup.dailyStats) {
            mergeDailyStatsSnapshot(backup.dailyStats);
        }
        return {
            updatedBooks: result.updatedBooks,
            retainedBooks: result.unmatchedEntries.length,
        };
    }, []);

    const handleResetEpubStats = useCallback(() => {
        const epubIds = tabsRef.current.filter((tab) => tab.mode === "epub").map((tab) => tab.id);
        setConfirmDialog({
            title: settings.appLanguage === "en" ? "Reset EPUB statistics" : "Сбросить статистику EPUB",
            message: settings.appLanguage === "en"
                ? "Reset character and time counters for all EPUB books? Reading positions and bookmarks will not be affected."
                : "Обнулить счётчики символов и времени для всех EPUB-книг? Позиции чтения, закладки и статистика TextHooker не пострадают.",
            onConfirm: () => {
                resetDailyStatsForTabs(epubIds);
                setTabs((prev) => prev.map((tab) => (
                    tab.mode === "epub"
                        ? { ...tab, stats: { ...defaultStats } }
                        : tab
                )));
            },
        });
    }, [settings.appLanguage]);

    const handleEpubRecordStats = useCallback((tabId: number, deltaChars: number, deltaSeconds: number) => {
        if (deltaChars > 0) recordDailyChars(tabId, deltaChars);
        if (deltaSeconds > 0) recordDailySeconds(tabId, deltaSeconds);
        if (deltaChars <= 0 && deltaSeconds <= 0) return;
        setTabs((prev) => prev.map((tab) => {
            if (tab.id !== tabId || tab.mode !== "epub") return tab;
            const nextChars = (tab.stats?.chars || 0) + Math.max(0, deltaChars);
            const nextTime = (tab.stats?.time || 0) + Math.max(0, deltaSeconds);
            return {
                ...tab,
                stats: {
                    ...tab.stats,
                    chars: nextChars,
                    time: nextTime,
                },
            };
        }));
    }, []);

    const handleRemoveEpubBooks = useCallback((tabIds: number[]) => {
        const idSet = new Set(tabIds);
        const targets = tabsRef.current.filter((tab) => idSet.has(tab.id) && tab.mode === "epub");
        if (targets.length === 0) return;
        const label = targets.length === 1
            ? (targets[0].epub?.title || targets[0].name)
            : `${targets.length}`;
        setConfirmDialog({
            title: t("epub.removeBook"),
            message: targets.length === 1
                ? t("epub.removeBookConfirm", { title: label })
                : (settings.appLanguage === "en"
                    ? `Remove ${targets.length} selected books from the library?`
                    : `Удалить выбранные книги (${targets.length}) из библиотеки?`),
            onConfirm: () => {
                const remainingTabs = tabsRef.current.filter((tab) => !idSet.has(tab.id));
                const keepEpubIds = remainingTabs.filter((tab) => tab.mode === "epub").map((tab) => tab.id);
                setTabs(remainingTabs);
                if (idSet.has(activeTabIdRef.current)) {
                    const nextText = preferredTextTab(remainingTabs);
                    if (nextText) switchTab(nextText.id);
                }
                pruneEpubFiles(keepEpubIds).catch(() => {});
            },
        });
    }, [switchTab, preferredTextTab, t, settings.appLanguage]);

    const handleRemoveEpubBook = useCallback((tabId: number) => {
        const target = tabsRef.current.find((tab) => tab.id === tabId && tab.mode === "epub");
        if (!target) return;
        const title = target.epub?.title || target.name;
        setConfirmDialog({
            title: t("epub.removeBook"),
            message: t("epub.removeBookConfirm", { title }),
            onConfirm: () => {
                const remainingTabs = tabsRef.current.filter((tab) => tab.id !== tabId);
                const keepEpubIds = remainingTabs.filter((tab) => tab.mode === "epub").map((tab) => tab.id);
                setTabs(remainingTabs);
                if (activeTabIdRef.current === tabId) {
                    const nextText = preferredTextTab(remainingTabs);
                    if (nextText) switchTab(nextText.id);
                }
                pruneEpubFiles(keepEpubIds).catch(() => {});
            },
        });
    }, [switchTab, t]);

    const epubReloadingRef = useRef<Set<number>>(new Set());
    useEffect(() => {
        if (!activeTab || activeTab.mode !== 'epub') return;
        const path = activeTab.epub?.path;
        if (!path) return;
        if (activeTab.epub?.language && typeof activeTab.epub?.chapterCount === "number") return;
        if (epubReloadingRef.current.has(activeTab.id)) return;
        epubReloadingRef.current.add(activeTab.id);
        openEpubBook(path)
            .then((meta) => handleEpubUpdateMeta(activeTab.id, meta))
            .catch(() => {})
            .finally(() => {
                epubReloadingRef.current.delete(activeTab.id);
            });
    }, [activeTab?.id, activeTab?.mode, activeTab?.epub?.path, activeTab?.epub?.language, activeTab?.epub?.chapterCount, handleEpubUpdateMeta]);

    const handleImportYomitanFromWizard = useCallback(async () => {
        try {
            const selected = await open({
                multiple: true,
                directory: false,
                filters: [
                    {
                        name: 'Yomitan export',
                        extensions: ['json', 'zip'],
                    },
                ],
            });

            if (!selected) return;

            const files = Array.isArray(selected) ? selected : [selected];

            const settingsFiles = files.filter((file) => {
                const name = file.toLowerCase().split(/[\\/]/).pop() || file.toLowerCase();
                return name.includes('settings') && name.endsWith('.json');
            });

            const dictionaryFiles = files.filter((file) => {
                const lower = file.toLowerCase();
                const name = lower.split(/[\\/]/).pop() || lower;

                if (settingsFiles.includes(file)) return false;

                return lower.endsWith('.zip') || lower.endsWith('.json') || name.includes('dictionaries');
            });

            if (dictionaryFiles.length === 0) {
                alert(
                    settingsFiles.length > 0
                        ? t('app.yomitanOnlySettings')
                        : t('app.yomitanNoDictionary')
                );
                return;
            }

            const imported = await runDictImport(dictionaryFiles);
            if (!imported) return;

            if (settingsFiles.length > 0) {
                alert(t('app.yomitanImportedWithSettings'));
            } else {
                alert(t('app.yomitanImported'));
            }
        } catch (e) {
            alert(t('app.yomitanImportError', { error: String(e) }));
        }
    }, [runDictImport, syncDictionaries]);

    const importDroppedTextFiles = useCallback(async (paths: string[]) => {
        const importedTabs: Tab[] = [];

        for (const path of paths) {
            const rawBytes = await invoke<number[]>("read_file_bytes", { path });
            const bytes = new Uint8Array(rawBytes);
            let content = "";

            if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
                content = new TextDecoder("utf-16le").decode(bytes.subarray(2));
            } else if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
                const swapped = new Uint8Array(bytes.length - 2);
                for (let i = 2; i + 1 < bytes.length; i += 2) {
                    swapped[i - 2] = bytes[i + 1];
                    swapped[i - 1] = bytes[i];
                }
                content = new TextDecoder("utf-16le").decode(swapped);
            } else {
                try {
                    content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
                } catch {
                    content = new TextDecoder("shift-jis").decode(bytes);
                }
            }

            const lines: string[] = [];
            let stats = { ...defaultStats };
            const sourceLines = content.replace(/^\uFEFF/, "").split(/\r?\n/);

            for (let index = 0; index < sourceLines.length; index += 1) {
                let line = sourceLines[index]
                    .replace(/\[(?:%?[A-Za-z][A-Za-z0-9_-]*)(?:\s+[^\]\r\n]*)?\]/g, "")
                    .trim();
                if (!line) continue;

                if (settings.replacements?.length) {
                    for (const rule of settings.replacements) {
                        if (!rule.active || !rule.pattern) continue;
                        try {
                            line = rule.isRegex
                                ? line.replace(new RegExp(rule.pattern, "g"), rule.replacement)
                                : line.split(rule.pattern).join(rule.replacement);
                        } catch {}
                    }
                }

                line = trimRuntimeLine(normalizeIncomingHookText(line, false).trim());
                if (!line) continue;
                lines.push(line);
                const lineStats = calculateStats(line, settings.appLanguage);
                stats = {
                    chars: stats.chars + lineStats.chars,
                    words: stats.words + lineStats.words,
                    sentences: stats.sentences + lineStats.sentences,
                    time: 0,
                };

                if (index > 0 && index % 1000 === 0) {
                    await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
                }
            }

            if (lines.length === 0) continue;
            const id = allocateTabId();
            const filename = path.split(/[\\/]/).pop() || `Text ${id}`;
            const name = filename.replace(/\.txt$/i, "");
            importedTabs.push({
                id,
                name,
                lines,
                stats,
                status: "reading",
                speedSamples: [],
                mode: "text",
            });
        }

        if (importedTabs.length > 0) {
            setTabs((previous) => [...previous, ...importedTabs]);
            switchTab(importedTabs[0].id);
        }
    }, [setTabs, settings.appLanguage, settings.replacements, switchTab]);


    useEffect(() => {
        let unlistenProgress: UnlistenFn;
        let unlistenDrag: UnlistenFn;
        let disposed = false;

        // Imports started outside runDictImport (dictionaries received by code)
        // have nobody to clear the pill, so a final status hides it shortly after.
        let progressDoneTimer: number | undefined;
        listen('import_progress', (e: any) => {
            window.clearTimeout(progressDoneTimer);
            const payload = e.payload;
            const status = String(payload?.status || '');
            if (status === 'Failed') {
                setDictImportProgress(null);
                return;
            }
            setDictImportProgress(payload);
            const dictIndex = Number(payload?.dict_index || 1);
            const dictCount = Number(payload?.dict_count ?? payload?.total_dicts ?? 1);
            if (dictIndex >= dictCount && (status === 'Import complete' || status === 'Done')) {
                progressDoneTimer = window.setTimeout(() => setDictImportProgress(null), 1500);
            }
        }).then((f) => {
            if (disposed) f();
            else unlistenProgress = f;
        });

        getCurrentWebview().onDragDropEvent(async (event) => {
            if (event.payload.type !== "drop") return;
            const paths = event.payload.paths;
            if (!paths || paths.length === 0) return;

            const textPaths = paths.filter((path) => path.toLowerCase().endsWith('.txt'));
            if (textPaths.length > 0) {
                try {
                    await importDroppedTextFiles(textPaths);
                } catch (error) {
                    alert(settings.appLanguage === "en"
                        ? `Text import failed: ${String(error)}`
                        : `Ошибка импорта текста: ${String(error)}`);
                }
                return;
            }

            const mangaFilePaths: string[] = [];
            const mangaPackPaths: string[] = [];
            const dictionaryPaths: string[] = [];
            for (const path of paths) {
                // Books (incl. .fb2.zip) go to the book importer below, never to dictionaries/manga.
                if (isSupportedBookPath(path)) continue;
                const lower = path.toLowerCase();
                if (lower.endsWith(".rar") || lower.endsWith(".cbr") || lower.endsWith(".7z") || lower.endsWith(".cb7")) {
                    mangaPackPaths.push(path);
                } else if (lower.endsWith(".cbz") || lower.endsWith(".mokuro") || lower.endsWith(".mokuro.gz")) {
                    mangaFilePaths.push(path);
                } else if (lower.endsWith(".zip")) {
                    // Distinguish manga .zip archives (contain >= 2 page images) from Yomitan dictionary .zip archives
                    const probe = await openMangaVolume(path).catch(() => null);
                    if (probe && probe.pageCount >= 2) {
                        mangaFilePaths.push(path);
                    } else {
                        dictionaryPaths.push(path);
                    }
                } else if (
                    lower.endsWith('.jsonl') || lower.endsWith('.jsonl.gz') || lower.endsWith('.tar.xz') || lower.endsWith('.txz')
                    || lower.endsWith('.ifo') || lower.endsWith('.idx') || lower.endsWith('.idx.gz')
                    || lower.endsWith('.dict') || lower.endsWith('.dict.dz')
                    || lower.endsWith('.csv') || lower.endsWith('.tsv') || lower.endsWith('.dsl')
                ) {
                    dictionaryPaths.push(path);
                }
            }
            if (dictionaryPaths.length > 0) {
                await runDictImport(dictionaryPaths);
                if (mangaFilePaths.length === 0 && mangaPackPaths.length === 0) return;
            }
            if (mangaPackPaths.length > 0 || mangaFilePaths.length > 0) {
                const droppedMangaIds: number[] = [];
                for (const pack of mangaPackPaths) {
                    const ids = await importMangaArchivePack(pack);
                    droppedMangaIds.push(...ids);
                }
                for (const mp of mangaFilePaths) {
                    const id = await importMangaPath(mp, undefined, { activate: false });
                    if (id !== null) droppedMangaIds.push(id);
                }
                if (droppedMangaIds.length > 0) {
                    const firstHint = (mangaFilePaths[0] || mangaPackPaths[0] || "").split(/[/\\]/).pop() || undefined;
                    setActiveWorkspace("epub");
                    setCatalogPrompt({
                        tabIds: droppedMangaIds,
                        sourceHint: firstHint,
                    });
                }
                if (!paths.some((path) => isSupportedBookPath(path))) return;
            }

            const bookPaths = paths.filter((path) => isSupportedBookPath(path));
            if (bookPaths.length > 0) {
                for (const bookPath of bookPaths) {
                    await importEpubPath(bookPath);
                }
                return;
            }

            // Check if any dropped paths are folders containing EPUB/TXT/HTMLZ books or Manga volumes
            const droppedFolderIds: number[] = [];
            let firstDroppedFolderName: string | undefined;
            let scannedAnyFolder = false;
            for (const candidate of paths) {
                try {
                    const [epubEntries, mangaEntries] = await Promise.all([
                        scanEpubFolder(candidate).catch(() => null),
                        scanMangaFolder(candidate).catch(() => null),
                    ]);
                    if (epubEntries !== null || mangaEntries !== null) {
                        scannedAnyFolder = true;
                    }
                    if (!firstDroppedFolderName && ((epubEntries?.length || 0) > 0 || (mangaEntries?.length || 0) > 0)) {
                        firstDroppedFolderName = candidate.split(/[/\\]/).filter(Boolean).pop() || undefined;
                    }
                    for (const entry of epubEntries || []) {
                        const id = await importEpubPath(entry.path, undefined, {
                            defaultSeries: entry.subfolderSeries || undefined,
                            skipIfTitleExists: true,
                        });
                        if (id !== null) droppedFolderIds.push(id);
                    }
                    for (const entry of mangaEntries || []) {
                        const id = await importMangaPath(entry.path, undefined, {
                            defaultSeries: entry.subfolderSeries || undefined,
                            skipIfTitleExists: true,
                            activate: false,
                        });
                        if (id !== null) droppedFolderIds.push(id);
                    }
                } catch {
                    // Not a directory; continue to single-file handlers
                }
            }
            if (scannedAnyFolder) {
                if (droppedFolderIds.length > 0) {
                    setActiveWorkspace("epub");
                    setCatalogPrompt({
                        tabIds: droppedFolderIds,
                        sourceHint: firstDroppedFolderName,
                    });
                }
                return;
            }

            const file = paths[0];
            const lowerFile = file.toLowerCase();

            if (lowerFile.endsWith('.json')) {
                try {
                    const content = await invoke<string>("load_sync_file", { path: file });
                    const parsed = JSON.parse(content);

                    if (Array.isArray(parsed) && parsed.length > 0 && parsed[0].lines !== undefined) {
                        let currentId = allocateTabId();
                        const newTabs = parsed.map((t: any) => ({ ...t, id: currentId++ }));
                        nextTabId.current = currentId;
                        setTabs((prev) => [...prev, ...newTabs]);
                        switchTab(newTabs[0].id);
                        setJsonImportProgress(null);
                    } else if (parsed && parsed["bannou-texthooker-lineData"]) {
                        const rawLines = parsed["bannou-texthooker-lineData"];
                        const importedTime = parsed["bannou-texthooker-timeValue"] || 0;
                        const total = rawLines.length;
                        let currentChunk = 0;
                        const chunkSize = 1000;
                        const importedLines: string[] = [];
                        let totalChars = 0;
                        let totalWords = 0;
                        let totalSents = 0;

                        setJsonImportProgress({ current: 0, total });

                        const processChunk = () => {
                            const end = Math.min(currentChunk + chunkSize, total);

                            for (let i = currentChunk; i < end; i++) {
                                const text = rawLines[i]?.text;
                                if (text) {
                                    const parts = text.split('\n').filter((l: string) => l.trim() !== "");
                                    for (const p of parts) {
                                        const line = trimRuntimeLine(p.trim());
                                        importedLines.push(line);
                                        const s = calculateStats(line, settings.appLanguage);
                                        totalChars += s.chars;
                                        totalWords += s.words;
                                        totalSents += s.sentences;
                                    }
                                }
                            }

                            currentChunk = end;
                            setJsonImportProgress({ current: currentChunk, total });

                            if (currentChunk < total) {
                                setTimeout(processChunk, 10);
                            } else {
                                const newId = allocateTabId();
                                let name = file.split(/[/\\]/).pop()?.replace('.json', '') || t('topbar.import');
                                if (name.length > 20) name = name.substring(0, 20) + '...';

                                setTabs((prev) => [
                                    ...prev,
                                    {
                                        id: newId,
                                        name,
                                        lines: importedLines,
                                        stats: {
                                            chars: totalChars,
                                            words: totalWords,
                                            sentences: totalSents,
                                            time: importedTime,
                                        },
                                    },
                                ]);
                                switchTab(newId);
                                setJsonImportProgress(null);
                            }
                        };

                        processChunk();
                    }
                } catch {
                    setJsonImportProgress(null);
                }
            }
        }).then((f) => {
            if (disposed) f();
            else unlistenDrag = f;
        });

        return () => {
            disposed = true;
            if (unlistenProgress) unlistenProgress();
            if (unlistenDrag) unlistenDrag();
        };
    }, [runDictImport, importDroppedTextFiles, importEpubPath, importMangaPath, importMangaArchivePack, switchTab, setTabs, settings.appLanguage]);

    useEffect(() => {
        const loadCloudSync = async () => {
            if (settings.syncPin) {
                try {
                    const res = await fetch(`https://jsonblob.com/api/jsonBlob/${settings.syncPin}`);
                    if (res.ok) {
                        const data = await res.json();
                        if (data && Array.isArray(data) && data.length > 0) {
                            setTabs(data);
                            if (!data.some((t: any) => t.id === activeTabIdRef.current)) {
                                switchTab(data[0].id);
                            }
                            nextTabId.current = Math.max(...data.map((t: any) => t.id)) + 1;
                        }
                    }
                } catch {}
            }

            setIsAppLoaded(true);
        };

        loadCloudSync();
    }, [settings.syncPin, switchTab, setTabs]);

    useEffect(() => {
        if (!isAppLoaded || !settings.syncPin) return;

        const timer = setTimeout(() => {
            fetch(`https://jsonblob.com/api/jsonBlob/${settings.syncPin}`, {
                method: 'PUT',
                headers: {
                    'Content-Type': 'application/json',
                    Accept: 'application/json',
                },
                body: JSON.stringify(tabs),
            });
        }, 2000);

        return () => clearTimeout(timer);
    }, [tabs, settings.syncPin, isAppLoaded]);

    useEffect(() => {
        const nativeTimer = getMobileFlowTimer();
        if (resolvedWorkspace === "epub" || activeTab?.mode === "epub" || (isPaused && !nativeTimer)) {
            setTimerDisplayOffset(0);
            return;
        }

        let pendingSeconds = 0;
        let lastNativeSeconds = nativeTimer?.elapsedSeconds ?? 0;
        const commitElapsed = (seconds: number) => {
            if (seconds <= 0) return;
            recordDailySeconds(activeTabId, seconds);
            setTabs((prev) =>
                prev.map((t) => {
                    if (t.id !== activeTabId) return t;
                    const nextStats = { ...t.stats, time: t.stats.time + seconds };
                    const crossedSampleBoundary = Math.floor(nextStats.time / 15) > Math.floor(t.stats.time / 15);
                    const speedSamples = crossedSampleBoundary
                        ? appendSpeedSample(t.speedSamples || [], {
                              at: Date.now(),
                              chars: nextStats.chars,
                              words: nextStats.words,
                              sentences: nextStats.sentences,
                              time: nextStats.time,
                          } satisfies ReadingSpeedSample)
                        : t.speedSamples;
                    return { ...t, stats: nextStats, speedSamples };
                })
            );
        };

        const interval = window.setInterval(() => {
                if (settings.autoPauseOnIdle) {
                    const idleMs = Math.max(1, settings.autoPauseIdleMinutes || 5) * 60_000;
                    if (Date.now() - lastReadingActivityRef.current >= idleMs) {
                        setIsPaused(true);
                        return;
                    }
                }

                const currentNativeTimer = getMobileFlowTimer();
                if (currentNativeTimer) {
                    pendingSeconds += Math.max(0, currentNativeTimer.elapsedSeconds - lastNativeSeconds);
                    lastNativeSeconds = currentNativeTimer.elapsedSeconds;
                } else {
                    pendingSeconds += 1;
                }
                setTimerDisplayOffset(pendingSeconds);
                // Tabs can contain tens of thousands of lines. Committing once per
                // second forced a full clone, stringify and render of the workspace,
                // eventually exhausting the WebView heap. Keep the live counter light
                // and only fold it into the persisted tab periodically.
                if (pendingSeconds >= 60) {
                    commitElapsed(pendingSeconds);
                    pendingSeconds = 0;
                    setTimerDisplayOffset(0);
                }
            }, 1000);

        return () => {
            window.clearInterval(interval);
            const finalNativeTimer = getMobileFlowTimer();
            if (finalNativeTimer) pendingSeconds += Math.max(0, finalNativeTimer.elapsedSeconds - lastNativeSeconds);
            commitElapsed(pendingSeconds);
            setTimerDisplayOffset(0);
        };
    }, [isPaused, activeTabId, resolvedWorkspace, activeTab?.mode, setTabs, settings.autoPauseOnIdle, settings.autoPauseIdleMinutes]);

    const triggerFlash = useCallback(() => {
        setIsFlashing(false);
        setTimeout(() => setIsFlashing(true), 10);
    }, []);

    const handleNewText = useCallback((rawText: string, bypassPause: boolean = false, publishToTextSync: boolean = true, suppliedFurigana?: unknown) => {
        const activeTabForIncoming = tabsRef.current.find((tab) => tab.id === activeTabIdRef.current);
        if (activeTabForIncoming?.mode && activeTabForIncoming.mode !== 'text') return;

        let cleanText = settings.enableTextCleaner !== false ? removeGarbageTags(rawText) : rawText;
        if (!cleanText) return;

        if (settings.replacements && settings.replacements.length > 0) {
            for (const rule of settings.replacements) {
                if (!rule.active || !rule.pattern) continue;

                try {
                    if (rule.isRegex) {
                        const regex = new RegExp(rule.pattern, 'g');
                        cleanText = cleanText.replace(regex, rule.replacement);
                    } else {
                        cleanText = cleanText.split(rule.pattern).join(rule.replacement);
                    }
                } catch {}
            }
        }

        cleanText = normalizeIncomingHookText(cleanText, !!settings.removeWhitespace);
        cleanText = trimRuntimeLine(cleanText.trim());
        if (!cleanText) return;

        const hasSuppliedFurigana = suppliedFurigana !== undefined
            && suppliedFurigana !== null
            && (!Array.isArray(suppliedFurigana) || suppliedFurigana.length > 0);
        const enrichExistingLine = () => {
            if (!hasSuppliedFurigana) return;
            const currentTabId = textTargetTabId();
            setTabs((prev) => prev.map((tab) => {
                if (tab.id !== currentTabId) return tab;
                let matchingIndex = -1;
                for (let index = tab.lines.length - 1; index >= 0; index -= 1) {
                    if (removeGarbageTags(tab.lines[index]).trim() === cleanText) {
                        matchingIndex = index;
                        break;
                    }
                }
                if (matchingIndex < 0) return tab;
                const lineFurigana = Array.isArray(tab.lineFurigana)
                    ? [...tab.lineFurigana]
                    : tab.lines.map(() => null);
                lineFurigana[matchingIndex] = suppliedFurigana;
                return { ...tab, lineFurigana };
            }));
        };

        const now = Date.now();
        const recentAt = recentIncomingTextRef.current.get(cleanText);
        if (recentAt && now - recentAt < 800) {
            enrichExistingLine();
            return;
        }
        recentIncomingTextRef.current.set(cleanText, now);
        if (recentIncomingTextRef.current.size > 80) {
            for (const [text, seenAt] of recentIncomingTextRef.current) {
                if (now - seenAt > 5000 || recentIncomingTextRef.current.size > 80) {
                    recentIncomingTextRef.current.delete(text);
                }
            }
        }

        if (settings.requireJapanese && !/[\u3040-\u309F\u30A0-\u30FF\u4E00-\u9FAF]/.test(cleanText)) {
            return;
        }

        if (isPausedRef.current && !bypassPause) {
            // Invisible Flow has to follow the game anyway; the line is not kept or counted.
            if (readOverlayMode().on) invoke("set_jl_mode_line", { text: cleanText }).catch(() => {});
            triggerFlash();
            return;
        }

        lastReadingActivityRef.current = Date.now();
        try {
            localStorage.setItem('setsuna-jl-mode-last-line', cleanText);
        } catch (error) {
            console.warn('Failed to persist the latest Flow line', error);
        }
        invoke("set_jl_mode_line", { text: cleanText }).catch(() => {});
        emit('jl_mode_line', cleanText).catch(() => {});
        emitTo('jl_mode', 'jl_mode_line', cleanText).catch(() => {});
        void publishToTextSync;

        const newStats = calculateStats(cleanText, settings.appLanguage);
        const currentTabId = textTargetTabId();
        {
            const currentTab = tabsRef.current.find((tab) => tab.id === currentTabId);
            const lastLine = currentTab?.lines[currentTab.lines.length - 1];
            const isDuplicate = settings.ignoreDuplicates && lastLine !== undefined && removeGarbageTags(lastLine).trim() === cleanText;
            if (currentTab && !isDuplicate) {
                recordDailyLine(currentTabId, cleanText, newStats.chars);
                recordLineOp({ tabId: currentTabId, kind: 'add', index: currentTab.lines.length, after: cleanText });
            }
        }

        setTabs((prev) =>
            prev.map((t) => {
                if (t.id === currentTabId) {
                    if (
                        settings.ignoreDuplicates &&
                        t.lines.length > 0 &&
                        removeGarbageTags(t.lines[t.lines.length - 1]).trim() === cleanText
                    ) {
                        if (!hasSuppliedFurigana) return t;
                        const lineFurigana = Array.isArray(t.lineFurigana)
                            ? [...t.lineFurigana]
                            : t.lines.map(() => null);
                        lineFurigana[t.lines.length - 1] = suppliedFurigana;
                        return { ...t, lineFurigana };
                    }

                    const nextLines = [...t.lines, cleanText];
                    const nextLineCount = t.historyTail ? (t.lineCount || t.lines.length) + 1 : undefined;
                    const previousFurigana = Array.isArray(t.lineFurigana)
                        ? t.lineFurigana
                        : t.lines.map(() => null);
                    const nextFurigana = [...previousFurigana, suppliedFurigana ?? null];
                    return {
                        ...t,
                        lines: nextLines,
                        lineFurigana: nextFurigana,
                        ...(nextLineCount !== undefined ? { lineCount: nextLineCount } : {}),
                        stats: {
                            chars: t.stats.chars + newStats.chars,
                            words: t.stats.words + newStats.words,
                            sentences: t.stats.sentences + newStats.sentences,
                            time: t.stats.time,
                        },
                    };
                }
                return t;
            })
        );
    }, [
        triggerFlash,
        textTargetTabId,
        recordLineOp,
        settings.replacements,
        settings.removeWhitespace,
        settings.requireJapanese,
        settings.enableTextCleaner,
        settings.ignoreDuplicates,
        settings.appLanguage,
        settings.textSyncServerEnabled,
    ]);

    useEffect(() => {
        const handlePaste = (e: ClipboardEvent) => {
            if (!settings.allowManualPaste) return;

            const target = e.target as HTMLElement;
            if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) {
                return;
            }

            const pastedText = e.clipboardData?.getData('text');
            if (pastedText) {
                if (isPausedRef.current && !(settings.allowManualPasteDuringPause ?? true)) {
                    triggerFlash();
                    return;
                }
                handleNewText(pastedText, true);
            }
        };

        window.addEventListener('paste', handlePaste);
        return () => window.removeEventListener('paste', handlePaste);
    }, [settings.allowManualPaste, settings.allowManualPasteDuringPause, handleNewText, triggerFlash]);

    useEffect(() => {
        const receiveAndroidText = (event: Event) => {
            const text = String((event as CustomEvent<unknown>).detail ?? '').trim();
            if (text) handleNewText(text, true, false);
        };
        window.addEventListener('setsuna-mobile-text', receiveAndroidText);
        return () => window.removeEventListener('setsuna-mobile-text', receiveAndroidText);
    }, [handleNewText]);

    // Line edits go through these three helpers so undo/redo can replay them,
    // keeping stats, furigana and the stored line count consistent.
    const changeLines = useCallback((tabId: number, change: (lines: string[], furigana: unknown[]) => { lines: string[]; furigana: unknown[]; removed: string[]; added: string[] } | null) => {
        setTabs((prev) => prev.map((t) => {
            if (t.id !== tabId) return t;
            const furigana = Array.isArray(t.lineFurigana) ? [...t.lineFurigana] : t.lines.map(() => null);
            const next = change([...t.lines], furigana);
            if (!next) return t;
            // Only the changed lines are counted; tabs can hold tens of thousands of lines.
            const before = calculateStats(next.removed.join('\n'), settings.appLanguage);
            const after = calculateStats(next.added.join('\n'), settings.appLanguage);
            const delta = next.lines.length - t.lines.length;
            return {
                ...t,
                lines: next.lines,
                lineFurigana: next.furigana,
                ...(t.historyTail && delta ? { lineCount: Math.max(0, (t.lineCount || t.lines.length) + delta) } : {}),
                stats: {
                    chars: Math.max(0, t.stats.chars - before.chars + after.chars),
                    words: Math.max(0, t.stats.words - before.words + after.words),
                    sentences: Math.max(0, t.stats.sentences - before.sentences + after.sentences),
                    time: t.stats.time,
                },
            };
        }));
    }, [settings.appLanguage]);

    const removeLineAt = useCallback((tabId: number, index: number) => changeLines(tabId, (lines, furigana) => {
        if (index < 0 || index >= lines.length) return null;
        const [removed] = lines.splice(index, 1);
        furigana.splice(index, 1);
        return { lines, furigana, removed: [removed], added: [] };
    }), [changeLines]);
    const insertLineAt = useCallback((tabId: number, index: number, text: string, furiganaValue: unknown = null) => changeLines(tabId, (lines, furigana) => {
        const at = Math.max(0, Math.min(index, lines.length));
        lines.splice(at, 0, text);
        furigana.splice(at, 0, furiganaValue);
        return { lines, furigana, removed: [], added: [text] };
    }), [changeLines]);
    const replaceLineAt = useCallback((tabId: number, index: number, text: string) => changeLines(tabId, (lines, furigana) => {
        if (index < 0 || index >= lines.length) return null;
        const removed = lines[index];
        lines[index] = text;
        furigana[index] = null;
        return { lines, furigana, removed: [removed], added: [text] };
    }), [changeLines]);

    const deleteLine = useCallback((index: number) => {
        const tabId = activeTabIdRef.current;
        const tab = tabsRef.current.find((item) => item.id === tabId);
        if (!tab || isTabLocked(tab) || index < 0 || index >= tab.lines.length) return;
        recordLineOp({ tabId, kind: 'delete', index, before: tab.lines[index], furigana: tab.lineFurigana?.[index] ?? null });
        removeLineAt(tabId, index);
    }, [removeLineAt]);

    const editLine = useCallback((index: number, newText: string) => {
        const tabId = activeTabIdRef.current;
        const tab = tabsRef.current.find((item) => item.id === tabId);
        if (!tab || isTabLocked(tab) || index < 0 || index >= tab.lines.length || tab.lines[index] === newText) return;
        recordLineOp({ tabId, kind: 'edit', index, before: tab.lines[index], after: newText });
        replaceLineAt(tabId, index, newText);
    }, [replaceLineAt]);

    const applyLineOp = useCallback((op: LineOp, direction: 'undo' | 'redo') => {
        const tab = tabsRef.current.find((item) => item.id === op.tabId);
        if (!tab || isTabLocked(tab)) return false;
        // An added line can have moved if older lines were deleted meanwhile.
        const findAdded = () => (tab.lines[op.index] === op.after ? op.index : tab.lines.lastIndexOf(op.after ?? ''));
        if (op.kind === 'delete') {
            if (direction === 'undo') insertLineAt(op.tabId, op.index, op.before ?? '', op.furigana ?? null);
            else removeLineAt(op.tabId, op.index);
        } else if (op.kind === 'edit') {
            replaceLineAt(op.tabId, op.index, (direction === 'undo' ? op.before : op.after) ?? '');
        } else if (direction === 'undo') {
            const at = findAdded();
            if (at < 0) return false;
            removeLineAt(op.tabId, at);
        } else {
            insertLineAt(op.tabId, op.index, op.after ?? '');
        }
        if (activeTabIdRef.current !== op.tabId) switchTab(op.tabId);
        return true;
    }, [insertLineAt, removeLineAt, replaceLineAt, switchTab]);

    const undoLineOp = useCallback(() => {
        while (undoStackRef.current.length) {
            const op = undoStackRef.current.pop()!;
            if (applyLineOp(op, 'undo')) { redoStackRef.current.push(op); return; }
        }
    }, [applyLineOp]);
    const redoLineOp = useCallback(() => {
        while (redoStackRef.current.length) {
            const op = redoStackRef.current.pop()!;
            if (applyLineOp(op, 'redo')) { undoStackRef.current.push(op); return; }
        }
    }, [applyLineOp]);

    // Ctrl+Z undoes the last line change (add, edit, delete), Ctrl+Shift+Z or
    // Ctrl+Y redoes it. Text fields keep their own native undo.
    useEffect(() => {
        const onKey = (event: KeyboardEvent) => {
            if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
            const isZ = event.code === 'KeyZ';
            const isY = event.code === 'KeyY';
            if (!isZ && !isY) return;
            const target = event.target as HTMLElement | null;
            if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable)) return;
            event.preventDefault();
            if (isY || event.shiftKey) redoLineOp();
            else undoLineOp();
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [undoLineOp, redoLineOp]);

    const clearAll = () => {
        setConfirmDialog({
            title: t('app.clearTabTitle'),
            message: t('app.clearTabMessage'),
            onConfirm: () => {
                setTabs((prev) =>
                    prev.map((t) =>
                        t.id === activeTabIdRef.current ? { ...t, lines: [], stats: defaultStats, speedSamples: [] } : t
                    )
                );
            },
        });
    };

    const handleResetSettings = () => {
        setConfirmDialog({
            title: t('app.resetTitle'),
            message: t('app.resetMessage'),
            onConfirm: () => {
                setSettings({
                    ...DEFAULT_SETTINGS,
                    dictionaries: settings.dictionaries,
                    websockets: settings.websockets,
                    hookProcesses: settings.hookProcesses,
                });
            },
        });
    };

    const addNewTab = () => {
        const newId = allocateTabId();
        setTabs((prev) => [...prev, { id: newId, uid: createTabUid(), name: t('tabs.newName', { id: prev.length + 1 }), lines: [], stats: defaultStats, speedSamples: [] }]);
        switchTab(newId);
    };

    const compressDataUrlForWebRtc = (dataUrl: string, maxWidth = 1024, quality = 0.8): Promise<string> =>
        new Promise((resolve) => {
            const img = new Image();
            img.onload = () => {
                const scale = img.width > maxWidth ? maxWidth / img.width : 1;
                const w = Math.max(1, Math.round(img.width * scale));
                const h = Math.max(1, Math.round(img.height * scale));
                const canvas = document.createElement('canvas');
                canvas.width = w;
                canvas.height = h;
                const ctx = canvas.getContext('2d');
                if (!ctx) {
                    resolve(dataUrl);
                    return;
                }
                ctx.drawImage(img, 0, 0, w, h);
                try {
                    const compressed = canvas.toDataURL('image/jpeg', quality);
                    resolve(compressed && compressed.length < dataUrl.length ? compressed : dataUrl);
                } catch {
                    resolve(dataUrl);
                }
            };
            img.onerror = () => resolve(dataUrl);
            img.src = dataUrl;
        });

    const captureHostScreenshot = useCallback(async (tabId: number): Promise<string | null> => {
        const tab = tabsRef.current.find((t) => t.id === tabId);
        const procs: any[] = [];
        if (tab?.captureSource?.name) {
            procs.push({
                name: tab.captureSource.name,
                path: tab.captureSource.path || '',
                pid: tab.captureSource.pid,
                sourceType: tab.captureSource.sourceType || 'local',
                remoteUrl: tab.captureSource.remoteUrl,
                remoteToken: tab.captureSource.remoteToken,
            });
        } else if (Array.isArray(settings.hookProcesses)) {
            procs.push(
                ...settings.hookProcesses
                    .filter((p: any) => p.active)
                    .map((p: any) => ({ name: p.name, path: p.path || '', pid: p.pid })),
            );
        }
        if (!procs.length) return null;
        const remoteSource = procs.find((p) => p.sourceType === 'remote' && p.remoteUrl && p.remoteToken && p.pid);
        const raw = remoteSource
            ? await invoke<string | null>('take_remote_capture_screenshot', {
                  url: remoteSource.remoteUrl,
                  token: remoteSource.remoteToken,
                  pid: remoteSource.pid,
              }).catch(() => null)
            : await invoke<string | null>('take_smart_screenshot', { processes: procs }).catch(() => null);
        if (!raw) return null;
        return compressDataUrlForWebRtc(raw);
    }, [settings.hookProcesses]);

    const [endedPromptTabId, setEndedPromptTabId] = useState<number | null>(null);

    // Shared reading: broadcast a tab to a room, or follow someone's room.
    const sharedReading = useSharedReading({
        tabs,
        setTabs,
        activeTabId,
        isPaused,
        lookupOpen: lookupStack.length > 0,
        en: settings.appLanguage === 'en',
        countStats: (text) => calculateStats(text, settings.appLanguage),
        onViewerTimerSync: (running) => setIsPaused(!running),
        onViewerActivity: () => { lastReadingActivityRef.current = Date.now(); },
        onViewerStreamEnded: (id) => setEndedPromptTabId(id),
        onRemoteBoardActivity: (id) => {
            if (activeTabIdRef.current !== id || (subViewByTabRef.current[id] || 'text') !== 'board') {
                setBoardUnreadByTab((prev) => (prev[id] ? prev : { ...prev, [id]: true }));
            }
        },
        captureHostScreenshot,
    });
    const handleMergeViewerIntoSaved = useCallback(async (viewerTabId: number, targetTabId: number) => {
        const targetTab = tabsRef.current.find((t) => t.id === targetTabId);
        let fullLines: string[] | undefined;
        if (targetTab?.historyTail) {
            const history = await loadTabHistory(targetTabId);
            if (history) fullLines = mergeTabHistory(targetTab, history).lines;
        }
        sharedReading.mergeViewerIntoTab(viewerTabId, targetTabId, fullLines);
        switchTab(targetTabId);
        setEndedPromptTabId((prev) => (prev === viewerTabId ? null : prev));
    }, [sharedReading.mergeViewerIntoTab, switchTab]);
    useEffect(() => {
        if (lookupStack.length > 0) lastReadingActivityRef.current = Date.now();
    }, [lookupStack.length]);
    const [sharedScrollReq, setSharedScrollReq] = useState<{ index: number; token: number } | null>(null);
    const jumpToSharedLine = useCallback((lineIndex: number) => {
        setSharedScrollReq({ index: lineIndex, token: Date.now() });
    }, []);
    useEffect(() => {
        if (resolvedWorkspace !== 'texthooker' || activeTab?.shared?.role !== 'viewer' || activeTab.shared.ended) return;
        const onKey = (event: KeyboardEvent) => {
            if (!event.altKey || event.ctrlKey || event.metaKey) return;
            if (event.code !== 'KeyW' && event.key.toLowerCase() !== 'w') return;
            const tag = (event.target as HTMLElement | null)?.tagName;
            if (tag === 'INPUT' || tag === 'TEXTAREA') return;
            event.preventDefault();
            sharedReading.toggleViewerWait(activeTab.id);
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [resolvedWorkspace, activeTab?.id, activeTab?.shared?.role, activeTab?.shared?.ended, sharedReading.toggleViewerWait]);
    const [sharedDialogTabId, setSharedDialogTabId] = useState<number | null>(null);
    useMobileBackHandler(isMobileLayout && endedPromptTabId !== null, MOBILE_BACK_PRIORITY.MODAL + 3, () => {
        setEndedPromptTabId(null);
    });
    useMobileBackHandler(isMobileLayout && sharedDialogTabId !== null, MOBILE_BACK_PRIORITY.MODAL + 2, () => {
        setSharedDialogTabId(null);
    });
    const openSharedReading = useCallback((tabId?: number) => {
        setSharedDialogTabId(tabId ?? activeTabIdRef.current);
    }, []);

    const joinSharedRoom = async (code: string) => {
        const existing = tabsRef.current.find((tab) => tab.shared?.role !== undefined && tab.shared.code === code);
        if (existing && existing.shared?.role === 'viewer' && !existing.shared.ended) {
            switchTab(existing.id);
            return;
        }
        // The tab appears at once and finds the host by itself; it takes the
        // host's tab name with the first text.
        const newId = allocateTabId();
        setTabs((prev) => [...prev, {
            id: newId,
            name: code,
            lines: [],
            stats: { ...defaultStats },
            speedSamples: [],
            mode: 'text',
            status: 'reading',
            shared: { code, role: 'viewer' },
        }]);
        switchTab(newId);
        setActiveWorkspace('texthooker');
    };

    /** Leaves a followed room: the tab goes away (keep a copy first to hold on to it). */
    const leaveSharedRoom = (id: number) => {
        setEndedPromptTabId((prev) => (prev === id ? null : prev));
        const rest = tabsRef.current.filter((tab) => tab.id !== id);
        const visible = rest.filter((tab) => !tab.archived && (!tab.mode || tab.mode === 'text'));
        let nextId = visible[0]?.id;
        const extra: Tab[] = [];
        if (nextId === undefined) {
            nextId = allocateTabId();
            extra.push({ id: nextId, name: t('tabs.newName', { id: 1 }), lines: [], stats: { ...defaultStats }, speedSamples: [] });
        }
        setTabs([...rest, ...extra]);
        if (activeTabIdRef.current === id) switchTab(nextId);
    };

    const openTextHookerWorkspace = () => {
        const current = tabs.find((tab) => tab.id === activeTabIdRef.current);
        const currentIsTextHooker = Boolean(current && (!current.mode || current.mode === "text"));
        if (!currentIsTextHooker) {
            const existing = preferredTextTab(tabs);
            if (existing) {
                switchTab(existing.id);
            } else {
                const newId = allocateTabId();
                setTabs((prev) => [...prev, {
                    id: newId,
                    name: t('tabs.newName', { id: tabs.length + 1 }),
                    lines: [],
                    stats: defaultStats,
                    speedSamples: [],
                    mode: "text",
                }]);
                switchTab(newId);
            }
        }
        setActiveWorkspace("texthooker");
    };

    const openMobileSettingsPanel = (section: string = '') => {
        const currentWorkspace = activeWorkspace === "epub" || activeWorkspace === "player" || activeWorkspace === "hub" ? activeWorkspace : null;
        mobileSettingsReturnRef.current = {
            workspace: currentWorkspace,
            tabId: activeTabIdRef.current,
        };
        if (currentWorkspace !== "epub" && currentWorkspace !== "player") {
            openTextHookerWorkspace();
        } else {
            setActiveWorkspace("texthooker");
        }
        setMobileSettingsRequest((current) => ({ id: current.id + 1, section }));
    };

    const handleCloseMobileSettings = () => {
        const ret = mobileSettingsReturnRef.current;
        mobileSettingsReturnRef.current = { workspace: null, tabId: null };
        if (ret.workspace === "epub") {
            if (ret.tabId !== null) switchTab(ret.tabId);
            setActiveWorkspace("epub");
        } else if (ret.workspace === "player") {
            setActiveWorkspace("player");
        } else if (ret.workspace === "hub") {
            setActiveWorkspace("hub");
        }
    };

    const [epubResumePromptId, setEpubResumePromptId] = useState<number | null>(null);
    const epubSync = useEpubSync({
        enabled: settings.epubAutoSync !== false,
        uploadFiles: settings.epubSyncUploadFiles !== false,
        activeInEpub: activeWorkspace === "epub",
        fallbackRefreshToken: settings.gdriveRefreshToken,
        tabs,
        tabsRef,
        setTabs,
        allocateTabId,
    });
    const tabSync = useTabSync({
        enabled: Boolean(settings.tabAutoSync),
        dailyAutoBackup: settings.tabAutoSyncDailyBackup !== false,
        deviceName: settings.tabSyncDeviceName || '',
        appLanguage: settings.appLanguage === 'en' ? 'en' : 'ru',
        workspaceHydrated,
        fallbackRefreshToken: settings.gdriveRefreshToken,
        tabs,
        tabsRef,
        activeTabIdRef,
        setTabs,
        allocateTabId,
    });
    const handleConvertMangaToCbz = useCallback(async (tabId: number): Promise<MangaExportResult | null> => {
        const target = tabsRef.current.find((tab) => tab.id === tabId && tab.mode === "epub");
        const sourcePath = target?.epub?.path?.trim();
        if (!target || !target.epub || !sourcePath) return null;

        const existingCover = getCachedCover(sourcePath) || target.epub.coverThumb || null;
        const result = await convertMangaToCbz(sourcePath, tabId, existingCover);
        const meta = await openMangaVolume(result.outputPath);
        const coverToUse = existingCover || meta.cover || null;
        if (coverToUse) {
            setMemoryCover(result.outputPath, coverToUse);
        }
        const compactThumb = coverToUse ? await compactCoverDataUrl(coverToUse).catch(() => null) : null;

        const nextTabs = tabsRef.current.map((tab) => {
            if (tab.id !== tabId || tab.mode !== "epub" || !tab.epub) return tab;
            return {
                ...tab,
                epub: {
                    ...tab.epub,
                    path: result.outputPath,
                    format: "manga" as const,
                    fileExt: "cbz" as const,
                    hasMokuro: meta.hasMokuro,
                    chapterCount: meta.pageCount,
                    totalChars: meta.totalChars || tab.epub.totalChars,
                    driveFileId: undefined,
                    fileRevision: (tab.epub.fileRevision || 0) + 1,
                    ...(compactThumb ? { coverThumb: compactThumb } : {}),
                    cloudOnly: false,
                    syncUpdatedAt: Date.now(),
                    lines: [],
                },
            };
        });
        tabsRef.current = nextTabs;
        setTabs(nextTabs);

        if (settings.epubAutoSync !== false) {
            void epubSync.syncNow({ silent: false, forcePush: true });
        }
        return result;
    }, [epubSync, settings.epubAutoSync]);
    useRemoteMokuroHost(!isMobileLayout, tabsRef, handleMangaUpdateMeta, handleConvertMangaToCbz);
    const openEpubWorkspace = () => {
        setLookupStack([]);
        const candidates = tabsRef.current
            .filter((tab) => tab.mode === "epub" && !tab.archived && ((tab.epub?.lastOpenedAt || 0) > 0 || (tab.epub?.progress || 0) > 0))
            .sort((a, b) => (b.epub?.lastOpenedAt || 0) - (a.epub?.lastOpenedAt || 0));
        if (candidates.length > 0) {
            setEpubResumePromptId(candidates[0].id);
        } else {
            setEpubResumePromptId(null);
        }
        setActiveWorkspace("epub");
    };
    const epubSelectionGeneration = useRef(0);
    useEffect(() => {
        if (resolvedWorkspace !== "epub") epubSelectionGeneration.current++;
    }, [resolvedWorkspace]);
    const handleSelectEpubBook = useCallback((tabId: number) => {
        const generation = ++epubSelectionGeneration.current;
        setLookupStack([]);
        const selectBook = (downloadedDriveId?: string) => {
            const target = tabsRef.current.find((tab) => tab.id === tabId);
            if (
                generation !== epubSelectionGeneration.current ||
                target?.mode !== "epub" ||
                target.archived ||
                !target.epub ||
                (downloadedDriveId
                    ? target.epub.cloudOnly && target.epub.driveFileId !== downloadedDriveId
                    : !target.epub.path || target.epub.cloudOnly)
            ) return;
            setTabs((prev) => prev.map((tab) => (
                tab.id === tabId && tab.epub
                    ? { ...tab, epub: { ...tab.epub, lastOpenedAt: Date.now() } }
                    : tab
            )));
            switchTab(tabId);
        };
        const target = tabsRef.current.find((tab) => tab.id === tabId && tab.mode === "epub");
        if (target?.epub?.cloudOnly) {
            const driveFileId = target.epub.driveFileId;
            if (driveFileId) {
                void epubSync.downloadCloudBook(target).then((ok) => {
                    if (ok) selectBook(driveFileId);
                });
            }
            return;
        }
        selectBook();
    }, [epubSync, switchTab]);

    const openPlayerWorkspace = () => setActiveWorkspace("player");

    const closeTabById = (id: number) => {
        const target = tabs.find((tab) => tab.id === id);
        if (!target) return;
        const visibleTextTabs = tabs.filter((tab) => !tab.archived && (!tab.mode || tab.mode === 'text'));
        if (!target.archived && (!target.mode || target.mode === 'text') && visibleTextTabs.length <= 1) return;

        if (!target.mode || target.mode === 'text') {
            tabSync.notifyTabDeleted(target.uid);
        }
        const targetIndex = tabs.findIndex((tab) => tab.id === id);
        const newTabs = tabs.filter((tab) => tab.id !== id);
        setTabs(newTabs);

        if (activeTabId === id) {
            const candidates = newTabs.filter((tab) => !tab.archived && (!tab.mode || tab.mode === 'text'));
            const next = candidates.find((tab) => tabs.indexOf(tab) >= targetIndex) || candidates[candidates.length - 1];
            if (next) switchTab(next.id);
        }
    };

    const closeTab = (e: React.MouseEvent, id: number) => {
        e.stopPropagation();
        closeTabById(id);
    };

    const archiveTab = (e: React.MouseEvent, id: number) => {
        e.stopPropagation();
        const visibleTabs = tabs.filter((tab) => !tab.archived);
        if (visibleTabs.length <= 1) return;
        setTabs((prev) => prev.map((tab) => tab.id === id ? { ...tab, archived: true } : tab));
        if (activeTabIdRef.current === id) {
            const next = visibleTabs.find((tab) => tab.id !== id) || visibleTabs[0];
            if (next) switchTab(next.id);
        }
    };

    const cycleTabStatus = (e: React.MouseEvent, id: number) => {
        e.stopPropagation();
        const order: NonNullable<Tab["status"]>[] = ["planned", "reading", "paused", "completed"];
        setTabs((prev) => prev.map((tab) => {
            if (tab.id !== id) return tab;
            const currentIndex = Math.max(0, order.indexOf(tab.status || "planned"));
            return { ...tab, status: order[(currentIndex + 1) % order.length] };
        }));
    };

    const openExportModal = () => {
        setExportTabsSelection([activeTabIdRef.current]);
        setExportFileName(activeTab?.name || "txthk_export");
        setIsExportModalOpen(true);
    };

    const executeExport = async () => {
        if (exportTabsSelection.length === 0) return;

        let exportData;

        if (exportTabsSelection.length === 1) {
            const tab = tabs.find((t) => t.id === exportTabsSelection[0]);
            if (!tab) return;

            exportData = {
                "bannou-texthooker-timeValue": tab.stats.time,
                "bannou-texthooker-userNotes": "",
                "bannou-texthooker-lineData": tab.lines.map((l, i) => ({ id: `line-${i}`, text: l })),
            };
        } else {
            exportData = tabs.filter((t) => exportTabsSelection.includes(t.id));
        }

        try {
            const filePath = await save({
                filters: [{ name: 'JSON Data', extensions: ['json'] }],
                defaultPath: `${exportFileName}.json`,
            });

            if (filePath) {
                const content = JSON.stringify(exportData, null, 2);
                await invoke("save_sync_file", {
                    path: filePath,
                    content,
                });

                const writtenContent = await invoke<string>("load_sync_file", { path: filePath });
                if (writtenContent !== content) {
                    throw new Error(settings.appLanguage === 'en'
                        ? 'The saved file does not match the exported data.'
                        : 'Сохранённый файл не совпадает с экспортированными данными.');
                }

                const writtenData = JSON.parse(writtenContent);
                const expectedLineCount = countExportedTextLines(exportData);
                const writtenLineCount = countExportedTextLines(writtenData);
                if (writtenLineCount !== expectedLineCount) {
                    throw new Error(settings.appLanguage === 'en'
                        ? `Expected ${expectedLineCount} lines, but the saved file contains ${writtenLineCount}.`
                        : `Ожидалось строк: ${expectedLineCount}, в сохранённом файле: ${writtenLineCount}.`);
                }

                setIsExportModalOpen(false);
                setNotice({
                    title: settings.appLanguage === 'en' ? 'Export complete' : 'Экспорт завершён',
                    message: settings.appLanguage === 'en'
                        ? `${writtenLineCount.toLocaleString('en-US')} lines were written and verified.`
                        : `Записано и проверено строк: ${writtenLineCount.toLocaleString('ru-RU')}.`,
                });
            }
        } catch (error) {
            setNotice({
                title: settings.appLanguage === 'en' ? 'Export failed' : 'Ошибка экспорта',
                message: error instanceof Error ? error.message : String(error),
            });
        }
    };

    const handleImportJson = (e: React.ChangeEvent<HTMLInputElement>) => {
        const file = e.target.files?.[0];
        if (!file) return;

        const reader = new FileReader();

        reader.onload = (event) => {
            try {
                const parsed = JSON.parse(event.target?.result as string);

                if (Array.isArray(parsed) && parsed.length > 0 && parsed[0].lines !== undefined) {
                    let currentId = allocateTabId();
                    const newTabs = parsed.map((t: any) => ({ ...t, id: currentId++ }));
                    nextTabId.current = currentId;
                    setTabs((prev) => [...prev, ...newTabs]);
                    switchTab(newTabs[0].id);
                    setJsonImportProgress(null);
                } else if (parsed && parsed["bannou-texthooker-lineData"]) {
                    const rawLines = parsed["bannou-texthooker-lineData"];
                    const importedTime = parsed["bannou-texthooker-timeValue"] || 0;
                    const total = rawLines.length;
                    let currentChunk = 0;
                    const chunkSize = 1000;
                    const importedLines: string[] = [];
                    let totalChars = 0;
                    let totalWords = 0;
                    let totalSents = 0;

                    setJsonImportProgress({ current: 0, total });

                    const processChunk = () => {
                        const end = Math.min(currentChunk + chunkSize, total);

                        for (let i = currentChunk; i < end; i++) {
                            const text = rawLines[i]?.text;
                            if (text) {
                                const parts = text.split('\n').filter((l: string) => l.trim() !== "");
                                for (const p of parts) {
                                    const line = trimRuntimeLine(p.trim());
                                    importedLines.push(line);
                                    const s = calculateStats(line, settings.appLanguage);
                                    totalChars += s.chars;
                                    totalWords += s.words;
                                    totalSents += s.sentences;
                                }
                            }
                        }

                        currentChunk = end;
                        setJsonImportProgress({ current: currentChunk, total });

                        if (currentChunk < total) {
                            setTimeout(processChunk, 10);
                        } else {
                            const newId = allocateTabId();
                            let name = file.name.replace('.json', '');
                            if (name.length > 20) name = name.substring(0, 20) + '...';

                            setTabs((prev) => [
                                ...prev,
                                {
                                    id: newId,
                                    name,
                                    lines: importedLines,
                                    stats: {
                                        chars: totalChars,
                                        words: totalWords,
                                        sentences: totalSents,
                                        time: importedTime,
                                    },
                                },
                            ]);
                            switchTab(newId);
                            setJsonImportProgress(null);
                        }
                    };

                    processChunk();
                } else {
                    alert(t('app.invalidImportFile'));
                }
            } catch {
                alert(t('app.fileReadError'));
                setJsonImportProgress(null);
            }
        };

        reader.readAsText(file);
        e.target.value = '';
    };

    const handleOpenImport = async () => {
        const selected = await open({
            multiple: false,
            directory: false,
            filters: [
                { name: "Setsuna text", extensions: ["json"] },
                { name: "JSON", extensions: ["json"] },
            ],
        });
        if (!selected || typeof selected !== "string") return;

        const lower = selected.toLowerCase();
        if (isSupportedBookPath(selected)) {
            await importEpubPath(selected);
            return;
        }

        if (!lower.endsWith(".json")) return;
        try {
            const content = await invoke<string>("load_sync_file", { path: selected });
            const parsed = JSON.parse(content);
            if (Array.isArray(parsed) && parsed.length > 0 && parsed[0].lines !== undefined) {
                let currentId = allocateTabId();
                const newTabs = parsed.map((tab: any) => ({ ...tab, id: currentId++ }));
                nextTabId.current = currentId;
                setTabs((prev) => [...prev, ...newTabs]);
                switchTab(newTabs[0].id);
                return;
            }

            if (parsed && parsed["bannou-texthooker-lineData"]) {
                const rawLines = parsed["bannou-texthooker-lineData"];
                const importedLines = rawLines
                    .flatMap((line: any) => String(line?.text || "").split("\n"))
                    .map((line: string) => line.trim())
                    .filter(Boolean);
                let totalChars = 0;
                let totalWords = 0;
                let totalSents = 0;
                importedLines.forEach((line: string) => {
                    const stats = calculateStats(line, settings.appLanguage);
                    totalChars += stats.chars;
                    totalWords += stats.words;
                    totalSents += stats.sentences;
                });
                const newId = allocateTabId();
                let name = selected.split(/[/\\]/).pop()?.replace(/\.json$/i, "") || t("topbar.import");
                if (name.length > 20) name = name.substring(0, 20) + "...";
                setTabs((prev) => [...prev, {
                    id: newId,
                    name,
                    lines: importedLines,
                    stats: { chars: totalChars, words: totalWords, sentences: totalSents, time: parsed["bannou-texthooker-timeValue"] || 0 },
                }]);
                switchTab(newId);
            } else {
                alert(t("app.invalidImportFile"));
            }
        } catch {
            alert(t("app.fileReadError"));
        }
    };

    const recordActiveTabHookSource = useCallback((source: TabHookSource) => {
        const targetId = activeTabIdRef.current;
        setTabs((prev) =>
            prev.map((tab) => {
                if (tab.id !== targetId || (tab.mode && tab.mode !== 'text')) return tab;
                const cur = tab.lastHookSource;
                if (
                    cur
                    && cur.kind === source.kind
                    && (source.kind !== 'ws' || (cur.kind === 'ws' && cur.id === source.id))
                ) {
                    return tab;
                }
                return { ...tab, lastHookSource: source };
            }),
        );
    }, []);

    const lastClipboardText = useRef("");

    useEffect(() => {
        if (!settings.useClipboard) return;

        const initClipboard = async () => {
            try {
                lastClipboardText.current = (await readText()) || "";
            } catch {}
        };

        initClipboard();

        const checkClipboard = async () => {
            try {
                const currentText = await readText();
                if (
                    currentText &&
                    currentText.trim() !== "" &&
                    currentText !== lastClipboardText.current
                ) {
                    lastClipboardText.current = currentText;
                    recordActiveTabHookSource({ kind: 'clipboard' });
                    handleNewText(currentText, false);
                }
            } catch {}
        };

        // Windows tells us when the clipboard changes; elsewhere it is polled.
        let disposed = false;
        let interval = 0;
        let unlisten: UnlistenFn | undefined;
        invoke<boolean>('start_clipboard_watch')
            .catch(() => false)
            .then((watching) => {
                if (disposed) return;
                if (!watching) {
                    interval = window.setInterval(checkClipboard, 500);
                    return;
                }
                listen('setsuna://clipboard-changed', () => void checkClipboard())
                    .then((fn) => { if (disposed) fn(); else unlisten = fn; });
            });

        return () => {
            disposed = true;
            window.clearInterval(interval);
            unlisten?.();
        };
    }, [settings.useClipboard, handleNewText, recordActiveTabHookSource]);

    const [wsStatuses, setWsStatuses] = useState<Record<string, boolean>>({});
    const [wsConnecting, setWsConnecting] = useState<Record<string, boolean>>({});
    const [wsIntents, setWsIntents] = useState<Record<string, boolean>>({});
    const wsRefs = useRef<Record<string, WebSocket>>({});
    const wsUrlsRef = useRef<Record<string, string>>({});
    const wsNextRetryAtRef = useRef<Record<string, number>>({});
    const wsFailureCountRef = useRef<Record<string, number>>({});

    const wsIntentsRef = useRef(wsIntents);

    useEffect(() => {
        wsIntentsRef.current = wsIntents;
    }, [wsIntents]);

    useEffect(() => {
        setWsIntents((prev) => {
            const next = { ...prev };
            const activeSockets = (settings.websockets || []).filter((ws) => ws.active);
            const activeIds = new Set(activeSockets.map((ws) => ws.id));
            const currentTab = tabsRef.current.find((t) => t.id === activeTabIdRef.current);
            const lastWsId = currentTab?.lastHookSource?.kind === 'ws' && activeIds.has(currentTab.lastHookSource.id)
                ? currentTab.lastHookSource.id
                : undefined;
            const autoId = isMobileLayout
                ? (settings.primaryWebSocketId && activeIds.has(settings.primaryWebSocketId)
                    ? settings.primaryWebSocketId
                    : activeSockets[0]?.id)
                : (lastWsId || activeSockets[0]?.id);

            Object.keys(next).forEach((id) => {
                if (!activeIds.has(id)) next[id] = false;
            });

            activeSockets.forEach((ws) => {
                if (next[ws.id] === undefined) {
                    next[ws.id] = Boolean(settings.websocketAutoConnect && ws.id === autoId);
                }
            });
            return next;
        });
    }, [isMobileLayout, settings.primaryWebSocketId, settings.websocketAutoConnect, settings.websockets]);

    const connectWs = useCallback((wsConfig: WsConfig) => {
        if (!wsConfig.url) return;
        const normalizedUrl = normalizeWebSocketUrl(wsConfig.url);

        try {
            setWsConnecting((prev) => ({ ...prev, [wsConfig.id]: true }));
            const ws = new WebSocket(normalizedUrl);
            wsRefs.current[wsConfig.id] = ws;
            wsUrlsRef.current[wsConfig.id] = normalizedUrl;

            ws.onopen = () => {
                wsFailureCountRef.current[wsConfig.id] = 0;
                wsNextRetryAtRef.current[wsConfig.id] = 0;
                setWsConnecting((prev) => ({ ...prev, [wsConfig.id]: false }));
                setWsStatuses((prev) => ({ ...prev, [wsConfig.id]: true }));
            };

            ws.onclose = () => {
                const failures = (wsFailureCountRef.current[wsConfig.id] || 0) + 1;
                wsFailureCountRef.current[wsConfig.id] = failures;
                const retryDelay = Math.min(60_000, failures <= 1 ? 5_000 : 5_000 * Math.pow(2, failures - 1));
                wsNextRetryAtRef.current[wsConfig.id] = Date.now() + retryDelay;
                setWsConnecting((prev) => ({ ...prev, [wsConfig.id]: false }));
                setWsStatuses((prev) => ({ ...prev, [wsConfig.id]: false }));
                delete wsRefs.current[wsConfig.id];
                delete wsUrlsRef.current[wsConfig.id];
            };

            ws.onerror = () => {
                setWsConnecting((prev) => ({ ...prev, [wsConfig.id]: false }));
                ws.close();
            };

            const receiveWsPayload = (raw: string) => {
                const payload = extractHookPayload(raw);
                if (payload.text) {
                    recordActiveTabHookSource({ kind: 'ws', id: wsConfig.id });
                    handleNewText(payload.text, false, true, payload.furigana);
                }
            };

            ws.onmessage = (event) => {
                // Android WebView and hook programs do not all agree on the message
                // type. Treat text, Blob and binary frames as the same UTF-8 payload.
                if (typeof event.data === 'string') {
                    receiveWsPayload(event.data);
                } else if (event.data instanceof Blob) {
                    void event.data.text().then(receiveWsPayload).catch(() => undefined);
                } else if (event.data instanceof ArrayBuffer) {
                    receiveWsPayload(new TextDecoder().decode(event.data));
                }
            };
        } catch {
            const failures = (wsFailureCountRef.current[wsConfig.id] || 0) + 1;
            wsFailureCountRef.current[wsConfig.id] = failures;
            wsNextRetryAtRef.current[wsConfig.id] = Date.now() + Math.min(60_000, 5_000 * Math.pow(2, failures - 1));
            setWsConnecting((prev) => ({ ...prev, [wsConfig.id]: false }));
        }
    }, [handleNewText, recordActiveTabHookSource]);

    useEffect(() => {
        const syncWebSockets = () => {
            const activeSockets = (settings.websockets || []).filter((ws) => ws.active);

            Object.keys(wsRefs.current).forEach((id) => {
                const exists = activeSockets.find((w) => w.id === id);
                const normalizedUrl = exists ? normalizeWebSocketUrl(exists.url) : "";
                if (!exists || !wsIntentsRef.current[id] || wsUrlsRef.current[id] !== normalizedUrl) {
                    wsRefs.current[id].close();
                    delete wsRefs.current[id];
                    delete wsUrlsRef.current[id];

                    setWsStatuses((prev) => {
                        const n = { ...prev };
                        delete n[id];
                        return n;
                    });

                    setWsConnecting((prev) => {
                        const n = { ...prev };
                        delete n[id];
                        return n;
                    });
                }
            });

            activeSockets.forEach((wsConfig) => {
                const retryAt = wsNextRetryAtRef.current[wsConfig.id] || 0;
                if (wsIntentsRef.current[wsConfig.id] && !wsRefs.current[wsConfig.id] && Date.now() >= retryAt) {
                    connectWs(wsConfig);
                }
            });
        };

        syncWebSockets();
        const interval = setInterval(syncWebSockets, 3000);

        return () => clearInterval(interval);
    }, [settings.websockets, connectWs]);

    const setWsEnabled = (id: string, enabled: boolean) => {
        const next = { ...wsIntentsRef.current, [id]: enabled };
        wsIntentsRef.current = next;
        if (enabled) {
            wsFailureCountRef.current[id] = 0;
            wsNextRetryAtRef.current[id] = 0;
            recordActiveTabHookSource({ kind: 'ws', id });
        } else if (wsRefs.current[id]) {
            wsRefs.current[id].close();
            delete wsRefs.current[id];
            delete wsUrlsRef.current[id];
        }
        setWsIntents(next);
    };

    const toggleWs = (id: string) => {
        setWsEnabled(id, !wsIntentsRef.current[id]);
    };

    const hari = useHari({
        enabled: !isMobileLayout,
        activeTab,
        isTextWorkspace: resolvedWorkspace === 'texthooker',
        onIncomingText: (text, furigana) => {
            recordActiveTabHookSource({ kind: 'hari' });
            handleNewText(text, false, true, furigana);
        },
        onUpdateTabHari: (tid, updater) => {
            setTabs((prev) => prev.map((t) => (t.id === tid ? updater(t) : t)));
        },
    });

    // The hooked game was closed: stop the reading timer.
    useHariAutoPause(hari.status, settings.autoPauseOnHariExit !== false, () => setIsPaused(true));
    // The Flow lookup window has no tab: hand it the screenshot window for "+ 📷" and the tab's Anki deck.
    usePublishFlowCaptureSource(resolveFlowCaptureSource(activeTab, hari.status));
    usePublishFlowOverlayTargetExe(activeTab?.hari?.enabled ? activeTab.hari.exePath : null);
    usePublishFlowAnkiDeck(activeTab?.ankiDeck);

    const flowTabContext = useMemo(() => {
        if (!flowOpen || !activeTab) return null;
        const allLines = activeTab.lines || [];
        const recentLines = allLines
            .slice(-250)
            .map((line) => removeGarbageTags(line || '').trim())
            .filter(Boolean);
        return {
            tabId: activeTab.id,
            tabUid: activeTab.uid || '',
            tabName: activeTab.name || '',
            ankiDeck: activeTab.ankiDeck || '',
            defaultAnkiDeck: settings.ankiDeck || '',
            hariState: hari.status.tabId === activeTab.id ? hari.status.state : 'disabled',
            hariExeName: hari.status.tabId === activeTab.id ? (hari.status.exeName || '') : '',
            boardNotes: activeTab.boardNotes || [],
            recentLines,
            totalLineCount: allLines.length,
            authorName: sharedReading.profile.name,
            authorColor: sharedReading.profile.color,
            aiReady,
        };
    }, [
        flowOpen,
        flowOverlaySyncNonce,
        activeTab,
        settings.ankiDeck,
        hari.status.tabId,
        hari.status.state,
        hari.status.exeName,
        sharedReading.profile.name,
        sharedReading.profile.color,
        aiReady,
    ]);
    usePublishFlowTabContext(flowOpen, flowTabContext);

    // Actions sent back from the in-game Flow overlay HUD (switch tab deck, edit board notes, open AI settings).
    useEffect(() => {
        if (isMobileLayout) return;
        let disposed = false;
        let stop: UnlistenFn | undefined;
        listen<
            | { type: 'set-tab-deck'; tabId: number; deck: string | null }
            | { type: 'upsert-board-note'; tabId: number; note: TabBoardNote }
            | { type: 'delete-board-note'; tabId: number; noteId: string }
            | { type: 'open-main'; openAiSettings?: boolean }
        >('setsuna://flow-action', ({ payload }) => {
            if (!payload || typeof payload !== 'object') return;
            if (payload.type === 'set-tab-deck') {
                const deck = typeof payload.deck === 'string' && payload.deck.trim() ? payload.deck.trim() : null;
                setTabs((prev) => prev.map((t) => (t.id === payload.tabId ? { ...t, ankiDeck: deck } : t)));
            } else if (payload.type === 'upsert-board-note') {
                sharedReading.upsertBoardNote(payload.tabId, payload.note);
            } else if (payload.type === 'delete-board-note') {
                sharedReading.deleteBoardNote(payload.tabId, payload.noteId);
            } else if (payload.type === 'open-main' && payload.openAiSettings) {
                openSettingsPanel('ai');
            }
        })
            .then((fn) => { if (disposed) fn(); else stop = fn; })
            .catch(() => {});
        return () => {
            disposed = true;
            stop?.();
        };
    }, [isMobileLayout, openSettingsPanel, sharedReading.upsertBoardNote, sharedReading.deleteBoardNote]);

    const openHariModal = useCallback((tabId?: number) => {
        setHariModalTabId(typeof tabId === 'number' ? tabId : activeTabIdRef.current);
    }, []);

    useEffect(() => {
        return () => {
            Object.values(wsRefs.current).forEach((ws) => ws.close());
            wsRefs.current = {};
            wsUrlsRef.current = {};
        };
    }, []);

    useEffect(() => {
        if (!settings.textSyncServerEnabled) {
            invoke("stop_text_sync_server").catch(() => {});
            return;
        }

        invoke("start_text_sync_server", {
            port: settings.textSyncServerPort || 48732,
            token: settings.textSyncServerToken || undefined,
        }).catch((error) => {
            console.warn("Text sync server start failed", error);
        });

        return () => {
            invoke("stop_text_sync_server").catch(() => {});
        };
    }, [settings.textSyncServerEnabled, settings.textSyncServerPort, settings.textSyncServerToken]);

    const textSyncRemoteSeqRef = useRef(0);
    const textSyncRemoteKeyRef = useRef("");
    const textSyncRemoteBusyRef = useRef(false);
    const textSyncLastPublishedStateRef = useRef("");
    const textSyncLastAppliedRemoteStateRef = useRef("");

    const applyTextSyncStatePayload = useCallback((payload: any) => {
        if (payload?.version !== 1 || !Array.isArray(payload.tabs)) return false;
        const remoteTabs = payload.tabs
            .map((tab: any) => trimTabForRuntime(tab))
            .filter((tab: any) => typeof tab?.id === "number" && Array.isArray(tab?.lines));
        if (remoteTabs.length === 0) return false;

        const remoteActive = remoteTabs.some((tab: Tab) => tab.id === payload.activeTabId)
            ? payload.activeTabId
            : remoteTabs[0].id;
        const remoteStateKey = contentFingerprint({
            version: 1,
            activeTabId: remoteActive,
            isPaused: Boolean(payload.isPaused),
            tabs: remoteTabs,
        });

        textSyncLastAppliedRemoteStateRef.current = remoteStateKey;
        textSyncLastPublishedStateRef.current = remoteStateKey;
        setTabs(remoteTabs);
        setActiveTabId(remoteActive);
        activeTabIdRef.current = remoteActive;
        setIsPaused(Boolean(payload.isPaused));
        nextTabId.current = Math.max(...remoteTabs.map((tab: Tab) => tab.id), 0) + 1;
        return true;
    }, []);

    const textSyncRuntimeTabs = runtimeTabs;

    const textSyncStatePayload = useMemo(() => {
        return {
            version: 1,
            activeTabId,
            isPaused,
            tabs: textSyncRuntimeTabs,
        };
    }, [activeTabId, isPaused, textSyncRuntimeTabs]);

    const textSyncStateKey = useMemo(() => contentFingerprint(textSyncStatePayload), [textSyncStatePayload]);

    const localSyncQueue = useRef(createLatestTaskQueue<Record<string, unknown>>(
        (args) => invoke('publish_text_sync_event', args),
        (error) => { console.warn('Text sync state publish failed', error); textSyncLastPublishedStateRef.current = ''; },
    ));
    const remoteSyncQueue = useRef(createLatestTaskQueue<Record<string, unknown>>(
        (args) => invoke('push_remote_text_sync_event', args),
    ));
    const cloudSyncQueue = useRef(createLatestTaskQueue<Record<string, unknown>>(
        (args) => invoke('push_text_sync_cloud_state', args),
    ));

    useEffect(() => {
        if (!settings.textSyncServerEnabled) return;
        if (textSyncStateKey === textSyncLastAppliedRemoteStateRef.current) return;
        if (textSyncStateKey === textSyncLastPublishedStateRef.current) return;

        const timer = window.setTimeout(() => {
            if (textSyncStateKey === textSyncLastAppliedRemoteStateRef.current) return;
            textSyncLastPublishedStateRef.current = textSyncStateKey;
            void localSyncQueue.current.push({
                kind: "state",
                payload: textSyncStatePayload,
            });
        }, 120);

        return () => window.clearTimeout(timer);
    }, [settings.textSyncServerEnabled, textSyncStateKey, textSyncStatePayload]);

    useEffect(() => {
        const url = settings.textSyncRemoteUrl?.trim() || "";
        const token = settings.textSyncRemoteToken?.trim() || "";
        if (!settings.textSyncRemoteEnabled || !url || !token) return;
        if (textSyncStateKey === textSyncLastAppliedRemoteStateRef.current) return;

        const timer = window.setTimeout(() => {
            if (textSyncStateKey === textSyncLastAppliedRemoteStateRef.current) return;
            void remoteSyncQueue.current.push({
                url,
                token,
                kind: "state",
                payload: textSyncStatePayload,
            });
        }, 180);

        return () => window.clearTimeout(timer);
    }, [
        settings.textSyncRemoteEnabled,
        settings.textSyncRemoteUrl,
        settings.textSyncRemoteToken,
        textSyncStateKey,
        textSyncStatePayload,
    ]);

    useEffect(() => {
        const url = settings.textSyncCloudUrl?.trim() || "";
        const deviceId = settings.textSyncDeviceId?.trim() || settings.textSyncServerToken?.trim() || "setsuna";
        if (!settings.textSyncCloudEnabled || !url) return;
        if (textSyncStateKey === textSyncLastAppliedRemoteStateRef.current) return;

        const timer = window.setTimeout(() => {
            if (textSyncStateKey === textSyncLastAppliedRemoteStateRef.current) return;
            void cloudSyncQueue.current.push({ url, deviceId, stateKey: textSyncStateKey, payload: textSyncStatePayload });
        }, 350);

        return () => window.clearTimeout(timer);
    }, [
        settings.textSyncCloudEnabled,
        settings.textSyncCloudUrl,
        settings.textSyncDeviceId,
        settings.textSyncServerToken,
        textSyncStateKey,
        textSyncStatePayload,
    ]);

    const textSyncCloudBusyRef = useRef(false);
    const textSyncCloudLastRemoteKeyRef = useRef("");

    useEffect(() => {
        const url = settings.textSyncCloudUrl?.trim() || "";
        const deviceId = settings.textSyncDeviceId?.trim() || settings.textSyncServerToken?.trim() || "setsuna";
        if (!settings.textSyncCloudEnabled || !url) return;

        const poll = async () => {
            if (textSyncCloudBusyRef.current) return;
            textSyncCloudBusyRef.current = true;
            try {
                const relay = await invoke<any>("pull_text_sync_cloud_state", { url });
                const remoteDevice = String(relay?.deviceId || "");
                const remoteKey = String(relay?.stateKey || "");
                if (!remoteKey || remoteDevice === deviceId || remoteKey === textSyncCloudLastRemoteKeyRef.current) return;
                textSyncCloudLastRemoteKeyRef.current = remoteKey;
                applyTextSyncStatePayload(relay.payload);
            } catch (error) {
                console.warn("Text sync cloud pull failed", error);
            } finally {
                textSyncCloudBusyRef.current = false;
            }
        };

        poll();
        const interval = window.setInterval(poll, 1200);
        return () => window.clearInterval(interval);
    }, [
        settings.textSyncCloudEnabled,
        settings.textSyncCloudUrl,
        settings.textSyncDeviceId,
        settings.textSyncServerToken,
        applyTextSyncStatePayload,
    ]);

    useEffect(() => {
        const url = settings.textSyncRemoteUrl?.trim() || "";
        const token = settings.textSyncRemoteToken?.trim() || "";
        const enabled = Boolean(settings.textSyncRemoteEnabled && url && token);
        const remoteKey = `${url}|${token}`;

        if (textSyncRemoteKeyRef.current !== remoteKey) {
            textSyncRemoteKeyRef.current = remoteKey;
            textSyncRemoteSeqRef.current = 0;
        }

        if (!enabled) return;

        const poll = async () => {
            if (textSyncRemoteBusyRef.current) return;
            textSyncRemoteBusyRef.current = true;
            try {
                const result = await invoke<{
                    ok: boolean;
                    seq: number;
                    lines: { seq: number; text: string; atMs: number; kind?: string; payload?: any }[];
                }>(
                    "poll_remote_text_sync",
                    { url, token, since: textSyncRemoteSeqRef.current }
                );
                if (typeof result.seq === "number") {
                    textSyncRemoteSeqRef.current = Math.max(textSyncRemoteSeqRef.current, result.seq);
                }
                for (const line of result.lines || []) {
                    textSyncRemoteSeqRef.current = Math.max(textSyncRemoteSeqRef.current, line.seq || 0);
                    if (line?.kind === "state" && line.payload?.version === 1 && Array.isArray(line.payload.tabs)) {
                        applyTextSyncStatePayload(line.payload);
                        continue;
                    }

                    if ((!line?.kind || line.kind === "line") && line?.text) {
                        handleNewText(line.text, false, false);
                    }
                }
            } catch (error) {
                console.warn("Remote text sync poll failed", error);
            } finally {
                textSyncRemoteBusyRef.current = false;
            }
        };

        poll();
        const interval = window.setInterval(poll, 350);
        return () => window.clearInterval(interval);
    }, [
        settings.textSyncRemoteEnabled,
        settings.textSyncRemoteUrl,
        settings.textSyncRemoteToken,
        applyTextSyncStatePayload,
        handleNewText,
    ]);

    useEffect(() => {
        let unlisten: UnlistenFn | undefined;
        listen("text_sync_remote_event", (event: any) => {
            const payload = event?.payload;
            if (payload?.kind === "state") {
                applyTextSyncStatePayload(payload.payload);
            } else if ((!payload?.kind || payload.kind === "line") && payload?.text) {
                handleNewText(payload.text, false, false);
            }
        }).then((fn) => {
            unlisten = fn;
        }).catch((error) => {
            console.warn("Text sync event listener failed", error);
        });

        return () => {
            if (unlisten) unlisten();
        };
    }, [applyTextSyncStatePayload, handleNewText]);

    const replaceLookupStack = useCallback((data: LookupData) => {
        setLookupStack([data]);
    }, []);

    const appendLookupStack = useCallback((data: LookupData) => {
        setLookupStack((prev) => [...prev, data]);
    }, []);

    const replaceLookupStackAt = useCallback((index: number, data: LookupData) => {
        setLookupStack((prev) => [...prev.slice(0, index + 1), data]);
    }, []);

    const sliceLookupStack = useCallback((index: number) => {
        setLookupStack((prev) => prev.slice(0, index + 1));
    }, []);

    const runLookupAt = useCallback((text: string, x: number, y: number, lookupMeta?: Partial<LookupData>) => {
        const lookupText = normalizeLookupText(text);
        if (!lookupText) return;
        invoke('lookup_word', { word: lookupText }).then(async (entries: any) => {
            const localEntries = entries || [];
            const allEntries = localEntries;
            if (allEntries.length > 0) {
                setLookupStack([{
                    rect: new DOMRect(x, y, 0, 0),
                    entries: allEntries,
                    word: lookupText,
                    sentence: lookupText,
                    ...lookupMeta,
                }]);
            }
        }).catch(() => {});
    }, []);

    const runSentenceTokenLookup = useCallback(async (word: string, sentence: string, cursor?: number, _boundaries?: number[], lemma?: string) => {
        const requestedWord = normalizeLookupText(word);
        if (!requestedWord) return null;
        const requestId = ++sentenceLookupRequestRef.current;
        // Keep the current sheet interactive until the replacement is ready. The
        // old close-first path left the token layer in a dead state on slower phones.
        setMobileLookupNotice('');
        const rect = new DOMRect(window.innerWidth / 2, Math.max(110, window.innerHeight * 0.3), 0, 0);
        try {
            let resolvedWord = requestedWord;
            let localEntries: DictEntry[] = [];
            let match = {
                start: Number.isFinite(cursor) ? Number(cursor) : 0,
                length: Array.from(requestedWord).length,
            };

            // Sentence scanning is authoritative. Like Yomitan, it starts at the
            // selected word boundary and tests progressively shorter source strings,
            // so a tokenizer hint such as 可愛 can still resolve 可愛がりたい -> 可愛がる.
            if (Number.isFinite(cursor) && sentence) {
                try {
                    type ScanResult = {
                        entries: DictEntry[];
                        start?: number;
                        end?: number;
                        match_start?: number;
                        match_len?: number;
                        word: string;
                    } | null;
                    const rawResult = await invoke<ScanResult>('scan_cursor', { sentence, cursor });
                    // Word boundaries (いた|いた, 春花|の) are handled by the
                    // backend scan itself, for every lookup surface.
                    const result = selectActiveLookupResult(rawResult, sentence, settings);
                    if (result) {
                        if (requestId !== sentenceLookupRequestRef.current) return null;
                        resolvedWord = normalizeLookupText(result.word) || requestedWord;
                        localEntries = Array.isArray(result.entries) ? result.entries : [];
                        const start = Number.isFinite(result.match_start)
                            ? Number(result.match_start)
                            : Number(result.start);
                        const length = Number.isFinite(result.match_len)
                            ? Number(result.match_len)
                            : Number(result.end) - start;
                        if (Number.isFinite(start) && Number.isFinite(length) && length > 0) {
                            match = { start, length };
                        }
                    }
                } catch {
                    // Direct lookup below remains useful for incomplete pasted text.
                }
            }

            if (localEntries.length === 0) {
                try {
                    const entries = await invoke<DictEntry[]>('lookup_word', { word: requestedWord });
                    if (requestId !== sentenceLookupRequestRef.current) return null;
                    localEntries = Array.isArray(entries) ? entries : [];
                    resolvedWord = requestedWord;
                } catch {
                    localEntries = [];
                }
            }

            let entries = localEntries;
            // The analyzer knows which word the tap is (いた -> verb いる), while
            // the dictionary ranks exact kana matches first (いた -> 板). When the
            // match is exactly the tapped word, entries for its lemma go first.
            const tappedLength = Array.from(normalizeLookupText(word)).length;
            if (lemma && lemma !== resolvedWord && match.start === cursor && match.length === tappedLength) {
                const forLemma = (entry: DictEntry) => entry.term === lemma || entry.reading === lemma;
                if (entries.some(forLemma)) {
                    entries = [...entries.filter(forLemma), ...entries.filter((entry) => !forLemma(entry))];
                }
            }
            if (requestId !== sentenceLookupRequestRef.current) return null;
            if (entries.length === 0) {
                setLookupStack([]);
                setMobileLookupNotice(settings.appLanguage === 'en'
                    ? `No dictionary entry for “${resolvedWord}”. Tap another block or import a larger dictionary.`
                    : `Для «${resolvedWord}» нет статьи. Нажми на соседний блок или импортируй более полный словарь.`);
                return null;
            }

            setMobileLookupNotice('');
            setLookupStack([{
                rect,
                entries,
                word: resolvedWord,
                sentence: sentence || resolvedWord,
                match: sentence ? match : undefined,
            }]);
            return match;
        } catch (error) {
            if (requestId !== sentenceLookupRequestRef.current) return null;
            console.warn('Sentence token lookup failed', error);
            setMobileLookupNotice(settings.appLanguage === 'en'
                ? 'Lookup failed. Check the dictionary database and try again.'
                : 'Лукап не сработал. Проверь базу словарей и попробуй ещё раз.');
            return null;
        }
    }, [settings]);

    useEffect(() => {
        const receiveOverlayLookup = (event: Event) => {
            const text = String((event as CustomEvent<unknown>).detail ?? '').trim();
            if (!text) return;
            runLookupAt(text, window.innerWidth / 2, Math.max(120, window.innerHeight * 0.3));
        };
        window.addEventListener('setsuna-mobile-lookup', receiveOverlayLookup);
        return () => window.removeEventListener('setsuna-mobile-lookup', receiveOverlayLookup);
    }, [runLookupAt]);

    if (!isAppLoaded) {
        return <StartupSplash />;
    }

    return (
        <div
            style={{
                display: 'flex',
                width: '100vw',
                height: '100vh',
                overflow: 'hidden',
                backgroundColor: 'var(--bg-main)',
            }}
            onClick={() => setLookupStack([])}
        >
            {splashPhase !== 'hidden' && <StartupSplash leaving={splashPhase === 'leaving'} />}
            <SetupWizard
                isOpen={!isMobileLayout && isFirstRunWizardOpen}
                onClose={closeFirstRunWizard}
                onImportYomitan={handleImportYomitanFromWizard}
                installedDictionariesCount={settings.dictionaries?.length || 0}
                ankiDeck={settings.ankiDeck}
                ankiModel={settings.ankiModel}
                settings={settings}
                onSettingsPatch={(patch) => setSettings((prev) => {
                    const next = { ...prev, ...patch };
                    try {
                        localStorage.setItem('txthk-settings', JSON.stringify(stripRemovedSettings({ ...next })));
                        if (patch.appLanguage === 'ru' || patch.appLanguage === 'en') {
                            localStorage.setItem(APP_LANGUAGE_STORAGE_KEY, patch.appLanguage);
                        }
                    } catch (error) {
                        console.warn('Failed to persist setup wizard settings', error);
                    }
                    return next;
                })}
                onAnkiDeckChange={(deck) => setSettings((prev) => ({ ...prev, ankiDeck: deck }))}
            />
            {isAppLoaded && resolvedWorkspace !== "hub" && (
                <OnboardingLayer mode={resolvedWorkspace} language={settings.appLanguage || "ru"} tips />
            )}
            {floatingBtn && lookupStack.length === 0 && (
                <button
                    onClick={(e) => {
                        e.stopPropagation();
                        runLookupAt(floatingBtn.text, floatingBtn.x, floatingBtn.y);
                        setFloatingBtn(null);
                        window.getSelection()?.removeAllRanges();
                    }}
                    style={{
                        position: 'absolute',
                        top: `${floatingBtn.y + 8}px`,
                        left: `${floatingBtn.x - 16}px`,
                        background: 'var(--accent-blue)',
                        color: '#fff',
                        border: 'none',
                        borderRadius: '50%',
                        width: '32px',
                        height: '32px',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        boxShadow: '0 4px 12px rgba(0,0,0,0.3)',
                        cursor: 'pointer',
                        zIndex: 10000,
                    }}
                >
                    <IconSearch />
                </button>
            )}

            <SearchBar
                isOpen={isSearchOpen}
                searchQuery={searchQuery}
                setSearchQuery={setSearchQuery}
                onClose={() => {
                    setIsSearchOpen(false);
                    setSearchQuery("");
                }}
                onNext={handleSearchNext}
                onPrev={handleSearchPrev}
                resultsLength={searchResults.length}
                currentIdx={currentSearchIdx}
                inputRef={searchInputRef}
                language={settings.appLanguage}
            />

            {isFlashing && (
                <div
                    style={{
                        position: 'absolute',
                        top: 0,
                        left: 0,
                        right: 0,
                        bottom: 0,
                        backgroundColor: 'rgba(100, 150, 255, 0.2)',
                        pointerEvents: 'none',
                        zIndex: 9999,
                        animation: 'flashAnim 0.3s ease-out forwards',
                    }}
                >
                    <style>{`@keyframes flashAnim { 0% { opacity: 1; } 100% { opacity: 0; } }`}</style>
                </div>
            )}

            <ImportProgressModal jsonProgress={jsonImportProgress} dictProgress={dictImportProgress} language={settings.appLanguage} />
            <ConfirmDialogModal dialog={confirmDialog} setDialog={setConfirmDialog} language={settings.appLanguage} />
            <NoticeModal notice={notice} setNotice={setNotice} language={settings.appLanguage} />

            <ExportModal
                isOpen={isExportModalOpen}
                onClose={() => setIsExportModalOpen(false)}
                fileName={exportFileName}
                setFileName={setExportFileName}
                tabs={tabs}
                selection={exportTabsSelection}
                setSelection={setExportTabsSelection}
                onExport={executeExport}
                language={settings.appLanguage}
            />

            {updateDialog && (
                <div
                    className="modal-overlay"
                    onClick={() => (updateDialog.kind !== 'available' || !updateDialog.busy) && setUpdateDialog(null)}
                    style={{
                        position: 'fixed',
                        inset: 0,
                        background: 'rgba(0, 0, 0, 0.55)',
                        zIndex: 13000,
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        padding: '24px',
                    }}
                >
                    <div
                        className="app-sheet"
                        onClick={(e) => e.stopPropagation()}
                        style={{
                            width: 'min(420px, 92vw)',
                            background: 'var(--bg-panel)',
                            border: '1px solid var(--border-main)',
                            borderRadius: '8px',
                            boxShadow: '0 24px 80px rgba(0,0,0,0.45)',
                            padding: '20px',
                            color: 'var(--text-main)',
                        }}
                    >
                        <div style={{ fontWeight: 800, marginBottom: 10 }}>
                            {updateDialog.kind === 'available'
                                ? (settings.appLanguage === 'en' ? 'Update available' : 'Есть обновление')
                                : updateDialog.kind === 'error'
                                    ? (settings.appLanguage === 'en' ? 'Update check failed' : 'Ошибка обновления')
                                    : (settings.appLanguage === 'en' ? 'No updates' : 'Обновлений нет')}
                        </div>
                        {updateDialog.kind === 'available' ? (
                            <>
                                <div style={{ color: 'var(--text-muted)', fontSize: 13, lineHeight: 1.5, marginBottom: 14 }}>
                                    {settings.appLanguage === 'en' ? 'A new Setsuna build is ready.' : 'Новая сборка Setsuna готова к установке.'}
                                    {updateDialog.update.version ? ` ${settings.appLanguage === 'en' ? 'Version' : 'Версия'} ${displayVersion(updateDialog.update.version, settings.appLanguage === 'en')}.` : ''}
                                </div>
                                {updateDialog.update.body && !updateDialog.busy && (
                                    <div style={{ maxHeight: 220, overflowY: 'auto', whiteSpace: 'pre-wrap', color: 'var(--text-muted)', background: 'var(--bg-side)', border: '1px solid var(--border-main)', borderRadius: 6, padding: 10, fontSize: 12, lineHeight: 1.5, marginBottom: 14 }}>
                                        {updateDialog.update.body}
                                    </div>
                                )}
                                {updateDialog.message && <div style={{ color: 'var(--text-muted)', fontSize: 12, marginBottom: 10 }}>{updateDialog.message}</div>}
                                {updateDialog.progress !== undefined && (
                                    <div style={{ height: 6, background: 'var(--bg-side)', borderRadius: 999, overflow: 'hidden', marginBottom: 14 }}>
                                        <div style={{ width: `${updateDialog.progress}%`, height: '100%', background: 'var(--accent-blue)' }} />
                                    </div>
                                )}
                                <div style={{ display: 'flex', justifyContent: 'flex-end', flexWrap: 'wrap', gap: 10 }}>
                                    <button className="btn-secondary" disabled={updateDialog.busy} onClick={skipCurrentUpdate} style={{ padding: '8px 12px', opacity: updateDialog.busy ? 0.55 : 1 }}>
                                        {settings.appLanguage === 'en' ? 'Skip this version' : 'Пропустить версию'}
                                    </button>
                                    <button className="btn-secondary" disabled={updateDialog.busy} onClick={() => setUpdateDialog(null)} style={{ padding: '8px 12px', opacity: updateDialog.busy ? 0.55 : 1 }}>
                                        {settings.appLanguage === 'en' ? 'Later' : 'Позже'}
                                    </button>
                                    <button className="btn-primary" disabled={updateDialog.busy} onClick={installUpdate} style={{ padding: '8px 12px', opacity: updateDialog.busy ? 0.7 : 1 }}>
                                        {updateDialog.busy
                                            ? (settings.appLanguage === 'en' ? 'Updating...' : 'Обновляю...')
                                            : (settings.appLanguage === 'en' ? 'Install and restart' : 'Установить и перезапустить')}
                                    </button>
                                </div>
                                {!updateDialog.busy && (
                                    <div style={{ color: 'var(--text-muted)', fontSize: 11, marginTop: 12 }}>
                                        {settings.appLanguage === 'en'
                                            ? `Installed: ${appVersionLabel(true)}`
                                            : `Установлено: ${appVersionLabel()}`}
                                    </div>
                                )}
                            </>
                        ) : (
                            <>
                                <div style={{ color: 'var(--text-muted)', fontSize: 13, lineHeight: 1.5, marginBottom: 14 }}>
                                    {updateDialog.message}
                                </div>
                                <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                                    <button className="btn-primary" onClick={() => setUpdateDialog(null)} style={{ padding: '8px 12px' }}>
                                        OK
                                    </button>
                                </div>
                            </>
                        )}
                    </div>
                </div>
            )}

            {(() => {
                const dialogTab = tabs.find((tab) => tab.id === sharedDialogTabId) || null;
                const endedTab = tabs.find((tab) => tab.id === endedPromptTabId) || null;
                return (
                    <>
                        <SharedReadingDialog
                            open={sharedDialogTabId !== null}
                            tab={dialogTab}
                            status={sharedDialogTabId !== null ? sharedReading.status[sharedDialogTabId] : undefined}
                            profile={sharedReading.profile}
                            en={settings.appLanguage === 'en'}
                            matchingSavedTab={findMatchingSavedTab(tabs, dialogTab)}
                            onUpdateProfile={sharedReading.updateProfile}
                            onStart={sharedReading.startHosting}
                            onStop={sharedReading.stopHosting}
                            onJoin={joinSharedRoom}
                            onKeep={sharedReading.keepCopy}
                            onMergeIntoSaved={(viewerId, targetId) => void handleMergeViewerIntoSaved(viewerId, targetId)}
                            onLeave={leaveSharedRoom}
                            onSetLocked={sharedReading.setRoomLocked}
                            onSetShareScreenshots={sharedReading.setShareScreenshots}
                            onKick={sharedReading.kickViewer}
                            onSetSyncTimer={sharedReading.setViewerSyncTimer}
                            onClose={() => setSharedDialogTabId(null)}
                        />
                        <SharedStreamEndedModal
                            viewerTab={endedTab && endedTab.shared?.role === 'viewer' ? endedTab : null}
                            matchingSavedTab={findMatchingSavedTab(tabs, endedTab)}
                            kickedReason={endedTab ? sharedReading.status[endedTab.id]?.kickedReason : undefined}
                            en={settings.appLanguage === 'en'}
                            onMergeIntoSaved={(viewerId, targetId) => void handleMergeViewerIntoSaved(viewerId, targetId)}
                            onKeepAsNew={(viewerId) => {
                                sharedReading.keepCopy(viewerId);
                                setEndedPromptTabId(null);
                            }}
                            onDiscard={(viewerId) => leaveSharedRoom(viewerId)}
                            onDismiss={() => setEndedPromptTabId(null)}
                        />
                    </>
                );
            })()}

            {!isMobileLayout && hariModalTabId !== null && (() => {
                const modalTab = tabs.find((item) => item.id === hariModalTabId) || activeTab;
                return (
                    <HariModal
                        open
                        onClose={() => setHariModalTabId(null)}
                        isEn={settings.appLanguage === 'en'}
                        tabId={modalTab?.id}
                        tabName={modalTab?.name || ''}
                        binding={modalTab?.hari}
                        captureSource={modalTab?.captureSource}
                        status={hari.status}
                        onSave={hari.saveTabHari}
                        onUpdateScripts={hari.updateScripts}
                        onClearLogs={hari.clearLogs}
                        autoSyncScripts={hari.autoSyncScripts}
                        onToggleAutoSyncScripts={hari.setAutoSyncScripts}
                        onCheckScriptsUpdate={hari.checkScriptsUpdate}
                        lastScriptsUpdate={hari.lastScriptsUpdate}
                        onDismissScriptsUpdate={hari.dismissScriptsUpdate}
                    />
                );
            })()}

            {isCaptureSourcePickerOpen && (
                <div
                    className="modal-overlay"
                    onClick={() => setIsCaptureSourcePickerOpen(false)}
                    style={{
                        position: 'fixed',
                        inset: 0,
                        background: 'rgba(0, 0, 0, 0.55)',
                        zIndex: 12000,
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        padding: '24px',
                    }}
                >
                    <div
                        className="app-sheet"
                        onClick={(e) => e.stopPropagation()}
                        style={{
                            width: 'min(760px, 96vw)',
                            maxHeight: '82vh',
                            background: 'var(--bg-panel)',
                            border: '1px solid var(--border-main)',
                            borderRadius: '8px',
                            boxShadow: '0 20px 60px rgba(0,0,0,0.45)',
                            display: 'flex',
                            flexDirection: 'column',
                            overflow: 'hidden',
                        }}
                    >
                        <div
                            style={{
                                padding: '16px 18px',
                                borderBottom: '1px solid var(--border-main)',
                                display: 'flex',
                                alignItems: 'center',
                                gap: '12px',
                            }}
                        >
                            <IconPin />
                            <div style={{ flex: 1, minWidth: 0 }}>
                                <div style={{ color: 'var(--text-main)', fontWeight: 700 }}>
                                    {t('capture.bindTitle', { tab: activeTab?.name || '' })}
                                </div>
                                <div
                                    style={{
                                        color: 'var(--text-muted)',
                                        fontSize: '12px',
                                        overflow: 'hidden',
                                        textOverflow: 'ellipsis',
                                        whiteSpace: 'nowrap',
                                    }}
                                >
                                    {captureRequestPending
                                        ? (settings.appLanguage === 'en'
                                            ? 'Pick the game window for the card screenshot. It is remembered for this tab.'
                                            : 'Выбери окно игры для скриншота карточки. Оно запомнится для этой вкладки.')
                                        : activeTab?.captureSource?.name
                                        ? t('capture.current', { source: activeTab.captureSource.name })
                                        : t('capture.notBound')}
                                </div>
                            </div>
                            <button className="modal-btn" onClick={refreshCaptureSources} style={{ background: 'var(--bg-side)', color: 'var(--text-main)', border: '1px solid var(--border-main)', borderRadius: '6px', padding: '8px 12px', cursor: 'pointer', font: 'inherit', fontSize: '12px' }}>
                                {isCaptureSourceLoading ? t('common.loading') : t('common.refresh')}
                            </button>
                            <button className="modal-btn" onClick={() => setIsCaptureSourcePickerOpen(false)} style={{ background: 'var(--bg-side)', color: 'var(--text-main)', border: '1px solid var(--border-main)', borderRadius: '6px', padding: '8px 12px', cursor: 'pointer', font: 'inherit', fontSize: '12px' }}>
                                {t('common.close')}
                            </button>
                        </div>

                        <div style={{ padding: '14px 18px 10px' }}>
                            <input
                                value={captureSourceSearch}
                                onChange={(e) => setCaptureSourceSearch(e.target.value)}
                                placeholder={t('capture.searchPlaceholder')}
                                style={{
                                    width: '100%',
                                    background: 'var(--bg-main)',
                                    color: 'var(--text-main)',
                                    border: '1px solid var(--border-main)',
                                    borderRadius: '6px',
                                    padding: '10px 12px',
                                    outline: 'none',
                                }}
                            />
                        </div>

                        <div style={{ padding: '0 18px 16px', overflowY: 'auto' }}>
                            {activeTab?.captureSource?.name && (
                                <button
                                    onClick={clearCaptureSourceForActiveTab}
                                    className="modal-btn"
                                    style={{ width: '100%', marginBottom: '10px', justifyContent: 'center', background: 'var(--bg-side)', color: 'var(--text-main)', border: '1px solid var(--border-main)', borderRadius: '6px', padding: '8px 12px', cursor: 'pointer', font: 'inherit', fontSize: '12px' }}
                                >
                                    {t('capture.useGlobal')}
                                </button>
                            )}

                            {filteredCaptureSources.length === 0 ? (
                                <div style={{ color: 'var(--text-muted)', padding: '20px 4px' }}>
                                    {isCaptureSourceLoading ? t('common.loading') : t('capture.empty')}
                                </div>
                            ) : (
                                <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                                    {filteredCaptureSources.map((source, index) => {
                                        const focused = Boolean(source.is_focused);
                                        const recent = Boolean(source.is_recent);
                                        const isRemote = source.sourceType === 'remote';
                                        const iconSrc = source.icon
                                            ? (source.icon.startsWith('data:') ? source.icon : `data:image/png;base64,${source.icon}`)
                                            : "";
                                        const hasWindow = Boolean(source.width || source.height);
                                        const primaryLabel = hasWindow && source.title
                                            ? source.title
                                            : source.process_name || source.app_name || source.title || source.path;
                                        const secondaryLabel = hasWindow && source.title
                                            ? [source.process_name || source.app_name, source.path].filter(Boolean).join(' · ')
                                            : source.title || source.path;
                                        return (
                                        <div
                                            key={`${source.pid || 'nopid'}-${source.title}-${index}`}
                                            onClick={() => bindCaptureSourceToActiveTab(source)}
                                            role="button"
                                            tabIndex={0}
                                            onKeyDown={(e) => {
                                                if (e.key === 'Enter' || e.key === ' ') bindCaptureSourceToActiveTab(source);
                                            }}
                                            style={{
                                                width: '100%',
                                                textAlign: 'left',
                                                background: 'var(--bg-side)',
                                                color: 'var(--text-main)',
                                                border: '1px solid var(--border-main)',
                                                borderRadius: '8px',
                                                padding: '10px 12px',
                                                display: 'grid',
                                                gridTemplateColumns: '32px 1fr auto',
                                                gap: '10px',
                                                alignItems: 'center',
                                                cursor: 'pointer',
                                                appearance: 'none',
                                                font: 'inherit',
                                            }}
                                        >
                                            <div
                                                style={{
                                                    width: '28px',
                                                    height: '28px',
                                                    borderRadius: '6px',
                                                    background: 'var(--bg-main)',
                                                    display: 'flex',
                                                    alignItems: 'center',
                                                    justifyContent: 'center',
                                                    overflow: 'hidden',
                                                }}
                                            >
                                                {iconSrc ? (
                                                    <img
                                                        src={iconSrc}
                                                        alt=""
                                                        style={{ width: '20px', height: '20px' }}
                                                    />
                                                ) : (
                                                    <IconPin />
                                                )}
                                            </div>
                                            <div style={{ minWidth: 0 }}>
                                                <div
                                                    style={{
                                                        fontWeight: 700,
                                                        overflow: 'hidden',
                                                        textOverflow: 'ellipsis',
                                                        whiteSpace: 'nowrap',
                                                    }}
                                                >
                                                    {primaryLabel}
                                                </div>
                                                <div
                                                    style={{
                                                        color: 'var(--text-muted)',
                                                        fontSize: '12px',
                                                        overflow: 'hidden',
                                                        textOverflow: 'ellipsis',
                                                        whiteSpace: 'nowrap',
                                                    }}
                                                >
                                                    {secondaryLabel}
                                                </div>
                                            </div>
                                            <div
                                                style={{
                                                    color: focused || recent || isRemote ? 'var(--accent-blue)' : 'var(--text-muted)',
                                                    fontSize: '12px',
                                                    whiteSpace: 'nowrap',
                                                }}
                                            >
                                                {isRemote ? 'LAN · ' : ''}
                                                {source.pid ? `PID ${source.pid}` : ''}
                                                {focused ? ` · ${t('capture.focused')}` : ''}
                                                {!focused && recent ? ` · ${t('capture.recent')}` : ''}
                                            </div>
                                        </div>
                                    )})}
                                </div>
                            )}
                        </div>
                    </div>
                </div>
            )}

            <input
                type="file"
                accept=".json,.epub"
                ref={fileInputRef}
                style={{ display: 'none' }}
                onChange={handleImportJson}
            />

            <div
                className="app-wrapper"
                style={{
                    flex: 1,
                    display: 'flex',
                    flexDirection: 'column',
                    minWidth: 0,
                    position: 'relative',
                    transform: 'translateZ(0)',
                    transition: 'all 0.3s cubic-bezier(0.4, 0, 0.2, 1)',
                }}
            >
                {resolvedWorkspace === "hub" ? (
                    <HomeScreen
                        language={settings.appLanguage}
                        wsConnected={Object.values(wsStatuses).some(Boolean)}
                        onTextHooker={openTextHookerWorkspace}
                        onEpub={openEpubWorkspace}
                        onPlayer={openPlayerWorkspace}
                        onAnki={() => isMobileLayout ? openMobileSettingsPanel('anki') : openSettingsPanel('anki-cards')}
                        onSettings={() => isMobileLayout ? openMobileSettingsPanel('') : openSettingsPanel()}
                    />
                ) : resolvedWorkspace === "epub" ? (
                    <EpubWorkspace
                        books={tabs.filter((tab) => tab.mode === "epub")}
                        activeBookTab={activeTab?.mode === "epub" ? activeTab : null}
                        settings={settings}
                        isMobile={isMobileLayout}
                        lookupOpen={lookupStack.length > 0}
                        onCloseLookup={closeLookupStack}
                        escMenuBlocked={isSettingsOpen || Boolean(updateDialog) || Boolean(confirmDialog) || Boolean(catalogPrompt)}
                        onHome={() => setActiveWorkspace("hub")}
                        onSettings={() => isMobileLayout ? openMobileSettingsPanel('reader') : openSettingsPanel("epub-reader")}
                        onOpenFile={openEpubFilePicker}
                        onImportFolder={!isMobileLayout ? openEpubFolderPicker : undefined}
                        onImportBackup={handleImportEpubBackup}
                        onSelectBook={handleSelectEpubBook}
                        onRemoveBook={handleRemoveEpubBook}
                        onRemoveBooks={handleRemoveEpubBooks}
                        onPatchBooks={handleEpubPatchBooks}
                        onUpdateBookMeta={handleEpubUpdateMeta}
                        onUpdateMangaMeta={handleMangaUpdateMeta}
                        onMangaScreenshot={setMangaAnkiScreenshot}
                        onProgressChange={handleEpubProgress}
                        onChangeBookOrientation={handleEpubOrientationChange}
                        onChangeBookBookmarks={handleEpubBookmarksChange}
                        onChangeBookHighlights={handleEpubHighlightsChange}
                        onChangeBookNotes={handleEpubNotesChange}
                        onChangeReadingPoint={handleEpubReadingPointChange}
                        onRecordReadingStats={handleEpubRecordStats}
                        onResetStats={handleResetEpubStats}
                        onUpdateSettings={(patch) => setSettings((prev) => ({ ...prev, ...patch }))}
                        onLookupToken={isMobileLayout ? runSentenceTokenLookup : undefined}
                        resumePromptBookId={epubResumePromptId}
                        onDismissResumePrompt={() => setEpubResumePromptId(null)}
                        catalogPrompt={catalogPrompt}
                        onDismissCatalogPrompt={() => setCatalogPrompt(null)}
                        syncStatus={epubSync.status}
                        lastSyncedAt={epubSync.lastSyncedAt}
                        syncError={epubSync.error}
                        downloadingBookId={epubSync.downloadingBookId}
                        onSyncNow={() => void epubSync.syncNow({ forcePush: true })}
                        onConvertMangaToCbz={!isMobileLayout ? handleConvertMangaToCbz : undefined}
                        onOpenCloudSettings={() => isMobileLayout ? openMobileSettingsPanel('drive') : openSettingsPanel("cloud-drive")}
                        onImportStarterBook={(path) => importEpubPath(path)}
                    />
                ) : resolvedWorkspace === "player" ? (
                    <PlayerWorkspace
                        language={settings.appLanguage}
                        settings={settings}
                        lookupOpen={lookupStack.length > 0}
                        onCloseLookup={closeLookupStack}
                        escMenuBlocked={isSettingsOpen || Boolean(confirmDialog) || Boolean(updateDialog)}
                        onHome={() => setActiveWorkspace("hub")}
                        onSettings={() => isMobileLayout ? openMobileSettingsPanel('player') : openSettingsPanel('player-main')}
                        onUpdateSettings={(patch) => setSettings((prev) => ({ ...prev, ...patch }))}
                        onDeckChange={(deck) => setSettings((prev) => ({ ...prev, playerAnkiDeck: deck || undefined }))}
                        shortcutsBlocked={isSettingsOpen || lookupStack.length > 0 || Boolean(confirmDialog) || Boolean(updateDialog)}
                    />
                ) : isMobileLayout ? (
                    <MobileLayout
                        tabs={textHookerTabs}
                        activeTab={activeTabForDisplay}
                        activeTabId={activeTabId}
                        switchTab={switchTab}
                        addNewTab={addNewTab}
                        closeTab={closeTabById}
                        settings={settings}
                        isPaused={isPaused}
                        setIsPaused={setIsPaused}
                        deleteLine={deleteLine}
                        editLine={editLine}
                        searchQuery={searchQuery}
                        searchResults={searchResults}
                        currentSearchIdx={currentSearchIdx}
                        searchTrigger={searchTrigger}
                        onSubmitText={(text: string) => handleNewText(text, true)}
                        onLookupText={(text: string) => runLookupAt(text, window.innerWidth / 2, Math.max(120, window.innerHeight * 0.35))}
                        onLookupSentenceToken={runSentenceTokenLookup}
                        updateSettings={setSettings}
                        setTabs={setTabs}
                        syncDictionaries={syncDictionaries}
                        runDictImport={runDictImport}
                        setConfirmDialog={setConfirmDialog}
                        openImport={handleOpenImport}
                        clearAll={clearAll}
                        openSettings={() => openSettingsPanel()}
                        wsStatuses={wsStatuses}
                        wsConnecting={wsConnecting}
                        wsIntents={wsIntents}
                        toggleWs={toggleWs}
                        setWsEnabled={setWsEnabled}
                        lookupOpen={lookupStack.length > 0}
                        onCloseLookup={() => setLookupStack([])}
                        lookupNotice={mobileLookupNotice}
                        settingsRequest={mobileSettingsRequest}
                        epubBooks={tabs.filter((tab) => tab.mode === "epub")}
                        onOpenEpubFile={openEpubFilePicker}
                        onSelectEpubBook={handleSelectEpubBook}
                        onRemoveEpubBook={handleRemoveEpubBook}
                        onRemoveEpubBooks={handleRemoveEpubBooks}
                        onPatchEpubBooks={handleEpubPatchBooks}
                        onUpdateEpubMeta={handleEpubUpdateMeta}
                        onUpdateMangaMeta={handleMangaUpdateMeta}
                        onMangaScreenshot={setMangaAnkiScreenshot}
                        onEpubProgress={handleEpubProgress}
                        onEpubOrientationChange={handleEpubOrientationChange}
                        onEpubBookmarksChange={handleEpubBookmarksChange}
                        onEpubHighlightsChange={handleEpubHighlightsChange}
                        onEpubNotesChange={handleEpubNotesChange}
                        onEpubReadingPointChange={handleEpubReadingPointChange}
                        onEpubRecordStats={handleEpubRecordStats}
                        onResetEpubStats={handleResetEpubStats}
                        onImportEpubBackup={handleImportEpubBackup}
                        epubSyncStatus={epubSync.status}
                        epubLastSyncedAt={epubSync.lastSyncedAt}
                        epubSyncError={epubSync.error}
                        epubDownloadingBookId={epubSync.downloadingBookId}
                        onEpubSyncNow={() => void epubSync.syncNow({ forcePush: true })}
                        onOpenCloudSettings={() => openMobileSettingsPanel('drive')}
                        onHome={() => setActiveWorkspace("hub")}
                        onCloseMobileSettings={handleCloseMobileSettings}
                        openSharedReading={openSharedReading}
                        sharedStatus={sharedReading.status}
                        viewerActivity={sharedReading.viewerActivity}
                        matchingSavedSharedTabName={activeTab?.shared ? (findMatchingSavedTab(tabs, activeTab)?.name || null) : null}
                        onMergeSharedIntoSaved={activeTab?.shared ? ((viewerTabId: number) => {
                            const vt = tabs.find((tab) => tab.id === viewerTabId);
                            const matching = vt ? findMatchingSavedTab(tabs, vt) : null;
                            if (matching) void handleMergeViewerIntoSaved(viewerTabId, matching.id);
                        }) : undefined}
                        onToggleSharedWait={(tabId: number) => sharedReading.toggleViewerWait(tabId)}
                        onToggleSharedSyncTimer={(tabId: number) => {
                            const target = tabs.find((tab) => tab.id === tabId);
                            sharedReading.setViewerSyncTimer(tabId, target?.shared?.syncTimer === false);
                        }}
                        onKeepSharedCopy={(tabId: number) => sharedReading.keepCopy(tabId)}
                        onStopSharedReading={(tabId: number) => leaveSharedRoom(tabId)}
                        onJumpToSharedLine={jumpToSharedLine}
                        onDismissSharedSpotlight={(tabId: number) => sharedReading.dismissSpotlight(tabId)}
                        onSpotlightLine={activeTab?.shared && !activeTab.shared.ended ? (lineIdx: number, text: string) => sharedReading.sendSpotlight(activeTab.id, lineIdx, text) : undefined}
                        spotlightLineIndex={activeTab?.shared ? (sharedReading.status[activeTab.id]?.spotlight?.lineIndex ?? null) : null}
                        spotlightAuthor={activeTab?.shared && sharedReading.status[activeTab.id]?.spotlight ? {
                            name: sharedReading.status[activeTab.id]!.spotlight!.byName,
                            color: sharedReading.status[activeTab.id]!.spotlight!.byColor,
                        } : null}
                        scrollToLineRequest={sharedScrollReq}
                        onUserManualTimerToggle={() => {
                            if (activeTab?.shared?.role === 'viewer' && !activeTab.shared.ended && activeTab.shared.syncTimer !== false) {
                                sharedReading.setViewerSyncTimer(activeTab.id, false);
                            }
                        }}
                        onOpenSearch={() => {
                            setIsSearchOpen(true);
                            setTimeout(() => searchInputRef.current?.focus(), 100);
                        }}
                        onArchiveTab={(id: number) => {
                            const visibleTextTabs = tabs.filter((tab) => !tab.archived && (!tab.mode || tab.mode === 'text'));
                            if (visibleTextTabs.length <= 1) return;
                            setTabs((prev) => prev.map((tab) => (tab.id === id ? { ...tab, archived: true } : tab)));
                            if (activeTabIdRef.current === id) {
                                const next = visibleTextTabs.find((tab) => tab.id !== id) || visibleTextTabs[0];
                                if (next) switchTab(next.id);
                            }
                        }}
                        onUnarchiveTab={(id: number) => setTabs((prev) => prev.map((tab) => (tab.id === id ? { ...tab, archived: false } : tab)))}
                        onCycleTabStatus={(id: number) => {
                            const order: NonNullable<Tab['status']>[] = ['planned', 'reading', 'paused', 'completed'];
                            setTabs((prev) => prev.map((tab) => {
                                if (tab.id !== id) return tab;
                                const currentIndex = Math.max(0, order.indexOf(tab.status || 'planned'));
                                return { ...tab, status: order[(currentIndex + 1) % order.length] };
                            }));
                        }}
                        onRenameTab={(id: number, name: string) => setTabs((prev) => prev.map((tab) => (tab.id === id ? { ...tab, name: name.trim() || tab.name } : tab)))}
                        onImportJsonFile={handleImportJson}
                        onOpenPlayerWorkspace={openPlayerWorkspace}
                        onCheckForUpdates={checkForUpdates}
                        updateChecking={isCheckingUpdate}
                        tabSubView={activeTab ? (subViewByTab[activeTab.id] || 'text') : 'text'}
                        onSetTabSubView={(next: TabSubView) => {
                            if (!activeTab) return;
                            setSubViewByTab((prev) => ({ ...prev, [activeTab.id]: next }));
                            if (next === 'board') {
                                setBoardUnreadByTab((prev) => (prev[activeTab.id] ? { ...prev, [activeTab.id]: false } : prev));
                            }
                        }}
                        boardUnread={Boolean(activeTab && boardUnreadByTab[activeTab.id])}
                        sharedProfile={sharedReading.profile}
                        onUpdateSharedProfile={sharedReading.updateProfile}
                        onUpsertBoardNote={sharedReading.upsertBoardNote}
                        onDeleteBoardNote={sharedReading.deleteBoardNote}
                        tabSync={tabSync}
                    />
                ) : (
                <>
                <TopBar
                    tabs={textHookerTabs}
                    activeTabId={activeTabId}
                    switchTab={switchTab}
                    editingTabId={editingTabId}
                    setEditingTabId={setEditingTabId}
                    setTabs={setTabs}
                    closeTab={closeTab}
                    archiveTab={archiveTab}
                    cycleTabStatus={cycleTabStatus}
                    addNewTab={addNewTab}
                    settings={{ ...settings, websockets: settings.websockets?.filter((w) => w.active) }}
                    wsStatuses={wsStatuses}
                    wsConnecting={wsConnecting}
                    wsIntents={wsIntents}
                    toggleWs={toggleWs}
                    textSyncServerEnabled={settings.textSyncServerEnabled}
                    textSyncRemoteEnabled={settings.textSyncRemoteEnabled}
                    textSyncRemoteConfigured={Boolean(settings.textSyncRemoteUrl?.trim() && settings.textSyncRemoteToken?.trim())}
                    textSyncCloudEnabled={settings.textSyncCloudEnabled}
                    textSyncCloudConfigured={Boolean(settings.textSyncCloudUrl?.trim())}
                    toggleTextSyncRemote={() => {
                        if (settings.textSyncCloudUrl?.trim()) {
                            setSettings({ ...settings, textSyncCloudEnabled: !settings.textSyncCloudEnabled });
                        } else if (settings.textSyncRemoteUrl?.trim() && settings.textSyncRemoteToken?.trim()) {
                            setSettings({ ...settings, textSyncRemoteEnabled: !settings.textSyncRemoteEnabled });
                        } else {
                            openSettingsPanel('text-src');
                        }
                    }}
                    openTextSyncSettings={() => openSettingsPanel('text-src')}
                    useClipboard={settings.useClipboard}
                    toggleClipboard={() => {
                        const nextVal = !settings.useClipboard;
                        if (nextVal) recordActiveTabHookSource({ kind: 'clipboard' });
                        setSettings({ ...settings, useClipboard: nextVal });
                    }}
                    hariStatus={hari.status}
                    openHariModal={openHariModal}
                    toggleHari={() => {
                        const toggled = hari.toggleActiveTabHari();
                        if (!toggled) openHariModal(activeTab?.id);
                    }}
                    openSearch={() => {
                        setIsSearchOpen(true);
                        setTimeout(() => searchInputRef.current?.focus(), 100);
                    }}
                    openImport={handleOpenImport}
                    openExport={openExportModal}
                    activeTab={activeTab}
                    openCaptureSourcePicker={openCaptureSourcePicker}
                    openSharedReading={openSharedReading}
                    sharedStatus={sharedReading.status}
                    openJlModeWindow={openJlModeWindow}
                    flowOpen={flowOpen}
                    toggleFlow={() => {
                        if (flowOpen) invoke("close_jl_mode_window").catch(() => {});
                        else openJlModeWindow();
                    }}
                    aiAvailable={aiReady && !isMobileLayout}
                    tabSync={tabSync}
                    openCloudSettings={() => openSettingsPanel('cloud-main')}
                    aiOpen={aiPanelOpen}
                    toggleAi={() => (aiPanelOpen ? setAiPanelOpen(false) : openAiPanel())}
                    clearAll={clearAll}
                    openHome={() => setActiveWorkspace("hub")}
                    openSettings={() => openSettingsPanel()}
                    tabSubView={activeTab ? (subViewByTab[activeTab.id] || 'text') : 'text'}
                    onToggleBoard={() => {
                        if (!activeTab) return;
                        const cur = subViewByTab[activeTab.id] || 'text';
                        const next: TabSubView = cur === 'board' ? 'text' : 'board';
                        setSubViewByTab((prev) => ({ ...prev, [activeTab.id]: next }));
                        if (next === 'board') {
                            setBoardUnreadByTab((prev) => (prev[activeTab.id] ? { ...prev, [activeTab.id]: false } : prev));
                        }
                    }}
                    boardCount={activeTab?.boardNotes?.length || 0}
                    boardUnread={Boolean(activeTab && boardUnreadByTab[activeTab.id])}
                    lookupOpen={lookupStack.length > 0}
                    closeLookup={closeLookupStack}
                    escMenuBlocked={isSearchOpen || isSettingsOpen || isCaptureSourcePickerOpen || hariModalTabId !== null || Boolean(updateDialog)}
                />

                <div className="reader-row">
                <div className="reader-stage">
                {activeTab?.shared && (() => {
                    const matching = findMatchingSavedTab(tabs, activeTab);
                    return (
                        <SharedReadingBar
                            tab={activeTab}
                            status={sharedReading.status[activeTab.id]}
                            viewerActivity={sharedReading.viewerActivity[activeTab.id] || 'reading'}
                            en={settings.appLanguage === 'en'}
                            matchingSavedTabName={matching?.name || null}
                            onMergeIntoSaved={matching ? () => void handleMergeViewerIntoSaved(activeTab.id, matching.id) : undefined}
                            onOpenDialog={() => openSharedReading(activeTab.id)}
                            onToggleWait={() => sharedReading.toggleViewerWait(activeTab.id)}
                            onToggleSyncTimer={() => sharedReading.setViewerSyncTimer(activeTab.id, activeTab.shared?.syncTimer === false)}
                            onKeepCopy={() => sharedReading.keepCopy(activeTab.id)}
                            onLeave={() => leaveSharedRoom(activeTab.id)}
                            onJumpToLine={jumpToSharedLine}
                            onDismissSpotlight={() => sharedReading.dismissSpotlight(activeTab.id)}
                        />
                    );
                })()}
                <main ref={mainContentRef} className="main-content" style={{ flex: 1, minHeight: 0, overflow: 'hidden' }}>
                    {activeTab && (subViewByTab[activeTab.id] || 'text') === 'board' ? (
                        <TabBoardView
                            tab={activeTab}
                            isEn={settings.appLanguage === 'en'}
                            profile={sharedReading.profile}
                            sharedStatus={sharedReading.status[activeTab.id]}
                            onUpdateProfile={sharedReading.updateProfile}
                            onUpsertNote={sharedReading.upsertBoardNote}
                            onDeleteNote={sharedReading.deleteBoardNote}
                            onSwitchToText={() => setSubViewByTab((prev) => ({ ...prev, [activeTab.id]: 'text' }))}
                        />
                    ) : (
                    <TextContainer
                        contentKey={activeTab?.id ?? activeTabId}
                        lines={activeTab?.lines || EMPTY_LINES}
                        lineFurigana={activeTab?.lineFurigana || []}
                        onDelete={deleteLine}
                        onEdit={editLine}
                        furiganaMode="none"
                        autoScrollOffset={settings?.autoScrollOffset ?? 80}
                        searchQuery={searchQuery}
                        activeSearchLineIdx={searchResults[currentSearchIdx]?.lineIdx ?? -1}
                        searchTrigger={searchTrigger}
                        panelPosition="top-right"
                        language={settings.appLanguage}
                        textOrientation={settings.textOrientation}
                        onExplainLines={aiReady && settings.aiLineButtons !== false ? explainLinesWithAi : undefined}
                        readOnly={isTabLocked(activeTab)}
                        onSpotlightLine={activeTab?.shared && !activeTab.shared.ended ? (lineIdx: number, text: string) => sharedReading.sendSpotlight(activeTab.id, lineIdx, text) : undefined}
                        spotlightLineIndex={activeTab?.shared ? (sharedReading.status[activeTab.id]?.spotlight?.lineIndex ?? null) : null}
                        spotlightAuthor={activeTab?.shared && sharedReading.status[activeTab.id]?.spotlight ? {
                            name: sharedReading.status[activeTab.id]!.spotlight!.byName,
                            color: sharedReading.status[activeTab.id]!.spotlight!.byColor,
                        } : null}
                        scrollToLineRequest={sharedScrollReq}
                        onLookupToken={touchActive ? runSentenceTokenLookup : undefined}
                        lookupActive={touchActive && lookupStack.length > 0}
                    />
                    )}
                </main>

                <StatsPanel
                    isPaused={isPaused}
                    onTogglePause={() => {
                        if (activeTab?.shared?.role === 'viewer' && !activeTab.shared.ended && activeTab.shared.syncTimer !== false) {
                            sharedReading.setViewerSyncTimer(activeTab.id, false);
                        }
                        setIsPaused(!isPaused);
                    }}
                    stats={activeTabForDisplay?.stats || defaultStats}
                    speedSamples={activeTab?.speedSamples || []}
                    position="top-right" /* the docked bottom bar was removed; the floating panel is the only layout */
                    speedMetric={settings.speedMetric}
                    speedTimeframe={settings.speedTimeframe}
                    lookupHotkey={settings.lookupHotkey}
                    language={settings.appLanguage}
                    textOrientation={settings.textOrientation}
                    tabId={activeTab?.id ?? null}
                    tabName={activeTab?.name || ''}
                />
                </div>
                {aiPanelMounted && (
                    <AiPanel
                        open={aiPanelOpen}
                        settings={settings}
                        request={aiRequest}
                        activeTabId={activeTab?.id ?? null}
                        activeTabName={activeTab?.name || ''}
                        onClose={() => setAiPanelOpen(false)}
                    />
                )}
                </div>
                </>
                )}

                <SettingsModal
                    isOpen={isSettingsOpen}
                    onClose={() => {
                        setIsSettingsOpen(false);
                        setSettingsInitialSection(null);
                    }}
                    settings={settings}
                    onSettingsChange={setSettings}
                    tabs={textHookerTabs}
                    setTabs={setTabs}
                    syncDictionaries={syncDictionaries}
                    runDictImport={runDictImport}
                    onResetSettings={handleResetSettings}
                    onClearLookup={() => setLookupStack([])}
                    onCheckForUpdates={checkForUpdates}
                    updateChecking={isCheckingUpdate}
                    initialSection={settingsInitialSection}
                    tabSync={tabSync}
                />

                <TabSyncConflictModal
                    open={tabSync.conflictModalOpen}
                    conflicts={tabSync.conflicts}
                    resolving={tabSync.resolvingConflicts}
                    language={settings.appLanguage === 'en' ? 'en' : 'ru'}
                    onResolve={tabSync.resolveConflicts}
                    onClose={() => tabSync.setConflictModalOpen(false)}
                />

                <TabSyncSnapshotsModal
                    open={tabSync.snapshotsModalOpen}
                    language={settings.appLanguage === 'en' ? 'en' : 'ru'}
                    listSnapshots={tabSync.listSnapshots}
                    restoreSnapshot={tabSync.restoreSnapshot}
                    deleteSnapshot={tabSync.deleteSnapshot}
                    onClose={() => tabSync.setSnapshotsModalOpen(false)}
                />

                {resolvedWorkspace !== "hub" && (
                    <LookupSurface
                        mode="internal"
                        stack={lookupStack}
                        onAppend={appendLookupStack}
                        onReplace={replaceLookupStack}
                        onReplaceAt={replaceLookupStackAt}
                        onSlice={sliceLookupStack}
                        settings={settings}
                        captureSource={resolvedWorkspace === "texthooker" ? (activeTab?.captureSource || null) : null}
                        screenshotSource={
                            resolvedWorkspace === "epub" && mangaAnkiScreenshot
                                ? { kind: "region", dataUrl: mangaAnkiScreenshot }
                                : resolvedWorkspace === "texthooker" && activeTab?.shared?.role === "viewer" && !activeTab.shared.ended && sharedReading.status[activeTab.id]?.shareScreenshots
                                  ? {
                                        kind: "callback",
                                        capture: () => sharedReading.requestScreenshot(activeTab.id),
                                        unavailableMessage: settings.appLanguage === "en"
                                            ? "Could not capture the game window from the host."
                                            : "Не удалось получить скриншот игры от хоста.",
                                    }
                                  : undefined
                        }
                        ankiDeck={resolvedWorkspace === "player" ? (settings.playerAnkiDeck || settings.ankiDeck)
                            : (resolvedWorkspace === "texthooker" || resolvedWorkspace === "epub") ? (activeTab?.ankiDeck || settings.ankiDeck) : settings.ankiDeck}
                        onClose={() => setLookupStack([])}
                        onSentenceLookup={isMobileLayout || touchActive ? runSentenceTokenLookup : undefined}
                        verticalContext={(isMobileLayout || touchActive) && (
                            resolvedWorkspace === "epub" && activeTab?.mode === "epub"
                                ? resolveEpubOrientation(
                                    activeTab.epub?.language || "en",
                                    settings.epubTextOrientation,
                                    activeTab.epub?.defaultVertical,
                                    activeTab.epub?.orientation,
                                ) === "vertical"
                                : settings.textOrientation === "vertical"
                        )}
                    />
                )}
            </div>
            {touchActive && !isMobileLayout && mobileLookupNotice && (
                <div className="touch-lookup-notice" role="status">{mobileLookupNotice}</div>
            )}
            {touchActive && !isMobileLayout && resolvedWorkspace === "epub" && lookupStack.length === 0 && !isSettingsOpen && (
                <TouchMenuButton language={settings.appLanguage === 'en' ? 'en' : 'ru'} />
            )}

        </div>
    );
}
