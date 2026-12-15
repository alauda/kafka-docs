/**
 * Broker storage sizing model behind the calculator on
 * docs/en/how_to/15-storage-sizing.mdx, and the source of the worked examples on that
 * page (`node theme/storage-calculator/examples.mjs` prints them). Keep the page text in step with
 * the constants below.
 *
 * Per partition replica, with r the on-disk bytes per second written to it:
 *   t_fill = min(segment.bytes / r, segment roll time)
 *   peak   = r * (retention + t_fill + retention check interval + file delete delay)
 * Kafka deletes whole segments, oldest first, once the newest record in a segment is older than the
 * retention period; the next retention check finds them and the files stay for the delete delay. In
 * a partition that keeps receiving records the active segment always holds new records, so the
 * oldest segment holds up to t_fill of data beyond the retention period.
 * A broker holds ceil(partitions * replicas / brokers) replicas of each topic; the topics add up.
 */

export type Codec = 'none' | 'gzip' | 'snappy' | 'lz4' | 'zstd';
export type Layout = 'dedicated' | 'combined';

/** Measured tables, from data.json. */
export interface SizingData {
  recordBytes: number;
  kByRate: Record<Codec, [number, number][]>;
  kOnePerBatch: Record<Codec, number>;
  /** Full batches of batch.size 16384, from a producer sending as fast as it can. */
  kFullBatch: Record<Codec, number>;
  /** Records such a full batch held. */
  fullBatchRecords: Record<Codec, number>;
  xfsUsable: [number, number][];
}

/** One topic: its workload and the fields of the Web Console's Create Topic form. */
export interface TopicInput {
  dailyBytes: number;
  codec: Codec;
  partitions: number;
  replicas: number;
  retentionHours: number;
  /** segment.bytes. */
  segmentBytes: number;
  /** segment.ms, in hours. */
  segmentRollHours: number;
  /** retention.bytes, per partition; null for no limit (-1). */
  retentionBytes: number | null;
  /** Records carry keys, so each producer spreads its records over all partitions of the topic. */
  keyed: boolean;
  /** A k measured on the user's own data replaces the table lookup. */
  kMeasured: number | null;
}

/** The instance, as the Web Console's Create Kafka Instance form describes it, and its topics. */
export interface Inputs {
  layout: Layout;
  /** Broker Nodes in the dedicated layout; Shared Nodes in the combined layout. */
  brokers: number;
  /** Combined layout only: the Web Console's More Broker Node, broker-only nodes beside the shared nodes. */
  moreBrokers: number;
  topics: TopicInput[];
}

const KiB = 1024;
const MiB = 1024 * KiB;
export const GiB = 1024 * MiB;
const DAY = 86400;

/** Stated assumptions: the page lists each one. */
export const ASSUMPTIONS = {
  /** Records per second one producer sends. */
  producerRate: 1000,
  /** At or below this many records per second to one partition, a batch holds one record. */
  onePerBatchRate: 10,
  /** Busiest day in a retention period divided by the average day. */
  peakDay: 1.2,
  /** The busiest broker's data divided by the average, for uneven traffic between partitions. */
  skew: 1.1,
  /** __consumer_offsets and the KRaft metadata log, once per broker. */
  fixedBytes: 1 * GiB,
  /** Files of one partition replica besides its segments (measured: 8 KiB of files and a 4 KiB directory). */
  perPartitionBytes: 20 * KiB,
  /** Peak usage as a share of the volume. */
  utilization: 0.7,
  /** Free share of the volume below which the recommended PVC alert fires. */
  alertFreeShare: 0.2,
  /** log.retention.check.interval.ms + log.segment.delete.delay.ms (Kafka defaults). */
  deletionLagSeconds: 300 + 60,
  /** Defaults of the system parameter template and of Kafka: the segment settings a new topic starts with. */
  segmentBytes: 1 * GiB,
  segmentRollHours: 168,
  /** The range Kafka 4.x accepts for segment.bytes: 1 MiB up to the largest int. */
  segmentBytesMin: 1 * MiB,
  segmentBytesMax: 2147483647,
  /** Largest Maximum Message Size in the Web Console. Kafka rejects a batch larger than segment.bytes. */
  consoleMaxMessageBytes: 10240 * KiB,
  /** A segment that stays open longer than this share of the time a partition keeps data gets a warning. */
  openSegmentShare: 0.25,
  /** Suggested segments are shown when they save at least this share of what the topic puts on a broker. */
  suggestionMinSaving: 0.01,
  /** Recommendation targets (chosen, not measured). */
  segmentShare: 0.05,
  segmentMin: 16 * MiB,
  segmentMax: 1 * GiB,
  rollShareOfRetention: 1 / 7,
  /** vm.max_map_count default; each segment maps two index files. Suggestions aim to stay within half. */
  maxMapCount: 65530,
  /** Retention periods shorter than this get a warning about data that arrives in bursts. */
  shortRetentionHours: 24,
};

