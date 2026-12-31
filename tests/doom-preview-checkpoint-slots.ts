// Exercise the installed classic-profile controller with a local WAD map.
import { expect } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { decode, simulator } from "./logic-arrows-simulator.ts";

const { values } = parseArgs({ options: { map: { type: "string" } } });
expect(values.map, "Pass --map PATH to a compiled 160×120 classic RGB campaign").toBeTruthy();
const scene = simulator(decode(JSON.parse(readFileSync(values.map, "utf8")).data), true);
const names = " ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
const keys = { F1: 37, F2: 38, F3: 39, F4: 40, F6: 42, F7: 43, F9: 45, F10: 46,
    Space: 49, Enter: 50, Tab: 51, Alt: 54, Backspace: 55, Down: 57, Left: 58, Right: 59 };
const read = label => scene.logs.filter(row => row[0] === label).map(row => Array.from(row).slice(1));
const menuVoices = Object.entries({ cursor: 71, adjust: 79, back: 87, close: 95, select: 103 })
    .flatMap(([cue, x]) => [x, x - 4].map(bank => ({ x: bank, y: 148, cue, powered: false })));
const menuPulses = [];

function step(key) {
    scene.step([], new Map(), key ? [keys[key] ?? names.indexOf(key)] : []);
    for (const voice of menuVoices) {
        const powered = scene.value(voice) > 0;
        if (powered && !voice.powered) menuPulses.push(voice.cue);
        voice.powered = powered;
    }
}

function advance(count, key) {
    for (let tick = 0; tick < count; tick++) step(key);
}

function tap(key) {
    advance(3, key);
    advance(3);
}

function tapSound(key, expected) {
    const before = menuPulses.length;
    tap(key);
    // The controller can still be presenting the backdrop when the key pulse
    // arrives. Leave time for the next commit and physical sound hop.
    for (let tick = 0; tick < 8 && expected && menuPulses.length === before; tick++) step();
    expect(menuPulses.slice(before), `${key} menu sound`).toStrictEqual(expected ? [expected] : []);
}

function until(label, count, key, limit = 100) {
    for (let frame = 0; frame < limit; frame++) {
        step(key);
        const logs = read(label);
        if (logs.length >= count) return logs.at(-1);
    }
    expect.unreachable(`${label} #${count} did not occur. Recent logs: ${JSON.stringify(scene.logs.slice(-10))}`);
}

function screenHash(height = 240, left = 0, top = 0, width = 320) {
    const colors = Buffer.alloc(width * height);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++)
        colors[y * width + x] = scene.tileAt({ x: x + left - 160, y: y + top - 120 }).extra;
    return createHash("sha256").update(colors).digest("hex");
}

until("Doom title initialized", 1);
advance(8);
const titleFrame = screenHash();
const titleUpperFrame = screenHash(200);
tapSound("F1", "back");
const creditPage = screenHash(200); // Omit the animated cursor near the bottom.
expect(creditPage, "F1 opens a help page over the title").not.toBe(titleUpperFrame);
tapSound("Backspace", "back");
expect(screenHash(200), "retail F1 jumps to CREDIT, with HELP1 behind it").not.toBe(creditPage);
tapSound("Enter", "select");
expect(screenHash(200), "Enter advances from HELP1 to CREDIT").toBe(creditPage);
tapSound("Tab", "close");
expect(screenHash(), "Tab closes the help panel to the live title").toBe(titleFrame);
tapSound("F3", "back");
const emptyLoadMenu = screenHash(50, 72, 30, 180);
tapSound("Enter");
expect(read("Doom checkpoint loaded").length).toBe(0);
expect(screenHash(50, 72, 30, 180), "selecting an empty row keeps the Load heading visible").toBe(emptyLoadMenu);
tap("Tab");
tap("T"); tap("Enter"); tap("Enter"); tap("Enter");
until("Doom campaign started", 1);
advance(80);

tap("F9"); tap("Enter");
expect(read("Doom checkpoint loaded").length, "F9 before the first quicksave is harmless").toBe(0);

