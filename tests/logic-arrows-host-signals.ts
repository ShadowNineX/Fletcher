// Emit a small, self-checking Level for comparing desktop Logic Arrows signal
// values with the offline simulator. It intentionally uses ordinary signal
// writes, rather than rewriting tiles, so the native tile behavior is exposed.
import { expect } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { decode, destinations, simulator } from "./logic-arrows-simulator.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const cli = path.resolve(root, process.argv[2] ?? "src/Fletcher.Cli/bin/Debug/net11.0/fletcher.dll");
const output = path.resolve(root, process.argv[3] ?? "artifacts/simulator-parity");
const level = path.join(output, "Fletcher Gate Parity.json");
mkdirSync(output, { recursive: true });
const scratch = mkdtempSync(path.join(tmpdir(), "fletcher-gate-parity-"));
const source = path.join(scratch, "probe.flt");

// Logic Arrows 20261112 native capture from installed 04 Gate Trace.
// SHA-256 of the sixteen-row native signature: faf270d3946af6023c56c1a83ac1f498da47a15137292afa3d0b8d73cc9c36a2
const nativeRows = [
    "000300000000000000", "000310000000000000", "100011000300200000", "110301000310010000",
    "114010300312206000", "014301010012010000", "104010003302206000", "110301000310010000",
    "114010300312206000", "014301010012010000", "104010003302206000", "110301000310010000",
    "114010300312206000", "014301010012010000", "104010003302206000", "110301000310010000",
];
const nativeTrace = nativeRows.join(".");

// Each three-column group samples the native device, its forwarding Arrow,
// then the forwarding lamp. Blue arrows and the latch keep their raw values.
const probes = [
    ["merge", -15, 0], ["merge out", -14, 0], ["merge lamp", -13, 0],
    ["not", -15, 5], ["not out", -14, 5], ["not lamp", -13, 5],
    ["and", -15, 10], ["and out", -14, 10], ["and lamp", -13, 10],
    ["xor", -15, 15], ["xor out", -14, 15], ["xor lamp", -13, 15],
    ["blue", -15, 20], ["jump out", -13, 20], ["jump lamp", -12, 20],
    ["latch", -15, 25], ["latch out", -14, 25], ["latch lamp", -13, 25],
];
const drivers = [
    [-16, 0], [-15, 1], [-16, 5], [-16, 10], [-15, 11],
    [-16, 15], [-15, 16], [-15, 14], [-16, 20], [-16, 25],
];

// Logic Arrows 20261112 native capture from "10 Fletcher Routing". Each row
// is the raw right-facing layout; rotations exercise every orientation.
const routingGeometry = [
    [[1, 4, 5, 15, 16, 17, 18, 19, 20, 21, 22, 24, 28, 30], false, [[1, 0]]],
    [[2, 9], false, [[0, -1], [1, 0], [0, 1], [-1, 0]]],
    [[6], false, [[1, 0], [-1, 0]]],
    [[7], false, [[1, 0], [0, 1]]], [[7], true, [[1, 0], [0, -1]]],
    [[8], false, [[1, 0], [0, 1], [0, -1]]], [[10], false, [[2, 0]]],
    [[11], false, [[1, 1]]], [[11], true, [[1, -1]]],
    [[12], false, [[1, 0], [2, 0]]],
    [[13], false, [[2, 0], [0, 1]]], [[13], true, [[2, 0], [0, -1]]],
    [[14], false, [[1, 0], [1, 1]]], [[14], true, [[1, 0], [1, -1]]],
];

function rotate([x, y], turns) {
    for (let i = 0; i < turns; i++) [x, y] = [-y, x];
    return [x, y];
}

function routingGeometryRegression() {
    const receivers = [];
    for (let y = -2; y <= 2; y++) for (let x = -2; x <= 2; x++)
        if (x || y) receivers.push(x + "," + y);
    expect(receivers.length, "all radius-two receiver locations are checked").toBe(24);

    let configurations = 0, receiverChecks = 0;
    for (const [types, flip, rightFacing] of routingGeometry) for (const type of types) for (let rotation = 0; rotation < 4; rotation++) {
        const turns = (rotation + 3) % 4; // right-facing baseline to this rotation
        const expected = new Set(rightFacing.map(offset => rotate(offset, turns).join(",")));
        const actual = new Set(destinations({ x: 0, y: 0, type, rotation, flip }).map(point => point));
        for (const receiver of receivers) {
            expect(actual.has(receiver), `native routing t${type} r${rotation}${flip ? " flipped" : ""} at ${receiver}`).toBe(expected.has(receiver));
            receiverChecks++;
        }
        configurations++;
    }
    expect(configurations, "all live-verified routing configurations").toBe(112);
    expect(receiverChecks, "each configuration checks all receiver locations").toBe(112 * 24);
}