export interface KChoice {
  k: number;
  /** Records per second one producer sends to one partition. */
  rate: number;
  basis: 'measured' | 'table' | 'one-per-batch';
}

/**
 * k for the codec at the rate one producer sends to one partition. A producer is taken to send the
 * assumed producer rate, or the topic's whole volume when that is less; with keys, its records
 * spread over every partition. Interpolated on a logarithmic rate axis between measured rates; at or
 * below onePerBatchRate a batch holds one record, and between that rate and the slowest measured
 * rate the value is interpolated from the one-record-per-batch value.
 */
export function chooseK(data: SizingData, t: TopicInput): KChoice {
  const total = (t.dailyBytes * ASSUMPTIONS.peakDay) / data.recordBytes / DAY;
  const producer = Math.min(ASSUMPTIONS.producerRate, total);
  const rate = t.keyed ? producer / t.partitions : producer;
  if (t.kMeasured && t.kMeasured > 0) return { k: t.kMeasured, rate, basis: 'measured' };
  const one = ASSUMPTIONS.onePerBatchRate;
  if (rate <= one) return { k: data.kOnePerBatch[t.codec], rate, basis: 'one-per-batch' };
  const rows: [number, number][] = [[one, data.kOnePerBatch[t.codec]], ...data.kByRate[t.codec]];
  for (let i = 1; i < rows.length; i++) {
    const [r0, k0] = rows[i - 1];
    const [r1, k1] = rows[i];
    if (rate <= r1) {
      const x = Math.log(rate / r0) / Math.log(r1 / r0);
      return { k: k0 + x * (k1 - k0), rate, basis: 'table' };
    }
  }
  return { k: rows[rows.length - 1][1], rate, basis: 'table' };
}

const count = (n: number, unit: string) => `${n} ${unit}${n === 1 ? '' : 's'}`;

/** A duration in hours as text, in minutes or seconds when it is short. */
export const durationText = (h: number): string => {
  if (!Number.isFinite(h)) return 'unlimited';
  if (h < 1 / 60) return count(Math.max(1, Math.round(h * 3600)), 'second');
  if (h < 1) return count(Math.round(h * 60), 'minute');
  return count(h < 10 ? +h.toFixed(1) : Math.round(h), 'hour');
};

function fsUsable(data: SizingData, bytes: number): number {
  let best = data.xfsUsable[0];
  for (const row of data.xfsUsable) {
    if (Math.abs(Math.log(row[0] / bytes)) < Math.abs(Math.log(best[0] / bytes))) best = row;
  }
  return best[1];
}

