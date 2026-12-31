# Built-in functions

[Language reference](../language.md)

## Time, input, and logging

| Call | Result or effect |
|---|---|
| `currentTick()` | Returns the game tick as an `int`. In a sliced logical tick it counts logical ticks from zero. In `host tick` and its functions it returns the host tick. |
| `hostTimeMillis()` | Returns the signed low 32 bits of wall-clock time in milliseconds. Subtract two readings as `int` values to find elapsed time across wraparound for intervals shorter than about 24 days. |
| `mouseX()`, `mouseY()` | Return the last pointer position in window coordinates normalized to 0–1024, or `-1` before the first event. Use them in logical script work. |
| `log(value, ...)` | Writes values to the game script log from a tick block, or to test output when a Fletcher test runs. |

Use [ports](maps.md#inputs) for keyboard and tile signals. See [sliced ticks](screens.md#slice-long-ticks) for when inputs, screen changes, and log entries become visible.

## Camera and live tiles

These calls use the game host from script code. Coordinates and numeric arguments are `int`. The mirror argument to `setTile` is a `bit`.

| Call | Result or effect |
|---|---|
| `focusCamera(left, top, right, bottom)` | Frames bounds in game camera coordinates. |
| `focusCamera(left, top, right, bottom, zoom)` | Frames the bounds and applies the zoom after framing completes. The Fletcher tick continues immediately. |
| `zoomCamera(scale)` | Sets the zoom using the game's zoom scale. |
| `getTile(x, y)` | Returns `(exists, type, rotation, flip, extra, signal)`. An empty cell returns `(false, 0, 0, false, 0, 0)`. |
| `setTile(x, y, type, rotation, flip, extra)` | Queues a tile change. Use type IDs 1–255, rotation 0–3, and extra 0–65535. |
| `removeTile(x, y)` | Queues removal of the tile at that position. |
| `getSignal(x, y)` | Returns `(exists, signal)`. An empty cell returns `(false, 0)`. |
| `setSignal(x, y, signal)` | Queues a raw game signal value at the given position. |

Use the first result of a read to distinguish a missing tile from one with signal zero. Take the other results with [multiple assignment](functions.md#multiple-results). Reads see the host's current callback snapshot. A write becomes visible after the host advances, so reading immediately after a write can still return the old tile or signal. With sliced logic, the host applies writes as it advances even while the logical tick is still running. Use [`place`](tiles.md) for static circuit construction and tiles with script or message payloads.

### Installed Logic Arrows timing

In direct captures from Logic Arrows 20261112, `onStart` runs at host tick 0 and the first `always` callback at host tick 1. Sliced logical ticks remain zero-based. The native input-phase capture observed keyboard and mouse-button values in the order `0000`, `0100`, `0010`, `0001`. `state` and `globalState` detach assigned compound values; keep a value in a register or state field rather than relying on later mutation of the original object. See [the installed simulator-parity probes](../logic-arrows.md#installed-simulator-parity-probes) for their commands, raw-color checks, and scope limits.

## Text

| Call | Result |
|---|---|
| `codePoint(text)` | Returns the first Unicode code point in a `string` as an `int`, or `-1` when the string is empty. |

## File and shared data

| Call | Result |
|---|---|
| `readFile(path)` | Imports a file as `bytes` at build time using a compile-time path. |
| `readFileIfPresent(path)` | Imports a file or returns empty bytes when it is missing. |
| `sharedBytes(key)` | Snapshots a byte array that a game script publishes under a compile-time key. |
| `len(data)` | Returns the length of a `bytes` value as an `int`. |
| `sameFile(a, b)` | Returns a `bit` comparing byte handles by identity. |

See [binary data](data.md) for file roots, optional reads, and the shared snapshot protocol.

## Screen drawing

| Call | Result or effect |
|---|---|
| `pixel(x, y, on)` | Stages a pixel in the screen's foreground color or background. |
| `pixel(x, y, on, shade)` | Chooses a color on a palette screen. |
| `pixel(x, y, on, shade, index)` | Sets the color and a source palette index. |
| `pixelIndexAt(x, y)` | Returns a staged source index or `-1`. |
| `screenPalette(values)` | Sets 256 packed RGB entries for an RGB wall or lamp screen. |
| `preserveScreen()`, `preserveScreen(firstRow, rowCount)` | Starts the staged frame or selected rows from the last committed frame. |
| `captureScreen(committed)` | Returns a packed frame string. Pass true for the committed frame or false for the staged frame. |
| `revealScreen(start, end, rows, columnsPerOffset)` | Stages a wipe between captured frames. |

See [screens and frames](screens.md) for style requirements, coordinate types, and commit timing.

## Test assertions

| Call | Effect |
|---|---|
| `assert(condition)` or `assert(condition, message)` | Fails a test unless the `bit` condition is true. |
| `assertEqual(actual, expected)` or `assertEqual(actual, expected, message)` | Compares matching scalar values, arrays or structs with comparable members, or two byte sequences by content. |

Use a string for the optional message. See [testing Fletcher code](tooling.md#testing-fletcher-code).
