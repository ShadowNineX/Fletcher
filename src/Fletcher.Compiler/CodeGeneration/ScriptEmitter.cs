using System.Globalization;
using System.Text;
using System.Text.Json;
using Fletcher.Compiler.IR;
using Fletcher.Compiler.Maps;
using Fletcher.Compiler.Syntax;

namespace Fletcher.Compiler.CodeGeneration;

internal sealed partial class ScriptEmitter(IrProgram program, bool splitTables = false)
{
    private const string EvenFrame = "__fletcherEven";
    private const string OddFrame = "__fletcherOdd";
    private readonly StringBuilder text = new();
    private readonly Dictionary<DataType, string> copiers = [];
    private readonly List<string> copierDeclarations = [];
    private readonly HashSet<DataType> structsWithCustomFieldOrder = [];
    private readonly HashSet<Function> directSlicedFunctions = [];
    private readonly HashSet<Function> ownedResults = [];
    private readonly HashSet<(Function Function, string Field)> ownedResultFields = [];
    private int nextTemporary;
    private bool sliced;
    private Func<TextSpan, string>? testLocation;
    public bool UsesMouse { get; private set; }
    public bool UsesPixelIndices { get; private set; }

    private void EmitRuntimeCore()
    {
        if (sliced)
            Line("let $b;");
        Line("""
            const { imul: __imul, floor: __floor, min: __min, max: __max } = Math;
            function __index(i, size) {
                if (i < 0 || i >= size) throw new Error("Fletcher index out of bounds: " + i);
                return i;
            }
            function __div(a, b) {
                if (b === 0) throw new Error("Fletcher division by zero");
                return a / b;
            }
            function __rem(a, b) {
                if (b === 0) throw new Error("Fletcher division by zero");
                return a % b;
            }
            """);
    }

    // A checkpoint suspended at the slice boundary uses a slot after resumption.
    private void EmitWorkStep()
    {
        if (sliced)
            Line("if ($b === 0) yield; --$b;");
    }

    public string EmitController(
        IReadOnlyList<Binding> bindings,
        IReadOnlyDictionary<Variable, Position[]> samples,
        IReadOnlyList<Variable> exports,
        IReadOnlyList<BufferedKeyGroup> keyGroups)
    {
        sliced = program.Screen?.IsSliced == true;
        if (!HasHostWork)
            Line("const __p = [];");
        EmitRuntimeCore();
        Line("function __read(x, y) { return world.getSignal(x, y) > 0; }");
        Function[] reachable = [.. ReachableFunctions(bindings)];
        AnalyzeIndexBounds(reachable.Select(function => function.Body).Append(program.Tick).Append(program.HostTick));
        TrackStructFieldOrder(reachable.SelectMany(function => BoundTree.StructLiterals(function.Body))
            .Concat(BoundTree.StructLiterals(program.Tick))
            .Concat(BoundTree.StructLiterals(program.HostTick))
            .Concat(bindings.SelectMany(binding => BoundTree.StructLiterals(binding.Value)))
            .Concat(program.Registers.SelectMany(register => BoundTree.StructLiterals(register.Initial))));
        AnalyzeOwnedResults(reachable);
        var dispatches = reachable.SelectMany(function => BoundTree.Dispatches(function.Body))
            .Concat(BoundTree.Dispatches(program.Tick))
            .Concat(BoundTree.Dispatches(program.HostTick))
            .Concat(bindings.SelectMany(binding => BoundTree.Dispatches(binding.Value))).ToArray();
        if (sliced)
        {
            AnalyzeOwnedArguments(reachable);
            AnalyzeDeferredArrays(program.Tick);
            AnalyzeDeferredArrays(program.HostTick);
            foreach (var function in reachable)
            {
                AnalyzeDeferredArrays(function.Body);
                if (!BoundTree.HasLoopOrCall(function.Body) && CachedFileReadValue(function) is null)
                    directSlicedFunctions.Add(function);
            }
            AnalyzeDirectDispatch(dispatches);
        }
        UsesMouse = BoundTree.UsesMouse(program.Tick) || bindings.Any(binding => BoundTree.UsesMouse(binding.Value)) ||
            Array.Exists(reachable, function => BoundTree.UsesMouse(function.Body));
        UsesPixelIndices = BoundTree.UsesPixelIndices(program.Tick) || bindings.Any(binding => BoundTree.UsesPixelIndices(binding.Value)) ||
            Array.Exists(reachable, function => BoundTree.UsesPixelIndices(function.Body));
        if (UsesMouse)
        {
            Line("""
                let __mouseX = -1, __mouseY = -1;
                onPlayerMouseMove((x, y) => {
                    __mouseX = __min(1024, __max(0, (x * 1024) | 0));
                    __mouseY = __min(1024, __max(0, (y * 1024) | 0));
                });
                """);
        }
        if (program.Screen is { } screen)
            EmitScreen(screen);
        foreach (var function in reachable)
            EmitFunction(function);

        EmitMethodDispatch(dispatches);
        if (sliced)
        {
            EmitSlicedController(bindings, samples, exports, keyGroups);
            EmitSupportCode();
            return text.ToString();
        }
        Line("always(() => {");
        if (splitTables)
            Line("if (!__prepareTables()) return;");
        if (program.Screen is { IsSolid: true })
        {
            Line("__pixels.fill(__background);");
            if (program.Screen.UsesRgbPalette)
                Line("__hasRgbPalette = false;");
            if (UsesPixelIndices)
                Line("__pixelIndices.fill(0);");
        }
        if (program.Screen is { Hold: true })
            Line("__drawn = false;");
        var initial = string.Join(", ", program.Registers.Select(register => Copy(register.Initial)));
        Line($"const __registers = state.reg ?? [{initial}];");
        Line("const __next = __registers.slice();");
        for (var i = 0; i < program.Registers.Count; i++)
            Line($"{Name(program.Registers[i].Symbol)} = __registers[{i}];");
        foreach (var (symbol, positions) in samples.OrderBy(pair => pair.Key.Id))
            Line($"{Name(symbol)} = {Read(symbol.Type, positions)};");
        foreach (var binding in bindings)
            Line($"{Name(binding.Symbol)} = {Expr(binding.Value)};");
        if (program.Tick is { } tick)
            EmitStatements(tick);
        if (program.Screen is { IsSolid: true })
            Line("__present();");
        Line("state.reg = __next;");
        var published = PublishedFrame(bindings.Where(binding => binding.Published));
        if (exports.Count > 0 || published is not null)
        {
            Line("const __t = world.getTick();");
            PublishFrame("__t", $"[{string.Join(", ", exports.Select(Name))}]", published);
        }
        Line("});");
        EmitSupportCode();
        return text.ToString();
    }

