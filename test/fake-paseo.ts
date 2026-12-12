// A minimal WebSocket server that plays the Paseo daemon in tests.
// Node has a WebSocket client but no server, so this file implements the RFC 6455 handshake
// and unfragmented text, close, and ping frames: enough for the adapter's JSON messages.
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import type { TestContext } from "node:test";

export type FakeConnection = Readonly<{
  send: (message: unknown) => void;
  sendText: (text: string) => void;
  close: () => void;
}>;
export type Received = Readonly<{ connection: number; message: Record<string, unknown> }>;
type Handler = (message: Record<string, unknown>, connection: FakeConnection) => void;

export function serverInfo(features: Record<string, unknown> = { creationLifecycle: true }, serverId = "srv_fake") {
  return { type: "session", message: { type: "status", payload: { status: "server_info", serverId, version: "0.9.2", features } } };
}

// Wraps a session message the way the daemon sends it.
export function session(message: unknown) {
  return { type: "session", message };
}

// Replies to hello with server_info, then gives every other message to handle.
export async function fakePaseo(t: TestContext, handle: Handler = () => {}, hello: Handler = (_, c) => c.send(serverInfo())) {
  const received: Received[] = [];
  const sockets = new Set<Socket>();
  let connections = 0;
  const server = createServer((_, reply) => reply.writeHead(426).end());
  server.on("upgrade", (request, socket: Socket) => {
    sockets.add(socket);
    const id = ++connections;
    const accept = createHash("sha1").update(`${request.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const connection: FakeConnection = {
      send: (message) => connection.sendText(JSON.stringify(message)),
      sendText: (text) => { if (!socket.destroyed) socket.write(frame(0x1, Buffer.from(text))); },
      close: () => { if (!socket.destroyed) socket.end(frame(0x8, Buffer.from([0x03, 0xe8]))); },
    };
    let buffered = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buffered = Buffer.concat([buffered, chunk]);
      for (let parsed = parse(buffered); parsed; parsed = parse(buffered)) {
        buffered = buffered.subarray(parsed.length);
        if (parsed.opcode === 0x8) { connection.close(); return; }
        if (parsed.opcode === 0x9) { socket.write(frame(0xa, parsed.payload)); continue; }
        if (parsed.opcode !== 0x1) continue;
        const message = JSON.parse(parsed.payload.toString("utf8"));
        received.push({ connection: id, message });
        if (message.type === "hello") hello(message, connection);
        else handle(message, connection);
      }
    });
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((listening) => server.listen(0, "127.0.0.1", listening));
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  return {
    url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws`,
    received,
    connections: () => connections,
  };
}

function frame(opcode: number, payload: Buffer): Buffer {
  const length = payload.length;
  const header = length < 126 ? Buffer.from([0x80 | opcode, length])
    : length < 65536 ? Buffer.from([0x80 | opcode, 126, length >> 8, length & 0xff])
    : Buffer.concat([Buffer.from([0x80 | opcode, 127]), bigEndian64(length)]);
  return Buffer.concat([header, payload]);
}

function bigEndian64(value: number): Buffer {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64BE(BigInt(value));
  return bytes;
}

// Client frames are always masked. Returns null until the whole frame has arrived.
function parse(data: Buffer): { opcode: number; payload: Buffer; length: number } | null {
  if (data.length < 2) return null;
  let length = data[1] & 0x7f;
  let offset = 2;
  if (length === 126) {
    if (data.length < 4) return null;
    length = data.readUInt16BE(2);
    offset = 4;
  } else if (length === 127) {
    if (data.length < 10) return null;
    length = Number(data.readBigUInt64BE(2));
    offset = 10;
  }
  if (data.length < offset + 4 + length) return null;
  const mask = data.subarray(offset, offset + 4);
  const payload = Buffer.from(data.subarray(offset + 4, offset + 4 + length));
  for (let index = 0; index < payload.length; index++) payload[index] ^= mask[index % 4];
  return { opcode: data[0] & 0x0f, payload, length: offset + 4 + length };
}
