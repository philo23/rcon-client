import assert from "node:assert/strict";
import { Readable, Writable } from "node:stream";
import { test } from "node:test";
import { runShell, shouldUseColor } from "../dist/cli.js";

test("interactive shell warns before sending exit to the server", async () => {
  const commands = [];
  const output = createOutput();
  const client = {
    async command(command) {
      commands.push(command);
      return `ran ${command}`;
    },
  };

  await runShell(client, {
    input: Readable.from(["exit\n", "exit\n", ".exit\n"]),
    output,
  });

  assert.deepEqual(commands, ["exit"]);
  assert.match(output.text, /may shut it down/);
  assert.match(output.text, /ran exit/);
});

test("interactive shell resets the exit warning after another command", async () => {
  const commands = [];
  const output = createOutput();
  const client = {
    async command(command) {
      commands.push(command);
      return "";
    },
  };

  await runShell(client, {
    input: Readable.from(["exit\n", "status\n", "exit\n", ".exit\n"]),
    output,
  });

  assert.deepEqual(commands, ["status"]);
  assert.equal(output.text.match(/may shut it down/g)?.length, 2);
});

test("interactive shell shows meta help", async () => {
  const output = createOutput();

  await runShell(
    {
      async command() {
        throw new Error("unexpected command");
      },
    },
    {
      input: Readable.from([".help\n", ".quit\n"]),
      output,
    },
  );

  assert.match(output.text, /Meta commands: \.help, \.exit, \.quit/);
});

test("interactive shell colours prompt and responses when enabled", async () => {
  const output = createOutput();

  await runShell(
    {
      async command() {
        return "players: 10/32";
      },
    },
    {
      input: Readable.from(["status\n", ".quit\n"]),
      output,
    },
    { color: true },
  );

  assert.match(output.text, /\u001B\[32m> /);
  assert.match(output.text, /\u001B\[36mplayers: 10\/32\n\u001B\[39m/);
});

test("interactive shell omits colours when disabled", async () => {
  const output = createOutput();

  await runShell(
    {
      async command() {
        return "players: 10/32";
      },
    },
    {
      input: Readable.from(["status\n", ".quit\n"]),
      output,
    },
    { color: false },
  );

  assert.doesNotMatch(output.text, /\u001B\[/);
  assert.match(output.text, /players: 10\/32/);
});

test("colour support respects tty support and opt-outs", () => {
  const output = createOutput();
  output.isTTY = true;
  output.getColorDepth = () => 8;

  assert.equal(shouldUseColor(output, {}, false), true);
  assert.equal(shouldUseColor(output, { NO_COLOR: "" }, false), false);
  assert.equal(shouldUseColor(output, {}, true), false);

  output.isTTY = false;
  assert.equal(shouldUseColor(output, {}, false), false);
});

function createOutput() {
  let text = "";
  const output = new Writable({
    write(chunk, _encoding, callback) {
      text += chunk.toString();
      callback();
    },
  });

  return Object.defineProperty(output, "text", {
    get() {
      return text;
    },
  });
}
