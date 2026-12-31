import { expect } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { runNativeIntermissionOracle } from "./doom-native-intermission-oracle.ts";
import { decode, simulator } from "./logic-arrows-simulator.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const { values } = parseArgs({ options: { upstream: { type: "string" }, cli: { type: "string" } } });
const cli = path.resolve(root, values.cli ?? "src/Fletcher.Cli/bin/Debug/net11.0/fletcher.dll");
const port = path.join(root, "examples", "doom-engine");
const temp = realpathSync(os.tmpdir());
const scratch = mkdtempSync(path.join(temp, "fletcher-doom-intermission-"));

const source = `package main
import "play"

map "Doom intermission" {
    screen at (0, 0) size (1, 1) with { style = "solid", hold = true, slice = true }
    register state play.IntermissionState = play.IntermissionState{}
    tick {
        nextState := state
        if currentTick() == 0 {
            route := play.CampaignRoute{Valid: true, ShowPar: true, ParTics: 70}
            score := play.IntermissionScore{Kills: 50, MaxKills: 100, Items: 10, MaxItems: 10, TimeTics: 140}
            nextState = play.StartIntermission(route, score, true, false)
        }
        attack, use := false, false
        if currentTick() == 0 { attack = true }
        if currentTick() == 36 { use = true }
        if currentTick() == 39 { attack = true }
        if currentTick() == 41 { attack = true }
        nextState = play.TickIntermission(nextState, attack, use)
        shown := nextState
        if currentTick() >= 52 {
            route := play.CampaignRoute{Valid: true, Commercial: true}
            score := play.IntermissionScore{}
            if currentTick() == 53 { score.Kills = 2 }
            shown = play.TickIntermission(play.StartIntermission(route, score, false, false), false, true)
        }
        log(currentTick(), shown.Stage, shown.StatsState, shown.Pause, shown.Countdown, shown.Counts.Kills, shown.Counts.Items,
            shown.Counts.Secrets, shown.Counts.Time, shown.Counts.Par, shown.PointerOn, shown.Changed, shown.AttackDown, shown.UseDown, shown.Sound)
        next state = nextState
    }
}
`;

function trace() {
    const input = path.join(scratch, "intermission.flt");
    const output = path.join(scratch, "intermission.json");
    writeFileSync(input, source);
    const built = spawnSync("dotnet", [cli, "build", input, "--package-root", port, "-o", output],
        { cwd: root, encoding: "utf8", timeout: 30_000 });
    if (built.error) throw built.error;
    expect(built.status, built.stderr || built.stdout).toBe(0);
    const encoded = JSON.parse(readFileSync(output, "utf8")).data;
    const sim = simulator(decode(encoded), true);
    for (let host = 0; host < 220 && sim.logs.length < 55; host++) sim.step();
    expect(sim.logs.length).toBe(55);
    return sim.logs.map(row => Array.from(row, Number));
}

try {
    const rows = trace();
    const at = tic => rows.find(row => row[0] === tic);
    expect(at(0), "held attack is latched, not accelerated").toStrictEqual([0, 1, 1, 34, 0, -1, -1, -1, -1, -1, 0, 0, 1, 0, 0]);
    expect(at(34).slice(1, 5), "the opening pause lasts 35 tics").toStrictEqual([1, 2, 35, 0]);
    expect(at(35).slice(1, 15), "counts tick by two and pistol clips every four background tics").toStrictEqual([1, 2, 35, 0, 1, -1, -1, -1, -1, 0, 1, 0, 0, 1]);
    expect(at(36).slice(1, 15), "a use edge skips independently to all final counters").toStrictEqual([1, 10, 35, 0, 50, 100, 0, 4, 2, 0, 1, 0, 1, 2]);
    expect(at(37)[1], "holding use does not re-accelerate").toBe(1);
    expect(at(39).slice(1, 15), "an attack edge enters the 140-tic next-location page").toStrictEqual([2, 10, 35, 140, 50, 100, 0, 4, 2, 0, 1, 1, 0, 3]);
    expect(at(40).slice(1, 15), "the pointer follows Doom's 32-tic blink phase").toStrictEqual([2, 10, 35, 139, 50, 100, 0, 4, 2, 1, 1, 0, 0, 0]);
    expect(at(41).slice(1, 15), "next-location input enters the 10-tic delay without changing Doom's pointer latch").toStrictEqual([3, 10, 35, 10, 50, 100, 0, 4, 2, 1, 1, 1, 0, 0]);
    expect(at(51)[1], "the delay reaches the done stage after ten tics").toBe(4);
    expect(at(52).slice(1, 15), "zero maxima accelerate safely and leave a hidden par unavailable").toStrictEqual([1, 10, 35, 0, 0, 0, 0, 0, -1, 0, 1, 0, 1, 2]);
    expect(at(53)[5], "native zero-max normalization gives bonus kills a denominator of one").toBe(200);
    if (values.upstream) {
        const native = runNativeIntermissionOracle(path.resolve(root, values.upstream), scratch);
        const comparable = rows.slice(0, 51).map(row => [row[0], row[1], row[2], row[3], row[4], row[5], row[6], row[7], row[8], row[9], row[10], row[14]]);
        expect(comparable, "pinned WI single-player ticker trace").toStrictEqual(native.slice(0, 51));
    }
    console.log("Verified intermission pauses, edge acceleration, count targets, pointer blink, and handoff delay.");
} finally {
    expect(path.relative(temp, realpathSync(scratch))).toMatch(/^fletcher-doom-intermission-[^/\\\\]+$/);
    rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
