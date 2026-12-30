/**
 * Retry policy for registry requests. Pure: the fetch loop asks whether a
 * failed attempt should be retried and how long to wait first.
 */

import { errorText } from "./error-text_logic.ts";
import type { FetchOutcome } from "./pipeline_logic.ts";

/** Wall-clock budget for one attempt, including reading the body. */
export const REQUEST_TIMEOUT_MS = 30_000;

/** Pause before the second and third attempts. Its length caps the attempts. */
const RETRY_DELAYS_MS: readonly number[] = [500, 1500];

export type AttemptFailure =
  /** The registry answered with a non-2xx status. */
  | { readonly kind: "status"; readonly status: number }
  /** No complete answer: a network error or timeout, up to the body's end. */
  | { readonly kind: "thrown"; readonly cause: unknown };

export function isTransient(result: AttemptFailure): boolean {
  if (result.kind === "thrown") {
    return true;
  }
  return result.status >= 500 || result.status === 429;
}

/**
 * Milliseconds to wait before retrying after the given attempt (1-based),
 * or null when the failure is final: a non-transient status, or the last
 * attempt already made.
 */
export function retryDelay(
  result: AttemptFailure,
  attempt: number,
): number | null {
  if (!isTransient(result)) {
    return null;
  }
  return RETRY_DELAYS_MS[attempt - 1] ?? null;
}

export function failureMessage(
  name: string,
  detail: string,
  attempts: number,
): string {
  const suffix = attempts > 1 ? ` (after ${attempts} attempts)` : "";
  return `failed to fetch '${name}' from registry: ${detail}${suffix}`;
}

/**
 * What an error says, with the reason fetch keeps apart: its own message is
 * only "fetch failed" or "terminated". A host whose every address failed gives
 * a reason with an empty message, which leaves the code to tell.
 */
export function errorDetail(error: unknown): string {
  if (!(error instanceof Error)) {
    return errorText(error);
  }
  const { message, cause } = error;
  if (!(cause instanceof Error)) {
    return message;
  }
  const code = "code" in cause ? errorText(cause.code) : "";
  return `${message}: ${cause.message.trim() || code}`;
}

export function failed(
  name: string,
  cause: unknown,
  attempts: number,
): FetchOutcome {
  return {
    kind: "failed",
    message: failureMessage(name, errorDetail(cause), attempts),
  };
}

export type NextStep =
  | { readonly kind: "retry"; readonly delay: number }
  | { readonly kind: "final"; readonly outcome: FetchOutcome };

/** What to do once the given attempt (1-based) has failed. */
export function afterFailure(
  name: string,
  failure: AttemptFailure,
  attempt: number,
): NextStep {
  if (failure.kind === "status" && failure.status === 404) {
    return { kind: "final", outcome: { kind: "missing" } };
  }
  const delay = retryDelay(failure, attempt);
  if (delay !== null) {
    return { kind: "retry", delay };
  }
  const cause =
    failure.kind === "status" ? `HTTP ${failure.status}` : failure.cause;
  return { kind: "final", outcome: failed(name, cause, attempt) };
}
