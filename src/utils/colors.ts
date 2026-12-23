// Terminal colours for the CLI's own output, with the rules picocolors used:
// off with NO_COLOR or --no-color; on with FORCE_COLOR, --color, CI, Windows,
// or a terminal on stdout that is not TERM=dumb.

const { argv, env, platform, stdout } = process;

export const colorEnabled =
  !(Boolean(env.NO_COLOR) || argv.includes("--no-color")) &&
  (Boolean(env.FORCE_COLOR) || argv.includes("--color") || platform === "win32" || (Boolean(stdout.isTTY) && env.TERM !== "dumb") || Boolean(env.CI));

type Paint = (input: unknown) => string;

// A nested style that closes with the same code (dim inside bold, say) reopens
// the outer one, so "bold(`a ${dim("b")} c`)" keeps "c" bold.
function style(open: string, close: string, reopen = open): Paint {
  if (!colorEnabled) return (input) => String(input);
  return (input) => {
    const text = String(input);
    return open + text.slice(0, open.length) + text.slice(open.length).split(close).join(reopen) + close;
  };
}

export const pc = {
  bold: style("\x1b[1m", "\x1b[22m", "\x1b[22m\x1b[1m"),
  dim: style("\x1b[2m", "\x1b[22m", "\x1b[22m\x1b[2m"),
  red: style("\x1b[31m", "\x1b[39m"),
  green: style("\x1b[32m", "\x1b[39m"),
  yellow: style("\x1b[33m", "\x1b[39m"),
  cyan: style("\x1b[36m", "\x1b[39m")
};
