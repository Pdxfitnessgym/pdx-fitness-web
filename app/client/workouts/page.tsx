import { createClient } from "@/lib/supabase/server";
import { redirect } from "next/navigation";
import Link from "next/link";
import { ClientBottomNav } from "@/app/components/ClientBottomNav";
import { CalendarSyncCard } from "@/app/components/CalendarSyncCard";
import { CancelWorkoutButton } from "@/app/components/CancelWorkoutButton";
import { formatGymDate, gymDayOfMonth, gymMonthRange, gymToday, gymYearMonth } from "@/lib/time";
import { activeWeekFor, currentProgramWeek, hasGuideContent, type WeekGuide } from "@/lib/program-week";


const DIFF_COLOR: Record<string, string> = {
  beginner: "#10B981",
  intermediate: "#F59E0B",
  advanced: "#EF4444",
};

type WorkoutRow = {
  id: string;
  name: string;
  day_of_week: number;
  week_number: number;
  exercises: { count: number }[];
};

type StandaloneWorkout = {
  id: string;
  name: string;
  description: string | null;
  difficulty: string | null;
  est_duration_mins: number | null;
  category: string | null;
  exercises: { count: number }[];
};

function estMins(exs: { count: number }[]) {
  const count = exs?.[0]?.count ?? 0;
  return Math.round(count * 3.5);
}

