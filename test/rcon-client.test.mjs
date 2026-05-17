import assert from "node:assert/strict";
import net from "node:net";
import { test } from "node:test";
import { RconClient } from "../dist/rcon-client.js";

const SERVERDATA_RESPONSE_VALUE = 0;
const SERVERDATA_EXECCOMMAND = 2;
const SERVERDATA_AUTH_RESPONSE = 2;

test("authenticates and collects a multi-packet command response", async () => {
  const { server, port } = await startFakeServer((socket, packet) => {
    if (packet.body === "secret") {
      socket.write(encodePacket(packet.id, SERVERDATA_AUTH_RESPONSE, ""));
      return;
    }

    if (packet.body === "status") {
      socket.write(encodePacket(packet.id, SERVERDATA_RESPONSE_VALUE, "players: 10/32\n"));
      socket.write(encodePacket(packet.id, SERVERDATA_RESPONSE_VALUE, "map: example_map\n"));
      return;
    }

    if (packet.body === "") {
      assert.equal(packet.type, SERVERDATA_EXECCOMMAND);
      socket.write(encodePacket(packet.id, SERVERDATA_RESPONSE_VALUE, ""));
    }
  });

  const client = new RconClient("127.0.0.1", port);

  try {
    await client.connect("secret");
    assert.equal(await client.command("status"), "players: 10/32\nmap: example_map\n");
  } finally {
    client.disconnect();
    server.close();
  }
});

test("accepts SRCDS auth response ordering", async () => {
  const { server, port } = await startFakeServer((socket, packet) => {
    if (packet.body === "secret") {
      socket.write(encodePacket(packet.id, SERVERDATA_RESPONSE_VALUE, ""));
      socket.write(encodePacket(packet.id, SERVERDATA_AUTH_RESPONSE, ""));
    }
  });

  const client = new RconClient("127.0.0.1", port);

  try {
    await client.connect("secret");
  } finally {
    client.disconnect();
    server.close();
  }
});

test("times out when authentication receives no response", async () => {
  const server = net.createServer((socket) => {
    socket.on("data", () => undefined);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert(address && typeof address === "object");

  const client = new RconClient("127.0.0.1", address.port, { responseTimeoutMs: 10 });

  try {
    await assert.rejects(() => client.connect("secret"), /Authentication timed out after 10ms/);
  } finally {
    client.disconnect();
    server.close();
  }
});

async function startFakeServer(handlePacket) {
  const server = net.createServer((socket) => {
    let buffer = Buffer.alloc(0);

    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);

      while (buffer.length >= 4) {
        const size = buffer.readInt32LE(0);
        const totalSize = size + 4;

        if (buffer.length < totalSize) {
          return;
        }

        const packet = decodePacket(buffer.subarray(0, totalSize));
        buffer = buffer.subarray(totalSize);

        handlePacket(socket, packet);
      }
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert(address && typeof address === "object");

  return { server, port: address.port };
}

function encodePacket(id, type, body) {
  const bodyBuffer = Buffer.from(body, "utf8");
  const size = 4 + 4 + bodyBuffer.length + 2;
  const buffer = Buffer.alloc(4 + size);

  buffer.writeInt32LE(size, 0);
  buffer.writeInt32LE(id, 4);
  buffer.writeInt32LE(type, 8);
  bodyBuffer.copy(buffer, 12);
  buffer.writeInt16LE(0, 12 + bodyBuffer.length);

  return buffer;
}

function decodePacket(buffer) {
  const size = buffer.readInt32LE(0);

  return {
    id: buffer.readInt32LE(4),
    type: buffer.readInt32LE(8),
    body: buffer.toString("utf8", 12, 4 + size - 2),
  };
}
