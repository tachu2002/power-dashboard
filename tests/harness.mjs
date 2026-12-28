// テスト共通の土台。
//  - Playwrightのブラウザ起動
//  - 外部への通信をすべてモックしたページの生成(ネットワークに依存せず再現性を保つ)
//  - フィクスチャ生成(中継サーバーの電源CSV / Open-Meteoの1時間データ / 画像マニフェスト)
//  - 合否カウントとレポート
import { chromium } from "playwright";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startServer, PORT } from "./server.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/* 時刻をずらして試す(任意)。TEST_CLOCK_OFFSET_H=6 のように指定すると、テスト側(フィクスチャの時刻)と
   ページ側(Date.now / new Date())の「今」を同じだけずらす。時刻によって結果が変わる不具合
   (0時またぎ・夜/昼・差し込んだ点と元の点の重なり)を、実行する時間帯に頼らず確かめるため。
   指定しなければ何も変えない。 */
export const CLOCK_OFFSET_MS = Number(process.env.TEST_CLOCK_OFFSET_H || 0) * 3600000;
if (CLOCK_OFFSET_MS) {
  // Date.now() も new Date()(引数なし) も同じだけずらす(poll.mjs は new Date() で生成時刻を書く)
  const RealDate = Date;
  class ShiftedDate extends RealDate {
    constructor(...a) { if (a.length) super(...a); else super(RealDate.now() + CLOCK_OFFSET_MS); }
    static now() { return RealDate.now() + CLOCK_OFFSET_MS; }
  }
  globalThis.Date = ShiftedDate;
}
export const BASE = "http://127.0.0.1:" + PORT;

const fakeLeafletJs = fs.readFileSync(path.join(__dirname, "fake-leaflet.js"), "utf8");
// 1x1のJPEG(画像取得の成功を模す)
const TINY_JPEG = Buffer.from(
  "/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==",
  "base64"
);

/* ---------------- フィクスチャ ---------------- */

// 中継サーバー(mini.lhlab-vps.net)が公開している電源CSVと同じ形式のデータ。
export const POWER_CSV_HEADER =
  "timestamp,id,name,source,status,detail,age_s,pv_mv,pv_ma,pv_w,bat_mv,bat_charge_ma," +
  "bat_discharge_ma,bat_net_ma,ld1_ma,ld2_ma,ld3_ma,load_w,gen_wh_today,load_wh_today";

// 既定の拠点セット(中継サーバー側の実際の表記に合わせる)。
// 「開発室」「宗光寺」はダッシュボードに存在しない拠点で、無視されることの確認用。
export const DEFAULT_POWER_NAMES = [
  ["中郷第１樋管", 12700], ["祇園大橋", 12500], ["うるおい広場", 12100],
  ["白滝公園", 11600], ["こも池", 12600], ["竹倉用水路", 12300],
  ["ほたるの里", 12000], ["北沢アンダー", 12100], ["多呂樋管", 12100],
  ["開発室", 13400], ["宗光寺", 11700]
];

export function buildPowerCsv(opts) {
  opts = opts || {};
  const now = opts.nowMs || Date.now();
  const count = opts.count || 30;
  const stepMs = opts.stepMs || 10 * 60 * 1000;
  const names = opts.names || DEFAULT_POWER_NAMES;
  const endOffsetMs = opts.endOffsetMs || 0;
  const lines = [POWER_CSV_HEADER];
  for (let i = count - 1; i >= 0; i--) {
    const t = new Date(now - endOffsetMs - i * stepMs).toISOString();
    names.forEach(([name, batMv], idx) => {
      const pvW = (1 + idx * 0.5 + (count - i) * 0.01).toFixed(3);
      lines.push([t, idx, name, "solar", "ok", "", 120, 18500, 600, pvW, batMv,
        700, 100, 600, 90, 5, 500, "10.4", "0.0", "0.0"].join(","));
    });
  }
  return lines.join("\n") + "\n";
}

