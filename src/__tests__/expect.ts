// The expect() matchers these tests use, on node:assert. Equality follows
// vitest's toEqual: object keys whose value is undefined count as missing, and
// expect.any, expect.arrayContaining and expect.objectContaining match a shape.

import assert from "node:assert/strict";
import { it } from "node:test";
import { isDeepStrictEqual, inspect } from "node:util";

abstract class Asymmetric {
  abstract matches(actual: unknown): boolean;
  abstract describe(): string;
  [inspect.custom](): string {
    return this.describe();
  }
}

class AnyOf extends Asymmetric {
  readonly type: abstract new (...args: never[]) => unknown;
  constructor(type: abstract new (...args: never[]) => unknown) {
    super();
    this.type = type;
  }
  matches(actual: unknown): boolean {
    if (this.type === Number) return typeof actual === "number" || actual instanceof Number;
    if (this.type === String) return typeof actual === "string" || actual instanceof String;
    if (this.type === Boolean) return typeof actual === "boolean" || actual instanceof Boolean;
    if (this.type === Function) return typeof actual === "function";
    return actual instanceof this.type;
  }
  describe(): string {
    return `Any<${this.type.name}>`;
  }
}

class ArrayContaining extends Asymmetric {
  readonly expected: unknown[];
  constructor(expected: unknown[]) {
    super();
    this.expected = expected;
  }
  matches(actual: unknown): boolean {
    return Array.isArray(actual) && this.expected.every((item) => actual.some((entry) => equals(entry, item, false)));
  }
  describe(): string {
    return `ArrayContaining ${inspect(this.expected)}`;
  }
}

class ObjectContaining extends Asymmetric {
  readonly expected: Record<string, unknown>;
  constructor(expected: Record<string, unknown>) {
    super();
    this.expected = expected;
  }
  matches(actual: unknown): boolean {
    return equals(actual, this.expected, true);
  }
  describe(): string {
    return `ObjectContaining ${inspect(this.expected)}`;
  }
}

/** Deep equality; partial compares only the keys the expected object names (toMatchObject). */
function equals(actual: unknown, expected: unknown, partial: boolean): boolean {
  if (expected instanceof Asymmetric) return expected.matches(actual);
  if (Object.is(actual, expected)) return true;
  if (typeof actual !== "object" || typeof expected !== "object" || actual === null || expected === null) return false;
  if (Array.isArray(expected)) {
    return Array.isArray(actual) && actual.length === expected.length && expected.every((item, index) => equals(actual[index], item, partial));
  }
  if (Array.isArray(actual)) return false;
  if (expected instanceof Date || expected instanceof RegExp || expected instanceof Map || expected instanceof Set || Buffer.isBuffer(expected)) {
    return isDeepStrictEqual(actual, expected);
  }
  const actualRecord = actual as Record<string, unknown>;
  const expectedRecord = expected as Record<string, unknown>;
  const defined = (record: Record<string, unknown>) => Object.keys(record).filter((key) => record[key] !== undefined);
  const expectedKeys = defined(expectedRecord);
  if (!partial && defined(actualRecord).length !== expectedKeys.length) return false;
  if (partial) {
    // An expected key holding undefined still asks that the actual value be undefined.
    for (const key of Object.keys(expectedRecord)) {
      if (expectedRecord[key] === undefined && actualRecord[key] !== undefined) return false;
    }
  }
  return expectedKeys.every((key) => key in actualRecord && equals(actualRecord[key], expectedRecord[key], partial));
}

interface MockLike {
  mock: { callCount(): number } | { calls: unknown[] };
}

function callCount(value: unknown): number {
  const mock = (value as MockLike | undefined)?.mock;
  if (!mock) throw new TypeError(`${inspect(value)} is not a mock function`);
  return "callCount" in mock ? mock.callCount() : mock.calls.length;
}

function thrownMatches(error: unknown, expected?: string | RegExp | (abstract new (...args: never[]) => unknown)): boolean {
  if (expected === undefined) return true;
  const message = error instanceof Error ? error.message : String(error);
  if (typeof expected === "string") return message.includes(expected);
  if (expected instanceof RegExp) return expected.test(message);
  return error instanceof expected;
}

type Check = [pass: boolean, message: string];

