// Prints the worked examples of docs/en/how_to/15-storage-sizing.mdx from the same
// model the calculator runs. Requires Node.js 23.6 or later (TypeScript type stripping):
//   node theme/storage-calculator/examples.mjs
import fs from 'node:fs';

import { DEFAULT_INPUTS, DEFAULT_TOPIC, GiB, estimate, reductions } from './calc.ts';

const data = JSON.parse(fs.readFileSync(new URL('./data.json', import.meta.url), 'utf8'));
const MiB = 1024 * 1024;
const size = (b) => (b >= GiB ? `${+(b / GiB).toFixed(1)} GiB` : `${Math.round(b / MiB)} MiB`);
const one = (topic) => estimate(data, { ...DEFAULT_INPUTS, topics: [{ ...DEFAULT_TOPIC, ...topic }] });

const d = one({});
const t = d.topics[0];
console.log('Default inputs:', JSON.stringify(DEFAULT_INPUTS));
console.log(`k ${t.kChoice.k.toFixed(3)} (${t.kChoice.basis}, ${Math.round(t.kChoice.rate)} records/s per partition)`);
console.log(`r ${(t.partitionRate / 1e3).toFixed(1)} KB/s, replicas per broker ${t.replicasPerBroker}, topic peak per broker ${size(t.current.total)}`);
for (const p of d.current.parts) console.log(`  ${p.label}: ${size(p.bytes)}`);
console.log(`used ${size(d.current.usedBytes)} -> ${d.fields.join(' and ')}: ${d.current.pvcGi}Gi; suggested segments ${size(t.recommended.segmentBytes)} / ${t.recommended.rollHours} h -> ${d.recommended.pvcGi}Gi`);
const m = d.margins;
console.log(`margins: busiest broker gains ${size(m.writeRate * 3600)} per hour; nothing deleted: alert after ${m.hoursToAlert.toFixed(1)} h, full after ${m.hoursToFull.toFixed(1)} h; twice the traffic: peak ${size(m.doubledUsedBytes)} (${Math.round((m.doubledUsedBytes / d.current.usableBytes) * 100)}% of the volume)\n`);

console.log('| Daily volume | Compression | `k` | Storage size | Suggested segments | Storage size with them |');
console.log('| --- | --- | --- | --- | --- | --- |');
for (const gb of [1, 10, 100, 500]) {
  for (const codec of ['none', 'zstd']) {
    const e = one({ dailyBytes: gb * 1e9, codec });
    const r = e.topics[0].recommended;
    console.log(`| ${gb} GB | ${codec === 'none' ? 'None' : '`zstd`'} | ${e.topics[0].kChoice.k.toFixed(2)} | ${e.current.pvcGi}Gi | ${size(r.segmentBytes)}, ${r.rollHours} h | ${e.recommended.pvcGi}Gi |`);
  }
}

console.log('\nThe same 100 GB per day spread over more partitions:\n');
console.log('| Partitions | Default segments | Suggested segments | `zstd` with keys, suggested segments |');
console.log('| --- | --- | --- | --- |');
for (const p of [6, 30, 300, 1000]) {
  const plain = one({ partitions: p });
  const keyed = one({ partitions: p, codec: 'zstd', keyed: true });
  console.log(`| ${p} | ${plain.current.pvcGi}Gi | ${plain.recommended.pvcGi}Gi | ${keyed.recommended.pvcGi}Gi (\`k\` ${keyed.topics[0].kChoice.k.toFixed(2)}) |`);
}
console.log('\nzstd without keys, suggested segments:', [6, 30, 300, 1000].map((p) => `${p}: ${one({ partitions: p, codec: 'zstd' }).recommended.pvcGi}Gi`).join(', '));

// What a 5Gi volume (the Web Console's default for shared nodes) holds with the default topic.
for (const codec of ['none', 'zstd']) {
  let lo = 0;
  let hi = 1e13;
  for (let i = 0; i < 100; i++) {
    const mid = (lo + hi) / 2;
    if (one({ dailyBytes: mid, codec }).current.pvcGi <= 5) lo = mid;
    else hi = mid;
  }
  console.log(`5Gi holds ${(lo / 1e9).toFixed(2)} GB/day (${codec})`);
}

// Ways to reduce the size, each change on its own, for the default topic at several volumes. The
// retention column halves the retention period with the suggested segments, and in brackets alone.
console.log('\n| Daily volume | Compression | Storage size | `zstd` | Suggested segments | Retention 84 hours with suggested segments (alone) | 2 Message Replicas | Full batches: `k` |');
console.log('| --- | --- | --- | --- | --- | --- | --- | --- |');
for (const gb of [1, 10, 100]) {
  for (const codec of ['none', 'zstd']) {
    const topic = { ...DEFAULT_TOPIC, dailyBytes: gb * 1e9, codec };
    const input = { ...DEFAULT_INPUTS, topics: [topic] };
    const e = estimate(data, input);
    const r = reductions(data, input, e);
    const half = estimate(data, { ...input, topics: [{ ...topic, retentionHours: 84 }] });
    const hs = half.topics[0].recommended;
    const fb = r.fullBatches.map((b) => `${b.kFull.toFixed(2)} instead of ${b.k.toFixed(2)}, ${Math.round(b.rate)}/s, fill ${Math.round(b.fillMs)} ms`).join(', ') || '-';
    console.log(`| ${gb} GB | ${codec} | ${e.current.pvcGi}Gi | ${r.zstdGi ?? '-'}${r.zstdGi ? 'Gi' : ''} | ${e.recommended.pvcGi}Gi | ${half.recommended.pvcGi}Gi (${half.current.pvcGi}Gi; ${hs.segmentBytes / MiB} MiB, ${hs.rollHours} h) | ${r.twoReplicasGi}Gi | ${fb} |`);
  }
}

// A segment that does not fill within the retention period, and a retention.bytes limit.
for (const [label, topic] of [
  ['1 GB/day, 84 h, default segments', { dailyBytes: 1e9, retentionHours: 84 }],
  ['1 GB/day, 84 h, 32 MiB / 12 h', { dailyBytes: 1e9, retentionHours: 84, segmentBytes: 32 * MiB, segmentRollHours: 12 }],
  ['100 GB/day, retention.bytes 100 GiB', { retentionBytes: 100 * GiB }],
]) {
  const e = one(topic);
  const c = e.topics[0].current;
  console.log(`\n${label}: ${e.current.pvcGi}Gi; segment open ${(c.tFill / 3600).toFixed(1)} h until ${c.closesBy}; keeps ${(c.retainedSeconds / 3600).toFixed(1)} h; twice the traffic peak ${size(e.margins.doubledUsedBytes)}`);
  for (const w of e.warnings) console.log(`  ! ${w}`);
}
