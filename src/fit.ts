/**
 * Just enough FIT decoding to read an activity's laps, samples and strength sets.
 *
 * The Personal API has no endpoint for these, but it serves the original activity file as a ZIP.
 * The file is walked once and only the needed fields are read, to stay inside the CPU budget of
 * the Workers free plan. GPS positions are deliberately never read.
 */
export class FitError extends Error {}

const MAX_FIT_BYTES = 32 * 1024 * 1024;
const LAP_MESSAGE = 19;
const RECORD_MESSAGE = 20;
const SET_MESSAGE = 225;
const TIMESTAMP = 253;
const INTENSITY = ['active', 'rest', 'warmup', 'cooldown', 'recovery', 'interval', 'other'];

// FIT profile, exercise_category.
const EXERCISES = [
  'bench_press', 'calf_raise', 'cardio', 'carry', 'chop', 'core', 'crunch', 'curl', 'deadlift', 'flye', 'hip_raise',
  'hip_stability', 'hip_swing', 'hyperextension', 'lateral_raise', 'leg_curl', 'leg_raise', 'lunge', 'olympic_lift',
  'plank', 'plyo', 'pull_up', 'push_up', 'row', 'shoulder_press', 'shoulder_stability', 'shrug', 'sit_up', 'squat',
  'total_body', 'triceps_extension', 'warm_up', 'run',
];

/** One recorded point; times are seconds on the device clock, comparable with Lap.start and Lap.end. */
export interface Sample {
  time: number;
  hr?: number;
  /** Meters per second. */
  speed?: number;
  meters?: number;
  power?: number;
  cadence?: number;
  altitude?: number;
  respiration?: number;
  groundContactMs?: number;
  verticalOscillationCm?: number;
}

export interface StrengthSet {
  active: boolean;
  exercise?: string;
  reps?: number;
  kilograms?: number;
  seconds?: number;
}

export interface Activity {
  laps: Lap[];
  samples: Sample[];
  sets: StrengthSet[];
}

export interface Lap {
  start?: number;
  end?: number;
  /** Seconds with the timer running. */
  seconds?: number;
  meters?: number;
  intensity?: string;
  /** Index of the structured-workout step this lap belongs to. */
  step?: number;
  avgHr?: number;
  maxHr?: number;
  avgPower?: number;
  /** Cycles per minute; steps per minute for running is twice this. */
  avgCadence?: number;
  ascentMeters?: number;
  calories?: number;
  groundContactMs?: number;
  verticalOscillationCm?: number;
  strideMeters?: number;
}

/** Extract the .fit entry from Garmin's ZIP download (or pass a bare FIT file through). */
export async function unzipFit(bytes: Uint8Array): Promise<Uint8Array> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length >= 12 && view.getUint32(8, true) === 0x5449462e) return bytes; // ".FIT"

  // The central directory is found from the end record, which is followed by a comment of up to 64 KiB.
  let end = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65_557); i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      end = i;
      break;
    }
  }
  if (end < 0) throw new FitError('Garmin did not return a ZIP or FIT file');
  let at = view.getUint32(end + 16, true);
  const entries = view.getUint16(end + 10, true);
  for (let i = 0; i < entries; i++) {
    if (at + 46 > bytes.length || view.getUint32(at, true) !== 0x02014b50) break;
    const method = view.getUint16(at + 10, true);
    const packed = view.getUint32(at + 20, true);
    const nameLength = view.getUint16(at + 28, true);
    const name = new TextDecoder().decode(bytes.subarray(at + 46, at + 46 + nameLength));
    const local = view.getUint32(at + 42, true);
    if (/\.fit$/i.test(name)) {
      if (local + 30 > bytes.length) break;
      const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
      const data = bytes.subarray(start, start + packed);
      if (data.length !== packed) break;
      if (method === 0) return data;
      if (method === 8) return inflate(data);
      throw new FitError(`Unsupported ZIP compression method ${method}`);
    }
    at += 46 + nameLength + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
  }
  throw new FitError('The download holds no readable FIT file (manual or imported activities have none)');
}

async function inflate(data: Uint8Array): Promise<Uint8Array> {
  const reader = new Response(data).body!.pipeThrough(new DecompressionStream('deflate-raw')).getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MAX_FIT_BYTES) {
      await reader.cancel();
      throw new FitError('The activity file is too large to read');
    }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

interface Field {
  num: number;
  size: number;
  offset: number;
}
interface Definition {
  message: number;
  little: boolean;
  fields: Field[];
  size: number;
}

