import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

/**
 * Service-worker rule 2: a localhost-alias URL belongs to the pod only on the
 * app's own port or a port a live virtual server registered. Any other local
 * port (e.g. a Unity exporter dev server on :8888) is ANOTHER local server and
 * must reach the real network instead of being swallowed by the pod. When the
 * registry is empty (the worker restarted and has not been re-told), the old
 * forward-everything behaviour is kept so previews never break.
 */
describe("service worker localhost port routing", () => {
  const source = readFileSync(new URL("../../static/__sw__.js", import.meta.url), "utf8");

  it("CONTROL — the file was read", () => {
    expect(source).toContain("function resolvePodFromLiveInstances");
  });

  it("defines isPodOrSelfPort", () => {
    expect(source).toContain("function isPodOrSelfPort(url)");
  });

  it("rule 2 returns for an unserved localhost port", () => {
    expect(source).toContain("if (localAlias && !isPodOrSelfPort(url)) return;");
  });

  it("empty registry keeps forwarding", () => {
    expect(source).toContain("if (instanceServers.size === 0) return true;");
  });

  it("version bumped", () => {
    expect(source).toContain("SW_VERSION = 15");
  });

  describe("behavioural", () => {
    const match = source.match(/function isPodOrSelfPort\(url\) \{[\s\S]*?\n\}/);
    const fnText = match?.[0] ?? "";

    const build = (servers: Map<string, Set<number>>) =>
      new Function("instanceServers", "self", "return " + fnText)(servers, {
        location: new URL("http://localhost:5173/"),
      }) as (url: URL) => boolean;

    it("extracted the helper", () => {
      expect(fnText).toContain("function isPodOrSelfPort(url)");
    });

    const live = () => new Map([["i1", new Set([5174])]]);

    it("an unserved localhost port reaches the network", () => {
      expect(build(live())(new URL("http://localhost:8888/x"))).toBe(false);
    });

    it("a port a live virtual server registered belongs to the pod", () => {
      expect(build(live())(new URL("http://localhost:5174/x"))).toBe(true);
    });

    it("the app's own port belongs to the pod", () => {
      expect(build(live())(new URL("http://localhost:5173/x"))).toBe(true);
    });

    it("an empty registry keeps the old forwarding", () => {
      expect(build(new Map())(new URL("http://localhost:8888/x"))).toBe(true);
    });
  });
});
