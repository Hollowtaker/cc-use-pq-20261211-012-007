import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { encode, type Payload } from "../src/capsule/payload.js";
import { hash, index, wrap, type Piece } from "../src/capsule/layout.js";
import type { Capsule } from "../src/capsule/intake.js";
import { traceDelivery } from "../src/quality/trace.js";

const exec = promisify(execFile);
const totalBatches = 100;
const perCapsule = 25;
const trailerSize = 16;

/** Build a self-consistent closed capsule for one batch with batch-unique phases. */
function batchPieces(b: number): Piece[] {
  const phaseA = 1000 + b;
  const phaseB = 2000 + b;
  const rows: Payload[] = [
    { slot: "recipe", revision: 1, family: 2, phases: [phaseA, phaseB], limit: 900 },
    { slot: "step", phase: phaseA, sequence: 1, start: 10, finish: 12, area: 600, amount: 20 + b },
    { slot: "step", phase: phaseB, sequence: 2, start: 12, finish: 19, area: 800, amount: 30 + b },
    { slot: "check", first: 1, last: 2, result: "accept", measured: 80 },
    { slot: "close", count: 2, last: 2, amount: 50 + 2 * b },
  ];
  return rows.map((row, i) => encode(b, i % 2 ? 1 : 2, row));
}

function directoryRow(bytes: Buffer, entryOffset: number): number {
  const count = bytes.readUInt16BE(4);
  for (let row = 0; row < count; row++) {
    const p = 24 + row * 32;
    if (bytes.readUInt32BE(p + 8) === entryOffset) return p;
  }
  throw new Error("directory row not found");
}

/** Recompute the CTOK footer so the capsule remains sealed after a directory edit. */
function reseal(bytes: Buffer): Buffer {
  const bodyEnd = bytes.readUInt32BE(16);
  hash(bytes.subarray(0, bodyEnd)).subarray(0, 12).copy(bytes, bodyEnd + 4);
  assert.equal(bytes.length, bodyEnd + trailerSize);
  return bytes;
}

async function main(): Promise<void> {
  const folder = await mkdtemp(join(tmpdir(), "coating-truck-"));
  try {
    const capsules: Capsule[] = [];
    const manifestEntries: { label: string; file: string }[] = [];
    let serial = 5000n;

    for (let group = 0; group < totalBatches / perCapsule; group++) {
      const label = "Truck" + group;
      const first = group * perCapsule + 1;
      const last = first + perCapsule - 1;
      const pieces: Piece[] = [];
      for (let b = first; b <= last; b++) pieces.push(...batchPieces(b));
      const bytes = wrap(serial + 900_000n, pieces);
      capsules.push({ label, bytes });
      serial += 1000n;
    }

    // Error 1: batch 1's inspection directory row is republished with an
    // unsupported edition. An edition 1/2 reader cannot admit the entry, but
    // the payload bytes stay in place and remain fingerprintable.
    {
      const truck = capsules[0]!;
      const check = index(truck.bytes).entries.find(e => e.batch === 1 && e.slot === "check")!;
      const row = directoryRow(truck.bytes, check.offset);
      assert.ok(truck.bytes[row + 1] === 1 || truck.bytes[row + 1] === 2);
      truck.bytes[row + 1] = 3;
      reseal(truck.bytes);
    }

    // Error 2: batch 2's second stage record was packed under batch 1's
    // identity (batch 1 is the batch already damaged by error 1, so no third
    // batch is disturbed). The piece itself is intact and decodable; its
    // content belongs to batch 2 and does not fit batch 1's recipe.
    {
      const truck = capsules[0]!;
      const entries = index(truck.bytes).entries;
      const foreign = entries.filter(e => e.batch === 2 && e.slot === "step").at(-1)!;
      const row = directoryRow(truck.bytes, foreign.offset);
      truck.bytes.writeUInt32BE(1, row + 4);
      reseal(truck.bytes);
    }

    for (const [i, capsule] of capsules.entries()) {
      const file = "truck-" + i + ".bin";
      await writeFile(join(folder, file), capsule.bytes);
      manifestEntries.push({ label: capsule.label, file });
    }
    const manifest = join(folder, "manifest.json");
    await writeFile(manifest, JSON.stringify({ capsules: manifestEntries }));

    // Read-to-output timing over the whole delivery.
    const started = performance.now();
    const traced = traceDelivery(capsules);
    const elapsedMs = performance.now() - started;

    assert.equal(traced.totals.capsules, 4);
    assert.equal(traced.totals.batches, totalBatches);
    assert.equal(traced.totals.findings, 2, "exactly two misplaced pieces");
    assert.equal(traced.totals.issued, totalBatches - 2);
    assert.equal(traced.totals.held, 2);
    assert.deepEqual(traced.pending.map(p => p.batch).sort((a, b) => a - b), [1, 2]);

    const [unrecognized, misfiled] = traced.findings;
    assert.equal(unrecognized?.kind, "unrecognized-entry");
    assert.equal(unrecognized.location.declaredBatch, 1);
    assert.equal(unrecognized.location.slot, "check");
    assert.equal(unrecognized.location.edition, 3);
    assert.match(unrecognized.reason, /unsupported edition 3/);
    assert.ok(unrecognized.location.digest, "original bytes remain fingerprintable");

    assert.equal(misfiled?.kind, "wrong-batch");
    assert.equal(misfiled.location.declaredBatch, 1);
    assert.equal(misfiled.trueOwner?.batch, 2);
    assert.equal(misfiled.location.slot, "step");

    // Every other batch is still clearable; the two held identities are isolated.
    const held = new Set(traced.pending.map(p => p.batch));
    for (const issued of traced.issued) assert.ok(!held.has(issued.batch));

    // The CLI produces the same verdict and exits non-zero while findings exist.
    let cliOutput: string;
    try {
      cliOutput = (await exec(process.execPath, [join(process.cwd(), "dist/src/cli.js"), "trace", manifest])).stdout;
    } catch (error) {
      const failure = error as { code?: number; stdout?: string };
      assert.equal(failure.code, 1);
      cliOutput = failure.stdout ?? "";
    }
    const fromCli = JSON.parse(cliOutput);
    assert.equal(fromCli.totals.findings, 2);
    assert.equal(fromCli.issued.length, totalBatches - 2);
    assert.equal(fromCli.pending.map((p: { batch: number }) => p.batch).sort((a: number, b: number) => a - b).join(","), "1,2");

    console.log(JSON.stringify({
      batches: totalBatches,
      capsules: traced.totals.capsules,
      issued: traced.totals.issued,
      held: traced.pending,
      findings: traced.findings,
      elapsedMs: Number(elapsedMs.toFixed(2)),
      withinFiveSeconds: elapsedMs < 5000,
      manifest,
    }, null, 2));
    assert.ok(elapsedMs < 5000, "read-to-output exceeded five seconds");
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
