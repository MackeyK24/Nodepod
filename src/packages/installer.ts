// Dependency Installer
// Handles the full install lifecycle: resolve, download, extract, transform, bin stubs, lock file.

import { MemoryVolume } from "../memory-volume";
import { RegistryClient, RegistryConfig } from "./registry-client";
import {
  resolveDependencyTree,
  readManifestOverrides,
  resolveFromManifest,
  ResolvedDependency,
  ResolutionConfig,
} from "./version-resolver";
import { downloadAndExtract } from "./archive-extractor";
import { convertPackage, prepareTransformer } from "../module-transformer";
import type { PackageManifest } from "../types/manifest";
import * as path from "../polyfills/path";
import type { IDBSnapshotCache } from "../persistence/idb-cache";
import { quickDigest } from "../helpers/digest";
import {
  createFilteredBinarySnapshot,
  restoreBinarySnapshot,
} from "../persistence/binary-snapshot";
import { getTarballCache } from "../persistence/tarball-cache";
import type { PerformanceTracker } from "../performance-tracker";
import { resolveWithCache } from "./resolution-cache";
import { packageJsonDepsMatchLock, readPackageLock } from "./pm-cli";
import {
  collectLockMetadataEntries,
  writeNpmPackageLock,
  type LockTreeEntry,
  type RootManifest,
} from "./npm-lockfile";

const RESOLVER_CACHE_VERSION = 1;
const SNAPSHOT_CACHE_VERSION = 2;

function stableRecord(record: Record<string, string> | undefined): string {
  return JSON.stringify(Object.entries(record ?? {}).sort(([a], [b]) => a.localeCompare(b)));
}

/**
 * The node_modules snapshot cache key.
 *
 * ⚠️ `lockFingerprint` is an explicit PARAMETER, not something the caller folds into `raw`. An
 * earlier draft of this fix concatenated it (`manifestSnapshotKey(raw + " " + lock, flags)`), which
 * silently made every existing caller compute a DIFFERENT key for the same project — a cache that
 * never hits, which costs a full network install and shows up as nothing but slowness. A key derived
 * in two places by convention is a key that eventually disagrees with itself.
 *
 * Defaults to `""`, which is exactly right for a project with no lockfile.
 */
export function manifestSnapshotKey(
  raw: string,
  flags: InstallFlags = {},
  lockFingerprint = "",
): string {
  return quickDigest(JSON.stringify({
    version: SNAPSHOT_CACHE_VERSION,
    manifest: raw,
    registry: flags.registry ?? "default",
    dev: !!flags.withDevDeps,
    optional: !!flags.withOptionalDeps,
    transform: isEagerTransform(flags.transformModules) ? "eager" : "lazy",
    lock: lockFingerprint,
  }));
}

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface InstallFlags {
  registry?: string;
  persist?: boolean;
  persistDev?: boolean;
  withDevDeps?: boolean;
  withOptionalDeps?: boolean;
  onProgress?: (message: string) => void;
  /**
   * Module transform timing. Default is lazy: install only downloads and
   * extracts; the runtime module loader converts ESM/CJS on first require()
   * (and caches it). Pass "eager" (or the legacy `true`) to run esbuild over
   * every installed file at install time like before.
   */
  transformModules?: boolean | "eager";
  /** Prefer lockfile tarball URL + SRI for the root package being installed. */
  lockEntry?: { resolved?: string; integrity?: string };
}

// "eager" | true → install-time transforms; false | undefined → lazy (default)
export function isEagerTransform(value: boolean | "eager" | undefined): boolean {
  return value === "eager" || value === true;
}

