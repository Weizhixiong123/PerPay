import { randomUUID } from "node:crypto";
import { setImmediate, setTimeout as sleepTimer } from "node:timers/promises";
import type { LedgerIngestScheduler } from "../ledger/scheduler.ts";
import { CHECKOUT_SCAN_REASON } from "../ledger/service.ts";
import type { CheckoutVerification } from "../shared/checkout-verification.ts";
interface Entry {
  value: CheckoutVerification;
  scheduler: Pick<LedgerIngestScheduler, "trigger" | "health" | "nextRunAt">;
  finishedAt: number | null;
  /** Set while waiting between on-demand retries. */
  retryAt: number | null;
  /** Ends the current wait early (the customer is back on the checkout page). */
  wake: (() => void) | null;
  /** The next wait restarts the quick re-check burst. */
  restartBurst: boolean;
  lastNudgeAt: number;
}

/**
 * On-demand mode: once the customer reports a payment (or returns to the
 * checkout page), keep confirming until it is collected or the order ends.
 * A short burst of re-checks covers the seconds the bill may take to show the
 * payment; `maximumRetries` re-checks follow at the retry interval, then the
 * wait backs off to a minute until the order settles.
 */
export interface CheckoutRetryPolicy {
  /** Waits before the first re-checks; the payment usually appears in the bill within seconds. */
  readonly burstDelaysMilliseconds?: readonly number[];
  readonly retryIntervalMilliseconds: number;
  /** Re-checks at the retry interval after the burst; confirmation continues afterwards. */
  readonly maximumRetries: number;
  /** True once the order no longer needs collection (paid, closed or expired). */
  readonly settled: () => boolean;
}

/** Quick re-checks after a customer check: payments normally reach the bill within seconds. */
export const CHECKOUT_BURST_DELAYS_MILLISECONDS = Object.freeze([1_000, 2_000, 3_000]);
/** A returning customer may cut a longer wait short at most this often per order. */
export const CHECKOUT_NUDGE_SPACING_MILLISECONDS = 5_000;
/** Concurrent orders tracked; on demand an entry can stay active until its order ends. */
export const CHECKOUT_VERIFICATION_CAPACITY = 1024;
const SLOW_RETRY_DELAYS_MILLISECONDS = [30_000, 60_000] as const;
// Bounds an unexpected settle predicate; order lifetimes end well before this.
const MAXIMUM_CHECKS = 240;

/** Wait before re-check `attempt` (1-based, counted from the latest burst start). */
export function checkoutRetryDelay(policy: CheckoutRetryPolicy, attempt: number): number {
  const burst = policy.burstDelaysMilliseconds ?? [];
  if (attempt <= burst.length) return burst[attempt - 1]!;
  const fast = Math.max(0, Math.min(10, Math.floor(policy.maximumRetries)));
  const step = attempt - burst.length;
  if (step <= fast) return policy.retryIntervalMilliseconds;
  const slow = SLOW_RETRY_DELAYS_MILLISECONDS[Math.min(step - fast - 1, SLOW_RETRY_DELAYS_MILLISECONDS.length - 1)]!;
  return Math.max(policy.retryIntervalMilliseconds, slow);
}

