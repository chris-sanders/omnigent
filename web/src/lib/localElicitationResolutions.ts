// Subtract locally submitted answers from derived pending counts until the server
// reflects them, the POST fails, or a timeout passes. Never write the overlay to the
// react-query cache, so a stream frame already in flight cannot revert an answer.

import { useEffect, useMemo, useSyncExternalStore } from "react";
import type { Conversation } from "@/hooks/useConversations";

/** Stop holding a verdict whose POST has not returned after this long. */
export const SUBMIT_TIMEOUT_MS = 15_000;
/** Bound how long an unseen replacement can remain hidden when the count does not drop. */
export const ACKNOWLEDGED_HOLD_CAP_MS = 30_000;

interface Hold {
  /**
   * Each session whose server count still includes this prompt, mapped to its
   * latest raw row. Only sessions loaded at submit are held.
   */
  readonly counts: Map<string, PendingCountRow>;
  /** Identifies the submission that owns the hold. */
  readonly token: number;
  timer: ReturnType<typeof setTimeout>;
}

export interface HeldSession {
  /** Answered prompts its last observed count includes. */
  readonly answers: number;
  /** That last observed count. */
  readonly observedCount: number;
}

export interface LocalElicitationResolutions {
  /** Held sessions by id. A session not loaded when its prompt was answered is not held. */
  readonly heldBySession: ReadonlyMap<string, HeldSession>;
  /** Elicitation ids answered locally and not yet released. */
  readonly answeredElicitationIds: ReadonlySet<string>;
}

// Insertion order is the age order: a re-begun elicitation moves to the end.
const holds = new Map<string, Hold>();
let lastObservedRows = new Map<string, PendingCountRow>();
type PendingCountRow = Pick<Conversation, "id" | "pending_elicitations_count"> &
  Partial<Pick<Conversation, "updated_at" | "pending_elicitations_revision">>;
interface CountSource {
  rows: readonly PendingCountRow[];
  summary: boolean;
}
let sidebarRows: readonly PendingCountRow[] = [];
const additionalRows = new Map<symbol, CountSource>();
let seenRows = new WeakSet<PendingCountRow>();
const listeners = new Set<() => void>();
const EMPTY_RESOLUTIONS: LocalElicitationResolutions = {
  heldBySession: new Map(),
  answeredElicitationIds: new Set(),
};
let resolutions: LocalElicitationResolutions = EMPTY_RESOLUTIONS;
let lastToken = 0;

function publish(): void {
  const heldBySession = new Map<string, HeldSession>();
  for (const hold of holds.values()) {
    // Every hold on a session carries the same observed count.
    for (const [sessionId, row] of hold.counts) {
      const answers = (heldBySession.get(sessionId)?.answers ?? 0) + 1;
      heldBySession.set(sessionId, { answers, observedCount: row.pending_elicitations_count ?? 0 });
    }
  }
  resolutions = { heldBySession, answeredElicitationIds: new Set(holds.keys()) };
  for (const listener of listeners) listener();
}

function releaseHold(elicitationId: string): void {
  const hold = holds.get(elicitationId);
  if (hold === undefined) return;
  clearTimeout(hold.timer);
  holds.delete(elicitationId);
  publish();
}

/** Release up to `amount` holds for `sessionId`, oldest first. */
function releaseHoldsForCountDrop(sessionId: string, amount: number): boolean {
  let remaining = amount;
  let changed = false;
  for (const [elicitationId, hold] of holds) {
    if (remaining === 0) break;
    if (!hold.counts.delete(sessionId)) continue;
    remaining -= 1;
    changed = true;
    if (hold.counts.size === 0) {
      clearTimeout(hold.timer);
      holds.delete(elicitationId);
    }
  }
  return changed;
}

/** A held session's last observed row, including its count version. */
function heldRow(sessionId: string): PendingCountRow | undefined {
  for (const hold of holds.values()) {
    const row = hold.counts.get(sessionId);
    if (row !== undefined) return row;
  }
  return undefined;
}

/**
 * Hold the sidebar counts of `sessionIds` down by one for an answer that is
 * being submitted. Only sessions in the latest observation are held, since a
 * count first read after the answer may or may not include it. Re-beginning an
 * elicitation replaces its earlier hold.
 *
 * @param elicitationId - Prompt the user answered, e.g. `"elicit_abc123"`.
 * @param sessionIds - Sessions whose server count includes the prompt.
 * @param _options - Retained for callers that identify native-terminal prompts.
 * @returns A token that only this submission's acknowledge or cancel accepts.
 */
