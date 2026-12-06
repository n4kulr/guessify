// Shared game constants (imported by PartyKit room + React clients).
// 2s was a brutal cold open — the first listen now gives you something to work
// with. Still six rungs (so the skip budget is unchanged) topping out at 20s.
export const STEPS = [4, 7, 10, 13, 16, 20];
export const MAX_GUESSES = STEPS.length;
export const TOTAL = STEPS[STEPS.length - 1];
export const ROUND_COUNT = 5;

/** Points for nailing the title before skip/hint cuts. */
export const TITLE_POINTS = 500;
/** Small bonus for revealing the artist first (hint + a little score). */
export const ARTIST_BONUS = 100;
/** Cut from this round's title payout each skip (not banked score). */
export const SKIP_PENALTY = 40;
/** Consolation for a wrong-but-very-close title/artist guess (once a round). */
export const ALMOST_POINTS = 25;
/** @deprecated use TITLE_POINTS */
export const TITLE_POINTS_SONG_FIRST = TITLE_POINTS;
/** @deprecated title is never reduced after artist */
export const TITLE_POINTS_AFTER_ARTIST = TITLE_POINTS;
/** Max points from one round (title + artist). */
export const ROUND_MAX_POINTS = TITLE_POINTS + ARTIST_BONUS;

/** Votes to advance after reveal: every active player in the room. */
export function nextVotesNeeded(playerCount) {
  return Math.max(1, Number(playerCount) || 1);
}

/** Players still in the race (not left, and currently connected when flagged). */
export function activePlayerCount(players = []) {
  return players.filter((p) => p && !p.left && p.connected !== false).length;
}

/** True when every active player has unlocked the full snippet via skip. */
export function allPlayersMaxUnlocked(players = [], unlockByPlayer = {}) {
  const active = players.filter((p) => p && !p.left && p.connected !== false);
  if (!active.length) return false;
  return active.every(
    (p) => (unlockByPlayer?.[p.id] ?? 0) >= MAX_GUESSES - 1
  );
}

/**
 * Title payout for this round after skip/hint cuts.
 * Banked score from earlier rounds is never touched — only what you earn now.
 */
export function titlePointsForGuess(skips = 0) {
  const n = Math.max(0, Math.floor(Number(skips) || 0));
  return Math.max(0, TITLE_POINTS - n * SKIP_PENALTY);
}

/**
 * Back-to-back solves pay a bonus: 2 in a row +10%, 3 or more +25%.
 * @param {number} winStreak wins in a row *including* the one just scored
 */
export function streakMultiplier(winStreak = 0) {
  const n = Math.max(0, Math.floor(Number(winStreak) || 0));
  if (n >= 3) return 1.25;
  if (n === 2) return 1.1;
  return 1;
}

/** Timed (45s) rounds: wall-clock length before reveal. */
export const TIMED_ROUND_MS = 45_000;

/**
 * Coyote time: the server keeps a timed round open this long past the buzzer.
 * Clients still show 0:00 at `roundEndsAt`; the grace only absorbs the trip a
 * guess typed at 0.1s left takes over a phone network, so the buzzer feels fair.
 */
export const TIMED_GUESS_GRACE_MS = 300;

/** Minimum gap between one player's guesses (each one rebroadcasts the room). */
export const GUESS_GAP_MS = 250;

/** Auto title hint: last 10s of a timed round, or 30s into an unsolved classic one. */
export const HINT_BEFORE_TIMED_END_MS = 10_000;
export const HINT_AFTER_CLASSIC_MS = 30_000;

/**
 * Is the free title hint due yet? Timed rounds count back from the reveal;
 * classic rounds have no deadline so they count up from the start.
 * Classic ends the moment someone nails the title, so a round still in `play`
 * is by definition unsolved — callers only need to check the phase.
 */