    private bool HasHostWork => program.HostTick is not null || program.Bindings.Any(binding => binding.HostPublished);

    private string? PublishedFrame(IEnumerable<Binding> bindings)
    {
        string[] fields = [.. bindings.Select(binding =>
            $"[{Quote(binding.Symbol.Name)}]: {Copy(new BoundVariable(binding.Symbol))}")];
        return fields.Length == 0 ? null : $"{{ {string.Join(", ", fields)} }}";
    }

    private void PublishFrame(string tick, string values, string? published)
    {
        var names = published is null ? "" : $", p: {published}";
        Line($"const __frame = {{ t: {tick}, v: {values}{names} }};");
        Line($"if ({tick} % 2 === 0) globalState.{EvenFrame} = __frame;");
        Line($"else globalState.{OddFrame} = __frame;");
    }

    private void EmitMethodDispatch(IEnumerable<BoundDispatch> calls)
    {
        var hasDirectMethods = sliced && DispatchedMethods().Any(directSlicedFunctions.Contains);
        Line("const __methods = {");
        foreach (var (type, tag) in program.TypeTags.OrderBy(pair => pair.Value))
        {
            var implementations = program.Methods.TryGetValue(type, out var methods)
                ? string.Join(", ", methods.Select(pair => $"[{Quote(pair.Key)}]: {MethodTarget(pair.Value)}"))
                : "";
            Line($"{tag}: {{ {implementations} }},");
        }
        Line("};");
        // Each call site knows its argument count. The positional wrappers
        // avoid building and spreading an argument array for every dispatch.
        foreach (var arity in calls.Where(call => !directDispatchLocals.ContainsKey(call))
            .Select(call => call.Arguments.Length).Distinct().Order())
        {
            var arguments = string.Concat(Enumerable.Range(0, arity).Select(index => $", arg{index}"));
            Line($"{(sliced ? "function*" : "function")} __dispatch{arity}(receiver, method{arguments}) {{");
            Line("""if (receiver === null) throw new Error("Fletcher call on an uninitialized interface");""");
            if (hasDirectMethods)
            {
                Line("const target = __methods[receiver.t][method];");
                // The receiver and arguments are already evaluated when this slot is checked.
                Line("""if (typeof target === "function") {""");
                Line("if ($b === 0) yield;");
                Line($"return target(receiver.v{arguments});");
                Line("}");
                Line($"return yield* target.generator(receiver.v{arguments});");
            }
            else
                Line($"{(sliced ? "return yield*" : "return")} __methods[receiver.t][method](receiver.v{arguments});");
            Line("}");
        }
        if (directDispatchLocals.Count > 0)
            Line("""function __uninitializedInterface() { throw new Error("Fletcher call on an uninitialized interface"); }""");

        string MethodTarget(Function target) => hasDirectMethods && !directSlicedFunctions.Contains(target)
            ? $"{{ generator: __f{target.Id} }}"
            : $"__f{target.Id}";
    }

