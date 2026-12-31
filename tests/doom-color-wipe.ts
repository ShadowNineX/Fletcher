import { expect } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { decode, simulator } from "./logic-arrows-simulator.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const cli = path.join(root, "src", "Fletcher.Cli", "bin", "Debug", "net11.0", "fletcher.dll");
const temp = realpathSync(os.tmpdir());
const scratch = mkdtempSync(path.join(temp, "fletcher-doom-color-wipe-"));
const { values } = parseArgs({ options: { upstream: { type: "string" } } });
const width = 8;
const source = [0, 255, 20, 10, 20, 10, 77, 0];
const target = [255, 0, 10, 20, 10, 20, 77, 128];
const ticks = [0, 1, 3, 300, 1];

function run(command, args) {
    const result = spawnSync(command, args, { cwd: root, encoding: "utf8", timeout: 30000 });
    if (result.error) throw result.error;
    expect(result.status, result.stderr || result.stdout).toBe(0);
    return result.stdout;
}

function shellQuote(value) { return `'${value.replaceAll("'", "'\\''")}'`; }

function nativeRun(sourcePath, binary) {
    if (process.env.CC || process.platform !== "win32") {
        run(process.env.CC ?? "gcc", ["-std=c99", "-O2", "-fno-strict-aliasing", sourcePath, "-o", binary]);
        return run(binary, []);
    }
    const toWsl = file => {
        const result = spawnSync("wsl.exe", ["-d", "Ubuntu", "--exec", "wslpath", "-a", file], { encoding: "utf8", timeout: 30000 });
        if (result.error) throw result.error;
        expect(result.status, result.stderr || result.stdout).toBe(0);
        return result.stdout.trim();
    };
    const result = spawnSync("wsl.exe", ["-d", "Ubuntu", "--exec", "sh", "-lc",
        `gcc -std=c99 -O2 -fno-strict-aliasing ${shellQuote(toWsl(sourcePath))} -o ${shellQuote(toWsl(binary))} && ${shellQuote(toWsl(binary))}`],
    { cwd: root, encoding: "utf8", timeout: 30000 });
    if (result.error) throw result.error;
    expect(result.status, result.stderr || result.stdout).toBe(0);
    return result.stdout;
}

function sourceRoot(upstream) {
    return existsSync(path.join(upstream, "f_wipe.c"))
        ? upstream
        : path.join(upstream, "DOOM-a77dfb96cb91780ca334d0d4cfd86957558007e0", "linuxdoom-1.10");
}

// This is the same stripped-source C oracle structure used by doom-wipe.ts.
function nativeTrace(upstream) {
    const directory = sourceRoot(upstream);
    const original = filename => readFileSync(path.join(directory, filename), "utf8").replace(/^\s*#include [^\r\n]+/gm, "");
    const sourcePath = path.join(scratch, "color-wipe-native.c");
    const binary = path.join(scratch, process.platform === "win32" ? "color-wipe-native.exe" : "color-wipe-native");
    writeFileSync(sourcePath, `#include <stdio.h>
#include <stdlib.h>
#include <string.h>
typedef unsigned char byte;
typedef int boolean;
#define true 1
#define false 0
#define PU_STATIC 1
#define rcsid random_rcsid
${original("m_random.c")}
#undef rcsid
static void *Z_Malloc(size_t bytes, int tag, void *owner) { return malloc(bytes); }
static void Z_Free(void *memory) { free(memory); }
static byte *screens[4];
static void I_ReadScreen(byte *memory) { }
static void V_DrawBlock(int x, int y, int screen, int width, int height, byte *memory) { }
void V_MarkRect(int x, int y, int width, int height) { }
${original("f_wipe.c")}
int main(void) {
    byte start[] = { ${source.join(", ")} };
    byte end[] = { ${target.join(", ")} };
    int ticks[] = { ${ticks.join(", ")} };
    wipe_scr = start;
    wipe_scr_end = end;
    for (int frame = 0; frame < ${ticks.length}; ++frame) {
        int complete = wipe_doColorXForm(${width}, 1, ticks[frame]);
        printf("%d", complete);
        for (int i = 0; i < ${width}; ++i) printf(" %d", wipe_scr[i]);
        puts("");
    }
    return 0;
}
`);
    return nativeRun(sourcePath, binary).trim().split(/\r?\n/).map(row => row.split(/\s+/).map(Number));
}

function observe() {
    const input = path.join(scratch, "color-wipe.flt");
    const output = path.join(scratch, "color-wipe.json");
    writeFileSync(input, `package main
import "play"
map "Doom color wipe" {
    screen at (0, 0) size (1, 1) with { style = "solid" }
    register pixels [320]bits<8> = [320]bits<8>{${source.join(", ")}}
    tick {
        var destination [320]bits<8>
        ${target.map((value, index) => `destination[${index}] = ${value}`).join("\n        ")}
        elapsed := 0
        if currentTick() == 1 { elapsed = 1 }
        if currentTick() == 2 { elapsed = 3 }
        if currentTick() == 3 { elapsed = 300 }
        if currentTick() == 4 { elapsed = 1 }
        line := play.ColorTransformScanline(pixels, destination, ${width}, elapsed)
        log(line.Complete, line.Values[0], line.Values[1], line.Values[2], line.Values[3], line.Values[4], line.Values[5], line.Values[6], line.Values[7])
        next pixels = line.Values
    }
}
`);
    run("dotnet", [cli, "build", input, "--package-root", path.join(root, "examples", "doom-engine"), "-o", output]);
    const sim = simulator(decode(JSON.parse(readFileSync(output, "utf8")).data), true);
    for (let frame = 0; frame < ticks.length; frame++) sim.step();
    return sim.logs.map(row => row.map(value => Number(value)));
}

function expectedTrace() {
    const pixels = [...source];
    return ticks.map(elapsed => {
        let complete = true;
        for (let i = 0; i < width; i++) {
            if (pixels[i] === target[i]) continue;
            complete = false;
            if (elapsed <= 0) continue;
            const distance = Math.abs(pixels[i] - target[i]);
            pixels[i] = elapsed >= distance ? target[i] : pixels[i] + Math.sign(target[i] - pixels[i]) * elapsed;
        }
        return [Number(complete), ...pixels];
    });
}

try {
    const actual = observe();
    const expected = expectedTrace();
    expect(actual, "Fletcher transforms a scanline and reports Doom's whole-buffer completion flag").toStrictEqual(expected);
    if (values.upstream) expect(actual, "pinned Doom C color-transform trace").toStrictEqual(nativeTrace(path.resolve(root, values.upstream)));
    expect(actual[3][0], "the oversized-tick call that reaches the target still reports incomplete").toBe(0);
    expect(actual[4][0], "the following call reports completion").toBe(1);
    console.log("Matched Doom's indexed-color scanline transform, completion flag, and large positive tick clamping.");
} finally {
    expect(path.relative(temp, realpathSync(scratch))).toMatch(/^fletcher-doom-color-wipe-[^/\\]+$/);
    rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
