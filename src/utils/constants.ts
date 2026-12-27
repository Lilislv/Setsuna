import { AppSettings } from "../components/SettingsModal";
import type { TabShare } from "./sharedReading";
import type { BookFileExt, EpubBookNote, EpubHighlight, EpubReadingPoint } from "../features/epub/epubModel";
import type { HariBinding, TabHookSource } from "../features/hari/hariTypes";
import type { TabBoardNote } from "../features/board/boardTypes";

export interface TabStats { chars: number; words: number; sentences: number; time: number; }
export interface ReadingSpeedSample {
    at: number;
    chars: number;
    words: number;
    sentences: number;
    time: number;
}
export interface CaptureSourceBinding {
    name: string;
    active: boolean;
    icon?: string;
    path?: string;
    pid?: number;
    sourceType?: 'local' | 'remote';
    remoteUrl?: string;
    remoteToken?: string;
}
export interface EpubBookmark {
    id: string;
    label: string;
    chapterIndex: number;
    chapterTitle?: string;
    paragraphIndex: number;
    excerpt: string;
    createdAt: number;
}
export type EpubManualStatus = 'unread' | 'reading' | 'planned' | 'on-hold' | 'completed' | 'dropped';

export interface EpubBookData {
    title: string;
    author?: string;
    series?: string;
    seriesPosition?: number | null;
    tags?: string[];
    shelves?: string[];
    manualStatus?: EpubManualStatus;
    coverBlurred?: boolean;
    totalChars?: number;
    addedAt?: number;
    path?: string;
    language?: 'ja' | 'en';
    defaultVertical?: boolean;
    orientation?: 'auto' | 'horizontal' | 'vertical';
    chapterIndex?: number;
    chapterOffset?: number;
    chapterCount?: number;
    tocCount?: number;
    countedThrough?: string;
    bookmarks?: EpubBookmark[];
    highlights?: EpubHighlight[];
    notes?: EpubBookNote[];
    readingPoint?: EpubReadingPoint | null;
    driveFileId?: string;
    format?: 'book' | 'manga';
    fileExt?: BookFileExt | 'cbz' | 'zip' | 'mokuro' | 'manga-dir';
    hasMokuro?: boolean;
    fileRevision?: number;
    coverThumb?: string;
    cloudOnly?: boolean;
    syncUpdatedAt?: number;
    lastOpenedAt?: number;
    lines: string[];
    html?: string;
    blocks?: EpubContentBlock[];
    chapters?: EpubChapter[];
    progress: number;
}
export type EpubContentBlock =
    | { type: 'text'; text: string; html?: string; id?: string; href?: string }
    | { type: 'image'; src: string; alt?: string; id?: string };
export interface EpubChapter {
    id: string;
    href: string;
    title?: string | null;
    html: string;
    css?: string;
    text?: string;
    body_class?: string | null;
    html_class?: string | null;
}
export interface Tab {
    id: number;
    /** Stable unique ID across renames, archives and shared reading sessions. */
    uid?: string;
    name: string;
    lines: string[];
    /** Optional furigana markup/tokens supplied by a WebSocket source, aligned with lines. */
    lineFurigana?: unknown[];
    stats: TabStats;
    status?: 'planned' | 'reading' | 'paused' | 'completed';
    archived?: boolean;
    speedSamples?: ReadingSpeedSample[];
    captureSource?: CaptureSourceBinding | null;
    ankiDeck?: string | null;
    /** Contextual per-tab Hari (針) direct VN hooker binding (exe + script). */
    hari?: HariBinding | null;
    /** Last hook source used on this tab — shown in the top bar instead of a global primary WS. */
    lastHookSource?: TabHookSource | null;
    mode?: 'text' | 'epub' | 'player';
    readerProgress?: number;
    epub?: EpubBookData;
    /** Total number of lines, including ones not loaded into memory yet. */
    lineCount?: number;
    /** True while `lines` holds only the cached tail and the full history is still on disk. */
    historyTail?: boolean;
    /** Host tab UID remembered on saved viewer copies so later streams can update this tab. */
    sharedOriginUid?: string;
    /** Shared reading: this tab is broadcast to a room (host) or follows one (viewer). */
    shared?: TabShare;
    /** Per-tab grammar & important notes board (persisted and synced live in shared reading). */
    boardNotes?: TabBoardNote[];
}

/** Tabs that take no new text and can't be edited: archived ones and the ones following a room. */
export const isTabLocked = (tab: Tab | null | undefined) => Boolean(tab?.archived || tab?.shared?.role === 'viewer');
export const defaultStats: TabStats = { chars: 0, words: 0, sentences: 0, time: 0 };
export const EMPTY_LINES: string[] = [];

