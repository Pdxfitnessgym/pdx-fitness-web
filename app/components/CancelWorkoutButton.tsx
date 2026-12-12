"use client";

import { useState } from "react";
import { cancelWorkoutLog } from "@/app/actions/own-workouts";

// Cancelling deletes the sets already logged and can't be undone, so it asks
// first. One tap next to a "Finish" link would be too easy to hit by mistake.
export function CancelWorkoutButton({ logId, sets }: { logId: string; sets: number }) {
  const [confirming, setConfirming] = useState(false);

  if (!confirming) {
    return (
      <button
        type="button"
        onClick={() => setConfirming(true)}
        aria-label="Cancel this unfinished workout"
        style={{
          background: "transparent", border: "none", padding: "4px 2px",
          fontSize: 12, fontWeight: 700, color: "#92400E", opacity: 0.7,
          cursor: "pointer", textDecoration: "underline", flexShrink: 0,
        }}
      >
        Cancel
      </button>
    );
  }

  return (
    <form action={cancelWorkoutLog} style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
      <input type="hidden" name="log_id" value={logId} />
      <span style={{ fontSize: 11, color: "#92400E", fontWeight: 700 }}>
        Delete {sets} set{sets === 1 ? "" : "s"}?
      </span>
      <button
        type="submit"
        style={{
          background: "#DC2626", border: "none", borderRadius: 7, padding: "6px 10px",
          fontSize: 12, fontWeight: 800, color: "#fff", cursor: "pointer",
        }}
      >
        Delete
      </button>
      <button
        type="button"
        onClick={() => setConfirming(false)}
        style={{
          background: "transparent", border: "none", padding: "6px 2px",
          fontSize: 12, fontWeight: 700, color: "#6B7A8D", cursor: "pointer",
        }}
      >
        Keep
      </button>
    </form>
  );
}
