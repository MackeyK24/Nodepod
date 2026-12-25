import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

/**
 * Service-worker rule 1c: a game in a preview shares the host's origin, so its
 * calls to the host's own player services (sign-in, session, leaderboards)
 * looked like calls to its own dev server and came back 404. Those exact paths
 * go to the host; every other path of the game stays the pod's.
 */
describe("service worker host player services", () => {
  const source = readFileSync(new URL("../../static/__sw__.js", import.meta.url), "utf8");
  const ORIGIN = "http://localhost:7773";

  /** Runs the worker, lets one preview document commit as `game`, and asks who answers a request it makes. */
  function answeredBy(path: string, init: { clientId?: string; mode?: string } = {}): "pod" | "network" {
    const listeners = new Map<string, (event: unknown) => void>();
    const self = {
      location: new URL(`${ORIGIN}/__sw__.js`),
      addEventListener: (type: string, listener: (event: unknown) => void) => listeners.set(type, listener),
      clients: { get: async () => null, matchAll: async () => [], claim: async () => undefined },
      skipWaiting: async () => undefined,
      registration: { scope: `${ORIGIN}/` },
    };
    new Function("self", "clients", source)(self, self.clients);

    const ask = (address: string, clientId: string, resultingClientId: string, mode: string) => {
      let owner: "pod" | "network" = "network";
      listeners.get("fetch")?.({
        request: { url: new URL(address, ORIGIN).href, method: "GET", mode, destination: "", referrer: "", headers: new Headers() },
        clientId,
        resultingClientId,
        respondWith: (response: Promise<unknown>) => {
          owner = "pod";
          Promise.resolve(response).catch(() => undefined);
        },
        waitUntil: () => undefined,
      });
      return owner;
    };

    expect(ask("/__virtual__/pod1/5173/", "", "game", "navigate")).toBe("pod");
    return ask(path, init.clientId ?? "game", "", init.mode ?? "cors");
  }

  it("sends the player services of the host to the host", () => {
    for (const path of ["/api/players/services", "/api/players/session", "/api/players/leaderboards"]) {
      expect(answeredBy(path), path).toBe("network");
    }
    for (const path of ["/players/sign-in?game=a", "/players/sign-in/callback", "/players/sign-in/question", "/players/sign-in/preview?game=a"]) {
      expect(answeredBy(path, { mode: "navigate" }), path).toBe("network");
    }
  });

  it("keeps every other path of the game in the pod", () => {
    for (const path of ["/", "/src/main.tsx", "/api/scores", "/api/players", "/api/players/list", "/players", "/players/sign-in/other"]) {
      expect(answeredBy(path), path).toBe("pod");
    }
  });

  it("an explicit preview address still names the pod", () => {
    expect(answeredBy("/__virtual__/pod1/5173/api/players/services")).toBe("pod");
  });
});
