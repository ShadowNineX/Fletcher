import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { decode, simulator } from "./logic-arrows-simulator.ts";

const root = resolve(import.meta.dir, "..");
const cli = resolve(root, Bun.env.FLETCHER_CLI ?? "src/Fletcher.Cli/bin/Debug/net11.0/fletcher.dll");

function build(source: string, emitIr = false) {
    const scratch = mkdtempSync(join(tmpdir(), "fletcher-world-controls-"));
    try {
        const input = join(scratch, "world.flt");
        const output = join(scratch, "world.json");
        const ir = join(scratch, "world.ir.json");
        writeFileSync(input, source);
        const command = ["dotnet", cli, "build", input, "-o", output];
        if (emitIr) command.push("--emit-ir", ir);
        const result = Bun.spawnSync(command, {
            cwd: root,
            timeout: 15_000,
            stdout: "pipe",
            stderr: "pipe",
        });
        const diagnostics = result.stderr.toString("utf8") + result.stdout.toString("utf8");
        return {
            exitCode: result.exitCode,
            diagnostics,
            map: result.success ? readFileSync(output, "utf8") : undefined,
            ir: result.success && emitIr ? readFileSync(ir, "utf8") : undefined,
        };
    } finally {
        rmSync(scratch, { recursive: true, force: true });
    }
}

test("frames a camera-only map once at startup", async () => {
    const board = runMap(`
        map "Startup camera" {
            camera { left = -10, top = -6, right = 10, bottom = 6, zoom = 4 }
        }
    `);

    expect(board.cameraFrames).toStrictEqual([[-10, -6, 10, 6]]);
    await Bun.sleep(0);
    expect(board.cameraZooms).toStrictEqual([4]);

    board.step();
    board.step();
    await Bun.sleep(0);
    expect(board.cameraFrames).toStrictEqual([[-10, -6, 10, 6]]);
    expect(board.cameraZooms).toStrictEqual([4]);
});

function runMap(source: string) {
    const result = build(source);
    expect(result.exitCode, result.diagnostics).toBe(0);
    if (result.map === undefined) throw new Error("Fletcher did not emit a Level.");
    const level: { data: string } = JSON.parse(result.map);
    return simulator(decode(level.data));
}

test("focuses and zooms the camera without suspending the Fletcher tick", async () => {
    const board = runMap(`
        func left(offset int) int { return -10 + offset }
        map "Camera controls" {
            tick {
                now := currentTick()
                if now == 1 {
                    focusCamera(left(now), -3, 10, 4)
                    zoomCamera(2)
                }
                if now == 2 {
                    focusCamera(left(now), -4, 11, 6, 3)
                    log("tick complete")
                }
            }
        }
    `);

    board.step();
    expect(board.cameraFrames).toStrictEqual([[-9, -3, 10, 4]]);
    expect(board.cameraZooms).toStrictEqual([2]);

    board.step();
    expect(board.cameraFrames).toStrictEqual([[-9, -3, 10, 4], [-8, -4, 11, 6]]);
    expect(board.cameraZooms).toStrictEqual([2]);
    expect(board.logs).toStrictEqual([["tick complete"]]);

    await Bun.sleep(0);
    expect(board.cameraZooms).toStrictEqual([2, 3]);
});

test("reads tile and raw signal snapshots while writes take effect between ticks", () => {
    const board = runMap(`
        func inspect(x int, y int) (bit, int, int, bit, int, int) {
            return getTile(x, y)
        }
        map "Dynamic tiles" {
            tick {
                now := currentTick()
                x := 30
                y := 20
                if now == 1 {
                    setTile(x, y, 25, 1, false, 17)
                    setSignal(x, y, 5)
                }
                if now == 2 { removeTile(x, y) }
                exists, kind, rotation, mirrored, extra, signal := inspect(x, y)
                signalExists, raw := getSignal(x, y)
                log(exists, kind, rotation, mirrored, extra, signal, signalExists, raw)
            }
        }
    `);

    for (let tick = 0; tick < 3; tick++) board.step();
    expect(board.logs).toStrictEqual([
        [false, 0, 0, false, 0, 0, false, 0],
        [true, 25, 1, false, 17, 5, true, 5],
        [false, 0, 0, false, 0, 0, false, 0],
    ]);
    expect(board.tileAt({ x: 30, y: 20 })).toBeUndefined();
    expect(board.tileWrites).toBe(2);
});

