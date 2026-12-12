"use client";
import { useEffect, useState, useRef, useCallback } from "react";
import { createClient } from "@/lib/supabase/client";
import { useParams } from "next/navigation";
import Link from "next/link";
import { saveWorkoutToLibrary } from "@/app/actions/clients";
import { buildSetKey, isCountedReps, parseRepsInput, parseWeightInput, repsColumnLabel, repsInputMode, repsToText, totalVolumeLbs, volumeComparison, weightToNumber, type Side } from "@/lib/workout-utils";
import { HomeLink } from "@/app/components/HomeLink";
import { gymToday } from "@/lib/time";
import { getYouTubeId } from "@/lib/youtube";
import { activeWeekFor, currentProgramWeek } from "@/lib/program-week";

type ExerciseRow = {
  id: string;
  name: string;
  sets: number;
  reps: string;
  rest_seconds: number;
  notes: string | null;
  order: number;
  is_unilateral: boolean;
  suggested_weight: string | null;
  weight_type: string | null;
  group_id: number | null;
  group_round_rest_seconds: number | null;
  exercise_library: { video_url: string | null; youtube_url: string | null; instructions: string | null } | null;
};

type SetKey = string;
type LoggedSet = { reps: string | null; weight: number | null };
type RestTimer = { key: SetKey; endTime: number; total: number };
type HistorySession = { date: string; sets: { set_number: number; reps_completed: string | null; weight_lbs: number | null; side: string | null }[] };
type Program = { id: string; name: string };
type ProgramGroup = { program: Program; workouts: Workout[]; activeWeek: number | null };
type Workout = { id: string; name: string; week_number: number; day_of_week: number };
type RenderItem = { kind: "standalone"; ex: ExerciseRow } | { kind: "group"; gid: number; items: ExerciseRow[] };

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const GROUP_COLORS = ["#1B68B4", "#2DC4B8"];
function groupColor(id: number) { return GROUP_COLORS[(id - 1) % GROUP_COLORS.length]; }

