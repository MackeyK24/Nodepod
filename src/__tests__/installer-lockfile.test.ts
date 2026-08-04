/**
 * `npm install` (no arguments) must honour `package-lock.json`.
 *
 * 🔴 WHY THIS FILE EXISTS, AND WHY THE EXISTING TESTS DID NOT CATCH IT.
 *
 * The lockfile support shipped in three pieces, each covered by its own test: the resolver honours a
 * `lockedVersions` map (`version-resolver.test.ts`), the lock writer merges rather than replaces
 * (`pm-cli.test.ts`), and the lockfile takes part in the snapshot cache key
 * (`binary-snapshot.test.ts`). Every one of those passed — and `npm install` still ignored the lock
 * completely, because `installFromManifest` built its `ResolutionConfig` **without**
 * `lockedVersions`. It read the lock, computed a fingerprint from it, and spent that fingerprint on
 * cache keys alone; the resolver was never told.
 *
 * Nothing failed. A cache MISS simply re-resolved every range to whatever was newest that day, which
 * is exactly the behaviour the whole feature exists to prevent — and it was found by cloning a real
 * repository and reading `node_modules` off the disk, not by the suite.
 *
 * So this test drives the real `installFromManifest` and asserts the VERSION THAT COMES OUT. A test
 * that asserts "the option was passed" would re-encode the wiring it is meant to police; a test that
 * asserts the resolved version cannot pass unless the lock reaches the resolver, whatever the shape
 * of the code in between.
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

/** A registry offering one package at two versions, both satisfying `^1.0.0`. */
function stubRegistry(): void {
  vi.spyOn(RegistryClient.prototype, "fetchManifest").mockImplementation(
    async (name: string) =>
      ({
        name,
        "dist-tags": { latest: "1.5.0" },
        versions: {
          "1.0.0": {
            name,
            version: "1.0.0",
            dist: { tarball: `https://example.invalid/${name}-1.0.0.tgz` },
          },
          "1.5.0": {
            name,
            version: "1.5.0",
            dist: { tarball: `https://example.invalid/${name}-1.5.0.tgz` },
          },
        },
      }) as any,
  );
}

function volumeWith(lock: string | null): MemoryVolume {
  const vol = new MemoryVolume();
  vol.writeFileSync(
    "/package.json",
    JSON.stringify({ name: "app", dependencies: { demo: "^1.0.0" } }),
  );

  if (lock) {
    vol.writeFileSync("/package-lock.json", lock);
  }

  return vol;
}

const LOCK_AT_1_0_0 = JSON.stringify({
  name: "app",
  lockfileVersion: 3,
  packages: {
    "": { name: "app", dependencies: { demo: "^1.0.0" } },
    "node_modules/demo": {
      version: "1.0.0",
      resolved: "https://example.invalid/demo-1.0.0.tgz",
    },
  },
});

describe("npm install honours package-lock.json", () => {
  it("installs the locked version rather than the newest in range", async () => {
    stubRegistry();

    const installer = new DependencyInstaller(volumeWith(LOCK_AT_1_0_0));
    const outcome = await installer.installFromManifest();

    expect(outcome.resolved.get("demo")?.version).toBe("1.0.0");
  });

  /*
   * The control. Without it the assertion above passes for the wrong reason the moment anything —
   * a changed dist-tag, a resolver that simply prefers the lowest match — makes 1.0.0 the default
   * answer, and the test would then report the lockfile working while it is being ignored.
   */
  it("resolves to the newest in range when there is no lockfile", async () => {
    stubRegistry();

    const installer = new DependencyInstaller(volumeWith(null));
    const outcome = await installer.installFromManifest();

    expect(outcome.resolved.get("demo")?.version).toBe("1.5.0");
  });

  /*
   * A lock is advisory, not binding: it may not pin a project to a version its own manifest has
   * moved past. Without this, upgrading a dependency in `package.json` would be silently undone by
   * the stale lock sitting next to it — a fix that is worse than the bug.
   */
  it("ignores a locked version that no longer satisfies the manifest range", async () => {
    stubRegistry();

    const vol = new MemoryVolume();
    vol.writeFileSync(
      "/package.json",
      JSON.stringify({ name: "app", dependencies: { demo: "^1.5.0" } }),
    );
    vol.writeFileSync("/package-lock.json", LOCK_AT_1_0_0);

    const installer = new DependencyInstaller(vol);
    const outcome = await installer.installFromManifest();

    expect(outcome.resolved.get("demo")?.version).toBe("1.5.0");
  });
});
