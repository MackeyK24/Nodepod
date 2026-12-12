import { describe, it, expect, beforeEach } from "vitest";
import { MemoryVolume } from "../memory-volume";
import type { ShellContext } from "../shell/shell-types";
import {
  rejectGlobal,
  npmPkg,
  npmConfig,
  npmPack,
  readPackageLock,
  packageJsonDepsMatchLock,
  writeNpmPackageLock,
  hasGlobalFlag,
} from "../packages/pm-cli";
import { packTarGz } from "../packages/tar-pack";
import pako from "pako";

function makeCtx(vol: MemoryVolume, cwd = "/app"): ShellContext {
  return {
    cwd,
    env: { HOME: "/home/user", PATH: "/usr/bin" },
    volume: vol,
    exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
  };
}

describe("pm-cli", () => {
  let vol: MemoryVolume;

  beforeEach(() => {
    vol = new MemoryVolume();
    vol.mkdirSync("/app", { recursive: true });
  });

  it("rejectGlobal detects -g", () => {
    expect(hasGlobalFlag(["-g", "lodash"])).toBe(true);
    expect(rejectGlobal(["--global", "x"], "npm")?.exitCode).toBe(1);
    expect(rejectGlobal(["lodash"], "npm")).toBeNull();
  });

  it("npmPkg get/set/delete", () => {
    vol.writeFileSync(
      "/app/package.json",
      JSON.stringify({ name: "demo", version: "1.0.0", scripts: {} }, null, 2),
    );
    const ctx = makeCtx(vol);
    expect(npmPkg(vol, ["get", "name"], ctx).stdout).toBe("demo\n");
    expect(npmPkg(vol, ["set", "scripts.build=tsc"], ctx).exitCode).toBe(0);
    const pj = JSON.parse(vol.readFileSync("/app/package.json", "utf8") as string);
    expect(pj.scripts.build).toBe("tsc");
    expect(npmPkg(vol, ["delete", "scripts.build"], ctx).exitCode).toBe(0);
    const pj2 = JSON.parse(vol.readFileSync("/app/package.json", "utf8") as string);
    expect(pj2.scripts.build).toBeUndefined();
  });

  it("npmConfig set persists to .npmrc", () => {
    const ctx = makeCtx(vol);
    expect(npmConfig(vol, ["set", "registry", "https://example.com/"], ctx).exitCode).toBe(0);
    expect(vol.readFileSync("/app/.npmrc", "utf8") as string).toContain(
      "registry=https://example.com/",
    );
    expect(npmConfig(vol, ["get", "registry"], ctx).stdout).toContain("example.com");
  });

  it("npmPack writes a gzip tarball", () => {
    vol.writeFileSync(
      "/app/package.json",
      JSON.stringify({ name: "demo", version: "1.2.3" }),
    );
    vol.writeFileSync("/app/index.js", "module.exports = 1;\n");
    const ctx = makeCtx(vol);
    const result = npmPack(vol, ctx);
    expect(result.exitCode).toBe(0);
    expect(vol.existsSync("/app/demo-1.2.3.tgz")).toBe(true);
    const gz = vol.readFileSync("/app/demo-1.2.3.tgz") as Uint8Array;
    const tar = pako.ungzip(gz);
    expect(tar.byteLength).toBeGreaterThan(512);
  });

  it("writeNpmPackageLock + readPackageLock + match", () => {
    vol.writeFileSync(
      "/app/package.json",
      JSON.stringify({
        name: "demo",
        version: "1.0.0",
        dependencies: { leftpad: "^1.0.0" },
      }),
    );
    const tree = new Map([
      [
        "leftpad",
        {
          version: "1.0.1",
          tarballUrl: "https://registry.npmjs.org/leftpad/-/leftpad-1.0.1.tgz",
          dependencies: {},
        },
      ],
    ]);
    writeNpmPackageLock(vol, "/app", tree, { name: "demo", version: "1.0.0" });
    const lock = readPackageLock(vol, "/app");
    expect(lock).not.toBeNull();
    expect(lock!.packages.some((p) => p.name === "leftpad" && p.version === "1.0.1")).toBe(
      true,
    );
    expect(packageJsonDepsMatchLock(vol, "/app", lock!.packages).ok).toBe(true);
  });

  /**
   * 🔴 A SECOND `npm install <pkg>` MUST NOT DELETE THE LOCKFILE.
   *
   * MEASURED live 2026-08-03: importing a real project ran
   * `npm install && npm install @rolldown/binding-wasm32-wasi`, and the second command turned a
   * 220,682-byte / 365-package `package-lock.json` into a 2,127-byte file describing the rolldown
   * binding and nothing else. `package-lock.json` is a TRACKED file, so the next commit pushes that
   * wreckage into the user's own repository — and nothing reads it back until somebody clones the
   * project somewhere else, which is why it stayed invisible.
   */
  it("writeNpmPackageLock MERGES into an existing lock instead of replacing it", () => {
    vol.writeFileSync(
      "/app/package.json",
      JSON.stringify({ name: "demo", version: "1.0.0", dependencies: { leftpad: "^1.0.0" } }),
    );

    writeNpmPackageLock(
      vol,
      "/app",
      new Map([
        ["leftpad", { version: "1.0.1", tarballUrl: "https://r/leftpad.tgz", dependencies: {} }],
        ["rimraf", { version: "5.0.0", tarballUrl: "https://r/rimraf.tgz", dependencies: {} }],
      ]),
      { name: "demo", version: "1.0.0" },
    );

    // A later, single-package install — the shape that used to wipe everything above.
    writeNpmPackageLock(
      vol,
      "/app",
      new Map([["tiny", { version: "2.0.0", tarballUrl: "https://r/tiny.tgz", dependencies: {} }]]),
      { name: "demo", version: "1.0.0" },
    );

    const lock = readPackageLock(vol, "/app")!;
    const byName = Object.fromEntries(lock.packages.map((p) => [p.name, p.version]));

    expect(byName.tiny).toBe("2.0.0");
    expect(byName.leftpad, "the first install's entry was destroyed").toBe("1.0.1");
    expect(byName.rimraf, "the first install's entry was destroyed").toBe("5.0.0");

    // The root entry mirrors package.json, the way npm writes it; entries the manifest does not
    // reach are kept but marked extraneous, never deleted.
    const raw = JSON.parse(vol.readFileSync("/app/package-lock.json", "utf8") as string);
    expect(raw.packages[""].dependencies).toEqual({ leftpad: "^1.0.0" });
    expect(raw.packages["node_modules/rimraf"].extraneous).toBe(true);
    expect(raw.packages["node_modules/tiny"].extraneous).toBe(true);
    expect(raw.packages["node_modules/leftpad"].extraneous).toBeUndefined();
  });

  /* A newer resolution of the SAME package must still win — merging is not freezing. */
  it("still updates an entry the new tree re-resolves", () => {
    vol.writeFileSync("/app/package.json", JSON.stringify({ name: "demo", version: "1.0.0" }));

    const url = "https://r/leftpad.tgz";
    writeNpmPackageLock(
      vol,
      "/app",
      new Map([["leftpad", { version: "1.0.1", tarballUrl: url, dependencies: {} }]]),
      { name: "demo", version: "1.0.0" },
    );
    writeNpmPackageLock(
      vol,
      "/app",
      new Map([["leftpad", { version: "1.2.0", tarballUrl: url, dependencies: {} }]]),
      { name: "demo", version: "1.0.0" },
    );

    const lock = readPackageLock(vol, "/app")!;
    expect(lock.packages.find((p) => p.name === "leftpad")!.version).toBe("1.2.0");
  });

  it("packTarGz round-trips with pako", () => {
    const gz = packTarGz([
      { path: "package/package.json", content: '{"name":"x"}' },
    ]);
    const tar = pako.ungzip(gz);
    const name = new TextDecoder().decode(tar.subarray(0, 20));
    expect(name.startsWith("package/package.json")).toBe(true);
  });
});
