namespace Fletcher.Compiler.Maps;

/// <summary>Source overrides for Logic Arrows Level settings.</summary>
public sealed record LevelSettings
{
    public bool? ShowProgress { get; init; }
    public bool? AllArrows { get; init; }
    public bool? PredictSignals { get; init; }
}
