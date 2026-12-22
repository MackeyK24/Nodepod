import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

/**
 * A preview page cannot own a service worker. Its script fetch never passes
 * through this service worker, so it goes to the HOST server, and a successful
 * registration would take over the scope and cut every preview off from its
 * pod. The injected page script refuses register() locally instead.
 */
describe("service worker registration inside a preview", () => {
  const source = readFileSync(new URL("../../static/__sw__.js", import.meta.url), "utf8");
  const patchText =
    source.match(/try \{\n    var container = navigator\.serviceWorker;[\s\S]*?\} catch \(e\) \{\}/)?.[0] ?? "";

  /** Runs the injected patch against a fake `navigator`. */
  const applyPatch = (fakeNavigator: unknown): void => {
    new Function("navigator", patchText)(fakeNavigator);
  };

  it("CONTROL — the patch was extracted", () => {
    expect(patchText).toContain("container.register = function(scriptUrl)");
  });

  it("register() rejects with a SecurityError and never reaches the browser", async () => {
    let browserCalls = 0;
    const serviceWorker = {
      register: async (_scriptUrl: string): Promise<void> => {
        browserCalls += 1;
      },
    };
    applyPatch({ serviceWorker });

    await expect(serviceWorker.register("./sw.js")).rejects.toMatchObject({
      name: "SecurityError",
      message: expect.stringContaining("./sw.js"),
    });
    expect(browserCalls).toBe(0);
  });

  it("a page without service workers is left alone", () => {
    expect(() => applyPatch({})).not.toThrow();
  });
});
