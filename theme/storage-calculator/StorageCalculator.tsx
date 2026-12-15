import { useState } from 'react';

import {
  ASSUMPTIONS,
  type Codec,
  DEFAULT_INPUTS,
  DEFAULT_TOPIC,
  GiB,
  durationText,
  type Inputs,
  type Layout,
  type Result,
  type SizingData,
  type TopicInput,
  estimate,
  reductions,
} from './calc';
import rawData from './data.json';

// Styles: storage-calculator.css, loaded globally from theme/index.tsx.

const data = rawData as unknown as SizingData;

/** One per part of Plan.parts: data, oldest segment, deletion lag, uneven traffic, fixed, free, last 20%, file system. */
const COLORS = ['#3b82f6', '#f59e0b', '#eab308', '#10b981', '#8b5cf6', 'var(--rp-c-bg-mute)', 'rgba(148, 163, 184, 0.45)', '#6b7280'];

const UNITS = [
  { label: 'GB/day', bytes: 1e9 },
  { label: 'TB/day', bytes: 1e12 },
];

const CODECS: { value: Codec; label: string }[] = [
  { value: 'none', label: 'None' },
  { value: 'lz4', label: 'lz4' },
  { value: 'snappy', label: 'snappy' },
  { value: 'zstd', label: 'zstd' },
  { value: 'gzip', label: 'gzip' },
];

const MAX_TOPICS = 20;

const MiB = 1024 * 1024;

