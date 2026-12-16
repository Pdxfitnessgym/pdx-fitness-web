"use client";
import { useEffect, useState, useRef, useCallback, useMemo } from "react";
import { createClient } from "@/lib/supabase/client";
import { useParams } from "next/navigation";
import Link from "next/link";
import { ClientBottomNav } from "@/app/components/ClientBottomNav";
import { buildSetKey, calcTotalSets, findPersonalRecords, isCountedReps, repsColumnLabel, isExerciseDone, isSetDone, parseRepsInput, parseWeightInput, repsInputMode, repsToText, totalVolumeLbs, volumeAs, weightToNumber, type PersonalRecord, type Side } from "@/lib/workout-utils";
import { HomeLink } from "@/app/components/HomeLink";
import { getYouTubeId } from "@/lib/youtube";
import { clearDraft, loadDraft, saveDraft } from "@/lib/workout-draft";
import { GYM_TZ, gymDayRange } from "@/lib/time";
import { RpeScale } from "@/app/components/RpeScale";

type ExerciseRow = {
  id: string;
  name: string;
  sets: number;
  reps: string;
  rest_seconds: number;
  notes: string | null;
  order: number;
  exercise_library: { video_url: string | null; youtube_url: string | null; instructions: string | null } | null;
  group_id: number | null;
  group_round_rest_seconds: number | null;
  is_unilateral: boolean;
  suggested_weight: string | null;
  weight_type: string | null;
};


type SetKey = string;
type LoggedSet = { reps: string | null; weight: number | null };
type Mode = "preview" | "session" | "done" | "share";
type RestTimer = { key: SetKey; endTime: number; total: number; kind: "exercise" | "round" };

const GROUP_COLORS = ["#1B68B4", "#2DC4B8"];
function groupColor(id: number) { return GROUP_COLORS[(id - 1) % GROUP_COLORS.length]; }
function groupLetter(id: number) { return String.fromCharCode(64 + id); }

function estMinutes(exs: ExerciseRow[]) {
  const secs = exs.reduce((acc, ex) => acc + ex.sets * (45 + ex.rest_seconds), 0);
  return Math.round(secs / 60);
}

