// Exercise all original episode openings with a local Ultimate Doom IWAD.
// The temporary preview adds a start selector and diagnostic logs.
import { expect } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { decode, simulator } from "./logic-arrows-simulator.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const { values } = parseArgs({ options: {
    wad: { type: "string" }, cli: { type: "string" }, soak: { type: "boolean" }, "soak-tics": { type: "string" },
    only: { type: "string", multiple: true }, "full-resolution": { type: "boolean" },
    "low-detail": { type: "boolean" }, "view-blocks": { type: "string" },
} });
const [width, height] = values["full-resolution"] ? [320, 200] : [128, 96];
const viewBlocks = Number(values["view-blocks"] ?? 10);
expect(Number.isInteger(viewBlocks) && viewBlocks >= 3 && viewBlocks <= 10, "--view-blocks accepts an integer from 3 to 10").toBeTruthy();
expect(values.wad, "Pass --wad PATH to a local Ultimate Doom IWAD").toBeTruthy();
const wad = path.resolve(values.wad);
const bytes = readFileSync(wad);
expect(bytes.toString("ascii", 0, 4)).toBe("IWAD");
const count = bytes.readUInt32LE(4), directory = bytes.readUInt32LE(8);
expect(directory + 16 * count <= bytes.length, "the IWAD directory fits in the file").toBeTruthy();
const markers = new Map();
for (let i = 0; i < count; ++i) {
    const offset = directory + 16 * i;
    const name = bytes.toString("ascii", offset + 8, offset + 16).replace(/\0.*$/, "");
    if (/^E[1-4]M[1-9]$/.test(name)) markers.set(name, offset);
}
expect(markers.size, "the IWAD contains all four episodes including the secret levels").toBe(36);
const soakTics = values["soak-tics"] === undefined ? (values.soak ? 35 : 0) : Number(values["soak-tics"]);
expect(Number.isInteger(soakTics) && soakTics >= 0, "--soak-tics accepts a non-negative integer").toBeTruthy();
const requestedMaps = (values.only ?? []).flatMap(value => value.split(",").map(name => name.trim()).filter(Boolean));
for (const name of requestedMaps) expect(markers.has(name), `--only names an IWAD map: ${name}`).toBeTruthy();
const cli = path.resolve(root, values.cli ?? "src/Fletcher.Cli/bin/Debug/net11.0/fletcher.dll");
const port = path.join(root, "examples/doom-engine");
const temp = realpathSync(os.tmpdir());
const scratch = mkdtempSync(path.join(temp, "fletcher-campaign-iwad-"));

