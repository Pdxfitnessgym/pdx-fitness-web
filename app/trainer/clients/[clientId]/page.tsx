import { createClient } from "@/lib/supabase/server";
import { currentProgramWeek } from "@/lib/program-week";
import { GYM_TZ, gymToday, gymWeekRange } from "@/lib/time";
import { redirect } from "next/navigation";
import { assignProgram, inviteClient, assignWorkoutToClient, unassignWorkoutFromClient, deleteWorkout, updateProgramStartDate, createAdHocWorkout, toggleClientGroup, removeProgramFromClient, removeClientFromRoster, deleteClientAccount } from "@/app/actions/clients";
import Link from "next/link";
import { SessionsPanel } from "@/app/components/SessionsPanel";
import { ClientNotesEditor } from "@/app/components/ClientNotesEditor";
import { WorkoutLogCards } from "@/app/components/WorkoutLogCards";
import { ProgramSelect } from "@/app/components/ProgramSelect";
import { addGoalForClient, deleteGoalForClient, toggleGoalComplete, addHabitForClient, removeHabitForClient } from "@/app/actions/goals-habits";
import { HomeLink } from "@/app/components/HomeLink";
import { LineChart, ComplianceGrid } from "@/app/components/InsightsCharts";
import { MonthlyRecap } from "@/app/components/MonthlyRecap";

const TABS = [
  { key: "overview", label: "Overview" },
  { key: "workouts", label: "Workouts" },
  { key: "progress", label: "Progress" },
  { key: "goals", label: "Goals" },
  { key: "habits", label: "Habits" },
  { key: "notes", label: "Notes" },
];

type StandaloneWorkout = { id: string; name: string; category: string | null; est_duration_mins: number | null; exercises?: { count: number }[] };

const DIFF_COLORS: Record<string, string> = {
  weight: "#1B68B4",
  body_fat: "#2DC4B8",
  strength: "#F59E0B",
  custom: "#6366F1",
};

