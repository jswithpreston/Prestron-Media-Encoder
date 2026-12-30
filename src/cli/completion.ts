/**
 * `prestron completion bash|zsh|fish` — print a shell completion script.
 *
 * Scripts are generated from the commander program itself (commands,
 * subcommands, options, argument choices), so they never drift from the CLI.
 * Value completions: --kind, --profile, --preset, --audio, --format, --option come
 * from the same tables the CLI validates against; path-like options complete files.
 * --option values are narrowed to the chosen kind's options in bash and zsh when
 * --kind appears earlier on the command line (all kinds' ids otherwise).
 */

import { Argument, Command, type Option } from "commander";

import { MEDIA_KINDS, type MediaKind } from "../core/media/kind.js";
import { KIND_PRESETS } from "../core/media/presets.js";
import { PROFILES, PRESETS } from "../core/policy/profiles.js";
import { AUDIO_CHOICES } from "./config.js";

export const SHELLS = ["bash", "zsh", "fish"] as const;
export type Shell = (typeof SHELLS)[number];

const BIN_NAMES = ["prestron", "pme"];

/** Kind option ids (`--option <id>`) of one kind, in preset order. */
export function kindOptionIds(kind: MediaKind): string[] {
  return KIND_PRESETS[kind].options.map((o) => o.id);
}

/** Every kind option id across all kinds, sorted and de-duplicated. */
export function allKindOptionIds(): string[] {
  return [...new Set(MEDIA_KINDS.flatMap(kindOptionIds))].sort();
}

/** Fixed value lists for options that take one of a known set. */
export const OPTION_VALUES: Record<string, readonly string[]> = {
  "--kind": MEDIA_KINDS,
  "--profile": ["auto", ...Object.keys(PROFILES)],
  "--preset": PRESETS,
  "--audio": AUDIO_CHOICES,
  "--format": ["text", "json", "csv"],
  "--option": allKindOptionIds(),
};

/** Options that may be given more than once (zsh must not drop them after first use). */
const REPEATABLE_OPTIONS = new Set(["--option"]);

/** Options whose values depend on the --kind given earlier on the line. */
const KIND_NARROWED = "--option";

/** Options whose value is a file path. */
const FILE_OPTIONS = new Set(["--ffmpeg-path", "--ffprobe-path", "--db", "--output", "--path"]);

// ---------------------------------------------------------------------------
// Model
// ---------------------------------------------------------------------------

interface OptModel {
  long: string | undefined;
  short: string | undefined;
  description: string;
  takesValue: boolean;
  values: readonly string[] | undefined;
  file: boolean;
  repeatable: boolean;
}

interface CmdModel {
  name: string;
  description: string;
  options: OptModel[];
  subcommands: CmdModel[];
  /** Choices for the first positional argument (e.g. shell names, config keys). */
  argChoices: readonly string[] | undefined;
  /** First positional is a path (directory). */
  argIsPath: boolean;
}

function optModel(o: Option): OptModel {
  const long = o.long ?? undefined;
  return {
    long,
    short: o.short ?? undefined,
    description: o.description,
    takesValue: o.required || o.optional,
    values: long ? OPTION_VALUES[long] : undefined,
    file: long ? FILE_OPTIONS.has(long) : false,
    repeatable: long ? REPEATABLE_OPTIONS.has(long) : false,
  };
}

const HELP_OPT: OptModel = {
  long: "--help",
  short: "-h",
  description: "Display help",
  takesValue: false,
  values: undefined,
  file: false,
  repeatable: false,
};

export function modelOf(cmd: Command): CmdModel {
  const args: readonly Argument[] = cmd.registeredArguments;
  const first = args[0];
  return {
    name: cmd.name(),
    description: cmd.description(),
    options: [...cmd.options.map(optModel), HELP_OPT],
    subcommands: cmd.commands.filter((c) => c.name() !== "help").map(modelOf),
    argChoices: first?.argChoices,
    argIsPath: first !== undefined && first.argChoices === undefined && /path/i.test(first.name()),
  };
}

function flagWords(c: CmdModel): string[] {
  const out: string[] = [];
  for (const o of c.options) {
    if (o.long) out.push(o.long);
    if (o.short) out.push(o.short);
  }
  return out;
}

// ---------------------------------------------------------------------------
// bash
// ---------------------------------------------------------------------------

function bashWords(list: readonly string[]): string {
  return list.join(" ");
}

