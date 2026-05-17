import assert from "node:assert/strict";
import { test } from "node:test";
import { formatUsage, parseArgs, UsageError } from "../dist/args.js";

test("parses an interactive endpoint", () => {
  assert.deepEqual(parseArgs(["example.com:27015"]), {
    mode: "interactive",
    password: undefined,
    verbose: false,
    noColor: false,
    host: "example.com",
    port: 27015,
  });
});

test("parses a one-shot command with password", () => {
  assert.deepEqual(parseArgs(["-p", "secret", "-c", "status", "example.com:27015"]), {
    mode: "command",
    password: "secret",
    verbose: false,
    noColor: false,
    host: "example.com",
    port: 27015,
    command: "status",
  });
});

test("parses a command file", () => {
  const options = parseArgs(["-f", "commands.txt", "example.com:27015"]);

  assert.equal(options.mode, "file");
  assert.equal(options.verbose, false);
  assert.equal(options.noColor, false);
  assert.equal(options.host, "example.com");
  assert.equal(options.port, 27015);
  assert.match(options.file, /commands\.txt$/);
});

test("parses verbose mode", () => {
  const options = parseArgs(["--verbose", "example.com:27015"]);

  assert.equal(options.mode, "interactive");
  assert.equal(options.verbose, true);
});

test("parses no-color in interactive mode", () => {
  const options = parseArgs(["--no-color", "example.com:27015"]);

  assert.equal(options.mode, "interactive");
  assert.equal(options.noColor, true);
});

test("rejects mutually exclusive command modes", () => {
  assert.throws(
    () => parseArgs(["-c", "status", "-f", "commands.txt", "example.com:27015"]),
    UsageError,
  );
});

test("rejects no-color outside interactive mode", () => {
  assert.throws(() => parseArgs(["--no-color", "-c", "status", "example.com:27015"]), UsageError);
  assert.throws(() => parseArgs(["--no-color", "-f", "commands.txt", "example.com:27015"]), UsageError);
});

test("rejects invalid endpoints", () => {
  assert.throws(() => parseArgs(["example.com"]), UsageError);
  assert.throws(() => parseArgs(["example.com:not-a-port"]), UsageError);
  assert.throws(() => parseArgs(["example.com:70000"]), UsageError);
});

test("formats usage with the invoked binary name", () => {
  assert.match(formatUsage("testing.sh"), /^  testing\.sh \[-p password\]/m);
  assert.doesNotMatch(formatUsage("testing.sh"), /\.\/rcon/);

  assert.throws(
    () => parseArgs(["--help"], "testing.sh"),
    (error) => error instanceof UsageError && error.exitCode === 0 && error.message.includes("testing.sh"),
  );
});
