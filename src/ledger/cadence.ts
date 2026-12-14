import type { AppDatabase } from "../database/database.ts";
import { ON_DEMAND_SAFETY_LAG_MILLISECONDS } from "./service.ts";

const ON_DEMAND_DEADLINE_MARGIN_MILLISECONDS = 2_000;
const ON_DEMAND_DEADLINE_LOOKBACK_MILLISECONDS = 24 * 60 * 60 * 1_000;
const ON_DEMAND_LATE_RECHECK_MILLISECONDS = 10 * 60 * 1_000;

export interface LedgerScanCadence {
  readonly mode: "normal" | "active" | "tail";
  readonly intervalMilliseconds: number;
}

export interface LedgerScanCadenceOptions {
  readonly database: AppDatabase;
  readonly providerAccountKey: string;
  readonly normalIntervalMilliseconds: number;
  readonly activeIntervalMilliseconds: number;
  readonly safetyLagMilliseconds: number;
  readonly clock?: () => number;
}

/** Derives activity from durable orders, including expiries not yet materialized by a sweep. */
export class LedgerScanCadencePolicy {
  readonly #database: AppDatabase;
  readonly #providerAccountKey: string;
  readonly #normalIntervalMilliseconds: number;
  readonly #activeIntervalMilliseconds: number;
  readonly #tailMilliseconds: number;
  readonly #safetyLagMilliseconds: number;
  readonly #clock: () => number;

  constructor(options: LedgerScanCadenceOptions) {
    for (const interval of [options.normalIntervalMilliseconds, options.activeIntervalMilliseconds]) {
      if (!Number.isSafeInteger(interval) || interval < 5_000 || interval > 3_600_000) {
        throw new RangeError("ledger cadence interval is invalid");
      }
    }
    if (options.activeIntervalMilliseconds > options.normalIntervalMilliseconds) {
      throw new RangeError("active ledger interval exceeds normal interval");
    }
    if (!Number.isSafeInteger(options.safetyLagMilliseconds) ||
      options.safetyLagMilliseconds < 0 || options.safetyLagMilliseconds > 300_000) {
      throw new RangeError("ledger cadence safety lag is invalid");
    }
    this.#database = options.database;
    this.#providerAccountKey = options.providerAccountKey;
    this.#normalIntervalMilliseconds = options.normalIntervalMilliseconds;
    this.#activeIntervalMilliseconds = options.activeIntervalMilliseconds;
    this.#safetyLagMilliseconds = options.safetyLagMilliseconds;
    this.#tailMilliseconds = Math.max(60_000, options.safetyLagMilliseconds + options.activeIntervalMilliseconds);
    this.#clock = options.clock ?? (() => Date.now());
  }

  /**
   * Next on-demand background scan after `coveredFrom` (the start of the last
   * scan that reached the safe tail), or null when nothing is pending:
   * - while an unpaid order is open, poll at the active interval, so a customer
   *   who pays without pressing the button is still confirmed within seconds;
   * - after each unpaid order ends (E), once its tail is visible
   *   (E + lag + 2s: a scan at T covers T - lag in whole seconds), and again
   *   ten minutes later for payments that reach the bill late.
   */
  nextOnDemandDeadline(coveredFrom: number | null): number | null {
    const now = this.#clock();
    if (!Number.isSafeInteger(now) || now < 0) throw new RangeError("ledger cadence clock is invalid");
    const offset = Math.min(this.#safetyLagMilliseconds, ON_DEMAND_SAFETY_LAG_MILLISECONDS) + ON_DEMAND_DEADLINE_MARGIN_MILLISECONDS;
    const after = Math.max(coveredFrom ?? 0, now - ON_DEMAND_DEADLINE_LOOKBACK_MILLISECONDS);
    return this.#database.read((connection) => {
      const row = connection.prepare(
        `WITH account_orders AS (
           SELECT orders.checkout_status, orders.expires_at,
                  CASE WHEN orders.checkout_status = 'CLOSED' THEN orders.closed_at ELSE orders.expires_at END AS ended_at
             FROM collection_profile_provider_accounts AS account
             JOIN payment_orders AS orders ON orders.collection_profile_id = account.profile_id
            WHERE account.provider_account_key = ?
              AND orders.payment_status = 'UNPAID'
         ), due AS (
           SELECT ended_at + ? AS due_at FROM account_orders
           UNION ALL
           SELECT ended_at + ? AS due_at FROM account_orders
         )
         SELECT
           EXISTS (SELECT 1 FROM account_orders WHERE checkout_status = 'OPEN' AND expires_at > ?) AS open_orders,
           (SELECT MIN(due_at) FROM due WHERE due_at > ?) AS due_at`,
      ).get(
        this.#providerAccountKey, offset, offset + ON_DEMAND_LATE_RECHECK_MILLISECONDS, now, after,
      ) as { open_orders: number | bigint; due_at: number | bigint | null } | undefined;
      const candidates: number[] = [];
      if (row?.due_at !== null && row?.due_at !== undefined) {
        const dueAt = Number(row.due_at);
        if (!Number.isSafeInteger(dueAt)) throw new RangeError("order deadline is invalid");
        candidates.push(dueAt);
      }
      if (Number(row?.open_orders ?? 0) === 1) {
        candidates.push(Math.max(coveredFrom ?? now, now - this.#activeIntervalMilliseconds) + this.#activeIntervalMilliseconds);
      }
      return candidates.length ? Math.min(...candidates) : null;
    });
  }

  current(): LedgerScanCadence {
    const now = this.#clock();
    if (!Number.isSafeInteger(now) || now < 0) throw new RangeError("ledger cadence clock is invalid");
    const mode = this.#database.read((connection) => {
      const row = connection.prepare(
        `SELECT CASE
           WHEN EXISTS (
             SELECT 1
               FROM collection_profile_provider_accounts AS account
               JOIN payment_orders AS orders ON orders.collection_profile_id = account.profile_id
              WHERE account.provider_account_key = ?
                AND orders.payment_status = 'UNPAID'
                AND orders.checkout_status = 'OPEN'
                AND orders.expires_at > ?
           ) THEN 'active'
           -- EXPIRED.closed_at can be the later sweep time, not the actual expiry.
           WHEN EXISTS (
             SELECT 1
               FROM collection_profile_provider_accounts AS account
               JOIN payment_orders AS orders ON orders.collection_profile_id = account.profile_id
              WHERE account.provider_account_key = ?
                AND orders.payment_status = 'UNPAID'
                AND (CASE WHEN orders.checkout_status = 'CLOSED' THEN orders.closed_at ELSE orders.expires_at END) > ?
                AND (CASE WHEN orders.checkout_status = 'CLOSED' THEN orders.closed_at ELSE orders.expires_at END) <= ?
           ) THEN 'tail'
           ELSE 'normal'
         END AS mode`,
      ).get(this.#providerAccountKey, now, this.#providerAccountKey, now - this.#tailMilliseconds, now) as {
        mode: LedgerScanCadence["mode"];
      };
      return row.mode;
    });
    return Object.freeze({
      mode,
      intervalMilliseconds: mode === "normal" ? this.#normalIntervalMilliseconds : this.#activeIntervalMilliseconds,
    });
  }
}
