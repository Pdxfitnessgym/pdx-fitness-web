// Reps and weights a client has typed but not yet logged live only in React
// state, so force-quitting the app threw them away. They are kept on the phone
// instead: instant, works with no signal, and survives a crash or a force-quit.
//
// Logged sets are not kept here — those already go straight to set_logs.

export type DraftInputs = Record<string, { reps: string; weight: string }>;

type StoredDraft = { savedAt: number; inputs: DraftInputs };

// A draft older than this is a different session, not unsaved work.
const MAX_AGE_MS = 24 * 60 * 60 * 1000;

function key(userId: string, workoutId: string): string {
  return `pdxfit:draft:${userId}:${workoutId}`;
}

export function saveDraft(userId: string | null, workoutId: string, inputs: DraftInputs): void {
  if (!userId) return;
  try {
    // Only keep boxes with something in them, so an empty draft doesn't linger.
    const filled: DraftInputs = {};
    Object.entries(inputs).forEach(([k, v]) => {
      if (v && (v.reps.trim() !== "" || v.weight.trim() !== "")) filled[k] = v;
    });
    if (Object.keys(filled).length === 0) {
      window.localStorage.removeItem(key(userId, workoutId));
      return;
    }
    const payload: StoredDraft = { savedAt: Date.now(), inputs: filled };
    window.localStorage.setItem(key(userId, workoutId), JSON.stringify(payload));
  } catch {
    // Private browsing, blocked site data, or a full quota. Losing the draft is
    // the old behaviour, so carry on rather than breaking the session.
  }
}

export function loadDraft(userId: string | null, workoutId: string): DraftInputs {
  if (!userId) return {};
  try {
    const raw = window.localStorage.getItem(key(userId, workoutId));
    if (!raw) return {};
    const parsed = JSON.parse(raw) as StoredDraft;
    if (!parsed || typeof parsed.savedAt !== "number" || !parsed.inputs) return {};
    if (Date.now() - parsed.savedAt > MAX_AGE_MS) {
      window.localStorage.removeItem(key(userId, workoutId));
      return {};
    }
    return parsed.inputs;
  } catch {
    return {};
  }
}

export function clearDraft(userId: string | null, workoutId: string): void {
  if (!userId) return;
  try {
    window.localStorage.removeItem(key(userId, workoutId));
  } catch {
    // Nothing to do — see saveDraft.
  }
}