/**
 * Exact versions from `package-lock.json`, or `null` when there is no usable lockfile.
 *
 * 🔴 **A lockfile that is read is the difference between installing a project and installing
 * something that resembles it.** Before this, `npm install` consulted the lock only in the `ci`
 * path, so an ordinary install re-resolved every range to whatever was newest that day.
 *
 * MEASURED 2026-08-03 on a real Vite + Babylon project: the lock pinned `@babylonjs/core` 9.16.0 as
 * a single hoisted copy; `^9.16.0` re-resolved to 9.19.0; the toolkit's own pinned 9.16.0 was then
 * nested beneath it. Two copies of one library are two nominal TypeScript identities, so `tsc`
 * emitted 33 `Type 'X' is not assignable to type 'X'` errors and the project could not build — while
 * `vite dev` ran perfectly, because it never typechecks. Nothing in the install output suggested
 * anything had gone wrong.
 *
 * Flattened to name→version deliberately: nested `node_modules/a/node_modules/b` keys describe a
 * PLACEMENT, and placement is this resolver's own business. What the lock is authoritative about is
 * which version of a package a project was built against.
 *
 * 🔴 **A lock that CONTRADICTS `package.json` is not consulted at all — and a PARTIALLY applicable
 * lock is worse than none.** These versions become hard pins at the ROOT placement, while every
 * transitive edge is still resolved live. So one package that escapes the lock (because the manifest
 * now demands a version the lock predates) drags in a newer subtree whose dependencies all conflict
 * with the old roots the lock is holding down — and each conflict nests a private copy, whose own
 * dependencies conflict with the same old roots, cascading down the whole subtree.
 *
 * MEASURED 2026-08-14 on the shipped AppTemplate pin: its `package.json` requires `@babylonjs/*`
 * exactly `9.20.0` while its committed lock still pins `9.16.0`, so `@babylonjs/inspector@9.20.0`
 * pulled a Fluent UI tree newer than the lock's Fluent pins. `@fluentui/react-motion` resolved to
 * 9.16.2 against a locked 9.16.1, and its dependencies cascaded FOUR levels deep —
 * `react-motion/node_modules/react-utilities/node_modules/react-shared-contexts/node_modules/
 * react-theme/node_modules/tokens` — turning a flat 271-package tree (depth 1, 3 nested) into 286
 * placements at depth 4 with 11 nested duplicates, each separately downloaded, extracted and
 * transformed. The install appears to hang on a wall of `Fetching …/node_modules/…` lines.
 *
 * `npm install` itself never builds duplicates out of a stale lock: it reconciles the lock against
 * the manifest and rewrites it. `packageJsonDepsMatchLock` is the same agreement check `npm ci`
 * already refuses on; the only difference here is that disagreement degrades to "resolve normally"
 * instead of failing, and the install then writes the corrected lock back.
 */
function readLockedVersions(
  vol: MemoryVolume,
  cwd: string,
): ReadonlyMap<string, string> | undefined {
  try {
    const lock = readPackageLock(vol, cwd);
    if (!lock || lock.packages.length === 0) return undefined;

    // All-or-nothing: see above — pinning only the entries that still agree is
    // precisely the partial application that cascades duplicate nesting.
    if (!packageJsonDepsMatchLock(vol, cwd, lock.packages).ok) return undefined;

    const versions = new Map<string, string>();
    for (const entry of lock.packages) {
      if (!entry.name || !entry.version) continue;

      /*
       * First write wins. Lock entries are emitted shallowest-first, so the hoisted (root) placement
       * is seen before any nested one — and the hoisted version is the one a project actually builds
       * against. Letting a nested entry overwrite it would pin the whole tree to a transitive
       * dependency's private copy, which is the very duplication this exists to prevent.
       */
      if (!versions.has(entry.name)) versions.set(entry.name, entry.version);
    }

    return versions.size > 0 ? versions : undefined;
  } catch {
    // A corrupt lockfile must degrade to "resolve normally", never fail the install.
    return undefined;
  }
}

