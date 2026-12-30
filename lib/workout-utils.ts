export type Side = "both" | "left" | "right";

export function buildSetKey(exerciseId: string, setNum: number, side: Side): string {
  return `${exerciseId}-${setNum}-${side}`;
}

export function calcTotalSets(exercises: { sets: number; is_unilateral: boolean }[]): number {
  return exercises.reduce((acc, ex) => acc + ex.sets * (ex.is_unilateral ? 2 : 1), 0);
}

export function isExerciseDone(
  logged: Record<string, unknown>,
  exerciseId: string,
  sets: number,
  isUnilateral: boolean
): boolean {
  const count = Object.keys(logged).filter(k => k.startsWith(exerciseId + "-")).length;
  return count >= sets * (isUnilateral ? 2 : 1);
}

// Digits, drop-set slashes and clock colons always. When the prescription is
// itself time- or text-based ("60 sec"), let letters and spaces through so the
// logged value can say what it means instead of collapsing to a bare number.
export function parseRepsInput(raw: string, spec?: string): string {
  const allowText = spec != null && repsInputMode(spec) === "text";
  return allowText
    ? raw.replace(/[^0-9a-zA-Z/:. ]/g, "").slice(0, 16)
    : raw.replace(/[^0-9/:]/g, "");
}

// Time-based reps specs ("0:30", "30 sec") need the full keyboard so ":" can be typed;
// plain rep counts keep the numeric keypad.
export function repsInputMode(spec: string): "numeric" | "text" {
  return /[^0-9\sx×/-]/.test(spec) ? "text" : "numeric";
}

export function parseWeightInput(raw: string): string {
  return raw.replace(/[^0-9.]/g, "");
}

export function repsToText(value: string): string | null {
  return value.trim() || null;
}

export function weightToNumber(value: string): number | null {
  return value ? parseFloat(value) : null;
}

export function isValidSide(value: string): value is Side {
  return value === "both" || value === "left" || value === "right";
}

// Volume = weight × reps. reps_completed is free text — plain counts, "2/2/2"
// drop sets, ":30" holds, and sometimes distance or seconds for cardio (real
// logs contain 400 and 60 alongside a weight). Anything above a plausible rep
// count is treated as not-reps so one rower entry can't dominate the total.
const MAX_PLAUSIBLE_REPS = 50;

export function repsForVolume(reps: string | null): number {
  if (!reps) return 0;
  const t = reps.trim();
  if (t.includes(":")) return 0; // timed hold
  if (/[a-z]/i.test(t)) return 0; // "60 sec", "400 m" — a duration or distance, not reps
  if (t.includes("/")) {
    const sum = t.split("/").map(p => parseInt(p)).filter(Number.isFinite).reduce((a, b) => a + b, 0);
    return sum > 0 && sum <= MAX_PLAUSIBLE_REPS ? sum : 0;
  }
  const n = parseInt(t);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n <= MAX_PLAUSIBLE_REPS ? n : 0;
}

export function totalVolumeLbs(sets: { reps: string | null; weight: number | null }[]): number {
  return Math.round(sets.reduce((sum, s) => sum + (s.weight ?? 0) * repsForVolume(s.reps), 0));
}