test("places startup camera code clear of a physical transmitter lane", () => {
    const board = runMap(`
        map "Isolated camera" {
            camera { left = -6, top = -4, right = 6, bottom = 4 }
            place transmitter at (-5, 0) facing right
            place lamp at (5, 0)
        }
    `);

    for (let x = -4; x < 5; x++) expect(board.tileAt({ x, y: 0 })).toBeUndefined();
    expect(board.cameraFrames).toStrictEqual([[-6, -4, 6, 4]]);
});

test("keeps controllers and auto-placed tiles outside a live transmitter lane", () => {
    const board = runMap(`
        map "Transmitter isolation" {
            input a bit at (0, 0)
            input b bit at (0, 4)
            place source at (-6, 1)
            place transmitter at (-5, 1) facing right
            place lamp at (5, 1) with { color = "green" }
            place wall
            tick { log(a, b) }
        }
    `);

    for (let x = -4; x < 5; x++) expect(board.tileAt({ x, y: 1 })).toBeUndefined();
    for (let tick = 0; tick < 30; tick++) board.step();
    expect(board.value({ x: 5, y: 1 })).toBe(4);
});

test("keeps auto-placed input tiles out of a manual detector's sensing cell", () => {
    const body = `
        place detector at (1, 1) facing down
        place lamp at (1, 2) with { color = "green" }
    `;
    const board = runMap(`map "Isolated detector" { input a bit; ${body} }`);
    expect(board.tileAt({ x: 1, y: 0 })).toBeUndefined();
    const fixed = build(`map "Detector conflict" { input a bit at (0, 0); ${body} }`);
    expect(fixed.exitCode).toBe(1);
    expect(fixed.diagnostics).toContain("Manual detector at (1, 1) senses generated circuitry at (1, 0)");
});

test("places startup camera code beyond densely packed transmitter rows", () => {
    const result = build(`
        map "Dense transmitter lanes" {
            camera { left = -6, top = -4, right = 6, bottom = 4 }
            for row := range 20001 { place transmitter at (0, row - 10000) facing right }
        }
    `);

    expect(result.exitCode, result.diagnostics).toBe(0);
    if (result.map === undefined) throw new Error("Fletcher did not emit a Level.");
    const level: { data: string } = JSON.parse(result.map);
    const camera = decode(level.data).find(tile => tile.type === 33);
    expect(Math.abs(camera?.y ?? 0)).toBeGreaterThan(10000);
});

test("rejects out-of-range tile fields before calling the host", () => {
    const board = runMap(`
        map "Invalid tile" { tick { setTile(30, 20, 25, 4, false, 0) } }
    `);

    expect(() => board.step()).toThrow(/tile rotation must be between 0 and 3/);
    expect(board.tileWrites).toBe(0);
});

test.each([
    ["focusCamera", "focusCamera(x, 0, x + 1, 1); return x == 0", /require[s]? script/i],
    ["getTile", "exists, _, _, _, _, _ := getTile(x, 0); return exists", /getTile requires script/i],
] as const)("rejects %s in a physical circuit", (_operation, body, diagnostic) => {
    const result = build(`
        func read(x int) bit { ${body} }
        map "Native host access" {
            input button bits<4>
            circuit { output lamp bit = read(int(button)) }
        }
    `);

    expect(result.exitCode, result.diagnostics).not.toBe(0);
    expect(result.diagnostics).toMatch(diagnostic);
});

test("exports typed host operations in the compiler IR", () => {
    const result = build(`
        map "Host IR" {
            settings { all_arrows = false }
            camera { left = -10, top = -6, right = 10, bottom = 6 }
            tick { zoomCamera(4) }
        }
    `, true);
    expect(result.exitCode, result.diagnostics).toBe(0);
    if (result.ir === undefined) throw new Error("Fletcher did not emit IR.");
    const ir: unknown = JSON.parse(result.ir);
    expect(ir).toMatchObject({
        levelSettings: { showProgress: null, allArrows: false, predictSignals: null },
        startupCamera: { left: -10, top: -6, right: 10, bottom: 6, zoom: null },
        tick: {
            statements: [{ op: "effect", arguments: [{ op: "hostCall", operation: "ZoomCamera" }] }],
        },
    });
});
