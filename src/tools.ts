/**
 * MCP tools over the Garmin Personal API.
 *
 * Practices borrowed from the open-source Personal API projects:
 * - long ranges are split into the windows each endpoint accepts (Garmin rejects longer ones);
 * - all-day sample arrays are left out unless asked for, so responses fit a model's context;
 * - one missing section (e.g. today's HRV before you've slept) never sinks a combined answer;
 * - a raw read-only escape hatch covers endpoints without a dedicated tool.
 * Field names come from Garmin's Swagger and real responses recorded by those projects.
 */
import { InputError, parseDate, resolveRange, today } from './dates';
import { FitError, readActivity, unzipFit, type Activity, type Lap, type Sample } from './fit';
import { GarminError, type GarminClient } from './garmin';

type Args = Record<string, unknown>;
type Json = Record<string, unknown>;

export interface ToolContext {
  garmin: GarminClient;
  timeZone?: string;
  /** Miles, min/mi, feet and pounds instead of metric. */
  imperial?: boolean;
}

export interface ToolDefinition {
  name: string;
  title: string;
  description: string;
  inputSchema: Json;
  run(args: Args, ctx: ToolContext): Promise<unknown>;
}

// Range limits per endpoint, as enforced by Garmin.
const MAX_DAYS = { dailySummaries: 31, sleep: 31, bodyBattery: 31, stress: 28, hrv: 365, vo2max: 365, weight: 365 } as const;
const ACTIVITY_PAGE_MAX = 45;
const SAMPLE_ARRAY_LIMIT = 48;

// ---------------------------------------------------------------- schema helpers

const dateField = (what: string) => ({ type: 'string', format: 'date', description: `${what} (YYYY-MM-DD).` });
const singleDay = {
  type: 'object',
  properties: { date: dateField('Calendar date; defaults to today') },
  additionalProperties: false,
};
const rangeSchema = (defaultDays: number, maxDays: number, extra: Json = {}) => ({
  type: 'object',
  properties: {
    start_date: dateField('First day, inclusive'),
    end_date: dateField('Last day, inclusive; defaults to today'),
    days: {
      type: 'integer',
      minimum: 1,
      maximum: maxDays,
      description: `Number of days ending on end_date, used when start_date is omitted. Default ${defaultDays}.`,
    },
    ...extra,
  },
  additionalProperties: false,
});

// ---------------------------------------------------------------- shaping helpers

const num = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;
const round = (value: number | undefined, digits = 1) =>
  value === undefined ? undefined : Math.round(value * 10 ** digits) / 10 ** digits;
const hours = (seconds: unknown) => round(num(seconds) === undefined ? undefined : (seconds as number) / 3600, 2);
const get = (obj: unknown, ...path: string[]): unknown =>
  path.reduce<unknown>((acc, key) => (acc && typeof acc === 'object' ? (acc as Json)[key] : undefined), obj);

/** Drop nulls and empty objects; replace long sample arrays with a note unless samples were requested. */
export function compact(value: unknown, includeSamples = false): unknown {
  if (Array.isArray(value)) {
    if (!includeSamples && value.length > SAMPLE_ARRAY_LIMIT) {
      return { omitted_samples: value.length, hint: 'Call again with include_samples: true to get them.' };
    }
    return value.map((item) => compact(item, includeSamples));
  }
  if (value && typeof value === 'object') {
    const out: Json = {};
    for (const [key, item] of Object.entries(value)) {
      const shaped = compact(item, includeSamples);
      if (shaped === null || shaped === undefined) continue;
      if (typeof shaped === 'object' && !Array.isArray(shaped) && Object.keys(shaped).length === 0) continue;
      out[key] = shaped;
    }
    return out;
  }
  return value;
}

const unwrap = (page: unknown, key: string): unknown[] => {
  const list = get(page, key);
  return Array.isArray(list) ? list : Array.isArray(page) ? page : [];
};

const METERS_PER_MILE = 1609.344;