export function isHintDue(
  { raceMode, roundStartedAt, roundEndsAt } = {},
  now = Date.now()
) {
  if (!roundStartedAt) return false;
  if (normalizeRaceMode(raceMode) === "timed") {
    return !!roundEndsAt && now >= roundEndsAt - HINT_BEFORE_TIMED_END_MS;
  }
  return now - roundStartedAt >= HINT_AFTER_CLASSIC_MS;
}
/** Drop title payout by this much per place after 1st in timed mode. */
export const TIMED_PLACE_STEP = 80;

/**
 * Timed scoreboard: place 0 (fastest) gets full titlePts; each later place −80.
 * Timed rounds pass TITLE_POINTS here so speed — not skip count — decides rank pay.
 */
export function timedTitlePoints(titlePts, placeIndex = 0) {
  const place = Math.max(0, Math.floor(Number(placeIndex) || 0));
  return Math.max(0, Math.floor(Number(titlePts) || 0) - place * TIMED_PLACE_STEP);
}

/** Frenzy: endless rounds — a lobby race mode, and the ⚡ toggle in the solo picker. */
export const FRENZY_ENABLED = true;

/** classic | timed | frenzy. Frenzy plays classic rules with no round cap. */
export function normalizeRaceMode(mode) {
  return mode === "timed" || mode === "frenzy" ? mode : "classic";
}

/** Timed: artist lock is per player. Classic: first claim reveals for everyone. */
export function myRevealedArtist(state, playerId) {
  if (!state || !playerId) return null;
  if (normalizeRaceMode(state.raceMode) === "timed") {
    return state.artistByPlayer?.[playerId] || null;
  }
  return state.revealedArtist || null;
}

/**
 * Seconds unlocked for a player's personal skip step (multiplayer).
 * Prefers unlockByPlayer[playerId]; falls back to legacy shared unlocked /
 * own skip count so a stale Party Worker still grows the bar.
 */
export function unlockSecondsFor(unlockByPlayer, playerId, legacy) {
  if (
    unlockByPlayer != null &&
    playerId &&
    Object.prototype.hasOwnProperty.call(unlockByPlayer, playerId)
  ) {
    const step = unlockByPlayer[playerId] ?? 0;
    return STEPS[Math.min(Math.max(0, step), MAX_GUESSES - 1)];
  }
  if (playerId && legacy?.guesses?.length) {
    const skips = legacy.guesses.filter((g) => g.playerId === playerId && g.skip).length;
    if (skips > 0) return STEPS[Math.min(skips, MAX_GUESSES - 1)];
  }
  if (typeof legacy?.unlocked === "number") return legacy.unlocked;
  if (typeof legacy?.guessNum === "number") {
    return STEPS[Math.min(Math.max(0, legacy.guessNum), MAX_GUESSES - 1)];
  }
  return STEPS[0];
}

// Open Peeps bust presets live in /public/peeps/peep-1.svg … peep-105.svg
export const PEEP_COUNT = 105;

export const PLAYER_COLORS = [
  "#e2b714", // serika
  "#7aa2f7", // tokyo night
  "#ff7a90", // bento
  "#bd93f9", // dracula
  "#88c0d0", // nord
  "#f66e0d", // lamia
  "#f5c2e7", // catppuccin
  "#ebbcba", // rosé pine
  "#e9d5c6", // olivia
  "#d79921", // gruvbox
  "#5dba63", // matrix
  "#f7768e", // tokyo pink
];

export function peepSrc(peep) {
  const n = Math.min(PEEP_COUNT, Math.max(1, Number(peep) || 1));
  return `/peeps/peep-${n}.svg`;
}

/** Uniform int in [0, maxExclusive). Prefers crypto; falls back to Math.random. */
function randomInt(maxExclusive) {
  const max = Math.max(0, Math.floor(maxExclusive));
  if (max <= 0) return 0;
  const cryptoObj = typeof globalThis !== "undefined" ? globalThis.crypto : null;
  if (cryptoObj?.getRandomValues) {
    const buf = new Uint32Array(1);
    cryptoObj.getRandomValues(buf);
    return buf[0] % max;
  }
  return Math.floor(Math.random() * max);
}

