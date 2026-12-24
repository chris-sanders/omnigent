import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Conversation } from "@/hooks/useConversations";
import {
  ACKNOWLEDGED_HOLD_CAP_MS,
  SUBMIT_TIMEOUT_MS,
  acknowledgeLocalElicitationResolution,
  affectedSessionIds,
  applyLocalElicitationResolutions,
  beginLocalElicitationResolution,
  cancelLocalElicitationResolution,
  getLocalElicitationResolutions,
  observeSessionPendingCounts,
  resetLocalElicitationResolutionsForTests,
  useObserveSessionPendingCounts,
} from "./localElicitationResolutions";

function row(id: string, pendingCount: number | undefined): Conversation {
  return {
    id,
    object: "conversation",
    title: id,
    created_at: 1,
    updated_at: 1,
    labels: {},
    permission_level: 4,
    pending_elicitations_count: pendingCount,
  };
}

function currentResolutions() {
  return getLocalElicitationResolutions();
}

/** The displayed count per session id, as the sidebar derives it. */
function displayedCounts(rows: Conversation[]): Record<string, number> {
  const adjusted = applyLocalElicitationResolutions(rows, currentResolutions());
  return Object.fromEntries(
    adjusted.map((item) => [item.id, item.pending_elicitations_count ?? 0]),
  );
}

const NO_PARENT = () => null;

