// Generate two local Levels that time the same sustained XOR workload in the
// installed game. The simulator validates signals only. The game times ticks.
import { expect } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { decode, simulator } from "./logic-arrows-simulator.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const output = path.resolve(root, process.argv[2] ?? "artifacts/backend-bench");
const cli = path.join(root, "src/Fletcher.Cli/bin/Debug/net11.0/fletcher.dll");
const columns = 32, rows = 32, spacing = 4, samples = 240;
const startX = -columns * spacing / 2, startY = -rows * spacing / 2;
mkdirSync(output, { recursive: true });

function probe(scripted) {
    return `
onStart(() => {
    game.focusCamera(${startX - 4}, ${startY - 4}, ${-startX + 4}, ${-startY + 4});
});
always(() => {
    const tick = world.getTick();
    if (tick >= 5 && state.startTick === undefined) {
        state.startTick = tick;
        state.startMs = Date.now();
    }
    if (state.startTick === undefined || tick - state.startTick < ${samples}) return;
    const elapsed = Date.now() - state.startMs;
    let wrong = 0;
    for (let row = 0; row < ${rows}; row++) {
        for (let column = 0; column < ${columns}; column++) {
            const x = ${startX} + column * ${spacing}, y = ${startY} + row * ${spacing};
            const index = row * ${columns} + column;
            const want = Boolean(index & 1) !== Boolean(index & 2);
            // A forwarding arrow exposes the settled signal in both backends.
            // A scripted setSignal is queued and doesn't immediately read back.
            if ((world.getSignal(x + 1, y) > 0) !== want) wrong++;
        }
    }
    const message = "${scripted ? "Script Sources" : "Native arrows"}: " + ${samples} + " ticks in " + elapsed +
        " ms, " + wrong + " wrong outputs / ${rows * columns}";
    if (typeof showText === "function") showText(message);
    log(message);
    state.startTick = tick;
    state.startMs = Date.now();
});`;
}

const scriptXor = `const { x, y } = getPosition();
always(() => {
    const a = world.getSignal(x - 1, y) > 0;
    const b = world.getSignal(x, y + 1) > 0;
    world.setSignal(x, y, Number(a !== b));
});`;

function build(scripted, scratch) {
    const id = scripted ? "script" : "arrows";
    const source = path.join(scratch, `xor-${id}.flt`);
    const level = path.join(output, `xor-${id}.json`);
    // Both timed workloads need an identical physical grid for the observer.
    const horizontal = scripted ? "left" : "right", vertical = scripted ? "down" : "up";
    writeFileSync(source, `macro XorCell(x int, y int, index int) {
    if index & 1 != 0 {
        place not at (x - 1, y) facing ${horizontal}
    } else { place arrow at (x - 1, y) facing ${horizontal} }
    if index & 2 != 0 {
        place not at (x, y + 1) facing ${vertical}
    } else { place arrow at (x, y + 1) facing ${vertical} }
    ${scripted ? `place scriptSource at (x, y) facing right with { code = ${JSON.stringify(scriptXor)} }`
        : "place xor at (x, y) facing right"}
    place arrow at (x + 1, y) facing right
}
map "Fletcher XOR ${scripted ? "Script" : "Arrows"}" {
    for row := range ${rows} {
        for column := range ${columns} {
            expand XorCell(${startX} + column * ${spacing}, ${startY} + row * ${spacing}, row * ${columns} + column)
        }
    }
    place scriptBlock at (${startX - 3}, ${startY - 3}) with { code = ${JSON.stringify(probe(scripted))} }
}
`);
    const result = spawnSync("dotnet", [cli, "build", source, "-o", level], { cwd: root, encoding: "utf8", timeout: 30000 });
    if (result.error) throw result.error;
    expect(result.status, result.stderr || result.stdout).toBe(0);
    const decoded = decode(JSON.parse(readFileSync(level, "utf8")).data);
    const model = simulator(decoded);
    for (let tick = 0; tick < 4; tick++) model.step();
    const values = Array.from({ length: rows * columns }, (_, index) => Number(model.value({
        x: startX + index % columns * spacing + 1, y: startY + Math.floor(index / columns) * spacing,
    })));
    console.log(`${level} (${decoded.length} tiles, ${values.length} settled XOR outputs)`);
    return values;
}

const scratch = mkdtempSync(path.join(tmpdir(), "fletcher-xor-bench-"));
try {
    const native = build(false, scratch), scripted = build(true, scratch);
    expect(native).toStrictEqual(scripted);
    expect(native.reduce((total, bit) => total + bit, 0)).toBe(rows * columns / 2);
} finally {
    rmSync(scratch, { recursive: true, force: true });
}
