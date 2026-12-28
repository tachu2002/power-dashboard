// 画像の上端に写っている時刻(カメラのオーバーレイ)を読み取り、data/imgtime.json へ書く。
// ダッシュボードはこのファイルを読み、「画像時間」の表示と、現在時刻との20分以上のずれの警告に使う。
//
// 取得元は mishima-waterdx.com の1920×1080の画像(ブラウザからはCORSで読めないが、サーバー側なら読める)。
// 読み取りは tesseract(コマンド)と ImageMagick(convert)を使う。条件を変えて複数回読み、
// 2回以上一致した時刻だけを確定(confirmed)とする。
//
// 環境変数:
//   IMGTIME_SOURCE_DIR … 指定すると、URLではなくそのフォルダの <拠点ID>.jpg を読む(テスト用)
//   IMGTIME_NOW_MS     … 現在時刻の上書き(テスト用)
"use strict";

import { readFile, writeFile, mkdir, rm } from "node:fs/promises";
import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readOsdTime } from "./osdread.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT_PATH = path.join(__dirname, "..", "data", "imgtime.json");
const HOUR_MS = 3600 * 1000;
const IMAGE_URL_BASE = "https://mishima-waterdx.com/pic/image/mishima-";
const SITE_IDS = ["cam01", "cam02", "cam03", "cam04", "cam08", "cam09", "cam11", "cam12", "cam13", "cam14", "cam36",
  "cam40", "cam41", "cam42", "cam43", "cam44", "cam45", "cam46", "cam47", "cam52", "cam53", "cam54", "cam55"];
const FETCH_TIMEOUT_MS = 20000;
const STRIP_RATIO = 0.06;
const NEAR_NOW_MS = 15 * 60 * 1000;
// 文字は「黒い縁取り付きの白文字」。明るい画素(約5〜7割以上)だけを残して黒文字・白地にして読む。
// (9割以上にすると、JPEGで少し暗くなった白文字が欠けて読めなかった: 2026-12-15 実測)
const ATTEMPT_ARGS_FULL = [["-threshold", "60%", "-negate"], ["-threshold", "70%", "-negate"], ["-threshold", "14%"], ["-threshold", "11%"], ["-threshold", "50%", "-negate"]];
const ATTEMPT_ARGS_WIN = [["-threshold", "14%"], ["-threshold", "80%", "-negate"], ["-threshold", "18%"]];
const WINDOW_W = 760, WINDOW_STEP = 160;

// OCRの結果から時刻(JST)を取り出し、UTCのミリ秒で返す。読めなければ null。
export function parseOverlayTimeMs(text, refMs) {
  if (!text) return null;
  const t = String(text).replace(/[Oo]/g, "0").replace(/[Il|]/g, "1");
  const tm = t.match(/(\d{1,2})\s*[:;.]\s*(\d{2})\s*[:;.]\s*(\d{2})/);
  if (!tm) return null;
  const hh = +tm[1], mi = +tm[2], ss = +tm[3];
  if (hh > 23 || mi > 59 || ss > 59) return null;
  const dm = t.match(/(20\d{2})\s*[-\/.]\s*(\d{1,2})\s*[-\/.]\s*(\d{1,2})/);
  if (dm) {
    const mo = +dm[2], dd = +dm[3];
    if (mo < 1 || mo > 12 || dd < 1 || dd > 31) return null;
    return Date.UTC(+dm[1], mo - 1, dd, hh, mi, ss) - 9 * HOUR_MS;
  }
  const j = new Date(refMs + 9 * HOUR_MS);
  const base = Date.UTC(j.getUTCFullYear(), j.getUTCMonth(), j.getUTCDate(), hh, mi, ss) - 9 * HOUR_MS;
  let best = base;
  [-1, 1].forEach(function (k) { const c = base + k * 24 * HOUR_MS; if (Math.abs(c - refMs) < Math.abs(best - refMs)) best = c; });
  return best;
}

// 文字の形の照合で読む(1文字ごとに白黒が入れ替わる表示でも読める)。読めなければ null。
const OSD_H = 80;
async function readByGlyph(im, src, w, refMs) {
  if (w !== 1920) return null;
  const gray = await new Promise(function (resolve, reject) {
    execFile(im, [src, "-crop", w + "x" + OSD_H + "+0+0", "+repage", "-colorspace", "Gray", "-depth", "8", "gray:-"],
      { timeout: 30000, maxBuffer: 4 * 1024 * 1024, encoding: "buffer" }, function (err, out) { if (err) reject(err); else resolve(out); });
  });
  if (gray.length !== w * OSD_H) return null;
  const r = readOsdTime(gray, w, OSD_H);
  if (!r) return null;
  const p2 = function (n) { return String(n).padStart(2, "0"); };
  const ms = parseOverlayTimeMs((r.date || "") + " " + p2(r.hh) + ":" + p2(r.mm) + ":" + p2(r.ss), refMs);
  // osd = 時刻の文字が始まる位置。画面はここを切り抜いて表示する。
  return ms === null ? null : { ms: ms, osd: [r.x, r.y] };
}