    private IEnumerable<Function> DispatchedMethods() =>
        program.TypeTags.Keys.Where(program.Methods.ContainsKey).SelectMany(type => program.Methods[type].Values);

    private IEnumerable<Function> ReachableFunctions(IReadOnlyList<Binding> bindings)
    {
        Stack<Function> work = [with(BoundTree.Calls(program.Tick).Concat(BoundTree.Calls(program.HostTick))
            .Concat(bindings.SelectMany(binding => BoundTree.Calls(binding.Value)))
            .Concat(DispatchedMethods())
            .Concat(program.Tests.SelectMany(test => BoundTree.Calls(test.Body))))];
        HashSet<Function> reachable = [];
        while (work.TryPop(out var function))
        {
            if (!reachable.Add(function))
                continue;
            foreach (var callee in BoundTree.Calls(function.Body))
                work.Push(callee);
        }
        return reachable.OrderBy(function => function.Id);
    }

    public static string EmitDriver(int exportIndex, int lane, bool vector) =>
        $$"""
        const {x, y} = getPosition();
        always(() => {
            const t = world.getTick() - 1;
            const f = t < 0 ? null : t % 2 === 0 ? globalState.{{EvenFrame}} : globalState.{{OddFrame}};
            const v = f?.t === t ? f.v[{{exportIndex}}] : 0;
            world.setSignal(x, y, {{(vector ? $"(v >>> {lane}) & 1" : "v ? 1 : 0")}});
        });
        """;

    internal readonly record struct OutputLane(Position Position, int ExportIndex, int Lane, bool IsVector);

    public static string EmitDriverBatch(OutputLane[] lanes)
    {
        var script = new StringBuilder().AppendLine($$"""
            always(() => {
                const t = world.getTick() - 1;
                const f = t < 0 ? null : t % 2 === 0 ? globalState.{{EvenFrame}} : globalState.{{OddFrame}};
                const values = f?.t === t ? f.v : null;
            """);
        foreach (var output in lanes.GroupBy(lane => lane.ExportIndex))
        {
            var value = $"v{output.Key}";
            script.AppendLine($"    const {value} = values?.[{output.Key}] ?? 0;");
            foreach (var lane in output)
            {
                var signal = lane.IsVector ? $"({value} >>> {lane.Lane}) & 1" : $"{value} ? 1 : 0";
                script.AppendLine($"    world.setSignal({lane.Position.X}, {lane.Position.Y}, {signal});");
            }
        }
        return script.Append("});").ToString();
    }

    private static string Read(DataType type, Position[] positions)
    {
        if (type.Shape.Kind == TypeKind.Bit)
            return $"__read({positions[0].X}, {positions[0].Y})";
        var bits = positions.Select((position, index) => $"(__read({position.X}, {position.Y}) << {index})");
        return $"(({string.Join(" | ", bits)}) >>> 0)";
    }

    private void EmitFunction(Function function)
    {
        Variable[] parameters = function.Receiver is { } receiver ? [receiver, .. function.Parameters] : function.Parameters;
        var names = parameters.Select(Name);
        var movable = movableParameters.GetValueOrDefault(function);
        if (movable != 0)
            names = names.Append("__ownedArguments");
        var direct = directSlicedFunctions.Contains(function);
        Line($"function{(sliced && !direct ? "*" : "")} __f{function.Id}({string.Join(", ", names)}) {{");
        EmitDirectDispatchLocals(BoundTree.Dispatches(function.Body));
        if (!sliced || !TryEmitCachedFileRead(function))
        {
            if (direct)
                Line("--$b;");
            else
                EmitWorkStep();
            foreach (var parameter in CopiedParameters(function))
            {
                var copy = $"{Name(parameter)} = {Copy(parameter.Type, Name(parameter))};";
                var index = Array.IndexOf(parameters, parameter);
                var flag = index < 31 ? 1 << index : 0;
                Line((movable & flag) != 0 ? $"if (!(__ownedArguments & {flag})) {copy}" : copy);
            }
            if (function.Body is { } body)
                EmitStatements(body);
        }
        Line("}");
    }

    private void EmitStatements(BoundBlock block)
    {
        foreach (var statement in block.Statements)
            EmitStatement(statement);
    }