/** What one topic puts on one broker, with given segment settings. */
export interface TopicPlan {
  segmentBytes: number;
  rollHours: number;
  retained: number;
  oldestSegment: number;
  deletionLag: number;
  busiestPartition: number;
  files: number;
  /** Sum of the above: this topic's peak per broker. */
  total: number;
  /** Segments of this topic on one broker: within retention and deletion lag, the oldest, and the active one. */
  segmentsPerBroker: number;
  /** Seconds a segment stays open: until it reaches segment.bytes, or for segment.ms. */
  tFill: number;
  closesBy: 'segment.bytes' | 'segment.ms';
  /** Seconds of data an average partition keeps: the retention period, or less when it reaches retention.bytes first. */
  retainedSeconds: number;
  /** An average partition reaches retention.bytes before the retention period ends. */
  capped: boolean;
}

/**
 * One topic on one broker. Per partition, the retained data is r * retention, or retention.bytes when
 * that is less: Kafka then deletes the oldest segments while the partition stays above the limit by
 * a whole segment or more, so the peak is the limit plus one segment plus the deletion lag.
 */
function topicPlan(r: number, m: number, retentionS: number, segmentBytes: number, rollHours: number, retentionBytes: number | null): TopicPlan {
  const a = ASSUMPTIONS;
  const bySize = r > 0 && segmentBytes / r <= rollHours * 3600;
  const tFill = bySize ? segmentBytes / r : rollHours * 3600;
  const capped = retentionBytes !== null && r * retentionS > retentionBytes;
  const retainedPerPartition = capped ? (retentionBytes as number) : r * retentionS;
  const retainedSeconds = capped && r > 0 ? retainedPerPartition / r : retentionS;
  const peak = retainedPerPartition + r * (tFill + a.deletionLagSeconds);
  const p = {
    retained: m * retainedPerPartition,
    oldestSegment: m * r * tFill,
    deletionLag: m * r * a.deletionLagSeconds,
    busiestPartition: m * peak * (a.skew - 1),
    files: m * a.perPartitionBytes,
  };
  const total = p.retained + p.oldestSegment + p.deletionLag + p.busiestPartition + p.files;
  const segmentsPerBroker = m * (Math.ceil((retainedSeconds + a.deletionLagSeconds) / tFill) + 2);
  return {
    segmentBytes, rollHours, ...p, total, segmentsPerBroker,
    tFill, closesBy: bySize ? 'segment.bytes' : 'segment.ms', retainedSeconds, capped,
  };
}

export interface TopicResult {
  kChoice: KChoice;
  replicas: number;
  replicasPerBroker: number;
  /** On-disk bytes per second written to one partition replica. */
  partitionRate: number;
  current: TopicPlan;
  recommended: TopicPlan;
}

export interface Part {
  label: string;
  bytes: number;
}

export interface Plan {
  usedBytes: number;
  pvcGi: number;
  /** Bytes the file system leaves available on the volume. */
  usableBytes: number;
  /** What the volume holds at the planned peak, adding up to the whole volume. */
  parts: Part[];
  segmentsPerBroker: number;
}

function combine(data: SizingData, plans: TopicPlan[]): Plan {
  const a = ASSUMPTIONS;
  const sum = (f: (p: TopicPlan) => number) => plans.reduce((s, p) => s + f(p), 0);
  const parts: Part[] = [
    {
      label: plans.some((p) => p.capped) ? 'Data within the retention period or retention.bytes' : 'Data within the retention period',
      bytes: sum((p) => p.retained),
    },
    { label: 'Oldest segment awaiting deletion', bytes: sum((p) => p.oldestSegment) },
    { label: 'Retention check and delete delay', bytes: sum((p) => p.deletionLag) },
    { label: 'Allowance for uneven partition traffic', bytes: sum((p) => p.busiestPartition) },
    { label: 'Internal topics, metadata and partition files', bytes: a.fixedBytes + sum((p) => p.files) },
  ];
  const usedBytes = parts.reduce((s, p) => s + p.bytes, 0);
  const beforeFs = usedBytes / a.utilization;
  const pvcGi = Math.ceil(beforeFs / fsUsable(data, beforeFs) / GiB);
  const pvcBytes = pvcGi * GiB;
  const usableBytes = pvcBytes * fsUsable(data, pvcBytes);
  parts.push({ label: 'Free space until 20% is left', bytes: usableBytes * (1 - a.alertFreeShare) - usedBytes });
  parts.push({ label: 'Last 20% of the space', bytes: usableBytes * a.alertFreeShare });
  parts.push({ label: 'File system overhead', bytes: pvcBytes - usableBytes });
  return { usedBytes, pvcGi, usableBytes, parts, segmentsPerBroker: sum((p) => p.segmentsPerBroker) };
}