export function isManifestSnapshotComplete(
  snapshot: Parameters<typeof restoreBinarySnapshot>[1],
  workingDir: string,
  manifest: PackageManifest,
  flags: InstallFlags = {},
): boolean {
  const requiredPackages = {
    ...manifest.dependencies,
    ...(flags.withDevDeps ? manifest.devDependencies : undefined),
  };
  const cachedPaths = new Set(snapshot.manifest.map((entry) => entry.path));
  return Object.keys(requiredPackages).every((name) =>
    cachedPaths.has(path.join(workingDir, "node_modules", name, "package.json")),
  );
}

export interface InstallOutcome {
  resolved: Map<string, ResolvedDependency>;
  newPackages: string[];
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// Normalize bin field — handles both shorthand string and object forms
function normalizeBinField(
  packageName: string,
  bin?: string | Record<string, string>,
): Record<string, string> {
  if (!bin) return {};
  if (typeof bin === "string") {
    const command = packageName.includes("/")
      ? packageName.split("/").pop()!
      : packageName;
    return { [command]: bin };
  }
  return bin;
}

// Walk up from a package directory to the enclosing `node_modules` folder.
// Handles scoped packages (whose direct parent is the scope dir, not
// node_modules) and nested placements like `.../foo/node_modules/bar`.
function enclosingNodeModules(pkgDir: string): string {
  let dir = path.dirname(pkgDir);
  while (dir !== "/" && dir !== "" && path.basename(dir) !== "node_modules") {
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return dir;
}

// Split "express@4.18.2" or "@types/node@20" into name + version
function splitSpecifier(spec: string): { name: string; version?: string } {
  if (spec.startsWith("@")) {
    const slashIdx = spec.indexOf("/");
    if (slashIdx === -1)
      throw new Error(`Malformed package specifier: ${spec}`);

    const tail = spec.slice(slashIdx + 1);
    const atIdx = tail.indexOf("@");
    if (atIdx === -1) return { name: spec };
    return {
      name: spec.slice(0, slashIdx + 1 + atIdx),
      version: tail.slice(atIdx + 1),
    };
  }

  const atIdx = spec.indexOf("@");
  if (atIdx === -1) return { name: spec };
  return {
    name: spec.slice(0, atIdx),
    version: spec.slice(atIdx + 1),
  };
}

// ---------------------------------------------------------------------------
// Main class
// ---------------------------------------------------------------------------

let transformerReady = false;

export class DependencyInstaller {
  private vol: MemoryVolume;
  private registryClient: RegistryClient;
  private workingDir: string;
  private _snapshotCache: IDBSnapshotCache | null;
  private _performance: PerformanceTracker | null;

  constructor(
    vol: MemoryVolume,
    opts: {
      cwd?: string;
      snapshotCache?: IDBSnapshotCache | null;
      performanceTracker?: PerformanceTracker | null;
    } & RegistryConfig = {},
  ) {
    this.vol = vol;
    this.registryClient = new RegistryClient(opts);
    this.workingDir = opts.cwd || "/";
    this._snapshotCache = opts.snapshotCache ?? null;
    this._performance = opts.performanceTracker ?? null;
  }

  // -----------------------------------------------------------------------
  // Public API
  // -----------------------------------------------------------------------

  async install(
    packageName: string,
    version?: string,
    flags: InstallFlags = {},
  ): Promise<InstallOutcome> {
    const stopInstall = this._performance?.start("install.total");
    const { onProgress } = flags;

    const spec = splitSpecifier(packageName);
    const targetName = spec.name;
    const targetRange = version || spec.version || "latest";

    onProgress?.(`Resolving ${targetName}@${targetRange}...`);

    /*
     * Adding ONE package must not silently re-resolve every other package in the tree. Without this,
     * `npm install <pkg>` on a locked project drifts the whole dependency set to today's newest —
     * the pnpm "bare install re-resolved 590 packages" failure, in a different package manager.
     */
    const lockedVersions = readLockedVersions(this.vol, this.workingDir);
    const overrides = this.readProjectOverrides();

    const resolutionOpts: ResolutionConfig = {
      registry: flags.registry
        ? new RegistryClient({ endpoint: flags.registry })
        : this.registryClient,
      devDependencies: flags.withDevDeps,
      optionalDependencies: flags.withOptionalDeps,
      onProgress,
      lockedVersions,
      overrides,
    };

    const stopResolution = this._performance?.start("install.resolve");
    const resolutionKey = quickDigest(JSON.stringify({
      version: RESOLVER_CACHE_VERSION,
      package: targetName,
      range: targetRange,
      registry: flags.registry ?? "default",
      dev: !!flags.withDevDeps,
      optional: !!flags.withOptionalDeps,
      lock: lockedVersions ? [...lockedVersions].sort(([a], [b]) => (a < b ? -1 : 1)).join(",") : "",
      overrides: [...overrides].sort(([left], [right]) => left.localeCompare(right)),
    }));
    const resolved = await resolveWithCache(resolutionKey, () =>
      resolveDependencyTree(targetName, targetRange, resolutionOpts));
    const tree = resolved.tree;
    if (resolved.hit) this._performance?.increment("install.resolutionCacheHits");
    stopResolution?.();

    // Prefer package-lock resolved URL + SRI for the root package (npm ci)
    if (flags.lockEntry) {
      const root = tree.get(targetName);
      if (root) {
        if (flags.lockEntry.resolved) root.tarballUrl = flags.lockEntry.resolved;
        if (flags.lockEntry.integrity) root.integrity = flags.lockEntry.integrity;
      }
    }

    // snapshot cache keyed by the resolved package set — skips download,
    // extract, and transform on warm runs (resolution still hit the registry).
    // TODO(follow-up): upgrade quickDigest to SHA-256 via sync-digest.ts
    const treeKey = this._snapshotCache
      ? "tree:" + quickDigest(
          [...tree].map(([n, d]) => `${n}@${d.version}`).sort().join(",") +
            "|" + this.workingDir,
        )
      : null;

    if (this._snapshotCache && treeKey) {
      try {
        const cached = await this._snapshotCache.get(treeKey);
        if (cached) {
          onProgress?.("Restoring cached packages...");
          const stopRestore = this._performance?.start("install.restore");
          const restored = restoreBinarySnapshot(this.vol, cached);
          stopRestore?.();
          // bin stubs + lock file are deterministic — recreate from the tree
          const nmRoot = path.join(this.workingDir, "node_modules");
          for (const [depName] of tree) {
            this.createBinStubs(nmRoot, depName, path.join(nmRoot, depName));
          }
          await this.writeLockFile(tree);
          if (flags.persist || flags.persistDev) {
            const entry = tree.get(targetName);
            if (entry) {
              await this.patchManifest(targetName, `^${entry.version}`, !!flags.persistDev);
            }
          }
          onProgress?.(`Restored ${restored} cached entries`);
          this._performance?.increment("install.cacheHits");
          stopInstall?.();
          return { resolved: tree, newPackages: [] };
        }
      } catch {
        // cache error — proceed with normal install
      }
    }

    const stopMaterialize = this._performance?.start("install.materialize");
    const newPkgs = await this.materializePackages(tree, flags);
    stopMaterialize?.();

    // cache just this tree's package dirs so unrelated node_modules content
    // from the session doesn't leak into the entry
    if (this._snapshotCache && treeKey && newPkgs.length > 0) {
      try {
        const nmRoot = path.join(this.workingDir, "node_modules");
        const prefixes = [...tree.keys()].map((n) => path.join(nmRoot, n));
        const snapshot = createFilteredBinarySnapshot(this.vol, (p) =>
          prefixes.some((prefix) => p === prefix || p.startsWith(prefix + "/")),
        );
        await this._snapshotCache.set(treeKey, snapshot);
      } catch { /* cache write failure is non-fatal */ }
    }

    if (flags.persist || flags.persistDev) {
      const entry = tree.get(targetName);
      if (entry) {
        await this.patchManifest(
          targetName,
          `^${entry.version}`,
          !!flags.persistDev,
        );
      }
    }

    onProgress?.(`Installed ${tree.size} package(s)`);

    stopInstall?.();
    return { resolved: tree, newPackages: newPkgs };
  }

  async installFromManifest(
    manifestPath?: string,
    flags: InstallFlags = {},
  ): Promise<InstallOutcome> {
    const stopInstall = this._performance?.start("install.total");
    const { onProgress } = flags;

    const jsonPath = manifestPath || path.join(this.workingDir, "package.json");

    if (!this.vol.existsSync(jsonPath)) {
      throw new Error(`Manifest not found at ${jsonPath}`);
    }

    const raw = this.vol.readFileSync(jsonPath, "utf8");
    const manifest: PackageManifest = JSON.parse(raw);

    /*
     * 🔴 THE LOCKFILE IS PART OF THE INPUT, so it is part of BOTH cache keys.
     *
     * A resolution or node_modules snapshot keyed on `package.json` alone is reused across two
     * different lockfiles — which is the original bug with a cache in front of it, and strictly
     * harder to see: the first project to install wins, and every later one silently inherits its
     * versions.
     */
    const lockedVersions = readLockedVersions(this.vol, this.workingDir);
    const lockFingerprint = lockedVersions
      ? [...lockedVersions].sort(([a], [b]) => (a < b ? -1 : 1)).map(([n, v]) => `${n}@${v}`).join(",")
      : "";

    // Check IDB snapshot cache — skip full install if we have a cached node_modules
    const cacheKey = this._snapshotCache
      ? manifestSnapshotKey(raw, flags, lockFingerprint)
      : null;
    if (this._snapshotCache && cacheKey) {
      try {
        const cached = await this._snapshotCache.get(cacheKey);
        if (cached && isManifestSnapshotComplete(cached, this.workingDir, manifest, flags)) {
          onProgress?.("Restoring cached node_modules...");
          const stopRestore = this._performance?.start("install.restore");
          const restored = restoreBinarySnapshot(this.vol, cached);
          stopRestore?.();
          onProgress?.(`Restored ${restored} cached entries`);
          this._performance?.increment("install.cacheHits");
          stopInstall?.();
          return { resolved: new Map(), newPackages: [] };
        }
      } catch {
        // Cache miss or error — proceed with normal install
      }
    }

    onProgress?.("Resolving dependency tree...");
    const overrides = readManifestOverrides(manifest);

    const resolutionOpts: ResolutionConfig = {
      registry: flags.registry
        ? new RegistryClient({ endpoint: flags.registry })
        : this.registryClient,
      devDependencies: flags.withDevDeps,
      optionalDependencies: flags.withOptionalDeps,
      onProgress,

      /*
       * 🔴 The lock must reach the RESOLVER, not merely the cache keys.
       *
       * Threading `lockFingerprint` into `cacheKey`/`resolutionKey` only guarantees that a change of
       * lockfile is not served a stale answer. It does nothing to make the answer itself respect the
       * lock — so without this line every cache MISS re-resolved from scratch, and `npm install` with
       * no arguments (the path every project import takes) ignored `package-lock.json` entirely while
       * looking, at every other layer, exactly as though it did not.
       */
      lockedVersions,
      overrides,
    };

    const stopResolution = this._performance?.start("install.resolve");
    const resolutionKey = quickDigest(JSON.stringify({
      version: RESOLVER_CACHE_VERSION,
      registry: flags.registry ?? "default",
      overrides: [...overrides].sort(([left], [right]) => left.localeCompare(right)),
      dependencies: stableRecord(manifest.dependencies),
      devDependencies: flags.withDevDeps ? stableRecord(manifest.devDependencies) : "",
      optionalDependencies: flags.withOptionalDeps ? stableRecord(manifest.optionalDependencies) : "",
      lock: lockFingerprint,
    }));
    const resolved = await resolveWithCache(resolutionKey, () =>
      resolveFromManifest(manifest, resolutionOpts));
    const tree = resolved.tree;
    if (resolved.hit) this._performance?.increment("install.resolutionCacheHits");
    stopResolution?.();

    const stopMaterialize = this._performance?.start("install.materialize");
    const newPkgs = await this.materializePackages(tree, flags);
    stopMaterialize?.();

    // Cache the installed node_modules snapshot for future reuse (raw bytes,
    // no base64 — restores go through the bulk binary path)
    if (this._snapshotCache && cacheKey && newPkgs.length > 0) {
      try {
        const snapshot = createFilteredBinarySnapshot(this.vol, (p) =>
          p.includes("/node_modules/"),
        );
        await this._snapshotCache.set(cacheKey, snapshot);
      } catch { /* cache write failure is non-fatal */ }
    }

    onProgress?.(`Installed ${tree.size} package(s)`);

    stopInstall?.();
    return { resolved: tree, newPackages: newPkgs };
  }

  listInstalled(): Record<string, string> {
    const nmDir = path.join(this.workingDir, "node_modules");
    if (!this.vol.existsSync(nmDir)) return {};

    const result: Record<string, string> = {};
    const topLevel = this.vol.readdirSync(nmDir) as string[];

    for (const entry of topLevel) {
      if (entry.startsWith(".")) continue;

      if (entry.startsWith("@")) {
        const scopeDir = path.join(nmDir, entry);
        const scopedEntries = this.vol.readdirSync(scopeDir) as string[];
        for (const child of scopedEntries) {
          const manifest = path.join(scopeDir, child, "package.json");
          if (this.vol.existsSync(manifest)) {
            const data = JSON.parse(this.vol.readFileSync(manifest, "utf8"));
            result[`${entry}/${child}`] = data.version;
          }
        }
      } else {
        const manifest = path.join(nmDir, entry, "package.json");
        if (this.vol.existsSync(manifest)) {
          const data = JSON.parse(this.vol.readFileSync(manifest, "utf8"));
          result[entry] = data.version;
        }
      }
    }

    return result;
  }

  // -----------------------------------------------------------------------
  // Private helpers
  // -----------------------------------------------------------------------

  // Download, extract, transform, and wire up packages not already in node_modules
  private async materializePackages(
    tree: Map<string, ResolvedDependency>,
    flags: InstallFlags,
  ): Promise<string[]> {
    const { onProgress } = flags;
    const additions: string[] = [];

    const nmRoot = path.join(this.workingDir, "node_modules");
    this.vol.mkdirSync(nmRoot, { recursive: true });

    const pending: Array<{
      depName: string;
      dep: ResolvedDependency;
      targetDir: string;
    }> = [];

    for (const [depName, dep] of tree) {
      const targetDir = path.join(nmRoot, depName);
      const existingManifest = path.join(targetDir, "package.json");

      if (this.vol.existsSync(existingManifest)) {
        try {
          const current = JSON.parse(
            this.vol.readFileSync(existingManifest, "utf8"),
          );
          if (current.version === dep.version) {
            onProgress?.(`Skipping ${depName}@${dep.version} (up to date)`);
            continue;
          }
        } catch {
          // corrupt manifest, reinstall
        }
      }

      pending.push({ depName, dep, targetDir });
    }

    // Only need main-thread transformer as fallback when workers aren't available
    const shouldTransform = isEagerTransform(flags.transformModules);
    if (shouldTransform && !transformerReady) {
      if (typeof Worker === "undefined") {
        onProgress?.("Preparing module transformer...");
        await prepareTransformer();
      }
      transformerReady = true;
    }

    // Safe to batch aggressively since extract + transform are offloaded to workers
    // downloads stay work-conserving while archive inflation is serialized
    const WORKER_COUNT = 6;
    onProgress?.(`Downloading ${pending.length} package(s)...`);

    const byDepth = new Map<number, typeof pending>();
    for (const item of pending) {
      const depth = item.depName.split("/node_modules/").length - 1;
      const group = byDepth.get(depth) ?? [];
      group.push(item);
      byDepth.set(depth, group);
    }

    for (const depth of [...byDepth.keys()].sort((a, b) => a - b)) {
      const group = byDepth.get(depth)!;
      let nextPackage = 0;
      const runLane = async () => {
        while (nextPackage < group.length) {
          const { depName, dep, targetDir } = group[nextPackage++];
          onProgress?.(`  Fetching ${depName}@${dep.version}...`);

          let extracted = false;
          for (let attempt = 0; attempt < 2 && !extracted; attempt++) {
            if (attempt > 0) {
              onProgress?.(`  Retrying ${depName}@${dep.version} after incomplete extraction...`);
              if (this.vol.existsSync(targetDir)) this.vol.removeTreeSync(targetDir);
            }
            try {
              await downloadAndExtract(dep.tarballUrl, this.vol, targetDir, {
                stripComponents: 1,
                expectedShasum: dep.shasum,
                expectedIntegrity: dep.integrity,
              });
              const manifestPath = path.join(targetDir, "package.json");
              if (!this.vol.existsSync(manifestPath)) {
                throw new Error(`Package archive did not contain ${manifestPath}`);
              }
              extracted = true;
            } catch (error) {
              if (attempt === 1) throw error;
            }
          }

          if (shouldTransform) {
            try {
              const transformed = await convertPackage(
                this.vol,
                targetDir,
                onProgress,
              );
              if (transformed > 0) {
                onProgress?.(
                  `  Transformed ${transformed} file(s) in ${depName}`,
                );
              }
            } catch (err) {
              onProgress?.(
                `  Warning: transformation failed for ${depName}: ${err}`,
              );
            }
          }

          this.createBinStubs(nmRoot, depName, targetDir);

          additions.push(depName);
        }
      };
      await Promise.all(
        Array.from({ length: Math.min(WORKER_COUNT, group.length) }, () => runLane()),
      );
    }

    const incomplete = [...tree.keys()].filter((depName) =>
      !this.vol.existsSync(path.join(nmRoot, depName, "package.json")),
    );
    if (incomplete.length > 0) {
      throw new Error(`Installation incomplete: missing ${incomplete.join(", ")}`);
    }

    await this.writeLockFile(tree);

    // keep the tarball cache under its byte/age budget (fire and forget)
    if (additions.length > 0) {
      getTarballCache()
        .then((cache) => cache?.prune())
        .catch(() => {});
    }

    return additions;
  }

  private createBinStubs(
    _nmRoot: string,
    depName: string,
    pkgDir: string,
  ): void {
    try {
      const manifestPath = path.join(pkgDir, "package.json");
      if (!this.vol.existsSync(manifestPath)) return;

      const data = JSON.parse(this.vol.readFileSync(manifestPath, "utf8"));
      const bins = normalizeBinField(depName, data.bin);
      // Bin stubs live alongside the enclosing node_modules so nested
      // deps (e.g. ember-cli/node_modules/foo) get their bins in the
      // parent's .bin, not the top-level one where they'd collide with a
      // hoisted version.
      const binDir = path.join(enclosingNodeModules(pkgDir), ".bin");

      for (const [cmd, relPath] of Object.entries(bins)) {
        this.vol.mkdirSync(binDir, { recursive: true });
        const target = path.join(pkgDir, relPath);
        this.vol.writeFileSync(
          path.join(binDir, cmd),
          `node "${target}" "$@"\n`,
        );
      }
    } catch {
      // best-effort
    }
  }

  /**
   * Writes Nodepod's own `node_modules/.package-lock.json` and merges the tree into the
   * project's npm `package-lock.json`, completed from registry metadata (see
   * `collectLockMetadataEntries`) so the project still installs with real npm. Completing the
   * lock is best-effort: a registry failure leaves those entries absent, which npm repairs.
   */
  private async writeLockFile(tree: Map<string, ResolvedDependency>): Promise<void> {
    const entries: Record<string, { version: string; resolved: string }> = {};

    for (const [depName, dep] of tree) {
      entries[depName] = {
        version: dep.version,
        resolved: dep.tarballUrl,
      };
    }

    const lockPath = path.join(
      this.workingDir,
      "node_modules",
      ".package-lock.json",
    );
    this.vol.mkdirSync(path.join(this.workingDir, "node_modules"), {
      recursive: true,
    });
    this.vol.writeFileSync(lockPath, JSON.stringify(entries, null, 2));

    // The whole manifest, not just name and version: npm's root lock entry mirrors the
    // declared dependency ranges, and the dev/optional flags are derived from them.
    let rootPkg: RootManifest | undefined;
    try {
      const pjPath = path.join(this.workingDir, "package.json");
      if (this.vol.existsSync(pjPath)) {
        rootPkg = JSON.parse(this.vol.readFileSync(pjPath, "utf8"));
      }
    } catch {
      /* */
    }
    let lockTree: Map<string, LockTreeEntry> = tree;
    try {
      const metadataEntries = await collectLockMetadataEntries(
        this.vol,
        this.workingDir,
        tree,
        this.registryClient,
        this.readProjectOverrides(),
      );
      if (metadataEntries.size > 0) lockTree = new Map([...tree, ...metadataEntries]);
    } catch {
      // The lock is still written from what this install resolved.
    }
    writeNpmPackageLock(this.vol, this.workingDir, lockTree, rootPkg);
  }

  /** The project's package.json `overrides`, or none when it has no readable manifest. */
  private readProjectOverrides(): Map<string, string> {
    try {
      const manifestPath = path.join(this.workingDir, "package.json");
      if (!this.vol.existsSync(manifestPath)) return new Map();
      return readManifestOverrides(JSON.parse(this.vol.readFileSync(manifestPath, "utf8")));
    } catch {
      return new Map();
    }
  }

  private async patchManifest(
    depName: string,
    versionSpec: string,
    asDev: boolean,
  ): Promise<void> {
    const jsonPath = path.join(this.workingDir, "package.json");

    let manifest: Record<string, unknown> = {};
    if (this.vol.existsSync(jsonPath)) {
      manifest = JSON.parse(this.vol.readFileSync(jsonPath, "utf8"));
    }

    const section = asDev ? "devDependencies" : "dependencies";
    if (!manifest[section]) {
      manifest[section] = {};
    }
    (manifest[section] as Record<string, string>)[depName] = versionSpec;

    this.vol.writeFileSync(jsonPath, JSON.stringify(manifest, null, 2));

    // The lock was written before the manifest named the new package; its root entry and the
    // dev/optional flags follow package.json, so rewrite them now.
    if (this.vol.existsSync(path.join(this.workingDir, "package-lock.json"))) {
      writeNpmPackageLock(this.vol, this.workingDir, new Map(), manifest as RootManifest);
    }
  }
}

// ---------------------------------------------------------------------------
// Convenience function
// ---------------------------------------------------------------------------

// One-shot install: `install("express@4.18.2", vol)`
export async function install(
  specifier: string,
  vol: MemoryVolume,
  flags?: InstallFlags,
): Promise<InstallOutcome> {
  const installer = new DependencyInstaller(vol);
  return installer.install(specifier, undefined, flags);
}

export { RegistryClient } from "./registry-client";
export type {
  RegistryConfig,
  VersionDetail,
  PackageMetadata,
} from "./registry-client";
export type { ResolvedDependency, ResolutionConfig } from "./version-resolver";
export type { ExtractionOptions } from "./archive-extractor";
export { splitSpecifier };
