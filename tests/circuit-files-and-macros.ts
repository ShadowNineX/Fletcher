import { expect } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { decode, destinations, keyOf, simulator } from "./logic-arrows-simulator.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const cli = path.resolve(root, process.argv[2] ?? "src/Fletcher.Cli/bin/Debug/net11.0/fletcher.dll");
const artifacts = path.join(root, "artifacts");
mkdirSync(artifacts, { recursive: true });
const scratchRoot = realpathSync(artifacts);
const scratch = mkdtempSync(path.join(scratchRoot, "circuit-macros-"));

function write(relative, source) {
    const file = path.join(scratch, relative);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, source);
    return file;
}

function run(...args) {
    const result = spawnSync("dotnet", [cli, ...args], { cwd: root, encoding: "utf8", timeout: 20000 });
    if (result.error) throw result.error;
    return result;
}

function build(name, entry) {
    const level = path.join(scratch, name + ".json");
    const dump = path.join(scratch, name + ".ir.json");
    const result = run("build", entry, "-o", level, "--emit-ir", dump, "--explain");
    expect(result.status, result.stderr || result.stdout).toBe(0);
    const tiles = decode(JSON.parse(readFileSync(level, "utf8")).data);
    return { tiles, ir: JSON.parse(readFileSync(dump, "utf8")), report: result.stdout };
}

function diagnostic(name, source, expected) {
    const result = run("check", write(name + "/main.flt", source));
    expect(result.status, `${name}: ${result.stderr || result.stdout || "the compiler accepted the source"}`).toBe(1);
    expect(result.stderr, name).toMatch(expected);
}

function position(report, name) {
    const [, x, y] = report.match(new RegExp("^" + name + "  .*? at \\((-?\\d+), (-?\\d+)\\)", "m"));
    return { x: Number(x), y: Number(y) };
}

function nativeColor(tile) {
    if (tile.type >= 10 && tile.type <= 14) return 2;
    if (tile.type >= 15 && tile.type <= 19) return 3;
    if ([20, 21, 24].includes(tile.type)) return 5;
    if (tile.type === 28) return tile.extra & 15;
    return 1;
}

function readBit(model, point) { return Number(model.value(point) > 0); }
function driveBit(model, levels, point, value) {
    levels.set(`${point.x},${point.y}`, value ? nativeColor(model.tileAt(point)) : 0);
}

