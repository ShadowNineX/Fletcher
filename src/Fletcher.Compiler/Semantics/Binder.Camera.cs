using Fletcher.Compiler.IR;
using Fletcher.Compiler.Syntax;

namespace Fletcher.Compiler.Semantics;

internal sealed partial class Binder
{
    private StartupCamera? BindStartupCamera(CameraDeclarationSyntax camera)
    {
        var scope = new Scope();
        HashSet<string> names = [with(StringComparer.Ordinal)];
        int? left = null, top = null, right = null, bottom = null, zoom = null;
        foreach (var option in camera.Options)
        {
            if (option.Name is not ("left" or "top" or "right" or "bottom" or "zoom"))
            {
                Error(option, $"Unknown camera option '{option.Name}'.");
                continue;
            }
            if (!names.Add(option.Name))
            {
                Error(option, $"Camera option '{option.Name}' is already set.");
                continue;
            }
            var value = RequireConstant(BindAs(option.Value, scope, noTypeArguments, DataType.Int), option.Value);
            if (value?.Value is not int number)
                continue;
            switch (option.Name)
            {
                case "left": left = number; break;
                case "top": top = number; break;
                case "right": right = number; break;
                case "bottom": bottom = number; break;
                case "zoom": zoom = number; break;
            }
        }

        if (!names.Contains("left") || !names.Contains("top") || !names.Contains("right") || !names.Contains("bottom"))
            Error(camera, "A camera block requires left, top, right, and bottom.");

        return left is int x0 && top is int y0 && right is int x1 && bottom is int y1
            ? new StartupCamera(x0, y0, x1, y1, zoom)
            : null;
    }

    private BoundExpression? BindCameraCall(string name, bool hasTypeArguments, BoundExpression[] arguments, CallExpressionSyntax syntax)
    {
        HostOperation operation;
        switch (name)
        {
            case "focusCamera":
                if (hasTypeArguments || arguments.Length is not (4 or 5))
                    return BadExpression(syntax, "focusCamera() takes four integer bounds and an optional integer zoom scale.");
                operation = HostOperation.FocusCamera;
                break;
            case "zoomCamera":
                if (hasTypeArguments || arguments.Length != 1)
                    return BadExpression(syntax, "zoomCamera() takes one integer zoom scale.");
                operation = HostOperation.ZoomCamera;
                break;
            default:
                return null;
        }

        for (var index = 0; index < arguments.Length; index++)
            arguments[index] = Coerce(arguments[index], DataType.Int, syntax.Arguments[index]);

        return new BoundHostCall(operation, DataType.Void, arguments);
    }
}