function clock(seconds: number): string {
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

const paceSeconds = (metersPerSecond: number | undefined, imperial = false): number | undefined =>
  metersPerSecond && metersPerSecond > 0 ? (imperial ? METERS_PER_MILE : 1000) / metersPerSecond : undefined;

function paceFromSpeed(metersPerSecond: number | undefined, imperial = false): string | undefined {
  const seconds = paceSeconds(metersPerSecond, imperial);
  return seconds === undefined ? undefined : `${clock(seconds)}/${imperial ? 'mi' : 'km'}`;
}

const distanceFields = (meters: number | undefined, imperial = false): Json =>
  imperial
    ? { distance_mi: round(meters === undefined ? undefined : meters / METERS_PER_MILE, 2) }
    : { distance_km: round(meters === undefined ? undefined : meters / 1000, 2) };

const elevationFields = (meters: number | undefined, imperial = false): Json =>
  imperial
    ? { elevation_gain_ft: round(meters === undefined ? undefined : meters * 3.28084, 0) }
    : { elevation_gain_m: round(meters, 0) };

const speedFields = (metersPerSecond: number | undefined, imperial = false): Json =>
  imperial
    ? { avg_speed_mph: round(metersPerSecond === undefined ? undefined : metersPerSecond * 2.236936, 1) }
    : { avg_speed_kmh: round(metersPerSecond === undefined ? undefined : metersPerSecond * 3.6, 1) };

const isFoot = (type: unknown) => typeof type === 'string' && /run|walk|hik|trail|treadmill/i.test(type);

function activityRow(activity: unknown, imperial = false): Json {
  const a = (activity ?? {}) as Json;
  const type = get(a, 'activityType', 'typeKey') as string | undefined;
  const speed = num(a.averageSpeed);
  return compact({
    id: a.activityId,
    name: a.activityName,
    type,
    start_local: a.startTimeLocal,
    ...distanceFields(num(a.distance), imperial),
    duration_min: round(num(a.duration) === undefined ? undefined : (a.duration as number) / 60, 1),
    ...(isFoot(type) ? { avg_pace: paceFromSpeed(speed, imperial) } : speedFields(speed, imperial)),
    avg_hr: a.averageHR,
    max_hr: a.maxHR,
    avg_cadence_spm: round(num(a.averageRunningCadenceInStepsPerMinute), 0),
    avg_power_w: a.avgPower,
    ...elevationFields(num(a.elevationGain), imperial),
    aerobic_te: round(num(a.aerobicTrainingEffect), 1),
    anaerobic_te: round(num(a.anaerobicTrainingEffect), 1),
    training_load: round(num(a.activityTrainingLoad), 0),
    vo2max: a.vO2MaxValue,
    calories: a.calories,
  }) as Json;
}

// ---------------------------------------------------------------- laps

/** Join consecutive laps of one workout step: auto-lap and the lap button can split a step. */
export function joinSteps(laps: Lap[]): Lap[] {
  const out: Lap[] = [];
  const sum = (a?: number, b?: number) => (a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0));
  for (const lap of laps) {
    const last = out[out.length - 1];
    if (!last || lap.step === undefined || last.step !== lap.step || last.intensity !== lap.intensity) {
      out.push({ ...lap });
      continue;
    }
    const [t1, t2] = [last.seconds ?? 0, lap.seconds ?? 0];
    const mean = (a?: number, b?: number) =>
      a === undefined || b === undefined || t1 + t2 === 0 ? (a ?? b) : (a * t1 + b * t2) / (t1 + t2);
    out[out.length - 1] = {
      start: last.start,
      end: lap.end,
      seconds: sum(last.seconds, lap.seconds),
      meters: sum(last.meters, lap.meters),
      intensity: last.intensity,
      step: last.step,
      avgHr: mean(last.avgHr, lap.avgHr),
      maxHr: last.maxHr === undefined || lap.maxHr === undefined ? (last.maxHr ?? lap.maxHr) : Math.max(last.maxHr, lap.maxHr),
      avgPower: mean(last.avgPower, lap.avgPower),
      avgCadence: mean(last.avgCadence, lap.avgCadence),
      ascentMeters: sum(last.ascentMeters, lap.ascentMeters),
      calories: sum(last.calories, lap.calories),
      groundContactMs: mean(last.groundContactMs, lap.groundContactMs),
      verticalOscillationCm: mean(last.verticalOscillationCm, lap.verticalOscillationCm),
      strideMeters: mean(last.strideMeters, lap.strideMeters),
    };
  }
  return out;
}

const lapSpeed = (lap: Lap) => (lap.meters && lap.seconds ? lap.meters / lap.seconds : undefined);

function lapRow(lap: Lap, foot: boolean, imperial = false): Json {
  return {
    time: lap.seconds === undefined ? undefined : clock(lap.seconds),
    ...distanceFields(lap.meters, imperial),
    ...(foot ? { pace: paceFromSpeed(lapSpeed(lap), imperial) } : speedFields(lapSpeed(lap), imperial)),
    avg_hr: round(lap.avgHr, 0),
    max_hr: lap.maxHr,
    avg_power_w: round(lap.avgPower, 0),
    avg_cadence: round(lap.avgCadence === undefined ? undefined : lap.avgCadence * (foot ? 2 : 1), 0),
    ...elevationFields(lap.ascentMeters, imperial),
    ground_contact_ms: foot ? round(lap.groundContactMs || undefined, 0) : undefined,
    vertical_oscillation_cm: foot ? round(lap.verticalOscillationCm || undefined, 1) : undefined,
    stride_m: foot ? round(lap.strideMeters || undefined, 2) : undefined,
    calories: lap.calories,
  };
}

/** Samples more than this far apart mean the timer was paused; the gap is not counted. */
const MAX_SAMPLE_GAP_S = 10;

const within = (samples: Sample[], lap: Lap) =>
  lap.start === undefined || lap.end === undefined ? [] : samples.filter((s) => s.time >= lap.start! && s.time < lap.end!);

/** Time in each heart rate zone, given the five zone floors. Each sample counts until the next one, or `end`. */
export function timeInZones(samples: Sample[], floors: number[] | undefined, end?: number): Json | undefined {
  if (!floors) return undefined;
  const seconds = [0, 0, 0, 0, 0, 0];
  samples.forEach(({ hr, time }, i) => {
    const gap = (samples[i + 1]?.time ?? end ?? time) - time;
    if (hr === undefined || gap <= 0 || gap > MAX_SAMPLE_GAP_S) return;
    seconds[floors.filter((floor) => hr >= floor).length] += gap;
  });
  if (!seconds.some(Boolean)) return undefined;
  return Object.fromEntries(seconds.flatMap((s, zone) => (s ? [[zone ? `z${zone}` : 'below_z1', clock(s)]] : [])));
}

