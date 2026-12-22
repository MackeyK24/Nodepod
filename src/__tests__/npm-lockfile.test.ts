/**
 * `package-lock.json` written by Nodepod must install with real npm on an ordinary machine.
 *
 * 🔴 npm TRUSTS every lock entry that exists. MEASURED 2026-12-11: a project whose lock Nodepod had
 * written with only `version` / `resolved` / `dependencies` per entry installed 332 of 414 packages
 * under npm 11 and created no `node_modules/.bin`, so `vite: command not found`. These tests pin the
 * fields npm reads from an entry, the root entry it compares with package.json, the dependency
 * flags, and the metadata-only entries for platform packages Nodepod never downloads.
 */
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { MemoryVolume } from "../memory-volume";

vi.mock("../packages/archive-extractor", () => ({
  downloadAndExtract: async (_url: string, volume: MemoryVolume, targetDir: string) => {
    volume.writeFileSync(
      `${targetDir}/package.json`,
      JSON.stringify({ name: targetDir.split("node_modules/").pop(), version: "0.0.0" }),
    );
  },
}));

import {
  applyDependencyFlags,
  collectLockMetadataEntries,
  findPlacement,
  writeNpmPackageLock,
  type LockMetadataSource,
  type LockTreeEntry,
} from "../packages/npm-lockfile";
import { DependencyInstaller } from "../packages/installer";
import { RegistryClient, type PackageMetadata, type VersionDetail } from "../packages/registry-client";
import { readManifestOverrides } from "../packages/version-resolver";

const APP = "/app";

function readLock(vol: MemoryVolume, cwd = APP): any {
  return JSON.parse(vol.readFileSync(`${cwd}/package-lock.json`, "utf8") as string);
}

function writeManifest(vol: MemoryVolume, manifest: object, cwd = APP): void {
  vol.writeFileSync(`${cwd}/package.json`, JSON.stringify(manifest));
}

function entry(version: string, extra: Partial<LockTreeEntry> = {}): LockTreeEntry {
  return { version, tarballUrl: `https://registry.example/${version}.tgz`, ...extra };
}

/** A fake registry: one version per package, described by `versions`. */
function fakeRegistry(versions: Record<string, Partial<VersionDetail> & { version: string }>): LockMetadataSource & { requested: string[] } {
  const requested: string[] = [];
  return {
    requested,
    async fetchManifest(name: string): Promise<PackageMetadata> {
      requested.push(name);
      const detail = versions[name];
      if (!detail) throw new Error(`Package "${name}" does not exist in the registry`);
      return {
        name,
        "dist-tags": { latest: detail.version },
        versions: {
          [detail.version]: {
            name,
            dist: {
              tarball: `https://registry.example/${name}-${detail.version}.tgz`,
              shasum: "0",
              integrity: `sha512-${name}`,
            },
            ...detail,
          } as VersionDetail,
        },
      };
    },
  };
}

