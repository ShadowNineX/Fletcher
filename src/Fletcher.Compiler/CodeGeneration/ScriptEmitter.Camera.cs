using Fletcher.Compiler.IR;

namespace Fletcher.Compiler.CodeGeneration;

internal sealed partial class ScriptEmitter
{
    public static string EmitStartupCamera(StartupCamera camera)
    {
        var bounds = FormattableString.Invariant($"{camera.Left}, {camera.Top}, {camera.Right}, {camera.Bottom}");
        var action = camera.Zoom is int zoom
            ? FocusAndZoom(FormattableString.Invariant($"{bounds}, {zoom}"))
            : $"game.focusCamera({bounds})";
        return $"onStart(() => {action});";
    }

    private string EmitCameraCall(BoundHostCall call)
    {
        string name = call.Operation == HostOperation.FocusCamera ? "focusCamera" : "zoomCamera";
        var arguments = new string[call.Arguments.Length];
        for (var index = 0; index < arguments.Length; index++)
            arguments[index] = Expr(call.Arguments[index]);

        var values = string.Join(", ", arguments);
        if (testLocation is not null)
            return $"__noGame({Quote(name + "()")}, {values})";

        if (call.Operation == HostOperation.FocusCamera && arguments.Length == 5)
        {
            // The game can complete framing asynchronously. Capture the typed
            // arguments now and zoom after framing without suspending this tick.
            return FocusAndZoom(values);
        }

        return $"game.{name}({values})";
    }

    private static string FocusAndZoom(string values) =>
        "(async (left, top, right, bottom, scale) => { " +
        "await game.focusCamera(left, top, right, bottom); await game.zoomCamera(scale); " +
        $"}})({values})";
}
