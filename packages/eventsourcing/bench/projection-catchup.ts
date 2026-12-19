/**
 * Benchmark: projection catch-up through a large event log on the in-memory
 * EventStore. Simulates the real production pattern where a projection starts
 * (or restarts) and must process every event from its checkpoint to the head
 * in batches (default batchSize=100).
 *
 * On the unoptimized InMemoryEventStore, each `readAll` call filters the
 * entire `state.all` array, so catching up through N events in batches of B
 * costs O(N^2 / B) — quadratic. The fix binary-searches the position-sorted
 * array and slices, reducing each call to O(log N + K).
 *
 * Usage:
 *   bun packages/eventsourcing/bench/projection-catchup.ts [eventCount] [batchSize] [iterations]
 *
 * Defaults: 50000 events, batchSize 100, 5 iterations (after 2 warm-up).
 * Outputs JSON with median/mean/min/max for append, catchup, and read phases.
 */
import { strict as assert } from "node:assert";
import { Chunk, Effect, Layer, Stream } from "effect";
import {
  type AppendEvent,
  EventStore,
  InMemoryCheckpointStore,
  InMemoryEventStore,
  Projection,
} from "../src/index.js";

const eventCount = Number(process.argv[2] ?? 50000);
const batchSize = Number(process.argv[3] ?? 100);
const iterations = Number(process.argv[4] ?? 5);
const warmup = 2;

assert(Number.isSafeInteger(eventCount) && eventCount > 0, "eventCount must be a positive integer");
assert(Number.isSafeInteger(batchSize) && batchSize > 0, "batchSize must be a positive integer");
assert(Number.isSafeInteger(iterations) && iterations > 0, "iterations must be a positive integer");

// Fixed inputs keep UUID generation and clocks out of the append workload.
const streamCount = 500;
const events: ReadonlyArray<AppendEvent> = Array.from({ length: eventCount }, (_, index) => ({
  type: "Incremented",
  schemaVersion: 1,
  payload: { amount: 1 },
  metadata: {
    eventId: `00000000-0000-4000-8000-${index.toString(16).padStart(12, "0")}`,
    occurredAt: "2026-01-01T00:00:00.000Z",
    aggregateName: "Counter",
    aggregateId: String(index % streamCount),
    aggregateVersion: Math.floor(index / streamCount) + 1,
  },
}));

const stats = (samples: ReadonlyArray<number>) => {
  const sorted = [...samples].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median =
    sorted.length % 2 === 0
      ? ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2
      : (sorted[mid] ?? 0);
  const mean = samples.reduce((a, b) => a + b, 0) / samples.length;
  return {
    median: Math.round(median * 100) / 100,
    mean: Math.round(mean * 100) / 100,
    min: Math.round((sorted[0] ?? 0) * 100) / 100,
    max: Math.round((sorted[sorted.length - 1] ?? 0) * 100) / 100,
    samples: samples.map((s) => Math.round(s * 100) / 100),
  };
};

/** Build a fresh store pre-loaded with all events, then time a full projection catch-up. */
const runOnce = () =>
  Effect.gen(function* () {
    const store = yield* EventStore;

    // Phase 1: append all events (one at a time, the common case).
    const appendStart = performance.now();
    for (const event of events) {
      yield* store.append(
        `Counter-${event.metadata.aggregateId}`,
        event.metadata.aggregateVersion - 1,
        [event],
      );
    }
    const appendMs = performance.now() - appendStart;

    // Phase 2: projection catch-up from position 0 through the whole log.
    // This is the hot path: catchupWith loops readAll({ fromPosition, batchSize }).
    let handled = 0;
    const projection = Projection.make({
      name: "bench-projection",
      registry: {
        has: (type: string) => type === "Incremented",
        decode: (stored: { payload: unknown }) =>
          Effect.succeed(stored.payload as { _tag: string }),
        encode: () => {
          throw new Error("not used");
        },
      },
      when: {
        Incremented: () =>
          Effect.sync(() => {
            handled++;
          }),
      },
    });
    const catchupStart = performance.now();
    const result = yield* Projection.catchup(projection, { batchSize });
    const catchupMs = performance.now() - catchupStart;
    assert.equal(result.processed, eventCount);
    assert.equal(handled, eventCount);

    // Phase 3: read a single stream from a mid-version offset (aggregate load
    // from snapshot pattern). Reads from version eventCount/streamCount/2.
    const midVersion = Math.floor(eventCount / streamCount / 2);
    const readStart = performance.now();
    const streamEvents = Chunk.toReadonlyArray(
      yield* Stream.runCollect(store.read(`Counter-0`, { fromVersion: midVersion })),
    );
    const readMs = performance.now() - readStart;
    assert.equal(streamEvents.length, Math.floor(eventCount / streamCount) - midVersion + 1);

    // Phase 4: repeated readAll polling from the tail (steady-state projection
    // polling pattern: each poll re-scans from the last checkpoint).
    const tailStart = performance.now();
    const tailPolls = 200;
    for (let i = 0; i < tailPolls; i++) {
      const tail = Chunk.toReadonlyArray(
        yield* Stream.runCollect(
          store.readAll({ fromPosition: BigInt(eventCount - 10), batchSize: 100 }),
        ),
      );
      assert.equal(tail.length, 11);
    }
    const tailMs = performance.now() - tailStart;

    return { appendMs, catchupMs, readMs, tailMs };
  });

const layer = Layer.mergeAll(InMemoryEventStore, InMemoryCheckpointStore);

const main = async () => {
  // Warm-up runs (results discarded).
  for (let i = 0; i < warmup; i++) {
    await Effect.runPromise(runOnce().pipe(Effect.provide(layer), Effect.scoped));
  }

  const appendSamples: number[] = [];
  const catchupSamples: number[] = [];
  const readSamples: number[] = [];
  const tailSamples: number[] = [];

  for (let i = 0; i < iterations; i++) {
    const result = await Effect.runPromise(runOnce().pipe(Effect.provide(layer), Effect.scoped));
    appendSamples.push(result.appendMs);
    catchupSamples.push(result.catchupMs);
    readSamples.push(result.readMs);
    tailSamples.push(result.tailMs);
  }

  console.log(
    JSON.stringify(
      {
        eventCount,
        batchSize,
        iterations,
        warmup,
        append: stats(appendSamples),
        catchup: stats(catchupSamples),
        read: stats(readSamples),
        tailPoll: stats(tailSamples),
      },
      null,
      2,
    ),
  );
};

await main();
