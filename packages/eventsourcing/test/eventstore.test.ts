import { describe, expect, test } from "bun:test";
import { ConcurrencyConflict } from "@structure-ai/domain";
import { Chunk, Effect, Either, Stream } from "effect";
import { EventStore, InMemoryEventStore, readAllPartitions } from "../src/index.js";
import { testMetadata } from "./fixtures.js";

const event = (version: number, type = "Incremented") => ({
  type,
  schemaVersion: 1,
  payload: { _tag: type, amount: version },
  metadata: testMetadata(version),
});

const partitioned = (version: number, partition: string) => ({
  ...event(version),
  metadata: { ...testMetadata(version), partition },
});

const collect = <A, E>(stream: Stream.Stream<A, E>) =>
  Effect.map(Stream.runCollect(stream), Chunk.toReadonlyArray);

describe("readAllPartitions", () => {
  test("no filter stays undefined; one value becomes a list; a list is deduplicated in order", () => {
    expect(readAllPartitions(undefined)).toBeUndefined();
    expect(readAllPartitions("a")).toEqual(["a"]);
    expect(readAllPartitions(["b", "a", "b", "a"])).toEqual(["b", "a"]);
    expect(readAllPartitions([])).toEqual([]);
  });
});

describe("InMemoryEventStore", () => {
  test("append/read roundtrip numbers versions from 1 and positions from 1", async () => {
    const program = Effect.gen(function* () {
      const store = yield* EventStore;
      const result = yield* store.append("Counter-a", 0, [event(1), event(2)]);
      expect(result).toEqual({ firstVersion: 1, lastVersion: 2 });
      const more = yield* store.append("Counter-a", 2, [event(3)]);
      expect(more).toEqual({ firstVersion: 3, lastVersion: 3 });
      const stored = Chunk.toReadonlyArray(yield* Stream.runCollect(store.read("Counter-a")));
      expect(stored.map((entry) => entry.version)).toEqual([1, 2, 3]);
      expect(stored.map((entry) => entry.position)).toEqual([1n, 2n, 3n]);
      expect(stored.map((entry) => entry.streamName)).toEqual([
        "Counter-a",
        "Counter-a",
        "Counter-a",
      ]);
      const fromVersion = Chunk.toReadonlyArray(
        yield* Stream.runCollect(store.read("Counter-a", { fromVersion: 3 })),
      );
      expect(fromVersion.map((entry) => entry.version)).toEqual([3]);
    });
    await Effect.runPromise(program.pipe(Effect.provide(InMemoryEventStore)));
  });

  test("expectedVersion mismatch fails with a populated ConcurrencyConflict", async () => {
    const program = Effect.gen(function* () {
      const store = yield* EventStore;
      yield* store.append("Counter-b", 0, [event(1), event(2)]);
      const result = yield* Effect.either(store.append("Counter-b", 0, [event(3)]));
      expect(Either.isLeft(result)).toBe(true);
      if (Either.isLeft(result)) {
        expect(result.left).toBeInstanceOf(ConcurrencyConflict);
        if (!(result.left instanceof ConcurrencyConflict)) throw new Error("expected conflict");
        expect(result.left.entity).toBe("Counter");
        expect(result.left.id).toBe("b");
        expect(result.left.expectedVersion).toBe(0);
        expect(result.left.actualVersion).toBe(2);
      }
    });
    await Effect.runPromise(program.pipe(Effect.provide(InMemoryEventStore)));
  });

  test("concurrent appends to the same stream: exactly one wins", async () => {
    const program = Effect.gen(function* () {
      const store = yield* EventStore;
      const results = yield* Effect.all(
        [
          Effect.either(store.append("Counter-c", 0, [event(1)])),
          Effect.either(store.append("Counter-c", 0, [event(1)])),
        ],
        { concurrency: "unbounded" },
      );
      const winners = results.filter(Either.isRight);
      const losers = results.filter(Either.isLeft);
      expect(winners.length).toBe(1);
      expect(losers.length).toBe(1);
      const stored = Chunk.toReadonlyArray(yield* Stream.runCollect(store.read("Counter-c")));
      expect(stored.length).toBe(1);
    });
    await Effect.runPromise(program.pipe(Effect.provide(InMemoryEventStore)));
  });

  test("readAll returns global order across streams and honors fromPosition/batchSize", async () => {
    const program = Effect.gen(function* () {
      const store = yield* EventStore;
      yield* store.append("Counter-x", 0, [event(1)]);
      yield* store.append("Counter-y", 0, [event(1)]);
      yield* store.append("Counter-x", 1, [event(2)]);
      const all = Chunk.toReadonlyArray(yield* Stream.runCollect(store.readAll()));
      expect(all.map((entry) => [entry.streamName, entry.position])).toEqual([
        ["Counter-x", 1n],
        ["Counter-y", 2n],
        ["Counter-x", 3n],
      ]);
      const tail = Chunk.toReadonlyArray(
        yield* Stream.runCollect(store.readAll({ fromPosition: 2n, batchSize: 1 })),
      );
      expect(tail.map((entry) => entry.position)).toEqual([2n]);
    });
    await Effect.runPromise(program.pipe(Effect.provide(InMemoryEventStore)));
  });

  test("readAll filters by envelope partition, keeping global order and paging", async () => {
    const program = Effect.gen(function* () {
      const store = yield* EventStore;
      yield* store.append("Counter-a1", 0, [partitioned(1, "a")]);
      yield* store.append("Counter-b1", 0, [partitioned(1, "b")]);
      yield* store.append("Counter-a1", 1, [partitioned(2, "a")]);
      yield* store.append("Counter-none", 0, [event(1)]);
      yield* store.append("Counter-b1", 1, [partitioned(2, "b")]);

      const onlyA = yield* collect(store.readAll({ partition: "a" }));
      expect(onlyA.map((entry) => [entry.streamName, entry.position])).toEqual([
        ["Counter-a1", 1n],
        ["Counter-a1", 3n],
      ]);
      const both = yield* collect(store.readAll({ partition: ["a", "b"] }));
      expect(both.map((entry) => entry.position)).toEqual([1n, 2n, 3n, 5n]);
      const all = yield* collect(store.readAll());
      expect(all.map((entry) => entry.position)).toEqual([1n, 2n, 3n, 4n, 5n]);
      const unknown = yield* collect(store.readAll({ partition: "zzz" }));
      expect(unknown).toEqual([]);
      const none = yield* collect(store.readAll({ partition: [] }));
      expect(none).toEqual([]);
      // paging composes with the filter: positions stay the global ones
      const page = yield* collect(
        store.readAll({ partition: "b", fromPosition: 3n, batchSize: 1 }),
      );
      expect(page.map((entry) => entry.position)).toEqual([5n]);
    });
    await Effect.runPromise(program.pipe(Effect.provide(InMemoryEventStore)));
  });

  test("readAll filtered by partition on an unpartitioned store yields nothing", async () => {
    const program = Effect.gen(function* () {
      const store = yield* EventStore;
      yield* store.append("Counter-p", 0, [event(1), event(2)]);
      expect(yield* collect(store.readAll({ partition: "a" }))).toEqual([]);
      expect((yield* collect(store.readAll())).length).toBe(2);
    });
    await Effect.runPromise(program.pipe(Effect.provide(InMemoryEventStore)));
  });

  test("collected reads are stable snapshots unaffected by later appends", async () => {
    const program = Effect.gen(function* () {
      const store = yield* EventStore;
      yield* store.append("Counter-s", 0, [event(1), event(2)]);
      const streamSnapshot = yield* collect(store.read("Counter-s"));
      const globalSnapshot = yield* collect(store.readAll());
      yield* store.append("Counter-s", 2, [event(3)]);
      yield* store.append("Counter-t", 0, [event(1)]);
      expect(streamSnapshot.map((entry) => entry.position)).toEqual([1n, 2n]);
      expect(globalSnapshot.map((entry) => entry.position)).toEqual([1n, 2n]);
      expect((yield* collect(store.read("Counter-s"))).map((entry) => entry.version)).toEqual([
        1, 2, 3,
      ]);
      expect((yield* collect(store.readAll())).map((entry) => entry.position)).toEqual([
        1n,
        2n,
        3n,
        4n,
      ]);
    });
    await Effect.runPromise(program.pipe(Effect.provide(InMemoryEventStore)));
  });

  test("interleaved appends across streams keep contiguous positions and per-stream versions", async () => {
    const program = Effect.gen(function* () {
      const store = yield* EventStore;
      const order = ["Counter-i", "Counter-j", "Counter-i", "Counter-j", "Counter-i"] as const;
      const versions = [0, 0, 1, 1, 2] as const;
      const planned = order.map((stream, index) => ({
        stream,
        expectedVersion: versions[index] ?? 0,
        eventNumber: index + 1,
      }));
      for (const { stream, expectedVersion, eventNumber } of planned) {
        const result = yield* store.append(stream, expectedVersion, [event(eventNumber)]);
        expect(result).toEqual({
          firstVersion: expectedVersion + 1,
          lastVersion: expectedVersion + 1,
        });
      }
      const all = yield* collect(store.readAll());
      expect(all.map((entry) => entry.position)).toEqual([1n, 2n, 3n, 4n, 5n]);
      expect(all.map((entry) => entry.streamName)).toEqual([...order]);
      expect(all.map((entry) => entry.version)).toEqual([1, 1, 2, 2, 3]);
      expect((yield* collect(store.read("Counter-i"))).map((entry) => entry.version)).toEqual([
        1, 2, 3,
      ]);
      expect((yield* collect(store.read("Counter-j"))).map((entry) => entry.version)).toEqual([
        1, 2,
      ]);
    });
    await Effect.runPromise(program.pipe(Effect.provide(InMemoryEventStore)));
  });

  test("empty append at the current version reports the current version and stores nothing", async () => {
    const program = Effect.gen(function* () {
      const store = yield* EventStore;
      yield* store.append("Counter-e", 0, [event(1)]);
      const result = yield* store.append("Counter-e", 1, []);
      expect(result).toEqual({ firstVersion: 1, lastVersion: 1 });
      const emptyNewStream = yield* store.append("Counter-f", 0, []);
      expect(emptyNewStream).toEqual({ firstVersion: 0, lastVersion: 0 });
      expect((yield* collect(store.readAll())).map((entry) => entry.position)).toEqual([1n]);
    });
    await Effect.runPromise(program.pipe(Effect.provide(InMemoryEventStore)));
  });

  test("a conflicting append leaves stored events untouched", async () => {
    const program = Effect.gen(function* () {
      const store = yield* EventStore;
      yield* store.append("Counter-c1", 0, [event(1), event(2)]);
      yield* store.append("Counter-c2", 0, [event(1)]);
      const rejected = yield* Effect.either(store.append("Counter-c1", 0, [event(3)]));
      expect(Either.isLeft(rejected)).toBe(true);
      const all = yield* collect(store.readAll());
      expect(all.map((entry) => [entry.streamName, entry.version, entry.position])).toEqual([
        ["Counter-c1", 1, 1n],
        ["Counter-c1", 2, 2n],
        ["Counter-c2", 1, 3n],
      ]);
      const next = yield* store.append("Counter-c2", 1, [event(2)]);
      expect(next).toEqual({ firstVersion: 2, lastVersion: 2 });
      expect((yield* collect(store.readAll())).at(-1)?.position).toBe(4n);
    });
    await Effect.runPromise(program.pipe(Effect.provide(InMemoryEventStore)));
  });

  test("read fromVersion boundary: exact match, past the end, and missing stream", async () => {
    const program = Effect.gen(function* () {
      const store = yield* EventStore;
      yield* store.append("Counter-b", 0, [event(1), event(2), event(3)]);
      // fromVersion at the first version returns everything
      expect((yield* collect(store.read("Counter-b", { fromVersion: 1 }))).length).toBe(3);
      // fromVersion at an exact middle version returns from there
      const mid = yield* collect(store.read("Counter-b", { fromVersion: 2 }));
      expect(mid.map((entry) => entry.version)).toEqual([2, 3]);
      // fromVersion at the last version returns just that event
      const last = yield* collect(store.read("Counter-b", { fromVersion: 3 }));
      expect(last.map((entry) => entry.version)).toEqual([3]);
      // fromVersion past the end returns nothing
      expect(yield* collect(store.read("Counter-b", { fromVersion: 4 }))).toEqual([]);
      expect(yield* collect(store.read("Counter-b", { fromVersion: 100 }))).toEqual([]);
      // missing stream returns nothing at any fromVersion
      expect(yield* collect(store.read("Counter-missing"))).toEqual([]);
      expect(yield* collect(store.read("Counter-missing", { fromVersion: 5 }))).toEqual([]);
    });
    await Effect.runPromise(program.pipe(Effect.provide(InMemoryEventStore)));
  });

  test("readAll fromPosition boundary: exact match, past the end, and empty store", async () => {
    const program = Effect.gen(function* () {
      const store = yield* EventStore;
      // Empty store: any fromPosition yields nothing
      expect(yield* collect(store.readAll())).toEqual([]);
      expect(yield* collect(store.readAll({ fromPosition: 1n }))).toEqual([]);
      expect(yield* collect(store.readAll({ fromPosition: 100n }))).toEqual([]);

      yield* store.append("Counter-p1", 0, [event(1)]);
      yield* store.append("Counter-p2", 0, [event(1)]);
      yield* store.append("Counter-p1", 1, [event(2)]);
      // Positions are 1, 2, 3
      expect((yield* collect(store.readAll({ fromPosition: 1n }))).length).toBe(3);
      const mid = yield* collect(store.readAll({ fromPosition: 2n }));
      expect(mid.map((entry) => entry.position)).toEqual([2n, 3n]);
      const last = yield* collect(store.readAll({ fromPosition: 3n }));
      expect(last.map((entry) => entry.position)).toEqual([3n]);
      // fromPosition past the end returns nothing
      expect(yield* collect(store.readAll({ fromPosition: 4n }))).toEqual([]);
      expect(yield* collect(store.readAll({ fromPosition: 1000n }))).toEqual([]);
    });
    await Effect.runPromise(program.pipe(Effect.provide(InMemoryEventStore)));
  });

  test("readAll fromPosition composes with partition filter and batchSize at boundaries", async () => {
    const program = Effect.gen(function* () {
      const store = yield* EventStore;
      // Positions: 1(a), 2(b), 3(a), 4(none), 5(b), 6(a)
      yield* store.append("Counter-f1", 0, [partitioned(1, "a")]);
      yield* store.append("Counter-f2", 0, [partitioned(1, "b")]);
      yield* store.append("Counter-f1", 1, [partitioned(2, "a")]);
      yield* store.append("Counter-f3", 0, [event(1)]);
      yield* store.append("Counter-f2", 1, [partitioned(2, "b")]);
      yield* store.append("Counter-f1", 2, [partitioned(3, "a")]);

      // Partition filter starting mid-log: only matching events from that position
      const fromMid = yield* collect(store.readAll({ partition: "a", fromPosition: 3n }));
      expect(fromMid.map((entry) => entry.position)).toEqual([3n, 6n]);
      // Partition filter from past the end
      expect(yield* collect(store.readAll({ partition: "a", fromPosition: 7n }))).toEqual([]);
      // Partition filter from the very start
      const fromStart = yield* collect(store.readAll({ partition: "b", fromPosition: 1n }));
      expect(fromStart.map((entry) => entry.position)).toEqual([2n, 5n]);
      // batchSize caps the filtered+positioned result
      const paged = yield* collect(
        store.readAll({ partition: "a", fromPosition: 1n, batchSize: 2 }),
      );
      expect(paged.map((entry) => entry.position)).toEqual([1n, 3n]);
      // batchSize without partition from a mid position
      const pagedAll = yield* collect(store.readAll({ fromPosition: 2n, batchSize: 2 }));
      expect(pagedAll.map((entry) => entry.position)).toEqual([2n, 3n]);
      // batchSize larger than remaining events
      const pagedBig = yield* collect(store.readAll({ fromPosition: 5n, batchSize: 100 }));
      expect(pagedBig.map((entry) => entry.position)).toEqual([5n, 6n]);
    });
    await Effect.runPromise(program.pipe(Effect.provide(InMemoryEventStore)));
  });

  test("read/readAll binary search stays correct across a larger log with interleaved streams", async () => {
    const program = Effect.gen(function* () {
      const store = yield* EventStore;
      const streams = 7;
      const perStream = 50;
      const total = streams * perStream;
      for (let i = 0; i < total; i++) {
        const stream = `Counter-L${i % streams}`;
        const version = Math.floor(i / streams);
        yield* store.append(stream, version, [event(version + 1)]);
      }
      // Verify every possible fromPosition returns the exact suffix
      for (let from = 1; from <= total + 2; from++) {
        const result = yield* collect(store.readAll({ fromPosition: BigInt(from) }));
        expect(result.length).toBe(Math.max(0, total - from + 1));
        for (let i = 0; i < result.length; i++) {
          expect(result[i]?.position).toBe(BigInt(from + i));
        }
      }
      // Verify every possible fromVersion on one stream returns the exact suffix
      for (let from = 1; from <= perStream + 2; from++) {
        const result = yield* collect(store.read("Counter-L0", { fromVersion: from }));
        expect(result.length).toBe(Math.max(0, perStream - from + 1));
        for (let i = 0; i < result.length; i++) {
          expect(result[i]?.version).toBe(from + i);
        }
      }
      // Verify batched reads at every offset return the exact window
      for (let from = 1; from <= total; from += 13) {
        const result = yield* collect(store.readAll({ fromPosition: BigInt(from), batchSize: 17 }));
        const expected = Math.min(17, total - from + 1);
        expect(result.length).toBe(expected);
        for (let i = 0; i < result.length; i++) {
          expect(result[i]?.position).toBe(BigInt(from + i));
        }
      }
    });
    await Effect.runPromise(program.pipe(Effect.provide(InMemoryEventStore)));
  });
});