export function randomAvatar() {
  return {
    peep: 1 + randomInt(PEEP_COUNT),
    color: PLAYER_COLORS[randomInt(PLAYER_COLORS.length)],
  };
}

/** Lobby name pools by archetype — mix lengths + styles so it doesn't read generated. */
export const NAME_ARCHETYPES = {
  compounds: [
    "lampmoth", "dampsocks", "wetcardboard", "gravyboat", "softserve",
    "tinfoilhat", "mosscovered", "quietstorm", "brickwall", "papercut",
  ],
  numbered: [
    "kian04", "noodle07", "marlo23", "zaine17", "obie06",
    "tam0k", "vex21", "rhys09", "juno12", "cass88",
  ],
  stylized: [
    "kaii", "jvnior", "syyd", "mattr", "nikaa",
    "roshhh", "drewww", "elll", "beniii", "aris_",
  ],
  ironic: [
    "notdrake", "certifiedyapper", "localmenace", "mildlyhungry", "guyfromthebus",
    "professionalliar", "tunnelvision", "spotifywrapped2019", "sorryimlate", "thirdplace",
  ],
  short: ["oz", "jnk", "vrm", "dux", "kro"],
  underscore: ["_slugbait", "x_hollow", "bean_", "__rue", "low_res"],
  caps: [
    "SilentJoy", "PaperTiger", "BlueHourGlass", "NorthFacing", "TapeDeck",
    "Vagrant", "MidnightRun", "GhostOfTuesday", "SlowBurn", "Ferro",
  ],
  camel: [
    "ZaneRuns", "KiraPlays", "MattOnMic", "AceOfLows", "RyeBread",
    "TheRealOtis", "JustNoahThings", "CallMeVee", "DevWithADream", "NotYourGuy",
  ],
  // Spaces / periods / birth years — strong “real person” signal. Cap 1–2 per lobby.
  dad: [
    "Greg_Sullivan", "David Holt", "Paul.Mercer", "AndrewJTan", "SteveWilkinson",
    "MartinB", "Chris O'Dea", "RobertLeung", "TonyMcGrath", "Ian_Fraser",
    "DaveM1968", "Karen_1972", "Mike74", "JenniferA1969", "Rick_1965",
    "PeterK1971", "Sue1970", "GaryW66", "Lisa_M_1973", "BigMike62",
    "GregFishes", "DadOfThree", "GolfDad74", "Coach_Reilly", "PapaBear1967",
    "SundayCyclist", "HandymanHal", "Grillmaster_Ken", "BBQ_Bruce", "RetiredRon",
  ],
};

/** One bot-pool name that fits a nickname field of `maxLength`. */
export function randomBotName(maxLength = 16) {
  const pool = Object.values(NAME_ARCHETYPES)
    .flat()
    .filter((n) => n.length <= maxLength);
  return pool[randomInt(pool.length)];
}

export function normalizeAvatar(raw, fallbackColor = PLAYER_COLORS[0]) {
  const a = raw && typeof raw === "object" ? raw : {};
  // Migrate old eyes/mouth avatars → random peep
  let peep = Number(a.peep);
  if (!Number.isFinite(peep) || peep < 1 || peep > PEEP_COUNT) {
    peep = 1 + randomInt(PEEP_COUNT);
  }
  const color =
    typeof a.color === "string" && /^#[0-9a-fA-F]{6}$/.test(a.color)
      ? a.color
      : fallbackColor;
  return { peep: Math.floor(peep), color };
}

export function makeRoomCode() {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  let code = "";
  for (let i = 0; i < 6; i++) {
    code += alphabet[bytes[i] % alphabet.length];
  }
  return code;
}

export function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
