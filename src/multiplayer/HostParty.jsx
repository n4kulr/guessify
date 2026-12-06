import { useEffect, useMemo, useRef, useState } from "react";
import QRCode from "qrcode";
import { usePartyRoom } from "./usePartyRoom.js";
import { usePreviewPlayer } from "../usePreviewPlayer.js";
import { useSpaceTogglePlay } from "../useSpaceTogglePlay.js";
import { useTypeToGuess } from "../useTypeToGuess.js";
import { resolvePreview } from "../itunes.js";
import { isAudioWarm, warmAudioUrl, primePlaylistPreviews, CUE_FAIL_MS } from "../previewWarm.js";
import { STEPS, TOTAL, MAX_GUESSES, randomAvatar, normalizeAvatar, unlockSecondsFor, PLAYER_COLORS, nextVotesNeeded, activePlayerCount, SKIP_PENALTY, ROUND_COUNT, myRevealedArtist } from "./constants.js";
import { celebrateSolve, fireConfetti, shakeEl } from "../fx.js";
import GuessMedia from "../components/GuessMedia.jsx";
import VinylDeck from "../components/VinylDeck.jsx";
import GuessSuggest, { useGuessSuggest } from "../components/GuessSuggest.jsx";
import GuessTransport from "../components/GuessTransport.jsx";
import ShareScoreButton from "../components/ShareScoreButton.jsx";
import SharePreviewDialog from "../components/SharePreviewDialog.jsx";
import PenaltyPop from "../components/PenaltyPop.jsx";
import AlmostFlash from "../components/AlmostFlash.jsx";
import GameOverStats, { GameOverHero } from "../components/GameOverStats.jsx";
import RoundRevealStats from "../components/RoundRevealStats.jsx";
import PlayerRail from "./PlayerRail.jsx";
import ProfileEditor from "./ProfileEditor.jsx";
import GuessPopups from "./GuessPopups.jsx";
import { TimedCountdown } from "./TimedHud.jsx";
import LobbyRaceModePicker from "./LobbyRaceModePicker.jsx";
import { loadLocalProfile, saveLocalProfile } from "../localProfile.js";
import { applyThemeForAccent, accentMatchingTheme } from "../themes.js";
import { isNoPreviewError, renderRoundCard, roundSharePayload } from "../shareScore.js";
import { useAutoTitleHint } from "../useAutoTitleHint.js";
import { useRoundNudge } from "../useRoundNudge.js";
import { displayTitle } from "../titleHint.js";
import { computeGameStats, resolveRevealMs } from "../gameStats.js";
import { recordPlaylistScore } from "../playlistBests.js";
import { isFastTest, buildFastPartyEnd } from "../fastTest.js";
import { useDebugActions } from "../debugRegistry.js";
import { normalizeRaceMode } from "./constants.js";

/**
 * Host multiplayer session — picks playlist / starts game; audio plays locally
 * on each device (no shared DJ).
 */
