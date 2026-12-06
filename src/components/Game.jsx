import { useEffect, useMemo, useRef, useState } from "react";
import { isCorrect, matchesAnyArtist, isAlmost, isAlmostAnyArtist } from "../match.js";
import { usePreviewPlayer } from "../usePreviewPlayer.js";
import { useSpaceTogglePlay } from "../useSpaceTogglePlay.js";
import { useTypeToGuess } from "../useTypeToGuess.js";
import {
  isAudioWarm,
  warmAudioUrl,
  warmTrackPreview,
  patchRoundsPreview,
  warmUpcomingRounds,
  CUE_FAIL_MS,
} from "../previewWarm.js";
import { celebrateSolve, fireConfetti, shakeEl } from "../fx.js";
import { loadLocalProfile } from "../localProfile.js";
import {
  isNoPreviewError,
  renderRoundCard,
  roundSharePayload,
  warmShareCover,
} from "../shareScore.js";
import { nextSpareTrack } from "../deadPreview.js";
import { titleHintMask, displayTitle } from "../titleHint.js";
import { useAutoTitleHint } from "../useAutoTitleHint.js";
import { useRoundNudge } from "../useRoundNudge.js";
import GuessMedia from "./GuessMedia.jsx";
import VinylDeck from "./VinylDeck.jsx";
import GuessSuggest, { useGuessSuggest } from "./GuessSuggest.jsx";
import GuessTransport from "./GuessTransport.jsx";
import ShareScoreButton from "./ShareScoreButton.jsx";
import SharePreviewDialog from "./SharePreviewDialog.jsx";
import ScrubbableVinyl from "./ScrubbableVinyl.jsx";
import PenaltyPop from "./PenaltyPop.jsx";
import AlmostFlash from "./AlmostFlash.jsx";
import GameOverStats, { GameOverHero } from "./GameOverStats.jsx";
import RoundRevealStats from "./RoundRevealStats.jsx";
import OnboardingCoach from "./OnboardingCoach.jsx";
import PlayerRail from "../multiplayer/PlayerRail.jsx";
import { computeGameStats, resolveRevealMs } from "../gameStats.js";
import { recordPlaylistScore } from "../playlistBests.js";
import { isFastTest, FAST_ROUND_LOG } from "../fastTest.js";
import { useDebugActions } from "../debugRegistry.js";
import {
  STEPS,
  MAX_GUESSES,
  TOTAL,
  ROUND_COUNT,
  titlePointsForGuess,
  streakMultiplier,
  ARTIST_BONUS,
  ALMOST_POINTS,
  SKIP_PENALTY,
  ROUND_MAX_POINTS,
  normalizeAvatar,
  randomAvatar,
  shuffle,
} from "../multiplayer/constants.js";

const YOU_ID = "you";

