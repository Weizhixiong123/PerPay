// Shared by new-database initialization and the first provider settings form.
// Existing configurations and legacy API updates retain their saved cadence.
export const PROVIDER_TIMING_DEFAULTS = Object.freeze({
  timeoutMilliseconds: 8000,
  safetyLagSeconds: 10,
  scanIntervalSeconds: 60,
  activeScanIntervalSeconds: 8,
  maximumSuccessAgeSeconds: 120,
});
// On-demand collection: retries after the customer reports a payment.
export const CHECKOUT_VERIFICATION_DEFAULTS = Object.freeze({
  retryIntervalSeconds: 15,
  maximumRetries: 3,
});
export type ProviderScanMode = "SCHEDULED" | "ON_DEMAND";