    private void EmitStatement(BoundStatement statement)
    {
        switch (statement)
        {
            case BoundBlock block:
                Line("{");
                EmitStatements(block);
                Line("}");
                break;
            case BoundLocals { ResultSource: null, Symbols: [{ } local] } single:
                var initial = single.IsNew[0] && deferredArrays.ContainsKey(local) ? "null" : Copy(single.Values[0]);
                Line($"{(single.IsNew[0] ? "let " : "")}{Name(local)} = {initial};");
                break;
            case BoundLocals locals:
            {
                EmitResultSource(locals.ResultSource);
                var names = locals.Values.Select(value => Temporary(CopyResultValue(value, locals.ResultSource))).ToArray();
                for (var i = 0; i < names.Length; i++)
                {
                    if (locals.Symbols[i] is { } local)
                        Line($"{(locals.IsNew[i] ? "let " : "")}{Name(local)} = {names[i]};");
                }
                break;
            }
            case BoundAssignment { ResultSource: null, Targets: [{ } target] } single
                when target is BoundVariable or BoundMember or BoundIndex { Receiver.Type.Shape.Kind: TypeKind.Array }:
                // JavaScript resolves the destination before evaluating the
                // RHS and retains that reference if the RHS suspends.
                Line($"{(target is BoundVariable variable ? Name(variable.Symbol) : Expr(target))} = {Copy(single.Values[0])};");
                break;
            case BoundAssignment assignment:
            {
                var targets = assignment.Targets.Select(target => target is null ? null : Capture(target)).ToArray();
                EmitResultSource(assignment.ResultSource);
                var values = assignment.Values.Select(value => Temporary(CopyResultValue(value, assignment.ResultSource))).ToArray();
                for (var i = 0; i < values.Length; i++)
                    targets[i]?.Assign(values[i]);
                break;
            }
            case BoundIf conditional:
                Line($"if ({Expr(conditional.Condition)}) {{");
                EmitStatements(conditional.Then);
                if (conditional.Else is { } otherwise)
                {
                    Line("} else {");
                    EmitStatement(otherwise);
                }
                Line("}");
                break;
            case BoundSwitch selection:
                Line($"switch ({Expr(selection.Selector)}) {{");
                foreach (var clause in selection.Cases)
                {
                    foreach (var value in clause.Values)
                        Line($"case {Expr(value)}:");
                    EmitCaseBody(clause.Body);
                }
                if (selection.Default is { } otherwiseClause)
                {
                    Line("default:");
                    EmitCaseBody(otherwiseClause);
                }
                Line("}");
                break;
            case BoundRange loop:
            {
                var kind = loop.Collection.Type.Shape.Kind;
                if (kind == TypeKind.String)
                {
                    // Strings are immutable, so unlike arrays they do not need a snapshot.
                    // for...of yields Unicode code points, matching Fletcher string ranges
                    // without allocating Array.from(source) for every loop.
                    var stringCollection = Temporary(Expr(loop.Collection));
                    var stringSourceIndex = loop.Index is { } stringIndexVariable ? Name(stringIndexVariable) : null;
                    var stringControl = stringSourceIndex is null ? null : $"__t{nextTemporary++}";
                    var stringElement = $"__t{nextTemporary++}";
                    Line(stringControl is null ? $"for (const {stringElement} of {stringCollection}) {{" :
                        $"let {stringControl} = 0; for (const {stringElement} of {stringCollection}) {{");
                    EmitWorkStep();
                    if (stringSourceIndex is not null)
                        Line($"let {stringSourceIndex} = {stringControl}++;");
                    if (loop.Value is { } stringValue)
                        Line($"let {Name(stringValue)} = {stringElement};");
                    EmitStatements(loop.Body);
                    Line("}");
                    break;
                }

                var collection = Temporary(Copy(loop.Collection));
                var length = kind switch
                {
                    TypeKind.Int => collection,
                    TypeKind.Bytes => FileSize(collection),
                    _ => $"{collection}.length"
                };
                var sourceIndex = loop.Index is { } indexVariable ? Name(indexVariable) : null;
                var index = loop.Index is { } induction && !indexWrites.ContainsKey(induction)
                    ? Name(induction) : $"__t{nextTemporary++}";
                Line($"for (let {index} = 0; {index} < {length}; {index}++) {{");
                EmitWorkStep();
                if (sourceIndex is not null && sourceIndex != index)
                    Line($"let {sourceIndex} = {index};");
                if (loop.Value is { } value)
                {
                    var element = kind == TypeKind.Bytes ? FileByte(collection, index) : Copy(value.Type, $"{collection}[{index}]");
                    Line($"let {Name(value)} = {element};");
                }
                EmitStatements(loop.Body);
                Line("}");
                break;
            }
            case BoundReturn { Value: { } value }:
                Line($"return {Expr(value)};");
                break;
            case BoundReturn:
                Line("return;");
                break;
            case BoundNext next:
                var registerIndex = program.Registers.Select(register => register.Symbol).ToList().IndexOf(next.Register);
                Line($"__next[{registerIndex}] = {Copy(next.Value)};");
                break;
            case BoundAssertion assertion:
                EmitAssertion(assertion);
                break;
            case BoundEffect { Kind: EffectKind.Log } effect:
            {
                var logged = effect.Arguments.Select(argument =>
                {
                    if (argument.Type.Shape.Kind == TypeKind.Bytes)
                        return $"(\"bytes(\" + {FileSize(Expr(argument))} + \")\")";
                    return sliced ? Copy(argument) : Expr(argument);
                });
                var values = string.Join(", ", logged);
                Line(sliced ? $"__logs.push([{values}]);" : $"log({values});");
                break;
            }
            case BoundEffect { Kind: EffectKind.Pixel } effect:
                Line($"__pixel({string.Join(", ", effect.Arguments.Select(Expr))});");
                break;
            case BoundEffect { Kind: EffectKind.ScreenPalette } effect:
                var colors = Expr(effect.Arguments[0]);
                Line(program.Screen is { UsesRgbPalette: false } ? $"{colors};" : $"__screenPalette({colors});");
                break;
            case BoundEffect { Kind: EffectKind.PreserveScreen } effect:
                Line($"__preserveScreen({string.Join(", ", effect.Arguments.Select(Expr))});");
                break;
            case BoundEffect { Kind: EffectKind.RevealScreen } effect:
                Line($"__revealScreen({string.Join(", ", effect.Arguments.Select(Expr))});");
                break;
            case BoundEffect { Kind: EffectKind.Discard } effect:
                Line($"{Expr(effect.Arguments[0])};");
                break;
            case BoundEffect effect:
                throw new InvalidOperationException($"Unexpected Fletcher effect '{effect.Kind}'.");
        }
    }