describe("local elicitation resolutions", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
    resetLocalElicitationResolutionsForTests();
    vi.useRealTimers();
  });

  it("shows a new prompt after an authoritative revision reset", () => {
    const fromReplica = (count: number, revision: number) => ({
      ...row("session", count),
      pending_elicitations_revision: revision,
    });
    observeSessionPendingCounts([fromReplica(1, 100)]);
    const token = beginLocalElicitationResolution("a", ["session"]);
    acknowledgeLocalElicitationResolution("a", token);
    observeSessionPendingCounts([fromReplica(0, 0)]);
    observeSessionPendingCounts([fromReplica(1, 0)]);
    expect(displayedCounts([fromReplica(1, 0)])).toEqual({ session: 1 });
    expect(currentResolutions().answeredElicitationIds.has("a")).toBe(false);
  });

  it("accepts a revision reset while another reader still has an older snapshot", () => {
    const stale = { ...row("session", 1), pending_elicitations_revision: 100 };
    observeSessionPendingCounts([stale]);
    renderHook(() => useObserveSessionPendingCounts([stale]));
    const token = beginLocalElicitationResolution("a", ["session"]);
    acknowledgeLocalElicitationResolution("a", token);
    observeSessionPendingCounts([{ ...row("session", 0), pending_elicitations_revision: 0 }]);
    expect(currentResolutions().answeredElicitationIds.has("a")).toBe(false);
    observeSessionPendingCounts([{ ...row("session", 1), pending_elicitations_revision: 0 }]);
    expect(displayedCounts([row("session", 1)])).toEqual({ session: 1 });
  });

  it("accepts a new summary count during a hold despite an equal-version full row", () => {
    observeSessionPendingCounts([{ ...row("session", 1), pending_elicitations_revision: 0 }]);
    beginLocalElicitationResolution("a", ["session"]);
    const summary = { ...row("session", 0), pending_elicitations_revision: 0 };
    renderHook(() => useObserveSessionPendingCounts([summary], true));
    expect(currentResolutions().answeredElicitationIds.has("a")).toBe(false);
    observeSessionPendingCounts([{ ...row("session", 1), pending_elicitations_revision: 0 }]);
    expect(displayedCounts([row("session", 1)])).toEqual({ session: 1 });
  });

  it("accepts a genuine count drop despite an earlier update timestamp", () => {
    observeSessionPendingCounts([{ ...row("session", 1), updated_at: 100 }]);
    beginLocalElicitationResolution("a", ["session"]);
    observeSessionPendingCounts([{ ...row("session", 0), updated_at: 1 }]);
    expect(currentResolutions().answeredElicitationIds.has("a")).toBe(false);
    observeSessionPendingCounts([{ ...row("session", 1), updated_at: 1 }]);
    expect(displayedCounts([row("session", 1)])).toEqual({ session: 1 });
  });

  it("merges roster and detail observations with sidebar counts without erasing either", () => {
    const summaryCollision = { ...row("collision", 1), pending_elicitations_revision: 7 };
    const detailCollision = { ...row("collision", 2), pending_elicitations_revision: 7 };
    const roster = [row("roster", 1), summaryCollision];
    const detail = [row("detail", 1), detailCollision];
    const sidebar = [row("sidebar", 1)];
    renderHook(() => useObserveSessionPendingCounts(detail));
    renderHook(() => useObserveSessionPendingCounts(roster, true));
    observeSessionPendingCounts(sidebar);
    beginLocalElicitationResolution("a", ["roster"]);
    beginLocalElicitationResolution("b", ["detail"]);
    beginLocalElicitationResolution("c", ["sidebar"]);
    beginLocalElicitationResolution("d", ["collision"]);
    expect(currentResolutions().heldBySession.get("collision")).toEqual({
      answers: 1,
      observedCount: 2,
    });
    const rows = [roster[0], detail[0], sidebar[0], detailCollision];
    expect(displayedCounts(rows)).toEqual({ roster: 0, detail: 0, sidebar: 0, collision: 1 });
    observeSessionPendingCounts(sidebar);
    expect(displayedCounts(rows)).toEqual({ roster: 0, detail: 0, sidebar: 0, collision: 1 });
  });

  it("prefers a re-mounted full row over an equal-version summary before answering", () => {
    const full = { ...row("session", 2), pending_elicitations_revision: 7 };
    const summary = { ...row("session", 1), pending_elicitations_revision: 7 };
    const first = renderHook(() => useObserveSessionPendingCounts([full]));
    first.unmount();
    renderHook(() => useObserveSessionPendingCounts([summary], true));
    renderHook(() => useObserveSessionPendingCounts([full]));
    beginLocalElicitationResolution("a", ["session"]);
    expect(currentResolutions().heldBySession.get("session")?.observedCount).toBe(2);
  });

  it.each(["revision", "updated_at"] as const)(
    "keeps the %s baseline when a fresher detail reader unmounts",
    (versionField) => {
      const versioned = (count: number, version: number) => ({
        ...row("session", count),
        ...(versionField === "revision"
          ? { pending_elicitations_revision: version }
          : { updated_at: version }),
      });
      const stale = versioned(1, 1);
      const fresh = versioned(2, 2);
      observeSessionPendingCounts([stale]);
      const detail = renderHook(() => useObserveSessionPendingCounts([fresh]));
      const token = beginLocalElicitationResolution("a", ["session"]);
      acknowledgeLocalElicitationResolution("a", token);
      expect(displayedCounts([fresh])).toEqual({ session: 1 });
      act(() => detail.unmount());
      expect(displayedCounts([fresh])).toEqual({ session: 1 });
      observeSessionPendingCounts([stale]);
      expect(currentResolutions().answeredElicitationIds.has("a")).toBe(true);
      observeSessionPendingCounts([versioned(1, 3)]);
      expect(currentResolutions().answeredElicitationIds.has("a")).toBe(false);
      observeSessionPendingCounts([versioned(2, 4)]);
      expect(displayedCounts([versioned(2, 4)])).toEqual({ session: 2 });
    },
  );

  it("does not rewind a hold when another session changes in a stale reader", () => {
    const stale = { ...row("session", 1), pending_elicitations_revision: 1 };
    const fresh = { ...row("session", 2), pending_elicitations_revision: 2 };
    observeSessionPendingCounts([stale, row("other", 0)]);
    const detail = renderHook(() => useObserveSessionPendingCounts([fresh]));
    beginLocalElicitationResolution("a", ["session"]);
    observeSessionPendingCounts([stale, row("other", 1)]);
    expect(currentResolutions().heldBySession.get("session")?.observedCount).toBe(2);
    expect(displayedCounts([fresh])).toEqual({ session: 1 });
    act(() => detail.unmount());
    observeSessionPendingCounts([{ ...row("session", 1), pending_elicitations_revision: 0 }]);
    expect(currentResolutions().answeredElicitationIds.has("a")).toBe(false);
  });

  it("keeps a hold when a mounted reader withdraws, then accepts a reset drop", () => {
    const stale = { ...row("session", 1), pending_elicitations_revision: 1 };
    const fresh = { ...row("session", 2), pending_elicitations_revision: 2 };
    observeSessionPendingCounts([stale]);
    const detail = renderHook(({ rows }) => useObserveSessionPendingCounts(rows), {
      initialProps: { rows: [fresh] },
    });
    const token = beginLocalElicitationResolution("a", ["session"]);
    acknowledgeLocalElicitationResolution("a", token);
    detail.rerender({ rows: [] });
    expect(currentResolutions().answeredElicitationIds.has("a")).toBe(true);
    expect(displayedCounts([fresh])).toEqual({ session: 1 });
    observeSessionPendingCounts([stale]);
    expect(currentResolutions().answeredElicitationIds.has("a")).toBe(true);
    observeSessionPendingCounts([{ ...row("session", 1), pending_elicitations_revision: 0 }]);
    expect(currentResolutions().answeredElicitationIds.has("a")).toBe(false);
    observeSessionPendingCounts([{ ...row("session", 2), pending_elicitations_revision: 0 }]);
    expect(displayedCounts([row("session", 2)])).toEqual({ session: 2 });
  });

  it("does not treat a re-mounted cached row as a new count drop", () => {
    const stale = { ...row("session", 1), pending_elicitations_revision: 1 };
    const fresh = { ...row("session", 2), pending_elicitations_revision: 2 };
    observeSessionPendingCounts([stale]);
    const detail = renderHook(() => useObserveSessionPendingCounts([fresh]));
    beginLocalElicitationResolution("a", ["session"]);
    act(() => detail.unmount());
    renderHook(() => useObserveSessionPendingCounts([stale]));
    expect(currentResolutions().heldBySession.get("session")?.observedCount).toBe(2);
    observeSessionPendingCounts([{ ...row("session", 1), pending_elicitations_revision: 0 }]);
    expect(currentResolutions().answeredElicitationIds.has("a")).toBe(false);
  });

  it("retains the baseline when the sidebar unloads, then accepts a detail refresh", () => {
    const stale = { ...row("session", 1), pending_elicitations_revision: 1 };
    const fresh = { ...row("session", 2), pending_elicitations_revision: 2 };
    const detail = renderHook(({ rows }) => useObserveSessionPendingCounts(rows), {
      initialProps: { rows: [stale] },
    });
    observeSessionPendingCounts([fresh]);
    beginLocalElicitationResolution("a", ["session"]);
    observeSessionPendingCounts([]);
    expect(currentResolutions().answeredElicitationIds.has("a")).toBe(true);
    expect(displayedCounts([fresh])).toEqual({ session: 1 });
    detail.rerender({ rows: [{ ...row("session", 1), pending_elicitations_revision: 0 }] });
    expect(currentResolutions().answeredElicitationIds.has("a")).toBe(false);
    detail.rerender({ rows: [{ ...row("session", 2), pending_elicitations_revision: 0 }] });
    expect(displayedCounts([row("session", 2)])).toEqual({ session: 2 });
  });

  it("accepts a new summary after withdrawal despite an equal-version stale full row", () => {
    const stale = { ...row("session", 0), pending_elicitations_revision: 0 };
    const fresh = { ...row("session", 2), pending_elicitations_revision: 100 };
    observeSessionPendingCounts([stale]);
    const detail = renderHook(() => useObserveSessionPendingCounts([fresh]));
    beginLocalElicitationResolution("a", ["session"]);
    beginLocalElicitationResolution("b", ["session"]);
    act(() => detail.unmount());
    const newSummary = { ...row("session", 1), pending_elicitations_revision: 0 };
    renderHook(() => useObserveSessionPendingCounts([newSummary], true));
    expect([...currentResolutions().answeredElicitationIds]).toEqual(["b"]);
    expect(displayedCounts([newSummary])).toEqual({ session: 0 });
    observeSessionPendingCounts([{ ...row("session", 0), pending_elicitations_revision: 0 }]);
    expect(currentResolutions().answeredElicitationIds.size).toBe(0);
    observeSessionPendingCounts([{ ...row("session", 1), pending_elicitations_revision: 0 }]);
    expect(displayedCounts([row("session", 1)])).toEqual({ session: 1 });
  });

  it("accepts a later count drop even at an older revision", () => {
    observeSessionPendingCounts([{ ...row("session", 1), pending_elicitations_revision: 1 }]);
    const fresh = [{ ...row("session", 2), pending_elicitations_revision: 100 }];
    const detail = renderHook(() => useObserveSessionPendingCounts(fresh));
    beginLocalElicitationResolution("a", ["session"]);
    act(() => detail.unmount());
    observeSessionPendingCounts([{ ...row("session", 0), pending_elicitations_revision: 3 }]);
    expect(currentResolutions().answeredElicitationIds.has("a")).toBe(false);
    observeSessionPendingCounts([{ ...row("session", 1), pending_elicitations_revision: 3 }]);
    expect(displayedCounts([row("session", 1)])).toEqual({ session: 1 });
  });

  it("accepts a lower-revision drop after the session unloads", () => {
    const versioned = (count: number, revision: number) => ({
      ...row("session", count),
      pending_elicitations_revision: revision,
    });
    observeSessionPendingCounts([versioned(1, 1)]);
    const detail = renderHook(() => useObserveSessionPendingCounts([versioned(1, 2)]));
    beginLocalElicitationResolution("a", ["session"]);
    observeSessionPendingCounts([versioned(1, 3)]);
    act(() => detail.unmount());
    observeSessionPendingCounts([]);
    observeSessionPendingCounts([versioned(0, 2)]);
    expect(currentResolutions().answeredElicitationIds.has("a")).toBe(false);
    observeSessionPendingCounts([versioned(1, 2)]);
    expect(displayedCounts([versioned(1, 2)])).toEqual({ session: 1 });
  });

  it("subtracts a held answer from the count of the session it belongs to", () => {
    observeSessionPendingCounts([row("sess_1", 1), row("sess_2", 1)]);
    beginLocalElicitationResolution("elicit_a", ["sess_1"]);

    expect(displayedCounts([row("sess_1", 1), row("sess_2", 1)])).toEqual({
      sess_1: 0,
      sess_2: 1,
    });
    expect(currentResolutions().answeredElicitationIds.has("elicit_a")).toBe(true);
  });

  it("does not subtract an answer the server already counted out before the drop is observed", () => {
    observeSessionPendingCounts([row("sess_1", 2)]);
    beginLocalElicitationResolution("elicit_a", ["sess_1"], { nativeDelivery: false });
    expect(displayedCounts([row("sess_1", 2)])).toEqual({ sess_1: 1 });

    // The server count reached the sidebar before its drop was observed.
    expect(displayedCounts([row("sess_1", 1)])).toEqual({ sess_1: 1 });
  });

  it("does not count one observed drop against two held answers", () => {
    observeSessionPendingCounts([row("sess_1", 2)]);
    const a = beginLocalElicitationResolution("elicit_a", ["sess_1"], { nativeDelivery: false });
    const b = beginLocalElicitationResolution("elicit_b", ["sess_1"], { nativeDelivery: false });
    acknowledgeLocalElicitationResolution("elicit_a", a);
    acknowledgeLocalElicitationResolution("elicit_b", b);
    expect(displayedCounts([row("sess_1", 2)])).toEqual({ sess_1: 0 });
    expect(displayedCounts([row("sess_1", 1)])).toEqual({ sess_1: 0 });

    observeSessionPendingCounts([row("sess_1", 1)]);

    expect(displayedCounts([row("sess_1", 1)])).toEqual({ sess_1: 0 });
    // The drop releases the older answer.
    expect([...currentResolutions().answeredElicitationIds]).toEqual(["elicit_b"]);
  });

  it("clears the terminal block only when a held answer clears the last counted prompt", () => {
    observeSessionPendingCounts([row("sess_1", 1), row("sess_2", 1)]);
    beginLocalElicitationResolution("elicit_a", ["sess_1"], { nativeDelivery: false });
    beginLocalElicitationResolution("elicit_b", ["sess_2"], { nativeDelivery: false });
    const parked = {
      ...row("sess_1", 1),
      status: "running" as const,
      blocked_on: "permission prompt",
    };
    // The server already counts this answer out; the terminal is parked on something else.
    const reparked = { ...row("sess_2", 0), status: "running" as const, blocked_on: "dialog open" };
    const [held, untouched] = applyLocalElicitationResolutions(
      [parked, reparked],
      currentResolutions(),
    );
    expect(held.pending_elicitations_count).toBe(0);
    expect(held.blocked_on).toBeUndefined();
    expect(untouched).toBe(reparked);
  });

  it("never shows a negative count", () => {
    observeSessionPendingCounts([row("sess_1", 1)]);
    beginLocalElicitationResolution("elicit_a", ["sess_1"], { nativeDelivery: false });
    beginLocalElicitationResolution("elicit_b", ["sess_1"], { nativeDelivery: false });

    expect(displayedCounts([row("sess_1", 1)])).toEqual({ sess_1: 0 });
  });

  it("returns the same array and row objects when no row needs an adjustment", () => {
    const rows = [row("sess_1", 1), row("sess_2", 0)];
    observeSessionPendingCounts(rows);
    expect(applyLocalElicitationResolutions(rows, currentResolutions())).toBe(rows);

    beginLocalElicitationResolution("elicit_a", ["sess_1"], { nativeDelivery: false });
    const adjusted = applyLocalElicitationResolutions(rows, currentResolutions());

    expect(adjusted).not.toBe(rows);
    expect(adjusted[0]).not.toBe(rows[0]);
    expect(adjusted[1]).toBe(rows[1]);
  });

  it("releases a hold at once when the POST fails", () => {
    observeSessionPendingCounts([row("sess_1", 1)]);
    const token = beginLocalElicitationResolution("elicit_a", ["sess_1"], {
      nativeDelivery: false,
    });
    expect(displayedCounts([row("sess_1", 1)])).toEqual({ sess_1: 0 });
    cancelLocalElicitationResolution("elicit_a", token);

    expect(displayedCounts([row("sess_1", 1)])).toEqual({ sess_1: 1 });
    expect(currentResolutions().answeredElicitationIds.size).toBe(0);
  });

  it("releases an acknowledged hold when the session count drops", () => {
    observeSessionPendingCounts([row("sess_1", 1)]);
    const token = beginLocalElicitationResolution("elicit_a", ["sess_1"], {
      nativeDelivery: false,
    });
    acknowledgeLocalElicitationResolution("elicit_a", token);

    expect(displayedCounts([row("sess_1", 1)])).toEqual({ sess_1: 0 });
    observeSessionPendingCounts([row("sess_1", 0)]);

    expect(currentResolutions().answeredElicitationIds.size).toBe(0);
    expect(displayedCounts([row("sess_1", 0)])).toEqual({ sess_1: 0 });
  });

  it("keeps the badge hidden while the acknowledged count takes 10 seconds to drop", () => {
    observeSessionPendingCounts([row("sess_1", 1)]);
    const token = beginLocalElicitationResolution("elicit_a", ["sess_1"], {
      nativeDelivery: false,
    });
    expect(displayedCounts([row("sess_1", 1)])).toEqual({ sess_1: 0 });
    acknowledgeLocalElicitationResolution("elicit_a", token);

    vi.advanceTimersByTime(10_000);
    observeSessionPendingCounts([row("sess_1", 1)]);
    expect(displayedCounts([row("sess_1", 1)])).toEqual({ sess_1: 0 });

    expect(displayedCounts([row("sess_1", 0)])).toEqual({ sess_1: 0 });
    observeSessionPendingCounts([row("sess_1", 0)]);
    expect(displayedCounts([row("sess_1", 0)])).toEqual({ sess_1: 0 });
    expect(currentResolutions().answeredElicitationIds.size).toBe(0);
  });

  it("releases a hold whose count drop was observed before the POST returned", () => {
    observeSessionPendingCounts([row("sess_1", 1)]);
    const token = beginLocalElicitationResolution("elicit_a", ["sess_1"], {
      nativeDelivery: false,
    });
    observeSessionPendingCounts([row("sess_1", 0)]);

    expect(currentResolutions().answeredElicitationIds.size).toBe(0);
    // The late acknowledgement finds nothing to settle.
    acknowledgeLocalElicitationResolution("elicit_a", token);
    expect(currentResolutions().answeredElicitationIds.size).toBe(0);
  });

  it.each([
    ["was never loaded", []],
    ["was unloaded before the answer", [[row("sess_1", 2)], []]],
  ] as const)("shows the server count of a session that %s", (_case, observations) => {
    for (const rows of observations) observeSessionPendingCounts(rows);
    beginLocalElicitationResolution("elicit_a", ["sess_1"], { nativeDelivery: false });

    // The server already removed the answered prompt; another one is still pending.
    expect(displayedCounts([row("sess_1", 1)])).toEqual({ sess_1: 1 });
    observeSessionPendingCounts([row("sess_1", 1)]);
    expect(displayedCounts([row("sess_1", 1)])).toEqual({ sess_1: 1 });
  });

  it("releases a hold when its session returns to the rows with a lower count", () => {
    observeSessionPendingCounts([row("sess_1", 2)]);
    beginLocalElicitationResolution("elicit_a", ["sess_1"], { nativeDelivery: false });
    observeSessionPendingCounts([]);

    expect(displayedCounts([row("sess_1", 1)])).toEqual({ sess_1: 1 });
    observeSessionPendingCounts([row("sess_1", 1)]);
    expect(currentResolutions().answeredElicitationIds.size).toBe(0);
  });

  it("shows a new prompt that arrives after the answer's count drop was observed", () => {
    observeSessionPendingCounts([row("sess_1", 1)]);
    const token = beginLocalElicitationResolution("elicit_a", ["sess_1"], {
      nativeDelivery: false,
    });
    acknowledgeLocalElicitationResolution("elicit_a", token);
    observeSessionPendingCounts([row("sess_1", 0)]);
    observeSessionPendingCounts([row("sess_1", 1)]);

    expect(displayedCounts([row("sess_1", 1)])).toEqual({ sess_1: 1 });
  });

  it("shows a background replacement with unchanged count when the 30-second cap ends", () => {
    observeSessionPendingCounts([row("sess_1", 1)]);
    const token = beginLocalElicitationResolution("elicit_a", ["sess_1"], {
      nativeDelivery: false,
    });
    acknowledgeLocalElicitationResolution("elicit_a", token);
    // The count stays at 1 because the answered prompt was replaced, so no drop shows.
    observeSessionPendingCounts([row("sess_1", 1)]);

    vi.advanceTimersByTime(ACKNOWLEDGED_HOLD_CAP_MS - 1);
    expect(displayedCounts([row("sess_1", 1)])).toEqual({ sess_1: 0 });

    vi.advanceTimersByTime(1);
    expect(currentResolutions().answeredElicitationIds.size).toBe(0);
    expect(displayedCounts([row("sess_1", 1)])).toEqual({ sess_1: 1 });
  });

  it("keeps counting a prompt that arrives while an answer is held", () => {
    observeSessionPendingCounts([row("sess_1", 1)]);
    beginLocalElicitationResolution("elicit_a", ["sess_1"], { nativeDelivery: false });
    // A second prompt arrives while the first POST is still in flight.
    observeSessionPendingCounts([row("sess_1", 2)]);
    expect(displayedCounts([row("sess_1", 2)])).toEqual({ sess_1: 1 });

    // The server removed the answered prompt before the drop was observed.
    expect(displayedCounts([row("sess_1", 1)])).toEqual({ sess_1: 1 });
    observeSessionPendingCounts([row("sess_1", 1)]);
    expect(currentResolutions().answeredElicitationIds.size).toBe(0);
    expect(displayedCounts([row("sess_1", 1)])).toEqual({ sess_1: 1 });
  });

  it("gives up on a submit whose POST never returns", () => {
    observeSessionPendingCounts([row("sess_1", 1)]);
    beginLocalElicitationResolution("elicit_a", ["sess_1"], { nativeDelivery: false });

    vi.advanceTimersByTime(SUBMIT_TIMEOUT_MS - 1);
    expect(currentResolutions().answeredElicitationIds.has("elicit_a")).toBe(true);
    vi.advanceTimersByTime(1);

    expect(currentResolutions().answeredElicitationIds.size).toBe(0);
    expect(displayedCounts([row("sess_1", 1)])).toEqual({ sess_1: 1 });
  });

  it("holds an acknowledged native answer for up to 30 seconds after a slow POST", () => {
    observeSessionPendingCounts([row("sess_1", 1)]);
    const token = beginLocalElicitationResolution("elicit_a", ["sess_1"], { nativeDelivery: true });
    vi.advanceTimersByTime(10_000);
    acknowledgeLocalElicitationResolution("elicit_a", token);

    vi.advanceTimersByTime(ACKNOWLEDGED_HOLD_CAP_MS - 1);
    expect(displayedCounts([row("sess_1", 1)])).toEqual({ sess_1: 0 });

    vi.advanceTimersByTime(1);
    expect(displayedCounts([row("sess_1", 1)])).toEqual({ sess_1: 1 });
  });

  it("keeps one hold per elicitation when the same prompt is answered again", () => {
    observeSessionPendingCounts([row("sess_1", 1), row("sess_2", 1)]);
    beginLocalElicitationResolution("elicit_a", ["sess_1"], { nativeDelivery: false });
    beginLocalElicitationResolution("elicit_a", ["sess_2"], { nativeDelivery: false });

    expect(displayedCounts([row("sess_1", 1), row("sess_2", 1)])).toEqual({
      sess_1: 1,
      sess_2: 0,
    });
  });

  it("lets only the latest submission acknowledge or cancel its hold", () => {
    const older = beginLocalElicitationResolution("elicit_a", ["sess_1"], {
      nativeDelivery: false,
    });
    beginLocalElicitationResolution("elicit_a", ["sess_1"], { nativeDelivery: false });

    cancelLocalElicitationResolution("elicit_a", older);
    expect(currentResolutions().answeredElicitationIds.has("elicit_a")).toBe(true);

    // An older acknowledgement must not start the newer POST's settle window.
    acknowledgeLocalElicitationResolution("elicit_a", older);
    vi.advanceTimersByTime(SUBMIT_TIMEOUT_MS - 1);
    expect(currentResolutions().answeredElicitationIds.has("elicit_a")).toBe(true);
    vi.advanceTimersByTime(1);
    expect(currentResolutions().answeredElicitationIds.has("elicit_a")).toBe(false);
  });

  it("treats a session with no reported count as zero", () => {
    observeSessionPendingCounts([row("sess_1", 1)]);
    const token = beginLocalElicitationResolution("elicit_a", ["sess_1"], {
      nativeDelivery: false,
    });
    acknowledgeLocalElicitationResolution("elicit_a", token);
    observeSessionPendingCounts([row("sess_1", undefined)]);

    expect(currentResolutions().answeredElicitationIds.size).toBe(0);
  });
});

describe("affectedSessionIds", () => {
  it("returns the starting sessions and each ancestor once, nearest first", () => {
    const parents: Record<string, string> = { child: "parent", parent: "root" };
    const parentOf = (sessionId: string) => parents[sessionId];

    expect(affectedSessionIds(["child", "child", undefined], parentOf)).toEqual([
      "child",
      "parent",
      "root",
    ]);
  });

  it("stops on a parent cycle", () => {
    const parents: Record<string, string> = { a: "b", b: "a" };

    expect(affectedSessionIds(["a"], (sessionId) => parents[sessionId])).toEqual(["a", "b"]);
  });

  it("returns only the starting sessions when there is no parent", () => {
    expect(affectedSessionIds(["sess_1", null], NO_PARENT)).toEqual(["sess_1"]);
  });
});
