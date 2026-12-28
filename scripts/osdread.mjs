// カメラが画像の上端に焼き込む時刻を、文字の形の照合で読む。
// 文字は標準の8x16ビットマップ(VGA)を3倍にしたもの(1文字 24px幅)で、背景の明るさに合わせて
// 1文字ごとに白と黒が入れ替わる。そのため、行全体を1つの閾値で2値化するOCRでは読めないことがある。
// ここでは1文字ずつ「白の文字」「黒の文字」の両方で照合する。
export const GLYPHS = {
  "0": "386cc6c6d6d6c6c66c38", "1": "1838781818181818187e", "2": "7cc6060c183060c0c6fe", "3": "7cc606063c060606c67c",
  "4": "0c1c3c6cccfe0c0c0c1e", "5": "fec0c0c0fc060606c67c", "6": "3860c0c0fcc6c6c6c67c", "7": "fec606060c1830303030",
  "8": "7cc6c6c67cc6c6c6c67c", "9": "7cc6c6c67e0606060c78"
};
const COLON = "00001818000000181800";
const CW = 24, SCALE = 3, GW = 8, GH = 10;

function bits(hex) {
  const out = new Uint8Array(GW * GH);
  for (let r = 0; r < GH; r++) {
    const b = parseInt(hex.substr(r * 2, 2), 16);
    for (let c = 0; c < GW; c++) out[r * GW + c] = (b >> (7 - c)) & 1;
  }
  return out;
}
const DIGITS = Object.keys(GLYPHS).map(function (k) { return [k, bits(GLYPHS[k])]; });
const COLON_BITS = bits(COLON);

// 1文字ぶんの 8x10 の標本(各ドットの中央)を取る
function sample(gray, w, x, y, s) {
  for (let r = 0; r < GH; r++) for (let c = 0; c < GW; c++) s[r * GW + c] = gray[(y + r * SCALE + 1) * w + x + c * SCALE + 1];
  return s;
}
// 照合の点(1=完全一致)。文字の点がその色で、地の点がその色でないほど高い。
function score(s, t, white) {
  let fg = 0, fgHit = 0, bg = 0, bgHit = 0;
  for (let i = 0; i < t.length; i++) {
    const hit = white ? s[i] > 185 : s[i] < 70;
    if (t[i]) { fg++; if (hit) fgHit++; } else { bg++; if (hit) bgHit++; }
  }
  return fgHit / fg - 0.6 * (bgHit / bg);
}
function bestDigit(s) {
  let best = { ch: null, v: -9 }, second = -9;
  for (const d of DIGITS) {
    const v = Math.max(score(s, d[1], true), score(s, d[1], false));
    if (v > best.v) { second = best.v; best = { ch: d[0], v: v }; } else if (v > second) second = v;
  }
  return best;
}
function colonScore(s) { return Math.max(score(s, COLON_BITS, true), score(s, COLON_BITS, false)); }

/* gray: 画像上端の輝度(幅w×高さh、1920px幅を想定)。
   戻り値: { hh, mm, ss, date: "YYYY-MM-DD"|null, x, y, score } / 読めなければ null */
export function readOsdTime(gray, w, h) {
  const s = new Uint8Array(GW * GH);
  const maxY = Math.min(h - GH * SCALE, 48);
  let best = null;
  for (let y = 0; y <= maxY; y++) {
    for (let x = 0; x + CW * 8 <= w; x++) {
      const c1 = colonScore(sample(gray, w, x + 2 * CW, y, s));
      if (c1 < 0.6) continue;
      const c2 = colonScore(sample(gray, w, x + 5 * CW, y, s));
      if (c2 < 0.6) continue;
      let sum = c1 + c2, min = Math.min(c1, c2), str = "";
      for (const i of [0, 1, 3, 4, 6, 7]) {
        const d = bestDigit(sample(gray, w, x + i * CW, y, s));
        sum += d.v; if (d.v < min) min = d.v; str += d.ch;
        if (min < 0.55) break;
      }
      if (min < 0.55) continue;
      const mean = sum / 8;
      if (mean < 0.75 || (best && mean <= best.score)) continue;
      const hh = +str.slice(0, 2), mm = +str.slice(2, 4), ss = +str.slice(4, 6);
      if (hh > 23 || mm > 59 || ss > 59) continue;
      best = { hh: hh, mm: mm, ss: ss, x: x, y: y, score: mean };
    }
  }
  if (!best) return null;
  best.date = readDate(gray, w, best.x - 15 * CW, best.y, s);
  return best;
}
// 時刻の15文字前から日付(YYYY-MM-DD または MM-DD-YYYY。区切りは - か /)
function readDate(gray, w, x, y, s) {
  if (x < 0) return null;
  const read = function (idx) {
    let out = "";
    for (const i of idx) {
      const d = bestDigit(sample(gray, w, x + i * CW, y, s));
      if (d.v < 0.55) return null;
      out += d.ch;
    }
    return out;
  };
  const check = function (yy, mo, dd) {
    if (!yy || !mo || !dd || !/^20[2-4]\d$/.test(yy) || +mo < 1 || +mo > 12 || +dd < 1 || +dd > 31) return null;
    return yy + "-" + mo + "-" + dd;
  };
  return check(read([0, 1, 2, 3]), read([5, 6]), read([8, 9])) || check(read([6, 7, 8, 9]), read([0, 1]), read([3, 4]));
}
