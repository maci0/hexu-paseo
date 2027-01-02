const DEFAULT_RNG_SEED = 0x9e3779b9;
const INITIAL_RESERVOIR_CAPACITY = 64;
export const MAX_SAMPLE_RESERVOIR_CAPACITY = 4096;

export interface SampleDurationSummary {
  count: number;
  p50Ms: number | null;
  p95Ms: number | null;
  maxMs: number | null;
}

/**
 * Fixed-memory reservoir sampler using Li's Algorithm L.
 *
 * - Below `maxCapacity` samples, retains every sample for exact quantiles.
 * - Above `maxCapacity` samples, maintains a uniform random sample in
 *   O(k * (1 + log(N / k))) PRNG calls (O(1) fast-path per op) while tracking
 *   exact count, min, max, and total across all N operations.
 */
export class BoundedSampleReservoir {
  count = 0;
  min = Number.POSITIVE_INFINITY;
  max = Number.NEGATIVE_INFINITY;
  total = 0;

  private samples: Float64Array;
  private readonly maxCapacity: number;
  private rngState = DEFAULT_RNG_SEED;
  private skipW = 0;
  private nextSampleAt = 0;

  constructor(
    initialCapacity = INITIAL_RESERVOIR_CAPACITY,
    maxCapacity = MAX_SAMPLE_RESERVOIR_CAPACITY,
  ) {
    this.maxCapacity = maxCapacity;
    this.samples = new Float64Array(Math.min(initialCapacity, maxCapacity));
  }

  record(value: number): void {
    const count = this.count + 1;
    this.count = count;
    if (value < this.min) {
      this.min = value;
    }
    if (value > this.max) {
      this.max = value;
    }
    this.total += value;

    if (count <= this.maxCapacity) {
      if (count > this.samples.length) {
        const nextLength = Math.min(this.samples.length * 4, this.maxCapacity);
        const grown = new Float64Array(nextLength);
        grown.set(this.samples);
        this.samples = grown;
      }
      this.samples[count - 1] = value;
      if (count === this.maxCapacity) {
        this.initSkipState();
      }
      return;
    }

    if (count === this.nextSampleAt) {
      const replaceIndex = Math.floor(this.nextRandom() * this.maxCapacity);
      this.samples[replaceIndex] = value;
      this.advanceSkipState();
    }
  }

  quantile(percentile: number): number {
    const sampleCount = Math.min(this.count, this.maxCapacity);
    if (sampleCount === 0) {
      return 0;
    }
    const index = Math.ceil(sampleCount * percentile) - 1;
    if (index < 0 || index >= sampleCount) {
      return 0;
    }
    quickselect(this.samples, index, 0, sampleCount - 1);
    return this.samples[index] ?? 0;
  }

  median(): number {
    const sampleCount = Math.min(this.count, this.maxCapacity);
    if (sampleCount === 0) {
      return 0;
    }
    const index = sampleCount >>> 1;
    quickselect(this.samples, index, 0, sampleCount - 1);
    return this.samples[index] ?? 0;
  }

  summarize(): SampleDurationSummary {
    const sampleCount = Math.min(this.count, this.maxCapacity);
    if (sampleCount === 0) {
      return { count: 0, p50Ms: null, p95Ms: null, maxMs: null };
    }
    return {
      count: this.count,
      p50Ms: Math.round(this.median()),
      p95Ms: Math.round(this.quantile(0.95)),
      maxMs: Math.round(this.max),
    };
  }

  reset(): void {
    this.count = 0;
    this.min = Number.POSITIVE_INFINITY;
    this.max = Number.NEGATIVE_INFINITY;
    this.total = 0;
    this.rngState = DEFAULT_RNG_SEED;
    this.skipW = 0;
    this.nextSampleAt = 0;
  }

  private nextRandom(): number {
    let x = this.rngState;
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    this.rngState = x;
    return ((x >>> 0) + 0.5) / 4294967296;
  }

  private initSkipState(): void {
    this.skipW = Math.exp(Math.log(this.nextRandom()) / this.maxCapacity);
    this.scheduleNextSample();
  }

  private advanceSkipState(): void {
    this.skipW *= Math.exp(Math.log(this.nextRandom()) / this.maxCapacity);
    this.scheduleNextSample();
  }

  private scheduleNextSample(): void {
    if (this.skipW <= 0) {
      this.nextSampleAt = Number.POSITIVE_INFINITY;
      return;
    }
    const logOneMinusW = Math.log1p(-this.skipW);
    if (logOneMinusW >= 0 || !Number.isFinite(logOneMinusW)) {
      this.nextSampleAt = this.count + 1;
      return;
    }
    const skip = Math.floor(Math.log(this.nextRandom()) / logOneMinusW);
    this.nextSampleAt = this.count + skip + 1;
  }
}

/**
 * In-place O(K) expected-time selection on `Float64Array[left..right]` using
 * median-of-3 pivot selection and Hoare 2-way partitioning (which splits
 * duplicate-heavy inputs evenly in O(K) instead of degrading to O(K^2)).
 */
function quickselect(arr: Float64Array, targetIndex: number, left: number, right: number): void {
  let lo = left;
  let hi = right;

  while (lo < hi) {
    const mid = (lo + hi) >>> 1;

    // Sort arr[lo], arr[mid], arr[hi] so arr[lo] <= pivot <= arr[hi].
    if (arr[mid] < arr[lo]) {
      const tmp = arr[lo];
      arr[lo] = arr[mid];
      arr[mid] = tmp;
    }
    if (arr[hi] < arr[lo]) {
      const tmp = arr[lo];
      arr[lo] = arr[hi];
      arr[hi] = tmp;
    }
    if (arr[hi] < arr[mid]) {
      const tmp = arr[mid];
      arr[mid] = arr[hi];
      arr[hi] = tmp;
    }

    // Ranges of length 2 or 3 are now completely sorted.
    if (hi - lo <= 2) {
      return;
    }

    const pivot = arr[mid];
    let i = lo;
    let j = hi;

    while (true) {
      do {
        i += 1;
      } while (arr[i] < pivot);
      do {
        j -= 1;
      } while (arr[j] > pivot);
      if (i >= j) {
        break;
      }
      const tmp = arr[i];
      arr[i] = arr[j];
      arr[j] = tmp;
    }

    if (targetIndex <= j) {
      hi = j;
    } else {
      lo = j + 1;
    }
  }
}
