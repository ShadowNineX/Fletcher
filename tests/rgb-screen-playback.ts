import { expect } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { deflateSync } from "node:zlib";
import { decode, destinations, simulator } from "./logic-arrows-simulator.ts";

const root = resolve(import.meta.dirname, "..");
const { values } = parseArgs({ options: {
    map: { type: "string", default: "artifacts/campaign-display/bench-320x200.json" },
    output: { type: "string", default: "artifacts/campaign-display/doom-display-playback-320x200.json" },
    candidate: { type: "string", default: "artifacts/campaign-display/bench-exact-320.json" },
    recording: { type: "string" },
} });
const input = resolve(root, values.map), output = resolve(root, values.output);
const width = 320, height = 200, frameCount = 12, updates = 120;
const wrapper = JSON.parse(readFileSync(input, "utf8"));
const tiles = decode(wrapper.data);

function chunksOf(sourceTiles) {
    const chunks = [];
    for (const tile of sourceTiles) {
        const match = tile.payload?.toString().match(/^onStart\(\(\) => \{ globalState\["__fletcherCode(\d+)"\] = (.*); \}\);$/s);
        if (match) chunks[Number(match[1])] = { tile, text: JSON.parse(match[2]) };
    }
    expect(chunks.length && chunks.every(Boolean), "map needs compiler-owned script chunks").toBeTruthy();
    return chunks;
}
function functionText(source, header) {
    const start = source.indexOf(header);
    expect(start >= 0, header).toBeTruthy();
    const open = source.indexOf("{", start);
    let depth = 1;
    for (let i = open + 1; i < source.length; i++) {
        if (source[i] === "{") depth++;
        if (source[i] === "}" && --depth === 0) return source.slice(start, i + 1);
    }
    expect.unreachable("Unclosed screen function " + header);
}
const chunks = chunksOf(tiles);
const original = chunks.map(chunk => chunk.text).join("");
function captureFrames() {
    let source = original;
    const published = source.split(/\r?\n/).find(line => line.includes("state.fletcherPublished =") && line.includes('"perfFrames"'));
    expect(published, "--map must be a benchmark map that publishes perfFrames").toBeTruthy();
    source = source.replace(published, `${published} if (__drawn && state.fletcherPublished.perfFrames > 0) log("__rgbPlaybackFrame", state.fletcherPublished.perfFrames, state.pixels ?? __blank);`);
    for (const [index, chunk] of chunks.entries()) {
        const length = index === chunks.length - 1 ? source.length : chunk.text.length;
        chunk.tile.payload = Buffer.from(`onStart(() => { globalState["__fletcherCode${index}"] = ${JSON.stringify(source.slice(0, length))}; });`);
        source = source.slice(length);
    }
    expect(source).toBe("");

    const capture = simulator(tiles, true);
    const frames = [], events = new Set();
    let cursor = 0;
    function step(keys = []) {
        capture.step([], new Map(), keys);
        while (cursor < capture.logs.length) {
            const [event, number, pixels] = capture.logs[cursor++];
            events.add(event);
            if (event !== "__rgbPlaybackFrame" || frames[number - 1]) continue;
            expect(number).toBe(frames.length + 1);
            expect(pixels.length).toBe(width * height);
            frames.push(pixels);
        }
    }
    function until(check, label, key, limit = 900) {
        for (let i = 0; i < limit && !check(); i++) step(key === undefined ? [] : [key]);
        expect(check(), label).toBeTruthy();
    }
    function tap(key) {
        for (let i = 0; i < 3; i++) step([key]);
        for (let i = 0; i < 3; i++) step();
    }
    until(() => events.has("Doom title initialized"), "title");
    for (let i = 0; i < 8; i++) step();
    tap(20); tap(6); tap(6);
    until(() => events.has("Doom campaign started"), "E1M1", 6);
    until(() => frames.length === frameCount, "captured E1M1 frames");
    return frames;
}
const count = width * height;
const frames = values.recording ? (() => {
    const bytes = readFileSync(resolve(root, values.recording));
    expect(bytes.length).toBe(count * frameCount * 2);
    return Array.from({length: frameCount}, (_, i) => bytes.toString("utf16le", 2 * count * i, 2 * count * (i + 1)));
})() : captureFrames();
for (const frame of frames) expect(frame).toMatch(/^[\u1000-\u1fff]+$/u);

