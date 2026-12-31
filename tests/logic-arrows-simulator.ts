import { expect } from "bun:test";
import vm from "node:vm";
import { inflateSync } from "node:zlib";

export interface TilePosition {
    x: number;
    y: number;
}

export interface TileGeometry extends TilePosition {
    type: number;
    rotation: number;
    flip?: boolean;
}

export interface SimulatorTile extends TileGeometry {
    extra: number;
    payload?: Buffer | undefined;
}

export interface DecodedTile extends SimulatorTile {
    flip: boolean;
}

export type SharedReadObserver = (key: string) => void;
export type HostClock = (tick: number) => number;
export type CameraBounds = [left: number, top: number, right: number, bottom: number];

export interface LogicArrowsSimulator {
    logs: unknown[][];
    showTexts: unknown[];
    cameraFrames: CameraBounds[];
    cameraZooms: number[];
    readonly tileWrites: number;
    value(tile: TilePosition): number | undefined;
    tileAt(position: TilePosition): SimulatorTile | undefined;
    moveMouse(x: number, y: number): void;
    setTick(value: number | null): void;
    stateValue(tile: TilePosition, name: string): unknown;
    roundTripScriptState(snapshot?: string): string;
    drive(tile: TilePosition, value: number): void;
    step(clicked?: readonly string[], forced?: ReadonlyMap<string, number>, keys?: readonly number[]): void;
}

export function decode(encoded: string): DecodedTile[] {
    const bytes = Buffer.from(encoded, "base64");
    expect([...bytes.subarray(0, 2)]).toStrictEqual([5, 0]);
    expect(bytes[2] === 0 || bytes[2] === 1).toBeTruthy();
    const body = bytes[2] === 1 ? inflateSync(bytes.subarray(3)) : bytes.subarray(3);
    let offset = 0;
    const byte = () => body.readUInt8(offset++);
    const word = () => { const value = body.readUInt16LE(offset); offset += 2; return value; };
    const coordinate = () => { const value = word(); return (value & 0x7fff) * ((value & 0x8000) ? -1 : 1); };
    const tiles: DecodedTile[] = [];
    const occupied = new Set<string>();
    const chunks = word();
    for (let chunk = 0; chunk < chunks; chunk++) {
        const chunkX = coordinate();
        const chunkY = coordinate();
        const groups = byte() + 1;
        for (let group = 0; group < groups; group++) {
            const type = byte();
            const count = byte() + 1;
            for (let i = 0; i < count; i++) {
                const local = byte();
                const x = chunkX * 16 + (local & 15);
                const y = chunkY * 16 + (local >>> 4);
                const flags = byte();
                let extra = flags >>> 4;
                let payload: Buffer | undefined;
                if (flags & 8) {
                    if (flags & 16) {
                        const length = word();
                        payload = body.subarray(offset, offset + length);
                        expect(payload.length).toBe(length);
                        offset += length;
                        extra = 0;
                    } else extra = word();
                }
                const key = x + "," + y;
                expect(!occupied.has(key), "tiles overlap at " + key).toBeTruthy();
                occupied.add(key);
                tiles.push({ x, y, type, rotation: flags & 3, flip: Boolean(flags & 4), extra, payload });
            }
        }
    }
    expect(offset, "v5 payload must be consumed in full").toBe(body.length);
    return tiles;
}

const directions = [[0, -1], [1, 0], [0, 1], [-1, 0]];
export const keyOf = ({ x, y }: TilePosition): string => x + "," + y;

// Derive behavior from tile IDs and directions in the published layout rather than
// reading optimizer data or timing annotations from the compiler.
export function destinations(tile: TileGeometry): string[] {
    const { type, rotation, x, y, flip } = tile;
    const [dx, dy] = directions[rotation];
    const [rx, ry] = directions[(rotation + (flip ? 3 : 1)) % 4];
    const point = (a: number, b: number) => (x + a) + "," + (y + b);
    if ([1, 4, 5, 15, 16, 17, 18, 19, 20, 21, 22, 24, 28, 30].includes(type)) return [point(dx, dy)];
    if (type === 2 || type === 9) return directions.map(([a, b]) => point(a, b));
    if (type === 6) return [point(dx, dy), point(-dx, -dy)];
    if (type === 7) return [point(dx, dy), point(rx, ry)];
    if (type === 8) return [point(dx, dy), point(rx, ry), point(-rx, -ry)];
    if (type === 10) return [point(dx * 2, dy * 2)];
    if (type === 11) return [point(dx + rx, dy + ry)];
    if (type === 12) return [point(dx, dy), point(dx * 2, dy * 2)];
    if (type === 13) return [point(dx * 2, dy * 2), point(rx, ry)];
    if (type === 14) return [point(dx, dy), point(dx + rx, dy + ry)];
    return [];
}