describe("writeNpmPackageLock — entries npm can trust", () => {
  let vol: MemoryVolume;
  beforeEach(() => {
    vol = new MemoryVolume();
  });

  it("writes integrity, bin, optional dependencies, platform fields and install-script flag", () => {
    writeManifest(vol, { name: "demo", version: "1.0.0", dependencies: { tool: "^2.0.0" } });
    writeNpmPackageLock(
      vol,
      APP,
      new Map([
        [
          "tool",
          entry("2.1.0", {
            distIntegrity: "sha512-tool",
            bin: "./bin/tool.js",
            dependencies: {},
            optionalDependencies: { "tool-darwin-arm64": "2.1.0" },
            engines: { node: ">=18" },
            hasInstallScript: true,
          }),
        ],
        ["tool-darwin-arm64", entry("2.1.0", { distIntegrity: "sha512-native", os: ["darwin"], cpu: ["arm64"] })],
      ]),
    );
    const packages = readLock(vol).packages;

    expect(packages["node_modules/tool"]).toEqual({
      version: "2.1.0",
      resolved: "https://registry.example/2.1.0.tgz",
      integrity: "sha512-tool",
      hasInstallScript: true,
      optionalDependencies: { "tool-darwin-arm64": "2.1.0" },
      bin: { tool: "bin/tool.js" },
      engines: { node: ">=18" },
    });
    expect(packages["node_modules/tool-darwin-arm64"]).toMatchObject({
      integrity: "sha512-native",
      optional: true,
      os: ["darwin"],
      cpu: ["arm64"],
    });
  });

  it("names a scoped package's string bin after its unscoped name, and an alias by its registry name", () => {
    writeManifest(vol, { dependencies: { "@scope/cli": "1", alias: "npm:real@1" } });
    writeNpmPackageLock(
      vol,
      APP,
      new Map([
        ["@scope/cli", entry("1.0.0", { bin: "cli.js" })],
        ["alias", entry("1.0.0", { fetchName: "real" })],
      ]),
    );
    const packages = readLock(vol).packages;
    expect(packages["node_modules/@scope/cli"].bin).toEqual({ cli: "cli.js" });
    expect(packages["node_modules/alias"].name).toBe("real");
  });

  it("prefers the lock entry's integrity over the registry's", () => {
    writeManifest(vol, { dependencies: { tool: "1" } });
    writeNpmPackageLock(vol, APP, new Map([["tool", entry("1.0.0", { integrity: "sha512-lock", distIntegrity: "sha512-registry" })]]));
    expect(readLock(vol).packages["node_modules/tool"].integrity).toBe("sha512-lock");
  });

  it("keeps a same-version prior entry's fields and drops a different version's", () => {
    writeManifest(vol, { dependencies: { kept: "1", bumped: "2" } });
    vol.writeFileSync(
      `${APP}/package-lock.json`,
      JSON.stringify({
        lockfileVersion: 3,
        packages: {
          "node_modules/kept": { version: "1.0.0", integrity: "sha512-old-kept", license: "MIT", funding: "x" },
          "node_modules/bumped": { version: "1.0.0", integrity: "sha512-old-bumped", license: "ISC" },
        },
      }),
    );
    writeNpmPackageLock(vol, APP, new Map([["kept", entry("1.0.0")], ["bumped", entry("2.0.0")]]));
    const packages = readLock(vol).packages;

    expect(packages["node_modules/kept"]).toMatchObject({ integrity: "sha512-old-kept", license: "MIT", funding: "x" });
    expect(packages["node_modules/bumped"].integrity, "an integrity for 1.0.0 must not describe 2.0.0").toBeUndefined();
    expect(packages["node_modules/bumped"].license).toBeUndefined();
  });

  it("writes the root entry first, mirroring every package.json section as ranges, then sorted keys", () => {
    writeManifest(vol, {
      name: "game",
      version: "0.1.0",
      license: "MIT",
      dependencies: { zeta: "^1.0.0" },
      devDependencies: { alpha: "~2.0.0" },
      optionalDependencies: { mid: "*" },
    });
    writeNpmPackageLock(
      vol,
      APP,
      new Map([["zeta", entry("1.2.0")], ["alpha", entry("2.0.1")], ["mid", entry("3.0.0")]]),
    );
    const lock = readLock(vol);

    expect(Object.keys(lock.packages)).toEqual(["", "node_modules/alpha", "node_modules/mid", "node_modules/zeta"]);
    expect(lock.packages[""]).toEqual({
      name: "game",
      version: "0.1.0",
      license: "MIT",
      dependencies: { zeta: "^1.0.0" },
      devDependencies: { alpha: "~2.0.0" },
      optionalDependencies: { mid: "*" },
    });
    expect(lock).toMatchObject({ name: "game", version: "0.1.0", lockfileVersion: 3, requires: true });
  });

  it("lets a caller layer the manifest it is about to write over the one on disk", () => {
    writeManifest(vol, { name: "game", dependencies: {} });
    writeNpmPackageLock(vol, APP, new Map([["added", entry("1.0.0")]]), {
      name: "game",
      dependencies: { added: "^1.0.0" },
    });
    const packages = readLock(vol).packages;
    expect(packages[""].dependencies).toEqual({ added: "^1.0.0" });
    expect(packages["node_modules/added"].extraneous).toBeUndefined();
  });
});