export function beginLocalElicitationResolution(
  elicitationId: string,
  sessionIds: readonly string[],
  _options?: { nativeDelivery: boolean },
): number {
  const previous = holds.get(elicitationId);
  if (previous !== undefined) clearTimeout(previous.timer);
  holds.delete(elicitationId);
  lastToken += 1;
  const counts = new Map<string, PendingCountRow>();
  for (const sessionId of sessionIds) {
    const row = lastObservedRows.get(sessionId);
    if (row !== undefined) counts.set(sessionId, row);
  }
  holds.set(elicitationId, {
    counts,
    token: lastToken,
    timer: setTimeout(() => releaseHold(elicitationId), SUBMIT_TIMEOUT_MS),
  });
  publish();
  return lastToken;
}

/**
 * Mark the POST for `elicitationId` as accepted by the server. The hold stays
 * until a count drop is observed or the cap passes. A later submission's hold
 * is left alone.
 */
export function acknowledgeLocalElicitationResolution(elicitationId: string, token: number): void {
  const hold = holds.get(elicitationId);
  if (hold?.token !== token) return;
  clearTimeout(hold.timer);
  hold.timer = setTimeout(() => releaseHold(elicitationId), ACKNOWLEDGED_HOLD_CAP_MS);
}

/** Drop the hold at once because its POST failed. A later submission's hold is left alone. */
export function cancelLocalElicitationResolution(elicitationId: string, token: number): void {
  if (holds.get(elicitationId)?.token === token) releaseHold(elicitationId);
}

/**
 * Reconcile holds against the server counts the sidebar has just read.
 *
 * Call with raw rows (before `applyLocalElicitationResolutions`). A decrease
 * against a session's previously observed count releases that many of its
 * holds, oldest first. Any change, including an increase from a new prompt,
 * becomes the observed count of the holds that remain. A held session whose
 * row was unloaded is compared with its count when last observed.
 *
 * @param rows - Loaded session rows with the server's pending counts.
 */
export function observeSessionPendingCounts(rows: readonly PendingCountRow[]): void {
  const previous = sidebarRows;
  sidebarRows = rows;
  reconcileSourceRows(rows, previous, false);
}

function samePendingVersion(left: PendingCountRow, right: PendingCountRow): boolean {
  const revision = left.pending_elicitations_revision;
  const otherRevision = right.pending_elicitations_revision;
  if (revision !== undefined && otherRevision !== undefined && revision !== otherRevision)
    return false;
  return (left.updated_at ?? 0) === (right.updated_at ?? 0);
}

function loadedSources(): CountSource[] {
  return [...additionalRows.values(), { rows: sidebarRows, summary: false }];
}

/** Reconcile one source's raw updates and withdrawals. */
function reconcileSourceRows(
  rows: readonly PendingCountRow[],
  previousRows: readonly PendingCountRow[],
  summary: boolean,
): void {
  const previousById = new Map(previousRows.map((row) => [row.id, row]));
  const currentIds = new Set(rows.map((row) => row.id));
  const sources = loadedSources();
  for (const previous of previousRows) {
    if (currentIds.has(previous.id)) continue;
    // Removing a source cannot turn another source's older row into a count drop.
    if (!sources.some((source) => source.rows.some((row) => row.id === previous.id)))
      lastObservedRows.delete(previous.id);
  }
  let changed = false;
  for (const incoming of rows) {
    const oldSourceRow = previousById.get(incoming.id);
    if (oldSourceRow === incoming) continue;
    const seen = seenRows.has(incoming);
    seenRows.add(incoming);
    const previous = lastObservedRows.get(incoming.id) ?? heldRow(incoming.id);
    // Re-registering a cached row is not a new server observation.
    if (oldSourceRow === undefined && seen) {
      const previousIsSummary = sources.some(
        (source) => source.summary && previous !== undefined && source.rows.includes(previous),
      );
      if (
        !summary &&
        !heldRow(incoming.id) &&
        previousIsSummary &&
        previous &&
        samePendingVersion(incoming, previous)
      )
        lastObservedRows.set(incoming.id, incoming);
      else if (!lastObservedRows.has(incoming.id))
        lastObservedRows.set(incoming.id, previous ?? incoming);
      continue;
    }
    let row = incoming;
    // Initial equal-version snapshots prefer full rows; a later read can settle a hold.
    if (summary && oldSourceRow === undefined && !heldRow(incoming.id)) {
      for (const source of sources) {
        if (source.summary) continue;
        const full = source.rows.find(
          (candidate) => candidate.id === incoming.id && samePendingVersion(candidate, incoming),
        );
        if (full) row = full;
      }
    }
    lastObservedRows.set(incoming.id, row);
    if (previous === undefined) continue;
    const count = row.pending_elicitations_count ?? 0;
    const previousCount = previous.pending_elicitations_count ?? 0;
    if (count < previousCount) {
      changed = releaseHoldsForCountDrop(incoming.id, previousCount - count) || changed;
    }
    for (const hold of holds.values()) {
      if (hold.counts.has(incoming.id)) {
        hold.counts.set(incoming.id, row);
        if (count !== previousCount) changed = true;
      }
    }
  }
  if (changed) publish();
}

