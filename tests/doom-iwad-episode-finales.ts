// Verify the four episode endings using the external IWAD and optional C text.
import { expect } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { decode, simulator } from "./logic-arrows-simulator.ts";
import { stageFinaleAssets } from "../examples/doom-engine/campaign-finale-text.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const { values } = parseArgs({ options: { wad: { type: "string" }, cli: { type: "string" }, upstream: { type: "string" } } });
expect(values.wad, "Pass --wad PATH to a local Ultimate Doom IWAD").toBeTruthy();
const wadPath = path.resolve(values.wad);
const bytes = readFileSync(wadPath);
expect(bytes.toString("ascii", 0, 4)).toBe("IWAD");
const directory = bytes.readUInt32LE(8), count = bytes.readUInt32LE(4);
expect(directory + count * 16 <= bytes.length, "IWAD directory fits").toBeTruthy();
const names = new Set();
for (let index = 0; index < count; index++) names.add(bytes.toString("ascii", directory + index * 16 + 8,
    directory + index * 16 + 16).replace(/\0.*$/, ""));
for (const name of ["E1M8", "E2M8", "E3M8", "E4M8", "CREDIT", "VICTORY2", "PFUB1", "PFUB2", "ENDPIC"])
    expect(names.has(name), `Ultimate Doom supplies ${name}`).toBeTruthy();

const cli = path.resolve(root, values.cli ?? "src/Fletcher.Cli/bin/Debug/net11.0/fletcher.dll");
const port = path.join(root, "examples", "doom-engine");
const temp = realpathSync(os.tmpdir());
const scratch = mkdtempSync(path.join(temp, "fletcher-iwad-episode-finales-"));
const textWait = [1570, 1648, 1726, 1759];

function frame(sim) {
    const pixels = [];
    for (let y = -48; y < 48; y++) for (let x = -64; x < 64; x++) pixels.push(sim.tileAt({ x, y }).extra);
    return pixels.join(",");
}

