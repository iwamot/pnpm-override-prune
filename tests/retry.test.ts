import { describe, expect, it } from "bun:test";
import {
  afterFailure,
  errorDetail,
  failed,
  failureMessage,
  isTransient,
  retryDelay,
} from "../src/retry.ts";

describe("retryDelay", () => {
  it("applies the retry schedule to transient failures and stops on other statuses", () => {
    const servers = Array.from({ length: 100 }, (_, index) => ({
      kind: "status" as const,
      status: 500 + index,
    }));
    const permanent = Array.from({ length: 200 }, (_, index) => 300 + index)
      .filter((status) => status !== 404 && status !== 429)
      .map((status) => ({ kind: "status" as const, status }));
    // 404 is no failure but the answer that there is no such package.
    const policies = [
      {
        failures: [
          { kind: "thrown" as const, cause: new Error("reset") },
          { kind: "status" as const, status: 429 },
          ...servers,
        ],
        delays: [500, 1500, null],
      },
      { failures: permanent, delays: [null, null, null] },
    ];
    for (const { failures, delays } of policies) {
      for (const failure of failures) {
        for (const [index, delay] of delays.entries()) {
          expect(retryDelay(failure, index + 1)).toBe(delay);
        }
      }
    }
  });
});

describe("failureMessage", () => {
  it("preserves package and cause text independently of the attempt-count suffix", () => {
    const suffixes = [
      [1, ""],
      [2, " (after 2 attempts)"],
      [3, " (after 3 attempts)"],
    ] as const;
    for (const name of ["lodash", "@scope/pkg", "with-dash"]) {
      for (const detail of ["HTTP 401", "HTTP 503", "network error: 日本語"]) {
        for (const [attempts, suffix] of suffixes) {
          expect(failureMessage(name, detail, attempts)).toBe(
            `failed to fetch '${name}' from registry: ${detail}${suffix}`,
          );
        }
      }
    }
  });
});

describe("isTransient", () => {
  it("holds for no answer, for a server's failure, and for being too fast", () => {
    expect(isTransient({ kind: "thrown", cause: new Error("reset") })).toBe(
      true,
    );
    for (let status = 300; status < 600; status++) {
      const passing = status === 429 || Math.floor(status / 100) === 5;
      expect(isTransient({ kind: "status", status })).toBe(passing);
    }
  });
});

describe("errorDetail", () => {
  // As Node's fetch rejects: the reason is an Error in `cause`.
  const reasons = [
    [new Error("getaddrinfo ENOTFOUND r.example"), "ENOTFOUND r.example"],
    [new Error("certificate has expired"), "certificate has expired"],
    [new Error("other side closed"), "other side closed"],
    [new Error("wrong version number:\n"), "wrong version number:"],
    [
      Object.assign(new AggregateError([], ""), { code: "ECONNREFUSED" }),
      "ECONNREFUSED",
    ],
  ] as const;

  it("tells what fetch says and the reason behind it, on one line", () => {
    for (const message of ["fetch failed", "terminated"]) {
      for (const [cause, reason] of reasons) {
        const detail = errorDetail(new TypeError(message, { cause }));
        expect(detail).toStartWith(`${message}: `);
        expect(detail).toEndWith(reason);
        expect(detail).not.toContain("\n");
      }
    }
  });

  it("is the message alone where there is no reason to add", () => {
    for (const message of [
      "The operation was aborted due to timeout",
      "Unexpected end of JSON input",
    ]) {
      for (const error of [
        new Error(message),
        new DOMException(message, "TimeoutError"),
        message,
      ]) {
        expect(errorDetail(error)).toBe(message);
      }
    }
  });
});

describe("failed", () => {
  it("tells the package, the cause in words, and the attempts past the first", () => {
    for (const name of ["a", "@s/a"]) {
      for (const cause of [
        new Error("reset"),
        new TypeError("reset"),
        "reset",
      ]) {
        for (const attempts of [1, 2, 3]) {
          const outcome = failed(name, cause, attempts);
          if (outcome.kind !== "failed") {
            throw new Error(outcome.kind);
          }
          expect(outcome.message).toContain(`'${name}'`);
          expect(outcome.message).toContain(": reset");
          expect(outcome.message.includes(`${attempts} attempts`)).toBe(
            attempts > 1,
          );
        }
      }
    }
  });
});

describe("afterFailure", () => {
  // The README: network errors, timeouts, 5xx and 429 are retried twice; a
  // 404 means the registry does not know the package.
  const transient = [
    ...["reset", "timeout"].map((message) => ({
      failure: { kind: "thrown" as const, cause: new Error(message) },
      detail: message,
    })),
    ...[429, 500, 502, 503, 504, 599].map((status) => ({
      failure: { kind: "status" as const, status },
      detail: `HTTP ${status}`,
    })),
  ];
  const permanent = [304, 400, 401, 403, 405, 410, 451].map((status) => ({
    failure: { kind: "status" as const, status },
    detail: `HTTP ${status}`,
  }));

  it("retries what may pass twice, waiting longer each time, and then tells what failed", () => {
    for (const name of ["a", "@s/a"]) {
      for (const { failure, detail } of transient) {
        const delays = [1, 2].map((attempt) => {
          const next = afterFailure(name, failure, attempt);
          if (next.kind !== "retry") {
            throw new Error(next.kind);
          }
          return next.delay;
        });
        expect(delays[0]).toBeGreaterThan(0);
        expect(delays[1]).toBeGreaterThan(delays[0] ?? 0);
        expect(afterFailure(name, failure, 3)).toEqual({
          kind: "final",
          outcome: failed(name, detail, 3),
        });
      }
    }
  });

  it("gives up at once on any other status, and takes 404 for a missing package", () => {
    for (const name of ["a", "@s/a"]) {
      for (const attempt of [1, 2, 3]) {
        for (const { failure, detail } of permanent) {
          expect(afterFailure(name, failure, attempt)).toEqual({
            kind: "final",
            outcome: failed(name, detail, attempt),
          });
        }
        expect(
          afterFailure(name, { kind: "status", status: 404 }, attempt),
        ).toEqual({ kind: "final", outcome: { kind: "missing" } });
      }
    }
  });
});
