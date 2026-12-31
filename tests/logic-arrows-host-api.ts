import { expect } from "bun:test";
import { simulator } from "./logic-arrows-simulator.ts";

// Logic Arrows 20261112 native result from 06 Fletcher API Capture.
const capture = `const lexical = ["S"];
let stateReference, globalReference;
onStart(() => {
    state.startTick = world.getTick();
    state.box = { list: ["S"], nested: { count: 1 } };
    globalState.apiBox = { list: ["G"], nested: { count: 1 } };
    stateReference = state.box;
    globalReference = globalState.apiBox;
});
always(() => {
    const tick = world.getTick();
    const step = state.steps ?? 0;
    state.steps = step + 1;
    if (state.firstAlways === undefined) state.firstAlways = tick;
    const absent = world.getSignal(999, 999);
    const absentArrow = world.getArrow(999, 999);
    if (step === 0) {
        world.setSignal(0, 0, 1);
        state.immediate = [world.getSignal(0, 0), world.getSignal(1, 0)];
    }
    state.box.list.push(String(step));
    state.box.nested.count++;
    globalState.apiBox.list.push(String(step));
    globalState.apiBox.nested.count++;
    lexical.push(String(step));
    state.rows = (state.rows ? state.rows + "|" : "") + step + ":" + world.getSignal(0, 0) + "," + world.getSignal(1, 0);
    if (step !== 2) return;
    const source = world.getArrow(0, 0);
    const neighbor = world.getArrow(1, 0);
    log("api-capture",
        "API start=" + state.startTick + " first=" + state.firstAlways + " last=" + tick,
        "signal immediate=" + state.immediate.join(",") + " steps=" + state.rows,
        "absent signal=" + String(absent) + " type=" + typeof absent + " arrow=" + String(absentArrow),
        "arrows source=" + (source?.type ?? "none") + " neighbor=" + (neighbor?.type ?? "none"),
        "state eq=" + (state.box === stateReference) + " list=" + state.box.list.join("") + " nested=" + state.box.nested.count,
        "global eq=" + (globalState.apiBox === globalReference) + " list=" + globalState.apiBox.list.join("") + " nested=" + globalState.apiBox.nested.count,
        "lexical list=" + lexical.join(""));
});`;

const tiles = [
    { x: 0, y: 0, type: 1, rotation: 1, flip: false, extra: 0 },
    { x: 1, y: 0, type: 1, rotation: 1, flip: false, extra: 0 },
    { x: -4, y: -3, type: 33, rotation: 0, flip: false, extra: 0, payload: Buffer.from(capture) },
];
const board = simulator(tiles);
for (let tick = 0; tick < 3; tick++) board.step();
expect(board.logs).toStrictEqual([[
    "api-capture",
    "API start=0 first=1 last=3",
    "signal immediate=0,0 steps=0:0,0|1:0,1|2:0,0",
    "absent signal=null type=object arrow=null",
    "arrows source=1 neighbor=1",
    "state eq=false list=S nested=1",
    "global eq=false list=G nested=1",
    "lexical list=S012",
]]);

const selected = simulator([{ x: 0, y: 0, type: 33, rotation: 0, flip: false, extra: 0,
    payload: Buffer.from("always(() => log(world.getTick()));") }]);
selected.setTick(19);
selected.step();
expect(selected.logs, "setTick chooses the next callback tick").toStrictEqual([[19]]);

// 09 Fletcher Input Capture, using the physical A key and a mouse click.
for (const type of [21, 24]) {
    const lane = [type, 1, 1, 28].map((type, x) => ({ type, x, y: 0, rotation: 1, extra: 1 }));
    const board = simulator(lane);
    const trace = [];
    for (let tick = 0; tick < 5; tick++) {
        board.step(tick === 1 && type === 24 ? ["0,0"] : [], new Map(), tick === 1 && type === 21 ? [1] : []);
        trace.push(lane.map(tile => board.value(tile)).join(""));
    }
    expect(trace).toStrictEqual(["0000", "0100", "0010", "0001", "0000"]);
}
const startup = simulator([
    { type: 25, x: 1, y: 0, rotation: 0, extra: 7 },
    { type: 33, x: 0, y: 0, rotation: 0, extra: 0, payload: Buffer.from(`
        onStart(() => {
            world.setSignal(0, 0, 2);
            world.setSignal(1, 0, 10);
            log(world.getSignal(0, 0), world.getSignal(1, 0), Object.keys(world.getArrow(1, 0)).sort().join(","));
        });
        always(() => log(world.getSignal(0, 0), world.getArrow(1, 0).signal));
    `) },
]);
startup.step();
expect(startup.logs).toStrictEqual([[0, 0, "extra,flip,rotation,signal,type"], [0, 10]]);

const mutation = simulator([
    { type: 1, x: 0, y: 0, rotation: 1, flip: false, extra: 0 },
    { type: 27, x: 2, y: 0, rotation: 0, flip: false, extra: 1 },
    { type: 33, x: -2, y: -2, rotation: 0, flip: false, extra: 0, payload: Buffer.from(`
        always(() => {
            const tick = world.getTick();
            if (tick === 1) {
                world.setArrow(1, 0, 1, 1, false, 0);
                world.setSignal(1, 0, 1);
                log("create same", world.getArrow(1, 0), world.getSignal(1, 0));
            } else if (tick === 2) {
                log("create next", world.getArrow(1, 0).type, world.getSignal(1, 0), world.getSignal(2, 0));
                world.setArrow(1, 0, 0, 0, false, 0);
                log("remove same", world.getArrow(1, 0).type, world.getSignal(1, 0));
            } else if (tick === 3) log("remove next", world.getArrow(1, 0), world.getSignal(1, 0));
        });
    `) },
]);
for (let tick = 0; tick < 3; tick++) mutation.step();
expect(mutation.logs, "setArrow uses callback snapshots, then applies queued creation/removal between native steps").toStrictEqual([
    ["create same", null, null],
    ["create next", 1, 0, 1],
    ["remove same", 1, 0],
    ["remove next", null, null],
]);
expect(mutation.tileAt({ x: 1, y: 0 }), "post-step tileAt reflects the removed tile").toBe(undefined);
expect(mutation.tileWrites, "only script-facing setArrow calls count as tile writes").toBe(2);

const retired = simulator([{ type: 33, x: 0, y: 0, rotation: 0, flip: false, extra: 0, payload: Buffer.from(`
    always(() => {
        log(world.getTick());
        world.setArrow(0, 0, 0, 0, false, 0);
    });
`) }]);
retired.step();
retired.step();
expect(retired.logs, "a removed ScriptBlock has no stale callback on the following step").toStrictEqual([[1]]);

for (const type of [22, 23, 33]) {
    const callbackBoard = simulator([{ type, x: 0, y: 0, rotation: 0, flip: false, extra: 0,
        payload: Buffer.from("always(() => log('callback', world.getTick()));") }]);
    callbackBoard.step();
    expect(callbackBoard.logs, "script tile type " + type + " runs its registered callback").toStrictEqual([["callback", 1]]);
}
const replacedOwner = simulator([{ type: 22, x: 0, y: 0, rotation: 0, flip: false, extra: 0, payload: Buffer.from(`
    always(() => {
        log(world.getTick());
        world.setArrow(0, 0, 22, 0, false, 0);
    });
`) }]);
replacedOwner.step();
replacedOwner.step();
expect(replacedOwner.logs, "a replacement without the original payload cannot inherit its callback").toStrictEqual([[1]]);
console.log("Native host API state, signal, and tick parity passed.");