const scriptTiles = tiles.filter(tile => tile.payload && [22, 23, 33].includes(tile.type));
const frameSlots = scriptTiles.filter(tile => tile.type === 33 && tile.payload.includes('globalState["__fletcherFile'));
const reporter = scriptTiles.find(tile => tile.type === 33 && tile.payload.includes("campaign FPS,"));
const key = tiles.find(tile => tile.type === 21 && tile.extra === 10);
const camera = scriptTiles.find(tile => tile.type === 33 && tile.payload.includes("await game.focusCamera"));
const [tapPosition] = destinations(key);
expect(reporter && camera && tapPosition).toBeTruthy();
for (const tile of scriptTiles) if (tile !== camera) tile.payload = undefined;

// Each character of an RGB frame takes three bytes of UTF-8 in the script payload.
const partLength = 16_000, parts = Math.ceil(count / partLength);
expect(frameSlots.length >= frameCount * parts).toBeTruthy();
for (const [i, frame] of frames.entries()) {
    for (let part = 0; part < parts; part++) {
        const name = "rgbFrame" + i + "part" + part;
        const text = frame.slice(part * partLength, (part + 1) * partLength);
        const tile = frameSlots[i * parts + part];
        tile.payload = Buffer.from('onStart(() => { globalState[' + JSON.stringify(name) + '] = ' + JSON.stringify(text) + '; });');
        expect(tile.payload.length <= 65535).toBeTruthy();
    }
}

const changedMap = JSON.parse(readFileSync(resolve(root, values.candidate), "utf8"));
const changedSource = chunksOf(decode(changedMap.data)).map(chunk => chunk.text).join("");
function presenter(text) {
    const pairStart = text.indexOf("const __pairs =");
    const presentStart = text.indexOf("function __present()");
    // Reuse the two generated presenters, including any previous-frame cache.
    const cache = text.includes("function __syncPriorPixels()") ? [
        "const __priorPixels = new Uint16Array(__pixels.length).fill(__background);",
        "let __priorFrame = __blank;",
        functionText(text, "function __syncPriorPixels()"),
        pairStart < 0 ? "" : text.slice(pairStart, presentStart),
    ].join("\n") : "";
    return "(function () {\n" + cache + "\n" + functionText(text, "function __frame()") +
        "\n" + functionText(text, "function __present()").replaceAll("world.setArrow", "writeWall") + "\nreturn __present;\n})()";
}
const sources = [presenter(original), presenter(changedSource)];
const initial = "const __background=0x1fff, __blank=String.fromCharCode(__background).repeat(" + count +
    "), __pixels=new Uint16Array(" + count + "); let __drawn=true;";
function verify(source) {
    const colors = new Uint8Array(4 * count).fill(7);
    let writes = 0;
    function writeWall(x, y, type, rotation, flip, color) {
        expect(type).toBe(25);
        expect(x >= -width && x < width && y >= -height && y < height).toBeTruthy();
        colors[(y + height) * width * 2 + x + width] = color;
        writes++;
    }
    const render = Function("writeWall", "state", initial + "const present=" + source + ";return f=>{ __pixels.set(f); present(); };")(writeWall, {});
    for (const frame of [...frames, frames[0]]) {
        const pixels = Uint16Array.from(frame, ch => ch.charCodeAt(0));
        render(pixels);
        for (let i = 0; i < count; i++) {
            const start = 2 * width * 2 * Math.floor(i / width) + 2 * (i % width);
            const c = pixels[i];
            expect(colors[start] === (c & 7) && colors[start + 1] === ((c >>> 3) & 7)
                && colors[start + 2 * width] === ((c >>> 6) & 7)
                && colors[start + 2 * width + 1] === ((c >>> 9) & 7), "physical wall pixel " + i).toBeTruthy();
        }
    }
    return writes;
}
expect(verify(sources[0]), "both presenters repaint the same number of walls").toBe(verify(sources[1]));