function heartRateFields(samples: Sample[], lap: Lap, floors: number[] | undefined): Json {
  const inside = within(samples, lap);
  const hrs = inside.map((s) => s.hr).filter((hr): hr is number => hr !== undefined);
  return { hr_start: hrs[0], hr_end: hrs[hrs.length - 1], time_in_hr_zones: timeInZones(inside, floors, lap.end) };
}

const MAX_SLICES = 300;

export function resample(samples: Sample[], asked: number, foot: boolean, imperial = false): { step: number; rows: Json[] } {
  const first = samples[0].time;
  const span = samples[samples.length - 1].time - first + 1;
  const step = Math.max(asked, Math.ceil(span / MAX_SLICES));
  const slices = new Map<number, Sample[]>();
  for (const sample of samples) {
    const index = Math.floor((sample.time - first) / step);
    if (index < 0) continue; // the device clock was corrected mid-activity
    const slice = slices.get(index);
    if (slice) slice.push(sample);
    else slices.set(index, [sample]);
  }
  const mean = (slice: Sample[], key: keyof Sample) => {
    let total = 0;
    let count = 0;
    for (const sample of slice) {
      const value = sample[key];
      if (value === undefined) continue;
      total += value;
      count++;
    }
    return count ? total / count : undefined;
  };
  const rows = [...slices].map(([index, slice]) => {
    const speed = mean(slice, 'speed');
    const altitude = mean(slice, 'altitude');
    const cadence = mean(slice, 'cadence');
    return {
      at: clock(index * step),
      hr: round(mean(slice, 'hr'), 0),
      // Slower than about 1 km/h is standing still, where a pace means nothing.
      ...(foot ? { pace: speed && speed > 0.3 ? paceFromSpeed(speed, imperial) : undefined } : speedFields(speed, imperial)),
      power_w: round(mean(slice, 'power'), 0),
      cadence: round(cadence === undefined ? undefined : cadence * (foot ? 2 : 1), 0),
      ...(imperial
        ? { elevation_ft: round(altitude === undefined ? undefined : altitude * 3.28084, 0) }
        : { elevation_m: round(altitude, 0) }),
      breaths_per_min: round(mean(slice, 'respiration'), 0),
      ground_contact_ms: foot ? round(mean(slice, 'groundContactMs'), 0) : undefined,
      vertical_oscillation_cm: foot ? round(mean(slice, 'verticalOscillationCm'), 1) : undefined,
    };
  });
  return { step, rows };
}

const isWork = (lap: Lap) => lap.intensity === 'active' || lap.intensity === 'interval';

/** Warm-up, numbered intervals, recoveries and cool-down of a structured workout, or undefined for a plain activity. */
export function describeWorkout(
  { laps, samples }: Pick<Activity, 'laps' | 'samples'>,
  foot: boolean,
  imperial = false,
  floors?: number[]
): Json | undefined {
  const steps = joinSteps(laps);
  const work = steps.filter(isWork);
  if (work.length < 2 || !steps.some((s) => s.intensity === 'rest' || s.intensity === 'recovery')) return undefined;
  let interval = 0;
  let recovery = 0;
  const rows = steps.map((step) => ({
    step: isWork(step)
      ? `interval ${++interval}`
      : step.intensity === 'rest' || step.intensity === 'recovery'
        ? `recovery ${++recovery}`
        : (step.intensity ?? 'other'),
    ...lapRow(step, foot, imperial),
    ...heartRateFields(samples, step, floors),
  }));
  const seconds = work.reduce((total, s) => total + (s.seconds ?? 0), 0);
  const meters = work.reduce((total, s) => total + (s.meters ?? 0), 0);
  const paces = work.map((s) => paceSeconds(lapSpeed(s), imperial));
  const known = paces.filter((p): p is number => p !== undefined);
  const unit = imperial ? 'mi' : 'km';
  const complete = foot && known.length === work.length;
  return {
    steps: rows,
    intervals: {
      count: work.length,
      total_time: clock(seconds),
      ...(foot ? { avg_pace: paceFromSpeed(seconds ? meters / seconds : undefined, imperial) } : {}),
      ...(complete
        ? {
            fastest: `${clock(Math.min(...known))}/${unit}`,
            slowest: `${clock(Math.max(...known))}/${unit}`,
            // Positive: the last interval was slower than the first.
            [`fade_first_to_last_s_per_${unit}`]: Math.round(known[known.length - 1]) - Math.round(known[0]),
          }
        : {}),
      max_hr: Math.max(...work.map((s) => s.maxHr ?? 0)) || undefined,
    },
  };
}

async function loadActivity(ctx: ToolContext, args: Args): Promise<{ id: number; info: unknown; file?: Activity }> {
  const id = Number(args.activity_id);
  if (!Number.isSafeInteger(id) || id < 1) throw new InputError('activity_id must be a positive integer');
  const [info, bytes] = await Promise.all([
    ctx.garmin.get(`/activity-service/activity/${id}`),
    ctx.garmin.getBytes(`/download-service/files/activity/${id}`),
  ]);
  if (!bytes?.length) return { id, info };
  try {
    return { id, info, file: readActivity(await unzipFit(bytes)) };
  } catch (error) {
    throw new GarminError(`Could not read the activity file: ${error instanceof FitError ? error.message : 'it is damaged'}`);
  }
}