export function keyboardOrHub<Tile extends SimulatorTile>(tiles: readonly Tile[], keyCodes: readonly number[]): Tile {
    const incoming = new Map<string, number[]>();
    for (const tile of tiles) {
        if (tile.type !== 21) continue;
        const [destination] = destinations(tile);
        const keys = incoming.get(destination);
        if (keys) keys.push(tile.extra);
        else incoming.set(destination, [tile.extra]);
    }
    const codes = [...keyCodes].sort((a, b) => a - b).join(",");
    const hubs = tiles.filter(tile => tile.type === 10 &&
        incoming.get(keyOf(tile))?.sort((a, b) => a - b).join(",") === codes);
    expect(hubs.length, "one physical OR hub for key codes " + codes).toBe(1);
    return hubs[0];
}

// Raw colors are part of the native state machine. A scripted write can put
// any color on a red Arrow, but only red (1) drives its neighbor.
function sendingColor(tile) {
    if ((tile.type >= 10 && tile.type <= 14) || tile.type === 30) return 2;
    if (tile.type >= 15 && tile.type <= 19) return 3;
    if ([20, 21, 24].includes(tile.type)) return 5;
    return 1;
}

function nextSignal(tile, previous, count, sensed) {
    switch (tile.type) {
        case 1: case 3: case 6: case 7: case 8: case 22: case 23:
            return Number(count > 0);
        case 2: return 1;
        case 4:
            if (previous === 2) return 1;
            if (count === 0) return 0;
            return previous === 0 ? 2 : Number(previous === 1);
        case 5: return Number(sensed);
        case 9: return previous < 2 ? previous + 1 : previous;
        case 10: case 11: case 12: case 13: case 14: case 30: return count ? 2 : 0;
        case 15: return count === 0 ? 3 : 0;
        case 16: return count >= 2 ? 3 : 0;
        case 17: return count % 2 ? 3 : 0;
        case 18: return count === 0 ? previous : count >= 2 ? 3 : 0;
        case 19: return count === 0 ? previous : previous === 0 ? 3 : 0;
        case 20: return count && Math.random() < 0.5 ? 5 : 0;
        case 21: return 0;
        case 24: return count ? 5 : 0;
        case 25: return previous;
        case 27: case 28: return count ? tile.extra & 15 : 0;
        case 29: case 34: case 42: case 43: return count ? 6 : 0;
        case 33: return count ? 5 : 0;
        default: throw new Error("Unmodeled Logic Arrows tile type " + tile.type);
    }
}

