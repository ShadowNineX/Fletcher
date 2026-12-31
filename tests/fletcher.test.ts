import { beforeAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const cli = resolve(root, process.env.FLETCHER_CLI ?? "src/Fletcher.Cli/bin/Debug/net11.0/fletcher.dll");

const fixtures: readonly (readonly [name: string, timeoutMs: number])[] = [
    ["smoke", 180_000],
    ["fletcher-testing", 60_000],
    ["file-imports", 60_000],
    ["circuit-files-and-macros", 120_000],
    ["doom-engine", 60_000],
];

beforeAll(() => {
    if (!existsSync(cli))
        throw new Error(`Fletcher CLI not found at ${cli}. Build src/Fletcher.Cli or set FLETCHER_CLI to a built fletcher.dll.`);
});

for (const [name, timeoutMs] of fixtures) {
    test(name, () => {
        const fixture = resolve(import.meta.dir, `${name}.ts`);
        const result = spawnSync(process.execPath, ["run", fixture, cli], {
            cwd: root,
            encoding: "utf8",
            maxBuffer: 8 * 1024 * 1024,
            timeout: timeoutMs,
            windowsHide: true,
        });
        if (result.status !== 0 || result.error) {
            const reason = result.error?.message ?? (result.signal ? `signal ${result.signal}` : `exit code ${result.status}`);
            throw new Error(`${name}.ts failed (${reason})\nstdout:\n${result.stdout ?? ""}\nstderr:\n${result.stderr ?? ""}`);
        }
    }, timeoutMs + 5_000);
}

test("the campaign builder preserves its input and rejects an empty IWAD", () => {
    const scratch = mkdtempSync(join(tmpdir(), "fletcher-campaign-output-"));
    try {
        const wad = join(scratch, "empty.wad");
        const output = join(scratch, "level.json");
        const header = Buffer.alloc(12);
        header.write("IWAD", "ascii");
        header.writeInt32LE(12, 8);
        writeFileSync(wad, header);
        const command = [process.execPath, "run", resolve(root, "examples/doom-engine/build-campaign.ts"), "--wad", wad];

        const same = Bun.spawnSync([...command, "--output", wad], { cwd: root, stderr: "pipe", timeout: 5000 });
        expect(same.exitCode).toBe(1);
        expect(same.stderr.toString()).toContain("Choose a campaign output distinct from the input file");
        expect(readFileSync(wad)).toStrictEqual(header);

        const empty = Bun.spawnSync([...command, "--output", output], { cwd: root, stderr: "pipe", timeout: 5000 });
        expect(empty.exitCode).toBe(1);
        expect(empty.stderr.toString()).toContain("requires an IWAD containing E1M1 or MAP01");
        expect(existsSync(output)).toBe(false);

        const markerOnly = Buffer.alloc(28);
        header.copy(markerOnly);
        markerOnly.writeInt32LE(1, 4);
        markerOnly.write("E1M1", 20, "ascii");
        writeFileSync(wad, markerOnly);
        const incomplete = Bun.spawnSync([...command, "--output", output], { cwd: root, stderr: "pipe", timeout: 5000 });
        expect(incomplete.exitCode).toBe(1);
        expect(incomplete.stderr.toString()).toContain("with classic map data");
        expect(existsSync(output)).toBe(false);
    } finally {
        rmSync(scratch, { recursive: true, force: true });
    }
});