    private void EmitResultSource(BoundResultSource? source)
    {
        if (source is not null)
            Line($"const {Name(source.Temporary)} = {Expr(source.Call)};");
    }

    private void EmitCaseBody(BoundBlock body)
    {
        Line("{");
        EmitStatements(body);
        Line("break;");
        Line("}");
    }

    private sealed record AssignmentTarget(string Expression, Action<string> Assign);

    private AssignmentTarget Capture(BoundExpression target)
    {
        switch (target)
        {
            case BoundVariable variable:
                return At(Name(variable.Symbol));
            case BoundMember member:
                return At($"{Temporary(Expr(member.Receiver))}[{Quote(member.Name)}]");
            case BoundIndex index:
                if (index.Receiver.Type.Shape.Kind == TypeKind.Bits)
                {
                    var container = Capture(index.Receiver);
                    var bit = Temporary(IndexOffset(index.Index, index.Receiver.Type.Width));
                    return new AssignmentTarget($"(({container.Expression} >>> {bit}) & 1) !== 0",
                        value => container.Assign($"(({container.Expression} & ~(1 << {bit})) | (({value} ? 1 : 0) << {bit})) >>> 0"));
                }
                var array = Temporary(Expr(index.Receiver));
                var offset = Temporary(IndexOffset(index.Index, index.Receiver.Type.Shape.Size));
                return At($"{array}[{offset}]");
            default:
                throw new InvalidOperationException("Unexpected assignment target.");
        }

        AssignmentTarget At(string expression) => new(expression, value => Line($"{expression} = {value};"));
    }

    private string Expr(BoundExpression expression) => expression switch
    {
        BoundLiteral { Value: ImportedFile file } => FileReference(file),
        BoundSharedBytes shared => SharedFileReference(shared.Key),
        BoundLiteral { Value: ConstantArray array } => TableReference(array),
        BoundLiteral literal => Literal(literal.Value),
        BoundVariable variable => ReadVariable(variable.Symbol),
        BoundCurrentTick => sliced ? "(__logicalTick | 0)" : "(world.getTick() | 0)",
        BoundHostTimeMillis => "(Date.now() | 0)",
        BoundMousePosition mouse => MousePosition(mouse.Horizontal),
        BoundPixelIndexAt sample => $"__pixelIndexAt({Expr(sample.X)}, {Expr(sample.Y)})",
        BoundCaptureScreen capture => $"__captureScreen({Expr(capture.Previous)})",
        BoundSameFile same => $"({Expr(same.Left)} === {Expr(same.Right)})",
        BoundHostCall { Operation: HostOperation.FocusCamera or HostOperation.ZoomCamera } camera => EmitCameraCall(camera),
        BoundHostCall tile => EmitTileCall(tile),
        BoundUnary unary => Unary(unary),
        BoundBinary binary => Binary(binary),
        BoundConversion { InterfaceTag: int tag } conversion =>
            $"Object.freeze({{ t: {tag}, v: {Copy(conversion.Operand)} }})",
        BoundConversion conversion => Normalize(conversion.Type, Expr(conversion.Operand)),
        BoundCall call => CallFunction(call),
        BoundDispatch call => CallDispatch(call),
        BoundMember member => $"({Expr(member.Receiver)})[{Quote(member.Name)}]",
        BoundIndex index when index.Receiver.Type.Shape.Kind == TypeKind.Bits =>
            $"((({Expr(index.Receiver)} >>> {IndexOffset(index.Index, index.Receiver.Type.Width)}) & 1) !== 0)",
        BoundIndex index when index.Receiver.Type.Shape.Kind == TypeKind.Bytes => FileByte(Expr(index.Receiver), Expr(index.Index)),
        BoundIndex index => $"({Expr(index.Receiver)})[{IndexOffset(index.Index, index.Receiver.Type.Shape.Size)}]",
        BoundByteLength length => FileSize(Expr(length.Receiver)),
        BoundCodePoint codePoint => $"({Expr(codePoint.Text)}.codePointAt(0) ?? -1)",
        BoundStruct structure => StructLiteral(structure, snapshot: false),
        BoundArray array => ArrayLiteral(array, snapshot: false)
    };