// Open-Meteoの1時間ごとデータ(過去48時間 + 未来36時間)。
// 日射量はテスト実行時刻に依存しないよう、現在時刻からの相対時間で山形に生成する
// (実行が夜間だと過去の日射量が全て0になり、発電の回帰が成立しなくなるため)。
export function buildHourly(opts) {
  opts = opts || {};
  const now = opts.nowMs || Date.now();
  const time = [], precipitation = [], shortwave_radiation = [], temperature_2m = [], cloud_cover = [];
  const p2 = (n) => String(n).padStart(2, "0");
  for (let h = -48; h <= 36; h++) {
    const jst = new Date(now + h * 3600000 + 9 * 3600000);
    time.push(`${jst.getUTCFullYear()}-${p2(jst.getUTCMonth() + 1)}-${p2(jst.getUTCDate())}T${p2(jst.getUTCHours())}:00`);
    precipitation.push(opts.rain === false ? 0 : (h >= 2 && h <= 5 ? 3.0 : 0));
    if (opts.realisticSun) {
      // 日中は正午を頂点の山、夜は nightRad(既定0)。
      // 発電係数は「実測の発電W × 予報日射」の回帰で求めるため、夜だけのデータでは引けない。
      // 実行時刻に関係なく係数が引けるようにしたいテストでは nightRad に小さい値を入れる。
      const jh = jst.getUTCHours();
      const peak = opts.peakRad ?? 700;
      const night = opts.nightRad ?? 0;
      shortwave_radiation.push(jh >= 6 && jh <= 17
        ? Math.max(night, Math.round(peak * Math.cos((jh - 12) / 6 * Math.PI / 2))) : night);
    } else {
      shortwave_radiation.push(Math.max(20, 500 - Math.abs(((h % 24) + 24) % 24 - 12) * 40));
    }
    temperature_2m.push(25 + (h % 5));
    cloud_cover.push(40);
  }
  return { time, precipitation, shortwave_radiation, temperature_2m, cloud_cover };
}

export function buildImageManifest(opts) {
  opts = opts || {};
  const now = opts.nowMs || Date.now();
  const siteIds = opts.siteIds || ["cam02", "cam03"];
  const count = opts.count || 5;
  const stepMs = opts.stepMs || 30 * 60 * 1000;
  const sites = {};
  siteIds.forEach((id) => {
    sites[id] = {
      name: id,
      files: Array.from({ length: count }, (_, i) => ({
        ts: new Date(now - (count - i) * stepMs).toISOString(),
        file: "data/images/" + id + "/f" + i + ".jpg"
      }))
    };
  });
  return { generatedAt: new Date(now).toISOString(), retentionDays: 2, sites };
}

/* ---------------- ブラウザ ---------------- */

let browser = null;
let server = null;

export async function setup() {
  if (!server) server = await startServer();
  if (!browser) browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
  return { browser, server };
}

export async function teardown() {
  if (browser) { await browser.close(); browser = null; }
  if (server) { await new Promise((r) => server.close(r)); server = null; }
}