export default function Game({
  playlist,
  me,
  onExit,
  onReplay,
  onboarding = false,
  frenzy = false,
}) {
  // Already shuffled by App (see soloPool) — reshuffling here would decouple
  // the rounds we play from the previews it warmed.
  const pool = useMemo(() => playlist.tracks || [], [playlist]);
  // Frenzy deals the whole pool and tops up as it runs low (see nextRound).
  const [rounds, setRounds] = useState(() =>
    frenzy ? pool : pool.slice(0, Math.min(ROUND_COUNT, pool.length))
  );
  const usedIdsRef = useRef(new Set(rounds.map((t) => t.id).filter(Boolean)));
  const replacingRef = useRef(false);
  const roundsRef = useRef(rounds);
  roundsRef.current = rounds;
  const rootRef = useRef(null);
  const skipWrapRef = useRef(null);
  const titleFieldRef = useRef(null);

  const { soloName, soloAvatar } = useMemo(() => {
    const local = loadLocalProfile();
    const name =
      me?.displayName?.split(/\s+/)[0]?.trim().slice(0, 16) ||
      local.name ||
      "you";
    const avatar = normalizeAvatar(local.avatar || randomAvatar());
    return { soloName: name, soloAvatar: avatar };
  }, [me?.displayName]);

  const [roundIdx, setRoundIdx] = useState(0);
  const [guessNum, setGuessNum] = useState(0);
  const [phase, setPhase] = useState("play"); // play | over
  const [outcome, setOutcome] = useState(null); // null | win | lose
  const [score, setScore] = useState(0);
  const [bonus, setBonus] = useState(0);
  const [artistBonusTaken, setArtistBonusTaken] = useState(false);
  const [revealedArtist, setRevealedArtist] = useState(null);
  const [titleGuess, setTitleGuess] = useState("");
  const [artistGuess, setArtistGuess] = useState("");
  const [playing, setPlaying] = useState(false);
  const [playBusy, setPlayBusy] = useState(false);
  const [celebrate, setCelebrate] = useState(false);
  const [scrubbing, setScrubbing] = useState(false);
  const [titleHintText, setTitleHintText] = useState("");
  const [skipPop, setSkipPop] = useState(null);
  const [sharePreview, setSharePreview] = useState(false);
  const [almostTitle, setAlmostTitle] = useState(null);
  const [almostArtist, setAlmostArtist] = useState(null);
  /** Near-miss consolation pays once per round, not once per guess. */
  const [almostPaid, setAlmostPaid] = useState(0);
  const [winStreak, setWinStreak] = useState(0);
  const [roundLog, setRoundLog] = useState([]);
  const [playlistBests, setPlaylistBests] = useState(null);
  const [cueReady, setCueReady] = useState(false);
  /** After the first cue, keep the board up and spin the vinyl center instead. */
  const [boardReady, setBoardReady] = useState(false);
  /** Onboarding: pencil cue on the vinyl until the first tap. */
  const [showVinylCoach, setShowVinylCoach] = useState(!!onboarding);

  const { errorMsg, setErrorMsg, play, pause } = usePreviewPlayer();
  const roundStartedAt = useRef(Date.now());

  /**
   * `resolved` and `playBusy` are state, so they still read false to a second
   * handler firing in the same render cycle — an Enter key-repeat, a double
   * tap, or picking a suggestion and hitting Enter. That let one guess resolve
   * the round twice: double score, a duplicate row in the round log, and two
   * playSnippet calls, the second yanking the clip back to 0 a moment after
   * the first started it. These refs give the guards a value that updates now.
   */
  const resolvedRef = useRef(false);
  const playBusyRef = useRef(false);

  const submitGuessRef = useRef(() => {});

  const track = rounds[roundIdx];
  const unlocked = STEPS[Math.min(guessNum, MAX_GUESSES - 1)];
  const resolved = outcome !== null;
  const { playNudge, skipNudge } = useRoundNudge({
    active: phase === "play" && !resolved,
    playing,
    skipCount: guessNum,
    resetKey: roundIdx,
  });
  let skipWrapClass = "btn-skip-wrap";
  if (skipNudge) skipWrapClass += " is-nudging";
  const canControl = !!track;
  // Typing is the one thing you can do before the audio lands — don't block it.
  const canSuggest = phase === "play" && !resolved;
  const roundArtists = track?.artists || [];
  const titleSuggest = useGuessSuggest({
    kind: "track",
    value: titleGuess,
    enabled: canSuggest,
    roundArtists,
    submitPick: (name) => submitGuessRef.current({ title: name }),
  });
  const artistSuggest = useGuessSuggest({
    kind: "artist",
    value: artistGuess,
    enabled: canSuggest && !revealedArtist,
    roundArtists,
    submitPick: (name) => submitGuessRef.current({ artist: name }),
  });

  const players = useMemo(
    () => [
      {
        id: YOU_ID,
        name: soloName,
        avatar: soloAvatar,
        color: soloAvatar.color,
        score,
        connected: true,
        left: false,
        isHost: true,
      },
    ],
    [soloName, soloAvatar, score]
  );

  function resetInRound() {
    setGuessNum(0);
    setOutcome(null);
    setBonus(0);
    setArtistBonusTaken(false);
    setRevealedArtist(null);
    setCelebrate(false);
    setTitleGuess("");
    setArtistGuess("");
    setTitleHintText("");
    setSkipPop(null);
    setAlmostTitle(null);
    setAlmostArtist(null);
    setAlmostPaid(0);
    setPhase("play");
    resolvedRef.current = false;
    roundStartedAt.current = Date.now();
  }

  function pushRoundResult({ won, artistClaimed }) {
    const wallMs =
      roundStartedAt.current != null
        ? Date.now() - roundStartedAt.current
        : null;
    const t = track;
    setRoundLog((prev) => [
      ...prev,
      {
        won: !!won,
        artistClaimed: !!artistClaimed,
        wallMs,
        unlockStep: guessNum,
        title: t?.name || null,
        artist: (t?.artists || []).join(", ") || null,
        cover: t?.cover || null,
      },
    ]);
  }

  /** Same round number; pull another track from the playlist/chart pool. */
  async function replaceDeadTrack(deadTrack) {
    if (replacingRef.current) return false;
    replacingRef.current = true;
    try {
      const used = usedIdsRef.current;
      if (deadTrack?.id) used.add(deadTrack.id);

      // Try spares until one resolves a preview (or pool runs out).
      for (;;) {
        const spare = nextSpareTrack(pool, used, deadTrack?.id);
        if (!spare) {
          return false;
        }
        used.add(spare.id);
        const url = await warmTrackPreview(spare);
        if (!url) continue;
        const patched = { ...spare, previewUrl: url };
        setRounds((rs) => {
          const copy = [...rs];
          copy[roundIdx] = patched;
          return copy;
        });
        stopAudio();
        resetInRound();
        return true;
      }
    } finally {
      replacingRef.current = false;
    }
  }

  // Cue current track (hold UI if cold) and keep upcoming rounds warm.
  useEffect(() => {
    if (phase !== "play" || !track?.id) return;
    let cancelled = false;
    const failTimer = setTimeout(() => {
      if (cancelled) return;
      setCueReady(true);
      setBoardReady(true);
    }, CUE_FAIL_MS);
    (async () => {
      const hot =
        track.previewUrl && isAudioWarm(track.previewUrl);
      // First song: full “cueing…” text. Later: stay ready while we top up.
      if (!hot && !boardReady) setCueReady(false);

      let url = track.previewUrl || null;
      if (url) {
        await warmAudioUrl(url);
      } else {
        url = await warmTrackPreview(track);
      }
      if (cancelled) return;

      if (!url) {
        const ok = await replaceDeadTrack(track);
        if (!cancelled && !ok) {
          setCueReady(true);
          setBoardReady(true);
          window.setTimeout(() => {
            if (!cancelled) nextRound();
          }, 700);
        }
        return;
      }

      setRounds((rs) => patchRoundsPreview(rs, roundIdx, url));
      if (!cancelled) {
        setCueReady(true);
        setBoardReady(true);
      }

      warmUpcomingRounds(() => roundsRef.current, setRounds, roundIdx, 2);
    })();
    return () => {
      cancelled = true;
      clearTimeout(failTimer);
      setCueReady(true);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [track?.id, roundIdx, phase]);

  // Stop playback whenever the track changes (and on unmount).
  useEffect(() => {
    stopAudio();
    setScrubbing(false);
    setPlayBusy(false);
    return stopAudio;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [roundIdx, track?.id]);

  function stopAudio() {
    pause();
    setPlaying(false);
    playBusyRef.current = false;
    setPlayBusy(false);
  }

  async function playSnippet(seconds) {
    if (!track) return;
    // Full preview after a live snippet: don't pause first — play() extends
    // in place. A pause+replay drops the gesture and trips autoplay.
    if (!(seconds == null && playing)) {
      pause();
      setPlaying(false);
    }
    playBusyRef.current = true;
    setPlayBusy(true);
    try {
      await play(track, seconds, { onStop: () => setPlaying(false) });
      setPlaying(true);
    } catch (e) {
      setPlaying(false);
      if (isNoPreviewError(e) && phase === "play" && outcome === null) {
        const ok = await replaceDeadTrack(track);
        if (!ok) {
          window.setTimeout(() => {
            setErrorMsg(null);
            nextRound();
          }, 700);
        }
      }
    } finally {
      playBusyRef.current = false;
      setPlayBusy(false);
    }
  }

  async function togglePlay() {
    if (!track || phase !== "play" || playBusyRef.current) return;
    if (onboarding && showVinylCoach) setShowVinylCoach(false);
    if (playing) {
      stopAudio();
      return;
    }
    const secs = resolved ? null : unlocked;
    await playSnippet(secs);
  }

  useSpaceTogglePlay(togglePlay, phase === "play" && !!track && !sharePreview);
  useTypeToGuess(titleFieldRef, phase === "play" && !!track && !resolved && !sharePreview);

  function startPlay() {
    if (!track || phase !== "play" || playBusyRef.current || playing || resolved) return;
    if (onboarding && showVinylCoach) setShowVinylCoach(false);
    playSnippet(unlocked);
  }

  function onVinylScrubStart() {
    setScrubbing(true);
    pause();
    setPlaying(false);
    playBusyRef.current = false;
    setPlayBusy(false);
  }

  function onVinylScrubEnd() {
    setScrubbing(false);
  }

  // Skip only: unlock more audio, or lose the round when steps are exhausted.
  function consumeGuess() {
    const nextNum = guessNum + 1;
    if (nextNum >= MAX_GUESSES) {
      resolvedRef.current = true;
      pushRoundResult({ won: false, artistClaimed: artistBonusTaken });
      setWinStreak(0);
      setOutcome("lose");
      playSnippet(null); // full preview until next song
    } else {
      setGuessNum(nextNum);
    }
  }

  function submitGuess(overrides = {}) {
    if (phase !== "play" || resolved || resolvedRef.current) return;
    const title = String(
      overrides.title !== undefined ? overrides.title : titleGuess
    ).trim();
    const artist = String(
      overrides.artist !== undefined ? overrides.artist : artistGuess
    ).trim();
    if (!title && !artist) return;

    titleSuggest.dismiss();
    artistSuggest.dismiss();

    const titleOk = title ? isCorrect(title, track.name) : false;
    const artistOk = artist ? matchesAnyArtist(artist, track.artists) : false;
    const titleAlmost = title && !titleOk && isAlmost(title, track.name);
    const artistAlmost =
      artist && !artistOk && !artistBonusTaken && isAlmostAnyArtist(artist, track.artists);
    const win = titleOk;

    setTitleGuess("");

    // Correct artist = small bonus + locks the field. Title still pays full.
    let artistPts = 0;
    if (artistOk && !artistBonusTaken) {
      const locked = (track.artists || []).join(", ");
      artistPts = ARTIST_BONUS;
      setArtistBonusTaken(true);
      setRevealedArtist(locked);
      setArtistGuess("");
      setBonus(artistPts);
      setScore((s) => s + artistPts);
    } else if (!artistBonusTaken) {
      setArtistGuess("");
    }

    if (win) {
      resolvedRef.current = true;
      const streak = winStreak + 1;
      const mult = streakMultiplier(streak);
      const titlePts = Math.round(titlePointsForGuess(guessNum) * mult);
      const solveMs = Date.now() - roundStartedAt.current;
      setWinStreak(streak);
      setScore((s) => s + titlePts);
      pushRoundResult({
        won: true,
        artistClaimed: artistBonusTaken || artistPts > 0,
      });
      setOutcome("win");
      setCelebrate(true);
      // A 2s solve should look nothing like a 20s crawl.
      celebrateSolve(rootRef.current, {
        intensity: 1 - Math.min(1, solveMs / 1000 / TOTAL),
      });
      playSnippet(null); // full preview until next song
    } else {
      stopAudio();
      // Unlimited guesses — only Skip unlocks more audio / ends the round.
      if (titleAlmost) setAlmostTitle(Date.now());
      if (artistAlmost) setAlmostArtist(Date.now());
      if (!artistOk && !titleAlmost && !artistAlmost) shakeEl(rootRef.current);
      // Being nearly right is worth something — but only once a round.
      let almostPts = 0;
      if ((titleAlmost || artistAlmost) && !almostPaid) {
        almostPts = ALMOST_POINTS;
        setAlmostPaid(almostPts);
        setScore((s) => s + almostPts);
      }
    }
  }
  submitGuessRef.current = submitGuess;

  function skip() {
    if (phase !== "play" || resolved || resolvedRef.current) return;
    setTitleGuess("");
    if (!revealedArtist) setArtistGuess("");
    // Final skip ends the round with a full preview — keep audio if it's live.
    if (guessNum + 1 < MAX_GUESSES) stopAudio();
    setSkipPop(Date.now());
    shakeEl(skipWrapRef.current);
    consumeGuess();
  }


  // Free title hint on the round clock (30s into the round).
  useAutoTitleHint({
    active: phase === "play" && !resolved && !!track?.name && !titleHintText,
    raceMode: "classic",
    roundStartedAt: roundStartedAt.current,
    roundEndsAt: null,
    resetKey: roundIdx,
    onDue: () => setTitleHintText(titleHintMask(track.name)),
  });

  // The reveal is where the share button appears, so spend that idle moment
  // fetching the artwork the card needs. Also covers the game-over wrap card,
  // whose cover is the fastest round's — already warmed by then.
  //
  // Deliberately does NOT warm upcoming audio: the full clip is playing right
  // now, and pulling the next MP3s alongside it competes with playback.
  useEffect(() => {
    if (phase !== "play" || !resolved) return;
    warmShareCover(track?.cover);
  }, [phase, resolved, roundIdx]); // eslint-disable-line react-hooks/exhaustive-deps

  /** Frenzy ran through the pool — reshuffle it, never repeating the last song. */
  function refillFrenzy() {
    const lastId = rounds[rounds.length - 1]?.id;
    let more = shuffle(pool);
    if (more.length > 1 && more[0]?.id === lastId) more = [...more.slice(1), more[0]];
    // Stale previewUrls get re-warmed by the cue effect like any other round.
    setRounds((rs) => [...rs, ...more]);
  }

  /** Frenzy only: stop the run and show the wrap. */
  function endFrenzy() {
    stopAudio();
    setErrorMsg(null);
    if (!roundLog.length) {
      onExit?.();
      return;
    }
    setPhase("over");
  }

  function nextRound() {
    stopAudio();
    setErrorMsg(null);
    if (frenzy && roundIdx + 2 >= rounds.length) refillFrenzy();
    if (!frenzy && roundIdx + 1 >= rounds.length) {
      if (onboarding) {
        onExit?.();
        return;
      }
      setPhase("over");
      return;
    }
    setRoundIdx((i) => i + 1);
    resetInRound();
  }

  useEffect(() => {
    if (phase !== "play" || !resolved || sharePreview) return;
    function onKey(e) {
      if (e.key !== "Enter" || e.repeat) return;
      // Focused buttons already activate on Enter — don't double-advance.
      if (e.target.closest("button, a, input, textarea, select")) return;
      e.preventDefault();
      nextRound();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [phase, resolved, sharePreview, roundIdx]); // eslint-disable-line react-hooks/exhaustive-deps

  function restart() {
    onExit();
  }

  function playAgain() {
    if (onReplay) onReplay();
    else window.location.reload();
  }

  useEffect(() => {
    if (onboarding) return;
    if (phase === "over") fireConfetti("victory");
  }, [phase, onboarding]);

  useEffect(() => {
    if (onboarding) return;
    if (phase !== "over") return;
    // Frenzy scores aren't comparable to 5-round runs — keep a separate best.
    const baseId = playlist?.id || playlist?.name || "solo";
    const id = frenzy ? `${baseId}:frenzy` : baseId;
    const name = `${playlist?.name || "Solo"}${frenzy ? " · frenzy" : ""}`;
    setPlaylistBests(recordPlaylistScore(id, name, score));
  }, [phase, onboarding]); // eslint-disable-line react-hooks/exhaustive-deps

  const endStats = useMemo(
    () => (phase === "over" ? computeGameStats(roundLog, { score }) : null),
    [phase, roundLog, score]
  );

  const maxScore =
    (frenzy ? Math.max(1, roundLog.length) : rounds.length) * ROUND_MAX_POINTS;
  const spinning = (playing || celebrate) && !scrubbing;

  function endFast() {
    stopAudio();
    setRoundLog(FAST_ROUND_LOG);
    setScore(880);
    setPlaylistBests(
      recordPlaylistScore(
        playlist?.id || playlist?.name || "solo",
        playlist?.name || "Solo",
        880
      )
    );
    setPhase("over");
  }

  const debugActions = useMemo(() => {
    if (!isFastTest()) return [];
    const acts = [];
    if (phase !== "over") {
      acts.push(
        { id: "end", label: "jump to wrap (fake stats)", run: endFast },
        {
          id: "max-skip",
          label: "max unlock (skip bar)",
          run: () => setGuessNum(MAX_GUESSES - 1),
        },
        {
          id: "clear-fields",
          label: "clear guess fields",
          run: () => {
            setTitleGuess("");
            setArtistGuess("");
          },
        }
      );
    } else {
      acts.push({
        id: "replay",
        label: "play again (remount)",
        run: () => (onReplay ? onReplay() : window.location.reload()),
      });
    }
    acts.push({
      id: "exit",
      label: "exit to picker",
      run: () => onExit?.(),
    });
    return acts;
  }, [phase]); // eslint-disable-line react-hooks/exhaustive-deps

  useDebugActions("solo", debugActions);

  function roundShareOpts() {
    const won = outcome === "win";
    const logged = roundLog[roundIdx];
    return {
      title: displayTitle(track.name),
      artist: (track.artists || []).join(", "),
      won,
      wallMs: won
        ? logged?.wallMs ??
          resolveRevealMs({ startedAt: roundStartedAt.current })
        : null,
      unlockedSec: unlocked,
      round: roundIdx + 1,
      playlistName: playlist?.name || "",
      cover: track.cover || null,
    };
  }

  return (
    <>
    <div
      ref={rootRef}
      className={`game mp-board mp-board--solo ${onboarding ? "game--onboarding" : ""} ${outcome === "win" ? "game--win" : ""} ${outcome === "lose" ? "game--lose" : ""}`}
    >
      <div className="mp-board-main">
        <div className="game-head">
          {/* The results screen has its own "pick another playlist" — one is enough. */}
          {phase !== "over" && (
            <button className="btn btn-mini" onClick={onExit}>
              {onboarding ? "skip demo" : "← exit"}
            </button>
          )}
          <div className="scoreboard">
            <span className="scoreboard-label">
              {onboarding ? "demo" : frenzy ? "frenzy" : "solo"}
            </span>
            <span className="scoreboard-value">{playlist.name}</span>
          </div>
        </div>

        {phase !== "over" && (
          <div className="now-playing">
            {/* Playlist name already sits in the scoreboard top-right. */}
            <span className="np-round">
              {frenzy
                ? `record ${roundIdx + 1} · frenzy`
                : `record ${roundIdx + 1} / ${rounds.length}`}
            </span>
          </div>
        )}

        {/* The board renders straight away — GuessMedia's own `cueing` state
            (spinner on the vinyl) covers the wait. Round 1 used to sit behind
            a bare text loader for as long as the fetch took. */}
        {phase === "play" && (
          <>
            <PlayerRail
              players={players}
              unlockByPlayer={{ [YOU_ID]: guessNum }}
            />

            <VinylDeck
              open={resolved}
              panel={
                resolved ? (
                  <>
                    <RoundRevealStats
                      key={roundIdx}
                      youWon={outcome === "win"}
                      wallMs={
                        roundLog[roundIdx]?.wallMs ??
                        resolveRevealMs({ startedAt: roundStartedAt.current })
                      }
                      almostPts={almostPaid}
                    />
                    <span className="vinyl-deck-title">
                      {displayTitle(track.name)}
                    </span>
                    <span className="vinyl-deck-artist">
                      {track.artists.join(", ")}
                    </span>
                  </>
                ) : null
              }
            >
              <div className="onboard-vinyl-anchor">
                {onboarding && showVinylCoach && cueReady && !resolved && (
                  <OnboardingCoach />
                )}
                <GuessMedia
                  mode="vinyl"
                  revealed={resolved}
                  spinning={spinning}
                  celebrate={celebrate}
                  cover={track.cover}
                  title={displayTitle(track.name)}
                  artist={(track.artists || []).join(", ")}
                  canControl={canControl && cueReady}
                  interactive={canControl && cueReady}
                  cueing={!cueReady}
                  hideSpinNudge={onboarding}
                  vinylTitle={
                    canControl && cueReady
                      ? playing
                        ? "click to pause · drag to scrub"
                        : "click to play · drag to scrub"
                      : undefined
                  }
                  onTogglePlay={togglePlay}
                  onScrubStart={onVinylScrubStart}
                  onScrubEnd={onVinylScrubEnd}
                />
              </div>
            </VinylDeck>

            {errorMsg && !resolved && (
              <div className="error-banner">{errorMsg}</div>
            )}

            <div className="progress">
              <div className="progress-track">
                <div
                  className="progress-fill"
                  style={{
                    width: `${(unlocked / TOTAL) * 100}%`,
                  }}
                />
                {STEPS.map((s) => (
                  <span
                    key={s}
                    className="progress-tick"
                    style={{ left: `${(s / TOTAL) * 100}%` }}
                  />
                ))}
              </div>
              <div className="progress-labels">
                <span>0:00</span>
                <span>
                  {unlocked}s unlocked
                  {!resolved && guessNum < MAX_GUESSES - 1 && (
                    <span className="progress-next">
                      {" "}
                      → {STEPS[guessNum + 1]}s
                    </span>
                  )}
                </span>
              </div>
            </div>

            {/* Stays mounted through the reveal so the fields can collapse
                smoothly instead of vanishing and snapping the card's height. */}
            <div
              className={`guess-input-wrap${resolved ? " is-answered" : ""}`}
            >
              <div className="guess-fields-tray">
              <div className="guess-fields">
                  <div className="guess-title-row">
                    <div className="guess-title-field" ref={titleFieldRef}>
                      <input
                        className={`guess-input${titleHintText ? " guess-input--hint" : ""}`}
                        placeholder={titleHintText || "type the song title…"}
                        value={titleGuess}
                        {...titleSuggest.inputProps}
                        onChange={(e) => {
                          setAlmostTitle(null);
                          setTitleGuess(e.target.value);
                        }}
                        onKeyDown={(e) => {
                          if (titleSuggest.handleKeyDown(e)) return;
                          if (e.key === "Enter" && !e.repeat) submitGuess();
                        }}
                      />
                      <GuessSuggest suggest={titleSuggest} />
                      <AlmostFlash
                        token={almostTitle}
                        onDone={() => setAlmostTitle(null)}
                      />
                    </div>
                  </div>
                  <div className="guess-artist-row">
                    <div className="guess-artist-field">
                      <input
                        className={`guess-input${revealedArtist ? " guess-input--locked" : ""}`}
                        placeholder="artist…"
                        value={revealedArtist || artistGuess}
                        disabled={!!revealedArtist}
                        {...artistSuggest.inputProps}
                        onChange={(e) => {
                          setAlmostArtist(null);
                          setArtistGuess(e.target.value);
                        }}
                        onKeyDown={(e) => {
                          if (artistSuggest.handleKeyDown(e)) return;
                          if (e.key === "Enter" && !e.repeat) submitGuess();
                        }}
                      />
                      <GuessSuggest suggest={artistSuggest} />
                      <AlmostFlash
                        token={almostArtist}
                        onDone={() => setAlmostArtist(null)}
                      />
                    </div>
                    <GuessTransport
                      playing={playing}
                      busy={playBusy}
                      canPlay={canControl && cueReady && !resolved}
                      playLabel={`Play ${unlocked}s`}
                      nudge={playNudge}
                      onPlay={startPlay}
                      onPause={stopAudio}
                    />
                  </div>
                </div>
                </div>
                <div className="guess-actions">
                  {resolved ? (
                    <>
                      {!onboarding && (
                        <button
                          className="btn btn-share"
                          onClick={() => setSharePreview(true)}
                        >
                          <span className="btn-label">share</span>
                          <span className="btn-hint">image</span>
                        </button>
                      )}
                      {frenzy && (
                        <button className="btn btn-frenzy-stop" onClick={endFrenzy}>
                          <span className="btn-label">stop</span>
                          <span className="btn-hint">results</span>
                        </button>
                      )}
                      <button className="btn btn-play" onClick={nextRound}>
                        <span className="btn-label">
                          {!frenzy && roundIdx + 1 >= rounds.length ? (
                            onboarding ? (
                              "continue"
                            ) : (
                              "results"
                            )
                          ) : (
                            <>
                              next
                              <span className="btn-next-arrow"> →</span>
                            </>
                          )}
                        </span>
                        <span className="btn-hint">enter</span>
                      </button>
                    </>
                  ) : (
                    <>
                      <div className={skipWrapClass} ref={skipWrapRef}>
                        <button
                          className="btn btn-skip"
                          onClick={skip}
                          disabled={!cueReady}
                        >
                          <span className="btn-label">skip</span>
                          <span className="btn-hint">+audio</span>
                        </button>
                        <PenaltyPop
                          token={skipPop}
                          pts={SKIP_PENALTY}
                          onDone={() => setSkipPop(null)}
                        />
                      </div>
                      <button
                        className="btn btn-guess"
                        onClick={submitGuess}
                        disabled={!titleGuess.trim() && !artistGuess.trim()}
                      >
                        <span className="btn-label">guess</span>
                        <span className="btn-hint">enter</span>
                      </button>
                    </>
                  )}
                </div>
              </div>
          </>
        )}

        {phase === "over" && (
          <div className="gameover">
            <GameOverHero score={score} maxScore={maxScore} />
            {endStats && (
              <GameOverStats stats={endStats} bests={playlistBests} />
            )}
            <div className="gameover-actions">
              <ShareScoreButton
                mode="solo"
                score={score}
                maxScore={maxScore}
                stats={endStats}
                playlistName={playlist?.name || ""}
              />
              <button className="btn btn-big btn-play" onClick={playAgain}>
                play again
              </button>
              <button className="btn btn-big btn-online" onClick={restart}>
                pick another playlist
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
    {sharePreview && track && (
      <SharePreviewDialog
        heading="share this round"
        render={() => renderRoundCard(roundShareOpts())}
        text={roundSharePayload(roundShareOpts()).text}
        filename="guessify-round.png"
        onClose={() => setSharePreview(false)}
      />
    )}
    </>
  );
}
