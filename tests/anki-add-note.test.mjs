import { test } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";

const bundle = await build({
    stdin: { contents: "export { addNote } from './src/utils/anki';", resolveDir: process.cwd(), loader: "ts" },
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
});

const added = [];
let onlineClip = null;
globalThis.window = {
    __TAURI_INTERNALS__: {
        invoke: async (cmd) => (cmd === "lookup_online_audio" ? onlineClip : null),
        transformCallback: () => 0,
    },
    SetsunaAnkiDroid: {
        isAvailable: () => JSON.stringify({ ok: true, value: true }),
        getModelFields: () => JSON.stringify({ ok: true, value: ["Expression", "ExpressionFurigana", "ExpressionReading", "MainDefinition", "Sentence", "ExpressionAudio"] }),
        addNote: (json) => { added.push(JSON.parse(json)); return JSON.stringify({ ok: true, value: { result: 1 } }); },
    },
};
const { addNote } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`);

const note = { word: "能面", reading: "のうめん", meaning: "маска но", sentence: "葬儀には能面と赤", dictionary: "JMdict" };

test("a field mapping left from another note type falls back to this model's fields", async () => {
    added.length = 0;
    const settings = { ankiModel: "Setsuna Japanese", ankiDeck: "all", ankiFieldWord: "Front", ankiFieldMeaning: "Back", ankiFieldReading: "Reading", ankiFieldSentence: "Sentence", ankiFieldAudio: "none" };
    await addNote(settings, note);
    const fields = added[0].fields;
    assert.equal(fields.Expression, "能面");
    assert.equal(fields.MainDefinition, "маска но");
    assert.equal(fields.ExpressionReading, "のうめん");
    assert.equal(fields.Front, undefined);
});

test("online audio is downloaded by Setsuna; an unreachable site gives a warning, never an error text in the card", async () => {
    added.length = 0;
    const settings = { ankiModel: "Setsuna Japanese", ankiDeck: "all", ankiFieldAudio: "ExpressionAudio", dictionaryAudioSource: "online" };
    onlineClip = null;
    const result = await addNote(settings, note);
    assert.ok(result.warning);
    assert.equal(added[0].audioBase64, "");
    onlineClip = { data: "AAAA", mimeType: "audio/mpeg", filename: "setsuna_online_abc123.mp3" };
    await addNote(settings, note);
    assert.equal(added[1].audioField, "ExpressionAudio");
    assert.equal(added[1].audioFilename, "setsuna_audio_abc123.mp3");
});
