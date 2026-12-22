/**
 * Writes `package-lock.json` in the shape real npm expects, so a project installed inside Nodepod
 * still installs with `npm install` / `npm ci` on an ordinary machine.
 *
 * 🔴 **npm trusts every lock entry that exists — it repairs only entries that are missing.**
 * MEASURED 2026-12-11 against npm 11 on a real Vite + Babylon project whose lock Nodepod had
 * written: each entry carried only `version`, `resolved` and `dependencies`. npm installed 332
 * packages instead of 414 and created no `node_modules/.bin` at all, because the lock said no
 * package had a `bin` and that no `@esbuild/*` / `@rolldown/binding-*` platform package was
 * optional — so `vite: command not found`. With no lockfile at all the same project installed
 * cleanly. An incomplete entry is therefore worse than no entry, and every entry written here
 * carries what npm reads from it: `integrity`, `bin`, `optionalDependencies`, `os` / `cpu`,
 * `engines`, `hasInstallScript`, and the `dev` / `optional` / `devOptional` / `peer` /
 * `extraneous` flags derived from the dependency graph.
 *
 * The root `""` entry mirrors `package.json` (declared RANGES, every section) — npm compares it
 * against the manifest to decide whether the lock is current.
 */
import type { MemoryVolume } from "../memory-volume";
import type { PackageMetadata, VersionDetail } from "./registry-client";
import { pickBestMatch, satisfiesRange } from "./version-resolver";

/** One resolved package, keyed by its placement (`a` or `a/node_modules/b`) in the tree map. */
export interface LockTreeEntry {
  version: string;
  tarballUrl: string;
  /** Registry name when it differs from the placement name (an `npm:` alias). */
  fetchName?: string;
  dependencies?: Record<string, string>;
  /** SRI from a lock entry the install was told to honour. */
  integrity?: string;
  /** SRI the registry publishes for this version. */
  distIntegrity?: string;
  bin?: Record<string, string> | string;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
  engines?: Record<string, string>;
  os?: string[];
  cpu?: string[];
  hasInstallScript?: boolean;
}

/** The parts of `package.json` npm mirrors into the root lock entry. */
export interface RootManifest {
  name?: string;
  version?: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
  bin?: Record<string, string> | string;
  engines?: Record<string, string>;
  license?: string;
}

/** What the lock completion step needs from the registry. */
export interface LockMetadataSource {
  fetchManifest(name: string): Promise<PackageMetadata>;
}

type LockEntry = Record<string, unknown>;
type LockPackages = Record<string, LockEntry>;

const LOCK_FILE = "package-lock.json";
const NODE_MODULES = "node_modules/";
const NESTED_NODE_MODULES = "/node_modules/";
const DERIVED_FLAGS = ["dev", "optional", "devOptional", "peer", "extraneous"] as const;
const METADATA_FETCH_LANES = 8;