/** Heart rate zone floors for a sport, or undefined when Garmin has none (never worth failing a call over). */
async function zoneFloors(ctx: ToolContext, type: unknown): Promise<number[] | undefined> {
  const rows = await ctx.garmin.get('/biometric-service/heartRateZones/v2').catch(() => null);
  if (!Array.isArray(rows)) return undefined;
  const sport = /run|treadmill/i.test(String(type)) ? 'RUNNING' : /cycl|bik|ride/i.test(String(type)) ? 'CYCLING' : 'DEFAULT';
  const row = rows.find((r) => get(r, 'sport') === sport) ?? rows.find((r) => get(r, 'sport') === 'DEFAULT');
  const floors = [1, 2, 3, 4, 5].map((zone) => num(get(row, `zone${zone}Floor`)));
  return floors.every((f): f is number => f !== undefined) ? floors : undefined;
}

async function searchActivities(
  ctx: ToolContext,
  filters: { startDate?: string; endDate?: string; activityType?: string },
  limit: number,
  offset = 0
): Promise<unknown[]> {
  const results: unknown[] = [];
  while (results.length < limit) {
    const pageSize = Math.min(ACTIVITY_PAGE_MAX, limit - results.length);
    const page = await ctx.garmin.get('/activitylist-service/activities/search/activities', {
      start: offset + results.length,
      limit: pageSize,
      ...filters,
    });
    const rows = Array.isArray(page) ? page : [];
    results.push(...rows);
    if (rows.length < pageSize) break;
  }
  return results;
}

/** Run named sections concurrently; a failing section is reported instead of failing the whole call. */
async function sections(parts: Record<string, () => Promise<unknown>>): Promise<Json> {
  const names = Object.keys(parts);
  const settled = await Promise.allSettled(names.map((name) => parts[name]()));
  const out: Json = {};
  settled.forEach((result, i) => {
    out[names[i]] =
      result.status === 'fulfilled'
        ? (result.value ?? { no_data: 'Garmin has nothing for this yet (not synced, or not recorded by your device).' })
        : { error: result.reason instanceof Error ? result.reason.message : String(result.reason) };
  });
  return out;
}

// ---------------------------------------------------------------- data fetchers

const fetchDailySummaries = (ctx: ToolContext, start: string, end: string) =>
  ctx.garmin.ranged(start, end, MAX_DAYS.dailySummaries, async (a, b) =>
    unwrap(await ctx.garmin.get('/usersummary-service/v2/dailysummaries', { startDate: a, endDate: b }), 'data')
  );

const fetchSleepSummaries = (ctx: ToolContext, start: string, end: string) =>
  ctx.garmin.ranged(start, end, MAX_DAYS.sleep, (a, b) =>
    ctx.garmin.get('/sleep-service/sleep/dailySleepSummariesByDate', { startDate: a, endDate: b })
  );

const fetchHrvSummaries = (ctx: ToolContext, start: string, end: string) =>
  ctx.garmin.ranged(start, end, MAX_DAYS.hrv, async (a, b) =>
    unwrap(await ctx.garmin.get(`/hrv-service/hrv/daily/${a}/${b}`), 'hrvSummaries')
  );

const fetchBodyBattery = (ctx: ToolContext, start: string, end: string, chunks?: number) =>
  ctx.garmin.ranged(start, end, MAX_DAYS.bodyBattery, (a, b) =>
    ctx.garmin.get('/wellness-service/wellness/bodyBattery/reports/daily', { startDate: a, endDate: b, chunks })
  );

function recoveryRow(date: string, day?: Json, sleep?: Json, hrv?: Json): Json {
  return compact({
    date,
    hrv: hrv && {
      last_night_avg_ms: hrv.lastNightAvg,
      last_night_5min_high_ms: hrv.lastNight5MinHigh,
      weekly_avg_ms: hrv.weeklyAvg,
      status: hrv.status,
      baseline_balanced_ms:
        get(hrv, 'baseline', 'balancedLow') !== undefined
          ? [get(hrv, 'baseline', 'balancedLow'), get(hrv, 'baseline', 'balancedUpper')]
          : undefined,
      baseline_low_upper_ms: get(hrv, 'baseline', 'lowUpper'),
    },
    sleep: sleep && {
      hours: hours(sleep.sleepTimeSeconds),
      score: get(sleep, 'sleepScores', 'overall', 'value'),
      quality: get(sleep, 'sleepScores', 'overall', 'qualifierKey'),
      deep_h: hours(sleep.deepSleepSeconds),
      rem_h: hours(sleep.remSleepSeconds),
      light_h: hours(sleep.lightSleepSeconds),
      awake_h: hours(sleep.awakeSleepSeconds),
      avg_hr: sleep.avgHeartRate,
      avg_stress: sleep.avgSleepStress,
      avg_respiration: sleep.averageRespirationValue,
      sleep_need_min: get(sleep, 'sleepNeed', 'actual'),
    },
    // /usersummary-service/v2/dailysummaries nests these (heartRate.restingValue, …);
    // the flat names are the older single-day summary's, kept as a fallback.
    resting_hr: get(day, 'heartRate', 'restingValue') ?? day?.restingHeartRate,
    resting_hr_7d_avg: day?.lastSevenDaysAvgRestingHeartRate,
    body_battery: day && {
      overnight_charge: sleepCharge(day),
      high: get(day, 'bodyBattery', 'maxValue') ?? day.bodyBatteryHighestValue,
      low: get(day, 'bodyBattery', 'minValue') ?? day.bodyBatteryLowestValue,
      charged: get(day, 'bodyBattery', 'chargedValue') ?? day.bodyBatteryChargedValue,
      drained: get(day, 'bodyBattery', 'drainedValue') ?? day.bodyBatteryDrainedValue,
      at_wake: day.bodyBatteryAtWakeTime,
    },
    stress_avg: get(day, 'stress', 'avgLevel') ?? day?.averageStressLevel,
    intensity_min: day && {
      moderate: get(day, 'intensityMinutes', 'moderate') ?? day.moderateIntensityMinutes,
      vigorous: get(day, 'intensityMinutes', 'vigorous') ?? day.vigorousIntensityMinutes,
    },
    steps: get(day, 'movement', 'steps', 'value') ?? day?.totalSteps,
  }) as Json;
}

