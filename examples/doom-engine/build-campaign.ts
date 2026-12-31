import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { benchmarkEdits, type CampaignEdit } from "./campaign-benchmark.ts";
import { stageFinaleAssets } from "./campaign-finale-text.ts";
import { nativeColormap } from "./native-colormap.ts";
import { hasClassicOpeningMap } from "./inspect-wad.ts";

const { values } = parseArgs({ options: {
    wad: { type: "string" }, output: { type: "string" }, cli: { type: "string" }, muted: { type: "boolean" },
    upstream: { type: "string" },
    resolution: { type: "string", default: "160x120" }, "arrow-colormap": { type: "boolean" },
    display: { type: "string", default: "rgb" }, "low-detail": { type: "boolean" },
    benchmark: { type: "boolean" }, "update-from": { type: "string" },
} });
if (!values.wad) throw new Error("Pass --wad PATH to the supplied Doom IWAD");
if (values.resolution !== "128x96" && values.resolution !== "160x120" && values.resolution !== "320x200")
    throw new Error("--resolution must be 128x96, 160x120, or 320x200");
if (values.display !== "rgb" && values.display !== "arrows")
    throw new Error("--display must be rgb or arrows");
const [width, height] = values.resolution.split("x").map(Number);
const wad = realpathSync(values.wad);
if (!statSync(wad).isFile()) throw new Error("--wad must point to a file");

const engine = import.meta.dirname;
const repo = resolve(engine, "../..");
const sourceDirectory = join(engine, "wad-bsp");
const cli = resolve(values.cli ?? join(repo, "src/Fletcher.Cli/bin/Debug/net11.0/fletcher.dll"));
const arrowDisplay = values.display === "arrows";
const lowDetail = Boolean(values["low-detail"]);
const resolutionLabel = width === 160 ? "" : ` ${values.resolution}`;
const mapName = "Doom Campaign" + resolutionLabel + (arrowDisplay ? " Physical Display" : "") +
    (lowDetail ? " Low Detail" : "") +
    (values["arrow-colormap"] ? " Arrow COLORMAP" : "") + (values.benchmark ? " FPS Benchmark" : "");
const updateFrom = values["update-from"];
const filename = mapName.toLowerCase().replaceAll(" ", "-") + (updateFrom ? "-workshop-update.json" : ".json");
const output = resolve(values.output ?? join(repo, "artifacts/doom-engine", filename));
const existingOutput = statSync(output, { bigint: true, throwIfNoEntry: false });
protectInput(wad);
if (existingOutput) {
    for (const file of new Bun.Glob("**/*").scanSync({ cwd: sourceDirectory, dot: true }))
        protectInput(join(sourceDirectory, file));
}
if (!hasClassicOpeningMap(wad))
    throw new Error("The campaign requires an IWAD containing E1M1 or MAP01 with classic map data, a player-one start, and a valid BLOCKMAP.");
const scratch = mkdtempSync(join(tmpdir(), "fletcher-doom-campaign-"));

function protectInput(input: string): void {
    if (!existingOutput) return;
    const source = statSync(input, { bigint: true });
    const target = realpathSync(output);
    const original = realpathSync(input);
    const samePath = process.platform === "win32" ? target.toUpperCase() === original.toUpperCase() : target === original;
    if (samePath || (source.ino !== 0n && existingOutput.dev === source.dev && existingOutput.ino === source.ino))
        throw new Error(`Choose a campaign output distinct from the input file ${input}.`);
}

function edit(file: string, changes: readonly CampaignEdit[]): void {
    let source = readFileSync(file, "utf8");
    for (const [anchor, replacement] of changes) {
        if ([...source.matchAll(anchor)].length !== 1)
            throw new Error(`Expected one ${anchor} in ${basename(file)}`);
        source = source.replace(anchor, (...match) => typeof replacement === "function" ? replacement(...match) : replacement);
    }
    writeFileSync(file, source);
}

