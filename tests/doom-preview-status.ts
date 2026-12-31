// Exercise Doom's STBAR widgets, palette rows, and H toggle through the
// compiled Logic Arrows preview. All WAD data below is synthetic.
import { expect } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { decode, simulator } from "./logic-arrows-simulator.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const cli = path.resolve(root, process.argv[2] ?? "src/Fletcher.Cli/bin/Debug/net11.0/fletcher.dll");
const port = path.join(root, "examples", "doom-engine");
const temp = realpathSync(os.tmpdir());
const scratch = mkdtempSync(path.join(temp, "fletcher-preview-status-"));
const Width = 128, Height = 96;

function words(values) {
    const result = Buffer.alloc(values.length * 2);
    values.forEach((value, index) => result.writeUInt16LE(value & 65535, index * 2));
    return result;
}

function wad(lumps) {
    const directory = 12 + lumps.reduce((size, [, value]) => size + value.length, 0);
    const result = Buffer.alloc(directory + lumps.length * 16);
    result.write("PWAD"); result.writeUInt32LE(lumps.length, 4); result.writeUInt32LE(directory, 8);
    let offset = 12;
    for (const [index, [name, value]] of lumps.entries()) {
        const entry = directory + index * 16;
        result.writeUInt32LE(offset, entry); result.writeUInt32LE(value.length, entry + 4); result.write(name, entry + 8);
        value.copy(result, offset); offset += value.length;
    }
    return result;
}

function patch(width, height, index) {
    const directory = 8 + width * 4, column = height + 5;
    const result = Buffer.alloc(directory + width * column);
    result.writeInt16LE(width, 0); result.writeInt16LE(height, 2);
    for (let x = 0; x < width; x++) {
        const offset = directory + x * column;
        result.writeUInt32LE(offset, 8 + x * 4);
        result[offset + 1] = height;
        result.fill(index, offset + 3, offset + 3 + height);
        result[offset + height + 4] = 255;
    }
    return result;
}

function level() {
    // The floor uses palette index 1 and STBAR uses index 10, making the
    // palette shift on both sides of the viewport boundary observable.
    const vertices = words([-128, -64, -128, 64, 128, 64, 128, -64]);
    const lines = Buffer.concat([[0, 1], [1, 2], [2, 3], [3, 0]].map(([a, b]) => words([a, b, 0, 0, 0, 0, 65535])));
    const sides = Buffer.alloc(30), segs = Buffer.concat([[0, 1, 0x4000, 0, 0, 0], [1, 2, 0, 1, 0, 0],
        [2, 3, 0xc000, 2, 0, 0], [3, 0, 0x8000, 3, 0, 0]].map(value => words(value)));
    const sector = Buffer.alloc(26);
    sector.writeInt16LE(128, 2); sector.write("FLOOR0_1", 4); sector.write("CEIL1_1", 12); sector.writeInt16LE(160, 20);
    return [["E1M1", Buffer.alloc(0)], ["THINGS", words([0, 0, 0, 1, 7])], ["LINEDEFS", lines], ["SIDEDEFS", sides],
        ["VERTEXES", vertices], ["SEGS", segs], ["SSECTORS", words([4, 0])], ["NODES", Buffer.alloc(0)],
        ["SECTORS", sector], ["REJECT", Buffer.alloc(1)], ["BLOCKMAP", words([-128, -128, 2, 2, 8, 8, 8, 8, 0, 1, 2, 3, -1])]];
}

