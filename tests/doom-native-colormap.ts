// A physical ROM bank must compare absolute Archive offsets to its end offset.
import { expect } from "bun:test";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { decode, simulator } from "./logic-arrows-simulator.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const cli = path.resolve(root, process.argv[2] ?? "src/Fletcher.Cli/bin/Debug/net11.0/fletcher.dll");
const port = path.join(root, "examples", "doom-engine");
const scratch = mkdtempSync(path.join(os.tmpdir(), "fletcher-colormap-offset-"));
const offset = 96, value = 0x53;

try {
    copyFileSync(path.join(port, "wad-bsp", "native-colormap.flt"), path.join(scratch, "native-colormap.flt"));
    const archive = Buffer.alloc(offset + 1);
    archive[offset] = value;
    writeFileSync(path.join(scratch, "archive.bin"), archive);
    writeFileSync(path.join(scratch, "main.flt"), `package main
const Archive = readFile("archive.bin")
map "Doom native COLORMAP absolute offset" {
    screen at (0, 0) size (1, 1) with { style = "solid", slice = true }
    // Two rows deliberately include one zero-filled padded row after byte 96.
    expand DoomNativeColormapBank(0, 2, ${offset}, ${offset + 1})
    place scriptBlock with { code = "const top = -350, firstRead = 11; let sent = false, start = 0; always(() => { const tick = world.getTick(); if (!sent) { world.setSignal(-2, top, 1); sent = true; start = tick; } const elapsed = tick - start - firstRead; if (elapsed < 0 || (elapsed & 1) !== 0 || elapsed > 2) return; let byte = 0; for (let bit = 0; bit < 8; bit++) if (world.getSignal(2 * bit, top - 17 + 2 * bit) > 0) byte |= 1 << bit; log(\\\"row\\\", elapsed / 2, world.getSignal(16, top - 1) > 0, byte); });" }
}
`);
    const output = path.join(scratch, "map.json");
    const built = spawnSync("dotnet", [cli, "build", path.join(scratch, "main.flt"), "--package-root", port,
        "--asset-root", scratch, "-o", output], { encoding: "utf8" });
    if (built.error) throw built.error;
    expect(built.status, built.stderr || built.stdout).toBe(0);
    const sim = simulator(decode(JSON.parse(readFileSync(output, "utf8")).data), true);
    for (let tick = 0; tick < 32; tick++) sim.step();
    expect(sim.logs.filter(([tag]) => tag === "row")).toStrictEqual([
        ["row", 0, true, value], ["row", 1, true, 0],
    ]);
    console.log("Physical Doom COLORMAP bank preserved an absolute archive offset and padded valid row.");
} finally {
    rmSync(scratch, { recursive: true, force: true });
}