function matchers(actual: unknown) {
  const show = (value: unknown) => inspect(value, { depth: 6 });
  const has = (value: unknown, item: unknown): boolean => {
    if (typeof value === "string") return value.includes(String(item));
    if (value && typeof (value as Iterable<unknown>)[Symbol.iterator] === "function") return [...(value as Iterable<unknown>)].includes(item);
    throw new TypeError(`${show(value)} is not a string or a list`);
  };
  return {
    toBe: (expected: unknown): Check => [Object.is(actual, expected), `expected ${show(actual)} to be ${show(expected)}`],
    toEqual: (expected: unknown): Check => [equals(actual, expected, false), `expected ${show(actual)} to equal ${show(expected)}`],
    toMatchObject: (expected: unknown): Check => [equals(actual, expected, true), `expected ${show(actual)} to match ${show(expected)}`],
    toContain: (item: unknown): Check => [has(actual, item), `expected ${show(actual)} to contain ${show(item)}`],
    toMatch: (pattern: string | RegExp): Check => [
      typeof actual === "string" && (typeof pattern === "string" ? actual.includes(pattern) : pattern.test(actual)),
      `expected ${show(actual)} to match ${show(pattern)}`
    ],
    toHaveLength: (length: number): Check => [(actual as { length?: number } | null | undefined)?.length === length, `expected ${show(actual)} to have length ${length}`],
    toHaveProperty: (key: string): Check => [
      actual !== null && actual !== undefined && key.split(".").reduce<{ ok: boolean; value: unknown }>(
        (state, part) => state.ok && state.value !== null && state.value !== undefined && Object.prototype.hasOwnProperty.call(state.value, part)
          ? { ok: true, value: (state.value as Record<string, unknown>)[part] }
          : { ok: false, value: undefined },
        { ok: true, value: actual }
      ).ok,
      `expected ${show(actual)} to have property ${key}`
    ],
    toBeDefined: (): Check => [actual !== undefined, `expected ${show(actual)} to be defined`],
    toBeUndefined: (): Check => [actual === undefined, `expected ${show(actual)} to be undefined`],
    toBeGreaterThan: (limit: number): Check => [(actual as number) > limit, `expected ${show(actual)} to be greater than ${limit}`],
    toBeGreaterThanOrEqual: (limit: number): Check => [(actual as number) >= limit, `expected ${show(actual)} to be at least ${limit}`],
    toBeLessThan: (limit: number): Check => [(actual as number) < limit, `expected ${show(actual)} to be less than ${limit}`],
    toBeLessThanOrEqual: (limit: number): Check => [(actual as number) <= limit, `expected ${show(actual)} to be at most ${limit}`],
    toHaveBeenCalled: (): Check => [callCount(actual) > 0, `expected the mock to have been called (${callCount(actual)} calls)`],
    toHaveBeenCalledTimes: (times: number): Check => [callCount(actual) === times, `expected the mock to have been called ${times} times, not ${callCount(actual)}`],
    toThrow: (expected?: string | RegExp | (abstract new (...args: never[]) => unknown)): Check => {
      if (typeof actual !== "function") throw new TypeError("toThrow needs a function");
      try {
        (actual as () => unknown)();
      } catch (error) {
        return [thrownMatches(error, expected), `expected the error ${show(error)} to match ${show(expected)}`];
      }
      return [false, "expected the function to throw"];
    }
  };
}

type Matchers = ReturnType<typeof matchers>;
type Assertions = { [K in keyof Matchers]: (...args: Parameters<Matchers[K]>) => void };
type AsyncAssertions = { [K in keyof Matchers]: (...args: Parameters<Matchers[K]>) => Promise<void> };

function assertions(actual: unknown, negate: boolean, label?: string): Assertions {
  const checks = matchers(actual);
  return Object.fromEntries(Object.entries(checks).map(([name, check]) => [name, (...args: unknown[]) => {
    const [pass, message] = (check as (...input: unknown[]) => Check)(...args);
    if (pass === negate) {
      throw new assert.AssertionError({
        message: `${label ? `${label}: ` : ""}${negate ? message.replace(/^expected (.*?) to /s, "expected $1 not to ") : message}`,
        actual,
        expected: args[0],
        operator: name
      });
    }
  }])) as Assertions;
}

/** Settles the promise, then asserts on its value (resolves) or its error (rejects). */
function settled(promise: unknown, want: "resolves" | "rejects", negate = false): AsyncAssertions {
  const names = Object.keys(matchers(undefined)) as (keyof Matchers)[];
  return Object.fromEntries(names.map((name) => [name, async (...args: unknown[]) => {
    let value: unknown;
    try {
      value = await promise;
    } catch (error) {
      if (want === "resolves") throw new assert.AssertionError({ message: `expected the promise to resolve, it rejected with ${inspect(error)}` });
      if (name === "toThrow") {
        const expected = args[0] as Parameters<Matchers["toThrow"]>[0];
        if (thrownMatches(error, expected) === negate) {
          throw new assert.AssertionError({ message: `expected the rejection ${inspect(error)} ${negate ? "not " : ""}to match ${inspect(expected)}`, actual: error, expected });
        }
        return;
      }
      (assertions(error, negate)[name] as (...input: unknown[]) => void)(...args);
      return;
    }
    if (want === "rejects") throw new assert.AssertionError({ message: `expected the promise to reject, it resolved with ${inspect(value)}` });
    (assertions(value, negate)[name] as (...input: unknown[]) => void)(...args);
  }])) as AsyncAssertions;
}

type Settled = AsyncAssertions & { not: AsyncAssertions };

/** expect(value) or expect(value, label): the label starts the failure message, as in vitest. */
export function expect(actual: unknown, label?: string): Assertions & { not: Assertions; resolves: Settled; rejects: Settled } {
  return Object.assign(assertions(actual, false, label), {
    not: assertions(actual, true, label),
    resolves: Object.assign(settled(actual, "resolves"), { not: settled(actual, "resolves", true) }),
    rejects: Object.assign(settled(actual, "rejects"), { not: settled(actual, "rejects", true) })
  });
}

expect.any = (type: abstract new (...args: never[]) => unknown): unknown => new AnyOf(type);
expect.arrayContaining = (items: unknown[]): unknown => new ArrayContaining(items);
expect.objectContaining = (shape: Record<string, unknown>): unknown => new ObjectContaining(shape);

/** vitest's it.each: one test per value, "%s" in the name replaced by the value. */
export function each<T>(values: readonly T[], name: string, fn: (value: T) => void | Promise<void>): void {
  for (const value of values) it(name.replace("%s", String(value)), () => fn(value));
}