function run(cmd, args) {
  return new Promise(function (resolve, reject) {
    execFile(cmd, args, { timeout: 30000, maxBuffer: 4 * 1024 * 1024, env: Object.assign({}, process.env, { OMP_THREAD_LIMIT: "1" }) }, function (err, stdout) {
      if (err) reject(err); else resolve(stdout);
    });
  });
}

let convertCmd = null;
async function imageMagick() {
  if (convertCmd) return convertCmd;
  for (const c of ["magick", "convert"]) {
    try { await run(c, ["-version"]); convertCmd = c; return c; } catch (e) { /* 次を試す */ }
  }
  throw new Error("ImageMagickがありません");
}

async function fetchImage(id) {
  if (process.env.IMGTIME_SOURCE_DIR) return readFile(path.join(process.env.IMGTIME_SOURCE_DIR, id + ".jpg"));
  const ctl = new AbortController();
  const timer = setTimeout(function () { ctl.abort(); }, FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(IMAGE_URL_BASE + id + "/pic000.jpg?_ts=" + Date.now(), { signal: ctl.signal, headers: { "Cache-Control": "no-cache" } });
    if (!res.ok) throw new Error("HTTP " + res.status);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 1000) throw new Error("画像が小さすぎます");
    return buf;
  } finally { clearTimeout(timer); }
}

// 1拠点ぶん: 画像を取り、条件を変えて読み、一致した時刻を返す。
const lastHash = {};   // 拠点ID -> 取得した画像のハッシュ(画像が止まっていないかの判定用)
export async function readSite(id, refMs) {
  const buf = await fetchImage(id);
  lastHash[id] = createHash("sha1").update(buf).digest("hex");
  const dir = path.join(tmpdir(), "imgtime-" + id + "-" + process.pid);
  await mkdir(dir, { recursive: true });
  try {
    const src = path.join(dir, "src.jpg");
    await writeFile(src, buf);
    const im = await imageMagick();
    const size = (await run(im === "magick" ? "magick" : "identify", im === "magick" ? ["identify", "-format", "%w %h", src] : ["-format", "%w %h", src])).trim().split(" ");
    const w = +size[0], h = +size[1];
    try {
      const g = await readByGlyph(im, src, w, refMs);
      if (g !== null) return { ms: g.ms, votes: 3, confirmed: true, method: "glyph", osd: g.osd };
    } catch (e) { /* 照合できないときは従来のOCRで読む */ }
    const stripH = process.env.IMGTIME_STRIP_MODE ? h : Math.max(16, Math.round(h * STRIP_RATIO));
    // 幅が小さい画像(640pxなど)は1920pxまで拡大して読む。1920pxならそのまま(文字の高さは約25〜30px)。
    const scale = w >= 1800 ? 100 : Math.round(1920 / w * 100);
    const votes = {};
    let best = null, bestN = 0;
    const raws = [];
    let near = null;
    // 試す条件の一覧。文字は「白文字+黒縁」と「黒文字+白縁」の両方があり、位置もカメラごとに違うため、
    // まず全幅(明るい/暗い文字)、次に横にずらした範囲を、条件を変えて読む。
    const attempts = [];
    ATTEMPT_ARGS_FULL.forEach(function (a) { attempts.push({ x0: 0, cw: w, args: a, psm: "6" }); });
    for (let x = 0; x + WINDOW_W <= w; x += WINDOW_STEP) ATTEMPT_ARGS_WIN.forEach(function (a) { attempts.push({ x0: x, cw: WINDOW_W, args: a, psm: "7" }); });
    if (w > WINDOW_W) ATTEMPT_ARGS_WIN.forEach(function (a) { attempts.push({ x0: w - WINDOW_W, cw: WINDOW_W, args: a, psm: "7" }); });
    outer:
    for (let ai = 0; ai < attempts.length; ai++) {
      const at = attempts[ai];
      const out = path.join(dir, "a.png");
      let text = "";
      try {
        await run(im, [src, "-crop", at.cw + "x" + stripH + "+" + at.x0 + "+0", "+repage", "-colorspace", "Gray", "-resize", scale + "%"].concat(at.args, ["-bordercolor", "white", "-border", "24", out]));
        text = await run("tesseract", [out, "stdout", "--psm", at.psm, "-c", "tessedit_char_whitelist=0123456789:-/. "]);
      } catch (e) { continue; }
      if (raws.length < 8) raws.push(text.replace(/\s+/g, " ").trim().slice(0, 40));
      const ms = parseOverlayTimeMs(text, refMs);
      if (ms === null) continue;
      votes[ms] = (votes[ms] || 0) + 1;
      if (votes[ms] > bestN) { bestN = votes[ms]; best = ms; }
      // 取得した時刻の前後15分以内に読めたものは、偶然ではまず当たらない(24時間のうち30分)ので、1回でも確定とする。
      // (ずれている画像の警告は、3回一致したときだけ出す)
      if (Math.abs(ms - refMs) <= NEAR_NOW_MS) { near = { ms: ms, votes: votes[ms] }; break outer; }
      if (bestN >= 4) break outer;
    }
    if (near) return { ms: near.ms, votes: Math.max(near.votes, 3), confirmed: true, near: true };
    return best === null ? { ms: null, raws: raws } : { ms: best, votes: bestN, confirmed: bestN >= 3, raws: bestN >= 3 ? undefined : raws };
  } finally { await rm(dir, { recursive: true, force: true }); }
}

