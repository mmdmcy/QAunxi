#!/usr/bin/env node
// `npm run install:cli`: puts the `qaunxi` command on PATH. It writes a small
// launcher into ~/.local/bin (or QAUNXI_BIN_DIR, or `-- --bin DIR`) that runs
// this checkout's src/cli.ts with the Node.js that ran this script, so an
// older Node.js earlier on PATH cannot break it. Node.js runs the TypeScript
// as it is, so an updated checkout needs no build and no new launcher. An
// existing launcher is kept as qaunxi.bak-DATE.
import { chmodSync, copyFileSync, existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function launcher(node, cli) {
  const quote = (value) => `'${value.replaceAll("'", `'\\''`)}'`;
  return `#!/bin/sh\nexec ${quote(node)} ${quote(cli)} "$@"\n`;
}

export function binDir(argv, env, home) {
  const at = argv.indexOf("--bin");
  if (at >= 0) {
    if (!argv[at + 1]) throw new Error("--bin needs a folder");
    return resolve(argv[at + 1]);
  }
  return env.QAUNXI_BIN_DIR ? resolve(env.QAUNXI_BIN_DIR) : join(home, ".local", "bin");
}

export function main(argv = process.argv.slice(2)) {
  if (process.platform === "win32") {
    console.error("install:cli writes a shell launcher; on Windows run `node src/cli.ts` or `npm install --global .`");
    return 2;
  }
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major < 22 || (major === 22 && minor < 18)) {
    console.error(`QAunxi needs Node.js 22.18 or newer, which runs TypeScript as it is; this is ${process.versions.node}`);
    return 1;
  }
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const cli = join(root, "src", "cli.ts");
  if (!existsSync(cli)) {
    console.error(`${cli} is missing`);
    return 1;
  }
  const bin = binDir(argv, process.env, homedir());
  mkdirSync(bin, { recursive: true });
  const target = join(bin, "qaunxi");
  if (existsSync(target)) copyFileSync(target, `${target}.bak-${new Date().toISOString().slice(0, 10)}`);
  writeFileSync(`${target}.new`, launcher(process.execPath, cli), { mode: 0o755 });
  renameSync(`${target}.new`, target);
  chmodSync(target, 0o755);
  console.log(`qaunxi -> ${target} (Node.js ${process.versions.node}, ${cli})`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
