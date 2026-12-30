import { setTimeout as sleep } from "node:timers/promises";
import { type RegistryConfig, registryFor } from "./npmrc_logic.ts";
import type { FetchOutcome } from "./pipeline_logic.ts";
import {
  type PackumentForm,
  type PackumentRequest,
  packumentRequest,
  readPackument,
} from "./registry_logic.ts";
import {
  type AttemptFailure,
  afterFailure,
  failed,
  REQUEST_TIMEOUT_MS,
} from "./retry_logic.ts";

export interface RegistryClient {
  /**
   * Asks the registry once for each name and form, however often it is called.
   * Never rejects; every failure is reported through the outcome.
   */
  fetchPackage(name: string, form: PackumentForm): Promise<FetchOutcome>;
}

type Attempt =
  { readonly kind: "body"; readonly text: string } | AttemptFailure;

/** One request, with the body read to its end. Never rejects. */
async function attemptFetch({
  url,
  headers,
}: PackumentRequest): Promise<Attempt> {
  try {
    const response = await fetch(url, {
      headers,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    return response.ok
      ? { kind: "body", text: await response.text() }
      : { kind: "status", status: response.status };
  } catch (cause) {
    return { kind: "thrown", cause };
  }
}

async function fetchWithRetry(
  name: string,
  request: PackumentRequest,
): Promise<FetchOutcome> {
  for (let attempt = 1; ; attempt++) {
    const result = await attemptFetch(request);
    if (result.kind === "body") {
      return readPackument(name, result.text, attempt);
    }
    const next = afterFailure(name, result, attempt);
    if (next.kind === "final") {
      return next.outcome;
    }
    await sleep(next.delay);
  }
}

async function fetchFrom(
  config: RegistryConfig,
  name: string,
  form: PackumentForm,
): Promise<FetchOutcome> {
  try {
    const target = registryFor(name, config);
    return await fetchWithRetry(name, packumentRequest(name, target, form));
  } catch (cause) {
    return failed(name, cause, 1);
  }
}

export function createNpmRegistryClient(
  config: RegistryConfig,
): RegistryClient {
  const cache = {
    abbreviated: new Map<string, Promise<FetchOutcome>>(),
    full: new Map<string, Promise<FetchOutcome>>(),
  };
  return {
    fetchPackage(name, form) {
      const cached = cache[form].get(name);
      if (cached !== undefined) {
        return cached;
      }
      const outcome = fetchFrom(config, name, form);
      cache[form].set(name, outcome);
      return outcome;
    },
  };
}