function bash(root: CmdModel): string {
  const valueCases: string[] = [];
  const all = [root, ...root.subcommands, ...root.subcommands.flatMap((s) => s.subcommands)];
  const seen = new Set<string>();
  for (const c of all) {
    for (const o of c.options) {
      if (!o.takesValue || !o.long || seen.has(o.long)) continue;
      seen.add(o.long);
      const pats = [o.long, ...(o.short ? [o.short] : [])].join("|");
      if (o.long === KIND_NARROWED) {
        valueCases.push(
          `    ${pats}) COMPREPLY=($(compgen -W "$(_prestron_kind_options)" -- "$cur")); return ;;`,
        );
      } else if (o.values) {
        valueCases.push(
          `    ${pats}) COMPREPLY=($(compgen -W "${bashWords(o.values)}" -- "$cur")); return ;;`,
        );
      } else if (o.file) {
        valueCases.push(`    ${pats}) COMPREPLY=($(compgen -f -- "$cur")); return ;;`);
      } else {
        valueCases.push(`    ${pats}) return ;;`);
      }
    }
  }

  const optCases = root.subcommands.flatMap((s) => [
    `    "${s.name}") opts="${bashWords(flagWords(s))}" ;;`,
    ...s.subcommands.map(
      (ss) => `    "${s.name} ${ss.name}") opts="${bashWords(flagWords(ss))}" ;;`,
    ),
  ]);

  const argCases: string[] = [];
  for (const s of root.subcommands) {
    if (s.subcommands.length > 0) {
      argCases.push(
        `    "${s.name}") COMPREPLY=($(compgen -W "${bashWords(s.subcommands.map((x) => x.name))}" -- "$cur")); return ;;`,
      );
      for (const ss of s.subcommands) {
        if (ss.argChoices) {
          argCases.push(
            `    "${s.name} ${ss.name}") [[ $npos -eq 0 ]] && COMPREPLY=($(compgen -W "${bashWords(ss.argChoices)}" -- "$cur")); return ;;`,
          );
        }
      }
    } else if (s.argChoices) {
      argCases.push(
        `    "${s.name}") [[ $npos -eq 0 ]] && COMPREPLY=($(compgen -W "${bashWords(s.argChoices)}" -- "$cur")); return ;;`,
      );
    } else if (!s.argIsPath) {
      argCases.push(`    "${s.name}") return ;;`);
    }
  }

  const subNames = root.subcommands.map((s) => s.name);
  const nested = root.subcommands.filter((s) => s.subcommands.length > 0);
  const nestedCase =
    nested.length > 0
      ? `        ${nested.map((s) => s.name).join("|")}) nested=1 ;;`
      : "        __none__) ;;";

  const kindCases = MEDIA_KINDS.map(
    (k) => `    ${k}) echo "${bashWords(kindOptionIds(k))}" ;;`,
  ).join("\n");

  return `# bash completion for prestron (generated by \`prestron completion bash\`)
# Install: prestron completion bash > ~/.local/share/bash-completion/completions/prestron

# --option ids, narrowed to the kind given by an earlier --kind (all kinds otherwise).
_prestron_kind_options() {
  local i kind=""
  for ((i = 1; i < COMP_CWORD; i++)); do
    if [[ "\${COMP_WORDS[i]}" == --kind ]]; then
      kind="\${COMP_WORDS[i+1]}"
      # bash splits "--kind=x" into "--kind" "=" "x" (COMP_WORDBREAKS)
      [[ "$kind" == "=" ]] && kind="\${COMP_WORDS[i+2]}"
    elif [[ "\${COMP_WORDS[i]}" == --kind=* ]]; then
      kind="\${COMP_WORDS[i]#--kind=}"
    fi
  done
  case "$kind" in
${kindCases}
    *) echo "${bashWords(allKindOptionIds())}" ;;
  esac
}

_prestron() {
  local cur prev cmd="" opts="" npos=0 nested=0 i w
  cur="\${COMP_WORDS[COMP_CWORD]}"
  prev="\${COMP_WORDS[COMP_CWORD-1]}"

  case "$prev" in
${valueCases.join("\n")}
  esac

  for ((i = 1; i < COMP_CWORD; i++)); do
    w="\${COMP_WORDS[i]}"
    [[ "$w" == -* ]] && continue
    if [[ -z "$cmd" ]]; then
      case "$w" in
        ${subNames.join("|")})
          cmd="$w"
          case "$w" in
${nestedCase}
          esac
          ;;
        *) npos=$((npos + 1)) ;;
      esac
    elif [[ $nested -eq 1 && "$cmd" != *" "* ]]; then
      cmd="$cmd $w"
    else
      npos=$((npos + 1))
    fi
  done

  if [[ "$cur" == -* ]]; then
    case "$cmd" in
${optCases.join("\n")}
    *) opts="${bashWords(flagWords(root))}" ;;
    esac
    COMPREPLY=($(compgen -W "$opts" -- "$cur"))
    return
  fi

  if [[ -z "$cmd" ]]; then
    COMPREPLY=($(compgen -W "${bashWords(subNames)}" -- "$cur") $(compgen -d -- "$cur"))
    return
  fi

  case "$cmd" in
${argCases.join("\n")}
  esac
  COMPREPLY=($(compgen -d -- "$cur"))
}
complete -o filenames -F _prestron ${BIN_NAMES.join(" ")}
`;
}

