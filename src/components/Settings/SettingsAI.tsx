import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import type { AppSettings } from "../SettingsModal";
import {
    AI_PROVIDERS,
    aiConnectionReady,
    aiErrorText,
    fetchAiModels,
    fetchAiStatus,
    formatBytes,
    readAiConnection,
    readAiPromptSettings,
    sendAiChat,
    type AiModelInfo,
    type AiProviderId,
    type AiStatus,
} from "../../utils/aiAssistant";

interface SettingsAIProps {
    settings: AppSettings;
    updateSetting: <K extends keyof AppSettings>(key: K, value: AppSettings[K]) => void;
    highlighted: boolean;
}

const labelStyle = { color: "var(--text-muted)", fontSize: 12 } as const;
const hintStyle = { color: "var(--text-muted)", fontSize: 11.5, lineHeight: 1.5 } as const;
const rowStyle = { display: "flex", alignItems: "center", gap: 8, marginTop: 6 } as const;

export default function SettingsAI({ settings, updateSetting, highlighted }: SettingsAIProps) {
    const en = settings.appLanguage === "en";
    const connection = readAiConnection(settings);
    const { provider, baseUrl } = connection;
    const info = AI_PROVIDERS.find((item) => item.id === provider)!;
    const isCustom = provider === "custom";
    const [status, setStatus] = useState<AiStatus | null>(null);
    const [error, setError] = useState("");
    const [notice, setNotice] = useState("");
    const [busy, setBusy] = useState<"key" | "models" | "test" | "local" | null>(null);
    const [keyDraft, setKeyDraft] = useState("");
    const [urlDraft, setUrlDraft] = useState(baseUrl);
    const [modelDraft, setModelDraft] = useState(connection.model);
    const [models, setModels] = useState<AiModelInfo[]>([]);
    const prompt = readAiPromptSettings(settings);
    const [customDraft, setCustomDraft] = useState(settings.aiCustomPrompt || "");
    const customTimer = useRef<number | null>(null);
    useEffect(() => { setCustomDraft(settings.aiCustomPrompt || ""); }, [settings.aiCustomPrompt]);
    const commitCustom = (value: string) => {
        if (customTimer.current) window.clearTimeout(customTimer.current);
        customTimer.current = null;
        if (value !== (settings.aiCustomPrompt || "")) updateSetting("aiCustomPrompt", value);
    };
    const changeCustom = (value: string) => {
        setCustomDraft(value);
        if (customTimer.current) window.clearTimeout(customTimer.current);
        customTimer.current = window.setTimeout(() => commitCustom(value), 600);
    };

    const hasKey = Boolean(status?.keys[provider]);
    const ready = aiConnectionReady(status, connection);
    const connectionRef = useRef("");
    connectionRef.current = `${provider} ${baseUrl}`;

    const refresh = useCallback(() => fetchAiStatus().then(setStatus).catch((e) => setError(String(e))), []);
    useEffect(() => { void refresh(); }, [refresh]);

    // Another provider: its own model, and nothing left over from the previous one.
    useEffect(() => {
        setKeyDraft("");
        setModels([]);
        setError("");
        setNotice("");
    }, [provider, baseUrl]);
    useEffect(() => { setUrlDraft(baseUrl); }, [baseUrl]);
    useEffect(() => { setModelDraft(connection.model); }, [provider, connection.model]);

    // The list is a convenience: without it the model can still be typed in.
    const loadModels = useCallback(async (quiet: boolean) => {
        const target = `${provider} ${baseUrl}`;
        if (!quiet) setBusy("models");
        try {
            const list = await fetchAiModels({ provider, baseUrl, model: "" });
            if (connectionRef.current === target) setModels(list);
        } catch (e) {
            if (!quiet && connectionRef.current === target) setError(aiErrorText(e, en));
        } finally {
            if (!quiet) setBusy(null);
        }
    }, [provider, baseUrl, en]);
    useEffect(() => {
        if (isCustom ? baseUrl : hasKey) void loadModels(true);
    }, [isCustom, baseUrl, hasKey, loadModels]);

    const saveKey = async (key: string) => {
        setError("");
        setNotice("");
        setBusy("key");
        try {
            await invoke("ai_set_key", { provider, key });
            setKeyDraft("");
            await refresh();
            window.dispatchEvent(new CustomEvent("setsuna:ai-status-changed"));
        } catch (e) {
            setError(aiErrorText(e, en));
        } finally {
            setBusy(null);
        }
    };

    const commitUrl = () => {
        if (urlDraft.trim() !== baseUrl) updateSetting("aiBaseUrl", urlDraft.trim());
    };
    const commitModel = (value: string) => {
        const model = value.trim();
        if (model !== connection.model) updateSetting("aiModels", { ...settings.aiModels, [provider]: model });
    };

    // A real tiny request: it checks the key, the balance and the model at once.
    const test = async () => {
        setError("");
        setNotice("");
        setBusy("test");
        const target = connectionRef.current;
        try {
            await sendAiChat(
                { provider, baseUrl, model: modelDraft.trim() || connection.model },
                { requestId: `test-${Date.now()}`, messages: [{ role: "user", content: "Reply with one word: OK" }], think: false },
            );
            if (connectionRef.current === target) setNotice(en ? "It works: the model answered." : "Работает: модель ответила.");
        } catch (e) {
            if (connectionRef.current === target) setError(aiErrorText(e, en));
        } finally {
            setBusy(null);
        }
    };

    const deleteLocal = async () => {
        const size = formatBytes(status?.localBytes || 0);
        if (!window.confirm(en ? `Delete the old local model (${size})? This can't be undone.` : `Удалить старую локальную модель (${size})? Вернуть её не получится.`)) return;
        setBusy("local");
        try {
            await invoke("ai_delete_local_data");
        } catch (e) {
            setError(aiErrorText(e, en));
        } finally {
            setBusy(null);
            void refresh();
        }
    };

    const picked = models.find((item) => item.id === modelDraft.trim());
    const price = (value: number) => `$${Number(value.toFixed(3))}`;

    return (
        <div className="tab-content-anim">
            <div id="ai-main" className={`modern-card ${highlighted ? "card-highlighted" : ""}`} style={{ background: "var(--bg-panel)", border: "1px solid var(--border-main)" }}>
                <div className="card-label" style={{ color: "var(--text-main)", display: "flex", alignItems: "center", gap: 8 }}>
                    {en ? "AI explanations" : "ИИ-объяснения"}
                    <span style={{ fontSize: 10, fontWeight: 700, letterSpacing: 0.4, padding: "2px 6px", borderRadius: 999, background: "rgba(245, 158, 11, 0.16)", color: "#f59e0b" }}>
                        {en ? "TEST" : "ТЕСТ"}
                    </span>
                </div>
                <div style={{ color: "var(--text-muted)", fontSize: 12, lineHeight: 1.55, marginBottom: 14 }}>
                    {en
                        ? "A neural network explains Japanese and English lines in your language: translation, meaning and key grammar. It works through your own API key, and you pay the provider directly."
                        : "Нейросеть объясняет японские и английские строки на твоём языке: перевод, смысл и ключевую грамматику. Работает через твой ключ API, платишь ты напрямую провайдеру."}
                </div>

                <div style={{ display: "grid", gap: 14, marginBottom: 14 }}>
                    <label style={labelStyle}>
                        {en ? "Provider" : "Провайдер"}
                        <select className="modern-select" value={provider} disabled={busy !== null} onChange={(e) => updateSetting("aiProvider", e.target.value as AiProviderId)} style={{ marginTop: 6 }}>
                            {AI_PROVIDERS.map((item) => (
                                <option key={item.id} value={item.id}>{item.name || (en ? "Custom address (Ollama, LM Studio…)" : "Свой адрес (Ollama, LM Studio…)")}</option>
                            ))}
                        </select>
                    </label>

                    {isCustom && (
                        <label style={labelStyle}>
                            {en ? "Server address (OpenAI-compatible)" : "Адрес сервера (совместимого с OpenAI)"}
                            <input className="modern-input" value={urlDraft} placeholder="http://localhost:11434/v1" spellCheck={false} onChange={(e) => setUrlDraft(e.target.value)} onBlur={commitUrl} onKeyDown={(e) => { if (e.key === "Enter") commitUrl(); }} style={{ marginTop: 6 }} />
                        </label>
                    )}

                    <div style={labelStyle}>
                        <span>{en ? "API key" : "Ключ API"}{isCustom ? (en ? " (if the server needs one)" : " (если сервер его требует)") : ""}</span>
                        {hasKey ? (
                            <div style={rowStyle}>
                                <span style={{ flex: 1, color: "var(--text-main)", fontSize: 13 }}>{en ? "Saved in the system credential store" : "Сохранён в системном хранилище"}</span>
                                <button type="button" className="btn-secondary" disabled={busy !== null} onClick={() => void saveKey("")}>{en ? "Remove key" : "Удалить ключ"}</button>
                            </div>
                        ) : (
                            <form style={rowStyle} onSubmit={(e) => { e.preventDefault(); if (keyDraft.trim()) void saveKey(keyDraft); }}>
                                <input className="modern-input" type="password" autoComplete="off" spellCheck={false} aria-label={en ? "API key" : "Ключ API"} value={keyDraft} onChange={(e) => setKeyDraft(e.target.value)} style={{ flex: 1, minWidth: 0 }} />
                                <button type="submit" className="btn-primary" disabled={!keyDraft.trim() || busy !== null}>{en ? "Save" : "Сохранить"}</button>
                                {info.keysUrl && (
                                    <button type="button" className="btn-secondary" onClick={() => void openUrl(info.keysUrl!)}>{en ? "Get a key" : "Получить ключ"}</button>
                                )}
                            </form>
                        )}
                    </div>

                    <div style={labelStyle}>
                        <span>{en ? "Model" : "Модель"}</span>
                        <div style={rowStyle}>
                            <input
                                className="modern-input"
                                list="ai-model-list"
                                aria-label={en ? "Model" : "Модель"}
                                value={modelDraft}
                                spellCheck={false}
                                placeholder={info.defaultModel || (en ? "Model name on the server" : "Имя модели на сервере")}
                                onChange={(e) => {
                                    setModelDraft(e.target.value);
                                    if (models.some((item) => item.id === e.target.value)) commitModel(e.target.value);
                                }}
                                onBlur={() => commitModel(modelDraft)}
                                style={{ flex: 1, minWidth: 0 }}
                            />
                            <datalist id="ai-model-list">
                                {models.map((item) => <option key={item.id} value={item.id}>{item.name || item.id}</option>)}
                            </datalist>
                            <button type="button" className="btn-secondary" disabled={busy !== null || !(isCustom ? baseUrl : hasKey)} onClick={() => { setError(""); void loadModels(false); }}>
                                {busy === "models" ? (en ? "Loading…" : "Загружаю…") : (en ? "Refresh list" : "Обновить список")}
                            </button>
                            <button type="button" className="btn-primary" disabled={busy !== null || !ready} onClick={() => void test()}>
                                {busy === "test" ? (en ? "Checking…" : "Проверяю…") : (en ? "Check" : "Проверить")}
                            </button>
                        </div>
                        <div style={{ ...hintStyle, marginTop: 6 }}>
                            {picked && picked.inputPrice != null && picked.outputPrice != null
                                ? (en
                                    ? `Price per million tokens: ${price(picked.inputPrice)} for the request, ${price(picked.outputPrice)} for the answer.`
                                    : `Цена за миллион токенов: ${price(picked.inputPrice)} за запрос, ${price(picked.outputPrice)} за ответ.`)
                                : models.length
                                    ? (en ? `Models available: ${models.length}. Clear the field to see them all, or start typing a name.` : `Доступно моделей: ${models.length}. Очисти поле, чтобы увидеть все, или начни вводить название.`)
                                    : (en ? "The model name exactly as the provider writes it." : "Название модели ровно так, как его пишет провайдер.")}
                        </div>
                    </div>
                </div>

                {notice && <div role="status" style={{ color: "#4ade80", fontSize: 12, marginBottom: 14 }}>{notice}</div>}
                {(error || status?.keyError) && (
                    <div role="alert" style={{ color: "#ff8a8a", fontSize: 12, marginBottom: 14, whiteSpace: "pre-wrap" }}>{error || aiErrorText(status!.keyError, en)}</div>
                )}

                <div style={{ ...hintStyle, padding: "9px 11px", marginBottom: 18, borderRadius: 8, border: "1px solid var(--border-main)", background: "var(--bg-main)" }}>
                    {en
                        ? "What is sent to the provider: the lines you explain, your questions with the earlier messages about them, the tab name and the tab memory. Nothing is sent until you ask. After each explanation a second small request looks for new names; it can be turned off in the tab memory."
                        : "Что уходит провайдеру: строки, которые ты объясняешь, твои вопросы вместе с предыдущими сообщениями о них, название вкладки и память вкладки. Пока ты ничего не спросил, ничего не отправляется. После каждого объяснения идёт второй небольшой запрос, который ищет новые имена; его можно отключить в памяти вкладки."}
                </div>

                {Boolean(status?.localBytes) && (
                    <div style={{ display: "flex", alignItems: "center", gap: 12, padding: "10px 12px", marginBottom: 18, borderRadius: 8, border: "1px solid var(--border-main)", background: "var(--bg-main)" }}>
                        <div style={{ flex: 1, color: "var(--text-main)", fontSize: 12.5 }}>
                            {en ? `The old local model is no longer used and takes ${formatBytes(status!.localBytes)}.` : `Старая локальная модель больше не используется и занимает ${formatBytes(status!.localBytes)}.`}
                        </div>
                        <button type="button" className="btn-secondary" disabled={busy !== null} onClick={() => void deleteLocal()} style={{ color: "#ff6b6b" }}>{en ? "Delete" : "Удалить"}</button>
                    </div>
                )}

                <div className="card-label" style={{ color: "var(--text-main)", marginTop: 4 }}>{en ? "How to explain" : "Как объяснять"}</div>
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: "12px 16px", alignItems: "end" }}>
                    <label style={{ color: "var(--text-muted)", fontSize: 12 }}>
                        {en ? "Explain in" : "Язык объяснения"}
                        <select className="modern-select" value={prompt.explainLanguage} onChange={(e) => updateSetting("aiExplainLanguage", e.target.value as AppSettings["aiExplainLanguage"])} style={{ marginTop: 6 }}>
                            <option value="ru">Русский</option>
                            <option value="uk">Українська</option>
                            <option value="ja">{en ? "日本語 (easy Japanese)" : "日本語 (простой японский)"}</option>
                            <option value="en">English</option>
                        </select>
                    </label>
                    <label style={{ color: "var(--text-muted)", fontSize: 12 }}>
                        {en ? "Text language" : "Язык текста"}
                        <select className="modern-select" value={prompt.sourceLanguage} onChange={(e) => updateSetting("aiSourceLanguage", e.target.value as AppSettings["aiSourceLanguage"])} style={{ marginTop: 6 }}>
                            <option value="auto">{en ? "Detect" : "Определять"}</option>
                            <option value="ja">{en ? "Japanese" : "Японский"}</option>
                            <option value="en">{en ? "English (early alpha)" : "Английский (ранняя альфа)"}</option>
                        </select>
                    </label>
                    <label style={{ color: "var(--text-muted)", fontSize: 12 }}>
                        {en ? "Explanation" : "Объяснение"}
                        <select className="modern-select" value={prompt.detail} onChange={(e) => updateSetting("aiDetail", e.target.value as AppSettings["aiDetail"])} style={{ marginTop: 6 }}>
                            <option value="detailed">{en ? "Detailed" : "Подробное"}</option>
                            <option value="brief">{en ? "Brief" : "Краткое"}</option>
                        </select>
                    </label>
                    <label style={{ gridColumn: "1 / -1", color: "var(--text-muted)", fontSize: 12 }}>
                        {en ? "Your own instructions (optional)" : "Свои указания (необязательно)"}
                        <textarea
                            className="modern-input"
                            value={customDraft}
                            rows={3}
                            maxLength={2000}
                            onChange={(e) => changeCustom(e.target.value)}
                            onBlur={(e) => commitCustom(e.target.value)}
                            placeholder={en
                                ? "For example: I'm around JLPT N3, explain keigo in detail, add a casual version of the phrase."
                                : "Например: мой уровень около N3, подробно объясняй кэйго, добавляй разговорный вариант фразы."}
                            style={{ marginTop: 6, width: "100%", minHeight: 74, resize: "vertical", fontFamily: "inherit", lineHeight: 1.45, boxSizing: "border-box" }}
                        />
                    </label>
                    <label className="checkbox-label" style={{ gridColumn: "1 / -1", opacity: ready ? 1 : 0.5 }}>
                        <input type="checkbox" disabled={!ready} checked={settings.aiLineButtons !== false && ready} onChange={(e) => updateSetting("aiLineButtons", e.target.checked)} />
                        {en ? "Show the explain buttons next to lines in the reader" : "Показывать кнопки объяснения у строк в читалке"}
                    </label>
                    <button type="button" className="btn-primary" disabled={!ready} onClick={() => window.dispatchEvent(new CustomEvent("setsuna:open-ai-panel"))} style={{ gridColumn: "1 / -1", justifySelf: "start", padding: "9px 14px" }}>
                        {en ? "Open AI chat" : "Открыть чат с ИИ"}
                    </button>
                </div>
                <div style={{ color: "var(--text-muted)", fontSize: 11.5, lineHeight: 1.5, marginTop: 14 }}>
                    {en
                        ? "Hover a line: the sparkle button explains it, the checklist button lets you pick several lines to explain together. Answers open in the AI panel next to the text: every tab has its own chat with the whole history, and there is one general chat for any language question (the AI button in the top island)."
                        : "Наведи на строку: кнопка со звёздочкой объясняет её, кнопка со списком позволяет выбрать несколько строк и объяснить их вместе. Ответы открываются в панели ИИ справа от текста: у каждой вкладки свой чат со всей историей, плюс один общий чат для любых вопросов по языку (кнопка «ИИ» в верхнем островке)."}
                </div>
            </div>
        </div>
    );
}