// 外部通信をすべてモックしたページを返す。opts で個別に差し替えられる。
export async function newPage(viewport, opts) {
  opts = opts || {};
  const page = await browser.newPage({ viewport: viewport || { width: 1400, height: 1000 } });
  if (CLOCK_OFFSET_MS) {
    await page.addInitScript((off) => {
      const RealDate = Date;
      function FakeDate(...a) {
        if (!(this instanceof FakeDate)) return new RealDate(RealDate.now() + off).toString();
        return a.length ? new RealDate(...a) : new RealDate(RealDate.now() + off);
      }
      FakeDate.prototype = RealDate.prototype;
      FakeDate.now = () => RealDate.now() + off;
      FakeDate.UTC = RealDate.UTC;
      FakeDate.parse = RealDate.parse;
      window.Date = FakeDate;
    }, CLOCK_OFFSET_MS);
  }
  const errMsgs = [];
  page.on("pageerror", (err) => { errMsgs.push(err.message); console.log("PAGE EXCEPTION:", err.message); });
  page.errMsgs = () => errMsgs;

  const nowMs = opts.nowMs || Date.now();

  await page.route("**/leaflet*.js", (r) => r.fulfill({ contentType: "application/javascript", body: fakeLeafletJs }));
  await page.route("**/leaflet*.css", (r) => r.fulfill({ contentType: "text/css", body: "" }));
  await page.route("**/jszip*.js", (r) => r.abort());
  await page.route("**/*.tile.openstreetmap.org/**", (r) => r.fulfill({ contentType: "image/png", body: TINY_JPEG }));

  // matsuhisa.info 系(水位・画像・旧PV/BAT)
  await page.route("**/matsuhisa.info/**/test.cgi", (r) => r.fulfill({
    contentType: "text/html",
    headers: { "Access-Control-Allow-Origin": "*" },
    body: opts.matsuhisaBody ||
      'PV=13200mV BAT=12600mV Measure Time=2026-09-19 20:00:00 Distance=120.5cm <img src="pic.jpg">'
  }));
  await page.route("**/pic.jpg*", (r) => r.fulfill({ contentType: "image/jpeg", body: TINY_JPEG }));
  await page.route("**/mishima-waterdx.com/**", (r) => r.fulfill({ contentType: "image/jpeg", body: TINY_JPEG }));

  // 国交省「川の防災情報」(水位)。swstg は stgHght を返す必要があるため先に汎用→後で個別に上書き。
  await page.route("**/www.river.go.jp/kawabou/file/files/tmlist/**", (r) => r.fulfill({
    contentType: "application/json",
    body: JSON.stringify({ obsValue: { stg: 9.99, obsTime: new Date(nowMs).toISOString() } })
  }));
  await page.route("**/www.river.go.jp/kawabou/file/files/tmlist/swstg/**", (r) => r.fulfill({
    contentType: "application/json",
    body: JSON.stringify({
      obsValue: { stg: 26.29, stgHght: -1.27, obsTime: new Date(nowMs).toISOString(), tmObsTime: new Date(nowMs).toISOString() }
    })
  }));

  // カメラ(国交省・静岡県)
  await page.route("**/cam.river.go.jp/cam/now/*.json", (r) => r.fulfill({
    contentType: "application/json", body: JSON.stringify({ get_time: new Date(nowMs).toISOString() })
  }));
  await page.route("**/cam.river.go.jp/cam/**/*.jpg*", (r) => r.fulfill({ contentType: "image/jpeg", body: TINY_JPEG }));
  await page.route("**/www.cam.shizuoka4.jp/cam/*.json*", (r) => r.fulfill({
    contentType: "application/json", body: JSON.stringify({ obsdate: "2026/09/19 20:04" })
  }));
  await page.route("**/www.cam.shizuoka4.jp/**/*.jpg*", (r) => r.fulfill({ contentType: "image/jpeg", body: TINY_JPEG }));

  await page.route("**/hitscounter.dev/**", (r) => r.fulfill({ contentType: "image/svg+xml", body: "<svg></svg>" }));

  // 気象庁ナウキャスト
  const jmaNow = new Date(Math.floor(nowMs / 300000) * 300000);
  const jmaStr = (d) => {
    const p2 = (n) => String(n).padStart(2, "0");
    return String(d.getUTCFullYear()) + p2(d.getUTCMonth() + 1) + p2(d.getUTCDate()) +
      p2(d.getUTCHours()) + p2(d.getUTCMinutes()) + "00";
  };
  // ナウキャストのタイル画像。targetTimes_*.json と同じ配下にあるため、
  // より限定的な targetTimes のルートを後に登録して優先させる(Playwrightのルートは後勝ち)。
  await page.route("**/jmatile/data/nowc/**", (r) => r.fulfill({ contentType: "image/png", body: TINY_JPEG }));

  await page.route("**/targetTimes_N1.json*", (r) => r.fulfill({
    contentType: "application/json",
    headers: { "Access-Control-Allow-Origin": "*" },
    body: JSON.stringify(opts.nowcastN1 || [{ basetime: jmaStr(jmaNow), validtime: jmaStr(jmaNow), elements: ["hrpns"] }])
  }));
  await page.route("**/targetTimes_N2.json*", (r) => {
    if (opts.nowcastN2) return r.fulfill({ contentType: "application/json", headers: { "Access-Control-Allow-Origin": "*" }, body: JSON.stringify(opts.nowcastN2) });
    const frames = [];
    for (let i = 1; i <= 12; i++) {
      frames.push({ basetime: jmaStr(jmaNow), validtime: jmaStr(new Date(jmaNow.getTime() + i * 300000)), elements: ["hrpns"] });
    }
    r.fulfill({ contentType: "application/json", headers: { "Access-Control-Allow-Origin": "*" }, body: JSON.stringify(frames) });
  });

  // 気象庁の週間予報(既定は未取得=404)
  await page.route("**/www.jma.go.jp/bosai/forecast/**", (r) => opts.jmaForecast
    ? r.fulfill({ contentType: "application/json", headers: { "Access-Control-Allow-Origin": "*" }, body: JSON.stringify(opts.jmaForecast) })
    : r.fulfill({ status: 404, headers: { "Access-Control-Allow-Origin": "*" }, body: "not found" }));

  // Open-Meteo(4日間天気 + 1時間ごとの実績/予報)
  await page.route("**/api.open-meteo.com/**", (r) => {
    if (opts.openMeteoStatus && opts.openMeteoStatus !== 200) {
      return r.fulfill({ status: opts.openMeteoStatus, body: "error" });
    }
    r.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        daily: {
          time: ["2026-09-18", "2026-09-19", "2026-09-20", "2026-09-21"],
          weathercode: [1, 61, 0, 3],
          temperature_2m_max: [30.5, 27.2, 33.1, 29.4],
          temperature_2m_min: [23.1, 22.5, 24.0, 23.8],
          precipitation_sum: [0, 12.4, 0, 1.2]
        },
        hourly: opts.hourly || buildHourly({ nowMs })
      })
    });
  });

  // 中継サーバーの電源CSV
  await page.route("**/mini.lhlab-vps.net/power/logs/**", (r) => {
    if (opts.powerCsvStatus && opts.powerCsvStatus !== 200) {
      return r.fulfill({ status: opts.powerCsvStatus, body: "not found" });
    }
    if (opts.powerCsvHandler) return opts.powerCsvHandler(r);
    r.fulfill({
      contentType: "text/csv",
      headers: { "Access-Control-Allow-Origin": "*" },
      body: opts.powerCsv || buildPowerCsv({ nowMs })
    });
  });

  // サーバー保存データ(既定は未作成=404)
  await page.route("**/data/recent.csv*", (r) => opts.recentCsv
    ? r.fulfill({ contentType: "text/csv", body: opts.recentCsv })
    : r.fulfill({ status: 404, body: "not found" }));
  await page.route("**/data/recent_water.csv*", (r) => opts.recentWaterCsv
    ? r.fulfill({ contentType: "text/csv", body: opts.recentWaterCsv })
    : r.fulfill({ status: 404, body: "not found" }));
  await page.route("**/data/images/manifest.json*", (r) => {
    if (opts.manifestStatus && opts.manifestStatus !== 200) return r.fulfill({ status: opts.manifestStatus, body: "not found" });
    r.fulfill({ contentType: "application/json", body: JSON.stringify(opts.manifest || buildImageManifest({ nowMs })) });
  });
  await page.route("**/data/images/*/*.jpg*", (r) => r.fulfill({ contentType: "image/jpeg", body: TINY_JPEG }));
  // サーバー側が保存した最新値と雨量(ブラウザから取得できない取得元の退避先)。既定は未作成=404。
  await page.route("**/data/latest.json*", (r) => opts.serverLatest
    ? r.fulfill({ contentType: "application/json", body: JSON.stringify(opts.serverLatest) })
    : r.fulfill({ status: 404, body: "not found" }));
  await page.route("**/data/rainfall.json*", (r) => opts.serverRainfall
    ? r.fulfill({ contentType: "application/json", body: JSON.stringify(opts.serverRainfall) })
    : r.fulfill({ status: 404, body: "not found" }));
  await page.route("**/data/battery_health.json*", (r) => opts.batteryHealth
    ? r.fulfill({ contentType: "application/json", body: JSON.stringify(opts.batteryHealth) })
    : r.fulfill({ status: 404, body: "not found" }));
  await page.route("**/data/power_daily.json*", (r) => opts.powerDaily
    ? r.fulfill({ contentType: "application/json", body: JSON.stringify(opts.powerDaily) })
    : r.fulfill({ status: 404, body: "not found" }));

  // r.jina.ai プロキシ。URLの中に本来の取得先(例: mini.lhlab-vps.net/power/logs/...)を含むため、
  // 他のルートより後に登録して最優先にする(Playwrightのルートは後勝ち)。
  await page.route("**/r.jina.ai/**", (r) => r.fulfill({
    contentType: "text/plain",
    headers: { "Access-Control-Allow-Origin": "*" },
    body: opts.jinaBody || 'Markdown Content:\n{"obsdate":"2026\\/09\\/19 20:04"}'
  }));


  return page;
}

