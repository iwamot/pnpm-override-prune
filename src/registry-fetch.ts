import { setTimeout as sleep } from "node:timers/promises";
import type { RegistryTarget } from "./npmrc.ts";
import type { FetchOutcome } from "./pipeline.ts";
import {
  type PackumentForm,
  parsePackageMetadata,
  requestHeaders,
} from "./registry.ts";
import {
  type AttemptFailure,
  afterFailure,
  failed,
  REQUEST_TIMEOUT_MS,
} from "./retry.ts";

export interface RegistryClient {
  /** Never rejects; every failure is reported through the outcome. */
  fetchPackage(name: string, form?: PackumentForm): Promise<FetchOutcome>;
}

/** Picks the registry (and credentials) that serves a package name. */
export type RegistryResolver = (name: string) => RegistryTarget;

export function encodePackageName(name: string): string {
  return name.split("/").map(encodeURIComponent).join("/");
}

type Attempt =
  { readonly kind: "body"; readonly text: string } | AttemptFailure;

/** One request, with the body read to its end. Never rejects. */
async function attemptFetch(
  url: string,
  headers: Record<string, string>,
): Promise<Attempt> {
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

/** What a complete answer says; a malformed one is final, not retried. */
export function readPackument(
  name: string,
  text: string,
  attempts: number,
): FetchOutcome {
  try {
    const raw: unknown = JSON.parse(text);
    return { kind: "found", metadata: parsePackageMetadata(raw, name) };
  } catch (cause) {
    return failed(name, cause, attempts);
  }
}

async function fetchWithRetry(
  name: string,
  target: RegistryTarget,
  form: PackumentForm,
): Promise<FetchOutcome> {
  const url = `${target.baseUrl}/${encodePackageName(name)}`;
  const headers = requestHeaders(target.authorization, form);
  for (let attempt = 1; ; attempt++) {
    const result = await attemptFetch(url, headers);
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

export function createNpmRegistryClient(
  registryFor: RegistryResolver,
): RegistryClient {
  const cache = new Map<string, Promise<FetchOutcome>>();
  return {
    fetchPackage(
      name: string,
      form: PackumentForm = "abbreviated",
    ): Promise<FetchOutcome> {
      const key = `${form} ${name}`;
      const cached = cache.get(key);
      if (cached !== undefined) {
        return cached;
      }
      const promise = (async (): Promise<FetchOutcome> => {
        try {
          return await fetchWithRetry(name, registryFor(name), form);
        } catch (cause) {
          return failed(name, cause, 1);
        }
      })();
      cache.set(key, promise);
      return promise;
    },
  };
}
