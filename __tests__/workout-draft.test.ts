/**
 * The draft lives in localStorage, so this file alone needs a browser-like
 * environment. The rest of the suite stays on the default node environment.
 *
 * @jest-environment jsdom
 */
import { clearDraft, loadDraft, saveDraft } from "@/lib/workout-draft";

const USER = "user-1";
const WORKOUT = "workout-1";

beforeEach(() => {
  window.localStorage.clear();
});

describe("workout draft", () => {
  it("round-trips typed reps and weights", () => {
    saveDraft(USER, WORKOUT, { "ex1-1-both": { reps: "10", weight: "95" } });
    expect(loadDraft(USER, WORKOUT)).toEqual({ "ex1-1-both": { reps: "10", weight: "95" } });
  });

  it("keeps a box with only a weight typed", () => {
    saveDraft(USER, WORKOUT, { "ex1-1-both": { reps: "", weight: "45" } });
    expect(loadDraft(USER, WORKOUT)).toEqual({ "ex1-1-both": { reps: "", weight: "45" } });
  });

  it("drops empty boxes rather than storing them", () => {
    saveDraft(USER, WORKOUT, {
      "ex1-1-both": { reps: "8", weight: "" },
      "ex1-2-both": { reps: "", weight: "" },
    });
    expect(loadDraft(USER, WORKOUT)).toEqual({ "ex1-1-both": { reps: "8", weight: "" } });
  });

  it("removes the draft when nothing is filled in", () => {
    saveDraft(USER, WORKOUT, { "ex1-1-both": { reps: "8", weight: "" } });
    saveDraft(USER, WORKOUT, { "ex1-1-both": { reps: "", weight: "" } });
    expect(loadDraft(USER, WORKOUT)).toEqual({});
  });

  it("does not leak between clients or workouts", () => {
    saveDraft(USER, WORKOUT, { "ex1-1-both": { reps: "10", weight: "95" } });
    expect(loadDraft("user-2", WORKOUT)).toEqual({});
    expect(loadDraft(USER, "workout-2")).toEqual({});
  });

  it("ignores a draft older than a day", () => {
    saveDraft(USER, WORKOUT, { "ex1-1-both": { reps: "10", weight: "95" } });
    const key = `pdxfit:draft:${USER}:${WORKOUT}`;
    const stored = JSON.parse(window.localStorage.getItem(key) as string);
    stored.savedAt = Date.now() - 25 * 60 * 60 * 1000;
    window.localStorage.setItem(key, JSON.stringify(stored));
    expect(loadDraft(USER, WORKOUT)).toEqual({});
  });

  it("keeps a draft from earlier the same day", () => {
    saveDraft(USER, WORKOUT, { "ex1-1-both": { reps: "10", weight: "95" } });
    const key = `pdxfit:draft:${USER}:${WORKOUT}`;
    const stored = JSON.parse(window.localStorage.getItem(key) as string);
    stored.savedAt = Date.now() - 3 * 60 * 60 * 1000;
    window.localStorage.setItem(key, JSON.stringify(stored));
    expect(loadDraft(USER, WORKOUT)).toEqual({ "ex1-1-both": { reps: "10", weight: "95" } });
  });

  it("clears on finishing the workout", () => {
    saveDraft(USER, WORKOUT, { "ex1-1-both": { reps: "10", weight: "95" } });
    clearDraft(USER, WORKOUT);
    expect(loadDraft(USER, WORKOUT)).toEqual({});
  });

  it("survives corrupted stored data", () => {
    window.localStorage.setItem(`pdxfit:draft:${USER}:${WORKOUT}`, "not json");
    expect(loadDraft(USER, WORKOUT)).toEqual({});
  });

  it("does nothing without a signed-in client", () => {
    expect(() => saveDraft(null, WORKOUT, { "ex1-1-both": { reps: "5", weight: "5" } })).not.toThrow();
    expect(loadDraft(null, WORKOUT)).toEqual({});
  });
});
