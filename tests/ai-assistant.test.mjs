import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { build } from 'esbuild';

const bundle = await build({ entryPoints: ['src/utils/aiAssistant.ts'], bundle: true, write: false, format: 'esm', platform: 'node', plugins: [{ name: 'native', setup(builder) {
    builder.onResolve({ filter: /^@tauri-apps\// }, args => ({ path: args.path, namespace: 'native' }));
    builder.onLoad({ filter: /.*/, namespace: 'native' }, () => ({ contents: 'export const invoke = (...args) => globalThis.aiInvoke(...args);' }));
} }] });
const { AI_PROVIDERS, aiConnectionReady, aiErrorText, readAiConnection, sendAiChat } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);

test('settings from the local-model builds fall back to a provider default', () => {
    assert.deepEqual(readAiConnection({ aiModel: 'gemma-4-e4b' }), { provider: 'openrouter', baseUrl: '', model: 'deepseek/deepseek-v4.1-flash' });
    assert.equal(readAiConnection({ aiProvider: 'nope' }).provider, 'openrouter');
});

test('each provider keeps its own model and only a custom one has an address', () => {
    const settings = { aiProvider: 'openai', aiBaseUrl: 'http://localhost:11434/v1', aiModels: { openai: ' gpt-6.1-terra ', custom: 'qwen' } };
    assert.deepEqual(readAiConnection(settings), { provider: 'openai', baseUrl: '', model: 'gpt-6.1-terra' });
    assert.deepEqual(readAiConnection({ ...settings, aiProvider: 'custom' }), { provider: 'custom', baseUrl: 'http://localhost:11434/v1', model: 'qwen' });
});

test('the features appear only when the provider can be used', () => {
    const openai = readAiConnection({ aiProvider: 'openai' });
    assert.equal(aiConnectionReady(null, openai), false);
    assert.equal(aiConnectionReady({ keys: { deepseek: true }, localBytes: 0 }, openai), false);
    assert.equal(aiConnectionReady({ keys: { openai: true }, localBytes: 0 }, openai), true);
    const custom = { provider: 'custom', baseUrl: 'http://localhost:1234/v1', model: 'm' };
    assert.equal(aiConnectionReady({ keys: {}, localBytes: 0 }, custom), true);
    assert.equal(aiConnectionReady({ keys: {}, localBytes: 0 }, { ...custom, model: '' }), false);
});

test('errors become readable and old ones stay as they were', () => {
    assert.match(aiErrorText('auth|401: bad', false), /не принял ключ.*\n401: bad$/s);
    assert.match(aiErrorText('no_key|', true), /^No API key yet.*explanations\.$/);
    assert.equal(aiErrorText('Model error 500 | x', false), 'Model error 500 | x');
});

test('every error kind and provider in Rust is known to the interface', () => {
    const rust = readFileSync('src-tauri/src/ai_assistant.rs', 'utf8').split('#[cfg(test)]')[0];
    const kinds = new Set([...rust.matchAll(/fail\("(\w+)"/g), ...rust.matchAll(/=> "(\w+)",/g)].map(m => m[1]));
    const providers = new Set(AI_PROVIDERS.map(p => p.id));
    for (const kind of kinds) if (!providers.has(kind)) assert.notEqual(aiErrorText(`${kind}|`, true), `${kind}|`, kind);
    for (const id of providers) assert.ok(rust.includes(`=> "${id}"`), id);
    assert.ok(kinds.size > 15);
});

test('a request passes the connection to Rust but never a key', async () => {
    let call;
    globalThis.aiInvoke = async (...args) => { call = args; return { content: 'ok' }; };
    await sendAiChat(readAiConnection({ aiProvider: 'deepseek' }), { requestId: 'r', messages: [], think: true });
    assert.deepEqual(call, ['ai_chat', { provider: 'deepseek', baseUrl: '', model: 'deepseek-flash', requestId: 'r', messages: [], think: true }]);
});
