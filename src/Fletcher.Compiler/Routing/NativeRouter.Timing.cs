using System.Collections.Frozen;
using Fletcher.Compiler.Maps;

namespace Fletcher.Compiler.Routing;

internal static partial class NativeRouter
{
    private static TimingPlan PlanTiming(
        IReadOnlyList<Gate> gates,
        IReadOnlyList<Bus> buses,
        IEnumerable<int> drivenSignals)
    {
        Dictionary<int, int> latencies = [];
        foreach (int signal in drivenSignals)
            latencies.Add(signal, 0);
        Dictionary<Consumer, int> padding = [];
        Dictionary<Consumer, IReadOnlySet<int>> shortenings = [];
        Dictionary<int, int> busIndexBySignal = [with(buses.Count)];
        Dictionary<int, Bus> busByRow = [with(buses.Count)];
        Dictionary<int, List<Consumer>> consumersByGate = [];
        Dictionary<OutputTimingGroup, List<Consumer>> outputsByGroup = [];
        List<(OutputTimingGroup Group, List<Consumer> Outputs)> outputGroups = [];
        for (int index = 0; index < buses.Count; index++)
        {
            Bus bus = buses[index];
            busIndexBySignal.Add(bus.Signal, index);
            busByRow.Add(bus.Start.Y, bus);
            foreach (Consumer consumer in bus.Consumers)
            {
                if (consumer.GateId is int gateId)
                {
                    if (!consumersByGate.TryGetValue(gateId, out var inputs))
                        consumersByGate.Add(gateId, inputs = []);
                    inputs.Add(consumer);
                    continue;
                }

                var group = new OutputTimingGroup(consumer.TimingGroup);
                if (!outputsByGroup.TryGetValue(group, out var outputs))
                {
                    outputsByGroup.Add(group, outputs = []);
                    outputGroups.Add((group, outputs));
                }
                outputs.Add(consumer);
            }
        }

        foreach (Gate gate in gates)
        {
            int gateId = gate.Id;
            if (!consumersByGate.TryGetValue(gateId, out var inputs))
            {
                latencies[gateId] = 1;
                continue;
            }

            List<(Consumer Consumer, int Arrival, IReadOnlySet<int> ShorteningRows)> arrivals = [];
            foreach (Consumer input in inputs)
            {
                int busIndex = busIndexBySignal[input.Signal];
                Bus bus = buses[busIndex];
                IReadOnlySet<int> rows = FindShorteningRows(bus, input, busByRow, input.FinalRotation == Right ? 1 : 0);
                if (input.FinalRotation == Right && rows.Count == 0)
                {
                    throw new RoutingException($"Gate {gateId} does not have room to synchronize its west input.");
                }

                int baseHops = CountBaseHops(buses, busIndex, input, rows.Count);
                arrivals.Add((input, latencies[input.Signal] + baseHops, rows));
            }

            if (arrivals.Count == 2 && (arrivals[0].Arrival - arrivals[1].Arrival) % 2 != 0)
            {
                int longerIndex = arrivals[0].Arrival > arrivals[1].Arrival ? 0 : 1;
                (Consumer consumer, int arrival, IReadOnlySet<int> rows) = arrivals[longerIndex];
                Bus bus = buses[busIndexBySignal[consumer.Signal]];
                IReadOnlySet<int> shortenedRows = FindShorteningRows(bus, consumer, busByRow, rows.Count + 1);
                if (shortenedRows.Count <= rows.Count)
                {
                    throw new RoutingException($"Gate {gateId} has no physical hop available to balance its input phase.");
                }

                arrivals[longerIndex] = (consumer, arrival - 1, shortenedRows);
            }

            int targetArrival = int.MinValue;
            foreach (var arrival in arrivals)
                targetArrival = Math.Max(targetArrival, arrival.Arrival);
            foreach ((Consumer consumer, int arrival, IReadOnlySet<int> rows) in arrivals)
            {
                int neededPadding = targetArrival - arrival;
                if (neededPadding % 2 != 0)
                {
                    throw new RoutingException($"Gate {gateId} cannot balance its input phase.");
                }

                padding[consumer] = neededPadding;
                shortenings[consumer] = rows;
            }

            latencies[gateId] = targetArrival + 1;
        }

        foreach (var (group, outputs) in outputGroups)
        {
            if (group.Id is null)
            {
                foreach (Consumer output in outputs)
                {
                    padding[output] = 0;
                    shortenings[output] = FrozenSet<int>.Empty;
                }

                continue;
            }

            (int TargetArrival, Dictionary<Consumer, IReadOnlySet<int>> Rows)? best = null;
            tryParity: for (var parity = 0; parity < 2; parity++)
            {
                Dictionary<Consumer, IReadOnlySet<int>> rows = [];
                foreach (Consumer output in outputs)
                {
                    int busIndex = busIndexBySignal[output.Signal];
                    Bus bus = buses[busIndex];
                    int rawArrival = latencies[output.Signal] + CountBaseHops(buses, busIndex, output, 0);
                    int requiredShortening = rawArrival % 2 == parity ? 0 : 1;
                    IReadOnlySet<int> outputRows = FindShorteningRows(bus, output, busByRow, requiredShortening);
                    if (outputRows.Count != requiredShortening)
                    {
                        continue tryParity;
                    }

                    rows.Add(output, outputRows);
                }

                int target = int.MinValue;
                foreach (Consumer output in outputs)
                {
                    int arrival = latencies[output.Signal] +
                        CountBaseHops(buses, busIndexBySignal[output.Signal], output, rows[output].Count);
                    target = Math.Max(target, arrival);
                }
                if (best is null || target < best.Value.TargetArrival)
                {
                    best = (target, rows);
                }
            }

            if (best is null)
            {
                throw new RoutingException($"Timing group {group.Id} cannot be phase-aligned.");
            }

            foreach (Consumer output in outputs)
            {
                int arrival = latencies[output.Signal] +
                    CountBaseHops(buses, busIndexBySignal[output.Signal], output, best.Value.Rows[output].Count);
                padding[output] = best.Value.TargetArrival - arrival;
                shortenings[output] = best.Value.Rows[output];
            }
        }

        return new TimingPlan(latencies, padding, shortenings);
    }