function resources() {
    const palette = Buffer.alloc(14 * 256 * 3);
    // Direct primary colours deliberately project to distinct Logic Arrows
    // colours. Every row changes the same known source index (10).
    const rowColor = [[128, 0, 128], [0, 255, 0], [0, 255, 0], [0, 255, 0], [0, 255, 0], [0, 255, 0], [0, 255, 0], [0, 255, 0], [0, 255, 0],
        [0, 0, 255], [0, 0, 255], [0, 0, 255], [0, 0, 255], [255, 255, 0]];
    for (let row = 0; row < 14; row++) {
        const offset = row * 256 * 3;
        const world = row === 0 ? [128, 0, 128] : row < 9 ? [255, 0, 0] : row < 13 ? [0, 255, 0] : [0, 0, 255];
        palette.set(world, offset + 1 * 3);
        palette.set(rowColor[row], offset + 10 * 3); // STBAR backing
        for (let digit = 0; digit < 10; digit++) palette.set([255, 255, 255], offset + (40 + digit) * 3);
        palette.set([255, 0, 0], offset + 46 * 3); // tall 6
        palette.set([255, 128, 0], offset + 48 * 3); // tall 8
        palette.set([128, 0, 128], offset + 60 * 3); // short reserve digits
        palette.set([255, 128, 0], offset + 61 * 3); // short 9
        palette.set([255, 0, 0], offset + 62 * 3); // owned shotgun digit
        palette.set([0, 0, 255], offset + 63 * 3); // unowned shotgun digit
        palette.set([255, 255, 0], offset + 64 * 3); // blue card
        palette.set([0, 0, 255], offset + 65 * 3); // blue skull
        palette.set([255, 0, 0], offset + 66 * 3); // damage face
        palette.set([255, 128, 0], offset + 67 * 3); // weapon grin
        palette.set(row === 0 ? [255, 255, 0] : world, offset + 70 * 3); // Doom border flat
        palette.set([0, 255, 0], offset + 71 * 3); // Doom II border flat
        palette.set([255, 255, 255], offset + 72 * 3); // border bevel
    }
    const maps = Buffer.from(Array.from({ length: 33 * 256 }, (_, index) => index & 255));
    const lumps = [["F_START", Buffer.alloc(0)], ["FLOOR0_1", Buffer.alloc(4096, 1)], ["CEIL1_1", Buffer.alloc(4096, 1)], ["F_END", Buffer.alloc(0)],
        ["PLAYPAL", palette], ["COLORMAP", maps], ["STBAR", patch(320, 32, 10)], ["STTPRCNT", patch(8, 14, 49)],
        ["STGNUM3", patch(6, 9, 63)], ["STKEYS0", patch(8, 9, 64)], ["STKEYS3", patch(8, 9, 65)],
        ["STFKILL3", patch(16, 20, 66)], ["STFEVL3", patch(16, 20, 67)]];
    lumps.push(["FLOOR7_2", Buffer.alloc(4096, 70)], ["GRNROCK", Buffer.alloc(4096, 71)]);
    for (const part of ["T", "B", "L", "R", "TL", "TR", "BL", "BR"]) lumps.push([`BRDR_${part}`, patch(8, 8, 72)]);
    for (let digit = 0; digit < 10; digit++) {
        lumps.push([`STTNUM${digit}`, patch(10, 14, 40 + digit)]);
        lumps.push([`STYSNUM${digit}`, patch(6, 8, digit === 3 ? 62 : digit === 9 ? 61 : 60)]);
    }
    return lumps;
}

