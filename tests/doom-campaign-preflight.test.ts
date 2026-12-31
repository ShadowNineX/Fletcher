import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hasClassicOpeningMap } from "../examples/doom-engine/inspect-wad.ts";

type Lump = readonly [name: string, data: Buffer];

function openingWad(blockMapName: string, blockMap: Buffer, overrides: ReadonlyMap<string, Buffer> = new Map()): Buffer {
    const things = Buffer.alloc(10);
    things.writeUInt16LE(1, 6);
    const segments = Buffer.alloc(24);
    segments.writeUInt16LE(1, 14);
    const subsector = Buffer.alloc(4);
    subsector.writeInt16LE(2);
    const defaults: readonly Lump[] = [
        ["E1M1", Buffer.alloc(0)], ["THINGS", things], ["LINEDEFS", Buffer.alloc(14)],
        ["SIDEDEFS", Buffer.alloc(30)], ["VERTEXES", Buffer.alloc(8)], ["SEGS", segments],
        ["SSECTORS", subsector], ["NODES", Buffer.alloc(0)], ["SECTORS", Buffer.alloc(26)],
        ["REJECT", Buffer.alloc(0)], [blockMapName, blockMap],
    ];
    const lumps = defaults.map(([name, data]) => [name, overrides.get(name) ?? data] as const);
    let directory = 12;
    for (const [, data] of lumps) directory += data.length;
    const file = Buffer.alloc(directory + lumps.length * 16);
    file.write("IWAD");
    file.writeInt32LE(lumps.length, 4);
    file.writeInt32LE(directory, 8);
    let offset = 12;
    for (const [index, [name, data]] of lumps.entries()) {
        const entry = directory + index * 16;
        file.writeInt32LE(data.length ? offset : 0, entry);
        file.writeInt32LE(data.length, entry + 4);
        file.write(name, entry + 8, 8);
        data.copy(file, offset);
        offset += data.length;
    }
    return file;
}

function validBlockMap(): Buffer {
    const blockMap = Buffer.alloc(14);
    blockMap.writeUInt16LE(1, 4);
    blockMap.writeUInt16LE(1, 6);
    blockMap.writeUInt16LE(5, 8);
    blockMap.writeUInt16LE(0xffff, 12);
    return blockMap;
}

function expectCampaignRejection(wad: string, scratch: string): void {
    const output = join(scratch, "campaign.json");
    const builder = join(import.meta.dirname, "../examples/doom-engine/build-campaign.ts");
    const result = Bun.spawnSync([process.execPath, builder, "--muted", "--wad", wad, "--output", output],
        { stderr: "pipe", timeout: 5000 });
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("with classic map data, a player-one start, and a valid BLOCKMAP");
    expect(existsSync(output)).toBe(false);
}

test("campaign opening map requires a blockmap directory the game can read", () => {
    const scratch = mkdtempSync(join(tmpdir(), "fletcher-campaign-preflight-"));
    try {
        const wad = join(scratch, "opening.wad");
        const blockMap = validBlockMap();

        writeFileSync(wad, openingWad("BLOCKMAP", blockMap));
        expect(hasClassicOpeningMap(wad)).toBe(true);

        writeFileSync(wad, openingWad("OMITTEDX", blockMap));
        expect(hasClassicOpeningMap(wad)).toBe(false);
        expectCampaignRejection(wad, scratch);

        writeFileSync(wad, openingWad("BLOCKMAP", blockMap.subarray(0, 9)));
        expect(hasClassicOpeningMap(wad)).toBe(false);

        blockMap.writeUInt16LE(4, 8);
        writeFileSync(wad, openingWad("BLOCKMAP", blockMap));
        expect(hasClassicOpeningMap(wad)).toBe(false);

        blockMap.writeUInt16LE(7, 8);
        writeFileSync(wad, openingWad("BLOCKMAP", blockMap));
        expect(hasClassicOpeningMap(wad)).toBe(false);
    } finally {
        rmSync(scratch, { recursive: true, force: true });
    }
});

test("campaign opening map rejects incomplete and invalid BSP references", () => {
    const scratch = mkdtempSync(join(tmpdir(), "fletcher-campaign-preflight-"));
    try {
        const wad = join(scratch, "opening.wad");
        const blockMap = validBlockMap();
        const leaves = Buffer.from([1, 0, 0, 0, 1, 0, 1, 0]);
        const root = Buffer.alloc(28);
        root.writeUInt16LE(0x8000, 24);
        root.writeUInt16LE(0x8001, 26);
        const tree = new Map([["SSECTORS", leaves], ["NODES", root]]);
        writeFileSync(wad, openingWad("BLOCKMAP", blockMap, tree));
        expect(hasClassicOpeningMap(wad)).toBe(true);

        root.writeUInt16LE(0x8000, 26);
        writeFileSync(wad, openingWad("BLOCKMAP", blockMap, tree));
        expect(hasClassicOpeningMap(wad)).toBe(false);
        expectCampaignRejection(wad, scratch);

        for (const [name, size] of [["SEGS", 12], ["VERTEXES", 4]] as const) {
            writeFileSync(wad, openingWad("BLOCKMAP", blockMap, new Map([[name, Buffer.alloc(size)]])));
            expect(hasClassicOpeningMap(wad)).toBe(false);
        }
    } finally {
        rmSync(scratch, { recursive: true, force: true });
    }
});