export default function WorkoutSessionPage() {
  const params = useParams();
  const workoutId = params.workoutId as string;

  const [mode, setMode] = useState<Mode>("preview");
  const [workout, setWorkout] = useState<{ name: string; description: string | null; created_by: string | null } | null>(null);
  const [exercises, setExercises] = useState<ExerciseRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [workoutLogId, setWorkoutLogId] = useState<string | null>(null);
  const [logged, setLogged] = useState<Record<SetKey, LoggedSet>>({});
  const [prevLogged, setPrevLogged] = useState<Record<SetKey, LoggedSet>>({});
  const [records, setRecords] = useState<PersonalRecord[]>([]);
  // An unfinished session from an earlier day, offered rather than silently resumed
  const [pendingResume, setPendingResume] = useState<{ id: string; startedAt: string; sets: number } | null>(null);
  const [resumedStartedAt, setResumedStartedAt] = useState<string | null>(null);
  const [inputs, setInputs] = useState<Record<SetKey, { reps: string; weight: string }>>({});
  const [restTimer, setRestTimer] = useState<RestTimer | null>(null);
  const [restDone, setRestDone] = useState(false);
  const [completing, setCompleting] = useState(false);
  const [confirmFinish, setConfirmFinish] = useState(false);
  const [autoFill, setAutoFill] = useState(false);
  const [userId, setUserId] = useState<string | null>(null);
  const [videoModal, setVideoModal] = useState<{ url: string | null; ytId?: string | null; name: string; notes: string | null } | null>(null);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);

  useEffect(() => {
    const supabase = createClient();
    (async () => {
      const [{ data: w }, { data: exs }, { data: { user } }] = await Promise.all([
        supabase.from("workouts").select("name, description, created_by").eq("id", workoutId).single(),
        supabase.from("exercises")
          .select("id, name, sets, reps, rest_seconds, notes, order, exercise_library(video_url, youtube_url, instructions), group_id, group_round_rest_seconds, is_unilateral, suggested_weight, weight_type")
          .eq("workout_id", workoutId)
          .order("order"),
        supabase.auth.getUser(),
      ]);
      setWorkout(w);
      setExercises((exs ?? []).map((e: unknown) => {
        const ex = e as ExerciseRow & { exercise_library: unknown };
        return { ...ex, exercise_library: Array.isArray(ex.exercise_library) ? (ex.exercise_library[0] ?? null) : ex.exercise_library };
      }) as ExerciseRow[]);

      if (!user) {
        // Session expired or not logged in — redirect to login so the workout saves properly
        window.location.href = "/login?redirect=" + encodeURIComponent(window.location.pathname);
        return;
      }
      setUserId(user.id);

      // Anything typed but not logged before the app was closed. Restored first
      // so a later auto-fill only tops up the boxes still blank.
      const draft = loadDraft(user.id, workoutId);
      if (Object.keys(draft).length > 0) setInputs(prev => ({ ...draft, ...prev }));

      // created_at is a timestamptz, so a bare "YYYY-MM-DD" was read as UTC
      // midnight — an evening session counted as tomorrow's, and the next day
      // then found no previous session to auto-fill from.
      const { start: dayStart } = gymDayRange();

      const loadSets = async (logId: string) => {
        const { data: sl } = await supabase.from("set_logs")
          .select("exercise_id, set_number, reps_completed, weight_lbs, side")
          .eq("workout_log_id", logId);
        const map: Record<SetKey, LoggedSet> = {};
        sl?.forEach(s => { map[`${s.exercise_id}-${s.set_number}-${s.side ?? "both"}`] = { reps: s.reps_completed, weight: s.weight_lbs }; });
        return map;
      };

      // Arrived from the calendar wanting to finish a specific session
      const resumeId = new URLSearchParams(window.location.search).get("resume");
      if (resumeId) {
        const { data: target } = await supabase
          .from("workout_logs").select("id, created_at")
          .eq("id", resumeId).eq("client_id", user.id).is("completed_at", null).maybeSingle();
        if (target) {
          setWorkoutLogId(target.id);
          setResumedStartedAt(target.created_at as string);
          const map = await loadSets(target.id);
          setLogged(map);
          setMode("session");
        }
      }

      const { data: todayLog } = !resumeId ? await supabase
        .from("workout_logs").select("id").eq("client_id", user.id).eq("workout_id", workoutId)
        .is("completed_at", null)
        .gte("created_at", dayStart).maybeSingle() : { data: null };

      if (todayLog) {
        setWorkoutLogId(todayLog.id);
        const map = await loadSets(todayLog.id);
        setLogged(map);
        if (Object.keys(map).length > 0) setMode("session");
      } else if (!resumeId) {
        // Nothing from today, but an older session was left unfinished. The work
        // is already saved — offer it rather than quietly starting over.
        const { data: openLog } = await supabase
          .from("workout_logs").select("id, created_at").eq("client_id", user.id).eq("workout_id", workoutId)
          .is("completed_at", null).lt("created_at", dayStart)
          .order("created_at", { ascending: false }).limit(1).maybeSingle();
        if (openLog) {
          const { count } = await supabase.from("set_logs")
            .select("id", { count: "exact", head: true }).eq("workout_log_id", openLog.id);
          if ((count ?? 0) > 0) {
            setPendingResume({ id: openLog.id, startedAt: openLog.created_at as string, sets: count ?? 0 });
          }
        }
      }

      // Most recent finished session, even one from earlier today — an
      // open session (today's in-progress one) is never "last time".
      const { data: prevLog } = await supabase
        .from("workout_logs").select("id").eq("client_id", user.id).eq("workout_id", workoutId)
        .not("completed_at", "is", null).order("completed_at", { ascending: false }).limit(1).maybeSingle();

      if (prevLog) {
        const { data: sl } = await supabase.from("set_logs").select("exercise_id, set_number, reps_completed, weight_lbs, side").eq("workout_log_id", prevLog.id);
        const map: Record<SetKey, LoggedSet> = {};
        sl?.forEach(s => { map[`${s.exercise_id}-${s.set_number}-${s.side ?? "both"}`] = { reps: s.reps_completed, weight: s.weight_lbs }; });
        setPrevLogged(map);
      }

      setLoading(false);
    })();
  }, [workoutId]);

  function unlockAudio() {
    try {
      if (audioCtxRef.current) return;
      const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      const ctx = new AudioCtx();
      // Play a silent buffer to unlock the context on iOS/Android
      const buf = ctx.createBuffer(1, 1, 22050);
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.connect(ctx.destination);
      src.start(0);
      audioCtxRef.current = ctx;
    } catch { /* audio not available */ }
  }

  function playAlarm() {
    try {
      const ctx = audioCtxRef.current;
      if (!ctx) return;
      if (ctx.state === "suspended") ctx.resume();
      [0, 0.36, 0.72].forEach(delay => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.frequency.value = 880;
        osc.type = "sine";
        gain.gain.setValueAtTime(0.6, ctx.currentTime + delay);
        gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + delay + 0.7);
        osc.start(ctx.currentTime + delay);
        osc.stop(ctx.currentTime + delay + 0.7);
      });
    } catch { /* audio not available */ }
    // Vibrate even on silent: 4 pulses of 200ms on / 150ms off
    try { navigator.vibrate([200, 150, 200, 150, 200, 150, 200]); } catch { /* not supported */ }
  }

  const scheduledPushIdRef = useRef<string | null>(null);

  function scheduleSwNotification(delayMs: number, kind: "exercise" | "round") {
    const title = "Time to lift! 💪";
    const body = kind === "round" ? "Round rest is over — start your next round." : "Rest is over — next set!";
    // SW-based (Android / immediate)
    try {
      navigator.serviceWorker.controller?.postMessage({ type: "SCHEDULE_TIMER", delayMs, title, body });
    } catch { /* sw not available */ }
    // Server-based (iPhone backup via 1-min cron)
    fetch("/api/push/rest-timer", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ delaySeconds: Math.round(delayMs / 1000), title, body }),
    }).then(r => r.json()).then(d => { if (d.id) scheduledPushIdRef.current = d.id; }).catch(() => {});
  }

  function cancelSwNotification() {
    try { navigator.serviceWorker.controller?.postMessage({ type: "CANCEL_TIMER" }); } catch { /* sw not available */ }
    if (scheduledPushIdRef.current) {
      fetch("/api/push/rest-timer", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: scheduledPushIdRef.current }),
      }).catch(() => {});
      scheduledPushIdRef.current = null;
    }
  }

  function startTimerInterval() {
    if (timerRef.current) clearInterval(timerRef.current);
    timerRef.current = setInterval(() => {
      setRestTimer(prev => {
        if (!prev) return null;
        const remaining = Math.ceil((prev.endTime - Date.now()) / 1000);
        if (remaining <= 0) {
          clearInterval(timerRef.current!);
          setTimeout(() => {
            cancelSwNotification();
            playAlarm();
            setRestDone(true);
            setTimeout(() => setRestDone(false), 2500);
          }, 0);
          return null;
        }
        return { ...prev };
      });
    }, 500);
  }

  useEffect(() => {
    if (!restTimer) return;
    startTimerInterval();

    const onVisibility = () => {
      if (document.visibilityState === "visible" && restTimer) {
        startTimerInterval();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      if (timerRef.current) clearInterval(timerRef.current);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [restTimer?.key]);

  const startWorkout = useCallback(async () => {
    unlockAudio();
    if (!userId) return;
    // Deliberately no row yet. Creating one on Start left an empty log behind
    // every time someone opened a workout and backed out — the first logged set
    // creates it instead (see ensureLog in handleLogSet).
    setMode("session");
  }, [workoutId, workoutLogId, userId]);

  const handleLogSet = useCallback(async (exerciseId: string, setNum: number, side: Side = "both") => {
    unlockAudio();
    const key: SetKey = buildSetKey(exerciseId, setNum, side);
    const inp = inputs[key] ?? { reps: "", weight: "" };
    if (!userId) return;

    const ex = exercises.find(e => e.id === exerciseId);
    // A counted prescription needs a real number typed in. One described
    // instead ("60 sec", "Down and back") has nothing to tally, so ticking it
    // records the prescription itself.
    const describedReps = ex && !isCountedReps(ex.reps) ? ex.reps : "";
    if (!inp.reps.trim() && !describedReps) return;

    const reps = repsToText(inp.reps || describedReps);
    const weight = weightToNumber(inp.weight);

    setLogged(prev => ({ ...prev, [key]: { reps, weight } }));

    const supabase = createClient();

    // The log row is created by the first set, not by tapping Start, so a
    // workout someone opens and abandons leaves nothing behind.
    let logId = workoutLogId;
    if (!logId) {
      const { data, error } = await supabase
        .from("workout_logs").insert({ client_id: userId, workout_id: workoutId }).select("id").single();
      if (error || !data?.id) {
        setLogged(prev => { const n = { ...prev }; delete n[key]; return n; });
        alert("Couldn't save that set. Check your connection and try again.");
        return;
      }
      logId = data.id;
      setWorkoutLogId(logId);
    }

    await supabase.from("set_logs").upsert({
      client_id: userId,
      workout_log_id: logId,
      exercise_id: exerciseId,
      set_number: setNum,
      reps_completed: reps,
      weight_lbs: weight,
      side,
    }, { onConflict: "workout_log_id,exercise_id,set_number,side" });

    // Auto-start rest timer immediately
    if (timerRef.current) clearInterval(timerRef.current);
    const startTimer = (secs: number, kind: "exercise" | "round") => {
      const endTime = Date.now() + secs * 1000;
      setRestTimer({ key, endTime, total: secs, kind });
      scheduleSwNotification(secs * 1000, kind);
    };
    if (ex?.group_id != null) {
      const groupExs = exercises.filter(e => e.group_id === ex.group_id);
      const isLastInGroup = groupExs.findIndex(e => e.id === exerciseId) === groupExs.length - 1;
      if (isLastInGroup) {
        const secs = ex.group_round_rest_seconds ?? 90;
        if (secs > 0) startTimer(secs, "round");
      } else {
        if (ex.rest_seconds > 0) startTimer(ex.rest_seconds, "exercise");
      }
    } else {
      if (ex && ex.rest_seconds > 0) startTimer(ex.rest_seconds, "exercise");
    }
  }, [inputs, workoutLogId, userId, exercises, prevLogged]);

  // Keep the typed-but-unlogged boxes on the phone. Debounced so typing a weight
  // doesn't write on every keystroke, and flushed on the way out — backgrounding
  // the app is the moment before it gets force-quit or killed for memory.
  useEffect(() => {
    if (!userId || mode !== "session") return;
    const t = setTimeout(() => saveDraft(userId, workoutId, inputs), 600);
    return () => clearTimeout(t);
  }, [inputs, userId, workoutId, mode]);

  useEffect(() => {
    if (!userId) return;
    // pagehide can fire while the page still reads as visible, so it saves
    // unconditionally; the write is cheap and overwriting with the same values
    // is harmless.
    const onHide = () => { if (document.visibilityState === "hidden") saveDraft(userId, workoutId, inputs); };
    const onPageHide = () => saveDraft(userId, workoutId, inputs);
    document.addEventListener("visibilitychange", onHide);
    window.addEventListener("pagehide", onPageHide);
    return () => {
      document.removeEventListener("visibilitychange", onHide);
      window.removeEventListener("pagehide", onPageHide);
    };
  }, [inputs, userId, workoutId]);

  function toggleAutoFill() {
    const next = !autoFill;
    setAutoFill(next);
    setInputs(prev => {
      const merged = { ...prev };
      Object.entries(prevLogged).forEach(([key, v]) => {
        const cur = merged[key] ?? { reps: "", weight: "" };
        const lastReps = v.reps ?? "";
        const lastWeight = v.weight != null ? String(v.weight) : "";
        // Turning on fills only blanks, so anything already typed is never overwritten.
        // Turning off clears only the values that came from last time.
        const updated = next
          ? {
              reps: !cur.reps && lastReps ? lastReps : cur.reps,
              weight: !cur.weight && lastWeight ? lastWeight : cur.weight,
            }
          : {
              reps: lastReps && cur.reps === lastReps ? "" : cur.reps,
              weight: lastWeight && cur.weight === lastWeight ? "" : cur.weight,
            };
        if (updated.reps !== cur.reps || updated.weight !== cur.weight) merged[key] = updated;
      });
      return merged;
    });
  }

  const handleComplete = useCallback(async () => {
    setConfirmFinish(false);
    setCompleting(true);
    const supabase = createClient();
    // A session resumed from an earlier day belongs on that day, not today
    const completedAt = resumedStartedAt ?? new Date().toISOString();
    if (workoutLogId) await supabase.from("workout_logs").update({ completed_at: completedAt }).eq("id", workoutLogId);

    // Compare this session against everything they've lifted before
    if (userId) {
      const exerciseIds = exercises.map(e => e.id);
      const { data: past } = await supabase
        .from("set_logs")
        .select("exercise_id, reps_completed, weight_lbs")
        .eq("client_id", userId)
        .in("exercise_id", exerciseIds)
        .not("weight_lbs", "is", null)
        .neq("workout_log_id", workoutLogId ?? "00000000-0000-0000-0000-000000000000");

      const nameById = new Map(exercises.map(e => [e.id, e.name]));
      const done = Object.entries(logged).map(([key, v]) => {
        const parts = key.split("-");
        const exerciseId = parts.slice(0, parts.length - 2).join("-");
        return { exerciseId, exerciseName: nameById.get(exerciseId) ?? "Exercise", reps: v.reps, weight: v.weight };
      });
      setRecords(findPersonalRecords(done, past ?? []));
    }
    fetch("/api/push/workout-complete", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ workoutId }) }).catch(() => {});
    // The session is done, so the saved draft must not come back next time.
    clearDraft(userId, workoutId);
    setMode("share");
    setCompleting(false);
  }, [workoutLogId, workoutId, userId, exercises, logged, resumedStartedAt]);

  const doneSetCount = Object.keys(logged).length;
  const totalSets = calcTotalSets(exercises);
  // Sets never logged, plus sets checked off with no reps or weight entered
  const missingSetCount = (totalSets - doneSetCount)
    + Object.values(logged).filter(v => v.reps == null && v.weight == null).length;

  function requestComplete() {
    if (missingSetCount > 0) setConfirmFinish(true);
    else handleComplete();
  }

  // Group exercises for rendering
  const renderItems = useMemo(() => {
    type Item =
      | { kind: "standalone"; ex: ExerciseRow }
      | { kind: "group"; gid: number; items: ExerciseRow[] };
    const out: Item[] = [];
    const seen = new Set<number>();
    exercises.forEach(ex => {
      if (ex.group_id == null) {
        out.push({ kind: "standalone", ex });
      } else if (!seen.has(ex.group_id)) {
        seen.add(ex.group_id);
        out.push({ kind: "group", gid: ex.group_id, items: exercises.filter(e => e.group_id === ex.group_id) });
      }
    });
    return out;
  }, [exercises]);

  if (loading) return (
    <div style={{ minHeight: "100dvh", background: "#F4F7FA", display: "flex", alignItems: "center", justifyContent: "center" }}>
      <div style={{ fontSize: 14, color: "#6B7A8D" }}>Loading…</div>
    </div>
  );

  if (mode === "share" || mode === "done") {
    return (
      <WorkoutDoneScreen
        workoutName={workout?.name ?? "Workout"}
        setsLogged={doneSetCount}
        workoutLogId={workoutLogId}
        volumeLbs={totalVolumeLbs(Object.values(logged))}
        records={records}
      />
    );
  }

  function renderExCard(ex: ExerciseRow, inGroup?: boolean, groupExs?: ExerciseRow[]) {
    const allSetsLogged = isExerciseDone(logged, ex.id, ex.sets, ex.is_unilateral);
    const videoUrl = ex.exercise_library?.video_url ?? null;
    const ytId = !videoUrl && ex.exercise_library?.youtube_url ? getYouTubeId(ex.exercise_library.youtube_url) : null;
    const exInfo = [ex.exercise_library?.instructions, ex.notes].filter(Boolean).join("\n\n") || null;
    const color = ex.group_id != null ? groupColor(ex.group_id) : "#2DC4B8";

    const roundDots = inGroup && ex.group_id != null
      ? Array.from({ length: ex.sets }, (_, i) => {
          const setNum = i + 1;
          return groupExs?.every(ge => isSetDone(logged, ge.id, setNum, ge.is_unilateral)) ?? false;
        })
      : null;

    return (
      <div style={{ background: "#fff", border: inGroup ? "none" : `1.5px solid ${allSetsLogged ? "#A7F3D0" : "#E2EAF0"}`, borderRadius: inGroup ? 0 : 14, marginBottom: inGroup ? 0 : 12, overflow: "hidden" }}>
        {/* Header */}
        <div style={{ padding: "12px 16px", display: "flex", gap: 12, alignItems: "center", borderBottom: mode === "session" ? `1px solid #F4F7FA` : "none" }}>
          {videoUrl || ytId ? (
            <div onClick={() => setVideoModal({ url: videoUrl, ytId, name: ex.name, notes: exInfo })} style={{ width: 56, height: 56, borderRadius: 10, overflow: "hidden", flexShrink: 0, background: "#000", cursor: "pointer", position: "relative" }}>
              {videoUrl
                ? <video src={videoUrl} style={{ width: "100%", height: "100%", objectFit: "cover" }} muted playsInline preload="metadata" />
                : <img src={`https://img.youtube.com/vi/${ytId}/mqdefault.jpg`} alt={ex.name} style={{ width: "100%", height: "100%", objectFit: "cover" }} />}
              <div style={{ position: "absolute", inset: 0, display: "flex", alignItems: "center", justifyContent: "center", background: "rgba(0,0,0,0.3)" }}>
                <div style={{ width: 20, height: 20, borderRadius: "50%", background: "rgba(255,255,255,0.9)", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 8, paddingLeft: 2 }}>▶</div>
              </div>
            </div>
          ) : (
            <div style={{ width: 56, height: 56, borderRadius: 10, background: "#F4F7FA", border: "1px solid #E2EAF0", display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0, fontSize: 22 }}>💪</div>
          )}
          <div style={{ flex: 1 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 2, flexWrap: "wrap" }}>
              <div
                onClick={() => { if (videoUrl || ytId || exInfo) setVideoModal({ url: videoUrl, ytId, name: ex.name, notes: exInfo }); }}
                style={{ fontWeight: 800, fontSize: 15, color: "#0D1827", cursor: videoUrl || ytId || exInfo ? "pointer" : "default", textDecoration: videoUrl || ytId || exInfo ? "underline" : "none", textDecorationStyle: "dotted", textUnderlineOffset: 3 }}
              >{ex.name}</div>
              {ex.is_unilateral && <span style={{ fontSize: 10, fontWeight: 700, color: "#2DC4B8", background: "#F0FDFC", border: "1px solid #A7F3D0", borderRadius: 4, padding: "1px 5px" }}>L/R</span>}
              {allSetsLogged && <span style={{ fontSize: 12, color: "#059669", fontWeight: 700 }}>✓</span>}
            </div>
            <div style={{ fontSize: 12, color: "#6B7A8D" }}>
              Target: {ex.sets} sets × {ex.reps}
              {ex.suggested_weight && (
                <span> · {ex.weight_type === "dumbbell" ? "1 DB " : ex.weight_type === "dumbbells" ? "2 DB " : ex.weight_type === "barbell" ? "Barbell " : ex.weight_type === "kettlebell" ? "Kettlebell " : ex.weight_type === "plate" ? "Plate " : ""}{ex.suggested_weight}</span>
              )}
            </div>
            {roundDots && (
              <div style={{ display: "flex", gap: 4, marginTop: 4 }}>
                {roundDots.map((done, i) => (
                  <div key={i} style={{ width: 8, height: 8, borderRadius: "50%", background: done ? color : "#E2EAF0", border: `1.5px solid ${done ? color : "#D1D5DB"}` }} />
                ))}
                <span style={{ fontSize: 10, color: "#9CA3AF", marginLeft: 2 }}>rounds</span>
              </div>
            )}
            {ex.notes && <div style={{ fontSize: 11, color: "#9CA3AF", marginTop: 2, fontStyle: "italic" }}>{ex.notes}</div>}
          </div>
        </div>

        {/* Set rows */}
        {mode === "session" && (
          <div style={{ padding: "0 16px 12px" }}>
            {ex.is_unilateral ? (
              <>
                <div style={{ display: "grid", gridTemplateColumns: "44px 36px 1fr 1fr 64px", gap: 6, padding: "8px 0 6px", borderBottom: "1px solid #F4F7FA", marginBottom: 4 }}>
                  <div style={colHdr}>Set</div>
                  <div style={colHdr}>Side</div>
                  <div style={colHdr}>{repsColumnLabel(ex.reps)}</div>
                  <div style={colHdr}>Weight</div>
                  <div />
                </div>
                {Array.from({ length: ex.sets }, (_, i) => i + 1).map(setNum => {
                  const bothDone = !!logged[`${ex.id}-${setNum}-left`] && !!logged[`${ex.id}-${setNum}-right`];
                  return (
                    <div key={setNum} style={{ marginBottom: 10 }}>
                      {(["left", "right"] as const).map((side, sideIdx) => {
                        const key: SetKey = `${ex.id}-${setNum}-${side}`;
                        const isDone = !!logged[key];
                        const prev = prevLogged[key];
                        const inp = inputs[key] ?? { reps: "", weight: "" };
                        const sideLabel = side === "left" ? "L" : "R";
                        const sideColor = side === "left" ? "#1B68B4" : "#8B5CF6";
                        return (
                          <div key={side}>
                            {sideIdx === 0 && setNum === 1 && prev && (
                              <div style={{ fontSize: 11, color: "#9CA3AF", marginBottom: 4 }}>
                                Prev L: {prev.reps != null ? `${prev.reps} reps` : "—"}
                                {prevLogged[`${ex.id}-${setNum}-right`] ? ` · R: ${prevLogged[`${ex.id}-${setNum}-right`]?.reps ?? "—"} reps` : ""}
                              </div>
                            )}
                            <div style={{ display: "grid", gridTemplateColumns: "44px 36px 1fr 1fr 64px", gap: 6, alignItems: "center", marginBottom: 4 }}>
                              {sideIdx === 0 ? (
                                <div style={{ width: 30, height: 30, borderRadius: "50%", background: bothDone ? color : "#F4F7FA", border: `2px solid ${bothDone ? color : "#E2EAF0"}`, display: "flex", alignItems: "center", justifyContent: "center", margin: "0 auto" }}>
                                  {bothDone
                                    ? <span style={{ color: "#fff", fontSize: 13, fontWeight: 700 }}>✓</span>
                                    : <span style={{ color: "#6B7A8D", fontSize: 12, fontWeight: 700 }}>{setNum}</span>}
                                </div>
                              ) : <div />}
                              <div style={{ width: 28, height: 28, borderRadius: 6, background: isDone ? sideColor + "22" : "#F4F7FA", border: `1.5px solid ${isDone ? sideColor : "#E2EAF0"}`, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 11, fontWeight: 800, color: isDone ? sideColor : "#9CA3AF" }}>
                                {sideLabel}
                              </div>
                              <input
                                type="text" inputMode={repsInputMode(ex.reps)} pattern={repsInputMode(ex.reps) === "numeric" ? "[0-9]*" : undefined}
                                placeholder="—"
                                value={inp.reps}
                                className="log-input"
                                onChange={e => { const v = parseRepsInput(e.target.value, ex.reps); setInputs(p => ({ ...p, [key]: { ...p[key] ?? { reps: "", weight: "" }, reps: v } })); }}
                                style={inputStyle(isDone, !!inp.reps)} />
                              <input
                                type="text" inputMode="decimal"
                                placeholder="—"
                                value={inp.weight}
                                className="log-input"
                                onChange={e => { const v = parseWeightInput(e.target.value); setInputs(p => ({ ...p, [key]: { ...p[key] ?? { reps: "", weight: "" }, weight: v } })); }}
                                style={inputStyle(isDone, !!inp.weight)} />
                              <button onClick={() => handleLogSet(ex.id, setNum, side)}
                              disabled={!inp.reps.trim() && !isDone && isCountedReps(ex.reps)}
                                style={{ padding: "8px 0", borderRadius: 8, background: isDone ? "#ECFDF5" : (!inp.reps.trim() && isCountedReps(ex.reps)) ? "#EEF2F6" : sideColor, color: isDone ? "#059669" : (!inp.reps.trim() && isCountedReps(ex.reps)) ? "#C7CFD9" : "#fff", fontWeight: 700, fontSize: 16, border: `1.5px solid ${isDone ? "#6EE7B7" : (!inp.reps.trim() && isCountedReps(ex.reps)) ? "#E2EAF0" : sideColor}`, cursor: !inp.reps.trim() && !isDone && isCountedReps(ex.reps) ? "not-allowed" : "pointer", display: "flex", alignItems: "center", justifyContent: "center" }}>
                                {isDone ? "✓" : "⏱"}
                              </button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  );
                })}
              </>
            ) : (
              <>
                <div style={{ display: "grid", gridTemplateColumns: "44px 1fr 1fr 72px", gap: 8, padding: "8px 0 6px", borderBottom: "1px solid #F4F7FA", marginBottom: 4 }}>
                  <div style={colHdr}>Set</div>
                  <div style={colHdr}>{repsColumnLabel(ex.reps)}</div>
                  <div style={colHdr}>Weight</div>
                  <div />
                </div>
                {Array.from({ length: ex.sets }, (_, i) => i + 1).map(setNum => {
                  const key: SetKey = `${ex.id}-${setNum}-both`;
                  const isDone = !!logged[key];
                  const prev = prevLogged[key];
                  const inp = inputs[key] ?? { reps: "", weight: "" };
                  return (
                    <div key={setNum}>
                      {setNum === 1 && prev && (
                        <div style={{ fontSize: 11, color: "#9CA3AF", marginBottom: 5, marginTop: 2 }}>
                          Prev: {prev.reps != null ? `${prev.reps} reps` : ""}{prev.reps != null && prev.weight != null ? " × " : ""}{prev.weight != null && prev.weight > 0 ? `${prev.weight} lbs` : ""}
                        </div>
                      )}
                      <div style={{ display: "grid", gridTemplateColumns: "44px 1fr 1fr 72px", gap: 8, alignItems: "center", marginBottom: 6 }}>
                        <div style={{ width: 30, height: 30, borderRadius: "50%", background: isDone ? color : "#F4F7FA", border: `2px solid ${isDone ? color : "#E2EAF0"}`, display: "flex", alignItems: "center", justifyContent: "center", margin: "0 auto" }}>
                          {isDone
                            ? <span style={{ color: "#fff", fontSize: 13, fontWeight: 700 }}>✓</span>
                            : <span style={{ color: "#6B7A8D", fontSize: 12, fontWeight: 700 }}>{setNum}</span>}
                        </div>
                        <input
                          type="text" inputMode={repsInputMode(ex.reps)} pattern={repsInputMode(ex.reps) === "numeric" ? "[0-9]*" : undefined}
                          placeholder="—"
                          value={inp.reps}
                          className="log-input"
                          onChange={e => { const v = parseRepsInput(e.target.value, ex.reps); setInputs(p => ({ ...p, [key]: { ...p[key] ?? { reps: "", weight: "" }, reps: v } })); }}
                          style={inputStyle(isDone, !!inp.reps)} />
                        <input
                          type="text" inputMode="decimal"
                          placeholder="—"
                          value={inp.weight}
                          className="log-input"
                          onChange={e => { const v = parseWeightInput(e.target.value); setInputs(p => ({ ...p, [key]: { ...p[key] ?? { reps: "", weight: "" }, weight: v } })); }}
                          style={inputStyle(isDone, !!inp.weight)} />
                        <button onClick={() => handleLogSet(ex.id, setNum, "both")}
                          disabled={!inp.reps.trim() && !isDone && isCountedReps(ex.reps)}
                          style={{ padding: "8px 0", borderRadius: 8, background: isDone ? "#ECFDF5" : (!inp.reps.trim() && isCountedReps(ex.reps)) ? "#EEF2F6" : color, color: isDone ? "#059669" : (!inp.reps.trim() && isCountedReps(ex.reps)) ? "#C7CFD9" : "#fff", fontWeight: 700, fontSize: 20, border: `1.5px solid ${isDone ? "#6EE7B7" : (!inp.reps.trim() && isCountedReps(ex.reps)) ? "#E2EAF0" : color}`, cursor: !inp.reps.trim() && !isDone && isCountedReps(ex.reps) ? "not-allowed" : "pointer", display: "flex", alignItems: "center", justifyContent: "center" }}>
                          {isDone ? "✓" : "⏱"}
                        </button>
                      </div>
                    </div>
                  );
                })}
              </>
            )}
          </div>
        )}
      </div>
    );
  }

  return (
    <div style={{ minHeight: "100dvh", background: "#F4F7FA", paddingBottom: 160 }}>
      {/* Header */}
      <div style={{ background: "#fff", borderBottom: "1px solid #E2EAF0", padding: "16px 20px", position: "sticky", top: 0, zIndex: 10 }}>
        <div style={{ maxWidth: 640, margin: "0 auto", display: "flex", alignItems: "center", justifyContent: "space-between" }}>
          <Link href="/client/workouts" style={{ fontSize: 13, color: "#6B7A8D", textDecoration: "none" }}>← Back</Link>
          <div style={{ textAlign: "center" }}>
            <div style={{ fontSize: 16, fontWeight: 800, color: "#0D1827" }}>{workout?.name}</div>
            {mode === "session" && <div style={{ fontSize: 12, color: "#2DC4B8", fontWeight: 600 }}>{doneSetCount} / {totalSets} sets done</div>}
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <HomeLink role="client" />
            {mode === "session" && (
              <button onClick={requestComplete} disabled={completing} style={{ fontSize: 13, fontWeight: 700, color: "#1B68B4", background: "none", border: "none", cursor: "pointer", padding: "4px 8px" }}>Finish</button>
            )}
          </div>
        </div>
      </div>

      <div style={{ maxWidth: 640, margin: "0 auto", padding: "16px 16px 0" }}>
        {pendingResume && mode === "preview" && (
          <div style={{ marginBottom: 14, background: "#FFFBEB", border: "1.5px solid #FCD34D", borderRadius: 14, padding: "16px 18px" }}>
            <div style={{ fontSize: 15, fontWeight: 800, color: "#92400E", marginBottom: 4 }}>⏳ You have an unfinished session</div>
            <div style={{ fontSize: 13, color: "#B45309", lineHeight: 1.5, marginBottom: 14 }}>
              Started {new Date(pendingResume.startedAt).toLocaleDateString("en-US", { timeZone: GYM_TZ, weekday: "long", month: "short", day: "numeric" })} with{" "}
              {pendingResume.sets} set{pendingResume.sets === 1 ? "" : "s"} already saved. Finish it and it&apos;ll count for that day.
            </div>
            <div style={{ display: "flex", gap: 8 }}>
              <button
                onClick={() => { window.location.href = `/client/workouts/${workoutId}?resume=${pendingResume.id}`; }}
                style={{ flex: 1, padding: "12px", borderRadius: 10, background: "#F59E0B", color: "#fff", border: "none", fontWeight: 800, fontSize: 14, cursor: "pointer" }}
              >
                Pick it back up
              </button>
              <button
                onClick={() => setPendingResume(null)}
                style={{ flex: 1, padding: "12px", borderRadius: 10, background: "#fff", border: "1.5px solid #FCD34D", color: "#92400E", fontWeight: 700, fontSize: 14, cursor: "pointer" }}
              >
                Start fresh
              </button>
            </div>
          </div>
        )}

        {mode === "preview" && workout?.description && (
          <div style={{ marginBottom: 12, background: "#FFFBEB", border: "1.5px solid #FCD34D", borderRadius: 14, padding: "14px 16px" }}>
            <div style={{ fontSize: 11, fontWeight: 800, color: "#92400E", textTransform: "uppercase", letterSpacing: 0.5, marginBottom: 4 }}>📋 Instructions</div>
            <div style={{ fontSize: 14, color: "#92400E", lineHeight: 1.5, whiteSpace: "pre-wrap" }}>{workout.description}</div>
          </div>
        )}

        {mode === "preview" && (
          <div style={{ marginBottom: 16, background: "#1B68B4", borderRadius: 14, padding: "16px 20px", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <div>
              <div style={{ color: "rgba(255,255,255,0.75)", fontSize: 12, fontWeight: 600 }}>TODAY&apos;S WORKOUT</div>
              <div style={{ color: "#fff", fontWeight: 700, fontSize: 16, marginTop: 2 }}>{exercises.length} exercises</div>
            </div>
            <div style={{ color: "rgba(255,255,255,0.75)", fontSize: 14 }}>~{estMinutes(exercises)} min</div>
          </div>
        )}

        {exercises.length === 0 && workout && userId && workout.created_by === userId && (
          <div style={{ background: "#fff", borderRadius: 14, border: "1px solid #E2EAF0", padding: 24, textAlign: "center", marginBottom: 16 }}>
            <div style={{ fontSize: 34, marginBottom: 10 }}>🏗️</div>
            <div style={{ fontWeight: 700, color: "#0D1827", marginBottom: 4 }}>This workout is empty</div>
            <div style={{ fontSize: 14, color: "#6B7A8D", marginBottom: 18 }}>Add some exercises and it&apos;s ready to go.</div>
            <Link
              href={`/client/workouts/${workoutId}/build`}
              style={{ display: "inline-block", background: "#1B68B4", color: "#fff", borderRadius: 12, padding: "13px 22px", fontWeight: 700, fontSize: 15, textDecoration: "none" }}
            >
              + Add exercises
            </Link>
          </div>
        )}

        {mode === "session" && resumedStartedAt && (
          <div style={{ marginBottom: 12, background: "#FFFBEB", border: "1px solid #FCD34D", borderRadius: 10, padding: "10px 14px", fontSize: 13, color: "#92400E", fontWeight: 600 }}>
            ⏳ Finishing your session from {new Date(resumedStartedAt).toLocaleDateString("en-US", { timeZone: GYM_TZ, weekday: "long", month: "short", day: "numeric" })}
          </div>
        )}

        {mode === "session" && Object.values(prevLogged).some(v => v.weight != null || v.reps) && (
          <div style={{ marginBottom: 14, background: "#fff", borderRadius: 12, border: "1px solid #E2EAF0", padding: "12px 16px", display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
            <div>
              <div style={{ fontSize: 14, fontWeight: 700, color: "#0D1827" }}>Auto-fill last session</div>
              <div style={{ fontSize: 12, color: "#6B7A8D" }}>Pre-enter last time&apos;s reps and weights</div>
            </div>
            <button onClick={toggleAutoFill} aria-pressed={autoFill}
              style={{ width: 50, height: 30, borderRadius: 15, border: "none", cursor: "pointer", flexShrink: 0, background: autoFill ? "#2DC4B8" : "#E2EAF0", position: "relative", transition: "background 0.15s" }}>
              <span style={{ position: "absolute", top: 3, left: autoFill ? 23 : 3, width: 24, height: 24, borderRadius: "50%", background: "#fff", boxShadow: "0 1px 3px rgba(0,0,0,0.2)", transition: "left 0.15s" }} />
            </button>
          </div>
        )}

        {renderItems.map((item, itemIdx) => {
          if (item.kind === "standalone") {
            return <div key={item.ex.id}>{renderExCard(item.ex)}</div>;
          }

          const color = groupColor(item.gid);
          const letter = groupLetter(item.gid);
          const roundRest = item.items[0]?.group_round_rest_seconds ?? 90;
          const rounds = item.items[0]?.sets ?? 3;

          // Count completed rounds
          const completedRounds = Array.from({ length: rounds }, (_, i) => i + 1)
            .filter(r => item.items.every(ex => isSetDone(logged, ex.id, r, ex.is_unilateral))).length;

          return (
            <div key={`group-${item.gid}-${itemIdx}`} style={{ marginBottom: 16 }}>
              {/* Superset header — solid colored banner */}
              <div style={{ background: color, borderRadius: "14px 14px 0 0", padding: "10px 16px", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                  <div style={{ background: "rgba(255,255,255,0.25)", borderRadius: 8, padding: "3px 10px" }}>
                    <span style={{ fontSize: 13, fontWeight: 900, color: "#fff", letterSpacing: 1 }}>SUPERSET {letter}</span>
                  </div>
                  <span style={{ fontSize: 12, color: "rgba(255,255,255,0.85)", fontWeight: 600 }}>{item.items.length} exercises · {rounds} rounds</span>
                </div>
                <div style={{ display: "flex", gap: 5, alignItems: "center" }}>
                  {Array.from({ length: rounds }, (_, i) => (
                    <div key={i} style={{ width: 10, height: 10, borderRadius: "50%", background: i < completedRounds ? "#fff" : "rgba(255,255,255,0.3)", border: "1.5px solid rgba(255,255,255,0.6)", transition: "background 0.2s" }} />
                  ))}
                  <span style={{ fontSize: 11, color: "rgba(255,255,255,0.8)", marginLeft: 2 }}>{completedRounds}/{rounds}</span>
                </div>
              </div>

              {/* Exercises — left stripe + shared border */}
              <div style={{ border: `2px solid ${color}`, borderTop: "none", borderRadius: "0 0 14px 14px", overflow: "hidden" }}>
                {item.items.map((ex, i) => (
                  <div key={ex.id}>
                    <div style={{ display: "flex" }}>
                      <div style={{ width: 5, background: color, flexShrink: 0 }} />
                      <div style={{ flex: 1 }}>{renderExCard(ex, true, item.items)}</div>
                    </div>
                    {i < item.items.length - 1 && (
                      <div style={{ background: color + "12", padding: "7px 16px 7px 21px", borderTop: `1px solid ${color}33`, borderBottom: `1px solid ${color}33`, display: "flex", alignItems: "center", gap: 8 }}>
                        <span style={{ fontSize: 14, color }}>↓</span>
                        <span style={{ fontSize: 12, fontWeight: 700, color }}>No rest — go straight to next</span>
                        {ex.rest_seconds > 0 && <span style={{ fontSize: 11, color: "#9CA3AF" }}>({ex.rest_seconds}s if needed)</span>}
                      </div>
                    )}
                  </div>
                ))}
                <div style={{ background: color + "10", padding: "10px 16px", borderTop: `1px solid ${color}33`, display: "flex", alignItems: "center", gap: 8 }}>
                  <span style={{ fontSize: 13, fontWeight: 700, color, background: color + "20", borderRadius: 20, padding: "5px 14px" }}>
                    🔄 {roundRest}s rest between rounds
                  </span>
                  {completedRounds > 0 && completedRounds < rounds && (
                    <span style={{ fontSize: 11, color: "#6B7A8D" }}>→ round {completedRounds + 1} next</span>
                  )}
                  {completedRounds === rounds && rounds > 0 && (
                    <span style={{ fontSize: 11, color: "#059669", fontWeight: 700 }}>✓ All rounds done!</span>
                  )}
                </div>
              </div>
            </div>
          );
        })}
      </div>

      {/* Floating rest timer */}
      {restTimer && (
        <div style={{ position: "fixed", bottom: 100, left: 0, right: 0, zIndex: 50, display: "flex", justifyContent: "center", padding: "0 16px", pointerEvents: "none" }}>
          <div style={{
            background: restTimer.kind === "round" ? "#1B68B4" : "#0D9488",
            borderRadius: 20, padding: "16px 22px", display: "flex", alignItems: "center", gap: 16,
            boxShadow: "0 8px 32px rgba(0,0,0,0.25)", pointerEvents: "all", minWidth: 280, maxWidth: 400, width: "100%",
          }}>
            <span style={{ fontSize: 28 }}>{restTimer.kind === "round" ? "🔄" : "⏱"}</span>
            <div style={{ flex: 1 }}>
              <div style={{ fontSize: 10, fontWeight: 700, letterSpacing: 1, color: "rgba(255,255,255,0.7)", textTransform: "uppercase" }}>
                {restTimer.kind === "round" ? "Round Rest" : "Rest"}
              </div>
              <div style={{ fontSize: 36, fontWeight: 900, color: "#fff", lineHeight: 1, fontVariantNumeric: "tabular-nums" }}>
                {(() => { const r = Math.max(0, Math.ceil((restTimer.endTime - Date.now()) / 1000)); return `${Math.floor(r / 60)}:${String(r % 60).padStart(2, "0")}`; })()}
              </div>
              <div style={{ height: 4, background: "rgba(255,255,255,0.25)", borderRadius: 2, marginTop: 6, overflow: "hidden" }}>
                <div style={{ height: "100%", background: "#fff", borderRadius: 2, width: `${(Math.max(0, restTimer.endTime - Date.now()) / (restTimer.total * 1000)) * 100}%`, transition: "width 0.5s linear" }} />
              </div>
            </div>
            <button onClick={() => { if (timerRef.current) clearInterval(timerRef.current); cancelSwNotification(); setRestTimer(null); }}
              style={{ background: "rgba(255,255,255,0.2)", border: "none", borderRadius: 10, padding: "8px 14px", color: "#fff", fontWeight: 700, fontSize: 13, cursor: "pointer" }}>
              Skip
            </button>
          </div>
        </div>
      )}

      {/* GO! flash when timer ends */}
      {restDone && (
        <div style={{ position: "fixed", inset: 0, zIndex: 60, display: "flex", alignItems: "center", justifyContent: "center", pointerEvents: "none" }}>
          <div style={{ background: "#1B68B4", borderRadius: 24, padding: "32px 48px", textAlign: "center", boxShadow: "0 12px 48px rgba(27,104,180,0.5)", animation: "fadeInOut 2.5s ease" }}>
            <div style={{ fontSize: 52 }}>🚀</div>
            <div style={{ fontSize: 32, fontWeight: 900, color: "#fff", marginTop: 8 }}>Go!</div>
            <div style={{ fontSize: 14, color: "rgba(255,255,255,0.8)", marginTop: 4 }}>Next set, let&apos;s get it</div>
          </div>
        </div>
      )}

      {/* Missing-numbers confirm */}
      {confirmFinish && (
        <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.5)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 60, padding: 20 }}>
          <div style={{ background: "#fff", borderRadius: 16, padding: 24, maxWidth: 340, width: "100%" }}>
            <div style={{ fontSize: 17, fontWeight: 800, color: "#0D1827", marginBottom: 8 }}>Missing numbers</div>
            <div style={{ fontSize: 14, color: "#6B7A8D", marginBottom: 20 }}>
              {missingSetCount} {missingSetCount === 1 ? "set hasn't" : "sets haven't"} been logged. Only sets you typed reps into are saved — the rest won't count towards your total.
            </div>
            <div style={{ display: "flex", gap: 10 }}>
              <button onClick={() => setConfirmFinish(false)} style={{ flex: 1, padding: "12px", borderRadius: 10, background: "#2DC4B8", border: "none", fontWeight: 700, fontSize: 14, cursor: "pointer", color: "#fff" }}>Go Back & Fill In</button>
              <button onClick={handleComplete} disabled={completing} style={{ flex: 1, padding: "12px", borderRadius: 10, background: "#F4F7FA", border: "1px solid #E2EAF0", fontWeight: 600, fontSize: 14, cursor: "pointer", color: "#6B7A8D" }}>Finish Anyway</button>
            </div>
          </div>
        </div>
      )}

      {/* Video modal */}
      {videoModal && (
        <div onClick={() => setVideoModal(null)} style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.88)", zIndex: 100, display: "flex", alignItems: "center", justifyContent: "center", padding: 20 }}>
          <div onClick={e => e.stopPropagation()} style={{ background: "#fff", borderRadius: 18, overflow: "hidden", width: "100%", maxWidth: 420 }}>
            {videoModal.url && <video src={videoModal.url} controls autoPlay playsInline style={{ width: "100%", maxHeight: 320, display: "block", background: "#000" }} />}
            {!videoModal.url && videoModal.ytId && (
              <div style={{ position: "relative", paddingTop: "56.25%", background: "#000" }}>
                <iframe
                  src={`https://www.youtube.com/embed/${videoModal.ytId}?autoplay=1&playsinline=1`}
                  allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
                  allowFullScreen
                  style={{ position: "absolute", top: 0, left: 0, width: "100%", height: "100%", border: "none" }}
                />
              </div>
            )}
            <div style={{ padding: "16px 20px 20px" }}>
              <div style={{ fontSize: 17, fontWeight: 700, color: "#0D1827", marginBottom: videoModal.notes ? 8 : 12 }}>{videoModal.name}</div>
              {videoModal.notes && <div style={{ fontSize: 14, color: "#6B7A8D", marginBottom: 14, whiteSpace: "pre-wrap" }}>{videoModal.notes}</div>}
              <button onClick={() => setVideoModal(null)} style={{ width: "100%", padding: "13px", borderRadius: 12, background: "#F4F7FA", border: "none", cursor: "pointer", fontWeight: 700, color: "#0D1827", fontSize: 15 }}>Close</button>
            </div>
          </div>
        </div>
      )}

      {/* Bottom CTA */}
      <div style={{ position: "fixed", bottom: 0, left: 0, right: 0, padding: "12px 20px 28px", background: "linear-gradient(transparent, #F4F7FA 30%)", pointerEvents: "none" }}>
        <div style={{ maxWidth: 640, margin: "0 auto", pointerEvents: "all" }}>
          {mode === "preview" ? (
            <button onClick={startWorkout} style={{ width: "100%", padding: "16px", borderRadius: 14, background: "#2DC4B8", color: "#fff", fontWeight: 800, fontSize: 18, border: "none", cursor: "pointer", boxShadow: "0 4px 20px rgba(45,196,184,0.4)" }}>
              Start Workout →
            </button>
          ) : (
            <button onClick={requestComplete} disabled={completing}
              style={{ width: "100%", padding: "16px", borderRadius: 14, background: "#1B68B4", color: "#fff", fontWeight: 800, fontSize: 17, border: "none", cursor: "pointer", boxShadow: "0 4px 20px rgba(27,104,180,0.35)" }}>
              {completing ? "Saving…" : doneSetCount > 0 ? `Complete Workout (${doneSetCount}/${totalSets} sets)` : "Complete Workout"}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

const colHdr: React.CSSProperties = { fontSize: 11, fontWeight: 700, color: "#9CA3AF", textTransform: "uppercase", letterSpacing: 0.5 };
const inputStyle = (done: boolean, filled = false): React.CSSProperties => ({
  width: "100%", padding: "10px 8px", borderRadius: 8, fontSize: 16, outline: "none",
  textAlign: "center", color: "#0D1827", fontWeight: done || filled ? 700 : 600,
  // Empty fields are dashed and pale, so a greyed placeholder never reads as a logged value
  borderWidth: 1.5,
  borderStyle: done || filled ? "solid" : "dashed",
  borderColor: done ? "#A7F3D0" : filled ? "#1B68B4" : "#CBD5E1",
  background: done ? "#F0FDF4" : filled ? "#fff" : "#FBFCFD",
});

function WorkoutDoneScreen({ workoutName, setsLogged, workoutLogId, volumeLbs, records }: { workoutName: string; setsLogged: number; workoutLogId: string | null; volumeLbs: number; records: PersonalRecord[] }) {
  // Arriving from the last logged set leaves the page scrolled down, so the
  // total lifted was landing off-screen.
  useEffect(() => { window.scrollTo(0, 0); }, []);

  const fileRef = useRef<HTMLInputElement>(null);
  const [caption, setCaption] = useState("");
  const [trainerNotes, setTrainerNotes] = useState("");
  const [mediaFile, setMediaFile] = useState<File | null>(null);
  const [mediaPreview, setMediaPreview] = useState<string | null>(null);
  const [sharing, setSharing] = useState(false);
  const [shared, setShared] = useState(false);
  const [error, setError] = useState("");
  // Sharing never set a group, so every post landed gym-wide and the feed's
  // group tabs could only ever be empty.
  const [groups, setGroups] = useState<{ id: string; name: string; emoji: string }[]>([]);
  const [shareGroupId, setShareGroupId] = useState<string | null>(null);

  useEffect(() => {
    const supabase = createClient();
    supabase.auth.getUser().then(async ({ data: { user } }) => {
      if (!user) return;
      const { data } = await supabase.from("group_members").select("groups(id, name, emoji)").eq("user_id", user.id);
      setGroups(((data ?? []).map((m: any) => m.groups).filter(Boolean)) as { id: string; name: string; emoji: string }[]);
    });
  }, []);

  async function saveTrainerNotes() {
    if (!workoutLogId || !trainerNotes.trim()) return;
    const supabase = createClient();
    await supabase.from("workout_logs").update({ notes: trainerNotes.trim() }).eq("id", workoutLogId);
  }

  function onMediaChange(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    if (file.size > 52428800) { setError("File must be under 50MB"); return; }
    setMediaFile(file);
    setMediaPreview(URL.createObjectURL(file));
  }

  async function handleShare() {
    setSharing(true); setError("");
    await saveTrainerNotes();
    try {
      const supabase = createClient();
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) return;
      let photo_url: string | null = null, video_url: string | null = null;
      if (mediaFile) {
        const isVideo = mediaFile.type.startsWith("video/");
        const ext = mediaFile.name.split(".").pop();
        const path = `${user.id}/${Date.now()}.${ext}`;
        const { error: uploadErr } = await supabase.storage.from("post-media").upload(path, mediaFile, { contentType: mediaFile.type });
        if (uploadErr) { setError("Upload failed"); setSharing(false); return; }
        const url = supabase.storage.from("post-media").getPublicUrl(path).data.publicUrl;
        if (isVideo) video_url = url; else photo_url = url;
      }
      await supabase.from("posts").insert({ author_id: user.id, content: caption.trim() || null, photo_url, video_url, post_type: "workout_complete", workout_name: workoutName, workout_log_id: workoutLogId, total_volume_lbs: volumeLbs > 0 ? volumeLbs : null, group_id: shareGroupId });
      setShared(true);
    } catch { setError("Something went wrong"); } finally { setSharing(false); }
  }

  if (shared) return (
    <div style={{ minHeight: "100dvh", background: "#F4F7FA", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", padding: 32 }}>
      <div style={{ fontSize: 64, marginBottom: 16 }}>🔥</div>
      <div style={{ fontSize: 24, fontWeight: 800, color: "#1B68B4", marginBottom: 8 }}>Posted to the Feed!</div>
      <div style={{ fontSize: 15, color: "#6B7A8D", marginBottom: 32, textAlign: "center" }}>Your crew can see it now.</div>
      <div style={{ display: "flex", flexDirection: "column", gap: 12, width: "100%", maxWidth: 300 }}>
        <a href="/client/feed" style={{ padding: "14px", borderRadius: 12, background: "#2DC4B8", color: "#fff", fontWeight: 700, fontSize: 16, textDecoration: "none", textAlign: "center" }}>See the Feed</a>
        <a href="/client/workouts" style={{ padding: "14px", borderRadius: 12, background: "#F4F7FA", border: "1px solid #E2EAF0", color: "#6B7A8D", fontWeight: 600, fontSize: 15, textDecoration: "none", textAlign: "center" }}>Back to Workouts</a>
      </div>
    </div>
  );

  return (
    <div style={{ minHeight: "100dvh", background: "#F4F7FA", display: "flex", flexDirection: "column", padding: "32px 24px", paddingBottom: 100 }}>
      <div style={{ textAlign: "center", marginBottom: 28 }}>
        <div style={{ fontSize: 64, marginBottom: 12 }}>🎉</div>
        <div style={{ fontSize: 26, fontWeight: 800, color: "#1B68B4", marginBottom: 6 }}>Workout Complete!</div>
        <div style={{ fontSize: 15, color: "#6B7A8D" }}>{workoutName} · {setsLogged} sets logged</div>

        {volumeLbs > 0 && (() => {
            const c = volumeAs(volumeLbs);
            return (
              <div style={{ marginTop: 18, background: "linear-gradient(135deg, #1B68B4 0%, #2DC4B8 100%)", borderRadius: 18, padding: "22px 24px", boxShadow: "0 4px 20px rgba(27,104,180,0.28)" }}>
                <div style={{ fontSize: 12, fontWeight: 700, color: "rgba(255,255,255,0.75)", textTransform: "uppercase", letterSpacing: 1 }}>
                  You just lifted
                </div>
                {c ? (
                  <>
                    <div style={{ fontSize: 46, marginTop: 6, lineHeight: 1 }}>{c.emoji}</div>
                    <div style={{ fontSize: 28, fontWeight: 900, color: "#fff", lineHeight: 1.2, marginTop: 6 }}>
                      {c.phrase}
                    </div>
                    <div style={{ fontSize: 15, color: "rgba(255,255,255,0.9)", marginTop: 8, fontWeight: 600 }}>
                      {volumeLbs.toLocaleString()} lbs of total weight moved 💪
                    </div>
                  </>
                ) : (
                  <div style={{ fontSize: 40, fontWeight: 900, color: "#fff", lineHeight: 1.1, marginTop: 4 }}>
                    {volumeLbs.toLocaleString()}
                    <span style={{ fontSize: 18, fontWeight: 700, marginLeft: 6 }}>lbs</span>
                  </div>
                )}
              </div>
            );
          })()}
      </div>
      <RpeScale workoutLogId={workoutLogId} />

      {records.length > 0 && (
        <div style={{ background: "#fff", borderRadius: 16, border: "1px solid #E2EAF0", overflow: "hidden", marginBottom: 16 }}>
          <div style={{ background: "linear-gradient(90deg, #FEF3C7 0%, #FFE4E6 100%)", padding: "14px 18px", display: "flex", alignItems: "center", gap: 10 }}>
            <span style={{ fontSize: 26 }}>🔥</span>
            <span style={{ fontSize: 15, fontWeight: 800, color: "#92400E" }}>
              {records.length} new personal best{records.length === 1 ? "" : "s"}
            </span>
          </div>
          <div style={{ padding: "4px 18px 14px" }}>
            {records.map((pr, i) => (
              <div key={`${pr.exerciseName}-${pr.reps}`} style={{ paddingTop: 12, marginTop: i === 0 ? 0 : 12, borderTop: i === 0 ? "none" : "1px solid #F4F7FA" }}>
                <div style={{ fontSize: 15, fontWeight: 700, color: "#0D1827" }}>{pr.exerciseName}</div>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", marginTop: 3 }}>
                  <span style={{ fontSize: 13, color: "#6B7A8D" }}>Best at {pr.reps} rep{pr.reps === 1 ? "" : "s"}</span>
                  <span style={{ fontSize: 14, fontWeight: 800, color: "#0D1827" }}>
                    {pr.weight.toLocaleString()} lb
                    <span style={{ color: "#10B981", fontWeight: 700, marginLeft: 6 }}>
                      ▲{(pr.weight - pr.previousWeight).toLocaleString()} lb
                    </span>
                  </span>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      <div style={{ background: "#fff", borderRadius: 16, padding: 18, border: "1px solid #E2EAF0", marginBottom: 16 }}>
        <div style={{ fontSize: 14, fontWeight: 700, color: "#0D1827", marginBottom: 12 }}>How do you feel? 💬</div>
        <textarea value={trainerNotes} onChange={e => setTrainerNotes(e.target.value)} onBlur={saveTrainerNotes}
          placeholder="How do you feel? Anything to add for your trainer?" rows={3}
          style={{ width: "100%", padding: "11px 12px", borderRadius: 10, border: "1px solid #E2EAF0", background: "#F4F7FA", fontSize: 14, color: "#0D1827", outline: "none", resize: "none", fontFamily: "inherit" }} />
        <div style={{ fontSize: 11, color: "#9CA3AF", marginTop: 6 }}>Only your trainer sees this.</div>
      </div>
      <div style={{ background: "#fff", borderRadius: 16, padding: 18, border: "1px solid #E2EAF0", marginBottom: 16 }}>
        <div style={{ fontSize: 14, fontWeight: 700, color: "#0D1827", marginBottom: 4 }}>Share with the community 🔥</div>
        {volumeLbs > 0 && (
          <div style={{ fontSize: 12, color: "#6B7A8D", marginBottom: 12 }}>
            Your {volumeLbs.toLocaleString()} lbs total will show on the post.
          </div>
        )}
        {groups.length > 0 && (
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: 10 }}>
            <button onClick={() => setShareGroupId(null)} style={groupChip(shareGroupId === null)}>Everyone</button>
            {groups.map(g => (
              <button key={g.id} onClick={() => setShareGroupId(g.id)} style={groupChip(shareGroupId === g.id)}>
                {g.emoji} {g.name}
              </button>
            ))}
          </div>
        )}
        <textarea value={caption} onChange={e => setCaption(e.target.value)} placeholder="How did it go? Any PRs? Hype it up..." rows={3}
          style={{ width: "100%", padding: "11px 12px", borderRadius: 10, border: "1px solid #E2EAF0", background: "#F4F7FA", fontSize: 14, color: "#0D1827", outline: "none", resize: "none", fontFamily: "inherit" }} />
        {mediaPreview && (
          <div style={{ position: "relative", marginTop: 10 }}>
            {mediaFile?.type.startsWith("video/")
              ? <video src={mediaPreview} controls style={{ width: "100%", borderRadius: 10, maxHeight: 200, background: "#000" }} />
              : <img src={mediaPreview} alt="preview" style={{ width: "100%", borderRadius: 10, maxHeight: 240, objectFit: "cover" }} />}
            <button onClick={() => { setMediaFile(null); setMediaPreview(null); }} style={{ position: "absolute", top: 8, right: 8, background: "rgba(0,0,0,0.6)", border: "none", borderRadius: "50%", width: 28, height: 28, color: "#fff", cursor: "pointer", fontSize: 14 }}>✕</button>
          </div>
        )}
        <button onClick={() => fileRef.current?.click()} style={{ marginTop: 10, width: "100%", padding: "10px", borderRadius: 10, background: "#F4F7FA", border: "1px solid #E2EAF0", cursor: "pointer", fontSize: 13, fontWeight: 600, color: "#6B7A8D" }}>📷 Add Photo / Video</button>
        <input ref={fileRef} type="file" accept="image/*,video/mp4,video/quicktime,video/webm" onChange={onMediaChange} style={{ display: "none" }} />
        {error && <div style={{ color: "#DC2626", fontSize: 13, marginTop: 8 }}>{error}</div>}
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
        <button onClick={handleShare} disabled={sharing} style={{ padding: "14px", borderRadius: 12, background: "#2DC4B8", color: "#fff", fontWeight: 700, fontSize: 16, border: "none", cursor: "pointer", opacity: sharing ? 0.6 : 1 }}>
          {sharing ? "Sharing..." : "🔥 Share to Feed"}
        </button>
        <button onClick={async () => { await saveTrainerNotes(); window.location.href = "/client/workouts"; }}
          style={{ padding: "14px", borderRadius: 12, background: "#fff", border: "2px solid #1B68B4", color: "#1B68B4", fontWeight: 700, fontSize: 16, cursor: "pointer", textAlign: "center" }}>
          ✓ Save &amp; Exit
        </button>
        <div style={{ fontSize: 12, color: "#9CA3AF", textAlign: "center", marginTop: -2 }}>
          Your workout is already saved — sharing is optional.
        </div>
      </div>
      <ClientBottomNav />
    </div>
  );
}

const groupChip = (active: boolean): React.CSSProperties => ({
  padding: "6px 12px", borderRadius: 20, fontSize: 12, fontWeight: 700, cursor: "pointer",
  background: active ? "#1B68B4" : "#F4F7FA",
  color: active ? "#fff" : "#6B7A8D",
  border: `1px solid ${active ? "#1B68B4" : "#E2EAF0"}`,
});