/** Register raw rows that can be present without a sidebar list row. */
export function createPendingCountSource(summary = false) {
  const key = Symbol();
  return {
    observe(rows: readonly PendingCountRow[]) {
      const previous = additionalRows.get(key)?.rows ?? [];
      additionalRows.delete(key);
      additionalRows.set(key, { rows, summary });
      reconcileSourceRows(rows, previous, summary);
    },
    dispose() {
      const previous = additionalRows.get(key)?.rows ?? [];
      additionalRows.delete(key);
      reconcileSourceRows([], previous, summary);
    },
  };
}

/** Observe raw rows for a mounted React reader. */
export function useObserveSessionPendingCounts(
  rows: readonly PendingCountRow[],
  summary = false,
): void {
  const source = useMemo(() => createPendingCountSource(summary), [summary]);
  useEffect(() => source.observe(rows), [source, rows]);
  useEffect(() => () => source.dispose(), [source]);
}

/**
 * Subtract held answers from the server counts of their sessions.
 *
 * Rows without a hold are returned as-is; the array is returned unchanged
 * when no row needs an adjustment. Apply once, to raw rows.
 *
 * A count below the session's observed count shows the server counting
 * held answers out, so they are not subtracted again before the drop is
 * observed.
 *
 * @param rows - Session rows carrying the server's pending counts.
 * @param held - The current holds, from `useLocalElicitationResolutions`.
 * @returns The same rows, with `pending_elicitations_count` lowered where held,
 *   and the terminal block cleared where that leaves no counted prompt.
 */
export function applyLocalElicitationResolutions(
  rows: Conversation[],
  held: LocalElicitationResolutions,
): Conversation[] {
  const { heldBySession } = held;
  if (heldBySession.size === 0) return rows;
  let changed = false;
  const adjusted = rows.map((row) => {
    const session = heldBySession.get(row.id);
    if (session === undefined) return row;
    const count = row.pending_elicitations_count ?? 0;
    const countedOut = Math.min(session.answers, Math.max(0, session.observedCount - count));
    const effective = Math.max(0, count - (session.answers - countedOut));
    if (effective === count) return row;
    changed = true;
    // Answering the last counted prompt normally ends the terminal block it parked on.
    return {
      ...row,
      pending_elicitations_count: effective,
      blocked_on: effective === 0 ? undefined : row.blocked_on,
    };
  });
  return changed ? adjusted : rows;
}

/**
 * Sessions whose pending counts include a prompt answered in `sessionIds`:
 * each starting session plus its ancestors, which the server mirrors prompts into.
 *
 * @param sessionIds - The session the card belongs to and the session that
 *   owns the prompt, e.g. `["conv_parent", "conv_child"]`.
 * @param parentOf - Returns a session's parent id, or nullish for a root.
 */
export function affectedSessionIds(
  sessionIds: readonly (string | null | undefined)[],
  parentOf: (sessionId: string) => string | null | undefined,
): string[] {
  const affected = new Set<string>();
  for (const sessionId of sessionIds) {
    let current: string | null | undefined = sessionId;
    while (current && !affected.has(current)) {
      affected.add(current);
      current = parentOf(current);
    }
  }
  return [...affected];
}

/** Listen for changes to locally submitted answers. */
export function subscribeLocalElicitationResolutions(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Current holds, read outside React. */
export function getLocalElicitationResolutions(): LocalElicitationResolutions {
  return resolutions;
}

/** Current holds; re-renders the caller when they change. */
export function useLocalElicitationResolutions(): LocalElicitationResolutions {
  return useSyncExternalStore(
    subscribeLocalElicitationResolutions,
    getLocalElicitationResolutions,
    getLocalElicitationResolutions,
  );
}

/** Clear all holds and observations. For test isolation only. */
export function resetLocalElicitationResolutionsForTests(): void {
  for (const hold of holds.values()) clearTimeout(hold.timer);
  holds.clear();
  sidebarRows = [];
  additionalRows.clear();
  seenRows = new WeakSet();
  lastObservedRows = new Map();
  publish();
}
