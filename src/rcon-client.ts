import net from "node:net";

const SERVERDATA_AUTH = 3;
const SERVERDATA_AUTH_RESPONSE = 2;
const SERVERDATA_EXECCOMMAND = 2;
const SERVERDATA_RESPONSE_VALUE = 0;
const TERMINATOR_SIZE = 2;
const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const DEFAULT_RESPONSE_TIMEOUT_MS = 10_000;

type PendingResponse = {
  resolve: (packet: RconPacket) => void;
  reject: (error: Error) => void;
};

type RconPacket = {
  id: number;
  type: number;
  body: string;
};

type RconClientOptions = {
  verbose?: boolean;
  log?: (message: string) => void;
  connectTimeoutMs?: number;
  responseTimeoutMs?: number;
};

export class RconClient {
  readonly #host: string;
  readonly #port: number;
  readonly #verbose: boolean;
  readonly #log: (message: string) => void;
  readonly #connectTimeoutMs: number;
  readonly #responseTimeoutMs: number;
  #socket?: net.Socket;
  #nextId = 1;
  #buffer = Buffer.alloc(0);
  readonly #pending = new Map<number, PendingResponse[]>();
  readonly #received = new Map<number, RconPacket[]>();

  constructor(host: string, port: number, options: RconClientOptions = {}) {
    this.#host = host;
    this.#port = port;
    this.#verbose = options.verbose ?? false;
    this.#log = options.log ?? (() => undefined);
    this.#connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.#responseTimeoutMs = options.responseTimeoutMs ?? DEFAULT_RESPONSE_TIMEOUT_MS;
  }

  async connect(password: string): Promise<void> {
    if (this.#socket !== undefined) {
      throw new Error("Already connected.");
    }

    const socket = net.createConnection({ host: this.#host, port: this.#port });
    socket.setNoDelay(true);
    this.#socket = socket;
    this.#debug(`connecting to ${this.#host}:${this.#port}`);

    socket.on("data", (chunk) => this.#read(chunk));
    socket.on("error", (error) => {
      this.#debug(`socket error: ${error.message}`);
      this.#failPending(error);
    });
    socket.on("close", () => {
      this.#debug("socket closed");
      this.#failPending(new Error("Connection closed."));
      this.#socket = undefined;
    });

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const timeout = setTimeout(() => {
        if (settled) {
          return;
        }

        settled = true;
        const error = new Error(`Connection timed out after ${this.#connectTimeoutMs}ms.`);
        this.#debug(error.message);
        cleanup();
        socket.destroy(error);
        this.#socket = undefined;
        reject(error);
      }, this.#connectTimeoutMs);

      const cleanup = () => {
        clearTimeout(timeout);
        socket.off("connect", onConnect);
        socket.off("error", onError);
      };

      const onConnect = () => {
        if (settled) {
          return;
        }

        settled = true;
        cleanup();
        resolve();
      };

      const onError = (error: Error) => {
        if (settled) {
          return;
        }

        settled = true;
        cleanup();
        this.#socket = undefined;
        reject(error);
      };

      socket.once("connect", onConnect);
      socket.once("error", onError);
    });

    this.#debug("connected");
    const id = this.#nextPacketId();
    await this.#send(id, SERVERDATA_AUTH, password);
    this.#debug(`auth request sent id=${id}`);

    while (true) {
      const packet = await this.#waitForPacket(id, `Authentication timed out after ${this.#responseTimeoutMs}ms.`);

      if (packet.type === SERVERDATA_AUTH_RESPONSE) {
        this.#debug(`auth accepted id=${id}`);
        return;
      }
    }
  }

  async command(command: string): Promise<string> {
    const commandId = this.#nextPacketId();
    const sentinelId = this.#nextPacketId();
    const responses: string[] = [];

    this.#debug(`command request id=${commandId} sentinel=${sentinelId} length=${command.length}`);
    await this.#send(commandId, SERVERDATA_EXECCOMMAND, command);
    await this.#send(sentinelId, SERVERDATA_EXECCOMMAND, "");

    while (true) {
      const packet = await this.#waitForAny(
        [commandId, sentinelId],
        `Command timed out after ${this.#responseTimeoutMs}ms.`,
      );

      if (packet.id === sentinelId) {
        this.#debug(`command complete id=${commandId} bytes=${responses.join("").length}`);
        return responses.join("");
      }

      responses.push(packet.body);
    }
  }

  disconnect(): void {
    this.#debug("disconnecting");
    this.#socket?.end();
    this.#socket = undefined;
  }

  #nextPacketId(): number {
    return this.#nextId++;
  }

  #send(id: number, type: number, body: string): Promise<void> {
    const socket = this.#socket;

    if (socket === undefined) {
      return Promise.reject(new Error("Not connected."));
    }

    const packet = encodePacket(id, type, body);
    this.#debug(`send id=${id} type=${packetTypeName(type)} bodyBytes=${Buffer.byteLength(body, "utf8")}`);