export default function HostParty({
  code,
  playlist,
  me,
  profile,
  raceMode = "classic",
  onExit,
}) {
  const { state, status, error, send, playerId: socketPlayerId, titleHint, consumeTitleHint, pendingGuesses } =
    usePartyRoom(code);
  // Prefer roster host id — handshake/sessionStorage can lag or go stale, which
  // leaves unlockByPlayer lookups stuck at 2s while skip popups still show.
  const playerId =
    state?.players?.find((p) => p.isHost)?.id || socketPlayerId || null;
  const revealedArtist = myRevealedArtist(state, playerId);
  const [qr, setQr] = useState(null);
  const [copied, setCopied] = useState(false);
  const [titleGuess, setTitleGuess] = useState("");
  const [artistGuess, setArtistGuess] = useState("");
  const [titleHintText, setTitleHintText] = useState("");
  const [skipPop, setSkipPop] = useState(null);
  const [almostTitle, setAlmostTitle] = useState(null);
  const [almostArtist, setAlmostArtist] = useState(null);
  const [roundLog, setRoundLog] = useState([]);
  const [sharePreview, setSharePreview] = useState(false);
  const [playlistBests, setPlaylistBests] = useState(null);
  const [cueReady, setCueReady] = useState(false);
  /** After the first cue, keep the board up and spin the vinyl center instead. */
  const [boardReady, setBoardReady] = useState(false);
  /** Dev-only fake wrap: bypasses the Worker and paints end screen locally. */
  const [fastEnd, setFastEnd] = useState(null);
  const [lobbyRaceMode, setLobbyRaceMode] = useState(() =>
    normalizeRaceMode(raceMode)
  );
  const [hostName, setHostName] = useState(() => {
    const fromProfile = profile?.name?.trim();
    if (fromProfile) return fromProfile.slice(0, 16);
    const local = loadLocalProfile().name;
    if (local) return local;
    return me?.displayName?.split(" ")[0] || "host";
  });
  const [hostAvatar, setHostAvatar] = useState(() => {
    if (profile?.avatar) return normalizeAvatar(profile.avatar);
    const local = loadLocalProfile();
    if (local.name && local.avatar) return normalizeAvatar(local.avatar);
    const base = normalizeAvatar(local.avatar || randomAvatar());
    return normalizeAvatar({
      ...base,
      color: accentMatchingTheme(PLAYER_COLORS),
    });
  });
  const { errorMsg, setErrorMsg, play, pause } = usePreviewPlayer();
  const [playBusy, setPlayBusy] = useState(false);
  const [localPlaying, setLocalPlaying] = useState(false);
  const lastTrackRef = useRef(null);
  const lastRevealPlayRef = useRef(null);
  const rootRef = useRef(null);
  const skipWrapRef = useRef(null);
  const titleFieldRef = useRef(null);
  const lastFxGuess = useRef(-1);
  const roundStartedAt = useRef(Date.now());
  const submitGuessRef = useRef(() => {});
  const loggedRoundRef = useRef(-1);

  // (host reclaim runs on every socket open — see effect below)

  const joinUrl =
    typeof window !== "undefined"
      ? `${window.location.origin}/join/${code}`
      : `/join/${code}`;

  const hostMeta = playlist?.tracks?.find((t) => t.id === state?.trackId) || null;
  const playTrack = state?.track
    ? {
        id: state.trackId || state.track.id,
        name: hostMeta?.name || state.track.name,
        artists: hostMeta?.artists || state.track.artists,
        previewUrl: state.track.previewUrl || undefined,
      }
    : null;
  const canPlay = !!(playTrack?.previewUrl || playTrack?.name);

  // Guests only hear audio via room.previewUrl. Host has playlist metadata and
  // can resolve via /api/preview — publish that URL so every device can play.
  useEffect(() => {
    const roundPhase = state?.phase;
    if (status !== "connected") return;
    if (roundPhase !== "play" && roundPhase !== "reveal") return;
    if (!state?.trackId || state?.track?.previewUrl) return;
    if (!hostMeta?.name) return;
    let cancelled = false;
    (async () => {
      try {
        const url = await resolvePreview({
          id: state.trackId,
          name: hostMeta.name,
          artists: hostMeta.artists,
        });
        if (!cancelled && url) {
          void warmAudioUrl(url);
          send({
            type: "setPreview",
            trackId: state.trackId,
            previewUrl: url,
          });
        }
      } catch {
        /* ignore */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [status, state?.phase, state?.trackId, state?.track?.previewUrl, hostMeta?.name]); // eslint-disable-line react-hooks/exhaustive-deps

  // Hold the board until the current preview MP3 is buffered.
  useEffect(() => {
    const roundPhase = state?.phase;
    if (roundPhase !== "play" && roundPhase !== "reveal") {
      setCueReady(true);
      return;
    }
    let cancelled = false;
    const failTimer = setTimeout(() => {
      if (cancelled) return;
      setCueReady(true);
      setBoardReady(true);
    }, CUE_FAIL_MS);
    const url = state?.track?.previewUrl;
    if (!url) {
      if (!boardReady) setCueReady(false);
      return () => {
        cancelled = true;
        clearTimeout(failTimer);
        setCueReady(true);
      };
    }
    if (!isAudioWarm(url) && !boardReady) setCueReady(false);
    (async () => {
      await warmAudioUrl(url);
      if (!cancelled) {
        setCueReady(true);
        setBoardReady(true);
      }
    })();
    return () => {
      cancelled = true;
      clearTimeout(failTimer);
      setCueReady(true);
    };
  }, [state?.phase, state?.trackId, state?.track?.previewUrl, state?.roundIdx]); // eslint-disable-line react-hooks/exhaustive-deps

  // Silently buffer the next round's MP3 while this one plays.
  useEffect(() => {
    const url = state?.nextPreviewUrl;
    if (url) void warmAudioUrl(url);
  }, [state?.nextPreviewUrl]);

  useEffect(() => {
    let cancelled = false;

    function paintQr() {
      const cs = getComputedStyle(document.documentElement);
      const dark = cs.getPropertyValue("--main-color").trim() || "#111111";
      const light = cs.getPropertyValue("--sub-alt-color").trim() || "#ffffff";
      QRCode.toDataURL(joinUrl, {
        margin: 1,
        width: 240,
        color: { dark, light },
        errorCorrectionLevel: "M",
      }).then((url) => {
        if (!cancelled) setQr(url);
      });
    }

    paintQr();
    const mo = new MutationObserver(paintQr);
    mo.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["style"],
    });
    return () => {
      cancelled = true;
      mo.disconnect();
    };
  }, [joinUrl]);

  useEffect(() => {
    if (status !== "connected") return;
    // Reclaim host seat on every reconnect (hibernation / background tabs).
    let saved = null;
    try {
      saved = sessionStorage.getItem(`guessify-mp-${code.toUpperCase()}`);
      if (saved) send({ type: "rejoin", playerId: saved });
    } catch {
      /* ignore */
    }
    send({
      type: "host",
      playerId: saved || undefined,
      hostName,
      avatar: hostAvatar,
      playlistName: playlist.name,
      raceMode: normalizeRaceMode(lobbyRaceMode),
      tracks: playlist.tracks.map((t) => ({
        id: t.id,
        name: t.name,
        artists: t.artists,
        cover: t.cover,
      })),
    });
  }, [status]); // eslint-disable-line react-hooks/exhaustive-deps

  const mePlayer = state?.players?.find((p) => p.id === playerId);
  useEffect(() => {
    if (!mePlayer) return;
    setHostName(mePlayer.name || hostName);
    if (mePlayer.avatar) setHostAvatar(normalizeAvatar(mePlayer.avatar));
  }, [mePlayer?.id, mePlayer?.name, mePlayer?.avatar?.peep, mePlayer?.avatar?.color]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (state?.raceMode) setLobbyRaceMode(normalizeRaceMode(state.raceMode));
  }, [state?.raceMode]);

  // Keep the Worker in sync whenever the host flips mode in the lobby.
  useEffect(() => {
    if (status !== "connected") return;
    const p = state?.phase || "lobby";
    if (p !== "lobby" && p !== "empty") return;
    send({ type: "raceMode", raceMode: normalizeRaceMode(lobbyRaceMode) });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lobbyRaceMode, status]);

  useEffect(() => {
    if (!revealedArtist) setArtistGuess("");
    setTitleHintText("");
    setSkipPop(null);
    setAlmostTitle(null);
    setAlmostArtist(null);
  }, [state?.roundIdx]); // eslint-disable-line react-hooks/exhaustive-deps

  // Wall-clock for this device: start when a play round's track is set.
  useEffect(() => {
    if (state?.phase !== "play" || !state?.trackId) return;
    roundStartedAt.current = Date.now();
    loggedRoundRef.current = -1;
  }, [state?.phase, state?.trackId, state?.roundIdx]);

  useEffect(() => {
    if (state?.phase !== "reveal") return;
    const idx = state.roundIdx ?? 0;
    if (loggedRoundRef.current === idx) return;
    loggedRoundRef.current = idx;
    const won = state.winnerId === playerId;
    const wallMs = resolveRevealMs({
      solveTimes: state.solveTimes,
      playerId,
      winnerId: state.winnerId,
      startedAt: roundStartedAt.current,
    });
    setRoundLog((prev) => [
      ...prev,
      {
        won,
        artistClaimed: state.artistClaimedBy === playerId,
        wallMs,
        unlockStep: state.unlockByPlayer?.[playerId] ?? 0,
        title: state.track?.name || null,
        artist: (state.track?.artists || []).join(", ") || null,
        cover: state.track?.cover || null,
      },
    ]);
  }, [
    state?.phase,
    state?.roundIdx,
    state?.winnerId,
    state?.artistClaimedBy,
    state?.unlockByPlayer,
    state?.track,
    playerId,
  ]);

  useEffect(() => {
    if (state?.phase !== "over") return;
    const mine = state.players?.find((p) => p.id === playerId);
    const id = playlist?.id || playlist?.name || `party:${code}`;
    setPlaylistBests(
      recordPlaylistScore(id, playlist?.name || state.playlistName || "Party", mine?.score ?? 0)
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state?.phase]);

  function updateHostProfile({ name, avatar }) {
    setHostName(name);
    setHostAvatar(avatar);
    saveLocalProfile({ name, avatar }, { customized: true });
    if (playerId) send({ type: "profile", name, avatar });
  }

  useEffect(() => {
    if (hostAvatar?.color) applyThemeForAccent(hostAvatar.color, { persist: false });
    // once on mount so a saved quickplay accent paints the lobby
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    return () => {
      pause();
    };
  }, [pause]);

  useEffect(() => {
    if (!state?.trackId) return;
    if (lastTrackRef.current !== state.trackId) {
      pause();
      setLocalPlaying(false);
      lastTrackRef.current = state.trackId;
      lastFxGuess.current = -1;
    }
  }, [state?.trackId]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const guesses = state?.guesses;
    if (!guesses?.length || !playerId) return;
    const i = guesses.length - 1;
    if (i === lastFxGuess.current) return;
    const g = guesses[i];
    if (!g || g.playerId !== playerId || g.skip) return;
    lastFxGuess.current = i;
    if (g.win || g.lockedIn) celebrateSolve(rootRef.current);
    else {
      if (g.almostTitle) setAlmostTitle(Date.now());
      if (g.almostArtist) setAlmostArtist(Date.now());
      // artistOk stays true once locked — still shake on a wrong title try
      if (!g.almostTitle && !g.almostArtist && (g.title ? !g.titleOk : !g.artistOk)) {
        shakeEl(rootRef.current);
      }
    }
  }, [state?.guesses, playerId]);

  useEffect(() => {
    if (state?.phase === "over") fireConfetti("victory");
  }, [state?.phase]);

  const unlocked = unlockSecondsFor(state?.unlockByPlayer, playerId, state);
  const myStep = state?.unlockByPlayer?.[playerId] ?? 0;
  const phase = state?.phase || "lobby";
  const spinning = localPlaying && (phase === "play" || phase === "reveal");
  const timed = (state?.raceMode || raceMode) === "timed";
  const frenzy = (state?.raceMode || raceMode) === "frenzy";
  const revealed = phase === "reveal";
  const youWon =
    !!(playerId && state?.solveTimes?.[playerId] != null) ||
    state?.winnerId === playerId;
  const iVotedNext = !!(playerId && (state?.nextVotes || []).includes(playerId));
  const voteHave = (state?.nextVotes || []).length;
  const voteNeed =
    state?.nextVotesNeeded ??
    nextVotesNeeded(activePlayerCount(state?.players || []));
  const lockedIn = !!(
    playerId &&
    Array.isArray(state?.lockedInIds) &&
    state.lockedInIds.includes(playerId)
  );
  const { playNudge, skipNudge } = useRoundNudge({
    active: phase === "play" && !lockedIn,
    playing: localPlaying,
    skipCount: myStep,
    resetKey: state?.roundIdx,
  });
  let skipWrapClass = "btn-skip-wrap";
  if (skipNudge) skipWrapClass += " is-nudging";
  const canSuggest = phase === "play" && !lockedIn && cueReady;
  const roundArtists = state?.track?.artists || hostMeta?.artists || [];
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

  // Free title hint on the round clock (10s left in timed / 30s into classic).
  useAutoTitleHint({
    active: state?.phase === "play" && !lockedIn && !titleHintText,
    raceMode: state?.raceMode,
    roundStartedAt: state?.roundStartedAt,
    roundEndsAt: state?.roundEndsAt,
    resetKey: state?.roundIdx,
    onDue: () => send({ type: "hint" }),
  });

  async function playSnippet(seconds) {
    if (!canPlay) return;
    if (!(seconds == null && localPlaying)) {
      pause();
      setLocalPlaying(false);
    }
    setPlayBusy(true);
    try {
      await play(playTrack, seconds, {
        onStop: () => {
          setLocalPlaying(false);
        },
      });
      setLocalPlaying(true);
    } catch (e) {
      setLocalPlaying(false);
      if (isNoPreviewError(e) && phase === "play") {
        // Silent — room track can't be swapped here.
      }
    } finally {
      setPlayBusy(false);
    }
  }

  function stopAudio() {
    pause();
    setLocalPlaying(false);
    setPlayBusy(false);
  }

  function voteNext(e) {
    if (!revealed || iVotedNext) return;
    stopAudio();
    send({ type: "next" });
    e?.currentTarget?.blur?.();
  }

  function roundShareOpts() {
    const t = state?.track;
    return {
      title: displayTitle(t?.name),
      artist: (t?.artists || []).join(", "),
      won: youWon,
      wallMs: youWon
        ? resolveRevealMs({
            solveTimes: state.solveTimes,
            playerId,
            winnerId: state.winnerId,
            startedAt: roundStartedAt.current,
          })
        : null,
      unlockedSec: unlocked,
      round: (state?.roundIdx ?? 0) + 1,
      playlistName: playlist?.name || state?.playlistName || "",
      cover: t?.cover || null,
    };
  }

  useEffect(() => {
    if (phase !== "reveal" || sharePreview) return;
    function onKey(e) {
      if (e.key !== "Enter" || e.repeat) return;
      if (e.target.closest("button, a, input, textarea, select")) return;
      e.preventDefault();
      voteNext();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [phase, sharePreview, iVotedNext]); // eslint-disable-line react-hooks/exhaustive-deps

  function togglePlay() {
    if (!canPlay || playBusy) return;
    if (localPlaying) {
      stopAudio();
      return;
    }
    playSnippet(phase === "reveal" ? null : unlocked);
  }

  useSpaceTogglePlay(togglePlay, canPlay && !sharePreview);
  useTypeToGuess(titleFieldRef, state?.phase === "play" && !lockedIn && !sharePreview);

  function startPlay() {
    if (!canPlay || playBusy || localPlaying || phase !== "play") return;
    playSnippet(unlocked);
  }

  // After a round resolves, play the full preview until next song (or end).
  const revealPlayKey = `${state?.roundIdx ?? ""}-${phase}`;
  useEffect(() => {
    if (phase !== "reveal" || !canPlay || !cueReady) return;
    if (lastRevealPlayRef.current === revealPlayKey) return;
    lastRevealPlayRef.current = revealPlayKey;
    playSnippet(null);
  }, [phase, revealPlayKey, canPlay, cueReady]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!titleHint) return;
    setTitleHintText(titleHint);
    consumeTitleHint();
  }, [titleHint, consumeTitleHint]);

  async function copyLink() {
    try {
      await navigator.clipboard.writeText(joinUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      window.prompt("Copy this join link:", joinUrl);
    }
  }

  const fast = isFastTest();
  function endFast(alone) {
    stopAudio();
    const hostId = playerId || "host";
    const payload = buildFastPartyEnd({
      alone,
      host: {
        id: hostId,
        name: hostName,
        avatar: hostAvatar,
        color: hostAvatar?.color,
      },
    });
    setRoundLog(payload.roundLog);
    setPlaylistBests(
      recordPlaylistScore(
        playlist?.id || playlist?.name || `party:${code}`,
        playlist?.name || state?.playlistName || "Party",
        payload.myScore
      )
    );
    setFastEnd(payload);
  }

  const debugActions = useMemo(() => {
    if (!fast || fastEnd) return [];
    const acts = [
      {
        id: "end-alone",
        label: "wrap alone (fake)",
        run: () => endFast(true),
      },
      {
        id: "end-4",
        label: "wrap with 4 players (fake)",
        run: () => endFast(false),
      },
    ];
    if (phase === "lobby" || phase === "empty") {
      acts.push({
        id: "start",
        label: "send start (if connected)",
        run: () => send({ type: "start" }),
      });
    }
    acts.push({ id: "exit", label: "end party → home", run: () => onExit?.() });
    return acts;
  }, [fast, fastEnd, phase]); // eslint-disable-line react-hooks/exhaustive-deps

  useDebugActions("host-party", debugActions);

  // ---- wrap (debug fake + real party over share this UI) ----
  if (fastEnd || (state && phase === "over")) {
    const ranked = [
      ...(fastEnd ? fastEnd.players : state.players),
    ].sort((a, b) => b.score - a.score);
    const mine = fastEnd
      ? ranked.find((p) => p.isHost) || ranked[0]
      : ranked.find((p) => p.id === playerId);
    const myScore = mine?.score ?? 0;
    const endStats = computeGameStats(
      fastEnd ? fastEnd.roundLog : roundLog,
      { score: myScore }
    );
    return (
      <div className="game mp-board mp-board--solo" ref={rootRef}>
        <div className="mp-board-main">
          <div className="game-head">
            <button className="btn btn-mini" onClick={onExit}>
              ← end party
            </button>
            <div className="scoreboard">
              <span className="scoreboard-label">room</span>
              <span className="scoreboard-value">{code}</span>
            </div>
          </div>
          <div className="gameover">
            <GameOverHero score={myScore} />
            <PlayerRail players={ranked} />
            <GameOverStats
              stats={endStats}
              bests={playlistBests}
              hideMisses
            />
            <div className="gameover-actions">
              <ShareScoreButton
                mode="party"
                score={myScore}
                name={mine?.name || hostName}
                stats={endStats}
                playlistName={
                  playlist?.name || state?.playlistName || ""
                }
              />
              <button className="btn btn-big btn-play" onClick={onExit}>
                back home
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  // ---- lobby ----
  if (!state || phase === "lobby" || phase === "empty") {
    const players = state?.players || [];
    const canStart = players.some((p) => p.connected);
    const lobbyMode = lobbyRaceMode;
    return (
      <div className="mp-lobby">
        <button className="btn btn-mini mp-back" onClick={onExit}>
          ← cancel
        </button>
        <h2 className="section-title">Party lobby</h2>
        <p className="section-sub">
          Friends scan the QR, or open guessify and type the code.
        </p>
        <div className="mp-lobby-grid">
          <div className="mp-qr-card">
            <div className="mp-qr-join">
              <div className="mp-qr-row">
                {qr ? (
                  <img src={qr} alt="Join QR code" className="mp-qr" />
                ) : (
                  <div className="loader">…</div>
                )}
                <div className="mp-qr-meta">
                  <span className="mp-qr-label">party code</span>
                  <div className="mp-code">{code}</div>
                  <button className="btn btn-mini mp-copy-link" type="button" onClick={copyLink}>
                    {copied ? "copied!" : "copy join link"}
                  </button>
                </div>
              </div>
            </div>
            <div className="mp-qr-look">
              <p className="profile-label">your look</p>
              <ProfileEditor
                name={hostName}
                avatar={hostAvatar}
                onChange={updateHostProfile}
              />
            </div>
          </div>
          <div className="mp-lobby-side">
            <h3 className="mp-side-title mp-side-accent">{playlist.name}</h3>
            <LobbyRaceModePicker
              mode={lobbyMode}
              canEdit
              onPick={setLobbyRaceMode}
            />
            <h3 className="mp-side-title">players</h3>
            <PlayerRail players={players} />
            {error && <div className="error-banner">{error}</div>}
            {status === "connecting" && <p className="fineprint">connecting to room…</p>}
            {status === "error" && (
              <p className="fineprint">
                Multiplayer server unreachable. Run <code>npm run dev:party</code> locally or
                set <code>VITE_PARTYKIT_HOST</code> on Vercel.
              </p>
            )}
            <button
              className="btn btn-big btn-play"
              disabled={!canStart}
              onClick={() => {
                void primePlaylistPreviews(playlist?.tracks, ROUND_COUNT + 2);
                send({
                  type: "start",
                  raceMode: normalizeRaceMode(lobbyMode),
                });
              }}
            >
              <span className="btn-play-icon" aria-hidden="true" />
              {canStart ? "start game" : "waiting for players…"}
            </button>
          </div>
        </div>
      </div>
    );
  }

  function submitGuess(overrides = {}) {
    // Title locks after a correct timed solve; artist bonus still scores live.
    const title = lockedIn
      ? ""
      : String(overrides.title !== undefined ? overrides.title : titleGuess).trim();
    const artist = String(
      overrides.artist !== undefined ? overrides.artist : artistGuess
    ).trim();
    if (!title && !artist) return;
    titleSuggest.dismiss();
    artistSuggest.dismiss();
    send({ type: "guess", title, artist });
    setTitleGuess("");
    setArtistGuess("");
  }
  submitGuessRef.current = submitGuess;

  function skipGuess() {
    if (myStep >= MAX_GUESSES - 1) return;
    send({ type: "skip" });
    setTitleGuess("");
    setArtistGuess("");
    stopAudio();
    setSkipPop(Date.now());
    shakeEl(skipWrapRef.current);
  }

  // ---- play / reveal board ----
  const track = state.track;
  const lastGuesser = state.guesses?.[state.guesses.length - 1];

  return (
    <>
    <div className="game mp-host mp-board" ref={rootRef}>
      <div className="mp-board-main">
      <div className="game-head">
        <button className="btn btn-mini" onClick={onExit}>
          ← end party
        </button>
        <div className="scoreboard">
          <span className="scoreboard-label">room</span>
          <span className="scoreboard-value">{code}</span>
        </div>
      </div>

      <div className="now-playing">
        <span className="np-playlist">{state.playlistName}</span>
        <span className="np-round">
          {frenzy
            ? `record ${state.roundIdx + 1} · frenzy`
            : `record ${state.roundIdx + 1} / ${state.roundCount}`}
        </span>
      </div>

      <PlayerRail
        players={state.players}
        pulseId={lastGuesser?.playerId}
        unlockByPlayer={state.unlockByPlayer || {}}
        solveTimes={revealed ? state.solveTimes : null}
        artistClaimedBy={revealed ? state.artistClaimedBy : null}
        timed={timed}
      />

      {!cueReady && !boardReady ? (
        <div className="loader cue-loader">cueing the record…</div>
      ) : (
        <>
      <VinylDeck
        open={revealed}
        panel={
          revealed && track ? (
            <>
              <RoundRevealStats
                key={state.roundIdx}
                youWon={
                  !!(playerId && state.solveTimes?.[playerId] != null) ||
                  state.winnerId === playerId
                }
                wallMs={resolveRevealMs({
                  solveTimes: state.solveTimes,
                  playerId,
                  winnerId: state.winnerId,
                  startedAt: roundStartedAt.current,
                })}
              />
              <span className="vinyl-deck-title">
                {displayTitle(track.name)}
              </span>
              <span className="vinyl-deck-artist">
                {(track.artists || []).join(", ")}
              </span>
            </>
          ) : null
        }
      >
        <GuessMedia
          mode="vinyl"
          revealed={revealed}
          spinning={spinning}
          cover={track?.cover}
          title={displayTitle(track?.name)}
          artist={(track?.artists || []).join(", ")}
          canControl={canPlay && cueReady && !revealed}
          interactive={canPlay && cueReady && !revealed}
          cueing={phase === "play" && !cueReady}
          vinylTitle={canPlay && cueReady ? "play / pause · drag to scrub" : undefined}
          onTogglePlay={togglePlay}
          onScrubStart={stopAudio}
        />
      </VinylDeck>
      {errorMsg && <div className="error-banner">{errorMsg}</div>}

      {phase === "play" && timed && (
        <TimedCountdown
          roundEndsAt={state.roundEndsAt}
          lockedIn={lockedIn}
        />
      )}

      <div className="progress">
        <div className="progress-track">
          <div
            className="progress-fill"
            style={{ width: `${(unlocked / TOTAL) * 100}%` }}
          />
          {STEPS.map((s) => (
            <span key={s} className="progress-tick" style={{ left: `${(s / TOTAL) * 100}%` }} />
          ))}
        </div>
        <div className="progress-labels">
          <span>0:00</span>
          <span>
            {unlocked}s unlocked
          </span>
        </div>
      </div>

      {(phase === "play" || revealed) && (
        <div className={`guess-input-wrap${revealed ? " is-answered" : ""}`}>
          <div className="guess-fields-tray">
          <div className="guess-fields">
            <div className="guess-title-row">
              <div className="guess-title-field" ref={titleFieldRef}>
                <input
                  className={`guess-input${titleHintText || lockedIn ? " guess-input--hint" : ""}${lockedIn ? " guess-input--locked" : ""}`}
                  placeholder={
                    lockedIn ? "locked in — waiting…" : titleHintText || "type the song title…"
                  }
                  value={lockedIn ? "" : titleGuess}
                  disabled={lockedIn || !cueReady}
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
                  disabled={!!revealedArtist || !cueReady}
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
                playing={localPlaying}
                busy={playBusy}
                canPlay={canPlay && cueReady && !revealed}
                playLabel={canPlay && cueReady ? `Play ${unlocked}s` : "Loading audio"}
                nudge={playNudge}
                onPlay={startPlay}
                onPause={stopAudio}
              />
            </div>
          </div>
          </div>
          <div className="guess-actions">
            {revealed ? (
              <>
                <button
                  className="btn btn-share"
                  onClick={() => setSharePreview(true)}
                >
                  <span className="btn-label">share</span>
                  <span className="btn-hint">image</span>
                </button>
                {frenzy && (
                  <button
                    type="button"
                    className="btn btn-frenzy-stop"
                    onClick={() => send({ type: "endFrenzy" })}
                  >
                    <span className="btn-label">stop</span>
                    <span className="btn-hint">results</span>
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn-play"
                  onClick={voteNext}
                  disabled={iVotedNext}
                >
                  <span className="btn-label">
                    {!frenzy && state.roundIdx + 1 >= state.roundCount ? (
                      "see results"
                    ) : (
                      <>
                        next
                        <span className="btn-next-arrow"> →</span>
                      </>
                    )}
                  </span>
                  <span className="btn-hint">
                    {voteHave}/{voteNeed}
                  </span>
                </button>
              </>
            ) : (
              <>
            <div className={skipWrapClass} ref={skipWrapRef}>
              <button
                className="btn btn-skip"
                onClick={skipGuess}
                disabled={!cueReady || lockedIn}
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
              disabled={
                !cueReady ||
                (lockedIn
                  ? !artistGuess.trim() || !!revealedArtist
                  : !titleGuess.trim() && !artistGuess.trim())
              }
            >
              <span className="btn-label">guess</span>
              <span className="btn-hint">enter</span>
            </button>
              </>
            )}
          </div>
        </div>
      )}

        </>
      )}

      {error && <div className="error-banner">{error}</div>}
      </div>

      <GuessPopups
        guesses={state.guesses}
        pending={pendingGuesses}
        me={state.players?.find((p) => p.id === playerId)}
        myId={playerId}
        timed={timed}
      />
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
