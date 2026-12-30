/**
 * Commander program definition (side-effect free so tests can import it).
 */

import { resolve } from "node:path";
import { Command } from "commander";

import { registerCleanup, setResumeHint } from "../platform/signals.js";
import { detectCapabilities as detectTerminal } from "../platform/capabilities.js";
import {
  makeScanCommand,
  makeAnalyzeCommand,
  makeEncodeCommand,
  makeResumeCommand,
  makeReportCommand,
  makeProfilesCommand,
  makeKindsCommand,
  makeStatusCommand,
  makeVerifyCommand,
  makeCleanCommand,
  makeDoctorCommand,
  makeConfigCommand,
  makeCompletionCommand,
  ExitError,
} from "../cli/index.js";
import { activateConfigFromDisk } from "../cli/config.js";
import { loadFolderMemory, saveFolderMemory } from "../cli/folderMemory.js";
import { getCapabilities } from "../cli/getCapabilities.js";
import { binariesFromCommand } from "../cli/binaries.js";
import { EXIT_CODES_HELP, EXIT_USAGE } from "../cli/errors.js";
import { launchApp } from "../ui/index.js";

function applyExitOverride(cmd: Command): void {
  cmd.exitOverride();
  for (const c of cmd.commands) applyExitOverride(c);
}

/**
 * Build the commander program. The interactive TUI is the default action
 * (`prestron [path]`); subcommands are matched by commander itself, so a
 * folder called "scan" must be written `./scan`.
 */
export function buildProgram(
  version: string,
  getVersion: () => Promise<string> = () => Promise.resolve(version),
): Command {
  const program = new Command("prestron")
    .version(`prestron-media-encoder v${version}`, "-v, --version", "Print the version")
    .description("Batch-encode movies, TV series and anime to HEVC using FFmpeg")
    .argument("[path]", "Folder to open in the interactive UI", ".")
    .option("--no-mouse", "Disable mouse support in the interactive UI")
    .option("--verbose", "Verbose logging")
    .option("--ffmpeg-path <path>", "ffmpeg binary (env: PRESTRON_FFMPEG; default: ffmpeg)")
    .option("--ffprobe-path <path>", "ffprobe binary (env: PRESTRON_FFPROBE; default: ffprobe)")
    .addHelpText(
      "after",
      `
With no subcommand, "prestron [path]" opens the interactive UI (requires a terminal).
Settings file: prestron config path (see "prestron config --help").
A folder named like a subcommand must be given as ./scan, ./encode, ...
${EXIT_CODES_HELP}`,
    )
    .addCommand(makeScanCommand())
    .addCommand(makeAnalyzeCommand())
    .addCommand(makeEncodeCommand())
    .addCommand(makeResumeCommand())
    .addCommand(makeStatusCommand())
    .addCommand(makeVerifyCommand())
    .addCommand(makeCleanCommand())
    .addCommand(makeReportCommand())
    .addCommand(makeProfilesCommand())
    .addCommand(makeKindsCommand())
    .addCommand(makeDoctorCommand())
    .addCommand(makeConfigCommand())
    .addCommand(makeCompletionCommand(() => program));

  // Load config.toml once before any command runs. `config` and `completion`
  // must keep working when the file is broken, so they skip it.
  program.hook("preAction", (_root, actionCommand) => {
    let top: Command = actionCommand;
    while (top.parent && top.parent !== program) top = top.parent;
    const name = top === program ? "" : top.name();
    if (name === "config" || name === "completion") return;
    activateConfigFromDisk();
  });

  program.action(async (pathArg: string, _opts: unknown, command: Command) => {
    const term = detectTerminal();
    if (!term.isStdinTty || !term.isStdoutTty) {
      console.error(
        "prestron: the interactive UI needs a terminal (stdin and stdout must be TTYs).\n" +
          "Use a subcommand for scripts, e.g. `prestron encode <path> --yes`.\n",
      );
      command.outputHelp({ error: true });
      throw new ExitError(EXIT_USAGE, "");
    }

    const bins = binariesFromCommand(command);
    await getCapabilities(bins.ffmpegPath); // throws ExitError(3) with a clear message

    const opts = command.opts<{ mouse?: boolean }>();
    const rootDir = resolve(pathArg);
    setResumeHint(rootDir);
    const app = launchApp({
      rootDir,
      version: await getVersion(),
      mouseEnabled: opts.mouse !== false,
      ffmpegPath: bins.ffmpegPath,
      ffprobePath: bins.ffprobePath,
      folderMemory: {
        load: (root) => loadFolderMemory(root),
        save: (root, o) => {
          saveFolderMemory(root, o);
        },
      },
    });
    registerCleanup(app.cleanup);
    await app.waitUntilExit();
    app.cleanup();
    process.exit(process.exitCode ?? 0);
  });

  applyExitOverride(program);
  return program;
}