describe("applyDependencyFlags — npm's dev / optional / devOptional / peer / extraneous", () => {
  it("derives every flag from the graph and clears stale ones", () => {
    const packages: Record<string, Record<string, unknown>> = {
      "": {
        dependencies: { app: "1" },
        devDependencies: { tester: "1", shared: "1" },
        optionalDependencies: { native: "1" },
      },
      "node_modules/app": { version: "1", dependencies: { lib: "1" }, peerDependencies: { host: "1" } },
      "node_modules/lib": { version: "1", dev: true, extraneous: true },
      "node_modules/host": { version: "1" },
      "node_modules/tester": { version: "1", dependencies: { helper: "1" } },
      "node_modules/helper": { version: "1" },
      "node_modules/native": { version: "1", dependencies: { shared: "1" } },
      "node_modules/shared": { version: "1" },
      "node_modules/wasm-standin": { version: "1" },
    };
    applyDependencyFlags(packages);

    const flags = (key: string) => {
      const { version: _version, dependencies: _deps, peerDependencies: _peers, ...rest } = packages[`node_modules/${key}`];
      return rest;
    };
    expect(flags("app")).toEqual({});
    expect(flags("lib"), "stale flags are recomputed").toEqual({});
    expect(flags("host")).toEqual({ peer: true });
    expect(flags("tester")).toEqual({ dev: true });
    expect(flags("helper")).toEqual({ dev: true });
    expect(flags("native")).toEqual({ optional: true });
    expect(flags("shared"), "needed by a dev path and an optional path only").toEqual({ devOptional: true });
    expect(flags("wasm-standin")).toEqual({ extraneous: true });
  });

  it("follows Node resolution through nested placements", () => {
    const packages: Record<string, Record<string, unknown>> = {
      "": { dependencies: { a: "1" }, devDependencies: { b: "1" } },
      "node_modules/a": { version: "1", dependencies: { c: "2" } },
      "node_modules/a/node_modules/c": { version: "2" },
      "node_modules/b": { version: "1", dependencies: { c: "1" } },
      "node_modules/c": { version: "1" },
    };
    applyDependencyFlags(packages);
    expect(packages["node_modules/a/node_modules/c"].dev).toBeUndefined();
    expect(packages["node_modules/c"].dev).toBe(true);
    expect(findPlacement(packages, "node_modules/a/node_modules/c", "a")).toBe("node_modules/a");
  });
});