// data/latest.json 相当(サーバー側が10分ごとに保存している各拠点の最新値)
export function buildServerLatest(opts = {}) {
  const nowMs = opts.nowMs || Date.now();
  const ageMs = opts.ageMs != null ? opts.ageMs : 4 * 60 * 1000;
  const at = new Date(nowMs - ageMs).toISOString();
  const sites = {};
  Object.entries(opts.water || { kw05: -1.11 }).forEach(([id, waterLevelM]) => {
    sites[id] = {
      pv: null, bat: null, measureTime: "2026-09-21 09:00:00", waterLevelM,
      via: "サーバー(国交省 川の防災情報)", lastSuccessAt: at, lastFetchAt: at, lastFetchOk: true, lastError: null
    };
  });
  return { generatedAt: at, sites };
}

// data/rainfall.json 相当(10分雨量)
export function buildServerRainfall(opts = {}) {
  const nowMs = opts.nowMs || Date.now();
  const count = opts.count || 6;
  const values = [];
  for (let i = count - 1; i >= 0; i--) {
    values.push({ obsTime: new Date(nowMs - i * 10 * 60 * 1000).toISOString(), rn10m: opts.rn10m != null ? opts.rn10m : 1.5 });
  }
  return { generatedAt: new Date(nowMs).toISOString(), obsCd13: "0563300100034", stationName: "三島", values };
}

