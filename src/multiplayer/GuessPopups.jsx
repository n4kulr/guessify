import PlayerAvatar from "./PlayerAvatar.jsx";

/**
 * Round guesses as sticky right-side popups (cleared when the room resets guesses).
 * `pending` are this player's own guesses still on their way to the room
 * (optimistic UI): shown at once, then replaced by the room's verdict.
 */
export default function GuessPopups({ guesses = [], pending = [], me, myId, timed = false }) {
  // Timed: hide others so a lock-in doesn't spoil the race. Classic: show everyone.
  const visible = guesses.filter(
    (g) => !g.skip && (!timed || g.playerId === myId)
  );

  if (!visible.length && !pending.length) {
    return (
      <aside className="mp-guess-popups" aria-live="polite">
        <div className="mp-guess-popup mp-guess-popup--empty">waiting for guesses…</div>
      </aside>
    );
  }

  return (
    <aside className="mp-guess-popups" aria-live="polite">
      {visible.map((g, i) => (
        <div
          key={g.clientId || `${g.playerId}-${i}-${g.title || "?"}-${g.artist || ""}`}
          className={`mp-guess-popup ${g.win || g.lockedIn ? "win" : "miss"}${
            // Our own guess already slid in as "sending…"; don't animate it twice.
            g.clientId && g.playerId === myId ? " is-confirmed" : ""
          }`}
        >
          <PlayerAvatar
            avatar={g.avatar || { color: g.color }}
            size={44}
            className="mp-guess-popup-avatar"
          />
          <div className="mp-guess-popup-main">
            <div className="mp-guess-popup-who">
              {g.playerId === myId ? "you" : g.name}
            </div>
            <div className="mp-guess-popup-body">
              <span className={g.titleOk ? "ok" : "no"}>{g.title || "?"}</span>
              <span className="by">by</span>
              <span className={g.artistOk ? "ok" : "no"}>{g.artist || "?"}</span>
            </div>
          </div>
        </div>
      ))}
      {pending.map((g) => (
        <div key={g.clientId} className="mp-guess-popup is-pending" aria-busy="true">
          <PlayerAvatar
            avatar={me?.avatar || { color: me?.color }}
            size={44}
            className="mp-guess-popup-avatar"
          />
          <div className="mp-guess-popup-main">
            <div className="mp-guess-popup-who">you · sending…</div>
            <div className="mp-guess-popup-body">
              <span>{g.title || "?"}</span>
              <span className="by">by</span>
              <span>{g.artist || "?"}</span>
            </div>
          </div>
        </div>
      ))}
    </aside>
  );
}