try {
    const alu = build("alu", path.join(root, "examples", "alu.flt"));
    expect(alu.tiles.every(tile => ![22, 23, 33].includes(tile.type)), "the ALU must consist entirely of physical tiles").toBeTruthy();
    const aluModel = simulator(alu.tiles);
    const aluInputs = ["a", "b", "operation"].map(name => position(alu.report, "input " + name));
    const aluResult = position(alu.report, "result");
    const aluLatency = Number(alu.report.match(/^result  circuit.*?([0-9]+) route ticks$/m)[1]);
    const aluExpected = [];
    for (let tick = 0; tick < 1024 + aluLatency; tick++) {
        const held = new Map();
        if (tick < 1024) {
            // An odd stride visits every input once and exercises back-to-back changes.
            const vector = (tick * 613) & 1023;
            const a = vector & 15, b = (vector >> 4) & 15, op = vector >> 8;
            for (const [port, value, width] of [[aluInputs[0], a, 4], [aluInputs[1], b, 4], [aluInputs[2], op, 2]]) {
                for (let lane = 0; lane < width; lane++)
                    driveBit(aluModel, held, { x: port.x + 1, y: port.y + lane * 8 }, (value >> lane) & 1);
            }
            aluExpected.push([a & b, a ^ b, (a + b) & 15, (a - b) & 15][op]);
        }
        aluModel.step([], held);
        if (tick < aluLatency) continue;
        let value = 0;
        for (let lane = 0; lane < 4; lane++)
            value |= readBit(aluModel, { x: aluResult.x + lane * 8, y: aluResult.y }) << lane;
        expect(value, "ALU input vector " + (tick - aluLatency)).toBe(aluExpected[tick - aluLatency]);
    }
    console.log(`ALU: all 1,024 vectors passed on ${alu.tiles.length} physical tiles at ${aluLatency} ticks of latency.`);

    const product = build("native-low-product", write("native-low-product/main.flt", `
map "Native low product" {
    input left bits<4>
    input right bits<4>
    output product bits<4> = left * right
    output intProduct bits<4> = bits<4>(int(left) * int(right))
    output zero bits<4> = left * 0
    output doubled bits<4> = left * 2
}
`));
    expect(product.tiles.every(tile => ![22, 23, 33].includes(tile.type)), "low products emit only physical tiles").toBeTruthy();
    const productModel = simulator(product.tiles);
    const productInputs = ["left", "right"].map(name => position(product.report, "input " + name));
    const productOutputNames = ["product", "intProduct", "zero", "doubled"];
    const productOutputs = productOutputNames.map(name => position(product.report, name));
    const productLatency = productOutputNames.map(name => Number(product.report.match(new RegExp("^" + name + "  circuit.*?(\\d+) route ticks$", "m"))[1]));
    const productCases = Array.from({length: 256}, (_, value) => [value & 15, value >> 4]);
    const driveProductBus = (held, port, value) => {
        for (let lane = 0; lane < 4; lane++)
            driveBit(productModel, held, { x: port.x + 1, y: port.y + lane * 8 }, (value >> lane) & 1);
    };
    const readProductBus = port => [0, 1, 2, 3].reduce((value, lane) =>
        value | readBit(productModel, {x: port.x + lane * 8, y: port.y}) << lane, 0);
    for (let tick = 0; tick < productCases.length + Math.max(...productLatency); tick++) {
        const held = new Map();
        if (tick < productCases.length) {
            driveProductBus(held, productInputs[0], productCases[tick][0]);
            driveProductBus(held, productInputs[1], productCases[tick][1]);
        }
        productModel.step([], held);
        for (const [lane, expected] of [[0, ([left, right]) => left * right & 15], [1, ([left, right]) => left * right & 15],
            [2, () => 0], [3, ([left]) => left * 2 & 15]]) {
            const index = tick - productLatency[lane];
            if (index >= 0 && index < productCases.length)
                expect(readProductBus(productOutputs[lane]), `low product lane ${lane}, case ${index}`).toBe(expected(productCases[index]));
        }
    }

    const comparisonCases = [];
    for (let left = 0; left < 8; left++)
        for (let right = 0; right < 8; right++) comparisonCases.push([left, right]);
    const signedComparisonCases = [];
    for (let left = -4; left < 4; left++)
        for (let right = -4; right < 4; right++) signedComparisonCases.push([left, right]);
    const ordering = [["less", "<", (left, right) => left < right], ["less-or-equal", "<=", (left, right) => left <= right],
        ["greater", ">", (left, right) => left > right], ["greater-or-equal", ">=", (left, right) => left >= right]];
    const layouts = [];
    for (const [name, op, expected] of ordering) {
        for (const [kind, width, cases, leftName, rightName, expression] of [
            ["unsigned", 3, comparisonCases, "left", "right", `left ${op} right`],
            ["signed", 3, signedComparisonCases, "leftBits", "rightBits", `signed(leftBits) ${op} signed(rightBits)`],
        ]) {
            const map = build(`native-${kind}-${name}`, write(`native-${kind}-${name}/main.flt`, `
${kind === "signed" ? `func signed(value bits<3>) int {
    result := int(value)
    if value[2] { result = result - 8 }
    return result
}
` : ""}
map "Native ${kind} ${name}" {
    input ${leftName} bits<${width}>
    input ${rightName} bits<${width}>
    output result bit = ${expression}
}
`));
            expect(map.tiles.every(tile => ![22, 23, 33].includes(tile.type)), `${kind} ${name} emits only physical tiles`).toBeTruthy();
            const model = simulator(map.tiles);
            const left = position(map.report, "input " + leftName);
            const right = position(map.report, "input " + rightName);
            const result = position(map.report, "result");
            const latency = Number(map.report.match(/^result  circuit.*?(\d+) route ticks$/m)[1]);
            const driveComparison = (held, port, value) => {
                for (let lane = 0; lane < width; lane++)
                driveBit(model, held, { x: port.x + 1, y: port.y + lane * 8 }, (value >>> lane) & 1);
            };
            for (let tick = 0; tick < cases.length + latency; tick++) {
                const held = new Map();
                if (tick < cases.length) {
                    driveComparison(held, left, cases[tick][0]);
                    driveComparison(held, right, cases[tick][1]);
                }
                model.step([], held);
                const index = tick - latency;
                if (index >= 0 && index < cases.length)
                    expect(readBit(model, result), `${kind} ${name} case ${index}`).toBe(Number(expected(...cases[index])));
            }
            layouts.push(`${kind} ${name}: ${map.tiles.length} tiles/${latency} ticks`);
        }
    }
    console.log(`Native ordering: 64 unsigned pairs and 64 signed two's-complement cases per operator; ${layouts.join("; ")}.`);

    const entry = write("backends/main.flt", `package main
import "gates"
backend circuit
map "File backend" {
    input a bit
    input b bit
    wire difference bit = gates.Different(a, b)
    output result bit = difference
    script {
        output clock bit = clockHigh()
        output observed bit = difference
    }
}`);
    write("backends/gates/gates.flt", `package gates
backend circuit
func Different(a bit, b bit) bit { return a ^ b }`);
    write("backends/clock.flt", `package main
func clockHigh() bit { return currentTick() % 2 == 0 }`);
    const mixed = build("file-backend", entry);
    const backend = new Map(mixed.ir.bindings.map(binding => [
        mixed.ir.symbols.find(symbol => symbol.id === binding.symbol).name, binding.backend,
    ]));
    expect(backend.get("difference")).toBe("Circuit");
    expect(backend.get("result")).toBe("Circuit");
    expect(backend.get("clock")).toBe("Script");
    expect(backend.get("observed")).toBe("Script");
    expect(mixed.report).toMatch(/^result  circuit/m);
    expect(mixed.report).toMatch(/^clock  script/m);
    expect(mixed.tiles.some(tile => tile.type === 17), "the XOR function lowered to a physical gate").toBeTruthy();
    const a = position(mixed.report, "input a"), b = position(mixed.report, "input b"), result = position(mixed.report, "result");
    const clock = position(mixed.report, "clock"), observed = position(mixed.report, "observed");
    const model = simulator(mixed.tiles);
    let tick = 0;
    for (const [av, bv] of [[0, 0], [0, 1], [1, 1], [1, 0]]) {
        const held = new Map();
        driveBit(model, held, { x: a.x + 1, y: a.y }, av);
        driveBit(model, held, { x: b.x + 1, y: b.y }, bv);
        for (let settling = 0; settling < 160; settling++, tick++) {
            model.step([], held);
            expect(readBit(model, clock), "queued script clock arrives one native step later").toBe(Number(tick >= 3 && tick % 2 === 1));
        }
        expect(Number(model.value(result) > 0), "native XOR truth table").toBe(av ^ bv);
        expect(Number(model.value(observed) > 0), "script reads the settled native wire through its tap").toBe(av ^ bv);
    }

    write("indexed/table.bin", Buffer.from([0, 0, 0, 0, 9, 3, 6, 12]));
    const indexed = build("indexed", write("indexed/main.flt", `
backend circuit
const Table = readFile("table.bin")
type Actor struct { Kind bits<2>; Active bit }
func selectActor(address bits<2>, lookup bits<2>, kind bits<2>) bits<5> {
    slots := [4]Actor{Actor{Kind: 0}, Actor{Kind: 1}, Actor{Kind: 2}, Actor{Kind: 3}}
    slots[int(address)] = Actor{Kind: kind, Active: true}
    actor := slots[int(lookup)]
    result := bits<5>(actor.Kind)
    signed := (int(address) << 31) >> 31
    result[2 | (signed & 1)] = actor.Active
    result[4] = Table[4 | int(address)][int(lookup)]
    return result
}
map "Indexed signals" {
    input address bits<2>
    input lookup bits<2>
    input kind bits<2>
    output selected bits<5> with { color = "yellow", bright = false } = selectActor(address, lookup, kind)
}
`));
    expect(indexed.report).toMatch(/^selected  circuit/m);
    expect(indexed.tiles.every(tile => ![22, 23, 33].includes(tile.type))).toBeTruthy();
    const selectedSymbol = indexed.ir.symbols.find(symbol => symbol.name === "selected").id;
    expect(indexed.ir.ports.find(port => port.symbol === selectedSymbol).lampStyle).toBe(3);
    const indexedModel = simulator(indexed.tiles);
    const selected = position(indexed.report, "selected");
    const lamps = [0, 1, 2, 3, 4].map(lane => ({ x: selected.x + 8 * lane, y: selected.y }));
    expect(lamps.map(lamp => indexedModel.tileAt(lamp).extra)).toStrictEqual([3, 3, 3, 3, 3]);
    const latency = Number(indexed.report.match(/^selected  .*?(\d+) route ticks$/m)[1]);
    const readBus = () => lamps.reduce((value, lamp, lane) => value | (readBit(indexedModel, lamp) << lane), 0);
    const driveBus = (held, name, value) => {
        const { x, y } = position(indexed.report, "input " + name);
        for (let lane = 0; lane < 2; lane++)
            driveBit(indexedModel, held, { x: x + 1, y: y + 8 * lane }, (value >> lane) & 1);
    };
    const trace = [];
    for (const address of [0, 1, 2, 3]) {
        for (const lookup of [0, 1, 2, 3]) {
            const kind = (address + 1) & 3;
            const held = new Map();
            driveBus(held, "address", address);
            driveBus(held, "lookup", lookup);
            driveBus(held, "kind", kind);
            const sample = (([9, 3, 6, 12][address] >> lookup) & 1) << 4;
            const activeLane = 2 | (address & 1);
            const expected = sample | (address === lookup ? kind | (1 << activeLane) : lookup);
            trace.push({ address, lookup, held, expected });
        }
    }
    for (let tick = 0; tick < latency + trace.length; tick++) {
        indexedModel.step([], trace[tick]?.held);
        if (tick >= latency) {
            const { address, lookup, expected } = trace[tick - latency];
            expect(readBus(), `write ${address}, read ${lookup}`).toBe(expected);
        }
    }

    const insufficientRange = `
const Values = [3]bit{false, true, false}
map "Checked array index" {
    input address bits<2>
    output selected bit = Values[int(address)]
}
`;
    diagnostic("out-of-range-native-index", insufficientRange, /native index can be outside.*3 elements/i);
    const checkedIndex = build("script-index", write("script-index/main.flt", "backend script\n" + insufficientRange));
    expect(checkedIndex.report).toMatch(/^selected  script/m);
    const indexModel = simulator(checkedIndex.tiles);
    const checkedAddress = position(checkedIndex.report, "input address");
    indexModel.step([], new Map([[`${checkedAddress.x + 1},${checkedAddress.y}`, 1]]));
    expect(() => indexModel.step([], new Map([
        [`${checkedAddress.x + 1},${checkedAddress.y}`, 1],
        [`${checkedAddress.x + 1},${checkedAddress.y + 8}`, 1],
    ]))).toThrow(/index out of bounds/i);

    const memory = build("arrow-memory", write("arrow-memory/main.flt", `
macro MemoryCell(x int, y int, tint string) {
    place toggle at (x, y) facing right
    place lSplitter at (x + 1, y) facing right
    place lamp at (x + 2, y) with { color = tint, bright = true }
    place arrow at (x + 1, y + 1) facing down
    place arrow at (x + 1, y + 2) facing left
    place arrow at (x, y + 2) facing left
    place arrow at (x - 1, y + 2) facing left
    place xor at (x - 2, y + 2) facing up
    place arrow at (x - 2, y + 1) facing up
    place and at (x - 2, y) facing right
    place arrow at (x - 1, y) facing right
    place button at (x - 3, y) facing right
    place arrow at (x - 3, y + 2) facing right
}
map "Two native memory cells" {
    expand MemoryCell(0, 0, "red")
    place toggle at (-4, 2) facing right
    place button at (-5, 2) facing right
    input a bit at (-16, -16)
    input b bit at (-16, -8)
    circuit { output value bit at (60, 66) with { forward = "right" } = a ^ b }
    expand MemoryCell(64, 64, "blue")
}
`));
    expect(memory.tiles.every(tile => ![22, 23, 33].includes(tile.type))).toBeTruthy();
    const memoryModel = simulator(memory.tiles);
    const stored = () => [[2, 0], [66, 64]].map(([x, y]) => Number(memoryModel.value({ x, y }) > 0));
    function click(x, y, wait = 20) {
        memoryModel.step([`${x},${y}`]);
        for (let tick = 0; tick < wait; tick++) memoryModel.step();
    }
    expect(stored()).toStrictEqual([0, 0]);
    click(-5, 2);
    expect(stored(), "changing the input alone leaves stored state unchanged").toStrictEqual([0, 0]);
    click(-3, 0);
    expect(stored()).toStrictEqual([1, 0]);
    click(-3, 0);
    expect(stored(), "writing the same value keeps it stored").toStrictEqual([1, 0]);
    const settleMemory = Number(memory.report.match(/^value  .*?(\d+) route ticks$/m)[1]) + 20;
    click(-16, -16, settleMemory);
    click(61, 64);
    click(-16, -8, settleMemory);
    click(-5, 2);
    click(-3, 0);
    for (let tick = 0; tick < 256; tick++) memoryModel.step();
    expect(stored(), "both lamp pixels retain independently stored data").toStrictEqual([0, 1]);

    const unanchored = build("unanchored-tiles", write("unanchored-tiles/main.flt", `
map "Unanchored tiles" {
    place button
    place lamp
    place button at (0, 0) facing right
    place lamp at (1, 0)
}
`));
    const anchoredButton = unanchored.tiles.find(tile => tile.x === 0 && tile.y === 0);
    const anchoredLamp = unanchored.tiles.find(tile => tile.x === 1 && tile.y === 0);
    expect(anchoredButton && anchoredLamp).toBeTruthy();
    expect(destinations(anchoredButton).includes(keyOf(anchoredLamp)), "anchored tiles retain their explicit connection").toBeTruthy();
    const freeTiles = unanchored.tiles.filter(tile => !((tile.x === 0 && tile.y === 0) || (tile.x === 1 && tile.y === 0)));
    const occupied = new Set(unanchored.tiles.map(keyOf));
    for (const tile of freeTiles) {
        const position = keyOf(tile);
        expect(destinations(tile).filter(destination => occupied.has(destination)), "unanchored placement has no outgoing connection").toStrictEqual([]);
        expect(!unanchored.tiles.some(other => other !== tile && destinations(other).includes(position)), "unanchored placement has no incoming connection").toBeTruthy();
    }

    const macros = write("macros/main.flt", `package main
import geometry "caller"
import "placements"
map "Lexical expansion" {
    expand placements.Pair(geometry.Offset, 8)
    expand placements.Pair(15, -8)
}`);
    write("macros/caller/constants.flt", "package caller\nconst Offset = 5");
    write("macros/definition/constants.flt", "package definition\nconst Offset = 2");
    write("macros/placements/tiles.flt", `package placements
import geometry "definition"
macro tail(x int, y int) { place arrow at (x, y) facing left }
macro Pair(x int, y int) {
    place xor at (x, y) facing right
    expand tail(x + geometry.Offset, y)
}`);
    const expanded = build("macro-expansion", macros);
    const expected = [[5, 8, 17, 1], [7, 8, 1, 3], [15, -8, 17, 1], [17, -8, 1, 3]];
    const sortTiles = tiles => tiles.sort((left, right) => left[0] - right[0]);
    expect(sortTiles(expanded.tiles.map(t => [t.x, t.y, t.type, t.rotation]))).toStrictEqual(expected);
    expect(sortTiles(expanded.ir.manualTiles.map(t => [t.position.x, t.position.y, t.type, t.rotation]))).toStrictEqual(expected);

    diagnostic("circuit-default-cannot-fall-back", `backend circuit
map "Default stays native" { output value bit = currentTick() == 0 }`, /native circuit|requires script/i);
    diagnostic("native-register-needs-explicit-bridge", `map "Register stays scripted" {
        register saved bit = true
        output value bit = saved
    }`, /register.*explicit script binding/i);
    const bridgedRegister = build("register-script-bridge", write("register-script-bridge/main.flt", `
map "Explicit register bridge" {
    register saved bit = true
    script { wire bridged bit = saved }
    output value bit = bridged
}
`));
    const bridgedBackend = new Map(bridgedRegister.ir.bindings.map(binding => [
        bridgedRegister.ir.symbols.find(symbol => symbol.id === binding.symbol).name, binding.backend,
    ]));
    expect(bridgedBackend.get("bridged")).toBe("Script");
    expect(bridgedBackend.get("value")).toBe("Circuit");
    expect(bridgedRegister.tiles.some(tile => tile.type === 22), "an explicit script wire supplies a Source bridge").toBeTruthy();
    const placement = `macro Gate(x int, y int) { place xor at (x, y) facing right }\n`;
    diagnostic("macro-argument-type", placement + 'map "Wrong type" { expand Gate(true, 2) }', /int.*bit|bit.*int/i);
    diagnostic("macro-argument-not-constant", placement + 'map "Runtime argument" { expand Gate(currentTick(), 2) }', /constant|compile.time/i);
    diagnostic("macro-argument-arity", placement + 'map "Missing argument" { expand Gate(5) }', /argument|parameter/i);
    diagnostic("recursive-macro", `macro First(x int) { expand Second(x + 1) }
macro Second(x int) { expand First(x + 1) }
map "Indirect macro cycle" { expand First(0) }`, /recurs|cycl/i);
    const circuitCall = /requires native circuit lowering|circuit.only|circuit function|native.only|circuit backend/i;
    diagnostic("circuit-function-in-script", `backend circuit
func native(value bit) bit { return !value }
map "Script calls circuit function" { input a bit; script { output out bit = native(a) } }`, circuitCall);
    write("indirect-circuit-call/gates/logic.flt", `package gates
backend circuit
func Toggle(value bit) bit { return !value }`);
    diagnostic("indirect-circuit-call", `package main
import "gates"
func wrapper(value bit) bit { return gates.Toggle(value) }
map "Script calls ordinary wrapper" { input a bit; script { output out bit = wrapper(a) } }`, circuitCall);

    const hardware = `package gates
backend circuit
type Device struct { Value bit }
func (device Device) Get() bit { return device.Value }`;
    write("unrelated-method/gates/device.flt", hardware);
    const unrelated = build("unrelated-method", write("unrelated-method/main.flt", `package main
import "gates"
type BitReader interface { Get() bit }
type TextReader interface { Get() string }
type Label struct { Text string }
func (label Label) Get() string { return label.Text }
map "Unrelated method signatures" {
    tick {
        var device BitReader = gates.Device{Value: true}
        var text TextReader = Label{Text: "read"}
        log(text.Get())
    }
}`));
    const reader = simulator(unrelated.tiles);
    reader.step();
    expect(reader.logs.map(row => [...row])).toStrictEqual([["read"]]);
    write("wrapped-interface/gates/device.flt", hardware);
    diagnostic("wrapped-interface", `package main
import "gates"
type Reader interface { Get() bit }
func readValue(reader Reader) bit { return reader.Get() }
map "Script wraps native-only dispatch" {
    tick { var reader Reader = gates.Device{Value: true}; log(readValue(reader)) }
}`, circuitCall);

    const forwarded = build("forwarded-output", write("forwarded-output/main.flt", `
map "Script to manual music arrow" {
    input key bit at (-9, 10) with { key = "F" }
    script { output pulse bit at (3, 10) with { forward = "down" } = key }
    place arrow at (3, 11) facing right
    place music at (4, 11) with { note = 5 }
}`));
    for (const controllerLast of [false, true]) {
        const model = simulator(forwarded.tiles, controllerLast);
        const lamp = model.tileAt({ x: 3, y: 10 });
        expect([lamp.type, lamp.rotation, lamp.extra]).toStrictEqual([28, 2, 0x14]);
        const arrow = model.tileAt({ x: 3, y: 11 }), music = model.tileAt({ x: 4, y: 11 });
        expect([arrow.type, arrow.rotation, music.type]).toStrictEqual([1, 1, 29]);
        const pressed = t => t === 2 || t === 6;
        for (let tick = 0; tick < 12; tick++) {
            model.step([], new Map(), pressed(tick) ? [6] : []);
            expect([model.value(lamp), model.value(arrow), model.value(music)].map(value => Number(value > 0)), "a scripted key pulse advances to the music tile one physical hop per tick").toStrictEqual([
                Number(pressed(tick - 2)), Number(pressed(tick - 3)), Number(pressed(tick - 4)),
            ]);
        }
    }
    diagnostic("forward-needs-anchor", `map "Unanchored forward" {
        input key bit
        script { output pulse bit with { forward = "down" } = key }
    }`, /position|anchor|at \(/i);
    diagnostic("forward-into-generated-output", `map "Generated outputs cannot drive each other" {
        input key bit
        script {
            output pulse bit at (3, 10) with { forward = "down" } = key
            output other bit at (3, 11) = !key
        }
    }`, /generated|manual|forward/i);
    console.log(`Indexed map: ${indexed.tiles.length} tiles, zero script tiles, ${latency} route ticks, one input per tick.`);
    console.log("Circuit backends, indexed array and file logic, native memory and lamps, IR, macros, and diagnostics passed.");
} finally {
    const target = realpathSync(scratch);
    expect(path.dirname(target)).toBe(scratchRoot);
    expect(path.basename(target)).toMatch(/^circuit-macros-[\w-]+$/);
    rmSync(target, { recursive: true, force: true });
}
