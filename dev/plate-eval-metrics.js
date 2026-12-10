/* =========================================================================
 * 車牌辨識批次評估：純計算函式（不碰 DOM，供 plate-eval.js 與契約測試使用）
 * ========================================================================= */

export const WIDTH_BUCKETS = [
  { key: '<100', max: 100 },
  { key: '100-149', max: 150 },
  { key: '150-199', max: 200 },
  { key: '>=200', max: Infinity }
];

// 從檔名取出車牌號碼，例如 ABC-1234_20261210-224502_01.png、123-abc.png、ABC_1234_1.jpg
export function parseLabelFromFileName(name) {
  const match = /^([A-Za-z0-9]{2,4})[-_ ]([A-Za-z0-9]{2,4})(?![A-Za-z0-9])/.exec(String(name || ''));
  return match ? `${match[1]}-${match[2]}`.toUpperCase() : null;
}

// PlateOCR 的 { left, right } → 'ABC-1234'；兩邊都空白時回傳空字串
export function normalizePrediction(result) {
  const clean = (text) => String(text || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const left = clean(result?.left);
  const right = clean(result?.right);
  return left || right ? `${left}-${right}` : '';
}

export function levenshtein(a, b) {
  const s = String(a), t = String(b);
  let previous = Array.from({ length: t.length + 1 }, (_, j) => j);
  for (let i = 1; i <= s.length; i++) {
    const current = [i];
    for (let j = 1; j <= t.length; j++) {
      current[j] = Math.min(
        previous[j] + 1,
        current[j - 1] + 1,
        previous[j - 1] + (s[i - 1] === t[j - 1] ? 0 : 1)
      );
    }
    previous = current;
  }
  return previous[t.length];
}

// 字元正確率：1 - 編輯距離 / 正確答案長度（不計連字號），最低 0
export function charAccuracy(label, prediction) {
  const expected = String(label).replace(/-/g, '');
  const got = String(prediction).replace(/-/g, '');
  if (!expected.length) return 0;
  return Math.max(0, 1 - levenshtein(expected, got) / expected.length);
}

export function widthBucket(width) {
  return WIDTH_BUCKETS.find((bucket) => width < bucket.max).key;
}

// 只有長度相同（不計連字號）時才能逐字對齊，列出 [正確, 辨識] 的錯字配對
export function substitutionPairs(label, prediction) {
  const expected = String(label).replace(/-/g, '');
  const got = String(prediction).replace(/-/g, '');
  if (expected.length !== got.length) return [];
  const pairs = [];
  for (let i = 0; i < expected.length; i++) {
    if (expected[i] !== got[i]) pairs.push([expected[i], got[i]]);
  }
  return pairs;
}

function rate(part, total) {
  return total ? part / total : 0;
}

/**
 * @param {Array<{label:string, prediction:string, width:number, mode?:string,
 *   usedFallback?:boolean, ms?:number, error?:string}>} results
 */
export function summarize(results) {
  const scored = results.map((r) => ({
    ...r,
    exact: !r.error && r.prediction === r.label,
    charAcc: r.error ? 0 : charAccuracy(r.label, r.prediction)
  }));

  const group = (keyOf) => {
    const groups = {};
    for (const r of scored) {
      const key = keyOf(r);
      const g = (groups[key] ||= { total: 0, exact: 0, charAccSum: 0 });
      g.total += 1;
      g.exact += r.exact ? 1 : 0;
      g.charAccSum += r.charAcc;
    }
    for (const g of Object.values(groups)) {
      g.exactRate = rate(g.exact, g.total);
      g.charAcc = rate(g.charAccSum, g.total);
      delete g.charAccSum;
    }
    return groups;
  };

  const byWidth = group((r) => widthBucket(r.width));
  const orderedByWidth = {};
  for (const { key } of WIDTH_BUCKETS) if (byWidth[key]) orderedByWidth[key] = byWidth[key];

  const confusionCounts = new Map();
  let lengthMismatch = 0;
  for (const r of scored) {
    if (r.error || r.exact) continue;
    const pairs = substitutionPairs(r.label, r.prediction);
    if (!pairs.length) { lengthMismatch += 1; continue; }
    for (const [expected, got] of pairs) {
      const key = `${expected}→${got}`;
      confusionCounts.set(key, (confusionCounts.get(key) || 0) + 1);
    }
  }
  const confusions = [...confusionCounts.entries()]
    .map(([pair, count]) => ({ expected: pair[0], got: pair[2], count }))
    .sort((a, b) => b.count - a.count || a.expected.localeCompare(b.expected));

  const exact = scored.filter((r) => r.exact).length;
  const timed = scored.filter((r) => typeof r.ms === 'number');
  return {
    total: scored.length,
    exact,
    exactRate: rate(exact, scored.length),
    charAcc: rate(scored.reduce((sum, r) => sum + r.charAcc, 0), scored.length),
    empty: scored.filter((r) => !r.error && r.prediction === '').length,
    errors: scored.filter((r) => r.error).length,
    lengthMismatch,
    cornerFallback: scored.filter((r) => r.usedFallback).length,
    avgMs: timed.length ? Math.round(timed.reduce((sum, r) => sum + r.ms, 0) / timed.length) : null,
    byWidth: orderedByWidth,
    byMode: group((r) => r.error ? '（錯誤）' : (r.mode || '（未知）')),
    byLabel: group((r) => r.label),
    confusions
  };
}
