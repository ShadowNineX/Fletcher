import { expect } from "bun:test";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { decode, simulator } from "./logic-arrows-simulator.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const { values, positionals } = parseArgs({ options: { upstream: { type: "string" } }, allowPositionals: true });
const cli = path.resolve(root, positionals[0] ?? "src/Fletcher.Cli/bin/Debug/net11.0/fletcher.dll");
const port = path.join(root, "examples", "doom-engine");
const upstream = path.join(path.resolve(values.upstream ?? path.join(root, "artifacts", "doom-upstream",
    "DOOM-a77dfb96cb91780ca334d0d4cfd86957558007e0", "linuxdoom-1.10")), "m_random.c");
if (!existsSync(upstream))
    throw new Error("Pass --upstream with the local Linux Doom 1.10 source directory containing m_random.c.");

const cSource = readFileSync(upstream, "utf8");
const cInitializer = /rndtable\s*\[\s*256\s*\]\s*=\s*\{([\s\S]*?)\};/.exec(cSource)?.[1] ?? "";
const cTable = [...cInitializer.matchAll(/\b\d+\b/g)].map(match => Number(match[0]));
expect(cTable.length, "expected Linux Doom's 256-entry rndtable").toBe(256);

const scratch = mkdtempSync(path.join(os.tmpdir(), "fletcher-doom-random-rom-"));
try {
    copyFileSync(path.join(port, "wad-bsp", "native-random-table.flt"), path.join(scratch, "native-random-table.flt"));
    writeFileSync(path.join(scratch, "main.flt"), `package main
map "Doom native random ROM" {
    screen at (0, 0) size (1, 1) with { style = "solid", slice = true }
    expand DoomRandomBoard()
    place scriptBlock with { code = "let shown = false; always(() => { const table = globalState.doomRandomTable; if (!shown && Array.isArray(table?.bytes)) { log('table', ...table.bytes); shown = true; } });" }
}
`);
    const output = path.join(scratch, "map.json");
    const built = spawnSync("dotnet", [cli, "build", path.join(scratch, "main.flt"), "--package-root", port,
        "--asset-root", scratch, "-o", output], { encoding: "utf8" });
    if (built.error) throw built.error;
    expect(built.status, built.stderr || built.stdout).toBe(0);
    const tiles = decode(JSON.parse(readFileSync(output, "utf8")).data);

    const readTable = board => {
        for (let tick = 0; tick < 40; tick++) board.step();
        const row = board.logs.find(([tag]) => tag === "table");
        expect(row, "physical ROM did not publish a table").toBeTruthy();
        return row.slice(1);
    };
    expect(readTable(simulator(tiles, true))).toStrictEqual(cTable);

    // Bank zero, row one, bit three is the physical splitter that contributes
    // the 0x08 in rndtable[1]. Disconnecting it must prevent this board from
    // publishing a snapshot; no software table is manufactured in the test.
    const disconnected = structuredClone(tiles);
    const dataBit = disconnected.find(tile => tile.x === -2094 && tile.y === -598);
    expect({ type: dataBit?.type, rotation: dataBit?.rotation, flip: dataBit?.flip }).toStrictEqual({ type: 13, rotation: 1, flip: true });
    dataBit.type = 10;
    const broken = simulator(disconnected, true);
    for (let tick = 0; tick < 40; tick++) broken.step();
    expect(broken.logs.some(([tag]) => tag === "table")).toBe(false);
    console.log("Physical Doom RNG ROM matched Linux Doom's rndtable; disconnecting its row-one gate prevented publication.");
} finally {
    rmSync(scratch, { recursive: true, force: true });
}
