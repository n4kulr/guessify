import { Server } from "partyserver";
import {
  isCorrect,
  matchesAnyArtist,
  isAlmost,
  isAlmostAnyArtist,
} from "../src/match.js";
import {
  MAX_GUESSES,
  ROUND_COUNT,
  PLAYER_COLORS,
  normalizeAvatar,
  randomAvatar,
  titlePointsForGuess,
  isHintDue,
  timedTitlePoints,
  TITLE_POINTS,
  ARTIST_BONUS,
  nextVotesNeeded,
  activePlayerCount,
  allPlayersMaxUnlocked,
  TIMED_ROUND_MS,
  normalizeRaceMode,
  shuffle,
} from "../src/multiplayer/constants.js";
import {
  ROOM_PHASE,
  canEnterPhase,
  isAnswerRevealed,
  freshRoundFields,
} from "../src/multiplayer/roomPhase.js";
import {
  isTimedRoundOver,
  msUntilTimedRoundCloses,
  guessGapWaitMs,
  isStaleRoundAction,
  isStaleSkip,
  markMessageSeen,
} from "../src/multiplayer/roomGuards.js";
import { titleHintMask } from "../src/titleHint.js";
import { resolveItunesPreview } from "./itunesPreview.js";
import { dealPartyTracks } from "../src/deadPreview.js";

/** Soft-offline (grey) until this long, then marked left (strikethrough). */
const LEAVE_AFTER_MS = 45 * 60 * 1000;
/** Keep empty rooms around so friends can still rejoin after a long tab-away. */
const ROOM_TTL_MS = 6 * 60 * 60 * 1000;
/** Host + up to 3 guests. */
const MAX_PLAYERS = 4;

/**
 * Multiplayer room (PartyServer / Cloudflare Durable Object).
 * Shared race state; unlock/skip is per-player. Each client plays iTunes previews locally (no DJ).
 */
export class Room extends Server {
  state = null; // set when host claims the room
  timedRoundTimer = null;
  /** playerId → recent client message ids (in memory; a duplicate only matters within seconds). */
  seenIdsByPlayer = new Map();
  /** playerId → { msg, sender, timer } — the newest guess waiting out GUESS_GAP_MS. */
  bufferedGuesses = new Map();

  clearTimedRoundTimer() {
    if (this.timedRoundTimer != null) {
      clearTimeout(this.timedRoundTimer);
      this.timedRoundTimer = null;
    }
  }

  scheduleTimedRoundEnd() {
    this.clearTimedRoundTimer();
    if (!this.state || this.state.raceMode !== "timed") return;
    const endsAt = this.state.roundEndsAt || Date.now() + TIMED_ROUND_MS;
    this.state.roundEndsAt = endsAt;
    // Close after the coyote grace, not at 0:00 — see TIMED_GUESS_GRACE_MS.
    const delay = msUntilTimedRoundCloses(endsAt);
    this.timedRoundTimer = setTimeout(() => {
      this.timedRoundTimer = null;
      this.finishTimedRound();
    }, delay);
  }

  /**
   * The only place `state.phase` changes. Moves not listed in
   * ROOM_TRANSITIONS (src/multiplayer/roomPhase.js) are refused and logged,
   * so a stray handler can't wedge the room in an impossible state.
   */
  enterPhase(nextPhase) {
    const currentPhase = this.state.phase;
    if (!canEnterPhase(currentPhase, nextPhase)) {
      console.warn(`room ${this.name}: refused phase ${currentPhase} → ${nextPhase}`);
      return false;
    }
    this.state.phase = nextPhase;
    return true;
  }

  /** lobby → play or reveal → play: wipe per-round fields, start the clock. */
  beginRound() {
    if (!this.enterPhase(ROOM_PHASE.PLAY)) return false;
    Object.assign(this.state, freshRoundFields(this.state.raceMode));
    return true;
  }

  /** → over, from any path (last round, host ends frenzy, nothing playable). */
  endGame() {
    if (!this.enterPhase(ROOM_PHASE.OVER)) return false;
    this.clearTimedRoundTimer();
    this.state.previewUrl = null;
    this.state.previewArt = null;
    this.state.nextVotes = {};
    this.state.roundEndsAt = null;
    return true;
  }

  /** Timer only runs while a timed round is actually in play. */
  maybeScheduleTimedRoundEnd() {
    if (this.state.phase !== ROOM_PHASE.PLAY) return;
    if (this.state.raceMode !== "timed") return;
    this.scheduleTimedRoundEnd();
  }

  maybeFinishTimedIfPastDue() {
    if (!this.state) return;
    if (this.state.raceMode !== "timed") return;
    if (this.state.phase !== ROOM_PHASE.PLAY) return;
    if (!isTimedRoundOver(this.state.roundEndsAt)) return;
    this.finishTimedRound();
  }

