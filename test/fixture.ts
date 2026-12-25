/** Builds small FIT files and ZIPs like the ones Garmin serves, so tests need no real activity data. */
import { crc32, deflateRawSync } from 'node:zlib';

type Row = Array<number | undefined>;
interface Message {
  num: number;
  /** [field number, byte size] */
  fields: Array<[number, 1 | 2 | 4]>;
  rows: Row[];
}

export function fitFile(messages: Message[]): Uint8Array {
  const body: number[] = [];
  const put = (value: number, size: number) => {
    for (let i = 0; i < size; i++) body.push(Math.floor(value / 256 ** i) % 256);
  };
  messages.forEach((message, local) => {
    body.push(0x40 | local, 0, 0);
    put(message.num, 2);
    body.push(message.fields.length);
    for (const [num, size] of message.fields) body.push(num, size, 0);
    for (const row of message.rows) {
      body.push(local);
      message.fields.forEach(([, size], i) => put(row[i] ?? 256 ** size - 1, size));
    }
  });
  const file = new Uint8Array(14 + body.length + 2);
  const view = new DataView(file.buffer);
  file[0] = 14;
  view.setUint32(4, body.length, true);
  file.set([0x2e, 0x46, 0x49, 0x54], 8);
  file.set(body, 14);
  return file;
}

export function zip(name: string, data: Uint8Array): Uint8Array {
  const packed = deflateRawSync(data);
  const label = Buffer.from(name);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(8, 8);
  local.writeUInt16LE(label.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(8, 10);
  central.writeUInt32LE(crc32(data), 16);
  central.writeUInt32LE(packed.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(label.length, 28);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + label.length, 12);
  end.writeUInt32LE(local.length + label.length + packed.length, 16);
  return new Uint8Array(Buffer.concat([local, label, packed, central, label, end]));
}

const MILE = 1609.344;
const START = 1_100_000_000;

/** A 4x4: 12 min warm-up, 4 x 4 min with 3 min recoveries, and a cool-down split in two by auto-lap. */
export function fourByFour(): Uint8Array {
  const WARMUP = 2, ACTIVE = 0, RECOVERY = 4, COOLDOWN = 3;
  // [intensity, workout step, seconds, pace in s/mi, heart rate]
  const plan: Array<[number, number, number, number, number]> = [
    [WARMUP, 0, 720, 540, 140],
    [ACTIVE, 1, 240, 370, 170], [RECOVERY, 2, 180, 720, 150],
    [ACTIVE, 1, 240, 375, 173], [RECOVERY, 2, 180, 720, 152],
    [ACTIVE, 1, 240, 380, 175], [RECOVERY, 2, 180, 720, 154],
    [ACTIVE, 1, 240, 390, 178],
    [COOLDOWN, 4, 300, 660, 150], [COOLDOWN, 4, 300, 660, 140],
  ];
  const laps: Row[] = [];
  const records: Row[] = [];
  let time = START;
  let meters = 0;
  for (const [intensity, step, seconds, pace, hr] of plan) {
    const speed = MILE / pace;
    for (let i = 0; i < seconds; i++) records.push([time + i, hr, Math.round(speed * 1000), 400, 80, (20 + 500) * 5]);
    laps.push([time + seconds, time, seconds * 1000, Math.round(speed * seconds * 100), hr, hr + 3, 80, 400, intensity, step]);
    time += seconds;
    meters += speed * seconds;
  }
  return fitFile([
    { num: 20, fields: [[253, 4], [3, 1], [73, 4], [7, 2], [4, 1], [78, 4]], rows: records },
    { num: 19, fields: [[253, 4], [2, 4], [8, 4], [9, 4], [15, 1], [16, 1], [17, 1], [19, 2], [23, 1], [71, 2]], rows: laps },
  ]);
}

export const strength = (): Uint8Array =>
  fitFile([
    { num: 225, fields: [[0, 4], [3, 2], [4, 2], [5, 1], [7, 2]], rows: [[45_000, 10, 20 * 16, 1, 28], [60_000, undefined, undefined, 0, undefined], [40_000, 8, 22 * 16, 1, 8]] },
    { num: 19, fields: [[253, 4], [2, 4], [8, 4], [15, 1]], rows: [[START + 145, START, 145_000, 120]] },
  ]);