// ---------------------------------------------------------------------------
// zsh
// ---------------------------------------------------------------------------

/** Make text safe inside a single-quoted zsh _arguments spec "[...]". */
function zshDesc(s: string): string {
  return s
    .replace(/\\/g, "\\\\")
    .replace(/'/g, "'\\''")
    .replace(/\[/g, "(")
    .replace(/\]/g, ")")
    .replace(/:/g, " -");
}

function zshOptSpecs(c: CmdModel): string[] {
  const specs: string[] = [];
  for (const o of c.options) {
    const desc = zshDesc(o.description);
    let action = "";
    if (o.takesValue) {
      const name = (o.long ?? o.short ?? "value").replace(/^-+/, "");
      action =
        o.long === KIND_NARROWED
          ? `:${name}:_prestron_kind_options`
          : o.values
            ? `:${name}:(${o.values.join(" ")})`
            : o.file
              ? `:${name}:_files`
              : `:${name}: `;
    }
    const eq = o.takesValue ? "=" : "";
    const star = o.repeatable ? "*" : "";
    if (o.long && o.short) {
      specs.push(`${star}'(${o.short} ${o.long})'{${o.short},${o.long}${eq}}'[${desc}]${action}'`);
    } else if (o.long) {
      specs.push(`'${star}${o.long}${eq}[${desc}]${action}'`);
    } else if (o.short) {
      specs.push(`'${o.short}[${desc}]${action}'`);
    }
  }
  return specs;
}

function zshArgSpec(c: CmdModel): string[] {
  if (c.argChoices) return [`'1:${c.name}:(${c.argChoices.join(" ")})'`];
  if (c.argIsPath) return [`'1:path:_files -/'`];
  return [];
}

function zshCommandList(cmds: CmdModel[]): string {
  return cmds.map((s) => `    '${s.name}:${zshDesc(s.description)}'`).join("\n");
}

function zshFn(c: CmdModel, fname: string): string {
  if (c.subcommands.length === 0) {
    return `${fname}() {
  _arguments -s \\
    ${[...zshOptSpecs(c), ...zshArgSpec(c)].join(" \\\n    ")}
}
`;
  }
  const subFns = c.subcommands.map((s) => zshFn(s, `${fname}_${s.name.replace(/-/g, "_")}`));
  return `${subFns.join("\n")}
${fname}() {
  local -a subcmds
  subcmds=(
${zshCommandList(c.subcommands)}
  )
  local curcontext="$curcontext" state line
  _arguments -C -s \\
    ${zshOptSpecs(c).join(" \\\n    ")} \\
    '1: :->sub' \\
    '*:: :->args'
  case $state in
    sub) _describe -t commands '${c.name} subcommand' subcmds ;;
    args)
      case $words[1] in
${c.subcommands.map((s) => `        ${s.name}) ${fname}_${s.name.replace(/-/g, "_")} ;;`).join("\n")}
      esac
      ;;
  esac
}
`;
}

function zsh(root: CmdModel): string {
  const subFns = root.subcommands.map((s) => zshFn(s, `_prestron_${s.name.replace(/-/g, "_")}`));
  return `#compdef ${BIN_NAMES.join(" ")}
# zsh completion for prestron (generated by \`prestron completion zsh\`)
# Install: prestron completion zsh > "\${fpath[1]}/_prestron"   (then restart zsh)
# or add to ~/.zshrc:  source <(prestron completion zsh)

# --option ids, narrowed to the kind given by an earlier --kind (all kinds otherwise).
_prestron_kind_options() {
  local i kind=""
  for ((i = 1; i < CURRENT; i++)); do
    if [[ "$words[i]" == --kind ]]; then
      kind="$words[i+1]"
    elif [[ "$words[i]" == --kind=* ]]; then
      kind="\${words[i]#--kind=}"
    fi
  done
  local -a ids
  case "$kind" in
${MEDIA_KINDS.map((k) => `    ${k}) ids=(${kindOptionIds(k).join(" ")}) ;;`).join("\n")}
    *) ids=(${allKindOptionIds().join(" ")}) ;;
  esac
  compadd -a ids
}

${subFns.join("\n")}
_prestron() {
  local -a subcmds
  subcmds=(
${zshCommandList(root.subcommands)}
  )
  local curcontext="$curcontext" state line
  _arguments -C -s \\
    ${zshOptSpecs(root).join(" \\\n    ")} \\
    '1: :->first' \\
    '*:: :->args'
  case $state in
    first)
      _describe -t commands 'prestron command' subcmds
      _files -/
      ;;
    args)
      case $words[1] in
${root.subcommands.map((s) => `        ${s.name}) _prestron_${s.name.replace(/-/g, "_")} ;;`).join("\n")}
      esac
      ;;
  esac
}

if [[ "\${zsh_eval_context[-1]}" == loadautofunc ]]; then
  _prestron "$@"
else
  compdef _prestron ${BIN_NAMES.join(" ")}
fi
`;
}

