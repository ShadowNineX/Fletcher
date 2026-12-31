import { expect } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { decode, simulator } from "./logic-arrows-simulator.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const cli = path.resolve(root, process.argv[2] ?? "src/Fletcher.Cli/bin/Debug/net11.0/fletcher.dll");
const temp = realpathSync(os.tmpdir());
const scratch = mkdtempSync(path.join(temp, "fletcher-rgb-presenter-"));

try {
    const source = path.join(scratch, "main.flt");
    const output = path.join(scratch, "map.json");
    writeFileSync(source, `
map "RGB presenter" {
    screen at (0, 0) size (3, 2) with { style = "rgb", slice = true, hold = true }
    tick {
        if currentTick() == 0 { pixel(0, 0, true, color.Red) }
        if currentTick() == 1 { pixel(1, 0, true, color.Red) }
        if currentTick() == 2 { pixel(2, 1, true, color.Blue) }
    }
}
`);
    const built = spawnSync("dotnet", [cli, "build", source, "-o", output], {
        cwd: root, encoding: "utf8", timeout: 30_000, env: { ...process.env, DOTNET_CLI_TELEMETRY_OPTOUT: "1" },
    });
    if (built.error) throw built.error;
    expect(built.status, built.stderr || built.stdout).toBe(0);

    const tiles = decode(JSON.parse(readFileSync(output, "utf8")).data);
    expect(tiles.filter(tile => tile.type === 25).length, "the RGB presenter reserves four wall tiles per logical pixel").toBe(24);
    const scene = simulator(tiles);
    const writes = [];
    let previous = 0;
    for (let step = 0; step < 6; step++) {
        scene.step();
        writes.push(scene.tileWrites - previous);
        previous = scene.tileWrites;
    }
    expect(writes, "a moving RGB pixel repaints only the changed packed subpixels").toStrictEqual([4, 8, 8, 0, 0, 0]);
    expect(scene.tileAt({ x: 4, y: 3 }).extra, "the final RGB pixel preserves its blue wall component").toBe(2);
    writeFileSync(source, `map "RGB screen rewind" {
    screen at (0, 0) size (4, 2) with { style = "rgb", slice = true, hold = true }
    tick {
        if currentTick() == 0 { pixel(0, 1, true, color.Red) }
        if currentTick() == 1 { preserveScreen(1, 1); pixel(1, 0, true, color.Blue) }
        if currentTick() == 2 { pixel(3, 1, true, color.Yellow) }
    }
}`);
    const even = spawnSync("dotnet", [cli, "build", source, "-o", output], {
        cwd: root, encoding: "utf8", timeout: 30_000, env: { ...process.env, DOTNET_CLI_TELEMETRY_OPTOUT: "1" },
    });
    expect(even.status, even.error?.message ?? even.stderr).toBe(0);
    const board = simulator(decode(JSON.parse(readFileSync(output, "utf8")).data));
    const walls = Array.from({length: 32}, (_, i) => ({x: i % 8, y: Math.floor(i / 8)}));
    const colors = () => walls.map(p => board.tileAt(p).extra);
    board.step();
    const first = colors(), checkpoint = board.roundTripScriptState();
    board.step();
    const second = colors();
    expect(board.tileAt({x: 0, y: 2}).extra, "preserveScreen retains the red row").toBe(1);
    expect(board.tileAt({x: 2, y: 0}).extra, "blue draws over the cleared row").toBe(2);
    board.step();
    expect(board.tileAt({x: 6, y: 2}).extra, "the newer frame differs from the checkpoint").toBe(3);
    board.roundTripScriptState(checkpoint);
    walls.forEach((point, i) => { board.tileAt(point).extra = first[i]; });
    board.setTick(2);
    const beforeReplay = board.tileWrites;
    board.step();
    expect(colors(), "resuming reuses the saved frame after a rewind").toStrictEqual(second);
    expect(board.tileWrites - beforeReplay, "only the blue pixel needs repainting after restore").toBe(4);
    console.log("RGB moving frames, preserved rows, and rewind matched every physical wall color.");
} finally {
    expect(path.relative(temp, realpathSync(scratch))).toMatch(/^fletcher-rgb-presenter-[^/\\]+$/);
    rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
