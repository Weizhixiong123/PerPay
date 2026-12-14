import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { setImmediate } from "node:timers/promises";
import { CHECKOUT_BURST_DELAYS_MILLISECONDS, CHECKOUT_NUDGE_SPACING_MILLISECONDS, CHECKOUT_VERIFICATION_CAPACITY, CheckoutVerifier } from "../src/runtime/checkout-verification.ts";
import type { LedgerScanResult } from "../src/ledger/service.ts";
import type { LedgerIngestScheduler } from "../src/ledger/scheduler.ts";
const result = (status: LedgerScanResult["status"] = "COMPLETED") =>
  ({ status, normalCompleted: status === "COMPLETED" }) as LedgerScanResult;
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((yes) => {
    resolve = yes;
  });
  return { promise, resolve };
}
describe("checkout verification progress", () => {
  it("coalesces an order and waits for reconciliation after actual collection", async () => {
    const scan = deferred<LedgerScanResult>(),
      reconciliation = deferred<void>();
    let calls = 0,
      running = false;
    const scheduler = {
      trigger: () => {
        calls++;
        return scan.promise;
      },
      health: () => ({ inFlight: running }),
      nextRunAt: () => 10000,
    } as unknown as LedgerIngestScheduler;
    const verifier = new CheckoutVerifier(() => 5000);
    const first = verifier.request(
      "order-a",
      scheduler,
      () => reconciliation.promise,
      () => true,
    );
    assert.equal(first.state, "WAITING");
    assert.equal(first.retry_after_seconds, 5);
    assert.equal(
      verifier.request(
        "order-a",
        scheduler,
        () => reconciliation.promise,
        () => true,
      ).id,
      first.id,
    );
    assert.equal(calls, 1);
    assert.equal(verifier.get("order-b"), undefined);
    running = true;
    assert.equal(verifier.get("order-a")?.state, "SCANNING");
    scan.resolve(result());
    await setImmediate();
    assert.equal(verifier.get("order-a")?.state, "RECONCILING");
    reconciliation.resolve();
    await setImmediate();
    assert.equal(verifier.get("order-a")?.state, "COMPLETED");
    assert.equal(
      verifier.request(
        "order-a",
        scheduler,
        async () => {},
        () => true,
      ).id,
      first.id,
    );
  });
  for (const failure of ["scan", "reconcile", "runtime"])
    it("never calls a failed " + failure + " check complete", async () => {
      const scheduler = {
        trigger: async () =>
          result(failure === "scan" ? "FAILED" : "COMPLETED"),
        health: () => ({ inFlight: false }),
        nextRunAt: () => null,
      } as unknown as LedgerIngestScheduler;
      const verifier = new CheckoutVerifier();
      verifier.request(
        "a",
        scheduler,
        async () => {
          if (failure === "reconcile") throw Error("failure");
        },
        () => failure !== "runtime",
      );
      await setImmediate();
      assert.equal(verifier.get("a")?.state, "FAILED");
    });
  it("keeps progress ephemeral across coordinator replacement", () => {
    const verifier = new CheckoutVerifier();
    assert.equal(verifier.get("unknown"), undefined);
  });
});