export default async function ClientDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ clientId: string }>;
  searchParams: Promise<Record<string, string>>;
}) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) redirect("/login");

  const { data: trainerProfile } = await supabase.from("profiles").select("role, is_admin").eq("id", user.id).single();
  if (trainerProfile && trainerProfile.role !== "trainer") redirect("/client");

  const { clientId } = await params;
  const sp = await searchParams;
  const tab = sp.tab ?? "overview";

  const { data: client } = await supabase
    .from("profiles")
    .select("id, full_name, email, trainer_id, sessions_purchased, client_notes, is_placeholder, membership")
    .eq("id", clientId)
    .single();

  // Self-guided members belong to the gym rather than one trainer, so any trainer may view them
  const isSelfGuided = (client as unknown as { membership?: string } | null)?.membership === "self_guided";
  const isAdmin = (trainerProfile as unknown as { is_admin?: boolean } | null)?.is_admin === true;
  if (!client || (!isSelfGuided && !isAdmin && client.trainer_id !== user.id)) redirect("/trainer/clients");

  // Always fetch for header stats
  const [{ count: logCount }, { data: activeProgram }] = await Promise.all([
    supabase.from("workout_logs").select("*", { count: "exact", head: true }).eq("client_id", clientId),
    supabase.from("client_programs").select("id, start_date, program_id, programs(name, duration_weeks)").eq("client_id", clientId).eq("is_active", true).maybeSingle(),
  ]);

  // Tab-specific data
  let programs = null, trainingSessions = null, completedCount = 0;
  let standaloneWorkouts: StandaloneWorkout[] = [];
  let assignedWorkouts: StandaloneWorkout[] = [];
  let workoutLogs = null;
  let progressLogs: { id: string; logged_at: string; weight_lbs: number | null; body_fat_pct: number | null; notes: string | null; photo_url: string | null }[] | null = null;
  let prs: { exercise_name: string; best_weight: number; best_reps: string | null }[] = [];
  let goals = null;
  let habits = null;
  let habitLogs: { habit_id: string; logged_date: string }[] | null = null;
  let dailySteps: { logged_date: string; steps: number; source: string }[] = [];
  let compliance: { label: string; days: boolean[] }[] = [];
  let weekLabel = "";
  let myGroups: { id: string; name: string; emoji: string | null }[] = [];
  let clientGroupIds: string[] = [];

  if (tab === "overview") {
    const [p, ts, sw, aw, gr, gm, cc] = await Promise.all([
      supabase.from("programs").select("id, name, duration_weeks").eq("trainer_id", user.id).order("name"),
      supabase.from("training_sessions").select("id, scheduled_at, status, notes").eq("client_id", clientId).order("scheduled_at", { ascending: false }).limit(20),
      supabase.from("workouts").select("id, name, category, est_duration_mins").eq("trainer_id", user.id).eq("is_standalone", true).eq("is_private", false).order("name"),
      supabase.from("client_workout_assignments").select("workout_id, workouts(id, name, category, est_duration_mins, exercises(count))").eq("client_id", clientId).order("assigned_at", { ascending: false }),
      supabase.from("groups").select("id, name, emoji").order("name"),
      supabase.from("group_members").select("group_id").eq("user_id", clientId),
      // Counted separately: the list above stops at 20
      supabase.from("training_sessions").select("*", { count: "exact", head: true }).eq("client_id", clientId).eq("status", "completed"),
    ]);
    myGroups = gr.data ?? [];
    clientGroupIds = (gm.data ?? []).map((m: { group_id: string }) => m.group_id);
    programs = p.data;
    trainingSessions = ts.data ?? [];
    completedCount = cc.count ?? 0;
    standaloneWorkouts = sw.data ?? [];
    assignedWorkouts = ((aw.data ?? []) as unknown as { workout_id: string; workouts: StandaloneWorkout | StandaloneWorkout[] }[])
      .map(r => (Array.isArray(r.workouts) ? r.workouts[0] : r.workouts))
      .filter((w): w is StandaloneWorkout => Boolean(w));
  }

  if (tab === "workouts") {
    const { data } = await supabase
      .from("workout_logs")
      .select(`
        id, completed_at, created_at, notes, rpe, logged_by,
        workouts(name),
        set_logs(id, exercise_id, set_number, weight_lbs, reps_completed, side, exercises(name))
      `)
      .eq("client_id", clientId)
      .order("created_at", { ascending: false })
      .limit(50);
    workoutLogs = data;
  }

  if (tab === "progress") {
    const [plRes, setRes, dmRes] = await Promise.all([
      supabase.from("progress_logs").select("id, logged_at, weight_lbs, body_fat_pct, notes, photo_url").eq("client_id", clientId).order("logged_at", { ascending: false }).limit(50),
      supabase.from("set_logs").select("weight_lbs, reps_completed, created_at, exercises(name)").eq("client_id", clientId).not("weight_lbs", "is", null).order("weight_lbs", { ascending: false }),
      supabase.from("daily_metrics").select("logged_date, steps, source").eq("client_id", clientId).not("steps", "is", null).order("logged_date", { ascending: false }).limit(30),
    ]);
    progressLogs = plRes.data;
    dailySteps = (dmRes.data ?? []) as { logged_date: string; steps: number; source: string }[];

    // Compliance for the current Mon–Sun week
    // Mon–Sun in the gym's calendar. Built from the server's clock the week
    // flipped over on Sunday evening, and an evening session landed in the next
    // day's column.
    const week = gymWeekRange();
    const dayIndex = (gymDay: string) => week.days.indexOf(gymDay);

    // Nutrition sits out of the grid until meal logging is ready — the working
    // food_logs query is in commit c6f336d when it's time to put it back.
    const [wl, hl] = await Promise.all([
      supabase.from("workout_logs").select("completed_at").eq("client_id", clientId)
        .not("completed_at", "is", null).gte("completed_at", week.start).lt("completed_at", week.end),
      supabase.from("habit_logs").select("logged_date").eq("client_id", clientId)
        .gte("logged_date", week.days[0]).lte("logged_date", week.days[6]),
    ]);

    const mark = (gymDays: string[]) => {
      const days = [false, false, false, false, false, false, false];
      for (const gd of gymDays) {
        const i = dayIndex(gd);
        if (i >= 0) days[i] = true;
      }
      return days;
    };

    compliance = [
      { label: "Workouts", days: mark((wl.data ?? []).map(r => gymToday(new Date(r.completed_at as string)))) },
      { label: "Habits", days: mark((hl.data ?? []).map(r => r.logged_date as string)) },
    ];
    const f = (day: string) =>
      new Date(`${day}T12:00:00Z`).toLocaleDateString("en-US", { timeZone: "UTC", day: "numeric", month: "short" });
    weekLabel = `${f(week.days[0])} – ${f(week.days[6])}`;

    const best: Record<string, typeof prs[0]> = {};
    for (const row of setRes.data ?? []) {
      const name = (row.exercises as unknown as { name: string } | null)?.name;
      if (!name) continue;
      const w = row.weight_lbs as number;
      if (!best[name] || w > best[name].best_weight) {
        best[name] = { exercise_name: name, best_weight: w, best_reps: row.reps_completed };
      }
    }
    prs = Object.values(best).sort((a, b) => b.best_weight - a.best_weight);
  }

  if (tab === "goals") {
    const [goalsRes, plRes, setRes] = await Promise.all([
      supabase.from("goals").select("id, type, title, start_value, target_value, exercise_name, target_date, completed").eq("client_id", clientId).order("created_at", { ascending: false }),
      supabase.from("progress_logs").select("id, logged_at, weight_lbs, body_fat_pct, notes, photo_url").eq("client_id", clientId).order("logged_at", { ascending: false }).limit(50),
      supabase.from("set_logs").select("weight_lbs, reps_completed, created_at, exercises(name)").eq("client_id", clientId).not("weight_lbs", "is", null).order("weight_lbs", { ascending: false }),
    ]);
    goals = goalsRes.data;
    progressLogs = plRes.data;
    const best: Record<string, typeof prs[0]> = {};
    for (const row of setRes.data ?? []) {
      const name = (row.exercises as unknown as { name: string } | null)?.name;
      if (!name) continue;
      const w = row.weight_lbs as number;
      if (!best[name] || w > best[name].best_weight) {
        best[name] = { exercise_name: name, best_weight: w, best_reps: row.reps_completed };
      }
    }
    prs = Object.values(best).sort((a, b) => b.best_weight - a.best_weight);
  }

  if (tab === "habits") {
    const { data: hData } = await supabase.from("habits").select("id, name, emoji, is_active").eq("client_id", clientId).eq("is_active", true).order("created_at");
    habits = hData;

    if (hData && hData.length > 0) {
      const thirtyAgo = new Date();
      thirtyAgo.setDate(thirtyAgo.getDate() - 30);
      const { data: hlData } = await supabase.from("habit_logs").select("habit_id, logged_date").eq("client_id", clientId).gte("logged_date", thirtyAgo.toISOString().split("T")[0]);
      habitLogs = hlData;
    }
  }

  // Only counted when the delete confirmation is open — it's an extra round trip
  let deleteImpact: { workouts: number; sets: number; progress: number; sessions: number } | null = null;
  if (sp.confirm_delete) {
    const [wl, sl, pl, ts] = await Promise.all([
      supabase.from("workout_logs").select("*", { count: "exact", head: true }).eq("client_id", clientId),
      supabase.from("set_logs").select("*", { count: "exact", head: true }).eq("client_id", clientId),
      supabase.from("progress_logs").select("*", { count: "exact", head: true }).eq("client_id", clientId),
      supabase.from("training_sessions").select("*", { count: "exact", head: true }).eq("client_id", clientId),
    ]);
    deleteImpact = {
      workouts: wl.count ?? 0, sets: sl.count ?? 0,
      progress: pl.count ?? 0, sessions: ts.count ?? 0,
    };
  }

  const today = gymToday();
  const isPlaceholder = (client as unknown as { is_placeholder: boolean }).is_placeholder;
  const prog = activeProgram?.programs as unknown as { name: string; duration_weeks: number } | null;
  const currentWeek = activeProgram
    ? currentProgramWeek(activeProgram.start_date as string, prog?.duration_weeks ?? 99)
    : null;

  // Habit streak calculation
  function calcStreak(habitId: string): { streak: number; doneToday: boolean } {
    if (!habitLogs) return { streak: 0, doneToday: false };
    const dates = new Set(habitLogs.filter((l: { habit_id: string }) => l.habit_id === habitId).map((l: { logged_date: string }) => l.logged_date));
    const doneToday = dates.has(today);
    let streak = 0;
    const check = new Date(`${today}T12:00:00Z`);
    if (!doneToday) check.setUTCDate(check.getUTCDate() - 1);
    while (streak < 31) {
      const d = check.toISOString().slice(0, 10);
      if (!dates.has(d)) break;
      streak++;
      check.setUTCDate(check.getUTCDate() - 1);
    }
    return { streak, doneToday };
  }

  // Goal progress
  function goalProgress(goal: { type: string; start_value: number | null; target_value: number | null; exercise_name: string | null }): number | null {
    if (goal.type === "custom" || goal.target_value == null) return null;
    let current: number | null = null;
    if (goal.type === "weight") current = progressLogs?.find((l: { weight_lbs: number | null }) => l.weight_lbs != null)?.weight_lbs ?? null;
    if (goal.type === "body_fat") current = progressLogs?.find((l: { body_fat_pct: number | null }) => l.body_fat_pct != null)?.body_fat_pct ?? null;
    if (goal.type === "strength") current = prs.find(p => p.exercise_name === goal.exercise_name)?.best_weight ?? null;
    if (current == null) return null;
    const start = goal.start_value ?? 0;
    return Math.min(100, Math.max(0, ((current - start) / (goal.target_value - start)) * 100));
  }

  return (
    <div style={{ minHeight: "100dvh", background: "#F4F7FA", paddingBottom: 40 }}>
      {/* Header */}
      <div style={{ background: "#fff", borderBottom: "1px solid #E2EAF0", padding: "20px 20px 0" }}>
        <div style={{ maxWidth: 640, margin: "0 auto" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <Link href="/trainer/clients" style={{ fontSize: 13, color: "#6B7A8D", textDecoration: "none" }}>← Clients</Link><HomeLink role="trainer" />
          </div>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginTop: 4, marginBottom: 12 }}>
            <div>
              <div style={{ fontSize: 22, fontWeight: 800, color: "#1B68B4" }}>{client.full_name}</div>
              {isPlaceholder
                ? <div style={{ fontSize: 13, color: "#B45309", fontWeight: 600 }}>Not invited yet</div>
                : <div style={{ fontSize: 13, color: "#6B7A8D" }}>{client.email}</div>}
            </div>
            <div style={{ textAlign: "right" }}>
              <div style={{ fontSize: 22, fontWeight: 800, color: "#0D1827" }}>{logCount ?? 0}</div>
              <div style={{ fontSize: 11, color: "#6B7A8D" }}>workouts</div>
            </div>
          </div>

          {/* Program badge */}
          {prog && currentWeek && (
            <div style={{ display: "inline-flex", alignItems: "center", gap: 6, background: "#EFF6FF", borderRadius: 20, padding: "4px 12px", marginBottom: 12 }}>
              <span style={{ fontSize: 11, fontWeight: 700, color: "#1B68B4" }}>📋 {prog.name} · Wk {currentWeek}/{prog.duration_weeks}</span>
            </div>
          )}

          {/* Tabs */}
          <div style={{ display: "flex", overflowX: "auto" }}>
            {TABS.map(t => (
              <Link
                key={t.key}
                href={`/trainer/clients/${clientId}?tab=${t.key}`}
                style={{
                  padding: "10px 16px",
                  fontSize: 14,
                  fontWeight: 700,
                  color: tab === t.key ? "#1B68B4" : "#6B7A8D",
                  borderBottom: tab === t.key ? "2px solid #1B68B4" : "2px solid transparent",
                  textDecoration: "none",
                  whiteSpace: "nowrap",
                  flexShrink: 0,
                }}
              >
                {t.label}
              </Link>
            ))}
          </div>
        </div>
      </div>

      <div style={{ maxWidth: 640, margin: "0 auto", padding: "20px", display: "flex", flexDirection: "column", gap: 14 }}>
        {sp.assigned && (
          <div style={{ background: "#D1FAE5", color: "#065F46", borderRadius: 10, padding: "12px 16px", fontSize: 14, fontWeight: 600 }}>
            ✓ Program assigned successfully
          </div>
        )}

        {sp.deleted && (
          <div style={{ background: "#D1FAE5", color: "#065F46", borderRadius: 10, padding: "12px 16px", fontSize: 14, fontWeight: 600 }}>
            ✓ Session deleted
          </div>
        )}

        {sp.error === "not_allowed" && (
          <div style={{ background: "#FEE2E2", color: "#991B1B", borderRadius: 10, padding: "12px 16px", fontSize: 14, fontWeight: 600 }}>
            Couldn&apos;t delete that session — you don&apos;t have permission to remove this client&apos;s logs.
          </div>
        )}

        {sp.error === "delete_failed" && (
          <div style={{ background: "#FEE2E2", color: "#991B1B", borderRadius: 10, padding: "12px 16px", fontSize: 14, fontWeight: 600 }}>
            Couldn&apos;t delete that session — the database rejected it. Nothing was removed.
          </div>
        )}

        {isSelfGuided && (
          <div style={{ background: "#EBF9F8", border: "1px solid #A7F3D0", borderRadius: 10, padding: "12px 16px", fontSize: 13, color: "#0F766E" }}>
            🏋️ Self-guided member — on a gym program, not 1:1 coaching. Progress is view-only here.
          </div>
        )}

        {sp.removed && (
          <div style={{ background: "#D1FAE5", color: "#065F46", borderRadius: 10, padding: "12px 16px", fontSize: 14, fontWeight: 600 }}>
            ✓ Program removed — their logged history is kept.
          </div>
        )}

        {sp.workout_assigned && (
          <div style={{ background: "#D1FAE5", color: "#065F46", borderRadius: 10, padding: "12px 16px", fontSize: 14, fontWeight: 600 }}>
            ✓ Workout added for this client
          </div>
        )}
        {sp.error === "assign_failed" && (
          <div style={{ background: "#FEE2E2", color: "#991B1B", borderRadius: 10, padding: "12px 16px", fontSize: 14, fontWeight: 600 }}>
            Couldn&apos;t add that workout. Try again.
          </div>
        )}

        {sp.invited === "1" && (
          <div style={{ background: "#D1FAE5", color: "#065F46", borderRadius: 10, padding: "12px 16px", fontSize: 14, fontWeight: 600 }}>
            ✓ Invite sent — they can now set a password and log in.
          </div>
        )}
        {sp.invited === "nomail" && (
          <div style={{ background: "#FEF3C7", color: "#92400E", borderRadius: 10, padding: "12px 16px", fontSize: 14, fontWeight: 600 }}>
            Email saved, but the invite email failed to send. Ask them to use “Forgot password?” on the login page.
          </div>
        )}
        {sp.error === "email_taken" && (
          <div style={{ background: "#FEE2E2", color: "#991B1B", borderRadius: 10, padding: "12px 16px", fontSize: 14, fontWeight: 600 }}>
            That email is already used by another account.
          </div>
        )}
        {sp.error === "workout_has_logs" && (
          <div style={{ background: "#FEF3C7", color: "#92400E", borderRadius: 10, padding: "12px 16px", fontSize: 14, fontWeight: 600 }}>
            That workout has logged sessions, so it wasn&apos;t deleted — removing it would wipe that history. Use Remove to take it off this client instead.
          </div>
        )}
        {sp.error === "workout_delete_failed" && (
          <div style={{ background: "#FEE2E2", color: "#991B1B", borderRadius: 10, padding: "12px 16px", fontSize: 14, fontWeight: 600 }}>
            Couldn&apos;t delete that workout — it belongs to another trainer.
          </div>
        )}
        {(sp.error === "invite_failed" || sp.error === "not_invitable") && (
          <div style={{ background: "#FEE2E2", color: "#991B1B", borderRadius: 10, padding: "12px 16px", fontSize: 14, fontWeight: 600 }}>
            Couldn&apos;t send that invite. Try again.
          </div>
        )}

        {/* Not-yet-invited client: build their plan now, invite when ready */}
        {isPlaceholder && (
          <div style={{ background: "#FFFBEB", border: "1.5px solid #FCD34D", borderRadius: 14, padding: 18 }}>
            <div style={{ fontSize: 15, fontWeight: 800, color: "#92400E", marginBottom: 4 }}>🔒 Not invited yet</div>
            <div style={{ fontSize: 13, color: "#B45309", marginBottom: 14 }}>
              You can build programs and workouts for {client.full_name} now. They receive nothing and can&apos;t log in until you send an invite below.
            </div>
            <form action={inviteClient} style={{ display: "flex", gap: 10 }}>
              <input type="hidden" name="client_id" value={clientId} />
              <input
                name="email"
                type="email"
                required
                placeholder="client@email.com"
                style={{ flex: 1, padding: "12px 14px", borderRadius: 10, border: "1px solid #FCD34D", background: "#fff", fontSize: 15, color: "#0D1827", outline: "none" }}
              />
              <button type="submit" style={{ padding: "12px 18px", borderRadius: 10, background: "#F59E0B", color: "#fff", fontWeight: 700, fontSize: 15, border: "none", cursor: "pointer", whiteSpace: "nowrap" }}>
                Send Invite
              </button>
            </form>
          </div>
        )}

        {/* ── OVERVIEW TAB ── */}
        {tab === "overview" && (
          <>
            {/* Groups */}
            {!isSelfGuided && (
              <div style={card}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 4 }}>
                  <div style={{ fontSize: 15, fontWeight: 700, color: "#0D1827" }}>Groups</div>
                  <Link href="/trainer/groups" style={{ fontSize: 12, color: "#2DC4B8", fontWeight: 600, textDecoration: "none" }}>Manage groups →</Link>
                </div>
                <div style={{ fontSize: 13, color: "#6B7A8D", marginBottom: 12 }}>
                  Tap to add or remove {client.full_name?.split(" ")[0] ?? "them"}. Groups let you target announcements.
                </div>
                {myGroups.length === 0 ? (
                  <div style={{ color: "#9CA3AF", fontSize: 14 }}>
                    No groups yet. <Link href="/trainer/groups" style={{ color: "#2DC4B8" }}>Create one →</Link>
                  </div>
                ) : (
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                    {myGroups.map(g => {
                      const isMember = clientGroupIds.includes(g.id);
                      return (
                        <form key={g.id} action={toggleClientGroup}>
                          <input type="hidden" name="client_id" value={clientId} />
                          <input type="hidden" name="group_id" value={g.id} />
                          <input type="hidden" name="is_member" value={isMember ? "true" : "false"} />
                          <button type="submit" style={{
                            padding: "8px 14px", borderRadius: 20, cursor: "pointer", fontSize: 13, fontWeight: 700,
                            border: `1.5px solid ${isMember ? "#2DC4B8" : "#E2EAF0"}`,
                            background: isMember ? "#2DC4B8" : "#fff",
                            color: isMember ? "#fff" : "#6B7A8D",
                          }}>
                            {isMember ? "✓ " : "+ "}{g.emoji ?? "👥"} {g.name}
                          </button>
                        </form>
                      );
                    })}
                  </div>
                )}
              </div>
            )}

            {/* Active Program */}
            <div style={card}>
              <div style={sectionLabel}>Active Program</div>
              {activeProgram ? (
                <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 12 }}>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontWeight: 700, fontSize: 17, color: "#0D1827" }}>{prog?.name}</div>
                    <div style={{ fontSize: 13, color: "#6B7A8D", marginTop: 4 }}>
                      Started {activeProgram.start_date} · {prog?.duration_weeks} weeks · Week {currentWeek}
                    </div>
                    {/* Start date drives which week they're on, so it has to be correctable */}
                    <form action={updateProgramStartDate} style={{ display: "flex", gap: 8, alignItems: "center", marginTop: 10 }}>
                      <input type="hidden" name="client_id" value={clientId} />
                      <input type="hidden" name="client_program_id" value={activeProgram.id} />
                      <input
                        type="date"
                        name="start_date"
                        defaultValue={activeProgram.start_date as string}
                        style={{ ...inputSt, flex: 1, padding: "9px 10px", fontSize: 14 }}
                      />
                      <button type="submit" style={{ padding: "9px 14px", borderRadius: 8, border: "none", background: "#1B68B4", color: "#fff", fontWeight: 700, fontSize: 13, cursor: "pointer", whiteSpace: "nowrap" }}>
                        Update start
                      </button>
                    </form>
                    <Link href={`/trainer/programs/${activeProgram.program_id}`} style={{ display: "inline-block", marginTop: 8, fontSize: 13, fontWeight: 700, color: "#1B68B4", textDecoration: "none" }}>
                      ✏️ Edit program name &amp; length →
                    </Link>
                  </div>
                  <form action={removeProgramFromClient}>
                    <input type="hidden" name="client_id" value={clientId} />
                    <button type="submit" title="Take them off this program" style={{ padding: "8px 14px", borderRadius: 8, border: "1px solid #E2EAF0", background: "#fff", color: "#6B7A8D", fontWeight: 700, fontSize: 13, cursor: "pointer", whiteSpace: "nowrap", flexShrink: 0 }}>
                      Remove
                    </button>
                  </form>
                </div>
              ) : (
                <div style={{ color: "#9CA3AF", fontSize: 14 }}>No program assigned</div>
              )}
            </div>

            {/* Assign/Switch Program */}
            <div style={card}>
              <div style={{ fontSize: 15, fontWeight: 700, color: "#0D1827", marginBottom: 14 }}>
                {activeProgram ? "Switch Program" : "Assign Program"}
              </div>
              {programs && programs.length > 0 ? (
                <form action={assignProgram} style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                  <input type="hidden" name="client_id" value={clientId} />
                  <ProgramSelect programs={programs} />
                  <div>
                    <label style={{ display: "block", fontSize: 13, fontWeight: 600, color: "#0D1827", marginBottom: 6 }}>Start Date</label>
                    <input type="date" name="start_date" required defaultValue={today} style={inputSt} />
                  </div>
                  <button type="submit" style={btnSt}>Assign Program →</button>
                </form>
              ) : (
                <div style={{ color: "#9CA3AF", fontSize: 14 }}>
                  No programs yet. <Link href="/trainer/programs/new" style={{ color: "#2DC4B8" }}>Create one →</Link>
                </div>
              )}
            </div>

            {/* Individual workouts — no program required */}
            {!isSelfGuided && <div style={card}>
              <div style={{ fontSize: 15, fontWeight: 700, color: "#0D1827", marginBottom: 4 }}>Individual Workouts</div>
              <div style={{ fontSize: 13, color: "#6B7A8D", marginBottom: 14 }}>
                Give {client.full_name} a single workout without assigning a whole program.
              </div>

              {/* Build a one-off workout live during the session */}
              <form action={createAdHocWorkout} style={{ display: "flex", gap: 8, marginBottom: 14 }}>
                <input type="hidden" name="client_id" value={clientId} />
                <input
                  name="name"
                  placeholder={`Today's session with ${client.full_name?.split(" ")[0] ?? "client"}`}
                  style={{ ...inputSt, flex: 1 }}
                />
                <button type="submit" style={{ padding: "13px 18px", borderRadius: 10, background: "#1B68B4", color: "#fff", fontWeight: 700, fontSize: 15, border: "none", cursor: "pointer", whiteSpace: "nowrap" }}>
                  ▶ Start
                </button>
              </form>
              <div style={{ fontSize: 12, color: "#9CA3AF", marginTop: -8, marginBottom: 14 }}>
                Starts an empty workout you build as you go — add each exercise and log it on the spot.
              </div>

              {assignedWorkouts.length > 0 && (
                <div style={{ display: "flex", flexDirection: "column", gap: 8, marginBottom: 14 }}>
                  {assignedWorkouts.map(w => (
                    <div key={w.id} style={{ display: "flex", alignItems: "center", gap: 10, background: "#F8FAFB", border: "1px solid #E2EAF0", borderRadius: 10, padding: "10px 12px" }}>
                      <span style={{ fontSize: 18 }}>⚡</span>
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div style={{ fontSize: 14, fontWeight: 700, color: "#0D1827" }}>{w.name}</div>
                        {(() => {
                          const n = w.exercises?.[0]?.count ?? 0;
                          const bits = [
                            n > 0 ? `${n} exercise${n === 1 ? "" : "s"}` : "Empty — nothing added yet",
                            w.category,
                            w.est_duration_mins ? `~${w.est_duration_mins} min` : null,
                          ].filter(Boolean);
                          return (
                            <div style={{ fontSize: 12, color: n > 0 ? "#6B7A8D" : "#D97706", fontWeight: n > 0 ? 400 : 600 }}>
                              {bits.join(" · ")}
                            </div>
                          );
                        })()}
                      </div>
                      <Link
                        href={`/trainer/clients/${clientId}/log-workout?workout=${w.id}`}
                        style={{ padding: "8px 14px", borderRadius: 8, background: "#1B68B4", color: "#fff", fontWeight: 700, fontSize: 13, textDecoration: "none", whiteSpace: "nowrap", flexShrink: 0 }}
                      >
                        ▶ Start
                      </Link>
                      <form action={unassignWorkoutFromClient}>
                        <input type="hidden" name="client_id" value={clientId} />
                        <input type="hidden" name="workout_id" value={w.id} />
                        <button type="submit" title="Take it off this client — the workout itself is kept" style={{ background: "none", border: "none", cursor: "pointer", color: "#6B7A8D", fontSize: 12, fontWeight: 600, padding: 4, whiteSpace: "nowrap" }}>Remove</button>
                      </form>
                      <form action={deleteWorkout}>
                        <input type="hidden" name="client_id" value={clientId} />
                        <input type="hidden" name="workout_id" value={w.id} />
                        <button type="submit" title="Delete this workout entirely" style={{ background: "none", border: "none", cursor: "pointer", color: "#DC2626", fontSize: 12, fontWeight: 600, padding: 4, whiteSpace: "nowrap" }}>Delete</button>
                      </form>
                    </div>
                  ))}
                </div>
              )}

              {standaloneWorkouts.filter(w => !assignedWorkouts.some(a => a.id === w.id)).length > 0 ? (
                <form action={assignWorkoutToClient} style={{ display: "flex", gap: 8 }}>
                  <input type="hidden" name="client_id" value={clientId} />
                  <select name="workout_id" required style={{ ...inputSt, flex: 1 }}>
                    <option value="">Add a workout…</option>
                    {standaloneWorkouts
                      .filter(w => !assignedWorkouts.some(a => a.id === w.id))
                      .map(w => <option key={w.id} value={w.id}>{w.name}</option>)}
                  </select>
                  <button type="submit" style={{ padding: "13px 18px", borderRadius: 10, background: "#2DC4B8", color: "#fff", fontWeight: 700, fontSize: 15, border: "none", cursor: "pointer", whiteSpace: "nowrap" }}>
                    Add
                  </button>
                </form>
              ) : (
                <div style={{ color: "#9CA3AF", fontSize: 14 }}>
                  {standaloneWorkouts.length === 0
                    ? <>No on-demand workouts yet. <Link href="/trainer/workouts/new" style={{ color: "#2DC4B8" }}>Create one →</Link></>
                    : "All your on-demand workouts are already assigned."}
                </div>
              )}
            </div>}

            {/* Sessions */}
            {!isSelfGuided && <SessionsPanel
              clientId={clientId}
              sessionsPurchased={(client as unknown as { sessions_purchased: number }).sessions_purchased ?? 0}
              completedCount={completedCount}
              sessions={(trainingSessions ?? []) as { id: string; scheduled_at: string; status: "scheduled" | "completed" | "no_show" | "rescheduled"; notes: string | null }[]}
            />}
          </>
        )}

        {/* ── WORKOUTS TAB ── */}
        {tab === "workouts" && (
          <>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <div style={{ fontSize: 13, color: "#6B7A8D" }}>{logCount ?? 0} sessions logged</div>
              <Link
                href={`/trainer/clients/${clientId}/log-workout`}
                style={{ padding: "10px 16px", borderRadius: 10, background: "#2DC4B8", color: "#fff", fontWeight: 700, fontSize: 14, textDecoration: "none" }}
              >
                + Log Workout
              </Link>
            </div>

            {/* Build a one-off workout live during the session */}
            <div style={card}>
              <div style={{ fontSize: 15, fontWeight: 700, color: "#0D1827", marginBottom: 4 }}>Start a Live Workout</div>
              <div style={{ fontSize: 13, color: "#6B7A8D", marginBottom: 14 }}>
                Build it as you go — add each exercise and log it on the spot.
              </div>
              <form action={createAdHocWorkout} style={{ display: "flex", gap: 8 }}>
                <input type="hidden" name="client_id" value={clientId} />
                <input
                  name="name"
                  placeholder={`Today's session with ${client.full_name?.split(" ")[0] ?? "client"}`}
                  style={{ ...inputSt, flex: 1 }}
                />
                <button type="submit" style={{ padding: "13px 18px", borderRadius: 10, background: "#1B68B4", color: "#fff", fontWeight: 700, fontSize: 15, border: "none", cursor: "pointer", whiteSpace: "nowrap" }}>
                  ▶ Start
                </button>
              </form>
            </div>

            <WorkoutLogCards logs={(workoutLogs ?? []) as any} clientId={clientId} />
          </>
        )}

        {/* ── PROGRESS TAB ── */}
        {tab === "progress" && (
          <>
            {/* Weekly compliance */}
            <MonthlyRecap clientId={clientId} clientName={client.full_name ?? "this client"} />

            <ComplianceGrid title="Weekly Compliance" rangeLabel={weekLabel} rows={compliance} />

            {/* Body weight trend, with a 7-point rolling average */}
            {(() => {
              const wl = (progressLogs ?? [])
                .filter(l => l.weight_lbs != null)
                .slice()
                .reverse()
                .map(l => ({
                  label: new Date(l.logged_at + "T12:00:00").toLocaleDateString("en-US", { month: "short", day: "numeric" }),
                  value: l.weight_lbs as number,
                }));
              if (wl.length < 2) return null;
              const rolling = wl.map((p, i) => {
                const win = wl.slice(Math.max(0, i - 6), i + 1);
                return { label: p.label, value: Math.round((win.reduce((a, q) => a + q.value, 0) / win.length) * 10) / 10 };
              });
              return (
                <LineChart
                  title="Body Weight"
                  series={wl}
                  seriesLabel="Body weight"
                  overlay={rolling}
                  overlayLabel="Rolling avg"
                  unit=" lbs"
                />
              );
            })()}

            {/* Steps */}
            {dailySteps.length >= 2 && (
              <LineChart
                title="Steps"
                series={[...dailySteps].reverse().map(r => ({
                  label: new Date(r.logged_date + "T12:00:00").toLocaleDateString("en-US", { month: "short", day: "numeric" }),
                  value: r.steps,
                }))}
                seriesLabel="Steps"
                averageLine
              />
            )}

            {/* Steps summary while there's too little for a chart */}
            {dailySteps.length === 1 && (
              <div style={card}>
                <div style={{ fontSize: 12, color: "#6B7A8D", marginBottom: 6 }}>👟 Steps</div>
                <div style={{ display: "flex", alignItems: "baseline", gap: 8 }}>
                  <div style={{ fontSize: 24, fontWeight: 800, color: "#0D1827" }}>{dailySteps[0].steps.toLocaleString()}</div>
                  <div style={{ fontSize: 12, color: "#6B7A8D" }}>
                    on {new Date(dailySteps[0].logged_date + "T12:00:00").toLocaleDateString("en-US", { month: "short", day: "numeric" })}
                  </div>
                </div>
              </div>
            )}

            {/* Latest snapshot */}
            {progressLogs && progressLogs.length > 0 && (() => {
              const latest = progressLogs[0] as any;
              const prev = progressLogs[1] as any;
              return (
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
                  <div style={card}>
                    <div style={{ fontSize: 12, color: "#6B7A8D", marginBottom: 6 }}>Body Weight</div>
                    <div style={{ fontSize: 24, fontWeight: 800, color: "#0D1827" }}>
                      {latest.weight_lbs != null ? `${latest.weight_lbs} lbs` : "—"}
                    </div>
                    {latest.weight_lbs != null && prev?.weight_lbs != null && (
                      <div style={{ fontSize: 12, fontWeight: 700, marginTop: 4, color: latest.weight_lbs < prev.weight_lbs ? "#2DC4B8" : "#F59E0B" }}>
                        {latest.weight_lbs > prev.weight_lbs ? "↑" : "↓"} {Math.abs(latest.weight_lbs - prev.weight_lbs).toFixed(1)} from last
                      </div>
                    )}
                  </div>
                  <div style={card}>
                    <div style={{ fontSize: 12, color: "#6B7A8D", marginBottom: 6 }}>Body Fat</div>
                    <div style={{ fontSize: 24, fontWeight: 800, color: "#0D1827" }}>
                      {latest.body_fat_pct != null ? `${latest.body_fat_pct}%` : "—"}
                    </div>
                    {latest.body_fat_pct != null && prev?.body_fat_pct != null && (
                      <div style={{ fontSize: 12, fontWeight: 700, marginTop: 4, color: latest.body_fat_pct < prev.body_fat_pct ? "#2DC4B8" : "#F59E0B" }}>
                        {latest.body_fat_pct > prev.body_fat_pct ? "↑" : "↓"} {Math.abs(latest.body_fat_pct - prev.body_fat_pct).toFixed(1)} from last
                      </div>
                    )}
                  </div>
                </div>
              );
            })()}

            {/* Progress photos */}
            {progressLogs && progressLogs.some((l: any) => l.photo_url) && (
              <div style={card}>
                <div style={sectionLabel}>Progress Photos</div>
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                  {(progressLogs as any[]).filter(l => l.photo_url).map((l: any) => (
                    <div key={l.id}>
                      <img src={l.photo_url} alt="" style={{ width: 80, height: 80, objectFit: "cover", borderRadius: 10 }} />
                      <div style={{ fontSize: 10, color: "#9CA3AF", textAlign: "center", marginTop: 3 }}>
                        {new Date(l.logged_at + "T12:00:00").toLocaleDateString("en-US", { month: "short", day: "numeric" })}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* History */}
            {progressLogs && progressLogs.length > 0 ? (
              <div style={card}>
                <div style={sectionLabel}>History</div>
                <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                  {(progressLogs as any[]).map((log, i) => {
                    const prev = (progressLogs as any[])[i + 1];
                    const wDiff = log.weight_lbs != null && prev?.weight_lbs != null ? (log.weight_lbs - prev.weight_lbs).toFixed(1) : null;
                    const bDiff = log.body_fat_pct != null && prev?.body_fat_pct != null ? (log.body_fat_pct - prev.body_fat_pct).toFixed(1) : null;
                    return (
                      <div key={log.id} style={{ borderBottom: "1px solid #F4F7FA", paddingBottom: 10, display: "flex", justifyContent: "space-between", alignItems: "flex-start" }}>
                        <div>
                          <div style={{ fontSize: 13, fontWeight: 700, color: "#1B68B4", marginBottom: 6 }}>
                            {new Date(log.logged_at + "T12:00:00").toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" })}
                          </div>
                          <div style={{ display: "flex", gap: 16 }}>
                            {log.weight_lbs != null && (
                              <div style={{ display: "flex", alignItems: "baseline", gap: 4 }}>
                                <span style={{ fontSize: 18, fontWeight: 700, color: "#0D1827" }}>{log.weight_lbs}</span>
                                <span style={{ fontSize: 12, color: "#6B7A8D" }}>lbs</span>
                                {wDiff && Math.abs(parseFloat(wDiff)) >= 0.1 && (
                                  <span style={{ fontSize: 11, fontWeight: 700, color: parseFloat(wDiff) < 0 ? "#2DC4B8" : "#F59E0B" }}>
                                    {parseFloat(wDiff) > 0 ? "+" : ""}{wDiff}
                                  </span>
                                )}
                              </div>
                            )}
                            {log.body_fat_pct != null && (
                              <div style={{ display: "flex", alignItems: "baseline", gap: 4 }}>
                                <span style={{ fontSize: 18, fontWeight: 700, color: "#0D1827" }}>{log.body_fat_pct}</span>
                                <span style={{ fontSize: 12, color: "#6B7A8D" }}>%</span>
                                {bDiff && Math.abs(parseFloat(bDiff)) >= 0.1 && (
                                  <span style={{ fontSize: 11, fontWeight: 700, color: parseFloat(bDiff) < 0 ? "#2DC4B8" : "#F59E0B" }}>
                                    {parseFloat(bDiff) > 0 ? "+" : ""}{bDiff}
                                  </span>
                                )}
                              </div>
                            )}
                          </div>
                          {log.notes && <div style={{ fontSize: 12, color: "#6B7A8D", marginTop: 4 }}>{log.notes}</div>}
                        </div>
                        {log.photo_url && (
                          <img src={log.photo_url} alt="" style={{ width: 56, height: 56, objectFit: "cover", borderRadius: 8, flexShrink: 0 }} />
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            ) : (
              <EmptyState icon="📊" text="No progress logged yet" />
            )}

            {/* PRs */}
            {prs.length > 0 && (
              <div style={card}>
                <div style={sectionLabel}>Personal Records</div>
                <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  {prs.slice(0, 10).map(pr => (
                    <div key={pr.exercise_name} style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                      <div style={{ fontSize: 14, fontWeight: 600, color: "#0D1827" }}>{pr.exercise_name}</div>
                      <div style={{ textAlign: "right" }}>
                        <span style={{ fontSize: 18, fontWeight: 800, color: "#1B68B4" }}>{pr.best_weight}</span>
                        <span style={{ fontSize: 12, color: "#6B7A8D" }}> lbs</span>
                        {pr.best_reps && <span style={{ fontSize: 12, color: "#9CA3AF" }}> × {pr.best_reps}</span>}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </>
        )}

        {/* ── GOALS TAB ── */}
        {tab === "goals" && (
          <>
            {!isSelfGuided && <div style={card}>
              <div style={{ fontSize: 15, fontWeight: 700, color: "#0D1827", marginBottom: 14 }}>Set a Goal</div>
              {sp.error === "no_title" && (
                <div style={{ background: "#FEE2E2", color: "#991B1B", borderRadius: 8, padding: "10px 14px", marginBottom: 12, fontSize: 14 }}>Give the goal a title.</div>
              )}
              <form action={addGoalForClient} style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                <input type="hidden" name="client_id" value={clientId} />
                <input name="title" required placeholder="e.g. Squat 225 lbs" style={inputSt} />
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
                  <select name="type" style={inputSt} defaultValue="custom">
                    <option value="custom">Custom</option>
                    <option value="weight">Body Weight</option>
                    <option value="body_fat">Body Fat</option>
                    <option value="strength">Strength</option>
                  </select>
                  <input name="target_value" type="number" step="0.1" placeholder="Target (optional)" style={inputSt} />
                </div>
                <input name="exercise_name" placeholder="Exercise name (strength goals)" style={inputSt} />
                <div>
                  <label style={{ display: "block", fontSize: 13, fontWeight: 600, color: "#0D1827", marginBottom: 6 }}>Target date (optional)</label>
                  <input name="target_date" type="date" style={inputSt} />
                </div>
                <button type="submit" style={btnSt}>Add Goal →</button>
              </form>
            </div>}

            {goals && goals.length > 0 ? (
              <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                {(goals as any[]).map(goal => {
                  const pct = goalProgress(goal);
                  const days = goal.target_date ? Math.ceil((new Date(goal.target_date).getTime() - Date.now()) / 86400000) : null;
                  return (
                    <div key={goal.id} style={{ ...card, opacity: goal.completed ? 0.75 : 1, border: `1px solid ${goal.completed ? "#A7F3D0" : "#E2EAF0"}` }}>
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 8 }}>
                        <div style={{ flex: 1 }}>
                          <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 4 }}>
                            <span style={{ fontSize: 11, fontWeight: 700, color: DIFF_COLORS[goal.type] ?? "#6B7A8D", background: (DIFF_COLORS[goal.type] ?? "#6B7A8D") + "18", padding: "2px 8px", borderRadius: 6, textTransform: "capitalize" }}>
                              {goal.type === "body_fat" ? "Body Fat" : goal.type}
                            </span>
                            {goal.completed && <span style={{ fontSize: 11, color: "#059669", fontWeight: 700 }}>✓ Complete</span>}
                          </div>
                          <div style={{ fontSize: 15, fontWeight: 700, color: "#0D1827", textDecoration: goal.completed ? "line-through" : "none" }}>{goal.title}</div>
                          {days != null && (
                            <div style={{ fontSize: 12, color: days < 0 ? "#F59E0B" : "#6B7A8D", marginTop: 4 }}>
                              {days < 0 ? `${Math.abs(days)}d overdue` : days === 0 ? "Due today" : `${days}d left`}
                            </div>
                          )}
                        </div>
                        {goal.target_value != null && goal.type !== "custom" && (
                          <div style={{ textAlign: "right", flexShrink: 0 }}>
                            <div style={{ fontSize: 18, fontWeight: 800, color: "#1B68B4" }}>{goal.target_value}</div>
                            <div style={{ fontSize: 11, color: "#6B7A8D" }}>target</div>
                          </div>
                        )}
                      </div>
                      {pct != null && (
                        <div style={{ marginTop: 10 }}>
                          <div style={{ display: "flex", justifyContent: "space-between", fontSize: 11, color: "#6B7A8D", marginBottom: 4 }}>
                            <span>Progress</span><span>{Math.round(pct)}%</span>
                          </div>
                          <div style={{ height: 6, background: "#E2EAF0", borderRadius: 99 }}>
                            <div style={{ height: "100%", width: `${pct}%`, background: "#2DC4B8", borderRadius: 99 }} />
                          </div>
                        </div>
                      )}
                      <div style={{ display: "flex", gap: 8, marginTop: 12 }}>
                        <form action={toggleGoalComplete} style={{ flex: 1 }}>
                          <input type="hidden" name="client_id" value={clientId} />
                          <input type="hidden" name="goal_id" value={goal.id} />
                          <input type="hidden" name="completed" value={goal.completed ? "false" : "true"} />
                          <button type="submit" style={{ width: "100%", padding: "9px", borderRadius: 8, border: "none", cursor: "pointer", fontSize: 13, fontWeight: 700, background: goal.completed ? "#F4F7FA" : "#D1FAE5", color: goal.completed ? "#6B7A8D" : "#065F46" }}>
                            {goal.completed ? "Reopen" : "✓ Mark Complete"}
                          </button>
                        </form>
                        <form action={deleteGoalForClient}>
                          <input type="hidden" name="client_id" value={clientId} />
                          <input type="hidden" name="goal_id" value={goal.id} />
                          <button type="submit" style={{ padding: "9px 14px", borderRadius: 8, border: "none", cursor: "pointer", fontSize: 13, fontWeight: 700, background: "#FEE2E2", color: "#991B1B" }}>Delete</button>
                        </form>
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : (
              <EmptyState icon="🎯" text="Client hasn't set any goals yet" />
            )}
          </>
        )}

        {/* ── NOTES TAB ── */}
        {tab === "notes" && (
          <>
            <ClientNotesEditor clientId={clientId} initialNotes={(client as any).client_notes ?? ""} />

            {/* Danger zone */}
            <div style={{ ...card, borderColor: "#FCA5A5", marginTop: 8 }}>
              <div style={{ fontSize: 15, fontWeight: 700, color: "#991B1B", marginBottom: 4 }}>Remove this client</div>
              <div style={{ fontSize: 13, color: "#6B7A8D", marginBottom: 14 }}>
                Two different things — pick carefully.
              </div>

              <form action={removeClientFromRoster} style={{ marginBottom: 10 }}>
                <input type="hidden" name="client_id" value={clientId} />
                <button type="submit" style={{ width: "100%", padding: "12px", borderRadius: 10, background: "#fff", border: "1px solid #E2EAF0", color: "#0D1827", fontWeight: 700, fontSize: 14, cursor: "pointer" }}>
                  Remove from my clients
                </button>
                <div style={{ fontSize: 12, color: "#9CA3AF", marginTop: 6 }}>
                  Keeps their account and all their data. They go back to New Signups and can be reassigned.
                </div>
              </form>

              {sp.confirm_delete ? (
                <div style={{ background: "#FEE2E2", border: "1px solid #FCA5A5", borderRadius: 10, padding: "14px", marginTop: 14 }}>
                  <div style={{ fontSize: 14, fontWeight: 800, color: "#991B1B", marginBottom: 8 }}>
                    ⚠️ Permanently delete {client.full_name}?
                  </div>
                  <div style={{ fontSize: 13, color: "#991B1B", lineHeight: 1.6, marginBottom: 14 }}>
                    This erases their account and everything in it — they will be signed out and cannot log in again. This cannot be undone.
                    {deleteImpact && (
                      <>
                        <br /><br />
                        Deleting now destroys <strong>{deleteImpact.workouts} logged workouts</strong>, <strong>{deleteImpact.sets} recorded sets</strong>, {deleteImpact.progress} progress entries and {deleteImpact.sessions} training sessions, plus their goals, habits, messages and posts.
                      </>
                    )}
                  </div>
                  <div style={{ display: "flex", gap: 10 }}>
                    <Link href={`/trainer/clients/${clientId}?tab=notes`} style={{ flex: 1, textAlign: "center", padding: "12px", borderRadius: 10, background: "#fff", border: "1px solid #E2EAF0", color: "#0D1827", fontWeight: 700, fontSize: 14, textDecoration: "none" }}>
                      Cancel
                    </Link>
                    <form action={deleteClientAccount} style={{ flex: 1 }}>
                      <input type="hidden" name="client_id" value={clientId} />
                      <button type="submit" style={{ width: "100%", padding: "12px", borderRadius: 10, background: "#DC2626", border: "none", color: "#fff", fontWeight: 700, fontSize: 14, cursor: "pointer" }}>
                        Delete forever
                      </button>
                    </form>
                  </div>
                </div>
              ) : (
                <Link href={`/trainer/clients/${clientId}?tab=notes&confirm_delete=1`} style={{ display: "block", textAlign: "center", padding: "12px", borderRadius: 10, background: "#FEE2E2", color: "#991B1B", fontWeight: 700, fontSize: 14, textDecoration: "none", marginTop: 4 }}>
                  Delete account permanently
                </Link>
              )}
            </div>
          </>
        )}

        {/* ── HABITS TAB ── */}
        {tab === "habits" && (
          <>
            {!isSelfGuided && <div style={card}>
              <div style={{ fontSize: 15, fontWeight: 700, color: "#0D1827", marginBottom: 14 }}>Add a Habit</div>
              {sp.error === "no_name" && (
                <div style={{ background: "#FEE2E2", color: "#991B1B", borderRadius: 8, padding: "10px 14px", marginBottom: 12, fontSize: 14 }}>Give the habit a name.</div>
              )}
              <form action={addHabitForClient} style={{ display: "flex", gap: 8 }}>
                <input type="hidden" name="client_id" value={clientId} />
                <input name="emoji" defaultValue="✅" maxLength={2} style={{ ...inputSt, width: 64, textAlign: "center", flexShrink: 0 }} />
                <input name="name" required placeholder="e.g. Drink 3L water" style={{ ...inputSt, flex: 1 }} />
                <button type="submit" style={{ padding: "13px 18px", borderRadius: 10, background: "#2DC4B8", color: "#fff", fontWeight: 700, fontSize: 15, border: "none", cursor: "pointer", whiteSpace: "nowrap" }}>Add</button>
              </form>
            </div>}

            {habits && habits.length > 0 ? (
              <>
                {(() => {
                  const done = (habits as any[]).filter(h => calcStreak(h.id).doneToday).length;
                  const all = habits.length;
                  return (
                    <div style={{ ...card, background: done === all ? "linear-gradient(135deg, #2DC4B8, #1B68B4)" : "#fff" }}>
                      <div style={{ fontSize: 14, fontWeight: 700, color: done === all ? "#fff" : "#0D1827", marginBottom: 8 }}>
                        {done === all ? `All ${all} habits done today 🎉` : `Today — ${done}/${all} complete`}
                      </div>
                      <div style={{ height: 6, background: done === all ? "rgba(255,255,255,0.3)" : "#E2EAF0", borderRadius: 99 }}>
                        <div style={{ height: "100%", width: `${(done / all) * 100}%`, background: done === all ? "#fff" : "#2DC4B8", borderRadius: 99 }} />
                      </div>
                    </div>
                  );
                })()}
                <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  {(habits as any[]).map(h => {
                    const { streak, doneToday } = calcStreak(h.id);
                    return (
                      <div key={h.id} style={{ ...card, display: "flex", alignItems: "center", gap: 12, border: `1.5px solid ${doneToday ? "#A7F3D0" : "#E2EAF0"}` }}>
                        <div style={{ width: 28, height: 28, borderRadius: 8, border: `2px solid ${doneToday ? "#2DC4B8" : "#D1D5DB"}`, background: doneToday ? "#2DC4B8" : "transparent", display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
                          {doneToday && <span style={{ color: "#fff", fontSize: 14 }}>✓</span>}
                        </div>
                        <div style={{ fontSize: 22, flexShrink: 0 }}>{h.emoji}</div>
                        <div style={{ flex: 1 }}>
                          <div style={{ fontSize: 14, fontWeight: 700, color: doneToday ? "#6B7A8D" : "#0D1827", textDecoration: doneToday ? "line-through" : "none" }}>{h.name}</div>
                          {streak > 0 && <div style={{ fontSize: 12, color: "#F59E0B", fontWeight: 700 }}>🔥 {streak} day streak</div>}
                        </div>
                        <div style={{ fontSize: 12, color: doneToday ? "#059669" : "#9CA3AF", fontWeight: 700 }}>
                          {doneToday ? "Done" : "Not yet"}
                        </div>
                        <form action={removeHabitForClient}>
                          <input type="hidden" name="client_id" value={clientId} />
                          <input type="hidden" name="habit_id" value={h.id} />
                          <button type="submit" title="Remove habit" style={{ background: "none", border: "none", cursor: "pointer", color: "#9CA3AF", fontSize: 15, padding: 4 }}>✕</button>
                        </form>
                      </div>
                    );
                  })}
                </div>
              </>
            ) : (
              <EmptyState icon="🌱" text="Client hasn't added any habits yet" />
            )}
          </>
        )}
      </div>
    </div>
  );
}

function EmptyState({ icon, text }: { icon: string; text: string }) {
  return (
    <div style={{ background: "#fff", borderRadius: 14, padding: "48px 24px", border: "1px solid #E2EAF0", textAlign: "center" }}>
      <div style={{ fontSize: 40, marginBottom: 10 }}>{icon}</div>
      <div style={{ fontWeight: 600, color: "#0D1827" }}>{text}</div>
    </div>
  );
}

const card: React.CSSProperties = { background: "#fff", borderRadius: 14, padding: 18, border: "1px solid #E2EAF0" };
const sectionLabel: React.CSSProperties = { fontSize: 11, fontWeight: 700, color: "#9CA3AF", textTransform: "uppercase", letterSpacing: 0.5, marginBottom: 12 };
const inputSt: React.CSSProperties = { width: "100%", padding: "13px 14px", borderRadius: 10, border: "1px solid #E2EAF0", background: "#F4F7FA", fontSize: 15, color: "#0D1827", outline: "none" };
const btnSt: React.CSSProperties = { padding: "14px", borderRadius: 12, background: "#2DC4B8", color: "#fff", fontWeight: 700, fontSize: 16, border: "none", cursor: "pointer" };
