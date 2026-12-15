// Regression checks for the sizing model in calc.ts. Requires Node.js 23.6 or later (TypeScript type
// stripping); exits with 1 when a check fails:
//   node theme/storage-calculator/checks.mjs
import fs from 'node:fs';

import { ASSUMPTIONS, DEFAULT_INPUTS, DEFAULT_TOPIC, GiB, estimate, hoursToAdd } from './calc.ts';

const data = JSON.parse(fs.readFileSync(new URL('./data.json', import.meta.url), 'utf8'));
const MiB = 1024 * 1024;
const budget = ASSUMPTIONS.maxMapCount / 2;
let checks = 0;
let failures = 0;
const check = (ok, message) => {
  checks++;
  if (!ok) {
    failures++;
    console.log(`FAIL: ${message}`);
  }
};
const near = (a, b, tolerance) => Math.abs(a - b) <= tolerance;
const topic = (o = {}) => ({ ...DEFAULT_TOPIC, ...o });
const run = (topics) => estimate(data, { ...DEFAULT_INPUTS, topics });
const maps = (e) => e.topics.reduce((s, t) => s + 2 * t.current.segmentsPerBroker, 0);
const apply = (topics, i, s) => topics.map((t, j) => (j === i ? { ...t, segmentBytes: s.segmentBytes, segmentRollHours: s.rollHours } : t));
const openWarning = (e, i) => e.warnings.find((w) => w.startsWith(`Topic ${i + 1}: a segment stays open`));

// The default example that the guide walks through.
const d = run([topic()]);
check(d.current.pvcGi === 1292, `default size ${d.current.pvcGi}Gi`);
check(near(d.margins.hoursToFull, 72.8, 0.1) && near(d.margins.doubledHoursToFull, 72.8, 0.1), 'default margins');
check(d.suggestions[0] === null, 'no suggestion for the default topic');

// hoursToAdd: topics grow at their own rates until their own limits.
check(hoursToAdd([{ rate: 1, limit: Infinity }], 3600) === 1, 'hoursToAdd without a limit');
check(hoursToAdd([{ rate: 1, limit: 10 }], 20) === Infinity, 'hoursToAdd that levels off first');

// Twice the traffic with topics that level off at different times.
const capped = run([topic({ dailyBytes: 1e12, retentionBytes: GiB }), topic()]);
check(near(capped.margins.doubledHoursToFull, 73.2, 0.5), `doubled, capped topic: ${capped.margins.doubledHoursToFull} h`);
const mixed = run([topic({ retentionHours: 6, segmentBytes: 64 * MiB, segmentRollHours: 1 }), topic({ dailyBytes: 20e9 })]);
check(near(mixed.margins.doubledHoursToFull, 58.5, 0.5), `doubled, mixed retention: ${mixed.margins.doubledHoursToFull} h`);

// retention.bytes: a binding limit stops growth; the warning looks at the busiest partitions.
const bound = run([topic({ retentionBytes: 100 * GiB })]);
check(bound.margins.hoursToFull === Infinity, 'a topic at its retention.bytes limit never fills the volume');
const busiest = run([topic({ kMeasured: 1, retentionBytes: 135 * GiB })]);
check(busiest.warnings.some((w) => w.includes('busiest partitions reach retention.bytes')), 'busiest partitions reach retention.bytes');
check(!busiest.topics[0].current.capped, 'an average partition does not reach 135 GiB');

// Suggestions, over a grid: they never make a topic larger or exceed half of vm.max_map_count, and
// once applied, a warning that remains gives the memory maps as the reason.
let offered = 0;
for (const gb of [0.01, 0.1, 1, 10, 100, 1000]) {
  for (const partitions of [1, 6, 60, 300, 1000]) {
    for (const retentionHours of [1, 2, 4, 12, 24, 84, 168, 720]) {
      for (const count of [1, 3, 4]) {
        const topics = Array.from({ length: count }, () => topic({ dailyBytes: gb * 1e9, partitions, retentionHours }));
        const name = `${gb} GB, ${partitions} partitions, ${retentionHours} h, ${count} topics`;
        const before = run(topics);
        const s = before.suggestions[0];
        if (!s) continue;
        offered++;
        const after = run(apply(topics, 0, s));
        if (s.reason === 'space') check(after.topics[0].current.total <= before.topics[0].current.total, `larger: ${name}`);
        check(maps(after) <= budget || maps(after) < maps(before), `memory maps ${maps(after)}: ${name}`);
        const all = run(topics.map((t) => ({ ...t, segmentBytes: s.segmentBytes, segmentRollHours: s.rollHours })));
        const left = openWarning(all, 0);
        check(!left || left.includes('memory maps'), `advice after the suggestion: ${name}`);
      }
    }
  }
}
check(offered > 100, `suggestions offered: ${offered}`);

console.log(`${checks} checks, ${failures} failed`);
process.exitCode = failures ? 1 : 0;