export default async function ClientWorkoutsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string>>;
}) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) redirect("/login");

  const { data: profile } = await supabase
    .from("profiles")
    .select("role, trainer_id")
    .eq("id", user.id)
    .single();
  if (profile && profile.role !== "client") redirect("/trainer");

  const sp = await searchParams;
  const isCalendar = sp.view === "calendar";

  if (isCalendar) {
    return <CalendarView clientId={user.id} month={sp.month} />;
  }

  // Program + workouts assigned to this client specifically. The gym-wide
  // standalone library is deliberately not shown — a client sees only what was
  // built or assigned for them.
  const [cpResult, assignedResult] = await Promise.all([
    supabase
      .from("client_programs")
      .select("id, start_date, programs(id, name, duration_weeks)")
      .eq("client_id", user.id)
      .eq("is_active", true)
      .maybeSingle(),
    supabase
      .from("client_workout_assignments")
      .select("workout_id, workouts(id, name, description, difficulty, est_duration_mins, category, exercises(count))")
      .eq("client_id", user.id)
      .order("assigned_at", { ascending: false }),
  ]);

  const cp = cpResult.data;
  // Supabase returns related rows as an array, so workouts is StandaloneWorkout[]
  const standaloneWorkouts = ((assignedResult.data ?? []) as unknown as { workout_id: string; workouts: StandaloneWorkout[] }[])
    .map(r => (Array.isArray(r.workouts) ? r.workouts[0] : r.workouts))
    .filter((w): w is StandaloneWorkout => Boolean(w));

  // Nothing built for them yet
  if (!cp && standaloneWorkouts.length === 0) {
    return (
      <div style={{ minHeight: "100dvh", background: "#F4F7FA", paddingBottom: 80 }}>
        <div style={{ background: "#fff", borderBottom: "1px solid #E2EAF0", padding: "20px 20px 16px" }}>
          <div style={{ maxWidth: 640, margin: "0 auto" }}>
            <Link href="/client" style={{ fontSize: 13, color: "#6B7A8D", textDecoration: "none" }}>← Home</Link>
            <div style={{ fontSize: 22, fontWeight: 800, color: "#1B68B4", marginTop: 4 }}>Workouts</div>
          </div>
        </div>
        <div style={{ maxWidth: 640, margin: "0 auto", padding: 32, textAlign: "center" }}>
          <div style={{ fontSize: 40, marginBottom: 12 }}>⚡</div>
          <div style={{ fontWeight: 700, color: "#0D1827", marginBottom: 6 }}>No program assigned yet</div>
          <div style={{ fontSize: 14, color: "#6B7A8D", marginBottom: 20 }}>Your trainer will assign a program soon.</div>
          <Link
            href="/client/workouts/browse"
            style={{ display: "inline-flex", alignItems: "center", gap: 8, background: "#2DC4B8", color: "#fff", borderRadius: 12, padding: "14px 20px", fontSize: 15, fontWeight: 700, textDecoration: "none" }}
          >
            ⚡ Find a workout to do
          </Link>
        </div>
        <ClientBottomNav />
      </div>
    );
  }

  // No program, but workouts were assigned to them directly
  if (!cp) {
    return (
      <div style={{ minHeight: "100dvh", background: "#F4F7FA", paddingBottom: 80 }}>
        <div style={{ background: "#fff", borderBottom: "1px solid #E2EAF0", padding: "20px 20px 16px" }}>
          <div style={{ maxWidth: 640, margin: "0 auto" }}>
            <Link href="/client" style={{ fontSize: 13, color: "#6B7A8D", textDecoration: "none" }}>← Home</Link>
            <div style={{ fontSize: 22, fontWeight: 800, color: "#1B68B4", marginTop: 4 }}>Workouts</div>
            <ViewToggle active="list" />
          </div>
        </div>
        <div style={{ maxWidth: 640, margin: "0 auto", padding: "16px" }}>
          <StartButton />
          <div style={{ fontSize: 12, fontWeight: 700, color: "#6B7A8D", textTransform: "uppercase", letterSpacing: 0.5, marginBottom: 12 }}>
            Your Saved Workouts
          </div>
          <OnDemandGrid workouts={standaloneWorkouts} />
        </div>
        <ClientBottomNav />
      </div>
    );
  }

  const program = cp.programs as unknown as { id: string; name: string; duration_weeks: number } | null;

  const { data: workouts } = await supabase
    .from("workouts")
    .select("id, name, day_of_week, week_number, exercises(count)")
    .eq("program_id", (program as { id: string })?.id)
    .order("week_number")
    .order("day_of_week") as { data: WorkoutRow[] | null };

  // Sessions left unfinished, newest first. Only the calendar surfaced these
  // before, so work sat unsubmitted for weeks because nobody found it.
  const { data: openRows } = await supabase
    .from("workout_logs")
    .select("id, created_at, workout_id, workouts(name), set_logs(id)")
    .eq("client_id", user.id)
    .is("completed_at", null)
    .order("created_at", { ascending: false })
    .limit(20);

  const unfinished = ((openRows ?? []) as unknown as {
    id: string; created_at: string; workout_id: string | null;
    workouts: { name: string } | null; set_logs: { id: string }[];
  }[])
    .map(r => ({
      id: r.id,
      workoutId: r.workout_id,
      name: r.workouts?.name ?? "Workout",
      sets: (r.set_logs ?? []).length,
      startedAt: r.created_at,
    }))
    // An empty log is just a workout someone opened — nothing to come back to.
    .filter(r => r.sets > 0 && r.workoutId)
    .slice(0, 5);

  // The week guide — the one-pager for where they are in the program right now.
  const { data: weekGuides } = await supabase
    .from("program_weeks")
    .select("*")
    .eq("program_id", (program as { id: string })?.id)
    .order("week_number") as { data: WeekGuide[] | null };

  const guided = (weekGuides ?? []).filter(hasGuideContent);
  const currentWeek = currentProgramWeek(cp.start_date, program?.duration_weeks ?? 1);

  // Clients work one week at a time. Showing all twelve weeks at once made the
  // whole program look like today's to-do list.
  const activeWeek = activeWeekFor([...new Set((workouts ?? []).map(w => w.week_number))], currentWeek);
  const thisWeek = (workouts ?? []).filter(w => activeWeek == null || w.week_number === activeWeek);
  // Fall back to the last guide written before this week, so a client past the
  // written-up weeks still lands somewhere real.
  const guide =
    guided.find(g => g.week_number === currentWeek) ??
    [...guided].reverse().find(g => g.week_number < currentWeek) ??
    guided[0];

  return (
    <div style={{ minHeight: "100dvh", background: "#F4F7FA", paddingBottom: 80 }}>
      {/* Header */}
      <div style={{ background: "#fff", borderBottom: "1px solid #E2EAF0", padding: "16px 20px" }}>
        <div style={{ maxWidth: 640, margin: "0 auto" }}>
          <div style={{ display: "flex", justifyContent: "space-between" }}>
            <Link href="/client" style={{ fontSize: 13, color: "#6B7A8D", textDecoration: "none" }}>← Home</Link>
            <Link href="/client/workouts/history" style={{ fontSize: 13, color: "#2DC4B8", fontWeight: 600, textDecoration: "none" }}>History →</Link>
          </div>
          <div style={{ fontSize: 22, fontWeight: 800, color: "#1B68B4", marginTop: 4 }}>{program?.name}</div>
          <ViewToggle active="list" />
        </div>
      </div>

      <div style={{ maxWidth: 640, margin: "0 auto", padding: "16px", display: "flex", flexDirection: "column", gap: 10 }}>

        <StartButton />

        {guide && (
          <Link
            href={`/client/workouts/week/${guide.week_number}`}
            style={{ background: "#EBF9F8", borderRadius: 14, border: "1px solid #A7F3D0", padding: "14px 16px", textDecoration: "none", display: "flex", alignItems: "center", gap: 14 }}
          >
            <div style={{ width: 44, height: 44, borderRadius: 10, background: "#fff", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 20, flexShrink: 0 }}>📋</div>
            <div style={{ flex: 1 }}>
              <div style={{ fontWeight: 700, fontSize: 15, color: "#0F766E" }}>
                Week {guide.week_number} Guide{guide.title ? `: ${guide.title}` : ""}
              </div>
              <div style={{ fontSize: 13, color: "#0F766E", opacity: 0.8, marginTop: 2 }}>
                {guide.focus ?? "What this week is about and how it fits together"}
              </div>
            </div>
            <div style={{ color: "#0F766E", fontSize: 18 }}>›</div>
          </Link>
        )}

        {unfinished.length > 0 && (
          <div style={{ background: "#FFFBEB", border: "1.5px solid #FCD34D", borderRadius: 14, padding: "14px 16px" }}>
            <div style={{ fontSize: 14, fontWeight: 800, color: "#92400E", marginBottom: 2 }}>
              {unfinished.length === 1 ? "You have an unfinished workout" : `${unfinished.length} unfinished workouts`}
            </div>
            <div style={{ fontSize: 12, color: "#92400E", opacity: 0.85, marginBottom: 10 }}>
              Your sets are saved. Pick one up to change it or mark it done.
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: 7 }}>
              {unfinished.map(u => (
                // The Finish link and the Cancel button are siblings — a button
                // nested inside the link would swallow one of the two taps.
                <div
                  key={u.id}
                  style={{ background: "#fff", borderRadius: 10, border: "1px solid #FDE68A", padding: "11px 13px", display: "flex", alignItems: "center", gap: 11 }}
                >
                  <Link
                    href={`/client/workouts/${u.workoutId}?resume=${u.id}`}
                    style={{ flex: 1, minWidth: 0, textDecoration: "none", display: "flex", alignItems: "center", gap: 11 }}
                  >
                    <span style={{ fontSize: 17, flexShrink: 0 }}>⏳</span>
                    <span style={{ flex: 1, minWidth: 0 }}>
                      <span style={{ display: "block", fontSize: 14, fontWeight: 700, color: "#0D1827" }}>{u.name}</span>
                      <span style={{ display: "block", fontSize: 12, color: "#92400E" }}>
                        {formatGymDate(u.startedAt)} · {u.sets} set{u.sets === 1 ? "" : "s"} saved
                      </span>
                    </span>
                    <span style={{ fontSize: 13, fontWeight: 800, color: "#B45309", flexShrink: 0 }}>Finish →</span>
                  </Link>
                  <CancelWorkoutButton logId={u.id} sets={u.sets} />
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Program workouts — this week only */}
        {thisWeek.length > 0 && (
          <div style={{ fontSize: 12, fontWeight: 700, color: "#6B7A8D", textTransform: "uppercase", letterSpacing: 0.5, marginTop: 4 }}>
            Week {activeWeek ?? currentWeek}
          </div>
        )}
        {thisWeek.length > 0 ? (
          thisWeek.map(w => {
            const exCount = w.exercises?.[0]?.count ?? 0;
            const mins = estMins(w.exercises);
            return (
              <Link
                key={w.id}
                href={`/client/workouts/${w.id}`}
                style={{
                  background: "#fff",
                  borderRadius: 14,
                  border: "1px solid #E2EAF0",
                  textDecoration: "none",
                  display: "flex",
                  alignItems: "center",
                  gap: 14,
                  padding: "14px 16px",
                }}
              >
                <div style={{ width: 44, height: 44, borderRadius: 10, background: "#F4F7FA", display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0, fontSize: 20 }}>💪</div>
                <div style={{ flex: 1 }}>
                  <div style={{ fontWeight: 700, fontSize: 16, color: "#0D1827" }}>{w.name}</div>
                  <div style={{ fontSize: 13, color: "#6B7A8D", marginTop: 2 }}>
                    {exCount > 0 ? `${exCount} exercises · ~${mins} min` : "No exercises yet"}
                  </div>
                </div>
                <div style={{ color: "#9CA3AF", fontSize: 18 }}>›</div>
              </Link>
            );
          })
        ) : (
          <div style={{ textAlign: "center", padding: "48px 24px", background: "#fff", borderRadius: 14, border: "1px solid #E2EAF0" }}>
            <div style={{ fontSize: 36, marginBottom: 10 }}>📋</div>
            <div style={{ fontWeight: 600, color: "#0D1827", marginBottom: 4 }}>Nothing scheduled this week</div>
            <div style={{ fontSize: 14, color: "#6B7A8D" }}>Your trainer hasn&apos;t added workouts for week {currentWeek} yet.</div>
          </div>
        )}

        {/* On-Demand section */}
        {standaloneWorkouts.length > 0 && (
          <div style={{ marginTop: 8 }}>
            <div style={{ fontSize: 12, fontWeight: 700, color: "#6B7A8D", textTransform: "uppercase", letterSpacing: 0.5, marginBottom: 12 }}>
              Your Saved Workouts
            </div>
            <OnDemandGrid workouts={standaloneWorkouts} />
          </div>
        )}
      </div>
      <ClientBottomNav />
    </div>
  );
}

function StartButton() {
  return (
    <Link
      href="/client/workouts/browse"
      style={{
        display: "flex", alignItems: "center", justifyContent: "center", gap: 10,
        background: "#1B68B4", borderRadius: 14, padding: "16px 18px",
        textDecoration: "none", marginBottom: 6,
      }}
    >
      <span style={{ fontSize: 18 }}>▶</span>
      <div style={{ fontSize: 16, fontWeight: 800, color: "#fff" }}>Start a Workout</div>
    </Link>
  );
}

function OnDemandGrid({ workouts }: { workouts: StandaloneWorkout[] }) {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      {workouts.map(w => {
        const exCount = w.exercises?.[0]?.count ?? 0;
        return (
          <Link
            key={w.id}
            href={`/client/workouts/${w.id}`}
            style={{ background: "#fff", borderRadius: 14, padding: "14px 16px", border: "1px solid #E2EAF0", textDecoration: "none", display: "flex", alignItems: "center", gap: 14 }}
          >
            <div style={{ width: 44, height: 44, borderRadius: 10, background: "#F4F7FA", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 22, flexShrink: 0 }}>
              ⚡
            </div>
            <div style={{ flex: 1 }}>
              <div style={{ fontWeight: 700, fontSize: 15, color: "#0D1827" }}>{w.name}</div>
              <div style={{ display: "flex", gap: 8, marginTop: 3, flexWrap: "wrap", alignItems: "center" }}>
                {exCount > 0 && <span style={{ fontSize: 12, color: "#6B7A8D" }}>{exCount} exercises</span>}
                {w.est_duration_mins && <span style={{ fontSize: 12, color: "#6B7A8D" }}>~{w.est_duration_mins} min</span>}
                {w.difficulty && (
                  <span style={{ fontSize: 11, fontWeight: 700, color: DIFF_COLOR[w.difficulty] ?? "#6B7A8D", background: (DIFF_COLOR[w.difficulty] ?? "#6B7A8D") + "18", padding: "1px 7px", borderRadius: 5, textTransform: "capitalize" }}>
                    {w.difficulty}
                  </span>
                )}
                {w.category && <span style={{ fontSize: 12, color: "#9CA3AF" }}>{w.category}</span>}
              </div>
            </div>
            <div style={{ color: "#9CA3AF", fontSize: 18 }}>›</div>
          </Link>
        );
      })}
    </div>
  );
}