export const DEFAULT_SETTINGS: AppSettings = {
    useClipboard: true,
    panelPosition: 'top-right', speedMetric: 'chars', speedTimeframe: 'minute',
    autoPauseOnIdle: false,
    autoPauseIdleMinutes: 5,
    allowManualPaste: true, allowManualPasteDuringPause: true,
    lookupHotkey: 'Shift',
    lookupScale: 1.0, 
    lookupFontSize: 14, 
    lookupTagFontSize: 11, 
    lookupWidth: 380,
    lookupShowTags: true,
    lookupShowAudio: true,
    globalLookupEnabled: false,
    globalLookupRestoreClipboard: true,
    globalLookupUseSelection: true,
    globalLookupAutoClose: true,
    globalLiveScanEnabled: true,
    globalLiveScanModifier: 'Shift+KeyZ',
    globalLookupShortcut: 'Alt+Q',
    hookProcesses: [], 
    ankiDeck: '', ankiModel: '',
    ankiDeckMode: 'shared',
    ankiGlobalDeck: '',
    ankiFieldWord: '', ankiFieldReading: '', ankiFieldMeaning: '', ankiFieldSentence: '', ankiFieldSentenceFurigana: '', ankiFieldDict: '',
    ankiFieldAudio: '', ankiFieldPitch: '', ankiFieldFreq: '', ankiFieldScreenshot: '',
    ankiShowButtonNormal: true, ankiShowButtonScreenshot: true,
    ankiWarnMissingAudio: true,
    dictionaries: [], autoPlayAudio: true, syncPin: '',
    tabAutoSync: false, tabAutoSyncDailyBackup: true, tabSyncDeviceName: '',
    remoteCaptureAgentUrl: '', remoteCaptureAgentToken: '', localCaptureAgentToken: '',
    textSyncServerEnabled: false,
    textSyncServerPort: 48732,
    textSyncServerToken: '',
    textSyncDeviceId: '',
    textSyncCloudEnabled: false,
    textSyncCloudUrl: '',
    accountApiBaseUrl: 'https://setsunalookup.ru/api',
    accountEmail: '',
    accountAccessToken: '',
    accountUserId: '',
    accountDeviceName: '',
    textSyncRemoteEnabled: false,
    textSyncRemoteUrl: '',
    textSyncRemoteToken: '',
    ankiColorNew: '#4CAF50', ankiColorOther: '#4fa6ff', ankiColorSame: '#ff4444',
    ankiAllowDuplicatesOther: true, ankiAllowDuplicatesSame: false,
    fontSize: 26, fontFamily: "'Noto Serif JP', 'Yu Mincho', 'YuMincho', 'Hiragino Mincho ProN', 'BIZ UDPMincho', 'Meiryo', serif", customFontFamily: '', customFontData: '', customFontPath: '', customFontName: '', furiganaMode: 'none',
    textOrientation: 'horizontal',
    jlModeFontSize: 42,
    jlModeFontFamily: "'Noto Serif JP', 'Yu Mincho', 'YuMincho', 'Hiragino Mincho ProN', 'BIZ UDPMincho', 'Meiryo', serif",
    jlModeOpacity: 72,
    jlModeTextColor: '#f4f4f4',
    jlModeBackgroundColor: '#050505',
    jlModeBorderColor: '#5f5f5f',
    jlModeAlwaysOnTop: true,
    jlModeShowControls: true,
    jlModePadding: 18,
    jlModeLookupOnClick: true,
    jlModeLookupTrigger: 'click',
    jlModeHoverDelay: 90,
    jlModeLookupMode: 'scan',
    jlModeScanDelay: 200,
    aiEnabled: false,
    aiLineButtons: true,
    aiLanguage: 'ru',
    aiSourceLanguage: 'auto',
    aiDetail: 'detailed',
    aiCustomPrompt: '',
    aiProvider: 'openrouter',
    aiModels: {},
    aiBaseUrl: '',
    jlModeBacklogCapacity: 300,
    jlModeHideLookupOnNewText: true,
    mobileOverlayEnabled: false,
    mobileOverlayFontSize: 22,
    mobileOverlayFontFamily: 'serif',
    mobileOverlayLineHeight: 1.2,
    mobileOverlayOpacity: 88,
    mobileOverlayTextColor: '#ffffff',
    mobileOverlayBackgroundColor: '#15181d',
    mobileOverlayBorderColor: '#56606d',
    mobileOverlayWidth: 320,
    mobileOverlayHeight: 160,
    mobileOverlayPadding: 12,
    mobileOverlayLookupHeight: 220,
    mobileOverlayLocked: false,
    mobileOverlayToolbarExpanded: false,
    jlModeAutoLookupFirstWord: false,
    epubFontSize: 21,
    epubFontFamily: "'Noto Serif JP', 'Yu Mincho', 'YuMincho', 'Hiragino Mincho ProN', 'BIZ UDPMincho', 'Meiryo', serif",
    epubTheme: 'app',
    epubReadingMode: 'paged',
    epubTextOrientation: 'auto',
    epubMaxWidth: 1040,
    epubLineHeight: 1.65,
    epubParagraphSpacing: 14,
    epubParagraphSpacingJa: 2,
    epubPagePadding: 24,
    epubShowImages: true,
    epubBlurImages: false,
    epubBlurImagesMode: 'off',
    epubFuriganaMode: 'show',
    epubJustify: false,
    epubPrettyWrap: true,
    epubVerticalGrid: false,
    epubTextIndent: 'auto',
    epubAutoscrollSpeed: 38,
    epubAutoSync: true,
    epubSyncUploadFiles: true,
    epubVolumeKeyPaging: true,
    epubEinkMode: false,
    epubImageMaxWidth: 720,
    playerRewindSeconds: 2,
    playerArrowSeekMode: 'seconds',
    playerSubtitleStep: 0.1,
    playerMiningReplayOnMine: true,
    playerCardFormat: "video",
    playerVideoQuality: 'balanced',
    playerMiningUseClipForAnki: true,
    playerPauseOnHover: false,
    playerSubsVisibility: 'always',
    playerBlurTranslation: false,
    playerAutoPauseResumeMode: 'manual',
    playerAutoPauseFixedSec: 2.5,
    playerAutoPauseCharMs: 160,
    playerSkipMinGap: 1.5,
    playerSubtitleRegexFilter: '',
    playerClipPadStart: 0.5,
    playerClipPadEnd: 0.5,
    playerSubFontSize: 26,
    playerSubBottomOffset: 22,
    playerSubBgOpacity: 76,
    playerKeyPlayPause: 'Space',
    playerKeyBack: 'ArrowLeft',
    playerKeyForward: 'ArrowRight',
    playerKeyMine: 'm',
    playerKeyUpdateLast: 'u',
    playerKeyReplayCue: 'r',
    playerKeyCopySub: 'c',
    playerKeyOffsetMinus: '[',
    playerKeyOffsetPlus: ']',
    discordEnabled: false,
    discordClientId: '1498569429045215302',
    discordShowTab: true,
    discordShowChars: true,
    discordShowWords: true,
    discordShowSentences: true,
    discordShowStats: true,
    discordShowProgress: true,
    discordShowPaused: true,
    discordShowTimer: true,
    discordShowSpeed: true,
    discordTitleInMemberList: true,
    discordShowButtons: false,
    discordTextActivityType: 'playing',
    discordTextStatus: 'reading',
    discordCustomTextStatus: '',
    discordLargeImage: 'setsuna',
    discordSmallImage: '',
    discordButtonLabel: 'Setsuna',
    discordButtonUrl: 'https://github.com/Lilislv/Setsuna',
    discordSecondButtonLabel: '',
    discordSecondButtonUrl: '',
    topbarShowClipboard: true,
    topbarShowWebSockets: true,
    topbarShowSync: true,
    topbarShowCapture: true,
    topbarShowJl: true,
    topbarShowSearch: true,
    topbarShowImport: true,
    topbarShowExport: true,
    updateAutoCheck: true,
    updateChannel: 'stable',
    appLanguage: 'ru',
    touchMode: 'auto',
    autoScrollOffset: 80,
    theme: 'dark',
    replacements: [], removeWhitespace: false, requireJapanese: false, ignoreDuplicates: true,
    enableTextCleaner: true,
    websocketAutoConnect: false,
    primaryWebSocketId: 'default',
    websockets: [{ id: 'default', name: 'TextHooker', url: 'ws://localhost:9002', active: true }]
};