    private string IndexOffset(BoundExpression offset, int size)
    {
        var index = Expr(offset);
        // Fixed arrays and vectors can use a direct read whenever the entire
        // index range fits. Imported bytes still have their own size checks.
        return IndexBounds(offset) is { Min: >= 0 } bounds && bounds.Max < size
            ? index : $"__index({index}, {size})";
    }

    private string CallFunction(BoundCall call)
    {
        var callee = $"__f{call.Function.Id}";
        var arguments = WithReceiver(call.Receiver, call.Arguments).Select(Expr);
        var owned = ownedCallArguments.GetValueOrDefault(call);
        if (!directSlicedFunctions.Contains(call.Function))
            return Call(callee, owned == 0 ? arguments : arguments.Append(owned.ToString(CultureInfo.InvariantCulture)));

        // The unused final argument puts the entry checkpoint after the real
        // arguments, even if a nested call consumes the last slot in the slice.
        var checkpoint = movableParameters.ContainsKey(call.Function)
            ? $"(($b === 0 ? (yield) : 0), {owned})"
            : "($b === 0 ? (yield) : 0)";
        return $"{callee}({string.Join(", ", arguments.Append(checkpoint))})";
    }

    private string Call(string callee, IEnumerable<string> arguments)
    {
        var invocation = $"{callee}({string.Join(", ", arguments)})";
        return sliced ? $"(yield* {invocation})" : invocation;
    }

    private string Unary(BoundUnary unary)
    {
        var result = $"({OperatorText.Symbol(unary.Operator)}({Expr(unary.Operand)}))";
        return unary.Operator == UnaryOperator.BitwiseNot && unary.Type.Shape.Kind == TypeKind.Int
            ? result : Normalize(unary.Type, result);
    }

    private string Binary(BoundBinary binary)
    {
        var left = Expr(binary.Left);
        var right = Expr(binary.Right);
        if (binary.Left.Type.Shape.Kind == TypeKind.Bit)
            return binary.Operator switch
            {
                BinaryOperator.BitwiseAnd => $"Boolean(({left}) & ({right}))",
                BinaryOperator.BitwiseOr => $"Boolean(({left}) | ({right}))",
                BinaryOperator.LogicalAnd => $"(({left}) && ({right}))",
                BinaryOperator.LogicalOr => $"(({left}) || ({right}))",
                BinaryOperator.BitwiseXor => $"(({left}) !== ({right}))",
                BinaryOperator.Equal => $"(({left}) === ({right}))",
                BinaryOperator.NotEqual => $"(({left}) !== ({right}))",
                _ => throw new InvalidOperationException($"Unexpected bit operator '{binary.Operator}'.")
            };

        var result = binary.Operator switch
        {
            BinaryOperator.Equal => $"(({left}) === ({right}))",
            BinaryOperator.NotEqual => $"(({left}) !== ({right}))",
            BinaryOperator.Multiply => $"__imul({left}, {right})",
            BinaryOperator.Divide or BinaryOperator.Remainder when binary.Right is BoundLiteral { Value: int and not 0 or uint and not 0u }
                => $"(({left}) {OperatorText.Symbol(binary.Operator)} ({right}))",
            BinaryOperator.Divide => $"__div({left}, {right})",
            BinaryOperator.Remainder => $"__rem({left}, {right})",
            BinaryOperator.ShiftRight when binary.Left.Type.Shape.Kind == TypeKind.Bits => $"(({left}) >>> ({right}))",
            BinaryOperator.Add or BinaryOperator.Subtract or BinaryOperator.ShiftLeft or BinaryOperator.ShiftRight or
                BinaryOperator.BitwiseAnd or BinaryOperator.BitwiseOr or BinaryOperator.BitwiseXor or
                BinaryOperator.LessThan or BinaryOperator.LessThanOrEqual or BinaryOperator.GreaterThan or BinaryOperator.GreaterThanOrEqual
                => $"(({left}) {OperatorText.Symbol(binary.Operator)} ({right}))",
            _ => throw new InvalidOperationException($"Unexpected script operator '{binary.Operator}'.")
        };
        // JavaScript bitwise operators and imul already return signed
        // 32-bit results. The normalization on division truncates the
        // quotient toward zero. Unsigned right shifts and narrow bitwise
        // operations already stay within their Fletcher operand width.
        return (binary.Type.Shape.Kind, binary.Operator) switch
        {
            (TypeKind.Int, BinaryOperator.Multiply or BinaryOperator.ShiftLeft or BinaryOperator.ShiftRight or
                BinaryOperator.BitwiseAnd or BinaryOperator.BitwiseOr or BinaryOperator.BitwiseXor) => result,
            (TypeKind.Bits, BinaryOperator.ShiftRight) => result,
            (TypeKind.Bits, BinaryOperator.BitwiseAnd or BinaryOperator.BitwiseOr or BinaryOperator.BitwiseXor)
                when binary.Type.Width < 32 => result,
            _ => Normalize(binary.Type, result)
        };
    }

