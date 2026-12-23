// A small command tree on node:util's parseArgs, with the help text, error
// messages and exit codes commander 14 gave this CLI: options anywhere after
// their command, "-o DIR", "-oDIR", "--out DIR" and "--out=DIR", "--no-NAME"
// switches, repeatable and variadic options, a "help [command]" subcommand,
// "(Did you mean ...?)" suggestions, and help wrapped at the terminal's width
// (80 columns when not a terminal).

import { parseArgs } from "node:util";

export type OptionValue = string | string[] | boolean;
export type OptionValues = Record<string, OptionValue | undefined>;

export interface OptionSpec {
  /** As commander wrote it: "-o, --out <dir>", "--visual", "--no-save", "--cwd <dir...>". */
  flags: string;
  description: string;
  default?: string | string[];
  /** The option must be given (commander's requiredOption). */
  mandatory?: boolean;
  /** Each use adds a value to a list. */
  repeatable?: boolean;
}

export interface ArgumentSpec {
  name: string;
  description: string;
}

export interface CommandSpec {
  name: string;
  description: string;
  options?: OptionSpec[];
  arguments?: ArgumentSpec[];
  commands?: CommandSpec[];
  /** Text printed after this command's help. */
  helpAfter?: string;
  /** For the top command: shown by -V and --version. */
  version?: string;
  /** Runs the command: its arguments, its option values, and the options given on the command line. */
  action?: (args: string[], options: OptionValues, given: ReadonlySet<string>) => void | Promise<void>;
}

interface Option {
  spec: OptionSpec;
  short?: string;
  long: string;
  /** The key in OptionValues: "--product-context" is productContext, "--no-save" is save. */
  key: string;
  takesValue: boolean;
  variadic: boolean;
  negate: boolean;
}

const helpOption: OptionSpec = { flags: "-h, --help", description: "display help for command" };
const versionOption: OptionSpec = { flags: "-V, --version", description: "output the version number" };

/** Parses argv (without node and the script) and runs the command it names. Sets process.exitCode. */
export async function runCommand(program: CommandSpec, argv: string[]): Promise<void> {
  try {
    await dispatch(program, [program], argv);
  } catch (error) {
    if (!(error instanceof Exit)) throw error;
    process.exitCode = error.code;
  }
}

class Exit {
  readonly code: number;
  constructor(code: number) {
    this.code = code;
  }
}

