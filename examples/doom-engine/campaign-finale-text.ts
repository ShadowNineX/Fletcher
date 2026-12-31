import { copyFileSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

// f_finale.c's castorder[] indexes the English strings by actor, starting at zero.
const cast = ["ZOMBIE", "SHOTGUN", "HEAVY", "IMP", "DEMON", "LOST", "CACO", "HELL", "BARON",
    "ARACH", "PAIN", "REVEN", "MANCU", "ARCH", "SPIDER", "CYBER", "HERO"];
const strings = new Map<string, string>([
    ...["E1TEXT", "E2TEXT", "E3TEXT", "E4TEXT", "C1TEXT", "C2TEXT", "C3TEXT", "C4TEXT", "C5TEXT", "C6TEXT"]
        .map(name => [name, name] as const),
    ...cast.map((actor, index) => ["FCAST" + String(index).padStart(2, "0"), "CC_" + actor] as const),
]);

export function readFinaleStrings(header: string): Map<string, string> {
    const source = readFileSync(header, "utf8").replace(/\\\r?\n/g, "");
    const defines = new Map(Array.from(source.matchAll(/^#define[ \t]+(\w+)[ \t]+([^\r\n]+)/gm),
        match => [match[1], match[2].trim()]));
    const result = new Map<string, string>();
    for (const [lump, macro] of strings) {
        const definition = defines.get(macro) ?? "";
        // The pinned header uses adjacent ASCII string literals and ordinary
        // newline, quote and backslash escapes. Reject other C expressions.
        const literals = /"(?:[^"\\]|\\[n"\\])*"/g;
        const tokens = definition.match(literals);
        if (!tokens || definition.replace(literals, "").trim())
            throw new Error("Invalid Doom finale string " + macro);
        result.set(lump, tokens.map(token => JSON.parse(token)).join(""));
    }
    return result;
}

export function stageFinaleAssets(wadPath: string, headerPath: string, targetDirectory: string,
    protectInput?: (path: string) => void): void {
    const wad = readFileSync(wadPath);
    if (wad.length < 12 || !["IWAD", "PWAD"].includes(wad.toString("ascii", 0, 4)))
        throw new Error("Expected a Doom WAD");
    const count = wad.readUInt32LE(4), directory = wad.readUInt32LE(8);
    if (directory > wad.length || count > (wad.length - directory) / 16)
        throw new Error("Invalid Doom WAD directory");
    const lumps = new Set<string>();
    for (let index = 0; index < count; index++) {
        const start = directory + index * 16 + 8;
        lumps.add(wad.toString("latin1", start, start + 8).split("\0", 1)[0].toUpperCase());
    }
    const defaults = readFinaleStrings(headerPath);
    mkdirSync(targetDirectory, { recursive: true });
    writeFileSync(join(targetDirectory, basename(wadPath)), wad);
    for (const [lump, value] of defaults) {
        const filename = lump + ".txt";
        const original = join(dirname(wadPath), filename);
        const target = join(targetDirectory, filename);
        const info = lstatSync(original, { throwIfNoEntry: false });
        if (info && !info.isFile()) throw new Error("Expected a regular finale text file at " + original);
        if (info) protectInput?.(original);
        if (info?.size) copyFileSync(original, target);
        else if (!lumps.has(lump)) writeFileSync(target, value, "ascii");
    }
}