// data/battery_health.json 相当(バッテリーの持ち = 無日射で何時間もつか)。
// opts.sites は { 拠点ID: {capacityAh, nightA, socPct, mains, fitR} }。
// enduranceH は容量・残量・電流から自動で計算する(サーバー側と同じ式)。
export function buildBatteryHealth(opts = {}) {
  const reserve = opts.reserveSocPct ?? 20;
  // 下限電圧は拠点ごとに違う(北沢cam03=9.5V / 梅名2号cam09=10.5V / 既定=11.5V)。
  // 持ち時間はその下限までで測るため、同じ容量でも拠点で変わる。
  const spec = opts.sites || {
    cam11: { capacityAh: 50, nightA: 1.00, socPct: 80 },   // 下限11.5V → 35h(既定色)
    cam03: { capacityAh: 50, nightA: 0.96, socPct: 30 },   // 下限 9.5V → 22h(注意)
    cam09: { capacityAh: 15, nightA: 1.60, socPct: 50 },   // 下限10.5V → 5.6h(危険)
    cam41: { capacityAh: 14, nightA: 0.07, socPct: 86 },   // 下限11.5V → 6.4日(良好)
    cam12: { mains: true, v0: 13.45 },                     // 常時電源
    cam13: { fitR: 0.41 }                                  // 測定中(日数不足)
  };
  const sites = {};
  Object.entries(spec).forEach(([id, s]) => {
    const cap = s.capacityAh ?? null, a = s.nightA ?? null, soc = s.socPct ?? null;
    const usable = (cap != null && soc != null) ? cap * Math.max(0, soc - reserve) / 100 : null;
    const hours = (usable != null && a) ? Math.round(usable / a * 10) / 10 : null;
    // 健全性の一覧が使う日ごとの最低電圧。spec.deep / spec.deepPrev で
    // 「直近30日」「その前30日」に深放電(11.8V未満)の日を何日入れるか指定する。
    let vminDays = s.vminDays ?? null;
    if (!vminDays && (s.deep != null || s.deepPrev != null)) {
      const base = s.vmin ?? 12.1;
      vminDays = [];
      for (let i = 0; i < 60; i++) {
        const inRecent = i >= 30;
        const idxInWin = inRecent ? i - 30 : i;
        const want = inRecent ? (s.deep ?? 0) : (s.deepPrev ?? 0);
        vminDays.push(idxInWin < want ? 11.5 : base);
      }
    }
    sites[id] = {
      days: s.days ?? 28, mains: !!s.mains,
      v0: s.v0 ?? (soc != null ? 12.4 : null), socPct: soc,
      nightA: a, vmin: s.vmin ?? 12.1,
      capacityAh: cap, fitR: s.fitR ?? (cap != null ? 0.93 : null),
      whPerV: cap != null ? Math.round(cap * 12.4 / 1.34) : null,
      usableAh: usable != null ? Math.round(usable * 100) / 100 : null,
      enduranceH: s.mains ? null : hours,
      // ---- 健全性の一覧で使う列 ----
      capacityNowAh: s.capacityNowAh ?? cap,
      capacityInitialAh: s.capacityInitialAh ?? null,
      degradePct: s.degradePct ?? ((s.capacityInitialAh && cap) ? Math.round(cap / s.capacityInitialAh * 100) : null),
      spanDays: s.spanDays ?? (s.days ?? 28),
      genWhPerDay: s.genWhPerDay ?? null, loadWhPerDay: s.loadWhPerDay ?? null,
      pvPeakNowW: s.pvPeakNowW ?? null, pvPeakInitialW: s.pvPeakInitialW ?? null,
      vminFrom: vminDays ? "2026-08-01" : null, vminDays: vminDays,
      // 交換の検出と定格比、夜間実測のへたり具合
      swaps: s.lastSwapAt ? [s.lastSwapAt] : [], lastSwapAt: s.lastSwapAt ?? null,
      capAfterSwap: !!s.lastSwapAt, capDaysAfterSwap: s.capDaysAfterSwap ?? (s.lastSwapAt ? 17 : null),
      ratedAh: s.ratedAh ?? (cap != null ? (cap > 32 ? 50 : 20) : null),
      sohPct: s.sohPct ?? (cap != null ? Math.round(cap / (s.ratedAh ?? (cap > 32 ? 50 : 20)) * 100) : null),
      mvPerAhNow: s.mvPerAhNow ?? null, mvPerAhPrev: s.mvPerAhPrev ?? null,
      nightNights: s.nightNights ?? (s.mvPerAhNow != null ? 18 : null),
      // 劣化スコア(scripts/poll.mjs の attachDegradation が書き出す形)。指定したときだけ持たせる
      ...(s.degrade ? { degrade: s.degrade } : {})
    };
  });
  return {
    generatedAt: new Date(opts.nowMs || Date.now()).toISOString(),
    method: "endurance", reserveSocPct: reserve, nightEndHourJst: 4,
    days: opts.days ?? 28, capWindowDays: 35, tempRefC: 25, tempCoefPerC: 0.006,
    longTermFrom: opts.longTermFrom ?? null, longTermTo: opts.longTermTo ?? null,
    sites
  };
}

