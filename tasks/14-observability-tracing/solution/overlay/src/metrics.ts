export type Labels = Record<string, string>;

type CounterEntry = { name: string; labels: Labels; value: number };

type HistogramEntry = {
  name: string;
  labels: Labels;
  bucketCounts: number[];
  sum: number;
  count: number;
};

export const HISTOGRAM_BUCKETS = [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];

const counters = new Map<string, CounterEntry>();
const histograms = new Map<string, HistogramEntry>();

function labelKey(name: string, labels: Labels): string {
  const parts = Object.keys(labels)
    .sort()
    .map((key) => `${key}=${labels[key]}`);
  return `${name}|${parts.join(',')}`;
}

function escapeLabelValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"');
}

function renderLabelsWithLe(labels: Labels, le: string): string {
  const parts = Object.keys(labels)
    .sort()
    .map((key) => `${key}="${escapeLabelValue(labels[key] ?? '')}"`);
  parts.push(`le="${le}"`);
  return `{${parts.join(',')}}`;
}

function renderPlainLabels(labels: Labels): string {
  const parts = Object.keys(labels)
    .sort()
    .map((key) => `${key}="${escapeLabelValue(labels[key] ?? '')}"`);
  return parts.length > 0 ? `{${parts.join(',')}}` : '';
}

export function incCounter(name: string, labels: Labels, value = 1): void {
  const key = labelKey(name, labels);
  const existing = counters.get(key);
  if (existing) {
    existing.value += value;
    return;
  }
  counters.set(key, { name, labels: { ...labels }, value });
}

export function observeHistogram(name: string, labels: Labels, valueSeconds: number): void {
  const key = labelKey(name, labels);
  let entry = histograms.get(key);
  if (!entry) {
    entry = {
      name,
      labels: { ...labels },
      bucketCounts: HISTOGRAM_BUCKETS.map(() => 0),
      sum: 0,
      count: 0,
    };
    histograms.set(key, entry);
  }
  const safeValue = Number.isFinite(valueSeconds) && valueSeconds >= 0 ? valueSeconds : 0;
  entry.sum += safeValue;
  entry.count += 1;
  for (let i = 0; i < HISTOGRAM_BUCKETS.length; i += 1) {
    if (safeValue <= (HISTOGRAM_BUCKETS[i] as number)) {
      entry.bucketCounts[i] = (entry.bucketCounts[i] ?? 0) + 1;
    }
  }
}

function formatNumber(value: number): string {
  if (Number.isInteger(value)) return String(value);
  return String(Number(value.toFixed(9)));
}

export function renderMetrics(): string {
  const lines: string[] = [];
  const counterNames = new Set<string>();
  for (const entry of counters.values()) {
    if (!counterNames.has(entry.name)) {
      counterNames.add(entry.name);
      lines.push(`# TYPE ${entry.name} counter`);
    }
    lines.push(`${entry.name}${renderPlainLabels(entry.labels)} ${formatNumber(entry.value)}`);
  }
  const histogramNames = new Set<string>();
  for (const entry of histograms.values()) {
    if (!histogramNames.has(entry.name)) {
      histogramNames.add(entry.name);
      lines.push(`# TYPE ${entry.name} histogram`);
    }
    for (let i = 0; i < HISTOGRAM_BUCKETS.length; i += 1) {
      lines.push(
        `${entry.name}_bucket${renderLabelsWithLe(entry.labels, String(HISTOGRAM_BUCKETS[i]))} ${entry.bucketCounts[i] ?? 0}`,
      );
    }
    lines.push(`${entry.name}_bucket${renderLabelsWithLe(entry.labels, '+Inf')} ${entry.count}`);
    lines.push(`${entry.name}_sum${renderPlainLabels(entry.labels)} ${formatNumber(entry.sum)}`);
    lines.push(`${entry.name}_count${renderPlainLabels(entry.labels)} ${entry.count}`);
  }
  return `${lines.join('\n')}\n`;
}

export function resetMetrics(): void {
  counters.clear();
  histograms.clear();
}
