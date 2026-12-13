import assert from 'node:assert/strict';
import { nmeaToDegrees, parseDashcamGps, parseRecord, recordAtTime } from '../modules/app/dashcam-gps.js';

// 組一個 188 bytes 的 TS 封包；payload 為 private_stream_2 PES＋一筆紀錄（全部是虛構資料）
function packet({ pid = 0x300, pusi = true, adaptation = 0, rec = null, pesId = 0xbf }) {
  const buf = new Uint8Array(188).fill(0xff);
  const view = new DataView(buf.buffer);
  buf[0] = 0x47;
  buf[1] = (pusi ? 0x40 : 0) | ((pid >> 8) & 0x1f);
  buf[2] = pid & 0xff;
  buf[3] = (adaptation ? 0x30 : 0x10);
  let p = 4;
  if (adaptation) { buf[4] = adaptation; p += 1 + adaptation; }
  buf.set([0, 0, 1, pesId, 0x03, 0xf0], p);
  p += 6;
  if (rec) {
    [rec.h, rec.mi, rec.s, rec.yy, rec.mo, rec.d].forEach((v, i) => view.setUint32(p + i * 4, v, true));
    buf.set([...rec.flags].map((c) => c.charCodeAt(0)), p + 24);
    buf[p + 27] = 0;
    [rec.lat, rec.lon, rec.knots, rec.heading].forEach((v, i) => view.setFloat32(p + 28 + i * 4, v, true));
  }
  return buf;
}
const concat = (packets) => {
  const out = new Uint8Array(packets.length * 188);
  packets.forEach((p, i) => out.set(p, i * 188));
  return out.buffer;
};
const rec = (s, extra = {}) => ({ h: 9, mi: 30, s, yy: 30, mo: 1, d: 2, flags: 'ANE', lat: 2400.5, lon: 12100.25, knots: 10, heading: 90, ...extra });

// ddmm.mmmm → 度
assert.equal(nmeaToDegrees(2430), 24.5);
assert.ok(Math.abs(nmeaToDegrees(12100.25) - (121 + 0.25 / 60)) < 1e-12);

// 掃描：只取 private_stream_2 的 PES 起始封包；其他封包（影像、非起始、其他 PES）略過；有 adaptation field 也能找到
const buffer = concat([
  packet({ pid: 0x200, pesId: 0xe0, rec: rec(0) }),        // 影像 PES，不是 GPS
  packet({ rec: rec(0) }),
  packet({ pusi: false, rec: rec(9) }),                     // 不是 PES 起始
  packet({ rec: rec(1), adaptation: 7 }),
  packet({ pid: 0x301, rec: rec(2, { flags: 'VNE' }) })     // PID 不同也找得到；定位無效
]);
const records = parseDashcamGps(buffer);
assert.equal(records.length, 3);
assert.deepEqual(records.map((r) => r.second), [0, 1, 2]);
const [first] = records;
assert.deepEqual(
  { year: first.year, month: first.month, day: first.day, hour: first.hour, minute: first.minute, valid: first.valid },
  { year: 2030, month: 1, day: 2, hour: 9, minute: 30, valid: true }
);
assert.ok(Math.abs(first.lat - (24 + 0.5 / 60)) < 1e-6);
assert.ok(Math.abs(first.speedKmh - 18.52) < 1e-4);
assert.equal(first.heading, 90);
// 定位無效：時間仍可用，座標為 null
assert.equal(records[2].valid, false);
assert.equal(records[2].lat, null);
assert.equal(records[2].hour, 9);

// 南緯西經為負
const sw = parseDashcamGps(concat([packet({ rec: rec(0, { flags: 'ASW' }) })]))[0];
assert.ok(sw.lat < 0 && sw.lon < 0);

// 時間欄位不合理的不算紀錄
assert.equal(parseDashcamGps(concat([packet({ rec: rec(0, { h: 25 }) })])).length, 0);
assert.equal(parseDashcamGps(concat([packet({ rec: rec(0, { mo: 13 }) })])).length, 0);
// 不是這種格式的檔案
assert.deepEqual(parseDashcamGps(new Uint8Array(188 * 3).buffer), []);
assert.deepEqual(parseDashcamGps(new ArrayBuffer(0)), []);
// 紀錄超出緩衝區
assert.equal(parseRecord(new DataView(new ArrayBuffer(20)), 0), null);

// 第 i 筆＝第 i 秒；超出範圍取最近；沒有紀錄回傳 null
assert.equal(recordAtTime(records, 0.99).second, 0);
assert.equal(recordAtTime(records, 1.2).second, 1);
assert.equal(recordAtTime(records, 99).second, 2);
assert.equal(recordAtTime(records, -3).second, 0);
assert.equal(recordAtTime(null, 1), null);
assert.equal(recordAtTime(records, NaN), null);

console.log('dashcam gps contract passed');