describe("checkout verification capacity", () => {
  for (const terminal of ["COMPLETED", "FAILED"] as const) {
    it("evicts old " + terminal + " results before rejecting a new order", async () => {
      let now = 0;
      const scheduler = {
        trigger: async () => result(terminal),
        health: () => ({ inFlight: false }), nextRunAt: () => null,
      } as unknown as LedgerIngestScheduler;
      const verifier = new CheckoutVerifier(() => now);
      for (let index = 0; index < CHECKOUT_VERIFICATION_CAPACITY; index++) {
        verifier.request("order-" + index, scheduler, async () => {}, () => true);
        await setImmediate();
        now++;
      }
      assert.equal(verifier.get("order-0")?.state, terminal);
      const recentId = verifier.get(`order-${CHECKOUT_VERIFICATION_CAPACITY - 1}`)?.id;
      const next = verifier.request(`order-${CHECKOUT_VERIFICATION_CAPACITY}`, scheduler, async () => {}, () => true);
      assert.ok(next.id);
      assert.equal(verifier.get("order-0"), undefined);
      assert.equal(verifier.get("order-1")?.state, terminal);
      assert.equal(verifier.request(`order-${CHECKOUT_VERIFICATION_CAPACITY - 1}`, scheduler, async () => {}, () => true).id, recentId);
      await setImmediate();
      assert.equal(verifier.get(`order-${CHECKOUT_VERIFICATION_CAPACITY}`)?.state, terminal);
    });
  }

  it("keeps an unfinished order coalesced when completed records are evicted", async () => {
    const scan = deferred<LedgerScanResult>();
    let activeCalls = 0;
    const active = {
      trigger: () => { activeCalls++; return scan.promise; },
      health: () => ({ inFlight: true }), nextRunAt: () => null,
    } as unknown as LedgerIngestScheduler;
    const completed = {
      trigger: async () => result(), health: () => ({ inFlight: false }), nextRunAt: () => null,
    } as unknown as LedgerIngestScheduler;
    const verifier = new CheckoutVerifier(() => 1000);
    const first = verifier.request("active", active, async () => {}, () => true);
    for (let index = 0; index < CHECKOUT_VERIFICATION_CAPACITY - 1; index++) {
      verifier.request("done-" + index, completed, async () => {}, () => true);
      await setImmediate();
    }
    verifier.request("new", completed, async () => {}, () => true);
    assert.equal(verifier.get("done-0"), undefined);
    assert.equal(verifier.get("active")?.id, first.id);
    assert.equal(verifier.request("active", active, async () => {}, () => true).id, first.id);
    assert.equal(activeCalls, 1);
    scan.resolve(result());
    await setImmediate();
    assert.equal(verifier.get("active")?.state, "COMPLETED");
  });

  it("still rejects overflow when all records are active and recovers when they finish", async () => {
    const scan = deferred<LedgerScanResult>();
    const scheduler = {
      trigger: () => scan.promise, health: () => ({ inFlight: true }), nextRunAt: () => null,
    } as unknown as LedgerIngestScheduler;
    const verifier = new CheckoutVerifier(() => 1000);
    for (let index = 0; index < CHECKOUT_VERIFICATION_CAPACITY; index++) verifier.request("active-" + index, scheduler, async () => {}, () => true);
    assert.throws(() => verifier.request("overflow", scheduler, async () => {}, () => true), /capacity exceeded/);
    const firstId = verifier.get("active-0")?.id;
    assert.equal(verifier.request("active-0", scheduler, async () => {}, () => true).id, firstId);
    scan.resolve(result());
    await setImmediate();
    assert.ok(verifier.request("overflow", scheduler, async () => {}, () => true).id);
    await setImmediate();
    assert.equal(verifier.get("overflow")?.state, "COMPLETED");
  });
});

