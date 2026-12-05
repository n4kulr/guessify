# Guessify

`npm test` runs every `src/*.check.js` and `api/*.check.js`. Architecture boundaries are enforced in `src/boundaries.check.js`; game numbers live in `src/multiplayer/constants.js`. What those can't catch:

- Spotify is for library and cover art only. Audio is iTunes/Deezer previews resolved at play time; a dead preview swaps silently without costing the round.
- Party and online guests must work with a nickname and no Spotify login.
- The party Worker's Durable Object owns score and round state; clients render it. Phase changes go through `src/multiplayer/roomPhase.js`.
- Fuzzy title/artist matching goes through `src/match.js`.
- UI: theme CSS variables, never literal colors. Reuse `.btn` variants; a new button gets a click SFX (rising pitch = go, falling = back).
- Write for a reader new to the code: descriptive names, small functions, a comment on *why* for scoring, matching, snippet timing and socket messages.