export type CheckoutSleep = (milliseconds: number) => Promise<void>;
const defaultSleep: CheckoutSleep = (milliseconds) => sleepTimer(milliseconds, undefined, { ref: false });
/** Bounded, ephemeral, order-scoped progress. Never used as payment evidence. */
export class CheckoutVerifier {
  readonly #entries = new Map<string, Entry>();
  private readonly clock: () => number;
  private readonly sleep: CheckoutSleep;
  constructor(clock: () => number = Date.now, sleep: CheckoutSleep = defaultSleep) {
    this.clock = clock;
    this.sleep = sleep;
  }
  get(orderId: string): CheckoutVerification | undefined {
    const entry = this.#entries.get(orderId);
    if (!entry) return undefined;
    if (entry.finishedAt !== null && this.clock() - entry.finishedAt > 300000) {
      this.#entries.delete(orderId);
      return undefined;
    }
    const value = { ...entry.value };
    if (value.state === "WAITING") {
      if (entry.retryAt === null && entry.scheduler.health().inFlight) value.state = "SCANNING";
      value.retry_after_seconds = Math.max(
        1,
        Math.ceil(
          ((entry.retryAt ?? entry.scheduler.nextRunAt() ?? this.clock()) - this.clock()) / 1000,
        ),
      );
    }
    return value;
  }
  request(
    orderId: string,
    scheduler: Entry["scheduler"],
    reconcile: () => Promise<void>,
    stillCurrent: () => boolean,
    retry?: CheckoutRetryPolicy,
  ): CheckoutVerification {
    const existing = this.#entries.get(orderId);
    if (
      existing &&
      (existing.finishedAt === null ||
        this.clock() - Date.parse(existing.value.requested_at) < 5000)
    ) {
      this.#nudge(existing);
      return this.get(orderId)!;
    }
    for (const [id, entry] of this.#entries)
      if (entry.finishedAt !== null && this.clock() - entry.finishedAt > 300000)
        this.#entries.delete(id);
    if (!existing && this.#entries.size >= CHECKOUT_VERIFICATION_CAPACITY) {
      // The cache limit must not reject new work while it only retains old results.
      // Never evict an unfinished scan/reconciliation: its per-order coalescing matters.
      let oldestOrderId: string | undefined;
      let oldestFinishedAt = Number.POSITIVE_INFINITY;
      for (const [id, entry] of this.#entries) {
        if (entry.finishedAt !== null && entry.finishedAt < oldestFinishedAt) {
          oldestOrderId = id;
          oldestFinishedAt = entry.finishedAt;
        }
      }
      if (oldestOrderId === undefined)
        throw new Error("checkout verification capacity exceeded");
      this.#entries.delete(oldestOrderId);
    }
    const entry: Entry = {
      value: {
        id: randomUUID(),
        state: "WAITING",
        requested_at: new Date(this.clock()).toISOString(),
        retry_after_seconds: 1,
      },
      scheduler,
      finishedAt: null,
      retryAt: null,
      wake: null,
      restartBurst: false,
      lastNudgeAt: this.clock(),
    };
    this.#entries.set(orderId, entry);
    void this.#run(entry, reconcile, stillCurrent, retry);
    return this.get(orderId)!;
  }
  /**
   * A repeated request while confirming means the customer is back and waiting:
   * cut a longer wait short and restart the quick burst. Bounded per order; the
   * scheduler still spaces provider requests and honours cooldowns.
   */
  #nudge(entry: Entry): void {
    const now = this.clock();
    if (entry.finishedAt !== null) return;
    if (now - entry.lastNudgeAt < CHECKOUT_NUDGE_SPACING_MILLISECONDS) return;
    entry.lastNudgeAt = now;
    // During a check, the burst restarts after it.
    entry.restartBurst = true;
    if (entry.wake !== null && entry.retryAt !== null &&
      entry.retryAt - now > CHECKOUT_BURST_DELAYS_MILLISECONDS[0]!) entry.wake();
  }

  async #run(
    entry: Entry,
    reconcile: () => Promise<void>,
    stillCurrent: () => boolean,
    retry?: CheckoutRetryPolicy,
  ): Promise<void> {
    try {
      let step = 0;
      for (let attempt = 1; ; attempt++) {
        await this.#checkOnce(entry, reconcile, stillCurrent);
        // Without a policy (scheduled mode) the periodic scanner keeps collecting.
        if (!retry || retry.settled() || attempt >= MAXIMUM_CHECKS) break;
        // Not received yet: the payment may not be in the bill yet. Keep
        // confirming so a customer who already paid never has to ask again.
        if (entry.restartBurst) {
          entry.restartBurst = false;
          step = 0;
        }
        step += 1;
        const delay = checkoutRetryDelay(retry, step);
        entry.value.state = "WAITING";
        entry.retryAt = this.clock() + delay;
        await this.#wait(entry, delay);
        entry.retryAt = null;
        if (!stillCurrent()) throw new Error("runtime changed");
        if (retry.settled()) break;
        if (entry.restartBurst) {
          // Woken by the customer's return: this check starts a new burst.
          entry.restartBurst = false;
          step = 0;
        }
      }
      entry.value.state = "COMPLETED";
    } catch {
      entry.value.state = "FAILED";
    } finally {
      entry.retryAt = null;
      entry.wake = null;
      entry.finishedAt = this.clock();
      entry.value.retry_after_seconds = 0;
    }
  }

  async #wait(entry: Entry, delay: number): Promise<void> {
    const woken = new Promise<void>((resolve) => { entry.wake = resolve; });
    try {
      await Promise.race([this.sleep(delay), woken]);
    } finally {
      entry.wake = null;
    }
  }

  async #checkOnce(
    entry: Entry,
    reconcile: () => Promise<void>,
    stillCurrent: () => boolean,
  ): Promise<void> {
    entry.value.state = "WAITING";
    let complete = false;
    for (let round = 0; round < 32; round++) {
      if (!stillCurrent()) throw new Error("runtime changed");
      const result = await entry.scheduler.trigger(CHECKOUT_SCAN_REASON);
      if (!stillCurrent()) throw new Error("runtime changed");
      if (
        result.status === "COMPLETED" ||
        (result.status === "PARTIAL" && result.normalCompleted)
      ) {
        complete = true;
        break;
      }
      if (result.status !== "PARTIAL")
        throw new Error("scan did not complete");
      // Let the existing continuation timer own subsequent pages; never spin on a settled promise.
      await setImmediate();
    }
    if (!complete) throw new Error("scan is still catching up");
    entry.value.state = "RECONCILING";
    await reconcile();
    if (!stillCurrent()) throw new Error("runtime changed");
  }
}