function controller(expected) {
    return `const probes = ${JSON.stringify(probes)};
const drivers = ${JSON.stringify(drivers)};
const expected = ${JSON.stringify(expected)};
onStart(() => game.focusCamera(-22, -5, -7, 30));
always(() => {
    if (state.done) return;
    const tick = world.getTick();
    if (state.firstTick === undefined) state.firstTick = tick;
    const sample = state.samples ?? 0;
    const values = probes.map(([, x, y]) => world.getSignal(x, y) ?? 0);
    const row = values.map(value => Number(value).toString(36)).join("");
    state.trace = (state.trace ? state.trace + "." : "") + row;
    state.samples = sample + 1;
    // Sampling comes first. These writes are therefore the next physical
    // phase, matching the offline simulator's host observation ordering.
    const phase = sample & 3;
    const low = phase & 1;
    const high = phase >> 1;
    const third = phase === 3 ? 1 : 0;
    const drive = [low, high, low, low, high, low, high, third, low, high];
    for (let i = 0; i < drivers.length; i++) world.setSignal(drivers[i][0], drivers[i][1], drive[i]);
    if (sample !== 15) return;
    const actual = state.trace;
    const rows = actual.split(".");
    const wanted = expected.split(".");
    let first = "";
    let firstSample = -1;
    for (let i = 0; i < rows.length; i++) if (rows[i] !== wanted[i]) {
        firstSample = i;
        first = "sample " + i + " expected " + wanted[i] + " got " + rows[i];
        break;
    }
    const tickRange = state.firstTick === 1 && tick === 16;
    const pass = !!expected && !first && rows.length === 16 && tickRange;
    const lanes = probes.map(([name], index) => name + ":" + rows.map(row => row[index] ?? "?").join("")).join(" ");
    const matrix = [(pass ? "PASS" : "FAIL at " + firstSample) + " n=" + rows.length +
        " host=" + state.firstTick + ".." + tick];
    for (let i = 0; i < rows.length; i += 2)
        matrix.push(String(i).padStart(2, "0") + " " + rows[i] + "  " + String(i + 1).padStart(2, "0") + " " + rows[i + 1]);
    globalState.fletcherSignalTrace = { samples: rows.length, actual, expected, pass, first, lanes, tickRange,
        firstHostTick: state.firstTick, lastHostTick: tick, matrix };
    globalState.fletcherSignalTraceSignature = actual;
    state.done = true;
    if (typeof showText === "function") showText(matrix.join("\\n"));
    log("signal-trace", pass, actual, expected, first, rows.length, lanes, state.firstTick, tick);
});`;
}

function fixture() {
    return `map "Fletcher Gate Parity" {
    // Two ordinary arrows converge here; this is the native merge case.
    place arrow at (-16, 0) facing right
    place arrow at (-15, 1) facing up
    place arrow at (-15, 0) facing right
    place arrow at (-14, 0) facing right
    place forwardingLamp at (-13, 0) facing right with { color = "green", bright = true }

    place arrow at (-16, 5) facing right
    place not at (-15, 5) facing right
    place arrow at (-14, 5) facing right
    place forwardingLamp at (-13, 5) facing right with { color = "red", bright = true }

    place arrow at (-16, 10) facing right
    place arrow at (-15, 11) facing up
    place and at (-15, 10) facing right
    place arrow at (-14, 10) facing right
    place forwardingLamp at (-13, 10) facing right with { color = "yellow", bright = true }

    // Three simultaneous inputs distinguish native XOR's odd-count rule.
    place arrow at (-16, 15) facing right
    place arrow at (-15, 16) facing up
    place arrow at (-15, 14) facing down
    place xor at (-15, 15) facing right
    place arrow at (-14, 15) facing right
    place forwardingLamp at (-13, 15) facing right with { color = "blue", bright = true }

    place arrow at (-16, 20) facing right
    place blueArrow at (-15, 20) facing right
    place arrow at (-13, 20) facing right
    place forwardingLamp at (-12, 20) facing right with { color = "purple", bright = true }

    place arrow at (-16, 25) facing right
    place latch at (-15, 25) facing right
    place arrow at (-14, 25) facing right
    place forwardingLamp at (-13, 25) facing right with { color = "orange", bright = true }

    place scriptBlock at (-22, -4) with { code = ${JSON.stringify(controller(nativeTrace))} }
}
`;
}

function build() {
    writeFileSync(source, fixture());
    const result = spawnSync("dotnet", [cli, "build", source, "-o", level], {
        cwd: root, encoding: "utf8", timeout: 30_000,
        env: { ...process.env, DOTNET_CLI_TELEMETRY_OPTOUT: "1" },
    });
    if (result.error) throw result.error;
    expect(result.status, result.stderr || result.stdout).toBe(0);
    const json = JSON.parse(readFileSync(level, "utf8"));
    expect(json.name).toBe("Fletcher Gate Parity");
    expect(json.map_type).toBe("Level");
    return decode(json.data);
}

function trace(tiles) {
    const board = simulator(tiles);
    for (let tick = 0; tick < 20 && board.logs.length === 0; tick++) board.step();
    const row = board.logs.find(([label]) => label === "signal-trace");
    expect(row, "the automatic signal controller completed after 16 samples").toBeTruthy();
    return row;
}

try {
    routingGeometryRegression();
    const tiles = build();
    const actual = trace(tiles);
    expect(actual.slice(0, 6)).toStrictEqual(["signal-trace", true, nativeTrace, nativeTrace, "", 16]);
    expect(actual[6], "the log includes a raw per-tile blue-arrow lane trace").toMatch(/blue:[0-9a-z]{16}/);
    expect(actual.slice(7), "first and last native callback ticks").toStrictEqual([1, 16]);

    for (const type of [1, 10, 15, 16, 17, 18, 28, 33])
        expect(tiles.some(tile => tile.type === type), "fixture contains native tile type " + type).toBeTruthy();
    console.log(`${level} — native 20261112 signal capture matched.`);
} finally {
    rmSync(scratch, { recursive: true, force: true });
}