try {
    const preview = path.join(scratch, "preview");
    cpSync(path.join(port, "wad-bsp"), preview, { recursive: true });
    const entry = path.join(preview, "main.flt"), output = path.join(scratch, "episode-finales.json");
    let entrySource = readFileSync(entry, "utf8");
    entrySource = entrySource.replace('const Archive = readFile("LEVEL.WAD")',
        `const Archive = readFile(${JSON.stringify(path.basename(wadPath))})`);
    const mapStart = entrySource.indexOf('map "Original WAD BSP View" {');
    expect(mapStart >= 0, "preview entry point has its map declaration").toBeTruthy();
    writeFileSync(entry, entrySource.slice(0, mapStart) + `

func episodeRoute(episode int) play.CampaignRoute {
    return play.CampaignRoute{Valid: true, Episode: episode, LastMap: 7, Finale: play.CampaignVictory}
}

func expectedArt(episode int) wad.LumpName {
    switch episode {
    case 0: return wad.LumpName{Low: 0x44455243, High: 0x5449} // CREDIT
    case 1: return wad.LumpName{Low: 0x54434956, High: 0x3259524f} // VICTORY2
    case 2: return wad.LumpName{Low: 0x42554650, High: 49} // PFUB1
    case 3: return wad.LumpName{Low: 0x50444e45, High: 0x4349} // ENDPIC
    }
    return wad.LumpName{}
}

map "Ultimate Doom stock episode finales" {
    screen at (-64, -48) size (128, 96) with { style = "solid", hold = true, slice = true }
    tick {
        episode, mode := currentTick() / 4, currentTick() % 4
        if episode < 4 {
            mounts := wad.OpenArchive(Archive)
            materials := walls.LoadMaterials(mounts, wad.LumpName{})
            route := episodeRoute(episode)
            story := finaleStoryText(mounts, route)
            state := play.StartFinale(route, finaleTextLength(story))
            if mode == 0 {
                // F_Ticker is still in story at TextWait; its next tic starts the art.
                state.Tics = state.TextWait - 1
                state = play.TickFinale(state, false, false)
                after := play.TickFinale(state, false, false)
                drawFinale(mounts, materials, state, story, false)
                log("story", episode, story.Valid, state.Stage, state.Tics, state.TextWait, after.Stage, after.Tics)
            } else if mode == 1 {
                state.Tics = state.TextWait
                state = play.TickFinale(state, false, false)
                drawFinale(mounts, materials, state, story, false)
                log("art", episode, state.Stage, state.Tics, state.Wipe, mounts.Find(expectedArt(episode)).Valid)
            } else if mode == 2 {
                clearFinale()
                drawIntermissionPatch(readIntermissionPatch(mounts, expectedArt(episode)), materials.Shade, 0, 0)
                log("expected", episode, mounts.Find(expectedArt(episode)).Valid)
            } else {
                clearFinale()
                drawFinaleBackdrop(materials, route)
                log("backdrop", episode)
            }
        }
    }
}`);
    let assetRoot = path.dirname(wadPath);
    if (values.upstream) {
        assetRoot = path.join(scratch, "assets");
        stageFinaleAssets(wadPath, path.resolve(values.upstream, "d_englsh.h"), assetRoot);
        const files = [...Array.from({ length: 4 }, (_, i) => `E${i + 1}TEXT`),
            ...Array.from({ length: 6 }, (_, i) => `C${i + 1}TEXT`),
            ...Array.from({ length: 17 }, (_, i) => "FCAST" + String(i).padStart(2, "0"))];
        const digest = createHash("sha256");
        for (const [index, name] of files.entries()) {
            if (index) digest.update(Buffer.from([0]));
            digest.update(readFileSync(path.join(assetRoot, name + ".txt")));
        }
        // GCC output from the pinned header, with a NUL between each pair of strings.
        expect(digest.digest("hex")).toBe("4ded8a67388b248855c2ba2116d12ecdcf77126605ba99945f8ac7e5afe1df17");
    }
    const result = spawnSync("dotnet", [cli, "build", entry, "--package-root", port, "--asset-root", assetRoot, "-o", output],
        { cwd: root, encoding: "utf8", timeout: 120000 });
    if (result.error) throw result.error;
    expect(result.status, result.stderr || result.stdout).toBe(0);
    const sim = simulator(decode(JSON.parse(readFileSync(output, "utf8")).data), true);
    const observed = [];
    for (let host = 0; host < 800 && observed.length < 16; host++) {
        const before = sim.logs.length;
        sim.step();
        for (const row of sim.logs.slice(before)) observed.push({ row: Array.from(row), pixels: frame(sim) });
    }
    expect(observed.length, "all four story/art/reference frames completed").toBe(16);
    const artFrames = [];
    for (let episode = 0; episode < 4; episode++) {
        const story = observed[episode * 4], art = observed[episode * 4 + 1], expected = observed[episode * 4 + 2],
            backdrop = observed[episode * 4 + 3];
        expect(story.row, `E${episode + 1} holds its native story boundary`).toStrictEqual(["story", episode, Boolean(values.upstream), 1, textWait[episode], textWait[episode], 2, 0]);
        expect(art.row, `E${episode + 1} crosses to its ending art and requests the native wipe on the next tic`).toStrictEqual(["art", episode, 2, 0, true, true]);
        expect(expected.row).toStrictEqual(["expected", episode, true]);
        expect(backdrop.row).toStrictEqual(["backdrop", episode]);
        if (values.upstream) {
            expect(story.pixels, `E${episode + 1} draws its story over the WAD backdrop`).not.toBe(backdrop.pixels);
        } else {
            expect(story.pixels, `E${episode + 1} holds the backdrop when text is absent`).toBe(backdrop.pixels);
        }
        expect(art.pixels, `E${episode + 1} finale draws its expected stock WAD art`).toBe(expected.pixels);
        artFrames.push(art.pixels);
    }
    expect(new Set(artFrames).size, "CREDIT, VICTORY2, PFUB1, and ENDPIC produce distinct ending frames").toBe(4);
    console.log(`All four Ultimate Doom finales matched story timing and ending art (${values.upstream ? "stock English text" : "backdrop only"}).`);
} finally {
    expect(path.relative(temp, realpathSync(scratch))).toMatch(/^fletcher-iwad-episode-finales-[^/\\]+$/);
    rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
