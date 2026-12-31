// Build two asset-free Levels. Each times the same 124-bit audio output bus
// and checks the forwarding arrows and Doom-configured lamps on every sampled tick.
import { expect } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { decode, simulator } from "./logic-arrows-simulator.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const output = path.resolve(root, process.argv[2] ?? "artifacts/output-bridge-bench");
const cli = path.join(root, "src/Fletcher.Cli/bin/Debug/net11.0/fletcher.dll");
const widths = [8, 12, ...Array(8).fill(13)];
const sampleTicks = 240;
const lanes = widths.flatMap((width, word) => Array.from({ length: width }, (_, bit) => ({
    word, bit, x: -24 + bit * 4, y: -9 + word * 2,
})));
expect(lanes.length).toBe(124);
mkdirSync(output, { recursive: true });

// Mix the tick into the high bits too, so every lane changes many times per run.
function packet(tick, word) {
    const mixed = Math.imul(tick + 1, 0x45d9f3b) ^ Math.imul(word + 1, 0x119de1f3);
    return (mixed ^ (mixed >>> 16)) >>> 0;
}

const publisher = `
${packet}
const widths = ${JSON.stringify(widths)};
always(() => {
    const t = world.getTick();
    const frame = { t, v: widths.map((width, word) => packet(t, word) & ((1 << width) - 1)) };
    if (t % 2 === 0) globalState.__fletcherEven = frame;
    else globalState.__fletcherOdd = frame;
});`;

const previousFrame = `const t = world.getTick() - 1;
    const frame = t < 0 ? null : t % 2 === 0 ? globalState.__fletcherEven : globalState.__fletcherOdd;`;

function laneDriver({ word, bit }) {
    return `const {x, y} = getPosition();
always(() => {
    ${previousFrame}
    const value = frame?.t === t ? frame.v[${word}] : 0;
    world.setSignal(x, y, (value >>> ${bit}) & 1);
});`;
}

const batchDriver = `always(() => {
    ${previousFrame}
    const values = frame?.t === t ? frame.v : [];
    ${lanes.map(({ x, y, word, bit }) =>
        `world.setSignal(${x}, ${y}, (values[${word}] >>> ${bit}) & 1);`).join("\n    ")}
});`;

function probe(label) {
    return `
${packet}
const widths = ${JSON.stringify(widths)};
onStart(() => game.focusCamera(-28, -13, 28, 13));
always(() => {
    if (state.result) return;
    const tick = world.getTick();
    if (state.start === undefined) state.start = tick + 4;
    if (tick < state.start) return;
    if (tick === state.start) {
        state.startMs = Date.now();
        state.samples = 0;
        state.errors = 0;
        return;
    }
    state.samples++;
    // The driver writes the preceding packet. The receiving lamp adds one hop.
    for (let word = 0; word < widths.length; word++) {
        const expected = packet(tick - 2, word);
        for (let bit = 0; bit < widths[word]; bit++) {
            const got = world.getSignal(-23 + bit * 4, -9 + word * 2) > 0;
            if (got !== Boolean((expected >>> bit) & 1)) {
                state.errors++;
                if (!state.first) state.first = " at tick " + tick + " word " + word + " bit " + bit;
            }
        }
    }
    const elapsedTicks = tick - state.start;
    if (elapsedTicks < ${sampleTicks}) return;
    const pass = !state.errors && state.samples === ${sampleTicks} && elapsedTicks === ${sampleTicks};
    state.result = (pass ? "PASS " : "FAIL ") + "${label}: " + elapsedTicks + " host ticks in " +
        (Date.now() - state.startMs) + " ms, " + state.samples + " samples, " + state.errors +
        " wrong / " + state.samples * ${lanes.length} + " bits" + (state.first || "");
    if (typeof showText === "function") showText(state.result);
    log(state.result);
});`;
}

function scriptTile(kind, x, y, code) {
    return `place ${kind} at (${x}, ${y}) facing right with { code = ${JSON.stringify(code)} }`;
}

function build(batched, scratch) {
    const id = batched ? "native-arrows" : "script-sources";
    const label = batched ? "Batched native arrows" : "Per-lane Script Sources";
    const tiles = [scriptTile("scriptBlock", -27, -12, publisher), scriptTile("scriptBlock", -27, 12, probe(label))];
    if (batched) tiles.push(scriptTile("scriptSource", -27, -11, batchDriver));
    for (const lane of lanes) {
        tiles.push(batched ? `place arrow at (${lane.x}, ${lane.y}) facing right` :
            scriptTile("scriptSource", lane.x, lane.y, laneDriver(lane)));
        tiles.push(`place lamp at (${lane.x + 1}, ${lane.y}) with { color = "green", bright = true }`);
    }
    const source = path.join(scratch, `output-bridge-${id}.flt`);
    const level = path.join(output, `output-bridge-${id}.json`);
    writeFileSync(source, `map "Fletcher Direct Bridge ${label}" {\n${tiles.join("\n")}\n}\n`);
    const result = spawnSync("dotnet", [cli, "build", source, "-o", level], { encoding: "utf8", timeout: 30000 });
    if (result.error) throw result.error;
    expect(result.status, result.stderr || result.stdout).toBe(0);
    const decoded = decode(JSON.parse(readFileSync(level, "utf8")).data);
    expect(decoded.filter(tile => tile.type === 22).length).toBe(batched ? 1 : lanes.length);
    expect(decoded.filter(tile => tile.type === 1).length).toBe(batched ? lanes.length : 0);
    expect(decoded.filter(tile => tile.type === 27 && tile.extra === 0x14).length).toBe(lanes.length);
    const highTicks = Array(lanes.length).fill(0);
    for (const controllerLast of [false, true]) {
        const model = simulator(decoded, controllerLast);
        for (let tick = 1; tick <= 5 + sampleTicks; tick++) {
            model.step();
            for (const [index, { x, y, word, bit }] of lanes.entries()) {
                const expected = tick < 3 ? 0 : (packet(tick - 2, word) >>> bit) & 1;
                expect(model.value({ x: x + 1, y }), `${id}, controllerLast=${controllerLast}, tick ${tick}, word ${word}, bit ${bit}`).toBe(expected * 4);
                if (!controllerLast && tick > 5) highTicks[index] += expected;
            }
        }
        expect(model.logs.length).toBe(1);
        expect(model.logs[0][0]).toMatch(/^PASS .*240 host ticks in \d+ ms, 240 samples, 0 wrong \/ 29760 bits$/);
    }
    expect(highTicks.every(count => count > 0 && count < sampleTicks), "every measured lane carried both values").toBeTruthy();
    console.log(`${level} — both simulator callback orders passed, 29,760 measured lamp signals each.`);
}

const scratch = mkdtempSync(path.join(tmpdir(), "fletcher-bridge-bench-"));
try {
    build(false, scratch);
    build(true, scratch);
} finally {
    rmSync(scratch, { recursive: true, force: true });
}
