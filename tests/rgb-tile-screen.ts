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
const scratch = mkdtempSync(path.join(temp, "fletcher-rgb-tiles-"));

try {
    const source = path.join(scratch, "main.flt");
    const output = path.join(scratch, "map.json");
    writeFileSync(source, `
map "RGB tile screen" {
    screen at (0, 0) size (2, 2) with { style = "rgb-tiles", hold = true }
    tick {
        var shades [256]bits<24>
        shades[1], shades[2], shades[3], shades[4] = 0x101010, 0xff0000, 0x202020, 0x0000ff
        screenPalette(shades)
        pixel(1, 0, true, color.White, 2)
        pixel(0, 1, true, color.White, 3)
        pixel(1, 1, true, color.White, 4)
        if currentTick() < 3 || (currentTick() >= 5 && currentTick() < 7) {
            pixel(0, 0, true, color.White, 1)
        } else if currentTick() < 5 {
            pixel(0, 0, true, color.White, 2)
        } else if currentTick() < 12 {
            pixel(0, 0, true, color.White, 3)
        } else {
            pixel(0, 0, true, color.White, 0)
        }
    }
}
`);
    const built = spawnSync("dotnet", [cli, "build", source, "-o", output], {
        cwd: root, encoding: "utf8", timeout: 30_000, env: { ...process.env, DOTNET_CLI_TELEMETRY_OPTOUT: "1" },
    });
    if (built.error) throw built.error;
    expect(built.status, built.stderr || built.stdout).toBe(0);

    const scene = simulator(decode(JSON.parse(readFileSync(output, "utf8")).data));
    const cell = (column, row) => Array.from({ length: 9 }, (_, tile) => ({
        x: 3 * column + tile % 3, y: 3 * row + Math.floor(tile / 3),
    }));
    const types = (column, row) => cell(column, row).map(point => scene.tileAt(point).type);
    const extras = (column, row) => cell(column, row).map(point => scene.tileAt(point).extra);
    const redPair = (column, row) => [{ x: 3 * column, y: 3 * row }, { x: 3 * column + 1, y: 3 * row }];
    const walls = Array(9).fill(25);
    const lamps = [28, 28, 28, 28, 25, 28, 28, 28, 28];

    expect(types(0, 0), "the unloaded screen starts as a flat wall rather than a grid of lamp symbols").toStrictEqual(walls);
    expect(extras(0, 0), "the unloaded wall is black").toStrictEqual(Array(9).fill(7));

    scene.step(); // logical tick 1: dark neutral
    expect(types(0, 0), "dark neutral starts as a complete 3x3 wall cell").toStrictEqual(walls);
    expect(types(0, 1), "the independent gray cell is a complete 3x3 wall cell").toStrictEqual(walls);
    expect(types(1, 0), "bright red allocates all four self-holding lamp pairs").toStrictEqual(lamps);
    expect(types(1, 1), "the independent blue cell allocates its own lamp pairs").toStrictEqual(lamps);
    expect(extras(0, 0).every(color => color >= 0 && color <= 7), "wall ramp uses native tint IDs").toBeTruthy();

    scene.step(); // logical tick 2: seed and settle the static lamps
    expect(redPair(1, 0).every(point => scene.value(point) > 0), "the static red pair is physically lit after one update").toBeTruthy();
    expect(cell(1, 1).some(point => scene.value(point) > 0), "the independent blue cell has a physically active lamp lane").toBeTruthy();
    const staticTypes = types(1, 0), staticExtras = extras(1, 0), writesAtDark = scene.tileWrites;

    scene.step(); // logical tick 3: transition only the upper-left cell to red lamps
    expect(types(0, 0), "bright saturated red retypes the whole upper-left cell into lamps").toStrictEqual(lamps);
    expect(types(1, 0), "a neighboring red pixel is not reconfigured").toStrictEqual(staticTypes);
    expect(extras(1, 0), "a neighboring red pixel keeps its terminal colors").toStrictEqual(staticExtras);

    scene.step(); // logical tick 4: red settles
    expect(redPair(0, 0).every(point => scene.value(point) > 0), "the transitioned red pixel seeds an actual red lamp pair").toBeTruthy();
    expect(extras(0, 0), "restoring a lamp pair reproduces its exact brightness at both ends").toStrictEqual(extras(1, 0));
    expect(redPair(1, 0).every(point => scene.value(point) > 0), "adjacent red pairs remain independently held").toBeTruthy();
    const writesAtRed = scene.tileWrites;

    scene.step(); // logical tick 5: return only upper-left to dark walls
    expect(types(0, 0), "dark transition restores all nine physical wall tiles").toStrictEqual(walls);
    expect(types(1, 0), "darkening one pixel does not tear down its neighbor").toStrictEqual(staticTypes);
    expect(types(0, 1), "the separate gray line never receives lamp terminals").toStrictEqual(walls);

    const writesBeforeStableDark = scene.tileWrites;
    scene.step(); // logical tick 6: stable dark
    expect(scene.tileWrites, "stable dark frame completes without incidental writes").toBe(writesBeforeStableDark);
    expect(scene.tileWrites >= writesAtRed && writesAtRed >= writesAtDark, "reconfiguration writes occur only on phase changes").toBeTruthy();

    scene.step(); // logical tick 7: another gray ramp
    expect(types(0, 0), "another neutral shade remains a nine-wall ramp").toStrictEqual(walls);
    const grayRamp = extras(0, 0);
    expect(grayRamp.every(color => color === 0 || color === 7), "neutral gray mixes only native white and black walls").toBeTruthy();
    const writesAtGray = scene.tileWrites;

    scene.step(); // logical tick 8: held gray
    expect(scene.tileWrites, "a held image does not repeatedly reconfigure physical tiles").toBe(writesAtGray);
    const checkpoint = scene.roundTripScriptState();
    const frame = { types: types(0, 0), extras: extras(0, 0) };
    scene.step(); // logical tick 9: same held gray after the checkpoint
    expect({ types: types(0, 0), extras: extras(0, 0) }, "the held gray frame is stable before replay").toStrictEqual(frame);
    scene.roundTripScriptState(checkpoint);
    scene.setTick(9);
    const writesBeforeReplay = scene.tileWrites;
    scene.step();
    expect({ types: types(0, 0), extras: extras(0, 0) }, "host state replay retains the physical gray frame").toStrictEqual(frame);
    expect(scene.tileWrites, "replaying an unchanged saved frame emits no stale reconfiguration").toBe(writesBeforeReplay);
    for (let tick = 0; tick < 4; tick++) scene.step();
    expect(types(0, 0), "palette index zero can display true black on the first palette").toStrictEqual(walls);
    expect(extras(0, 0), "every subpixel of indexed black is a native black wall").toStrictEqual(Array(9).fill(7));

    console.log("RGB tile screen switched wall ramps and self-holding lamp pairs without cross-talk or stale writes.");
} finally {
    expect(path.relative(temp, realpathSync(scratch))).toMatch(/^fletcher-rgb-tiles-[^/\\]+$/);
    rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
