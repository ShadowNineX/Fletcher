import { expect } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { decode, simulator } from "./logic-arrows-simulator.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const cli = path.resolve(root, process.argv[2] ?? "src/Fletcher.Cli/bin/Debug/net11.0/fletcher.dll");
const source = path.join(root, "examples", "doom-engine", "sector-strobe", "main.flt");
const scratch = mkdtempSync(path.join(os.tmpdir(), "fletcher-doom-strobe-"));
const loweringCases = [
    ...[0, 1].flatMap(first => [0, 1].flatMap(second => Array.from({ length: 4 }, (_, select) => [first, second, select]))),
];

function position(report, name) {
    const match = new RegExp("^" + name + "  .*? at \\((-?\\d+), (-?\\d+)\\)", "m").exec(report);
    expect(match, `missing ${name} position`).toBeTruthy();
    return { x: Number(match[1]), y: Number(match[2]) };
}

function routeTicks(report, name) {
    const match = new RegExp("^" + name + "  circuit.*?(\\d+) route ticks$", "m").exec(report);
    expect(match, `missing ${name} route latency`).toBeTruthy();
    return Number(match[1]);
}

function nativeColor(tile) {
    if (tile.type >= 10 && tile.type <= 14) return 2;
    if (tile.type >= 15 && tile.type <= 19) return 3;
    if ([20, 21, 24].includes(tile.type)) return 5;
    if (tile.type === 28) return tile.extra & 15;
    return 1;
}

function driveBus(scene, held, port, width, value) {
    for (let lane = 0; lane < width; lane++) {
        const point = { x: port.x + 1, y: port.y + lane * 8 };
        held.set(`${point.x},${point.y}`, (value >> lane) & 1 ? nativeColor(scene.tileAt(point)) : 0);
    }
}

function readBus(scene, lanes) {
    return lanes.reduce((value, lane, bit) => value | (scene.value(lane) > 0 ? 1 << bit : 0), 0);
}

// Linux Doom's T_StrobeFlash decrements first; only its zero transition
// swaps brightness and reloads STROBEBRIGHT, FASTDARK, or SLOWDARK.
function nativeStep(count, bright, slow) {
    const next = (count - 1) & 63;
    if (next !== 0) return next | (bright ? 64 : 0);
    return bright ? (slow ? 35 : 15) : 69;
}

