"use server";
import { createClient } from "@/lib/supabase/server";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";

// A workout a client builds for themselves. created_by marks it as theirs, and
// is_private keeps it out of the gym library — only they ever see it.
export async function createOwnWorkout(formData: FormData) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) redirect("/login");

  const name = (formData.get("name") as string)?.trim();
  if (!name) redirect("/client/workouts/browse");

  const { data: profile } = await supabase
    .from("profiles").select("trainer_id").eq("id", user.id).single();

  const { data: workout, error } = await supabase
    .from("workouts")
    .insert({
      name,
      created_by: user.id,
      trainer_id: profile?.trainer_id ?? null,
      program_id: null,
      is_standalone: true,
      is_private: true,
      day_of_week: 0,
      week_number: 0,
    })
    .select("id")
    .single();

  if (error || !workout) redirect("/client/workouts/browse?error=create_failed");

  // Assign to themselves so it appears alongside their other workouts
  await supabase
    .from("client_workout_assignments")
    .insert({ client_id: user.id, workout_id: workout.id, assigned_by: user.id });

  revalidatePath("/client/workouts");
  // Straight into the builder — a brand new workout has no exercises yet
  redirect(`/client/workouts/${workout.id}/build`);
}

// Throws away a session the client started and doesn't want to finish. Verified
// against RLS: a client may delete their own workout_logs, and set_logs cascade,
// so the logged sets go with it.
//
// Refuses a completed session — this is for abandoning work in progress, not for
// erasing history. The trainer's own delete handles that case.
export async function cancelWorkoutLog(formData: FormData) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) redirect("/login");

  const logId = formData.get("log_id") as string;
  if (!logId) redirect("/client/workouts?error=cancel_failed");

  // A delete RLS refuses removes nothing and reports no error, so go by the rows
  // that came back rather than assuming it worked. Scoping to this client and to
  // an unfinished session means a wrong id deletes nothing instead of something.
  const { data: removed, error } = await supabase
    .from("workout_logs")
    .delete()
    .eq("id", logId)
    .eq("client_id", user.id)
    .is("completed_at", null)
    .select("id");

  if (error) redirect("/client/workouts?error=cancel_failed");
  if (!removed?.length) redirect("/client/workouts?error=cancel_not_allowed");

  revalidatePath("/client/workouts");
  revalidatePath("/client");
  redirect("/client/workouts?cancelled=1");
}