describe("collectLockMetadataEntries — what npm needs that Nodepod never downloads", () => {
  let vol: MemoryVolume;
  beforeEach(() => {
    vol = new MemoryVolume();
    writeManifest(vol, { dependencies: { tool: "^1.0.0" } });
  });

  it("describes skipped platform packages from registry metadata, and walks their own dependencies", async () => {
    const registry = fakeRegistry({
      "tool-linux-x64": { version: "1.0.0", os: ["linux"], cpu: ["x64"], dependencies: { "native-helper": "^3.0.0" } },
      "tool-win32-x64": { version: "1.0.0", os: ["win32"], cpu: ["x64"] },
      "native-helper": { version: "3.1.0" },
    });
    const tree = new Map([
      ["tool", entry("1.0.0", { optionalDependencies: { "tool-linux-x64": "1.0.0", "tool-win32-x64": "1.0.0", "tool-wasm32-wasi": "1.0.0" } })],
      ["tool-wasm32-wasi", entry("1.0.0", { cpu: ["wasm32"] })],
    ]);
    const added = await collectLockMetadataEntries(vol, APP, tree, registry);

    expect([...added.keys()].sort()).toEqual(["native-helper", "tool-linux-x64", "tool-win32-x64"]);
    expect(added.get("tool-linux-x64")).toMatchObject({ version: "1.0.0", os: ["linux"], cpu: ["x64"], distIntegrity: "sha512-tool-linux-x64" });
    expect(registry.requested, "a package already in the tree is never fetched").not.toContain("tool-wasm32-wasi");

    writeNpmPackageLock(vol, APP, new Map([...tree, ...added]));
    const packages = readLock(vol).packages;
    expect(packages["node_modules/tool-win32-x64"]).toMatchObject({ optional: true, os: ["win32"], integrity: "sha512-tool-win32-x64" });
    expect(packages["node_modules/native-helper"].optional).toBe(true);
  });

  it("checks a tree entry's skipped optional edge against its range and nests it on a conflict", async () => {
    // Measured on the UnrealTemplate starter: `grant` optionally wants cookie@^0.7.2 while
    // react-router hoists cookie@1 — npm ci refused the lock until the optional copy was nested.
    const registry = fakeRegistry({ cookie: { version: "0.7.2" } });
    const tree = new Map([
      ["cookie", entry("1.1.1")],
      ["grant", entry("5.0.0", { optionalDependencies: { cookie: "^0.7.2" } })],
    ]);
    const added = await collectLockMetadataEntries(vol, APP, tree, registry);
    expect([...added.keys()]).toEqual(["grant/node_modules/cookie"]);
  });

  it("trusts the resolver's placement of an ordinary dependency, even when the range checker disagrees", async () => {
    const registry = fakeRegistry({ lib: { version: "1.0.0" } });
    const tree = new Map([["lib", entry("2.0.0")], ["tool", entry("1.0.0", { dependencies: { lib: "^1.0.0" } })]]);
    const added = await collectLockMetadataEntries(vol, APP, tree, registry);
    expect(added.size).toBe(0);
    expect(registry.requested).toEqual([]);
  });

  it("nests the loser when two added entries want one name at incompatible ranges", async () => {
    // Measured: tar wants chownr@^3 and tar-fs chownr@^1, both added in one batch; the first claim
    // took the hoisted slot and tar's edge was dropped as a duplicate.
    const versions: Record<string, string> = { "^1.1.1": "1.1.4", "^3.0.0": "3.0.0" };
    const registry: LockMetadataSource & { requested: string[] } = {
      requested: [],
      async fetchManifest(name: string) {
        registry.requested.push(name);
        const all: Record<string, VersionDetail> = {};
        const make = (version: string, extra: Partial<VersionDetail> = {}) => ({
          name,
          version,
          dist: { tarball: `https://registry.example/${name}-${version}.tgz`, shasum: "0", integrity: `sha512-${name}-${version}` },
          ...extra,
        });
        if (name === "tar-fs") all["1.0.0"] = make("1.0.0", { dependencies: { chownr: "^1.1.1" } });
        if (name === "tar") all["7.0.0"] = make("7.0.0", { dependencies: { chownr: "^3.0.0" } });
        if (name === "chownr") for (const version of Object.values(versions)) all[version] = make(version);
        return { name, "dist-tags": {}, versions: all } as PackageMetadata;
      },
    };
    const tree = new Map([["builder", entry("1.0.0", { optionalDependencies: { "tar-fs": "^1.0.0", tar: "^7.0.0" } })]]);
    const added = await collectLockMetadataEntries(vol, APP, tree, registry);

    const chownrPlacements = [...added].filter(([key]) => key.endsWith("chownr")).map(([key, value]) => `${key}@${value.version}`).sort();
    expect(chownrPlacements).toHaveLength(2);
    expect(chownrPlacements).toContain("tar/node_modules/chownr@3.0.0");
  });

  it("applies package.json overrides to the edges it fills", async () => {
    writeManifest(vol, { dependencies: { tool: "1" }, overrides: { helper: "2.0.0" } });
    const registry = fakeRegistry({ helper: { version: "2.0.0" } });
    const tree = new Map([["tool", entry("1.0.0", { optionalDependencies: { helper: "^1.0.0" } })]]);
    const added = await collectLockMetadataEntries(vol, APP, tree, registry, new Map([["helper", "2.0.0"]]));
    expect(added.get("helper")?.version).toBe("2.0.0");
  });

  it("refreshes an entry an older Nodepod wrote without integrity, at its locked version", async () => {
    vol.writeFileSync(
      `${APP}/package-lock.json`,
      JSON.stringify({ packages: { "node_modules/old": { version: "4.0.0", resolved: "https://registry.example/old-4.0.0.tgz", dependencies: {} } } }),
    );
    const registry = fakeRegistry({ old: { version: "4.0.0", bin: { old: "cli.js" } } });
    const added = await collectLockMetadataEntries(vol, APP, new Map(), registry);
    expect(added.get("old")).toMatchObject({ version: "4.0.0", distIntegrity: "sha512-old", bin: { old: "cli.js" } });
  });

  it("nests the version a kept optional package had when this install gives its hoisted slot away", async () => {
    // MEASURED 2026-12-22 on a real game: cmake-js (optional, skipped by Nodepod) needs which@7, the
    // install hoisted cross-spawn's which@2 over it, and `npm ci` refused the lock.
    writeManifest(vol, { dependencies: { spawner: "1" }, optionalDependencies: { native: "1" } });
    const locked = (version: string, extra: object = {}) => ({ version, resolved: `https://registry.example/${version}.tgz`, integrity: "sha512-prior", ...extra });
    vol.writeFileSync(
      `${APP}/package-lock.json`,
      JSON.stringify({
        packages: {
          "node_modules/native": locked("1.0.0", { optional: true, dependencies: { which: "^7.0.0" } }),
          "node_modules/which": locked("7.0.0", { dependencies: { isexe: "^4.0.0" } }),
          "node_modules/isexe": locked("4.0.0"),
        },
      }),
    );
    const registry = fakeRegistry({ which: { version: "7.0.0", dependencies: { isexe: "^4.0.0" } }, isexe: { version: "4.0.0" } });
    const tree = new Map([
      ["spawner", entry("1.0.0", { dependencies: { which: "^2.0.0" } })],
      ["which", entry("2.0.2", { dependencies: { isexe: "^2.0.0" } })],
      ["isexe", entry("2.0.0")],
    ]);
    const added = await collectLockMetadataEntries(vol, APP, tree, registry);
    writeNpmPackageLock(vol, APP, new Map([...tree, ...added]));
    const packages = readLock(vol).packages;

    expect(packages["node_modules/which"].version).toBe("2.0.2");
    expect(packages["node_modules/native/node_modules/which"].version).toBe("7.0.0");
    expect(packages["node_modules/native/node_modules/which/node_modules/isexe"].version).toBe("4.0.0");
  });

  it("leaves a kept package alone when the version now in its slot still satisfies it", async () => {
    vol.writeFileSync(
      `${APP}/package-lock.json`,
      JSON.stringify({
        packages: {
          "node_modules/native": { version: "1.0.0", integrity: "sha512-native", dependencies: { helper: "^1.0.0" } },
          "node_modules/helper": { version: "1.0.0", integrity: "sha512-helper" },
        },
      }),
    );
    const registry = fakeRegistry({});
    const added = await collectLockMetadataEntries(vol, APP, new Map([["helper", entry("1.2.0")]]), registry);
    expect(added.size).toBe(0);
    expect(registry.requested).toEqual([]);
  });

  it("skips what the registry cannot describe and never fetches git, file or alias ranges", async () => {
    const registry = fakeRegistry({});
    const tree = new Map([
      ["tool", entry("1.0.0", { optionalDependencies: { gone: "1.0.0", fromGit: "github:owner/repo", local: "file:../x", aliased: "npm:real@1" } })],
    ]);
    const added = await collectLockMetadataEntries(vol, APP, tree, registry);
    expect(added.size).toBe(0);
    expect(registry.requested).toEqual(["gone"]);
  });
});

