import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { RequestProxy } from "../request-proxy";

/**
 * A response body travels from the page to the service worker as bytes. Either
 * side may be one release behind the other, so both also speak base64.
 */
const EVERY_BYTE = Uint8Array.from({ length: 256 }, (_, value) => value);
const EVERY_BYTE_BASE64 = Buffer.from(EVERY_BYTE).toString("base64");

describe("response body from the page", () => {
  type Answer = { data: { body?: ArrayBuffer; bodyBase64?: string } };

  /** What the page posts for a request the pod answered with every byte value. */
  async function answerTo(request: Record<string, unknown>) {
    const podBody = Buffer.from(EVERY_BYTE);
    const posted: Array<{ message: Answer; transfer?: Transferable[] }> = [];
    const proxy = Object.create(RequestProxy.prototype);
    Object.assign(proxy, {
      channel: { port1: { postMessage: (message: Answer, transfer?: Transferable[]) => posted.push({ message, transfer }) } },
      handleRequest: async () => ({ statusCode: 200, statusMessage: "OK", headers: {}, body: podBody }),
      _normalizeSwUrl: () => null,
      _storeResponseCookies: () => undefined,
    });
    await proxy.onSWMessage({ data: { type: "request", id: 1, data: { port: 5173, method: "GET", url: "/", headers: {}, ...request } } });
    expect(posted).toHaveLength(1);
    expect(new Uint8Array(podBody)).toEqual(EVERY_BYTE);
    return posted[0]!;
  }

  it("is moved as bytes to a worker that asks for them", async () => {
    const { message, transfer } = await answerTo({ acceptsBinaryBody: true });
    expect(new Uint8Array(message.data.body!)).toEqual(EVERY_BYTE);
    expect(message.data.bodyBase64).toBeUndefined();
    expect(transfer).toEqual([message.data.body]);
  });

  it("is base64 for an older worker", async () => {
    const { message } = await answerTo({});
    expect(message.data.bodyBase64).toBe(EVERY_BYTE_BASE64);
    expect(message.data.body).toBeUndefined();
  });

  it("is empty for HEAD", async () => {
    const { message } = await answerTo({ acceptsBinaryBody: true, method: "HEAD" });
    expect(message.data.body!.byteLength).toBe(0);
  });
});

describe("response body in the service worker", () => {
  const source = readFileSync(new URL("../../static/__sw__.js", import.meta.url), "utf8");

  /** Runs the worker against a page that answers each request with `answer`. */
  async function bodyFor(answer: Record<string, unknown>): Promise<Uint8Array> {
    const origin = "http://localhost:7773";
    const listeners = new Map<string, (event: unknown) => void>();
    const self = {
      location: new URL(`${origin}/__sw__.js`),
      addEventListener: (type: string, listener: (event: unknown) => void) => listeners.set(type, listener),
      clients: { get: async () => null, matchAll: async () => [], claim: async () => undefined },
      skipWaiting: async () => undefined,
      registration: { scope: `${origin}/` },
    };
    new Function("self", "clients", source)(self, self.clients);

    const page = {
      onmessage: null as ((event: unknown) => void) | null,
      start: () => undefined,
      postMessage(message: { type: string; id: number; data: { acceptsBinaryBody?: boolean } }) {
        if (message.type !== "request") return;
        expect(message.data.acceptsBinaryBody).toBe(true);
        this.onmessage?.({ data: { type: "response", id: message.id, data: { statusCode: 200, headers: {}, ...answer } } });
      },
    };
    listeners.get("message")!({ data: { type: "init", port: page }, source: null, waitUntil: () => undefined });
    page.onmessage!({ data: { type: "claim-instance", data: { instanceId: "pod1" } } });

    const response = await new Promise<Response>((resolve) => {
      listeners.get("fetch")!({
        request: new Request(`${origin}/__virtual__/pod1/5173/scene.glb`),
        clientId: "",
        resultingClientId: "",
        respondWith: resolve,
        waitUntil: () => undefined,
      });
    });
    expect(response.status).toBe(200);
    return new Uint8Array(await response.arrayBuffer());
  }

  it("accepts bytes, base64 from an older page, and nothing at all", async () => {
    expect(await bodyFor({ body: EVERY_BYTE.slice().buffer })).toEqual(EVERY_BYTE);
    expect(await bodyFor({ bodyBase64: EVERY_BYTE_BASE64 })).toEqual(EVERY_BYTE);
    expect((await bodyFor({ body: new ArrayBuffer(0) })).byteLength).toBe(0);
  });
});
