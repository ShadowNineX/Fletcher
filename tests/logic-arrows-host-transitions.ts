import { expect } from "bun:test";
import { simulator } from "./logic-arrows-simulator.ts";

// Transcribed from the 07 Transitions and 08 Edge Cases boards on the
// 20261112 Windows build. Each group uses previous raw signals 0 through 6.
// The first three groups have 0, 1 or 2 incoming red Arrows. The fourth is
// delivery one cell ahead, so a jump or diagonal Arrow reads zero there.
const z = "0000000", red = "1111111", blue = "2222222", yellow = "3333333";
const orange = "5555555", purple = "6666666", hold = "0123456";
const sendRed = "0100000", sendBlue = "0010000", sendYellow = "0001000", sendOrange = "0000010";
const cases = [
    [[1, 5, 6, 7, 8, 22], z, red, red, sendRed],
    [[2], red, red, red, sendRed],
    [[3, 23], z, red, red, z],
    [[4], "0010000", "2110000", "2110000", sendRed],
    [[9], "1223456", "1223456", "1223456", sendRed],
    [[10, 11, 13], z, blue, blue, z],
    [[12, 14, 30], z, blue, blue, sendBlue],
    [[15], yellow, z, z, sendYellow],
    [[16], z, z, yellow, sendYellow],
    [[17], z, yellow, z, sendYellow],
    [[18], hold, z, yellow, sendYellow],
    [[19], hold, "3000000", "3000000", sendYellow],
    [[21], z, z, z, sendOrange],
    [[24], z, orange, orange, sendOrange],
    [[25], hold, hold, hold, z],
    [[27], z, z, z, z],
    [[28], z, z, z, "0111111"],
    [[29, 34, 42, 43], z, purple, purple, z],
    [[33], z, orange, orange, z],
];
const tile = (type, x, y, rotation = 1, extra = 0) => ({ type, x, y, rotation, extra });
for (const [types, ...expected] of cases) {
    for (const type of types) {
        const rows = ["", "", "", ""];
        for (let count = 0; count <= 2; count++) {
            for (let previous = 0; previous <= 6; previous++) {
                const center = tile(type, 0, 0), front = tile(1, 1, 0);
                const rear = tile(1, -1, 0), above = tile(1, 0, -1, 2);
                const board = simulator([rear, above, center, front]);
                board.drive(center, previous);
                if (count > 0) board.drive(rear, 1);
                if (count > 1) board.drive(above, 1);
                board.step();
                rows[count] += board.value(center);
                if (count === 0) rows[3] += board.value(front);
            }
        }
        expect(rows, "native transition and forward delivery for type " + type).toStrictEqual(expected);
    }
}

for (const [previous, expected] of [[0, 1], [1, 0], [2, 1]]) {
    const blocker = tile(3, 0, 0), target = tile(1, 1, 0), driver = tile(1, 1, -1, 2);
    const board = simulator([blocker, target, driver]);
    board.drive(blocker, previous);
    board.drive(driver, 1);
    board.step();
    expect(board.value(target), "blocker with previous color " + previous).toBe(expected);
}
for (const [rearValue, sideValue, expected] of [[2, 0, 1], [0, 1, 0]]) {
    const sensor = tile(5, 0, 0), rear = tile(1, -1, 0, 3), side = tile(1, 0, -1, 2);
    const board = simulator([rear, side, sensor]);
    board.drive(rear, rearValue);
    board.drive(side, sideValue);
    board.step();
    expect(board.value(sensor), "detector senses the cell behind it").toBe(expected);
}

for (const distance of [1, 2, 3, 8, 32]) {
    const transmitter = tile(30, 0, 0), lamp = tile(27, distance, 0, 0, 1);
    const board = simulator([transmitter, lamp]);
    board.drive(transmitter, 2);
    for (let tick = 1; tick <= distance; tick++) {
        board.step();
        expect(board.value(lamp), "raw-2 transmitter reaches its first receiver exactly at distance " + distance).toBe(tick === distance ? 1 : 0);
    }
}

