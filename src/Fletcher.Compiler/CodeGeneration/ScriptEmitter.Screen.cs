using Fletcher.Compiler.IR;

namespace Fletcher.Compiler.CodeGeneration;

internal sealed partial class ScriptEmitter
{
    private void EmitScreen(Screen screen)
    {
        var (x, y) = screen.Background.Position;
        if (!screen.IsSolid)
        {
            Line($$"""
                function __pixel(x, y, on) {
                    if (x >= 0 && x < {{screen.Width}} && y >= 0 && y < {{screen.Height}})
                        world.setSignal({{x}} + x, {{y}} + y, on ? {{screen.Foreground}} : 0);
                }
                """);
            return;
        }

        // One code unit per cell keeps the rewindable state compact and
        // avoids allocating a new map and entry objects on each frame.
        Line("let __drawn;");
        if (UsesPixelIndices)
            Line($"const __pixelIndices = new Uint16Array({screen.PixelCount});");
        if (screen.RgbDisplay)
            EmitRgbScreenColors();
        if (screen.RgbLamps || screen.RgbTiles)
            EmitRgbLampScreen(screen.RgbTiles);
        var indexParameter = screen.UsesRgbPalette || UsesPixelIndices ? ", index" : "";
        var fallback = (screen.RgbLamps || screen.RgbTiles) ? "__rgbFallback[color]" : "color * 585";
        var pixelColor = screen.UsesRgbPalette
            ? $"(__hasRgbPalette && index >= 0 && index < 256 ? __rgbPatterns[index] : {fallback})"
            : "color";
        var packedBackground = screen switch
        {
            { RgbTiles: true } => "__wallBlack",
            { RgbLamps: true } => "0",
            _ => $"{screen.Background.Extra * (screen.RgbDisplay ? 585 : 1)}"
        };
        Line($$"""
            const __zero = {{(screen.UsesRgbPalette ? "0x1000" : "\"0\".charCodeAt(0)")}};
            const __background = __zero + {{packedBackground}};
            const __pixels = new {{(screen.UsesRgbPalette ? "Uint16Array" : "Uint8Array")}}({{screen.PixelCount}});
            const __blank = String.fromCharCode(__background).repeat(__pixels.length);
            {{(screen.RgbDisplay ? """
            const __priorPixels = new Uint16Array(__pixels.length).fill(__background);
            let __priorFrame = __blank;
            function __syncPriorPixels() {
                const saved = state.pixels ?? __blank;
                if (saved === __priorFrame) return;
                // The host can restore an older frame while the controller is alive.
                for (let i = 0; i < __priorPixels.length; i++) __priorPixels[i] = saved.charCodeAt(i);
                __priorFrame = saved;
            }
            """ : "")}}
            function __frame() {
                let frame = "";
                for (let start = 0; start < __pixels.length; start += 1024)
                    frame += String.fromCharCode.apply(null, __pixels.subarray(start, start + 1024));
                return frame;
            }
            function __captureScreen(previous) { return previous ? state.pixels ?? __blank : __frame(); }
            function __preserveScreen(row = 0, rows = {{screen.Height}}) {
                const first = __min({{screen.Height}}, __max(0, row)) * {{screen.Width}};
                const end = __max(first, __min({{screen.Height}}, row + rows) * {{screen.Width}});
                {{(screen.RgbDisplay ? """
                __syncPriorPixels();
                __pixels.set(__priorPixels.subarray(first, end), first);
                """ : """
                const previous = state.pixels ?? __blank;
                for (let cell = first; cell < end; cell++)
                    __pixels[cell] = previous.charCodeAt(cell);
                """)}}
                {{(UsesPixelIndices ? "__pixelIndices.fill(0, first, end);" : "")}}
            }
            function __revealScreen(start, end, rows, columnsPerOffset) {
                if (columnsPerOffset <= 0) throw new Error("Fletcher revealScreen columns per offset must be positive");
                if (start.length !== __pixels.length || end.length !== __pixels.length)
                    throw new Error("Fletcher revealScreen frame has the wrong size");
            if ({{(screen.UsesRgbPalette
                    ? @"/[^\u1000-\u1fff]/.test(start) || /[^\u1000-\u1fff]/.test(end)"
                    : "/[^0-7]/.test(start) || /[^0-7]/.test(end)")}})
                    throw new Error("Fletcher revealScreen frame contains invalid palette data");
                if (rows.length < Math.ceil({{screen.Width}} / columnsPerOffset))
                    throw new Error("Fletcher revealScreen row offsets do not cover the screen width");
                for (let first = 0, band = 0; first < {{screen.Width}}; first += columnsPerOffset, band++) {
                    const last = __min(first + columnsPerOffset, {{screen.Width}});
                    const split = __min({{screen.Height}}, __max(0, rows[band]));
                    for (let row = 0; row < {{screen.Height}}; row++) {
                        const destination = row * {{screen.Width}};
                        const frame = row < split ? end : start;
                        const source = row < split ? destination : (row - split) * {{screen.Width}};
                        for (let column = first; column < last; column++)
                            __pixels[destination + column] = frame.charCodeAt(source + column);
                    }
                }
                {{(UsesPixelIndices ? "__pixelIndices.fill(0);" : "")}}
                __drawn = true;
            }
            function __pixel(x, y, on, color = {{screen.Foreground}}{{indexParameter}}) {
                if (x < 0 || x >= {{screen.Width}} || y < 0 || y >= {{screen.Height}}) return;
                {{(screen.Hold ? "__drawn = true;" : "")}}
                const cell = y * {{screen.Width}} + x;
                __pixels[cell] = on ? {{pixelColor}} + __zero : __background;
                {{(UsesPixelIndices ? "__pixelIndices[cell] = on && index >= 0 && index <= 255 ? index + 1 : 0;" : "")}}
            }
            {{(UsesPixelIndices ? $$"""
            function __pixelIndexAt(x, y) {
                if (x < 0 || x >= {{screen.Width}} || y < 0 || y >= {{screen.Height}}) return -1;
                const index = __pixelIndices[y * {{screen.Width}} + x];
                return index === 0 ? -1 : index - 1;
            }
            """ : "")}}
            {{(screen.RgbLamps || screen.RgbTiles ? $$"""
            function __paint(cell, pattern, previous) {
                const x = {{x}} + 3 * (cell % {{screen.Width}});
                const y = {{y}} + 3 * __floor(cell / {{screen.Width}});
                {{(screen.RgbTiles ? $$"""
                const wall = (pattern & __wallPattern) !== 0;
                const previousWall = (previous & __wallPattern) !== 0;
                if (wall || previousWall) {
                    const colors = __wallColors[pattern];
                    if (wall && previousWall) {
                        const changedWalls = colors ^ __wallColors[previous];
                        for (let tile = 0; tile < 9; tile++) {
                            const shift = 3 * tile;
                            if ((changedWalls & (7 << shift)) !== 0)
                                world.setArrow(x + tile % 3, y + __floor(tile / 3), {{screen.Background.Type}}, 0, false,
                                    (colors >>> shift) & 7);
                        }
                        return;
                    }
                    if (wall) {
                        for (let tile = 0; tile < 9; tile++)
                            world.setArrow(x + tile % 3, y + __floor(tile / 3), {{screen.Background.Type}}, 0, false,
                                (colors >>> (3 * tile)) & 7);
                        return;
                    }
                    // A wall-to-lamp change must rebuild every terminal before either
                    // end is signalled. This keeps the self-holding pairs synchronized.
                    for (let lane = 0; lane < __lampPairs.length; lane++) {
                        const [x1, y1, facing, x2, y2, signal] = __lampPairs[lane];
                        const level = (pattern >> (2 * lane)) & 3;
                        world.setArrow(x + x1, y + y1, {{Screen.ForwardingLampType}}, facing, false,
                            signal | (level === 2 ? {{Screen.BrightLampFlag}} : 0));
                        world.setArrow(x + x2, y + y2, {{Screen.ForwardingLampType}}, (facing + 2) & 3, false,
                            signal);
                        if (level) {
                            world.setSignal(x + x1, y + y1, signal);
                            world.setSignal(x + x2, y + y2, signal);
                        }
                    }
                    world.setArrow(x + 1, y + 1, {{screen.Background.Type}}, 0, false, 7);
                    return;
                }
                """ : "")}}
                const changed = pattern ^ previous;
                for (let lane = 0; lane < __lampPairs.length; lane++) {
                    const shift = 2 * lane;
                    if ((changed & (3 << shift)) === 0) continue;
                    const [x1, y1, facing, x2, y2, signal] = __lampPairs[lane];
                    const level = (pattern >> shift) & 3;
                    const oldLevel = (previous >> shift) & 3;
                    const wasBright = oldLevel === 2;
                    const bright = level === 2;
                    if (wasBright !== bright)
                        world.setArrow(x + x1, y + y1, {{Screen.ForwardingLampType}}, facing, false, signal | (bright ? {{Screen.BrightLampFlag}} : 0));
                    // Changing brightness preserves the signal in Logic Arrows. Seed both
                    // directions on an on/off transition so the pair never alternates.
                    if (Boolean(level) === Boolean(oldLevel)) continue;
                    const active = level ? signal : 0;
                    world.setSignal(x + x1, y + y1, active);
                    world.setSignal(x + x2, y + y2, active);
                }
            }
            """ : screen.RgbDisplay ? "" : screen.ArrowDisplay ? $$"""
            // Palette color to a mask of red, blue, green, and yellow lamps.
            const __lampChannels = [15, 1, 2, 8, 4, 9, 3, 0];
            function __paint(cell, color, oldColor) {
                const left = {{x}} + (cell % {{screen.Width}}) * {{screen.Scale}};
                const top = {{y}} + __floor(cell / {{screen.Width}}) * {{screen.Scale}};
                const changed = __lampChannels[color] ^ __lampChannels[oldColor];
                if (changed & 1) world.setSignal(left, top, 1);
                if (changed & 2) world.setSignal(left + 1, top, 1);
                if (changed & 4) world.setSignal(left + 2, top, 1);
                if (changed & 8) world.setSignal(left + 3, top, 1);
            }
            """ : screen.Scale == 1 ? $$"""
            function __paint(cell, color) {
                const x = {{x}} + cell % {{screen.Width}};
                const y = {{y}} + __floor(cell / {{screen.Width}});
                world.setArrow(x, y, {{screen.Background.Type}}, 0, false, color);
            }
            """ : $$"""
            function __paint(cell, color) {
                const left = {{x}} + (cell % {{screen.Width}}) * {{screen.Scale}};
                const top = {{y}} + __floor(cell / {{screen.Width}}) * {{screen.Scale}};
                for (let y = top; y < top + {{screen.Scale}}; y++)
                    for (let x = left; x < left + {{screen.Scale}}; x++)
                        world.setArrow(x, y, {{screen.Background.Type}}, 0, false, color);
            }
            """)}}
            """);
        if (screen.RgbDisplay)
        {
            // A 32-bit comparison can discard two unchanged pixels together.
            // Pair only within an even-width row so wall coordinates stay aligned.
            var pairRows = screen.Width % 2 == 0;
            string WritePixel(string left, string digit, string mask) => $$"""
                if ({{mask}} & 7) paintWall({{left}}, top, {{screen.Background.Type}}, 0, false, {{digit}} & 7);
                if ({{mask}} & 56) paintWall({{left}} + 1, top, {{screen.Background.Type}}, 0, false, ({{digit}} >> 3) & 7);
                if ({{mask}} & 448) paintWall({{left}}, top + 1, {{screen.Background.Type}}, 0, false, ({{digit}} >> 6) & 7);
                if ({{mask}} & 3584) paintWall({{left}} + 1, top + 1, {{screen.Background.Type}}, 0, false, ({{digit}} >> 9) & 7);
                """;
            Line($$"""
                {{(pairRows ? """
                const __pairs = new Uint32Array(__pixels.buffer);
                const __priorPairs = new Uint32Array(__priorPixels.buffer);
                const __firstPixelShift = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1 ? 0 : 16;
                const __secondPixelShift = 16 - __firstPixelShift;
                """ : "")}}
                function __present() {
                    {{(screen.Hold ? "if (!__drawn) return;" : "")}}
                    __syncPriorPixels();
                    const paintWall = world.setArrow;
                    let changed = false, cell = 0;
                    for (let top = {{y}}; top < {{y + 2 * screen.Height}}; top += 2) {
                        for (let left = {{x}}; left < {{x + 2 * screen.Width}}; left += {{(pairRows ? 4 : 2)}}, cell += {{(pairRows ? 2 : 1)}}) {
                            {{(pairRows ? """
                            const pairIndex = cell >>> 1;
                            const pair = __pairs[pairIndex];
                            const difference = pair ^ __priorPairs[pairIndex];
                            if (!difference) continue;
                            const digit = pair >>> __firstPixelShift;
                            const mask = difference >>> __firstPixelShift;
                            """ : """
                            const digit = __pixels[cell];
                            const mask = digit ^ __priorPixels[cell];
                            if (!mask) continue;
                            """)}}
                            {{WritePixel("left", "digit", "mask")}}
                            {{(pairRows ? $$"""
                            const adjacent = pair >>> __secondPixelShift;
                            const adjacentMask = difference >>> __secondPixelShift;
                            {{WritePixel("left + 2", "adjacent", "adjacentMask")}}
                            """ : "")}}
                            changed = true;
                        }
                    }
                    if (changed) {
                        state.pixels = __priorFrame = __frame();
                        __priorPixels.set(__pixels);
                    }
                }
                """);
            return;
        }
        Line($$"""
            function __present() {
                {{(screen.Hold ? "if (!__drawn) return;" : "")}}
                const previous = state.pixels ?? __blank;
                let changed = false;
                for (let cell = 0; cell < __pixels.length; cell++) {
                    const digit = __pixels[cell];
                    const oldDigit = previous.charCodeAt(cell);
                    if (digit === oldDigit) continue;
                    __paint(cell, digit - __zero{{(screen.ArrowDisplay || screen.UsesRgbPalette ? ", oldDigit - __zero" : "")}});
                    changed = true;
                }
                if (!changed) return;
                state.pixels = __frame();
            }
            """);
    }

