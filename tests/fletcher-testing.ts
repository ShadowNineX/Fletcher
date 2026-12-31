import { expect } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const cli = path.resolve(root, process.argv[2] ?? "src/Fletcher.Cli/bin/Debug/net11.0/fletcher.dll");
const scratch = mkdtempSync(path.join(os.tmpdir(), "fletcher-test-command-"));

function put(name, data) {
    const destination = path.join(scratch, name);
    mkdirSync(path.dirname(destination), { recursive: true });
    writeFileSync(destination, data);
    return destination;
}

function invoke(...args) {
    const result = spawnSync("dotnet", [cli, ...args], { cwd: scratch, encoding: "utf8", timeout: 15_000 });
    if (result.error) throw result.error;
    return result;
}

try {
    put("named/lib.flt", `package math
type Score struct { Values [2]int }
func result(a int) Score { return Score{Values: [2]int{a, a + 1}} }
func test() int { return 8 }
`);
    put("named/data_a.bin", Uint8Array.of(1, 33, 249));
    put("named/data_b.bin", Uint8Array.of(1, 33, 249));
    const named = put("named/arrays_test.flt", `package math
const Left = readFile("data_a.bin")
const Right = readFile("data_b.bin")
type Reader interface { First() int }
type Cell struct { __proto__ [2]int }
func (cell Cell) First() int { return cell.__proto__[0] }
type Grid struct { Rows [2][2]Cell; Views [2]Reader }
test "array and struct equality" {
    assertEqual(result(5), Score{Values: [2]int{5, 6}})
    var original Grid
    original.Rows[0][0].__proto__[0] = 3
    original.Views[1] = original.Rows[0][0]
    copied := original
    copied.Rows[0][0].__proto__[0] = 7
    assertEqual(original.Rows[0][0].First(), 3)
    original.Rows[0][0].__proto__[0] = 9
    assertEqual(copied.Rows[0][0].First(), 7)
    assertEqual(copied.Views[1].First(), 3)
}
test "byte equality across imports" {
    assertEqual(Left, Right)
    assertEqual(len(Left), 3)
}
`);
    put("named/siblings_test.flt", `package math
test "contextual keyword stays an identifier" {
    assertEqual(test(), 8)
}
`);
    put("single/a_test.flt", `test "intentional failure" {
    assertEqual(7, 8, "numeric mismatch")
}
test "later test still executes" { assert(true) }
`);
    put("single/b_test.flt", `test "second independent source" { assertEqual("f" + "lt", "flt") }
`);
    put("artifacts/ignored_test.flt", "invalid Fletcher syntax");

    const discovered = invoke("test");
    expect(discovered.status, discovered.stderr).toBe(1);
    expect(discovered.stderr).toMatch(/FAIL intentional failure/);
    expect(discovered.stderr).toMatch(/a_test\.flt:2:5: numeric mismatch: expected 8, got 7/);
    expect(discovered.stdout).toMatch(/PASS later test still executes/);
    expect(discovered.stdout).toMatch(/PASS second independent source/);
    expect(discovered.stdout).toMatch(/6 test\(s\) across 3 package\(s\)/);
    expect(discovered.stdout.match(/PASS array and struct equality/g)?.length).toBe(1);

    const one = invoke("test", named, "--filter", "BYTE EQUALITY");
    expect(one.status, one.stderr).toBe(0);
    expect(one.stdout).toMatch(/PASS byte equality across imports/);
    expect(one.stdout).not.toMatch(/PASS array|PASS contextual/);

    const noMatch = invoke("test", named, "--filter", "banana");
    expect(noMatch.status).toBe(1);
    expect(noMatch.stderr).toMatch(/no tests matched/);

    const typed = put("typecheck/case.flt", `test "typed assertions" {
    assert(123)
}
`);
    const invalid = invoke("test", typed);
    expect(invalid.status).toBe(1);
    expect(invalid.stderr).toMatch(/case\.flt\(2,12\): error:/);

    const screen = put("screen/case.flt", `test "capture needs a game" { log(captureScreen(false)) }
test "preserve needs a game" { preserveScreen() }
test "reveal needs a game" { revealScreen("1", "0", [1]int{1}, 1) }
`);
    const headless = invoke("test", screen);
    expect(headless.status).toBe(1);
    for (const name of ["captureScreen", "preserveScreen", "revealScreen"])
        expect(headless.stderr).toContain(name + "() requires a running map");

    const main = put("production/main.flt", `package main
map "Normal build" { tick { log("ready") } }
`);
    put("production/broken_test.flt", "invalid Fletcher syntax");
    const normal = invoke("check", main);
    expect(normal.status, normal.stderr).toBe(0);
    const broken = invoke("test", path.join(scratch, "production"));
    expect(broken.status).toBe(1);
    expect(broken.stderr).toMatch(/broken_test\.flt\(1,1\): error:/);
    console.log("Fletcher test CLI passed discovery, filtering, assertion values and locations, and build isolation checks.");
} finally {
    rmSync(scratch, { recursive: true, force: true });
}
