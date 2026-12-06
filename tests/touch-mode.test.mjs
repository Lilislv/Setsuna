import { test } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";

const bundle = await build({
    stdin: { contents: "export * from './src/utils/touchMode';", resolveDir: process.cwd(), loader: "ts" },
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
});
const { computeTouchMode, isTapGesture, setTouchModeSetting, isTouchModeActive, subscribeTouchMode } = await import(
    `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);

test("auto follows the last pointer", () => {
    assert.equal(computeTouchMode("auto", "touch", false), true);
    assert.equal(computeTouchMode("auto", "mouse", false), false);
});

test("on and off ignore the pointer", () => {
    assert.equal(computeTouchMode("on", "mouse", false), true);
    assert.equal(computeTouchMode("off", "touch", false), false);
});

test("phones keep their own shell", () => {
    assert.equal(computeTouchMode("on", "touch", true), false);
    assert.equal(computeTouchMode("auto", "touch", true), false);
});

test("a tap is short and still", () => {
    assert.equal(isTapGesture(0, 0, 120), true);
    assert.equal(isTapGesture(6, 6, 400), true);
    assert.equal(isTapGesture(0, 30, 120), false, "a scroll is not a tap");
    assert.equal(isTapGesture(2, 2, 900), false, "a long press is not a tap");
});

test("the setting switches the mode and notifies subscribers", () => {
    let calls = 0;
    const stop = subscribeTouchMode(() => { calls += 1; });
    setTouchModeSetting("on");
    assert.equal(isTouchModeActive(), true);
    setTouchModeSetting("off");
    assert.equal(isTouchModeActive(), false);
    setTouchModeSetting("bogus");
    assert.equal(isTouchModeActive(), false, "unknown values mean auto, and no finger has touched yet");
    stop();
    assert.equal(calls, 2);
});