// A light, accurate size comparison — only once the number is big enough to mean something.
// Heaviest first. Weights are rough on purpose — the point is the image.
const THINGS: { lbs: number; emoji: string; one: string; many: string }[] = [
  { lbs: 165000, emoji: "🚀", one: "a space shuttle", many: "space shuttles" },
  { lbs: 100000, emoji: "🏠", one: "a small house", many: "small houses" },
  { lbs: 80000, emoji: "🐋", one: "a humpback whale", many: "humpback whales" },
  { lbs: 40000, emoji: "🦕", one: "a brachiosaurus leg", many: "brachiosaurus legs" },
  { lbs: 38000, emoji: "🚒", one: "a fire truck", many: "fire trucks" },
  { lbs: 28000, emoji: "🗿", one: "an Easter Island head", many: "Easter Island heads" },
  { lbs: 25000, emoji: "🚌", one: "a school bus", many: "school buses" },
  { lbs: 16000, emoji: "🚚", one: "a delivery truck", many: "delivery trucks" },
  { lbs: 15000, emoji: "🦖", one: "a T. rex", many: "T. rexes" },
  { lbs: 12000, emoji: "🐘", one: "an elephant", many: "elephants" },
  { lbs: 11500, emoji: "🚁", one: "a Black Hawk helicopter", many: "Black Hawk helicopters" },
  { lbs: 10000, emoji: "🍦", one: "an ice cream truck", many: "ice cream trucks" },
  { lbs: 9000, emoji: "🚑", one: "an ambulance", many: "ambulances" },
  { lbs: 8000, emoji: "🐳", one: "an orca", many: "orcas" },
  { lbs: 7000, emoji: "🚜", one: "a tractor", many: "tractors" },
  { lbs: 5500, emoji: "🚐", one: "a camper van", many: "camper vans" },
  { lbs: 5000, emoji: "🦏", one: "a rhino", many: "rhinos" },
  { lbs: 4500, emoji: "🛻", one: "a pickup truck", many: "pickup trucks" },
  { lbs: 3500, emoji: "🦛", one: "a hippo", many: "hippos" },
  { lbs: 3200, emoji: "🚤", one: "a speedboat", many: "speedboats" },
  { lbs: 2900, emoji: "🚗", one: "a small car", many: "small cars" },
  { lbs: 2700, emoji: "🦭", one: "a walrus", many: "walruses" },
  { lbs: 2600, emoji: "🦒", one: "a giraffe", many: "giraffes" },
  { lbs: 2300, emoji: "🦈", one: "a great white shark", many: "great white sharks" },
  { lbs: 2100, emoji: "🔔", one: "a Liberty Bell", many: "Liberty Bells" },
  { lbs: 2000, emoji: "🦬", one: "a bison", many: "bison" },
  { lbs: 1900, emoji: "🎃", one: "a prize-winning pumpkin", many: "prize-winning pumpkins" },
  { lbs: 1750, emoji: "🏎️", one: "a Formula 1 car", many: "Formula 1 cars" },
  { lbs: 1600, emoji: "🐄", one: "a cow", many: "cows" },
  { lbs: 1400, emoji: "🐊", one: "a saltwater crocodile", many: "saltwater crocodiles" },
  { lbs: 1200, emoji: "🐻‍❄️", one: "a polar bear", many: "polar bears" },
  { lbs: 1100, emoji: "🐫", one: "a camel", many: "camels" },
  { lbs: 1000, emoji: "🐴", one: "a horse", many: "horses" },
  { lbs: 900, emoji: "🥤", one: "a vending machine", many: "vending machines" },
  { lbs: 800, emoji: "🎹", one: "a grand piano", many: "grand pianos" },
  { lbs: 750, emoji: "🛺", one: "a tuk-tuk", many: "tuk-tuks" },
  { lbs: 700, emoji: "🦓", one: "a zebra", many: "zebras" },
  { lbs: 600, emoji: "🐻", one: "a grizzly bear", many: "grizzly bears" },
  { lbs: 550, emoji: "🛁", one: "a full bathtub", many: "full bathtubs" },
  { lbs: 500, emoji: "🐅", one: "a tiger", many: "tigers" },
  { lbs: 450, emoji: "🏍️", one: "a motorcycle", many: "motorcycles" },
  { lbs: 420, emoji: "🦁", one: "a lion", many: "lions" },
  { lbs: 400, emoji: "🛵", one: "a scooter", many: "scooters" },
  { lbs: 350, emoji: "🦙", one: "a llama", many: "llamas" },
  { lbs: 275, emoji: "🧊", one: "a refrigerator", many: "refrigerators" },
  { lbs: 250, emoji: "🦍", one: "a gorilla", many: "gorillas" },
  { lbs: 240, emoji: "🎰", one: "a slot machine", many: "slot machines" },
  { lbs: 220, emoji: "🐼", one: "a giant panda", many: "giant pandas" },
  { lbs: 200, emoji: "🐗", one: "a wild boar", many: "wild boars" },
  { lbs: 180, emoji: "🧍", one: "a fully grown human", many: "fully grown humans" },
  { lbs: 160, emoji: "🍺", one: "a full keg", many: "full kegs" },
  { lbs: 150, emoji: "🦘", one: "a kangaroo", many: "kangaroos" },
  { lbs: 120, emoji: "🐧", one: "an emperor penguin huddle", many: "emperor penguin huddles" },
  { lbs: 110, emoji: "🐙", one: "a giant octopus", many: "giant octopuses" },
  { lbs: 90, emoji: "🐕", one: "a golden retriever", many: "golden retrievers" },
  { lbs: 85, emoji: "🚽", one: "a toilet", many: "toilets" },
  { lbs: 40, emoji: "🐢", one: "a sea turtle", many: "sea turtles" },
  { lbs: 30, emoji: "🚲", one: "a bicycle", many: "bicycles" },
  { lbs: 20, emoji: "🍉", one: "a watermelon", many: "watermelons" },
  { lbs: 15, emoji: "🎳", one: "a bowling ball", many: "bowling balls" },
  { lbs: 10, emoji: "🐈", one: "a house cat", many: "house cats" },
];

export type VolumeComparison = { emoji: string; phrase: string };

// Past this many the picture stops working ("700 house cats").
const MAX_COUNT = 12;

// Picks among everything that fits the total, so similar sessions don't all get
// the same animal. Keyed off the total itself, not random, so it holds still
// across re-renders and reads the same for the client and the trainer.
export function volumeAs(lbs: number): VolumeComparison | null {
  // Must actually reach the thing's weight before claiming one of it
  const reached = THINGS.filter(t => lbs >= t.lbs);
  if (reached.length === 0) return null;
  const close = reached.filter(t => {
    const n = Math.round(lbs / t.lbs);
    return n <= MAX_COUNT && Math.abs(n * t.lbs - lbs) <= lbs * 0.1;
  });
  const t = close.length > 0 ? close[Math.round(lbs) % close.length] : reached[0];
  const n = Math.round(lbs / t.lbs);
  return { emoji: t.emoji, phrase: n === 1 ? t.one : `${n.toLocaleString()} ${t.many}` };
}

