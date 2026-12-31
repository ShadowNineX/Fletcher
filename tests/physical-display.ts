import { expect } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { decode, simulator } from "./logic-arrows-simulator.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const cli = path.resolve(root, process.argv[2] ?? "src/Fletcher.Cli/bin/Debug/net11.0/fletcher.dll");
const scratch = mkdtempSync(path.join(tmpdir(), "fletcher-physical-display-"));
try {
    const source = path.join(scratch, "display.flt"), output = path.join(scratch, "display.json");
    writeFileSync(source, `map "Physical display" {
    screen at (0, 0) size (1, 1) with { style = "arrows", hold = true, slice = true, scale = 4 }
    tick {
        if currentTick() == 0 { pixel(0, 0, true, color.Red) }
        if currentTick() == 1 { pixel(0, 0, true, color.Blue) }
        if currentTick() == 2 { pixel(0, 0, true, color.White) }
        if currentTick() == 7 { pixel(0, 0, false) }
    }
}`);
    const built = spawnSync("dotnet", [cli, "build", source, "-o", output], { cwd: root, encoding: "utf8", timeout: 15_000,
        env: { ...process.env, DOTNET_CLI_TELEMETRY_OPTOUT: "1" } });
    if (built.error) throw built.error;
    expect(built.status, built.stderr).toBe(0);
    const tiles = decode(JSON.parse(readFileSync(output, "utf8")).data);
    expect(tiles.filter(tile => tile.type !== 33).length, "one physical pixel uses four rows of four tiles").toBe(16);
    const board = simulator(tiles);
    const lamps = Array.from({ length: 4 }, (_, x) => ({ x, y: 3 }));
    for (const mask of [0, 0, 0, 1, 2, 15, 15, 15, 15, 15, 0, 0]) {
        board.step();
        expect(lamps.map((point, index) => board.value(point)), "physical lamps retain each consecutive frame after the three-stage path").toStrictEqual([1, 2, 4, 3].map((color, index) => (mask >> index) & 1 ? color : 0));
    }
    console.log("Physical arrows display retains consecutive colors through the three-stage lamp path.");
} finally {
    rmSync(scratch, { recursive: true, force: true });
}
