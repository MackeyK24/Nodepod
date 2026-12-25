import { describe, expect, it } from "vitest";
import { MemoryVolume } from "../memory-volume";
import { isSharedMemory, SharedFileStorage } from "../shared-file-storage";
import { createFilteredBinarySnapshot } from "../persistence/binary-snapshot";

const PACKAGE_FILE = "/project/node_modules/library/index.js";
const PROJECT_FILE = "/project/src/main.ts";

function volumeWithSharedPackages(): MemoryVolume {
  return new MemoryVolume(null, undefined, new SharedFileStorage());
}

describe("SharedFileStorage", () => {
  it("packs small files into one block and gives a big file its own", () => {
    const storage = new SharedFileStorage();
    const first = storage.store(new Uint8Array([1, 2]));
    const second = storage.store(new Uint8Array([3]));
    const big = storage.store(new Uint8Array(2 * 1024 * 1024).fill(7));

    expect(second.buffer).toBe(first.buffer);
    expect(big.buffer).not.toBe(first.buffer);
    expect(big.buffer.byteLength).toBe(big.byteLength);
    expect([...first, ...second, big[0], big[big.length - 1]]).toEqual([1, 2, 3, 7, 7]);
  });

  it("starts a new block when the next file does not fit", () => {
    const storage = new SharedFileStorage();
    const size = 1024 * 1024 - 1;
    const stored = Array.from({ length: 9 }, (_, index) => storage.store(new Uint8Array(size).fill(index)));

    expect(new Set(stored.map((bytes) => bytes.buffer)).size).toBe(2);
    stored.forEach((bytes, index) => expect([bytes[0], bytes[size - 1]]).toEqual([index, index]));
  });
});

describe("MemoryVolume with shared package storage", () => {
  it("keeps package files in shared memory and the project's own files out of it", () => {
    const volume = volumeWithSharedPackages();
    volume.writeFileSync(PACKAGE_FILE, "package");
    volume.writeFileSync(PROJECT_FILE, "project");

    expect(isSharedMemory(volume.readStoredBytes(PACKAGE_FILE))).toBe(true);
    expect(isSharedMemory(volume.readStoredBytes(PROJECT_FILE))).toBe(false);
  });

  it("reads a package file as ordinary memory that can be decoded, moved and changed", () => {
    const volume = volumeWithSharedPackages();
    volume.writeFileSync(PACKAGE_FILE, "package");

    const bytes = volume.readFileSync(PACKAGE_FILE);
    expect(isSharedMemory(bytes)).toBe(false);
    expect(new TextDecoder().decode(bytes)).toBe("package");
    structuredClone(bytes, { transfer: [bytes.buffer as ArrayBuffer] });

    volume.openFileHandleSync(PACKAGE_FILE).read()[0] = 0;
    expect(volume.readFileSync(PACKAGE_FILE, "utf8")).toBe("package");
  });

  it("stays correct through append, truncate, handle writes, rename and hard links", () => {
    const volume = volumeWithSharedPackages();
    volume.writeFileSync(PACKAGE_FILE, "one");
    volume.appendFileSync(PACKAGE_FILE, "two");
    expect(volume.readFileSync(PACKAGE_FILE, "utf8")).toBe("onetwo");
    volume.truncateSync(PACKAGE_FILE, 4);
    expect(volume.readFileSync(PACKAGE_FILE, "utf8")).toBe("onet");
    volume.truncateSync(PACKAGE_FILE, 5);
    expect([...volume.readFileSync(PACKAGE_FILE)].slice(3)).toEqual([116, 0]);

    volume.openFileHandleSync(PACKAGE_FILE).write(new TextEncoder().encode("written"));
    expect(isSharedMemory(volume.readStoredBytes(PACKAGE_FILE))).toBe(true);
    volume.linkSync(PACKAGE_FILE, "/project/linked.js");
    volume.renameSync(PACKAGE_FILE, "/project/moved.js");
    expect(volume.readFileSync("/project/linked.js", "utf8")).toBe("written");
    expect(volume.readFileSync("/project/moved.js", "utf8")).toBe("written");
  });

  it("does not hold on to the buffer a snapshot was mounted from", () => {
    const source = volumeWithSharedPackages();
    source.writeFileSync(PACKAGE_FILE, "package");
    source.writeFileSync("/project/node_modules/library/empty.js", "");
    const snapshot = createFilteredBinarySnapshot(source, () => true);
    expect(isSharedMemory(new Uint8Array(snapshot.data))).toBe(false);

    const target = volumeWithSharedPackages();
    target.mountBinarySnapshot(snapshot);
    structuredClone(snapshot.data, { transfer: [snapshot.data] });
    expect(target.readFileSync(PACKAGE_FILE, "utf8")).toBe("package");
    expect(target.readFileSync("/project/node_modules/library/empty.js").byteLength).toBe(0);
  });

  it("changes nothing for a volume without it", () => {
    const volume = new MemoryVolume();
    volume.writeFileSync(PACKAGE_FILE, "package");
    expect(isSharedMemory(volume.readStoredBytes(PACKAGE_FILE))).toBe(false);
  });
});
