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
}

/**
 * On-demand mode: once the customer reports a payment, keep confirming until
 * it is collected or the order ends. The first re-check waits only for the
 * scan safety lag; `maximumRetries` fast re-checks follow at the retry
 * interval, then the wait backs off to a minute until the order settles.
 */
export interface CheckoutRetryPolicy {
  /** Delay from the customer's click to the first re-check: the check's safety lag plus a margin. */
  readonly firstRetryDelayMilliseconds?: number;
  readonly retryIntervalMilliseconds: number;
  /** Fast re-checks before backing off; confirmation continues afterwards. */
  readonly maximumRetries: number;
  /** True once the order no longer needs collection (paid, closed or expired). */
  readonly settled: () => boolean;
}

/** Concurrent orders tracked; on demand an entry can stay active until its order ends. */
export const CHECKOUT_VERIFICATION_CAPACITY = 1024;
const SLOW_RETRY_DELAYS_MILLISECONDS = [30_000, 60_000] as const;
// Bounds an unexpected settle predicate; order lifetimes end well before this.
const MAXIMUM_CHECKS = 240;

/** Wait before re-check `attempt` (1-based). */
export function checkoutRetryDelay(policy: CheckoutRetryPolicy, attempt: number): number {
  const fast = Math.max(0, Math.min(10, Math.floor(policy.maximumRetries)));
  if (attempt === 1 && fast > 0 && policy.firstRetryDelayMilliseconds !== undefined) {
    return Math.min(policy.retryIntervalMilliseconds, policy.firstRetryDelayMilliseconds);
  }
  if (attempt <= fast) return policy.retryIntervalMilliseconds;
  const slow = SLOW_RETRY_DELAYS_MILLISECONDS[Math.min(attempt - fast - 1, SLOW_RETRY_DELAYS_MILLISECONDS.length - 1)]!;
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
    )
      return this.get(orderId)!;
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
    };
    this.#entries.set(orderId, entry);
    void this.#run(entry, reconcile, stillCurrent, retry);
    return this.get(orderId)!;
  }
  async #run(
    entry: Entry,
    reconcile: () => Promise<void>,
    stillCurrent: () => boolean,
    retry?: CheckoutRetryPolicy,
  ): Promise<void> {
    const requestedAt = this.clock();
    try {
      for (let attempt = 1; ; attempt++) {
        await this.#checkOnce(entry, reconcile, stillCurrent);
        // Without a policy (scheduled mode) the periodic scanner keeps collecting.
        if (!retry || retry.settled() || attempt >= MAXIMUM_CHECKS) break;
        // Not received yet: the payment may not be in the bill yet. Keep
        // confirming so a customer who already paid never has to ask again.
        // The first re-check is timed from the click, not from when the first check finished.
        const delay = attempt === 1 && retry.firstRetryDelayMilliseconds !== undefined
          ? Math.max(0, requestedAt + checkoutRetryDelay(retry, attempt) - this.clock())
          : checkoutRetryDelay(retry, attempt);
        entry.value.state = "WAITING";
        entry.retryAt = this.clock() + delay;
        await this.sleep(delay);
        entry.retryAt = null;
        if (!stillCurrent()) throw new Error("runtime changed");
        if (retry.settled()) break;
      }
      entry.value.state = "COMPLETED";
    } catch {
      entry.value.state = "FAILED";
    } finally {
      entry.retryAt = null;
      entry.finishedAt = this.clock();
      entry.value.retry_after_seconds = 0;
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