function compile() {
    const preview = path.join(scratch, "preview");
    cpSync(path.join(port, "wad-bsp"), preview, { recursive: true });
    if (values["full-resolution"] || values["low-detail"] || viewBlocks !== 10) {
        const display = path.join(preview, "display.flt");
        let profile = readFileSync(display, "utf8");
        if (values["full-resolution"]) {
            expect(profile).toMatch(/^const Width = 128\b/m);
            expect(profile).toMatch(/^const Height = 96\b/m);
            profile = profile.replace(/^const Width = 128\b/m, `const Width = ${width}`)
                .replace(/^const Height = 96\b/m, `const Height = ${height}`);
        }
        if (values["low-detail"]) {
            expect(profile).toMatch(/^const LowDetail = false$/m);
            profile = profile.replace(/^const LowDetail = false$/m, "const LowDetail = true");
        }
        if (viewBlocks !== 10) {
            expect(profile).toMatch(/^const ViewBlocks = 10\b/m);
            profile = profile.replace(/^const ViewBlocks = 10\b/m, `const ViewBlocks = ${viewBlocks}`);
        }
        writeFileSync(display, profile);
    }
    const entry = path.join(preview, "main.flt"), output = path.join(scratch, "map.json");
    let source = readFileSync(entry, "utf8").replaceAll("\r\n", "\n");
    function replace(anchor, replacement) {
        expect(source.split(anchor).length, `unique diagnostic anchor: ${anchor}`).toBe(2);
        source = source.replace(anchor, () => replacement);
    }
    replace('readFile("LEVEL.WAD")', `readFile(${JSON.stringify(path.basename(wad))})`);
    // Physical digit keys 1–6 select the map for this fresh simulator.
    // Key 7 latches it only after the input tiles have propagated.
    const selection = "                        next marker = found";
    replace(selection, `                        if weapon7 {
                            var choice bits<6>
                            choice[0], choice[1], choice[2] = weapon1, weapon2, weapon3
                            choice[3], choice[4], choice[5] = weapon4, weapon5, weapon6
                            episode, mission := int(choice) / 9 + 1, int(choice) % 9 + 1
                            name := wad.LumpName{Low: 0x304d3045 + (episode << 8) + (mission << 24)}
                            selected := mounts.Find(name)
                            if selected.Found { next marker = selected.Entry }
                            log("probe-selected", name.Low, selected.Entry)
                        }`);
    const spawn = "                                    next player = initial";
    replace(spawn, `${spawn}
                                    log("probe-spawn", level.MapName.Low, loadMarker, initial.Body.X, initial.Body.Y,
                                        spawned.Count, blocks.Valid)`);
    const moved = "                    next player = moved";
    replace(moved, `${moved}
                    if forward && blockMap.Valid && (moved.Body.X != player.Body.X || moved.Body.Y != player.Body.Y) {
                        log("probe-moved", moved.Body.X, moved.Body.Y)
                    }`);
    replace("    tick {", `    tick {
        if done && marker >= 0 && blockMap.Valid {
            log("probe-committed", player.Body.X, player.Body.Y, gameTime, inventory.Ammo[play.AmmoClip])
        }`);
    writeFileSync(entry, source);
    const result = spawnSync("dotnet", [cli, "build", entry, "--package-root", port, "--asset-root", path.dirname(wad), "-o", output],
        { cwd: root, encoding: "utf8", timeout: 120000 });
    if (result.error) throw result.error;
    expect(result.status, result.stderr || result.stdout).toBe(0);
    const encoded = JSON.parse(readFileSync(output, "utf8")).data;
    console.log(`Compiled one temporary ${width}×${height} ${values["low-detail"] ? "low-detail" : "high-detail"} Level at ${viewBlocks} view blocks (${Buffer.byteLength(encoded, "base64")} encoded-format bytes).`);
    return decode(encoded);
}