// Kept for the trainer's logging screen, which shows it inline.
export function volumeComparison(lbs: number): string | null {
  const c = volumeAs(lbs);
  return c ? `about ${c.phrase}` : null;
}

// A personal best is per exercise AND per rep count: 8 reps at 135 is a
// different achievement from 3 reps at 185. Only a genuine improvement over a
// previous best counts — a first-ever attempt isn't a "best", or every opening
// session would claim a dozen of them.
export type PersonalRecord = {
  exerciseName: string;
  reps: number;
  weight: number;
  previousWeight: number;
};

export function findPersonalRecords(
  current: { exerciseId: string; exerciseName: string; reps: string | null; weight: number | null }[],
  history: { exercise_id: string; reps_completed: string | null; weight_lbs: number | null }[],
): PersonalRecord[] {
  const repCount = (reps: string | null): number | null => {
    if (!reps) return null;
    const t = reps.trim();
    if (t.includes(":") || /[a-z]/i.test(t) || t.includes("/")) return null; // timed, distance, drop set
    const n = parseInt(t);
    return Number.isFinite(n) && n > 0 && n <= MAX_PLAUSIBLE_REPS ? n : null;
  };

  const best = (rows: { key: string; weight: number }[]) => {
    const m = new Map<string, number>();
    for (const r of rows) m.set(r.key, Math.max(m.get(r.key) ?? 0, r.weight));
    return m;
  };

  const bestNow = best(current.flatMap(s => {
    const n = repCount(s.reps);
    return n && s.weight && s.weight > 0 ? [{ key: `${s.exerciseId}|${n}`, weight: s.weight }] : [];
  }));
  const bestBefore = best(history.flatMap(s => {
    const n = repCount(s.reps_completed);
    return n && s.weight_lbs && s.weight_lbs > 0 ? [{ key: `${s.exercise_id}|${n}`, weight: s.weight_lbs }] : [];
  }));

  const nameById = new Map(current.map(s => [s.exerciseId, s.exerciseName]));
  const out: PersonalRecord[] = [];
  for (const [key, weight] of bestNow) {
    const previous = bestBefore.get(key);
    if (previous == null || weight <= previous) continue;
    const [exerciseId, reps] = key.split("|");
    out.push({
      exerciseName: nameById.get(exerciseId) ?? "Exercise",
      reps: parseInt(reps),
      weight,
      previousWeight: previous,
    });
  }
  return out.sort((a, b) => (b.weight - b.previousWeight) - (a.weight - a.previousWeight));
}

// The greyed number shown in an empty reps box: the first figure of the
// prescription ("6-8" -> "6"). Logging falls back to exactly this, so tapping ✓
// records what the box was already showing instead of saving nothing.
export function repsPlaceholder(spec: string): string {
  return spec.split(/[-x×]/)[0].trim();
}

// Is the prescription a rep count you tally ("8", "6-8", "8/6/4/2"), or a
// description of the effort ("60 sec", "Down and back")? Counted reps must be
// typed in — there's a real number to record. Described ones can't be, so
// ticking the set is the only sensible way to say it's done.
export function isCountedReps(spec: string): boolean {
  return repsInputMode(spec) === "numeric";
}

// One round of a superset is done when every exercise in it has that set
// logged. Keys are `${exerciseId}-${setNum}-${side}`, so a bare
// `${exerciseId}-${setNum}` lookup never matches — a unilateral exercise logs
// two sides and a bilateral one logs "both".
export function isSetDone(
  logged: Record<string, unknown>,
  exerciseId: string,
  setNum: number,
  isUnilateral: boolean,
): boolean {
  if (isUnilateral) {
    return Boolean(logged[buildSetKey(exerciseId, setNum, "left")])
      && Boolean(logged[buildSetKey(exerciseId, setNum, "right")]);
  }
  return Boolean(logged[buildSetKey(exerciseId, setNum, "both")]);
}

// A prescription can be a duration rather than a count — "60 sec", "2 min",
// ":30", "hold" — and labelling that column "Reps done" told clients to count
// something they were meant to time. Specs like "10/each" or "8 reps" are still
// rep counts, so they keep the rep label.
export function isTimedReps(spec: string | null | undefined): boolean {
  if (!spec) return false;
  if (/^\s*:\d/.test(spec)) return true; // ":30"
  if (/\d\s*(?:s|m)\b/i.test(spec)) return true; // "30s", "2 m" — the \b stops it
  return /\b(?:sec|secs|second|seconds|min|mins|minute|minutes|hr|hrs|hour|hours|hold)\b/i.test(spec);
}

export function repsColumnLabel(spec: string | null | undefined): string {
  return isTimedReps(spec) ? "Time done" : "Reps done";
}
