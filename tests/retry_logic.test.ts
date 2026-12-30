import { expect, test } from "bun:test";
import type { FetchOutcome } from "../src/pipeline_logic.ts";
import {
  type AttemptFailure,
  afterFailure,
  errorDetail,
  failed,
  failureMessage,
  isTransient,
  type NextStep,
  retryDelay,
} from "../src/retry_logic.ts";

// The README: network errors, timeouts, 5xx and 429 are retried twice, and a
// 404 is no failure but the answer that there is no such package.

test.each<[result: AttemptFailure, want: boolean]>([
  [{ kind: "thrown", cause: new Error("reset") }, true],
  [{ kind: "thrown", cause: undefined }, true],
  [{ kind: "status", status: 429 }, true],
  [{ kind: "status", status: 500 }, true],
  [{ kind: "status", status: 503 }, true],
  [{ kind: "status", status: 599 }, true],
  [{ kind: "status", status: 499 }, false],
  [{ kind: "status", status: 428 }, false],
  [{ kind: "status", status: 430 }, false],
  [{ kind: "status", status: 401 }, false],
  [{ kind: "status", status: 404 }, false],
  [{ kind: "status", status: 304 }, false],
])("isTransient(%p) is %j", (result, want) => {
  expect(isTransient(result)).toStrictEqual(want);
});

test.each<[result: AttemptFailure, attempt: number, want: number | null]>([
  [{ kind: "status", status: 503 }, 1, 500],
  [{ kind: "status", status: 503 }, 2, 1500],
  [{ kind: "status", status: 503 }, 3, null],
  [{ kind: "status", status: 503 }, 0, null],
  [{ kind: "thrown", cause: new Error("reset") }, 1, 500],
  [{ kind: "status", status: 401 }, 1, null],
])("retryDelay(%p, %j) is %j", (result, attempt, want) => {
  expect(retryDelay(result, attempt)).toStrictEqual(want);
});

test.each<[name: string, detail: string, attempts: number, want: string]>([
  ["a", "HTTP 401", 1, "failed to fetch 'a' from registry: HTTP 401"],
  [
    "@s/a",
    "reset",
    2,
    "failed to fetch '@s/a' from registry: reset (after 2 attempts)",
  ],
  [
    "a",
    "HTTP 503",
    3,
    "failed to fetch 'a' from registry: HTTP 503 (after 3 attempts)",
  ],
])("failureMessage(%j, %j, %j) is %j", (name, detail, attempts, want) => {
  expect(failureMessage(name, detail, attempts)).toStrictEqual(want);
});

test.each<[error: unknown, want: string]>([
  // As Node's fetch rejects: the reason is an Error in `cause`.
  [
    new TypeError("fetch failed", {
      cause: new Error("getaddrinfo ENOTFOUND r.example"),
    }),
    "fetch failed: getaddrinfo ENOTFOUND r.example",
  ],
  [
    new TypeError("terminated", { cause: new Error("other side closed") }),
    "terminated: other side closed",
  ],
  // OpenSSL puts a line break at the end.
  [
    new TypeError("fetch failed", { cause: new Error("wrong version:\n") }),
    "fetch failed: wrong version:",
  ],
  // No address of the host answers.
  [
    new TypeError("fetch failed", {
      cause: Object.assign(new AggregateError([], ""), {
        code: "ECONNREFUSED",
      }),
    }),
    "fetch failed: ECONNREFUSED",
  ],
  [new TypeError("fetch failed", { cause: new Error("") }), "fetch failed: "],
  [new TypeError("fetch failed", { cause: "a text" }), "fetch failed"],
  [new DOMException("timed out", "TimeoutError"), "timed out"],
  ["HTTP 500", "HTTP 500"],
  [undefined, "undefined"],
])("errorDetail(%p) is %j", (error, want) => {
  expect(errorDetail(error)).toStrictEqual(want);
});

test.each<[name: string, cause: unknown, attempts: number, want: FetchOutcome]>(
  [
    [
      "a",
      new TypeError("fetch failed", { cause: new Error("reset") }),
      3,
      {
        kind: "failed",
        message:
          "failed to fetch 'a' from registry: fetch failed: reset (after 3 attempts)",
      },
    ],
    [
      "@s/a",
      "HTTP 401",
      1,
      {
        kind: "failed",
        message: "failed to fetch '@s/a' from registry: HTTP 401",
      },
    ],
  ],
)("failed(%j, %p, %j) is %j", (name, cause, attempts, want) => {
  expect(failed(name, cause, attempts)).toStrictEqual(want);
});

test.each<
  [name: string, failure: AttemptFailure, attempt: number, want: NextStep]
>([
  ["a", { kind: "status", status: 503 }, 1, { kind: "retry", delay: 500 }],
  [
    "a",
    { kind: "thrown", cause: new Error("reset") },
    2,
    { kind: "retry", delay: 1500 },
  ],
  [
    "a",
    { kind: "thrown", cause: new Error("reset") },
    3,
    {
      kind: "final",
      outcome: {
        kind: "failed",
        message: "failed to fetch 'a' from registry: reset (after 3 attempts)",
      },
    },
  ],
  [
    "a",
    { kind: "status", status: 429 },
    3,
    {
      kind: "final",
      outcome: {
        kind: "failed",
        message:
          "failed to fetch 'a' from registry: HTTP 429 (after 3 attempts)",
      },
    },
  ],
  [
    "@s/a",
    { kind: "status", status: 401 },
    1,
    {
      kind: "final",
      outcome: {
        kind: "failed",
        message: "failed to fetch '@s/a' from registry: HTTP 401",
      },
    },
  ],
  [
    "a",
    { kind: "status", status: 404 },
    1,
    { kind: "final", outcome: { kind: "missing" } },
  ],
  [
    "a",
    { kind: "status", status: 404 },
    3,
    { kind: "final", outcome: { kind: "missing" } },
  ],
])("afterFailure(%j, %p, %j) is %j", (name, failure, attempt, want) => {
  expect(afterFailure(name, failure, attempt)).toStrictEqual(want);
});