describe("DependencyInstaller — the lock it writes is complete", () => {
  afterEach(() => vi.restoreAllMocks());

  function stubRegistry(): void {
    const versions: Record<string, Partial<VersionDetail>> = {
      bundler: {
        bin: "bin/bundler.js",
        hasInstallScript: true,
        dependencies: { picolib: "^1.0.0" },
        optionalDependencies: {
          "@bundler/darwin-arm64": "1.0.0",
          "@bundler/linux-x64": "1.0.0",
        },
      },
      picolib: {},
      "@bundler/darwin-arm64": { os: ["darwin"], cpu: ["arm64"] },
      "@bundler/linux-x64": { os: ["linux"], cpu: ["x64"] },
      tester: { bin: { tester: "./run.js" } },
    };
    vi.spyOn(RegistryClient.prototype, "fetchManifest").mockImplementation(async (name: string) => {
      const detail = versions[name];
      if (!detail) throw new Error(`Package "${name}" does not exist in the registry`);
      return {
        name,
        "dist-tags": { latest: "1.0.0" },
        versions: {
          "1.0.0": {
            name,
            version: "1.0.0",
            dist: { tarball: `https://registry.example/${name}-1.0.0.tgz`, shasum: "0", integrity: `sha512-${name}` },
            ...detail,
          },
        },
      } as PackageMetadata;
    });
  }

  it("writes entries real npm can install from, including platform packages it never downloads", async () => {
    stubRegistry();
    const vol = new MemoryVolume();
    vol.writeFileSync(
      "/package.json",
      JSON.stringify({ name: "game", version: "1.0.0", dependencies: { bundler: "^1.0.0" }, devDependencies: { tester: "^1.0.0" } }),
    );
    await new DependencyInstaller(vol, { cwd: "/" }).installFromManifest(undefined, { withDevDeps: true });
    const packages = JSON.parse(vol.readFileSync("/package-lock.json", "utf8") as string).packages;

    expect(packages[""].devDependencies).toEqual({ tester: "^1.0.0" });
    expect(packages["node_modules/bundler"]).toMatchObject({
      integrity: "sha512-bundler",
      hasInstallScript: true,
      bin: { bundler: "bin/bundler.js" },
      optionalDependencies: { "@bundler/darwin-arm64": "1.0.0", "@bundler/linux-x64": "1.0.0" },
    });
    expect(packages["node_modules/tester"]).toMatchObject({ dev: true, bin: { tester: "run.js" } });
    expect(packages["node_modules/@bundler/linux-x64"]).toMatchObject({ optional: true, os: ["linux"], cpu: ["x64"], integrity: "sha512-@bundler/linux-x64" });
    expect(vol.existsSync("/node_modules/@bundler/linux-x64"), "metadata-only entries are never downloaded").toBe(false);
  });

  it("updates the root entry when `npm install <pkg>` adds the package to package.json", async () => {
    stubRegistry();
    const vol = new MemoryVolume();
    vol.writeFileSync("/package.json", JSON.stringify({ name: "game", version: "1.0.0" }));
    await new DependencyInstaller(vol, { cwd: "/" }).install("picolib", undefined, { persist: true });
    const packages = JSON.parse(vol.readFileSync("/package-lock.json", "utf8") as string).packages;

    expect(packages[""].dependencies).toEqual({ picolib: "^1.0.0" });
    expect(packages["node_modules/picolib"].extraneous).toBeUndefined();
  });
});

