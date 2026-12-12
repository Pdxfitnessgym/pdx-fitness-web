"use client";

import { useEffect, useState } from "react";
import { formatGymDate, gymToday } from "@/lib/time";

type Props = {
  logId: string;
  workoutId: string;
  workoutName: string;
  startedAt: string;
  sets: number;
};

// Dismissing is remembered for the rest of the gym's day, so someone who taps
// "Not now" isn't asked again every time they open the app — but it comes back
// tomorrow while the session is still unfinished.
function dismissKey(logId: string): string {
  return `pdxfit:resume-dismissed:${logId}`;
}

export function ResumeWorkoutPrompt({ logId, workoutId, workoutName, startedAt, sets }: Props) {
  const [open, setOpen] = useState(false);

  useEffect(() => {
    try {
      setOpen(window.localStorage.getItem(dismissKey(logId)) !== gymToday());
    } catch {
      // Blocked site data — better to ask than to stay silent about lost work.
      setOpen(true);
    }
  }, [logId]);

  if (!open) return null;

  function dismiss() {
    try {
      window.localStorage.setItem(dismissKey(logId), gymToday());
    } catch {
      // Not remembering the dismissal is survivable; closing it is what matters.
    }
    setOpen(false);
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Finish your most recent workout"
      style={{
        position: "fixed", inset: 0, zIndex: 60, background: "rgba(13,24,39,0.55)",
        display: "flex", alignItems: "flex-end", justifyContent: "center", padding: 16,
      }}
      onClick={dismiss}
    >
      <div
        onClick={e => e.stopPropagation()}
        style={{
          background: "#fff", borderRadius: 18, width: "100%", maxWidth: 420,
          padding: "22px 20px 18px", boxShadow: "0 18px 40px rgba(13,24,39,0.28)",
        }}
      >
        <div style={{ fontSize: 30, marginBottom: 8 }}>⏳</div>
        <div style={{ fontSize: 19, fontWeight: 800, color: "#0D1827", marginBottom: 6 }}>
          Finish your most recent workout?
        </div>
        <div style={{ fontSize: 14, color: "#6B7A8D", lineHeight: 1.45, marginBottom: 18 }}>
          You started <strong style={{ color: "#0D1827" }}>{workoutName}</strong> on{" "}
          {formatGymDate(startedAt)} and {sets === 1 ? "1 set is" : `${sets} sets are`} already
          saved. Pick up where you left off — it&apos;ll count for that day.
        </div>

        <a
          href={`/client/workouts/${workoutId}?resume=${logId}`}
          style={{
            display: "block", textAlign: "center", background: "#1B68B4", color: "#fff",
            borderRadius: 12, padding: "14px", fontSize: 15, fontWeight: 800, textDecoration: "none",
          }}
        >
          Finish it
        </a>
        <button
          onClick={dismiss}
          style={{
            display: "block", width: "100%", marginTop: 8, background: "transparent",
            border: "none", padding: "12px", fontSize: 14, fontWeight: 700,
            color: "#6B7A8D", cursor: "pointer",
          }}
        >
          Not now
        </button>
      </div>
    </div>
  );
}
