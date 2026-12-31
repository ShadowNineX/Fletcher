using Xunit;

namespace Fletcher.Compiler.Tests;

public sealed class LayoutBindingTests
{
    [Theory]
    [InlineData("for _ := range 1 {}")]
    [InlineData("for i := range 2 { for _ := range 1 {} }")]
    [InlineData("for i := range 2 { if true { for _ := range 1 {} } }")]
    public void EmptyLayoutStillValidatesAnExecutedLoopIndex(string layout)
    {
        var result = FletcherCompiler.Compile("layout.flt", $$"""map "Layout" { {{layout}} }""");

        Assert.False(result.Success);
        Assert.Equal("Cannot declare '_' in this scope.", Assert.Single(result.Diagnostics).Message);
    }

    [Theory]
    [InlineData("for _ := range 0 {}")]
    [InlineData("for i := range 2 { for _ := range 0 {} }")]
    [InlineData("for i := range 2 { if false { for _ := range 1 {} } }")]
    [InlineData("for i := range 2147483647 { for _ := range 0x0 {} }")]
    [InlineData("for i := range 2147483647 { for j := range 0b1_0 {} }")]
    public void EmptyLayoutSkipsUnexecutedLoops(string layout)
    {
        var result = FletcherCompiler.Compile("layout.flt", $$"""map "Layout" { {{layout}} }""");

        Assert.True(result.Success, string.Join(Environment.NewLine, result.Diagnostics));
        Assert.Empty(result.Tiles);
    }
}