// ---------------------------------------------------------------------------
// fish
// ---------------------------------------------------------------------------

function fishStr(s: string): string {
  return `'${s.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}

function fishOpt(bin: string, cond: string, o: OptModel): string {
  const parts = [`complete -c ${bin} -n ${fishStr(cond)}`];
  if (o.long) parts.push(`-l ${o.long.replace(/^--/, "")}`);
  if (o.short) parts.push(`-s ${o.short.replace(/^-/, "")}`);
  if (o.takesValue) {
    if (o.values) parts.push(`-x -a ${fishStr(o.values.join(" "))}`);
    else if (o.file) parts.push("-r -F");
    else parts.push("-x");
  }
  parts.push(`-d ${fishStr(o.description)}`);
  return parts.join(" ");
}

function fish(root: CmdModel): string {
  const lines: string[] = [
    "# fish completion for prestron (generated by `prestron completion fish`)",
    "# Install: prestron completion fish > ~/.config/fish/completions/prestron.fish",
  ];
  for (const bin of BIN_NAMES) {
    const top = "__fish_use_subcommand";
    for (const s of root.subcommands) {
      lines.push(`complete -c ${bin} -n ${top} -f -a ${s.name} -d ${fishStr(s.description)}`);
    }
    for (const o of root.options) lines.push(fishOpt(bin, top, o));
    for (const s of root.subcommands) {
      const inSub = `__fish_seen_subcommand_from ${s.name}`;
      for (const o of s.options) lines.push(fishOpt(bin, inSub, o));
      if (s.argChoices) {
        lines.push(
          `complete -c ${bin} -n ${fishStr(inSub)} -f -a ${fishStr(s.argChoices.join(" "))}`,
        );
      } else if (!s.argIsPath && s.subcommands.length === 0) {
        lines.push(`complete -c ${bin} -n ${fishStr(inSub)} -f`);
      }
      if (s.subcommands.length > 0) {
        const ssNames = s.subcommands.map((x) => x.name).join(" ");
        const noSub = `${inSub}; and not __fish_seen_subcommand_from ${ssNames}`;
        lines.push(`complete -c ${bin} -n ${fishStr(inSub)} -f`);
        for (const ss of s.subcommands) {
          lines.push(
            `complete -c ${bin} -n ${fishStr(noSub)} -f -a ${ss.name} -d ${fishStr(ss.description)}`,
          );
          const inSs = `${inSub}; and __fish_seen_subcommand_from ${ss.name}`;
          for (const o of ss.options) lines.push(fishOpt(bin, inSs, o));
          if (ss.argChoices) {
            lines.push(
              `complete -c ${bin} -n ${fishStr(inSs)} -f -a ${fishStr(ss.argChoices.join(" "))}`,
            );
          }
        }
      }
    }
  }
  return `${lines.join("\n")}\n`;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export function generateCompletion(shell: Shell, program: Command): string {
  const root = modelOf(program);
  switch (shell) {
    case "bash":
      return bash(root);
    case "zsh":
      return zsh(root);
    case "fish":
      return fish(root);
  }
}

/**
 * Build the command. `getProgram` returns the root program at action time so
 * the script includes every command registered after this one.
 */
export function makeCompletionCommand(getProgram: () => Command): Command {
  return new Command("completion")
    .description("Print a shell completion script (bash, zsh or fish)")
    .addArgument(new Argument("<shell>", "Shell to generate for").choices(SHELLS))
    .addHelpText(
      "after",
      `
Install:
  bash  prestron completion bash > ~/.local/share/bash-completion/completions/prestron
  zsh   prestron completion zsh > "\${fpath[1]}/_prestron"   (or: source <(prestron completion zsh))
  fish  prestron completion fish > ~/.config/fish/completions/prestron.fish`,
    )
    .action((shell: Shell) => {
      process.stdout.write(generateCompletion(shell, getProgram()));
    });
}
