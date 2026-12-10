/**
 * A `package-lock.json` that CONTRADICTS `package.json` must not steer resolution.
 *
 * 🔴 WHY THIS FILE EXISTS.
 *
 * Locked versions are applied as hard pins at the ROOT placement, while every transitive edge is
 * still resolved live against the registry. That is safe only while the lock and the manifest agree.
 * Once they disagree, the lock is applied PARTIALLY: the package whose range the manifest has moved
 * past escapes to a newer version, and drags in a subtree whose dependencies all conflict with the
 * older roots the lock is still holding down. Every conflict nests a private copy, and that copy's
 * own dependencies conflict with the same old roots — so the duplication cascades down the subtree
 * rather than stopping at one package.
 *
 * MEASURED 2026-08-14 on the shipped AppTemplate pin, whose `package.json` requires `@babylonjs/*`
 * exactly `9.20.0` against a committed lock still pinning `9.16.0`: a flat 271-package tree (depth 1,
 * 3 nested) became 286 placements at depth 4 with 11 nested duplicates, the deepest being
 * `@fluentui/react-motion/node_modules/@fluentui/react-utilities/node_modules/
 * @fluentui/react-shared-contexts/node_modules/@fluentui/react-theme/node_modules/@fluentui/tokens`.
 * Every duplicate is separately downloaded, extracted and transformed, so the install reads as a hang
 * on an endless wall of `Fetching …/node_modules/…` lines.
 *
 * Nothing failed, and nothing could: `installer-lockfile.test.ts` only ever presents a lock that
 * agrees with its manifest, so the partially-applicable case did not exist anywhere in the suite.
 *
 * These tests assert the SHAPE OF THE TREE (is there a second copy of `shared`?) rather than whether
 * the lock was consulted, because "consulted" is exactly the wrong question — the bug was that it was
 * consulted for some packages and not others.
 */
import { describe, expect, it, vi } from "vitest";
import { MemoryVolume } from "../memory-volume";

vi.mock("../packages/archive-extractor", () => ({
  downloadAndExtract: async (
    _url: string,
    volume: MemoryVolume,
    targetDir: string,
  ) => {
    volume.writeFileSync(
      `${targetDir}/package.json`,
      JSON.stringify({ name: targetDir.split("/").pop(), version: "0.0.0" }),
    );
  },
}));

import { DependencyInstaller } from "../packages/installer";
import { RegistryClient } from "../packages/registry-client";

/**
 * `host@2.0.0` needs `shared@^1.1.0`; `host@1.0.0` needs `shared@^1.0.0`.
 * So pinning `shared` at 1.0.0 while `host` resolves to 2.0.0 forces a nested copy.
 */
function stubRegistry(): void {
  const versions: Record<string, Record<string, unknown>> = {
    host: {
      "1.0.0": { dependencies: { shared: "^1.0.0" } },
      "2.0.0": { dependencies: { shared: "^1.1.0" } },
    },
    shared: { "1.0.0": {}, "1.1.0": {} },
  };

  vi.spyOn(RegistryClient.prototype, "fetchManifest").mockImplementation(
    async (name: string) => {
      const all = versions[name];
      if (!all) throw new Error(`unexpected package ${name}`);

      const latest = Object.keys(all).slice(-1)[0];
      return {
        name,
        "dist-tags": { latest },
        versions: Object.fromEntries(
          Object.entries(all).map(([version, extra]) => [
            version,
            {
              name,
              version,
              dist: { tarball: `https://example.invalid/${name}-${version}.tgz` },
              ...(extra as Record<string, unknown>),
            },
          ]),
        ),
      } as any;
    },
  );
}

function lockFor(hostVersion: string): string {
  return JSON.stringify({
    name: "app",
    lockfileVersion: 3,
    packages: {
      "": { name: "app" },
      "node_modules/host": { version: hostVersion },
      "node_modules/shared": { version: "1.0.0" },
    },
  });
}

function volumeWith(lock: string, hostRange: string): MemoryVolume {
  const vol = new MemoryVolume();
  vol.writeFileSync(
    "/package.json",
    JSON.stringify({
      name: "app",
      dependencies: { host: hostRange, shared: "^1.0.0" },
    }),
  );
  vol.writeFileSync("/package-lock.json", lock);

  return vol;
}

const nestedPlacements = (tree: Map<string, unknown>): string[] =>
  [...tree.keys()].filter((key) => key.includes("/node_modules/"));

describe("a lockfile that disagrees with package.json", () => {
  it("does not pin roots, so no duplicate subtree is nested", async () => {
    stubRegistry();

    // The manifest has moved to host@2.0.0; the lock still describes host@1.0.0.
    const installer = new DependencyInstaller(volumeWith(lockFor("1.0.0"), "2.0.0"));
    const outcome = await installer.installFromManifest();

    expect(outcome.resolved.get("host")?.version).toBe("2.0.0");
    // The whole point: `shared` is upgraded at the root instead of being held at
    // 1.0.0 with a second copy nested under `host`.
    expect(outcome.resolved.get("shared")?.version).toBe("1.1.0");
    expect(nestedPlacements(outcome.resolved)).toEqual([]);
  });

  /*
   * THE CONTROL, and the one that matters most here.
   *
   * Deleting the agreement check fixes the cascade above by disabling lockfile support outright —
   * which is the regression this whole feature was built to prevent, and it would leave the test
   * above green. This fails unless a lock that AGREES with the manifest still pins.
   */
  it("still pins locked versions when the lock and manifest agree", async () => {
    stubRegistry();

    const installer = new DependencyInstaller(volumeWith(lockFor("1.0.0"), "^1.0.0"));
    const outcome = await installer.installFromManifest();

    expect(outcome.resolved.get("host")?.version).toBe("1.0.0");
    expect(outcome.resolved.get("shared")?.version).toBe("1.0.0");
  });
});