    private static string Normalize(DataType type, string expression) => type.Shape.Kind switch
    {
        TypeKind.Int => $"(({expression}) | 0)",
        TypeKind.Bits when type.Width == 32 => $"(({expression}) >>> 0)",
        TypeKind.Bits => $"(({expression}) & {(1u << type.Width) - 1})",
        _ => expression
    };

    private static BoundExpression[] WithReceiver(BoundExpression? receiver, BoundExpression[] arguments) =>
        receiver is null ? arguments : [receiver, .. arguments];

    private static string Name(Variable variable) => variable.IsMapValue ? $"__p[{variable.Id}]" : $"v{variable.Id}";

    private static IEnumerable<Variable> CopiedParameters(Function function) =>
        (function.Receiver is { } receiver ? function.Parameters.Prepend(receiver) : function.Parameters)
        .Where(parameter => NeedsCopy(parameter.Type) && BoundTree.WritesThrough(function.Body, parameter));

    private void AnalyzeOwnedResults(IEnumerable<Function> functions)
    {
        foreach (var function in functions.Where(function => NeedsCopy(function.Result) && !function.Result.IsResultList))
        {
            var statements = BoundTree.Statements(function.Body).ToArray();
            var owned = OwnedStorage(function, statements);
            var returns = statements.OfType<BoundReturn>().ToArray();
            if (returns.Length > 0 && Array.TrueForAll(returns, result => result.Value is { } value &&
                (OwnsLiteral(value) || BoundTree.StorageRoot(value) is { } root && owned.Contains(root))))
                ownedResults.Add(function);
        }

        foreach (var function in functions.Where(function => function.Result.IsResultList))
        {
            var statements = BoundTree.Statements(function.Body).ToArray();
            var returns = statements.OfType<BoundReturn>().Select(result => result.Value).ToArray();
            var explicitReturns = returns.OfType<BoundStruct>().ToArray();
            if (explicitReturns.Length == 0 || explicitReturns.Length != returns.Length)
                continue;
            var owned = OwnedStorage(function, statements);
            foreach (var (field, type) in function.Result.Fields)
                if (NeedsCopy(type) && Array.TrueForAll(explicitReturns, result => OwnsResultField(result, field, owned)))
                    ownedResultFields.Add((function, field));
        }
    }

    // Declarations and range elements take snapshots. A parameter has
    // independent storage only if the callee copies it on entry.
    private static HashSet<Variable> OwnedStorage(Function? function, BoundStatement[] statements)
    {
        HashSet<Variable> owned = function is null ? [] : [.. CopiedParameters(function)];
        foreach (var declaration in statements.OfType<BoundLocals>())
            for (var i = 0; i < declaration.Symbols.Length; i++)
                if (declaration.IsNew[i] && declaration.Symbols[i] is { } local)
                    owned.Add(local);
        foreach (var loop in statements.OfType<BoundRange>())
            if (loop.Value is { } element)
                owned.Add(element);
        return owned;
    }

    private bool OwnsResultField(BoundStruct result, string field, HashSet<Variable> owned)
    {
        var value = result.Fields[field];
        if (OwnsLiteral(value) || value is BoundCall call && ownedResults.Contains(call.Function))
            return true;

        // Returning one local twice must still produce two independent values.
        return BoundTree.StorageRoot(value) is { } root && owned.Contains(root) &&
            result.Fields.All(other => other.Key == field || BoundTree.StorageRoot(other.Value) != root);
    }

    private string CopyResultValue(BoundExpression value, BoundResultSource? source)
    {
        if (source is { Call: BoundCall call } && value is BoundMember { Receiver: BoundVariable receiver } member &&
            receiver.Symbol == source.Temporary && ownedResultFields.Contains((call.Function, member.Name)))
            return Expr(value);
        return Copy(value);
    }

