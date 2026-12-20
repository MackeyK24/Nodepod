import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

/**
 * A worker a preview document starts is a client of its own, and a blob: worker
 * sends no referrer, so nothing in its requests names the pod. Babylon's KTX2
 * and Draco decoders run in blob: workers and importScripts their decoder by
 * URL; without a claim those requests fell through to the host, which answered
 * "No route matches URL /scripts/babylon.ktx2decoder.js" and the worker died with
 * "Failed to execute 'importScripts'". The injected page script now claims each
 * worker URL before the worker starts, and rule 5 routes a worker client whose
 * URL was claimed to that pod.
 */
describe("service worker worker claims", () => {
  const source = readFileSync(new URL("../../static/__sw__.js", import.meta.url), "utf8");

  it("CONTROL — the file was read", () => {
    expect(source).toContain("function claimWorkerUrl(workerUrl, pod)");
  });

  it("the injected page script wraps Worker and SharedWorker", () => {
    expect(source).toContain("wrapWorkerConstructor('Worker');");
    expect(source).toContain("wrapWorkerConstructor('SharedWorker');");
    expect(source).toContain("type: 'nodepod-worker-claim', pod: POD, url: absoluteUrl");
  });

  it("the claim is posted before the worker is constructed", () => {
    const wrapper = source.match(/var Wrapped = function\(scriptUrl, options\) \{[\s\S]*?\};/)?.[0] ?? "";
    expect(wrapper.indexOf("claimWorker(scriptUrl)")).toBeGreaterThan(-1);
    expect(wrapper.indexOf("claimWorker(scriptUrl)")).toBeLessThan(wrapper.indexOf("new Original("));
  });

  it("a host client cannot claim a worker", () => {
    const handler = source.match(/data\.type === "nodepod-worker-claim"[\s\S]*?return;\n  \}/)?.[0] ?? "";
    expect(handler).toContain("if (clientId && hostClients.has(clientId)) return;");
  });

  it("rule 5 consults worker claims by EXACT client URL, never the path walk", () => {
    expect(source).toContain("workerClaims.has(client.url)");
    expect(source).toContain("((!refUrl && pathClaims.size > 0) || workerClaims.size > 0)");
    // the pathClaims walk keeps its original no-referrer guard
    expect(source).toContain("if (!pod && !refUrl && client && client.url) {");
  });

  it("version bumped so browsers install the new worker", () => {
    expect(source).toContain("SW_VERSION = 16");
  });

  describe("behavioural — claimWorkerUrl", () => {
    const fnText = source.match(/function claimWorkerUrl\(workerUrl, pod\) \{[\s\S]*?\n\}/)?.[0] ?? "";

    const build = (claims: Map<string, unknown>, max: number) =>
      new Function("workerClaims", "WORKER_CLAIMS_MAX", "return " + fnText)(claims, max) as (
        workerUrl: string,
        pod: unknown,
      ) => void;

    it("extracted the helper", () => {
      expect(fnText).toContain("workerClaims.set(workerUrl, pod)");
    });

    it("records a claim by URL", () => {
      const claims = new Map<string, unknown>();
      const pod = { instanceId: "pod1", serverPort: 5173 };
      build(claims, 4)("blob:http://localhost:5173/abc", pod);
      expect(claims.get("blob:http://localhost:5173/abc")).toBe(pod);
    });

    it("evicts the oldest claim when full", () => {
      const claims = new Map<string, unknown>();
      const claim = build(claims, 2);
      claim("blob:a", 1);
      claim("blob:b", 2);
      claim("blob:c", 3);
      expect([...claims.keys()]).toEqual(["blob:b", "blob:c"]);
    });

    it("re-claiming bumps recency instead of duplicating", () => {
      const claims = new Map<string, unknown>();
      const claim = build(claims, 2);
      claim("blob:a", 1);
      claim("blob:b", 2);
      claim("blob:a", 1);
      claim("blob:c", 3);
      expect([...claims.keys()]).toEqual(["blob:a", "blob:c"]);
    });
  });
});
