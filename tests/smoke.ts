import { expect } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { decode, keyOf, simulator } from "./logic-arrows-simulator.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const cli = path.resolve(root, process.argv.slice(2).find(arg => arg !== "--lab") ?? "src/Fletcher.Cli/bin/Debug/net11.0/fletcher.dll");
const artifacts = path.join(root, "artifacts");
mkdirSync(artifacts, { recursive: true });
const scratch = mkdtempSync(path.join(artifacts, "smoke-"));

function run(...args) {
    const child = spawnSync("dotnet", [cli, ...args], {
        encoding: "utf8",
        env: { ...process.env, DOTNET_CLI_TELEMETRY_OPTOUT: "1" },
        cwd: root,
        timeout: 15_000,
    });
    if (child.error) throw child.error;
    return child;
}

function build(name, source = path.join(root, "examples", name + ".flt"), template) {
    const output = path.join(scratch, name + ".json");
    const options = template ? ["--template", template] : [];
    const result = run("build", source, "-o", output, "--explain", ...options);
    expect(result.status, result.stderr).toBe(0);
    const wrapper = JSON.parse(readFileSync(output, "utf8"));
    const data = decode(wrapper.data);
    const preview = decode(wrapper.preview_data);
    const dataByPosition = new Map(data.map(tile => [keyOf(tile), tile]));
    for (const tile of preview) {
        const main = dataByPosition.get(keyOf(tile));
        const script = [22, 23, 33].includes(tile.type);
        expect(main, "preview tile must exist in the main map").toBeTruthy();
        expect(tile).toStrictEqual(script ? { ...main, payload: undefined } : main);
    }
    expect(preview.length > 0 || data.length === 0).toBeTruthy();
    expect(wrapper._preview_header_end).toStrictEqual({ version: 1, fields: 395 });
    expect(wrapper.map_type).toBe("Level");
    return { data, wrapper, report: result.stdout, output };
}

function port(report, name) {
    const row = report.split(/\r?\n/).find(line => line.startsWith(name + "  "));
    expect(row, "missing port " + name).toBeTruthy();
    const [, x, y] = row.match(/ at \((-?\d+), (-?\d+)\)/);
    return { x: +x, y: +y };
}

function routeTicks(report, name) {
    const row = report.split(/\r?\n/).find(line => line.startsWith(name + "  "));
    const match = row?.match(/ (\d+) route ticks$/);
    expect(match, "missing route latency for " + name).toBeTruthy();
    return Number(match[1]);
}

function nativeOn(tile) {
    if (tile.type >= 10 && tile.type <= 14) return 2;
    if (tile.type >= 15 && tile.type <= 19) return 3;
    if ([20, 21, 24].includes(tile.type)) return 5;
    return 1;
}

function nativePulses(tiles, positions) {
    const byPosition = new Map(tiles.map(tile => [keyOf(tile), tile]));
    return new Map(positions.map(position => [position, nativeOn(byPosition.get(position))]));
}

function footprint(tiles) {
    const columns = tiles.map(tile => tile.x);
    const rows = tiles.map(tile => tile.y);
    return [Math.max(...columns) - Math.min(...columns) + 1, Math.max(...rows) - Math.min(...rows) + 1];
}

function writeSource(name, source) {
    const file = path.join(scratch, name + ".flt");
    writeFileSync(file, source);
    return file;
}

function writeUnit(relative, source) {
    const file = path.join(scratch, relative);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, source);
    return file;
}

function diagnostic(name, source, expected) {
    const result = run("check", writeSource(name, source));
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toMatch(/\(\d+,\d+\): error:/);
    expect(result.stderr).toMatch(expected);
}

