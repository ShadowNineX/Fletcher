using Fletcher.Compiler.IR;
using Fletcher.Compiler.Maps;
using Fletcher.Compiler.Syntax;

namespace Fletcher.Compiler.Semantics;

internal sealed partial class Binder
{
    private readonly HashSet<MacroDeclarationSyntax> activeMacros = [];

    private void ValidateMacroParameters(MacroDeclarationSyntax macro)
    {
        HashSet<string> names = [with(StringComparer.Ordinal)];
        foreach (var parameter in macro.Parameters)
        {
            if (parameter.Name == "_" || !names.Add(parameter.Name))
                Error(parameter, $"Invalid or duplicate macro parameter '{parameter.Name}'.");
        }
    }

    private void BindPlacement(MapMemberSyntax member, Scope scope, List<Tile> tiles)
    {
        cancellationToken.ThrowIfCancellationRequested();
        if (member is PlaceDeclarationSyntax placement)
        {
            if (BindTile(placement, scope) is { } tile)
                tiles.Add(tile);
            return;
        }

        if (member is LayoutForSyntax loop)
        {
            var count = RequireConstant(BindAs(loop.Count, scope, noTypeArguments, DataType.Int), loop.Count);
            if (count?.Value is not int length)
                return;
            if (length < 0)
            {
                Error(loop.Count, "A layout range requires a nonnegative integer count.");
                return;
            }

            // Empty layouts remain empty regardless of their repeat count.
            // This avoids spending host time walking enormous nested loops.
            if (loop.IndexName != "_" && IsEmptyLayout(loop.Members))
                return;

            for (var index = 0; index < length; index++)
            {
                var locals = new Scope(scope);
                var variable = NewVariable(loop.IndexName, DataType.Int, SymbolKind.Constant);
                if (!Declare(locals, variable, loop))
                    return;
                localConstants.Add(variable, new BoundLiteral(DataType.Int, index));
                try
                {
                    var diagnosticsBefore = diagnostics.Count;
                    foreach (var nested in loop.Members)
                    {
                        BindPlacement(nested, locals, tiles);
                        if (diagnostics.Count > diagnosticsBefore)
                            return;
                    }
                }
                finally
                {
                    localConstants.Remove(variable);
                }
            }
            return;
        }

        if (member is LayoutIfSyntax conditional)
        {
            var condition = RequireConstant(BindAs(conditional.Condition, scope, noTypeArguments, DataType.Bit), conditional.Condition);
            if (condition?.Value is not bool value)
                return;
            foreach (var nested in value ? conditional.Then : conditional.Else)
                BindPlacement(nested, scope, tiles);
            return;
        }

        var expansion = (MacroExpansionSyntax)member;
        if (LookupKey(expansion.Name, expansion) is not { } key)
            return;
        if (!macroDeclarations.TryGetValue(key, out var macro))
        {
            Error(expansion, $"Unknown macro '{expansion.Name}'.");
            return;
        }
        if (macro.Parameters.Length != expansion.Arguments.Length)
        {
            Error(expansion, $"Macro '{expansion.Name}' expects {macro.Parameters.Length} arguments, got {expansion.Arguments.Length}.");
            return;
        }
        if (!activeMacros.Add(macro))
        {
            Error(expansion, $"Macro '{expansion.Name}' is recursive.");
            return;
        }

        // Arguments are resolved at the use site. The body sees its own file
        // and parameters, with no access to the caller's local names.
        var parameters = new Scope();
        try
        {
            for (var i = 0; i < macro.Parameters.Length; i++)
            {
                var parameter = macro.Parameters[i];
                var argument = expansion.Arguments[i];
                var type = ResolveType(parameter.Type, noTypeArguments);
                var value = RequireConstant(BindAs(argument, scope, noTypeArguments, type), argument, allowArray: true);
                if (value is null)
                    return;
                var symbol = NewVariable(parameter.Name, type, SymbolKind.Constant);
                if (!parameters.Variables.TryAdd(symbol.Name, symbol))
                    return;
                localConstants.Add(symbol, value with { IsUntyped = false });
            }
            var diagnosticsBefore = diagnostics.Count;
            foreach (var nested in macro.Members)
            {
                BindPlacement(nested, parameters, tiles);
                if (diagnostics.Count > diagnosticsBefore)
                    return;
            }
        }
        finally
        {
            foreach (var symbol in parameters.Variables.Values)
                localConstants.Remove(symbol);
            activeMacros.Remove(macro);
        }
    }

    // Elide only bodies whose control expressions need no name or type checking.
    private static bool IsEmptyLayout(IEnumerable<MapMemberSyntax> members)
    {
        foreach (var member in members)
        {
            var empty = member switch
            {
                LayoutForSyntax { Count: IntegerLiteralExpressionSyntax count } loop
                    when TryParseIntegerLiteral(count.Text, out var length) && length <= int.MaxValue =>
                        length == 0 || loop.IndexName != "_" && IsEmptyLayout(loop.Members),
                LayoutIfSyntax { Condition: BooleanLiteralExpressionSyntax condition } choice =>
                    IsEmptyLayout(condition.Value ? choice.Then : choice.Else),
                _ => false
            };
            if (!empty)
                return false;
        }
        return true;
    }
}
