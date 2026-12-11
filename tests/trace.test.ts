import { test } from "node:test";
import assert from "node:assert/strict";
import { hash, index, wrap, type Piece } from "../src/capsule/layout.js";
import { encode, type Payload } from "../src/capsule/payload.js";
import { traceDelivery } from "../src/quality/trace.js";
import type { Capsule } from "../src/capsule/intake.js";
import { batch, capsule, recipe } from "./case.js";

function reseal(bytes: Buffer): Buffer {
  const bodyEnd = bytes.readUInt32BE(16);
  hash(bytes.subarray(0, bodyEnd)).subarray(0, 12).copy(bytes, bodyEnd + 4);
  return bytes;
}

function rowAt(bytes: Buffer, entryOffset: number): number {
  const count = bytes.readUInt16BE(4);
  for (let row = 0; row < count; row++) {
    const p = 24 + row * 32;
    if (bytes.readUInt32BE(p + 8) === entryOffset) return p;
  }
  throw new Error("row not found");
}

function distinctCapsule(label: string, serial: bigint, id: number, phaseB: number): Capsule {
  const rows: Payload[] = [
    { slot: "recipe", revision: 7, family: 2, phases: [4, phaseB], limit: 90 },
    { slot: "step", phase: 4, sequence: 1, start: 10, finish: 12, area: 600, amount: 25 },
    { slot: "step", phase: phaseB, sequence: 2, start: 12, finish: 19, area: 800, amount: 35 },
    { slot: "check", first: 1, last: 2, result: "accept", measured: 81 },
    { slot: "close", count: 2, last: 2, amount: 60 },
  ];
  return capsule(label, serial, rows, id);
}

test("clean delivery reports no trace findings and issues every batch", () => {
  const input = [capsule("LineA", 31n, recipe())];
  const traced = traceDelivery(input);
  assert.deepEqual(traced.findings, []);
  assert.deepEqual(traced.issued.map(row => row.batch), [batch]);
  assert.deepEqual(traced.pending, []);
  assert.equal(traced.totals.held, 0);
  assert.equal(traced.capsules[0].issueCodes.length, 0);
});

test("unsupported edition is reported as an unreadable entry while its original location stays traceable", () => {
  const damaged = capsule("OldReader", 41n, recipe());
  const target = index(damaged.bytes).entries.find(entry => entry.slot === "check")!;
  const row = rowAt(damaged.bytes, target.offset);
  damaged.bytes[row + 1] = 3;
  reseal(damaged.bytes);
  assert.deepEqual(index(damaged.bytes).issues.map(issue => issue.code), ["entry-invalid"]);

  const traced = traceDelivery([damaged]);
  assert.equal(traced.findings.length, 1);
  const finding = traced.findings[0]!;
  assert.equal(finding.kind, "unrecognized-entry");
  assert.equal(finding.location.label, "OldReader");
  assert.equal(finding.location.slot, "check");
  assert.equal(finding.location.edition, 3);
  assert.equal(finding.location.declaredBatch, batch);
  assert.equal(finding.location.offset, target.offset);
  assert.equal(finding.location.digest, target.fingerprint);
  assert.match(finding.reason, /unsupported edition 3/);
  assert.deepEqual(traced.pending.map(row => row.batch), [batch]);
  assert.deepEqual(traced.issued, []);
});

test("fingerprint-valid piece filed under another batch is distinguished from an unreadable entry", () => {
  // Host recipe expects phase 7 at sequence 2; donor's stage carries phase 6.
  const host = distinctCapsule("Host", 51n, 3, 7);
  const check = index(host.bytes).entries.find(entry => entry.batch === 3 && entry.slot === "check")!;
  host.bytes[rowAt(host.bytes, check.offset) + 1] = 3;
  reseal(host.bytes);

  const donor = distinctCapsule("Donor", 52n, 2, 6);
  const foreign = index(donor.bytes).entries
    .filter(entry => entry.batch === 2 && entry.slot === "step").at(-1)!;
  donor.bytes.writeUInt32BE(3, rowAt(donor.bytes, foreign.offset) + 4);
  reseal(donor.bytes);
  assert.deepEqual(index(donor.bytes).issues.map(issue => issue.code), []);

  const traced = traceDelivery([host, donor]);
  const misfiled = traced.findings.find(finding => finding.kind === "wrong-batch");
  assert.ok(misfiled, "wrong-batch finding present");
  assert.equal(misfiled!.location.declaredBatch, 3);
  assert.equal(misfiled!.location.digest, foreign.fingerprint);
  assert.equal(misfiled!.location.offset, foreign.offset);
  assert.equal(misfiled!.trueOwner?.batch, 2);
  assert.equal(traced.findings.some(finding => finding.kind === "unrecognized-entry"), true);
  assert.deepEqual(traced.pending.map(row => row.batch).sort((a, b) => a - b), [2, 3]);
  assert.deepEqual(traced.issued, []);
});

test("both error kinds coexist and untouched batches still dispatch", () => {
  const clean = distinctCapsule("Clean", 61n, 4, 8);
  const damaged = distinctCapsule("Damaged", 62n, 1, 7);
  const checkRow = rowAt(damaged.bytes,
    index(damaged.bytes).entries.find(entry => entry.batch === 1 && entry.slot === "check")!.offset);
  // Error A: an old reader rejects the edition-3 check row of batch 1.
  damaged.bytes[checkRow + 1] = 3;
  reseal(damaged.bytes);

  const donor = distinctCapsule("Donor", 63n, 2, 6);
  const moved = index(donor.bytes).entries
    .filter(entry => entry.batch === 2 && entry.slot === "step").at(-1)!;
  // Error B: batch 2's intact stage record is relabelled as the already-held batch 1.
  donor.bytes.writeUInt32BE(1, rowAt(donor.bytes, moved.offset) + 4);
  reseal(donor.bytes);

  const traced = traceDelivery([clean, damaged, donor]);
  assert.equal(traced.totals.findings, 2);
  assert.deepEqual(traced.findings.map(finding => finding.kind).sort(),
    ["unrecognized-entry", "wrong-batch"]);
  assert.deepEqual(traced.issued.map(row => row.batch), [4]);
  assert.deepEqual(traced.pending.map(row => row.batch).sort((a, b) => a - b), [1, 2]);
  assert.ok(traced.pending.find(row => row.batch === 1)!.reasons.join(";").includes("inspection"));
  // wrap still refuses to build a piece with an unknown edition directly.
  const bad: Piece = { ...encode(batch, 2, recipe()[1]!), edition: 3 };
  assert.throws(() => wrap(7n, [bad]), /invalid piece/);
});
