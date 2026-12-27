import { useEffect, useState } from "react";
import { hotkeyFromKeyboardEvent, OVERLAY_HOTKEY_PRESETS } from "./overlayModel";

interface KeybindRecorderProps {
    value: string;
    english: boolean;
    disabled?: boolean;
    compact?: boolean;
    placeholder?: string;
    presets?: readonly string[];
    onChange: (hotkey: string) => void;
    onRecordingChange?: (recording: boolean) => void;
    onClear?: () => void;
    clearLabel?: string;
}

/**
 * Interactive keybind capture button + quick presets.
 * Layout-independent (`event.code`), works on both Russian and English layouts.
 */
export default function KeybindRecorder({
    value,
    english,
    disabled = false,
    compact = false,
    placeholder,
    presets = OVERLAY_HOTKEY_PRESETS,
    onChange,
    onRecordingChange,
    onClear,
    clearLabel,
}: KeybindRecorderProps) {
    const [recording, setRecording] = useState(false);
    const [hint, setHint] = useState("");
    const L = (en: string, ru: string) => (english ? en : ru);

    useEffect(() => {
        onRecordingChange?.(recording);
        return () => {
            if (recording) onRecordingChange?.(false);
        };
    }, [recording, onRecordingChange]);

    useEffect(() => {
        if (!recording) return;
        const onKeyDown = (event: KeyboardEvent) => {
            event.preventDefault();
            event.stopPropagation();
            if (event.key === "Escape") {
                setRecording(false);
                setHint("");
                return;
            }
            if (/^(Control|Shift|Alt|Meta)(Left|Right)$/.test(event.code)) return;
            const combo = hotkeyFromKeyboardEvent(event);
            if (!combo) {
                setHint(
                    L(
                        "Use Shift/Alt/Ctrl + key, or a function key like F8.",
                        "Нужен Shift/Alt/Ctrl + клавиша или функциональная клавиша (например F8).",
                    ),
                );
                return;
            }
            setHint("");
            setRecording(false);
            onChange(combo);
        };
        const onBlur = () => setRecording(false);
        window.addEventListener("keydown", onKeyDown, true);
        window.addEventListener("blur", onBlur);
        return () => {
            window.removeEventListener("keydown", onKeyDown, true);
            window.removeEventListener("blur", onBlur);
        };
    }, [recording, onChange, english]);

    return (
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                <button
                    type="button"
                    disabled={disabled}
                    onClick={() => {
                        setHint("");
                        setRecording((prev) => !prev);
                    }}
                    style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 8,
                        height: compact ? 30 : 32,
                        padding: "0 12px",
                        borderRadius: 9,
                        border: recording
                            ? "1px solid #6ec1ff"
                            : "1px solid var(--border-color, rgba(255,255,255,0.16))",
                        background: recording
                            ? "rgba(79, 166, 255, 0.24)"
                            : "rgba(255, 255, 255, 0.07)",
                        color: "var(--text-primary, #f4f7ff)",
                        fontSize: 12.5,
                        fontWeight: 600,
                        cursor: disabled ? "default" : "pointer",
                        boxShadow: recording ? "0 0 0 2px rgba(79, 166, 255, 0.24)" : "none",
                    }}
                >
                    <span>
                        {recording
                            ? L("Press keys… (Esc to cancel)", "Нажми клавиши… (Esc — отмена)")
                            : (value || placeholder || L("Set keybind", "Задать бинд"))}
                    </span>
                </button>
                {onClear && (
                    <button
                        type="button"
                        disabled={disabled}
                        onClick={() => {
                            setRecording(false);
                            setHint("");
                            onClear();
                        }}
                        style={{
                            height: compact ? 30 : 32,
                            padding: "0 10px",
                            borderRadius: 9,
                            border: "1px solid var(--border-color, rgba(255,255,255,0.12))",
                            background: "transparent",
                            color: "var(--text-muted, rgba(220,230,248,0.75))",
                            fontSize: 12,
                            cursor: disabled ? "default" : "pointer",
                        }}
                    >
                        {clearLabel || L("Reset", "Сбросить")}
                    </button>
                )}
            </div>

            <div style={{ display: "flex", gap: 5, flexWrap: "wrap" }}>
                {presets.map((preset) => {
                    const active = value === preset;
                    return (
                        <button
                            key={preset}
                            type="button"
                            disabled={disabled}
                            onClick={() => {
                                setRecording(false);
                                setHint("");
                                onChange(preset);
                            }}
                            style={{
                                padding: "3px 9px",
                                borderRadius: 999,
                                border: active
                                    ? "1px solid var(--accent-color, #4fa6ff)"
                                    : "1px solid var(--border-color, rgba(255,255,255,0.12))",
                                background: active ? "rgba(79, 166, 255, 0.2)" : "rgba(255,255,255,0.04)",
                                color: active ? "#cde7ff" : "var(--text-primary, rgba(232,238,252,0.82))",
                                fontSize: 11.5,
                                fontWeight: active ? 600 : 500,
                                cursor: disabled ? "default" : "pointer",
                            }}
                        >
                            {preset}
                        </button>
                    );
                })}
            </div>

            {hint && (
                <div style={{ fontSize: 11.5, color: "#f6b26b", lineHeight: 1.4 }}>
                    {hint}
                </div>
            )}
        </div>
    );
}
