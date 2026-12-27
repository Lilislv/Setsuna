import { useEffect, useState } from "react";
import KeybindRecorder from "./KeybindRecorder";
import {
    getFlowOcrStatus,
    openFlowOcrLanguageSettings,
    OVERLAY_OCR_HOTKEY_PRESETS,
    readOverlayMode,
    saveOverlayMode,
    updateGlobalOverlayHotkey,
    updateOverlayOcrMode,
    updateWindowOverlayHotkey,
    type FlowOcrStatus,
    type OcrEnginePref,
    type OcrMode,
} from "./overlayModel";

/** Settings → Flow: invisible Flow on the game's own text + Steam-style overlay + Extra OCR (Windows). */
export default function FlowOverlaySettings({ english }: { english: boolean }) {
    const [mode, setMode] = useState(readOverlayMode);
    const [ocrStatus, setOcrStatus] = useState<FlowOcrStatus | null>(null);
    const L = (en: string, ru: string) => (english ? en : ru);
    const overrides = Object.entries(mode.windowHotkeys);

    const refreshOcrStatus = () => {
        void getFlowOcrStatus().then(setOcrStatus).catch(() => setOcrStatus(null));
    };

    useEffect(() => {
        if (mode.on || mode.ocrEnabled) refreshOcrStatus();
    }, [mode.on, mode.ocrEnabled]);

    return (
        <div id="jl-overlay" style={{ display: "grid", gap: 12, padding: "12px 0", marginBottom: 12, borderTop: "1px solid var(--border-color)", borderBottom: "1px solid var(--border-color)" }}>
            <label className="checkbox-label">
                <input type="checkbox" checked={mode.on} onChange={(event) => setMode(saveOverlayMode({ on: event.target.checked }))} />
                {L("Invisible Flow: click words right in the game", "Невидимый Flow: кликать слова прямо в игре")}
            </label>
            <div style={{ color: "var(--text-muted)", fontSize: 12, lineHeight: 1.5 }}>
                {L(
                    `Flow finds the hooked line on the game screen and lies on it: text box, full-screen narration or a line in the middle. Clicks outside the text go to the game. Press ${mode.hotkey} over the game to open the light Steam-style Setsuna overlay (reading timer, backlog lookup, AI, board, Anki deck, and per-window shortcut override). Horizontal Japanese text; the game must run in a window or borderless.`,
                    `Flow сам находит строку из хука на экране игры и ложится на неё: в текстовом окне, в тексте на весь экран или по центру. Клики мимо текста уходят в игру. Нажми ${mode.hotkey} в игре, чтобы открыть лёгкий игровой оверлей Setsuna (таймер чтения, история с лукапом, ИИ, доска, колода Anki и отдельный бинд для конкретного окна). Работает с горизонтальным японским текстом, игра должна быть в окне или без рамки.`,
                )}
            </div>
            <label className="checkbox-label">
                <input type="checkbox" disabled={!mode.on} checked={mode.hover} onChange={(event) => setMode(saveOverlayMode({ hover: event.target.checked }))} />
                {L("Also look up on hover, without a click", "Лукапить и по наведению, без клика")}
            </label>

            <div style={{ display: "grid", gap: 8, opacity: mode.on ? 1 : 0.55 }}>
                <div>
                    <div style={{ fontSize: 13, fontWeight: 500 }}>
                        {L("In-game overlay keybind", "Кейбинд игрового оверлея")}
                    </div>
                    <div style={{ fontSize: 11.5, color: "var(--text-muted)", lineHeight: 1.45 }}>
                        {L(
                            "Click the keybind to record any shortcut, or pick a preset. Active only while the game is focused; you can also override it per game window inside the overlay.",
                            "Нажми на бинд и задай любое сочетание (или выбери готовое). Работает только пока игра в фокусе; прямо внутри оверлея можно переопределить бинд отдельно для конкретного окна игры.",
                        )}
                    </div>
                </div>
                <KeybindRecorder
                    value={mode.hotkey}
                    english={english}
                    disabled={!mode.on}
                    onChange={(hotkey) => setMode(updateGlobalOverlayHotkey(hotkey))}
                />
            </div>

            {overrides.length > 0 && (
                <div style={{ display: "grid", gap: 6, paddingTop: 4, borderTop: "1px dashed var(--border-color)", opacity: mode.on ? 1 : 0.55 }}>
                    <div style={{ fontSize: 12, fontWeight: 600, color: "var(--text-muted)" }}>
                        {L("Per-window keybind overrides", "Отдельные бинды для конкретных окон")}
                    </div>
                    {overrides.map(([gameName, bind]) => (
                        <div key={gameName} style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, fontSize: 12.5 }}>
                            <span>
                                <code>{gameName}</code> → <strong>{bind}</strong>
                            </span>
                            <button
                                type="button"
                                disabled={!mode.on}
                                onClick={() => setMode(updateWindowOverlayHotkey(gameName, null))}
                                style={{
                                    padding: "2px 8px",
                                    borderRadius: 6,
                                    border: "1px solid var(--border-color)",
                                    background: "transparent",
                                    color: "var(--text-muted)",
                                    fontSize: 11.5,
                                    cursor: mode.on ? "pointer" : "default",
                                }}
                            >
                                {L("Remove", "Сбросить")}
                            </button>
                        </div>
                    ))}
                </div>
            )}

            {/* Extra Screen / Region OCR Layer */}
            <div style={{ display: "grid", gap: 9, paddingTop: 10, borderTop: "1px dashed var(--border-color)", opacity: mode.on ? 1 : 0.55 }}>
                <label className="checkbox-label">
                    <input
                        type="checkbox"
                        disabled={!mode.on}
                        checked={mode.ocrEnabled}
                        onChange={(event) => setMode(updateOverlayOcrMode({ ocrEnabled: event.target.checked }))}
                    />
                    {L("Extra screen/region OCR (amber highlight, lookup-only)", "Дополнительный OCR экрана/области (янтарная подсветка, без записи в историю)")}
                </label>
                <div style={{ color: "var(--text-muted)", fontSize: 11.5, lineHeight: 1.45 }}>
                    {L(
                        "Lets you look up text that never reaches the hooker (menus, signs, route names). Highlighted in amber separately from hooked text and never saved to tab history. You can draw a custom screen region inside the in-game overlay (👁 OCR).",
                        "Позволяет лукапить текст, который не попадает в хукер (меню, вывески, выбор рута). Выделяется янтарным цветом отдельно от хука и не пишется в историю вкладки. Выбрать область экрана можно прямо в игровом оверлее (кнопка 👁 OCR).",
                    )}
                </div>

                {mode.ocrEnabled && ocrStatus && (
                    mode.ocrEngine === "windows"
                        ? !ocrStatus.hasWindowsJapanese
                        : (!ocrStatus.hasMokuro && !ocrStatus.hasWindowsJapanese)
                ) ? (
                    <div style={{ display: "grid", gap: 6, padding: "9px 11px", borderRadius: 9, background: "rgba(245, 165, 56, 0.12)", border: "1px solid rgba(247, 186, 79, 0.45)", fontSize: 11.5, lineHeight: 1.45 }}>
                        <strong style={{ color: "#f6c66b" }}>
                            {mode.ocrEngine === "windows"
                                ? L("Japanese Windows OCR pack is missing (~15 MB)", "Не установлен японский пакет Windows OCR (~15 МБ)")
                                : L("No Japanese OCR engine installed yet", "Японский OCR-движок пока не установлен")}
                        </strong>
                        <span style={{ color: "var(--text-muted)" }}>
                            {L(
                                `Windows OCR languages: ${ocrStatus.languages.join(", ") || "none"}. Install Mokuro (Reader & Manga OCR) or the Windows Japanese OCR pack.`,
                                `Языки Windows OCR: ${ocrStatus.languages.join(", ") || "нет"}. Поставь Mokuro (в «Читалка и манга OCR») или пакет Windows OCR.`,
                            )}
                        </span>
                        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                            <button type="button" className="btn-secondary" onClick={() => void openFlowOcrLanguageSettings(true)}>
                                {L("Install Windows ja-JP OCR", "Установить Windows OCR")}
                            </button>
                            <button type="button" className="btn-secondary" onClick={() => void openFlowOcrLanguageSettings(false)}>
                                {L("Windows Languages", "Языки Windows")}
                            </button>
                            <button type="button" className="btn-secondary" onClick={refreshOcrStatus}>
                                ⟳ {L("Check", "Проверить")}
                            </button>
                        </div>
                    </div>
                ) : mode.ocrEnabled && ocrStatus?.hasJapanese ? (
                    <div style={{ fontSize: 12, color: "#67c587" }}>
                        ✓ {mode.ocrEngine === "windows" || (!ocrStatus.hasMokuro && ocrStatus.hasWindowsJapanese)
                            ? L(`Windows OCR ready (${ocrStatus.activeLanguage})`, `Windows OCR готов (${ocrStatus.activeLanguage})`)
                            : L("Using Setsuna's installed Mokuro / Manga-OCR engine", "Используется встроенный движок Mokuro / Manga-OCR")}
                    </div>
                ) : null}

                {mode.ocrEnabled && (
                    <>
                        <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
                            <span style={{ fontSize: 12, color: "var(--text-muted)", marginRight: 4 }}>
                                {L("Engine:", "Движок:")}
                            </span>
                            {([
                                ["auto", L("Auto (Mokuro / Windows)", "Авто (Mokuro / Windows)")],
                                ["mokuro", "Mokuro (GPU)"],
                                ["windows", "Windows OCR"],
                            ] as Array<[OcrEnginePref, string]>).map(([eng, label]) => (
                                <button
                                    key={eng}
                                    type="button"
                                    disabled={!mode.on}
                                    onClick={() => setMode(updateOverlayOcrMode({ ocrEngine: eng }))}
                                    style={{
                                        padding: "4px 10px",
                                        borderRadius: 999,
                                        border: mode.ocrEngine === eng
                                            ? "1px solid #f5b238"
                                            : "1px solid var(--border-color)",
                                        background: mode.ocrEngine === eng ? "rgba(245, 178, 56, 0.2)" : "transparent",
                                        color: mode.ocrEngine === eng ? "#ffe1a1" : "var(--text-primary)",
                                        fontSize: 12,
                                        fontWeight: mode.ocrEngine === eng ? 600 : 400,
                                        cursor: mode.on ? "pointer" : "default",
                                    }}
                                >
                                    {label}
                                </button>
                            ))}
                        </div>
                        <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
                            <span style={{ fontSize: 12, color: "var(--text-muted)", marginRight: 4 }}>
                                {L("OCR mode:", "Режим OCR:")}
                            </span>
                            {([
                                ["always", L("Always on", "Постоянно")],
                                ["toggle", L("Toggle hotkey", "Toggle по клавише")],
                                ["hold", L("Hold key (when pressed)", "При удержании")],
                            ] as Array<[OcrMode, string]>).map(([m, label]) => (
                                <button
                                    key={m}
                                    type="button"
                                    disabled={!mode.on}
                                    onClick={() => setMode(updateOverlayOcrMode({ ocrMode: m }))}
                                    style={{
                                        padding: "4px 10px",
                                        borderRadius: 999,
                                        border: mode.ocrMode === m
                                            ? "1px solid #f5b238"
                                            : "1px solid var(--border-color)",
                                        background: mode.ocrMode === m ? "rgba(245, 178, 56, 0.2)" : "transparent",
                                        color: mode.ocrMode === m ? "#ffe1a1" : "var(--text-primary)",
                                        fontSize: 12,
                                        fontWeight: mode.ocrMode === m ? 600 : 400,
                                        cursor: mode.on ? "pointer" : "default",
                                    }}
                                >
                                    {label}
                                </button>
                            ))}
                        </div>

                        {mode.ocrMode !== "always" && (
                            <div style={{ display: "grid", gap: 6 }}>
                                <div style={{ fontSize: 12, fontWeight: 500 }}>
                                    {mode.ocrMode === "toggle"
                                        ? L("OCR toggle hotkey", "Клавиша Toggle для OCR")
                                        : L("OCR hold hotkey", "Клавиша удержания для OCR")}
                                </div>
                                <KeybindRecorder
                                    value={mode.ocrHotkey}
                                    presets={OVERLAY_OCR_HOTKEY_PRESETS}
                                    english={english}
                                    compact
                                    disabled={!mode.on}
                                    onChange={(hotkey) => setMode(updateOverlayOcrMode({ ocrHotkey: hotkey }))}
                                />
                            </div>
                        )}

                        <label className="checkbox-label">
                            <input
                                type="checkbox"
                                disabled={!mode.on}
                                checked={mode.ocrShowZones}
                                onChange={(event) => setMode(updateOverlayOcrMode({ ocrShowZones: event.target.checked }))}
                            />
                            {L("Keep amber outlines visible on OCR text (off = hover only)", "Постоянно подсвечивать OCR-текст янтарной рамкой (выкл = только при наведении)")}
                        </label>
                    </>
                )}
            </div>
        </div>
    );
}