async function dispatch(command: CommandSpec, path: CommandSpec[], args: string[]): Promise<void> {
  const options = commandOptions(command);
  // -h and --help stay unknown to the parser, as they were to commander: they
  // ask for help wherever they stand, and words after them are not operands.
  const parsable = options.filter((option) => option.spec !== helpOption);
  const { tokens } = parseArgs({
    args,
    options: Object.fromEntries(parsable.map((option) => [option.long.slice(2), {
      type: option.takesValue ? "string" as const : "boolean" as const,
      ...(option.short ? { short: option.short.slice(1) } : {})
    }])),
    strict: false,
    allowPositionals: true,
    tokens: true
  });

  const values: OptionValues = {};
  const given = new Set<string>();
  const operands: string[] = [];
  const unknown: string[] = [];
  let operandIndex: number | undefined;
  let variadic: Option | undefined;
  let afterTerminator = false;

  for (const token of tokens) {
    if (token.kind === "option-terminator") {
      afterTerminator = true;
      variadic = undefined;
      if (unknown.length > 0) unknown.push("--");
      continue;
    }
    if (token.kind === "positional") {
      if (variadic && !afterTerminator) {
        (values[variadic.key] as string[]).push(token.value);
      } else if (unknown.length > 0) {
        unknown.push(token.value);
      } else {
        operandIndex ??= token.index;
        operands.push(token.value);
      }
      continue;
    }
    variadic = undefined;
    const option = parsable.find((candidate) => candidate.long === `--${token.name}`);
    if (!option || (!option.takesValue && token.inlineValue)) {
      unknown.push(token.inlineValue ? `${token.rawName}=${token.value}` : token.rawName);
      continue;
    }
    if (option.spec === versionOption) {
      process.stdout.write(`${command.version}\n`);
      throw new Exit(0);
    }
    if (option.takesValue && token.value === undefined) fail(`option '${option.spec.flags}' argument missing`);
    given.add(option.key);
    if (!option.takesValue) {
      values[option.key] = !option.negate;
    } else if (option.variadic) {
      values[option.key] = [token.value!];
      variadic = option;
    } else if (option.spec.repeatable) {
      values[option.key] = [...((values[option.key] as string[] | undefined) ?? []), token.value!];
    } else {
      values[option.key] = token.value;
    }
  }

  const helpRequested = unknown.some((arg) => arg === "-h" || arg === "--help");

  if (command.commands?.length) {
    const sub = command.commands.find((candidate) => candidate.name === operands[0]);
    if (sub) return dispatch(sub, [...path, sub], args.slice(operandIndex! + 1));
    if (operands[0] === "help") {
      if (operands[1] === undefined) return printHelp(path, false);
      const target = command.commands.find((candidate) => candidate.name === operands[1]);
      return target ? printHelp([...path, target], false) : printHelp(path, true);
    }
    if (args.length === 0) return printHelp(path, true);
    if (helpRequested) return printHelp(path, false);
    if (operands.length > 0) {
      const names = [...command.commands.map((candidate) => candidate.name), "help"];
      fail(`unknown command '${operands[0]}'${suggest(operands[0]!, names)}`);
    }
    if (unknown.length > 0) unknownOption(path, unknown[0]!);
    return printHelp(path, true);
  }

  if (helpRequested) return printHelp(path, false);
  for (const option of options) {
    if (option.spec.mandatory && !given.has(option.key)) fail(`required option '${option.spec.flags}' not specified`);
  }
  if (unknown.length > 0) unknownOption(path, unknown[0]!);
  const declared = command.arguments ?? [];
  if (operands.length < declared.length) fail(`missing required argument '${declared[operands.length]!.name}'`);
  if (operands.length > declared.length) {
    const forSubcommand = path.length > 1 ? ` for '${command.name}'` : "";
    fail(`too many arguments${forSubcommand}. Expected ${declared.length} argument${declared.length === 1 ? "" : "s"} but got ${operands.length}.`);
  }

  for (const option of parsable) {
    if (given.has(option.key)) continue;
    if (option.negate) values[option.key] = true;
    else if (option.spec.default !== undefined) values[option.key] = option.spec.default;
  }
  await command.action?.(operands, values, given);
}

function commandOptions(command: CommandSpec): Option[] {
  const specs = [...(command.options ?? [])];
  if (command.version) specs.push(versionOption);
  specs.push(helpOption);
  return specs.map(parseFlags);
}

function parseFlags(spec: OptionSpec): Option {
  const match = /^(?:(-\w), )?(--[\w-]+)(?: <([\w-]+)(\.\.\.)?>)?$/.exec(spec.flags);
  if (!match) throw new Error(`Cannot read option flags: ${spec.flags}`);
  const [, short, long, value, dots] = match;
  const negate = long!.startsWith("--no-");
  const key = long!.slice(negate ? 5 : 2).replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase());
  return { spec, short, long: long!, key, takesValue: Boolean(value), variadic: Boolean(dots), negate };
}

function fail(message: string): never {
  process.stderr.write(`error: ${message}\n`);
  throw new Exit(1);
}

function unknownOption(path: CommandSpec[], flag: string): never {
  let suggestion = "";
  if (flag.startsWith("--")) {
    const candidates = path.flatMap((command) => commandOptions(command).map((option) => option.long));
    suggestion = suggest(flag, candidates);
  }
  fail(`unknown option '${flag}'${suggestion}`);
}

function printHelp(path: CommandSpec[], error: boolean): never {
  const stream = error ? process.stderr : process.stdout;
  const command = path.at(-1)!;
  stream.write(formatHelp(path, (stream.isTTY ? stream.columns : undefined) ?? 80));
  if (command.helpAfter) stream.write(`${command.helpAfter}\n`);
  throw new Exit(error ? 1 : 0);
}

