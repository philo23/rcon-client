import path from "node:path";

type BaseOptions = {
  password?: string;
  verbose: boolean;
  noColor: boolean;
  host: string;
  port: number;
};

export type CliOptions =
  | (BaseOptions & {
      mode: "interactive";
    })
  | (BaseOptions & {
      mode: "command";
      command: string;
    })
  | (BaseOptions & {
      mode: "file";
      file: string;
    });

export class UsageError extends Error {
  readonly exitCode: number;

  constructor(message: string, exitCode = 1) {
    super(message);
    this.name = "UsageError";
    this.exitCode = exitCode;
  }
}

export function formatUsage(binaryName: string): string {
  return `Usage:
  ${binaryName} [-p password] [-c command] host:port
  ${binaryName} [-p password] [-f file] host:port

Options:
  -p <password>  Send the password on the command line instead of prompting.
  -c <command>   Run one command, print the response, then exit.
  -f <file>      Run commands from a file, print responses, then exit.
  -v, --verbose  Print connection and packet debugging information.
  --no-color     Disable colours in interactive mode.
  -h, --help     Show this help.
`;
}

export function parseArgs(argv: string[], binaryName = "rcon"): CliOptions {
  let password: string | undefined;
  let command: string | undefined;
  let file: string | undefined;
  let verbose = false;
  let noColor = false;
  const positional: string[] = [];
  const usage = formatUsage(binaryName);

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];

    switch (arg) {
      case "-h":
      case "--help":
        throw new UsageError(usage, 0);
      case "-v":
      case "--verbose":
        verbose = true;
        break;
      case "--no-color":
        noColor = true;
        break;
      case "-p":
        password = readFlagValue(argv, (index += 1), "-p", usage);
        break;
      case "-c":
        command = readFlagValue(argv, (index += 1), "-c", usage);
        break;
      case "-f":
        file = path.resolve(readFlagValue(argv, (index += 1), "-f", usage));
        break;
      default:
        if (arg.startsWith("-")) {
          throw new UsageError(`Unknown option: ${arg}\n\n${usage}`);
        }
        positional.push(arg);
    }
  }

  if (command !== undefined && file !== undefined) {
    throw new UsageError(`-c and -f are mutually exclusive.\n\n${usage}`);
  }

  if (noColor && (command !== undefined || file !== undefined)) {
    throw new UsageError(`--no-color can only be used in interactive mode.\n\n${usage}`);
  }

  if (positional.length !== 1) {
    throw new UsageError(`Expected exactly one host:port argument.\n\n${usage}`);
  }

  const { host, port } = parseEndpoint(positional[0]);

  if (command !== undefined) {
    return { mode: "command", password, verbose, noColor, host, port, command };
  }

  if (file !== undefined) {
    return { mode: "file", password, verbose, noColor, host, port, file };
  }

  return { mode: "interactive", password, verbose, noColor, host, port };
}

export function parseEndpoint(endpoint: string): { host: string; port: number } {
  const separator = endpoint.lastIndexOf(":");

  if (separator <= 0 || separator === endpoint.length - 1) {
    throw new UsageError(`Expected host:port, got: ${endpoint}`);
  }

  const host = endpoint.slice(0, separator);
  const portText = endpoint.slice(separator + 1);
  const port = Number(portText);

  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new UsageError(`Expected a TCP port between 1 and 65535, got: ${portText}`);
  }

  return { host, port };
}

function readFlagValue(argv: string[], index: number, flag: string, usage: string): string {
  const value = argv[index];

  if (value === undefined || value.startsWith("-")) {
    throw new UsageError(`Expected a value after ${flag}.\n\n${usage}`);
  }

  return value;
}