/** A topic's growth on the busiest broker: bytes per second, up to a limit in bytes. */
export interface Growth {
  rate: number;
  limit: number;
}

/** Hours until topics that each grow at their rate up to their limit have added `bytes` together. */
export function hoursToAdd(growth: Growth[], bytes: number): number {
  if (bytes <= 0) return 0;
  const active = growth.filter((g) => g.rate > 0 && g.limit > 0);
  const levelOff = [...new Set(active.map((g) => g.limit / g.rate))].sort((x, y) => x - y);
  let time = 0;
  let added = 0;
  for (const end of levelOff) {
    const rate = active.reduce((s, g) => s + (g.limit / g.rate > time ? g.rate : 0), 0);
    if (added + rate * (end - time) >= bytes) return (time + (bytes - added) / rate) / 3600;
    added += rate * (end - time);
    time = end;
  }
  return Infinity;
}

/** How the volume's free space holds up when data stops being deleted, or traffic doubles. */
export interface Margins {
  /** On-disk bytes per second the busiest broker receives, all topics, on the busiest planned day. */
  writeRate: number;
  /**
   * Hours from the planned peak until less than 20% is free, and until the volume is full, when
   * retention by time stops deleting. Topics with retention.bytes still stop growing at their limit.
   */
  hoursToAlert: number;
  hoursToFull: number;
  /** Shortest Message Retention Period among the topics. */
  shortestRetentionHours: number;
  /** Peak usage per broker when producers send twice the planned volume and deletion keeps working. */
  doubledUsedBytes: number;
  /** Hours from the planned peak until less than 20% is free, and until full, at twice the volume. */
  doubledHoursToAlert: number;
  doubledHoursToFull: number;
}

/** Segment settings offered for one topic. */
export interface Suggestion {
  segmentBytes: number;
  rollHours: number;
  /** Bytes the topic puts on a broker less than with the entered settings. */
  saves: number;
  /** Why they are offered: less space, or fewer memory maps when the entered settings use too many. */
  reason: 'space' | 'maps';
  /** Larger than the space targets, to keep the index files within half of vm.max_map_count. */
  enlarged: boolean;
}

export interface Result {
  topics: TopicResult[];
  /** With each topic's entered settings. */
  current: Plan;
  /** With every topic's suggested segment settings instead. */
  recommended: Plan;
  /** What to offer for each topic, checked against the other topics as entered; null for nothing. */
  suggestions: (Suggestion | null)[];
  /** Brokers in the instance: broker nodes, or shared nodes plus broker-only nodes. */
  totalBrokers: number;
  /** Partition replicas per broker, all topics. */
  replicasPerBroker: number;
  margins: Margins;
  /** The storage fields that take the result: every broker volume gets the same size. */
  fields: string[];
  warnings: string[];
}

/** Recommended segment size: about segmentShare of what one partition retains, a power of two within bounds. */
function recommendedSegment(r: number, retainedSeconds: number): number {
  const a = ASSUMPTIONS;
  const share = a.segmentShare * r * retainedSeconds;
  return Math.min(a.segmentMax, Math.max(a.segmentMin, 2 ** Math.floor(Math.log2(Math.max(share, 1)))));
}