function previewSource(blocks = 10, nativeBlink = false, classicShortcuts = false, cleanStatus = false) {
    const preview = path.join(scratch, `preview-${blocks}${nativeBlink ? "-blink" : ""}${classicShortcuts ? "-shortcuts" : ""}${cleanStatus ? "-clean" : ""}`);
    mkdirSync(preview);
    for (const name of readdirSync(path.join(port, "wad-bsp")).filter(name => name.endsWith(".flt"))) {
        let source = readFileSync(path.join(port, "wad-bsp", name), "utf8");
        if (name === "display.flt") {
            expect(source).toMatch(/^const ViewBlocks = 10\b/m);
            source = source.replace(/^const ViewBlocks = 10\b/m, `const ViewBlocks = ${blocks}`);
            if (classicShortcuts) source = source.replace("const ClassicMenu = false", "const ClassicMenu = true");
            if (cleanStatus) source = source.replace("const CleanStatusBar = false", "const CleanStatusBar = true");
        }
        if (name === "main.flt") {
            const anchor = "                invisible := weaponUsesFuzz(frame.Contacts.Inventory.Powers[play.PowerInvisibility])";
            expect(source.includes(anchor), "status test hook anchor moved").toBeTruthy();
            source = source.replace(anchor, `                // Synthetic values isolate the native STBAR widgets and palette policy.
                if gameTime == 2 {
                    frame.Contacts.Inventory.Health = 34
                    frame.Contacts.Inventory.Armor = 56
                    frame.Contacts.Inventory.Ammo[play.AmmoClip] = 78
                    frame.Contacts.Inventory.MaxAmmo[play.AmmoClip] = 99
                    frame.Contacts.Inventory.Cards[play.CardBlue] = true
                    frame.Contacts.Inventory.Cards[play.CardBlueSkull] = true
                    frame.Contacts.Inventory.DamageCount = 1
                }
                if gameTime == 3 {
                    frame.Contacts.Inventory.DamageCount = 0
                    frame.Contacts.Inventory.BonusCount = 1
                    frame.Contacts.Inventory.Weapons[play.WeaponShotgun] = true
                }
                if gameTime == 4 { frame.Contacts.Inventory.BonusCount = 0; frame.Contacts.Inventory.Powers[play.PowerIronFeet] = 200 }
${anchor}`);
            if (nativeBlink) {
                const tickCounters = 'combat.World = play.TickLivePlayerCountersWithBlink(combat.World, contacts.Handle, sharedBytes("doomPowerBlink"))';
                const selectPalette = 'palette := play.StatusPaletteWithBlink(frame.Contacts.Inventory, sharedBytes("doomPowerBlink"))';
                expect(source.includes(tickCounters) && source.includes(selectPalette), "native blink test hooks moved").toBeTruthy();
                source = source.replace(tickCounters, `
                            if len(sharedBytes("doomPowerBlink")) == 4096 {
                                player := combat.World.Players[0]
                                player.Powers[play.PowerInvulnerability] = 0
                                if gameTime & 1 == 0 { player.Powers[play.PowerInvulnerability] = 9 }
                                player.Powers[play.PowerInfrared] = 9
                                combat.World.Players[0] = player
                            }
                            ${tickCounters}`);
                source = source.replace(selectPalette, `
                nativeReady := len(sharedBytes("doomPowerBlink")) == 4096
                if nativeReady { frame.Contacts.Inventory.Powers[play.PowerIronFeet] = 8 }
                ${selectPalette}
                if nativeReady { log("native-blink", gameTime & 1, palette, fixedColormap) }`);
            }
            const detailAnchor = "        next lowDetail = selectedDetail";
            expect(source.includes(detailAnchor), "detail selection test hook anchor moved").toBeTruthy();
            source = source.replace(detailAnchor, `${detailAnchor}
        log("detail-state", selectedDetail)
        if detailChanged { log("detail-selection", selectedDetail) }`);
            const gammaAnchor = "        next gammaLevel = selectedGamma";
            expect(source.includes(gammaAnchor), "gamma selection test hook anchor moved").toBeTruthy();
            source = source.replace(gammaAnchor, `${gammaAnchor}
        log("gamma-state", selectedGamma)
        if gammaChanged { log("gamma-selection", selectedGamma) }`);
            if (classicShortcuts) {
                const messageTick = "messages = play.TickHudMessages(messages, messagesEnabled, hudPressed[6])";
                expect(source.includes(messageTick), "HUD settings trace anchor moved").toBeTruthy();
                source = source.replace(messageTick, `${messageTick}
                log("settings-hud", messagesEnabled, messages.Current)`);
                const checkpointPaint = /(^ +if repainted \{\r?\n)( +next screenShade = shade)/m;
                expect(source, "checkpoint settings trace anchor moved").toMatch(checkpointPaint);
                source = source.replace(checkpointPaint, `                    if repainted {
                        log("checkpoint-view", showStatus, selectedBlocks, selectedDetail, selectedGamma)
                        next screenShade = shade`);
            }
            const drawResult = "return CameraDraw{Valid: true, FuzzPhase: masked.Phase,";
            const drawCommit = "if painted.Valid {";
            expect(source.includes(drawResult) && source.includes(drawCommit), "detail projection test hooks moved").toBeTruthy();
            source = source.replace("type CameraDraw struct {", `type CameraDraw struct {
    TestDetailShift int
    TestColumns int
    TestPhysicalWidth int`);
            source = source.replace(drawResult, `${drawResult}
        TestDetailShift: view.DetailShift, TestColumns: view.Width, TestPhysicalWidth: window.Width,`);
            source = source.replace(drawCommit, `${drawCommit}
                                log("detail-projection", painted.TestDetailShift, painted.TestColumns, painted.TestPhysicalWidth)`);
            source = source.replace("    tick {", `    tick {
        if currentTick() == 0 {
            view := previewViewWindow(true, configuredViewBlocks)
            log("viewport", view.X, view.Y, view.Width, view.Height)
        }`);
            const resize = "        next viewBlocks = selectedBlocks";
            expect(source.includes(resize), "resize test hook anchor moved").toBeTruthy();
            source = source.replace(resize, `        if viewChanged || hideStatus != statusHidden {
            log("screen-size", menuBlocks)
        }
${resize}`);
        }
        writeFileSync(path.join(preview, name), source);
    }
    return path.join(preview, "main.flt");
}

function build(entry, commercial = false, blinkBoard = "", classicMenu = false) {
    const map = level();
    if (commercial) map[0][0] = "MAP01";
    const lumps = [...map, ...resources()];
    if (classicMenu) lumps.push(["M_DOOM", patch(8, 8, 46)]);
    writeFileSync(path.join(scratch, "LEVEL.WAD"), wad(lumps));
    const output = path.join(scratch, "status.json");
    const result = spawnSync("dotnet", [cli, "build", entry, "--package-root", port, "--asset-root", scratch, "-o", output],
        { cwd: root, encoding: "utf8", timeout: 30000 });
    if (result.error) throw result.error;
    expect(result.status, result.stderr || result.stdout).toBe(0);
    const tiles = decode(JSON.parse(readFileSync(output, "utf8")).data);
    if (blinkBoard) {
        const bridge = tiles.find(tile => tile.type === 33 && tile.payload?.includes("globalState.doomPowerBlink ="));
        expect(bridge, "power blink board is in the compiled preview").toBeTruthy();
        if (blinkBoard === "disconnected") {
            const pad = tiles.find(tile => tile.x === bridge.x + 77 && tile.y === bridge.y - 4);
            expect(pad?.type, "lane 8 has a physical bit-3 input pad").toBe(1);
            Object.assign(pad, { type: 25, extra: 7 });
        }
        tiles.push({ x: bridge.x - 1, y: bridge.y, type: 33, rotation: 0, flip: false, extra: 0,
            payload: Buffer.from(`always(() => {
                const table = globalState.doomPowerBlink;
                if (state.reported || !table) return;
                state.reported = true;
                log("blink-table", table.bytes);
            });`),
        });
    }
    return simulator(tiles, true);
}

function screen(sim) {
    return Buffer.from(Array.from({ length: Width * Height }, (_, index) =>
        sim.tileAt({ x: index % Width - 64, y: Math.floor(index / Width) - 48 }).extra));
}

function pixel(frame, x, y) { return frame[y * Width + x]; }

function tap(sim, key) {
    for (let host = 0; host < 4; host++) sim.step([], new Map(), [key]);
    for (let host = 0; host < 4; host++) sim.step();
}

function waitFor(sim, predicate, description, keys = [], limit = 160) {
    for (let tic = 0; tic < limit; tic++) {
        sim.step([], new Map(), keys);
        if (predicate()) return;
    }
    expect.unreachable(`${description}: ${JSON.stringify(sim.logs.slice(-10))}`);
}

function waitForPhysicalBoards(sim) {
    waitFor(sim, () => sim.logs.some(([tag]) => tag === "Doom physical boards ready"),
        "warm the campaign physical boards", [], 720);
}

try {
    const clean = build(previewSource(10, false, false, true));
    waitFor(clean, () => clean.logs.some(row => row[0] === "Classic WAD BSP frame rendered"), "load the clean status fixture");
    const cleanFrame = screen(clean);
    expect([13, 14, 15].map(x => pixel(cleanFrame, x, 83)), "the zero in starting ammo 50 has a white top").toStrictEqual([0, 0, 0]);
    expect([13, 14, 15].map(x => pixel(cleanFrame, x, 84)), "the zero retains its black center even with a solid source patch").toStrictEqual([0, 7, 0]);

    const sim = build(previewSource());
    waitFor(sim, () => sim.logs.some(row => row[0] === "Classic WAD BSP frame rendered"), "load the synthetic WAD");
    waitForPhysicalBoards(sim);

    // At source y=171, the 10x14 tall digits project into display row 85.
    // These points are the interior of ready ammo 78, health 34, and armor 56.
    waitFor(sim, () => pixel(screen(sim), 1, 90) === 4, "draw the damage palette");
    const damage = screen(sim);
    expect(pixel(damage, 1, 90), "damage palette row tints the known STBAR source index green").toBe(4);
    expect(pixel(damage, 64, 80), "the damage row also tints the textured floor above STBAR").toBe(1);
    expect(pixel(damage, 1, 81), "the status bar starts on row 81").toBe(4);
    expect(pixel(damage, 15, 85), "ready ammo 78 draws the orange tall 8 over STBAR").toBe(5);
    expect(pixel(damage, 33, 85), "health 34 draws the white tall 4 over STBAR").toBe(0);
    expect(pixel(damage, 85, 85), "armor 56 draws the red tall 6 over STBAR").toBe(1);
    expect(pixel(damage, 97, 84), "the blue skull replaces the yellow card of the same key type").toBe(2);
    expect(pixel(damage, 51, 84), "the unowned shotgun uses its gray-number patch").toBe(2);
    expect(pixel(damage, 125, 84), "the visible maximum ammo 99 uses the short 9 patch").toBe(5);
    expect(pixel(damage, 58, 85), "the face shows a pain-level-three rampage after damage").toBe(1);

    waitFor(sim, () => pixel(screen(sim), 1, 90) === 2, "bonus palette row");
    const bonus = screen(sim);
    expect(pixel(bonus, 51, 84), "owning the shotgun switches to the colored number patch").toBe(1);
    expect(pixel(bonus, 58, 85), "picking up a new weapon replaces the damage face with the grin").toBe(5);
    waitFor(sim, () => pixel(screen(sim), 1, 90) === 3, "radiation palette row");

    const shown = screen(sim);
    sim.step([], new Map(), [8]); // H: hide the status bar.
    sim.step([], new Map(), [8]); // Holding H keeps the bar hidden.
    sim.step(); // release so a later H press is a distinct toggle.
    const hidden = screen(sim);
    expect(pixel(shown, 1, 90), "H replaces the STBAR backing at the status region").not.toBe(pixel(hidden, 1, 90));
    expect(pixel(hidden, 1, 90), "the radiation-tinted STBAR is absent after H hides it").not.toBe(3);
    expect(pixel(hidden, 64, 90), "the textured floor retains the radiation row in full-screen view").toBe(2);

    sim.step([], new Map(), [8]);
    sim.step();
    const restored = screen(sim);
    expect(pixel(restored, 1, 90), "a second H press restores the active palette STBAR").toBe(3);
    expect(pixel(restored, 15, 85), "widget pixels are restored with the status bar").toBe(5);

    // Five stock screen blocks are 160×80 at (80,44) in Doom's 320×200
    // viewport. Scaling the two corners gives (32,22) through (96,60).
    const entry = previewSource(5);
    for (const commercial of [false, true]) {
        const narrow = build(entry, commercial);
        waitFor(narrow, () => narrow.logs.some(row => row[0] === "Classic WAD BSP frame rendered"), "render the windowed view");
        waitForPhysicalBoards(narrow);
        expect(narrow.logs.find(row => row[0] === "viewport")).toStrictEqual(["viewport", 32, 22, 64, 38]);
        const opening = screen(narrow);
        const border = commercial ? 4 : 3;
        expect(pixel(opening, 0, 20), "the active campaign supplies its own border flat").toBe(border);
        expect(pixel(opening, 30, 20), "the corner patch reaches the left and top edges").toBe(0);
        expect(pixel(opening, 64, 21), "the top bevel stops at the scene").toBe(0);
        expect(pixel(opening, 64, 59), "the floor reaches the last scene row").toBe(6);
        expect(pixel(opening, 64, 60), "the bottom bevel starts below the scene").toBe(0);
        expect(pixel(opening, 95, 56), "the wall reaches the last scene column").toBe(5);
        expect(pixel(opening, 96, 56), "the right bevel starts outside the scene").toBe(0);
        expect(pixel(opening, 1, 90), "the status bar still fills the screen width").toBe(6);

        waitFor(narrow, () => pixel(screen(narrow), 1, 90) === 4, "refresh the border on damage");
        const damaged = screen(narrow);
        expect(pixel(damaged, 0, 20), "the cached border follows PLAYPAL changes").toBe(commercial ? border : 1);
        expect(pixel(damaged, 64, 59), "the floor uses the same palette row").toBe(1);
        narrow.step([], new Map(), [8]);
        narrow.step();
        expect(pixel(screen(narrow), 64, 21), "H covers the border with the full-screen scene").not.toBe(0);
        narrow.step([], new Map(), [8]);
        narrow.step();
        expect(pixel(screen(narrow), 64, 21), "H restores the window and bevel").toBe(0);

        narrow.step([], new Map(), [25]); // Y: save the bordered frame.
        waitFor(narrow, () => narrow.logs.some(row => row[0] === "Doom checkpoint saved"), "save the windowed view");
        const saved = screen(narrow);
        narrow.roundTripScriptState();
        narrow.step([], new Map(), [8]);
        narrow.step();
        expect(screen(narrow), "the full-screen view differs from the checkpoint").not.toStrictEqual(saved);
        narrow.step([], new Map(), [12]); // L: restore the checkpoint.
        waitFor(narrow, () => narrow.logs.some(row => row[0] === "Doom checkpoint loaded"), "restore the windowed view");
        expect(screen(narrow), "the checkpoint restores the exact viewport, border, and status pixels").toStrictEqual(saved);
        if (commercial) continue;

        tap(narrow, 20); // T: open the campaign menu.
        waitFor(narrow, () => narrow.logs.some(([tag]) => tag === "Doom campaign menu opened"), "open the windowed menu");
        const detailSelections = () => narrow.logs.filter(([tag]) => tag === "detail-selection").map(([, selected]) => selected);
        const detailStates = () => narrow.logs.filter(([tag]) => tag === "detail-state").map(([, selected]) => selected);
        const gammaSelections = () => narrow.logs.filter(([tag]) => tag === "gamma-selection").map(([, selected]) => selected);
        const gammaStates = () => narrow.logs.filter(([tag]) => tag === "gamma-state").map(([, selected]) => selected);
        expect(gammaStates().at(-1), "the campaign starts at Doom gamma row zero").toBe(0);
        const gammaBefore = gammaSelections().length;
        for (let host = 0; host < 12; host++) narrow.step([], new Map(), [10]); // Held J.
        narrow.step();
        expect(gammaSelections().slice(gammaBefore), "held J advances gamma once while the menu is open").toStrictEqual([1]);
        for (let row = 0; row < 4; row++) tap(narrow, 10);
        expect(gammaSelections().slice(-4), "J cycles all five gamma settings and wraps").toStrictEqual([2, 3, 4, 0]);
        tap(narrow, 20);
        const gammaOutside = gammaSelections().length;
        const gammaStateOutside = gammaStates().at(-1);
        tap(narrow, 10);
        expect(gammaSelections().length, "J outside the menu remains the message-recall control").toBe(gammaOutside);
        expect(gammaStates().at(-1), "message recall does not change gamma").toBe(gammaStateOutside);
        tap(narrow, 20);
        const detailBefore = detailSelections().length;
        for (let host = 0; host < 12; host++) narrow.step([], new Map(), [7]); // Held G.
        narrow.step();
        expect(detailSelections().slice(detailBefore), "held G changes detail once while the menu is open").toStrictEqual([true]);
        expect(narrow.logs.findLast(([tag]) => tag === "detail-projection"), "changing detail redraws the menu backdrop with paired columns").toStrictEqual(["detail-projection", 1, 32, 64]);
        tap(narrow, 20);
        const outsideDetail = detailSelections().length;
        for (let host = 0; host < 12; host++) narrow.step([], new Map(), [7]);
        narrow.step();
        expect(detailSelections().length, "G outside the menu remains the automap-grid control").toBe(outsideDetail);
        tap(narrow, 20);
        expect(pixel(screen(narrow), 25, 66), "the A in the screen-size label is painted").toBe(5);
        tap(narrow, 10);
        expect(gammaStates().at(-1), "change gamma after saving the checkpoint").toBe(1);
        const sizes = () => narrow.logs.filter(([tag]) => tag === "screen-size").map(([, size]) => size);
        const previous = sizes().length;
        for (let tick = 0; tick < 4; tick++) narrow.step([], new Map(), [4]); // Held D.
        narrow.step();
        expect(sizes().slice(previous), "a held resize key adjusts one step").toStrictEqual([6]);
        tap(narrow, 20);
        expect(pixel(screen(narrow), 64, 62), "the larger live view replaces the old bottom bevel").not.toBe(0);
        tap(narrow, 8);
        tap(narrow, 8);
        expect(sizes().slice(-2), "H returns to the live selection").toStrictEqual([11, 6]);

        tap(narrow, 20);
        for (let press = 0; press < 5; press++) tap(narrow, 1);
        expect(sizes().slice(-3), "the slider stops at three blocks").toStrictEqual([5, 4, 3]);
        for (let press = 0; press < 10; press++) tap(narrow, 4);
        expect(sizes().slice(-8), "the slider stops at full screen").toStrictEqual([4, 5, 6, 7, 8, 9, 10, 11]);
        tap(narrow, 1);
        expect(sizes().at(-1), "decreasing from full screen restores the status bar").toBe(10);
        tap(narrow, 20);
        expect(gammaStates().at(-1), "the changed gamma remains active before loading").toBe(1);
        waitFor(narrow, () => narrow.logs.filter(([tag]) => tag === "Doom checkpoint loaded").length === 2,
            "restore the checkpoint after moving the slider", [12]);
        expect(screen(narrow), "loading restores the saved five-block frame after runtime resizing").toStrictEqual(saved);
        narrow.step();
        expect(detailStates().at(-1), "the checkpoint restores the saved high-detail setting").toBe(false);
        expect(gammaStates().at(-1), "the checkpoint restores the saved gamma setting").toBe(0);
        tap(narrow, 8);
        tap(narrow, 8);
        expect(sizes().slice(-2), "the checkpoint also restores the saved screen size").toStrictEqual([11, 5]);
        const compact = build(previewSource(3), false);
        waitFor(compact, () => compact.logs.some(([tag]) => tag === "Classic WAD BSP frame rendered"), "render the compact detail fixture");
        waitForPhysicalBoards(compact);
        const oddOpening = screen(compact);
        tap(compact, 20); // T: open the campaign menu.
        waitFor(compact, () => compact.logs.some(([tag]) => tag === "Doom campaign menu opened"), "open the compact menu");
        tap(compact, 7); // G: select low detail while the menu is open.
        expect(compact.logs.filter(([tag, selected]) => tag === "detail-selection" && selected).length, "compact low-detail selection reaches the runtime state").toBe(1);
        expect(compact.logs.findLast(([tag]) => tag === "detail-projection"), "the compact viewport uses whole column pairs").toStrictEqual(["detail-projection", 1, 19, 38]);
        tap(compact, 20);
        expect(compact.logs.some(([tag]) => tag === "Doom campaign menu closed")).toBeTruthy();
        const compactFrame = screen(compact);
        expect(pixel(compactFrame, 83, 48), "the border flat fills the unpaired rightmost column").toBe(pixel(compactFrame, 100, 48));
        expect(pixel(oddOpening, 83, 48), "the same column belongs to the scene in high detail").not.toBe(pixel(oddOpening, 100, 48));
    }
    const blinkEntry = previewSource(10, true);
    for (const cutWire of [false, true]) {
        const blink = build(blinkEntry, false, cutWire ? "disconnected" : "intact");
        const effects = () => blink.logs.filter(([tag]) => tag === "native-blink");
        const palette = cutWire ? 0 : 13;
        const expected = phase => ["native-blink", phase, palette, cutWire ? 0 : phase === 0 ? 32 : 1];
        waitFor(blink, () => [0, 1].every(phase => effects().some(row => JSON.stringify(row) === JSON.stringify(expected(phase)))),
            "render unmasked frames using the native power blink board", [], 400);
        const tables = blink.logs.filter(([tag]) => tag === "blink-table");
        expect(tables.length, "the physical board publishes one table").toBe(1);
        const table = tables[0][1];
        expect(table.length).toBe(4096);
        for (let timer = 0; timer < table.length; timer++) {
            const delivered = cutWire && (timer & 15) === 8 ? timer & ~8 : timer;
            expect(table[timer], `power blink at timer ${timer}`).toBe(Number(delivered > 128 || (delivered & 8) !== 0));
        }
        const samples = [0, 1].map(phase => effects().find(row => JSON.stringify(row) === JSON.stringify(expected(phase))));
        expect(samples).toStrictEqual([expected(0), expected(1)]);
        expect(pixel(screen(blink), 1, 90), "the radiation tint changes a real status bar tile only when the wire is connected").toBe(cutWire ? 6 : 3);
    }
    const settings = build(previewSource(10, false, true), false, "", true);
    waitForPhysicalBoards(settings);
    waitFor(settings, () => settings.logs.some(([tag]) => tag === "settings-hud"), "start the shortcut fixture");
    const detailEvents = () => settings.logs.filter(([tag]) => tag === "detail-selection").map(([, selected]) => selected);
    const gammaEvents = () => settings.logs.filter(([tag]) => tag === "gamma-selection").map(([, selected]) => selected);
    const lastMessage = () => settings.logs.findLast(([tag]) => tag === "settings-hud").slice(1);
    for (let host = 0; host < 12; host++) settings.step([], new Map(), [41]); // F5
    settings.step();
    expect(detailEvents(), "held F5 toggles the detail level once outside the menu").toStrictEqual([true]);
    tap(settings, 41);
    expect(detailEvents(), "a second F5 restores high detail").toStrictEqual([true, false]);

    tap(settings, 47); // F11
    expect(gammaEvents()).toStrictEqual([1]);
    expect(lastMessage()).toStrictEqual([true, "Gamma correction level 1"]);
    tap(settings, 44); // F8
    expect(lastMessage(), "F8 displays the acknowledgement even after disabling messages").toStrictEqual([false, "Messages OFF"]);
    tap(settings, 47);
    expect(gammaEvents()).toStrictEqual([1, 2]);
    expect(lastMessage(), "F11 changes gamma without forcing its HUD message").toStrictEqual([false, "Messages OFF"]);
    tap(settings, 44);
    expect(lastMessage()).toStrictEqual([true, "Messages ON"]);
    for (let row = 0; row < 3; row++) tap(settings, 47);
    expect(gammaEvents(), "F11 cycles the five original gamma rows").toStrictEqual([1, 2, 3, 4, 0]);

    tap(settings, 20); // T opens the menu.
    waitFor(settings, () => settings.logs.some(([tag]) => tag === "Doom campaign menu opened"), "open the menu over the settings fixture");
    for (const key of [41, 44, 47]) tap(settings, key);
    expect(detailEvents(), "F5 is ignored while the menu is open").toStrictEqual([true, false]);
    expect(gammaEvents(), "F11 is ignored while the menu is open").toStrictEqual([1, 2, 3, 4, 0]);
    tap(settings, 20);
    expect(lastMessage()[0], "F8 is ignored while the menu is open").toBe(true);

    tap(settings, 38); // F2 opens the classic Save list.
    tap(settings, 50); // Enter edits the first slot.
    tap(settings, 3); // C.
    waitFor(settings, () => settings.logs.some(([tag]) => tag === "Doom checkpoint saved"),
        "save a named classic slot", [50]);
    const savedSettingsFrame = screen(settings);
    for (const key of [8, 41, 47, 44]) tap(settings, key); // Full screen, low detail, gamma 1, messages off.
    expect(screen(settings), "video settings change the displayed frame").not.toStrictEqual(savedSettingsFrame);
    tap(settings, 39);
    waitFor(settings, () => settings.logs.some(([tag]) => tag === "Doom checkpoint loaded"),
        "load the slot under the current options", [50]);
    expect(settings.logs.findLast(([tag]) => tag === "checkpoint-view"), "classic Load redraws with current display options").toStrictEqual(["checkpoint-view", false, 10, true, 1]);
    expect(screen(settings), "Load presents the new view on the restore tic").not.toStrictEqual(savedSettingsFrame);
    for (let i = 0; i < 4; i++) settings.step();
    expect(lastMessage()[0], "classic Load keeps the current message preference").toBe(false);

    console.log("WAD preview passed STBAR widgets, Doom and Doom II borders, runtime sizing and detail, and exact viewport checkpoint restoration. The native blink disconnection and physical F5/F8/F11 settings also passed.");
} finally {
    expect(path.relative(temp, realpathSync(scratch))).toMatch(/^fletcher-preview-status-[^/\\]+$/);
    rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
