using Fletcher.Compiler.Maps;
using Xunit;

namespace Fletcher.Compiler.Tests;

public sealed class MapCodecTests
{
    [Fact]
    public void Decode_RejectsReservedEmptyTileType()
    {
        byte[] emptyTile = [5, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
        var error = Assert.Throws<FormatException>(() => MapCodec.Decode(Convert.ToBase64String(emptyTile)));
        Assert.Contains("empty type 0", error.Message, StringComparison.Ordinal);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public void Decode_RejectsTrailingCompressedBodyOrFooter(bool duplicateBody)
    {
        var encoded = Convert.FromBase64String(MapCodec.Encode([new(new Position(30, 20), 2)]));
        byte[] trailing = duplicateBody ? encoded[3..] : encoded[^4..];
        byte[] combined = [.. encoded, .. trailing];

        var error = Assert.Throws<FormatException>(() => MapCodec.Decode(Convert.ToBase64String(combined)));
        Assert.Contains("trailing bytes", error.Message, StringComparison.Ordinal);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public void WriteUpdate_RejectsInvalidPreservedPreview(bool excessiveChunks)
    {
        List<Tile> tiles = [];
        for (var index = 0; index < 21; index++)
            tiles.Add(new(new Position(index * 16, 0), 25));

        var preview = excessiveChunks ? MapCodec.Encode(tiles) : "bad";
        var wrapper = $$"""{"name":"Test","map_type":"Level","preview_data":"{{preview}}","data":"old"}""";
        var error = Assert.Throws<FormatException>(() => MapCodec.WriteUpdate(wrapper, []));
        Assert.Contains("Cannot preserve the existing Level preview", error.Message, StringComparison.Ordinal);
    }

    [Theory]
    [InlineData(1)]
    [InlineData(4)]
    public void Decode_CompressedLevel_RequiresCompleteChecksum(int cut)
    {
        Tile tile = new(new Position(30, 20), 2);
        var encoded = MapCodec.Encode([tile]);
        Assert.Equal(tile, Assert.Single(MapCodec.Decode(encoded)));

        var bytes = Convert.FromBase64String(encoded);
        Assert.Throws<FormatException>(() => MapCodec.Decode(Convert.ToBase64String(bytes.AsSpan(0, bytes.Length - cut))));
    }
}
