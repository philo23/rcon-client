#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import process from "node:process";
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { parseArgs, UsageError } from "./args.js";
import { RconClient } from "./rcon-client.js";

type ShellStreams = {
  input: NodeJS.ReadableStream;
  output: NodeJS.WritableStream;
};

type ShellOptions = {
  color?: boolean;
};

type ColorSupportStream = NodeJS.WritableStream & {
  isTTY?: boolean;
  getColorDepth?: () => number;
  hasColors?: () => boolean;
};

const EXIT_WARNING =
  "The command `exit` is sent to the server and may shut it down. To disconnect from RCON, type `.exit` or `.quit`, or press Ctrl+C. Type `exit` again to send it to the server.\n";

type HighlightPattern = {
  source: string;
  regex: RegExp;
};

async function main(): Promise<void> {
  const binaryName = path.basename(process.argv[1] ?? "rcon");
  const options = parseArgs(process.argv.slice(2), binaryName);
  const password = options.password ?? (await promptForPassword());
  const client = new RconClient(options.host, options.port, {
    verbose: options.verbose,
    log: (message) => process.stderr.write(`${message}\n`),
  });

  process.once("SIGINT", () => {
    output.write("\n");
    client.disconnect();
    process.exit(130);
  });

  try {
    await client.connect(password);

    switch (options.mode) {
      case "command":
        await runCommand(client, options.command);
        break;
      case "file":
        await runFile(client, options.file);
        break;
      case "interactive":
        await runShell(client, { input, output }, { color: shouldUseColor(output, process.env, options.noColor) });
        break;
    }
  } finally {
    client.disconnect();
  }
}

async function promptForPassword(): Promise<string> {
  output.write("Password: ");
  const wasRaw = input.isRaw;

  input.setRawMode?.(true);
  input.resume();

  let password = "";

  return new Promise<string>((resolve) => {
    const onData = (chunk: Buffer) => {
      const text = chunk.toString("utf8");

      for (const char of text) {
        if (char === "\u0003") {
          cleanup();
          output.write("\n");
          process.exit(130);
        }

        if (char === "\r" || char === "\n") {
          cleanup();
          output.write("\n");
          resolve(password);
          return;
        }

        if (char === "\u007f" || char === "\b") {
          password = password.slice(0, -1);
          continue;
        }

        password += char;
      }
    };

    const cleanup = () => {
      input.off("data", onData);
      input.setRawMode?.(wasRaw);
      input.pause();
    };

    input.on("data", onData);
  });
}

async function runCommand(client: RconClient, command: string): Promise<void> {
  printResponse(await client.command(command));
}

async function runFile(client: RconClient, file: string): Promise<void> {
  const contents = await readFile(file, "utf8");
  const commands = contents
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  for (const command of commands) {
    printResponse(await client.command(command));
  }
}

export async function runShell(
  client: Pick<RconClient, "command">,
  streams: ShellStreams = { input, output },
  options: ShellOptions = {},
): Promise<void> {
  const colors = createColors(options.color ?? shouldUseColor(streams.output));
  const rl = readline.createInterface({ input: streams.input, output: streams.output, prompt: colors.prompt("> ") });
  let exitWarningShown = false;
  let highlightPattern: HighlightPattern | undefined;

  try {
    prompt(rl);

    for await (const line of rl) {
      const command = line.trim();

      if (command === ".exit" || command === ".quit") {
        return;
      }

      if (command === ".help") {
        streams.output.write(colors.meta("Meta commands: .help, .highlight [text|/regex/i], .exit, .quit\n"));
        exitWarningShown = false;
        prompt(rl);
        continue;
      }

      if (command === ".highlight" || command.startsWith(".highlight ")) {
        const pattern = command.slice(".highlight".length).trim();
        if (pattern.length === 0) {
          if (highlightPattern === undefined) {
            streams.output.write(colors.warning("Usage: .highlight <text|/regex/i>\n"));
          } else {
            highlightPattern = undefined;
            streams.output.write(colors.meta("Highlighting cleared\n"));
          }
          exitWarningShown = false;
          prompt(rl);
          continue;
        }

        const result = parseHighlightPattern(pattern);

        if (result instanceof Error) {
          streams.output.write(colors.warning(`${result.message}\n`));
        } else {
          highlightPattern = result;
          streams.output.write(colors.meta(`Highlighting matches for ${highlightPattern.source}\n`));
        }

        exitWarningShown = false;
        prompt(rl);
        continue;
      }

      if (command === "exit" && !exitWarningShown) {
        streams.output.write(colors.warning(EXIT_WARNING));
        exitWarningShown = true;
        prompt(rl);
        continue;
      }

      if (command.length > 0) {
        exitWarningShown = false;
        printResponse(
          await client.command(command),
          streams.output,
          colors.response,
          highlightPattern === undefined ? undefined : colors.highlight(highlightPattern.regex),
        );
      }

      prompt(rl);
    }
  } finally {
    rl.close();
  }
}