describe("on-demand checkout confirmation", () => {
  function harness(paidAfterChecks: number | null, expiresAfterChecks: number | null = null) {
    let now = 1_000_000, checks = 0;
    const sleeps: number[] = [];
    const scheduler = {
      trigger: async () => { checks++; return result(); },
      health: () => ({ inFlight: false }),
      nextRunAt: () => null,
    } as unknown as LedgerIngestScheduler;
    const verifier = new CheckoutVerifier(() => now, async (milliseconds) => {
      sleeps.push(milliseconds);
      now += milliseconds;
    });
    const retry = {
      burstDelaysMilliseconds: CHECKOUT_BURST_DELAYS_MILLISECONDS,
      retryIntervalMilliseconds: 15_000,
      maximumRetries: 3,
      settled: () => (paidAfterChecks !== null && checks >= paidAfterChecks) ||
        (expiresAfterChecks !== null && checks >= expiresAfterChecks),
    };
    return { verifier, scheduler, retry, sleeps, checks: () => checks };
  }
  const settle = async () => { for (let i = 0; i < 400; i += 1) await setImmediate(); };

  it("re-checks in a quick burst, then backs off and keeps confirming until the order ends", async () => {
    const h = harness(null, 11);
    h.verifier.request("order-r", h.scheduler, async () => undefined, () => true, h.retry);
    await settle();
    assert.equal(h.checks(), 11);
    assert.deepEqual(h.sleeps, [1_000, 2_000, 3_000, 15_000, 15_000, 15_000, 30_000, 60_000, 60_000, 60_000]);
    assert.equal(h.verifier.get("order-r")?.state, "COMPLETED");
  });

  it("stops as soon as the payment is confirmed", async () => {
    const h = harness(2);
    h.verifier.request("order-s", h.scheduler, async () => undefined, () => true, h.retry);
    await settle();
    assert.equal(h.checks(), 2);
    assert.deepEqual(h.sleeps, [1_000]);
    assert.equal(h.verifier.get("order-s")?.state, "COMPLETED");
  });

  it("reports the wait and coalesces repeated clicks while confirming", async () => {
    const h = harness(null);
    let release!: () => void;
    const verifier = new CheckoutVerifier(() => 1_000_000, () => new Promise<void>(resolve => { release = resolve; }));
    const first = verifier.request("order-w", h.scheduler, async () => undefined, () => true, h.retry);
    for (let i = 0; i < 10; i += 1) await setImmediate();
    const waiting = verifier.get("order-w");
    assert.equal(waiting?.state, "WAITING");
    assert.equal(waiting?.retry_after_seconds, 1);
    assert.equal(verifier.request("order-w", h.scheduler, async () => undefined, () => true, h.retry).id, first.id);
    assert.equal(h.checks(), 1);
    release();
  });

  it("checks at once and restarts the burst when the customer returns during a long wait", async () => {
    let now = 1_000_000, checks = 0;
    const waits: { milliseconds: number; resolve: () => void }[] = [];
    const scheduler = {
      trigger: async () => { checks++; return result(); },
      health: () => ({ inFlight: false }),
      nextRunAt: () => null,
    } as unknown as LedgerIngestScheduler;
    const verifier = new CheckoutVerifier(() => now,
      (milliseconds) => new Promise<void>(resolve => { waits.push({ milliseconds, resolve }); }));
    const retry = { burstDelaysMilliseconds: CHECKOUT_BURST_DELAYS_MILLISECONDS, retryIntervalMilliseconds: 15_000, maximumRetries: 3, settled: () => false };
    const first = verifier.request("order-n", scheduler, async () => undefined, () => true, retry);
    await settle();
    // Let the burst run out: the next wait is the 15-second retry interval.
    for (const expected of [1_000, 2_000, 3_000]) {
      assert.equal(waits.at(-1)?.milliseconds, expected);
      now += expected;
      waits.at(-1)!.resolve();
      await settle();
    }
    assert.equal(waits.at(-1)?.milliseconds, 15_000);
    assert.equal(checks, 4);
    now += 6_000;
    assert.equal(verifier.request("order-n", scheduler, async () => undefined, () => true, retry).id, first.id);
    await settle();
    assert.equal(checks, 5);
    assert.equal(waits.at(-1)?.milliseconds, 1_000);
    // A second return within the nudge spacing does not add requests.
    now += 1_000;
    verifier.request("order-n", scheduler, async () => undefined, () => true, retry);
    await settle();
    assert.equal(checks, 5);
    assert.ok(CHECKOUT_NUDGE_SPACING_MILLISECONDS > 1_000);
  });

  it("stops confirming when the runtime changes", async () => {
    const h = harness(null);
    let current = true;
    const verifier = new CheckoutVerifier(() => 1_000_000, async () => { current = false; });
    verifier.request("order-x", h.scheduler, async () => undefined, () => current, h.retry);
    await settle();
    assert.equal(h.checks(), 1);
    assert.equal(verifier.get("order-x")?.state, "FAILED");
  });

  it("does not retry without a policy (scheduled mode)", async () => {
    const h = harness(null);
    h.verifier.request("order-n", h.scheduler, async () => undefined, () => true);
    await settle();
    assert.equal(h.checks(), 1);
    assert.deepEqual(h.sleeps, []);
  });
});
