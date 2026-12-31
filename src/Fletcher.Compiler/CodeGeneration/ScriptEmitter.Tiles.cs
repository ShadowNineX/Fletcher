using Fletcher.Compiler.IR;

namespace Fletcher.Compiler.CodeGeneration;

internal sealed partial class ScriptEmitter
{
    private bool usesTileRead;
    private bool usesTileWrite;
    private bool usesSignalRead;

    private string EmitTileCall(BoundHostCall call)
    {
        string[] arguments = new string[call.Arguments.Length];
        for (var index = 0; index < arguments.Length; index++)
            arguments[index] = Expr(call.Arguments[index]);
        var values = string.Join(", ", arguments);

        if (testLocation is not null)
        {
            var name = call.Operation switch
            {
                HostOperation.GetTile => "getTile",
                HostOperation.SetTile => "setTile",
                HostOperation.RemoveTile => "removeTile",
                HostOperation.GetSignal => "getSignal",
                HostOperation.SetSignal => "setSignal",
                _ => throw new InvalidOperationException($"Unexpected tile operation '{call.Operation}'.")
            };
            return $"__noGame({Quote(name + "()")}, {values})";
        }

        switch (call.Operation)
        {
            case HostOperation.GetTile:
                usesTileRead = true;
                return $"__getTile({values})";
            case HostOperation.SetTile:
                usesTileWrite = true;
                return $"__setTile({values})";
            case HostOperation.RemoveTile:
                return $"world.setArrow({values}, 0, 0, false, 0)";
            case HostOperation.GetSignal:
                usesSignalRead = true;
                return $"__getTileSignal({values})";
            case HostOperation.SetSignal:
                return $"world.setSignal({values})";
            default:
                throw new InvalidOperationException($"Unexpected tile operation '{call.Operation}'.");
        }
    }

    private void EmitTileHelpers()
    {
        if (usesTileRead)
            Line("""
                function __getTile(x, y) {
                    const tile = world.getArrow(x, y);
                    return tile == null
                        ? { item0: false, item1: 0, item2: 0, item3: false, item4: 0, item5: 0 }
                        : { item0: true, item1: tile.type, item2: tile.rotation, item3: tile.flip, item4: tile.extra, item5: tile.signal ?? 0 };
                }
                """);
        if (usesTileWrite)
            Line("""
                function __setTile(x, y, type, rotation, flip, extra) {
                    if (type < 1 || type > 255) throw new Error("Fletcher tile type must be between 1 and 255");
                    if (rotation < 0 || rotation > 3) throw new Error("Fletcher tile rotation must be between 0 and 3");
                    if (extra < 0 || extra > 65535) throw new Error("Fletcher tile extra must be between 0 and 65535");
                    world.setArrow(x, y, type, rotation, flip, extra);
                }
                """);
        if (usesSignalRead)
            Line("""
                function __getTileSignal(x, y) {
                    const signal = world.getSignal(x, y);
                    return signal == null ? { item0: false, item1: 0 } : { item0: true, item1: signal };
                }
                """);
    }
}