describe("package.json overrides", () => {
  afterEach(() => vi.restoreAllMocks());

  it("reads npm's global override forms and ignores parent-scoped ones", () => {
    const overrides = readManifestOverrides({
      dependencies: { react: "^19.0.0" },
      overrides: {
        rolldown: "1.2.11",
        react: "$react",
        "@emnapi/core": { ".": "2.0.0-alpha.5" },
        parent: { child: "1.0.0" },
        broken: 7,
      },
    });
    expect([...overrides]).toEqual([
      ["rolldown", "1.2.11"],
      ["react", "^19.0.0"],
      ["@emnapi/core", "2.0.0-alpha.5"],
    ]);
  });

  it("resolves an overridden transitive dependency at the override's version", async () => {
    vi.spyOn(RegistryClient.prototype, "fetchManifest").mockImplementation(async (name: string) => {
      const release = (version: string, extra: Partial<VersionDetail> = {}) => ({
        name,
        version,
        dist: { tarball: `https://registry.example/${name}-${version}.tgz`, shasum: "0", integrity: `sha512-${name}-${version}` },
        ...extra,
      });
      const versions: Record<string, VersionDetail> =
        name === "vite"
          ? { "1.0.0": release("1.0.0", { dependencies: { bundlercore: "^1.2.0" } }) }
          : { "1.2.11": release("1.2.11"), "1.2.19": release("1.2.19") };
      return { name, "dist-tags": { latest: name === "vite" ? "1.0.0" : "1.2.19" }, versions } as PackageMetadata;
    });
    const vol = new MemoryVolume();
    vol.writeFileSync("/package.json", JSON.stringify({ devDependencies: { vite: "^1.0.0" }, overrides: { bundlercore: "1.2.11" } }));
    await new DependencyInstaller(vol, { cwd: "/" }).installFromManifest(undefined, { withDevDeps: true });

    const packages = JSON.parse(vol.readFileSync("/package-lock.json", "utf8") as string).packages;
    expect(packages["node_modules/bundlercore"].version).toBe("1.2.11");
  });
});