    // A returned literal can embed the same array or struct more than once.
    // Only independently constructed components make the whole literal owned.
    private static bool OwnsLiteral(BoundExpression value) => !NeedsCopy(value.Type) || value switch
    {
        BoundStruct structure => structure.Fields.Values.All(OwnsLiteral),
        BoundArray array => Array.TrueForAll(array.Elements, OwnsLiteral),
        _ => false
    };

    // The literal creates its own container. Snapshot each field or element
    // independently: a variable or function result can still refer to mutable storage.
    private string Copy(BoundExpression expression) => expression switch
    {
        BoundStruct structure => StructLiteral(structure, snapshot: true),
        BoundArray array => ArrayLiteral(array, snapshot: true),
        BoundCall call when ownedResults.Contains(call.Function) => Expr(call),
        _ => Copy(expression.Type, Expr(expression))
    };

    private string ArrayLiteral(BoundArray array, bool snapshot)
    {
        // Only repeat scalar literals. Composite elements still need independent
        // storage, and nonliteral expressions must run once for each element.
        if (array.Elements.Length >= 16 && array.Elements[0] is BoundLiteral first && !NeedsCopy(first.Type) &&
            array.Elements.All(element => element is BoundLiteral literal && Equals(literal.Value, first.Value)))
            return $"new Array({array.Elements.Length}).fill({Expr(first)})";
        var elements = snapshot ? array.Elements.Select(Copy) : array.Elements.Select(Expr);
        return $"[{string.Join(", ", elements)}]";
    }

    private string StructLiteral(BoundStruct structure, bool snapshot)
    {
        var fields = structure.Fields.Select(field => $"{StructKey(field.Key)}: {(snapshot ? Copy(field.Value) : Expr(field.Value))}");
        return $"({{ {string.Join(", ", fields)} }})";
    }

    // A computed __proto__ key defines a field instead of setting the object's prototype.
    private static string StructKey(string name) => name == "__proto__" ? "[\"__proto__\"]" : Quote(name);
    // Boxed interfaces already hold a snapshot and can be shared. Only arrays
    // and structs contain mutable storage that belongs to the new value.
    private static bool NeedsCopy(DataType type) => type.Shape.Kind is TypeKind.Array or TypeKind.Struct;
    private string Copy(DataType type, string expression) => NeedsCopy(type) ? $"{Copier(type.Shape)}({expression})" : expression;

    private void TrackStructFieldOrder(IEnumerable<BoundStruct> literals)
    {
        foreach (var literal in literals)
        {
            var shape = literal.Type.Shape;
            if (!literal.Fields.Keys.SequenceEqual(shape.Fields.Keys))
                structsWithCustomFieldOrder.Add(shape);
        }
    }

    private string Copier(DataType shape)
    {
        if (copiers.TryGetValue(shape, out var existing))
            return existing;

        var name = $"__copy{copiers.Count}";
        copiers.Add(shape, name);
        string result;
        if (shape.Kind == TypeKind.Array)
        {
            var element = shape.Element!;
            result = NeedsCopy(element) ? $"v.map({Copier(element.Shape)})" : "v.slice()";
        }
        else if (structsWithCustomFieldOrder.Contains(shape))
        {
            // Spread retains field order, including for a keyed literal.
            var fields = shape.Fields.Where(field => NeedsCopy(field.Value)).Select(field =>
            {
                var key = Quote(field.Key);
                return $", {StructKey(field.Key)}: {Copy(field.Value, $"v[{key}]")}";
            });
            result = $"{{ ...v{string.Concat(fields)} }}";
        }
        else
        {
            var fields = shape.Fields.Select(field =>
            {
                var key = Quote(field.Key);
                return $"{StructKey(field.Key)}: {Copy(field.Value, $"v[{key}]")}";
            });
            result = $"{{ {string.Join(", ", fields)} }}";
        }
        copierDeclarations.Add($"function {name}(v) {{ return {result}; }}");
        return name;
    }

    private static string Quote(string value) => JsonSerializer.Serialize(value);
    private static string Literal(object value) => value switch
    {
        bool bit => bit ? "true" : "false",
        int integer => integer.ToString(CultureInfo.InvariantCulture),
        uint number => number.ToString(CultureInfo.InvariantCulture),
        string str => Quote(str),
        InterfaceLiteral.Null => "null",
        _ => throw new InvalidOperationException("Unexpected Fletcher literal.")
    };

    private string Temporary(string expression)
    {
        var name = $"__t{nextTemporary++}";
        Line($"const {name} = {expression};");
        return name;
    }

    private void Line(string line)
    {
        var atLineStart = true;
        foreach (var character in line)
        {
            if (atLineStart && character is ' ' or '\t')
                continue;
            text.Append(character);
            atLineStart = character == '\n';
        }
        text.Append('\n');
    }
}