const flight = simulator([tile(30, 0, 0), tile(27, 3, 0, 0, 1)]);
flight.drive({ x: 0, y: 0 }, 2);
flight.step();
expect(flight.tileAt({ x: 1, y: 0 }), "first empty transmitter cell materializes a type-31 flight").toStrictEqual({ type: 31, x: 1, y: 0, rotation: 1, flip: false, extra: 0 });
expect(flight.value({ x: 1, y: 0 }), "a type-31 flight carries raw zero").toBe(0);
flight.step();
expect(flight.tileAt({ x: 1, y: 0 }), "flight leaves the previous empty cell").toBe(undefined);
expect(flight.tileAt({ x: 2, y: 0 }).type, "flight advances one empty cell per tick").toBe(31);
flight.step();
expect(flight.tileAt({ x: 1, y: 0 }), "flights leave no persistent empty-cell tiles").toBe(undefined);
expect(flight.tileAt({ x: 2, y: 0 }), "flight retires when it reaches the receiver").toBe(undefined);
expect(flight.value({ x: 3, y: 0 }), "first occupied lamp receives the transmitter pulse").toBe(1);

const intercepted = simulator([tile(30, 0, 0), tile(27, 1, 0, 0, 1), tile(27, 3, 0, 0, 1)]);
intercepted.drive({ x: 0, y: 0 }, 2);
intercepted.step();
expect(intercepted.value({ x: 1, y: 0 }), "first non-forwarding lamp intercepts transmitter delivery").toBe(1);
expect(intercepted.value({ x: 3, y: 0 }), "intercepted flight never reaches a later lamp").toBe(0);

const transmitterHandoff = (distance, expected) => {
    const targets = [];
    const transmitters = [];
    const sideDrivers = [];
    const add = (type, extra = 0) => {
        const y = targets.length * 5;
        const target = tile(type, distance, y, 1, extra);
        targets.push(target);
        transmitters.push(tile(30, 0, y));
        return target;
    };
    add(28, 4); // green lamp
    add(16); // AND
    add(15); // NOT
    add(4); // blue Arrow
    const wall = add(25, 10); // pre-seeded wall
    add(17); // XOR
    add(33); // Script Block
    add(28, 4); // forwarding green lamp
    const and = add(16);
    sideDrivers.push(tile(1, distance, and.y + 1, 0));
    const lamp = add(28, 4);
    const blocker = tile(3, distance, lamp.y - 1, 2);
    const board = simulator([...transmitters, ...targets, blocker, ...sideDrivers]);
    for (const transmitter of transmitters) board.drive(transmitter, 2);
    board.drive(wall, 10);
    for (let tick = 1; tick <= distance; tick++) {
        if (tick === distance) {
            for (const driver of sideDrivers) board.drive(driver, 1);
            board.drive(blocker, 1);
        }
        board.step();
    }
    expect(targets.map(target => board.value(target)), "transmitter handoff contributions at distance " + distance).toStrictEqual(expected);
};
transmitterHandoff(1, [4, 3, 0, 2, 10, 0, 5, 4, 3, 0]);
transmitterHandoff(3, [4, 0, 0, 2, 10, 3, 5, 4, 3, 0]);

const crossing = simulator([
    tile(30, 0, 0), tile(30, 3, -3, 2), tile(27, 6, 0, 0, 1), tile(27, 3, 3, 0, 1),
]);
crossing.drive({ x: 0, y: 0 }, 2);
crossing.drive({ x: 3, y: -3 }, 2);
for (let tick = 0; tick < 3; tick++) crossing.step();
expect(crossing.tileAt({ x: 3, y: 0 }), "perpendicular flights become one type-35 collision").toStrictEqual({ type: 35, x: 3, y: 0, rotation: 0, flip: false, extra: 0 });
expect(crossing.value({ x: 3, y: 0 }), "collision exposes raw two for one tick").toBe(2);
crossing.step();
expect(crossing.tileAt({ x: 3, y: 0 }), "collision retires on the next tick").toBe(undefined);
for (let tick = 0; tick < 2; tick++) crossing.step();
expect(crossing.value({ x: 6, y: 0 }), "collision prevents horizontal downstream delivery").toBe(0);
expect(crossing.value({ x: 3, y: 3 }), "collision prevents vertical downstream delivery").toBe(0);
console.log("Native transition tables and directional detector/blocker checks passed.");
