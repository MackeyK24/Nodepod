import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

/**
 * The service worker's host-passthrough fetches run inside respondWith(), so a
 * plain `return fetch(request)` turns every network failure into an
 * "Uncaught (in promise) TypeError: Failed to fetch" attributed to the worker.
 * The host app's own dev server restarting is enough to trigger it hundreds of
 * times (Vite's reconnect ping polls once per second). The passthrough must
 * degrade to Response.error() — the page sees the identical network failure,
 * the console does not fill with uncaught rejections, and no synthetic HTTP
 * response is invented (Vite treats ANY response as "server is back").
 */
describe("service worker host passthrough", () => {
  const source = readFileSync(new URL("../../static/__sw__.js", import.meta.url), "utf8");

  it("routes host fallbacks through the quiet passthrough helper", () => {
    expect(source).toContain("function hostPassthrough");
    expect(source).toContain("fetch(request).catch(() => Response.error())");
    expect(source.match(/hostPassthrough\(request\)/g)?.length).toBeGreaterThanOrEqual(2);
  });

  it("leaves no bare passthrough fetch inside the fetch handler", () => {
    // Any `return fetch(request)` outside the helper reintroduces the
    // unhandled-rejection spam under a different branch.
    const bare = source
      .split("\n")
      .filter((line) => /return fetch\(request\)/.test(line) && !/\.catch\(/.test(line));
    expect(bare).toEqual([]);
  });
});