try {
    const irSource = writeSource("ir-asset", `
const Asset = readFile("ir-asset.bin")
map "IR asset reference" { tick { log(len(Asset), Asset[currentTick()]) } }
`);
    const irAsset = path.join(scratch, "ir-asset.bin");
    const irAssetData = Buffer.from("IR_ASSET_BYTES_ARE_NOT_JSON");
    writeFileSync(irAsset, irAssetData);
    const implicitIr = path.join(scratch, "ir-asset.ir.json"), explicitIr = path.join(scratch, "explicit.ir.json");
    const plainIrCheck = run("check", irSource);
    expect(plainIrCheck.status, plainIrCheck.stderr).toBe(0);
    expect(!existsSync(implicitIr), "IR generation is opt-in").toBeTruthy();
    const irCheck = run("check", irSource, "--emit-ir");
    expect(irCheck.status, irCheck.stderr).toBe(0);
    const irBuild = run("build", irSource, "-o", path.join(scratch, "ir-map.json"), "--emit-ir", explicitIr);
    expect(irBuild.status, irBuild.stderr).toBe(0);
    const ir = readFileSync(implicitIr, "utf8");
    expect(ir, "check and build emit identical IR").toBe(readFileSync(explicitIr, "utf8"));
    expect(JSON.parse(ir).name).toBe("IR asset reference");
    expect(ir.includes(createHash("sha256").update(irAssetData).digest("hex")), "the imported bytes are fingerprinted").toBeTruthy();
    for (const token of [irAssetData.toString(), irAssetData.toString("base64"), scratch.replaceAll("\\", "\\\\")]) {
        expect(!ir.includes(token), "the dump omits asset contents and local paths").toBeTruthy();
    }
    const collision = run("check", irSource, "--emit-ir", irAsset);
    expect(collision.status, collision.stderr).toBe(2);
    expect(readFileSync(irAsset), "IR output cannot replace an imported file").toStrictEqual(irAssetData);
    const targetFailure = writeSource("ir-target-failure", `
map "Circuit target failure" { circuit { output value bit = currentTick() == 0 } }
`);
    const targetIr = path.join(scratch, "failed-target.ir.json");
    const failedTarget = run("check", targetFailure, "--emit-ir", targetIr);
    expect(failedTarget.status, failedTarget.stderr).toBe(1);
    expect(failedTarget.stderr).toMatch(/currentTick\(\) requires script/);
    expect(readFileSync(targetIr, "utf8"), "a target failure still emits its bound IR").toMatch(/"currentTick"/);
    const shortCircuit = writeSource("ir-short-circuit", `
func needsNonZero(value int) bit { return 1 / value > 0 }
map "IR logical evaluation" {
    tick {
        zero := currentTick() - 1
        log(zero != 0 && needsNonZero(zero), zero == 0 || needsNonZero(zero))
    }
}
`);
    const logic = simulator(build("ir-short-circuit", shortCircuit).data);
    logic.step();
    expect(logic.logs, "script logical operators skip the right operand when decided").toStrictEqual([[false, true]]);

    const hello = build("hello-screen", path.join(root, "examples", "hello-screen", "main.flt"));
    expect(hello.data.filter(tile => tile.type === 25 && tile.extra === 7).length).toBe(45 * 7);
    expect(hello.data.every(tile => tile.type !== 27), "the solid display must not contain lamp icons").toBeTruthy();
    expect(hello.data.filter(tile => tile.type === 33).length).toBe(1);
    expect(footprint(hello.data)).toStrictEqual([48, 7]);
    const letters = {
        H: ["#.#", "#.#", "###", "#.#", "#.#"], E: ["###", "#..", "##.", "#..", "###"],
        L: ["#..", "#..", "#..", "#..", "###"], O: [".#.", "#.#", "#.#", "#.#", ".#."],
        W: ["#.#", "#.#", "###", "###", "#.#"], R: ["##.", "#.#", "##.", "#.#", "#.#"],
        D: ["##.", "#.#", "#.#", "#.#", "##."], " ": Array(5).fill("..."),
    };
    const display = simulator(hello.data);
    const colors = ["W", "R", "B", "Y", "G", "O", "P", "."];
    function displayRow(y) {
        return Array.from({ length: 45 }, (_, x) => {
            const tile = display.tileAt({ x: x - 22, y: y - 3 });
            expect(tile.type).toBe(25);
            expect(colors[tile.extra]).toBeTruthy();
            return colors[tile.extra];
        }).join("");
    }
    function assertHelloFrame() {
        for (let y = 0; y < 7; y++) {
            const expected = y === 0 || y === 6 ? ".".repeat(45) :
                "." + Array.from("HELLO WORLD", letter => letters[letter][y - 1]).join(".") + ".";
            expect(displayRow(y)).toBe(expected.replaceAll("#", "G"));
        }
    }
    display.step();
    assertHelloFrame();
    const textWrites = display.tileWrites;
    expect(textWrites > 0).toBeTruthy();
    display.step();
    assertHelloFrame();
    expect(display.tileWrites, "an unchanged frame should require no tile writes").toBe(textWrites);
    const animate = keyOf(port(hello.report, "input animate"));
    display.step([animate]);
    for (let x = 3; x < 6; x++) {
        const ink = x === 3 ? "B" : "Y";
        for (let y = 0; y < 7; y++) {
            const expected = y === 3 ? ".".repeat(x) + `${ink}W${ink}` + ".".repeat(42 - x) :
                y === 2 || y === 4 ? ".".repeat(x + 1) + ink + ".".repeat(43 - x) : ".".repeat(45);
            expect(displayRow(y), "moving pixels should recolor and clear the previous frame").toBe(expected);
        }
        display.step();
    }
    display.step([animate]);
    assertHelloFrame();

    const raycaster = build("raycaster", path.join(root, "examples", "raycaster", "main.flt"));
    expect(raycaster.data.filter(tile => tile.type === 25 && tile.extra === 7).length).toBe(192 * 118);
    const viewCells = Array.from({ length: 192 * 108 }, (_, i) => ({ x: i % 192 - 96, y: Math.floor(i / 192) - 54 }));
    const viewFrame = sim => viewCells.map(cell => sim.tileAt(cell).extra).join("");
    const paintColors = new Set();
    const viewpoints = new Set();
    const tour = simulator(raycaster.data);
    expect(tour.cameraFrames, "the startup camera should frame the screen and controls").toStrictEqual([[-105, -62, 154, 82]]);
    for (let tick = 0; tick < 512; tick++) {
        tour.step();
        if (tick > 0 && tick % 2 === 0) continue;
        const frame = viewFrame(tour);
        viewpoints.add(frame);
        for (const ink of frame) paintColors.add(ink);
    }
    expect(viewpoints.size, "the automatic tour should render all 256 headings").toBe(256);
    expect([...paintColors].sort()).toStrictEqual(["0", "1", "2", "3", "4", "5", "6", "7"]);

    const walk = simulator(raycaster.data);
    const viewButton = name => keyOf(port(raycaster.report, "input " + name));
    walk.step([viewButton("manual")]);
    walk.step();
    const still = viewFrame(walk);
    const stillWrites = walk.tileWrites;
    for (let tick = 0; tick < 6; tick++) walk.step();
    expect(walk.tileWrites, "manual mode should hold the camera when controls are idle").toBe(stillWrites);
    walk.step([viewButton("forward")]);
    for (let tick = 0; tick < 14; tick++) walk.step();
    expect(viewFrame(walk), "walking should move the camera through the maze").not.toBe(still);
    for (let tick = 0; tick < 115; tick++) walk.step();
    const atWall = viewFrame(walk);
    const atWallWrites = walk.tileWrites;
    for (let tick = 0; tick < 14; tick++) walk.step();
    expect(walk.tileWrites, "walking into a wall should stop the camera").toBe(atWallWrites);
    walk.step([viewButton("forward"), viewButton("right")]);
    for (let tick = 0; tick < 70; tick++) walk.step();
    expect(viewFrame(walk) !== atWall, "turning should still work beside a wall").toBeTruthy();

    expect(raycaster.data.filter(tile => tile.type === 21).map(tile => tile.extra).sort((a, b) => a - b)).toStrictEqual([1, 4, 19, 23]);
    const keyboard = simulator(raycaster.data);
    keyboard.step([viewButton("manual")]);
    keyboard.step();
    const beforeKey = viewFrame(keyboard);
    keyboard.step([], new Map(), [23]);
    expect(viewFrame(keyboard) !== beforeKey, "W should move forward").toBeTruthy();
    keyboard.step([], new Map(), [19]);
    expect(viewFrame(keyboard) === beforeKey, "S should reverse that step").toBeTruthy();
    keyboard.step([], new Map(), [1]);
    expect(viewFrame(keyboard) !== beforeKey, "A should turn left").toBeTruthy();
    keyboard.step([], new Map(), [4]);
    expect(viewFrame(keyboard) === beforeKey, "D should reverse that turn").toBeTruthy();

    keyboard.moveMouse(0.4, 0.5);
    keyboard.step([viewButton("mouseLook")]);
    keyboard.step();
    expect(viewFrame(keyboard) === beforeKey, "enabling mouse-look should not move the view").toBeTruthy();
    keyboard.moveMouse(0.6, 0.5);
    keyboard.step();
    const turned = viewFrame(keyboard);
    expect(turned !== beforeKey, "horizontal pointer movement should turn the camera").toBeTruthy();
    keyboard.moveMouse(0.95, 0.93);
    keyboard.step();
    keyboard.moveMouse(0.4, 0.5);
    keyboard.step();
    expect(viewFrame(keyboard) === turned, "moving to the speed controls and back should not jump the camera").toBeTruthy();

    const heldScreen = build("held-screen", writeSource("held-screen", `
map "Hold frame" {
    screen at (0, 0) size (2, 1) with { style = "solid", hold = true }
    tick {
        if currentTick() == 1 { pixel(0, 0, true) }
        if currentTick() == 3 { pixel(0, 0, false) }
    }
}
`));
    const heldDisplay = simulator(heldScreen.data);
    for (const [color, writes] of [[4, 1], [4, 1], [7, 2]]) {
        heldDisplay.step();
        expect(heldDisplay.tileAt({ x: 0, y: 0 }).extra).toBe(color);
        expect(heldDisplay.tileWrites).toBe(writes);
    }

    const wideScreen = build("wide-screen", writeSource("wide-screen", `
map "320x200 solid frame" {
    screen at (-160, -100) size (320, 200) with { style = "solid", hold = true, slice = true }
    tick { pixel(319, 199, true, color.Green) }
}
`));
    expect(wideScreen.data.filter(tile => tile.type === 25).length).toBe(64_000);
    const wideDisplay = simulator(wideScreen.data);
    wideDisplay.step();
    expect(wideDisplay.tileAt({ x: 159, y: 99 }).extra, "the last cell of a 320x200 screen is drawable").toBe(4);

    const registerMap = build("register-values", writeSource("register-values", `
const Initial = [2]int{9, 11}
type Position struct {
    X int
}
type Actor struct {
    Location Position
    History [2]int
}
map "Register values" {
    register actor Actor = Actor{Location: Position{X: 4}, History: [2]int{5, 8}}
    register history [2]int = Initial
    tick {
        candidate := actor
        candidate.Location.X = candidate.Location.X + 10
        candidate.History[0] = candidate.History[0] + 1
        next actor = candidate
        if currentTick() != 3 { next history = candidate.History }
        candidate.Location.X = 999
        candidate.History[0] = 999
        if currentTick() == 2 {
            next actor = Actor{Location: Position{X: 42}, History: [2]int{20, 30}}
        }
        log(actor.Location.X, actor.History[0], actor.History[1], history[0], history[1])
    }
}
`));
    const persistent = simulator(registerMap.data);
    for (let i = 0; i < 4; i++) persistent.step();
    expect(JSON.parse(JSON.stringify(persistent.logs)), "registers preserve the old value within a tick and snapshot each staged update").toStrictEqual([
        [4, 5, 8, 9, 11], [14, 6, 8, 6, 8], [42, 20, 30, 7, 8], [52, 21, 30, 7, 8],
    ]);

    writeUnit("resource-registers/first.bin", Buffer.from([17, 0]));
    writeUnit("resource-registers/second.bin", Buffer.from([29]));
    const resourceMap = build("resource-registers", writeUnit("resource-registers/main.flt", `
const First = readFile("first.bin")
const Second = readFile("second.bin")
type Reader interface {
    Read() int
    Write() int
}
type Sample struct { Values [2]int }
func (sample Sample) Read() int { return sample.Values[0] }
func (sample Sample) Write() int {
    if true {
        for i := range 1 { sample.Values[i] = 99 }
    }
    return sample.Values[0]
}
type Resource struct {
    File bytes
    View Reader
}
map "Resource register snapshots" {
    register resource Resource = Resource{File: First, View: Sample{Values: [2]int{2, 3}}}
    tick {
        sample := Sample{Values: [2]int{currentTick() + 9, 0}}
        var boxed Reader = sample
        candidate := resource
        candidate.View = boxed
        candidate.File = Second
        next resource = candidate
        sample.Values[0] = 45
        candidate.File = First
        log(resource.View.Read(), resource.View.Write(), resource.View.Read(),
            len(resource.File), resource.File[0], boxed.Read(), sample.Values[0])
    }
}
`));
    const resources = simulator(resourceMap.data, true);
    for (let tick = 0; tick < 3; tick++) resources.step();
    expect(JSON.parse(JSON.stringify(resources.logs)), "bytes and boxed concrete values survive register updates without aliasing").toStrictEqual([
        [2, 99, 2, 2, 17, 10, 45], [10, 99, 10, 1, 29, 11, 45], [11, 99, 11, 1, 29, 12, 45],
    ]);

    writeUnit("file-identity/first.bin", Buffer.from([7]));
    writeUnit("file-identity/second.bin", Buffer.from([7]));
    writeUnit("file-identity/empty-first.bin", Buffer.alloc(0));
    writeUnit("file-identity/empty-second.bin", Buffer.alloc(0));
    const identityMap = build("file-identity", writeUnit("file-identity/main.flt", `
const First = readFile("first.bin")
const FirstAgain = readFile("first.bin")
const Second = readFile("second.bin")
const EmptyFirst = readFile("empty-first.bin")
const EmptySecond = readFile("empty-second.bin")
map "File identity" { tick { log(sameFile(First, FirstAgain), sameFile(First, Second), sameFile(EmptyFirst, EmptySecond)) } }
`));
    const identity = simulator(identityMap.data);
    identity.step();
    expect(JSON.parse(JSON.stringify(identity.logs)), "sameFile identifies immutable import snapshots without comparing their contents").toStrictEqual([[true, false, true]]);

    const slicedProgram = `
type Task interface { Work() int }
type Worker struct { Count int }
func (worker Worker) Work() int {
    total := 0
    for range worker.Count { total = total + 1 }
    return total
}
map "Sliced work" {
    screen at (0, 0) size (2, 1) with { style = "solid", hold = true, slice = true }
    input button bit at (-5, 1) with { key = "F" }
    register saved int = 0
    script { output ready bit = saved == 0 }
    tick {
        next saved = saved + 1
        log("starting", currentTick())
        if currentTick() == 0 { pixel(0, 0, true, color.Blue) }
        var task Task = Worker{Count: 4100}
        work := task.Work()
        if currentTick() == 0 { pixel(1, 0, true, color.Green) }
        log(currentTick(), saved, work, button, mouseX())
    }
}
`;
    const slicedMap = build("sliced-work", writeSource("sliced-work", slicedProgram));
    const slicedDriver = slicedMap.data.find(tile => tile.type === 22 && tile.payload?.toString().includes("__fletcherEven"));
    expect(slicedDriver, "the sliced output uses the usual frame driver").toBeTruthy();
    for (const controllerLast of [false, true]) {
        const running = simulator(slicedMap.data, controllerLast);
        const signal = port(slicedMap.report, "ready");
        running.moveMouse(0.25, 0.10);
        running.step([], new Map(), [6]);
        expect(running.tileWrites, "a yielded frame must not paint its first pixel").toBe(0);
        expect(running.logs.length, "logs belong to the completed logical tick").toBe(0);
        expect(running.value(signal)).toBe(0);
        running.moveMouse(0.75, 0.10);
        running.step();
        expect(running.tileWrites, "both pixels commit after resumption").toBe(2);
        expect(running.tileAt({ x: 0, y: 0 }).extra).toBe(2);
        expect(running.tileAt({ x: 1, y: 0 }).extra).toBe(4);
        running.step();
        expect(running.value(slicedDriver), "queued Script Source writes are not visible after its transition").toBe(0);
        expect(running.value(signal), "the lamp has one more hop").toBe(0);
        running.step();
        expect(running.value(signal), "the last output publishes its green lamp signal during an unfinished tick").toBe(4);
        expect(running.tileWrites, "hold retains the completed frame across a tick with no pixels").toBe(2);
        expect(JSON.parse(JSON.stringify(running.logs)), "logical time, register reads, and external inputs remain stable across slices").toStrictEqual([
            ["starting", 0], [0, 0, 4100, true, 256], ["starting", 1], [1, 1, 4100, false, 768],
        ]);
        running.step();
        expect(running.value(slicedDriver), "the next committed output arrives through the normal driver").toBe(0);
        running.step();
        expect(running.value(signal)).toBe(0);
    }
    const discontinuous = simulator(slicedMap.data);
    discontinuous.moveMouse(0.25, 0.10);
    discontinuous.step([], new Map(), [6]);
    discontinuous.setTick(7);
    discontinuous.moveMouse(0.5, 0.10);
    discontinuous.step();
    expect(discontinuous.tileWrites, "a skipped host tick discards pending work").toBe(0);
    discontinuous.step();
    expect(JSON.parse(JSON.stringify(discontinuous.logs))).toStrictEqual([["starting", 0], [0, 0, 4100, false, 512]]);

    const resultProgram = `
type Pair struct { Values [2]int }
type Twins struct { Left Pair; Right Pair }

func fresh(first int) Pair { return Pair{Values: [2]int{first, 4}} }
func changed(pair Pair) Pair { pair.Values[0] = 7; return pair }
func pick(pair Pair, independent bit) Pair {
    if independent { return Pair{Values: [2]int{8, 9}} }
    return pair
}
func twins(pair Pair) Twins {
    local := pair
    return Twins{Left: local, Right: local}
}
func firstOf(pairs [1]Pair) Pair {
    for _, pair := range pairs { return pair }
    return Pair{}
}
func values(pair Pair) [2]int { local := pair; return local.Values }
func twice(pair Pair) (Pair, Pair) { local := pair; return local, local }
func mixed(pair Pair, replace bit) (Pair, Pair) {
    if replace { return fresh(39), pair }
    local := pair
    local.Values[0] = 38
    return local, pair
}

map "Returned snapshots" {
    tick {
        original := fresh(2)
        modified := changed(original)
        modified.Values[1] = 19
        borrowed := pick(original, false)
        borrowed.Values[0] = 21
        slots := twins(original)
        slots.Left.Values[1] = 23
        pairs := [1]Pair{original}
        element := firstOf(pairs)
        element.Values[1] = 26
        nested := values(original)
        nested[0] = 31
        left, right := twice(original)
        left.Values[1] = 32
        owned, sourceCopy := mixed(original, false)
        owned.Values[1] = 40
        sourceCopy.Values[0] = 41
        log(original.Values[0], original.Values[1], modified.Values[0], modified.Values[1],
            borrowed.Values[0], slots.Left.Values[1], slots.Right.Values[1], element.Values[1], pairs[0].Values[1],
            nested[0], left.Values[1], right.Values[1])
        log(owned.Values[0], owned.Values[1], sourceCopy.Values[0], sourceCopy.Values[1])
        owned, sourceCopy = mixed(original, true)
        sourceCopy.Values[1] = 42
        log(owned.Values[0], owned.Values[1], sourceCopy.Values[1], original.Values[1])
    }
}
`;
    const resultCopies = build("returned-snapshots", writeSource("returned-snapshots", resultProgram));
    const resultScript = resultCopies.data.find(tile => tile.payload?.includes("function __f"))?.payload.toString() ?? "";
    expect(resultScript, "a freshly allocated result enters its caller without a copy").toMatch(/let v\d+ = __f\d+\(2\);/);
    expect(resultScript, "a multi-result call copies only its borrowed result").toMatch(/const (v\d+) = __f\d+\(v\d+, false\);\s+const __t\d+ = \(\1\)\["item0"\];\s+const __t\d+ = __copy\d+\(\(\1\)\["item1"\]\);/);
    const copiedResults = simulator(resultCopies.data);
    copiedResults.step();
    const snapshots = [[2, 4, 7, 19, 21, 23, 4, 26, 4, 31, 32, 4], [38, 40, 41, 4], [39, 4, 42, 4]];
    expect(copiedResults.logs, "owned results transfer, while borrowed branches, shared fields, and array elements preserve snapshots").toStrictEqual(snapshots);

    const ownFields = build("struct-own-fields", writeSource("struct-own-fields", `
type Fields struct { __proto__ [1]int; constructor int; toJSON int }
func increment(value Fields) Fields {
    value.__proto__[0] = value.__proto__[0] + 1
    return value
}
map "Struct own fields" {
    screen at (0, 0) size (1, 1) with { style = "solid", slice = true }
    register saved Fields = Fields{toJSON: 9, constructor: 5, __proto__: [1]int{2}}
    register clock int = 0
    host tick { next clock = clock + 1 }
    tick {
        updated := increment(saved)
        log(saved.__proto__[0], updated.__proto__[0], updated.constructor, updated.toJSON)
        next saved = updated
    }
}
`));
    const ownFieldState = simulator(ownFields.data);
    ownFieldState.step();
    const checkpoint = ownFieldState.roundTripScriptState();
    const savedState = JSON.parse(checkpoint);
    const serialized = savedState.find(state => typeof state.reg === "string").reg;
    expect(serialized.split("\n").includes('{"toJSON":9,"constructor":5,"__proto__":[3]}'), "struct copies preserve keyed field order and serialize special property names as own fields").toBeTruthy();
    ownFieldState.step();
    ownFieldState.roundTripScriptState(checkpoint);
    ownFieldState.setTick(1);
    ownFieldState.step();
    expect(ownFieldState.logs, "a special field stays independently mutable before and after restoring an older snapshot").toStrictEqual([[2, 3, 5, 9], [3, 4, 5, 9], [3, 4, 5, 9]]);

    const largeText = "x".repeat(33_000);
    const registerStorage = build("large-register-storage", writeSource("large-register-storage", `
const Big = "${largeText}"
map "Large register storage" {
    screen at (0, 0) size (1, 1) with { style = "solid", slice = true }
    register value string = Big
    register frame int = 0
    register hostCounter int = 0
    host tick { next hostCounter = hostCounter + 1 }
    tick {
        log(frame, hostCounter, value == Big, value == Big + "!", value == "")
        if frame == 2 { next value = Big + "!" }
        if frame == 3 { next value = "" }
        if frame == 4 { next value = Big }
        next frame = frame + 1
    }
}
`));
    const originalStorage = simulator(registerStorage.data);
    const controller = snapshot => JSON.parse(snapshot).find(state => typeof state.reg === "string");
    const firstKey = state => "fletcherRegister0" + state.reg[1];
    originalStorage.step();
    const firstSave = originalStorage.roundTripScriptState();
    const firstStored = controller(firstSave);
    expect(firstStored.reg, "large values use a separate host key").toMatch(/^~0:/);
    expect(JSON.parse(firstStored[firstKey(firstStored)])).toBe(largeText);
    originalStorage.step();
    const bankedSave = originalStorage.roundTripScriptState();
    const bankedState = controller(bankedSave);
    expect(bankedState.reg.split("\n")[0], "unchanged large values keep their existing key").toBe(firstStored.reg.split("\n")[0]);
    originalStorage.step();
    const changed = controller(originalStorage.roundTripScriptState());
    expect(changed.reg, "new data goes to the inactive bank").toMatch(/^~1:/);
    expect(JSON.parse(changed[firstKey(changed)])).toBe(largeText + "!");
    expect(changed[firstKey(firstStored)], "committing a new bank preserves the previous value").toBe(firstStored[firstKey(firstStored)]);
    originalStorage.step();
    const inline = controller(originalStorage.roundTripScriptState());
    expect(inline.reg.split("\n")[0], "small values go back inline").toBe('""');
    originalStorage.step();
    const reused = controller(originalStorage.roundTripScriptState());
    expect(reused.reg).toMatch(/^~0:/);
    expect(reused.reg.split("\n")[0], "reusing a bank changes the snapshot token").not.toBe(firstStored.reg.split("\n")[0]);
    originalStorage.step();
    const expected = originalStorage.logs.slice(2);
    expect(expected).toStrictEqual([
        [2, 2, true, false, false], [3, 3, false, true, false],
        [4, 4, false, false, true], [5, 5, true, false, false],
    ]);
    const inlineSaves = [false, true].map(asArray => {
        const states = JSON.parse(firstSave);
        const state = states.find(item => typeof item.reg === "string");
        const entries = state.reg.split("\n");
        const key = firstKey(state);
        entries[0] = state[key];
        delete state[key];
        state.reg = asArray ? entries.map(value => JSON.parse(value)) : entries.join("\n");
        return JSON.stringify(states);
    });
    for (const [i, saved] of [bankedSave, ...inlineSaves].entries()) {
        const resumed = i === 0 ? originalStorage : simulator(registerStorage.data);
        resumed.logs.length = 0;
        resumed.roundTripScriptState(saved);
        if (i !== 0) {
            resumed.setTick(1);
            resumed.step();
            expect(controller(resumed.roundTripScriptState()).reg, "an unchanged legacy value moves out of line").toMatch(/^~0:/);
            resumed.logs.length = 0;
        }
        resumed.setTick(2);
        for (let tick = 2; tick < 6; tick++) resumed.step();
        expect(resumed.logs, "rewind and legacy snapshots restore the same register values").toStrictEqual(expected);
        expect(controller(resumed.roundTripScriptState()).reg, "restored maps use the current layout").toMatch(/^~0:/);
    }

    const slicedResults = resultProgram
        .replace('map "Returned snapshots" {', 'map "Sliced returned snapshots" {\n    screen at (0, 0) size (1, 1) with { style = "solid", slice = true }')
        .replace("func changed(pair Pair) Pair {", "func changed(pair Pair) Pair {\n    for range 4100 {}\n   ");
    const slicedSnapshots = simulator(build("sliced-returned-snapshots", writeSource("sliced-returned-snapshots", slicedResults)).data);
    slicedSnapshots.step();
    expect(slicedSnapshots.logs, "the owned result can suspend before returning").toStrictEqual([]);
    slicedSnapshots.step();
    expect(slicedSnapshots.logs, "resuming a composite return preserves snapshot semantics").toStrictEqual(snapshots);

    const replacedValues = build("sliced-owned-arguments", writeSource("sliced-owned-arguments", `
type Buffer struct { Data [2]int }
type Pair struct { Left Buffer; Right Buffer }
type Incrementer interface { Increment(amount int) Buffer }

func (buffer Buffer) Increment(amount int) Buffer {
    buffer.Data[0] = buffer.Data[0] + amount
    return buffer
}
func changeBoth(left Buffer, right Buffer) (Buffer, Buffer) {
    left.Data[0] = left.Data[0] + 3
    for range 5100 {}
    right.Data[0] = right.Data[0] + 6
    return left, right
}
func sharedArguments(target Buffer, previous Buffer) Buffer {
    target.Data[0] = 90
    target.Data[1] = previous.Data[0]
    return target
}
func overlappingTarget(value Buffer) (Buffer, int) {
    value.Data[0] = 50
    return value, 54
}
map "Replace owned values" {
    screen at (0, 0) size (1, 1) with { style = "solid", slice = true, sliceWork = 5000 }
    register saved Pair = Pair{Left: Buffer{Data: [2]int{2, 5}}, Right: Buffer{Data: [2]int{7, 3}}}
    tick {
        values := saved
        snapshot := values
        var boxed Incrementer = values.Left
        values.Left = values.Left.Increment(1)
        values.Right = sharedArguments(values.Right, values.Right)
        values.Left, values.Right = changeBoth(values.Left, values.Right)
        log(values.Left.Data[0], values.Right.Data[0], values.Right.Data[1])
        values.Left, values.Left.Data[0] = overlappingTarget(values.Left)
        log(values.Left.Data[0], saved.Left.Data[0], snapshot.Left.Data[0], saved.Right.Data[0], snapshot.Right.Data[0])
        boxFirst, boxSecond := boxed.Increment(10), boxed.Increment(20)
        log(boxFirst.Data[0], boxSecond.Data[0])
        next saved = values
    }
}
`));
    const replacementScript = replacedValues.data.find(tile => tile.payload?.includes("function* __tick"))?.payload.toString() ?? "";
    expect(replacementScript, "the callee can reuse an owned parameter").toMatch(/__ownedArguments & 1/);
    expect(replacementScript, "a parallel assignment transfers both nonoverlapping fields").toMatch(/yield\* __f\d+\(\(v\d+\)\["Left"\], \(v\d+\)\["Right"\], 3\)/);
    const replaced = simulator(replacedValues.data);
    replaced.step();
    expect(replaced.logs, "the moved values belong to the suspended tick").toStrictEqual([]);
    replaced.step();
    expect(replaced.logs, "copied arguments, overlapping destinations, and boxed receivers keep their value semantics").toStrictEqual([[6, 96, 7], [50, 2, 2, 7, 7], [12, 22]]);

    const indexBounds = build("script-index-bounds", writeSource("script-index-bounds", `
func paletteIndex(entry bits<8>) int {
    values := [256]int{42}
    return values[int(entry)]
}
func readBeforeAssignment(index int) int {
    array := [2]int{1, 2}
    value := array[index]
    index = 0
    return value
}
func changedLoopIndex(index int) int {
    array := [3]int{1, 2, 3}
    result := 0
    for position := range array {
        position = index
        result = result + array[position]
    }
    return result
}
map "Proven indices" {
    tick {
        var rows [16]int
        for index := range 16 { rows[index] = index + 1 }
        for index := range rows { rows[index] = rows[index] + 1 }
        raw := currentTick() - 1
        wrapped := ((raw & 3) << 2) | 3
        if raw == 1 { log(readBeforeAssignment(raw - 2)) }
        if raw == 2 { log(changedLoopIndex(raw + 1)) }
        if raw == 3 {
            var writeCheck [7]int
            writeCheck[int(bits<32>(0xfffffffc) + bits<32>(raw))] = 7
        }
        var lanes bits<16>
        lanes[wrapped] = true
        log(rows[wrapped], lanes[wrapped], paletteIndex(bits<8>(raw)))
    }
}
`));
    const boundsScript = indexBounds.data.find(tile => tile.payload?.includes("function __index"))?.payload.toString() ?? "";
    expect(boundsScript, "masked, loop, and byte indices fit their arrays").not.toMatch(/__index\([^\n]+, (?:16|256)\)/);
    expect(boundsScript, "a later assignment does not narrow an incoming parameter").toMatch(/__index\(v\d+, 2\)/);
    expect(boundsScript, "a mutated loop index still requires a check").toMatch(/__index\(v\d+, 3\)/);
    const indexed = simulator(indexBounds.data);
    indexed.step();
    expect(indexed.logs).toStrictEqual([[5, true, 42]]);
    expect(() => indexed.step()).toThrow(/index out of bounds: -1/);
    const changedIndex = simulator(indexBounds.data);
    changedIndex.setTick(3);
    expect(() => changedIndex.step()).toThrow(/index out of bounds: 3/);
    const signedIndex = simulator(indexBounds.data);
    signedIndex.setTick(4);
    expect(() => signedIndex.step()).toThrow(/index out of bounds: -1/);

    const arrays = build("uniform-script-arrays", writeSource("uniform-script-arrays", `
const Row = [1]int{4}
func row() [32]int { return [32]int{} }
map "Uniform script arrays" {
    tick {
        first, second := row(), row()
        first[0] = 7
        var matrix [16][32]int
        matrix[0][0] = 9
        rows := [16][1]int{Row, Row, Row, Row, Row, Row, Row, Row,
            Row, Row, Row, Row, Row, Row, Row, Row}
        rows[0][0] = 11
        log(first[0], second[0], matrix[0][0], matrix[1][0], rows[0][0], rows[1][0])
    }
}
`));
    const arrayScript = arrays.data.find(tile => tile.payload?.includes("function __index"))?.payload.toString() ?? "";
    expect(arrayScript, "identical scalar literals use a compact initializer").toMatch(/new Array\(32\)\.fill\(0\)/);
    const initialized = simulator(arrays.data);
    initialized.step();
    expect(initialized.logs, "each initialized array has independent storage").toStrictEqual([[7, 0, 9, 0, 11, 4]]);

    const tailCalls = build("script-tail-ownership", writeSource("script-tail-ownership", `
type Frame struct { Rows [32]int }
func change(frame Frame) Frame {
    for range 4100 {}
    frame.Rows[0] = frame.Rows[0] + 7
    return frame
}
func relay(seed int) Frame {
    var frame Frame
    frame.Rows[0] = seed
    return change(frame)
}
func paired(seed int) (Frame, int) {
    var frame Frame
    frame.Rows[0] = seed
    return change(frame), frame.Rows[0]
}
map "Tail argument storage" {
    screen at (0, 0) size (4, 4) with { style = "solid", slice = true, sliceWork = 4096 }
    tick {
        result := relay(2)
        other, prior := paired(3)
        log(result.Rows[0], other.Rows[0], prior)
    }
}
`));
    const tailScript = tailCalls.data.find(tile => tile.payload?.includes("function* __tick"))?.payload.toString() ?? "";
    expect(tailScript, "a direct return transfers its dead local argument").toMatch(/return \(yield\* __f\d+\(v\d+, 1\)\);/);
    const transferred = simulator(tailCalls.data);
    transferred.step();
    transferred.step();
    expect(transferred.logs).toStrictEqual([]);
    transferred.step();
    expect(transferred.logs, "a sibling result still reads the pre-call value").toStrictEqual([[9, 10, 3]]);

    const directWrites = build("sliced-direct-writes", writeSource("sliced-direct-writes", `
type Row struct { Values [2]int }
func indexForWrite() int {
    for range 4100 {}
    pixel(0, 0, true, color.Blue)
    return 1
}
func writeValue() int {
    for range 4100 {}
    pixel(0, 0, true, color.Red)
    return 19
}
map "Direct sliced writes" {
    screen at (0, 0) size (2, 1) with { style = "solid", slice = true, sliceWork = 4096 }
    tick {
        var row Row
        row.Values[indexForWrite()] = writeValue()
        mutable, fixed := 0, 0
        for i := range 3 {
            i, previous := 9, i
            mutable = mutable + previous
        }
        for i := range 3 { fixed = fixed + 2 * i }
        log(row.Values[0], row.Values[1], mutable, fixed)
    }
}
`));
    const written = simulator(directWrites.data);
    written.step();
    written.step();
    expect(written.logs).toStrictEqual([]);
    written.step();
    expect(written.logs).toStrictEqual([[0, 19, 3, 6]]);
    expect(written.tileAt({ x: 0, y: 0 }).extra, "the index runs before the RHS when both suspend").toBe(1);

    const slicedCalls = build("sliced-call-entry", writeSource("sliced-call-entry", `
type Source interface { Value(stamp int) int }
type Reading struct { Number int }
type DelayedReading struct { Number int; Steps int }
type QuickSource interface { Quick(stamp int) int }
func (reading Reading) Quick(stamp int) int { return reading.Number + stamp + hostTimeMillis() }
func (reading Reading) Value(stamp int) int { return reading.Number + stamp + hostTimeMillis() }
func (reading DelayedReading) Value(stamp int) int {
    for range reading.Steps {}
    return reading.Number + stamp + hostTimeMillis()
}
func readClock() int { return hostTimeMillis() }
func collect(first int, second int) (int, int, int) { return first, second, hostTimeMillis() }

map "Sliced call entry" {
    screen at (0, 0) size (1, 1) with { style = "solid", slice = true }
    tick {
        var source Source = Reading{Number: 7}
        if currentTick() == 0 {
            for range 4095 {}
            first, second, body := collect(hostTimeMillis(), readClock())
            var delayed Source = DelayedReading{Number: 10, Steps: 2}
            log(first, second, body, source.Value(0), Reading{Number: 9}.Value(0), delayed.Value(0))
        } else if currentTick() == 1 {
            for range 4095 {}
            log(source.Value(readClock()))
        } else if currentTick() == 2 {
            source = DelayedReading{Number: 10, Steps: 4096}
            log(source.Value(hostTimeMillis()))
        } else {
            var quick QuickSource = Reading{Number: 8}
            for range 4095 {}
            log(quick.Quick(readClock()))
        }
    }
    host tick { log("host", readClock()) }
}
`));
    const callController = slicedCalls.data.find(tile => tile.payload?.includes("function* __tick()"));
    const callScript = callController?.payload.toString() ?? "";
    expect(callScript, "a straight-line function uses the direct sliced path").toMatch(/function __f\d+\([^)]*\) \{\s*--\$b;/);
    expect(callScript, "a leaf interface implementation uses direct dispatch").toMatch(/\["Value"\]: __f\d+/);
    expect(callScript, "a looping implementation of the same interface stays resumable").toMatch(/\["Value"\]: \{ generator: __f\d+ \}/);
    expect(callScript, "an interface call passes its argument directly through the wrapper").toMatch(/function\* __dispatch1\(receiver, method, arg0\)/);
    expect(callScript, "an all-leaf interface call skips the generator wrapper").toMatch(/__methods\[__dispatchValue\d+_0\.t\]\["Quick"\]\(/);
    const calls = simulator(slicedCalls.data, false, undefined, tick => 1000 + tick * 100);
    calls.step();
    expect(calls.logs, "the nested argument spends the last slot before the outer body runs").toStrictEqual([["host", 1100]]);
    calls.step();
    expect(calls.logs, "resumption retains evaluated arguments and both interface implementations work").toStrictEqual([["host", 1100], [1100, 1100, 1200, 1207, 1209, 1210], ["host", 1200]]);
    calls.step();
    expect(calls.logs.at(-1), "direct dispatch suspends after its argument spends the final slot").toStrictEqual(["host", 1300]);
    expect(calls.logs.length).toBe(4);
    calls.step();
    expect(calls.logs.slice(-2), "the leaf receives the argument evaluated before resumption").toStrictEqual([[2707], ["host", 1400]]);
    calls.step();
    expect(calls.logs.slice(-2), "the looping implementation can still suspend mid-body").toStrictEqual([["host", 1400], ["host", 1500]]);
    calls.step();
    expect(calls.logs.slice(-2), "mixed interface dispatch resumes the looping implementation").toStrictEqual([[3110], ["host", 1600]]);
    calls.step();
    expect(calls.logs.at(-1), "the leaf-only call still respects the entry checkpoint").toStrictEqual(["host", 1700]);
    calls.step();
    expect(calls.logs.slice(-2), "direct dispatch preserves evaluated arguments").toStrictEqual([[3508], ["host", 1800]]);

    const scratchArrays = build("deferred-array-default", writeSource("deferred-array-default", `
func replacement() [128]int {
    var rows [128]int
    rows[127] = 13
    return rows
}

func sample() int { return 19 }

map "Deferred array default" {
    screen at (0, 0) size (1, 1) with { style = "solid", slice = true }
    tick {
        var rows [128]int
        if currentTick() != 0 { rows = replacement() } else { for range 4096 {} }
        rows[7] = sample()
        log(rows[7], rows[127])
    }
}
`));
    const scratchController = scratchArrays.data.find(tile => tile.payload?.includes("function* __tick()"));
    expect(scratchController?.payload.toString() ?? "").toMatch(/v\d+ \?\?= new Array\(128\)\.fill\(0\)/);
    const scratchScene = simulator(scratchArrays.data);
    scratchScene.step();
    expect(scratchScene.logs, "the write suspends after resolving its array destination").toStrictEqual([]);
    scratchScene.step();
    scratchScene.step();
    expect(scratchScene.logs, "lazy defaults and whole-array replacements retain their values").toStrictEqual([[19, 0], [19, 13]]);

    const bufferedMap = build("buffered-sliced-work", writeSource("buffered-sliced-work",
        slicedProgram.replace('key = "F" }', 'key = "F", buffer = true }')));
    const buffered = simulator(bufferedMap.data);
    buffered.step();
    buffered.step([], new Map(), [6]);
    buffered.step();
    expect(buffered.logs.length, "the first logical tick completes after its slices").toBe(2);
    expect(buffered.logs[1][3], "a buffered key pressed during a slice belongs to the next logical tick").toBe(false);
    buffered.step();
    expect(buffered.logs.at(-1)[3], "a buffered key pulse survives until the next snapshot").toBe(true);
    buffered.step([], new Map(), [6]);
    buffered.setTick(20);
    buffered.step();
    buffered.step();
    expect(buffered.logs.at(-1)[3], "a host-tick discontinuity clears a pending buffered key").toBe(false);

    const keyId = [6, 17, 18, 23, 4];
    const groupedSource = slicedProgram
        .replace('input button bit at (-5, 1) with { key = "F" }', [
            'input button bit at (-5, 1) with { key = "F", buffer = true }',
            'input strafe bit at (-5, 4) with { key = "Q", buffer = true }',
            'input fire bit at (-5, 7) with { key = "R", buffer = true }',
            'input forward bit at (-5, 10) with { key = "W", buffer = true }',
            'input right bit at (-5, 13) with { key = "D", buffer = true }',
        ].join("\n    "))
        .replace("log(currentTick(), saved, work, button, mouseX())",
            "log(currentTick(), button, strafe, fire, forward, right)");
    const groupedMap = build("grouped-keys", writeSource("grouped-keys", groupedSource));
    const gate = groupedMap.data.find(tile => tile.type === 10);
    expect(gate, "buffered keyboard groups use a physical OR gate").toBeTruthy();
    const adjacentKeys = groupedMap.data.filter(tile => tile.type === 21 &&
        Math.abs(tile.x - gate.x) + Math.abs(tile.y - gate.y) === 1);
    expect(adjacentKeys.map(tile => tile.extra).sort((a, b) => a - b), "the four original key IDs drive the native group").toStrictEqual(keyId.slice(0, 4));
    const grouped = simulator(groupedMap.data);
    const keyMask = mask => keyId.filter((_, bit) => (mask & (1 << bit)) !== 0);
    const groupedExpected = [];
    let pendingMask = 0;
    for (let logical = 0; logical < 32; logical++) {
        const boundaryMask = logical === 0 ? 0 : logical ^ 7;
        const slicedMask = logical ^ 16;
        grouped.step([], new Map(), keyMask(boundaryMask));
        grouped.step([], new Map(), keyMask(slicedMask));
        groupedExpected.push([logical, ...keyId.map((_, bit) => ((pendingMask | boundaryMask) & (1 << bit)) !== 0)]);
        pendingMask = slicedMask;
    }
    grouped.setTick(100);
    grouped.step([], new Map(), [23]);
    grouped.step();
    groupedExpected.push([32, false, false, false, true, false]);
    expect(grouped.logs.filter(row => row.length === 6), "grouped keys preserve same-slice, buffered, combined and reset samples").toStrictEqual(groupedExpected);

    const unslicedMap = build("unsliced-work", writeSource("unsliced-work", slicedProgram.replace("slice = true", "slice = false")));
    const unsliced = simulator(unslicedMap.data);
    unsliced.step();
    expect(unsliced.logs[1][2], "unsliced work finishes in the same host callback").toBe(4100);

    const busProgram = `
map "Mixed output drivers" {
    screen at (0, 0) size (1, 1) with { style = "solid", slice = true }
    input incoming bit at (27, 2) with { key = "F" }
    register packets [2]bits<3> = [2]bits<3>{0, 5}
    register sequence int = 0
    script {
        output word bits<3> at (4, 2) = packets[1]
        output phase bit at (4, 5) = sequence % 2 == 0
        output guarded bit at (30, 2) = currentTick() < 0
    }
    tick {
        next packets = [2]bits<3>{0, bits<3>(sequence + 6)}
        next sequence = sequence + 1
    }
}`;
    const bus = build("sliced-output-bus", writeSource("sliced-output-bus", busProgram));
    const plainBus = build("unsliced-output-bus", writeSource("unsliced-output-bus", busProgram.replace("slice = true", "slice = false")));
    const lamps = [{ x: 4, y: 2 }, { x: 12, y: 2 }, { x: 20, y: 2 }, { x: 4, y: 5 }, { x: 30, y: 2 }];
    const drivers = lamps.map(({ x, y }) => ({ x: x - 1, y }));
    expect(bus.data.length, "batching reuses the output driver positions").toBe(plainBus.data.length);
    for (const controllerLast of [false, true]) {
        let reads = 0;
        const circuit = simulator(bus.data, controllerLast, key => {
            if (key === "__fletcherEven" || key === "__fletcherOdd") reads++;
        });
        const plain = simulator(plainBus.data, controllerLast);
        expect(drivers.map(pos => circuit.tileAt(pos).type), "one Script Source drives the isolated lanes; the incoming keyboard arrow keeps its neighbor a Script Source").toStrictEqual([22, 1, 1, 1, 22]);
        expect(drivers.map(pos => plain.tileAt(pos).type)).toStrictEqual([22, 22, 22, 22, 22]);
        expect(drivers.every(pos => circuit.tileAt(pos).rotation === 1), "each driver faces its adjacent lamp").toBeTruthy();
        expect(lamps.every(pos => circuit.tileAt(pos).type === 27 && circuit.tileAt(pos).extra === 0x14)).toBeTruthy();
        for (let tick = 0; tick < 14; tick++) {
            const keys = tick === 5 ? [6] : [];
            circuit.step([], new Map(), keys);
            plain.step([], new Map(), keys);
            const logical = tick - 2;
            const word = logical < 0 ? 0 : (logical + 5) & 7;
            const expected = [word & 1, (word >>> 1) & 1, (word >>> 2) & 1, Number(logical >= 0 && logical % 2 === 0), 0];
            expect(lamps.map(pos => Number(circuit.value(pos) > 0)), "sliced lamps at host tick " + tick).toStrictEqual(expected);
            expect(lamps.map(pos => Number(plain.value(pos) > 0)), "unsliced lamps at host tick " + tick).toStrictEqual(expected);
            expect(reads, "one previous-frame read for the batch and one for the guarded driver").toBe((tick + 1) * 2);
        }
    }

    const preservedMap = build("sliced-preserve-screen", writeSource("sliced-preserve-screen", `
map "Sliced preserve screen" {
    screen at (0, 0) size (2, 2) with { style = "solid", hold = true, slice = true }
    tick {
        if currentTick() == 0 {
            pixel(0, 0, true, color.Blue)
            pixel(0, 1, true, color.Red)
        }
        if currentTick() == 1 {
            preserveScreen()
            pixel(1, 0, true, color.Green)
        }
        if currentTick() == 2 {
            preserveScreen(1, 1)
            pixel(1, 0, true, color.Green)
        }
    }
}
`));
    const preserved = simulator(preservedMap.data);
    preserved.step();
    expect(preserved.tileAt({ x: 0, y: 0 }).extra, "the initial sliced frame commits").toBe(2);
    preserved.step();
    expect(preserved.tileAt({ x: 0, y: 0 }).extra, "preserveScreen retains the prior committed color").toBe(2);
    expect(preserved.tileAt({ x: 1, y: 0 }).extra, "the overlay is added to the preserved sliced frame").toBe(4);
    preserved.step();
    expect(preserved.tileAt({ x: 0, y: 0 }).extra, "unselected rows keep the current frame's background").toBe(7);
    expect(preserved.tileAt({ x: 0, y: 1 }).extra, "the selected row reuses the previously committed colors").toBe(1);
    const meltMap = build("sliced-screen-reveal", writeSource("sliced-screen-reveal", `
map "Sliced screen reveal" {
    screen at (0, 0) size (2, 2) with { style = "solid", hold = true, slice = true }
    register start string = ""
    register end string = ""
    tick {
        if currentTick() == 0 {
            pixel(0, 0, true, color.Blue)
            pixel(1, 0, true, color.Blue)
            pixel(0, 1, true, color.Blue)
            pixel(1, 1, true, color.Blue)
            next start = captureScreen(false)
        }
        if currentTick() == 1 {
            pixel(0, 0, true, color.Green)
            pixel(1, 0, true, color.Green)
            pixel(0, 1, true, color.Green)
            pixel(1, 1, true, color.Green)
            next end = captureScreen(false)
        }
        if currentTick() == 2 { revealScreen(start, end, [1]int{1}, 2) }
    }
}
`));
    const melt = simulator(meltMap.data);
    melt.step(); melt.step(); melt.step();
    expect(melt.tileAt({ x: 0, y: 0 }).extra, "the reveal uses the destination above each column split").toBe(4);
    expect(melt.tileAt({ x: 1, y: 1 }).extra, "the reveal scrolls the source below each column split").toBe(2);
    const longTickMap = build("long-logical-tick", writeSource("long-logical-tick", `
map "Long logical tick" {
    screen at (0, 0) size (1, 1) with { style = "solid", slice = true }
    tick {
        pixel(0, 0, true)
        total := 0
        for range 2000001 { total = total + 1 }
        log(total)
    }
}
`));
    const longTick = simulator(longTickMap.data);
    for (let i = 0; i < 488; i++) longTick.step();
    expect(longTick.tileWrites, "long logical ticks keep their pixels staged").toBe(0);
    longTick.step();
    expect(longTick.tileWrites, "long logical ticks still commit").toBe(1);
    expect(longTick.logs[0][0]).toBe(2000001);

    const repaint = build("repaint", writeSource("repaint", `
map "In-place repaint" {
    screen at (0, 0) size (2, 1) with { style = "solid" }
    place wall at (-1, 0) with { color = "red" }
    tick {
        pixel(-1, 0, true, color.White)
        pixel(1, 0, true, color.Orange)
        pixel(1, 0, false)
        if currentTick() == 1 {
            pixel(0, 0, true, color.Blue)
        } else {
            pixel(0, 0, true, color.Purple)
        }
    }
}
`));
    const paint = simulator(repaint.data);
    for (const [color, writes] of [[2, 1], [6, 2], [6, 2]]) {
        paint.step();
        expect(paint.tileAt({ x: -1, y: 0 }).extra, "clipping must leave adjacent cells alone").toBe(1);
        expect(paint.tileAt({ x: 0, y: 0 }).extra).toBe(color);
        expect(paint.tileAt({ x: 1, y: 0 }).extra, "the last pixel call in a frame wins").toBe(7);
        expect(paint.tileWrites).toBe(writes);
    }

    const scaled = simulator(build("scaled-solid-screen", writeSource("scaled-solid-screen", `
map "Scaled solid screen" {
    screen at (-3, 4) size (2, 2) with { style = "solid", scale = 3, slice = true, hold = true }
    place wall at (3, 4) with { color = "green" }
    tick {
        if currentTick() < 2 {
            pixel(1, 0, true, color.Red, 23)
            pixel(2, 0, true, color.White)
            log(captureScreen(false), pixelIndexAt(1, 0), pixelIndexAt(2, 0))
        }
        if currentTick() == 2 { pixel(1, 0, false) }
    }
}
`)).data);
    for (const [color, writes] of [[1, 9], [1, 9], [7, 18]]) {
        scaled.step();
        scaled.roundTripScriptState();
        for (let y = 4; y < 10; y++)
            for (let x = -3; x < 3; x++)
                expect(scaled.tileAt({ x, y }).extra).toBe(x >= 0 && y < 7 ? color : 7);
        expect(scaled.tileAt({ x: 3, y: 4 }).extra, "scaling keeps the neighboring tile outside the screen").toBe(4);
        expect(scaled.tileWrites, "repaints only when the logical pixel changes").toBe(writes);
    }
    expect(scaled.logs, "capture and indices use logical coordinates").toStrictEqual([["7177", 23, -1], ["7177", 23, -1]]);
    diagnostic("lamp-screen-scale", 'map "Lamp scale" { screen at (0, 0) size (1, 1) with { scale = 2 } }', /screen scale requires/);
    diagnostic("zero-screen-scale", 'map "Zero scale" { screen at (0, 0) size (1, 1) with { style = "solid", scale = 0 } }', /screen scale requires/);
    diagnostic("oversize-screen-scale", 'map "Big scale" { screen at (0, 0) size (1, 1) with { style = "solid", scale = 524288 } }', /screen alone exceeds/);

    const arrowDisplay = simulator(build("arrow-screen", writeSource("arrow-screen", `
map "Native arrow screen" {
    screen at (-3, 4) size (2, 2) with { style = "arrows", slice = true, hold = true }
    tick {
        if currentTick() == 0 { pixel(1, 0, true, color.Red) }
        if currentTick() == 1 { pixel(1, 0, true, color.Blue) }
        if currentTick() == 2 { pixel(1, 0, true, color.White) }
        if currentTick() == 7 { pixel(1, 0, false) }
        log(captureScreen(false))
    }
}
`)).data);
    const lane = (x, y) => Array.from({ length: 4 }, (_, offset) => ({ x: x + offset, y }));
    for (const [y, type] of [[4, 1], [5, 19], [6, 28], [7, 27]])
        expect(lane(1, y).map(point => arrowDisplay.tileAt(point).type)).toStrictEqual(Array(4).fill(type));
    expect(lane(1, 7).map(point => arrowDisplay.tileAt(point).extra)).toStrictEqual([1, 2, 4, 3]);
    for (const mask of [0, 0, 0, 1, 2, 15, 15, 15, 15, 15, 0, 0]) {
        arrowDisplay.step();
        arrowDisplay.roundTripScriptState();
        expect(lane(1, 7).map((point, index) => arrowDisplay.value(point))).toStrictEqual([1, 2, 4, 3].map((color, index) => (mask >> index) & 1 ? color : 0));
        expect([...lane(-3, 7), ...lane(1, 11)].every(point => arrowDisplay.value(point) === 0), "pixel circuits stay isolated").toBeTruthy();
    }
    expect(arrowDisplay.logs.slice(0, 3)).toStrictEqual([["7177"], ["7277"], ["7077"]]);
    expect(arrowDisplay.tileWrites, "frame presentation only pulses the physical flip-flops").toBe(0);
    diagnostic("arrow-screen-scale", 'map "Wrong scale" { screen at (0, 0) size (1, 1) with { style = "arrows", scale = 2 } }', /requires scale = 4/);
    diagnostic("arrow-screen-crossing", `map "Arrow screen crossing" {
        screen at (0, 0) size (1, 1) with { style = "arrows" }
        place arrow at (0, -1) facing down
    }`, /intersects/);

    const rgbScreen = simulator(build("rgb-screen", writeSource("rgb-screen", `
map "Mixed RGB screen" {
    screen at (-3, 4) size (3, 2) with { style = "rgb", slice = true, hold = true }
    register saved string = ""
    tick {
        if currentTick() < 2 {
            var palette [256]bits<24>
            palette[9], palette[10] = 0x404046, 0xff0000
            if currentTick() == 1 { palette[9] = 0x808080 }
            screenPalette(palette)
            pixel(0, 0, true, color.Green, 9)
            pixel(1, 0, true, color.Green, 10)
            pixel(2, 1, true, color.Yellow)
            log(pixelIndexAt(0, 0))
            if currentTick() == 0 { next saved = captureScreen(false) }
        }
        if currentTick() == 2 { revealScreen(saved, saved, [2]int{0, 0}, 2) }
        if currentTick() == 3 { pixel(0, 0, true, color.Blue, 9) }
        if currentTick() == 4 {
            var palette [256]bits<24>
            palette[9], palette[10] = 0x8a735e, 0x14286e
            screenPalette(palette)
            pixel(0, 0, true, color.White, 9)
            pixel(1, 0, true, color.White, 10)
        }
    }
}
`)).data);
    const quad = (left, top = 4) => [[left, top], [left + 1, top], [left, top + 1], [left + 1, top + 1]]
        .map(([x, y]) => rgbScreen.tileAt({ x, y }).extra);
    for (const [first, second, corner, writes] of [
        [[0, 7, 7, 7], [1, 1, 1, 1], 3, 9],
        [[0, 7, 7, 0], [1, 1, 1, 1], 3, 10],
        [[0, 7, 7, 7], [1, 1, 1, 1], 3, 11],
        [[2, 2, 2, 2], [7, 7, 7, 7], 7, 23],
    ]) {
        rgbScreen.step();
        rgbScreen.roundTripScriptState();
        expect(quad(-3)).toStrictEqual(first);
        expect(quad(-1)).toStrictEqual(second);
        expect(quad(1, 6)).toStrictEqual([corner, corner, corner, corner]);
        expect(rgbScreen.tileWrites, "each changed physical tile repaints once").toBe(writes);
    }
    expect(rgbScreen.logs, "palette changes retain the original pixel index").toStrictEqual([[9], [9]]);
    rgbScreen.step();
    const wallTints = [[255, 255, 255], [255, 0, 0], [128, 179, 255], [255, 255, 0],
        [0, 230, 0], [255, 179, 26], [204, 153, 230], [0, 0, 0]];
    const mixed = left => quad(left).reduce((sum, id) => sum.map((channel, i) => channel + wallTints[id][i]), [0, 0, 0]);
    const brown = mixed(-3);
    const blue = mixed(-1);
    expect(brown[0] > brown[1] && brown[1] > brown[2], "muted brown stays warm").toBeTruthy();
    expect(blue[2] > Math.max(blue[0], blue[1]), "deep blue stays blue").toBeTruthy();
    diagnostic("rgb-screen-scale", 'map "Wrong scale" { screen at (0, 0) size (1, 1) with { style = "rgb", scale = 3 } }', /requires scale = 2/);
    diagnostic("rgb-screen-palette-shape", `map "Invalid palette" {
        screen at (0, 0) size (1, 1) with { style = "rgb" }
        tick { screenPalette([1]bits<24>{0}) }
    }`, /requires a \[256\]bits<24> palette/);

    const lampScreen = simulator(build("rgb-lamp-screen", writeSource("rgb-lamp-screen", `
map "Latched RGB screen" {
    screen at (-3, 4) size (2, 1) with { style = "rgb-lamps", slice = true, hold = true }
    tick {
        if currentTick() == 0 || currentTick() == 2 {
            var shades [256]bits<24>
            shades[3] = 0x700000
            if currentTick() == 2 { shades[3] = 0xff0000 }
            screenPalette(shades)
            pixel(0, 0, true, color.White, 3)
        }
        if currentTick() == 4 { pixel(0, 0, false) }
    }
}
`)).data);
    const redPair = [{ x: -3, y: 4 }, { x: -2, y: 4 }];
    expect(redPair.map(point => lampScreen.tileAt(point).rotation)).toStrictEqual([1, 3]);
    expect(lampScreen.tileAt({ x: -2, y: 5 }).type).toBe(25);
    for (const [tick, level] of [0, 1, 1, 1, 1, 0].entries()) {
        lampScreen.step();
        lampScreen.roundTripScriptState();
        expect(redPair.map(point => Number(lampScreen.value(point) !== 0))).toStrictEqual([level, level]);
        expect(lampScreen.value({ x: 0, y: 4 }), "adjacent RGB pixels retain separate signals").toBe(0);
        expect(lampScreen.tileWrites, "only a brightness transition rewrites the lamp").toBe(tick < 2 ? 0 : tick < 4 ? 1 : 2);
    }

    const nativeTap = build("buffered-native-tap", writeSource("buffered-native-tap", `
map "Buffered native tap" {
    screen at (0, 8) size (1, 1) with { style = "solid", slice = true, sliceWork = 5000 }
    place key at (-1, 0) facing right with { key = 1 }
    place key at (1, 0) facing left with { key = 4 }
    place lamp at (0, 0) with { color = "red" }
    input turn bit at (0, 0) with { tap = true, buffer = true }
    tick {
        if currentTick() == 0 {
            for range 6000 { pixel(0, 0, false) }
        }
        log(turn)
    }
}
`));
    expect(nativeTap.data.some(tile => tile.payload?.includes(Buffer.from("$b = 5000;")))).toBeTruthy();
    const tapSim = simulator(nativeTap.data);
    tapSim.step();
    tapSim.step([], new Map(), [4]);
    tapSim.step();
    tapSim.step([], new Map(), [1]);
    tapSim.step();
    expect(tapSim.logs, "sliced logic samples the physical OR without losing brief inputs").toStrictEqual([[false], [true], [true], [false]]);
    diagnostic("missing-native-tap", 'map "Missing tap" { input value bit at (0, 0) with { tap = true } }', /requires a placed tile/);

    const nativeTapBus = build("manual-tap-bus", writeSource("manual-tap-bus", `
map "Manual bus to native outputs" {
    place arrow at (0, 0) facing right
    place arrow at (0, 2) facing right
    input manual bits<2> at (0, 0) with { tap = true, tapPitch = 2 }
    circuit { output parity bit = manual[0] != manual[1] }
}
`));
    expect(nativeTapBus.data.every(tile => tile.type !== 33 && tile.type !== 22), "the manual tap feeds a script-free circuit").toBeTruthy();
    expect(nativeTapBus.report).toMatch(/parity\s+circuit/);
    const tapBusSim = simulator(nativeTapBus.data);
    for (const [inputs, expected] of [[[0, 0], 0], [[0, 1], 1], [[1, 1], 0], [[1, 0], 1]]) {
        const driven = new Map([["0,0", inputs[0]], ["0,2", inputs[1]]]);
        for (let step = 0; step < 120; step++) tapBusSim.step([], driven);
        expect(Number(tapBusSim.value(port(nativeTapBus.report, "parity")) > 0)).toBe(expected);
    }
    diagnostic("missing-bus-tap-lane", `map "Missing lane" {
        place arrow at (0, 0) facing right
        input inputBus bits<2> at (0, 0) with { tap = true, tapPitch = 3 }
    }`, /requires a placed tile at \(0, 3\)/);
    diagnostic("buffered-bus-tap", 'map "Buffered bus" { input bus bits<2> at (0, 0) with { tap = true, buffer = true } }', /Buffered input taps require a bit port/);
    diagnostic("tap-pitch-without-tap", 'map "Wrong pitch" { input bus bits<2> with { tapPitch = 2 } }', /requires a bits port with tap = true/);
    const compactOutput = build("compact-output", writeSource("compact-output", `
func pack(manual bits<2>) bits<3> {
    packet := bits<3>(manual)
    packet[2] = manual[0] && manual[1]
    return packet
}
map "Compact output" {
    place arrow at (0, 0) facing right
    place arrow at (0, 2) facing right
    input manual bits<2> at (0, 0) with { tap = true, tapPitch = 2 }
    circuit {
        output packet bits<3> at (24, 24) with { pitch = 2 } = pack(manual)
    }
    script { output marker bits<3> with { pitch = 3 } = 5 }
}
`));
    const packet = [24, 26, 28].map(x => ({x, y: 24}));
    const compactSim = simulator(compactOutput.data);
    const route = routeTicks(compactOutput.report, "packet");
    const values = [1, 3, 2, 0, 3];
    for (let host = 0; host < values.length + route; host++) {
        const sent = values[host] ?? 0;
        compactSim.step([], new Map([["0,0", sent & 1], ["0,2", (sent >> 1) & 1]]));
        if (host >= route) {
            const expected = values[host - route];
            expect(packet.map(lane => Number(compactSim.value(lane) > 0)), "dense output lanes retain a common route latency").toStrictEqual([expected & 1, (expected >> 1) & 1, +(expected === 3)]);
        }
    }
    expect(packet.every(lane => compactSim.tileAt(lane)?.type === 27), "fixed output uses the specified horizontal pitch").toBeTruthy();
    const marker = port(compactOutput.report, "marker");
    expect([0, 3, 6].map(offset => Number(compactSim.value({x: marker.x + offset, y: marker.y}) > 0)), "automatic scripted output uses its specified pitch").toStrictEqual([1, 0, 1]);
    diagnostic("zero-output-pitch", 'map "Zero pitch" { output bus bits<2> with { pitch = 0 } = 0 }', /must be a positive tile count/);
    diagnostic("adjacent-forwarding-outputs", 'map "Adjacent outputs" { output bus bits<2> at (0, 0) with { pitch = 1, forward = "right" } = 0 }',
        /need at least two tiles of pitch/);
    diagnostic("scalar-output-pitch", 'map "Scalar pitch" { output lamp bit with { pitch = 2 } = true }', /requires a bits port/);
    diagnostic("nonsliced-budget", 'map "No slicing" { screen at (0, 0) size (1, 1) with { style = "solid", sliceWork = 5000 } }', /sliceWork requires/);

    const keyPairs = build("native-key-pairs", writeSource("native-key-pairs", `
map "Native key pairs" {
    screen at (0, 8) size (1, 1) with { style = "solid", slice = true, sliceWork = 5000 }
    input held bit at (0, 0) with { keys = "AD", buffer = true }
    input turning bit at (8, 0) with { keys = "AD", combine = "xor", buffer = true }
    circuit { output heldLight bit at (2, 0) = held }
    tick {
        if currentTick() == 0 {
            for range 6000 { pixel(0, 0, false) }
        }
        log(held, turning)
    }
}
`));
    const pairSim = simulator(keyPairs.data);
    for (const [x, type] of [[0, 10], [8, 17]]) {
        expect(pairSim.tileAt({x, y: 0}).type).toBe(type);
        expect(pairSim.tileAt({x: x - 1, y: 0}).extra).toBe(1);
        expect(pairSim.tileAt({x, y: -1}).extra).toBe(4);
    }
    expect(keyPairs.data.filter(tile => tile.type === 33).length, "key logic emits no additional script block").toBe(1);
    pairSim.step();
    pairSim.step([], new Map(), [4]);
    pairSim.step();
    expect(Number(pairSim.value({x: 2, y: 0}) > 0), "Blue Arrow's two-cell output reaches native consumers").toBe(1);
    pairSim.step([], new Map(), [1, 4]);
    pairSim.step([], new Map(), [1]);
    pairSim.step();
    expect(pairSim.logs).toStrictEqual([[false, false], [true, true], [true, false], [true, true], [false, false]]);
    diagnostic("key-group-repeated", 'map "Invalid group" { input value bit at (0, 0) with { keys = "AaD" } }', /distinct Logic Arrows keys/);
    diagnostic("key-group-named-repeat", 'map "Repeated names" { input value bit at (0, 0) with { keys = "Ctrl ctrl" } }', /distinct Logic Arrows keys/);
    diagnostic("key-group-xor-size", 'map "Invalid XOR" { input value bit at (0, 0) with { keys = "WASD", combine = "xor" } }', /XOR input keys must name two distinct/);
    const namedKeys = build("named-key-inputs", writeSource("named-key-inputs", `
map "Named key inputs" {
    screen at (0, 8) size (1, 1) with { style = "solid", slice = true }
    input action bit at (0, 0) with { keys = "R Ctrl", buffer = true }
    input accept bit at (8, 0) with { key = "Enter", buffer = true }
    tick { log(action, accept) }
}
`));
    const namedSim = simulator(namedKeys.data);
    expect(namedSim.tileAt({x: 0, y: 0}).type, "the named group is a native OR").toBe(10);
    expect(namedKeys.data.filter(tile => tile.type === 21).map(tile => tile.extra).sort((a,b) => a - b)).toStrictEqual([18, 50, 53]);
    for (const scan of [[18], [53], [50], [18, 53, 50], []]) namedSim.step([], new Map(), scan);
    expect(namedSim.logs).toStrictEqual([[true, false], [true, false], [false, true], [true, true], [false, false]]);
    diagnostic("key-group-gate-reads-xor", 'map "Invalid gated XOR" { input value bit at (0, 0) with { keys = "WS", combine = "xor", gateReads = true, buffer = true } }', /requires a buffered OR/);
    const automaticKeyPair = build("automatic-key-pair", writeSource("automatic-key-pair", `
map "Automatic key pair" {
    screen at (0, 0) size (1, 1) with { style = "solid" }
    input pair bit with { keys = "AD" }
    input plain bit
    output light bit = pair
}
`));
    const automaticSim = simulator(automaticKeyPair.data);
    const screenCell = automaticSim.tileAt({x: 0, y: 0});
    expect(screenCell && ![10, 19, 21, 24].includes(screenCell.type), "automatic inputs do not overlap the rendered screen").toBeTruthy();
    const automaticHub = automaticKeyPair.data.find(tile => tile.type === 10);
    expect(automaticHub, "an unanchored symbolic group receives an automatic collector").toBeTruthy();
    expect(automaticKeyPair.data.filter(tile => tile.type === 21).length, "the automatic collector keeps both physical keys").toBe(2);
    const automaticLight = port(automaticKeyPair.report, "light");
    for (let tick = 0; tick < 96; tick++) automaticSim.step([], new Map(), [1]);
    expect(Number(automaticSim.value(automaticLight) > 0), "the automatically placed key group drives native routing").toBe(1);
    const blockedKeyPair = build("blocked-automatic-key-pair", writeSource("blocked-automatic-key-pair", `
map "Blocked automatic key pair" {
    place wall at (2, 0)
    input pair bit with { keys = "AD" }
    output light bit = pair
}
`));
    const blockedHub = blockedKeyPair.data.find(tile => tile.type === 10);
    expect(blockedHub && (blockedHub.x !== 0 || blockedHub.y !== 0), "an occupied Blue Arrow exit moves an unanchored key group").toBeTruthy();
    const blockedSim = simulator(blockedKeyPair.data);
    const blockedLight = port(blockedKeyPair.report, "light");
    for (let tick = 0; tick < 96; tick++) blockedSim.step([], new Map(), [1]);
    expect(Number(blockedSim.value(blockedLight) > 0), "the moved key group still drives its routed output").toBe(1);
    diagnostic("key-pair-option", 'map "Invalid key gate" { input value bit at (0, 0) with { keys = "AD", combine = "nand" } }', /must be 'or' or 'xor'/);
    diagnostic("key-pair-crosses-other-input", `map "Pair exit" {
        input pair bit at (0, 0) with { keys = "AD" }
        input other bit at (1, 0) with { key = "Q" }
    }`, /unintended output/);
    diagnostic("other-input-crosses-key-pair", `map "Pair feed" {
        input pair bit at (0, 0) with { keys = "AD" }
        input other bit at (-2, 0) with { keys = "WS" }
    }`, /unintended input/);

    const keyGroup = build("native-key-group", writeSource("native-key-group", `
map "Four-key hub" {
    screen at (0, 8) size (1, 1) with { style = "solid", slice = true, sliceWork = 5000 }
    input active bit at (0, 0) with { keys = "WASD", buffer = true, gateReads = true }
    input forward bit at (8, 0) with { key = "W", buffer = true }
    input left bit at (12, 0) with { key = "A", buffer = true }
    input back bit at (16, 0) with { key = "S", buffer = true }
    input right bit at (20, 0) with { key = "D", buffer = true }
    tick {
        if currentTick() == 0 { for range 6000 { pixel(0, 0, false) } }
        log(active, forward, left, back, right)
    }
}
`));
    const groupSim = simulator(keyGroup.data);
    expect(keyGroup.report).toMatch(/1 native gates/);
    expect(keyGroup.data.filter(tile => tile.type === 10).map(tile => [tile.x, tile.y]), "explicit OR also filters its sliced raw-key samplers").toStrictEqual([[0, 0]]);
    for (const [x, y, rotation, extra] of [[-1, 0, 1, 23], [0, -1, 2, 1], [1, 0, 3, 19], [0, 1, 0, 4]]) {
        const key = groupSim.tileAt({x, y});
        expect([key.type, key.rotation, key.extra]).toStrictEqual([21, rotation, extra]);
    }
    groupSim.step();
    groupSim.step([], new Map(), [19, 4]);
    groupSim.step();
    groupSim.step([], new Map(), [23, 1]);
    groupSim.step();
    groupSim.step();
    expect(groupSim.logs).toStrictEqual([[false, false, false, false, false], [true, false, false, true, true],
        [true, true, true, false, false], [false, false, false, false, false], [false, false, false, false, false]]);

    const gatedMotion = build("gated-key-groups", writeSource("gated-key-groups", `
map "Guarded direction groups" {
    screen at (0, 8) size (1, 1) with { style = "solid", slice = true, sliceWork = 5000 }
    input moving bit at (0, 0) with { keys = "W S ArrowUp ArrowDown", buffer = true, gateReads = true }
    input forward bit at (8, 0) with { keys = "W ArrowUp", buffer = true }
    input cursorAxis bit at (16, 0) with { keys = "ArrowUp ArrowDown", combine = "xor", buffer = true }
    input other bit at (24, 0) with { keys = "WA", buffer = true }
    tick {
        if currentTick() == 0 { for range 6000 { pixel(0, 0, false) } }
        log(moving, forward, cursorAxis, other)
    }
}
`));
    const readProbe = "function __read(x, y) {";
    const observedMotion = gatedMotion.data.map(tile => {
        const script = tile.payload?.toString();
        return script?.includes(readProbe)
            ? { ...tile, payload: Buffer.from(script.replace(readProbe, readProbe + ' log("key-read", x, y);')) }
            : tile;
    });
    const motionSim = simulator(observedMotion);
    function observeKeyReads(keys = []) {
        const start = motionSim.logs.length;
        motionSim.step([], new Map(), keys);
        return motionSim.logs.slice(start).filter(row => row[0] === "key-read").map(row => row[1]);
    }
    expect(observeKeyReads(), "an idle guard skips its child OR and XOR reads").toStrictEqual([0, 24]);
    expect(observeKeyReads([56]), "an ArrowUp pulse reads both children on the same host tick").toStrictEqual([0, 8, 16, 24]);
    expect(observeKeyReads(), "an idle guard skips the child reads after the buffered pulse").toStrictEqual([0, 24]);
    observeKeyReads([1]);
    expect(motionSim.logs.filter(row => row[0] !== "key-read"), "child pulses survive a sliced tick and keys outside the parent are still sampled").toStrictEqual([
        [false, false, false, false], [true, true, true, false], [false, false, false, true],
    ]);

    const clip = build("clip", writeSource("clip", `
map "Pixel clipping" {
    screen at (-2, 8) size (2, 2) with { color = "blue" }
    place lamp at (-3, 8)
    tick {
        pixel(-1, 0, true)
        pixel(1, 1, currentTick() % 2 == 1)
    }
}
`));
    const clipSim = simulator(clip.data);
    for (let frame = 0; frame < 3; frame++) {
        clipSim.step();
        expect(clipSim.value({ x: -3, y: 8 })).toBe(0);
        expect(clipSim.tileAt({ x: -1, y: 9 }).extra, "inside pixels retain the screen's blue lamp configuration").toBe(18);
    }

    const packageEntry = writeUnit("packages/main.flt", `package main
import (
    a "lib/left"
    "lib/right"
)
map "Package symbols" {
    output lamp bit = helper() & a.Id<bit>(a.Make<bit>{Value: right.Value}.Get())
    output word bits<a.Width> = 1
}
`);
    writeUnit("packages/other.flt", `package main
import a "lib/right"
func helper() bit { return a.Value }
`);
    writeUnit("packages/lib/left/types.flt", `package left
import "common"
const Width = common.Width
type Make<T> struct { Value T }
func (box Make<T>) Get() T { return box.Value }
`);
    writeUnit("packages/lib/left/function.flt", `package left
const hidden = false
func Id<T>(value T) T { return value }
`);
    writeUnit("packages/lib/right/other.flt", `package right
import "common"
const Value = common.Width == 2
func Id<T>(value T) T { return value }
`);
    writeUnit("packages/common/base.flt", `package common
const Width = 2
`);
    const packages = build("packages", packageEntry);
    expect(packages.report).toMatch(/lamp  circuit/);
    expect(packages.report).toMatch(/word  circuit/);
    const packageSim = simulator(packages.data);
    for (let tick = 0; tick < 200; tick++) packageSim.step();
    expect(Number(packageSim.value(port(packages.report, "lamp")) > 0)).toBe(1);
    const word = port(packages.report, "word");
    expect(Number(packageSim.value(word) > 0)).toBe(1);
    expect(packageSim.value({ x: word.x + 8, y: word.y })).toBe(0);
    const external = writeUnit("package-app/main.flt", `package main
import "lib/right"
map "Shared package root" { output lamp bit = right.Id(right.Value) }
`);
    expect(run("check", external, "--package-root", path.dirname(packageEntry)).status).toBe(0);

    const manyFilesEntry = writeUnit("many-files/main.flt", `package main
import "part0"
map "Many package files" { tick { log(part0.Value) } }
`);
    const depth = 129;
    for (let index = 0; index < depth; index++) {
        const imported = "part" + (index + 1);
        const declaration = index === depth - 1 ? "const Value = 31" : `import "${imported}"\nconst Value = ${imported}.Value`;
        writeUnit(`many-files/part${index}/part.flt`, `package part${index}\n${declaration}\n`);
    }
    for (let index = depth + 1; index <= 1024; index++) {
        writeUnit(`many-files/part0/extra${index}.flt`, "package part0\n");
    }
    const manyFiles = simulator(build("many-files", manyFilesEntry).data);
    manyFiles.step();
    expect(manyFiles.logs[0][0]).toBe(31);

    const invalidPackageEntry = writeUnit("invalid-package/main.flt", `package main
import "library"
map "Bad library" { output lamp bit = library.On() }
`);
    const invalidLibrary = writeUnit("invalid-package/library/lib.flt", `package library

func On() bit { return "wrong" }
`);
    const invalidPackage = run("check", invalidPackageEntry);
    expect(invalidPackage.status).toBe(1);
    expect(invalidPackage.stderr.includes(`${invalidLibrary}(3,24): error:`), invalidPackage.stderr).toBeTruthy();
    expect(invalidPackage.stderr).toMatch(/Cannot use 'string' as 'bit'/);

    const cycleEntry = writeUnit("package-cycle/main.flt", `package main
import "first"
map "Cycle" {}
`);
    writeUnit("package-cycle/first/a.flt", `package first
import "second"
`);
    writeUnit("package-cycle/second/b.flt", `package second
import "first"
`);
    const cycle = run("check", cycleEntry);
    expect(cycle.status).toBe(1);
    expect(cycle.stderr).toMatch(/Import cycle through 'first'/);

    const privateEntry = writeUnit("private-package/main.flt", `package main
import "library"
map "Privacy" {
    output top bit = library.hidden
    script { output member bit = library.Box{hidden: true}.hidden }
}
`);
    writeUnit("private-package/library/lib.flt", `package library
const hidden = true
type Box struct { hidden bit }
`);
    const privateResult = run("check", privateEntry);
    expect(privateResult.status).toBe(1);
    expect(privateResult.stderr).toMatch(/'hidden' is not exported by package 'library'/);
    expect(privateResult.stderr).toMatch(/Field 'hidden' of 'library.Box' is not exported/);

    const macros = Array.from({ length: 65 }, (_, index) => `macro part${index}() { expand part${index + 1}() }`).join("\n");
    const deepMacro = build("deep-macro", writeSource("deep-macro", `
${macros}
macro part65() { place wall at (1, 2) }
map "Deep macro" { expand part0() }
`));
    expect(deepMacro.data.map(tile => [tile.x, tile.y])).toStrictEqual([[1, 2]]);
    diagnostic("recursive-macro", `
macro a() { expand b() }
macro b() { expand a() }
map "Recursive macro" { expand a() }
`, /Macro 'a' is recursive/);

    diagnostic("typed-constant", `const Value int = 1
map "Typed constant" { output word bits<4> = Value }
`, /Cannot use 'int' as 'bits<4>'/);
    diagnostic("type-pixel", `map "Invalid pixel" {
    screen at (0, 0) size (2, 2)
    tick { pixel(0, 0, "on") }
}
`, /Cannot use 'string' as 'bit'/);
    diagnostic("screen-color", `map "Unlit color" { screen at (0, 0) size (2, 2) with { color = "white" } }
`, /Screen color must be red, blue, yellow, green, orange, or purple/);
    diagnostic("pixel-color-type", `map "Invalid pixel color" {
    screen at (0, 0) size (2, 2) with { style = "solid" }
    tick { pixel(0, 0, true, "blue") }
}
`, /Cannot use 'string' as 'color'/);
    diagnostic("pixel-color-lamp", `map "Lamp pixel color" {
    screen at (0, 0) size (2, 2)
    tick { pixel(0, 0, true, color.Blue) }
}
`, /A per-pixel color requires a solid screen/);
    diagnostic("missing-screen", `map "Missing screen" { tick { pixel(0, 0, true) } }
`, /pixel requires a screen declaration/);
    diagnostic("type-generic", `func same<T>(a T, b T) T { return a }
map "Invalid generic invocation" { output lamp bit = same(true, 1) }
`, /Conflicting types for 'T'/);
    diagnostic("type-assignment", `type Row int
type Column int
map "Distinct types" { tick { var r Row = 0; var c Column = r } }
`, /Cannot use 'Row' as 'Column'/);

    const half = build("half-adder");
    expect(half.report).toMatch(/2 native gates/);
    expect(half.report).toMatch(/sum  circuit/);
    expect(half.data.length <= 45, `half-adder regressed to ${half.data.length} tiles`).toBeTruthy();
    expect(footprint(half.data)).toStrictEqual([12, 17]);
    expect(!half.data.some(tile => tile.payload), "half-adder must use only native tiles").toBeTruthy();
    expect(half.data.some(tile => tile.type === 10), "the native layout should include a blue crossing").toBeTruthy();
    expect(half.data.some(tile => tile.type === 11), "the native layout should fold corners into diagonals").toBeTruthy();
    expect(half.data.some(tile => tile.type === 13), "the native layout should shorten a branch with a blue splitter").toBeTruthy();
    const a = port(half.report, "input a");
    const b = port(half.report, "input b");
    const sum = port(half.report, "sum");
    const carry = port(half.report, "carry");
    for (let inputs = 0; inputs < 4; inputs++) {
        const sim = simulator(half.data);
        sim.step([], new Map([[(a.x + 1) + "," + a.y, (inputs & 1) * 3], [(b.x + 1) + "," + b.y, (inputs >>> 1) * 3]]));
        const sums = [], carries = [];
        for (let i = 0; i < 800; i++) {
            sim.step([], new Map([[(a.x + 1) + "," + a.y, 0], [(b.x + 1) + "," + b.y, 0]]));
            if (sim.value(sum)) sums.push(i + 1);
            if (sim.value(carry)) carries.push(i + 1);
        }
        expect(sums, "half-adder sum for a one-tick pulse").toStrictEqual(inputs === 1 || inputs === 2 ? [routeTicks(half.report, "sum")] : []);
        expect(carries, "half-adder carry for simultaneous one-tick pulses").toStrictEqual(inputs === 3 ? [routeTicks(half.report, "carry")] : []);
    }

    const separated = build("separated-circuits", writeSource("separated-circuits", `
func pair(left bit, right bit) bits<2> {
    var result bits<2>
    result[0] = left & right
    result[1] = left ^ right
    return result
}
map "Separated circuits" {
    input west bit at (0, 0)
    input westMask bit at (0, 4)
    input east bit at (120, 0)
    input eastMask bit at (120, 4)
    input directInput bit at (240, 0)
    circuit {
        output westResult bits<2> at (36, 52) with { pitch = 2 } = pair(west, westMask)
        output eastResult bit at (156, 52) = east & eastMask
        output directResult bit at (242, 0) = directInput
    }
}
`));
    expect(!separated.data.some(tile => tile.payload), "independent circuits remain physical").toBeTruthy();
    const separatedOutputs = [
        ...[36, 38].map(x => ({ position: { x, y: 52 }, latency: routeTicks(separated.report, "westResult") })),
        { position: { x: 156, y: 52 }, latency: routeTicks(separated.report, "eastResult") },
        { position: { x: 242, y: 0 }, latency: routeTicks(separated.report, "directResult") },
    ];
    for (const [pulses, active] of [[["1,0"], 1], [["1,0", "1,4"], 0], [["121,0", "121,4"], 2], [["241,0"], 3]]) {
        const sim = simulator(separated.data);
        sim.step([], nativePulses(separated.data, pulses));
        for (let elapsed = 1; elapsed <= Math.max(...separatedOutputs.map(output => output.latency)) + 1; elapsed++) {
            sim.step([], new Map(pulses.map(position => [position, 0])));
            for (const [index, output] of separatedOutputs.entries())
                expect(Number(sim.value(output.position) > 0)).toBe(Number(index === active && elapsed === output.latency));
        }
    }

    const reduced = build("reduced", writeSource("reduced", `
map "Redundant gates" {
    input a bit at (0, 0)
    input b bit
    circuit {
        output lamp bit = !!(((a & (a | b)) ^ b) ^ b)
    }
}
`));
    expect(reduced.report).toMatch(/0 native gates, 5 tiles/);
    expect(port(reduced.report, "lamp")).toStrictEqual({ x: 2, y: 0 });
    expect(routeTicks(reduced.report, "lamp")).toBe(1);
    const reducedSim = simulator(reduced.data);
    reducedSim.step([], nativePulses(reduced.data, ["1,0"]));
    reducedSim.step([], new Map([["1,0", 0]]));
    expect(Number(reducedSim.value({ x: 2, y: 0 }) > 0)).toBe(1);
    reducedSim.step();
    expect(Number(reducedSim.value({ x: 2, y: 0 }) > 0)).toBe(0);

    const factored = build("factored", writeSource("factored", `
map "Shared factor" {
    input a bit
    input b bit
    input c bit
    circuit {
        output lamp bit = (a & b) | (a & c)
    }
}
`));
    expect(factored.report).toMatch(/2 native gates/);
    const factors = ["a", "b", "c"].map(name => port(factored.report, "input " + name));
    const factoredLamp = port(factored.report, "lamp");
    const factoredTicks = routeTicks(factored.report, "lamp");
    for (let word = 0; word < 8; word++) {
        const sim = simulator(factored.data);
        const launch = value => new Map(factors.map(({ x, y }, bit) => {
            const position = `${x + 1},${y}`;
            return [position, (value >>> bit) & 1 ? nativePulses(factored.data, [position]).get(position) : 0];
        }));
        sim.step([], launch(word));
        for (let tick = 1; tick <= factoredTicks + 1; tick++) {
            sim.step([], launch(0));
            const expected = tick === factoredTicks && (word & 1) !== 0 && (word & 6) !== 0;
            expect(Number(sim.value(factoredLamp) > 0)).toBe(Number(expected));
        }
    }

    const shared = build("shared-terms", writeSource("shared-terms", `
map "Shared terms" {
    input a bit
    input b bit
    input c bit
    circuit {
        wire left bit = a & b
        wire right bit = a & c
        output first bit = left
        output second bit = right
        output combined bit = left | right
    }
}
`));
    expect(shared.report, "factoring must account for other consumers of the terms").toMatch(/3 native gates/);

    const vector = build("vector", writeSource("vector", `
const Width = 2
const Row = 8
map "Vector latency" {
    input values bits<Width> at (0, Row)
    circuit {
        output lamps bits<Width> = values
    }
}
`));
    const laneButton = port(vector.report, "input values");
    const laneLamp = port(vector.report, "lamps");
    const vectorSim = simulator(vector.data);
    const first = (laneButton.x + 1) + "," + laneButton.y;
    const second = (laneButton.x + 1) + "," + (laneButton.y + 8);
    vectorSim.step([], nativePulses(vector.data, [first, second]));
    let pulses = 0;
    for (let i = 0; i < 200; i++) {
        vectorSim.step([], new Map([[first, 0], [second, 0]]));
        const low = vectorSim.value(laneLamp);
        const high = vectorSim.value({ x: laneLamp.x + 8, y: laneLamp.y });
        expect(Number(low > 0), "live lanes must arrive in the same tick").toBe(Number(high > 0));
        pulses += Number(low > 0);
    }
    expect(pulses).toBe(1);

    const vectorTap = build("vector-tap", writeSource("vector-tap", `
map "Sampled vector" {
    input values bits<2>
    circuit { wire tap bits<2> = values }
    register saved bits<2> = 0
    tick { next saved = tap }
    script { output lamps bits<2> = saved }
}
`));
    const tapInput = port(vectorTap.report, "input values");
    const tapLamp = port(vectorTap.report, "tap");
    const tapLanes = [tapLamp, { x: tapLamp.x + 8, y: tapLamp.y }];
    const vectorTapSim = simulator(vectorTap.data);
    const tapPositions = [0, 8].map(offset => `${tapInput.x + 1},${tapInput.y + offset}`);
    const forceTap = value => value ? nativePulses(vectorTap.data, tapPositions) : new Map(tapPositions.map(position => [position, 0]));
    expect(routeTicks(vectorTap.report, "tap")).toBe(79);
    vectorTapSim.step([], forceTap(1));
    for (let tick = 1; tick <= 80; tick++) {
        vectorTapSim.step([], forceTap(0));
        const expected = Number(tick === 79);
        expect(tapLanes.map(lane => Number(vectorTapSim.value(lane) > 0))).toStrictEqual([expected, expected]);
    }

    diagnostic("unroutable-default-output", `
map "Physical output by default" {
    input a bit
    output lamp bit at (-8, 0) = a
}
`, /cannot route|unreachable|route to/i);

    const mixedOutputs = build("mixed-outputs", writeSource("mixed-outputs", `
map "One explicit script output" {
    input a bit
    input b bit
    input c bit
    script { output indicator bit at (-8, 0) = a }
    output firstXor bit = a ^ b
    output secondXor bit = b ^ c
}
`));
    expect(mixedOutputs.report).toMatch(/indicator  script/);
    expect(mixedOutputs.report).toMatch(/firstXor  circuit/);
    expect(mixedOutputs.report).toMatch(/secondXor  circuit/);
    const mixedOutputsSim = simulator(mixedOutputs.data);
    mixedOutputsSim.step([keyOf(port(mixedOutputs.report, "input a"))]);
    for (let i = 0; i < 10; i++) mixedOutputsSim.step();
    expect(Number(mixedOutputsSim.value(port(mixedOutputs.report, "indicator")) > 0)).toBe(1);

    const counter = build("counter");
    expect(counter.report).toMatch(/lamps  script/);
    expect(footprint(counter.data), "script outputs should use the first available row").toStrictEqual([26, 2]);
    const runButton = keyOf(port(counter.report, "input run"));
    const lamp = port(counter.report, "lamps");
    const trace = controllerLast => {
        const sim = simulator(counter.data, controllerLast);
        return Array.from({ length: 22 }, (_, tick) => {
            sim.step(tick === 0 ? [runButton] : []);
            return Array.from({ length: 4 }, (_, lane) => Number(sim.value({ x: lamp.x + 8 * lane, y: lamp.y }) > 0) << lane)
                .reduce((left, right) => left | right);
        });
    };
    const counts = trace(false);
    expect(counts, "script frames are independent of callback order").toStrictEqual(trace(true));
    const active = counts.slice(counts.indexOf(1));
    expect(active.length >= 17).toBeTruthy();
    expect(active, "counter increments once per tick and wraps").toStrictEqual(active.map((_, index) => (index + 1) & 15));

    const increments = 2400;
    const total = increments * (increments + 1) / 2;
    const splitProgram = body => `
const Sample = readFile("sample.bin")
func advance(value int) int {
    ${body}
    return value
}
map "Automatic script splitting" {
    screen at (0, 0) size (1, 1) with { style = "solid" }
    register count int = 2
    script { output even bit = count % 2 == 0 }
    tick {
        value := advance(count)
        log(value, Sample[currentTick() % len(Sample)], mouseX(), mouseY(), "🔧")
        pixel(0, 0, value % 2 == 0, color.Green)
        next count = count + 1
    }
}
`;
    writeUnit("split/sample.bin", Buffer.from([17, 43]));
    const compact = build("compact-controller", writeUnit("split/compact.flt", splitProgram(`value = value + ${total}`)));
    const split = build("split-controller", writeUnit("split/full.flt", splitProgram(
        Array.from({ length: increments }, (_, index) => `value = value + ${index + 1}`).join("\n"))));
    const fragments = split.data.filter(tile => tile.type === 33 &&
        /^onStart\(\(\) => \{ globalState\["__fletcherCode\d+"\] =/.test(tile.payload.toString()));
    expect(fragments.length >= 2, "oversized code uses automatically placed Script Blocks").toBeTruthy();
    expect(split.data.filter(tile => tile.payload).every(tile => tile.payload.length <= 65535)).toBeTruthy();
    expect(Buffer.from(split.wrapper.data, "base64")[2], "the split map body stays compressed").toBe(1);

    const splitTrace = (map, controllerLast, reversed) => {
        const sim = simulator(reversed ? [...map.data].reverse() : map.data, controllerLast);
        sim.moveMouse(0.25, 0.75);
        return Array.from({ length: 5 }, () => {
            sim.step();
            return [
                ...sim.logs.at(-1),
                sim.tileAt({ x: 0, y: 0 }).extra,
                sim.value(port(map.report, "even")),
            ];
        });
    };
    const compactTrace = splitTrace(compact, false, false);
    expect(compactTrace[0]).toStrictEqual([total + 2, 43, 256, 768, "🔧", 4, 0]);
    expect(splitTrace(split, false, false)).toStrictEqual(compactTrace);
    expect(splitTrace(split, true, true)).toStrictEqual(compactTrace);
    const incomplete = simulator(split.data.filter(tile => tile !== fragments[0]));
    expect(() => incomplete.step()).toThrow(/Missing Fletcher code tile/);

    const hybrid = build("hybrid");
    expect(hybrid.data.length <= 250, `hybrid map regressed to ${hybrid.data.length} tiles`).toBeTruthy();
    expect(footprint(hybrid.data), "the packed delay line should fit within the fixed tiles").toStrictEqual([97, 65]);
    expect(hybrid.report).toMatch(/different  circuit/);
    expect(hybrid.report).toMatch(/enabled  script/);
    expect(hybrid.report).toMatch(/indicator  circuit  at \(92, 64\)/);
    expect(hybrid.report).toMatch(/Circuit to script samples: different/);
    expect(hybrid.data.some(tile => tile.type === 25 && tile.x === -4 && tile.extra === 0x12)).toBeTruthy();
    expect(routeTicks(hybrid.report, "different")).toBe(141);
    const hybridTap = port(hybrid.report, "different");
    for (const name of ["input a", "input b"]) {
        const input = port(hybrid.report, name);
        const drive = `${input.x + 1},${input.y}`;
        const pulse = simulator(hybrid.data);
        pulse.step([], nativePulses(hybrid.data, [drive]));
        for (let tick = 1; tick <= 142; tick++) {
            pulse.step([], new Map([[drive, 0]]));
            expect(Number(pulse.value(hybridTap) > 0), `${name} tap pulse at tick ${tick}`).toBe(Number(tick === 141));
        }
    }
    const sim = simulator(hybrid.data);
    const button = keyOf(port(hybrid.report, "input a"));
    const output = port(hybrid.report, "indicator");
    sim.step([button]);
    for (let i = 0; i < 800; i++) sim.step();
    expect(Number(sim.value(output) > 0), "native XOR drives script register, which drives native AND").toBe(1);
    sim.step([button]);
    for (let i = 0; i < 800; i++) sim.step();
    expect(Number(sim.value(output) > 0), "native AND responds to the other input after settling").toBe(0);

    const types = build("types", writeSource("types", `
type Switches<T> struct {
    values [3]T
}

func (s Switches<T>) Middle() T {
    return s.values[1]
}

func pick<T>(values [3]T, fallback T) T {
    var selected T = fallback
    for i, value := range values {
        if i == 1 {
            selected, previous := value, selected
            _ = previous
            return selected
        }
    }
    return selected
}

map "Types" {
    script {
        output selected bit = pick([3]bit{false, true, false}, false)
        output middle bit = Switches<bit>{values: [3]bit{false, true, false}}.Middle()
    }
}
`));
    const ts = simulator(types.data);
    for (let i = 0; i < 10; i++) ts.step();
    expect(Number(ts.value(port(types.report, "selected")) > 0)).toBe(1);
    expect(Number(ts.value(port(types.report, "middle")) > 0)).toBe(1);

    const selections = build("selections", writeSource("selections", `
const Table = [3]int{11, 22, 33}
const First = Table[0]

func pick(index int) int {
    switch index {
    case 0, 1:
        n := Table[index]
        return n
    default:
        n := -1
        return n
    }
}

func classify(value bits<2>) bit {
    result := false
    switch value {
    default:
        result = false
    case 1, 2:
        active := true
        result = active
    }
    return result
}

map "Switch and lookup" {
    input selector bits<2>
    circuit { output selected bit = classify(selector) }
    tick {
        copy := Table
        copy[0] = -1
        logicalTick := currentTick() - 1
        switch logicalTick % 3 {
        case 0, 1: log(pick(logicalTick % 3), copy[0], First)
        default: log(pick(2))
        }
    }
}
`));
    const selectionSource = selections.data.find(tile => tile.type === 33).payload.toString("utf8");
    expect(selectionSource.match(/Object\.freeze\(\[11, 22, 33\]\)/g)?.length).toBe(1);
    expect(selectionSource).toMatch(/switch\s*\(/);
    const selectInput = port(selections.report, "input selector");
    const selectOutput = port(selections.report, "selected");
    for (let value = 0; value < 4; value++) {
        const selectSim = simulator(selections.data);
        const positions = [0, 1].map(lane => `${selectInput.x + 1},${selectInput.y + lane * 8}`);
        const levels = new Map(positions.map((position, lane) => [position,
            (value >> lane) & 1 ? nativePulses(selections.data, [position]).get(position) : 0]));
        for (let tick = 0; tick < 190; tick++) selectSim.step([], levels);
        expect(Number(selectSim.value(selectOutput) > 0)).toBe(Number(value === 1 || value === 2));
        expect(JSON.parse(JSON.stringify(selectSim.logs.slice(0, 3)))).toStrictEqual([[11, -1, 11], [22, -1, 11], [-1]]);
    }

    // The usual placement runs out of phase padding in this constant lookup.
    const reciprocals = Array.from({ length: 16 }, (_, row) => Math.floor(0xa00000 / (2 * row + 1)));
    const lookupOutputs = Array.from({ length: 24 }, (_, bit) =>
        `output quotient${bit} bit = Reciprocals[int(address)][${bit}]`);
    const lookup = build("lookup-depth-order", writeSource("lookup-depth-order", `
const Reciprocals = [16]bits<24>{${reciprocals.join(", ")}}
map "Routed reciprocal lookup" {
    input address bits<4>
    circuit {
        ${lookupOutputs.join("\n        ")}
    }
}
`));
    expect(lookup.data.every(tile => tile.payload === undefined), "the lookup uses physical logic only").toBeTruthy();
    const lookupInput = port(lookup.report, "input address");
    const lookupPins = lookupOutputs.map((_, bit) => port(lookup.report, `quotient${bit}`));
    const lookupDelay = Math.max(...lookupOutputs.map((_, bit) => routeTicks(lookup.report, `quotient${bit}`)));
    const lookupInputValue = 13;
    const lookupPositions = [0, 1, 2, 3].map(lane => `${lookupInput.x + 1},${lookupInput.y + lane * 8}`);
    const lookupLevels = new Map(lookupPositions.map((position, lane) => [position,
        (lookupInputValue >> lane) & 1 ? nativePulses(lookup.data, [position]).get(position) : 0]));
    const lookupSim = simulator(lookup.data);
    for (let tick = 0; tick <= lookupDelay; tick++) lookupSim.step([], lookupLevels);
    const lookupResult = lookupPins.reduce((value, pin, bit) => value | (Number(lookupSim.value(pin) > 0) << bit), 0);
    expect(lookupResult).toBe(reciprocals[lookupInputValue]);

    diagnostic("duplicate-case", `map "Duplicate case" { tick { switch 1 { case 1: log(1); case 1 + 0: log(2) } } }`, /Duplicate case/);
    diagnostic("duplicate-default", `map "Duplicate default" { tick { switch 1 { default: log(1); default: log(2) } } }`, /only one default/);
    diagnostic("dynamic-case", `map "Dynamic case" { tick { switch 1 { case currentTick(): log(1) } } }`, /compile-time constant/);
    diagnostic("nonconstant-table", `const Table = [1]int{currentTick()}\nmap "Dynamic table" {}`, /compile-time constant/);

    const translatedPath = path.join(scratch, "translated-c", "cport", "kernel.flt");
    const sourcePath = path.join(root, "tests", "fixtures", "portable-c.c");
    const translated = run("transpile-c", sourcePath, "-o", translatedPath);
    expect(translated.status, translated.stderr).toBe(0);
    const generatedSource = readFileSync(translatedPath, "utf8");
    for (const [name, source, expected] of [
        ["pointer", "int read(int *p) { return *p; }", /Unsupported C syntax/],
        ["loop-limit", "int count(int n) { for (int i = 0; i < n; ++i) n--; return n; }", /active loop limit/],
        ["recursive", "int again(void) { return again(); }", /Recursive call/],
    ]) {
        const original = path.join(scratch, `${name}.c`);
        writeFileSync(original, source);
        const rejected = run("transpile-c", original, "-o", translatedPath);
        expect(rejected.status, rejected.stderr).toBe(1);
        expect(rejected.stderr).toMatch(/\(\d+,\d+\): error:/);
        expect(rejected.stderr).toMatch(expected);
        expect(readFileSync(translatedPath, "utf8"), "failed translation must preserve existing output").toBe(generatedSource);
    }
    const translatedMap = build("translated-c", writeUnit("translated-c/main.flt", `
package main

import "cport"

map "Portable C" {
    tick {
        log(cport.C_shade(6, 8), cport.C_shade(2, -7), cport.C_shade(0, 2), cport.C_shade(9, 0))
        log(cport.C_mix(0, -1), cport.C_mix(0xDEADBEEF, 255), cport.C_mix(0xFFFFFFFF, -1))
        log(cport.C_guarded(0), cport.C_guarded(7), cport.C_guarded(12))
        log(cport.C_shadow(5), cport.C_shadow(-1))
        log(cport.C_precedence(3, 2), cport.C_precedence(3, 4), cport.C_precedence(0xFFFFFFFF, 4))
        log(cport.C_large_array(0), cport.C_large_array(1), cport.C_large_array(8191))
    }
}
`));
    const translatedSimulation = simulator(translatedMap.data);
    translatedSimulation.step();
    // These rows also come from running the original fixture compiled as C17 with GCC.
    expect(JSON.parse(JSON.stringify(translatedSimulation.logs))).toStrictEqual([
        [5, 21, 0, -1], [2582904806, 114300957, 0], [0, 1, 0], [50, 0], [1, 0, 1], [7, 0, 31],
    ]);

    diagnostic("cycles", `map "Cycle" {
    wire x bit = y
    wire y bit = x
    output lamp bit = x
}`, /Combinational cycle/);
    diagnostic("types-invalid", `map "Invalid" {
    output lamp bit = 12
}`, /Cannot use 'int' as 'bit'/);
    diagnostic("overlap", `map "Overlap" {
    input a bit at (0, 0)
    place lamp at (1, 0)
}`, /overlap/);
    diagnostic("bad-range", `map "Bad range" {
    tick {
        for index := range true {}
    }
}`, /range requires/);
    diagnostic("duplicate-short", `map "Duplicate local" {
    tick {
        count := 1
        count := 2
    }
}`, /requires at least one new name/);
    diagnostic("forced-script", `map "Forced circuit" {
    circuit {
        output lamp bit = currentTick() == 1
    }
}`, /requires a native circuit/);

    const publishedReader = `always(() => {
        const tick = world.getTick() - 1;
        const frame = tick % 2 === 0 ? globalState.__fletcherEven : globalState.__fletcherOdd;
        const packet = tick >= 0 && frame?.t === tick ? frame.p?.packet : undefined;
        log(packet?.[0] ?? -1, packet?.[1] ?? -1);
    });`;
    for (const sliced of [false, true]) {
        const name = sliced ? "published-sliced" : "published";
        const source = writeSource(name, `map "Shared packets" {
    ${sliced ? 'screen at (0, 0) size (1, 1) with { style = "solid", slice = true }' : ""}
    register count int = 0
    publish packet [2]bits<8> = [2]bits<8>{bits<8>(count), bits<8>(255 - count)}
    place scriptSource at (10, 1) with { code = ${JSON.stringify(publishedReader)} }
    tick {
        ${sliced ? "for range 4100 {}" : ""}
        next count = count + 1
    }
}`);
        const publishedMap = build(name, source);
        expect(publishedMap.data.filter(tile => tile.type === 22).length, "only the explicit reader is a Script Source").toBe(1);
        expect(publishedMap.data.every(tile => ![23, 27, 28].includes(tile.type)), "a published signal needs no physical bus").toBeTruthy();
        for (const controllerLast of [false, true]) {
            const running = simulator(publishedMap.data, controllerLast);
            for (let tick = 0; tick < 6; tick++) running.step();
            const expected = sliced ? [[-1, -1], [-1, -1], [0, 255], [0, 255], [1, 254], [1, 254]]
                : [[-1, -1], [0, 255], [1, 254], [2, 253], [3, 252], [4, 251]];
            expect(running.logs, "the last complete shared packet is independent of callback order").toStrictEqual(expected);
            running.setTick(40);
            running.step();
            expect(running.logs.at(-1), "the reader ignores stale frames after a tick discontinuity").toStrictEqual([-1, -1]);
        }
        const irPath = path.join(scratch, name + ".ir.json");
        const checked = run("check", source, "--emit-ir", irPath);
        expect(checked.status, checked.stderr).toBe(0);
        const ir = JSON.parse(readFileSync(irPath, "utf8"));
        expect(ir.bindings.some(binding => binding.published && binding.backend === "Script")).toBeTruthy();
    }
    diagnostic("published-bad-type", `map "Bad published type" { publish text string = "hello" }`, /requires a bit, bits<N>, or a fixed array/);
    diagnostic("published-forced-circuit", `map "Bad published backend" { circuit { publish packet bit = true } }`, /requires the script backend/);

    const dualClock = writeSource("host-clock", `
func clock() (int, int) { return currentTick(), hostTimeMillis() }
map "Host clock" {
    screen at (0, 0) size (1, 1) with { style = "solid", slice = true }
    register frames int = 0
    register notes int = 0
    register labels [2]string = [2]string{"one\\nline", "two"}
    publish scene bits<8> = bits<8>(frames)
    publish host packet [2]bits<8> = [2]bits<8>{bits<8>(notes), bits<8>(frames)}
    place scriptSource at (10, 1) with { code = ${JSON.stringify(publishedReader)} }
    tick {
        start := notes
        for range 8200 {}
        next frames = frames + 1
        log("game", currentTick(), start, notes, labels[0])
    }
    host tick {
        for range 5000 {}
        sampled, wall := clock()
        log("host", sampled, wall, notes, frames)
        next notes = notes + 1
    }
}`);
    const hostLayout = build("host-clock", dualClock);
    for (const controllerLast of [false, true]) {
        const running = simulator(hostLayout.data, controllerLast, undefined, tick => 200 + tick * 10);
        let checkpoint;
        for (let tick = 0; tick < 6; tick++) {
            running.step();
            const snapshot = running.roundTripScriptState();
            if (tick === 2) checkpoint = snapshot;
        }
        expect(running.logs.filter(([tag]) => tag === "host"), "the host handler sees each host tick and the latest logical commit").toStrictEqual([
            ["host", 1, 210, 0, 0], ["host", 2, 220, 1, 0], ["host", 3, 230, 2, 1],
            ["host", 4, 240, 3, 1], ["host", 5, 250, 4, 1], ["host", 6, 260, 5, 2],
        ]);
        expect(running.logs.filter(([tag]) => tag === "game"), "a suspended logical tick retains its register snapshot and logical time").toStrictEqual([
            ["game", 0, 0, 0, "one\nline"], ["game", 1, 3, 3, "one\nline"],
        ]);
        expect(running.logs.filter(([tag]) => typeof tag === "number"), "the host publishes during renderer yields without callback-order dependence").toStrictEqual([[-1, -1], [0, 0], [1, 0], [2, 1], [3, 1], [4, 1]]);
        const legacy = JSON.parse(checkpoint);
        const controllerState = legacy.find(state => typeof state.reg === "string");
        controllerState.reg = controllerState.reg.split("\n").map(value => JSON.parse(value));
        const expectedLogs = [
            ["host", 3, 230, 3, 1], ["host", 4, 240, 4, 1],
            ["game", 1, 3, 3, "one\nline"], ["host", 5, 250, 5, 2],
        ];
        for (const snapshot of [checkpoint, JSON.stringify(legacy)]) {
            running.logs.length = 0;
            running.roundTripScriptState(snapshot);
            running.setTick(3);
            for (let tick = 3; tick < 6; tick++) running.step();
            expect(running.logs.filter(([tag]) => typeof tag === "string"), "restored registers supersede the in-memory cache").toStrictEqual(expectedLogs);
        }
    }
    const hostIr = path.join(scratch, "host-clock.ir.json");
    expect(run("check", dualClock, "--emit-ir", hostIr).status).toBe(0);
    const hostProgram = JSON.parse(readFileSync(hostIr, "utf8"));
    expect(hostProgram.hostTick && hostProgram.bindings.some(binding => binding.hostPublished)).toBeTruthy();
    diagnostic("unsliced-host-tick", `map "Unsliced" { host tick {} }`, /require a sliced solid screen/);
    diagnostic("double-register-writer", `map "Two writers" {
    screen at (0, 0) size (1, 1) with { style = "solid", slice = true }
    register count int = 0
    tick { next count = 1 }
    host tick { next count = 2 }
}`, /cannot be written by both tick and host tick/);
    diagnostic("host-drawing", `func draw() { pixel(0, 0, true) }
map "Host drawing" {
    screen at (0, 0) size (1, 1) with { style = "solid", slice = true }
    host tick { draw() }
}`, /cannot use the screen or pointer/);

    for (const [style, width, height, tileType] of [["solid", 320, 240, 25], ["lamp", 80, 60, 27]]) {
        const name = `large-${style}-screen`;
        const layout = build(name, writeSource(name, `map "Large screen" {
    screen at (-3, -2) size (${width}, ${height}) with { style = "${style}" }
    place source at (${width}, ${height})
}`));
        expect(layout.data.length).toBe(width * height + 1);
        expect(layout.data.filter(tile => tile.type === tileType).length).toBe(width * height);
        expect(layout.data.some(tile => tile.x === width && tile.y === height && tile.type === 2)).toBeTruthy();
    }
    const longRoute = build("long-native-route", writeSource("long-native-route", `map "Long native route" {
    input launch bit at (0, 0)
    circuit { output lit bit at (70000, 16) = launch }
}`));
    expect(port(longRoute.report, "lit")).toStrictEqual({ x: 70000, y: 16 });
    expect(longRoute.data.every(tile => ![22, 23, 33].includes(tile.type)), "a long route stays native").toBeTruthy();

    const largerCircuit = build("large-native-elaboration", writeSource("large-native-elaboration", `
func elaborate(a bits<32>, b bits<32>) bit {
    total := a
    for range 80 { total = total + b }
    for range 2200 {}
    return a[0] ^ b[0]
}
map "Large native elaboration" {
    input a bits<32>
    input b bits<32>
    circuit { output lit bit = elaborate(a, b) }
}`));
    expect(largerCircuit.report).toMatch(/1 native gates/);
    expect(largerCircuit.data.every(tile => ![22, 23, 33].includes(tile.type))).toBeTruthy();

    const openRow = build("placement-after-occupied-rows", writeSource("placement-after-occupied-rows", `
map "Placement after occupied rows" {
    screen at (-16, 0) size (1, 8193) with { style = "solid" }
    script { output lit bit = true }
}`));
    expect(port(openRow.report, "lit")).toStrictEqual({ x: -16, y: 8193 });

    const arrayMap = build("larger-array", writeSource("larger-array", `
map "Large array" {
    tick {
        var data [8192]int
        offset := 8191 - currentTick()
        data[offset] = 31
        log(data[0], data[offset])
    }
}`));
    const largeArray = simulator(arrayMap.data);
    largeArray.step();
    expect(Array.from(largeArray.logs[0])).toStrictEqual([0, 31]);

    const widths = build("numeric-script-widths", writeSource("numeric-script-widths", `
map "Numeric script widths" {
    register shift int = 0
    tick {
        maximum := 2147483647
        minimum := -2147483648
        full := bits<32>(-1)
        narrow := bits<31>(-1)
        values := [2]int{41, 9}
        var flags bits<32>
        flags[31] = true
        values[1] = 7
        log(minimum >> shift, minimum | 1, maximum * 2, maximum + 1, ~maximum,
            full >> shift, full | flags, full & flags, full ^ flags,
            narrow | bits<31>(1), narrow >> shift, bits<3>(-1), bits<3>(narrow) << 2,
            values[shift], values[1], flags[31], flags[shift])
        next shift = shift + 1
    }
}`));
    const widthScript = widths.data.find(tile => tile.type === 33).payload.toString();
    expect(widthScript, "fixed literal indexes are checked at compile time").not.toMatch(/__index\(\d+,/);
    expect(widthScript, "dynamic bit indexes still have a runtime guard").toMatch(/>>> __index\([^,]+, 32\)/);
    const widthSim = simulator(widths.data);
    widthSim.step();
    widthSim.step();
    expect(widthSim.logs.map(row => Array.from(row))).toStrictEqual([
        [-2147483648, -2147483647, -2, -2147483648, -2147483648,
            4294967295, 4294967295, 2147483648, 2147483647, 2147483647, 2147483647, 7, 4, 41, 7, true, false],
        [-1073741824, -2147483647, -2, -2147483648, -2147483648,
            2147483647, 4294967295, 2147483648, 2147483647, 2147483647, 1073741823, 7, 4, 7, 7, true, false],
    ]);
    expect(() => widthSim.step()).toThrow(/index out of bounds: 2/);

    diagnostic("too-many-screen-chunks", `map "Too many chunks" {
    screen at (0, 0) size (4096, 4096) with { style = "solid" }
}`, /v5 limit of 65[.,\s]?535 chunks/);
    diagnostic("too-many-screen-bytes", `map "Too many bytes" {
    screen at (0, 0) size (2200, 2000)
}`, /game allows at most 16 MiB/);

    const largeImport = Buffer.alloc(16 * 1024 * 1024 + 1);
    largeImport[0] = 71;
    largeImport[largeImport.length - 1] = 37;
    writeFileSync(path.join(scratch, "large-compressible.bin"), largeImport);
    const packed = build("large-packed-file", writeSource("large-packed-file", `const File = readFile("large-compressible.bin")
map "Packed file" {
    register offset int = 0
    tick {
        log(len(File), int(File[offset]))
        next offset = len(File) - 1
    }
}`));
    const packedSim = simulator(packed.data);
    packedSim.step();
    packedSim.step();
    expect(packedSim.logs, "the limit applies to packed output bytes").toStrictEqual([[largeImport.length, 71], [largeImport.length, 37]]);

    const workshopSource = path.join(scratch, "published-map.json");
    const workshopOutput = path.join(scratch, "workshop-update.json");
    const workshopWrapper = data => `{
  "name": "Published map",
  "version": 8,
  "map_type": "Level",
  "preview_data": ${JSON.stringify(hello.wrapper.data)},
  "tags": ["game", "level"],
  "steam_workshop": {"id": 1234567890, "owner": 76561199000000001, "public": true},
  "editor": {"name": "Écran", "data": ${JSON.stringify(hello.wrapper.data)}},
  "data": ${JSON.stringify(data)}
}
`;
    const published = workshopWrapper(hello.wrapper.data);
    writeFileSync(workshopSource, published);
    const counterSource = path.join(root, "examples", "counter.flt");
    const updated = run("build", counterSource, "--update-from", workshopSource, "-o", workshopOutput);
    expect(updated.status, updated.stderr).toBe(0);
    const updateText = readFileSync(workshopOutput, "utf8");
    expect(updateText, "only the top-level tile payload is replaced").toBe(workshopWrapper(counter.wrapper.data));
    for (const destination of [workshopSource, workshopOutput]) {
        const overwrite = run("build", counterSource, "--update-from", workshopSource, "-o", destination);
        expect(overwrite.status, overwrite.stderr).toBe(2);
    }
    expect(readFileSync(workshopSource, "utf8"), "the linked map stays intact").toBe(published);
    expect(readFileSync(workshopOutput, "utf8"), "an existing output stays intact").toBe(updateText);

    const lab = process.env.APPDATA && path.join(process.env.APPDATA, "logic-arrows", "save", "maps", "Logic_Arrows_Component_Lab.json");
    if (lab && process.argv.includes("--lab")) {
        const nativeWrapper = JSON.parse(readFileSync(lab, "utf8"));
        for (const [field, flag] of [["data", []], ["preview_data", ["--preview"]]]) {
            const inspection = run("inspect", lab, ...flag);
            expect(inspection.status, inspection.stderr).toBe(0);
            const expected = decode(nativeWrapper[field])
                .sort((a, b) => a.y - b.y || a.x - b.x)
                .map(({ payload, ...tile }) => payload === undefined ? tile : { ...tile, payload_hex: payload.toString("hex") });
            expect(JSON.parse(inspection.stdout)).toStrictEqual(expected);
        }
        const custom = build("template", path.join(root, "examples", "counter.flt"), lab).wrapper;
        expect(Object.keys(custom)).toStrictEqual(Object.keys(nativeWrapper));
        expect(custom.level_settings).toStrictEqual(nativeWrapper.level_settings);
    }

    console.log("Fletcher smoke tests passed.");
} finally {
    rmSync(scratch, { recursive: true, force: true });
}