    private void EmitRgbLampScreen(bool tiles)
    {
        var pairs = string.Join(", ", Screen.LampPairs.Select(pair =>
            $"[{pair.First.X}, {pair.First.Y}, {pair.Facing}, {pair.Second.X}, {pair.Second.Y}, {pair.Signal}]"));
        Line($"const __lampPairs = [{pairs}];");
        var wallPalette = tiles ? """
            // Native wall colors measured against the dark campaign theme. A pattern
            // contains two tints and a stable 0..9 ordered coverage ramp.
            const __wallPattern = 0x400;
            const __wallBlack = __wallPattern | (7 << 7) | (7 << 4);
            const __wallRank = [0,7,3,6,5,2,4,1,8];
            const __wallColors = new Uint32Array(0x800);
            const __wallSwatches = [
                [72,72,72], [73,5,4], [38,52,73], [70,73,3],
                [4,66,4], [72,51,10], [59,44,66], [5,5,5],
            ];
            const __wallMixes = [];
            for (let first = 0; first < 8; first++) for (let second = first; second < 8; second++)
                for (let count = 0; count <= 9; count++) {
                    // Uniform colors and the endpoints of a ramp have one canonical
                    // encoding, so palette churn does not trigger needless repaints.
                    if (first === second && count !== 0 || first !== second && (count === 0 || count === 9)) continue;
                    const inverse = 9 - count;
                    const a = __wallSwatches[first], b = __wallSwatches[second];
                    const r = (inverse * a[0] + count * b[0]) / 9;
                    const g = (inverse * a[1] + count * b[1]) / 9;
                    const blue = (inverse * a[2] + count * b[2]) / 9;
                    // Colored checkerboards are conspicuous at the campaign zoom.
                    // Measure chroma rather than raw RGB, so neutral gray ramps stay free.
                    const chroma = count * inverse * (((a[0] - a[1]) - (b[0] - b[1])) ** 2 +
                        ((a[2] - a[1]) - (b[2] - b[1])) ** 2) / 81;
                    const neutral = (first === 0 || first === 7) && (second === 0 || second === 7);
                    const pattern = __wallPattern | (first << 7) | (second << 4) | count;
                    let packed = 0;
                    for (let tile = 0; tile < 9; tile++)
                        packed |= (__wallRank[tile] < count ? second : first) << (3 * tile);
                    __wallColors[pattern] = packed;
                    __wallMixes.push([r, g, blue, pattern, chroma, neutral]);
                }
            """ : "";
        var wallMatcher = tiles ? """
                for (const [r, g, b, mix, chroma, isNeutral] of __wallMixes) {
                    if (neutral && !isNeutral) continue;
                    const dr = red - r, dg = green - g, db = blue - b;
                    const rg = dr - dg, bg = db - dg;
                    const distance = 3 * dr * dr + 5 * dg * dg + 3 * db * db + rg * rg + bg * bg + chroma;
                    // On a tie, favor walls: dark neutrals should not glow in stripes.
                    if (distance <= best) { best = distance; pattern = mix; }
                }
            """ : "";
        Line($$"""
            // Mean sRGB of the 54 steady patterns rendered at two screen pixels
            // per tile with a dark theme and arrow bloom off. The swatches include
            // tile spacing and cross-channel bloom. Order is R, G, B, second G.
            const __lampSwatches = [
                [20,10,26], [24,51,30], [35,37,77], [41,81,79], [39,46,156], [46,87,156],
                [23,57,31], [25,98,33], [41,81,78], [41,117,80], [45,82,157], [46,125,157],
                [34,145,44], [35,168,46], [50,173,93], [51,193,92], [54,175,170], [56,194,170],
                [69,15,28], [70,53,35], [84,40,80], [86,84,80], [89,51,159], [90,92,158],
                [70,62,34], [70,102,36], [86,85,82], [88,118,80], [96,83,160], [94,126,159],
                [86,145,45], [86,168,48], [101,174,95], [101,194,93], [106,175,172], [106,194,172],
                [155,29,45], [158,69,53], [172,57,96], [173,102,98], [176,68,165], [176,109,167],
                [159,79,51], [160,119,53], [170,103,99], [170,135,97], [175,100,166], [176,143,166],
                [166,157,60], [166,180,62], [179,185,109], [180,205,109], [182,186,177], [180,206,178],
            ];
            const __lampMixes = [];
            for (let red = 0; red < 3; red++) for (let green = 0; green < 3; green++)
                for (let blue = 0; blue < 3; blue++) for (let green2 = 0; green2 < 2; green2++) {
                    const glow = Number(red === 2) + Number(green === 2) + Number(blue === 2);
                    const pattern = red | (green << 2) | (blue << 4) | (green2 << 6);
                    __lampMixes.push([__lampSwatches[__lampMixes.length], pattern, glow]);
                }
            {{wallPalette}}
            const __rgbCache = new Map();
            const __rgbValues = new Int32Array(256).fill(-1);
            const __rgbPatterns = new Uint16Array(256);
            let __hasRgbPalette = false;
            function __nearestLampMix(rgb) {
                const cached = __rgbCache.get(rgb);
                if (cached !== undefined) return cached;
                if (rgb === 0) return {{(tiles ? "__wallBlack" : "0")}};
                // rgb-lamps preserves its historical display calibration. Tiles instead
                // compare against the source directly, preserving dark WAD shades.
                const red = {{(tiles ? "rgb >> 16" : "8 + 0.68 * (rgb >> 16)")}};
                const green = {{(tiles ? "(rgb >> 8) & 255" : "8 + 0.68 * ((rgb >> 8) & 255)")}};
                const blue = {{(tiles ? "rgb & 255" : "8 + 0.68 * (rgb & 255)")}};
                const neutral = Math.max(red, green, blue) - Math.min(red, green, blue) <= 8;
                const warm = red - green >= 4 && green - blue >= 4;
                const cool = blue - Math.max(red, green) >= 10;
                let best = Infinity, pattern = 0;
                for (const [[r, g, b], mix, glow] of __lampMixes) {
                    if (mix !== 0) {
                        if (neutral && Math.max(r, g, b) - Math.min(r, g, b) > 24) continue;
                        if (warm && !(r > g && g > b)) continue;
                        if (cool && b <= Math.max(r, g)) continue;
                    }
                    const dr = red - r, dg = green - g, db = blue - b;
                    const rg = dr - dg, bg = db - dg;
                    const distance = 3 * dr * dr + 5 * dg * dg + 3 * db * db + rg * rg + bg * bg + 70 * glow;
                    if (distance < best) { best = distance; pattern = mix; }
                }
                {{wallMatcher}}
                if (__rgbCache.size >= 16384) __rgbCache.clear();
                __rgbCache.set(rgb, pattern);
                return pattern;
            }
            const __rgbFallback = [0xffffff, 0xff0000, 0x0000ff, 0xffff00,
                0x00ff00, 0xffb033, 0x9933ff, 0].map(__nearestLampMix);
            function __screenPalette(colors) {
                for (let index = 0; index < 256; index++) {
                    const rgb = colors[index];
                    if (rgb === __rgbValues[index]) continue;
                    __rgbValues[index] = rgb;
                    __rgbPatterns[index] = __nearestLampMix(rgb);
                }
                __hasRgbPalette = true;
            }
            """);
    }