async function main() {
  const nowMs = process.env.IMGTIME_NOW_MS ? Number(process.env.IMGTIME_NOW_MS) : Date.now();
  let prev = { sites: {} };
  try { prev = JSON.parse(await readFile(OUT_PATH, "utf8")); } catch (e) { /* 初回 */ }
  const sites = {};
  // 画像が止まっていないかの判定: 前回と同じ画像(ハイビジョンの元データが完全に一致)が続いている時間を数える。
  // 取得できなかった回は、前回の状態を引き継ぐ。
  const prevSites = (prev && prev.sites) || {};
  const withFreeze = function (id, entry, fetchedAt) {
    const pv = prevSites[id] || {};
    if (!entry.osd && pv.osd) entry.osd = pv.osd;   // 読めなかった回は、前回の時刻の位置を引き継ぐ
    const h = lastHash[id];
    // hashSeenMs = その画像を実際に取得して確かめた最後の時刻。取得に失敗した回は更新しない
    // (失敗した回まで「同じ画像が続いている」と数えると、動いているカメラが画像停止に見えてしまうため)。
    if (!h) { if (pv.hash) { entry.hash = pv.hash; entry.sameSinceMs = pv.sameSinceMs; entry.hashSeenMs = typeof pv.hashSeenMs === "number" ? pv.hashSeenMs : pv.readAtMs; } return entry; }
    entry.hash = h;
    entry.sameSinceMs = (pv.hash === h && typeof pv.sameSinceMs === "number") ? pv.sameSinceMs : fetchedAt;
    entry.hashSeenMs = fetchedAt;
    return entry;
  };
  const queue = SITE_IDS.slice();
  const worker = async function () {
    while (queue.length) {
      const id = queue.shift();
      const fetchedAt = process.env.IMGTIME_NOW_MS ? nowMs : Date.now();
      try {
        const r = await readSite(id, fetchedAt);
        if (r && r.ms !== null) { sites[id] = withFreeze(id, { imageMs: r.ms, confirmed: r.confirmed, votes: r.votes, readAtMs: fetchedAt, raws: r.raws, osd: r.osd }, fetchedAt); console.log(id, new Date(r.ms).toISOString(), r.confirmed ? "確定" : "参考(" + r.votes + "票)"); }
        else { sites[id] = withFreeze(id, { imageMs: null, readAtMs: fetchedAt, raws: r && r.raws }, fetchedAt); console.log(id, "読み取れませんでした", JSON.stringify(r && r.raws)); }
      } catch (e) {
        // 取得できなかった拠点は「取得できず」にする(古い時刻を現在のものと誤解させないため)
        sites[id] = withFreeze(id, { imageMs: null, readAtMs: fetchedAt, error: String(e && e.message || e).slice(0, 80) }, fetchedAt);
        console.log(id, "取得できませんでした:", sites[id].error);
      }
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
  await mkdir(path.dirname(OUT_PATH), { recursive: true });
  await writeFile(OUT_PATH, JSON.stringify({ generatedAt: new Date(nowMs).toISOString(), generatedAtMs: nowMs, sites }, null, 1) + "\n", "utf8");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(function (e) { console.error(e); process.exit(0); });   // 失敗しても全体の取得は止めない
}