/** Ranges that name something other than a registry version — never fetched for the lock. */
const NON_REGISTRY_RANGE = /^(npm:|file:|link:|workspace:|git|github:|https?:|[\w.-]+\/[\w.-]+(#.*)?$)/;

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

function readJson(vol: MemoryVolume, filePath: string): any {
  try {
    if (!vol.existsSync(filePath)) return undefined;
    return JSON.parse(vol.readFileSync(filePath, "utf8") as string);
  } catch {
    return undefined;
  }
}

/** The `packages` map of the current lockfile, or an empty map when there is none. */
export function readLockPackages(vol: MemoryVolume, cwd: string): LockPackages {
  const prior = readJson(vol, `${cwd}/${LOCK_FILE}`);
  if (prior && typeof prior.packages === "object" && prior.packages !== null) {
    return { ...prior.packages };
  }
  return {};
}

// ---------------------------------------------------------------------------
// Placement — Node's module resolution over lock keys
// ---------------------------------------------------------------------------

/** `node_modules/a/node_modules/@s/b` → `@s/b`. */
export function packageNameOfKey(lockKey: string): string {
  const index = lockKey.lastIndexOf(NODE_MODULES);
  return index === -1 ? lockKey : lockKey.slice(index + NODE_MODULES.length);
}

/** The lock key of the package `name` as Node would find it from the package at `fromKey`. */
export function findPlacement(
  packages: Readonly<Record<string, unknown>>,
  fromKey: string,
  name: string,
): string | undefined {
  let base = fromKey;
  for (;;) {
    const candidate = base ? `${base}/${NODE_MODULES}${name}` : `${NODE_MODULES}${name}`;
    if (packages[candidate]) return candidate;
    if (!base) return undefined;
    const parentIndex = base.lastIndexOf(NESTED_NODE_MODULES);
    base = parentIndex === -1 ? "" : base.slice(0, parentIndex);
  }
}

// ---------------------------------------------------------------------------
// Entry shape
// ---------------------------------------------------------------------------

function nonEmpty<T extends object>(value: T | undefined): T | undefined {
  return value && Object.keys(value).length > 0 ? value : undefined;
}

/** npm writes `bin` as a map with no leading `./`; a string `bin` is named after the package. */
function normalizeBin(
  bin: Record<string, string> | string | undefined,
  packageName: string,
): Record<string, string> | undefined {
  if (!bin) return undefined;
  const map = typeof bin === "string" ? { [packageName.replace(/^@[^/]+\//, "")]: bin } : bin;
  const normalized: Record<string, string> = {};
  for (const [command, target] of Object.entries(map)) {
    if (typeof target === "string") normalized[command] = target.replace(/^\.\//, "");
  }
  return nonEmpty(normalized);
}

function resolvedEntryFields(lockKey: string, dependency: LockTreeEntry): LockEntry {
  const placementName = packageNameOfKey(lockKey);
  const registryName = dependency.fetchName || placementName;
  return {
    name: registryName !== placementName ? registryName : undefined,
    version: dependency.version,
    resolved: dependency.tarballUrl,
    integrity: dependency.integrity || dependency.distIntegrity,
    hasInstallScript: dependency.hasInstallScript || undefined,
    dependencies: nonEmpty(dependency.dependencies),
    optionalDependencies: nonEmpty(dependency.optionalDependencies),
    peerDependencies: nonEmpty(dependency.peerDependencies),
    peerDependenciesMeta: nonEmpty(dependency.peerDependenciesMeta),
    bin: normalizeBin(dependency.bin, registryName),
    engines: nonEmpty(dependency.engines),
    os: dependency.os?.length ? dependency.os : undefined,
    cpu: dependency.cpu?.length ? dependency.cpu : undefined,
  };
}

/**
 * The entry for a package this install resolved. A prior entry of the SAME version keeps every
 * field it already had (license, funding, a richer `bin`) under the fields resolved now; a prior
 * entry of another version contributes nothing, or its old `integrity` would describe a
 * different tarball.
 */
function mergeEntry(prior: LockEntry | undefined, lockKey: string, dependency: LockTreeEntry): LockEntry {
  const base = prior && prior.version === dependency.version ? { ...prior } : {};
  for (const [field, value] of Object.entries(resolvedEntryFields(lockKey, dependency))) {
    if (value !== undefined) base[field] = value;
  }
  return base;
}

function rootEntry(manifest: RootManifest): LockEntry {
  const entry: LockEntry = {
    name: manifest.name || "",
    version: manifest.version || "0.0.0",
  };
  if (manifest.license) entry.license = manifest.license;
  const sections = [
    "dependencies",
    "devDependencies",
    "optionalDependencies",
    "peerDependencies",
    "peerDependenciesMeta",
    "engines",
  ] as const;
  for (const section of sections) {
    const value = nonEmpty(manifest[section]);
    if (value) entry[section] = { ...value };
  }
  const bin = normalizeBin(manifest.bin, manifest.name || "");
  if (bin) entry.bin = bin;
  return entry;
}

/** npm's field order: identity, flags, then the edge maps and platform fields, then the rest. */
const FIELD_ORDER = [
  "name",
  "version",
  "resolved",
  "integrity",
  "dev",
  "optional",
  "devOptional",
  "peer",
  "extraneous",
  "hasInstallScript",
  "license",
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
  "peerDependenciesMeta",
  "bin",
  "engines",
  "os",
  "cpu",
];

function orderFields(entry: LockEntry): LockEntry {
  const ordered: LockEntry = {};
  for (const field of FIELD_ORDER) {
    if (entry[field] !== undefined) ordered[field] = entry[field];
  }
  for (const [field, value] of Object.entries(entry)) {
    if (!(field in ordered) && value !== undefined) ordered[field] = value;
  }
  return ordered;
}

// ---------------------------------------------------------------------------
// Dependency flags
// ---------------------------------------------------------------------------

interface Edge {
  name: string;
  range: unknown;
  dev: boolean;
  optional: boolean;
  peer: boolean;
}

function edgesOf(entry: LockEntry, isRoot: boolean): Edge[] {
  const edges: Edge[] = [];
  const add = (map: unknown, kind: Omit<Edge, "name" | "range">) => {
    if (!map || typeof map !== "object") return;
    for (const [name, range] of Object.entries(map as object)) edges.push({ name, range, ...kind });
  };
  const peerMeta = (entry.peerDependenciesMeta ?? {}) as Record<string, { optional?: boolean }>;
  const peers = (entry.peerDependencies ?? {}) as Record<string, unknown>;

  add(entry.dependencies, { dev: false, optional: false, peer: false });
  add(entry.optionalDependencies, { dev: false, optional: true, peer: false });
  if (isRoot) add(entry.devDependencies, { dev: true, optional: false, peer: false });
  for (const [name, range] of Object.entries(peers)) {
    edges.push({ name, range, dev: false, optional: !!peerMeta[name]?.optional, peer: true });
  }
  return edges;
}

/** Lock keys reachable from the root using only the edges `allow` accepts. */
function reachable(packages: LockPackages, allow: (edge: Edge) => boolean): Set<string> {
  const seen = new Set<string>();
  const queue: string[] = [""];
  while (queue.length > 0) {
    const fromKey = queue.pop()!;
    const entry = packages[fromKey];
    if (!entry) continue;
    for (const edge of edgesOf(entry, fromKey === "")) {
      if (!allow(edge)) continue;
      const target = findPlacement(packages, fromKey, edge.name);
      if (target && !seen.has(target)) {
        seen.add(target);
        queue.push(target);
      }
    }
  }
  return seen;
}

/**
 * npm's dependency flags. A package is `dev` when no path reaches it without a root
 * devDependency, `optional` when every path crosses an optional edge, `devOptional` when it is
 * needed only by dev-or-optional paths but neither flag alone holds, `peer` when it is reached
 * only through peer edges, and `extraneous` when nothing reaches it at all (Nodepod's own wasm
 * stand-ins for native bindings, a package the manifest no longer names).
 */
export function applyDependencyFlags(packages: LockPackages): void {
  const all = reachable(packages, () => true);
  const nonDev = reachable(packages, (edge) => !edge.dev);
  const nonOptional = reachable(packages, (edge) => !edge.optional);
  const production = reachable(packages, (edge) => !edge.dev && !edge.optional);
  const nonPeer = reachable(packages, (edge) => !edge.peer);

  for (const [lockKey, entry] of Object.entries(packages)) {
    if (lockKey === "") continue;
    for (const flag of DERIVED_FLAGS) delete entry[flag];
    if (!all.has(lockKey)) {
      entry.extraneous = true;
      continue;
    }
    const dev = !nonDev.has(lockKey);
    const optional = !nonOptional.has(lockKey);
    if (dev) entry.dev = true;
    if (optional) entry.optional = true;
    if (!dev && !optional && !production.has(lockKey)) entry.devOptional = true;
    if (!nonPeer.has(lockKey)) entry.peer = true;
  }
}

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

/**
 * Merges this install's resolution into `package-lock.json` and rewrites it.
 *
 * 🔴 **MERGE INTO THE EXISTING LOCKFILE — NEVER REPLACE IT.** `tree` is the resolution of THIS
 * invocation, so writing it as the whole lockfile means `npm install <one-package>` deletes every
 * other entry. MEASURED 2026-08-03: a real project's 220,682-byte, 365-package lockfile became a
 * 2,127-byte file describing one package. Entries this install did not touch are kept; the
 * dependency flags are recomputed over the whole map, so one that nothing reaches any more is
 * marked `extraneous` (npm prunes it) rather than silently dropped.
 *
 * `rootManifest` is layered over the `package.json` on disk, so a caller that patches the
 * manifest can pass the version it is about to write.
 */
export function writeNpmPackageLock(
  vol: MemoryVolume,
  cwd: string,
  tree: ReadonlyMap<string, LockTreeEntry>,
  rootManifest?: RootManifest,
): void {
  const packages = readLockPackages(vol, cwd);
  delete packages[""];

  for (const [placementKey, dependency] of tree) {
    const lockKey = `${NODE_MODULES}${placementKey}`;
    packages[lockKey] = mergeEntry(packages[lockKey], lockKey, dependency);
  }

  const manifest: RootManifest = { ...(readJson(vol, `${cwd}/package.json`) ?? {}), ...rootManifest };
  const withRoot: LockPackages = { "": rootEntry(manifest), ...packages };
  applyDependencyFlags(withRoot);

  const ordered: LockPackages = { "": withRoot[""] };
  const keys = Object.keys(packages).sort((left, right) => left.localeCompare(right, "en"));
  for (const lockKey of keys) ordered[lockKey] = orderFields(withRoot[lockKey]);

  const lock = {
    name: manifest.name || "",
    version: manifest.version || "0.0.0",
    lockfileVersion: 3,
    requires: true,
    packages: ordered,
  };
  vol.writeFileSync(`${cwd}/${LOCK_FILE}`, JSON.stringify(lock, null, 2) + "\n");
}

// ---------------------------------------------------------------------------
// Completing the lock from registry metadata
// ---------------------------------------------------------------------------

interface MetadataRequest {
  lockKey: string;
  name: string;
  /** A semver range, or the exact version for a refresh. */
  range: string;
}

function isLossyEntry(entry: LockEntry): boolean {
  return typeof entry.resolved === "string" && /^https?:/.test(entry.resolved) && !entry.integrity;
}

function lockEntryOfDependency(dependency: LockTreeEntry): LockEntry {
  return resolvedEntryFields("", dependency);
}

function treeEntryOfVersion(detail: VersionDetail): LockTreeEntry {
  return {
    version: detail.version,
    tarballUrl: detail.dist.tarball,
    distIntegrity: detail.dist.integrity,
    dependencies: detail.dependencies,
    optionalDependencies: detail.optionalDependencies,
    peerDependencies: detail.peerDependencies,
    peerDependenciesMeta: detail.peerDependenciesMeta,
    bin: detail.bin,
    engines: detail.engines,
    os: detail.os,
    cpu: detail.cpu,
    hasInstallScript: detail.hasInstallScript,
  };
}

/**
 * The lock entries this install did not download but real npm needs, built from registry
 * metadata alone (no tarball is fetched):
 *
 * - **Platform packages Nodepod skips.** It installs only the wasm variant of a native binding,
 *   but npm locks every `@esbuild/*`, `@rollup/rollup-*`, `@rolldown/binding-*` … and picks the
 *   one for the machine at install time. Without them `npm ci` refuses the lock
 *   (MEASURED 2026-12-11: "lock file is not in sync"), and `npm install` must re-resolve them.
 * - **Entries an older Nodepod wrote without `integrity`**, refreshed at their locked version so
 *   an existing project's lock heals on its next install.
 * - **Dependencies this install displaced.** An entry kept from the current lock (an optional
 *   package Nodepod skips) may lean on a hoisted slot the install has just given to another
 *   version. The version it had is nested beneath it, or `npm ci` refuses the lock
 *   (MEASURED 2026-12-22: "lock file's which@2.0.2 does not satisfy which@7.0.0").
 *
 * Any edge whose target Node resolution cannot find among the tree, the current lock and the
 * entries added here is filled; newly added entries are walked too. A package the registry
 * cannot describe is skipped — an absent entry is one npm repairs, an invented one it would trust.
 * Keys are placements in the same form as the install tree (`a`, `a/node_modules/b`).
 */
export async function collectLockMetadataEntries(
  vol: MemoryVolume,
  cwd: string,
  tree: ReadonlyMap<string, LockTreeEntry>,
  registry: LockMetadataSource,
  overrides?: ReadonlyMap<string, string>,
): Promise<Map<string, LockTreeEntry>> {
  const packages: LockPackages = readLockPackages(vol, cwd);
  delete packages[""];
  const priorPackages: Readonly<LockPackages> = { ...packages };
  const added = new Map<string, LockTreeEntry>();
  const requested = new Set<string>();
  /** Entries with an edge that lost a slot to another request in flight, re-checked once it lands. */
  const recheck = new Set<string>();
  let pending: MetadataRequest[] = [];

  // Only PRIOR entries are refreshed: one this install resolved is already what the registry
  // publishes, even when that has no integrity.
  for (const [lockKey, entry] of Object.entries(packages)) {
    const resolvedNow = tree.has(lockKey.slice(NODE_MODULES.length));
    if (!resolvedNow && isLossyEntry(entry) && typeof entry.version === "string") {
      pending.push({ lockKey, name: packageNameOfKey(lockKey), range: entry.version });
      requested.add(lockKey);
    }
  }
  const resolverKeys = new Set<string>();
  for (const [placementKey, dependency] of tree) {
    packages[`${NODE_MODULES}${placementKey}`] = lockEntryOfDependency(dependency);
    resolverKeys.add(`${NODE_MODULES}${placementKey}`);
  }
  /** The version the current lock gives `name` for the package at `fromKey`. */
  const priorVersionOf = (fromKey: string, name: string): string | undefined => {
    const priorKey = findPlacement(priorPackages, fromKey, name);
    const version = priorKey ? priorPackages[priorKey].version : undefined;
    return typeof version === "string" ? version : undefined;
  };
  /*
   * Edges of the install tree are already placed by the resolver; only a target that is missing
   * altogether is filled. Edges of an entry added HERE were placed by nobody, so a target that
   * exists at an incompatible version is nested beneath that entry, the way npm places it.
   */
  const queueMissingEdges = (fromKey: string, entry: LockEntry, placedByResolver: boolean) => {
    for (const edge of edgesOf(entry, false)) {
      if (edge.peer && edge.optional) continue;
      const range = overrides?.get(edge.name) ?? edge.range;
      if (typeof range !== "string" || NON_REGISTRY_RANGE.test(range)) continue;
      const found = findPlacement(packages, fromKey, edge.name);
      const foundVersion = found ? packages[found].version : undefined;
      // The resolver walks an entry's dependencies and peers, but skips optional edges (all but the
      // wasm variants), so an optional edge's target is trusted only when it satisfies the range.
      const priorVersion = priorVersionOf(fromKey, edge.name);
      // npm never nests a peer beneath the package that asks for it, so a displaced peer is left alone.
      const displaced =
        !resolverKeys.has(fromKey) && !entry.extraneous && !edge.peer && !!found && priorVersion !== foundVersion;
      const resolverPlacedEdge = placedByResolver && !(edge.optional && !edge.peer) && !displaced;
      if (found && (resolverPlacedEdge || (typeof foundVersion === "string" && satisfiesRange(foundVersion, range)))) {
        continue;
      }
      // Not found anywhere along the path means the hoisted slot is free too.
      const lockKey = found ? `${fromKey}/${NODE_MODULES}${edge.name}` : `${NODE_MODULES}${edge.name}`;
      if (requested.has(lockKey)) {
        // Another edge claimed this slot with its own range; whether this one is satisfied by it
        // is known only once that entry lands.
        if (!packages[lockKey] && !resolverPlacedEdge) recheck.add(fromKey);
        continue;
      }
      requested.add(lockKey);
      const keepsPriorVersion = priorVersion !== undefined && satisfiesRange(priorVersion, range);
      pending.push({ lockKey, name: edge.name, range: keepsPriorVersion ? priorVersion : range });
    }
  };
  for (const [lockKey, entry] of Object.entries(packages)) {
    queueMissingEdges(lockKey, entry, resolverKeys.has(lockKey) || !isLossyEntry(entry));
  }

  while (pending.length > 0) {
    const batch = pending;
    pending = [];
    const results: Array<[MetadataRequest, LockTreeEntry | undefined]> = [];
    let next = 0;
    const lane = async () => {
      while (next < batch.length) {
        const request = batch[next++];
        results.push([request, await describeFromRegistry(registry, request)]);
      }
    };
    await Promise.all(Array.from({ length: Math.min(METADATA_FETCH_LANES, batch.length) }, lane));

    for (const [request, dependency] of results) {
      if (!dependency) continue;
      added.set(request.lockKey.slice(NODE_MODULES.length), dependency);
      const prior = packages[request.lockKey];
      packages[request.lockKey] = { ...prior, ...lockEntryOfDependency(dependency) };
    }
    const toCheck = new Set(recheck);
    recheck.clear();
    for (const [request, dependency] of results) {
      if (dependency) toCheck.add(request.lockKey);
    }
    for (const lockKey of toCheck) {
      if (packages[lockKey]) queueMissingEdges(lockKey, packages[lockKey], resolverKeys.has(lockKey));
    }
  }
  return added;
}

async function describeFromRegistry(
  registry: LockMetadataSource,
  request: MetadataRequest,
): Promise<LockTreeEntry | undefined> {
  try {
    const metadata = await registry.fetchManifest(request.name);
    const version =
      metadata.versions[request.range]
        ? request.range
        : metadata["dist-tags"]?.[request.range] ??
          pickBestMatch(Object.keys(metadata.versions), request.range);
    const detail = version ? metadata.versions[version] : undefined;
    return detail?.dist?.tarball ? treeEntryOfVersion(detail) : undefined;
  } catch {
    return undefined;
  }
}
