import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { invoke } from "@tauri-apps/api/core";
import { emit, listen } from "@tauri-apps/api/event";
import type { AppSettings } from "./components/SettingsModal";
import type { DictEntry } from "./components/Lookuper";
import {
    charAt,
    lookupSpan,
    ocrHitAt,
    rangeBoxes,
    readOverlayMode,
    readPersistedOverlayAi,
    resolveEffectiveOverlayHotkey,
    resolveOverlayTabKey,
    rowBoxes,
    saveOverlayMode,
    savePersistedOverlayAi,
    type Box,
    type OverlayChar,
    type OverlayMode,
    type OverlayView,
} from "./features/flow-overlay/overlayModel";
import FlowOverlayHud, { type FlowOverlayStats, type OverlayAiMsg } from "./features/flow-overlay/FlowOverlayHud";
import { useFlowAnkiDeck, useFlowCaptureSource, useFlowTabContext } from "./utils/flowCaptureSource";
import { disableNativeContextMenu } from "./utils/nativeContextMenu";
import "./styles/design.css";
import "./styles/motion.css";
import "./App.css";
import "./flow-overlay.css";

disableNativeContextMenu();

type CursorLookupResult = { entries: DictEntry[]; match_start: number; match_len: number; word: string };
type Notice = "waiting" | "placed" | "missed" | "ocr_no_jp";
type HitTarget = { kind: "hook"; text: string; chars: OverlayChar[]; index: number } | { kind: "ocr"; lineIndex: number; text: string; chars: OverlayChar[]; index: number };

const SETTINGS_KEY = "txthk-settings";
const NOTICE_MS = 5500;
const EMPTY: OverlayView = { status: "off", text: "", chars: [], hotkey: false };

const readSettings = (): AppSettings => {
    try {
        return JSON.parse(localStorage.getItem(SETTINGS_KEY) || "{}") as AppSettings;
    } catch {
        return {} as AppSettings;
    }
};

