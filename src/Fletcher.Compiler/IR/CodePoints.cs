namespace Fletcher.Compiler.IR;

internal static class CodePoints
{
    public static int FirstOrMinusOne(string text)
    {
        if (text.Length == 0)
            return -1;
        var first = text[0];
        return char.IsHighSurrogate(first) && text.Length > 1 && char.IsLowSurrogate(text[1])
            ? char.ConvertToUtf32(first, text[1]) : first;
    }
}
