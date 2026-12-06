/**
 * Self-check: which keystrokes jump into the guess box.
 * Run: node src/useTypeToGuess.check.js
 */
import assert from "node:assert/strict";
import { shouldRouteKeyToGuess } from "./useTypeToGuess.js";

const body = { closest: () => null };
const input = { closest: () => ({}) };
const key = (k, extra = {}) => ({ key: k, target: body, ...extra });

assert.equal(shouldRouteKeyToGuess(key("a")), true, "a letter starts a guess");
assert.equal(shouldRouteKeyToGuess(key(" ")), false, "Space stays play/pause");
assert.equal(shouldRouteKeyToGuess(key("Enter")), false, "Enter still advances");
assert.equal(shouldRouteKeyToGuess(key("a", { metaKey: true })), false, "shortcuts untouched");
assert.equal(shouldRouteKeyToGuess(key("a", { target: input })), false, "already typing somewhere");
assert.equal(shouldRouteKeyToGuess(key("a", { defaultPrevented: true })), false);

console.log("useTypeToGuess.check: ok");
