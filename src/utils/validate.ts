// Small checks for JSON input such as qaunxi.config.json. Each one records an
// issue with its path and returns undefined when the value is wrong, so one
// pass lists every problem. The messages are the ones zod gave.

export type IssuePath = (string | number)[];

export interface ValidationIssue {
  path: IssuePath;
  message: string;
}

export class ValidationError extends Error {
  readonly issues: ValidationIssue[];

  constructor(issues: ValidationIssue[]) {
    super(issues.map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`).join("\n"));
    this.name = "ValidationError";
    this.issues = issues;
  }
}

export interface StringRules {
  min?: number;
  max?: number;
  pattern?: RegExp;
  /** Must parse as a URL; the value is trimmed and loses tabs and line breaks, as zod did. */
  url?: boolean;
}

export interface NumberRules {
  int?: boolean;
  /** Lowest allowed value: 0 for nonnegative. */
  min?: number;
  /** Highest value not allowed below: 0 for positive. */
  above?: number;
}

export class Checker {
  readonly issues: ValidationIssue[] = [];

  issue(path: IssuePath, message: string): undefined {
    this.issues.push({ path, message });
    return undefined;
  }

  /** Throws a ValidationError when any check failed. */
  done(): void {
    if (this.issues.length > 0) throw new ValidationError(this.issues);
  }

  object(value: unknown, path: IssuePath): Record<string, unknown> | undefined {
    if (typeName(value) !== "object") return this.typeIssue(path, "object", value);
    return value as Record<string, unknown>;
  }

  string(value: unknown, path: IssuePath, rules: StringRules = {}): string | undefined {
    if (typeof value !== "string") return this.typeIssue(path, "string", value);
    let ok = true;
    if (rules.min !== undefined && value.length < rules.min) ok = this.fail(path, `Too small: expected string to have >=${rules.min} characters`);
    if (rules.max !== undefined && value.length > rules.max) ok = this.fail(path, `Too big: expected string to have <=${rules.max} characters`);
    if (rules.pattern && !rules.pattern.test(value)) ok = this.fail(path, `Invalid string: must match pattern ${rules.pattern}`);
    if (rules.url) {
      const trimmed = value.trim();
      if (!URL.canParse(trimmed)) return this.issue(path, "Invalid URL");
      return ok ? trimmed.replace(/[\t\n\r]/g, "") : undefined;
    }
    return ok ? value : undefined;
  }

  number(value: unknown, path: IssuePath, rules: NumberRules = {}): number | undefined {
    if (typeof value !== "number" || Number.isNaN(value)) return this.typeIssue(path, "number", value);
    let ok = true;
    if (rules.int && !Number.isSafeInteger(value)) ok = this.fail(path, "Invalid input: expected int, received number");
    if (rules.min !== undefined && value < rules.min) ok = this.fail(path, `Too small: expected number to be >=${rules.min}`);
    if (rules.above !== undefined && value <= rules.above) ok = this.fail(path, `Too small: expected number to be >${rules.above}`);
    return ok ? value : undefined;
  }

  boolean(value: unknown, path: IssuePath): boolean | undefined {
    if (typeof value !== "boolean") return this.typeIssue(path, "boolean", value);
    return value;
  }

  oneOf<T extends string>(value: unknown, path: IssuePath, options: readonly T[]): T | undefined {
    if (typeof value === "string" && (options as readonly string[]).includes(value)) return value as T;
    if (options.length === 1) return this.issue(path, `Invalid input: expected "${options[0]}"`);
    return this.issue(path, `Invalid option: expected one of ${options.map((option) => `"${option}"`).join("|")}`);
  }

  array<T>(
    value: unknown,
    path: IssuePath,
    item: (value: unknown, path: IssuePath) => T | undefined,
    rules: { min?: number; max?: number } = {}
  ): T[] | undefined {
    if (!Array.isArray(value)) return this.typeIssue(path, "array", value);
    const before = this.issues.length;
    const items = value.map((entry, index) => item(entry, [...path, index]));
    if (rules.min !== undefined && value.length < rules.min) this.issue(path, `Too small: expected array to have >=${rules.min} items`);
    if (rules.max !== undefined && value.length > rules.max) this.issue(path, `Too big: expected array to have <=${rules.max} items`);
    return this.issues.length === before ? items as T[] : undefined;
  }

  private fail(path: IssuePath, message: string): false {
    this.issue(path, message);
    return false;
  }

  private typeIssue(path: IssuePath, expected: string, value: unknown): undefined {
    return this.issue(path, `Invalid input: expected ${expected}, received ${typeName(value)}`);
  }
}

/** The value, or the fallback when it is missing; a present value goes through the check. */
export function withDefault<T>(value: unknown, fallback: T, check: (value: unknown) => T | undefined): T | undefined {
  return value === undefined ? fallback : check(value);
}

function typeName(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number" && Number.isNaN(value)) return "NaN";
  return typeof value;
}
