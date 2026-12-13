// 行車紀錄器 .TS 內嵌的每秒 GPS 紀錄（Polaroid MS296WG 等 Novatek 方案的格式）。
//
// 格式（實測，見 doc/DASHCAM_GPS_NOTES.md）：MPEG-TS 中一條 private_stream_2（PES 起始碼 00 00 01 BF），
// 每秒一個 PES，資料從 PES 標頭（6 bytes）之後開始，小端序：
//   uint32 時、分、秒、年（兩位數）、月、日 → 當地時間，與檔名 YYYYMMDDhhmmss 一致
//   char   定位狀態 'A'（有效）/'V'、'N'/'S'、'E'/'W'，1 byte 補齊
//   float32 緯度、經度（NMEA 的 ddmm.mmmm）、速度（節）、方位角（度）
// 第 i 筆對應影片第 i 秒。轉成或剪成 .mp4 後這條資料就不見了。
// 純函式，不依賴 DOM，可在 Node 測試。

const TS_PACKET = 188;
const RECORD_BYTES = 44;
const KNOT_TO_KMH = 1.852;

// NMEA ddmm.mmmm → 十進位度數
export function nmeaToDegrees(value) {
  const deg = Math.trunc(value / 100);
  return deg + (value - deg * 100) / 60;
}

// 解析一筆紀錄（DataView 指向紀錄開頭）；格式不符回傳 null
export function parseRecord(view, offset) {
  if (offset + RECORD_BYTES > view.byteLength) return null;
  const u = (i) => view.getUint32(offset + i * 4, true);
  const [hour, minute, second, yy, month, day] = [u(0), u(1), u(2), u(3), u(4), u(5)];
  if (hour > 23 || minute > 59 || second > 59 || yy > 99 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const ch = (i) => String.fromCharCode(view.getUint8(offset + 24 + i));
  const status = ch(0), ns = ch(1), ew = ch(2);
  const f = (i) => view.getFloat32(offset + 28 + i * 4, true);
  const valid = status === 'A' && (ns === 'N' || ns === 'S') && (ew === 'E' || ew === 'W');
  const lat = nmeaToDegrees(f(0)) * (ns === 'S' ? -1 : 1);
  const lon = nmeaToDegrees(f(1)) * (ew === 'W' ? -1 : 1);
  return {
    year: 2000 + yy, month, day, hour, minute, second,
    valid,
    lat: valid ? lat : null,
    lon: valid ? lon : null,
    speedKmh: valid ? f(2) * KNOT_TO_KMH : null,
    heading: valid ? f(3) : null
  };
}

// 掃描整個 .TS（ArrayBuffer），回傳依序的紀錄陣列；沒有這種資料時回傳 []。
// 只看 payload_unit_start 的封包，且 payload 開頭必須是 private_stream_2 的 PES，不依賴固定 PID。
export function parseDashcamGps(buffer) {
  const view = new DataView(buffer);
  const records = [];
  for (let i = 0; i + TS_PACKET <= view.byteLength; i += TS_PACKET) {
    if (view.getUint8(i) !== 0x47) continue;
    const b1 = view.getUint8(i + 1);
    if (!(b1 & 0x40)) continue; // payload_unit_start_indicator
    const afc = (view.getUint8(i + 3) >> 4) & 0x3;
    if (!(afc & 0x1)) continue; // 沒有 payload
    let p = i + 4;
    if (afc & 0x2) p += 1 + view.getUint8(i + 4); // adaptation field
    if (p + 6 > i + TS_PACKET) continue;
    if (view.getUint8(p) !== 0 || view.getUint8(p + 1) !== 0 || view.getUint8(p + 2) !== 1 || view.getUint8(p + 3) !== 0xbf) continue;
    const rec = parseRecord(view, p + 6);
    if (rec) records.push(rec);
  }
  return records;
}

// 影片播放秒數 → 該秒的紀錄（第 i 筆＝第 i 秒）；超出範圍取最近一筆，沒有紀錄回傳 null
export function recordAtTime(records, seconds) {
  if (!records?.length || !Number.isFinite(seconds)) return null;
  const index = Math.min(records.length - 1, Math.max(0, Math.floor(seconds)));
  return records[index];
}