export function readActivity(bytes: Uint8Array): Activity {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 12 || view.getUint32(8, true) !== 0x5449462e) throw new FitError('Not a FIT file');
  let at = bytes[0];
  const end = Math.min(bytes.length, at + view.getUint32(4, true));
  const definitions: Array<Definition | undefined> = new Array(16);
  const out: Activity = { laps: [], samples: [], sets: [] };
  let clock = 0; // last full timestamp, the base for compressed ones

  while (at < end) {
    const header = bytes[at++];
    const compressed = (header & 0x80) !== 0;
    if (!compressed && header & 0x40) {
      if (at + 5 > end) throw new FitError('The FIT file is cut short');
      const little = bytes[at + 1] === 0;
      const message = view.getUint16(at + 2, little);
      const count = bytes[at + 4];
      at += 5;
      const wanted = WANTED.get(message);
      const fields: Field[] = [];
      let size = 0;
      if (at + count * 3 > end) throw new FitError('The FIT file is cut short');
      for (let i = 0; i < count; i++, at += 3) {
        const num = bytes[at];
        if (wanted?.has(num)) fields.push({ num, size: bytes[at + 1], offset: size });
        size += bytes[at + 1];
      }
      if (header & 0x20) {
        const extra = bytes[at++]; // developer fields: only their size matters here
        for (let i = 0; i < extra; i++, at += 3) size += bytes[at + 1];
      }
      definitions[header & 0x0f] = { message, little, fields, size };
      continue;
    }
    const definition = definitions[compressed ? (header >> 5) & 0x03 : header & 0x0f];
    if (!definition) throw new FitError('The FIT file is damaged');
    if (at + definition.size > end) throw new FitError('The FIT file is cut short');
    if (definition.fields.length) {
      const raw = readFields(view, at, definition);
      if (compressed) {
        // Only the low five bits are stored; they wrap every 32 seconds.
        clock += ((header & 0x1f) - (clock & 0x1f)) & 0x1f;
        raw.set(TIMESTAMP, clock);
      } else if (raw.has(TIMESTAMP)) {
        clock = raw.get(TIMESTAMP)!;
      }
      if (definition.message === RECORD_MESSAGE) {
        if (raw.has(TIMESTAMP)) out.samples.push(toSample(raw));
      } else if (definition.message === LAP_MESSAGE) out.laps.push(toLap(raw));
      else if (definition.message === SET_MESSAGE) out.sets.push(toSet(raw));
    }
    at += definition.size;
  }
  return out;
}

const WANTED = new Map<number, Set<number>>([
  [LAP_MESSAGE, new Set([TIMESTAMP, 2, 7, 8, 9, 11, 15, 16, 17, 19, 21, 23, 71, 77, 79, 80, 120])],
  [RECORD_MESSAGE, new Set([TIMESTAMP, 2, 3, 4, 5, 6, 7, 39, 41, 53, 73, 78, 108])],
  [SET_MESSAGE, new Set([0, 3, 4, 5, 7])],
]);

function readFields(view: DataView, start: number, definition: Definition): Map<number, number> {
  const raw = new Map<number, number>();
  for (const field of definition.fields) {
    const value = readUnsigned(view, start + field.offset, field, definition.little, definition.message === SET_MESSAGE);
    if (value !== undefined) raw.set(field.num, value);
  }
  return raw;
}

const scale = (raw: Map<number, number>, num: number, by: number) => (raw.has(num) ? raw.get(num)! / by : undefined);

function toSample(raw: Map<number, number>): Sample {
  const altitude = scale(raw, 78, 5) ?? scale(raw, 2, 5);
  const oscillation = scale(raw, 39, 100);
  const cadence = raw.get(4);
  return {
    time: raw.get(TIMESTAMP)!,
    hr: raw.get(3),
    speed: scale(raw, 73, 1000) ?? scale(raw, 6, 1000),
    meters: scale(raw, 5, 100),
    power: raw.get(7),
    cadence: cadence === undefined ? undefined : cadence + (scale(raw, 53, 128) ?? 0),
    altitude: altitude === undefined ? undefined : altitude - 500,
    respiration: scale(raw, 108, 100),
    groundContactMs: scale(raw, 41, 10) || undefined,
    verticalOscillationCm: oscillation || undefined,
  };
}

function toSet(raw: Map<number, number>): StrengthSet {
  const category = raw.get(7);
  return {
    active: raw.get(5) === 1,
    exercise: category === undefined ? undefined : (EXERCISES[category] ?? 'unknown'),
    reps: raw.get(3),
    kilograms: scale(raw, 4, 16),
    seconds: scale(raw, 0, 1000),
  };
}

function toLap(raw: Map<number, number>): Lap {
  const intensity = raw.get(23);
  const cadence = raw.get(17);
  return {
    start: raw.get(2),
    end: raw.get(TIMESTAMP),
    seconds: scale(raw, 8, 1000) ?? scale(raw, 7, 1000),
    meters: scale(raw, 9, 100),
    intensity: intensity === undefined ? undefined : (INTENSITY[intensity] ?? 'other'),
    step: raw.get(71),
    avgHr: raw.get(15),
    maxHr: raw.get(16),
    avgPower: raw.get(19),
    avgCadence: cadence === undefined ? undefined : cadence + (scale(raw, 80, 128) ?? 0),
    ascentMeters: raw.get(21),
    calories: raw.get(11),
    groundContactMs: scale(raw, 79, 10),
    verticalOscillationCm: scale(raw, 77, 100),
    strideMeters: scale(raw, 120, 10_000),
  };
}

/** Every field used here is an unsigned integer; all bits set means "no value". Of an array only the first item is read. */
function readUnsigned(view: DataView, at: number, field: Field, little: boolean, first = false): number | undefined {
  const size = first && field.num === 7 ? 2 : field.size;
  switch (size) {
    case 1: {
      const value = view.getUint8(at);
      return value === 0xff ? undefined : value;
    }
    case 2: {
      const value = view.getUint16(at, little);
      return value === 0xffff ? undefined : value;
    }
    case 4: {
      const value = view.getUint32(at, little);
      return value === 0xffffffff ? undefined : value;
    }
  }
  return undefined;
}
