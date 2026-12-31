import { expect } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { decode, simulator } from "./logic-arrows-simulator.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const cli = path.resolve(root, process.argv[2] ?? "src/Fletcher.Cli/bin/Debug/net11.0/fletcher.dll");
const artifacts = path.join(root, "artifacts");
mkdirSync(artifacts, { recursive: true });
const scratch = mkdtempSync(path.join(artifacts, "file-imports-"));

function write(relative, data) {
    const file = path.join(scratch, relative);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, data);
    return file;
}

function run(...args) {
    const result = spawnSync("dotnet", [cli, ...args], {
        encoding: "utf8", cwd: root, timeout: 15_000, env: { ...process.env, DOTNET_CLI_TELEMETRY_OPTOUT: "1" },
    });
    if (result.error) throw result.error;
    return result;
}

function checkDiagnostic(name, expression, message) {
    const entry = write(`entry/${name}.flt`, `map "Invalid import" { tick { ${expression} } }\n`);
    const result = run("check", entry);
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toMatch(/\(1,\d+\): error:/);
    expect(result.stderr).toMatch(message);
}

try {
    const data = Buffer.alloc(90_001);
    for (let i = 0; i < data.length; i++) data[i] = (i * 127 + 251) & 255;
    data[512] = 42; // Different word at the same direct-mapped cache slot as offset zero.
    write("external/asset.bin", data);
    write("external/empty.bin", "");
    const entry = write("app/main.flt", `package main
import "aux"

const assetPath = "asset" + ".bin"
const media = readFile(assetPath)
const again = readFile("./asset.bin")
const Count = len(media)
const Signature = media[2]
const offsets = 11

func readAt(file bytes, i int) bits<8> { return file[i] }

map "File imports" {
    tick {
        log(Count, Signature, len(aux.Empty()), media)
        points := [offsets]int{0, 1, 2, 3, 44999, 45000, 45001, 45002, 89998, 89999, 90000}
        for _, point := range points {
            log(readAt(media, point), again[point])
        }
        for i, byte := range readFile("head.bin") { log(i, byte) }
        var empty bytes
        log(len(empty), len(readFile("empty.bin")))
    }
}
`);
    write("app/aux/empty.flt", `package aux\nfunc Empty() bytes { return readFile("empty.bin") }\n`);
    const small = Buffer.from([0, 0xef, 0xbe, 0xff]);
    write("external/head.bin", small);
    const output = path.join(scratch, "file-import.json");
    const build = run("build", entry, "--asset-root", path.join(scratch, "external"), "-o", output);
    expect(build.status, build.stderr).toBe(0);
    const map = JSON.parse(readFileSync(output, "utf8"));
    expect(Buffer.from(map.data, "base64")[2], "imports stay in the zlib-compressed map body").toBe(1);
    expect(map.data.length < data.length / 4, "compressible data should stay compact").toBeTruthy();
    const tiles = decode(map.data);
    const chunks = tiles.filter(tile => tile.type === 33 && tile.payload.toString().startsWith("onStart"));
    expect(chunks.length, "three large asset chunks and one small asset, with the duplicate import deduplicated").toBe(4);
    expect(chunks.every(tile => tile.payload.length <= 65535)).toBeTruthy();
    for (const order of [tiles, [...tiles].reverse()]) {
        const chunkReads = new Map();
        const sim = simulator(order, false, key => {
            if (typeof key === "string" && key.startsWith("__fletcherFile")) {
                chunkReads.set(key, (chunkReads.get(key) ?? 0) + 1);
            }
        });
        sim.step();
        const offsets = [0, 1, 2, 3, 44999, 45000, 45001, 45002, 89998, 89999, 90000];
        expect(JSON.parse(JSON.stringify(sim.logs))).toStrictEqual([
            [data.length, data[2], 0, `bytes(${data.length})`],
            ...offsets.map(index => [data[index], data[index]]),
            ...Array.from(small, (byte, i) => [i, byte]),
            [0, 0],
        ]);
        sim.step();
        expect(chunkReads.size).toBe(4);
        expect([...chunkReads.values()].every(count => count === 1), "the controller retrieves each immutable chunk once").toBeTruthy();
    }

    // Alternate long overlapping matches, incompressible blocks, and long
    // literal prefixes followed by distant matches. Finish on a partial chunk.
    const blockBytes = 45_000;
    const mixed = Buffer.alloc(24 * blockBytes + 17);
    let seed = 0x531cafe;
    for (let i = 0; i < mixed.length; i++) {
        seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
        const chunk = Math.floor(i / blockBytes), offset = i % blockBytes;
        if (chunk % 3 === 0) mixed[i] = (offset >>> 9) & 255;
        else if (chunk % 3 === 1 || offset < 4096) mixed[i] = seed >>> 24;
        else mixed[i] = mixed[i - 4096];
    }
    write("external/mixed.bin", mixed);
    const scanner = write("scan/main.flt", `const Data = readFile("mixed.bin")
map "Mixed block scan" {
    tick {
        start := currentTick() * 1024
        var batch [1024]bits<8>
        for i := range 1024 { if start + i < len(Data) { batch[i] = Data[start + i] } }
        log(batch)
    }
}`);
    const scanned = run("build", scanner, "--asset-root", path.join(scratch, "external"), "-o", output);
    expect(scanned.status, scanned.stderr).toBe(0);
    const mixedTiles = decode(JSON.parse(readFileSync(output, "utf8")).data);
    const fileTiles = new Map();
    for (const tile of mixedTiles) {
        const file = tile.payload?.toString().match(/__fletcherFile0_(\d+)"\] = "([^"]+)"/);
        if (file) fileTiles.set(Number(file[1]), file[2]);
    }
    expect(fileTiles.size).toBe(25);
    for (let chunk = 0; chunk < 24; chunk++) {
        const encoded = fileTiles.get(chunk);
        if (chunk % 3 === 1) {
            expect(encoded, "a nonshrinking block retains the exact original payload and tile size").toBe(mixed.subarray(chunk * blockBytes, (chunk + 1) * blockBytes).toString("base64"));
        } else {
            expect(encoded.startsWith("!") && encoded.length < 60000, "compressible blocks use the packed encoding").toBeTruthy();
        }
    }
    const accesses = [];
    const scan = simulator(mixedTiles, false, key => { if (String(key).startsWith("__fletcherFile")) accesses.push(key); });
    expect(accesses.length).toBe(0);
    const roundTrip = Buffer.alloc(mixed.length);
    for (let tick = Math.floor((mixed.length - 1) / 1024); tick >= 0; tick--) {
        scan.setTick(tick);
        scan.step();
        Buffer.from(scan.logs.pop()[0]).copy(roundTrip, tick * 1024);
    }
    expect(roundTrip, "reverse-order batches recover every raw and compressed byte through Fletcher indexing").toStrictEqual(mixed);
    expect(accesses.length, "each block is retrieved exactly once on demand").toBe(fileTiles.size);
    expect(new Set(accesses).size).toBe(fileTiles.size);
    for (const invalid of [[0xf0, 255], [0, 0, 0], [0x10, 65, 2, 0]]) {
        const broken = mixedTiles.map(tile => {
            const source = tile.payload?.toString();
            return source?.includes('__fletcherFile0_0"] = "') ? {
                ...tile, payload: Buffer.from(source.replace(fileTiles.get(0), "!" + Buffer.from(invalid).toString("base64"))),
            } : tile;
        });
        expect(() => simulator(broken).step()).toThrow(/Invalid Fletcher file data block/);
    }

    write("local/parts/inside.bin", Buffer.from([37]));
    write("local/parts/package.flt", 'package parts\nconst Inside = readFile("inside.bin")\n');
    const local = write("local/main.flt", 'package main\nimport "parts"\nmap "Local file" { tick { log(parts.Inside[0]) } }\n');
    expect(run("build", local, "-o", output).status).toBe(0);
    const inline = simulator(decode(JSON.parse(readFileSync(output, "utf8")).data));
    inline.step();
    expect(inline.logs[0][0]).toBe(37);

    write("entry/data.bin", Buffer.from([2, 3, 5]));
    const shared = write("entry/shared.flt", `const Data = readFile("data.bin")
map "Shared bytes" {
    screen at (0, 0) size (1, 1) with { style = "solid", slice = true }
    place scriptBlock at (5, 5) with { code = "let phase = 0; always(() => { if (phase === 1) globalState.rows = [251, 0, 255]; if (phase === 2) globalState.rows[0] = -1; phase++; });" }
    tick {
        rows := sharedBytes("rows")
        if len(rows) == 0 { log("pending") } else {
            log(sameFile(rows, sharedBytes("rows")), sameFile(rows, Data), len(rows), rows[0], rows[2], Data[1])
        }
    }
}`);
    const sharedIr = path.join(scratch, "shared.ir.json");
    const sharedBuild = run("build", shared, "-o", output, "--emit-ir", sharedIr);
    expect(sharedBuild.status, sharedBuild.stderr).toBe(0);
    expect(readFileSync(sharedIr, "utf8")).toMatch(/"op": "sharedBytes",\s*"type": \d+,\s*"key": "rows"/);
    const sharedTiles = decode(JSON.parse(readFileSync(output, "utf8")).data);
    for (const order of [sharedTiles, [...sharedTiles].reverse()]) {
        const bridge = simulator(order);
        for (let host = 0; host < 5; host++) bridge.step();
        expect([...bridge.logs[0]], "the table is absent until published").toStrictEqual(["pending"]);
        const ready = bridge.logs.filter(row => row[0] !== "pending");
        expect(ready.length >= 3).toBeTruthy();
        for (const row of ready) expect([...row]).toStrictEqual([true, false, 3, 251, 255, 3]);
    }
    const invalidShared = sharedTiles.map(tile => tile.payload?.includes("globalState.rows =") ? {
        ...tile, payload: Buffer.from(tile.payload.toString().replace("[251, 0, 255]", "[256]")),
    } : tile);
    const brokenBridge = simulator(invalidShared);
    expect(() => { for (let host = 0; host < 4; host++) brokenBridge.step(); }).toThrow(/Invalid Fletcher shared byte for rows at 0/);

    const tickedShared = write("entry/ticked-shared.flt", `map "Ticked shared bytes" {
    screen at (0, 0) size (1, 1) with { style = "solid", slice = true }
    place scriptBlock at (5, 5) with { code = "always(() => { if (!state.done) { globalState.rows = { tick: world.getTick(), bytes: [251, 0, 255] }; state.done = true; } });" }
    tick {
        rows := sharedBytes("rows")
        if len(rows) == 0 { log("pending") } else { log(len(rows), rows[0], rows[2]) }
    }
}`);
    expect(run("build", tickedShared, "-o", output).status).toBe(0);
    const tickedTiles = decode(JSON.parse(readFileSync(output, "utf8")).data);
    for (const order of [tickedTiles, [...tickedTiles].reverse()]) {
        const bridge = simulator(order);
        bridge.step();
        expect(bridge.logs, "tick envelope stays unavailable on its publication tick").toStrictEqual([["pending"]]);
        bridge.step();
        expect(bridge.logs, "tick envelope becomes visible on the following host tick in either callback order").toStrictEqual([["pending"], [3, 251, 255]]);
    }
    const invalidTick = tickedTiles.map(tile => tile.payload?.includes("globalState.rows =") ? {
        ...tile, payload: Buffer.from(tile.payload.toString().replace("world.getTick()", "1.5")),
    } : tile);
    expect(() => { const bridge = simulator(invalidTick); bridge.step(); bridge.step(); }).toThrow(/Invalid Fletcher shared bytes tick for rows/);
    const invalidTickedBytes = tickedTiles.map(tile => tile.payload?.includes("globalState.rows =") ? {
        ...tile, payload: Buffer.from(tile.payload.toString().replace("[251, 0, 255]", "[256]")),
    } : tile);
    expect(() => { const bridge = simulator(invalidTickedBytes); bridge.step(); bridge.step(); }).toThrow(/Invalid Fletcher shared byte for rows at 0/);

    write("entry/optional.bin", Buffer.from([13, 42]));
    const optional = write("entry/optional.flt", `const Present = readFileIfPresent("optional.bin")
const Missing = readFileIfPresent("not-created/missing.bin")
map "Optional import" { tick { log(len(Present), Present[1], len(Missing)) } }
`);
    expect(run("build", optional, "-o", output).status).toBe(0);
    const optionalMap = simulator(decode(JSON.parse(readFileSync(output, "utf8")).data));
    optionalMap.step();
    expect([...optionalMap.logs[0]], "present optional files import normally and missing paths are empty bytes").toStrictEqual([2, 42, 0]);

    checkDiagnostic("missing", 'log(readFile("missing.bin"))', /Cannot import 'missing\.bin'/);
    checkDiagnostic("required-after-optional",
        'log(readFileIfPresent("missing-after-optional.bin")); log(readFile("missing-after-optional.bin"))',
        /Cannot import 'missing-after-optional\.bin'/);
    checkDiagnostic("escape", 'log(readFile("../external/asset.bin"))', /must stay inside/);
    checkDiagnostic("optional-escape", 'log(readFileIfPresent("../external/optional.bin"))', /must stay inside/);
    checkDiagnostic("dynamic-path", 'file := "data.bin"; log(readFile(file))', /compile-time string path/);
    checkDiagnostic("mutation", 'data := readFile("data.bin"); data[0] = 0', /read-only/);
    checkDiagnostic("out-of-range", 'log(readFile("data.bin")[3])', /out of bounds/);
    checkDiagnostic("bad-length", 'log(len(2))', /requires one bytes value/);
    checkDiagnostic("dynamic-shared-key", 'key := "rows"; log(sharedBytes(key))', /compile-time string key/);
    const oversized = write("entry/large.bin", "");
    truncateSync(oversized, 16 * 1024 * 1024 + 1);
    const sparseImport = write("entry/large.flt", `
const Data = readFile("large.bin")
map "Sparse import" { tick { log(len(Data), Data[len(Data) - 1]) } }
`);
    const sparseBuild = run("build", sparseImport, "-o", output);
    expect(sparseBuild.status, sparseBuild.stderr).toBe(0);
    const sparseMap = simulator(decode(JSON.parse(readFileSync(output, "utf8")).data));
    sparseMap.step();
    expect(Array.from(sparseMap.logs[0])).toStrictEqual([16 * 1024 * 1024 + 1, 0]);

    const input = write("entry/input.json", "user data");
    const protect = write("entry/protect.flt", 'map "Protected" { tick { log(readFile("input.json")) } }\n');
    const attempted = run("build", protect, "-o", input);
    expect(attempted.status, attempted.stderr).toBe(2);
    expect(attempted.stderr).toMatch(/distinct from every file imported/);
    expect(readFileSync(input, "utf8")).toBe("user data");

    const bounds = write("entry/bounds.flt", 'const Data = readFile("data.bin")\nmap "Bounds" { tick { log(Data[currentTick() + len(Data)]) } }\n');
    expect(run("build", bounds, "-o", output).status).toBe(0);
    const bounded = simulator(decode(JSON.parse(readFileSync(output, "utf8")).data));
    expect(() => bounded.step()).toThrow(/index out of bounds/);

    const readers = `const A = readFile("asset.bin")
const B = readFile("head.bin")
func word(f bytes, i int) int { return int(f[i]) | (int(f[i + 1]) << 8) }
func swapped(f bytes, i int) int { return int(f[i + 1]) | (int(f[i]) << 8) }
func timed(f bytes, i int) int { return int(f[i]) + int(f[i + 1]) + currentTick() }
`;
    function slicedFileMap(tick) {
        const source = write("sliced/main.flt", readers + `map "Read cache" {
            screen at (0, 0) size (1, 1) with { style = "solid", slice = true }
            tick { ${tick} }
        }`);
        const build = run("build", source, "--asset-root", path.join(scratch, "external"), "-o", output);
        expect(build.status, build.stderr).toBe(0);
        return simulator(decode(JSON.parse(readFileSync(output, "utf8")).data));
    }
    const repeated = slicedFileMap(`total := 0
        for range 2800 { total = total + word(A, 0) }
        log(total, word(B, 0), swapped(A, 0), word(A, 512), word(A, 0), timed(A, 0))
        if currentTick() == 2 { log(word(A, len(A) - 1)) }`);
    const expected = [2800 * data.readUInt16LE(0), small.readUInt16LE(0), data.readUInt16BE(0),
        data.readUInt16LE(512), data.readUInt16LE(0)];
    for (let tick = 0; tick < 2; tick++) {
        repeated.step();
        expect([...repeated.logs[tick]], "repeated immutable reads complete in one slice and other file, offset, function and clock values stay distinct").toStrictEqual([...expected, data[0] + data[1] + tick]);
    }
    expect(() => repeated.step()).toThrow(/index out of bounds/);

    const exhausted = slicedFileMap(`word(A, 0)
        for range 4095 {}
        log(word(A, 0))`);
    exhausted.step();
    expect(Array.from(exhausted.logs[0]), "the cache hit can finish at a full slice").toStrictEqual([data.readUInt16LE(0)]);

    const suspended = slicedFileMap(`word(A, 0)
        for range 4095 {}
        nextWord := word(A, 1)
        for range 4096 {}
        log(nextWord)`);
    suspended.step();
    expect(suspended.logs.length, "the cache miss suspends before reading at a full slice").toBe(0);
    suspended.step();
    expect(suspended.logs.length, "the resumed miss uses the first step of the next slice").toBe(0);
    suspended.step();
    expect(Array.from(suspended.logs[0])).toStrictEqual([data.readUInt16LE(1)]);

    console.log("File import checks passed for data, compression, chunk boundaries, packages, and diagnostics.");
} finally {
    expect(path.relative(realpathSync(artifacts), realpathSync(scratch))).toMatch(/^file-imports-[^/\\]+$/);
    rmSync(scratch, { recursive: true, force: true });
}
