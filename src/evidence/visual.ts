import { decodePng } from "../utils/png.ts";
import type { VisualMetrics } from "../core/types.ts";

export function measurePng(buffer: Buffer): VisualMetrics {
  const png = decodePng(buffer);
  const buckets = new Map<string, number>();
  let dark = 0;
  let light = 0;
  let visiblePixels = 0;
  const histogram = new Array<number>(16).fill(0);

  for (let idx = 0; idx < png.data.length; idx += 4) {
    const alpha = png.data[idx + 3] ?? 255;
    if (alpha < 10) {
      continue;
    }

    const r = png.data[idx] ?? 0;
    const g = png.data[idx + 1] ?? 0;
    const b = png.data[idx + 2] ?? 0;
    const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const bucket = `${r >> 4}:${g >> 4}:${b >> 4}`;
    buckets.set(bucket, (buckets.get(bucket) ?? 0) + 1);
    histogram[Math.min(15, Math.floor(luminance / 16))] += 1;
    visiblePixels += 1;
    if (luminance < 24) dark += 1;
    if (luminance > 232) light += 1;
  }

  const entropy = shannonEntropy(histogram, visiblePixels);
  const darkRatio = visiblePixels === 0 ? 0 : dark / visiblePixels;
  const lightRatio = visiblePixels === 0 ? 0 : light / visiblePixels;
  const uniformExtreme = (darkRatio > 0.995 || lightRatio > 0.995) && buckets.size < 32;
  const mostlyBlank =
    visiblePixels === 0 ||
    buckets.size < 8 ||
    (entropy < 0.08 && buckets.size < 48) ||
    uniformExtreme;

  return {
    width: png.width,
    height: png.height,
    uniqueColorBuckets: buckets.size,
    entropy,
    mostlyBlank,
    darkRatio,
    lightRatio
  };
}

function shannonEntropy(histogram: number[], total: number): number {
  if (total === 0) return 0;

  let entropy = 0;
  for (const count of histogram) {
    if (count === 0) continue;
    const probability = count / total;
    entropy -= probability * Math.log2(probability);
  }
  return entropy;
}
