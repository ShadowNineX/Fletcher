// Replay the installed game's physical-tile traces in the simulator and build
// a map that displays the same observations on the desktop host.
import { expect } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { decode, simulator } from "./logic-arrows-simulator.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const cli = path.resolve(root, process.argv[2] ?? "src/Fletcher.Cli/bin/Debug/net11.0/fletcher.dll");
const output = path.resolve(root, process.argv[3] ?? "artifacts/simulator-parity");
const level = path.join(output, "Fletcher State Parity.json");
mkdirSync(output, { recursive: true });

const components = [
    ["delay", 8, 0], ["detector", 8, 2], ["latch", 8, 4], ["toggle", 8, 6], ["randomizer", 8, 8],
];

// A pulse is sampled at its four immediate real Arrow receivers and at the
// lamps they subsequently drive. The observer is a separate Script Block.
const drives = components.map(([, x, y]) => [x - 1, y]).concat([[-8, 10], [-8, 12]]);
const rows = [
    ...components.map(([name, x, y]) => [name, [[x - 1, y], [x, y], [x + 1, y], [x + 2, y]]]),
    ["pulse NSEW", [[-2, -1], [-1, 0], [-2, 1], [-3, 0]]],
    ["pulse lamps", [[-2, -2], [0, 0], [-2, 2], [-4, 0]]],
    ["red 1..6", [[-8, 10], [-7, 10], [-6, 10], [-5, 10]]],
    ["blue 1..6", [[-8, 12], [-7, 12], [-5, 12], [-4, 12]]],
];
// Captured on Logic Arrows 20261112. The randomizer is deliberately absent:
// this fixture records it, but a single run is not a stable oracle.
const nativeExpected = {
    delay: ["0000000000000000", "0210000000000000", "0001000000000000", "0000000000000000"],
    detector: ["0000000000000000", "0111010101000000", "0011101010100000", "0000000000000000"],
    latch: ["0000000000000000", "0000000000000000", "0000000000000000", "0000000000000000"],
    toggle: ["0000000000000000", "0333333333333333", "0011111111111111", "0000000000000000"],
    "pulse NSEW": ["0100000000000000", "0100000000000000", "0100000000000000", "0100000000000000"],
    "pulse lamps": ["0000000000000000", "0000000000000000", "0000000000000000", "0000000000000000"],
    "red 1..6": ["0000000000000000", "0100000000000000", "0010000000000000", "0000000000000000"],
    "blue 1..6": ["0000000000000000", "0200000000000000", "0010000000000000", "0000000000000000"],
};
for (const lanes of Object.values(nativeExpected)) expect(lanes.every(lane => /^\d{16}$/.test(lane))).toBeTruthy();

const observer = `const schedule = [1, 2, 3, 0, 4, 0, 5, 0, 6, 0, 0, 0, 0, 0, 0, 0];
const rows = ${JSON.stringify(rows)};
const drives = ${JSON.stringify(drives)};
const raw = ([x, y]) => String(world.getSignal(x, y));
const trace = rows.map(row => row[1].map(() => ""));
let tick = 0, done = false;
always(() => {
    if (done) return;
    // Callbacks run after the host's native propagation. Record that state
    // before driving the deterministic value for the following native step.
    for (let row = 0; row < rows.length; row++)
        for (let lane = 0; lane < rows[row][1].length; lane++)
            trace[row][lane] += raw(rows[row][1][lane]);
    const value = schedule[tick] ?? 0;
    for (const [x, y] of drives) world.setSignal(x, y, value);
    if (tick === 15) {
        const output = "State capture t0..15 (sample then drive)\\n" + rows.map((row, index) => row[0] + ":" + trace[index].join("/")).join("\\n");
        log(output);
        if (typeof showText === "function") showText(output);
        done = true;
        return;
    }
    tick++;
});`;

const place = (kind, x, y, facing = "right", options = "") => `    place ${kind} at (${x}, ${y}) facing ${facing}${options}`;
const source = [
    ...components.flatMap(([kind, x, y]) => [place("arrow", x - 1, y), place(kind, x, y), place("arrow", x + 1, y), place("lamp", x + 2, y)]),
    place("pulseGenerator", -2, 0, "up"), place("arrow", -2, -1, "up"), place("lamp", -2, -2),
    place("arrow", -1, 0), place("lamp", 0, 0), place("arrow", -2, 1, "down"), place("lamp", -2, 2), place("arrow", -3, 0, "left"), place("lamp", -4, 0),
    ...[-8, -7, -6].map(x => place("arrow", x, 10)), place("lamp", -5, 10),
    place("arrow", -8, 12), place("blueArrow", -7, 12), place("arrow", -5, 12), place("lamp", -4, 12),
    place("scriptBlock", -16, -8, "right", ` with { code = ${JSON.stringify(observer)} }`),
].join("\n");
const scratch = mkdtempSync(path.join(tmpdir(), "fletcher-host-state-"));
try {
    const input = path.join(scratch, "state-capture.flt"), built = path.join(scratch, "state-capture.json");
    writeFileSync(input, `map "Fletcher State Parity" {\n${source}\n}\n`);
    const result = spawnSync("dotnet", [cli, "build", input, "-o", built], {
        cwd: root, encoding: "utf8", timeout: 30_000, env: { ...process.env, DOTNET_CLI_TELEMETRY_OPTOUT: "1" },
    });
    if (result.error) throw result.error;
    expect(result.status, result.stderr || result.stdout).toBe(0);
    const generated = readFileSync(built, "utf8");
    const decoded = decode(JSON.parse(generated).data);
    writeFileSync(level, generated);
    for (const type of [4, 5, 9, 18, 19, 20]) expect(decoded.filter(tile => tile.type === type).length).toBe(1);
    expect(decoded.filter(tile => tile.type === 1 && [[-2, -1], [-1, 0], [-2, 1], [-3, 0]].some(([x, y]) => tile.x === x && tile.y === y)).length, "pulse has four physical Arrow receivers").toBe(4);
    const model = simulator(decoded);
    for (let tick = 0; tick < 16; tick++) model.step();
    expect(model.logs.length, "observer emits one completed trace").toBe(1);
    expect(model.logs[0][0]).toMatch(/^State capture t0\.\.15 \(sample then drive\)\n/);
    expect(model.logs[0][0].split("\n").every(line => line.length < 85), "trace fits the game window").toBeTruthy();
    const simulated = Object.fromEntries(rows.flatMap(([name], index) => name === "randomizer" ? [] : [[
        name, model.logs[0][0].split("\n")[index + 1].slice(name.length + 1).split("/"),
    ]]));
    expect(simulated, "offline simulator matches the captured Logic Arrows state table").toStrictEqual(nativeExpected);
    console.log(`${level} — ${decoded.length} tiles; run in Logic Arrows and copy the single State trace window.`);
} finally {
    rmSync(scratch, { recursive: true, force: true });
}