    private readonly record struct OutputTimingGroup(int? Id);

    private static int CountBaseHops(IReadOnlyList<Bus> buses, int busIndex, Consumer consumer, int shorteningCount)
    {
        Bus bus = buses[busIndex];
        int crossings = 0;
        // BuildBuses sorts by row and ValidateBusSpacing has ruled out rows shared by multiple buses.
        for (int index = busIndex + 1; index < buses.Count; index++)
        {
            Bus other = buses[index];
            if (other.Start.Y > consumer.Target.Y)
                break;

            if (CoversX(other, consumer.Target.X))
                crossings++;
        }

        return consumer.Target.X - bus.Start.X + 1 + (consumer.Target.Y - bus.Start.Y) - crossings - shorteningCount;
    }

    private static IReadOnlySet<int> FindShorteningRows(
        Bus bus, Consumer consumer, IReadOnlyDictionary<int, Bus> busByRow, int required)
    {
        if (required == 0)
            return FrozenSet<int>.Empty;

        HashSet<int> rows = [];
        var y = consumer.Target.Y - 2;
        while (y > bus.Start.Y + 1 && rows.Count < required)
        {
            var nextY = y - 1;
            if (!HasBarrierAt(consumer.Target.X, y, busByRow) && !HasBarrierAt(consumer.Target.X, y + 1, busByRow))
            {
                rows.Add(y);
                nextY--;
            }
            y = nextY;
        }

        return rows;
    }

    private static bool HasBarrierAt(int x, int y, IReadOnlyDictionary<int, Bus> busByRow) =>
        busByRow.TryGetValue(y, out Bus? bus) && CoversX(bus, x);

    private static bool CoversX(Bus bus, int x) => x >= bus.Start.X && x <= bus.EndX + 1;
}
