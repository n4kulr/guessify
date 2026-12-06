import { useCallback, useEffect, useRef, useState } from "react";
import PartySocket from "partysocket";

function partyHost() {
  // Local: `npm run dev:party` (wrangler) defaults to 127.0.0.1:8787
  // Prod: set VITE_PARTYKIT_HOST to your workers.dev host (no https://)
  return import.meta.env.VITE_PARTYKIT_HOST || "127.0.0.1:8787";
}

function playerKey(code) {
  return `guessify-mp-${String(code).toUpperCase()}`;
}

/** Actions that belong to one round; stale ones are refused by the room. */
const ROUND_SCOPED = new Set(["guess", "skip", "hint", "next"]);
/** Actions worth holding in the outbox while the socket reconnects. */
const QUEUEABLE = new Set([...ROUND_SCOPED, "start", "endFrenzy", "profile", "raceMode"]);
const OUTBOX_LIMIT = 20;
/** Drop an unconfirmed guess bubble after this long (the room ignored it). */
const PENDING_GUESS_TTL_MS = 5000;

function newMessageId() {
  // randomUUID needs a secure context; LAN http dev falls back.
  try {
    if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  } catch {
    /* ignore */
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function usePartyRoom(code, { enabled = true } = {}) {
  const [state, setState] = useState(null);
  const [role, setRole] = useState(null); // host | guest
  const [playerId, setPlayerId] = useState(null);
  const [status, setStatus] = useState("idle"); // idle | connecting | connected | error
  const [error, setError] = useState(null);
  const [titleHint, setTitleHint] = useState(null);
  const [pendingGuesses, setPendingGuesses] = useState([]);
  const socketRef = useRef(null);
  const retriesRef = useRef(0);
  const stateRef = useRef(null);
  const playerIdRef = useRef(null);
  const outboxRef = useRef([]);
  stateRef.current = state;
  playerIdRef.current = playerId;

  useEffect(() => {
    if (!enabled || !code) return;

    setStatus("connecting");
    setError(null);
    retriesRef.current = 0;

    const socket = new PartySocket({
      host: partyHost(),
      party: "main",
      room: code.toUpperCase(),
      // Stay patient when someone backgrounds the app for a while.
      maxRetries: 40,
      connectionTimeout: 20000,
      minReconnectionDelay: 1000,
      maxReconnectionDelay: 30000,
      reconnectionDelayGrowFactor: 1.4,
    });
    socketRef.current = socket;
    outboxRef.current = [];

    // Replay actions made while offline, once the room knows who we are again
    // (after `hosted` / `joined`). Ids and round stamps keep the replay safe.
    function flushOutbox() {
      const queued = outboxRef.current;
      outboxRef.current = [];
      for (const m of queued) socket.send(JSON.stringify(m));
    }

    socket.addEventListener("open", () => {
      retriesRef.current = 0;
      setStatus("connected");
      setError(null);
    });
    socket.addEventListener("close", () => {
      // PartySocket will keep retrying; surface reconnecting instead of a hard fail.
      setStatus("connecting");
    });
    socket.addEventListener("error", () => {
      retriesRef.current += 1;
      if (retriesRef.current >= 40) {
        setStatus("error");
        setError("Couldn't reach the multiplayer server.");
      } else {
        setStatus("connecting");
      }
    });
    socket.addEventListener("message", (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      if (msg.type === "state") setState(msg.state);
      if ((msg.type === "hosted" || msg.type === "joined") && msg.secret) {
        try {
          sessionStorage.setItem(`${playerKey(code)}-secret`, msg.secret);
        } catch {
          /* ignore */
        }
      }
      if (msg.type === "hosted" || msg.type === "joined") flushOutbox();
      if (msg.type === "hosted") {
        setRole("host");
        if (msg.playerId) {
          setPlayerId(msg.playerId);
          try {
            sessionStorage.setItem(playerKey(code), msg.playerId);
          } catch {
            /* ignore */
          }
        }
      }
      if (msg.type === "joined") {
        setRole("guest");
        setPlayerId(msg.playerId);
        try {
          sessionStorage.setItem(playerKey(code), msg.playerId);
        } catch {
          /* ignore */
        }
      }
      if (msg.type === "error") setError(msg.error);
      if (msg.type === "titleHint" && typeof msg.hint === "string") {
        setTitleHint(msg.hint);
      }
    });

    return () => {
      socket.close();
      socketRef.current = null;
    };
  }, [code, enabled]);

  function send(msg) {
    msg = stampAction(msg);
    const s = socketRef.current;
    if (!s || s.readyState !== WebSocket.OPEN) {
      if (QUEUEABLE.has(msg.type)) {
        outboxRef.current = [...outboxRef.current, msg].slice(-OUTBOX_LIMIT);
      }
      return;
    }
    if (msg.type === "rejoin" || msg.type === "host") {
      try {
        msg = { ...msg, secret: sessionStorage.getItem(`${playerKey(code)}-secret`) || undefined };
      } catch {
        /* ignore */
      }
    }
    s.send(JSON.stringify(msg));
  }

  /**
   * Give gameplay actions an id (idempotency) and the round they were made in,
   * so a resend after a reconnect can't apply twice or land on a later round.
   * Skips also carry the unlock step they started from.
   */
  function stampAction(msg) {
    if (!QUEUEABLE.has(msg.type) || msg.id) return msg;
    const room = stateRef.current;
    const stamped = { ...msg, id: newMessageId() };
    if (ROUND_SCOPED.has(msg.type) && room) stamped.roundIdx = room.roundIdx;
    if (msg.type === "skip" && room) {
      stamped.fromStep = room.unlockByPlayer?.[playerIdRef.current] ?? 0;
    }
    if (msg.type === "guess") {
      // Optimistic UI: show the guess now; the room's verdict replaces it.
      setPendingGuesses((list) => [
        ...list,
        {
          clientId: stamped.id,
          title: msg.title || null,
          artist: msg.artist || null,
          roundIdx: stamped.roundIdx,
          sentAt: Date.now(),
        },
      ]);
    }
    return stamped;
  }

  // Forget pending guesses the room has answered, or that belong to an old round.
  useEffect(() => {
    if (!pendingGuesses.length) return;
    const answered = new Set((state?.guesses || []).map((g) => g.clientId).filter(Boolean));
    const live = pendingGuesses.filter(
      (p) =>
        !answered.has(p.clientId) &&
        p.roundIdx === state?.roundIdx &&
        state?.phase === "play" &&
        Date.now() - p.sentAt < PENDING_GUESS_TTL_MS
    );
    if (live.length !== pendingGuesses.length) {
      setPendingGuesses(live);
      return;
    }
    const oldest = Math.min(...live.map((p) => p.sentAt));
    const t = setTimeout(
      () => setPendingGuesses((list) => list.filter((p) => Date.now() - p.sentAt < PENDING_GUESS_TTL_MS)),
      Math.max(0, oldest + PENDING_GUESS_TTL_MS - Date.now()) + 20
    );
    return () => clearTimeout(t);
  }, [pendingGuesses, state]);

  const consumeTitleHint = useCallback(() => {
    setTitleHint(null);
  }, []);

  return {
    state,
    role,
    playerId,
    status,
    error,
    setError,
    send,
    titleHint,
    consumeTitleHint,
    pendingGuesses,
  };
}
