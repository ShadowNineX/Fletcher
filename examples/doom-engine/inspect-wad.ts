// SPDX-License-Identifier: GPL-2.0-only
// Copyright (C) 1993-1996 id Software, Inc.
// Adapted on 2026-11-21 from the header, directory, and lookup rules in w_wad.c.

import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { pathToFileURL } from "node:url";

const headerBytes = 12;
const entryBytes = 16;

interface WadLump {
    index: number;
    offset: number;
    size: number;
}

interface WadInspection {
    kind: "IWAD" | "PWAD";
    count: number;
    directoryOffset: number;
    matches: Partial<Record<string, WadLump | null>>;
}

export function inspectWad(file: string, names: readonly string[] = []): WadInspection {
    const wanted = new Map(names.map(name => [name, queryName(name)]));
    const matches = new Map<string, WadLump>();
    const handle = openSync(file, "r");
    try {
        const stat = fstatSync(handle);
        if (!stat.isFile() || stat.size < headerBytes) throw new Error("Expected a WAD file with a 12-byte header.");

        const header = Buffer.alloc(headerBytes);
        readExactly(handle, header, header.length, 0);
        const kind = header.toString("latin1", 0, 4);
        if (kind !== "IWAD" && kind !== "PWAD") throw new Error("Expected an IWAD or PWAD signature.");

        const count = header.readInt32LE(4);
        const directoryOffset = header.readInt32LE(8);
        if (count < 0 || directoryOffset < 0 || directoryOffset > stat.size ||
            (count > 0 && directoryOffset < headerBytes) || count > Math.floor((stat.size - directoryOffset) / entryBytes)) {
            throw new Error("WAD directory lies outside the file.");
        }

        const batch = Buffer.alloc(entryBytes * 256);
        for (let first = 0; first < count; first += 256) {
            const entries = Math.min(256, count - first);
            readExactly(handle, batch, entries * entryBytes, directoryOffset + first * entryBytes);
            for (let i = 0; i < entries; i++) {
                const start = i * entryBytes;
                const offset = batch.readInt32LE(start);
                const size = batch.readInt32LE(start + 4);
                const index = first + i;
                if (size < 0 || (size > 0 && (offset < 0 || offset > stat.size - size))) {
                    throw new Error(`WAD lump ${index} lies outside the file.`);
                }
                const rawName = batch.subarray(start + 8, start + 16);
                for (const [query, bytes] of wanted) {
                    // Replacing earlier matches implements Doom's reverse lookup order.
                    if (rawName.equals(bytes)) matches.set(query, { index, offset, size });
                }
            }
        }
        return { kind, count, directoryOffset, matches: Object.fromEntries(names.map(name => [name, matches.get(name) ?? null])) };
    } finally {
        closeSync(handle);
    }
}

export function hasClassicOpeningMap(file: string): boolean {
    const wad = inspectWad(file, ["E1M1", "MAP01"]);
    if (wad.kind !== "IWAD") return false;

    // The Fletcher BSP loader expects these consecutive classic map lumps.
    const records = [
        ["THINGS", 10], ["LINEDEFS", 14], ["SIDEDEFS", 30], ["VERTEXES", 4],
        ["SEGS", 12], ["SSECTORS", 4], ["NODES", 28], ["SECTORS", 26],
    ] as const;
    const handle = openSync(file, "r");
    try {
        for (const marker of [wad.matches.E1M1, wad.matches.MAP01]) {
            const blockMapIndex = 9;
            if (!marker || marker.size !== 0 || marker.index + 1 + blockMapIndex >= wad.count) continue;

            const start = wad.directoryOffset + (marker.index + 1) * entryBytes;
            const entries = Buffer.alloc(Math.min(11, wad.count - marker.index - 1) * entryBytes);
            readExactly(handle, entries, entries.length, start);

            let valid = true;
            for (let index = 0; index < records.length; index++) {
                const [name, recordSize] = records[index];
                const entry = index * entryBytes;
                const size = entries.readInt32LE(entry + 4);
                if (!entries.subarray(entry + 8, entry + entryBytes).equals(queryName(name)) ||
                    (size === 0 ? name !== "NODES" : size % recordSize !== 0 || entries.readInt32LE(entry) < headerBytes)) {
                    valid = false;
                    break;
                }
            }
            const blockMap = blockMapIndex * entryBytes;
            const behavior = blockMap + entryBytes;
            if (valid && (entries.length <= behavior ||
                !entries.subarray(behavior + 8, behavior + entryBytes).equals(queryName("BEHAVIOR"))) &&
                entries.subarray(blockMap + 8, blockMap + entryBytes).equals(queryName("BLOCKMAP")) &&
                containsPlayerOneStart(handle, entries.readInt32LE(0), entries.readInt32LE(4)) &&
                hasValidBlockMap(handle, entries.readInt32LE(blockMap), entries.readInt32LE(blockMap + 4)) &&
                hasRenderableBsp(handle, entries))
                return true;
        }
        return false;
    } finally {
        closeSync(handle);
    }
}

