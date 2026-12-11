import type { Capsule } from "../capsule/intake.js";
import { hash, index, slots, type Slot } from "../capsule/layout.js";
import { decode, type Step } from "../capsule/payload.js";
import { review } from "../dispatch/witness.js";
import { shift } from "./shift.js";
import { exceptions } from "./exceptions.js";
import type { Batch } from "./replay.js";

export interface PhysicalLocation {
  label: string;
  serial: string;
  slot: Slot | null;
  edition: number | null;
  declaredBatch: number | null;
  offset: number;
  size: number;
  digest: string | null;
}

export interface TraceFinding {
  kind: "unrecognized-entry" | "wrong-batch";
  reason: string;
  location: PhysicalLocation;
  trueOwner?: { batch: number; basis: string };
}

export interface PendingBatch {
  batch: number;
  state: string;
  reasons: string[];
}

export interface DeliveryTrace {
  capsules: { label: string; serial: string; closed: boolean; issueCodes: string[] }[];
  findings: TraceFinding[];
  issued: { batch: number; family: number; amount: number }[];
  pending: PendingBatch[];
  totals: { capsules: number; batches: number; issued: number; held: number; findings: number };
}

const headerSize = 24;
const rowSize = 32;

interface RowView {
  slot: Slot | undefined;
  edition: number;
  batch: number;
  offset: number;
  size: number;
  fingerprint: string;
}

function readRow(bytes: Buffer, row: number): RowView {
  const p = headerSize + row * rowSize;
  return {
    slot: slots[bytes[p] - 1],
    edition: bytes[p + 1],
    batch: bytes.readUInt32BE(p + 4),
    offset: bytes.readUInt32BE(p + 8),
    size: bytes.readUInt32BE(p + 12),
    fingerprint: bytes.subarray(p + 16, p + rowSize).toString("hex"),
  };
}

function locationOf(label: string, serial: string, row: RowView, bytes: Buffer, bodyEnd: number): PhysicalLocation {
  let digest: string | null = row.fingerprint;
  if (row.offset < headerSize || row.size === 0 || row.offset + row.size > bodyEnd ||
      row.offset + row.size > bytes.length) {
    digest = null;
  } else {
    digest = hash(bytes.subarray(row.offset, row.offset + row.size)).subarray(0, 16).toString("hex");
  }
  return {
    label, serial, slot: row.slot ?? null, edition: row.edition, declaredBatch: row.batch,
    offset: row.offset, size: row.size, digest,
  };
}

/**
 * A row that never became an entry means the reader itself could not admit the
 * piece (unknown slot/edition, malformed extent). The bytes are still located
 * and fingerprinted so the original record can be recovered by a newer reader.
 */
function unrecognizedFindings(capsule: Capsule, serial: string, issues: { code: string; location: number }[]): TraceFinding[] {
  const bytes = capsule.bytes;
  const count = bytes.readUInt16BE(4);
  const bodyEnd = bytes.readUInt32BE(16);
  const seen = new Set<number>();
  const findings: TraceFinding[] = [];
  for (const issue of issues) {
    if (issue.code !== "entry-invalid" || seen.has(issue.location)) continue;
    seen.add(issue.location);
    const rowNumber = (issue.location - headerSize) / rowSize;
    if (!Number.isInteger(rowNumber) || rowNumber < 0 || rowNumber >= count) continue;
    const row = readRow(bytes, rowNumber);
    const reason = row.edition !== 1 && row.edition !== 2
      ? "directory row declares unsupported edition " + row.edition + "; reader accepts only editions 1 and 2"
      : !row.slot
        ? "directory row declares an unknown slot code"
        : "directory row failed structural validation";
    findings.push({ kind: "unrecognized-entry", reason, location: locationOf(capsule.label, serial, row, bytes, bodyEnd) });
  }
  return findings;
}

function expectedPhase(batch: Batch, sequence: number): number | undefined {
  const recipe = batch.recipe?.value;
  if (!recipe) return undefined;
  return recipe.phases[(sequence - 1) % recipe.phases.length];
}

/**
 * Fingerprint-valid, decodable pieces whose content does not fit the batch
 * named in the directory. The true owner is inferred from recipe phase order
 * and the gap left in another batch's replay.
 */
function misfiledFindings(input: Capsule[], result: ReturnType<typeof review>): TraceFinding[] {
  const traces = new Map(result.batches.map(row => [row.trace.number, row.trace]));
  const appliedSequences = new Map<number, Set<number>>();
  for (const row of result.batches) {
    appliedSequences.set(row.trace.number, new Set(row.trace.steps.map(step => step.step.sequence)));
  }
  const findings: TraceFinding[] = [];
  for (const capsule of input) {
    let indexed;
    try {
      indexed = index(capsule.bytes);
    } catch {
      continue;
    }
    for (const entry of indexed.entries) {
      if (entry.slot !== "step") continue;
      let step: Step;
      try {
        step = decode(entry, capsule.bytes.subarray(entry.offset, entry.offset + entry.size)) as Step;
      } catch {
        continue;
      }
      const declared = traces.get(entry.batch);
      const wantedHere = declared ? expectedPhase(declared, step.sequence) : undefined;
      if (wantedHere === step.phase) continue;
      const owners: number[] = [];
      for (const [number, trace] of traces) {
        if (number === entry.batch || !trace.recipe) continue;
        if (expectedPhase(trace, step.sequence) !== step.phase) continue;
        if (appliedSequences.get(number)?.has(step.sequence)) continue;
        owners.push(number);
      }
      owners.sort((a, b) => a - b);
      const owner = owners[0];
      findings.push({
        kind: "wrong-batch",
        reason: "step phase " + step.phase + " at sequence " + step.sequence +
          (wantedHere === undefined ? " has no matching recipe in declared batch " + entry.batch
            : " does not match phase " + wantedHere + " required by declared batch " + entry.batch),
        location: {
          label: capsule.label, serial: indexed.serial.toString(), slot: entry.slot, edition: entry.edition,
          declaredBatch: entry.batch, offset: entry.offset, size: entry.size, digest: entry.fingerprint,
        },
        ...(owner === undefined ? {} : {
          trueOwner: {
            batch: owner,
            basis: "batch " + owner + " recipe expects phase " + step.phase + " at sequence " +
              step.sequence + " and its replay has no applied record there",
          },
        }),
      });
    }
  }
  return findings;
}

export function traceDelivery(input: Capsule[]): DeliveryTrace {
  const result = review(input);
  const findings: TraceFinding[] = [];
  for (const capsule of input) {
    try {
      const indexed = index(capsule.bytes);
      findings.push(...unrecognizedFindings(capsule, indexed.serial.toString(), indexed.issues));
    } catch {
      // Unrecognizable headers already surface on the capsule report.
    }
  }
  findings.push(...misfiledFindings(input, result));
  findings.sort((a, b) =>
    a.location.label.localeCompare(b.location.label) || a.location.offset - b.location.offset);
  const summary = shift(result);
  const pending: PendingBatch[] = exceptions(result).map(row => ({
    batch: row.batch, state: row.state, reasons: row.reasons,
  }));
  return {
    capsules: result.capsules.map(row => ({
      label: row.label, serial: row.serial ?? "", closed: row.closed,
      issueCodes: row.issues.map(issue => issue.code),
    })),
    findings,
    issued: summary.accepted,
    pending,
    totals: {
      capsules: result.capsules.length,
      batches: result.batches.length,
      issued: summary.accepted.length,
      held: pending.length,
      findings: findings.length,
    },
  };
}