tap("F6"); tap("3"); tap("Enter");
for (const key of ["F", "T", "Space", "9", "X", "Backspace", "Tab"]) tap(key);
expect(read("Doom checkpoint saved").length, "cancelling the editor makes no checkpoint").toBe(0);
expect(read("Doom mouse enabled").length, "typing 9 in a save name leaves pointer input alone").toBe(0);
tap("Enter");
for (const key of ["F", "T", "Space", "7", "Alt", "Left", "X", "Backspace"]) tap(key);
expect(until("Doom checkpoint saved", 1, "Enter")).toStrictEqual([3, "FT 7"]);
const firstFrame = screenHash();
advance(8);
tap("W"); tap("R");
expect(screenHash(), "movement and fire create a distinct checkpoint").not.toBe(firstFrame);

tap("F2"); tap("6"); tap("Enter");
for (const key of "SECOND") tap(key);
expect(until("Doom checkpoint saved", 2, "Enter")).toStrictEqual([6, "SECOND"]);
const secondFrame = screenHash();
expect(secondFrame).not.toBe(firstFrame);
advance(8);

tap("F9"); tap("N");
expect(read("Doom checkpoint loaded").length, "declining quickload leaves the current run alone").toBe(0);
tap("F9");
expect(until("Doom checkpoint loaded", 1, "Y")).toStrictEqual([3, "FT 7"]);
expect(screenHash(), "quickload returns to the first-selected slot").toBe(firstFrame);
advance(8);

tap("F3"); tap("6");
expect(until("Doom checkpoint loaded", 2, "Enter")).toStrictEqual([6, "SECOND"]);
expect(screenHash(), "the later save retained an independent framebuffer").toBe(secondFrame);
advance(8);

tap("F6"); tap("N");
expect(read("Doom checkpoint saved").length, "declining quicksave keeps both slots").toBe(2);
tap("F6");
expect(until("Doom checkpoint saved", 3, "Y")).toStrictEqual([3, "FT 7"]);
const replacedFrame = screenHash();
advance(8);
tap("F9");
expect(until("Doom checkpoint loaded", 3, "Y")).toStrictEqual([3, "FT 7"]);
expect(screenHash(), "confirmed quicksave replaced the quick slot").toBe(replacedFrame);
advance(8);

tap("F10");
const quitPrompt = screenHash(54, 100, 90, 120);
tap("Enter");
expect(screenHash(54, 100, 90, 120), "Enter leaves the Quit prompt waiting for Y or N").toBe(quitPrompt);
tap("N");
expect(read("Doom returned to title").length, "declining Quit keeps the current run").toBe(0);
expect(screenHash(54, 100, 90, 120)).not.toBe(quitPrompt);
tap("F10");
until("Doom returned to title", 1, "Y");
advance(75);
expect(screenHash(), "confirmed Quit finishes the title wipe in the host map").toBe(titleFrame);
tap("F9");
expect(until("Doom checkpoint loaded", 4, "Y")).toStrictEqual([3, "FT 7"]);
expect(screenHash(), "the in-session quick slot survives the return to title").toBe(replacedFrame);
advance(8); // Let the Quickload confirmation's close cue finish before F4.

const soundHeading = () => screenHash(26, 56, 40, 208);
const effectsMeter = () => screenHash(22, 76, 85, 60);
const musicMeter = () => screenHash(22, 76, 124, 60);
const openBeforeSound = read("Doom campaign menu opened").length;
const closeBeforeSound = read("Doom campaign menu closed").length;
const bareSoundHeading = soundHeading();
tapSound("F4", "back");
expect(read("Doom campaign menu opened").length).toBe(openBeforeSound + 1);
const soundTitle = soundHeading();
expect(soundTitle, "F4 draws the Sound Volume panel").not.toBe(bareSoundHeading);
tapSound("Down", "cursor"); // Visit Music so the ordinary Sound menu remembers that cursor.
tapSound("Left", "adjust");
tapSound("Right", "adjust");
tapSound("Backspace", "back");
expect(soundHeading(), "Backspace returns from Sound Volume to Options").not.toBe(soundTitle);
tapSound("Enter", "select");
expect(soundHeading(), "Options returns to the same Sound Volume panel").toBe(soundTitle);
tapSound("Tab", "close");
expect(read("Doom campaign menu closed").length).toBe(closeBeforeSound + 1);
expect(soundHeading(), "Tab closes Sound Volume to gameplay").not.toBe(soundTitle);

