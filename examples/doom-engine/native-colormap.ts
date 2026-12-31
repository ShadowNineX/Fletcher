interface ColormapLump {
    offset: number;
    size: number;
}

function findColormap(wad: Buffer): ColormapLump {
    if (wad.length < 12 || !["IWAD", "PWAD"].includes(wad.toString("ascii", 0, 4)))
        throw new Error("Expected a Doom WAD");
    const count = wad.readUInt32LE(4), directory = wad.readUInt32LE(8);
    if (directory > wad.length || count > (wad.length - directory) / 16)
        throw new Error("Invalid WAD directory");
    for (let index = count - 1; index >= 0; index--) {
        const entry = directory + index * 16;
        if (wad.toString("ascii", entry + 8, entry + 16).toUpperCase() !== "COLORMAP") continue;
        const offset = wad.readUInt32LE(entry), size = wad.readUInt32LE(entry + 4);
        if (size < 32 * 256 || size % 256 !== 0 || size > wad.length - offset)
            throw new Error("Invalid COLORMAP lump");
        return { offset, size };
    }
    throw new Error("The supplied WAD has no COLORMAP lump");
}

function colormapBridge(size: number): string {
    const left = -2100, top = -350, banks = 64, rows = Math.ceil(size / banks);
    const stride = 22, firstRead = 11, dataBits = 8;
    return `const bytes = Array(${size}).fill(0);
const left = ${left}, top = ${top}, banks = ${banks}, rows = ${rows}, stride = ${stride}, firstRead = ${firstRead};
let start, previous, row = 0, done = false;
always(() => {
    if (done) return;
    const tick = world.getTick();
    if (start === undefined) start = tick;
    else if (tick !== previous + 1) { start = tick + firstRead + 2 * rows; row = 0; }
    previous = tick;
    if (tick === start) for (let bank = 0; bank < banks; bank++) world.setSignal(left - 2 + bank * stride, top, 1);
    const elapsed = tick - start - firstRead;
    if (elapsed < 0 || (elapsed & 1) !== 0) return;
    for (let bank = 0; bank < banks; bank++) {
        const index = bank * rows + row;
        if (index >= bytes.length) break;
        const bankX = left + bank * stride;
        if (world.getSignal(bankX + ${2 * dataBits}, top - 1) <= 0) {
            log("Doom native COLORMAP valid pulse missing", bank, row);
            done = true;
            return;
        }
        let byte = 0;
        for (let bit = 0; bit < ${dataBits}; bit++) {
            if (world.getSignal(bankX + 2 * bit, top - 1 - ${2 * dataBits} + 2 * bit) > 0) byte |= 1 << bit;
        }
        bytes[index] = byte;
    }
    if (++row !== rows) return;
    globalState.doomNativeColorMaps = { tick, bytes };
    log("Doom native COLORMAP ready", tick, bytes.length);
    done = true;
});`;
}

export function nativeColormap(wad: Buffer): ColormapLump & { bridge: string } {
    const { offset, size } = findColormap(wad);
    return { bridge: colormapBridge(size), offset, size };
}