function checkMap(tiles, name, index, soakTics) {
    const sim = simulator(tiles, true);
    const selector = [34]; // Key 7.
    for (let bit = 0; bit < 6; ++bit) if ((index >>> bit) & 1) selector.push(28 + bit);
    let selected = false, spawn, moved, rendered = false, colors = 0;
    let firstMoveTic, fired = false, inMotion = false, moveSamples = 0, minAmmo = 50;
    let lastCommittedTic = -1, lastProgressHost = 0, previousPosition;
    const positions = new Set();
    const maxHostTicks = soakTics ? Math.max(6000, (soakTics + 1) * 64) : 6000;
    for (let host = 0; host < maxHostTicks; ++host) {
        if (host - lastProgressHost > 2000) {
            throw new Error(`2000 host ticks without a committed game-tic advance; latest logs ${JSON.stringify(sim.logs.slice(-4))}`);
        }
        const from = sim.logs.length;
        let keys = [];
        if (!selected) keys = selector;
        else if (spawn && firstMoveTic === undefined) keys = [23]; // W.
        else if (firstMoveTic !== undefined) {
            // Keep turning and firing, while periodically holding W again so a
            // long soak exercises ongoing movement instead of one initial push.
            keys = [4, 18]; // Turn right and fire.
            if (lastCommittedTic < 0 || lastCommittedTic % 16 < 8) keys.push(23); // W.
        }
        sim.step([], new Map(), keys);
        for (const [tag, ...data] of sim.logs.slice(from)) {
            switch (tag) {
                // The campaign waits for its native boards before accepting
                // selector or movement input. This diagnostic can repeat
                // during that warm-up and does not describe an opening failure.
                case "Doom physical boards warming":
                    break;
                case "Doom native player command ready":
                    break;
                case "Doom native random table ready":
                    expect(data).toStrictEqual([18, 256]);
                    break;
                case "Doom physical boards ready":
                    break;
                case "probe-selected":
                    expect(data[0]).toBe(Buffer.from(name).readUInt32LE());
                    expect(data[1], "selected IWAD directory entry").toBe(markers.get(name));
                    selected = true;
                    break;
                case "Classic WAD BSP frame rendered":
                    rendered = true;
                    break;
                case "probe-spawn":
                    expect(data.slice(0, 2)).toStrictEqual([Buffer.from(name).readUInt32LE(), markers.get(name)]);
                    expect(data[4] > 0 && data[5], "spawned actors and loaded the level BLOCKMAP").toBeTruthy();
                    spawn = data;
                    break;
                case "probe-moved":
                    moved ??= data;
                    break;
                case "probe-committed":
                    minAmmo = Math.min(minAmmo, data[3]);
                    positions.add(`${data[0]},${data[1]}`);
                    if (data[2] > lastCommittedTic) {
                        lastCommittedTic = data[2];
                        lastProgressHost = host;
                    }
                    if (rendered && moved && data[0] === moved[0] && data[1] === moved[1]) {
                        expect(moved).not.toStrictEqual(spawn.slice(2, 4));
                        firstMoveTic ??= data[2];
                    }
                    if (firstMoveTic !== undefined) {
                        fired ||= data[3] < 50;
                        const positionChanged = previousPosition !== undefined &&
                            (data[0] !== previousPosition[0] || data[1] !== previousPosition[1]);
                        inMotion ||= positionChanged;
                        if (positionChanged) ++moveSamples;
                        if (data[2] >= firstMoveTic + soakTics && (!soakTics || fired && inMotion)) {
                            if (soakTics) {
                                expect(moveSamples > 0, "play soak changed the committed player position").toBeTruthy();
                                expect(minAmmo < 50, "play soak fired the pistol").toBeTruthy();
                            }
                            return { ticks: host + 1, actors: spawn[4], colors, playTics: data[2] - firstMoveTic,
                                moveSamples, positions: positions.size, ammo: minAmmo };
                        }
                    }
                    previousPosition = [data[0], data[1]];
                    break;
                default:
                    throw new Error(`unexpected controller log: ${tag} ${data.join(" ")}`);
            }
        }
        if (spawn && !colors) {
            const shades = new Set();
            for (let y = -height / 2; y < height / 2; ++y) {
                for (let x = -width / 2; x < width / 2; ++x) shades.add(sim.tileAt({ x, y }).extra);
            }
            colors = shades.size;
            expect(rendered && colors >= 2, "opening frame has visible color variation").toBeTruthy();
        }
    }
    throw new Error(`${maxHostTicks} host ticks without completing the ${soakTics ? "play" : "movement"} check; latest logs ${JSON.stringify(sim.logs.slice(-4))}`);
}

try {
    console.log(`IWAD: ${bytes.length} bytes, SHA-256 ${createHash("sha256").update(bytes).digest("hex")}`);
    const tiles = compile(), failures = [];
    const soak = soakTics > 0 || values.soak;
    const maps = requestedMaps.length ? requestedMaps : soak ? ["E1M6", "E2M7", "E4M9"] : [...markers.keys()].sort();
    for (const map of maps) {
        const index = (Number(map[1]) - 1) * 9 + Number(map[3]) - 1;
        try {
            const result = checkMap(tiles, map, index, soakTics);
            const evidence = soakTics ? `${result.playTics} play tics, ${result.moveSamples} position changes, ` +
                `${result.positions} committed positions, ${result.ammo} minimum ammo` : `${result.colors} opening colors`;
            console.log(`${map} passed (${result.ticks} host ticks, ${result.actors} actors, ${evidence}).`);
        } catch (error) {
            failures.push(map);
            console.error(`${map} failed: ${error.message}`);
        }
    }
    const checks = soakTics ? `large maps opened, moved, and completed ${soakTics} play tics with firing` :
        "simulator openings rendered and committed W movement";
    console.log(`${maps.length - failures.length}/${maps.length} ${checks}.`);
    expect(failures.length, `Failed maps: ${failures.join(", ")}`).toBe(0);
} finally {
    expect(path.relative(temp, realpathSync(scratch))).toMatch(/^fletcher-campaign-iwad-[^/\\]+$/);
    rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
