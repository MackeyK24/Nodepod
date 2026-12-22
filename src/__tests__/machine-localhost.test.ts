/**
 * A pod process's request to a localhost port the pod does not own goes to the user's computer.
 *
 * MEASURED 2026-12-22: a game whose Vite `server.proxy` targets the Unity exporter on
 * `http://localhost:7665` got 503 "No server on port 7665" for every scene file, while the page itself
 * could fetch the same address.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProcessManager } from "../threading/process-manager";
import { fetchFromMachineLocalhost } from "../threading/machine-localhost";
import { MemoryVolume } from "../memory-volume";

const PORT = 7665;

interface ClientResponse {
  type: string;
  requestId: number;
  statusCode: number;
  headers: Record<string, string>;
  body: string | ArrayBuffer;
}

/** Sends one request the way a pod process does and resolves with what is posted back to it. */
function requestFromPod(manager: ProcessManager, overrides: Record<string, unknown> = {}): Promise<ClientResponse> {
  return new Promise((resolve) => {
    (manager as any)._handleWorkerHttpClientRequest(
      { postMessage: resolve },
      { type: "http-client-request", requestId: 1, port: PORT, method: "GET", path: "/scenes/level1.gltf", headers: {}, body: null, ...overrides },
    );
  });
}

describe("localhost requests from a pod process", () => {
  let manager: ProcessManager;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    manager = new ProcessManager(new MemoryVolume());
    fetchMock = vi.fn(async () => new Response("scene", { status: 200, headers: { "content-type": "model/gltf+json" } }));
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("window", {});
    vi.stubGlobal("document", {});
  });
  afterEach(() => {
    manager.teardown();
    vi.unstubAllGlobals();
  });

  it("reaches the user's computer when no pod server owns the port", async () => {
    const response = await requestFromPod(manager);
    expect(fetchMock.mock.calls[0][0]).toBe("http://localhost:7665/scenes/level1.gltf");
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toBe("model/gltf+json");
    expect(new TextDecoder().decode(response.body as ArrayBuffer)).toBe("scene");
  });

  it("uses https when the process did", async () => {
    await requestFromPod(manager, { port: 4444, secure: true });
    expect(fetchMock.mock.calls[0][0]).toBe("https://localhost:4444/scenes/level1.gltf");
  });

  it("keeps a port the pod owns inside the pod", async () => {
    const dispatch = vi.spyOn(manager, "dispatchHttpRequest").mockResolvedValue({ statusCode: 204, statusMessage: "", headers: {}, body: "" });
    manager.registerServerPort(PORT, 100);
    expect((await requestFromPod(manager)).statusCode).toBe(204);
    expect(dispatch).toHaveBeenCalledOnce();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("answers 503 as before when nothing on the computer answers", async () => {
    fetchMock.mockRejectedValue(new TypeError("Failed to fetch"));
    const response = await requestFromPod(manager);
    expect(response.statusCode).toBe(503);
    expect(response.body).toBe("No server on port 7665");
  });

  it("never leaves the pod when the host is not a browser", async () => {
    vi.stubGlobal("window", undefined);
    expect((await requestFromPod(manager)).statusCode).toBe(503);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("fetchFromMachineLocalhost", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("drops hop, browser and cookie headers, and headers that describe the encoded body", async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response("x", { headers: { "content-encoding": "gzip", "content-length": "9", etag: "a" } }));
    vi.stubGlobal("fetch", fetchMock);
    const response = await fetchFromMachineLocalhost(
      { port: PORT, method: "GET", path: "/a", headers: { Host: "localhost:7665", Cookie: "session=1", "Sec-Fetch-Mode": "cors", "x-forwarded-for": "::1", Accept: "*/*", Range: "bytes=0-9" } },
      1000,
    );
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ headers: { accept: "*/*", range: "bytes=0-9" }, credentials: "omit" });
    expect(response?.headers).toMatchObject({ etag: "a" });
    expect(response?.headers).not.toHaveProperty("content-encoding");
    expect(response?.headers).not.toHaveProperty("content-length");
  });

  it("gives up after the timeout", async () => {
    vi.stubGlobal("fetch", (_url: string, init: RequestInit) => new Promise((_resolve, reject) => init.signal!.addEventListener("abort", () => reject(new Error("aborted")))));
    expect(await fetchFromMachineLocalhost({ port: PORT, method: "GET", path: "/", headers: {} }, 5)).toBeUndefined();
  });
});