try {
    const project = join(scratch, "campaign");
    cpSync(sourceDirectory, project, { recursive: true });
    const main = join(project, "main.flt");
    const profile = {
        Width: width, Height: height, DisplayScale: arrowDisplay ? 3 : 2, DisplayStyle: arrowDisplay ? "rgb-tiles" : "rgb",
        DisplayZoom: String(arrowDisplay ? 2 : 640 / width),
        DisplayCameraOffset: arrowDisplay && width === 320 ? "128" : "0",
        DisplayGamma: arrowDisplay ? 0 : 4,
        DisplaySliceWork: width === 128 ? 32768 : width === 320 ? 131072 : 65536,
        ClassicMenu: true, LowDetail: lowDetail, DitherColors: false, CleanStatusBar: !arrowDisplay && width !== 320, ViewBlocks: 10,
    };
    edit(join(project, "display.flt"), Object.entries(profile).map(([name, value]) =>
        [new RegExp(`^const ${name} = .*\r?$`, "gm"), `const ${name} = ${JSON.stringify(value)}`]));
    edit(main, [
        [/^const Archive = readFile\("LEVEL\.WAD"\)\r?$/gm, `const Archive = readFile(${JSON.stringify(basename(wad))})`],
        [/^map "Original WAD BSP View" \{\r?$/gm, `map ${JSON.stringify(mapName)} {`],
        [/^    register soundMuted bit = false\r?$/gm, `    register soundMuted bit = ${Boolean(values.muted || values.benchmark)}`],
    ]);
    if (values.benchmark) edit(main, benchmarkEdits);
    if (values["arrow-colormap"]) {
        const { bridge, offset, size } = nativeColormap(readFileSync(wad));
        edit(main, [
            [/^func doomPhysicalBoardsReady\(\) bit \{\r?\n    return /gm,
                `func doomPhysicalBoardsReady() bit {\n    return len(sharedBytes("doomNativeColorMaps")) == ${size} &&\n        `],
            [/^    expand DoomMapSigns\(\)\r?$/gm,
                `    expand DoomMapSigns()\n    expand DoomNativeColormap(${offset}, ${size}, ${JSON.stringify(bridge)})`],
            [/^    materials\.Shade = display\.Shade\.WithFixedColormap\(display\.Inventory\.FixedColormap\)\r?$/gm,
                `    materials.Shade = display.Shade.WithFixedColormap(display.Inventory.FixedColormap)
    if sameFile(materials.Shade.ColorMaps.File, Archive) && materials.Shade.ColorMaps.Offset == ${offset} &&
        materials.Shade.ColorMaps.Size == ${size} {
        maps := sharedBytes("doomNativeColorMaps")
        if len(maps) == ${size} { materials.Shade.ColorMaps.File, materials.Shade.ColorMaps.Offset = maps, 0 }
    }`],
        ]);
    }
    mkdirSync(dirname(output), { recursive: true });
    const updateArgs = updateFrom ? ["--update-from", resolve(updateFrom)] : [];
    let assetRoot = dirname(wad);
    const header = join(resolve(values.upstream ?? join(repo, "artifacts/doom-upstream")), "d_englsh.h");
    if (values.upstream !== undefined || existsSync(header)) {
        assetRoot = join(scratch, "assets");
        protectInput(header);
        stageFinaleAssets(wad, header, assetRoot, protectInput);
    } else {
        console.log("Using finale text from WAD lumps and sidecar files. Pass --upstream <linuxdoom-1.10 directory> for the stock English endings.");
    }
    const built = spawnSync("dotnet", [cli, "build", main, "--package-root", engine, "--asset-root", assetRoot, "-o", output, ...updateArgs],
        { stdio: "inherit" });
    if (built.error) throw built.error;
    process.exitCode = built.status ?? 1;
    if (built.status === 0) console.log(output);
} finally {
    rmSync(scratch, { recursive: true, force: true });
}
