/**
 * A dev server restart: close the HTTP server and its web sockets, then listen again on the same port.
 *
 * Vite restarts itself this way when `.env` or its config changes. It waits for its web socket server to close,
 * which waits for every client's `close` event. Vite bundles the npm `ws` package, so the socket `dispatchUpgrade`
 * hands over must carry real stream state: `ws` reads `_readableState.length` when the connection ends.
 */
import { describe, it, expect } from "vitest";
import { createServer, type Server } from "../polyfills/http";
import type { TcpSocket } from "../polyfills/net";
import { Writable } from "../polyfills/stream";

/** How long a close may take before the test calls it stuck, in milliseconds. */
const CLOSE_DEADLINE_MS = 1000;

function listen(server: Server, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
}

function close(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

/** Fails instead of hanging when a promise never settles. */
function withinDeadline<T>(promise: Promise<T>, label: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} never finished`)), CLOSE_DEADLINE_MS);
    promise.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

async function textFrom(server: Server): Promise<string> {
  const answer = await server.dispatchRequest("GET", "/", {});
  return String(answer.body);
}

/** Opens a web socket connection on the server and returns the server's side of it. */
function openSocket(server: Server): Promise<TcpSocket> {
  return new Promise((resolve) => {
    server.once("upgrade", (_request: unknown, socket: TcpSocket) => resolve(socket));
    server.dispatchUpgrade("/", { "sec-websocket-protocol": "vite-hmr" });
  });
}

/**
 * Resolves when a connection has ended, the way the npm `ws` package (8.x) does in `socketOnClose`: unread input goes
 * to the receiver first, and the connection counts as closed when the receiver has finished.
 */
function connectionClosed(socket: TcpSocket): Promise<void> {
  const receiver = new Writable({
    write(chunk: Uint8Array, _encoding: string, done: () => void) {
      if (chunk.length >= 0) done();
    },
  });

  return new Promise((resolve, reject) => {
    socket.on("close", () => {
      try {
        const state = (socket as any)._readableState;
        if (!state.endEmitted && state.length !== 0) receiver.write(socket.read(state.length));
        receiver.on("finish", () => resolve());
        receiver.end();
      } catch (error) {
        reject(error);
      }
    });
  });
}

describe("dev server restart", () => {
  it("a server that closes and listens again on its port serves again", async () => {
    const first = createServer((_request, response) => {
      response.end("first");
    });
    const second = createServer((_request, response) => {
      response.end("second");
    });

    await listen(first, 18771);
    expect(await textFrom(first)).toBe("first");

    await close(first);
    await listen(second, 18771);
    expect(await textFrom(second)).toBe("second");

    await close(second);
  });

  it("the part that did not return now returns: an open web socket reports its close", async () => {
    const server = createServer();
    await listen(server, 18772);

    const socket = await openSocket(server);
    const closed = connectionClosed(socket);
    socket.destroy();

    await expect(withinDeadline(closed, "the web socket close")).resolves.toBeUndefined();
    await close(server);
  });

  it("hands unread input to the web socket before it reports the close", async () => {
    const server = createServer();
    await listen(server, 18773);

    const socket = await openSocket(server);
    socket._feedData("last message");

    expect((socket as any)._readableState.length).toBe("last message".length);
    expect((socket as any)._writableState.length).toBe(0);
    await close(server);
  });

  it("closing a server twice calls both callbacks", async () => {
    const server = createServer();
    await listen(server, 18774);

    await withinDeadline(Promise.all([close(server), close(server)]), "closing twice");
  });
});