// Match the startup geometry checks in wad-bsp. Classic references are
// 16-bit, so even a large lump only needs a bounded prefix here.
function hasRenderableBsp(handle: number, entries: Buffer): boolean {
    const mapLump = (index: number, stride: number) => ({
        start: entries.readInt32LE(index * entryBytes),
        count: entries.readInt32LE(index * entryBytes + 4) / stride,
        stride,
    });
    const lines = mapLump(1, 14);
    const sides = mapLump(2, 30);
    const vertices = mapLump(3, 4);
    const segments = mapLump(4, 12);
    const subsectors = mapLump(5, 4);
    const nodes = mapLump(6, 28);
    const sectors = mapLump(7, 26);
    const leafFlag = 0x8000;
    if (subsectors.count !== nodes.count + 1 || subsectors.count > leafFlag) return false;

    const readRecords = ({ start, count, stride }: ReturnType<typeof mapLump>) => {
        const data = Buffer.alloc(Math.min(count, 0x10000) * stride);
        readExactly(handle, data, data.length, start);
        return data;
    };
    const nodeBytes = readRecords(nodes);
    if (nodes.count !== 0) {
        const visited = new Uint8Array(nodes.count + subsectors.count);
        const pending = [nodes.count - 1];
        let visitedCount = 0;
        while (pending.length > 0) {
            const child = pending.pop()!;
            const leaf = child >= leafFlag;
            const index = leaf ? child - leafFlag : child;
            if (index >= (leaf ? subsectors.count : nodes.count)) return false;
            const visitIndex = leaf ? nodes.count + index : index;
            if (visited[visitIndex]) return false;
            visited[visitIndex] = 1;
            visitedCount++;
            if (!leaf) {
                const offset = index * nodes.stride + 24;
                pending.push(nodeBytes.readUInt16LE(offset), nodeBytes.readUInt16LE(offset + 2));
            }
        }
        if (visitedCount !== visited.length) return false;
    }

    const subsectorBytes = readRecords(subsectors);
    const segmentLimit = Math.min(segments.count, 0x10000);
    const references = new Int32Array(segmentLimit + 1);
    for (let offset = 0; offset < subsectorBytes.length; offset += subsectors.stride) {
        const count = subsectorBytes.readInt16LE(offset);
        const first = subsectorBytes.readInt16LE(offset + 2);
        if (count <= 0 || first < 0 || first + count > segmentLimit) return false;
        references[first]++;
        references[first + count]--;
    }
    const segmentBytes = readRecords(segments);
    const lineBytes = readRecords(lines);
    const sideBytes = readRecords(sides);
    const sectorBytes = readRecords(sectors);
    const validSide = (line: number, side: number) => {
        const sideIndex = lineBytes.readUInt16LE(line + 10 + side * 2);
        if (sideIndex >= sides.count) return false;
        const sectorIndex = sideBytes.readUInt16LE(sideIndex * sides.stride + 28);
        if (sectorIndex >= sectors.count) return false;
        const offset = sectorIndex * sectors.stride;
        return sectorBytes.readInt16LE(offset) <= sectorBytes.readInt16LE(offset + 2);
    };
    let activeReferences = 0;
    for (let index = 0; index < segmentLimit; index++) {
        activeReferences += references[index];
        if (activeReferences === 0) continue;
        const offset = index * segments.stride;
        const line = segmentBytes.readUInt16LE(offset + 6);
        const side = segmentBytes.readUInt16LE(offset + 8);
        if (segmentBytes.readUInt16LE(offset) >= vertices.count ||
            segmentBytes.readUInt16LE(offset + 2) >= vertices.count ||
            line >= lines.count || side > 1) return false;
        const lineOffset = line * lines.stride;
        const twoSided = (lineBytes.readUInt16LE(lineOffset + 4) & 4) !== 0;
        if (!validSide(lineOffset, side) || (twoSided && !validSide(lineOffset, side ^ 1))) return false;
    }
    return true;
}

// Match wad.LoadBlockMap's header and cell-directory checks. List contents
// are bounded separately by the game when it reads them.
function hasValidBlockMap(handle: number, start: number, size: number): boolean {
    if (start < headerBytes || size < 8 || size % 2 !== 0) return false;
    const header = Buffer.alloc(8);
    readExactly(handle, header, header.length, start);
    const width = header.readUInt16LE(4);
    const height = header.readUInt16LE(6);
    const words = size / 2;
    const cells = width * height;
    const directoryEnd = 4 + cells;
    if (cells === 0 || directoryEnd >= words || directoryEnd > 0xffff) return false;
    const directory = Buffer.alloc(cells * 2);
    readExactly(handle, directory, directory.length, start + header.length);
    for (let offset = 0; offset < directory.length; offset += 2) {
        const listStart = directory.readUInt16LE(offset);
        if (listStart < directoryEnd || listStart >= words) return false;
    }
    return true;
}

function containsPlayerOneStart(handle: number, start: number, size: number): boolean {
    const recordSize = 10;
    const batch = Buffer.alloc(recordSize * 256);
    for (let offset = 0; offset < size; offset += batch.length) {
        const length = Math.min(batch.length, size - offset);
        readExactly(handle, batch, length, start + offset);
        for (let row = 0; row < length; row += recordSize) {
            if (batch.readUInt16LE(row + 6) === 1) return true;
        }
    }
    return false;
}

function queryName(name: string): Buffer {
    if (!/^[ -~]{1,8}$/.test(name)) throw new Error("Lump names must contain 1–8 printable ASCII characters.");
    const result = Buffer.alloc(8);
    result.write(name.toUpperCase(), "ascii");
    return result;
}

function readExactly(handle: number, buffer: Buffer, length: number, offset: number): void {
    let total = 0;
    while (total < length) {
        const read = readSync(handle, buffer, total, length - total, offset + total);
        if (read === 0) throw new Error("WAD ended while reading the directory or header.");
        total += read;
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const [file, ...names] = process.argv.slice(2);
    try {
        if (!file) throw new Error("Usage: bun inspect-wad.ts <file.wad> [lump-name ...]");
        console.log(JSON.stringify(inspectWad(file, names), null, 2));
    } catch (error) {
        console.error(error instanceof Error ? error.message : error);
        process.exitCode = 1;
    }
}
