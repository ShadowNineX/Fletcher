using Xunit;

namespace Fletcher.Compiler.Tests;

public sealed class NativeRoutingTests
{
    [Theory]
    [InlineData("button", "")]
    [InlineData("key", "with { key = 1 }")]
    public void Compile_ManualPulseSource_RequiresAReceiverForScriptSampling(string kind, string options)
    {
        const string output = "output c bit = m";
        const string mixedOutput = "output c bit = m\n    tick { log(m) }";
        var source = $$"""
            map "Manual input" {
                place {{kind}} at (0, 0) facing right {{options}}
                input m bit at (0, 0) with { tap = true }
                {{output}}
            }
            """;

        var native = FletcherCompiler.Compile("main.flt", source);
        Assert.True(native.Success, string.Join(Environment.NewLine, native.Diagnostics));
        Assert.DoesNotContain(native.Tiles, tile => tile.Type is 22 or 33);

        var mixedSource = source.Replace(output, mixedOutput, StringComparison.Ordinal);
        var mixed = FletcherCompiler.Compile("main.flt", mixedSource);
        Assert.False(mixed.Success);
        Assert.Contains("Input tap 'm' at (0, 0) cannot sample a button or Key tile in script",
            Assert.Single(mixed.Diagnostics).Message, StringComparison.Ordinal);

        var received = FletcherCompiler.Compile("main.flt", mixedSource.Replace("input m bit at (0, 0)", """
                place arrow at (1, 0) facing right
                input m bit at (1, 0)
                """, StringComparison.Ordinal));
        Assert.True(received.Success, string.Join(Environment.NewLine, received.Diagnostics));
        Assert.Contains(received.Tiles, tile => tile is { Type: 1, Position: { X: 1, Y: 0 } });
        Assert.Contains(received.Tiles, tile => tile.Type == 33);
    }

    [Theory]
    [InlineData("transmitter")]
    [InlineData("pulse")]
    [InlineData("delay")]
    public void Compile_MultistateOrTransmittingTap_RequiresScriptSampling(string kind)
    {
        var source = $$"""
            map "Tap" {
                place source at (-1, 0)
                place {{kind}} at (0, 0) facing right
                place lamp at (4, 0) with { color = "green" }
                input m bit at (0, 0) with { tap = true }
                output c bit = m
            }
            """;

        var native = FletcherCompiler.Compile("main.flt", source);
        Assert.False(native.Success);
        Assert.Contains("Input tap 'm' at (0, 0) cannot route this tile natively", Assert.Single(native.Diagnostics).Message,
            StringComparison.Ordinal);

        var script = FletcherCompiler.Compile("main.flt", source.Replace("output c bit = m", "script { output c bit = m }",
            StringComparison.Ordinal));
        Assert.True(script.Success, string.Join(Environment.NewLine, script.Diagnostics));
    }

    [Theory]
    [InlineData("output b bit at (2, 0) = a ^ a")]
    [InlineData("script { output b bit at (2, 0) = false }")]
    [InlineData("input b bit at (2, 0)")]
    public void Compile_AnchoredInput_RejectsAccidentalConnections(string adjacent)
    {
        var source = $$"""
            map "Adjacent input" {
                input a bit at (0, 0)
                {{adjacent}}
            }
            """;

        var result = FletcherCompiler.Compile("main.flt", source);
        Assert.False(result.Success);
        Assert.Contains("Input 'a' has an unintended output at (2, 0)", Assert.Single(result.Diagnostics).Message,
            StringComparison.Ordinal);
    }

    [Fact]
    public void Compile_ManualBlocker_RejectsSuppressionOfGeneratedLamp()
    {
        const string source = """
            map "Blocked output" {
                input a bit at (0, 0)
                output b bit at (12, 12) = a
                place blocker at (13, 12) facing left
                place source at (14, 12)
            }
            """;

        var result = FletcherCompiler.Compile("main.flt", source);
        Assert.False(result.Success);
        Assert.Contains("Manual blocker at (13, 12) suppresses generated circuitry at (12, 12)",
            Assert.Single(result.Diagnostics).Message, StringComparison.Ordinal);
    }

    [Fact]
    public void Compile_WhiteOutput_RejectsInactiveSignalColor()
    {
        var result = FletcherCompiler.Compile("main.flt", "map \"White\" { output b bit with { color = \"white\" } = true }");
        Assert.False(result.Success);
        Assert.Contains("Output lamps require a nonwhite color", Assert.Single(result.Diagnostics).Message,
            StringComparison.Ordinal);
    }

    [Fact]
    public void Compile_AnchoredHybridOutput_RoutesWhenStandardGeometryDoesNotFit()
    {
        const string source = """
            map "Anchored physical output" {
                input a bit at (0, 0)
                input b bit at (0, 4)
                wire result bit = a ^ b
                output lamp bit at (12, 40) = result
                tick { log(result) }
            }
            """;

        var result = FletcherCompiler.Compile("main.flt", source);

        Assert.True(result.Success, string.Join(Environment.NewLine, result.Diagnostics));
        Assert.Single(result.Tiles, tile => tile.Type == 17); // Physical XOR gate.
        Assert.Contains(result.Tiles, tile => tile is { Type: 27, Position: { X: 12, Y: 40 } });
        Assert.Contains(result.Tiles, tile => tile.Type == 33); // Script controller for the tap.
        Assert.Contains("lamp  circuit", result.Explanation, StringComparison.Ordinal);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public void Compile_ManualTransmitter_ChecksFirstOccupiedCell(bool shielded)
    {
        var source = $$"""
            map "Native transmitter isolation" {
                input a bit at (0, 0)
                input b bit at (0, 4)
                output lamp bit at (40, 40) = a ^ b
                place transmitter at (0, 40) facing right
                {{(shielded ? "place wall at (20, 40)" : "")}}
            }
            """;

        var result = FletcherCompiler.Compile("main.flt", source);

        if (shielded)
        {
            Assert.True(result.Success, string.Join(Environment.NewLine, result.Diagnostics));
            Assert.Contains(result.Tiles, tile => tile is { Type: 27, Position: { X: 40, Y: 40 } });
        }
        else
        {
            Assert.False(result.Success);
            Assert.Contains("Manual tile intersects generated circuitry between (0, 40) and (40, 40)",
                Assert.Single(result.Diagnostics).Message, StringComparison.Ordinal);
        }
    }
}