export function simulator(tiles: readonly SimulatorTile[], controllerLast = false, onSharedRead?: SharedReadObserver,
    hostMillis: HostClock = tick => Math.ceil(tick * 1000 / 35)): LogicArrowsSimulator {
    const tilesByPosition = new Map(tiles.map(tile => [keyOf(tile), tile]));
    let signals = new Map(tiles.map(tile => [keyOf(tile), 0]));
    let tick = 0;
    let selectedCallbackTick: number | null = null;
    let tileWrites = 0;
    const pendingSignals = new Map();
    const pendingArrows = new Map();
    const callbacks = [];
    const startup = [];
    const mouse = [];
    const cameraFrames: CameraBounds[] = [];
    const cameraZooms: number[] = [];
    const scriptStates = new Map<string, Record<string, unknown>>();
    const copy = <Value>(value: Value): Value => value === null || typeof value !== "object" ? value : structuredClone(value);
    const copiedStore = (target: Record<string, unknown>, onRead?: SharedReadObserver) => new Proxy(target, {
        get(source, key) {
            if (typeof key === "string") onRead?.(key);
            return copy(Reflect.get(source, key));
        },
        set(source, key, value) {
            Reflect.set(source, key, copy(value));
            return true;
        },
        deleteProperty(source, key) { return Reflect.deleteProperty(source, key); },
    });
    const shared = copiedStore({}, onSharedRead);
    const logs: unknown[][] = [];
    const showTexts: unknown[] = [];
    class HostDate extends Date {
        static now() { return hostMillis(tick); }
    }
    const ordered = [...tiles];
    if (controllerLast) ordered.sort((a, b) => Number(a.type === 33) - Number(b.type === 33));
    else ordered.sort((a, b) => Number(b.type === 33) - Number(a.type === 33));
    const cells = new Map();
    const cellFor = tile => {
        const [dx, dy] = directions[tile.rotation];
        return {
            key: keyOf(tile), tile, color: sendingColor(tile),
            // Keep empty destinations: a callback can place their receiver
            // between physical steps without rebuilding every existing route.
            targets: destinations(tile),
            behind: tile.type === 5 && keyOf({ x: tile.x - dx, y: tile.y - dy }),
            front: tile.type === 3 && keyOf({ x: tile.x + dx, y: tile.y + dy }),
        };
    };
    for (const tile of tiles) cells.set(keyOf(tile), cellFor(tile));
    // The physical step also uses this for transient tiles. It deliberately
    // does not update tileWrites: that counter belongs to script API calls.
    const applyArrowMutation = (key, tile) => {
        if (tile.type === 0) {
            cells.delete(key);
            tilesByPosition.delete(key);
            signals.delete(key);
            scriptStates.delete(key);
            return;
        }
        const previous = tilesByPosition.get(key);
        tilesByPosition.set(key, tile);
        if (previous?.type === tile.type && previous.rotation === tile.rotation && previous.flip === tile.flip) {
            const cell = cells.get(key);
            cell.tile = tile;
            cell.color = sendingColor(tile);
        } else cells.set(key, cellFor(tile));
        if (!signals.has(key)) signals.set(key, 0);
    };
    const flushArrows = () => {
        for (const [key, tile] of pendingArrows) applyArrowMutation(key, tile);
        pendingArrows.clear();
    };
    const collectTransmissionArrivals = (launches, flights, collisions, arrivals) => {
        const moves = new Map();
        const addArrival = key => arrivals.set(key, (arrivals.get(key) ?? 0) + 1);
        for (const flight of flights) {
            const [dx, dy] = directions[flight.tile.rotation];
            const destination = (flight.tile.x + dx) + "," + (flight.tile.y + dy);
            if (!moves.has(destination)) moves.set(destination, []);
            moves.get(destination).push(flight.tile);
        }
        for (const flight of [...flights, ...collisions])
            applyArrowMutation(flight.key, { ...flight.tile, type: 0 });
        for (const launch of launches) {
            const [destination] = destinations(launch.tile);
            if (cells.has(destination)) addArrival(destination);
            else {
                if (!moves.has(destination)) moves.set(destination, []);
                moves.get(destination).push(launch.tile);
            }
        }
        const placements = [];
        for (const [destination, sources] of moves) {
            const receiver = cells.get(destination);
            if (receiver && receiver.tile.type !== 31 && receiver.tile.type !== 35) {
                for (const source of sources) addArrival(destination);
                continue;
            }
            const [x, y] = destination.split(",").map(Number);
            if (sources.length > 1)
                placements.push({ key: destination, tile: { x, y, type: 35, rotation: 0, flip: false, extra: 0 }, signal: 2 });
            else
                placements.push({ key: destination, tile: { x, y, type: 31, rotation: sources[0].rotation, flip: false, extra: 0 }, signal: 0 });
        }
        return placements;
    };
    const materializeTransmissions = placements => {
        for (const { key, tile, signal } of placements) {
            applyArrowMutation(key, tile);
            signals.set(key, signal);
        }
    };
    for (const tile of ordered.filter(tile => tile.payload && [22, 23, 33].includes(tile.type))) {
        const storedState = {};
        const state = copiedStore(storedState);
        scriptStates.set(keyOf(tile), storedState);
        vm.runInNewContext(tile.payload.toString("utf8"), {
            Date: HostDate,
            globalState: shared,
            state,
            world: {
                getTick: () => tick,
                getSignal: (x, y) => signals.get(x + "," + y) ?? null,
                setSignal: (x, y, value) => {
                    const key = x + "," + y;
                    if (signals.has(key) || pendingArrows.get(key)?.type > 0) pendingSignals.set(key, value);
                },
                getArrow(x, y) {
                    const key = x + "," + y;
                    const tile = tilesByPosition.get(key);
                    return tile ? { type: tile.type, rotation: tile.rotation, flip: !!tile.flip,
                        extra: tile.extra, signal: signals.get(key) } : null;
                },
                setArrow(x, y, type, rotation, flip, extra) {
                    const key = keyOf({ x, y });
                    pendingArrows.set(key, { x, y, type, rotation, flip: !!flip, extra });
                    tileWrites++;
                },
            },
            getPosition: () => ({ x: tile.x, y: tile.y }),
            game: { focusCamera: (...bounds: CameraBounds) => cameraFrames.push(bounds), zoomCamera: (scale: number) => cameraZooms.push(scale) },
            onStart: callback => startup.push({ key: keyOf(tile), payload: tile.payload, callback }),
            onPlayerMouseMove: callback => mouse.push({ key: keyOf(tile), payload: tile.payload, callback }),
            always: callback => callbacks.push({ key: keyOf(tile), payload: tile.payload, callback }),
            log: (...args: unknown[]) => logs.push(args),
            showText: (text: unknown) => showTexts.push(text),
        }, { timeout: 1000 });
    }
    const runCallbacks = (handlers, ...args) => {
        for (const { key, payload, callback } of handlers) {
            const current = tilesByPosition.get(key);
            if ([22, 23, 33].includes(current?.type) && current.payload === payload) callback(...args);
        }
        flushArrows();
    };
    runCallbacks(startup);
    return {
        logs,
        showTexts,
        cameraFrames,
        cameraZooms,
        value: tile => signals.get(keyOf(tile)),
        tileAt: position => tilesByPosition.get(keyOf(position)),
        moveMouse(x, y) {
            runCallbacks(mouse, x, y);
        },
        setTick(value) { selectedCallbackTick = value; },
        stateValue(tile, name) { return copy(scriptStates.get(keyOf(tile))?.[name]); },
        roundTripScriptState(snapshot = JSON.stringify([...scriptStates.values()])) {
            const restored = JSON.parse(snapshot);
            let index = 0;
            for (const state of scriptStates.values()) {
                for (const key of Object.keys(state)) delete state[key];
                Object.assign(state, restored[index++]);
            }
            return snapshot;
        },
        get tileWrites() { return tileWrites; },
        drive(tile, value) {
            const key = keyOf(tile);
            expect(signals.has(key), "test drive requires a tile at " + key).toBeTruthy();
            signals.set(key, value);
        },
        step(clicked = [], forced = new Map(), keys = []) {
            for (const [key, value] of pendingSignals) signals.set(key, value);
            pendingSignals.clear();
            if (keys.length || clicked.length) {
                for (const { tile, key } of cells.values()) {
                    if ((tile.type === 21 && keys.includes(tile.extra)) ||
                        (tile.type === 24 && clicked.includes(key))) signals.set(key, 5);
                }
            }
            const arrivals = new Map();
            const blocked = new Set();
            const launches = [];
            const flights = [];
            const collisions = [];
            for (const cell of cells.values()) {
                if (cell.tile.type === 31) {
                    flights.push(cell);
                    continue;
                }
                if (cell.tile.type === 35) {
                    collisions.push(cell);
                    continue;
                }
                const value = signals.get(cell.key);
                if (!value || (cell.tile.type !== 28 && value !== cell.color)) continue;
                if (cell.tile.type === 30) launches.push(cell);
                if (cell.front) blocked.add(cell.front);
                for (const target of cell.targets)
                    arrivals.set(target, (arrivals.get(target) ?? 0) + 1);
            }
            const transmissions = collectTransmissionArrivals(launches, flights, collisions, arrivals);
            const next = new Map();
            for (const { key, tile, behind } of cells.values()) {
                if (tile.type === 31 || tile.type === 35) continue;
                const count = arrivals.get(key) ?? 0;
                const value = blocked.has(key) ? 0 :
                    nextSignal(tile, signals.get(key), count, behind && signals.get(behind) > 0);
                next.set(key, forced.get(key) ?? value);
            }
            signals = next;
            materializeTransmissions(transmissions);
            tick = selectedCallbackTick ?? tick + 1;
            selectedCallbackTick = null;
            runCallbacks(callbacks);
        },
    };
}