  async onStart() {
    const saved = await this.ctx.storage.get("room");
    if (saved) {
      this.state = saved;
      // Connections are gone after hibernation — wait for rejoin/host reclaim.
      this.state.hostConnId = null;
      this.state.hostConnected = false;
      for (const p of this.state.players || []) {
        p.connId = null;
        p.connected = false;
        if (!p.left && !p.disconnectedAt) p.disconnectedAt = Date.now();
        // Ensure every player has a peep (migrate legacy eyes/mouth avatars once).
        p.avatar = normalizeAvatar(p.avatar, p.color || PLAYER_COLORS[0]);
        p.color = p.avatar.color;
      }
      if (!this.state.raceMode) this.state.raceMode = "classic";
      if (!this.state.roundSolves) this.state.roundSolves = {};
      if (!Array.isArray(this.state.spareTracks)) this.state.spareTracks = [];
      this.maybeFinishTimedIfPastDue();
      this.maybeScheduleTimedRoundEnd();
      await this.scheduleLeaveAlarm();
    }
  }

  onConnect(conn) {
    // Wait for hello / join before treating as a player.
    conn.send(JSON.stringify({ type: "hello", room: this.name }));
  }

  async onClose(conn) {
    if (!this.state) return;
    const now = Date.now();
    if (this.state.hostConnId === conn.id) {
      this.state.hostConnId = null;
      this.state.hostConnected = false;
      const hostPlayer = this.state.players.find((x) => x.isHost);
      if (hostPlayer) {
        hostPlayer.connected = false;
        hostPlayer.connId = null;
        hostPlayer.disconnectedAt = now;
      }
      this.broadcastState();
      await this.persist();
      await this.scheduleLeaveAlarm();
      return;
    }
    const p = this.state.players.find((x) => x.connId === conn.id);
    if (p) {
      p.connected = false;
      p.connId = null;
      p.disconnectedAt = now;
      this.broadcastState();
      await this.persist();
      await this.scheduleLeaveAlarm();
    }
  }

  async alarm() {
    if (!this.state) return;
    const now = Date.now();
    let changed = false;
    for (const p of this.state.players) {
      if (
        !p.connected &&
        !p.left &&
        p.disconnectedAt &&
        now - p.disconnectedAt >= LEAVE_AFTER_MS
      ) {
        p.left = true;
        changed = true;
      }
    }
    if (changed) {
      this.broadcastState();
      await this.persist();
    }

    const anyoneOnline = this.state.players.some((p) => p.connected);
    const lastActivity = Math.max(
      0,
      ...this.state.players.map((p) => p.disconnectedAt || 0),
      this.state.updatedAt || 0
    );
    if (!anyoneOnline && lastActivity && now - lastActivity >= ROOM_TTL_MS) {
      this.state = null;
      await this.ctx.storage.delete("room");
      return;
    }

    await this.scheduleLeaveAlarm();
  }

  async scheduleLeaveAlarm() {
    if (!this.state) return;
    const now = Date.now();
    const deadlines = [];
    for (const p of this.state.players) {
      if (!p.connected && !p.left && p.disconnectedAt) {
        deadlines.push(p.disconnectedAt + LEAVE_AFTER_MS);
      }
    }
    const anyoneOnline = this.state.players.some((p) => p.connected);
    if (!anyoneOnline) {
      const lastActivity = Math.max(
        0,
        ...this.state.players.map((p) => p.disconnectedAt || 0),
        this.state.updatedAt || now
      );
      deadlines.push(lastActivity + ROOM_TTL_MS);
    }
    if (!deadlines.length) return;
    const next = Math.min(...deadlines);
    await this.ctx.storage.setAlarm(Math.max(next, now + 1000));
  }

  async persist() {
    if (!this.state) {
      await this.ctx.storage.delete("room");
      return;
    }
    this.state.updatedAt = Date.now();
    await this.ctx.storage.put("room", this.state);
  }