tap("F4");
const effectsOn = effectsMeter();
const musicOn = musicMeter();
tap("Left");
expect(effectsMeter(), "F4 reopens at Sound Effects even when Music was selected last").not.toBe(effectsOn);
expect(musicMeter(), "adjusting Sound Effects leaves the music meter alone").toBe(musicOn);
tap("Right");
expect(effectsMeter(), "the Sound Effects adjustment can be reversed").toBe(effectsOn);
tap("Tab");

const endGameArea = () => screenHash(54, 32, 86, 256);
const titleReturns = read("Doom returned to title").length;
tap("P"); // Freeze the same level backdrop behind both text overlays.
tap("T"); tap("Down"); tap("Enter"); tap("Enter"); // Main → Options → End Game.
const optionsPrompt = endGameArea();
tap("N");
expect(read("Doom returned to title").length).toBe(titleReturns);
expect(endGameArea(), "N closes the Options End Game prompt").not.toBe(optionsPrompt);
tapSound("F7", "back");
expect(endGameArea(), "F7 opens the same End Game prompt as Options").toBe(optionsPrompt);
tapSound("Enter");
expect(endGameArea(), "Enter leaves End Game waiting for Y or N").toBe(optionsPrompt);
tapSound("N", "close");
expect(read("Doom returned to title").length, "declining F7 continues the current game").toBe(titleReturns);
tap("F7");
until("Doom returned to title", titleReturns + 1, "Y");
advance(75);
expect(screenHash(), "confirming F7 returns to the title").toBe(titleFrame);

const openBeforeAttractF7 = read("Doom campaign menu opened").length;
tap("F7");
expect(read("Doom campaign menu opened").length, "F7 does not open on the title").toBe(openBeforeAttractF7);
expect(screenHash(), "title F7 leaves the title frame visible").toBe(titleFrame);
until("Doom demo started", read("Doom demo started").length + 1, undefined, 400);
advance(55); // Allow the demo's entrance melt to finish.
tap("F7");
expect(read("Doom campaign menu opened").length, "F7 does not open during a demo").toBe(openBeforeAttractF7);
expect(read("Doom returned to title").length).toBe(titleReturns + 1);

tap("F9");
expect(until("Doom checkpoint loaded", 5, "Y")).toStrictEqual([3, "FT 7"]);
expect(screenHash(), "F7 preserves the named quick slot").toBe(replacedFrame);
tap("F3"); tap("6");
expect(until("Doom checkpoint loaded", 6, "Enter")).toStrictEqual([6, "SECOND"]);
expect(screenHash(), "F7 preserves other named slots").toBe(secondFrame);
advance(8);
tapSound("T", "back");
tapSound("O", "cursor");
tapSound("O", "cursor"); // Options remains selected and the same-row cue is audible.
tapSound("Enter", "select");
tapSound("E", "cursor"); // End Game, without the Fletcher sensitivity alias.
tapSound("G", "cursor"); // Graphic Detail, without changing it.
tapSound("S", "cursor"); // Screen Size.
tapSound("S", "cursor"); // Sound Volume, past the spacer rows.
tapSound("Enter", "select");
tapSound("M", "cursor");
const musicBeforeAdjust = musicMeter();
tapSound("Left", "adjust");
expect(musicMeter(), "M selects the music slider").not.toBe(musicBeforeAdjust);
tapSound("Right", "adjust");
tapSound("Tab", "close");

tapSound("T", "back");
tapSound("N", "cursor");
tapSound("Enter", "select");
tapSound("T", "cursor"); // Episode rows own T before Fletcher's Back alias.
tapSound("T", "cursor");
tapSound("Backspace", "back");
tapSound("Tab", "close");
console.log("Classic Help, letter navigation, Quit, Sound Volume, End Game, native menu cue onsets, and exact checkpoint restores passed.");