function FlowOverlay() {
    const [view, setView] = useState<OverlayView>(EMPTY);
    const [mode, setMode] = useState<OverlayMode>(readOverlayMode);
    const [settings, setSettings] = useState<AppSettings>(readSettings);
    const [marks, setMarks] = useState<Box[]>([]);
    const [marksIsOcr, setMarksIsOcr] = useState(false);
    const [hoveredOcrLine, setHoveredOcrLine] = useState<number | null>(null);
    const [overText, setOverText] = useState(false);
    const [notice, setNotice] = useState<Notice | null>(null);
    const [hudOpen, setHudOpen] = useState(false);
    const [stats, setStats] = useState<FlowOverlayStats | null>(null);
    const [timerPaused, setTimerPaused] = useState(true);
    const [aiMessagesByTab, setAiMessagesByTab] = useState<Record<string, OverlayAiMsg[]>>({});

    const captureSource = useFlowCaptureSource();
    const [tabAnkiDeck, syncTabAnkiDeck] = useFlowAnkiDeck();
    const [tabContext, syncTabContext] = useFlowTabContext();

    useEffect(() => {
        document.documentElement.setAttribute("data-theme", settings.theme || "dark");
    }, [settings.theme]);

    const noticeRef = useRef<HTMLDivElement>(null);
    const ocrPillRef = useRef<HTMLDivElement>(null);
    const viewRef = useRef(view);
    const hudOpenRef = useRef(hudOpen);
    const marksIsOcrRef = useRef(marksIsOcr);
    hudOpenRef.current = hudOpen;
    marksIsOcrRef.current = marksIsOcr;

    // What this session already told, so that notices do not come with every line.
    const told = useRef({ waiting: false, placed: false, missed: 0, ocrNoJp: false });
    const serial = useRef(0);
    const shownFor = useRef("");
    const hoverTimer = useRef(0);
    const english = settings.appLanguage === "en";
    const L = (en: string, ru: string) => (english ? en : ru);
    const ratio = window.devicePixelRatio || 1;
    const hotkeyLabel = view.hotkeyLabel || resolveEffectiveOverlayHotkey(mode, view.gameName).hotkey;
    const activeTabKey = resolveOverlayTabKey(tabContext?.tabUid, tabContext?.tabId);
    const activeAiMessages = aiMessagesByTab[activeTabKey] ?? readPersistedOverlayAi(activeTabKey, tabContext?.tabId);
    const effectiveAnkiDeck = tabAnkiDeck || tabContext?.ankiDeck || settings.ankiDeck || "";

    const zones = useMemo(
        () => (mode.showZones && !hudOpen && view.status === "placed" ? rowBoxes(view.chars) : []),
        [mode.showZones, hudOpen, view.status, view.chars],
    );

    const ocrZones = useMemo(() => {
        if (hudOpen || !view.ocrActive || !view.ocrLines?.length) return [] as Array<{ lineIndex: number; box: Box }>;
        const out: Array<{ lineIndex: number; box: Box }> = [];
        view.ocrLines.forEach((line, lineIndex) => {
            if (!mode.ocrShowZones && hoveredOcrLine !== lineIndex) return;
            for (const box of rowBoxes(line.chars)) {
                out.push({ lineIndex, box });
            }
        });
        return out;
    }, [hudOpen, view.ocrActive, view.ocrLines, mode.ocrShowZones, hoveredOcrLine]);

    const dropLookup = useCallback(() => {
        serial.current += 1;
        shownFor.current = "";
        window.clearTimeout(hoverTimer.current);
        setMarks([]);
        setMarksIsOcr(false);
        void invoke("flow_overlay_hold", { hold: false }).catch(() => {});
    }, []);

    const hideLookup = useCallback(() => {
        dropLookup();
        void invoke("hide_jl_lookup_window").catch(() => {});
    }, [dropLookup]);

    const updateMode = useCallback((patch: Partial<OverlayMode>) => {
        setMode(saveOverlayMode(patch));
    }, []);

    const updateSetting = useCallback((patch: Partial<AppSettings>) => {
        setSettings((current) => {
            const next = { ...current, ...patch };
            try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(next)); } catch { /* ignore */ }
            return next;
        });
    }, []);

    const ackHudClearedAfterPaint = useCallback(() => {
        window.requestAnimationFrame(() => {
            window.requestAnimationFrame(() => {
                if (!hudOpenRef.current) {
                    void invoke("flow_overlay_hud_cleared").catch(() => {});
                }
            });
        });
    }, []);

    useEffect(() => {
        const apply = (next: OverlayView) => {
            const newLine = next.text !== viewRef.current.text;
            viewRef.current = next;
            setView(next);
            const said = told.current;
            if (!hudOpenRef.current) {
                if (next.ocrWarning === "no_japanese" && !said.ocrNoJp) {
                    said.ocrNoJp = true;
                    setNotice("ocr_no_jp");
                } else if (next.status === "waiting" && !said.waiting) {
                    said.waiting = true;
                    setNotice("waiting");
                } else if (next.status === "placed") {
                    const first = !said.placed;
                    said.missed = 0;
                    setNotice((current) => (first || current === "placed" ? "placed" : null));
                    said.placed = true;
                    // The first search in a big dictionary reads it from the disk: do it before the first click.
                    if (first) void invoke("scan_cursor", { sentence: next.text, cursor: next.chars[0]?.[0] ?? 0 }).catch(() => {});
                } else if (next.status === "missed") {
                    // One missed line is a menu or a skipped page; two in a row need a word.
                    said.missed += 1;
                    if (said.missed === 2 || !said.placed) setNotice("missed");
                }
            }
            if (newLine && !marksIsOcrRef.current && readSettings().jlModeHideLookupOnNewText !== false) hideLookup();
        };
        const stops: Array<() => void> = [];
        let disposed = false;
        const on = <T,>(event: string, run: (payload: T) => void) =>
            void listen<T>(event, ({ payload }) => run(payload)).then((stop) => { if (disposed) stop(); else stops.push(stop); });

        on<OverlayView>("flow_overlay_view", apply);
        on<boolean>("flow_overlay_active", (active) => {
            told.current = { waiting: false, placed: false, missed: 0, ocrNoJp: false };
            setNotice(null);
            setHudOpen(false);
            setHoveredOcrLine(null);
            dropLookup();
            if (active) {
                setMode(readOverlayMode());
                setSettings(readSettings());
                syncTabAnkiDeck();
                syncTabContext();
            } else {
                viewRef.current = EMPTY;
                setView(EMPTY);
            }
        });
        on<boolean>("flow_overlay_hud", (open) => {
            const isOpen = open === true;
            hudOpenRef.current = isOpen;
            setHudOpen(isOpen);
            if (isOpen) {
                setNotice(null);
                setMarks([]);
                setMode(readOverlayMode());
                setSettings(readSettings());
                syncTabAnkiDeck();
                syncTabContext();
            } else {
                // Wait for two painted frames so WebView2 commits a clean transparent
                // frame before Rust restores the clickable text-row window region.
                ackHudClearedAfterPaint();
            }
        });
        on<FlowOverlayStats>("flow_stats", (payload) => setStats(payload));
        on<boolean>("flow_timer_state", (paused) => setTimerPaused(Boolean(paused)));
        on("jl_lookup_hidden", dropLookup);

        invoke<OverlayView>("flow_overlay_view")
            .then((current) => { if (!disposed && current && viewRef.current === EMPTY) apply(current); })
            .catch(() => {});
        invoke<boolean>("get_flow_timer_state")
            .then((paused) => { if (!disposed) setTimerPaused(Boolean(paused)); })
            .catch(() => {});

        const onStorage = (event: StorageEvent) => {
            if (event.key === null || event.key === SETTINGS_KEY) setSettings(readSettings());
            if (event.key === null || event.key === "setsuna-flow-overlay") setMode(readOverlayMode());
        };
        window.addEventListener("storage", onStorage);

        return () => {
            disposed = true;
            stops.forEach((stop) => stop());
            window.removeEventListener("storage", onStorage);
        };
    }, [ackHudClearedAfterPaint, dropLookup, hideLookup, syncTabAnkiDeck, syncTabContext]);

    useEffect(() => {
        if (!notice || hudOpen) return;
        const timer = window.setTimeout(() => setNotice(null), NOTICE_MS);
        return () => window.clearTimeout(timer);
    }, [notice, hudOpen]);

    // The window is cut to the text: the notice & OCR status pill have to be let through as well.
    useLayoutEffect(() => {
        const rect = notice && !hudOpen ? noticeRef.current?.getBoundingClientRect() : null;
        const area = rect ? [rect.x, rect.y, rect.width, rect.height].map((value) => Math.round(value * window.devicePixelRatio)) : null;
        void invoke("flow_overlay_notice", { area }).catch(() => {});
    }, [notice, hudOpen, view.status, hotkeyLabel]);

    const showOcrPill = !hudOpen && mode.ocrEnabled && (
        Boolean(view.ocrLoading)
        || Boolean(view.ocrActive && view.ocrScanning)
        || Boolean(view.ocrActive && view.ocrWarning)
    );

    useLayoutEffect(() => {
        const rect = showOcrPill ? ocrPillRef.current?.getBoundingClientRect() : null;
        const area = rect ? [rect.x, rect.y, rect.width, rect.height].map((value) => Math.round(value * window.devicePixelRatio)) : null;
        void invoke("flow_overlay_ocr_badge", { area }).catch(() => {});
    }, [showOcrPill, view.ocrLoading, view.ocrScanning, view.ocrWarning, view.ocrLines?.length]);

    const lookUp = useCallback(async (target: HitTarget, hold: boolean) => {
        const { text, chars, index } = target;
        const isOcr = target.kind === "ocr";
        const mine = ++serial.current;
        // Lookup-only: OCR hits query the dictionary and open jl_lookup directly
        // without ever being sent to tab history or reading stats.
        const result = await invoke<CursorLookupResult>("scan_cursor", { sentence: text, cursor: index }).catch(() => null);
        if (mine !== serial.current) return;
        if (!isOcr && text !== viewRef.current.text) return;
        if (!result?.entries?.length || !result.word) {
            if (hold) hideLookup();
            return;
        }
        const key = `${target.kind}|${text}|${result.match_start}|${result.match_len}`;
        if (key === shownFor.current) return;
        const boxes = rangeBoxes(chars, result.match_start, result.match_len);
        const scale = window.devicePixelRatio || 1;
        const span = lookupSpan(chars, boxes, window.innerHeight * scale);
        await invoke("show_jl_lookup_window", {
            payload: { entries: result.entries, word: result.word, sentence: text, source: "internal" },
            anchor: {
                x: window.screenX + (boxes[0]?.x ?? 0) / scale,
                top: window.screenY + span.top / scale,
                bottom: window.screenY + span.bottom / scale,
            },
        });
        if (mine !== serial.current) return;
        shownFor.current = key;
        setMarks(boxes);
        setMarksIsOcr(isOcr);
        if (hold) void invoke("flow_overlay_hold", { hold: true }).catch(() => {});
    }, [hideLookup]);

    const hitAt = (event: React.MouseEvent): HitTarget | null => {
        const scale = window.devicePixelRatio || 1;
        const x = event.clientX * scale;
        const y = event.clientY * scale;
        const current = viewRef.current;
        const hookIndex = charAt(current.chars, x, y);
        if (hookIndex !== null) {
            return { kind: "hook", text: current.text, chars: current.chars, index: hookIndex };
        }
        const ocrHit = ocrHitAt(current.ocrLines, x, y);
        if (ocrHit) {
            return { kind: "ocr", lineIndex: ocrHit.lineIndex, text: ocrHit.line.text, chars: ocrHit.line.chars, index: ocrHit.charIndex };
        }
        return null;
    };

    const onMove = (event: React.PointerEvent) => {
        if (hudOpenRef.current) return;
        const hit = hitAt(event);
        setOverText(hit !== null);
        setHoveredOcrLine(hit?.kind === "ocr" ? hit.lineIndex : null);
        window.clearTimeout(hoverTimer.current);
        if (!hit || event.pointerType !== "mouse" || !readOverlayMode().hover) return;
        const delay = Math.min(1000, Math.max(0, Number(readSettings().jlModeScanDelay ?? 200)));
        hoverTimer.current = window.setTimeout(() => void lookUp(hit, false), delay);
    };

    const forward = (event: React.MouseEvent, wheel: number | null) => {
        if (hudOpenRef.current) return;
        const scale = window.devicePixelRatio || 1;
        hideLookup();
        void invoke("flow_overlay_forward", { x: Math.round(event.clientX * scale), y: Math.round(event.clientY * scale), wheel }).catch(() => {});
    };

    const openHud = () => {
        setNotice(null);
        void invoke("flow_overlay_set_hud", { open: true, focusGame: false }).catch(() => {});
    };

    const closeHud = () => {
        void invoke("flow_overlay_set_hud", { open: false, focusGame: true }).catch(() => {});
    };

    const toggleTimer = () => {
        const optimistic = !timerPaused;
        setTimerPaused(optimistic);
        void invoke<boolean>("toggle_flow_timer")
            .then(setTimerPaused)
            .catch(() => setTimerPaused(!optimistic));
    };

    const rescanScreen = () => {
        void invoke("flow_overlay_rescan").catch(() => {});
        closeHud();
    };

    const switchToUsualWindow = () => {
        void invoke("flow_overlay_stop", { showFlow: true }).catch(() => {});
    };

    const showMainWindow = (openAiSettings?: boolean) => {
        void invoke("flow_overlay_show_main").catch(() => {});
        if (openAiSettings) {
            void emit("setsuna://flow-action", { type: "open-main", openAiSettings: true });
        }
    };

    const closeFlow = () => {
        void invoke("close_jl_mode_window").catch(() => {});
    };

    return (
        <div
            className={`fo-root${!hudOpen && overText ? " is-text" : ""}`}
            onPointerMove={onMove}
            onPointerLeave={() => {
                window.clearTimeout(hoverTimer.current);
                setHoveredOcrLine(null);
            }}
            onPointerDown={(event) => { if (!hudOpen && event.button === 2) forward(event, null); }}
            onClick={(event) => {
                if (hudOpen) return;
                window.clearTimeout(hoverTimer.current);
                const hit = hitAt(event);
                if (!hit) hideLookup();
                else void lookUp(hit, true);
            }}
            onWheel={(event) => { if (!hudOpen) forward(event, event.deltaY > 0 ? -120 : 120); }}
        >
            {zones.map((box) => (
                <i
                    key={`z-${box.x}|${box.y}`}
                    className="fo-zone"
                    style={{ left: box.x / ratio, top: box.y / ratio, width: box.width / ratio, height: box.height / ratio }}
                />
            ))}
            {ocrZones.map(({ lineIndex, box }, idx) => (
                <i
                    key={`ocr-${lineIndex}-${idx}-${box.x}|${box.y}`}
                    className={`fo-ocr-zone${hoveredOcrLine === lineIndex ? " is-hovered" : ""}`}
                    style={{ left: box.x / ratio, top: box.y / ratio, width: box.width / ratio, height: box.height / ratio }}
                />
            ))}
            {!hudOpen && marks.map((box) => (
                <i
                    key={`${box.x}|${box.y}`}
                    className={`fo-mark${marksIsOcr ? " is-ocr" : ""}`}
                    style={{ left: box.x / ratio, top: box.y / ratio, width: box.width / ratio, height: box.height / ratio }}
                />
            ))}
            {showOcrPill && (
                <div
                    ref={ocrPillRef}
                    className={`fo-ocr-pill${view.ocrWarning ? " is-warn" : ""}`}
                    role="status"
                    onClick={(event) => { event.stopPropagation(); openHud(); }}
                    onPointerDown={(event) => event.stopPropagation()}
                    onWheel={(event) => event.stopPropagation()}
                >
                    <span className="fo-ocr-pill-dot" aria-hidden="true" />
                    <span>
                        {view.ocrLoading
                            ? L("OCR: loading GPU model…", "OCR: загрузка модели…")
                            : view.ocrScanning
                                ? L("OCR: scanning screen…", "OCR: сканирование…")
                                : view.ocrWarning === "no_japanese"
                                    ? L("OCR: Japanese engine missing", "OCR: нет японского движка")
                                    : `OCR: ${view.ocrWarning}`}
                    </span>
                </div>
            )}
            {!hudOpen && notice && (
                <div ref={noticeRef} className="fo-notice" role="status" onClick={(event) => event.stopPropagation()} onPointerDown={(event) => event.stopPropagation()} onWheel={(event) => event.stopPropagation()}>
                    <span className="fo-notice-badge" aria-hidden="true">刹</span>
                    <div className="fo-notice-copy">
                        <strong>
                            {notice === "waiting" && L("Setsuna Flow is active", "Setsuna Flow активен")}
                            {notice === "placed" && L("Flow locked onto game text", "Flow лёг на текст игры")}
                            {notice === "missed" && L("Could not find this line on screen", "Flow не видит строку на экране")}
                            {notice === "ocr_no_jp" && L("Japanese Windows OCR pack not installed", "Не установлен японский пакет Windows OCR")}
                        </strong>
                        <span>
                            {notice === "waiting" && L("Waiting for a line from the hook.", "Жду реплику из хука.")}
                            {notice === "placed" && L("Click any word to look it up.", "Кликни по любому слову.")}
                            {notice === "missed" && L("Try re-scanning or switch to the usual window.", "Открой оверлей для перескана или обычного окна.")}
                            {notice === "ocr_no_jp" && L("Open Overlay → ⚙ Flow to install it (~15 MB).", "Открой Оверлей → ⚙ Flow, чтобы поставить его (~15 МБ).")}
                            {" · "}
                            {L(`${hotkeyLabel} — overlay`, `${hotkeyLabel} — оверлей`)}
                        </span>
                    </div>
                    <button type="button" className="is-accent" onClick={openHud}>
                        {L("Overlay", "Оверлей")} <kbd>{hotkeyLabel}</kbd>
                    </button>
                    <button type="button" onClick={switchToUsualWindow}>
                        {L("Window", "Окно")}
                    </button>
                </div>
            )}
            {hudOpen && (
                <FlowOverlayHud
                    view={view}
                    mode={mode}
                    settings={settings}
                    stats={stats}
                    timerPaused={timerPaused}
                    tabContext={tabContext}
                    captureSource={captureSource}
                    effectiveAnkiDeck={effectiveAnkiDeck}
                    english={english}
                    aiMessages={activeAiMessages}
                    onChangeAiMessages={(updater) => {
                        const key = activeTabKey;
                        setAiMessagesByTab((prev) => {
                            const current = prev[key] ?? readPersistedOverlayAi(key, tabContext?.tabId);
                            const next = typeof updater === "function" ? updater(current) : updater;
                            if (!next.some((m) => m.streaming)) {
                                savePersistedOverlayAi(key, next);
                            }
                            return { ...prev, [key]: next };
                        });
                    }}
                    onClose={closeHud}
                    onReplaceMode={setMode}
                    onUpdateMode={updateMode}
                    onUpdateSetting={updateSetting}
                    onToggleTimer={toggleTimer}
                    onRescan={rescanScreen}
                    onSwitchToUsualWindow={switchToUsualWindow}
                    onShowMain={showMainWindow}
                    onCloseFlow={closeFlow}
                />
            )}
        </div>
    );
}

createRoot(document.getElementById("root")!).render(<FlowOverlay />);
