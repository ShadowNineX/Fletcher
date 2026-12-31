using System.Diagnostics;
using System.Text.RegularExpressions;
using Fletcher.Compiler;
using Xunit;

namespace Fletcher.Compiler.Tests;

public sealed class ScriptValueTests
{
    [Fact]
    public async Task EmitTests_ConcreteMutationAfterBoxing_SnapshotsInterfacePayload()
    {
        var script = await EmitAsync("""
            type Reader interface { Read() int }
            type Pair struct { Values [2]int }
            func (pair Pair) Read() int { return pair.Values[0] }
            test "interface snapshot" {
                var value Pair = Pair{Values: [2]int{1, 2}}
                var reader Reader = value
                value.Values[0] = 9
                assert(reader.Read() == 1)
            }
            """);

        Assert.Matches(@"Object\.freeze\(\{ t: \d+, v: __copy\d+\(v\d+\) \}", script);
        Assert.Contains("return v.slice();", script, StringComparison.Ordinal);
    }

    [Fact]
    public async Task EmitTests_CompositeParameterCopies_OnlyWhenBodyWritesThroughItsRoot()
    {
        var script = await EmitAsync("""
            type Pair struct { Values [2]int }
            func Read(pair Pair) int { return pair.Values[0] }
            func Write(pair Pair) int { pair.Values[0] = 7; return pair.Values[0] }
            func NestedWrite(pair Pair) int {
                if true { pair.Values[1] = 8 }
                return pair.Values[1]
            }
            test "parameter copies" {
                var pair Pair = Pair{Values: [2]int{1, 2}}
                assert(Read(pair) == 1)
                assert(Write(pair) == 7)
                assert(NestedWrite(pair) == 8)
                assert(pair.Values[0] == 1)
                assert(pair.Values[1] == 2)
            }
            """);

        Assert.Equal(2, Regex.Matches(script, @"v\d+ = __copy\d+\(v\d+\);").Count);
    }

    [Fact]
    public async Task EmitTests_BoxedReceiverMutation_CopiesPayloadBeforeMethodWrite()
    {
        var script = await EmitAsync("""
            type Writer interface { Write() int }
            type Pair struct { Values [2]int }
            func (pair Pair) Write() int { pair.Values[0] = 7; return pair.Values[0] }
            test "boxed receiver write" {
                var value Pair = Pair{Values: [2]int{1, 2}}
                var writer Writer = value
                assert(writer.Write() == 7)
                assert(value.Values[0] == 1)
                assert(writer.Write() == 7)
            }
            """);

        Assert.Contains("function __dispatch0(receiver, method)", script, StringComparison.Ordinal);
        Assert.Contains("return __methods[receiver.t][method](receiver.v);", script, StringComparison.Ordinal);
        Assert.Contains("Object.freeze({ t:", script, StringComparison.Ordinal);
        Assert.Single(Regex.Matches(script, @"v\d+ = __copy\d+\(v\d+\);"));
    }

    [Fact]
    public async Task EmitTests_StringRange_UsesUnicodeIterationWithoutArraySnapshot()
    {
        var script = await EmitAsync("""
            test "string code points" {
                var count int = 0
                var total int = 0
                var text string = ""
                for index, character := range "A😀B" {
                    if index == 0 { index = 9; character = "X" }
                    count = count + 1
                    total = total + index
                    text = text + character
                }
                assert(count == 3)
                assert(total == 12)
                assert(text == "X😀B")
            }
            """);

        Assert.Contains("for (const __t", script, StringComparison.Ordinal);
        Assert.DoesNotContain("Array.from", script, StringComparison.Ordinal);
        await RunScriptAsync(script);
    }

    [Fact]
    public async Task EmitTests_CodePoint_HandlesEmptyAsciiAndUnicodeText()
    {
        var script = await EmitAsync("""
            test "code points" {
                var text string = "😀"
                assert(codePoint("") == -1)
                assert(codePoint("A") == 65)
                assert(codePoint(text) == 128512)
            }
            """);

        Assert.Contains(".codePointAt(0) ?? -1", script, StringComparison.Ordinal);
        await RunScriptAsync(script);
    }

    private static async Task<string> EmitAsync(string source)
    {
        using var directory = new TemporaryDirectory();
        var path = Path.Combine(directory.Path, "main.flt");
        await File.WriteAllTextAsync(path, source, TestContext.Current.CancellationToken);
        var result = await FletcherCompiler.CompileTestsAsync(path, includeSiblingTests: false, filter: null,
            cancellationToken: TestContext.Current.CancellationToken);
        Assert.Empty(result.Diagnostics);
        return Assert.IsType<string>(result.Script);
    }

    private static async Task RunScriptAsync(string script)
    {
        using var directory = new TemporaryDirectory();
        var path = Path.Combine(directory.Path, "test.mjs");
        await File.WriteAllTextAsync(path, script, TestContext.Current.CancellationToken);
        var start = new ProcessStartInfo("node")
        {
            RedirectStandardError = true,
            UseShellExecute = false
        };
        start.ArgumentList.Add(path);
        using var process = Process.Start(start) ?? throw new InvalidOperationException("Could not start Node.js.");
        var errorTask = process.StandardError.ReadToEndAsync(TestContext.Current.CancellationToken);
        await process.WaitForExitAsync(TestContext.Current.CancellationToken);
        var error = await errorTask;
        Assert.True(process.ExitCode == 0, error);
    }

    private sealed class TemporaryDirectory : IDisposable
    {
        public TemporaryDirectory()
        {
            Path = System.IO.Path.Combine(System.IO.Path.GetTempPath(), "fletcher-script-values-" + Guid.NewGuid());
            Directory.CreateDirectory(Path);
        }

        public string Path { get; }

        public void Dispose()
        {
            if (Directory.Exists(Path))
                Directory.Delete(Path, recursive: true);
        }
    }
}
