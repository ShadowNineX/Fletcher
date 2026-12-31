// Verify that a brief gameplay input survives the physical-board warm-up.
import { expect } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { decode, keyboardOrHub, simulator } from "./logic-arrows-simulator.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const cli = path.join(root, "src", "Fletcher.Cli", "bin", "Debug", "net11.0", "fletcher.dll");
const port = path.join(root, "examples", "doom-engine");
const temp = realpathSync(os.tmpdir());
const scratch = mkdtempSync(path.join(temp, "fletcher-preview-warmup-"));

function words(values) {
    const result = Buffer.alloc(values.length * 2);
    values.forEach((value, index) => result.writeUInt16LE(value & 0xffff, index * 2));
    return result;
}

function wad(lumps) {
    const directory = 12 + lumps.reduce((size, [, value]) => size + value.length, 0);
    const result = Buffer.alloc(directory + lumps.length * 16);
    result.write("PWAD"); result.writeUInt32LE(lumps.length, 4); result.writeUInt32LE(directory, 8);
    let offset = 12;
    for (const [index, [name, value]] of lumps.entries()) {
        const entry = directory + index * 16;
        result.writeUInt32LE(offset, entry); result.writeUInt32LE(value.length, entry + 4); result.write(name, entry + 8);
        value.copy(result, offset); offset += value.length;
    }
    return result;
}

function level() {
    const vertices = words([-128, -64, -128, 64, 128, 64, 128, -64]);
    const lines = Buffer.concat([[0, 1], [1, 2], [2, 3], [3, 0]].map(([a, b]) => words([a, b, 0, 0, 0, 0, 0xffff])));
    const segs = Buffer.concat([[0, 1, 0x4000, 0, 0, 0], [1, 2, 0, 1, 0, 0],
        [2, 3, 0xc000, 2, 0, 0], [3, 0, 0x8000, 3, 0, 0]].map(value => words(value)));
    const sector = Buffer.alloc(26);
    sector.writeInt16LE(128, 2); sector.write("FLOOR0_1", 4); sector.write("CEIL1_1", 12); sector.writeInt16LE(160, 20);
    return [["E1M1", Buffer.alloc(0)], ["THINGS", words([0, 0, 0, 1, 7])], ["LINEDEFS", lines], ["SIDEDEFS", Buffer.alloc(30)],
        ["VERTEXES", vertices], ["SEGS", segs], ["SSECTORS", words([4, 0])], ["NODES", Buffer.alloc(0)],
        ["SECTORS", sector], ["REJECT", Buffer.alloc(1)], ["BLOCKMAP", words([-128, -128, 2, 2, 8, 8, 8, 8, 0, 1, 2, 3, -1])],
        ["F_START", Buffer.alloc(0)], ["FLOOR0_1", Buffer.alloc(4096, 1)], ["CEIL1_1", Buffer.alloc(4096, 1)], ["F_END", Buffer.alloc(0)],
        ["PLAYPAL", Buffer.alloc(256 * 3)], ["COLORMAP", Buffer.from(Array.from({ length: 33 * 256 }, (_, i) => i & 255))]];
}

try {
    const preview = path.join(scratch, "preview");
    mkdirSync(preview);
    for (const name of readdirSync(path.join(port, "wad-bsp")).filter(name => name.endsWith(".flt"))) {
        let source = readFileSync(path.join(port, "wad-bsp", name), "utf8");
        if (name === "main.flt") {
            const anchor = "                next turnHeld = held";
            expect(source.split(anchor).length, "warm-up trace anchor moved").toBe(2);
            source = source.replace(anchor, `${anchor}
                log("warmup-tic", levelTime, command.Forward, commandUse, commandFire, drainPhysicalWarmupTaps)`);
        }
        writeFileSync(path.join(preview, name), source);
    }
    writeFileSync(path.join(scratch, "LEVEL.WAD"), wad(level()));
    const output = path.join(scratch, "warmup.json");
    const built = spawnSync("dotnet", [cli, "build", path.join(preview, "main.flt"), "--package-root", port,
        "--asset-root", scratch, "-o", output], { cwd: root, encoding: "utf8", timeout: 30000 });
    if (built.error) throw built.error;
    expect(built.status, built.stderr || built.stdout).toBe(0);
    const encoded = JSON.parse(readFileSync(output, "utf8")).data;
    const tiles = decode(encoded);
    const sim = simulator(tiles, true);
    const logs = tag => sim.logs.filter(row => row[0] === tag);
    let warmupHost = 0;
    for (; warmupHost < 720 && logs("Doom physical boards warming").length === 0; warmupHost++) sim.step();
    expect(logs("Doom physical boards warming").length, JSON.stringify(sim.logs.slice(-12))).toBe(1);
    // W, F, and R are each released before the hardware table publishes.
    sim.step([], new Map(), [23, 6, 18]);
    sim.step();
    let playableHost = warmupHost;
    for (; playableHost < 720 && logs("warmup-tic").length === 0; playableHost++) sim.step();
    expect(logs("warmup-tic")[0].slice(1).map(Number), "the first playable tic drains each warm-up tap exactly once").toStrictEqual([0, 25, 1, 1, 1031]);
    for (let host = 0; host < 8; host++) sim.step();
    expect(logs("warmup-tic").slice(1).every(row => Number(row[5]) === 0), "released warm-up taps do not repeat").toBeTruthy();
    const opposed = simulator(decode(encoded), true);
    const opposedLogs = tag => opposed.logs.filter(row => row[0] === tag);
    for (let host = 0; host < 720 && opposedLogs("Doom physical boards warming").length === 0; host++) opposed.step();
    opposed.step([], new Map(), [23, 19]); // W and S are one opposing, buffered slice.
    opposed.step();
    for (let host = 0; host < 720 && opposedLogs("warmup-tic").length === 0; host++) opposed.step();
    expect(opposedLogs("warmup-tic")[0].slice(1).map(Number), "opposing W/S warm-up taps reach the native command table and cancel").toStrictEqual([0, 0, 0, 0, 1036]);
    const disconnectedTiles = decode(encoded);
    keyboardOrHub(disconnectedTiles, [6, 18, 49, 53]).type = 25;
    const disconnected = simulator(disconnectedTiles, true);
    for (let host = 0; host < warmupHost; host++) disconnected.step();
    disconnected.step([], new Map(), [6, 18, 23]);
    for (let host = 0; host < 720 && !disconnected.logs.some(row => row[0] === "warmup-tic"); host++) disconnected.step();
    const first = disconnected.logs.find(row => row[0] === "warmup-tic");
    expect(first?.slice(1, 5).map(Number), "disconnecting the shared Fire/Use gate suppresses those buffered commands while movement still works").toStrictEqual([0, 25, 0, 0]);
    console.log(`Warm-up preview retained released W/F/R taps until the first playable tic (warm at ${warmupHost}, playable at ${playableHost}).`);
} finally {
    expect(path.relative(temp, realpathSync(scratch))).toMatch(/^fletcher-preview-warmup-[^/\\]+$/);
    rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