  async onMessage(sender, message) {
    let msg;
    try {
      msg = JSON.parse(message);
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object") return;

    // Idempotency: the client's outbox may resend an action after a reconnect
    // that the room already applied before the socket dropped.
    const sendingPlayer = msg.id ? this.playerFor(sender) : null;
    if (sendingPlayer) {
      let seen = this.seenIdsByPlayer.get(sendingPlayer.id);
      if (!seen) this.seenIdsByPlayer.set(sendingPlayer.id, (seen = []));
      if (markMessageSeen(seen, msg.id)) return;
    }

    switch (msg.type) {
      case "host":
        this.handleHost(msg, sender);
        break;
      case "join":
        this.handleJoin(msg, sender);
        break;
      case "start":
        await this.handleStart(msg, sender);
        break;
      case "guess":
        this.handleGuess(msg, sender);
        break;
      case "skip":
        this.handleSkip(msg, sender);
        break;
      case "hint":
        this.handleHint(msg, sender);
        break;
      case "next":
        await this.handleNext(msg, sender);
        break;
      case "endFrenzy":
        this.handleEndFrenzy(sender);
        break;
      case "rejoin":
        this.handleRejoin(msg, sender);
        break;
      case "profile":
        this.handleProfile(msg, sender);
        break;
      case "raceMode":
        this.handleRaceMode(msg, sender);
        break;
      case "setPreview":
        this.handleSetPreview(msg, sender);
        break;
      default:
        break;
    }
  }

  /** Host can flip classic/timed while waiting in lobby. */
  handleRaceMode(msg, sender) {
    if (!this.state || this.state.phase !== ROOM_PHASE.LOBBY) return;
    const player = this.playerFor(sender);
    // Prefer conn-id host seat; fall back to roster flag (reconnect lag).
    if (!this.isHost(sender) && !player?.isHost) return;
    if (player?.isHost) {
      this.state.hostConnId = sender.id;
      this.state.hostConnected = true;
      player.connId = sender.id;
    }
    this.state.raceMode = normalizeRaceMode(msg.raceMode);
    this.broadcastState();
    void this.persist();
  }

  /** Host publishes a resolved preview URL for the current round. */
  handleSetPreview(msg, sender) {
    if (!this.state) return;
    if (!this.isHost(sender) && !this.playerFor(sender)?.isHost) return;
    const trackId = this.state.tracks[this.state.roundIdx]?.id;
    if (!trackId) return;
    if (msg.trackId && msg.trackId !== trackId) return;
    const url = String(msg.previewUrl || "").trim();
    if (!url || !/^https?:\/\//i.test(url)) return;
    if (this.state.previewUrl === url) return;
    this.state.previewUrl = url;
    if (msg.previewArt) this.state.previewArt = String(msg.previewArt);
    this.broadcastState();
    void this.persist();
  }

  handleHost(msg, sender) {
    const tracks = Array.isArray(msg.tracks) ? msg.tracks : [];
    if (tracks.length < 2) {
      sender.send(JSON.stringify({ type: "error", error: "Need at least 2 tracks." }));
      return;
    }

    if (this.state) {
      const hostPlayer = this.state.players.find((p) => p.isHost);
      const senderPlayer = this.playerFor(sender);
      const claimedId = typeof msg.playerId === "string" ? msg.playerId : "";
      const isRealHost =
        !!senderPlayer?.isHost ||
        !!(hostPlayer && claimedId && claimedId === hostPlayer.id && ownsSeat(hostPlayer, msg));
      if (!isRealHost) {
        sender.send(JSON.stringify({ type: "error", error: "This room already has a host." }));
        return;
      }
    }

    if (!this.state) {
      const hostName = String(msg.hostName || "host").trim().split(/\s+/)[0].slice(0, 16) || "host";
      const avatar = normalizeAvatar(msg.avatar || randomAvatar(), PLAYER_COLORS[0]);
      const hostPlayer = {
        id: crypto.randomUUID(),
        secret: crypto.randomUUID(),
        connId: sender.id,
        name: hostName,
        color: avatar.color,
        avatar,
        score: 0,
        wins: 0,
        connected: true,
        left: false,
        disconnectedAt: null,
        isHost: true,
      };
      const dealt = dealPartyTracks(tracks, ROUND_COUNT);
      this.state = {
        hostConnId: sender.id,
        hostConnected: true,
        hostName,
        playlistName: msg.playlistName || "playlist",
        tracks: dealt.tracks,
        spareTracks: dealt.spareTracks,
        players: [hostPlayer],
        phase: ROOM_PHASE.LOBBY, // moves: see ROOM_TRANSITIONS
        raceMode: normalizeRaceMode(msg.raceMode),
        roundIdx: 0,
        unlockByPlayer: {},
        guesses: [],
        nextVotes: {},
        outcome: null,
        winnerId: null,
        bonus: 0,
        earnedPts: 0,
        previewUrl: null,
        previewArt: null,
        revealedArtist: null,
        artistClaimedBy: null,
        artistByPlayer: {},
        roundResults: [],
        roundSolves: {},
        roundStartedAt: null,
        roundEndsAt: null,
        timedPlaces: null,
        solveTimes: null,
        colorIdx: 1,
        updatedAt: Date.now(),
      };
      sender.send(
        JSON.stringify({ type: "hosted", role: "host", playerId: hostPlayer.id, secret: hostPlayer.secret })
      );
      this.broadcastState();
      void this.persist();
      return;
    }

    this.state.hostConnId = sender.id;
    this.state.hostConnected = true;
    this.state.hostName = msg.hostName || this.state.hostName;
    let hostPlayer = this.state.players.find((p) => p.isHost);
    if (!hostPlayer) {
      const avatar = normalizeAvatar(msg.avatar || randomAvatar(), PLAYER_COLORS[0]);
      hostPlayer = {
        id: crypto.randomUUID(),
        secret: crypto.randomUUID(),
        connId: sender.id,
        name: String(this.state.hostName).split(/\s+/)[0].slice(0, 16) || "host",
        color: avatar.color,
        avatar,
        score: 0,
        wins: 0,
        connected: true,
        left: false,
        disconnectedAt: null,
        isHost: true,
      };
      this.state.players.unshift(hostPlayer);
    } else {
      hostPlayer.connId = sender.id;
      hostPlayer.connected = true;
      hostPlayer.left = false;
      hostPlayer.disconnectedAt = null;
      if (msg.avatar) {
        hostPlayer.avatar = normalizeAvatar(msg.avatar, hostPlayer.color);
        hostPlayer.color = hostPlayer.avatar.color;
      }
    }
    if (msg.tracks?.length) {
      // Only replace tracks while still in lobby.
      if (this.state.phase === ROOM_PHASE.LOBBY) {
        const dealt = dealPartyTracks(msg.tracks, ROUND_COUNT);
        this.state.tracks = dealt.tracks;
        this.state.spareTracks = dealt.spareTracks;
        this.state.playlistName = msg.playlistName || this.state.playlistName;
      }
    }
    if (this.state.phase === ROOM_PHASE.LOBBY && msg.raceMode != null) {
      this.state.raceMode = normalizeRaceMode(msg.raceMode);
    }

    sender.send(
      JSON.stringify({ type: "hosted", role: "host", playerId: hostPlayer.id, secret: hostPlayer.secret })
    );
    this.broadcastState();
    void this.persist();
  }

  handleJoin(msg, sender) {
    if (!this.state) {
      sender.send(JSON.stringify({ type: "error", error: "Room not ready yet — wait for the host." }));
      return;
    }
    if (this.state.phase === ROOM_PHASE.OVER) {
      sender.send(JSON.stringify({ type: "error", error: "This party is over." }));
      return;
    }

    const activeCount = this.state.players.filter((p) => p.connected && !p.left).length;
    if (activeCount >= MAX_PLAYERS) {
      sender.send(JSON.stringify({ type: "error", error: "This party is full (max 4 players)." }));
      return;
    }

    const name = String(msg.name || "").trim().slice(0, 16);
    if (!name) {
      sender.send(JSON.stringify({ type: "error", error: "Enter a nickname." }));
      return;
    }

    // Prevent duplicate names (case-insensitive).
    if (this.state.players.some((p) => p.name.toLowerCase() === name.toLowerCase() && p.connected)) {
      sender.send(JSON.stringify({ type: "error", error: "That name is taken." }));
      return;
    }

    const fallback = PLAYER_COLORS[this.state.colorIdx % PLAYER_COLORS.length];
    this.state.colorIdx += 1;
    const avatar = normalizeAvatar(msg.avatar || randomAvatar(), fallback);
    const player = {
      id: crypto.randomUUID(),
      secret: crypto.randomUUID(),
      connId: sender.id,
      name,
      color: avatar.color,
      avatar,
      score: 0,
      wins: 0,
      connected: true,
      left: false,
      disconnectedAt: null,
    };
    this.state.players.push(player);

    sender.send(JSON.stringify({ type: "joined", role: "guest", playerId: player.id, secret: player.secret }));
    this.broadcastState();
    void this.persist();
  }

  handleProfile(msg, sender) {
    if (!this.state || this.state.phase === ROOM_PHASE.OVER) return;
    const player = this.playerFor(sender);
    if (!player) return;

    const name = String(msg.name || player.name).trim().slice(0, 16);
    if (!name) {
      sender.send(JSON.stringify({ type: "error", error: "Enter a nickname." }));
      return;
    }
    if (
      this.state.players.some(
        (p) => p.id !== player.id && p.connected && p.name.toLowerCase() === name.toLowerCase()
      )
    ) {
      sender.send(JSON.stringify({ type: "error", error: "That name is taken." }));
      return;
    }

    player.name = name;
    player.avatar = normalizeAvatar(msg.avatar || player.avatar, player.color);
    player.color = player.avatar.color;
    if (player.isHost) this.state.hostName = name;
    this.broadcastState();
    void this.persist();
  }

  handleRejoin(msg, sender) {
    if (!this.state) {
      sender.send(JSON.stringify({ type: "error", error: "Room expired." }));
      return;
    }
    const player = this.state.players.find((p) => p.id === msg.playerId);
    if (!player || !ownsSeat(player, msg)) {
      sender.send(JSON.stringify({ type: "error", error: "Player not found — join again." }));
      return;
    }
    player.connId = sender.id;
    player.connected = true;
    player.left = false;
    player.disconnectedAt = null;
    if (player.isHost) {
      this.state.hostConnId = sender.id;
      this.state.hostConnected = true;
    }
    sender.send(
      JSON.stringify({
        type: player.isHost ? "hosted" : "joined",
        role: player.isHost ? "host" : "guest",
        playerId: player.id,
        secret: player.secret,
      })
    );
    this.broadcastState();
    void this.persist();
  }

  async handleStart(msg, sender) {
    if (!this.isHost(sender) && !this.playerFor(sender)?.isHost) return;
    if (!this.state || this.state.phase !== ROOM_PHASE.LOBBY) return;
    if (this.state.players.filter((p) => p.connected).length < 1) {
      sender.send(JSON.stringify({ type: "error", error: "Need at least one player." }));
      return;
    }
    // Mode from the start payload wins — covers raceMode msgs that never landed.
    if (msg?.raceMode != null) {
      this.state.raceMode = normalizeRaceMode(msg.raceMode);
    }
    this.state.roundIdx = 0;
    this.state.roundResults = [];
    this.beginRound();
    this.topUpFrenzy();
    await this.resolveCurrentPreview();
    this.broadcastState();
    await this.persist();
    this.maybeScheduleTimedRoundEnd();
  }

  /**
   * Frenzy has no round cap: keep a couple of rounds dealt ahead (so preview
   * prefetch still works), pulling spares first, then reshuffling played songs.
   */
  topUpFrenzy() {
    if (!this.state || this.state.raceMode !== "frenzy") return;
    if (!Array.isArray(this.state.spareTracks)) this.state.spareTracks = [];
    const want = this.state.roundIdx + 3;
    while (this.state.tracks.length < want) {
      if (!this.state.spareTracks.length) {
        // Every distinct song dealt so far, reshuffled.
        const byId = new Map();
        for (const t of this.state.tracks) if (t?.id) byId.set(t.id, t);
        if (!byId.size) return;
        this.state.spareTracks = shuffle([...byId.values()]).map((t) => ({ ...t }));
      }
      // Never queue the same song twice in a row.
      const lastId = this.state.tracks[this.state.tracks.length - 1]?.id;
      let k = this.state.spareTracks.findIndex((t) => t?.id !== lastId);
      if (k < 0) k = 0;
      this.state.tracks.push(this.state.spareTracks.splice(k, 1)[0]);
    }
  }

  /** Host stops a frenzy from the reveal — straight to the results screen. */
  handleEndFrenzy(sender) {
    if (!this.state || this.state.raceMode !== "frenzy") return;
    if (this.state.phase !== ROOM_PHASE.REVEAL) return;
    if (!this.isHost(sender) && !this.playerFor(sender)?.isHost) return;
    this.endGame();
    this.broadcastState();
    void this.persist();
  }

  handleGuess(msg, sender) {
    if (!this.state || this.state.phase !== ROOM_PHASE.PLAY) return;
    if (isStaleRoundAction(this.state, msg)) return;
    const player = this.playerFor(sender);
    if (!player) {
      sender.send(JSON.stringify({ type: "error", error: "Join the race first." }));
      return;
    }

    // Every guess rebroadcasts the whole list, so bound the rate. A guess that
    // comes in too soon is held, not dropped (input buffering): the newest one
    // replaces any already waiting and plays once the gap has passed.
    const waitMs = guessGapWaitMs(player.lastGuessAt);
    if (waitMs > 0) {
      this.bufferGuess(player.id, { ...msg, roundIdx: this.state.roundIdx }, sender, waitMs);
      return;
    }
    player.lastGuessAt = Date.now();
    const title = String(msg.title || "").trim().slice(0, 120);
    let artist = String(msg.artist || "").trim().slice(0, 120);
    const timed = this.state.raceMode === "timed";
    const artistLocked = timed
      ? !!this.state.artistByPlayer?.[player.id]
      : !!this.state.revealedArtist;

    // Artist already claimed (for this player in timed / room-wide in classic).
    if (artistLocked) {
      artist = "";
      if (!title) return;
    }
    if (!title && !artist) return;

    const track = this.state.tracks[this.state.roundIdx];
    if (!track) return;

    const titleOk = title ? isCorrect(title, track.name) : false;
    const artistOk = !artistLocked && artist ? matchesAnyArtist(artist, track.artists) : false;
    const almostTitle = title && !titleOk && isAlmost(title, track.name);
    const almostArtist =
      artist && !artistOk && isAlmostAnyArtist(artist, track.artists);
    const win = titleOk;

    const artistLabel = (track.artists || []).join(", ");
    let artistPts = 0;
    if (artistOk) {
      if (timed) {
        if (!this.state.artistByPlayer) this.state.artistByPlayer = {};
        this.state.artistByPlayer[player.id] = artistLabel;
        artistPts = ARTIST_BONUS;
        player.score += artistPts;
      } else if (!this.state.artistClaimedBy) {
        this.state.artistClaimedBy = player.id;
        this.state.revealedArtist = artistLabel;
        artistPts = ARTIST_BONUS;
        player.score += artistPts;
      }
    }

    const artistKnown = timed
      ? artistOk || !!this.state.artistByPlayer?.[player.id]
      : artistOk || !!this.state.revealedArtist;
    const artistShown = timed
      ? this.state.artistByPlayer?.[player.id] || null
      : this.state.revealedArtist;
    const alreadySolved = !!this.state.roundSolves?.[player.id];
    this.state.guesses.push({
      playerId: player.id,
      name: player.name,
      color: player.color,
      avatar: player.avatar,
      title: title || null,
      artist: artistKnown ? artistShown : artist || null,
      titleOk,
      artistOk: artistKnown,
      almostTitle: !!almostTitle,
      almostArtist: !!almostArtist,
      win: titleOk && this.state.raceMode !== "timed",
      lockedIn: titleOk && this.state.raceMode === "timed",
      artistPts,
      // Lets the sender swap its optimistic "sending…" popup for this entry.
      clientId: msg.id ? String(msg.id).slice(0, 64) : null,
    });

    if (win && this.state.raceMode === "timed") {
      if (!alreadySolved) {
        if (!this.state.roundSolves) this.state.roundSolves = {};
        const skips = this.state.unlockByPlayer?.[player.id] ?? 0;
        this.state.roundSolves[player.id] = {
          wallMs: Math.max(0, Date.now() - (this.state.roundStartedAt || Date.now())),
          skips,
          baseTitlePts: titlePointsForGuess(skips),
        };
      }
      this.broadcastState();
      void this.persist();
      this.maybeFinishTimedIfAllSolved();
      return;
    }

    if (win) {
      const skips = this.state.unlockByPlayer?.[player.id] ?? 0;
      const titlePts = titlePointsForGuess(skips);
      const wallMs = Math.max(
        0,
        Date.now() - (this.state.roundStartedAt || Date.now())
      );
      this.state.bonus = artistPts;
      this.state.earnedPts = titlePts + artistPts;
      this.state.winnerId = player.id;
      this.state.outcome = "win";
      this.enterPhase(ROOM_PHASE.REVEAL);
      this.state.nextVotes = {};
      this.state.roundEndsAt = null;
      this.state.solveTimes = { [player.id]: wallMs };
      this.clearTimedRoundTimer();
      player.score += titlePts;
      player.wins += 1;
      this.pushRoundResult();
    } else if (artistPts) {
      this.state.bonus = artistPts;
      this.state.earnedPts = artistPts;
    }
    // Wrong guesses never unlock more audio — only that player's skip does.

    this.broadcastState();
    void this.persist();
  }

  bufferGuess(playerId, msg, sender, waitMs) {
    const pending = this.bufferedGuesses.get(playerId);
    if (pending) clearTimeout(pending.timer);
    const timer = setTimeout(() => {
      this.bufferedGuesses.delete(playerId);
      this.handleGuess(msg, sender);
    }, waitMs);
    this.bufferedGuesses.set(playerId, { msg, sender, timer });
  }

  maybeFinishTimedIfAllSolved() {
    if (!this.state || this.state.raceMode !== "timed" || this.state.phase !== ROOM_PHASE.PLAY) {
      return;
    }
    const active = this.state.players.filter(
      (p) => p && !p.left && p.connected !== false
    );
    if (!active.length) return;
    const solves = this.state.roundSolves || {};
    if (active.every((p) => solves[p.id])) {
      this.finishTimedRound();
    }
  }

  finishTimedRound() {
    if (!this.state || this.state.phase !== ROOM_PHASE.PLAY) return;
    if (this.state.raceMode !== "timed") return;
    this.clearTimedRoundTimer();

    const solves = this.state.roundSolves || {};
    const ranked = Object.entries(solves)
      .map(([playerId, s]) => ({ playerId, ...s }))
      .sort((a, b) => a.wallMs - b.wallMs);

    const places = [];
    ranked.forEach((row, place) => {
      const player = this.state.players.find((p) => p.id === row.playerId);
      if (!player) return;
      // Timed title payout is by speed only — skips still unlock audio, but
      // don't let a slow no-skip beat a fast skipper on points.
      const titlePts = timedTitlePoints(TITLE_POINTS, place);
      player.score += titlePts;
      if (place === 0) player.wins += 1;
      places.push({
        playerId: row.playerId,
        name: player.name,
        color: player.color,
        avatar: player.avatar,
        place,
        wallMs: row.wallMs,
        titlePts,
      });
    });

    this.state.timedPlaces = places;
    this.state.solveTimes = Object.fromEntries(
      places.map((p) => [p.playerId, p.wallMs])
    );
    this.state.roundEndsAt = null;
    this.state.nextVotes = {};
    if (places.length) {
      this.state.winnerId = places[0].playerId;
      this.state.outcome = "win";
      this.state.earnedPts = places[0].titlePts;
      this.state.bonus = 0;
      this.enterPhase(ROOM_PHASE.REVEAL);
      this.pushRoundResult();
    } else {
      this.state.winnerId = null;
      this.state.outcome = "lose";
      this.state.earnedPts = 0;
      this.state.bonus = 0;
      this.enterPhase(ROOM_PHASE.REVEAL);
    }
    this.broadcastState();
    void this.persist();
  }

  handleSkip(msg, sender) {
    if (!this.state || this.state.phase !== ROOM_PHASE.PLAY) return;
    if (isStaleRoundAction(this.state, msg)) return;
    const player = this.playerFor(sender);
    if (!player) {
      sender.send(JSON.stringify({ type: "error", error: "Join the race first." }));
      return;
    }

    if (!this.state.unlockByPlayer) this.state.unlockByPlayer = {};
    const step = this.state.unlockByPlayer[player.id] ?? 0;
    if (isStaleSkip(step, msg)) return;

    // Already at full unlock — no-op. Never end the round for the whole room.
    if (step >= MAX_GUESSES - 1) return;

    this.state.guesses.push({
      playerId: player.id,
      name: player.name,
      color: player.color,
      avatar: player.avatar,
      skip: true,
    });

    // Only this player's snippet grows — cuts apply to their title payout later.
    this.state.unlockByPlayer[player.id] = step + 1;

    // Round only ends once every active player has fully unlocked.
    // Timed mode always waits for the 45s clock (or all titles locked in).
    if (
      this.state.raceMode !== "timed" &&
      allPlayersMaxUnlocked(this.state.players, this.state.unlockByPlayer)
    ) {
      this.state.outcome = "lose";
      this.state.winnerId = null;
      this.state.earnedPts = 0;
      this.state.bonus = 0;
      this.enterPhase(ROOM_PHASE.REVEAL);
      this.state.nextVotes = {};
      this.state.solveTimes = null;
      // Miss — omit from roundResults (stats ignore songs nobody got).
    }

    this.broadcastState();
    void this.persist();
  }

  /** Private title mask — only to the requester, never the raw title. */
  handleHint(msg, sender) {
    if (!this.state || this.state.phase !== ROOM_PHASE.PLAY) return;
    if (isStaleRoundAction(this.state, msg)) return;
    const player = this.playerFor(sender);
    if (!player) {
      sender.send(JSON.stringify({ type: "error", error: "Join the race first." }));
      return;
    }
    // Clients run the same clock and ask when it's due; re-check server-side so
    // a tampered client can't pull the hint early. The `phase === "play"` guard
    // above is the classic "nobody solved it" half — a solve ends the round.
    if (!isHintDue(this.state)) return;

    const t = this.state.tracks?.[this.state.roundIdx];
    const hint = titleHintMask(t?.name || "");
    if (!hint) return;

    sender.send(JSON.stringify({ type: "titleHint", hint }));
  }

  async handleNext(msg, sender) {
    if (!this.state || this.state.phase !== ROOM_PHASE.REVEAL) return;
    if (isStaleRoundAction(this.state, msg)) return;
    const player = this.playerFor(sender);
    if (!player) {
      sender.send(JSON.stringify({ type: "error", error: "Join the race first." }));
      return;
    }

    if (!this.state.nextVotes) this.state.nextVotes = {};
    if (this.state.nextVotes[player.id]) {
      this.broadcastState();
      return;
    }
    this.state.nextVotes[player.id] = true;

    const active = this.state.players.filter((p) => p.connected && !p.left);
    const need = nextVotesNeeded(active.length);
    const activeIds = new Set(active.map((p) => p.id));
    const have = Object.keys(this.state.nextVotes).filter((id) => activeIds.has(id)).length;
    if (have < need) {
      this.broadcastState();
      void this.persist();
      return;
    }

    await this.advanceAfterReveal();
  }

  async advanceAfterReveal() {
    if (!this.state || this.state.phase !== ROOM_PHASE.REVEAL) return;
    this.topUpFrenzy();

    if (this.state.roundIdx + 1 >= this.state.tracks.length) {
      this.endGame();
      this.broadcastState();
      await this.persist();
      return;
    }

    this.state.roundIdx += 1;
    this.topUpFrenzy();
    this.beginRound();
    await this.resolveCurrentPreview();
    this.broadcastState();
    await this.persist();
    this.maybeScheduleTimedRoundEnd();
  }

  /** Record a solved round for end-game compare (misses are skipped). */
  pushRoundResult() {
    if (!this.state || this.state.outcome !== "win" || !this.state.winnerId) return;
    if (!this.state.roundResults) this.state.roundResults = [];
    const round = (this.state.roundIdx ?? 0) + 1;
    if (this.state.roundResults.some((r) => r.round === round)) return;
    const w = this.state.players.find((p) => p.id === this.state.winnerId);
    const track = this.state.tracks?.[this.state.roundIdx];
    const wallMs =
      this.state.roundStartedAt != null
        ? Math.max(0, Date.now() - this.state.roundStartedAt)
        : null;
    this.state.roundResults.push({
      round,
      winnerId: this.state.winnerId,
      winnerName: w?.name || "?",
      color: w?.color || w?.avatar?.color || null,
      wallMs,
      title: track?.name || null,
      artist: (track?.artists || []).join(", ") || null,
      cover: track?.cover || this.state.previewArt || null,
      label: track?.name
        ? `${track.name}${(track.artists || []).length ? ` · ${track.artists.join(", ")}` : ""}`
        : null,
    });
  }

  async resolveCurrentPreview() {
    if (!this.state) return;
    if (!Array.isArray(this.state.spareTracks)) this.state.spareTracks = [];

    // Same idea as solo replaceDeadTrack: keep the round, swap spares, or drop
    // the slot if nothing in the playlist has a preview.
    for (let guard = 0; guard < ROUND_COUNT + 8; guard++) {
      // A dropped dead slot in frenzy gets refilled instead of ending the run.
      this.topUpFrenzy();
      if (!this.state.tracks.length) {
        this.finishUnplayableGame();
        return;
      }
      if (this.state.roundIdx >= this.state.tracks.length) {
        this.state.roundIdx = Math.max(0, this.state.tracks.length - 1);
      }

      if (await this.bindPreviewForCurrent()) {
        void this.prefetchNextPreview().then(() => {
          if (!this.state) return;
          this.broadcastState();
          void this.persist();
        });
        return;
      }

      let foundSpare = false;
      while (this.state.spareTracks.length) {
        this.state.tracks[this.state.roundIdx] = this.state.spareTracks.shift();
        foundSpare = true;
        if (await this.bindPreviewForCurrent()) {
          void this.prefetchNextPreview().then(() => {
            if (!this.state) return;
            this.broadcastState();
            void this.persist();
          });
          return;
        }
      }

      // No spare left — drop this unplayable slot (round count may shrink).
      this.state.tracks.splice(this.state.roundIdx, 1);
      this.state.previewUrl = null;
      this.state.previewArt = null;
      if (!foundSpare && !this.state.tracks.length) {
        this.finishUnplayableGame();
        return;
      }
    }
    this.finishUnplayableGame();
  }

  /** @returns {Promise<boolean>} */
  async bindPreviewForCurrent() {
    const t = this.state.tracks[this.state.roundIdx];
    this.state.previewUrl = null;
    this.state.previewArt = null;
    if (!t?.name) return false;
    if (t.previewUrl) {
      this.state.previewUrl = t.previewUrl;
      this.state.previewArt = t.previewArt || null;
      return true;
    }
    try {
      const pick = await resolveItunesPreview(t.name, (t.artists || [])[0] || "");
      if (pick) {
        this.state.previewUrl = pick.previewUrl;
        this.state.previewArt = pick.artworkUrl;
        t.previewUrl = pick.previewUrl;
        t.previewArt = pick.artworkUrl;
        return true;
      }
    } catch (e) {
      console.error("preview resolve failed", e);
    }
    return false;
  }

  finishUnplayableGame() {
    if (!this.state) return;
    this.endGame();
  }

  async prefetchNextPreview() {
    if (!this.state) return;
    // Resolve the next two so clients can silent-warm while this round plays.
    for (let ahead = 1; ahead <= 2; ahead++) {
      const next = this.state.tracks[this.state.roundIdx + ahead];
      if (!next?.name || next.previewUrl) continue;
      try {
        const pick = await resolveItunesPreview(
          next.name,
          (next.artists || [])[0] || ""
        );
        if (pick) {
          next.previewUrl = pick.previewUrl;
          next.previewArt = pick.artworkUrl;
        }
      } catch (e) {
        console.error("preview prefetch failed", e);
      }
    }
  }

  isHost(conn) {
    return this.state && this.state.hostConnId === conn.id;
  }

  playerFor(conn) {
    return this.state?.players.find((p) => p.connId === conn.id) || null;
  }

  publicTrack() {
    const t = this.state.tracks[this.state.roundIdx];
    if (!t) return null;
    const previewUrl = this.state.previewUrl || t.previewUrl || null;
    if (isAnswerRevealed(this.state.phase)) {
      return {
        id: t.id,
        name: t.name,
        artists: t.artists,
        cover: t.cover || this.state.previewArt || t.previewArt || null,
        previewUrl,
      };
    }
    // Hide answer fields; expose preview so each device can play locally.
    return {
      id: t.id,
      cover: null,
      name: null,
      artists: null,
      previewUrl,
    };
  }

  snapshot() {
    if (!this.state) return { phase: ROOM_PHASE.EMPTY };
    return {
      phase: this.state.phase,
      playlistName: this.state.playlistName,
      hostName: this.state.hostName,
      hostConnected: this.state.hostConnected,
      players: this.state.players.map((p) => {
        const avatar = normalizeAvatar(p.avatar, p.color);
        p.avatar = avatar;
        p.color = avatar.color;
        return {
          id: p.id,
          name: p.name,
          color: p.color,
          avatar,
          score: p.score,
          wins: p.wins,
          connected: p.connected,
          left: !!p.left,
          isHost: !!p.isHost,
        };
      }),
      roundIdx: this.state.roundIdx,
      roundCount: this.state.tracks.length,
      unlockByPlayer: { ...(this.state.unlockByPlayer || {}) },
      guesses: this.state.guesses,
      nextVotes: Object.keys(this.state.nextVotes || {}).filter((id) =>
        this.state.players.some((p) => p.id === id && p.connected && !p.left)
      ),
      nextVotesNeeded: nextVotesNeeded(activePlayerCount(this.state.players)),
      outcome: this.state.outcome,
      winnerId: this.state.winnerId,
      bonus: this.state.bonus,
      earnedPts: this.state.earnedPts,
      revealedArtist: this.state.revealedArtist || null,
      artistClaimedBy: this.state.artistClaimedBy || null,
      artistByPlayer: { ...(this.state.artistByPlayer || {}) },
      roundResults: this.state.roundResults || [],
      raceMode: this.state.raceMode || "classic",
      roundEndsAt: this.state.roundEndsAt || null,
      roundStartedAt: this.state.roundStartedAt || null,
      timedPlaces: this.state.timedPlaces || null,
      solveTimes: this.state.solveTimes || null,
      lockedInIds: Object.keys(this.state.roundSolves || {}),
      track: this.publicTrack(),
      trackId: this.state.tracks[this.state.roundIdx]?.id || null,
      // URL only — no title/artist — so clients can warm the next MP3 silently.
      nextPreviewUrl:
        this.state.tracks[this.state.roundIdx + 1]?.previewUrl || null,
    };
  }

  broadcastState() {
    const snap = this.snapshot();
    if (snap.phase !== ROOM_PHASE.PLAY || snap.raceMode !== "timed") {
      this.broadcast(JSON.stringify({ type: "state", state: snap }));
      return;
    }
    // Timed: a lock-in carries the answer, so each player only sees their own.
    for (const conn of this.getConnections()) {
      const me = this.playerFor(conn)?.id;
      const state = {
        ...snap,
        guesses: snap.guesses.map((g) =>
          g.playerId === me || g.skip
            ? g
            : { ...g, title: null, artist: null, titleOk: false, artistOk: false, almostTitle: false, almostArtist: false }
        ),
        artistByPlayer: me && snap.artistByPlayer[me] ? { [me]: snap.artistByPlayer[me] } : {},
      };
      conn.send(JSON.stringify({ type: "state", state }));
    }
  }
}

/** Seats from before secrets existed have none — let those reclaim by id. */
function ownsSeat(player, msg) {
  return !player.secret || msg.secret === player.secret;
}