/** One seventh of the time a partition keeps data: whole hours, or steps of 15 minutes below an hour. */
function suggestedRoll(retainedHours: number): number {
  const h = retainedHours * ASSUMPTIONS.rollShareOfRetention;
  return h >= 1 ? Math.floor(h) : Math.max(0.25, Math.floor(h * 4) / 4);
}

export function estimate(data: SizingData, input: Inputs): Result {
  const a = ASSUMPTIONS;
  const warnings: string[] = [];
  const combined = input.layout === 'combined';
  const more = combined ? Math.max(0, input.moreBrokers) : 0;
  const totalBrokers = input.brokers + more;
  if (combined && input.brokers % 2 === 0) warnings.push('Shared Nodes also form the controller quorum, so their count must be odd.');

  const base = input.topics.map((t, i) => {
    const kChoice = chooseK(data, t);
    const replicas = Math.min(t.replicas, totalBrokers);
    if (t.replicas > totalBrokers) warnings.push(`Topic ${i + 1}: Message Replicas cannot exceed the number of brokers; the estimate uses ${totalBrokers}.`);
    if (t.retentionHours < a.shortRetentionHours) {
      const h = t.retentionHours;
      warnings.push(
        `Topic ${i + 1}: the retention period is shorter than a day, and the estimate spreads the daily volume over the whole day. ` +
          `If the data arrives in bursts, enter as the daily volume what arrives in the busiest ${durationText(h)} × 24 ÷ ${h}. ` +
          `Records with timestamps ahead of the broker clock are deleted later, so check the producers' clocks.`,
      );
    }
    const m = Math.ceil((t.partitions * replicas) / totalBrokers);
    const retentionS = t.retentionHours * 3600;
    const r = (t.dailyBytes * a.peakDay * kChoice.k) / DAY / t.partitions;
    const retainedS = t.retentionBytes !== null && r * retentionS > t.retentionBytes && r > 0 ? t.retentionBytes / r : retentionS;
    return { t, kChoice, replicas, m, retentionS, r, roll: suggestedRoll(retainedS / 3600), segment: recommendedSegment(r, retainedS) };
  });

  // Suggested segments: until their index files stay within half of vm.max_map_count, double the
  // segment size (up to the maximum) of topics whose segments close by size, and the roll time (up to
  // the retention period) of those whose segments close by time.
  const budget = a.maxMapCount / 2;
  const maps = (plans: TopicPlan[]) => 2 * plans.reduce((s, p) => s + p.segmentsPerBroker, 0);
  let settings = base.map((b) => ({ bytes: b.segment, roll: b.roll }));
  const suggestedPlans = () =>
    base.map((b, i) => topicPlan(b.r, b.m, b.retentionS, settings[i].bytes, settings[i].roll, b.t.retentionBytes));
  let recPlans = suggestedPlans();
  while (maps(recPlans) > budget) {
    let grew = false;
    settings = settings.map((s, i) => {
      const longest = Math.max(base[i].roll, Math.ceil(base[i].t.retentionHours));
      if (recPlans[i].closesBy === 'segment.bytes' && s.bytes < a.segmentMax) {
        grew = true;
        return { ...s, bytes: Math.min(a.segmentMax, s.bytes * 2) };
      }
      if (recPlans[i].closesBy === 'segment.ms' && s.roll < longest) {
        grew = true;
        return { ...s, roll: Math.min(longest, s.roll * 2) };
      }
      return s;
    });
    if (!grew) break;
    recPlans = suggestedPlans();
  }

  const own = (b: (typeof base)[number], r: number) => topicPlan(r, b.m, b.retentionS, b.t.segmentBytes, b.t.segmentRollHours, b.t.retentionBytes);
  const topics = base.map((b, i): TopicResult => ({
    kChoice: b.kChoice,
    replicas: b.replicas,
    replicasPerBroker: b.m,
    partitionRate: b.r,
    current: own(b, b.r),
    recommended: recPlans[i],
  }));
  const currentMaps = maps(topics.map((t) => t.current));
  const suggestions = topics.map((t, i): Suggestion | null => {
    const { current: c, recommended: rec } = t;
    if (rec.segmentBytes === c.segmentBytes && rec.rollHours === c.rollHours) return null;
    const after = currentMaps + 2 * (rec.segmentsPerBroker - c.segmentsPerBroker);
    if (after > budget && after >= currentMaps) return null;
    const saves = c.total - rec.total;
    const enlarged = rec.segmentBytes > base[i].segment || rec.rollHours > base[i].roll;
    const offer = { segmentBytes: rec.segmentBytes, rollHours: rec.rollHours, saves, enlarged };
    if (saves >= a.suggestionMinSaving * c.total) return { ...offer, reason: 'space' };
    return currentMaps > budget && after < currentMaps ? { ...offer, reason: 'maps' } : null;
  });
  topics.forEach((t, i) => {
    const c = t.current;
    const { t: entered, retentionS } = base[i];
    const busiest = a.skew * t.partitionRate;
    if (entered.retentionBytes !== null && busiest * retentionS > entered.retentionBytes) {
      warnings.push(
        `Topic ${i + 1}: the busiest partitions reach retention.bytes before the retention period ends, and then keep only about ` +
          `${durationText(entered.retentionBytes / busiest / 3600)} of data on the busiest day.`,
      );
    }
    if (c.tFill > a.openSegmentShare * c.retainedSeconds) {
      warnings.push(
        `Topic ${i + 1}: a segment stays open for about ${durationText(c.tFill / 3600)}, until ` +
          `${c.closesBy === 'segment.bytes' ? 'it reaches segment.bytes' : 'segment.ms passes'}. While a partition keeps ` +
          `receiving records, Kafka cannot delete its open segment, so partitions keep up to that much data beyond their retention ` +
          `settings. ${suggestions[i]?.reason === 'space' ? 'A smaller segment.bytes or segment.ms lowers it.' : 'Smaller segments would use more memory maps than half of the default vm.max_map_count; fewer partitions lower it.'}`,
      );
    }
    if (entered.segmentBytes < a.consoleMaxMessageBytes) {
      warnings.push(
        `Topic ${i + 1}: Kafka rejects a record batch larger than segment.bytes; keep it at least the topic's Maximum Message Size, ` +
          `which can be up to 10 MiB in the Web Console.`,
      );
    }
  });
  const current = combine(data, topics.map((t) => t.current));
  const recommended = combine(data, recPlans);
  if (currentMaps > budget) {
    warnings.push(
      `The segment index files would use ${currentMaps} memory map areas per broker, more than half of the default vm.max_map_count ` +
        `(${a.maxMapCount}); ${maps(recPlans) > budget ? 'no segment settings up to 1 GiB and the retention period avoid this, so ' : ''}` +
        `check the limit on the nodes, or use fewer partitions.`,
    );
  }

  const fields = combined ? ['spec.controller.storage.size', ...(more > 0 ? ['spec.storage.size'] : [])] : ['spec.storage.size'];
  const replicasPerBroker = topics.reduce((s, t) => s + t.replicasPerBroker, 0);
  const writeRate = topics.reduce((s, t) => s + t.replicasPerBroker * t.partitionRate, 0) * a.skew;
  const toAlert = current.usableBytes * (1 - a.alertFreeShare) - current.usedBytes;
  const toFull = current.usableBytes - current.usedBytes;
  const doubledPlans = base.map((b) => own(b, 2 * b.r));
  // Without deletion by time, a topic grows at its write rate, up to its retention.bytes limit if set.
  // At twice the volume it gains its planned rate, because old data still expires, up to the doubled peak.
  const FOREVER = 1e15;
  const growth = (limit: (b: (typeof base)[number], i: number) => number): Growth[] =>
    base.map((b, i) => ({ rate: b.m * b.r * a.skew, limit: Math.max(0, limit(b, i)) }));
  const undeleted = growth((b, i) =>
    b.t.retentionBytes === null
      ? Infinity
      : topicPlan(b.r, b.m, FOREVER, b.t.segmentBytes, b.t.segmentRollHours, b.t.retentionBytes).total - topics[i].current.total,
  );
  const doubledGrowth = growth((_, i) => doubledPlans[i].total - topics[i].current.total);
  const margins: Margins = {
    writeRate,
    hoursToAlert: hoursToAdd(undeleted, toAlert),
    hoursToFull: hoursToAdd(undeleted, toFull),
    shortestRetentionHours: Math.min(...input.topics.map((t) => t.retentionHours)),
    doubledUsedBytes: combine(data, doubledPlans).usedBytes,
    doubledHoursToAlert: hoursToAdd(doubledGrowth, toAlert),
    doubledHoursToFull: hoursToAdd(doubledGrowth, toFull),
  };
  return { topics, current, recommended, suggestions, totalBrokers, replicasPerBroker, margins, fields, warnings };
}

