/**
 * L4.7 — one per-item deadline for the enrichment / email-verification path.
 *
 * Defect: the waterfall and the verification ladder ran a chain of independent
 * network steps (DNS MX, SMTP TCP connect + EHLO/MAIL/RCPT, LLM HTTP) with no
 * deadline on the item as a whole. A step that never completes — a blackholed
 * MX, a resolver that never answers, a socket that accepts and never speaks —
 * held the item, its credit reservation and its worker until an unrelated
 * per-socket timeout (or nothing) expired. A batch then serialized behind it.
 *
 * Fix: a single knob, LEADJIN_ITEM_DEADLINE_MS (default 8000 ms), bounds the
 * WHOLE item, not any individual network call. Every step inside the item
 * shares the same budget, so the sum of the steps cannot exceed it. A step
 * that cannot complete aborts the item with DeadlineExceeded(step) — it never
 * aborts the batch, and it never claims an email or a passed verification.
 *
 * Mechanism:
 *   - runWithItemDeadline() opens the item budget and makes it visible to the
 *     whole async call tree (AsyncLocalStorage), so every module in the path
 *     inherits it without threading a parameter through twenty functions.
 *   - withStep(step, fn) runs one network step against the remaining budget.
 *     It races the step against a timer for exactly the remaining time, so a
 *     step that ignores its own abort signal still cannot outlive the item.
 *     On expiry it destroys every socket the step opened and rejects with
 *     DeadlineExceeded carrying the step name.
 *   - userBrainClient() honours the item's AbortSignal for its HTTP legs, so an
 *     LLM call is aborted rather than left running for its 300 s default.
 *
 * The knob is read per call, so tests and operators can lower it without a
 * rebuild; a malformed value falls back to the default and logs a warning
 * rather than disabling the deadline.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import type { Socket } from 'net';

export const ITEM_DEADLINE_ENV = 'LEADJIN_ITEM_DEADLINE_MS';
export const DEFAULT_ITEM_DEADLINE_MS = 8_000;

/** The per-item budget in milliseconds. Malformed values fall back to default. */
export function getItemDeadlineMs(): number {
  const raw = process.env[ITEM_DEADLINE_ENV];
  if (raw === undefined || raw.trim() === '') return DEFAULT_ITEM_DEADLINE_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    console.warn(
      `[ItemDeadline] ${ITEM_DEADLINE_ENV}="${raw}" is not a positive number — using ${DEFAULT_ITEM_DEADLINE_MS}ms`,
    );
    return DEFAULT_ITEM_DEADLINE_MS;
  }
  return Math.floor(parsed);
}

/** Thrown when the item's shared budget expires during a named step. */
export class DeadlineExceeded extends Error {
  readonly step: string;
  readonly budgetMs: number;
  readonly elapsedMs: number;

  constructor(step: string, budgetMs: number, elapsedMs: number) {
    super(`item deadline of ${budgetMs}ms exceeded during step "${step}" after ${elapsedMs}ms`);
    this.name = 'DeadlineExceeded';
    this.step = step;
    this.budgetMs = budgetMs;
    this.elapsedMs = elapsedMs;
  }
}

export interface StepContext {
  readonly step: string;
  /** Time left for this step within the item budget (never negative). */
  readonly remainingMs: number;
  /** Aborted when the item budget expires; pass to fetch/LLM calls. */
  readonly signal: AbortSignal;
  readonly deadline: ItemDeadline;
  /** Register a socket so the deadline can destroy it when the budget expires. */
  trackSocket(socket: Socket): void;
  /** Throws DeadlineExceeded(step) if the item budget is gone. */
  assertNotExpired(): void;
}

/**
 * The item budget. One instance per item; every step in the item draws from
 * the same clock, so the sum of all steps is bounded by budgetMs.
 */
export class ItemDeadline {
  readonly budgetMs: number;
  readonly step: string;
  readonly startedAt = Date.now();
  readonly controller = new AbortController();
  readonly signal = this.controller.signal;

  private readonly sockets = new Set<Socket>();
  private hardTimer?: NodeJS.Timeout;
  private fired = false;

