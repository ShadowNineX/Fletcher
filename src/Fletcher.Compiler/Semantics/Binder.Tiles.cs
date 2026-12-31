using Fletcher.Compiler.IR;
using Fletcher.Compiler.Syntax;

namespace Fletcher.Compiler.Semantics;

internal sealed partial class Binder
{
    private BoundExpression? BindTileCall(string name, bool hasTypeArguments, BoundExpression[] arguments, CallExpressionSyntax syntax)
    {
        HostOperation? operation = name switch
        {
            "getTile" => HostOperation.GetTile,
            "setTile" => HostOperation.SetTile,
            "removeTile" => HostOperation.RemoveTile,
            "getSignal" => HostOperation.GetSignal,
            "setSignal" => HostOperation.SetSignal,
            _ => null
        };
        if (operation is not { } kind)
            return null;

        DataType[] parameters = kind switch
        {
            HostOperation.SetTile => [DataType.Int, DataType.Int, DataType.Int, DataType.Int, DataType.Bit, DataType.Int],
            HostOperation.SetSignal => [DataType.Int, DataType.Int, DataType.Int],
            _ => [DataType.Int, DataType.Int]
        };
        if (hasTypeArguments || arguments.Length != parameters.Length)
        {
            var signature = kind switch
            {
                HostOperation.SetTile => "x, y, tile type, rotation, flip, and extra",
                HostOperation.SetSignal => "x, y, and a raw signal value",
                _ => "x and y coordinates"
            };
            return BadExpression(syntax, $"{name}() takes {signature} and no type arguments.");
        }

        var result = kind switch
        {
            HostOperation.GetTile => ResultList([DataType.Bit, DataType.Int, DataType.Int, DataType.Bit, DataType.Int, DataType.Int]),
            HostOperation.GetSignal => ResultList([DataType.Bit, DataType.Int]),
            _ => DataType.Void
        };
        return new BoundHostCall(kind, result, CoerceArguments(arguments, parameters, syntax));
    }
}