/** The help text commander's Help.formatHelp produced. */
export function formatHelp(path: CommandSpec[], width: number): string {
  const command = path.at(-1)!;
  const options = commandOptions(command);
  const subcommands = command.commands ?? [];
  const usage = [
    "[options]",
    ...(subcommands.length ? ["[command]"] : []),
    ...(command.arguments ?? []).map((argument) => `<${argument.name}>`)
  ].join(" ");
  const commandItems: [string, string][] = subcommands.map((sub) => [
    `${sub.name}${sub.options?.length ? " [options]" : ""}${(sub.arguments ?? []).map((argument) => ` <${argument.name}>`).join("")}`,
    sub.description
  ]);
  if (subcommands.length) commandItems.push(["help [command]", "display help for command"]);
  const sections: [string, [string, string][]][] = [
    ["Arguments:", (command.arguments ?? []).map((argument) => [argument.name, argument.description])],
    ["Options:", options.map((option) => [option.spec.flags, optionDescription(option)])],
    ["Commands:", commandItems]
  ];
  const termWidth = Math.max(0, ...sections.flatMap(([, items]) => items.map(([term]) => term.length)));

  const lines = [`Usage: ${path.map((part) => part.name).join(" ")} ${usage}`, ""];
  if (command.description) lines.push(wrap(command.description, width), "");
  for (const [heading, items] of sections) {
    if (items.length === 0) continue;
    lines.push(heading, ...items.map(([term, description]) => formatItem(term, description, termWidth, width)), "");
  }
  return lines.join("\n");
}

function optionDescription(option: Option): string {
  const fallback = option.spec.default;
  if (!option.takesValue || fallback === undefined) return option.spec.description;
  return `${option.spec.description} (default: ${JSON.stringify(fallback)})`;
}

function formatItem(term: string, description: string, termWidth: number, width: number): string {
  if (!description) return `  ${term}`;
  const remaining = width - termWidth - 4;
  const text = remaining < 40 ? description : wrap(description, remaining).replace(/\n/g, `\n${" ".repeat(termWidth + 2)}`);
  return `  ${term.padEnd(termWidth)}  ${text.replace(/\n/g, "\n  ")}`;
}

/** Commander's boxWrap: words kept whole, lines at most width wide. */
function wrap(text: string, width: number): string {
  if (width < 40) return text;
  return text.split(/\r\n|\n/).map((line) => {
    const chunks = line.match(/\s*\S+/g);
    if (!chunks) return "";
    const lines: string[] = [];
    let current = chunks.shift()!;
    for (const chunk of chunks) {
      if (current.length + chunk.length <= width) {
        current += chunk;
      } else {
        lines.push(current);
        current = chunk.trimStart();
      }
    }
    lines.push(current);
    return lines.join("\n");
  }).join("\n");
}

/** Commander's "(Did you mean ...?)": the closest candidates within 3 edits. */
function suggest(word: string, candidates: string[]): string {
  const options = word.startsWith("--");
  const target = options ? word.slice(2) : word;
  let similar: string[] = [];
  let best = 3;
  for (const candidate of new Set(options ? candidates.map((name) => name.slice(2)) : candidates)) {
    if (candidate.length <= 1) continue;
    const distance = editDistance(target, candidate);
    const length = Math.max(target.length, candidate.length);
    if ((length - distance) / length <= 0.4) continue;
    if (distance < best) {
      best = distance;
      similar = [candidate];
    } else if (distance === best) {
      similar.push(candidate);
    }
  }
  similar.sort((a, b) => a.localeCompare(b));
  if (options) similar = similar.map((name) => `--${name}`);
  if (similar.length > 1) return `\n(Did you mean one of ${similar.join(", ")}?)`;
  return similar.length === 1 ? `\n(Did you mean ${similar[0]}?)` : "";
}

/** Damerau-Levenshtein distance, cut off past 3 as commander did. */
function editDistance(a: string, b: string): number {
  if (Math.abs(a.length - b.length) > 3) return Math.max(a.length, b.length);
  const d: number[][] = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 0; j <= b.length; j += 1) d[0]![j] = j;
  for (let j = 1; j <= b.length; j += 1) {
    for (let i = 1; i <= a.length; i += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i]![j] = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        d[i]![j] = Math.min(d[i]![j]!, d[i - 2]![j - 2]! + 1);
      }
    }
  }
  return d[a.length]![b.length]!;
}
