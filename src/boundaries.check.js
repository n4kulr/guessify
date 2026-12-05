/**
 * Architecture boundaries that used to live as prose in .cursor/rules.
 * Run: node src/boundaries.check.js
 */
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { SCOPES } from "../api/_lib.js";
import { STEPS, TITLE_POINTS, ARTIST_BONUS, ROUND_COUNT } from "./multiplayer/constants.js";

function sourceFiles(dir) {
  const found = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      found.push(...sourceFiles(path));
    } else if (/\.(js|jsx|mjs)$/.test(name) && !name.includes(".check.")) {
      found.push(path);
    }
  }
  return found;
}

const clientFiles = sourceFiles("src");
const pkg = JSON.parse(readFileSync("package.json", "utf8"));
const envExample = readFileSync(".env.example", "utf8");

// Spotify is library + cover art only: no streaming / playback / Premium scopes.
for (const scope of SCOPES.split(" ")) {
  assert.match(scope, /^(playlist-read-|user-library-read$|user-read-(email|private)$)/, `Spotify scope not allowed: ${scope}`);
}

// Secrets never reach the browser: client code can't read server env, and no
// secret-looking name may sit behind the public VITE_ prefix.
const serverSecrets = envExample
  .split("\n")
  .map((line) => line.split("=")[0].trim())
  .filter((name) => /^[A-Z_]+$/.test(name) && !name.startsWith("VITE_"));
for (const file of clientFiles) {
  const text = readFileSync(file, "utf8");
  assert.doesNotMatch(text, /process\.env/, `${file}: client code must not read process.env`);
  for (const name of serverSecrets) {
    assert.ok(!text.includes(name), `${file}: references server-only ${name}`);
  }
  // Previews come from iTunes/Deezer; never the Web Playback SDK.
  assert.doesNotMatch(text, /sdk\.scdn\.co|Spotify\.Player/, `${file}: Web Playback SDK is off-limits`);
  // UI SFX are synthesized with Web Audio; no bundled sound files.
  assert.doesNotMatch(text, /import[^;]*\.(mp3|wav|ogg)["']/, `${file}: UI sounds must be synthesized`);
}
for (const name of envExample.match(/VITE_[A-Z_]+/g) || []) {
  assert.doesNotMatch(name, /SECRET|TOKEN|KEY|PASSWORD/, `${name} would ship a secret to the browser`);
}
// The multiplayer host is a bare host; partysocket adds the scheme.
assert.doesNotMatch(envExample, /VITE_PARTYKIT_HOST=\w+:\/\//, "VITE_PARTYKIT_HOST must not include a scheme");

// No database: session is an encrypted cookie, bests live in the browser.
const allDeps = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies });
for (const dep of allDeps) {
  assert.doesNotMatch(dep, /^(pg|mysql2?|mongodb|mongoose|redis|ioredis|prisma|@prisma\/.*|@vercel\/(postgres|kv)|@supabase\/.*|drizzle-orm|sqlite3?|better-sqlite3)$/, `database dependency: ${dep}`);
}

// The snippet only grows, and a perfect game is still 3000.
for (let i = 1; i < STEPS.length; i++) {
  assert.ok(STEPS[i] > STEPS[i - 1], "snippet steps must grow");
}
assert.equal(ROUND_COUNT * (TITLE_POINTS + ARTIST_BONUS), 3000);

console.log("boundaries.check: ok");