  constructor(step: string, budgetMs: number = getItemDeadlineMs()) {
    this.step = step;
    this.budgetMs = budgetMs;
    // Hard stop: fires even if a step never registers a socket or a timer of
    // its own. Aborting the signal and destroying tracked sockets is what
    // actually frees the connection, not just the promise.
    this.hardTimer = setTimeout(() => this.fire(), budgetMs);
    this.hardTimer.unref?.();
  }

  get elapsedMs(): number {
    return Date.now() - this.startedAt;
  }

  get remainingMs(): number {
    return Math.max(0, this.budgetMs - this.elapsedMs);
  }

  get expired(): boolean {
    return this.fired;
  }

  trackSocket(socket: Socket): void {
    this.sockets.add(socket);
    socket.once('close', () => this.sockets.delete(socket));
    socket.once('error', () => this.sockets.delete(socket));
  }

  private fire(): void {
    if (this.fired) return;
    this.fired = true;
    for (const socket of Array.from(this.sockets)) {
      try {
        socket.destroy();
      } catch {
        /* already closed */
      }
    }
    this.controller.abort(new DeadlineExceeded(this.step, this.budgetMs, this.elapsedMs));
  }

  assertNotExpired(step: string): void {
    if (this.fired || this.remainingMs <= 0) {
      throw new DeadlineExceeded(step, this.budgetMs, this.elapsedMs);
    }
  }

  /**
   * Run one network step against the item's remaining budget.
   *
   * The step is raced against a timer for exactly the remaining time, so the
   * sum of all steps cannot exceed the item budget. When the timer wins, the
   * sockets opened by the step are destroyed and the rejection names the step.
   * A step that resolves first clears its timer and leaves the item budget
   * intact for the next step.
   */
  async run<T>(step: string, fn: (ctx: StepContext) => Promise<T>): Promise<T> {
    this.assertNotExpired(step);

    const ctx: StepContext = {
      step,
      get remainingMs() {
        return this.deadline.remainingMs;
      },
      signal: this.signal,
      deadline: this,
      trackSocket: (socket) => this.trackSocket(socket),
      assertNotExpired: () => this.assertNotExpired(step),
    };

    // The getter above binds to the deadline, not to the context object.
    const remaining = this.remainingMs;
    if (remaining <= 0) throw new DeadlineExceeded(step, this.budgetMs, this.elapsedMs);

    let timer: NodeJS.Timeout | undefined;
    const budget = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        this.fire();
        reject(new DeadlineExceeded(step, this.budgetMs, this.elapsedMs));
      }, remaining);
      timer.unref?.();
    });

    const work = Promise.resolve().then(() => fn(ctx));
    // The race owns the outcome. A late rejection from the step must not
    // surface as an unhandled rejection once the budget already fired.
    work.catch(() => {
      /* handled by the race */
    });

    try {
      return await Promise.race([work, budget]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  close(): void {
    if (this.hardTimer) clearTimeout(this.hardTimer);
  }
}

const itemStore = new AsyncLocalStorage<ItemDeadline>();

export function currentItemDeadline(): ItemDeadline | undefined {
  return itemStore.getStore();
}

/** The ambient item signal, or undefined outside an item (callers keep their own). */
export function currentItemSignal(): AbortSignal | undefined {
  return itemStore.getStore()?.signal;
}

/** Open one item budget for the duration of fn. */
export function runWithItemDeadline<T>(
  step: string,
  fn: () => Promise<T>,
  budgetMs?: number,
): Promise<T> {
  const deadline = new ItemDeadline(step, budgetMs);
  return itemStore.run(deadline, fn).finally(() => deadline.close());
}

/**
 * Run one step inside the ambient item budget. Outside an item this opens a
 * fresh default-budget item for the step only, so a direct call to a verifier
 * cannot hang either — it is bounded by the same knob.
 */
export async function withStep<T>(step: string, fn: (ctx: StepContext) => Promise<T>): Promise<T> {
  const ambient = currentItemDeadline();
  const deadline = ambient ?? new ItemDeadline('item');
  const owned = ambient === undefined;
  try {
    return await deadline.run(step, fn);
  } finally {
    if (owned) deadline.close();
  }
}