const fmt = (bytes: number) => {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
  let v = bytes;
  let i = 0;
  while (Math.abs(v) >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${i ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
};

interface TopicForm {
  id: number;
  daily: string;
  unit: number;
  codec: Codec;
  partitions: string;
  replicas: string;
  retention: string;
  /** segment.bytes in MiB, segment.ms in hours, retention.bytes in GiB per partition ('' for no limit). */
  segmentMiB: string;
  rollHours: string;
  retentionGiB: string;
  keyed: boolean;
  k: string;
  /** Partitions and replicas follow the Web Console defaults until the user edits them. */
  partitionsEdited: boolean;
  replicasEdited: boolean;
}

const newTopic = (id: number, brokers: number): TopicForm => ({
  id,
  daily: String(DEFAULT_TOPIC.dailyBytes / 1e9),
  unit: 1e9,
  codec: DEFAULT_TOPIC.codec,
  partitions: String(Math.min(1024, 2 * brokers)),
  replicas: String(Math.min(3, brokers)),
  retention: String(DEFAULT_TOPIC.retentionHours),
  segmentMiB: String(DEFAULT_TOPIC.segmentBytes / MiB),
  rollHours: String(DEFAULT_TOPIC.segmentRollHours),
  retentionGiB: '',
  keyed: DEFAULT_TOPIC.keyed,
  k: '',
  partitionsEdited: false,
  replicasEdited: false,
});

type Field = 'daily' | 'partitions' | 'replicas' | 'retention' | 'segment' | 'roll' | 'cap' | 'k';

const numberOf = (v: string) => (v.trim() === '' ? NaN : Number(v));
const isWhole = (v: number, min: number, max: number) => Number.isInteger(v) && v >= min && v <= max;
const isPositive = (v: number, max: number) => Number.isFinite(v) && v > 0 && v <= max;

/** Turns a topic card into model input, or says what is wrong with each field. Values outside the Web Console's ranges stay valid. */
function checkTopic(f: TopicForm): { topic: TopicInput | null; errors: Partial<Record<Field, string>> } {
  const daily = numberOf(f.daily) * f.unit;
  const segmentBytes = Math.round(numberOf(f.segmentMiB) * MiB);
  const rollHours = numberOf(f.rollHours);
  const cap = f.retentionGiB.trim() === '' ? null : numberOf(f.retentionGiB) * GiB;
  const k = f.k.trim() === '' ? null : numberOf(f.k);
  const errors: Partial<Record<Field, string>> = {};
  if (!isPositive(daily, 1e18)) errors.daily = 'the daily volume must be a number above 0, up to 1,000,000 TB';
  if (!isWhole(numberOf(f.partitions), 1, 1e6)) errors.partitions = 'Partitions must be a whole number from 1';
  if (!isWhole(numberOf(f.replicas), 1, 1000)) errors.replicas = 'Message Replicas must be a whole number from 1';
  if (!isPositive(numberOf(f.retention), 1e6)) errors.retention = 'the retention period must be above 0 hours';
  if (!(segmentBytes >= ASSUMPTIONS.segmentBytesMin && segmentBytes <= ASSUMPTIONS.segmentBytesMax)) {
    errors.segment = 'the segment size must be 1 to 2047 MiB';
  }
  if (!(isPositive(rollHours, 1e6) && Math.round(rollHours * 3600000) >= 1)) errors.roll = 'the segment roll time must be above 0 hours';
  if (cap !== null && !(isPositive(cap, Number.MAX_SAFE_INTEGER) && Math.round(cap) >= 1)) errors.cap = 'the partition size limit must be above 0, or empty';
  if (k !== null && !isPositive(k, 100)) errors.k = 'the measured k must be above 0, or empty';
  if (Object.keys(errors).length) return { topic: null, errors };
  return {
    topic: {
      dailyBytes: daily,
      codec: f.codec,
      partitions: numberOf(f.partitions),
      replicas: numberOf(f.replicas),
      retentionHours: numberOf(f.retention),
      segmentBytes,
      segmentRollHours: rollHours,
      retentionBytes: cap,
      keyed: f.keyed,
      kMeasured: k,
    },
    errors,
  };
}

/** The RdsTopic.spec.config lines for a topic's settings that differ from the defaults. */
const topicConfig = (t: TopicInput) => [
  ...(t.retentionHours !== DEFAULT_TOPIC.retentionHours ? [`retention.ms: "${Math.round(t.retentionHours * 3600000)}"`] : []),
  ...(t.segmentBytes !== DEFAULT_TOPIC.segmentBytes ? [`segment.bytes: "${t.segmentBytes}"`] : []),
  ...(t.segmentRollHours !== DEFAULT_TOPIC.segmentRollHours ? [`segment.ms: "${Math.round(t.segmentRollHours * 3600000)}"`] : []),
  ...(t.retentionBytes !== null ? [`retention.bytes: "${Math.round(t.retentionBytes)}"`] : []),
];

const rateText = (rate: number) =>
  rate >= 10 ? String(Math.round(rate)) : rate >= 0.1 ? rate.toFixed(1) : String(Number(rate.toPrecision(1)));

const hoursText = (h: number) => {
  if (!Number.isFinite(h)) return 'not reached';
  if (h < 1 / 60) return `${Math.max(1, Math.round(h * 3600))} s`;
  if (h < 1) return `${Math.round(h * 60)} min`;
  const base = h < 10 ? `${h.toFixed(1)} h` : `${Math.round(h)} h`;
  return h >= 48 ? `${base} (${(h / 24).toFixed(1)} days)` : base;
};

/** Where usage settles with twice the planned traffic, or when it runs out of space on the way. */
const doubledText = (res: Result) => {
  const { doubledUsedBytes: peak, doubledHoursToAlert, doubledHoursToFull } = res.margins;
  const usable = res.current.usableBytes;
  if (peak >= usable) return `volume full after about ${hoursText(doubledHoursToFull)}`;
  const share = `peak ${fmt(peak)}, ${Math.round((peak / usable) * 100)}% of the volume`;
  return peak > usable * (1 - ASSUMPTIONS.alertFreeShare) ? `20% free after about ${hoursText(doubledHoursToAlert)}; ${share}` : share;
};

/** Brokers in the instance: broker nodes, or shared nodes plus broker-only nodes. */
const brokerCount = (layout: Layout, nodes: number, more: number) => nodes + (layout === 'combined' ? Math.max(0, more) : 0);

/** A storage size against the current one. */
const sizeText = (gi: number, now: number) => (gi < now ? `${gi}Gi (−${Math.max(1, Math.round((1 - gi / now) * 100))}%)` : `${gi}Gi, no saving`);

/** Waiting longer than this for a batch to fill is not practical for a producer. */
const PRACTICAL_FILL_MS = 10000;

/** Ways to make the volume smaller, each on its own, with the setting that makes the change. */
const Reduce = ({ res, input, several }: { res: Result; input: Inputs; several: boolean }) => {
  const red = reductions(data, input, res);
  const now = res.current.pvcGi;
  const msText = (ms: number) =>
    ms < 1000 ? `${Math.round(ms)} ms` : ms < 120000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms / 60000)} minutes`;
  const batchText = (b: (typeof red.fullBatches)[number]) => {
    const at = `at about ${rateText(b.rate)} records per second per partition, a full batch takes about ${msText(b.fillMs)} to collect`;
    const topic = several ? `Topic ${b.topic}: ` : '';
    return b.fillMs <= PRACTICAL_FILL_MS
      ? `${topic}with full 16 KiB batches, k would be ${b.kFull.toFixed(2)} instead of ${b.k.toFixed(2)}; ${at}, so linger.ms would need to be about that long.`
      : `${topic}${topic ? at : at[0].toUpperCase() + at.slice(1)}, longer than a producer can wait; fewer partitions fill batches faster when records have keys.`;
  };
  const zstdGi = red.zstdGi !== null && red.zstdGi < now ? red.zstdGi : null;
  const twoReplicasGi = red.twoReplicasGi !== null && red.twoReplicasGi < now ? red.twoReplicasGi : null;
  const any = zstdGi !== null || red.fullBatches.length > 0 || twoReplicasGi !== null;
  return (
    <>
      <h3 className="ksc-subhead">Ways to reduce the size</h3>
      <p className="ksc-note">
        To keep less data, shorten the retention period or set <code>retention.bytes</code> above, with the suggested
        segment settings.{any ? <> Beyond the topic settings, each change on its own, against {now}Gi:</> : null}
      </p>
      {any ? (
        <ul className="ksc-reduce">
          {zstdGi !== null ? (
            <li>
              <div className="ksc-reduce-head"><b>Compress with <code>zstd</code></b><span>{sizeText(zstdGi, now)}</span></div>
              <p>
                Keeps the same data and costs producer CPU. Set <code>compression.type=zstd</code> in the producers.{' '}
                <code>compression.type: zstd</code> on the topic (<code>RdsTopic.spec.config</code>) or the instance
                (<code>spec.config</code>) makes the brokers compress or recompress batches that arrive with another codec, at
                the cost of broker CPU; that was not measured, so measure <code>k</code> afterwards.
              </p>
            </li>
          ) : null}
          {red.fullBatches.length ? (
            <li>
              <div className="ksc-reduce-head"><b>Larger producer batches</b><span>not estimated</span></div>
              <p>
                Keeps the same data and adds latency. A higher <code>linger.ms</code> in the producers lets each batch collect
                records for longer; the Java client needs <code>delivery.timeout.ms</code> (120 s by default) to exceed{' '}
                <code>linger.ms</code> plus <code>request.timeout.ms</code>. Measure <code>k</code> after the change.
              </p>
              {red.fullBatches.map((b) => <p key={b.topic}>{batchText(b)}</p>)}
            </li>
          ) : null}
          {twoReplicasGi !== null ? (
            <li>
              <div className="ksc-reduce-head"><b>2 Message Replicas</b><span>{sizeText(twoReplicasGi, now)}</span></div>
              <p>
                Keeps fewer copies: with all replicas in sync, 2 copies survive the loss of one broker, 3 of two. With{' '}
                <code>min.insync.replicas: 2</code>, producers that use <code>acks=all</code> cannot write to a partition while
                one of its 2 brokers restarts, as in every rolling restart. Message Replicas are set when a topic is created
                and cannot change afterwards; keep 3 for production data.
              </p>
            </li>
          ) : null}
        </ul>
      ) : null}
      <p className="ksc-note">
        More brokers usually make each volume smaller. The total over all brokers stays about the same or grows, because each
        broker&apos;s share of a topic&apos;s partition replicas is rounded up.
      </p>
    </>
  );
};

export const StorageCalculator = () => {
  const [layout, setLayout] = useState<Layout>(DEFAULT_INPUTS.layout);
  const [brokers, setBrokers] = useState(String(DEFAULT_INPUTS.brokers));
  const [moreBrokers, setMoreBrokers] = useState(String(DEFAULT_INPUTS.moreBrokers));
  const [topics, setTopics] = useState<TopicForm[]>([newTopic(1, DEFAULT_INPUTS.brokers)]);

  const b = numberOf(brokers);
  /** Only the combined layout has broker-only nodes beside the shared ones. */
  const moreOf = (l: Layout, v: string) => (l === 'combined' && v.trim() !== '' ? numberOf(v) : 0);
  const more = moreOf(layout, moreBrokers);
  const brokersOk = isWhole(b, 1, 1000);
  const moreOk = isWhole(more, 0, 1000);
  const total = brokersOk && moreOk ? brokerCount(layout, b, more) : 0;
  const update = (id: number, patch: Partial<TopicForm>) =>
    setTopics((ts) => ts.map((t) => (t.id === id ? { ...t, ...patch } : t)));
  /** Partitions and replicas that the user has not edited follow the broker count, as in the Web Console. */
  const followBrokers = (n: number) => {
    if (isWhole(n, 1, 2000)) {
      setTopics((ts) => ts.map((t) => ({
        ...t,
        partitions: t.partitionsEdited ? t.partitions : String(Math.min(1024, 2 * n)),
        replicas: t.replicasEdited ? t.replicas : String(Math.min(3, n)),
      })));
    }
  };
  const onLayout = (v: Layout) => {
    setLayout(v);
    followBrokers(brokerCount(v, b, moreOf(v, moreBrokers)));
  };
  const onBrokers = (v: string) => {
    setBrokers(v);
    followBrokers(brokerCount(layout, numberOf(v), more));
  };
  const onMoreBrokers = (v: string) => {
    setMoreBrokers(v);
    followBrokers(brokerCount(layout, b, moreOf(layout, v)));
  };
  const addTopic = () =>
    setTopics((ts) => (ts.length >= MAX_TOPICS ? ts : [...ts, newTopic(Math.max(...ts.map((t) => t.id)) + 1, total > 0 ? total : 3)]));
  /** A button that disappears when it is used hands the focus on, so that keyboard users keep their place. */
  const focusNext = (elementId: string) => requestAnimationFrame(() => document.getElementById(elementId)?.focus());
  const removeTopic = (id: number) => {
    setTopics((ts) => (ts.length > 1 ? ts.filter((t) => t.id !== id) : ts));
    focusNext('ksc-add');
  };

  const several = topics.length > 1;
  const checked = topics.map(checkTopic);
  const errors = [
    ...(brokersOk ? [] : [`${layout === 'combined' ? 'Shared Nodes' : 'Broker Nodes'} must be a whole number from 1.`]),
    ...(moreOk ? [] : ['More Broker Node must be a whole number from 0.']),
    ...checked.flatMap((c, i) => Object.values(c.errors).map((e) => `${several ? `Topic ${i + 1}: ${e}` : e[0].toUpperCase() + e.slice(1)}.`)),
  ];
  const input: Inputs | null = errors.length
    ? null
    : { layout, brokers: b, moreBrokers: more, topics: checked.map((c) => c.topic as TopicInput) };
  const res = input ? estimate(data, input) : null;
  const configs = input ? input.topics.map(topicConfig) : [];
  const invalid = (bad: boolean) => (bad ? { 'aria-invalid': true as const, 'aria-describedby': 'ksc-errors' } : {});

  const notes: string[] = [];
  if (input && res) {
    if (layout === 'dedicated' && (input.brokers < 3 || input.brokers > 30)) notes.push('The Web Console creates 3 to 30 Broker Nodes; other counts need the CLI.');
    if (layout === 'combined' && input.brokers < 3) notes.push('The Web Console needs at least 3 Shared Nodes.');
    if (input.moreBrokers > 30) notes.push('The Web Console allows at most 30 for More Broker Node.');
    input.topics.forEach((t, i) => {
      if (!isWhole(t.retentionHours, 1, 168)) notes.push(`Topic ${i + 1}: the Web Console takes whole hours from 1 to 168 for retention; other periods need RdsTopic.spec.config.`);
      if (t.partitions > 1024) notes.push(`Topic ${i + 1}: the Web Console allows at most 1024 partitions per topic.`);
      if (t.replicas < Math.min(2, res.totalBrokers)) notes.push(`Topic ${i + 1}: the Web Console needs at least 2 Message Replicas.`);
    });
  }

  return (
    <div className="ksc">
      <form className="ksc-form" onSubmit={(e) => e.preventDefault()}>
        <div className="ksc-instance">
          <label htmlFor="ksc-layout">
            Node layout
            <span>Shared nodes run the controllers and brokers together</span>
            <select id="ksc-layout" value={layout} onChange={(e) => onLayout(e.target.value as Layout)}>
              <option value="dedicated">Dedicated controllers</option>
              <option value="combined">Controller + Broker shared nodes</option>
            </select>
          </label>
          <label htmlFor="ksc-brokers">
            {layout === 'combined' ? 'Shared Nodes' : 'Broker Nodes'}
            <span>{layout === 'combined' ? 'Odd: they also form the controller quorum' : '3 to 30 in the Web Console'}</span>
            <input id="ksc-brokers" type="number" min="1" step="1" value={brokers} onChange={(e) => onBrokers(e.target.value)} {...invalid(!brokersOk)} />
          </label>
          {layout === 'combined' ? (
            <label htmlFor="ksc-more">
              More Broker Node
              <span>Broker-only nodes beside the shared nodes; 0 to 30 in the Web Console</span>
              <input id="ksc-more" type="number" min="0" step="1" value={moreBrokers} onChange={(e) => onMoreBrokers(e.target.value)} {...invalid(!moreOk)} />
            </label>
          ) : null}
        </div>

        {topics.map((t, i) => {
          const id = (f: string) => `ksc-t${t.id}-${f}`;
          const bad = (f: Field) => invalid(checked[i].errors[f] !== undefined);
          const suggest = res?.suggestions[i] ?? null;
          return (
            <fieldset key={t.id} className="ksc-topic">
              <legend>
                Topic {i + 1}
                {several ? (
                  <button type="button" className="ksc-remove" onClick={() => removeTopic(t.id)} aria-label={`Remove topic ${i + 1}`}>Remove</button>
                ) : null}
              </legend>
              <div className="ksc-field">
                <label htmlFor={id('daily')}>Daily volume</label>
                <span>Sent to this topic on an average day, before compression</span>
                <div className="ksc-pair">
                  <input id={id('daily')} type="number" min="0" step="any" value={t.daily} onChange={(e) => update(t.id, { daily: e.target.value })} {...bad('daily')} />
                  <select aria-label={`Unit of the daily volume${several ? `, topic ${i + 1}` : ''}`} value={t.unit} onChange={(e) => update(t.id, { unit: Number(e.target.value) })}>
                    {UNITS.map((u) => (
                      <option key={u.label} value={u.bytes}>{u.label}</option>
                    ))}
                  </select>
                </div>
              </div>
              <label htmlFor={id('codec')}>
                Producer compression
                <span>Java client default: none</span>
                <select id={id('codec')} value={t.codec} onChange={(e) => update(t.id, { codec: e.target.value as Codec })}>
                  {CODECS.map((c) => (
                    <option key={c.value} value={c.value}>{c.label}</option>
                  ))}
                </select>
              </label>
              <label htmlFor={id('partitions')}>
                Partitions
                <span>1 to 1024; default twice the broker count</span>
                <input id={id('partitions')} type="number" min="1" step="1" value={t.partitions}
                  onChange={(e) => update(t.id, { partitions: e.target.value, partitionsEdited: true })} {...bad('partitions')} />
              </label>
              <label htmlFor={id('replicas')}>
                Message Replicas
                <span>2 up to the broker count</span>
                <input id={id('replicas')} type="number" min="1" step="1" value={t.replicas}
                  onChange={(e) => update(t.id, { replicas: e.target.value, replicasEdited: true })} {...bad('replicas')} />
              </label>
              <label htmlFor={id('retention')}>
                Message Retention Period (hours)
                <span><code>retention.ms</code>; 1 to 168 in the Web Console</span>
                <input id={id('retention')} type="number" min="1" step="1" value={t.retention} onChange={(e) => update(t.id, { retention: e.target.value })} {...bad('retention')} />
              </label>
              <label htmlFor={id('segment')}>
                Segment size (MiB)
                <span><code>segment.bytes</code>; default: 1024</span>
                <input id={id('segment')} type="number" min="1" max="2047" step="1" value={t.segmentMiB} onChange={(e) => update(t.id, { segmentMiB: e.target.value })} {...bad('segment')} />
              </label>
              <label htmlFor={id('roll')}>
                Segment roll time (hours)
                <span><code>segment.ms</code>; default: 168</span>
                <input id={id('roll')} type="number" min="0" step="any" value={t.rollHours} onChange={(e) => update(t.id, { rollHours: e.target.value })} {...bad('roll')} />
              </label>
              {suggest ? (
                <p className="ksc-suggest">
                  Suggested for this volume and retention: {suggest.segmentBytes / MiB} MiB and {durationText(suggest.rollHours)}
                  {suggest.reason === 'space'
                    ? `, about ${fmt(suggest.saves)} less per broker${suggest.enlarged ? '; larger segments save less here, but keep memory maps within half of the default limit' : ''}`
                    : ', to use fewer memory maps'}
                  .{' '}
                  <button type="button" className="ksc-remove" aria-label={`Use the suggested segment settings for topic ${i + 1}`}
                    onClick={() => {
                      update(t.id, { segmentMiB: String(suggest.segmentBytes / MiB), rollHours: String(suggest.rollHours) });
                      focusNext(id('segment'));
                    }}>
                    Use
                  </button>
                </p>
              ) : null}
              <label htmlFor={id('keyed')} className="ksc-check">
                <span className="ksc-check-row">
                  <input id={id('keyed')} type="checkbox" checked={t.keyed} onChange={(e) => update(t.id, { keyed: e.target.checked })} />
                  Records have keys
                </span>
                <span>Keys spread each producer&apos;s records over all partitions, so batches are smaller</span>
              </label>
              <details className="ksc-advanced">
                <summary><code>retention.bytes</code> and measured <code>k</code> (optional)</summary>
                <div className="ksc-advanced-fields">
                  <label htmlFor={id('cap')}>
                    Partition size limit (GiB)
                    <span><code>retention.bytes</code>; default: no limit</span>
                    <input id={id('cap')} type="number" min="0" step="any" placeholder="No limit" value={t.retentionGiB} onChange={(e) => update(t.id, { retentionGiB: e.target.value })} {...bad('cap')} />
                  </label>
                  <label htmlFor={id('k')}>
                    On-disk bytes per byte sent
                    <span>Measured <code>k</code>; replaces the table</span>
                    <input id={id('k')} type="number" min="0" step="any" placeholder="From the table" value={t.k} onChange={(e) => update(t.id, { k: e.target.value })} {...bad('k')} />
                  </label>
                </div>
              </details>
            </fieldset>
          );
        })}
        <button type="button" id="ksc-add" className="ksc-add" onClick={addTopic} disabled={topics.length >= MAX_TOPICS}>Add topic</button>
      </form>

      <div className="ksc-out">
        {res && input ? (
          <>
            <div aria-live="polite">
              <div className="ksc-label">
                Storage per {input.layout === 'combined' ? (res.fields.length > 1 ? 'node' : 'shared node') : 'broker node'}
                {several ? `, ${topics.length} topics` : ''} ({res.fields.map((f, i) => (
                  <span key={f}>{i ? ' and ' : ''}<code>{f}</code></span>
                ))})
              </div>
              <div className="ksc-big">{res.current.pvcGi}Gi</div>
            </div>
            <div className="ksc-bar" role="img" aria-label="What the volume holds">
              {res.current.parts.map((p, i) => (
                <i key={p.label} style={{ width: `${Math.max(0, (p.bytes / (res.current.pvcGi * GiB)) * 100)}%`, background: COLORS[i] }} title={p.label} />
              ))}
            </div>
            <ul className="ksc-legend">
              {res.current.parts.map((p, i) => (
                <li key={p.label}><i style={{ background: COLORS[i] }} />{p.label}<b>{fmt(p.bytes)}</b></li>
              ))}
            </ul>
            <dl className="ksc-figures">
              <div><dt>Partition replicas per broker</dt><dd>{res.replicasPerBroker}</dd></div>
              <div><dt>Peak usage per broker</dt><dd>{fmt(res.current.usedBytes)}</dd></div>
              <div><dt>All brokers</dt><dd>{fmt(res.current.pvcGi * GiB * res.totalBrokers)}</dd></div>
            </dl>
            <h3 className="ksc-subhead">Time margins</h3>
            <dl className="ksc-figures">
              <div><dt>{several ? 'Shortest retention period' : 'Retention period'}</dt><dd>{hoursText(res.margins.shortestRetentionHours)}</dd></div>
              <div><dt>Unlimited retention: 20% free after</dt><dd>{hoursText(res.margins.hoursToAlert)}</dd></div>
              <div><dt>Unlimited retention: volume full after</dt><dd>{hoursText(res.margins.hoursToFull)}</dd></div>
              <div><dt>Twice the planned traffic</dt><dd>{doubledText(res)}</dd></div>
            </dl>
            <p className="ksc-note">
              Reading records does not free space: Kafka deletes by retention whether or not they were read. A consumer
              that stops loses its unread records once they are older than the retention period, sooner if it was already
              behind. With <code>retention.ms</code> set to unlimited, the busiest broker gains up to{' '}
              {fmt(res.margins.writeRate * 3600)} per hour from the planned peak; a topic with <code>retention.bytes</code>{' '}
              still stops growing at its limit.
            </p>
            <ul className="ksc-topics">
              {res.topics.map((t, i) => (
                <li key={topics[i].id}>
                  <b>Topic {i + 1}</b>: {fmt(t.current.total)} per broker, {t.replicasPerBroker} partition replicas, <code>k</code> {t.kChoice.k.toFixed(2)}{' '}
                  {t.kChoice.basis === 'measured'
                    ? '(measured)'
                    : t.kChoice.basis === 'one-per-batch'
                      ? `(about ${rateText(t.kChoice.rate)} records per second per partition: about one record per batch)`
                      : `(about ${rateText(t.kChoice.rate)} records per second per partition)`}
                  ; a segment stays open about {hoursText(t.current.tFill / 3600)}, until{' '}
                  {t.current.closesBy === 'segment.bytes' ? <>it reaches <code>segment.bytes</code></> : <><code>segment.ms</code> passes</>}
                </li>
              ))}
            </ul>
            {input.topics.some((t, i) => t.codec !== 'none' && res.topics[i].kChoice.basis !== 'measured') ? (
              <p className="ksc-note">
                <code>k</code> from the table is for JSON logs of about 460 bytes sent by the Java client. Compressed plain-text,
                binary or encrypted data, or many slow producers, can need much more space: measure <code>k</code> for them.
              </p>
            ) : null}
            {configs.some((c) => c.length) ? (
              <>
                <h3 className="ksc-subhead">Topic configuration</h3>
                <p className="ksc-note">
                  Set these in each topic&apos;s <code>RdsTopic.spec.config</code>, and check that existing topics have them. Settings
                  not listed follow the instance: if it changes <code>log.segment.bytes</code>, <code>log.roll.ms</code> or{' '}
                  <code>log.retention.bytes</code>, enter its values above. To change the segments of every topic at once, set the
                  first two in the instance parameters (<code>spec.config</code>) instead.
                </p>
                {configs.map((c, i) => (c.length ? (
                  <div key={topics[i].id}>
                    {several ? <p className="ksc-config-title">Topic {i + 1}</p> : null}
                    <pre className="ksc-config"><code>{c.join('\n')}</code></pre>
                  </div>
                ) : null))}
              </>
            ) : null}
            <Reduce res={res} input={input} several={several} />
            {[...res.warnings, ...notes].map((w) => (
              <p key={w} className="ksc-warn">{w}</p>
            ))}
          </>
        ) : (
          <div id="ksc-errors" className="ksc-warn" role="alert">
            {errors.map((e) => <p key={e}>{e}</p>)}
          </div>
        )}
      </div>
    </div>
  );
};