export default function TrainerLogWorkoutPage() {
  const params = useParams();
  const clientId = params.clientId as string;

  const [clientName, setClientName] = useState("");
  const [programs, setPrograms] = useState<ProgramGroup[]>([]);
  const [showAllWeeks, setShowAllWeeks] = useState(false);
  const [phase, setPhase] = useState<"pick" | "session" | "done">("pick");
  const [selectedWorkout, setSelectedWorkout] = useState<Workout | null>(null);
  const [exercises, setExercises] = useState<ExerciseRow[]>([]);
  const [loadingEx, setLoadingEx] = useState(false);

  const [logged, setLogged] = useState<Record<SetKey, LoggedSet>>({});
  const [prevLogged, setPrevLogged] = useState<Record<SetKey, LoggedSet>>({});
  const [inputs, setInputs] = useState<Record<SetKey, { reps: string; weight: string }>>({});

  const [restTimer, setRestTimer] = useState<RestTimer | null>(null);
  const [restDone, setRestDone] = useState(false);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const [tick, setTick] = useState(0);

  const [saving, setSaving] = useState(false);
  const [sessionNotes, setSessionNotes] = useState("");
  const [sessionDate, setSessionDate] = useState(gymToday());
  const [error, setError] = useState("");
  const [confirmFinish, setConfirmFinish] = useState(false);
  const [autoFill, setAutoFill] = useState(false);

  const [historyEx, setHistoryEx] = useState<ExerciseRow | null>(null);
  const [historySessions, setHistorySessions] = useState<HistorySession[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const startSessionRef = useRef<((w: Workout) => void) | null>(null);

  // Live exercise picker (build the workout as you go)
  const [showPicker, setShowPicker] = useState(false);
  const [libExercises, setLibExercises] = useState<{ id: string; name: string; muscle_group: string | null }[]>([]);
  const [libLoading, setLibLoading] = useState(false);
  const [libSearch, setLibSearch] = useState("");
  const [addingEx, setAddingEx] = useState(false);
  const [savedToLibrary, setSavedToLibrary] = useState(false);

  // Superset grouping + per-exercise config, same as the normal workout builder
  const [supersetMode, setSupersetMode] = useState(false);
  const [ssSelected, setSsSelected] = useState<Set<string>>(new Set());
  const [ssRoundRest, setSsRoundRest] = useState("90");
  const [ssSaving, setSsSaving] = useState(false);
  const [editExId, setEditExId] = useState<string | null>(null);
  const [reordering, setReordering] = useState(false);

  useEffect(() => {
    (async () => {
      const supabase = createClient();
      const [{ data: profile }, { data: assignments }, { data: assignedWorkouts }] = await Promise.all([
        supabase.from("profiles").select("full_name").eq("id", clientId).single(),
        supabase.from("client_programs").select("program_id, start_date, programs(id, name, duration_weeks)").eq("client_id", clientId).eq("is_active", true),
        supabase.from("client_workout_assignments")
          .select("workouts(id, name, week_number, day_of_week)")
          .eq("client_id", clientId)
          .order("assigned_at", { ascending: false }),
      ]);
      setClientName(profile?.full_name ?? "Client");

      const groups: ProgramGroup[] = [];

      // Individually-assigned and one-off workouts, listed first
      const individual = (assignedWorkouts ?? [])
        .map((r: any) => (Array.isArray(r.workouts) ? r.workouts[0] : r.workouts))
        .filter(Boolean) as Workout[];
      if (individual.length) {
        groups.push({ program: { id: "individual", name: "Individual Workouts" }, workouts: individual, activeWeek: null });
      }

      if (assignments?.length) {
        const programIds = assignments.map((a: any) => a.program_id);
        const { data: workouts } = await supabase
          .from("workouts")
          .select("id, name, week_number, day_of_week, program_id")
          .in("program_id", programIds)
          .order("week_number").order("day_of_week");
        for (const a of assignments as any[]) {
          const mine = (workouts ?? []).filter((w: any) => w.program_id === a.program_id) as Workout[];
          // Default to the week the client is actually in — a 12-week program
          // otherwise lists every week's workouts as if they were all due now.
          const week = currentProgramWeek(a.start_date, a.programs?.duration_weeks ?? 1);
          groups.push({
            program: a.programs as Program,
            workouts: mine,
            activeWeek: activeWeekFor([...new Set(mine.map(w => w.week_number))], week),
          });
        }
      }

      setPrograms(groups);

      // Deep link from "Start Live Workout" — jump straight into the session
      const direct = new URLSearchParams(window.location.search).get("workout");
      if (direct) {
        const { data: w } = await supabase
          .from("workouts").select("id, name, week_number, day_of_week").eq("id", direct).single();
        if (w) startSessionRef.current?.(w as Workout);
      }
    })();
  }, [clientId]);

  const startSession = useCallback(async (w: Workout) => {
    setLoadingEx(true);
    setSelectedWorkout(w);
    setLogged({});
    setInputs({});
    setPrevLogged({});
    const supabase = createClient();
    const [{ data: exs }, { data: recentLog }] = await Promise.all([
      supabase.from("exercises")
        .select("id, name, sets, reps, rest_seconds, notes, order, is_unilateral, suggested_weight, weight_type, group_id, group_round_rest_seconds, exercise_library(video_url, youtube_url, instructions)")
        .eq("workout_id", w.id).order("order"),
      supabase.from("workout_logs")
        .select("id")
        .eq("client_id", clientId)
        .eq("workout_id", w.id)
        .not("completed_at", "is", null)
        .order("completed_at", { ascending: false })
        .limit(1).single(),
    ]);
    setExercises((exs ?? []).map((e: unknown) => {
      const ex = e as ExerciseRow & { exercise_library: unknown };
      return { ...ex, exercise_library: Array.isArray(ex.exercise_library) ? (ex.exercise_library[0] ?? null) : ex.exercise_library };
    }) as ExerciseRow[]);

    if (recentLog) {
      const { data: sl } = await supabase
        .from("set_logs")
        .select("exercise_id, set_number, reps_completed, weight_lbs, side")
        .eq("workout_log_id", recentLog.id);
      const map: Record<SetKey, LoggedSet> = {};
      sl?.forEach(s => { map[`${s.exercise_id}-${s.set_number}-${s.side ?? "both"}`] = { reps: s.reps_completed, weight: s.weight_lbs }; });
      setPrevLogged(map);
    }
    setLoadingEx(false);
    setPhase("session");
  }, [clientId]);

  useEffect(() => { startSessionRef.current = startSession; }, [startSession]);

  async function openPicker() {
    setShowPicker(true);
    if (libExercises.length) return;
    setLibLoading(true);
    const supabase = createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) { setLibLoading(false); return; }
    const { data } = await supabase
      .from("exercise_library")
      .select("id, name, muscle_group")
      .order("name");
    setLibExercises(data ?? []);
    setLibLoading(false);
  }

  // Append an exercise to the workout mid-session so it's immediately loggable
  async function addExerciseLive(lib: { id: string; name: string }) {
    if (!selectedWorkout) return;
    setAddingEx(true);
    const supabase = createClient();
    const { data, error: insErr } = await supabase.from("exercises").insert({
      workout_id: selectedWorkout.id,
      name: lib.name,
      sets: 3,
      reps: "8-12",
      rest_seconds: 60,
      order: exercises.length,
      exercise_library_id: lib.id,
    }).select("id, name, sets, reps, rest_seconds, notes, order, is_unilateral, suggested_weight, weight_type, group_id, group_round_rest_seconds, exercise_library(video_url, youtube_url, instructions)").single();
    setAddingEx(false);
    if (insErr || !data) { setError(insErr?.message ?? "Couldn't add that exercise."); return; }
    const row = data as unknown as ExerciseRow & { exercise_library: unknown };
    setExercises(prev => [...prev, { ...row, exercise_library: Array.isArray(row.exercise_library) ? (row.exercise_library[0] ?? null) : row.exercise_library } as ExerciseRow]);
    setShowPicker(false);
    setLibSearch("");
  }

  function nextGroupId(): number {
    const ids = new Set(exercises.filter(e => e.group_id != null).map(e => e.group_id!));
    let n = 1;
    while (ids.has(n)) n++;
    return n;
  }

  async function createSuperset() {
    if (ssSelected.size < 2) return;
    setSsSaving(true);
    const gid = nextGroupId();
    const roundRest = parseInt(ssRoundRest) || 90;
    const supabase = createClient();
    await Promise.all([...ssSelected].map(exId =>
      supabase.from("exercises").update({ group_id: gid, group_round_rest_seconds: roundRest }).eq("id", exId)
    ));
    setExercises(prev => prev.map(e =>
      ssSelected.has(e.id) ? { ...e, group_id: gid, group_round_rest_seconds: roundRest } : e
    ));
    setSupersetMode(false);
    setSsSelected(new Set());
    setSsSaving(false);
  }

  async function ungroupSuperset(gid: number) {
    const supabase = createClient();
    const members = exercises.filter(e => e.group_id === gid);
    await Promise.all(members.map(e =>
      supabase.from("exercises").update({ group_id: null, group_round_rest_seconds: null }).eq("id", e.id)
    ));
    setExercises(prev => prev.map(e =>
      e.group_id === gid ? { ...e, group_id: null, group_round_rest_seconds: null } : e
    ));
  }

  // Swap with the neighbour and re-index, same as the program builder
  async function moveExercise(idx: number, dir: -1 | 1) {
    const target = idx + dir;
    if (reordering || target < 0 || target >= exercises.length) return;
    setReordering(true);
    const updated = [...exercises];
    [updated[idx], updated[target]] = [updated[target], updated[idx]];
    const reindexed = updated.map((e, i) => ({ ...e, order: i }));
    setExercises(reindexed);
    const supabase = createClient();
    await Promise.all([
      supabase.from("exercises").update({ order: reindexed[idx].order }).eq("id", reindexed[idx].id),
      supabase.from("exercises").update({ order: reindexed[target].order }).eq("id", reindexed[target].id),
    ]);
    setReordering(false);
  }

  async function saveExerciseConfig(exId: string, patch: Partial<ExerciseRow>) {
    const supabase = createClient();
    const { error: upErr } = await supabase.from("exercises").update(patch).eq("id", exId);
    if (upErr) { setError(upErr.message); return; }

    // Round rest describes the whole superset, not one exercise in it. Storing
    // it per row lets members drift apart, so write it across the group.
    const groupId = exercises.find(e => e.id === exId)?.group_id ?? null;
    const roundRest = patch.group_round_rest_seconds;
    if (groupId != null && roundRest != null) {
      await supabase.from("exercises")
        .update({ group_round_rest_seconds: roundRest })
        .eq("workout_id", selectedWorkout?.id ?? "")
        .eq("group_id", groupId);
    }

    setExercises(prev => prev.map(e =>
      e.id === exId
        ? { ...e, ...patch }
        : groupId != null && roundRest != null && e.group_id === groupId
          ? { ...e, group_round_rest_seconds: roundRest }
          : e));
    setEditExId(null);
  }

  async function deleteExercise(exId: string) {
    const supabase = createClient();
    const { error: delErr } = await supabase.from("exercises").delete().eq("id", exId);
    if (delErr) { setError(delErr.message); return; }
    const remaining = exercises.filter(e => e.id !== exId).map((e, i) => ({ ...e, order: i }));
    setExercises(remaining);
    setEditExId(null);
    await Promise.all(remaining.map(e => supabase.from("exercises").update({ order: e.order }).eq("id", e.id)));
  }

  function startTimer(secs: number, key: SetKey) {
    if (timerRef.current) clearInterval(timerRef.current);
    setRestDone(false);
    const end = Date.now() + secs * 1000;
    setRestTimer({ key, endTime: end, total: secs });
    timerRef.current = setInterval(() => {
      setTick(t => t + 1);
      if (Date.now() >= end) {
        clearInterval(timerRef.current!);
        setRestDone(true);
        try {
          if (!audioCtxRef.current) audioCtxRef.current = new AudioContext();
          const ctx = audioCtxRef.current;
          const osc = ctx.createOscillator();
          const gain = ctx.createGain();
          osc.connect(gain); gain.connect(ctx.destination);
          osc.frequency.value = 880; gain.gain.value = 0.3;
          osc.start(); osc.stop(ctx.currentTime + 0.25);
        } catch {}
      }
    }, 250);
  }

  function handleLogSet(exId: string, setNum: number, side: Side) {
    const key: SetKey = buildSetKey(exId, setNum, side);
    const inp = inputs[key] ?? { reps: "", weight: "" };
    const ex = exercises.find(e => e.id === exId);

    // A counted prescription needs a real number typed in. One described
    // instead ("60 sec", "Down and back") has nothing to tally, so ticking it
    // records the prescription itself.
    const describedReps = ex && !isCountedReps(ex.reps) ? ex.reps : "";
    if (!inp.reps.trim() && !describedReps) return;

    const reps = repsToText(inp.reps || describedReps);
    const weight = weightToNumber(inp.weight);
    setLogged(prev => ({ ...prev, [key]: { reps, weight } }));
    if (!ex) return;
    if (ex.group_id != null) {
      // Superset: no rest between exercises, round rest after the last one
      const groupExs = exercises.filter(e => e.group_id === ex.group_id);
      const isLastInGroup = groupExs.findIndex(e => e.id === exId) === groupExs.length - 1;
      if (isLastInGroup) {
        const secs = ex.group_round_rest_seconds ?? 90;
        if (secs > 0) startTimer(secs, key);
      }
    } else if (ex.rest_seconds > 0) {
      startTimer(ex.rest_seconds, key);
    }
  }

  async function openHistory(ex: ExerciseRow) {
    setHistoryEx(ex);
    setHistorySessions([]);
    setHistoryLoading(true);
    const supabase = createClient();
    const { data: logs } = await supabase
      .from("workout_logs")
      .select("id, completed_at")
      .eq("client_id", clientId)
      .not("completed_at", "is", null)
      .order("completed_at", { ascending: false })
      .limit(20);
    if (!logs?.length) { setHistoryLoading(false); return; }
    const logIds = logs.map(l => l.id);
    const { data: sets } = await supabase
      .from("set_logs")
      .select("workout_log_id, set_number, reps_completed, weight_lbs, side")
      .eq("exercise_id", ex.id)
      .in("workout_log_id", logIds)
      .order("set_number");
    const byLog: Record<string, typeof sets> = {};
    for (const s of sets ?? []) {
      if (!byLog[s.workout_log_id]) byLog[s.workout_log_id] = [];
      byLog[s.workout_log_id]!.push(s);
    }
    setHistorySessions(logs.filter(l => byLog[l.id]?.length).map(l => ({ date: l.completed_at, sets: byLog[l.id]! })));
    setHistoryLoading(false);
  }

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

  // Today keeps the real clock time; a past date is anchored at midday so the
  // session can't slide onto the day either side.
  function completedAtIso(dateStr: string) {
    if (dateStr === gymToday()) return new Date().toISOString();
    return new Date(`${dateStr}T12:00:00`).toISOString();
  }

  async function finishSession() {
    if (!selectedWorkout) return;
    setConfirmFinish(false);
    setSaving(true);
    setError("");
    try {
      const supabase = createClient();
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) throw new Error("Not authenticated");
      const { data: wlog, error: wErr } = await supabase
        .from("workout_logs")
        .insert({ client_id: clientId, workout_id: selectedWorkout.id, completed_at: completedAtIso(sessionDate), notes: sessionNotes.trim() || null, logged_by: user.id })
        .select("id").single();
      if (wErr || !wlog) throw wErr ?? new Error("Failed to create log");
      const rows: object[] = [];
      Object.entries(logged).forEach(([key, val]) => {
        const parts = key.split("-");
        const side = parts[parts.length - 1];
        const setNum = parseInt(parts[parts.length - 2]);
        const exId = parts.slice(0, parts.length - 2).join("-");
        if (val.reps != null || val.weight != null) {
          rows.push({ client_id: clientId, workout_log_id: wlog.id, exercise_id: exId, set_number: setNum, reps_completed: val.reps, weight_lbs: val.weight, side });
        }
      });
      if (rows.length > 0) {
        const { error: sErr } = await supabase.from("set_logs").insert(rows);
        if (sErr) throw sErr;
      }
      setPhase("done");
    } catch (err: any) {
      setError(err.message ?? "Something went wrong");
    } finally {
      setSaving(false);
    }
  }

  const doneSetCount = Object.keys(logged).length;
  const totalSets = exercises.reduce((acc, ex) => acc + ex.sets * (ex.is_unilateral ? 2 : 1), 0);
  // Sets never logged, plus sets checked off with no reps or weight entered
  const missingSetCount = (totalSets - doneSetCount)
    + Object.values(logged).filter(v => v.reps == null && v.weight == null).length;

  function requestFinish() {
    if (missingSetCount > 0) setConfirmFinish(true);
    else finishSession();
  }
  const restSecsLeft = restTimer ? Math.max(0, Math.ceil((restTimer.endTime - Date.now()) / 1000)) : 0;
  const restPct = restTimer ? restSecsLeft / restTimer.total : 0;

  // Build grouped render items
  const renderItems: RenderItem[] = [];
  const seenGroups = new Set<number>();
  for (const ex of exercises) {
    if (ex.group_id == null) {
      renderItems.push({ kind: "standalone", ex });
    } else if (!seenGroups.has(ex.group_id)) {
      seenGroups.add(ex.group_id);
      renderItems.push({ kind: "group", gid: ex.group_id, items: exercises.filter(e => e.group_id === ex.group_id) });
    }
  }

  function renderExCard(ex: ExerciseRow, inGroup = false) {
    const allDone = Array.from({ length: ex.sets }, (_, i) => i + 1).every(setNum => {
      if (ex.is_unilateral) return !!logged[buildSetKey(ex.id, setNum, "left")] && !!logged[buildSetKey(ex.id, setNum, "right")];
      return !!logged[buildSetKey(ex.id, setNum, "both")];
    });
    const groupExs = ex.group_id != null ? exercises.filter(e => e.group_id === ex.group_id) : [];
    const isLastInGroup = inGroup && groupExs.length > 0 && groupExs[groupExs.length - 1].id === ex.id;
    const isPicked = ssSelected.has(ex.id);
    const exIdx = exercises.findIndex(e => e.id === ex.id);
    return (
      <div
        key={ex.id}
        onClick={supersetMode ? () => {
          setSsSelected(prev => { const n = new Set(prev); if (n.has(ex.id)) n.delete(ex.id); else n.add(ex.id); return n; });
        } : undefined}
        style={{ background: "#fff", borderRadius: inGroup ? 0 : 16, border: inGroup ? "none" : `1.5px solid ${isPicked ? "#2DC4B8" : allDone ? "#6EE7B7" : "#E2EAF0"}`, marginBottom: inGroup ? 0 : 12, overflow: "hidden", cursor: supersetMode ? "pointer" : "default" }}
      >
        <div style={{ padding: "14px 16px 10px", borderBottom: "1px solid #F4F7FA" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 2 }}>
            {supersetMode && (
              <div style={{ width: 20, height: 20, borderRadius: 5, flexShrink: 0, border: `2px solid ${isPicked ? "#2DC4B8" : "#D1D5DB"}`, background: isPicked ? "#2DC4B8" : "#fff", display: "flex", alignItems: "center", justifyContent: "center", color: "#fff", fontSize: 12, fontWeight: 800 }}>
                {isPicked ? "✓" : ""}
              </div>
            )}
            <button onClick={() => openHistory(ex)} disabled={supersetMode} style={{ fontWeight: 800, fontSize: 15, color: "#1B68B4", background: "none", border: "none", cursor: supersetMode ? "pointer" : "pointer", padding: 0, textAlign: "left", textDecoration: "underline", textDecorationStyle: "dotted", textUnderlineOffset: 3 }}>{ex.name}</button>
            {ex.is_unilateral && <span style={{ fontSize: 10, fontWeight: 700, color: "#2DC4B8", background: "#F0FDFC", border: "1px solid #A7F3D0", borderRadius: 4, padding: "1px 5px" }}>L/R</span>}
            {allDone && <span style={{ fontSize: 12, color: "#059669", fontWeight: 700 }}>✓</span>}
            {!supersetMode && (
              <div style={{ marginLeft: "auto", display: "flex", alignItems: "center", gap: 2, flexShrink: 0 }}>
                <button
                  onClick={() => moveExercise(exIdx, -1)}
                  disabled={exIdx === 0 || reordering}
                  title="Move up"
                  style={{ background: "none", border: "none", fontSize: 13, cursor: exIdx === 0 ? "default" : "pointer", color: exIdx === 0 ? "#E2EAF0" : "#9CA3AF", padding: "2px 5px" }}
                >▲</button>
                <button
                  onClick={() => moveExercise(exIdx, 1)}
                  disabled={exIdx === exercises.length - 1 || reordering}
                  title="Move down"
                  style={{ background: "none", border: "none", fontSize: 13, cursor: exIdx === exercises.length - 1 ? "default" : "pointer", color: exIdx === exercises.length - 1 ? "#E2EAF0" : "#9CA3AF", padding: "2px 5px" }}
                >▼</button>
                <button
                  onClick={() => setEditExId(editExId === ex.id ? null : ex.id)}
                  title="Exercise settings"
                  style={{ background: "none", border: "none", cursor: "pointer", color: "#9CA3AF", fontSize: 15, padding: 2 }}
                >⚙️</button>
              </div>
            )}
          </div>
          <div style={{ fontSize: 12, color: "#6B7A8D" }}>
            {ex.sets} sets × {ex.reps}
            {ex.suggested_weight && (
              <span> · {ex.weight_type === "dumbbell" ? "1 DB " : ex.weight_type === "dumbbells" ? "2 DB " : ex.weight_type === "barbell" ? "Barbell " : ex.weight_type === "kettlebell" ? "Kettlebell " : ex.weight_type === "plate" ? "Plate " : ""}{ex.suggested_weight}</span>
            )}
          </div>
          {ex.notes && <div style={{ fontSize: 11, color: "#9CA3AF", fontStyle: "italic", marginTop: 2 }}>{ex.notes}</div>}

          {editExId === ex.id && (
            <div style={{ marginTop: 10, background: "#F8FAFB", border: "1px solid #E2EAF0", borderRadius: 10, padding: 12 }}>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 8, marginBottom: 10 }}>
                <div>
                  <div style={{ fontSize: 11, fontWeight: 700, color: "#6B7A8D", marginBottom: 4 }}>Sets</div>
                  <input id={`sets-${ex.id}`} type="number" min={1} defaultValue={ex.sets} style={cfgInp} />
                </div>
                <div>
                  <div style={{ fontSize: 11, fontWeight: 700, color: "#6B7A8D", marginBottom: 4 }}>Reps</div>
                  <input id={`reps-${ex.id}`} type="text" defaultValue={ex.reps} style={cfgInp} />
                </div>
                <div>
                  <div style={{ fontSize: 11, fontWeight: 700, color: "#6B7A8D", marginBottom: 4 }}>Rest (s)</div>
                  <input id={`rest-${ex.id}`} type="number" min={0} defaultValue={ex.rest_seconds} style={cfgInp} />
                </div>
              </div>
              <label style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 10, fontSize: 13, color: "#0D1827", fontWeight: 600 }}>
                <input id={`uni-${ex.id}`} type="checkbox" defaultChecked={ex.is_unilateral} style={{ width: 18, height: 18 }} />
                Log left / right separately
              </label>
              {ex.group_id != null && (
                <div style={{ marginBottom: 10 }}>
                  <div style={{ fontSize: 11, fontWeight: 700, color: "#1B68B4", marginBottom: 4 }}>Rest between rounds (s)</div>
                  <input id={`grest-${ex.id}`} type="number" min={0} defaultValue={ex.group_round_rest_seconds ?? 90} style={cfgInp} />
                </div>
              )}
              <div style={{ display: "flex", gap: 8 }}>
                <button
                  onClick={() => {
                    const g = (id: string) => document.getElementById(id) as HTMLInputElement | null;
                    saveExerciseConfig(ex.id, {
                      sets: parseInt(g(`sets-${ex.id}`)?.value ?? "") || ex.sets,
                      reps: g(`reps-${ex.id}`)?.value?.trim() || ex.reps,
                      rest_seconds: parseInt(g(`rest-${ex.id}`)?.value ?? "") || 0,
                      is_unilateral: g(`uni-${ex.id}`)?.checked ?? ex.is_unilateral,
                      ...(ex.group_id != null ? { group_round_rest_seconds: parseInt(g(`grest-${ex.id}`)?.value ?? "") || 90 } : {}),
                    });
                  }}
                  style={{ flex: 1, padding: "10px", borderRadius: 8, background: "#2DC4B8", color: "#fff", border: "none", fontWeight: 700, fontSize: 13, cursor: "pointer" }}
                >Save</button>
                <button onClick={() => setEditExId(null)} style={{ padding: "10px 14px", borderRadius: 8, background: "#fff", border: "1px solid #E2EAF0", color: "#6B7A8D", fontWeight: 600, fontSize: 13, cursor: "pointer" }}>Cancel</button>
                <button onClick={() => deleteExercise(ex.id)} style={{ padding: "10px 14px", borderRadius: 8, background: "#FEE2E2", border: "none", color: "#991B1B", fontWeight: 700, fontSize: 13, cursor: "pointer" }}>Delete</button>
              </div>
            </div>
          )}
        </div>
        <div style={{ padding: "10px 16px 14px" }}>
          {ex.is_unilateral ? (
            <>
              <div style={{ display: "grid", gridTemplateColumns: "44px 36px 1fr 1fr 64px", gap: 6, padding: "6px 0", marginBottom: 4 }}>
                <div style={colHdr}>Set</div><div style={colHdr}>Side</div><div style={colHdr}>{repsColumnLabel(ex.reps)}</div><div style={colHdr}>Weight</div><div />
              </div>
              {Array.from({ length: ex.sets }, (_, i) => i + 1).map(setNum => {
                const bothDone = !!logged[buildSetKey(ex.id, setNum, "left")] && !!logged[buildSetKey(ex.id, setNum, "right")];
                return (
                  <div key={setNum} style={{ marginBottom: 10 }}>
                    {(["left", "right"] as const).map((side, sideIdx) => {
                      const key = buildSetKey(ex.id, setNum, side);
                      const isDone = !!logged[key];
                      const prev = prevLogged[key];
                      const inp = inputs[key] ?? { reps: "", weight: "" };
                      const sideLabel = side === "left" ? "L" : "R";
                      const sideColor = side === "left" ? "#1B68B4" : "#8B5CF6";
                      return (
                        <div key={side}>
                          {sideIdx === 0 && setNum === 1 && prev && (
                            <div style={{ fontSize: 11, color: "#9CA3AF", marginBottom: 4 }}>
                              Prev L: {prev.reps != null ? `${prev.reps} reps` : "—"}{prev.weight != null && prev.weight > 0 ? ` × ${prev.weight} lbs` : ""}
                            </div>
                          )}
                          <div style={{ display: "grid", gridTemplateColumns: "44px 36px 1fr 1fr 64px", gap: 6, alignItems: "center", marginBottom: 4 }}>
                            {sideIdx === 0 ? (
                              <div style={{ width: 30, height: 30, borderRadius: "50%", background: bothDone ? "#10B981" : "#F4F7FA", border: `2px solid ${bothDone ? "#10B981" : "#E2EAF0"}`, display: "flex", alignItems: "center", justifyContent: "center", margin: "0 auto" }}>
                                {bothDone ? <span style={{ color: "#fff", fontSize: 12, fontWeight: 700 }}>✓</span> : <span style={{ color: "#6B7A8D", fontSize: 12, fontWeight: 700 }}>{setNum}</span>}
                              </div>
                            ) : <div />}
                            <div style={{ width: 28, height: 28, borderRadius: 6, background: isDone ? sideColor + "22" : "#F4F7FA", border: `1.5px solid ${isDone ? sideColor : "#E2EAF0"}`, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 11, fontWeight: 800, color: isDone ? sideColor : "#9CA3AF" }}>
                              {sideLabel}
                            </div>
                            <input type="text" inputMode={repsInputMode(ex.reps)}
                              placeholder="—"
                              value={inp.reps}
                              className="log-input"
                              onChange={e => { const v = parseRepsInput(e.target.value, ex.reps); setInputs(p => ({ ...p, [key]: { ...p[key] ?? { reps: "", weight: "" }, reps: v } })); }}
                              style={inputStyle(isDone, !!inp.reps)} />
                            <input type="text" inputMode="decimal"
                              placeholder="—"
                              value={inp.weight}
                              className="log-input"
                              onChange={e => { const v = parseWeightInput(e.target.value); setInputs(p => ({ ...p, [key]: { ...p[key] ?? { reps: "", weight: "" }, weight: v } })); }}
                              style={inputStyle(isDone, !!inp.weight)} />
                            <button onClick={() => handleLogSet(ex.id, setNum, side)}
                              disabled={!inp.reps.trim() && !isDone && isCountedReps(ex.reps)}
                              style={{ padding: "8px 0", borderRadius: 8, background: isDone ? "#ECFDF5" : (!inp.reps.trim() && isCountedReps(ex.reps)) ? "#EEF2F6" : sideColor, color: isDone ? "#059669" : (!inp.reps.trim() && isCountedReps(ex.reps)) ? "#C7CFD9" : "#fff", fontWeight: 700, fontSize: 16, border: `1.5px solid ${isDone ? "#6EE7B7" : (!inp.reps.trim() && isCountedReps(ex.reps)) ? "#E2EAF0" : sideColor}`, cursor: !inp.reps.trim() && !isDone && isCountedReps(ex.reps) ? "not-allowed" : "pointer", display: "flex", alignItems: "center", justifyContent: "center" }}>
                              ✓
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
              <div style={{ display: "grid", gridTemplateColumns: "44px 1fr 1fr 72px", gap: 8, padding: "6px 0", marginBottom: 4 }}>
                <div style={colHdr}>Set</div><div style={colHdr}>{repsColumnLabel(ex.reps)}</div><div style={colHdr}>Weight</div><div />
              </div>
              {Array.from({ length: ex.sets }, (_, i) => i + 1).map(setNum => {
                const key = buildSetKey(ex.id, setNum, "both");
                const isDone = !!logged[key];
                const prev = prevLogged[key];
                const inp = inputs[key] ?? { reps: "", weight: "" };
                return (
                  <div key={setNum}>
                    {setNum === 1 && prev && (
                      <div style={{ fontSize: 11, color: "#9CA3AF", marginBottom: 5 }}>
                        Prev: {prev.reps != null ? `${prev.reps} reps` : ""}{prev.reps != null && prev.weight != null && prev.weight > 0 ? " × " : ""}{prev.weight != null && prev.weight > 0 ? `${prev.weight} lbs` : ""}
                      </div>
                    )}
                    <div style={{ display: "grid", gridTemplateColumns: "44px 1fr 1fr 72px", gap: 8, alignItems: "center", marginBottom: 8 }}>
                      <div style={{ width: 30, height: 30, borderRadius: "50%", background: isDone ? "#10B981" : "#F4F7FA", border: `2px solid ${isDone ? "#10B981" : "#E2EAF0"}`, display: "flex", alignItems: "center", justifyContent: "center", margin: "0 auto" }}>
                        {isDone ? <span style={{ color: "#fff", fontSize: 12, fontWeight: 700 }}>✓</span> : <span style={{ color: "#6B7A8D", fontSize: 12, fontWeight: 700 }}>{setNum}</span>}
                      </div>
                      <input type="text" inputMode={repsInputMode(ex.reps)}
                        placeholder="—"
                        value={inp.reps}
                        className="log-input"
                        onChange={e => { const v = parseRepsInput(e.target.value, ex.reps); setInputs(p => ({ ...p, [key]: { ...p[key] ?? { reps: "", weight: "" }, reps: v } })); }}
                        style={inputStyle(isDone, !!inp.reps)} />
                      <input type="text" inputMode="decimal"
                        placeholder="—"
                        value={inp.weight}
                        className="log-input"
                        onChange={e => { const v = parseWeightInput(e.target.value); setInputs(p => ({ ...p, [key]: { ...p[key] ?? { reps: "", weight: "" }, weight: v } })); }}
                        style={inputStyle(isDone, !!inp.weight)} />
                      <button onClick={() => handleLogSet(ex.id, setNum, "both")}
                        disabled={!inp.reps.trim() && !isDone && isCountedReps(ex.reps)}
                        style={{ padding: "10px 0", borderRadius: 8, background: isDone ? "#ECFDF5" : (!inp.reps.trim() && isCountedReps(ex.reps)) ? "#EEF2F6" : "#2DC4B8", color: isDone ? "#059669" : (!inp.reps.trim() && isCountedReps(ex.reps)) ? "#C7CFD9" : "#fff", fontWeight: 700, fontSize: 20, border: `1.5px solid ${isDone ? "#6EE7B7" : (!inp.reps.trim() && isCountedReps(ex.reps)) ? "#E2EAF0" : "#2DC4B8"}`, cursor: !inp.reps.trim() && !isDone && isCountedReps(ex.reps) ? "not-allowed" : "pointer", display: "flex", alignItems: "center", justifyContent: "center" }}>
                        {isDone ? "✓" : inGroup && !isLastInGroup ? "✓" : "⏱"}
                      </button>
                    </div>
                  </div>
                );
              })}
            </>
          )}
          {/* Inline rest timer for this exercise */}
          {restTimer && restTimer.key.startsWith(ex.id + "-") && (
            <div style={{ marginTop: 10, borderRadius: 10, background: restDone ? "#ECFDF5" : "#1B68B4", padding: "10px 14px", display: "flex", alignItems: "center", gap: 12 }}>
              <div style={{ flex: 1 }}>
                <div style={{ fontSize: 12, fontWeight: 700, color: restDone ? "#059669" : "#fff", opacity: restDone ? 1 : 0.9 }}>{restDone ? "Rest complete — go!" : "Rest"}</div>
                <div style={{ height: 4, background: restDone ? "#A7F3D0" : "rgba(255,255,255,0.25)", borderRadius: 4, marginTop: 5, overflow: "hidden" }}>
                  <div style={{ height: "100%", background: restDone ? "#059669" : "#fff", borderRadius: 4, width: `${(1 - restPct) * 100}%`, transition: "width 0.25s linear" }} />
                </div>
              </div>
              <div style={{ fontSize: 24, fontWeight: 900, color: restDone ? "#059669" : "#fff", minWidth: 44, textAlign: "right" }}>{restDone ? "Go!" : `${restSecsLeft}s`}</div>
              <button onClick={() => { if (timerRef.current) clearInterval(timerRef.current); setRestTimer(null); setRestDone(false); }}
                style={{ background: "rgba(255,255,255,0.2)", border: "none", color: restDone ? "#059669" : "#fff", borderRadius: 8, padding: "6px 10px", cursor: "pointer", fontWeight: 700, fontSize: 14 }}>✕</button>
            </div>
          )}
        </div>
      </div>
    );
  }

  if (phase === "done") {
    return (
      <div style={{ minHeight: "100dvh", background: "#F4F7FA", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", padding: 32, gap: 16 }}>
        <div style={{ fontSize: 56 }}>✅</div>
        <div style={{ fontSize: 22, fontWeight: 800, color: "#1B68B4" }}>Workout Logged!</div>
        <div style={{ fontSize: 14, color: "#6B7A8D" }}>{doneSetCount} sets saved for {clientName}</div>
        {(() => {
          const vol = totalVolumeLbs(Object.values(logged));
          if (vol <= 0) return null;
          return (
            <div style={{ background: "linear-gradient(135deg, #1B68B4 0%, #2DC4B8 100%)", borderRadius: 16, padding: "16px 22px", textAlign: "center", marginTop: 4 }}>
              <div style={{ fontSize: 11, fontWeight: 700, color: "rgba(255,255,255,0.75)", textTransform: "uppercase", letterSpacing: 1 }}>
                {clientName} just lifted
              </div>
              <div style={{ fontSize: 32, fontWeight: 900, color: "#fff", lineHeight: 1.15, marginTop: 2 }}>
                {vol.toLocaleString()}<span style={{ fontSize: 15, fontWeight: 700, marginLeft: 5 }}>lbs</span>
              </div>
              {volumeComparison(vol) && (
                <div style={{ fontSize: 12, color: "rgba(255,255,255,0.85)", marginTop: 4 }}>{volumeComparison(vol)} 💪</div>
              )}
            </div>
          );
        })()}
        <div style={{ display: "flex", flexDirection: "column", gap: 10, marginTop: 8, width: "100%", maxWidth: 300 }}>
          {/* Keep a one-off workout for reuse */}
          {selectedWorkout && (
            savedToLibrary ? (
              <div style={{ padding: "12px", borderRadius: 12, background: "#D1FAE5", color: "#065F46", fontWeight: 700, fontSize: 14, textAlign: "center" }}>
                ✓ Saved to your workout library
              </div>
            ) : (
              <form action={async (fd) => { await saveWorkoutToLibrary(fd); setSavedToLibrary(true); }}>
                <input type="hidden" name="workout_id" value={selectedWorkout.id} />
                <button type="submit" style={{ ...btnGray, width: "100%", cursor: "pointer" }}>
                  💾 Save this workout to my library
                </button>
              </form>
            )
          )}
          <button onClick={() => { setPhase("pick"); setSelectedWorkout(null); setExercises([]); setLogged({}); setSessionNotes(""); setSavedToLibrary(false); }} style={btnTeal}>Log Another Workout</button>
          <Link href={`/trainer/clients/${clientId}`} style={{ ...btnGray, textAlign: "center", textDecoration: "none" }}>Back to {clientName}</Link>
        </div>
      </div>
    );
  }

  if (phase === "pick" || loadingEx) {
    return (
      <div style={{ minHeight: "100dvh", background: "#F4F7FA", paddingBottom: 40 }}>
        <div style={{ background: "#fff", borderBottom: "1px solid #E2EAF0", padding: "20px 20px 16px", position: "sticky", top: 0, zIndex: 10 }}>
          <div style={{ maxWidth: 640, margin: "0 auto" }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <Link href={`/trainer/clients/${clientId}`} style={{ fontSize: 13, color: "#6B7A8D", textDecoration: "none" }}>← {clientName}</Link><HomeLink role="trainer" />
            </div>
            <div style={{ fontSize: 20, fontWeight: 800, color: "#1B68B4", marginTop: 4 }}>Log Workout</div>
          </div>
        </div>
        <div style={{ maxWidth: 640, margin: "0 auto", padding: "20px 16px" }}>
          {loadingEx ? (
            <div style={{ textAlign: "center", padding: 60, color: "#6B7A8D" }}>Loading exercises…</div>
          ) : programs.length === 0 ? (
            <div style={{ background: "#fff", borderRadius: 14, padding: 24, border: "1px solid #E2EAF0", color: "#9CA3AF", fontSize: 14 }}>No active program assigned to this client.</div>
          ) : programs.map(({ program, workouts, activeWeek }) => {
            const shown = activeWeek == null || showAllWeeks
              ? workouts
              : workouts.filter(w => w.week_number === activeWeek);
            const hidden = workouts.length - shown.length;
            return (
            <div key={program.id} style={{ marginBottom: 20 }}>
              <div style={{ fontSize: 11, fontWeight: 700, color: "#9CA3AF", textTransform: "uppercase", letterSpacing: 0.5, marginBottom: 10 }}>
                {program.name}{activeWeek != null && !showAllWeeks ? ` · Week ${activeWeek}` : ""}
              </div>
              <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                {shown.map(w => (
                  <button key={w.id} onClick={() => startSession(w)}
                    style={{ background: "#fff", borderRadius: 14, border: "1px solid #E2EAF0", padding: "16px 18px", cursor: "pointer", textAlign: "left", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                    <span style={{ fontSize: 15, fontWeight: 700, color: "#0D1827" }}>{w.name}</span>
                    <span style={{ color: "#9CA3AF", fontSize: 18 }}>›</span>
                  </button>
                ))}
                {(hidden > 0 || showAllWeeks) && activeWeek != null && (
                  <button onClick={() => setShowAllWeeks(!showAllWeeks)}
                    style={{ background: "none", border: "none", cursor: "pointer", fontSize: 13, fontWeight: 700, color: "#2DC4B8", textAlign: "left", padding: "4px 2px" }}>
                    {showAllWeeks ? "← Just this week" : `Show all ${workouts.length} workouts →`}
                  </button>
                )}
              </div>
            </div>
            );
          })}
        </div>
      </div>
    );
  }

  // Session view
  return (
    <div style={{ minHeight: "100dvh", background: "#F4F7FA", paddingBottom: 140 }}>
      {/* Header */}
      <div style={{ background: "#fff", borderBottom: "1px solid #E2EAF0", padding: "16px 20px", position: "sticky", top: 0, zIndex: 10 }}>
        <div style={{ maxWidth: 640, margin: "0 auto", display: "flex", alignItems: "center", justifyContent: "space-between" }}>
          <div>
            <button onClick={() => setPhase("pick")} style={{ background: "none", border: "none", fontSize: 13, color: "#6B7A8D", cursor: "pointer", padding: 0 }}>← Pick different</button>
            <div style={{ fontSize: 18, fontWeight: 800, color: "#1B68B4", marginTop: 2 }}>{selectedWorkout?.name}</div>
            <div style={{ fontSize: 13, color: "#6B7A8D" }}>for {clientName}</div>
          </div>
          <div style={{ background: "#EBF9F8", borderRadius: 12, padding: "8px 14px", textAlign: "center" }}>
            <div style={{ fontSize: 18, fontWeight: 800, color: "#2DC4B8" }}>{doneSetCount}<span style={{ fontSize: 12, color: "#9CA3AF" }}>/{totalSets}</span></div>
            <div style={{ fontSize: 10, color: "#6B7A8D", fontWeight: 600 }}>SETS</div>
          </div>
        </div>
      </div>

      <div style={{ maxWidth: 640, margin: "0 auto", padding: "16px" }}>
        {Object.values(prevLogged).some(v => v.weight != null || v.reps) && (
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

        {/* Superset builder */}
        {exercises.length >= 2 && (
          supersetMode ? (
            <div style={{ background: "#EBF9F8", border: "1.5px solid #2DC4B8", borderRadius: 12, padding: 14, marginBottom: 12 }}>
              <div style={{ fontSize: 13, fontWeight: 700, color: "#0F766E", marginBottom: 10 }}>
                ⚡ Tap 2 or more exercises to group them
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 10 }}>
                <span style={{ fontSize: 13, color: "#0F766E", fontWeight: 600 }}>Rest between rounds</span>
                <input
                  type="number"
                  min={0}
                  value={ssRoundRest}
                  onChange={e => setSsRoundRest(e.target.value)}
                  style={{ width: 80, padding: "8px 10px", borderRadius: 8, border: "1px solid #A7F3D0", background: "#fff", fontSize: 14, color: "#0D1827", outline: "none" }}
                />
                <span style={{ fontSize: 13, color: "#0F766E" }}>sec</span>
              </div>
              <div style={{ display: "flex", gap: 8 }}>
                <button
                  onClick={createSuperset}
                  disabled={ssSelected.size < 2 || ssSaving}
                  style={{ flex: 1, padding: "12px", borderRadius: 10, background: "#2DC4B8", color: "#fff", border: "none", fontWeight: 700, fontSize: 14, cursor: "pointer", opacity: ssSelected.size < 2 || ssSaving ? 0.5 : 1 }}
                >
                  {ssSaving ? "Saving…" : `Create Superset (${ssSelected.size})`}
                </button>
                <button
                  onClick={() => { setSupersetMode(false); setSsSelected(new Set()); }}
                  style={{ padding: "12px 16px", borderRadius: 10, background: "#fff", border: "1px solid #A7F3D0", color: "#6B7A8D", fontWeight: 600, fontSize: 14, cursor: "pointer" }}
                >Cancel</button>
              </div>
            </div>
          ) : (
            <button
              onClick={() => { setSupersetMode(true); setEditExId(null); }}
              style={{ width: "100%", padding: "12px", borderRadius: 12, background: "#fff", border: "1.5px solid #2DC4B8", color: "#2DC4B8", fontWeight: 700, fontSize: 14, cursor: "pointer", marginBottom: 12 }}
            >⚡ Make a Superset</button>
          )
        )}

        {renderItems.map((item, idx) => {
          if (item.kind === "standalone") return renderExCard(item.ex);

          const color = groupColor(item.gid);
          const letter = String.fromCharCode(64 + item.gid);
          const roundRest = item.items[0]?.group_round_rest_seconds ?? 90;
          const rounds = item.items[0]?.sets ?? 3;

          return (
            <div key={`group-${item.gid}-${idx}`} style={{ marginBottom: 16 }}>
              <div style={{ background: color, borderRadius: "14px 14px 0 0", padding: "10px 14px", display: "flex", alignItems: "center", gap: 10 }}>
                <div style={{ background: "rgba(255,255,255,0.25)", borderRadius: 8, padding: "3px 10px" }}>
                  <span style={{ fontSize: 13, fontWeight: 900, color: "#fff", letterSpacing: 1 }}>SUPERSET {letter}</span>
                </div>
                <span style={{ fontSize: 12, color: "rgba(255,255,255,0.85)", fontWeight: 600 }}>{item.items.length} exercises · {rounds} rounds</span>
                {!supersetMode && (
                  <button
                    onClick={() => ungroupSuperset(item.gid)}
                    title="Ungroup superset"
                    style={{ marginLeft: "auto", background: "rgba(255,255,255,0.2)", border: "none", borderRadius: 8, padding: "4px 10px", color: "#fff", fontWeight: 700, fontSize: 11, cursor: "pointer" }}
                  >Ungroup</button>
                )}
              </div>
              <div style={{ border: `2px solid ${color}`, borderTop: "none", borderRadius: "0 0 14px 14px", overflow: "hidden" }}>
                {item.items.map((ex, i) => (
                  <div key={ex.id}>
                    <div style={{ display: "flex" }}>
                      <div style={{ width: 5, background: color, flexShrink: 0 }} />
                      <div style={{ flex: 1 }}>{renderExCard(ex, true)}</div>
                    </div>
                    {i < item.items.length - 1 && (
                      <div style={{ background: color + "12", padding: "7px 14px 7px 19px", borderTop: `1px solid ${color}33`, borderBottom: `1px solid ${color}33`, display: "flex", alignItems: "center", gap: 8 }}>
                        <span style={{ fontSize: 14, color }}>↓</span>
                        <span style={{ fontSize: 12, fontWeight: 700, color }}>
                          {ex.rest_seconds > 0 ? `Rest ${ex.rest_seconds}s, then next` : "No rest — go straight to next"}
                        </span>
                      </div>
                    )}
                  </div>
                ))}
                <div style={{ background: color + "10", padding: "9px 14px", borderTop: `1px solid ${color}33`, display: "flex", alignItems: "center" }}>
                  <button
                    onClick={() => { const last = item.items[item.items.length - 1]; startTimer(roundRest, buildSetKey(last.id, 0, "both")); }}
                    style={{ fontSize: 12, fontWeight: 700, color, background: color + "20", border: "none", borderRadius: 20, padding: "6px 14px", cursor: "pointer" }}
                  >⏱ Start {roundRest}s round rest</button>
                </div>
              </div>
            </div>
          );
        })}

        {/* Build the workout as you go */}
        <button
          onClick={openPicker}
          style={{ width: "100%", padding: "14px", borderRadius: 12, background: "#fff", border: "2px dashed #2DC4B8", color: "#2DC4B8", fontWeight: 700, fontSize: 15, cursor: "pointer", marginBottom: 12 }}
        >
          + Add Exercise
        </button>

        {/* Backdating — for logging a session that already happened */}
        <div style={{ background: "#fff", borderRadius: 14, border: "1px solid #E2EAF0", padding: 16, marginBottom: 12 }}>
          <div style={{ fontSize: 12, fontWeight: 700, color: "#6B7A8D", textTransform: "uppercase", marginBottom: 8 }}>Session Date</div>
          <input
            type="date"
            value={sessionDate}
            max={gymToday()}
            onChange={e => setSessionDate(e.target.value || gymToday())}
            style={{ width: "100%", padding: "12px 14px", borderRadius: 10, border: "1px solid #E2EAF0", background: "#F4F7FA", fontSize: 15, color: "#0D1827", outline: "none" }}
          />
          {sessionDate !== gymToday() && (
            <div style={{ fontSize: 12, color: "#D97706", fontWeight: 600, marginTop: 8 }}>
              Logging this for {new Date(`${sessionDate}T12:00:00`).toLocaleDateString("en-US", { weekday: "long", month: "short", day: "numeric" })}.
            </div>
          )}
        </div>

        {/* Session notes */}
        <div style={{ background: "#fff", borderRadius: 14, border: "1px solid #E2EAF0", padding: 16, marginBottom: 12 }}>
          <div style={{ fontSize: 12, fontWeight: 700, color: "#6B7A8D", textTransform: "uppercase", marginBottom: 8 }}>Session Notes</div>
          <textarea value={sessionNotes} onChange={e => setSessionNotes(e.target.value)} placeholder="How did the session go?" rows={3}
            style={{ width: "100%", padding: "12px 14px", borderRadius: 10, border: "1px solid #E2EAF0", background: "#F4F7FA", fontSize: 15, color: "#0D1827", outline: "none", resize: "none", fontFamily: "inherit" }} />
        </div>

        {error && <div style={{ background: "#FEE2E2", color: "#DC2626", borderRadius: 10, padding: "12px 16px", fontSize: 14, fontWeight: 600, marginBottom: 12 }}>{error}</div>}
      </div>

      <div style={{ position: "fixed", bottom: 0, left: 0, right: 0, padding: "14px 16px 32px", background: "linear-gradient(transparent, #F4F7FA 30%)" }}>
        <div style={{ maxWidth: 640, margin: "0 auto" }}>
          <button onClick={requestFinish} disabled={saving || doneSetCount === 0}
            style={{ ...btnTeal, width: "100%", fontSize: 16, opacity: saving || doneSetCount === 0 ? 0.5 : 1 }}>
            {saving ? "Saving…" : `Finish & Save (${doneSetCount} sets logged)`}
          </button>
        </div>
      </div>

      {/* Live exercise picker */}
      {showPicker && (
        <div style={{ position: "fixed", inset: 0, zIndex: 120, display: "flex", flexDirection: "column", justifyContent: "flex-end" }}>
          <div onClick={() => setShowPicker(false)} style={{ position: "absolute", inset: 0, background: "rgba(0,0,0,0.4)" }} />
          <div style={{ position: "relative", background: "#fff", borderRadius: "20px 20px 0 0", maxHeight: "80dvh", display: "flex", flexDirection: "column" }}>
            <div style={{ padding: "18px 20px 12px", borderBottom: "1px solid #F4F7FA", flexShrink: 0 }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 12 }}>
                <div style={{ fontWeight: 800, fontSize: 16, color: "#0D1827" }}>Add Exercise</div>
                <button onClick={() => setShowPicker(false)} style={{ background: "#F4F7FA", border: "none", borderRadius: 8, padding: "8px 12px", cursor: "pointer", fontSize: 16, color: "#6B7A8D" }}>✕</button>
              </div>
              <input
                value={libSearch}
                onChange={e => setLibSearch(e.target.value)}
                placeholder="Search exercises…"
                autoFocus
                style={{ width: "100%", padding: "12px 14px", borderRadius: 10, border: "1px solid #E2EAF0", background: "#F4F7FA", fontSize: 15, color: "#0D1827", outline: "none" }}
              />
            </div>
            <div style={{ overflowY: "auto", padding: "8px 20px 32px" }}>
              {libLoading ? (
                <div style={{ textAlign: "center", padding: 32, color: "#6B7A8D" }}>Loading…</div>
              ) : (
                libExercises
                  .filter(ex =>
                    ex.name.toLowerCase().includes(libSearch.toLowerCase()) ||
                    (ex.muscle_group ?? "").toLowerCase().includes(libSearch.toLowerCase()))
                  .slice(0, 60)
                  .map(ex => (
                    <button
                      key={ex.id}
                      onClick={() => addExerciseLive(ex)}
                      disabled={addingEx}
                      style={{ width: "100%", textAlign: "left", padding: "13px 12px", borderRadius: 10, border: "none", borderBottom: "1px solid #F4F7FA", background: "none", cursor: "pointer", opacity: addingEx ? 0.5 : 1 }}
                    >
                      <div style={{ fontSize: 15, fontWeight: 600, color: "#0D1827" }}>{ex.name}</div>
                      {ex.muscle_group && <div style={{ fontSize: 12, color: "#9CA3AF" }}>{ex.muscle_group}</div>}
                    </button>
                  ))
              )}
            </div>
          </div>
        </div>
      )}

      {historyEx && (
        <HistoryModal ex={historyEx} sessions={historySessions} loading={historyLoading} onClose={() => setHistoryEx(null)} />
      )}

      {/* Missing-numbers confirm */}
      {confirmFinish && (
        <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.5)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 110, padding: 20 }}>
          <div style={{ background: "#fff", borderRadius: 16, padding: 24, maxWidth: 340, width: "100%" }}>
            <div style={{ fontSize: 17, fontWeight: 800, color: "#0D1827", marginBottom: 8 }}>Missing numbers</div>
            <div style={{ fontSize: 14, color: "#6B7A8D", marginBottom: 20 }}>
              {missingSetCount} {missingSetCount === 1 ? "set doesn't" : "sets don't"} have reps or weight entered. The grey numbers are just suggestions — they aren't saved unless you type them in.
            </div>
            <div style={{ display: "flex", gap: 10 }}>
              <button onClick={() => setConfirmFinish(false)} style={{ flex: 1, padding: "12px", borderRadius: 10, background: "#2DC4B8", border: "none", fontWeight: 700, fontSize: 14, cursor: "pointer", color: "#fff" }}>Go Back & Fill In</button>
              <button onClick={finishSession} disabled={saving} style={{ flex: 1, padding: "12px", borderRadius: 10, background: "#F4F7FA", border: "1px solid #E2EAF0", fontWeight: 600, fontSize: 14, cursor: "pointer", color: "#6B7A8D" }}>Finish Anyway</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function HistoryModal({ ex, sessions, loading, onClose }: { ex: ExerciseRow; sessions: HistorySession[]; loading: boolean; onClose: () => void }) {
  return (
    <div style={{ position: "fixed", inset: 0, zIndex: 100, display: "flex", flexDirection: "column", justifyContent: "flex-end" }}>
      <div onClick={onClose} style={{ position: "absolute", inset: 0, background: "rgba(0,0,0,0.4)" }} />
      <div style={{ position: "relative", background: "#fff", borderRadius: "20px 20px 0 0", maxHeight: "75dvh", display: "flex", flexDirection: "column" }}>
        <div style={{ padding: "18px 20px 14px", borderBottom: "1px solid #F4F7FA", display: "flex", alignItems: "center", justifyContent: "space-between", flexShrink: 0 }}>
          <div>
            <div style={{ fontWeight: 800, fontSize: 16, color: "#0D1827" }}>{ex.name}</div>
            <div style={{ fontSize: 12, color: "#6B7A8D", marginTop: 2 }}>Weight history</div>
          </div>
          <button onClick={onClose} style={{ background: "#F4F7FA", border: "none", borderRadius: 8, padding: "8px 12px", cursor: "pointer", fontSize: 16, color: "#6B7A8D" }}>✕</button>
        </div>
        <div style={{ overflowY: "auto", padding: "14px 20px 32px", display: "flex", flexDirection: "column", gap: 14 }}>
          {/* An uploaded file plays inline; a YouTube demo needs the embed. This
              page used to render only the file, so library entries whose demo
              lives on YouTube showed no video at all. */}
          {ex.exercise_library?.video_url ? (
            <video src={ex.exercise_library.video_url} controls playsInline preload="metadata" style={{ width: "100%", maxHeight: 260, borderRadius: 12, background: "#000" }} />
          ) : getYouTubeId(ex.exercise_library?.youtube_url) ? (
            <div style={{ borderRadius: 12, overflow: "hidden", background: "#000", aspectRatio: "16/9" }}>
              <iframe
                src={`https://www.youtube.com/embed/${getYouTubeId(ex.exercise_library?.youtube_url)}`}
                style={{ width: "100%", height: "100%", border: "none" }}
                allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
                allowFullScreen
              />
            </div>
          ) : null}
          {(ex.exercise_library?.instructions || ex.notes) && (
            <div style={{ background: "#F8FAFB", borderRadius: 12, padding: "12px 14px", fontSize: 14, color: "#6B7A8D", whiteSpace: "pre-wrap" }}>
              {[ex.exercise_library?.instructions, ex.notes].filter(Boolean).join("\n\n")}
            </div>
          )}
          {loading ? (
            <div style={{ textAlign: "center", padding: 32, color: "#6B7A8D" }}>Loading…</div>
          ) : sessions.length === 0 ? (
            <div style={{ textAlign: "center", padding: 32, color: "#9CA3AF", fontSize: 14 }}>No previous logs for this exercise.</div>
          ) : sessions.map((s, i) => {
            const date = new Date(s.date);
            const dateStr = date.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" });
            const isUnilateral = s.sets.some(r => r.side === "left" || r.side === "right");
            return (
              <div key={i} style={{ background: "#F8FAFB", borderRadius: 12, padding: "12px 14px" }}>
                <div style={{ fontSize: 12, fontWeight: 700, color: "#6B7A8D", marginBottom: 10 }}>{dateStr}</div>
                {isUnilateral ? (
                  [...new Set(s.sets.map(r => r.set_number))].sort((a, b) => a - b).map(setNum => {
                    const left = s.sets.find(r => r.set_number === setNum && r.side === "left");
                    const right = s.sets.find(r => r.set_number === setNum && r.side === "right");
                    return (
                      <div key={setNum} style={{ display: "flex", alignItems: "center", gap: 12, padding: "5px 0", borderBottom: "1px solid #F0F0F0" }}>
                        <div style={{ width: 22, height: 22, borderRadius: "50%", background: "#EBF4FF", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 11, fontWeight: 700, color: "#1B68B4", flexShrink: 0 }}>{setNum}</div>
                        <div style={{ fontSize: 13, color: "#0D1827" }}>
                          L: {left?.reps_completed ?? "—"} reps{left?.weight_lbs ? ` × ${left.weight_lbs} lbs` : ""}
                          <span style={{ color: "#D1D5DB", marginInline: 8 }}>|</span>
                          R: {right?.reps_completed ?? "—"} reps{right?.weight_lbs ? ` × ${right.weight_lbs} lbs` : ""}
                        </div>
                      </div>
                    );
                  })
                ) : s.sets.map((r, j) => (
                  <div key={j} style={{ display: "flex", alignItems: "center", gap: 12, padding: "5px 0", borderBottom: j < s.sets.length - 1 ? "1px solid #F0F0F0" : "none" }}>
                    <div style={{ width: 22, height: 22, borderRadius: "50%", background: "#EBF9F8", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 11, fontWeight: 700, color: "#2DC4B8", flexShrink: 0 }}>{r.set_number}</div>
                    <div style={{ flex: 1, display: "flex", gap: 16 }}>
                      {r.weight_lbs != null && r.weight_lbs > 0 && <span style={{ fontSize: 14, fontWeight: 700, color: "#0D1827" }}>{r.weight_lbs} <span style={{ fontWeight: 400, color: "#6B7A8D", fontSize: 12 }}>lbs</span></span>}
                      {r.reps_completed != null && <span style={{ fontSize: 14, fontWeight: 700, color: "#0D1827" }}>{r.reps_completed} <span style={{ fontWeight: 400, color: "#6B7A8D", fontSize: 12 }}>reps</span></span>}
                    </div>
                  </div>
                ))}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

function inputStyle(done: boolean, filled = false): React.CSSProperties {
  return {
    width: "100%", padding: "10px 8px", borderRadius: 8, fontSize: 15, outline: "none",
    textAlign: "center", color: "#0D1827", fontWeight: done || filled ? 700 : 600,
    // Empty fields are dashed and pale, so a greyed placeholder never reads as a logged value
    borderWidth: 1.5,
    borderStyle: done || filled ? "solid" : "dashed",
    borderColor: done ? "#6EE7B7" : filled ? "#1B68B4" : "#CBD5E1",
    background: done ? "#F0FDF4" : filled ? "#fff" : "#FBFCFD",
  };
}
const cfgInp: React.CSSProperties = {
  width: "100%", padding: "8px 10px", borderRadius: 8, border: "1px solid #E2EAF0",
  background: "#fff", fontSize: 14, color: "#0D1827", outline: "none",
};
const colHdr: React.CSSProperties = { fontSize: 10, fontWeight: 700, color: "#9CA3AF", textTransform: "uppercase", letterSpacing: 0.5, textAlign: "center" };
const btnTeal: React.CSSProperties = { padding: "15px 20px", borderRadius: 12, background: "#2DC4B8", color: "#fff", fontWeight: 700, fontSize: 15, border: "none", cursor: "pointer" };
const btnGray: React.CSSProperties = { padding: "15px 20px", borderRadius: 12, background: "#F4F7FA", color: "#6B7A8D", fontWeight: 600, fontSize: 15, border: "1px solid #E2EAF0", cursor: "pointer" };