function prompt(rl: readline.Interface): void {
  try {
    rl.prompt();
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error) || error.code !== "ERR_USE_AFTER_CLOSE") {
      throw error;
    }
  }
}

function printResponse(
  response: string,
  destination: NodeJS.WritableStream = output,
  format: (value: string) => string = (value) => value,
  highlight: (value: string) => string = (value) => value,
): void {
  if (response.length === 0) {
    return;
  }

  const value = response.endsWith("\n") ? response : `${response}\n`;
  destination.write(format(highlight(value)));
}

function parseHighlightPattern(pattern: string): HighlightPattern | Error {
  if (pattern.startsWith("/") && pattern.length > 1) {
    const closingSlashIndex = pattern.lastIndexOf("/");
    const flags = pattern.slice(closingSlashIndex + 1);

    if (closingSlashIndex > 0 && /^[a-z]*$/i.test(flags)) {
      const enabledFlags = flags.includes("g") ? flags : `${flags}g`;

      try {
        const regex = new RegExp(pattern.slice(1, closingSlashIndex), enabledFlags);
        if (regex.test("")) {
          return new Error("Highlight regex must not match empty text.");
        }

        return { source: pattern, regex };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return new Error(`Invalid highlight regex: ${message}`);
      }
    }
  }

  return { source: pattern, regex: new RegExp(escapeRegex(pattern), "g") };
}

function escapeRegex(value: string): string {
  return value.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
}

export function shouldUseColor(
  stream: NodeJS.WritableStream,
  env: NodeJS.ProcessEnv = process.env,
  noColor = false,
): boolean {
  if (noColor || env.NO_COLOR !== undefined) {
    return false;
  }

  const colorStream = stream as ColorSupportStream;

  if (colorStream.isTTY !== true) {
    return false;
  }

  if (colorStream.hasColors !== undefined) {
    return colorStream.hasColors();
  }

  if (colorStream.getColorDepth !== undefined) {
    return colorStream.getColorDepth() > 1;
  }

  return true;
}

function createColors(enabled: boolean): {
  prompt: (value: string) => string;
  response: (value: string) => string;
  warning: (value: string) => string;
  meta: (value: string) => string;
  highlight: (regex: RegExp) => (value: string) => string;
} {
  if (!enabled) {
    return {
      prompt: (value) => value,
      response: (value) => value,
      warning: (value) => value,
      meta: (value) => value,
      highlight: () => (value) => value,
    };
  }

  return {
    prompt: (value) => `\u001B[32m${value}\u001B[39m`,
    response: (value) => `\u001B[36m${value}\u001B[39m`,
    warning: (value) => `\u001B[33m${value}\u001B[39m`,
    meta: (value) => `\u001B[2m${value}\u001B[22m`,
    highlight: (regex) => (value) => value.replace(regex, (match) => `\u001B[43m${match}\u001B[49m`),
  };
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    if (error instanceof UsageError) {
      console.error(error.message);
      process.exit(error.exitCode);
    }

    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