try {
    const output = path.join(scratch, "map.json");
    const built = spawnSync("dotnet", [cli, "build", source, "--package-root", path.join(root, "examples", "doom-engine"),
        "-o", output, "--explain"], { encoding: "utf8" });
    if (built.error) throw built.error;
    expect(built.status, built.stderr || built.stdout).toBe(0);
    const tiles = decode(JSON.parse(readFileSync(output, "utf8")).data);
    expect(tiles.some(tile => tile.payload), "the strobe board has no Script Blocks").toBe(false);
    const count = position(built.stdout, "input count"), bright = position(built.stdout, "input bright"), slow = position(built.stdout, "input slow");
    const transition = position(built.stdout, "transition"), latency = routeTicks(built.stdout, "transition");
    const outputLanes = tiles.filter(tile => tile.type === 27 && tile.y === transition.y && tile.x >= transition.x)
        .sort((left, right) => left.x - right.x).slice(0, 7);
    expect(outputLanes.length, "physical strobe has seven output lamps").toBe(7);
    const strobeCases = [];
    for (let value = 0; value < 256; value++) strobeCases.push([value >> 2, Boolean(value & 2), Boolean(value & 1)]);
    const strobe = simulator(tiles);
    for (let tick = 0; tick < latency + strobeCases.length; tick++) {
        const held = new Map();
        if (tick < strobeCases.length) {
            const [countValue, brightValue, slowValue] = strobeCases[tick];
            driveBus(strobe, held, count, 6, countValue);
            driveBus(strobe, held, bright, 1, Number(brightValue));
            driveBus(strobe, held, slow, 1, Number(slowValue));
        }
        strobe.step([], held);
        const index = tick - latency;
        if (index >= 0 && index < strobeCases.length) {
            const expected = nativeStep(...strobeCases[index]);
            expect(readBus(strobe, outputLanes), `physical strobe input ${index}`).toBe(expected);
        }
    }

    writeFileSync(path.join(scratch, "lowering.flt"), `package main
type Cell struct { Value bits<3> }
type Pair struct {
    Left Cell
    Right Cell
}
func lowered(first bit, second bit, select bits<2>) bits<4> {
    pair := Pair{Left: Cell{Value: 1}, Right: Cell{Value: 2}}
    pair.Left.Value, pair.Right.Value, pair.Left.Value = pair.Right.Value, pair.Left.Value, 6
    if first {
        for range 2 {
            if second { return bits<4>(pair.Left.Value) }
            pair.Right.Value = pair.Right.Value + 1
        }
    }
    switch select {
    case 0: return bits<4>(pair.Left.Value + pair.Right.Value)
    case 1:
        if second { return 9 }
        return 8
    default: return bits<4>(pair.Right.Value)
    }
}
map "Native lowering branches" {
    input first bit
    input second bit
    input select bits<2>
    output result bits<4> = lowered(first, second, select)
}
`);
    const loweredOutput = path.join(scratch, "lowering.json");
    const scriptDirectory = path.join(scratch, "script-reference");
    mkdirSync(scriptDirectory);
    const scriptLowering = path.join(scriptDirectory, "main.flt");
    writeFileSync(scriptLowering, readFileSync(path.join(scratch, "lowering.flt"), "utf8").replace(/map "Native lowering branches" \{[\s\S]*$/, `map "Script lowering reference" {
    tick { log(${loweringCases.map(([first, second, select]) => `lowered(${Boolean(first)}, ${Boolean(second)}, ${select})`).join(", ")}) }
}
`));
    const scriptedOutput = path.join(scriptDirectory, "map.json");
    const scripted = spawnSync("dotnet", [cli, "build", scriptLowering, "-o", scriptedOutput], { encoding: "utf8" });
    if (scripted.error) throw scripted.error;
    expect(scripted.status, scripted.stderr || scripted.stdout).toBe(0);
    const scriptedScene = simulator(decode(JSON.parse(readFileSync(scriptedOutput, "utf8")).data));
    scriptedScene.step();
    const scriptReference = scriptedScene.logs[0];
    expect(scriptReference?.length, "script backend establishes all nested early-return references").toBe(loweringCases.length);
    expect(scriptReference[0], "the overlapping Left write keeps the final value 6 while Right receives the original Left value").toBe(7);
    const lowered = spawnSync("dotnet", [cli, "build", path.join(scratch, "lowering.flt"), "-o", loweredOutput, "--explain"], { encoding: "utf8" });
    if (lowered.error) throw lowered.error;
    expect(lowered.status, lowered.stderr || lowered.stdout).toBe(0);
    expect(lowered.stdout).toMatch(/native gates/);
    const loweredTiles = decode(JSON.parse(readFileSync(loweredOutput, "utf8")).data);
    expect(loweredTiles.some(tile => tile.payload), "nested native lowering remains script-free").toBe(false);
    const inputs = [position(lowered.stdout, "input first"), position(lowered.stdout, "input second"), position(lowered.stdout, "input select")];
    const loweredLanes = loweredTiles.filter(tile => tile.type === 27).sort((left, right) => left.x - right.x);
    const loweredLatency = routeTicks(lowered.stdout, "result");
    const loweredModel = simulator(loweredTiles);
    for (let tick = 0; tick < loweredLatency + loweringCases.length; tick++) {
        const held = new Map();
        if (tick < loweringCases.length) {
            const [firstBit, secondBit, select] = loweringCases[tick];
            driveBus(loweredModel, held, inputs[0], 1, firstBit);
            driveBus(loweredModel, held, inputs[1], 1, secondBit);
            driveBus(loweredModel, held, inputs[2], 2, select);
        }
        loweredModel.step([], held);
        const index = tick - loweredLatency;
        if (index >= 0 && index < loweringCases.length)
            expect(readBus(loweredModel, loweredLanes), `native nested/parallel/return ${loweringCases[index].join("/")}`).toBe(scriptReference[index]);
    }
    console.log(`Physical Doom strobe matched 256 pipelined inputs at ${latency} route ticks; native nested lowering matched its script reference.`);
} finally {
    rmSync(scratch, { recursive: true, force: true });
}