    return new Promise<void>((resolve, reject) => {
      socket.write(packet, (error) => {
        if (error != null) {
          reject(error);
          return;
        }

        resolve();
      });
    });
  }

  #removeWaiter(id: number, target: PendingResponse): void {
    const waiters = this.#pending.get(id);

    if (waiters === undefined) {
      return;
    }

    const nextWaiters = waiters.filter((waiter) => waiter !== target);

    if (nextWaiters.length === 0) {
      this.#pending.delete(id);
      return;
    }

    this.#pending.set(id, nextWaiters);
  }

  #waitForPacket(id: number, timeoutMessage?: string): Promise<RconPacket> {
    const queued = this.#received.get(id);
    const packet = queued?.shift();

    if (packet !== undefined) {
      if (queued?.length === 0) {
        this.#received.delete(id);
      }

      return Promise.resolve(packet);
    }

    return new Promise<RconPacket>((resolve, reject) => {
      const timeout = this.#createResponseTimeout(timeoutMessage, () => this.#removeWaiter(id, waiter), reject);
      const waiter: PendingResponse = {
        resolve: (packet) => {
          clearTimeout(timeout);
          this.#removeWaiter(id, waiter);
          resolve(packet);
        },
        reject: (error) => {
          clearTimeout(timeout);
          reject(error);
        },
      };
      const waiters = this.#pending.get(id) ?? [];
      waiters.push(waiter);
      this.#pending.set(id, waiters);
    });
  }

  #waitForAny(ids: number[], timeoutMessage?: string): Promise<RconPacket> {
    for (const id of ids) {
      const queued = this.#received.get(id);
      const packet = queued?.shift();

      if (packet !== undefined) {
        if (queued?.length === 0) {
          this.#received.delete(id);
        }

        return Promise.resolve(packet);
      }
    }

    return new Promise<RconPacket>((resolve, reject) => {
      const waiters: Array<{ id: number; waiter: PendingResponse }> = [];

      const cleanup = () => {
        clearTimeout(timeout);
        for (const entry of waiters) {
          this.#removeWaiter(entry.id, entry.waiter);
        }
      };

      const timeout = this.#createResponseTimeout(timeoutMessage, cleanup, reject);

      for (const id of ids) {
        const waiter: PendingResponse = {
          resolve: (packet) => {
            cleanup();
            resolve(packet);
          },
          reject: (error) => {
            cleanup();
            reject(error);
          },
        };
        const pending = this.#pending.get(id) ?? [];
        pending.push(waiter);
        this.#pending.set(id, pending);
        waiters.push({ id, waiter });
      }
    });
  }

  #queuePacket(packet: RconPacket): void {
    const packets = this.#received.get(packet.id) ?? [];
    packets.push(packet);
    this.#received.set(packet.id, packets);
  }

  #resolvePacket(packet: RconPacket): void {
    const waiter = this.#pending.get(packet.id)?.[0];

    if (waiter === undefined) {
      this.#queuePacket(packet);
      return;
    }

    waiter.resolve(packet);
  }

  #read(chunk: Buffer): void {
    this.#buffer = Buffer.concat([this.#buffer, chunk]);

    while (this.#buffer.length >= 4) {
      const size = this.#buffer.readInt32LE(0);
      const totalSize = size + 4;

      if (this.#buffer.length < totalSize) {
        return;
      }

      const packetBuffer = this.#buffer.subarray(0, totalSize);
      this.#buffer = this.#buffer.subarray(totalSize);
      this.#handlePacket(decodePacket(packetBuffer));
    }
  }

  #handlePacket(packet: RconPacket): void {
    this.#debug(
      `recv id=${packet.id} type=${packetTypeName(packet.type)} bodyBytes=${Buffer.byteLength(packet.body, "utf8")}`,
    );

    if (packet.id === -1) {
      this.#failPending(new Error("Authentication failed."));
      return;
    }

    this.#resolvePacket(packet);
  }

  #failPending(error: Error): void {
    for (const waiters of this.#pending.values()) {
      for (const pending of waiters) {
        pending.reject(error);
      }
    }

    this.#pending.clear();
    this.#received.clear();
  }

  #createResponseTimeout(
    timeoutMessage: string | undefined,
    cleanup: () => void,
    reject: (error: Error) => void,
  ): NodeJS.Timeout | undefined {
    if (timeoutMessage === undefined) {
      return undefined;
    }

    return setTimeout(() => {
      const error = new Error(timeoutMessage);
      this.#debug(error.message);
      cleanup();
      reject(error);
    }, this.#responseTimeoutMs);
  }

  #debug(message: string): void {
    if (this.#verbose) {
      this.#log(`[rcon] ${message}`);
    }
  }
}

function encodePacket(id: number, type: number, body: string): Buffer {
  const bodyBuffer = Buffer.from(body, "utf8");
  const size = 4 + 4 + bodyBuffer.length + TERMINATOR_SIZE;
  const buffer = Buffer.alloc(4 + size);

  buffer.writeInt32LE(size, 0);
  buffer.writeInt32LE(id, 4);
  buffer.writeInt32LE(type, 8);
  bodyBuffer.copy(buffer, 12);
  buffer.writeInt16LE(0, 12 + bodyBuffer.length);

  return buffer;
}

function decodePacket(buffer: Buffer): RconPacket {
  const size = buffer.readInt32LE(0);
  const bodyStart = 12;
  const bodyEnd = 4 + size - TERMINATOR_SIZE;

  return {
    id: buffer.readInt32LE(4),
    type: buffer.readInt32LE(8),
    body: buffer.toString("utf8", bodyStart, bodyEnd),
  };
}

function packetTypeName(type: number): string {
  switch (type) {
    case SERVERDATA_RESPONSE_VALUE:
      return "SERVERDATA_RESPONSE_VALUE";
    case SERVERDATA_EXECCOMMAND:
      return "SERVERDATA_EXECCOMMAND/AUTH_RESPONSE";
    case SERVERDATA_AUTH:
      return "SERVERDATA_AUTH";
    default:
      return `UNKNOWN(${type})`;
  }
}