const controller = initial + `
let writeWall = world.setArrow;
const baseline = ${sources[0]}, candidate = ${sources[1]};
const recorded = [], summary = [], labels = ["Static", "Scan", "Original", "Cached", "Cached", "Original"];
let phase = -1, frame = 0, cooldown = 0, started, firstTick, callbacks = 0;
onStart(() => showText("Enable Unlimited speed and Key mode, then press J for the RGB screen test."));
always(() => {
    if (phase < 0) {
        if (!(world.getSignal(${tapPosition}) > 0)) return;
        for (let i = 0; i < ${frameCount}; i++) {
            let text = "";
            for (let part = 0; part < ${parts}; part++) text += globalState["rgbFrame" + i + "part" + part];
            if (text.length !== __pixels.length) throw Error("Incomplete recorded frame " + i);
            recorded.push(Uint16Array.from(text, ch => ch.charCodeAt(0)));
        }
        // Display the lead-in frame so the stationary-board phase keeps the same scene.
        __pixels.set(recorded[0]); baseline(); phase = 0; cooldown = 12; showText("");
    }
    if (phase >= labels.length || cooldown-- > 0) return;
    const label = labels[phase];
    if (frame === 0) {
        // Reset the real board from whatever the preceding phase displayed.
        writeWall = world.setArrow; __pixels.set(recorded[0]); state.pixels = __blank;
        baseline(); started = Date.now(); firstTick = world.getTick(); callbacks = 0;
        writeWall = label === "Scan" ? () => {} : world.setArrow; frame++; return;
    }
    __pixels.set(recorded[frame % recorded.length]);
    const before = Date.now();
    if (label === "Cached") candidate();
    else if (label !== "Static") baseline();
    callbacks += Date.now() - before;
    if (frame++ !== ${updates}) return;
    const elapsed = Date.now() - started;
    const line = label + " " + elapsed + " ms (JS " + callbacks + " ms)";
    summary.push(line); log("RGB playback", line, world.getTick() - firstTick);
    if (++phase === labels.length) showText(summary.join("\\n")); frame = 0; cooldown = 12;
});`;
reporter.payload = Buffer.from(controller);

const grouped = new Map();
for (const tile of tiles) {
    const x = tile.x >> 4, y = tile.y >> 4, group = grouped.get(`${x},${y}`) ?? { x, y, types: new Map() };
    grouped.set(`${x},${y}`, group); const list = group.types.get(tile.type) ?? []; list.push(tile); group.types.set(tile.type, list);
}
const bytes = [], word = value => bytes.push(value & 255, (value >>> 8) & 255), coordinate = value => word(value < 0 ? 0x8000 | -value : value);
word(grouped.size);
for (const { x, y, types } of grouped.values()) { coordinate(x); coordinate(y); bytes.push(types.size - 1);
    for (const [type, members] of types) { bytes.push(type, members.length - 1); for (const tile of members) {
        bytes.push(((tile.y & 15) << 4) | (tile.x & 15), tile.rotation | (tile.flip ? 4 : 0) | (tile.payload ? 24 : tile.extra < 16 ? tile.extra << 4 : 8));
        if (tile.payload) { expect(tile.payload.length <= 65535).toBeTruthy(); word(tile.payload.length); for (const byte of tile.payload) bytes.push(byte); } else if (tile.extra >= 16) word(tile.extra);
    }}
}
const data = Buffer.concat([Buffer.from([5, 0, 1]), deflateSync(Buffer.from(bytes))]).toString("base64");
expect(decode(data)).toStrictEqual(tiles);
mkdirSync(dirname(output), { recursive: true });
writeFileSync(output, JSON.stringify({ ...wrapper, name: "Fletcher RGB 320x200 Display Playback", data }));
console.log(JSON.stringify({ output, frames: frames.length, updates, framebufferWalls: width * height * 4, candidate: resolve(root, values.candidate) }));