export const themes = {
    dark: { '--bg-main': '#1a1a1a', '--bg-topbar': '#141414', '--bg-panel': '#252526', '--bg-side': '#202020', '--text-main': '#d1d1d1', '--text-muted': '#888888', '--border-main': '#3a3a3a', '--border-subtle': '#333333', '--hover-bg': 'rgba(255,255,255,0.05)', '--overlay-bg': 'rgba(0,0,0,0.8)', '--accent-blue': '#4fa6ff' },
    light: { '--bg-main': '#f5f5f5', '--bg-topbar': '#e0e0e0', '--bg-panel': '#ffffff', '--bg-side': '#e8ecef', '--text-main': '#222222', '--text-muted': '#666666', '--border-main': '#cccccc', '--border-subtle': '#bbbbbb', '--hover-bg': 'rgba(0,0,0,0.05)', '--overlay-bg': 'rgba(255,255,255,0.7)', '--accent-blue': '#0066cc' },
    amoled: { '--bg-main': '#000000', '--bg-topbar': '#000000', '--bg-panel': '#0a0a0a', '--bg-side': '#050505', '--text-main': '#e0e0e0', '--text-muted': '#777777', '--border-main': '#1a1a1a', '--border-subtle': '#111111', '--hover-bg': 'rgba(255,255,255,0.08)', '--overlay-bg': 'rgba(0,0,0,0.9)', '--accent-blue': '#4fa6ff' }
};
