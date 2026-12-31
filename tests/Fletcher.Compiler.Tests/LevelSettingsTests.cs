using System.Text.Json;
using Fletcher.Compiler.Maps;
using Xunit;

namespace Fletcher.Compiler.Tests;

public sealed class LevelSettingsTests
{
    [Theory]
    [InlineData("", JsonValueKind.Null)]
    [InlineData("settings { all_arrows = true }", JsonValueKind.True)]
    [InlineData("settings { all_arrows = false }", JsonValueKind.False)]
    public void Compile_EmitsLevelSettingsOverridesInIr(string settings, JsonValueKind kind)
    {
        var result = FletcherCompiler.Compile("settings.flt", $$"""map "Settings" { {{settings}} }""", emitIr: true);
        Assert.True(result.Success, string.Join(Environment.NewLine, result.Diagnostics));
        using var ir = JsonDocument.Parse(Assert.IsType<string>(result.IntermediateRepresentationJson));
        var levelSettings = ir.RootElement.GetProperty("levelSettings");
        var actual = levelSettings.ValueKind == JsonValueKind.Null ? levelSettings : levelSettings.GetProperty("allArrows");
        Assert.Equal(kind, actual.ValueKind);
    }

    [Fact]
    public void SourceSettingsOverrideOnlySpecifiedValues()
    {
        const string source = """
            const settings = true
            map "Settings" {
                settings { show_progress = settings, predict_signals = true }
            }
            """;
        var result = FletcherCompiler.Compile("settings.flt", source);
        Assert.True(result.Success, string.Join(Environment.NewLine, result.Diagnostics));
        var settings = Assert.IsType<LevelSettings>(result.LevelSettings);

        using var fresh = JsonDocument.Parse(MapCodec.Write("Settings", result.Tiles, null, settings));
        var defaults = fresh.RootElement.GetProperty("level_settings");
        Assert.True(defaults.GetProperty("show_progress").GetBoolean());
        Assert.True(defaults.GetProperty("predict_signals").GetBoolean());
        Assert.True(defaults.GetProperty("all_arrows").GetBoolean());

        const string template = """
            {"name":"Old","map_type":"Level","data":"old","preview_data":"old",
             "level_settings":{"show_progress":false,"all_arrows":false,"editor_option":12},"tags":["test"]}
            """;
        using var merged = JsonDocument.Parse(MapCodec.Write("Settings", result.Tiles, template, settings));
        var overrides = merged.RootElement.GetProperty("level_settings");
        Assert.True(overrides.GetProperty("show_progress").GetBoolean());
        Assert.True(overrides.GetProperty("predict_signals").GetBoolean());
        Assert.False(overrides.GetProperty("all_arrows").GetBoolean());
        Assert.Equal(12, overrides.GetProperty("editor_option").GetInt32());
        Assert.Equal("test", merged.RootElement.GetProperty("tags")[0].GetString());
    }

    [Theory]
    [InlineData("settings { unknown = true }", "Unknown level setting 'unknown'.")]
    [InlineData("settings { show_progress = true, show_progress = false }", "Level setting 'show_progress' is already set.")]
    [InlineData("settings {}; settings {}", "A map can declare one settings block.")]
    public void InvalidSettingsReportSourceDiagnostics(string settings, string message)
    {
        var result = FletcherCompiler.Compile("settings.flt", $$"""map "Settings" { {{settings}} }""");
        Assert.False(result.Success);
        Assert.Contains(result.Diagnostics, diagnostic => diagnostic.Message == message);
    }
}