/** Body Battery gained during the night's sleep, from the day's SLEEP event. */
function sleepCharge(day: Json): number | undefined {
  const events = get(day, 'bodyBattery', 'activityEvents');
  if (!Array.isArray(events)) return undefined;
  const sleep = events.find((e) => get(e, 'eventType') === 'SLEEP');
  return num(get(sleep, 'bodyBatteryImpact'));
}

// ---------------------------------------------------------------- tools

export const TOOLS: ToolDefinition[] = [
  {
    name: 'garmin_get_recovery_trend',
    title: 'Recovery trend',
    description:
      'Day-by-day recovery table: overnight HRV (with status and personal baseline), sleep (score, stages, sleep need), resting heart rate, Body Battery (at wake, high, low, charged, drained), stress and intensity minutes. Best first call for questions about recovery, readiness, fatigue or whether to train hard. Garmin\'s own "Training Readiness" score is not available in the Personal API; reason from these inputs instead. Sleep and HRV belong to the morning you woke up.',
    inputSchema: rangeSchema(14, 90),
    async run(args, ctx) {
      const { start, end } = resolveRange(args, ctx.timeZone, 14, 90);
      const data = await sections({
        daily: () => fetchDailySummaries(ctx, start, end),
        sleep: () => fetchSleepSummaries(ctx, start, end),
        hrv: () => fetchHrvSummaries(ctx, start, end),
      });
      const byDate = (rows: unknown) => {
        const map = new Map<string, Json>();
        if (Array.isArray(rows)) for (const row of rows) {
          const date = get(row, 'calendarDate');
          if (typeof date === 'string') map.set(date, row as Json);
        }
        return map;
      };
      const daily = byDate(data.daily);
      const sleep = byDate(data.sleep);
      const hrv = byDate(data.hrv);
      const dates = [...new Set([...daily.keys(), ...sleep.keys(), ...hrv.keys()])].sort();
      const failed = Object.fromEntries(
        Object.entries(data).filter(([, v]) => !Array.isArray(v) && v && typeof v === 'object' && 'error' in (v as Json))
      );
      return compact({
        range: { start, end },
        units: { hrv: 'ms (RMSSD)', sleep: 'hours', heart_rate: 'bpm' },
        days: dates.map((d) => recoveryRow(d, daily.get(d), sleep.get(d), hrv.get(d))),
        failed_sections: Object.keys(failed).length ? failed : undefined,
      });
    },
  },
  {
    name: 'garmin_get_day',
    title: 'One day at a glance',
    description:
      'Everything for one date in a single call: daily summary (steps, resting HR, stress, Body Battery, intensity minutes), last night\'s sleep, HRV, the Body Battery report and the activities recorded that day.',
    inputSchema: singleDay,
    async run(args, ctx) {
      const date = args.date === undefined ? today(ctx.timeZone) : parseDate(args.date, 'date');
      const result = await sections({
        summary: async () => (await fetchDailySummaries(ctx, date, date))[0] ?? null,
        sleep: async () => (await fetchSleepSummaries(ctx, date, date))[0] ?? null,
        hrv: async () => (await fetchHrvSummaries(ctx, date, date))[0] ?? null,
        body_battery: async () => (await fetchBodyBattery(ctx, date, date))[0] ?? null,
        activities: async () => (await searchActivities(ctx, { startDate: date, endDate: date }, 20)).map((a) => activityRow(a, ctx.imperial)),
      });
      return compact({ date, ...result });
    },
  },
  {
    name: 'garmin_get_hrv',
    title: 'HRV for one night',
    description:
      'Overnight heart rate variability for one date: last-night average, 5-minute high, weekly average, status and baseline. Set include_readings for the individual ~5-minute readings.',
    inputSchema: {
      ...singleDay,
      properties: {
        ...singleDay.properties,
        include_readings: { type: 'boolean', description: 'Include every individual reading (large).' },
      },
    },
    async run(args, ctx) {
      const date = args.date === undefined ? today(ctx.timeZone) : parseDate(args.date, 'date');
      const data = await ctx.garmin.get(`/hrv-service/hrv/${date}`);
      return data === null ? { date, no_data: 'No HRV for this night yet.' } : compact(data, args.include_readings === true);
    },
  },
  {
    name: 'garmin_get_hrv_summaries',
    title: 'HRV history',
    description:
      'Nightly HRV summaries (last-night average, weekly average, 5-minute high, status, baseline) across a range of up to a year. Use for long-term HRV trends.',
    inputSchema: rangeSchema(30, 365),
    async run(args, ctx) {
      const { start, end } = resolveRange(args, ctx.timeZone, 30, 365);
      return compact({ range: { start, end }, summaries: await fetchHrvSummaries(ctx, start, end) });
    },
  },
  {
    name: 'garmin_get_sleep',
    title: 'One night of sleep',
    description:
      'Full detail for one night: sleep score and sub-scores, stages, timings, sleep need and overnight vitals (heart rate, respiration, SpO2, stress). The date is the morning you woke up.',
    inputSchema: {
      ...singleDay,
      properties: {
        ...singleDay.properties,
        include_samples: { type: 'boolean', description: 'Include minute-level overnight series (large).' },
      },
    },
    async run(args, ctx) {
      const date = args.date === undefined ? today(ctx.timeZone) : parseDate(args.date, 'date');
      const data = await ctx.garmin.get('/sleep-service/sleep/dailySleep', { date });
      return data === null ? { date, no_data: 'No sleep recorded for this night yet.' } : compact(data, args.include_samples === true);
    },
  },
  {
    name: 'garmin_get_body_battery',
    title: 'Body Battery',
    description:
      'Daily Body Battery reports: charged and drained values and the events behind them (sleep, activities, stress). Set chunks (e.g. 24 for hourly) to get the low and high of each part of the day.',
    inputSchema: rangeSchema(7, 90, {
      chunks: { type: 'integer', minimum: 1, maximum: 96, description: 'Split each day into this many intervals.' },
    }),
    async run(args, ctx) {
      const { start, end } = resolveRange(args, ctx.timeZone, 7, 90);
      const chunks = args.chunks === undefined ? undefined : Number(args.chunks);
      if (chunks !== undefined && (!Number.isInteger(chunks) || chunks < 1 || chunks > 96)) {
        throw new InputError('chunks must be an integer from 1 to 96');
      }
      return compact({ range: { start, end }, reports: await fetchBodyBattery(ctx, start, end, chunks) }, chunks !== undefined);
    },
  },
  {
    name: 'garmin_get_daily_summaries',
    title: 'Daily wellness summaries',
    description:
      'Raw daily wellness totals across a range: steps, distance, calories, resting/min/max heart rate, stress breakdown, Body Battery, respiration, SpO2, intensity minutes, floors. Prefer garmin_get_recovery_trend for recovery questions.',
    inputSchema: rangeSchema(7, 90),
    async run(args, ctx) {
      const { start, end } = resolveRange(args, ctx.timeZone, 7, 90);
      return compact({ range: { start, end }, days: await fetchDailySummaries(ctx, start, end) });
    },
  },
  {
    name: 'garmin_get_heart_rate',
    title: 'Heart rate for one day',
    description:
      'Resting, minimum and maximum heart rate for a date, the 7-day resting average and abnormal heart rate alerts. Set include_samples for the all-day readings.',
    inputSchema: {
      ...singleDay,
      properties: {
        ...singleDay.properties,
        include_samples: { type: 'boolean', description: 'Include the all-day readings (large).' },
      },
    },
    async run(args, ctx) {
      const date = args.date === undefined ? today(ctx.timeZone) : parseDate(args.date, 'date');
      const data = await ctx.garmin.get('/wellness-service/wellness/dailyHeartRate', { date });
      return data === null ? { date, no_data: 'No heart rate data for this date.' } : compact(data, args.include_samples === true);
    },
  },
  {
    name: 'garmin_get_stress',
    title: 'Daily stress',
    description: 'Daily stress level and time spent in each stress band across a range.',
    inputSchema: rangeSchema(7, 90),
    async run(args, ctx) {
      const { start, end } = resolveRange(args, ctx.timeZone, 7, 90);
      const rows = await ctx.garmin.ranged(start, end, MAX_DAYS.stress, (a, b) =>
        ctx.garmin.get(`/usersummary-service/stats/stress/daily/${a}/${b}`)
      );
      return compact({ range: { start, end }, days: rows });
    },
  },
  {
    name: 'garmin_search_activities',
    title: 'Search activities',
    description:
      'List activities, newest first, as compact rows: distance, duration, pace or speed, heart rate, cadence, power, elevation, training effect, training load and, when Garmin includes it, the VO2max estimate for the activity. Filter by date range and activity type (e.g. running, trail_running, cycling, strength_training).',
    inputSchema: {
      type: 'object',
      properties: {
        start_date: dateField('Earliest activity date'),
        end_date: dateField('Latest activity date'),
        activity_type: { type: 'string', description: 'Garmin activity type key, e.g. running, cycling.' },
        limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Maximum activities to return. Default 20.' },
        offset: { type: 'integer', minimum: 0, description: 'Skip this many results (paging). Default 0.' },
      },
      additionalProperties: false,
    },
    async run(args, ctx) {
      const startDate = args.start_date === undefined ? undefined : parseDate(args.start_date, 'start_date');
      const endDate = args.end_date === undefined ? undefined : parseDate(args.end_date, 'end_date');
      const limit = args.limit === undefined ? 20 : Number(args.limit);
      const offset = args.offset === undefined ? 0 : Number(args.offset);
      if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new InputError('limit must be 1 to 200');
      if (!Number.isInteger(offset) || offset < 0) throw new InputError('offset must be 0 or more');
      const activityType = typeof args.activity_type === 'string' && args.activity_type ? args.activity_type : undefined;
      const rows = await searchActivities(ctx, { startDate, endDate, activityType }, limit, offset);
      return { count: rows.length, activities: rows.map((a) => activityRow(a, ctx.imperial)) };
    },
  },
  {
    name: 'garmin_get_activity',
    title: 'Activity detail',
    description: 'Everything Garmin Connect stores for one activity: raw summary values and totals per split type. For individual laps or intervals use garmin_get_laps. Get the id from garmin_search_activities.',
    inputSchema: {
      type: 'object',
      properties: { activity_id: { type: 'integer', minimum: 1, description: 'Activity id.' } },
      required: ['activity_id'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      const id = Number(args.activity_id);
      if (!Number.isSafeInteger(id) || id < 1) throw new InputError('activity_id must be a positive integer');
      const data = await ctx.garmin.get(`/activity-service/activity/${id}`);
      return data === null ? { activity_id: id, no_data: 'Activity not found.' } : compact(data);
    },
  },
  {
    name: 'garmin_get_laps',
    title: 'Laps and intervals',
    description:
      'Lap-by-lap time, distance, pace or speed, heart rate, power and cadence for one activity, read from the original device file. For structured interval workouts (e.g. 4x4) it also returns `workout`: warm-up, each numbered interval, each recovery and the cool-down, with heart rate at the start and end of each and time in heart rate zones, plus average, fastest and slowest interval pace and the fade from first to last. Strength activities return their sets, reps and weights if recorded. Use this for workout summaries. Get the id from garmin_search_activities.',
    inputSchema: {
      type: 'object',
      properties: { activity_id: { type: 'integer', minimum: 1, description: 'Activity id.' } },
      required: ['activity_id'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      const { id, info, file } = await loadActivity(ctx, args);
      if (!file) return { activity_id: id, no_data: 'Garmin has no original file for this activity.' };
      const type = get(info, 'activityTypeDTO', 'typeKey');
      const foot = isFoot(type);
      const floors = await zoneFloors(ctx, type);
      const { laps, samples, sets } = file;
      return compact(
        {
          activity_id: id,
          name: get(info, 'activityName'),
          type,
          start_local: get(info, 'summaryDTO', 'startTimeLocal'),
          total: {
            time: clock(laps.reduce((total, lap) => total + (lap.seconds ?? 0), 0)),
            ...distanceFields(laps.reduce((total, lap) => total + (lap.meters ?? 0), 0), ctx.imperial),
            time_in_hr_zones: timeInZones(samples, floors),
          },
          hr_zone_floors: floors,
          workout: describeWorkout(file, foot, ctx.imperial, floors),
          laps: laps.map((lap, i) => ({ lap: i + 1, intensity: lap.intensity, ...lapRow(lap, foot, ctx.imperial) })),
          strength_sets: sets
            .filter((set) => set.active)
            .map((set, i) => ({
              set: i + 1,
              exercise: set.exercise,
              reps: set.reps,
              ...(ctx.imperial
                ? { weight_lb: round(set.kilograms === undefined ? undefined : set.kilograms * 2.2046226, 0) }
                : { weight_kg: round(set.kilograms, 1) }),
              time: set.seconds === undefined ? undefined : clock(set.seconds),
            })),
        },
        true
      );
    },
  },
  {
    name: 'garmin_get_activity_series',
    title: 'Heart rate, pace and power through an activity',
    description:
      'How an activity unfolded: heart rate, pace or speed, power, cadence, elevation, breathing rate and running form, averaged over equal slices of time. Use for pacing, heart rate drift and spotting where effort changed. No GPS positions are returned. Get the id from garmin_search_activities.',
    inputSchema: {
      type: 'object',
      properties: {
        activity_id: { type: 'integer', minimum: 1, description: 'Activity id.' },
        interval_seconds: {
          type: 'integer',
          minimum: 5,
          maximum: 600,
          description: 'Length of each slice. Default 60; widened if needed to return at most 300 slices.',
        },
      },
      required: ['activity_id'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      const asked = args.interval_seconds === undefined ? 60 : Number(args.interval_seconds);
      if (!Number.isInteger(asked) || asked < 5 || asked > 600) throw new InputError('interval_seconds must be 5 to 600');
      const { id, info, file } = await loadActivity(ctx, args);
      if (!file?.samples.length) return { activity_id: id, no_data: 'Garmin has no recorded samples for this activity.' };
      const foot = isFoot(get(info, 'activityTypeDTO', 'typeKey'));
      const { step, rows } = resample(file.samples, asked, foot, ctx.imperial);
      return compact({ activity_id: id, name: get(info, 'activityName'), interval_seconds: step, series: rows }, true);
    },
  },
  {
    name: 'garmin_get_vo2max',
    title: 'VO2max history',
    description: 'VO2max estimates (one decimal) on the days Garmin updated them, per sport, across a range of up to a year.',
    inputSchema: rangeSchema(90, 365),
    async run(args, ctx) {
      const { start, end } = resolveRange(args, ctx.timeZone, 90, 365);
      const rows = await ctx.garmin.ranged(start, end, MAX_DAYS.vo2max, (a, b) =>
        ctx.garmin.get(`/metrics-service/metrics/maxmet/daily/${a}/${b}`)
      );
      const estimates = rows.flatMap((row) =>
        [get(row, 'generic'), get(row, 'cycling')]
          .filter((v) => num(get(v, 'vo2MaxPreciseValue')) ?? num(get(v, 'vo2MaxValue')))
          .map((v) => ({
            date: get(v, 'calendarDate'),
            sport: get(v, 'sport'),
            vo2max: get(v, 'vo2MaxPreciseValue') ?? get(v, 'vo2MaxValue'),
          }))
      );
      return compact({ range: { start, end }, estimates }, true);
    },
  },
  {
    name: 'garmin_get_weight',
    title: 'Weight history',
    description: 'Weigh-ins recorded in Garmin Connect across a range of up to a year, and the last one before it.',
    inputSchema: rangeSchema(90, 365),
    async run(args, ctx) {
      const { start, end } = resolveRange(args, ctx.timeZone, 90, 365);
      const page = await ctx.garmin.get(`/weight-service/weight/range/${start}/${end}`, { includeAll: true });
      const row = (entry: unknown): Json | undefined => {
        const grams = num(get(entry, 'weight'));
        if (grams === undefined) return undefined;
        return {
          date: get(entry, 'calendarDate'),
          ...(ctx.imperial ? { weight_lb: round(grams / 453.59237, 1) } : { weight_kg: round(grams / 1000, 1) }),
          body_fat_pct: get(entry, 'bodyFat'),
        };
      };
      const days = unwrap(page, 'dailyWeightSummaries').map((day) => row(get(day, 'latestWeight') ?? day));
      return compact(
        { range: { start, end }, weigh_ins: days.filter(Boolean), last_before_range: row(get(page, 'previousDateWeight')) },
        true
      );
    },
  },
  {
    name: 'garmin_get_steps',
    title: 'Daily steps',
    description: 'Steps, step goal and distance per day across a range.',
    inputSchema: rangeSchema(14, 90),
    async run(args, ctx) {
      const { start, end } = resolveRange(args, ctx.timeZone, 14, 90);
      const days = await ctx.garmin.ranged(start, end, MAX_DAYS.stress, (a, b) =>
        ctx.garmin.get(`/usersummary-service/stats/steps/daily/${a}/${b}`)
      );
      const rows = days.map((day) => ({
        date: get(day, 'calendarDate'),
        steps: get(day, 'totalSteps'),
        goal: get(day, 'stepGoal'),
        ...distanceFields(num(get(day, 'totalDistance')), ctx.imperial),
      }));
      return compact({ range: { start, end }, days: rows }, true);
    },
  },
  {
    name: 'garmin_get_health_extras',
    title: 'Fitness age, SpO2, hydration and food for one day',
    description:
      'Less common health data for one date: fitness age and what drives it, blood oxygen (only if Pulse Ox is on), logged hydration, logged food, and wellness sessions such as breathwork. Sections the user does not record come back empty.',
    inputSchema: singleDay,
    async run(args, ctx) {
      const date = args.date === undefined ? today(ctx.timeZone) : parseDate(args.date, 'date');
      return compact({
        date,
        ...(await sections({
          fitness_age: () => ctx.garmin.get(`/fitnessage-service/fitnessage/v2/${date}`),
          spo2: () => ctx.garmin.get(`/wellness-service/wellness/daily/spo2acclimation/${date}`),
          hydration: () => ctx.garmin.get(`/usersummary-service/stats/hydration/daily/${date}/${date}`),
          food: () => ctx.garmin.get(`/nutrition-service/food/logs/${date}`),
          wellness_sessions: () => ctx.garmin.get(`/wellnessactivity-service/activity/summary/range/${date}/${date}`),
        })),
      });
    },
  },
  {
    name: 'garmin_get_profile',
    title: 'Profile and heart rate zones',
    description: 'Units, time zone and training-day preferences, plus heart rate zones per sport and the method they are based on.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    async run(_args, ctx) {
      return compact(
        await sections({
          settings: () => ctx.garmin.get('/userprofile-service/userprofile/settings'),
          heart_rate_zones: () => ctx.garmin.get('/biometric-service/heartRateZones/v2'),
        })
      );
    },
  },
  {
    name: 'garmin_api_get',
    title: 'Raw Personal API read',
    description:
      'Read-only GET on any Garmin Personal API path, for endpoints without a dedicated tool (e.g. /usersummary-service/stats/steps/daily/{start}/{end}, /fitnessage-service/fitnessage/v2/{date}, /wellness-service/wellness/daily/spo2acclimation/{date}, /usersummary-service/stats/hydration/daily/{start}/{end}). Paths are listed in Garmin\'s Personal API Swagger.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'API path starting with /, without the host.' },
        params: {
          type: 'object',
          description: 'Query parameters.',
          additionalProperties: { type: ['string', 'number', 'boolean'] },
        },
        include_samples: { type: 'boolean', description: 'Keep long arrays instead of summarising them.' },
      },
      required: ['path'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      const path = String(args.path ?? '');
      if (!/^\/[A-Za-z0-9._~\-/]+$/.test(path) || path.includes('..') || path.includes('//')) {
        throw new InputError('path must be a plain API path such as /hrv-service/hrv/2026-10-20');
      }
      if (path.startsWith('/personalapitoken-service')) throw new InputError('The token endpoint is not available.');
      const params: Record<string, string | number | boolean> = {};
      if (args.params && typeof args.params === 'object') {
        for (const [key, value] of Object.entries(args.params as Json)) {
          if (['string', 'number', 'boolean'].includes(typeof value)) params[key] = value as string | number | boolean;
        }
      }
      const data = await ctx.garmin.get(path, params);
      return data === null ? { no_data: true } : compact(data, args.include_samples === true);
    },
  },
];