// ダッシュボードの初期化完了(デバッグフックの公開)を待つ
export async function openDashboard(page, waitFor) {
  await page.goto(BASE + "/index.html", { waitUntil: "load" });
  await page.waitForFunction(() => !!window.__dashboardDebug, { timeout: 15000 });
  if (waitFor) await page.waitForFunction(waitFor, { timeout: 15000 });
  return page;
}

/* ---------------- 合否 ---------------- */

export function createReporter(suiteName) {
  let pass = 0, fail = 0;
  return {
    check(label, cond, extra) {
      if (cond) { pass++; console.log("PASS:", label); }
      else { fail++; console.log("FAIL:", label, extra !== undefined ? JSON.stringify(extra) : ""); }
    },
    finish() {
      console.log(`\n==== ${suiteName}: ${pass} passed, ${fail} failed ====`);
      return { pass, fail };
    },
    get counts() { return { pass, fail }; }
  };
}

// data/power_daily.json 相当。opts.today は { 拠点ID: { v0, balWh, nightA } }。
// 当日ぶん(0時の電圧と、そこからの収支Wh)だけあれば現在の残量が出せる。
export function buildPowerDaily(opts = {}) {
  const now = opts.nowMs || Date.now();
  const p2 = (n) => String(n).padStart(2, "0");
  const keyOf = (ms) => { const x = new Date(ms + 9 * 3600000);
    return `${x.getUTCFullYear()}-${p2(x.getUTCMonth() + 1)}-${p2(x.getUTCDate())}`; };
  const key = keyOf(now);
  const days = {};
  days[key] = {};
  // opts.history 夜ぶん、同じ値の過去日も作る(夜間降下の中央値を取るテスト用)
  for (let back = 1; back <= (opts.history || 0); back++) {
    const k = keyOf(now - back * 86400000);
    days[k] = {};
    Object.entries(opts.today || {}).forEach(([id, v]) => {
      days[k][id] = { v0: v.v0 ?? 12.4, balWh: v.balWh ?? 0, nightA: v.nightA ?? null,
        nightVPerH: v.nightVPerH ?? null, vmin: v.vmin ?? 12.1 };
    });
  }
  Object.entries(opts.today || {}).forEach(([id, v]) => {
    days[key][id] = { v0: v.v0 ?? 12.4, balWh: v.balWh ?? 0, nightA: v.nightA ?? null,
      nightVPerH: v.nightVPerH ?? null, vmin: v.vmin ?? 12.1 };
  });
  return { generatedAt: new Date(now).toISOString(), days };
}