    private void EmitRgbScreenColors()
    {
        Line("""
            // The wall shader's relative RGB tints, in native wall color ID order.
            const __wallRgb = [0xffffff, 0xff0000, 0x80b3ff, 0xffff00, 0x00e600, 0xffb31a, 0xcc99e6, 0];
            const __mixes = [];
            for (let a = 0; a < 8; a++) for (let b = a; b < 8; b++)
                for (let c = b; c < 8; c++) for (let d = c; d < 8; d++) {
                    const colors = [__wallRgb[a], __wallRgb[b], __wallRgb[c], __wallRgb[d]];
                    // Store sums to preserve quarter-step precision. Identical pairs go on diagonals.
                    const r = colors.reduce((sum, color) => sum + (color >> 16), 0);
                    const g = colors.reduce((sum, color) => sum + ((color >> 8) & 255), 0);
                    const bSum = colors.reduce((sum, color) => sum + (color & 255), 0);
                    const neutral = (a === 0 || a === 7) && (b === 0 || b === 7) &&
                        (c === 0 || c === 7) && (d === 0 || d === 7);
                    // Opposing hues read as colored dots at the game's minimum zoom.
                    // Penalize variation in the red–green and blue–green channels.
                    let spread = 0;
                    for (const color of colors) {
                        const red = color >> 16, green = (color >> 8) & 255, blue = color & 255;
                        const rg = 4 * (red - green) - (r - g);
                        const bg = 4 * (blue - green) - (bSum - g);
                        spread += rg * rg + bg * bg;
                    }
                    __mixes.push([r, g, bSum, a | (c << 3) | (d << 6) | (b << 9), spread / 3, neutral]);
                }
            const __rgbCache = new Map();
            const __rgbValues = new Uint32Array(256);
            const __rgbPatterns = new Uint16Array(256).fill(4095);
            let __hasRgbPalette = false;
            function __nearestRgbMix(rgb) {
                const cached = __rgbCache.get(rgb);
                if (cached !== undefined) return cached;
                const red = rgb >> 16, green = (rgb >> 8) & 255, blue = rgb & 255;
                const neutral = Math.max(red, green, blue) - Math.min(red, green, blue) <= 8;
                const warm = green >= 40 && red - green >= 5 && green - blue >= 5;
                const deepBlue = blue >= 42 && blue - Math.max(red, green) >= 12;
                const r = 4 * red, g = 4 * green, b = 4 * blue;
                let best = Infinity, pattern = 4095;
                for (const mix of __mixes) {
                    if (neutral && !mix[5]) continue;
                    // Preserve the hue of muted browns and deep blues before comparing shades.
                    if (warm && (mix[0] <= mix[1] || mix[1] <= mix[2])) continue;
                    if (deepBlue && mix[2] <= Math.max(mix[0], mix[1])) continue;
                    const dr = r - mix[0], dg = g - mix[1], db = b - mix[2];
                    const distance = 3 * dr * dr + 6 * dg * dg + 2 * db * db + mix[4];
                    if (distance < best) {
                        best = distance;
                        pattern = mix[3];
                    }
                }
                if (__rgbCache.size >= 16384) __rgbCache.clear();
                __rgbCache.set(rgb, pattern);
                return pattern;
            }
            function __screenPalette(colors) {
                for (let index = 0; index < 256; index++) {
                    const rgb = colors[index];
                    if (rgb === __rgbValues[index]) continue;
                    __rgbValues[index] = rgb;
                    __rgbPatterns[index] = __nearestRgbMix(rgb);
                }
                __hasRgbPalette = true;
            }
            """);
    }
}