function ViewToggle({ active }: { active: "list" | "calendar" }) {
  const base: React.CSSProperties = {
    padding: "5px 14px", borderRadius: 20, fontSize: 13, fontWeight: 700,
    textDecoration: "none", flexShrink: 0,
  };
  return (
    <div style={{ display: "flex", gap: 6, marginTop: 10 }}>
      <Link href="/client/workouts" style={{ ...base, background: active === "list" ? "#1B68B4" : "#F4F7FA", color: active === "list" ? "#fff" : "#6B7A8D" }}>List</Link>
      <Link href="/client/workouts?view=calendar" style={{ ...base, background: active === "calendar" ? "#1B68B4" : "#F4F7FA", color: active === "calendar" ? "#fff" : "#6B7A8D" }}>Calendar</Link>
    </div>
  );
}

const MONTH_NAMES = ["January","February","March","April","May","June","July","August","September","October","November","December"];
const DOW = ["S", "M", "T", "W", "T", "F", "S"];

// Calendar of workouts actually completed — program workouts no longer carry a
// schedule, so logged dates are the only real dates there are.
async function CalendarView({ clientId, month }: { clientId: string; month?: string }) {
  const supabase = await createClient();

  // Everything here is the gym's calendar, not the server's. This renders in
  // UTC, where a Tuesday-evening workout is already Wednesday.
  const nowGym = gymYearMonth();
  const parsed = month && /^\d{4}-\d{2}$/.test(month) ? month.split("-").map(Number) : null;
  const year = parsed ? parsed[0] : nowGym.year;
  const monthIdx = parsed ? parsed[1] - 1 : nowGym.monthIdx;

  const { start: monthStartIso, end: monthEndIso } = gymMonthRange(year, monthIdx);
  const monthStart = new Date(Date.UTC(year, monthIdx, 1));

  const [{ data: logs }, { data: openLogs }] = await Promise.all([
    supabase
      .from("workout_logs")
      .select("id, workout_id, completed_at, workouts(name)")
      .eq("client_id", clientId)
      .not("completed_at", "is", null)
      .gte("completed_at", monthStartIso)
      .lt("completed_at", monthEndIso)
      .order("completed_at"),
    // Sessions started but never finished — the work is saved, it just never
    // got marked done, so it counts for nothing until someone finishes it.
    supabase
      .from("workout_logs")
      .select("id, workout_id, created_at, workouts(name)")
      .eq("client_id", clientId)
      .is("completed_at", null)
      .gte("created_at", monthStartIso)
      .lt("created_at", monthEndIso)
      .order("created_at"),
  ]);

  // Only surface unfinished sessions that actually hold something
  const openIds = (openLogs ?? []).map(l => l.id);
  const { data: openSets } = openIds.length
    ? await supabase.from("set_logs").select("workout_log_id").in("workout_log_id", openIds)
    : { data: [] as { workout_log_id: string }[] };
  const setsPerLog = new Map<string, number>();
  for (const r of openSets ?? []) {
    setsPerLog.set(r.workout_log_id, (setsPerLog.get(r.workout_log_id) ?? 0) + 1);
  }

  type DayEntry = { name: string; logId: string; workoutId: string | null; done: boolean; sets: number };

  // Group by the gym's calendar day — this renders on the server in UTC, so an
  // evening workout would otherwise land on tomorrow's square.
  const byDay: Record<number, DayEntry[]> = {};
  const push = (iso: string, e: DayEntry) => {
    const day = gymDayOfMonth(iso);
    (byDay[day] ??= []).push(e);
  };
  for (const l of logs ?? []) {
    push(l.completed_at as string, {
      name: (l.workouts as unknown as { name: string } | null)?.name ?? "Workout",
      logId: l.id, workoutId: l.workout_id, done: true, sets: 0,
    });
  }
  for (const l of openLogs ?? []) {
    const sets = setsPerLog.get(l.id) ?? 0;
    if (sets === 0) continue;
    push(l.created_at as string, {
      name: (l.workouts as unknown as { name: string } | null)?.name ?? "Workout",
      logId: l.id, workoutId: l.workout_id, done: false, sets,
    });
  }

  const daysInMonth = new Date(Date.UTC(year, monthIdx + 1, 0)).getUTCDate();
  const firstDow = monthStart.getUTCDay();
  const isThisMonth = year === nowGym.year && monthIdx === nowGym.monthIdx;
  const todayDate = parseInt(gymToday().slice(-2), 10);

  const prev = new Date(Date.UTC(year, monthIdx - 1, 1));
  const next = new Date(Date.UTC(year, monthIdx + 1, 1));
  const fmt = (d: Date) => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
  const totalDone = Object.values(byDay).reduce((a, b) => a + b.length, 0);

  return (
    <div style={{ minHeight: "100dvh", background: "#F4F7FA", paddingBottom: 80 }}>
      <div style={{ background: "#fff", borderBottom: "1px solid #E2EAF0", padding: "16px 20px" }}>
        <div style={{ maxWidth: 640, margin: "0 auto" }}>
          <div style={{ display: "flex", justifyContent: "space-between" }}>
            <Link href="/client" style={{ fontSize: 13, color: "#6B7A8D", textDecoration: "none" }}>← Home</Link>
            <Link href="/client/workouts/history" style={{ fontSize: 13, color: "#2DC4B8", fontWeight: 600, textDecoration: "none" }}>History →</Link>
          </div>
          <div style={{ fontSize: 22, fontWeight: 800, color: "#1B68B4", marginTop: 4 }}>Workouts</div>
          <ViewToggle active="calendar" />
        </div>
      </div>

      <div style={{ maxWidth: 640, margin: "0 auto", padding: "16px" }}>
        {/* Month nav */}
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 12 }}>
          <Link href={`/client/workouts?view=calendar&month=${fmt(prev)}`} style={{ padding: "6px 12px", borderRadius: 8, background: "#fff", border: "1px solid #E2EAF0", color: "#6B7A8D", textDecoration: "none", fontSize: 16 }}>‹</Link>
          <div style={{ textAlign: "center" }}>
            <div style={{ fontSize: 16, fontWeight: 800, color: "#0D1827" }}>{MONTH_NAMES[monthIdx]} {year}</div>
            <div style={{ fontSize: 12, color: "#6B7A8D" }}>{totalDone} workout{totalDone !== 1 ? "s" : ""} completed</div>
          </div>
          <Link href={`/client/workouts?view=calendar&month=${fmt(next)}`} style={{ padding: "6px 12px", borderRadius: 8, background: "#fff", border: "1px solid #E2EAF0", color: "#6B7A8D", textDecoration: "none", fontSize: 16 }}>›</Link>
        </div>

        {/* Grid */}
        <div style={{ background: "#fff", borderRadius: 14, border: "1px solid #E2EAF0", padding: 12, marginBottom: 16 }}>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(7, 1fr)", gap: 4, marginBottom: 6 }}>
            {DOW.map((d, i) => (
              <div key={i} style={{ textAlign: "center", fontSize: 11, fontWeight: 700, color: "#9CA3AF" }}>{d}</div>
            ))}
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(7, 1fr)", gap: 4 }}>
            {Array.from({ length: firstDow }, (_, i) => <div key={`pad-${i}`} />)}
            {Array.from({ length: daysInMonth }, (_, i) => i + 1).map(day => {
              const entries = byDay[day];
              const anyDone = entries?.some(e => e.done);
              const anyOpen = entries?.some(e => !e.done);
              const isToday = isThisMonth && day === todayDate;
              return (
                <div key={day} style={{
                  aspectRatio: "1", borderRadius: 10, display: "flex", flexDirection: "column",
                  alignItems: "center", justifyContent: "center", gap: 2,
                  background: anyDone ? "#D1FAE5" : anyOpen ? "#FEF3C7" : isToday ? "#EBF4FF" : "#F8FAFB",
                  border: isToday ? "2px solid #1B68B4" : "1px solid transparent",
                }}>
                  <span style={{ fontSize: 13, fontWeight: entries || isToday ? 800 : 500, color: anyDone ? "#059669" : anyOpen ? "#B45309" : isToday ? "#1B68B4" : "#6B7A8D" }}>{day}</span>
                  {entries && (
                    <div style={{ display: "flex", gap: 2 }}>
                      {entries.slice(0, 3).map((e, i) => (
                        <div key={i} style={{ width: 5, height: 5, borderRadius: "50%", background: e.done ? "#10B981" : "#F59E0B" }} />
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>

        {/* This month's sessions — finished, and any still waiting to be */}
        {totalDone === 0 ? (
          <div style={{ background: "#fff", borderRadius: 14, border: "1px solid #E2EAF0", padding: "40px 24px", textAlign: "center" }}>
            <div style={{ fontSize: 36, marginBottom: 10 }}>📅</div>
            <div style={{ fontWeight: 600, color: "#0D1827", marginBottom: 4 }}>Nothing logged this month</div>
            <div style={{ fontSize: 14, color: "#6B7A8D" }}>Completed workouts will show up here.</div>
          </div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            {Object.keys(byDay).map(Number).sort((a, b) => b - a).map(day => {
              const entries = byDay[day];
              const anyDone = entries.some(e => e.done);
              return (
                <div key={day} style={{ background: "#fff", borderRadius: 12, border: "1px solid #E2EAF0", padding: "12px 14px", display: "flex", gap: 12, alignItems: "center" }}>
                  <div style={{ width: 40, height: 40, borderRadius: 10, background: anyDone ? "#D1FAE5" : "#FEF3C7", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
                    <span style={{ fontSize: 14, fontWeight: 800, color: anyDone ? "#059669" : "#B45309" }}>{day}</span>
                  </div>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    {entries.map((e, i) =>
                      e.done ? (
                        <Link
                          key={i}
                          href={`/client/workouts/history?log=${e.logId}`}
                          style={{ display: "flex", alignItems: "center", gap: 6, textDecoration: "none", marginTop: i === 0 ? 0 : 4 }}
                        >
                          <span style={{ fontSize: 14, fontWeight: 600, color: "#0D1827" }}>✓ {e.name}</span>
                          <span style={{ fontSize: 12, color: "#2DC4B8", fontWeight: 700 }}>view →</span>
                        </Link>
                      ) : (
                        <Link
                          key={i}
                          href={`/client/workouts/${e.workoutId}?resume=${e.logId}`}
                          style={{ display: "block", textDecoration: "none", marginTop: i === 0 ? 0 : 4 }}
                        >
                          <span style={{ display: "block", fontSize: 14, fontWeight: 700, color: "#B45309" }}>⏳ {e.name}</span>
                          <span style={{ display: "block", fontSize: 12, color: "#92400E" }}>
                            {e.sets} set{e.sets === 1 ? "" : "s"} saved · tap to finish it →
                          </span>
                        </Link>
                      )
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}

        <CalendarSyncCard />
      </div>
      <ClientBottomNav />
    </div>
  );
}