const hasMeasuredK = (t: TopicInput) => t.kMeasured !== null && t.kMeasured > 0;

/**
 * The storage size with one change, each on its own; compare with Result.current.pvcGi. A change
 * that does not apply to any topic is null.
 */
export interface Reductions {
  /** Every topic without a measured k stored with zstd. Keeps the same data. */
  zstdGi: number | null;
  /** Every topic with more than 2 Message Replicas created with 2. Keeps fewer copies. */
  twoReplicasGi: number | null;
  /**
   * Topics without a measured k whose batches are not full at the producer defaults: what full
   * batches would store per byte sent, against the k used now, and how long one producer takes to send
   * a full batch's records to one partition, which linger.ms would need to reach. Not a size: how full
   * the batches get with a given linger.ms was measured only at the producer defaults.
   */
  fullBatches: { topic: number; k: number; kFull: number; rate: number; fillMs: number }[];
}

export function reductions(data: SizingData, input: Inputs, res: Result): Reductions {
  const sized = (topics: TopicInput[]) => estimate(data, { ...input, topics }).current.pvcGi;
  const zstd = input.topics.some((t) => !hasMeasuredK(t) && t.codec !== 'zstd');
  const replicas = res.topics.some((t) => t.replicas > 2);
  return {
    zstdGi: zstd ? sized(input.topics.map((t) => (hasMeasuredK(t) ? t : { ...t, codec: 'zstd' }))) : null,
    twoReplicasGi: replicas ? sized(input.topics.map((t) => ({ ...t, replicas: Math.min(t.replicas, 2) }))) : null,
    fullBatches: input.topics.flatMap((t, i) => {
      const c = res.topics[i].kChoice;
      const kFull = data.kFullBatch[t.codec];
      return c.basis !== 'measured' && kFull < c.k * 0.95
        ? [{ topic: i + 1, k: c.k, kFull, rate: c.rate, fillMs: (data.fullBatchRecords[t.codec] / c.rate) * 1000 }]
        : [];
    }),
  };
}

/** What a new topic gets in the Web Console, with an example daily volume. */
export const DEFAULT_TOPIC: TopicInput = {
  dailyBytes: 100e9,
  codec: 'none',
  partitions: 6,
  replicas: 3,
  retentionHours: 168,
  segmentBytes: ASSUMPTIONS.segmentBytes,
  segmentRollHours: ASSUMPTIONS.segmentRollHours,
  retentionBytes: null,
  keyed: false,
  kMeasured: null,
};

/** The values the calculator opens with: a new instance with one topic. */
export const DEFAULT_INPUTS: Inputs = {
  layout: 'dedicated',
  brokers: 3,
  moreBrokers: 0,
  topics: [DEFAULT_TOPIC],
};
