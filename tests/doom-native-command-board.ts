// Read the movement table from physical tiles in the compiled campaign.
import { expect } from "bun:test";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { decode, simulator } from "./logic-arrows-simulator.ts";

const { values } = parseArgs({ options: { map: { type: "string" } } });
expect(values.map, "Pass --map PATH to a compiled Doom campaign").toBeTruthy();
const campaign = decode(JSON.parse(readFileSync(values.map, "utf8")).data);
const bridge = campaign.find(tile => tile.type === 33 && tile.payload?.includes("globalState.doomKeyboardDeltas ="));
expect(bridge, "the campaign includes the native command collector").toBeTruthy();
const inputX = bridge.x + 3;
const circuit = campaign.filter(tile => tile.x >= inputX && tile.y >= bridge.y);
expect(circuit.some(tile => tile.type === 17), "the command board has physical XOR gates").toBeTruthy();
expect(circuit.every(tile => ![22, 33].includes(tile.type)), "the command path contains physical gates and wires").toBeTruthy();
const lamps = circuit.filter(tile => tile.type === 27).sort((left, right) => left.y - right.y || left.x - right.x);
expect(lamps.length, "both boards have data lanes and a valid bit").toBe(17);
const buses = [lamps.slice(0, 8), lamps.slice(8)];
expect(buses[0][0].y < buses[1][0].y, "the buses occupy separate rows").toBeTruthy();
for (const bus of buses)
    expect(bus.every((lamp, lane) => lamp.y === bus[0].y && lamp.x === bus[0].x + 2 * lane), "the output bus has uniform spacing").toBeTruthy();

const observer = {
    x: bridge.x - 1, y: bridge.y, type: 33, rotation: 0, flip: false, extra: 0,
    payload: Buffer.from(`always(() => {
        const table = globalState.doomKeyboardDeltas;
        if (!state.reported && table) {
            state.reported = true;
            log("test-native-command", table.bytes ?? table, world.getTick());
        }
    });`),
};

function capture(tiles, rewind = false, bridgeTile = bridge) {
    const scene = simulator([bridgeTile, ...tiles, observer], true);
    for (let host = 0; host < 3600; host++) {
        if (rewind && host === 128) scene.setTick(0);
        scene.step();
        const record = scene.logs.find(row => row[0] === "test-native-command");
        if (record) return { table: Buffer.from(record[1]), ticks: record[2] };
    }
    expect.unreachable("the physical board never published its movement table");
}

function expected(mask, forwardRun = (mask >> 6) & 1, sideRun = (mask >> 6) & 1) {
    const key = index => (mask >> index) & 1;
    const strafe = key(7);
    const turning = key(2) - key(3);
    const forward = (key(0) - key(1)) * (forwardRun ? 50 : 25);
    const side = (key(5) - key(4) - strafe * turning) * (sideRun ? 40 : 24);
    const turn = strafe ? 0 : turning * (sideRun ? 4 : 2);
    return (forward & 0x7f) | (side & 0xff) << 7 | (turn & 15) << 15;
}

const intact = capture(circuit);
expect(intact.table.length).toBe(256 * 3);
for (let mask = 0; mask < 256; mask++) {
    expect(intact.table.readUIntLE(mask * 3, 3), `native movement mask ${mask}`).toBe(expected(mask));
}
expect(capture(circuit, true).table, "a host tick discontinuity flushes the incomplete native run").toStrictEqual(intact.table);
const droppedValidBridge = { ...bridge, payload: Buffer.from(bridge.payload.toString().replace(
    "const valid = read(board, board.dataBits);",
    "let valid = read(board, board.dataBits); if (!state.droppedValid && valid) { state.droppedValid = true; valid = 0; }")) };
const recovered = capture(circuit, false, droppedValidBridge);
expect(recovered.table, "a dropped physical valid pulse restarts from a clean low frame").toStrictEqual(intact.table);
expect(recovered.ticks > intact.ticks, "the retry adds time only after an incomplete frame").toBeTruthy();
const lostBurstBridge = { ...bridge, payload: Buffer.from(bridge.payload.toString().replace(
    "const valid = read(board, board.dataBits);",
    "const valid = world.getTick() > 300 && read(board, board.dataBits);")) };
expect(capture(circuit, false, lostBurstBridge).table, "recovery also works when no valid pulse was visible during the first scan").toStrictEqual(intact.table);
for (const [x, y, forward] of [[inputX, bridge.y + 4, true], [inputX + 100, bridge.y + 8, false]]) {
    const pad = circuit.find(tile => tile.x === x && tile.y === y);
    expect(pad?.type, "the Run pad is a physical arrow").toBe(1);
    const disconnected = capture(circuit.map(tile => tile === pad ? { ...tile, type: 25, extra: 7 } : tile));
    for (let mask = 0; mask < 256; mask++) {
        const run = (mask >> 6) & 1;
        expect(disconnected.table.readUIntLE(mask * 3, 3), `disconnected ${forward ? "forward" : "side and turn"} Run lane, mask ${mask}`).toBe(expected(mask, forward ? 0 : run, forward ? run : 0));
    }
}
console.log(`Native command boards matched 256 movement rows in ${intact.ticks} host ticks on ${circuit.length} physical tiles. Rewind and both Run-lane disconnections passed.`);
