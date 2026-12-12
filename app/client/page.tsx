import { createClient } from "@/lib/supabase/server";
import { redirect } from "next/navigation";
import Image from "next/image";
import { NotificationBanner } from "@/app/components/NotificationBanner";
import { LogoutButton } from "@/app/components/LogoutButton";
import { ClientBottomNav } from "@/app/components/ClientBottomNav";
import { DashboardHabits } from "@/app/components/DashboardHabits";
import { RecentWorkouts } from "@/app/components/RecentWorkouts";
import { ResumeWorkoutPrompt } from "@/app/components/ResumeWorkoutPrompt";
import { GYM_TZ, formatGymDate, formatGymTime, gymDaysUntil, gymDayRange } from "@/lib/time";
import { activeWeekFor, currentProgramWeek, hasGuideContent, type WeekGuide } from "@/lib/program-week";


export default async function ClientDashboard() {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) redirect("/login");

  const { data: profile } = await supabase.from("profiles").select("full_name, role, sessions_purchased, trainer_id").eq("id", user.id).single();
  if (profile && profile.role !== "client") redirect("/trainer");


  const { data: cp } = await supabase
    .from("client_programs")
    .select("start_date, program_id, programs(id, name, duration_weeks, workouts(id, name, day_of_week, week_number))")
    .eq("client_id", user.id)
    .eq("is_active", true)
    .maybeSingle();

  const trainerId = (profile as unknown as { trainer_id: string | null } | null)?.trainer_id;

  // A client sees: gym-wide announcements from any trainer, plus their own trainer's
  // posts that are either for all their clients or for a group this client is in.
  // Self-guided members have no trainer, so they get the gym-wide ones only.
  const { data: myGroups } = await supabase
    .from("group_members").select("group_id").eq("user_id", user.id);
  const myGroupIds = (myGroups ?? []).map(g => g.group_id);

  const [{ data: gymPosts }, { data: trainerPosts }] = await Promise.all([
    supabase
      .from("posts")
      .select("id, content, created_at")
      .eq("post_type", "announcement")
      .eq("gym_wide", true)
      .order("created_at", { ascending: false })
      .limit(3),
    trainerId
      ? supabase
          .from("posts")
          .select("id, content, created_at")
          .eq("post_type", "announcement")
          .eq("author_id", trainerId)
          .eq("gym_wide", false)
          .or(myGroupIds.length > 0 ? `group_id.is.null,group_id.in.(${myGroupIds.join(",")})` : "group_id.is.null")
          .order("created_at", { ascending: false })
          .limit(3)
      : Promise.resolve({ data: [] }),
  ]);

  const announcements = [...(gymPosts ?? []), ...(trainerPosts ?? [])]
    .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime())
    .slice(0, 3);

  const { count: completedSessionsCount } = await supabase
    .from("training_sessions")
    .select("*", { count: "exact", head: true })
    .eq("client_id", user.id)
    .eq("status", "completed");

  const sessionsPurchased = (profile as unknown as { sessions_purchased: number } | null)?.sessions_purchased ?? 0;
  const sessionsRemaining = sessionsPurchased - (completedSessionsCount ?? 0);

  const prog = cp?.programs as unknown as { name: string; duration_weeks: number; workouts: { id: string; name: string; week_number: number }[] } | null;
  const programWorkouts = prog?.workouts ?? [];

  // A 12-week program holds every week's workouts at once. Only the week the
  // client is actually in belongs on the home screen — the rest aren't theirs
  // to do yet.
  const programWeek = currentProgramWeek(cp?.start_date, prog?.duration_weeks ?? 1);
  const activeWeek = activeWeekFor([...new Set(programWorkouts.map(w => w.week_number))], programWeek);

  // Only the program's workouts here. One-off sessions a trainer built live are
  // still on the Workouts page — they'd clutter the daily pick.
  const seen = new Set<string>();
  const pickable = programWorkouts.filter(w => {
    if (!w || seen.has(w.id)) return false;
    if (activeWeek != null && w.week_number !== activeWeek) return false;
    seen.add(w.id);
    return true;
  });

  // This week's guide page, when their trainer has written one up
  const { data: weekGuides } = cp?.program_id
    ? await supabase.from("program_weeks").select("*").eq("program_id", cp.program_id).order("week_number")
    : { data: null };
  const guided = ((weekGuides ?? []) as WeekGuide[]).filter(hasGuideContent);
  const weekGuide =
    guided.find(g => g.week_number === programWeek) ??
    [...guided].reverse().find(g => g.week_number < programWeek) ??
    null;

  // Next upcoming session with their coach
  const { data: nextSession } = await supabase
    .from("training_sessions")
    .select("scheduled_at, notes, profiles!trainer_id(full_name)")
    .eq("client_id", user.id)
    .in("status", ["scheduled", "pending"])
    .gte("scheduled_at", new Date().toISOString())
    .order("scheduled_at")
    .limit(1)
    .maybeSingle();

  const coachName = (nextSession?.profiles as unknown as { full_name: string } | null)?.full_name ?? null;

  // Goals and a couple of top lifts, surfaced on the home screen
  const [{ data: goalRows }, { data: prRows }] = await Promise.all([
    supabase.from("goals")
      .select("id, title, target_value, completed")
      .eq("client_id", user.id)
      .order("completed")
      .order("created_at", { ascending: false })
      .limit(3),
    supabase.from("set_logs")
      .select("weight_lbs, exercises(name)")
      .eq("client_id", user.id)
      .not("weight_lbs", "is", null)
      .order("weight_lbs", { ascending: false })
      .limit(200),
  ]);
  const goals = (goalRows ?? []) as { id: string; title: string; target_value: number | null; completed: boolean }[];

  // Heaviest set per exercise, top 3
  const bestByExercise: Record<string, number> = {};
  for (const row of prRows ?? []) {
    const name = (row.exercises as unknown as { name: string } | null)?.name;
    const w = row.weight_lbs as number | null;
    if (!name || w == null) continue;
    if (!bestByExercise[name] || w > bestByExercise[name]) bestByExercise[name] = w;
  }
  const topPrs = Object.entries(bestByExercise)
    .map(([name, weight]) => ({ name, weight }))
    .sort((a, b) => b.weight - a.weight)
    .slice(0, 3);

  // What they already finished today, so the list can show it
  // The gym's day, not the server's — midnight UTC is 5pm here, so a morning
  // workout stopped counting as "done today" halfway through the afternoon.
  const { start: dayStart, end: dayEnd } = gymDayRange();
  const { data: doneToday } = await supabase
    .from("workout_logs")
    .select("workout_id")
    .eq("client_id", user.id)
    .not("completed_at", "is", null)
    .gte("completed_at", dayStart)
    .lte("completed_at", dayEnd);
  const doneIds = new Set((doneToday ?? []).map(r => r.workout_id as string));

  // The most recent session left unfinished, to offer on the way in. Clients had
  // no way to find these: the home screen said nothing, so work sat unsubmitted
  // until someone happened to reopen that exact workout.
  const { data: openLogs } = await supabase
    .from("workout_logs")
    .select("id, created_at, workout_id, workouts(name), set_logs(id)")
    .eq("client_id", user.id)
    .is("completed_at", null)
    .order("created_at", { ascending: false })
    .limit(10);

  const resumable = ((openLogs ?? []) as unknown as {
    id: string; created_at: string; workout_id: string | null;
    workouts: { name: string } | null; set_logs: { id: string }[];
  }[])
    // A log with no sets is a workout someone opened and backed out of — there
    // is nothing to come back to, so don't ask about it.
    .filter(r => r.workout_id && (r.set_logs ?? []).length > 0)[0] ?? null;

  return (
    <div style={{ minHeight: "100dvh", background: "#F4F7FA", paddingBottom: 80 }}>
      {resumable && (
        <ResumeWorkoutPrompt
          logId={resumable.id}
          workoutId={resumable.workout_id as string}
          workoutName={resumable.workouts?.name ?? "your workout"}
          startedAt={resumable.created_at}
          sets={(resumable.set_logs ?? []).length}
        />
      )}

      {/* Header */}
      <div style={{ background: "#fff", borderBottom: "1px solid #E2EAF0", padding: "20px 20px 16px" }}>
        <div style={{ maxWidth: 640, margin: "0 auto", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <a href="/client/profile" style={{ textDecoration: "none" }}>
            <div style={{ fontSize: 13, color: "#6B7A8D" }}>Let's get it 💪</div>
            <div style={{ fontSize: 22, fontWeight: 800, color: "#1B68B4" }}>{profile?.full_name ?? "Athlete"}</div>
          </a>
          <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 6 }}>
            <Image src="/logo.png" alt="PDX Fitness" width={100} height={40} style={{ objectFit: "contain" }} />
            <LogoutButton />
          </div>
        </div>
      </div>

      <div style={{ maxWidth: 640, margin: "0 auto", padding: "20px" }}>
        <NotificationBanner />

        {/* Sessions remaining */}
        {sessionsPurchased > 0 && (
          <div style={{ ...cardStyle, display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 16, border: sessionsRemaining <= 2 ? "1.5px solid #EF4444" : "1px solid #E2EAF0" }}>
            <div>
              <div style={{ fontSize: 12, color: "#6B7A8D", fontWeight: 600, textTransform: "uppercase", letterSpacing: 0.5 }}>Sessions Remaining</div>
              <div style={{ fontSize: 28, fontWeight: 800, color: sessionsRemaining <= 2 ? "#EF4444" : "#0D1827", marginTop: 2 }}>
                {sessionsRemaining}
                <span style={{ fontSize: 14, fontWeight: 400, color: "#6B7A8D", marginLeft: 6 }}>/ {sessionsPurchased}</span>
              </div>
              {sessionsRemaining <= 2 && sessionsRemaining > 0 && (
                <div style={{ fontSize: 12, color: "#EF4444", fontWeight: 600, marginTop: 2 }}>Time to renew soon!</div>
              )}
              {sessionsRemaining <= 0 && (
                <div style={{ fontSize: 12, color: "#EF4444", fontWeight: 600, marginTop: 2 }}>Contact your trainer to renew</div>
              )}
            </div>
            <div style={{ fontSize: 32 }}>🎟️</div>
          </div>
        )}

        {weekGuide && (
          <a
            href={`/client/workouts/week/${weekGuide.week_number}`}
            style={{ background: "#EBF9F8", borderRadius: 16, border: "1px solid #A7F3D0", padding: "14px 16px", textDecoration: "none", display: "flex", alignItems: "center", gap: 14, marginBottom: 16 }}
          >
            <div style={{ width: 42, height: 42, borderRadius: 10, background: "#fff", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 20, flexShrink: 0 }}>📋</div>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontWeight: 700, fontSize: 15, color: "#0F766E" }}>
                Week {weekGuide.week_number} Guide{weekGuide.title ? `: ${weekGuide.title}` : ""}
              </div>
              <div style={{ fontSize: 13, color: "#0F766E", opacity: 0.8, marginTop: 2 }}>
                {weekGuide.focus ?? "What this week is about"}
              </div>
            </div>
            <div style={{ color: "#0F766E", fontSize: 18 }}>›</div>
          </a>
        )}

        {/* Pick today's workout — nothing is tied to a day of the week */}
        <div style={{ marginBottom: 16 }}>
          <div style={{ fontSize: 18, fontWeight: 800, color: "#0D1827", marginBottom: 2 }}>
            What do you want to do today?
          </div>
          <div style={{ fontSize: 13, color: "#6B7A8D", marginBottom: 12 }}>
            {pickable.length > 0 ? `Week ${activeWeek ?? programWeek} · pick a workout to get started.` : ""}
          </div>

          {pickable.length > 0 ? (
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              {pickable.slice(0, 5).map(w => {
                const done = doneIds.has(w.id);
                return (
                  <a
                    key={w.id}
                    href={`/client/workouts/${w.id}`}
                    style={{ ...cardStyle, display: "flex", alignItems: "center", gap: 14, textDecoration: "none", border: done ? "1px solid #A7F3D0" : "1px solid #E2EAF0", padding: "14px 16px" }}
                  >
                    <div style={{ width: 42, height: 42, borderRadius: 10, background: done ? "#D1FAE5" : "#EBF9F8", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 20, flexShrink: 0 }}>
                      {done ? "✓" : "🏋️"}
                    </div>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ fontWeight: 700, fontSize: 16, color: "#0D1827" }}>{w.name}</div>
                      <div style={{ fontSize: 13, color: done ? "#059669" : "#2DC4B8", fontWeight: 600, marginTop: 2 }}>
                        {done ? "Done today — go again?" : "Tap to start →"}
                      </div>
                    </div>
                  </a>
                );
              })}
              {pickable.length > 5 && (
                <a href="/client/workouts" style={{ fontSize: 13, color: "#2DC4B8", fontWeight: 700, textDecoration: "none", padding: "4px 2px" }}>
                  See all {pickable.length} this week →
                </a>
              )}
            </div>
          ) : (
            <div style={{ ...cardStyle, display: "flex", flexDirection: "column", alignItems: "center", padding: "24px 0" }}>
              <div style={{ fontSize: 40, marginBottom: 10 }}>⚡</div>
              <div style={{ fontWeight: 600, color: "#0D1827", marginBottom: 4 }}>No workouts yet</div>
              <div style={{ fontSize: 13, color: "#6B7A8D", textAlign: "center" }}>
                Your trainer hasn&apos;t assigned anything yet
              </div>
            </div>
          )}
        </div>

        {/* Announcements */}
        {announcements && announcements.length > 0 && (
          <div style={{ marginBottom: 16 }}>
            <div style={{ fontSize: 11, fontWeight: 700, color: "#9CA3AF", textTransform: "uppercase", letterSpacing: 1, marginBottom: 8 }}>📢 From your trainer</div>
            {(announcements as { id: string; content: string; created_at: string }[]).map(a => (
              <div key={a.id} style={{ background: "linear-gradient(135deg, #1B68B4 0%, #2DC4B8 100%)", borderRadius: 16, padding: "18px 20px", marginBottom: 8, boxShadow: "0 4px 16px rgba(27,104,180,0.25)" }}>
                <div style={{ display: "flex", alignItems: "flex-start", gap: 12 }}>
                  <div style={{ width: 38, height: 38, borderRadius: 10, background: "rgba(255,255,255,0.2)", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 20, flexShrink: 0 }}>📢</div>
                  <div style={{ flex: 1 }}>
                    <div style={{ fontSize: 11, fontWeight: 700, color: "rgba(255,255,255,0.65)", textTransform: "uppercase", letterSpacing: 1, marginBottom: 5 }}>
                      {formatGymDate(a.created_at)}
                    </div>
                    <div style={{ fontSize: 15, fontWeight: 600, color: "#fff", lineHeight: 1.55 }}>{a.content}</div>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}

        <RecentWorkouts clientId={user.id} />

        <DashboardHabits />

        {/* Next session with their coach */}
        {nextSession && (() => {
          const when = nextSession.scheduled_at as string;
          const days = gymDaysUntil(when);
          const relative = days === 0 ? "Today" : days === 1 ? "Tomorrow" : `In ${days} days`;
          return (
            <a href="/client/sessions" style={{ ...cardStyle, display: "flex", alignItems: "center", gap: 14, textDecoration: "none", marginBottom: 16, border: "2px solid #2DC4B8" }}>
              <div style={{ fontSize: 30, flexShrink: 0 }}>🤝</div>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontSize: 12, color: "#6B7A8D", fontWeight: 600 }}>
                  Your next session{coachName ? ` with ${coachName.split(" ")[0]}` : ""}
                </div>
                <div style={{ fontSize: 16, fontWeight: 800, color: "#0D1827", marginTop: 2 }}>
                  {new Date(when).toLocaleDateString("en-US", { timeZone: GYM_TZ, weekday: "long", month: "short", day: "numeric" })}
                  {" · "}
                  {formatGymTime(when)}
                </div>
                <div style={{ fontSize: 12, color: "#2DC4B8", fontWeight: 700, marginTop: 2 }}>{relative}</div>
                {nextSession.notes && (
                  <div style={{ fontSize: 12, color: "#6B7A8D", marginTop: 4 }}>{nextSession.notes as string}</div>
                )}
              </div>
              <div style={{ color: "#9CA3AF", fontSize: 20 }}>›</div>
            </a>
          );
        })()}

        {/* Sessions shortcuts */}
        <div style={{ marginBottom: 16, display: "flex", gap: 10 }}>
          <a href="/client/request-session" style={{ ...cardStyle, flex: 1, display: "flex", flexDirection: "column", alignItems: "center", textAlign: "center", textDecoration: "none", padding: "16px 12px" }}>
            <div style={{ fontSize: 28, marginBottom: 6 }}>💬</div>
            <div style={{ fontWeight: 700, fontSize: 14, color: "#0D1827" }}>Request Session</div>
          </a>
          <a href="/client/sessions" style={{ ...cardStyle, flex: 1, display: "flex", flexDirection: "column", alignItems: "center", textAlign: "center", textDecoration: "none", padding: "16px 12px" }}>
            <div style={{ fontSize: 28, marginBottom: 6 }}>🤝</div>
            <div style={{ fontWeight: 700, fontSize: 14, color: "#0D1827" }}>My Sessions</div>
          </a>
        </div>

        {/* Community / Habits row */}
        <div style={{ marginBottom: 16, display: "grid", gridTemplateColumns: "1fr 1fr 1fr 1fr", gap: 10 }}>
          <a href="/client/checkin" style={{ ...cardStyle, display: "flex", flexDirection: "column", alignItems: "center", textAlign: "center", textDecoration: "none", padding: "14px 8px" }}>
            <div style={{ fontSize: 26, marginBottom: 4 }}>📋</div>
            <div style={{ fontWeight: 700, fontSize: 12, color: "#1B68B4" }}>Check-in</div>
          </a>
          <a href="/client/feed" style={{ ...cardStyle, display: "flex", flexDirection: "column", alignItems: "center", textAlign: "center", textDecoration: "none", padding: "14px 8px" }}>
            <div style={{ fontSize: 26, marginBottom: 4 }}>🔥</div>
            <div style={{ fontWeight: 700, fontSize: 12, color: "#0D1827" }}>Feed</div>
          </a>
          <a href="/client/habits" style={{ ...cardStyle, display: "flex", flexDirection: "column", alignItems: "center", textAlign: "center", textDecoration: "none", padding: "14px 8px" }}>
            <div style={{ fontSize: 26, marginBottom: 4 }}>✅</div>
            <div style={{ fontWeight: 700, fontSize: 12, color: "#0D1827" }}>Habits</div>
          </a>
          <a href="/client/challenges" style={{ ...cardStyle, display: "flex", flexDirection: "column", alignItems: "center", textAlign: "center", textDecoration: "none", padding: "14px 8px" }}>
            <div style={{ fontSize: 26, marginBottom: 4 }}>🏆</div>
            <div style={{ fontWeight: 700, fontSize: 12, color: "#0D1827" }}>Challenges</div>
          </a>
        </div>

        {/* Calendar quick link */}
        <a href="/client/workouts?view=calendar" style={{ ...cardStyle, display: "flex", alignItems: "center", justifyContent: "space-between", textDecoration: "none", marginBottom: 20 }}>
          <div>
            <div style={{ fontSize: 13, fontWeight: 700, color: "#0D1827" }}>📅 Workout Calendar</div>
            <div style={{ fontSize: 12, color: "#6B7A8D", marginTop: 2 }}>See what you&apos;ve done · Sync to Apple/Google</div>
          </div>
          <div style={{ color: "#1B68B4", fontSize: 18 }}>›</div>
        </a>

        {/* Goals */}
        {goals.length > 0 && (
          <div style={{ marginBottom: 20 }}>
            <a href="/client/progress?tab=goals" style={{ fontSize: 15, fontWeight: 700, color: "#0D1827", marginBottom: 12, display: "block", textDecoration: "none" }}>My Goals →</a>
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              {goals.map(g => (
                <a key={g.id} href="/client/progress?tab=goals" style={{ ...cardStyle, display: "flex", alignItems: "center", gap: 12, textDecoration: "none" }}>
                  <div style={{ fontSize: 22, flexShrink: 0 }}>{g.completed ? "✅" : "🎯"}</div>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontSize: 14, fontWeight: 700, color: "#0D1827", textDecoration: g.completed ? "line-through" : "none" }}>{g.title}</div>
                    {g.target_value != null && (
                      <div style={{ fontSize: 12, color: "#6B7A8D", marginTop: 2 }}>Target {g.target_value}</div>
                    )}
                  </div>
                  {g.completed && <div style={{ fontSize: 11, fontWeight: 700, color: "#059669" }}>Done</div>}
                </a>
              ))}
            </div>
          </div>
        )}

        {/* Personal records */}
        {topPrs.length > 0 && (
          <div style={{ marginBottom: 20 }}>
            <a href="/client/progress?tab=strength" style={{ fontSize: 15, fontWeight: 700, color: "#0D1827", marginBottom: 12, display: "block", textDecoration: "none" }}>Personal Records →</a>
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              {topPrs.map(pr => (
                <div key={pr.name} style={{ ...cardStyle, display: "flex", alignItems: "center", gap: 12 }}>
                  <div style={{ fontSize: 22, flexShrink: 0 }}>🏆</div>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontSize: 14, fontWeight: 700, color: "#0D1827", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{pr.name}</div>
                  </div>
                  <div style={{ fontSize: 18, fontWeight: 800, color: "#1B68B4", flexShrink: 0 }}>
                    {pr.weight}<span style={{ fontSize: 12, fontWeight: 600, color: "#6B7A8D", marginLeft: 3 }}>lbs</span>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        <ClientBottomNav />
      </div>
    </div>
  );
}

const cardStyle: React.CSSProperties = {
  background: "#fff",
  borderRadius: 14,
  padding: 18,
  border: "1px solid #E2EAF0",
};
