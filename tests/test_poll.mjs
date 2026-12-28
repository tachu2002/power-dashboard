// サーバー側取得スクリプト(scripts/poll.mjs)の単体テスト。
//
// poll.mjs は読み込まれた時点で main() を実行し、スクリプトの1つ上の階層の data/ へ
// 書き込むため、リポジトリの data/ を汚さないよう一時ディレクトリへ複製して実行する。
// 外部通信は globalThis.fetch を差し替えて再現する。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { createReporter } from "./harness.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.join(__dirname, "..");
// テスト開始時点の data/ の中身(ファイル名・大きさ・更新時刻)。本番の複製(clone)には data/ があるので、
// 「data/ が無いこと」ではなく「テストの前後で data/ が変わっていないこと」を確かめる。
function dataDirStamp() {
  const dir = path.join(REPO_ROOT, "data");
  if (!fs.existsSync(dir)) return "(none)";
  const out = [];
  (function walk(d) {
    fs.readdirSync(d, { withFileTypes: true }).forEach((e) => {
      const f = path.join(d, e.name);
      if (e.isDirectory()) walk(f); else { const st = fs.statSync(f); out.push(path.relative(dir, f) + ":" + st.size + ":" + st.mtimeMs); }
    });
  })(dir);
  return out.sort().join("|");
}
const DATA_STAMP_BEFORE = dataDirStamp();

const TINY_JPEG = Buffer.from(
  "/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==",
  "base64"
);

const POWER_CSV_HEADER =
  "timestamp,id,name,source,status,detail,age_s,pv_mv,pv_ma,pv_w,bat_mv,bat_charge_ma," +
  "bat_discharge_ma,bat_net_ma,ld1_ma,ld2_ma,ld3_ma,load_w,gen_wh_today,load_wh_today";

function powerCsv(rows) {
  const d = (v, dflt) => (v === undefined ? dflt : v);
  return [POWER_CSV_HEADER].concat(rows.map((x) =>
    [x.ts, 0, x.name, "solar", "ok", "", 120, 18500, 600, x.pvW, x.batMv,
      d(x.chgMa, 700), d(x.disMa, 100), 600, 90, 5, 500,
      d(x.loadW, "10.4"), d(x.genWh, "0.0"), d(x.useWh, "0.0")].join(","))).join("\n") + "\n";
}

// 一時ディレクトリへ scripts/poll.mjs を複製する(data/ はその隣に作られる)
function makeSandbox(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "poll-" + tag + "-"));
  fs.mkdirSync(path.join(dir, "scripts"));
  fs.copyFileSync(path.join(REPO_ROOT, "scripts", "poll.mjs"), path.join(dir, "scripts", "poll.mjs"));
  return dir;
}

// fetch を差し替えて poll.mjs を1回実行する。cacheBust でモジュールキャッシュを避ける。
async function runPoll(sandbox, handler, cacheBust) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, opts) => {
    const u = String(url);
    calls.push(u);
    const res = handler(u, opts);
    if (!res) return { ok: false, status: 404, text: async () => "", json: async () => ({}), arrayBuffer: async () => new ArrayBuffer(0) };
    return Object.assign({
      ok: true, status: 200,
      text: async () => "", json: async () => ({}),
      arrayBuffer: async () => new ArrayBuffer(0)
    }, res);
  };
  try {
    const mod = await import(pathToFileURL(path.join(sandbox, "scripts", "poll.mjs")).href + "?v=" + cacheBust);
    await mod.runPromise;
    return { mod, calls };
  } finally {
    globalThis.fetch = original;
  }
}

// 実データと同じ「オフセット無しの日本時間」表記("2026/09/21 11:50")にする
function jstStamp(ms) {
  const d = new Date(ms + 9 * 3600000);
  const p2 = (n) => String(n).padStart(2, "0");
  return d.getUTCFullYear() + "/" + p2(d.getUTCMonth() + 1) + "/" + p2(d.getUTCDate()) +
    " " + p2(d.getUTCHours()) + ":" + p2(d.getUTCMinutes());
}

function readCsv(sandbox, name) {
  const p = path.join(sandbox, "data", name);
  if (!fs.existsSync(p)) return null;
  return fs.readFileSync(p, "utf8").split(/\r?\n/).filter((l) => l.trim().length);
}

export async function run() {
  const r = createReporter("test_poll");
  const now = Date.now();

  /* ============ 1回目: 全拠点の取得と各ファイルの生成 ============ */
  const sandbox = makeSandbox("basic");
  const relayRows = [
    { ts: new Date(now - 20 * 60000).toISOString(), name: "中郷第１樋管", pvW: "12.500", batMv: 12700 },
    { ts: new Date(now - 10 * 60000).toISOString(), name: "中郷第１樋管", pvW: "9.250", batMv: 12650 },
    { ts: new Date(now - 10 * 60000).toISOString(), name: "白滝公園", pvW: "3.750", batMv: 11600 },
    { ts: new Date(now - 10 * 60000).toISOString(), name: "開発室", pvW: "1.000", batMv: 13400 }
  ];
  const jpegBody = () => ({
    arrayBuffer: async () => TINY_JPEG.buffer.slice(TINY_JPEG.byteOffset, TINY_JPEG.byteOffset + TINY_JPEG.byteLength)
  });
  const handler = (u) => {
    // 画像は拡張子で先に判定する(matsuhisa配下のpic.jpgなども画像として返すため)
    if (/\.jpg(\?|$)/i.test(u)) return jpegBody();
    if (u.includes("mini.lhlab-vps.net/power/logs/")) return { text: async () => powerCsv(relayRows) };
    if (u.includes("matsuhisa.info")) {
      return { text: async () => 'PV=18500mV BAT=12600mV Measure Time=2026-09-19 20:00:00 Distance=120.5cm <img src="pic.jpg">' };
    }
    if (u.includes("www.river.go.jp") && u.includes("/tmlist/rn/")) {
      // 雨量計(10分雨量)。min10Valuesに過去の並び、obsValueに最新が入る実データの形に合わせる。
      // 観測時刻は実データと同じく「オフセット無しの日本時間」で返す(UTCで動く実行環境で
      // そのまま new Date() すると9時間ずれるため、そこも含めて検証する)。
      return { json: async () => ({
        min10Values: [
          { obsTime: jstStamp(now - 30 * 60000), rn10m: 0 },
          { obsTime: jstStamp(now - 20 * 60000), rn10m: 1.5 }
        ],
        obsValue: { obsTime: jstStamp(now - 10 * 60000), rn10m: 2.5 }
      }) };
    }
    if (u.includes("www.river.go.jp") && u.includes("swstg")) {
      return { json: async () => ({ obsValue: { stg: 26.29, stgHght: -1.27, obsTime: "2026-09-19T20:00:00+09:00" } }) };
    }
    if (u.includes("www.river.go.jp")) {
      return { json: async () => ({ obsValue: { stg: 9.99, obsTime: "2026-09-19T20:00:00+09:00" } }) };
    }
    if (u.includes("cam.shizuoka4.jp") && u.includes(".json")) {
      return { text: async () => '{"obsdate":"2026\\/09\\/19 20:04"}' };
    }
    return { text: async () => "" };
  };
  const first = await runPoll(sandbox, handler, "1");
  const calls1 = first.calls;

  const constants = {
    retention: first.mod.IMAGE_RETENTION_DAYS,
    sites: first.mod.SITES.length,
    kawabouWater: first.mod.KAWABOU_WATER_SITES.length,
    kawabouCamera: first.mod.KAWABOU_CAMERA_SITES.length,
    waterWindow: first.mod.WATER_RECENT_WINDOW_MS
  };
  r.check("s1-a 画像の保持期間が2日", constants.retention === 2, constants.retention);
  r.check("s1-b データ取得対象は38拠点(matsuhisa27 + 川の防災情報11)", constants.sites === 38, constants.sites);
  r.check("s1-c 画像専用拠点が8拠点", constants.kawabouCamera === 8, constants.kawabouCamera);
  r.check("s1-d 水位の保存期間は30日", constants.waterWindow === 30 * 24 * 60 * 60 * 1000, constants.waterWindow);

  const history = readCsv(sandbox, "history.csv");
  const recent = readCsv(sandbox, "recent.csv");
  const water = readCsv(sandbox, "recent_water.csv");
  const latest = JSON.parse(fs.readFileSync(path.join(sandbox, "data", "latest.json"), "utf8"));

  r.check("s2-a history.csvが作られる", !!history, history && history.length);
  r.check("s2-b recent.csvのヘッダーがPV(W)表記",
    recent[0] === "拠点,取得時刻,機器の計測時刻,PV(W),BAT(V),水位(m),取得方法", recent[0]);
  r.check("s2-c 38拠点ぶんの行が書かれる",
    recent.filter((l) => l.includes("サーバー(直接取得)") || l.includes("川の防災情報")).length === 38,
    recent.length);
  r.check("s2-d 中継サーバーの新規行(既知の3行)が追記される",
    recent.filter((l) => l.includes("mini.lhlab-vps.net")).length === 3,
    recent.filter((l) => l.includes("mini.lhlab-vps.net")));
  r.check("s2-e 中継サーバーにしか無い拠点(開発室)は書かれない",
    !recent.some((l) => l.includes("開発室")), recent.slice(-5));

  const relayLine = recent.find((l) => l.includes("mini.lhlab-vps.net") && l.startsWith("cam42,"));
  r.check("s2-f 白滝公園は桜川(cam42)として記録される", !!relayLine, relayLine);
  r.check("s2-g 中継サーバー行のPV列は電力(W)", relayLine && relayLine.split(",")[3] === "3.750", relayLine);
  r.check("s2-h 中継サーバー行のBAT列はV換算", relayLine && relayLine.split(",")[4] === "11.600", relayLine);
  r.check("s2-i 中継サーバー行には水位が入らない", relayLine && relayLine.split(",")[5] === "", relayLine);

  const matsuLine = recent.find((l) => l.startsWith("cam02,") && l.includes("サーバー(直接取得)"));
  r.check("s3-a matsuhisa由来の行のPV列は空(電圧を電力列へ混ぜない)",
    matsuLine && matsuLine.split(",")[3] === "", matsuLine);
  r.check("s3-b matsuhisa由来の行にBATが入る", matsuLine && matsuLine.split(",")[4] === "12.600", matsuLine);
  r.check("s3-c matsuhisa由来の行に水位が入る", matsuLine && /^\d/.test(matsuLine.split(",")[5]), matsuLine);

  r.check("s4-a recent_water.csvは水位のある行のみ",
    water.slice(1).every((l) => l.split(",")[5] !== ""), water.slice(1, 3));
  r.check("s4-b 電源のみの行は水位ファイルに入らない",
    !water.some((l) => l.includes("mini.lhlab-vps.net")), water.length);
  r.check("s4-c 水位を持つ拠点の行数が一致",
    water.length - 1 === recent.slice(1).filter((l) => l.split(",")[5] !== "").length, water.length);

  r.check("s5-a latest.jsonに全拠点が入る", Object.keys(latest.sites).length === 38, Object.keys(latest.sites).length);
  r.check("s5-b 中継サーバーの値がlatestへ反映される",
    latest.sites.cam02.pv === 9.25 && latest.sites.cam42.pv === 3.75,
    { cam02: latest.sites.cam02.pv, cam42: latest.sites.cam42.pv });
  r.check("s5-c 取り込み済みの最終時刻が記録される", !!latest.powerRelay.lastTs, latest.powerRelay);
  r.check("s5-d 拠点ごとに取得成否が記録される", latest.sites.cam02.lastFetchOk === true, latest.sites.cam02);

  const manifest = JSON.parse(fs.readFileSync(path.join(sandbox, "data", "images", "manifest.json"), "utf8"));
  r.check("s6-a 画像マニフェストが作られる", !!manifest.sites, Object.keys(manifest.sites).length);
  r.check("s6-b マニフェストの保持日数が2日", manifest.retentionDays === 2, manifest.retentionDays);
  // 画像を持つのは matsuhisa 27拠点 + 静岡県カメラ3拠点 + 画像専用8拠点 = 38拠点
  // (川の防災情報の水位のみの拠点にはカメラ画像が無い)
  r.check("s6-c 画像を持つ38拠点ぶんが保存される", Object.keys(manifest.sites).length === 38, Object.keys(manifest.sites).length);
  const anyFile = Object.values(manifest.sites)[0].files[0];
  r.check("s6-d 保存パスがdata/images配下", anyFile.file.startsWith("data/images/"), anyFile);
  r.check("s6-e 保存ファイルが実在する", fs.existsSync(path.join(sandbox, anyFile.file)), anyFile.file);

  /* ============ 2回目: 取り込み済みの行を重複させない ============ */
  const second = await runPoll(sandbox, handler, "2");
  const recent2 = readCsv(sandbox, "recent.csv");
  r.check("s7-a 同じ中継サーバーCSVを再取得しても行は増えない",
    recent2.filter((l) => l.includes("mini.lhlab-vps.net")).length === 3,
    recent2.filter((l) => l.includes("mini.lhlab-vps.net")).length);
  r.check("s7-b 通常拠点の行は毎回追記される",
    recent2.filter((l) => l.includes("サーバー(直接取得)") || l.includes("川の防災情報")).length === 76,
    recent2.length);

  /* ============ 3回目: 中継サーバーに新しい行が増えた場合 ============ */
  const relayRows3 = relayRows.concat([
    { ts: new Date(now + 5 * 60000).toISOString(), name: "中郷第１樋管", pvW: "15.000", batMv: 12800 }
  ]);
  const handler3 = (u) => (u.includes("mini.lhlab-vps.net/power/logs/")
    ? { text: async () => powerCsv(relayRows3) } : handler(u));
  await runPoll(sandbox, handler3, "3");
  const recent3 = readCsv(sandbox, "recent.csv");
  r.check("s7-c 新しい行だけが追記される",
    recent3.filter((l) => l.includes("mini.lhlab-vps.net")).length === 4,
    recent3.filter((l) => l.includes("mini.lhlab-vps.net")).length);
  const latest3 = JSON.parse(fs.readFileSync(path.join(sandbox, "data", "latest.json"), "utf8"));
  r.check("s7-d 最新の発電値がlatestへ反映される", latest3.sites.cam02.pv === 15, latest3.sites.cam02.pv);

  /* ============ 中継サーバーが落ちている場合 ============ */
  const sandbox2 = makeSandbox("relayfail");
  const handlerNoRelay = (u) => (u.includes("mini.lhlab-vps.net") ? null : handler(u));
  const failRun = await runPoll(sandbox2, handlerNoRelay, "4");
  const recentF = readCsv(sandbox2, "recent.csv");
  const latestF = JSON.parse(fs.readFileSync(path.join(sandbox2, "data", "latest.json"), "utf8"));
  r.check("s8-a 中継サーバーが落ちていても他拠点の取得は続く",
    recentF.filter((l) => l.includes("サーバー(直接取得)") || l.includes("川の防災情報")).length === 38, recentF.length);
  r.check("s8-b 中継サーバーの行は書かれない", !recentF.some((l) => l.includes("mini.lhlab-vps.net")), recentF.length);
  r.check("s8-c 発電(PV)はnullのまま", latestF.sites.cam02.pv === null, latestF.sites.cam02);
  r.check("s8-d 取り込み済み時刻はnull", latestF.powerRelay.lastTs === null, latestF.powerRelay);

  // 前回値の引き継ぎ: PVを持つlatest.jsonがある状態で中継サーバーが落ちても値が消えないこと
  const latestPath = path.join(sandbox2, "data", "latest.json");
  const patched = JSON.parse(fs.readFileSync(latestPath, "utf8"));
  patched.sites.cam02.pv = 8.88;
  fs.writeFileSync(latestPath, JSON.stringify(patched, null, 2) + "\n");
  await runPoll(sandbox2, handlerNoRelay, "5");
  const latestCarry = JSON.parse(fs.readFileSync(latestPath, "utf8"));
  r.check("s8-e 新しい行が無い回でも前回の発電値を引き継ぐ", latestCarry.sites.cam02.pv === 8.88, latestCarry.sites.cam02);

  /* ============ 画像の保持期間(2日)を超えた分の削除 ============ */
  const sandbox3 = makeSandbox("retention");
  const imagesDir = path.join(sandbox3, "data", "images", "cam02");
  fs.mkdirSync(imagesDir, { recursive: true });
  const oldRel = "data/images/cam02/old.jpg";
  const freshRel = "data/images/cam02/fresh.jpg";
  fs.writeFileSync(path.join(sandbox3, oldRel), TINY_JPEG);
  fs.writeFileSync(path.join(sandbox3, freshRel), TINY_JPEG);
  fs.writeFileSync(path.join(sandbox3, "data", "images", "manifest.json"), JSON.stringify({
    generatedAt: new Date(now - 5 * 24 * 3600000).toISOString(),
    retentionDays: 7,
    sites: {
      cam02: {
        name: "中郷第１樋管", files: [
          { ts: new Date(now - 5 * 24 * 3600000).toISOString(), file: oldRel },   // 2日より古い
          { ts: new Date(now - 3 * 3600000).toISOString(), file: freshRel }       // 2日以内
        ]
      }
    }
  }, null, 2) + "\n");

  await runPoll(sandbox3, handler, "6");
  const m3 = JSON.parse(fs.readFileSync(path.join(sandbox3, "data", "images", "manifest.json"), "utf8"));
  const cam02Files = m3.sites.cam02.files.map((f) => f.file);
  r.check("s11-a 2日より古い画像がマニフェストから消える", !cam02Files.includes(oldRel), cam02Files);
  r.check("s11-b 2日より古い画像の実体も削除される", !fs.existsSync(path.join(sandbox3, oldRel)), oldRel);
  r.check("s11-c 2日以内の画像は残る", cam02Files.includes(freshRel) && fs.existsSync(path.join(sandbox3, freshRel)), cam02Files);
  r.check("s11-d 今回取得した画像が追加される", cam02Files.length >= 2, cam02Files);
  r.check("s11-e 保持日数が2日へ更新される", m3.retentionDays === 2, m3.retentionDays);
  r.check("s11-f ファイル一覧が時刻の昇順",
    m3.sites.cam02.files.every((f, i) => i === 0 || Date.parse(f.ts) >= Date.parse(m3.sites.cam02.files[i - 1].ts)),
    m3.sites.cam02.files.map((f) => f.ts));
  r.check("s11-g 生成時刻が更新される", Date.parse(m3.generatedAt) > now - 60000, m3.generatedAt);

  /* ============ 画像の保存先・縮小・スキップ(2026-09-20の見直し) ============ */
  // マニフェストには「ダッシュボードが読むURL(file)」と「リポジトリ内の実体(path)」の両方が入る
  const m1 = JSON.parse(fs.readFileSync(path.join(sandbox, "data", "images", "manifest.json"), "utf8"));
  const anyEntry = Object.values(m1.sites).find((v) => v.files && v.files.length).files[0];
  r.check("s12-a 既定では従来どおり相対パス", anyEntry.file.startsWith("data/images/"), anyEntry);
  r.check("s12-b 実体の位置(path)も持つ", anyEntry.path && anyEntry.path.startsWith("data/images/"), anyEntry);

  // IMAGE_BASE_URL を指定すると、fileが専用ブランチのURLになる
  const sandbox4 = makeSandbox("imgbranch");
  const prevBase = process.env.IMAGE_BASE_URL;
  process.env.IMAGE_BASE_URL = "https://raw.githubusercontent.com/tachu2002/power-dashboard/images/";
  await runPoll(sandbox4, handler, "7");
  delete process.env.IMAGE_BASE_URL;
  if (prevBase) process.env.IMAGE_BASE_URL = prevBase;
  const m2 = JSON.parse(fs.readFileSync(path.join(sandbox4, "data", "images", "manifest.json"), "utf8"));
  const e2 = Object.values(m2.sites).find((v) => v.files && v.files.length).files[0];
  r.check("s12-c 指定するとimagesブランチのURLになる",
    e2.file.indexOf("raw.githubusercontent.com") >= 0 && e2.file.indexOf("/images/") >= 0, e2);
  r.check("s12-d URLの末尾が拠点ID/ファイル名", /\/images\/(cam|kw|kc)\w+\/\d{8}T\d{6}Z\.jpg$/.test(e2.file), e2.file);
  r.check("s12-e 実体の位置はリポジトリ内の相対パスのまま", e2.path.startsWith("data/images/"), e2);
  r.check("s12-f 実体が保存されている", fs.existsSync(path.join(sandbox4, e2.path)), e2.path);

  // SKIP_IMAGES=1 のときは画像を保存しない(データだけ更新する回)
  const sandbox5 = makeSandbox("skipimg");
  process.env.SKIP_IMAGES = "1";
  await runPoll(sandbox5, handler, "8");
  delete process.env.SKIP_IMAGES;
  r.check("s13-a SKIP_IMAGES=1では画像ディレクトリを作らない",
    !fs.existsSync(path.join(sandbox5, "data", "images", "cam02")), "cam02");
  r.check("s13-b データ(CSV)は通常どおり書かれる",
    (readCsv(sandbox5, "recent.csv") || []).length > 30, (readCsv(sandbox5, "recent.csv") || []).length);
  const latest5 = JSON.parse(fs.readFileSync(path.join(sandbox5, "data", "latest.json"), "utf8"));
  r.check("s13-c latest.jsonも通常どおり", Object.keys(latest5.sites).length === 38, Object.keys(latest5.sites).length);

  // 保持期間を過ぎた画像の削除は path を見て行う(fileがURLでも消せる)
  const sandbox6 = makeSandbox("urlretention");
  const dir6 = path.join(sandbox6, "data", "images", "cam02");
  fs.mkdirSync(dir6, { recursive: true });
  fs.writeFileSync(path.join(sandbox6, "data/images/cam02/old.jpg"), TINY_JPEG);
  fs.writeFileSync(path.join(sandbox6, "data", "images", "manifest.json"), JSON.stringify({
    generatedAt: new Date(now - 5 * 24 * 3600000).toISOString(), retentionDays: 2,
    sites: { cam02: { name: "中郷第１樋管", files: [
      { ts: new Date(now - 5 * 24 * 3600000).toISOString(),
        file: "https://raw.githubusercontent.com/tachu2002/power-dashboard/images/cam02/old.jpg",
        path: "data/images/cam02/old.jpg" }
    ] } }
  }, null, 2) + "\n");
  process.env.IMAGE_BASE_URL = "https://raw.githubusercontent.com/tachu2002/power-dashboard/images/";
  await runPoll(sandbox6, handler, "9");
  delete process.env.IMAGE_BASE_URL;
  const m6 = JSON.parse(fs.readFileSync(path.join(sandbox6, "data", "images", "manifest.json"), "utf8"));
  r.check("s14-a URL形式でも古い画像をマニフェストから外す",
    !m6.sites.cam02.files.some((f) => (f.path || "").indexOf("old.jpg") >= 0), m6.sites.cam02.files.map((f) => f.path));
  r.check("s14-b URL形式でも実体を削除する",
    !fs.existsSync(path.join(sandbox6, "data/images/cam02/old.jpg")), "old.jpg");

  fs.rmSync(sandbox4, { recursive: true, force: true });
  fs.rmSync(sandbox5, { recursive: true, force: true });
  fs.rmSync(sandbox6, { recursive: true, force: true });

  // 専用ブランチへ移す前の古いエントリ(相対パスで実体が無い)は一覧から外す。
  // ただし専用ブランチのURL形式のエントリは、その実行で取得していなくても残す。
  const sandbox7 = makeSandbox("legacyentries");
  fs.mkdirSync(path.join(sandbox7, "data", "images", "cam02"), { recursive: true });
  fs.writeFileSync(path.join(sandbox7, "data", "images", "manifest.json"), JSON.stringify({
    generatedAt: new Date(now - 3600000).toISOString(), retentionDays: 2,
    sites: { cam02: { name: "中郷第１樋管", files: [
      // 実体が無い古い形式 → 外れる
      { ts: new Date(now - 3600000).toISOString(), file: "data/images/cam02/gone.jpg" },
      // 専用ブランチのURL形式 → 今回取得していなくても残る
      { ts: new Date(now - 1800000).toISOString(),
        file: "https://raw.githubusercontent.com/tachu2002/power-dashboard/images/cam02/kept.jpg",
        path: "data/images/cam02/kept.jpg" }
    ] } }
  }, null, 2) + "\n");
  process.env.IMAGE_BASE_URL = "https://raw.githubusercontent.com/tachu2002/power-dashboard/images/";
  await runPoll(sandbox7, handler, "10");
  delete process.env.IMAGE_BASE_URL;
  const m7 = JSON.parse(fs.readFileSync(path.join(sandbox7, "data", "images", "manifest.json"), "utf8"));
  const f7 = m7.sites.cam02.files;
  r.check("s15-a 実体の無い古い相対パスのエントリは外す",
    !f7.some((f) => String(f.file).indexOf("gone.jpg") >= 0), f7.map((f) => f.file).slice(0, 4));
  r.check("s15-b 専用ブランチのURLのエントリは今回取得していなくても残る",
    f7.some((f) => String(f.file).indexOf("kept.jpg") >= 0), f7.map((f) => f.file).slice(0, 4));
  r.check("s15-c 今回取得した分も入っている", f7.length >= 2, f7.length);
  fs.rmSync(sandbox7, { recursive: true, force: true });

  // SKIP_MATSUHISA=1: 個人運用のCGI(matsuhisa.info)への負荷を抑えるため、その回は27拠点を取得しない
  const sandbox8 = makeSandbox("skipmatsu");
  await runPoll(sandbox8, handler, "11");          // 1回目は通常どおり全拠点
  process.env.SKIP_MATSUHISA = "1";
  await runPoll(sandbox8, handler, "12");          // 2回目はmatsuhisaをスキップ
  delete process.env.SKIP_MATSUHISA;
  const rec8 = readCsv(sandbox8, "recent.csv");
  const latest8 = JSON.parse(fs.readFileSync(path.join(sandbox8, "data", "latest.json"), "utf8"));
  const matsuRows = rec8.filter((l) => l.includes("サーバー(直接取得)")).length;
  const kawabouRows = rec8.filter((l) => l.includes("川の防災情報")).length;
  r.check("s16-a スキップ回はmatsuhisaの行が増えない(1回目の27行のまま)", matsuRows === 27, matsuRows);
  r.check("s16-b 国交省の拠点は両方の回で取得する(11×2)", kawabouRows === 22, kawabouRows);
  r.check("s16-c スキップした拠点もlatest.jsonから消えない",
    Object.keys(latest8.sites).length === 38, Object.keys(latest8.sites).length);
  r.check("s16-d スキップした拠点は前回の水位を引き継ぐ",
    typeof latest8.sites.cam02.waterLevelM === "number", latest8.sites.cam02);
  fs.rmSync(sandbox8, { recursive: true, force: true });

  /* ============ 純粋関数 ============ */
  const { parsePowerCsv, powerCsvUrlFor, POWER_SOURCE_NAME_TO_ID } = first.mod;
  const parsed = parsePowerCsv(powerCsv(relayRows));
  r.check("s9-a 既知の拠点のみ解釈する", parsed.length === 3, parsed.length);
  r.check("s9-b 時刻の昇順に並ぶ",
    parsed.every((p, i) => i === 0 || p.fetchedAt >= parsed[i - 1].fetchedAt), parsed.map((p) => p.fetchedAt));
  r.check("s9-c PVは電力(W)のまま", parsed[0].pv === 12.5, parsed[0]);
  r.check("s9-d BATはVへ換算", parsed[0].bat === 12.7, parsed[0]);
  r.check("s9-e 空文字は空配列", parsePowerCsv("").length === 0);
  r.check("s9-f 白滝公園が桜川(cam42)へ対応づく", POWER_SOURCE_NAME_TO_ID["白滝公園"] === "cam42");
  r.check("s9-g CSVのURLは日本時間の日付で決まる",
    powerCsvUrlFor(new Date("2026-09-19T23:30:00Z")).endsWith("power-2026-09-20.csv"),
    powerCsvUrlFor(new Date("2026-09-19T23:30:00Z")));

  const { kawabouWaterJsonUrl, kawabouSwstgJsonUrl } = first.mod;
  r.check("s9-h 川の防災情報のURLを組み立てられる",
    kawabouWaterJsonUrl("1234567890123", new Date("2026-09-19T03:00:00Z")).includes("1234567890123"),
    kawabouWaterJsonUrl("1234567890123", new Date("2026-09-19T03:00:00Z")));
  r.check("s9-i 危機管理型水位計のURLも組み立てられる",
    typeof kawabouSwstgJsonUrl("abc", new Date()) === "string");

  /* ============ 雨量(data/rainfall.json) ============ */
  // ブラウザからは取得できなくなった(プロキシがriver.go.jpを遮断)ため、サーバー側で取得して配る。
  const rainPath = path.join(sandbox, "data", "rainfall.json");
  const rain1 = fs.existsSync(rainPath) ? JSON.parse(fs.readFileSync(rainPath, "utf8")) : null;
  r.check("s17-a data/rainfall.jsonが作られる", !!rain1, rain1 && rain1.values.length);
  r.check("s17-b 10分雨量が3件入る(min10Values 2件 + obsValue 1件)", rain1 && rain1.values.length === 3, rain1 && rain1.values);
  r.check("s17-c 時刻の昇順で並ぶ",
    rain1 && rain1.values.every((v, i) => i === 0 || new Date(v.obsTime) > new Date(rain1.values[i - 1].obsTime)), rain1 && rain1.values);
  r.check("s17-d 観測所は「三島」", rain1 && rain1.stationName === "三島" && rain1.obsCd13 === "0563300100034", rain1);
  // オフセット無しの日本時間を9時間ずれずに解釈できていること(UTCで動く実行環境での取り違え防止)
  const expectedNewest = new Date(Math.floor((now - 10 * 60000) / 60000) * 60000);
  expectedNewest.setUTCSeconds(0, 0);
  r.check("s17-e2 日本時間(オフセット無し)を正しく解釈する",
    rain1 && Math.abs(new Date(rain1.values[rain1.values.length - 1].obsTime) - expectedNewest) < 61000,
    { stored: rain1 && rain1.values[rain1.values.length - 1].obsTime, expected: expectedNewest.toISOString() });
  r.check("s17-e3 未来の時刻にならない",
    rain1 && rain1.values.every((v) => new Date(v.obsTime).getTime() <= Date.now() + 60000),
    rain1 && rain1.values.map((v) => v.obsTime));
  r.check("s17-e 雨量のURLは10分区切り",
    calls1.some((u) => /\/tmlist\/rn\/\d{8}\/\d{2}[0-5]0\/0563300100034\.json$/.test(u)),
    calls1.filter((u) => u.includes("/tmlist/rn/")).slice(0, 3));

  // 前回値との併合と、保持期間(3日)を過ぎた値の切り捨て
  const rainSandbox = makeSandbox("rain");
  fs.mkdirSync(path.join(rainSandbox, "data"), { recursive: true });
  fs.writeFileSync(path.join(rainSandbox, "data", "rainfall.json"), JSON.stringify({
    generatedAt: new Date(now - 4 * 86400000).toISOString(),
    values: [
      { obsTime: new Date(now - 4 * 86400000).toISOString(), rn10m: 9 },   // 3日より古い→落ちる
      { obsTime: new Date(now - 60 * 60000).toISOString(), rn10m: 0.5 }    // 残る
    ]
  }), "utf8");
  await runPoll(rainSandbox, handler, "rain1");
  const rain2 = JSON.parse(fs.readFileSync(path.join(rainSandbox, "data", "rainfall.json"), "utf8"));
  r.check("s17-f 前回値と併合する", rain2.values.length === 4, rain2.values.length);
  r.check("s17-g 保持期間(3日)より古い値は落とす",
    !rain2.values.some((v) => Date.now() - new Date(v.obsTime).getTime() > 3 * 86400000), rain2.values.map((v) => v.obsTime));
  r.check("s17-h 前回の新しい値は残る", rain2.values.some((v) => v.rn10m === 0.5), rain2.values);

  // 雨量が取れなくてもデータ取得全体は続く
  const rainFailSandbox = makeSandbox("rainfail");
  const noRainHandler = (u) => (u.includes("/tmlist/rn/") ? null : handler(u));
  await runPoll(rainFailSandbox, noRainHandler, "rainfail1");
  const latestNoRain = JSON.parse(fs.readFileSync(path.join(rainFailSandbox, "data", "latest.json"), "utf8"));
  r.check("s17-i 雨量が取れなくても拠点データは書かれる",
    Object.keys(latestNoRain.sites).length === 38, Object.keys(latestNoRain.sites).length);
  r.check("s17-j 雨量が取れない場合はrainfall.jsonを作らない",
    !fs.existsSync(path.join(rainFailSandbox, "data", "rainfall.json")), "rainfall.json");


  /* ---- 後片付け ---- */
  fs.rmSync(sandbox, { recursive: true, force: true });
  fs.rmSync(sandbox2, { recursive: true, force: true });
  fs.rmSync(sandbox3, { recursive: true, force: true });
  /* ====== バッテリーの持ち(data/power_daily.json → data/battery_health.json) ====== */
  // 実効容量は「1日の収支[Wh]」と「翌日の0時基準電圧の変化」の回帰から出す。
  // 検証用に、容量が既知(WH_PER_V)のバッテリーを想定した日次集計を直接置いて、
  // その容量を正しく復元できるかを見る。
  const healthSandbox = makeSandbox("health");
  fs.mkdirSync(path.join(healthSandbox, "data"), { recursive: true });
  const HOUR = 3600000;
  const dayKey = (ms) => { const d = new Date(ms + 9 * HOUR); return d.toISOString().slice(0, 10); };
  // 既知の容量: 500Wh/V。平均電圧12.3Vなら 500/12.3*1.34 ≒ 54.5Ah
  const WH_PER_V = 500;
  const OCV_SPAN = 12.70 - 11.36;
  const plan = {
    cam11: { v0: 12.15, nightA: 1.00, mains: false },   // 標準的な拠点
    cam03: { v0: 12.03, nightA: 0.96, mains: false },   // 残量が少ない拠点
    cam41: { v0: 12.58, nightA: 0.07, mains: false },   // 消費が極端に小さい拠点
    cam39: { v0: 13.45, nightA: 0.00, mains: true },    // 常時電源
    cam13: { v0: 12.58, nightA: 0.78, mains: false, noisy: true }  // 当てはまりが悪い拠点
  };
  // 14日ぶん。収支は日替わりで振り、電圧は「前日の収支 ÷ 容量」だけ動かす。
  const bal = [-60, 40, -55, 80, -70, 30, -45, 90, -65, 25, -50, 70, -60, 35];
  const daysOut = {};
  Object.keys(plan).forEach((id) => {
    let v = plan[id].v0;
    for (let back = bal.length; back >= 1; back--) {
      const k = dayKey(now - back * 24 * HOUR);
      const b = bal[bal.length - back];
      daysOut[k] = daysOut[k] || {};
      // noisy な拠点は電圧の動きを収支と無関係にして、相関が立たないようにする。
      // 収支(bal)は符号が交互に変わるため、交互の揺らぎを入れると逆に相関してしまう。
      // 収支の並びと周期が合わない別パターンを使う。
      const noise = plan[id].noisy ? [0.08, 0.05, -0.09, 0.07, -0.04, -0.08, 0.06][back % 7] : 0;
      // nightVPerH を持たせておく(持たない日は「古い形式」とみなして取り直されるため)
      // swapChecked も同様(当日の載せ替え検出を済ませた新しい形式の印)
      daysOut[k][id] = { v0: Math.round(v * 1000) / 1000, balWh: b,
        nightA: plan[id].nightA || null, nightVPerH: 0.015, swapChecked: 4, dawnV: null,
        vmin: Math.round((v - 0.05) * 1000) / 1000 };
      v += (plan[id].noisy ? 0 : b / WH_PER_V) + noise;
    }
  });
  fs.writeFileSync(path.join(healthSandbox, "data", "power_daily.json"),
    JSON.stringify({ generatedAt: new Date(now).toISOString(), days: daysOut }, null, 2), "utf8");
  // 中継サーバーのCSVは当日ぶん(夜間の放電電流と当日の積算Wh)を返す
  const jstNow0 = new Date(now + 9 * HOUR);
  const todayStart = Date.UTC(jstNow0.getUTCFullYear(), jstNow0.getUTCMonth(), jstNow0.getUTCDate(), 0, 0, 0) - 9 * HOUR;
  const relayName = { cam11: "祇園大橋", cam03: "北沢アンダー", cam41: "こも池", cam39: "大場ポンプ場", cam13: "上町樋管" };
  const nightRows = [];
  Object.keys(plan).forEach((id) => {
    for (let m = 0; m < 4 * 60; m += 10) {   // 0:00〜4:00 を10分刻み
      // 夜間は充電されないので電圧が落ちていく(0.015V/h)。この傾きを集計が拾えるか見る。
      nightRows.push({ ts: new Date(todayStart + m * 60000).toISOString(), name: relayName[id],
        pvW: "0.000", batMv: Math.round((plan[id].v0 - 0.015 * (m / 60)) * 1000),
        chgMa: 0, disMa: Math.round(plan[id].nightA * 1000),
        genWh: "0.0", useWh: (m / 60 * 12).toFixed(1) });
    }
  });
  const healthHandler = (u) => {
    if (u.includes("mini.lhlab-vps.net/power/logs/")) return { text: async () => powerCsv(nightRows) };
    return handler(u);
  };
  const hp = await runPoll(healthSandbox, healthHandler, "health1");
  const healthPath = path.join(healthSandbox, "data", "battery_health.json");
  const health = fs.existsSync(healthPath) ? JSON.parse(fs.readFileSync(healthPath, "utf8")) : null;
  const dailyPath = path.join(healthSandbox, "data", "power_daily.json");
  const daily = fs.existsSync(dailyPath) ? JSON.parse(fs.readFileSync(dailyPath, "utf8")) : null;

  r.check("s19-a data/battery_health.jsonが作られる", !!health, health && Object.keys(health.sites || {}).length);
  r.check("s19-b 方式の印と下限SOCを持つ",
    health && health.method === "endurance" && health.reserveSocPct === 20, health && { m: health.method, s: health.reserveSocPct });
  const h11 = health && health.sites.cam11, h03 = health && health.sites.cam03,
    h41 = health && health.sites.cam41, h39 = health && health.sites.cam39, h13 = health && health.sites.cam13;
  // 既知の容量を復元できるか(500Wh/V → 平均電圧で割って電圧幅を掛けた値)
  const expectAh = (v) => WH_PER_V / v * OCV_SPAN;
  r.check("s19-c 収支と0時電圧の回帰から実効容量を復元する",
    h11 && Math.abs(h11.capacityAh - expectAh(h11.v0)) / expectAh(h11.v0) < 0.15,
    h11 && { 実測: h11.capacityAh, 期待: +expectAh(h11.v0).toFixed(1), r: h11.fitR });
  // 遡って取りに行った日ぶんは同じCSVを返すため完全な直線にはならない。0.9以上あれば十分。
  r.check("s19-d 当てはまりの良さ(r)を持つ", h11 && h11.fitR >= 0.9, h11 && h11.fitR);
  r.check("s19-e 0時電圧から残量(SOC)を出す",
    h11 && h11.socPct >= 40 && h11.socPct <= 60 && h03 && h03.socPct < h11.socPct,
    { cam11: h11 && h11.socPct, cam03: h03 && h03.socPct });
  // 持ち時間 = 容量 × (残量% − 20%) ÷ 100 ÷ 夜間電流
  const wantH = (e) => e.capacityAh * (e.socPct - 20) / 100 / e.nightA;
  r.check("s19-f 持ち時間 = 使える容量 ÷ 夜間の消費電流",
    h11 && Math.abs(h11.enduranceH - wantH(h11)) < 0.2, h11);
  r.check("s19-g 消費が小さい拠点ほど長くもつ",
    h41 && h11 && h41.enduranceH > h11.enduranceH * 5, { こも池: h41 && h41.enduranceH, 祇園: h11 && h11.enduranceH });
  r.check("s19-h 残量が少ない拠点は短くなる",
    h03 && h11 && h03.enduranceH < h11.enduranceH, { 北沢: h03 && h03.enduranceH, 祇園: h11 && h11.enduranceH });
  r.check("s19-i 常時電源の拠点は持ち時間を出さない",
    h39 && h39.mains === true && h39.enduranceH === null && h39.capacityAh === null, h39);
  r.check("s19-j 当てはまりが悪い拠点は「測定中」(容量を出さない)",
    h13 && h13.capacityAh === null && h13.enduranceH === null && h13.fitR < 0.6, h13);
  r.check("s19-k 夜間の消費電流を実際の放電電流から出す",
    h11 && Math.abs(h11.nightA - 1.0) < 0.05 && h41 && Math.abs(h41.nightA - 0.07) < 0.02,
    { cam11: h11 && h11.nightA, cam41: h41 && h41.nightA });
  r.check("s19-l 日次集計に当日ぶんが追記される",
    daily && daily.days[dayKey(now)] && daily.days[dayKey(now)].cam11, daily && Object.keys(daily.days).length);
  r.check("s19-m2 夜間の電圧降下[V/h]を日次集計に持つ",
    daily && (() => { const dk = dayKey(now); const e = daily.days[dk] && daily.days[dk].cam11;
      return e && typeof e.nightVPerH === "number" && Math.abs(e.nightVPerH - 0.015) < 0.002; })(),
    daily && daily.days[dayKey(now)] && daily.days[dayKey(now)].cam11);
  r.check("s19-m 過去日を少しずつ遡って取りに行く",
    hp.calls.filter((u) => u.includes("/power/logs/")).length >= 2,
    hp.calls.filter((u) => u.includes("/power/logs/")).length);

  // 2回目はすぐには計算し直さない(1時間に1回)
  const firstGeneratedAt = health.generatedAt;
  await runPoll(healthSandbox, healthHandler, "health2");
  const health2 = JSON.parse(fs.readFileSync(healthPath, "utf8"));
  r.check("s19-n 1時間以内は再計算しない", health2.generatedAt === firstGeneratedAt, health2.generatedAt);
  fs.rmSync(healthSandbox, { recursive: true, force: true });

  /* ====== 長期日次(中継サーバーの /api/power/daily)と劣化の目安 ======
     5分CSVは30日で消えるが、長期APIは観測開始からの日次を返す。これを取り込むと
     「観測開始ごろの35日」と「直近の35日」で同じ方法で容量を測って比べられる。
     ここでは前半の容量500Wh/V・後半350Wh/V(=70%)のバッテリーを作り、
     劣化の目安として70%前後が出ること、気温を25℃相当に直していることを見る。 */
  const ltSandbox = makeSandbox("longterm");
  fs.mkdirSync(path.join(ltSandbox, "data"), { recursive: true });
  const LT_DAYS = 100;
  const LT_BAL = [-60, 40, -55, 80, -70, 30, -45, 90, -65, 25, -50, 70, -60, 35];
  // 中継側の拠点番号 → 名前(poll.mjs の対応表で cam11 / cam01 に落ちる)
  const LT_NAMES = { 1: "祇園大橋", 2: "うるおい広場", 3: "こも池", 4: "白滝公園", 5: "芝橋",
    9: "開発室" /* 対応表に無い＝対象外 */ };
  const LT_SWAP_BACK = 43;                                  // こも池(cam41)はこの日に交換した想定
  const ltSwapDate = dayKey(now - LT_SWAP_BACK * 24 * HOUR);
  const ltFinalV = {};    // 当日(CSV由来)の0時電圧。長期側の並びと食い違わせないため引き継ぐ
  function ltRowsFor(id) {
    const rows = [];
    let v = id === 3 ? 12.00 : 12.40;
    for (let back = LT_DAYS; back >= 1; back--) {
      const b = LT_BAL[(LT_DAYS - back) % LT_BAL.length] * (id === 2 ? 0.5 : 1);
      // 前半は500Wh/V、後半は350Wh/V。同じ収支でも後半のほうが電圧が大きく動く=容量が小さい。
      // こも池は途中で交換する想定: へたった150Wh/V → 交換日に電圧が跳ね、以後500Wh/Vに戻る。
      // 白滝公園(cam42)は逆に、交換後のほうが弱い電池(臨時の予備)を入れた想定。
      // 芝橋(cam43)は容量も電池も変わらず、一日だけ電圧が跳ねて翌日戻る(天気由来)。
      const whPerV = id === 3 ? (back > LT_SWAP_BACK ? 150 : 500)
        : id === 4 ? (back > LT_SWAP_BACK ? 500 : 200)
        : id === 5 ? 500
        : ((LT_DAYS - back) < LT_DAYS / 2 ? 500 : 350);
      rows.push({
        date: dayKey(now - back * 24 * HOUR),
        bat_ref_v: Math.round(v * 1000) / 1000,
        bat_min_v: Math.round((v - 0.30) * 1000) / 1000,
        bat_max_v: Math.round((v + 0.80) * 1000) / 1000,
        gen_wh: 100 + b, load_wh: 100, charge_wh: 90, pv_peak_w: 18.5
      });
      v += b / whPerV;
      if (id === 3 && back === LT_SWAP_BACK + 1) v += 1.00;   // ここで新品に載せ替え
      if (id === 4 && back === LT_SWAP_BACK + 1) v += 0.55;   // 充電済みだが弱い電池に載せ替え
      if (id === 5 && back === 31) v += 0.50;                 // 一日だけ跳ねて…
      if (id === 5 && back === 30) v -= 0.50;                 // …翌日には戻る
      if (id === 5 && back === 2) v += 0.55;                  // 昨日跳ねたばかり(続くかまだ分からない)
    }
    ltFinalV[id] = Math.round(v * 1000) / 1000;
    rows.push({ date: dayKey(now), bat_ref_v: ltFinalV[id], bat_min_v: ltFinalV[id] - 0.3,
      bat_max_v: ltFinalV[id] + 0.8, gen_wh: 20, load_wh: 60, charge_wh: 15, pv_peak_w: 6.0, partial: true });
    return rows;
  }
  const ltV0By = { 1: {}, 2: {}, 3: {}, 4: {}, 5: {} };   // 日付 → その日の0時電圧(長期側の並びと一致させる)
  const ltBalBy = { 1: {}, 2: {}, 3: {}, 4: {}, 5: {} };  // 日付 → その日の収支[Wh](同上)
  [1, 2, 3, 4, 5].forEach((id) => {
    ltRowsFor(id).forEach((r) => { ltV0By[id][r.date] = r.bat_ref_v; ltBalBy[id][r.date] = r.gen_wh - r.load_wh; });
  });
  const ltRelayName = { 1: "祇園大橋", 2: "うるおい広場", 3: "こも池", 4: "白滝公園", 5: "芝橋" };
  // 遡って取りに行く日ぶんも、その日の電圧でCSVを返す(同じCSVを返すと日次集計が潰れるため)
  function ltNightRowsFor(dateKey) {
    const base = Date.parse(dateKey + "T00:00:00Z") - 9 * HOUR;
    const rows = [];
    [1, 2, 3, 4, 5].forEach((id) => {
      const v0 = ltV0By[id][dateKey];
      if (typeof v0 !== "number") return;
      for (let m = 0; m < 4 * 60; m += 10) {
        rows.push({ ts: new Date(base + m * 60000).toISOString(), name: ltRelayName[id],
          pvW: "0.000", batMv: Math.round((v0 - 0.015 * (m / 60)) * 1000),
          chgMa: 0, disMa: 1000, genWh: "0.0", useWh: (m / 60 * 12).toFixed(1) });
      }
      // 1日の終わりの積算値。日次集計はここから収支(発電−消費)を取る。
      rows.push({ ts: new Date(base + 23 * 60 * 60000 + 50 * 60000).toISOString(), name: ltRelayName[id],
        pvW: "0.000", batMv: Math.round(v0 * 1000), chgMa: 0, disMa: 1000,
        genWh: (100 + ltBalBy[id][dateKey]).toFixed(1), useWh: "100.0" });
    });
    return rows;
  }
  const ltHandler = (u) => {
    const m = u.match(/\/api\/power\/daily\?id=(\d+)/);
    if (m) {
      const id = Number(m[1]);
      if (!LT_NAMES[id]) return { ok: false, status: 404 };
      return { json: async () => ({ id, name: LT_NAMES[id], rows: ltRowsFor(id) }) };
    }
    if (u.includes("archive-api.open-meteo.com")) {
      const time = [], temp = [];
      for (let back = LT_DAYS; back >= 1; back--) { time.push(dayKey(now - back * 24 * HOUR)); temp.push(25.0); }
      return { json: async () => ({ daily: { time, temperature_2m_mean: temp } }) };
    }
    const dm = u.match(/\/power\/logs\/power-(\d{4}-\d{2}-\d{2})\.csv/);
    if (dm) return { text: async () => powerCsv(ltNightRowsFor(dm[1])) };
    return handler(u);
  };
  const ltp = await runPoll(ltSandbox, ltHandler, "lt1");
  const ltPath = path.join(ltSandbox, "data", "power_longterm.json");
  const lt = fs.existsSync(ltPath) ? JSON.parse(fs.readFileSync(ltPath, "utf8")) : null;
  const ltHealth = JSON.parse(fs.readFileSync(path.join(ltSandbox, "data", "battery_health.json"), "utf8"));
  const L11 = ltHealth.sites.cam11;
  r.check("s20-a data/power_longterm.jsonが作られる",
    lt && Object.keys(lt.days || {}).length === LT_DAYS, lt && Object.keys(lt.days || {}).length);
  r.check("s20-b 中継の拠点名でカメラIDに突き合わせる(対応表に無い拠点は対象外)",
    lt && lt.days[dayKey(now - 24 * HOUR)].cam11 && lt.days[dayKey(now - 24 * HOUR)].cam01
    && lt.sites === 5, lt && lt.sites);
  r.check("s20-c 収支[Wh]は発電−消費で持つ",
    lt && lt.days[dayKey(now - LT_DAYS * 24 * HOUR)].cam11.balWh === LT_BAL[0],
    lt && lt.days[dayKey(now - LT_DAYS * 24 * HOUR)].cam11);
  r.check("s20-d 途中集計(partial)の当日は容量の回帰に使わない",
    lt && !lt.days[dayKey(now)], lt && Object.keys(lt.days).slice(-1));
  r.check("s20-e 日平均気温も一緒に保存する",
    lt && Object.keys(lt.tempC || {}).length >= LT_DAYS - 1, lt && Object.keys(lt.tempC || {}).length);
  r.check("s20-f 長期APIは1拠点1リクエストで取りに行く",
    ltp.calls.filter((u) => u.includes("/api/power/daily")).length >= 28,
    ltp.calls.filter((u) => u.includes("/api/power/daily")).length);
  r.check("s20-g 観測開始ごろと直近の実効容量を両方出す",
    L11 && L11.capacityInitialAh > L11.capacityNowAh && L11.capacityInitialAh > 40,
    L11 && { 初期: L11.capacityInitialAh, 直近: L11.capacityNowAh });
  r.check("s20-h 劣化の目安は 直近 ÷ 初期(前半500Wh/V・後半350Wh/V → 70%前後)",
    L11 && Math.abs(L11.degradePct - 70) <= 8, L11 && L11.degradePct);
  r.check("s20-i 持ち時間に使う容量は直近の値(全期間で均さない)",
    L11 && Math.abs(L11.capacityAh - L11.capacityNowAh) < 0.6 && L11.capWindow
    && L11.capWindow.whole === false, L11 && { cap: L11.capacityAh, now: L11.capacityNowAh, w: L11.capWindow });
  r.check("s20-j 気温は25℃相当に直してから比べる(25℃固定なら補正前後で同じ)",
    L11 && L11.capWindow.tempC === 25 && L11.initialWindow.tempC === 25,
    L11 && [L11.capWindow.tempC, L11.initialWindow.tempC]);
  r.check("s20-k 画面側が深放電を数えられるよう、日ごとの最低電圧を60日ぶん渡す",
    L11 && L11.vminDays && L11.vminDays.length === 60 && typeof L11.vminFrom === "string"
    && L11.vminDays.filter((x) => typeof x === "number").length >= 55,
    L11 && { from: L11.vminFrom, n: L11.vminDays && L11.vminDays.length });
  r.check("s20-l 1日あたりの発電量・消費量(直近の中央値)を持つ",
    L11 && L11.loadWhPerDay === 100 && typeof L11.genWhPerDay === "number",
    L11 && { gen: L11.genWhPerDay, load: L11.loadWhPerDay });
  r.check("s20-m 発電ピークも初期と直近で持つ",
    L11 && L11.pvPeakNowW === 18.5 && L11.pvPeakInitialW === 18.5, L11 && [L11.pvPeakInitialW, L11.pvPeakNowW]);
  // ---- バッテリー交換の検出(現場で載せ替えている運用への対応) ----
  const L41 = ltHealth.sites.cam41;
  r.check("s20-o 収支で説明できない電圧の跳ねをバッテリー交換として検出する",
    L41 && L41.swaps.length === 1 && L41.lastSwapAt === ltSwapDate, L41 && { swaps: L41.swaps, want: ltSwapDate });
  r.check("s20-p 交換していない拠点は検出しない",
    L11 && L11.swaps.length === 0, L11 && L11.swaps);
  r.check("s20-q 容量は交換以降のデータだけで測り直す(交換後の500Wh/Vを拾う)",
    L41 && L41.capAfterSwap === true && L41.capacityNowAh > L11.capacityNowAh * 1.2,
    L41 && { こも池: L41.capacityNowAh, 祇園: L11.capacityNowAh, 交換後: L41.capDaysAfterSwap });
  r.check("s20-r 交換した拠点は「観測開始ごろとの比」を出さない(比較にならないため)",
    L41 && L41.degradePct === null && L41.capacityInitialAh === null, L41 && L41.degradePct);
  // ---- 定格容量(50Ah/20Ah)の自動判定と定格比 ----
  r.check("s20-s 測れた最大の容量から定格(50Ah/20Ah)を推定する",
    L11 && L11.ratedAh === 50 && L41 && L41.ratedAh === 50, [L11 && L11.ratedAh, L41 && L41.ratedAh]);
  r.check("s20-t 定格比(SOH)を出す。劣化した拠点ほど低い",
    L11 && L11.sohPct > 40 && L11.sohPct < 110 && L41 && L41.sohPct > L11.sohPct,
    { 祇園: L11 && L11.sohPct, こも池: L41 && L41.sohPct });
  // ---- へたり具合(1Ah取り出したときの電圧降下) ----
  r.check("s20-u 夜間の実測から 1Ahあたりの電圧降下[mV/Ah] を出す",
    L11 && Math.abs(L11.mvPerAhNow - 15) < 1.5 && L11.nightNights >= 2,
    L11 && { mv: L11.mvPerAhNow, nights: L11.nightNights });
  r.check("s20-v 表面電荷の影響を避けるため、前日が晴れた夜は放電の速さに使わない",
    L11 && typeof L11.nightGenMaxWh === "number"
    && L11.nightNights < ltHealth.sites.cam11.spanDays,
    L11 && { 上限: L11.nightGenMaxWh, 使った夜: L11.nightNights });

  // 交換した電池が新品とは限らない(臨時の予備で前より弱いこともある)
  const L42 = ltHealth.sites.cam42, L43 = ltHealth.sites.cam43;
  r.check("s20-w 交換後のほうが弱い電池でも検出し、容量はその日以降で測り直す(小さくなる)",
    L42 && L42.swaps.length === 1 && L42.lastSwapAt === ltSwapDate
    && L42.capAfterSwap === true && L42.capacityNowAh < L11.capacityNowAh,
    L42 && { swaps: L42.swaps, 容量: L42.capacityNowAh, 祇園: L11.capacityNowAh });
  r.check("s20-x 一日だけ跳ねて翌日戻る変化は交換とみなさない(天気由来)",
    L43 && L43.swaps.indexOf(dayKey(now - 30 * 24 * HOUR)) < 0, L43 && L43.swaps);
  r.check("s20-y 直近1〜2日の跳ねは、続くかどうか分かるまで交換と確定しない",
    L43 && L43.swaps.length === 0 && L43.lastSwapAt === null, L43 && L43.swaps);

  /* ---- 当日中の載せ替え(5分データの電圧の跳ね) ----
     日次の0時電圧だけでは交換を確かめるのに3日かかる。5分データには交換の瞬間が
     はっきり残っている(実データ: 北沢 9/29 15:58→16:03 11.34→12.30V、梅名樋管2号は
     作業中0V→12.48V)ので、これを見つけたらその場で確定する。 */
  const M = ltp.mod;
  const at = (hh, mm) => new Date(Date.parse(dayKey(now - 24 * HOUR) + "T00:00:00Z") - 9 * HOUR + (hh * 60 + mm) * 60000);
  const row = (hh, mm, bat, pv) => ({ siteId: "cam03", fetchedAt: at(hh, mm), bat, pv, loadW: 12 });
  const stepRows = [row(15, 48, 11.36, 0.2), row(15, 53, 11.35, 0.2), row(15, 58, 11.34, 0.2),
    row(16, 3, 12.30, 0.1), row(16, 8, 12.29, 0.1)];
  const dropRows = [row(16, 19, 11.41, 0.5), row(16, 25, 0, 0), row(16, 30, 0, 0), row(16, 52, 0, 0),
    row(17, 3, 12.48, 0.5)];
  const chargeRows = [row(9, 0, 12.20, 2), row(9, 5, 12.70, 12)];
  const gapRows = [row(9, 0, 12.10, 3), row(10, 10, 12.60, 3)];
  const fs1 = M.findIntradaySwap(stepRows), fs2 = M.findIntradaySwap(dropRows);
  r.check("s21-a 発電が増えずに電圧だけ跳ねた瞬間を、当日中の交換として見つける",
    fs1 && fs1.at === at(16, 3).toISOString() && fs1.vBefore === 11.34 && fs1.vAfter === 12.30, fs1);
  r.check("s21-b 交換作業中の0Vをはさんでも見つける",
    fs2 && fs2.at === at(17, 3).toISOString() && fs2.vAfter === 12.48, fs2);
  r.check("s21-c 充電で上がっただけ・通信が途切れていた間の上昇は交換とみなさない",
    M.findIntradaySwap(chargeRows) === null && M.findIntradaySwap(gapRows) === null,
    [M.findIntradaySwap(chargeRows), M.findIntradaySwap(gapRows)]);
  // 電池切れで負荷が切れた形(多呂樋管 9/30: 10.546V・負荷15.3W → 4:34 に 11.319V・負荷2.0W のまま)は交換ではない
  const cutRow = (hh, mm, bat, load) => ({ siteId: "cam14", fetchedAt: at(hh, mm), bat, pv: 0, loadW: load });
  const cutRows = [cutRow(4, 18, 10.546, 15.3), cutRow(4, 23, 10.546, 15.3), cutRow(4, 29, 10.546, 15.3),
    cutRow(4, 34, 11.319, 2.0), cutRow(4, 40, 11.319, 2.0), cutRow(4, 45, 11.363, 2.0), cutRow(4, 51, 11.376, 2.0)];
  r.check("s21-h 電池切れで負荷が切れて電圧が戻った形は、交換とみなさない",
    M.findIntradaySwap(cutRows) === null, M.findIntradaySwap(cutRows));
  /* 交換が何度もある拠点(中島樋管3号: 9/11・9/22)。いまの電池の区間がまだ短いときは、
     交換をまたがずに1つ前の電池の区間で仮置きする(以前は9/11をまたいで当てはまりが0.567になり消えていた)。 */
  const multi = { days: {} };
  let mv = 12.0;
  const bAt = dayKey(now - 20 * 24 * HOUR), cAt = dayKey(now - 3 * 24 * HOUR);   // 交換日(新しい電池の最初の日)
  for (let back = 45; back >= 1; back--) {
    const k = dayKey(now - back * 24 * HOUR);
    const b = LT_BAL[back % LT_BAL.length];
    if (k === bAt) mv = 12.4;                        // 1回目の交換
    if (k === cAt) mv = 12.5;                        // 2回目の交換(直近3日しかない)
    const e = { v0: Math.round(mv * 1000) / 1000, balWh: b, nightA: 1, nightVPerH: 0.015, vmin: 11.9, swapChecked: 4, dawnV: null };
    const prevK = dayKey(now - (back + 1) * 24 * HOUR);
    if (k === bAt) Object.assign(multi.days[prevK].cam54, { swapAt: at(16, 0).toISOString(), swapVBefore: 11.5, swapVAfter: 12.4 });
    multi.days[k] = { cam54: e };
    if (k === cAt) Object.assign(multi.days[prevK].cam54, { swapAt: at(16, 0).toISOString(), swapVBefore: 11.6, swapVAfter: 12.5 });
    // 1回目の交換より前は200Wh/V、交換後は400Wh/V
    mv += b / (k >= bAt ? 400 : 200);
  }
  const m54 = M.computeBatteryEndurance(multi, null).cam54;
  r.check("s21-i 交換が続く拠点は、交換をまたがず1つ前の電池の区間で容量を仮置きする(持ち比較から消えない)",
    m54 && typeof m54.capacityAh === "number" && m54.capPlaceholder === true && m54.fitR >= 0.9
    && m54.capWindow.from >= bAt && m54.capWindow.to < cAt,
    m54 && { cap: m54.capacityAh, r: m54.fitR, win: m54.capWindow, swaps: m54.swaps });
  const sum = M.summarizePowerDay(stepRows);
  r.check("s21-d 日次集計に交換の時刻と前後の電圧を持つ",
    sum.cam03 && sum.cam03.swapAt === at(16, 3).toISOString() && sum.cam03.swapVAfter === 12.3
    && sum.cam03.swapChecked === 4, sum.cam03);
  // 欠測(-0.001V)が混ざっても、0時電圧の平均や最低電圧に入れない(多呂樋管で0時電圧が8.2Vになった不具合)
  const glitchRows = [row(0, 3, 12.30, 0), row(0, 8, 12.29, 0), row(0, 13, -0.001, 0), row(0, 18, 12.28, 0), row(0, 23, 12.27, 0)];
  const gsum = M.summarizePowerDay(glitchRows).cam03;
  r.check("s21-d2 日次集計は欠測(0V付近)を0時電圧・最低電圧に入れない",
    gsum && gsum.v0 > 12.27 && gsum.v0 < 12.31 && gsum.vmin > 12.2, gsum);
  // 昨日の午後に載せ替えた拠点: 日次の段差だけなら3日待つが、5分データで見つけたらすぐ確定する
  const swapStore = { days: {} };
  for (let back = 40; back >= 1; back--) {
    const k = dayKey(now - back * 24 * HOUR);
    const b = LT_BAL[back % LT_BAL.length];
    swapStore.days[k] = { cam03: { v0: 12.0 + (back % 3) * 0.01, balWh: b, nightA: 1, nightVPerH: 0.015,
      vmin: 11.8, swapChecked: 4, dawnV: null } };
  }
  swapStore.days[dayKey(now - 24 * HOUR)].cam03.swapAt = at(16, 3).toISOString();
  swapStore.days[dayKey(now - 24 * HOUR)].cam03.swapVBefore = 11.34;
  swapStore.days[dayKey(now - 24 * HOUR)].cam03.swapVAfter = 12.3;
  const sw03 = M.computeBatteryEndurance(swapStore, null).cam03;
  r.check("s21-e 5分データで見つけた交換は3日待たずに確定し、翌日から新しい電池の日として数える",
    sw03 && sw03.lastSwapAt === dayKey(now) && sw03.lastSwapTime === at(16, 3).toISOString()
    && sw03.lastSwapVAfter === 12.3, sw03 && { at: sw03.lastSwapAt, time: sw03.lastSwapTime });
  r.check("s21-f 交換直後は容量を測り直し中として扱う(交換前の値で仮置き)",
    sw03 && sw03.capStale === true, sw03 && { stale: sw03.capStale, cap: sw03.capacityAh });
  /* 本番 9/30 1:29 の再計算で、前日に交換した4拠点が持ち比較から消えた。
     交換後の0時電圧(+1V前後の跳ね)が届いたことで、仮置きの容量の回帰が交換をまたいで壊れ、
     当てはまりが0.6を切って容量が出せなくなったため。交換より前の日だけで測ることを確かめる。 */
  const goodStore = { days: {} };
  let gv = 12.2;
  for (let back = 40; back >= 1; back--) {
    const k = dayKey(now - back * 24 * HOUR);
    const b = LT_BAL[back % LT_BAL.length];
    goodStore.days[k] = { cam03: { v0: Math.round(gv * 1000) / 1000, balWh: b, nightA: 1, nightVPerH: 0.015,
      vmin: 11.8, swapChecked: 4, dawnV: null } };
    gv += b / 400;                                    // 400Wh/V の電池(当てはまりは良い)
  }
  const yk = dayKey(now - 24 * HOUR);
  Object.assign(goodStore.days[yk].cam03, { swapAt: at(16, 3).toISOString(), swapVBefore: 11.34, swapVAfter: 12.3 });
  // 今日の0時電圧は交換後の電池の値(前日より1V高い)
  goodStore.days[dayKey(now)] = { cam03: { v0: Math.round((gv + 1.0) * 1000) / 1000, balWh: -30, nightA: 1,
    nightVPerH: 0.015, vmin: 12.2, swapChecked: 4, dawnV: null } };
  const g03 = M.computeBatteryEndurance(goodStore, null).cam03;
  r.check("s21-g 交換後の0時電圧が届いても、仮置きの容量は交換より前の日だけで測る(持ち比較から消えない)",
    g03 && typeof g03.capacityAh === "number" && g03.capStale === true && g03.fitR >= 0.9
    && g03.capWindow && g03.capWindow.to < g03.lastSwapAt,
    g03 && { cap: g03.capacityAh, r: g03.fitR, win: g03.capWindow, swap: g03.lastSwapAt });

  // 2回目は12時間たっていないので取りに行かない
  const ltp2 = await runPoll(ltSandbox, ltHandler, "lt2");
  r.check("s20-n 長期APIは12時間に1回だけ取りに行く",
    ltp2.calls.filter((u) => u.includes("/api/power/daily")).length === 0,
    ltp2.calls.filter((u) => u.includes("/api/power/daily")).length);
  fs.rmSync(ltSandbox, { recursive: true, force: true });

  /* 負荷切れを交換と見分けるようにしたので、それより前の版で集計した日(swapChecked: true)は取り直す。
     本番では梅名樋管2号に、下限で負荷が切れた日の誤った「交換」が8件残り、容量が出せなくなっていた。 */
  const resumSandbox = makeSandbox("resum");
  fs.mkdirSync(path.join(resumSandbox, "data"), { recursive: true });
  const oldKey = dayKey(now - 2 * 24 * HOUR);
  fs.writeFileSync(path.join(resumSandbox, "data", "power_daily.json"), JSON.stringify({ generatedAt: new Date(now).toISOString(),
    days: { [oldKey]: { cam11: { v0: 12.3, balWh: 10, nightA: 1, nightVPerH: 0.015, vmin: 12.0, swapChecked: true,
      swapAt: new Date(now - 2 * 24 * HOUR).toISOString() } } } }), "utf8");
  await runPoll(resumSandbox, (u) => {
    if (u.includes("mini.lhlab-vps.net/power/logs/")) return { text: async () => powerCsv(nightRows) };
    return handler(u);
  }, "resum1");
  const resum = JSON.parse(fs.readFileSync(path.join(resumSandbox, "data", "power_daily.json"), "utf8"));
  const re11 = resum.days[oldKey] && resum.days[oldKey].cam11;
  r.check("s21-j 古い版で集計した日は取り直し、誤って残った交換を消す",
    re11 && re11.swapChecked === 4 && re11.swapAt === undefined, re11);
  fs.rmSync(resumSandbox, { recursive: true, force: true });

  /* ---- 後片付け ---- */
  fs.rmSync(sandbox, { recursive: true, force: true });
  fs.rmSync(sandbox2, { recursive: true, force: true });
  fs.rmSync(sandbox3, { recursive: true, force: true });
  /* ---- s22: 2026-10-28 再点検で入れた規則 ---- */
  // 満充電で頭打ちの日(翌日0時電圧 >= 12.30V かつ収支が黒字)は容量の回帰に入れない
  {
    const ser = [];
    let v = 12.0;
    const balSeq = [-60, 40, -55, 80, -70, 30, -45, 90, -65, 25, -50, 70, -60, 35, -40, 55, -30, 65, -50, 45];
    for (let i = 0; i < 40; i++) {
      const b = balSeq[i % balSeq.length];
      const day = dayKey(now - (45 - i) * 24 * HOUR);
      ser.push({ day, d: { v0: Math.round(v * 1000) / 1000, balWh: b } });
      let nv = v + b / 500;
      if (nv > 12.35) nv = 12.35;                     // 満充電で頭打ち
      if (nv < 11.8) nv = 11.8;
      v = nv;
    }
    const capNew = M.capacityFromSeries(ser, null);
    const exp = 500 / 12.2 * 1.34;
    r.check("s22-a 頭打ちの日を除いて容量を測る(実際の容量に近い)",
      capNew && Math.abs(capNew.capAh - exp) / exp < 0.25, capNew && { cap: capNew.capAh, 期待: +exp.toFixed(1) });
  }
  {
    const rw = (hh, mm, bat, pv) => ({ siteId: "cam42", fetchedAt: at(hh, mm), bat, pv, loadW: 12 });
    const chg = [rw(9, 0, 13.31, 10), rw(9, 5, 13.32, 10), rw(9, 10, 14.29, 12), rw(9, 15, 14.30, 12)];
    const sw = [rw(15, 53, 11.35, 0.2), rw(15, 58, 11.34, 0.2), rw(16, 3, 12.30, 0.1), rw(16, 8, 12.29, 0.1)];
    r.check("s22-b 充電の段差(13.3→14.3V)は交換とみなさず、本物の交換(11.34→12.30V)は見つける",
      M.findIntradaySwap(chg) === null && !!M.findIntradaySwap(sw), [M.findIntradaySwap(chg), M.findIntradaySwap(sw)]);
  }
  r.check("s22-c 交換の再判定のための版が4", M.SWAP_CHECK_VERSION === 4, M.SWAP_CHECK_VERSION);
  {
    // 晴れた日の急上昇は充電、曇り・雨の日の急上昇だけが交換
    const jst = (h, m) => new Date(Date.UTC(2026, 11, 28, h - 9, m));
    const rows = (pv) => {
      const out = [];
      for (const id of ["cam01", "cam02", "cam03", "cam04", "cam08"]) {
        for (let m = 0; m <= 120; m += 5) out.push({ siteId: id, fetchedAt: jst(11, m), bat: 12.4, pv: pv, loadW: 12 });
      }
      return out;
    };
    const step = [{ siteId: "cam01", fetchedAt: jst(11, 56), bat: 12.39, pv: 0.3, loadW: 12 },
      { siteId: "cam01", fetchedAt: jst(12, 1), bat: 12.78, pv: 0.3, loadW: 12 }];
    r.check("s24-c 晴れている(全拠点の発電が大きい)ときの急上昇は交換とみなさない",
      M.findIntradaySwap(step, rows(25)) === null, M.findIntradaySwap(step, rows(25)));
    r.check("s24-d 曇り・雨(全拠点の発電が小さい)ときの急上昇は交換とみなす",
      !!M.findIntradaySwap(step, rows(2)), M.findIntradaySwap(step, rows(2)));
    const series = (skyW) => Array.from({ length: 24 }, (_, i) => {
      const bal = (i % 5 - 2) * 20;
      return { day: new Date(Date.UTC(2026, 10, 1 + i)).toISOString().slice(0, 10),
        d: { v0: (i > 12 ? 12.6 : 12.0) + (i % 5) * 0.01, balWh: i === 12 ? 0 : bal, skyW: skyW } };
    });
    r.check("s24-e 日次の段差も、晴れた日なら交換とみなさず、曇り・雨の日なら交換とする",
      M.detectBatterySwaps(series(25)).length === 0 && M.detectBatterySwaps(series(2)).length === 1,
      [M.detectBatterySwaps(series(25)), M.detectBatterySwaps(series(2))]);
  }
  {
    // カメラの焼き込み時刻: 1文字ごとに白と黒が入れ替わっていても読める
    const O = await import("../scripts/osdread.mjs");
    const w = 1920, h = 80, gray = Buffer.alloc(w * h, 128);
    const G = Object.assign({ ":": "00001818000000181800", "-": "0000000000fe00000000" }, O.GLYPHS);
    const text = "12-29-2026 Tue 07:39:59";
    [...text].forEach((ch, i) => {
      if (!G[ch]) return;
      const fg = i % 3 === 0 ? 255 : 0;
      for (let r = 0; r < 10; r++) {
        const b = parseInt(G[ch].substr(r * 2, 2), 16);
        for (let c = 0; c < 8; c++) {
          if (!((b >> (7 - c)) & 1)) continue;
          for (let dy = 0; dy < 3; dy++) for (let dx = 0; dx < 3; dx++) gray[(5 + r * 3 + dy) * w + 700 + i * 24 + c * 3 + dx] = fg;
        }
      }
    });
    const got = O.readOsdTime(gray, w, h);
    r.check("s25-a 白黒が1文字ごとに入れ替わる時刻表示を読める(MM-DD-YYYY)",
      got && got.hh === 7 && got.mm === 39 && got.ss === 59 && got.date === "2026-12-29", got);
    r.check("s25-b 文字の無い画像は読めないとする", O.readOsdTime(Buffer.alloc(w * h, 128), w, h) === null);
  }
  r.check("s22-d 放電速度(mV/Ah)に使う夜の上限電圧が12.25V", M.BATTERY_MV_MAX_V0 === 12.25, M.BATTERY_MV_MAX_V0);

  /* ---- s23: 劣化スコア(10.0満点・高いほど良好)。点数は「前日の最大電圧からの降下量(同じ日の全拠点の中央値との倍率)」だけ。13Vに一度も届かない「論外」は目印 ---- */
  {
    const mk = (o) => Object.assign({ mains: false, lastSwapAt: null, capDaysAfterSwap: null }, o || {});
    const sitesD = {
      a: mk(), b: mk(), c: mk(), d: mk(), e: mk(),
      miss: mk(),                                                     // 直近の晴れた日に一度も13Vに届かない
      twice: mk(),                                                    // 直近の晴れた3日のうち2日届かないが、1日は届いた
      once: mk(),                                                     // 届かなかったのは直近3日のうち1日だけ
      fast: mk(),                                                     // 前夜の降下が速く、下限まで短い。最大電圧からの降下も大きい(全拠点の1.6倍)
      slow: mk(),                                                     // 最大電圧からの降下が小さい(全拠点の0.7倍)
      cam03: mk(),                                                    // 下限9.5V
      swapped: mk({ lastSwapAt: dayKey(now - 20 * 24 * HOUR), capDaysAfterSwap: 20 }),
      fresh: mk({ lastSwapAt: dayKey(now - 3 * 24 * HOUR), capDaysAfterSwap: 3 }),
      pre: mk({ lastSwapAt: dayKey(now), capDaysAfterSwap: 0 }),     // 今日交換: 交換後の実測が無い
      mains: mk({ mains: true })
    };
    const dayMapD = {}, daysD = [];
    for (let back = 30; back >= 0; back--) {
      const k = dayKey(now - back * 24 * HOUR);
      daysD.push(k);
      dayMapD[k] = {};
      const cloudy = back % 5 === 0 && back > 0;       // 5日に1日は全拠点が届かない曇りの日
      Object.keys(sitesD).forEach((id) => {
        let vmax = cloudy ? 12.7 : 13.6;
        if (!cloudy && id === "miss") vmax = back <= 6 ? 12.8 : 13.6;                        // 直近の晴れた日はずっと届かない
        if (!cloudy && id === "twice" && (back === 1 || back === 2)) vmax = 12.8;
        if (!cloudy && id === "once" && back === 1) vmax = 12.8;
        if (id === "swapped" && !cloudy && k < dayKey(now - 20 * 24 * HOUR)) vmax = 12.8;    // 交換前は届かなかった
        const night = id === "fast" ? 0.06 : 0.012;                                          // V/h
        // 前日の最大電圧(peakV)から翌朝の夜明け前(dawnV)までの降下[V]。天気で全拠点が一緒に上下する(曇りの日は0.3V・晴れの日は0.8V)。
        // その日の dawnV = 前日の peakV − 降下量。降下量には拠点ごとの倍率を掛ける。
        const mult = id === "fast" ? 1.6 : id === "slow" ? 0.7 : 1.0;
        const dropToday = (cloudy ? 0.3 : 0.8) * mult;
        dayMapD[k][id] = { v0: id === "cam03" ? 10.0 : 12.0, vmax, nightVPerH: night, peakV: 13.5, dawnV: 13.5 - dropToday };
        if (id === "pre" && back === 0) { delete dayMapD[k][id].nightVPerH; delete dayMapD[k][id].dawnV; }
      });
    }
    M.attachDegradation(sitesD, dayMapD, daysD);
    const D = (id) => sitesD[id].degrade;
    const part = (id, key) => (D(id).parts || []).find((q) => q.key === key);
    r.check("s23-a 曇りの日は数えず、毎回届く拠点は「論外」にならない。満充電は点数に入れない(評価は前夜の降下だけ)",
      !part("a", "charge") && D("a").fail13 === false && D("a").reach.days >= 15 && D("a").parts.length === 1 && D("a").parts[0].key === "drop", D("a"));
    r.check("s23-b 直近の晴れた3日に一度も13Vへ届かない拠点は「論外」。ただし点数は下げず、前夜の降下だけで決まる",
      D("miss").fail13 === true && D("miss").gradeLabel === "論外" && D("miss").cappedBy === null
      && Math.abs(D("miss").score - part("miss", "drop").score) < 0.06 && D("miss").score > 3.9, D("miss"));
    r.check("s23-b2 直近の晴れた3日のうち1日でも13Vに届いていれば、2日届かなくても論外にしない",
      D("twice").fail13 === false && D("twice").reach.recentMissed === 2 && D("twice").gradeLabel !== "論外", D("twice").reach);
    r.check("s23-c 届かなかったのが直近の晴れた3日のうち1日だけなら論外にしない", D("once").fail13 === false && D("once").reach.recentMissed === 1, D("once"));
    r.check("s23-d 下限までの時間は点数に使わず、持ちの概算・ラベル用に残す(0時12.0V・0.012V/h・下限11.5V → 約42時間)",
      D("a").floor && Math.abs(D("a").floor.hours - 41.7) < 0.2 && !part("a", "floor"), D("a").floor);
    r.check("s23-e 最大電圧からの降下が大きいと点数が下がり(全拠点の1.6倍 → 0点)、小さいと10点(0.7倍)。全拠点と同じ(1.0倍)は6.3点",
      part("fast", "drop").score === 0 && part("slow", "drop").score === 10 && Math.abs(part("a", "drop").score - 6.3) < 0.06
      && part("fast", "drop").value === 1.6 && D("fast").floor.hours < 12, [part("fast", "drop"), part("slow", "drop"), part("a", "drop")]);
    r.check("s23-f 下限は拠点ごと(北沢cam03は9.5V: 10.0V − 9.5V = 0.5V → 約42時間)",
      D("cam03").floor.floorV === 9.5 && Math.abs(D("cam03").floor.hours - 41.7) < 0.2, D("cam03").floor);
    r.check("s23-g 点数は最大電圧からの降下の点そのもの。確度は実測の日があれば「高」",
      Math.abs(D("a").score - part("a", "drop").score) < 0.06 && D("a").confidence === "高" && D("a").drop.days.length === 5, D("a"));
    r.check("s23-h 交換した拠点は交換後の日だけで数える(交換前に届かなかった分は引きずらない)",
      D("swapped").fail13 === false && D("swapped").reach.rate === 1, D("swapped").reach);
    r.check("s23-i 交換直後の拠点も採点する(交換後の日・夜だけで数え、確度は「低」)／常時電源は対象外",
      typeof D("fresh").score === "number" && D("fresh").fresh === true && D("fresh").confidence === "低"
      && D("fresh").reach.days <= 4 && sitesD.mains.degrade === undefined, D("fresh"));
    r.check("s23-o 交換後の夜の実測が無い拠点も必ず採点する(消費電流と全拠点の標準の降下から見込み・確度「低」・交換前の値は使わない)",
      typeof D("pre").score === "number" && D("pre").estimated === true && D("pre").confidence === "低" && D("pre").floor.estimated === true && D("pre").floor.day === null
      && part("pre", "drop").estimated === true && Math.abs(D("pre").score - 6.3) < 0.06, D("pre"));
    r.check("s23-j 区分は 8.0以上=良好 / 6.0以上=経過観察 / 4.0以上=交換を検討 / 未満=要交換",
      M.degradeGradeOf(8.0).label === "良好" && M.degradeGradeOf(7.9).label === "経過観察" && M.degradeGradeOf(5.9).label === "交換を検討"
      && M.degradeGradeOf(3.9).label === "要交換", [8.0, 7.9, 5.9, 3.9].map((v) => M.degradeGradeOf(v).label));
    r.check("s23-k 点数は小数1桁で0〜10に収まり、容量・朝の回復は使わない",
      ["a", "miss", "fast", "once"].every((id) => D(id).score >= 0 && D(id).score <= 10 && Math.abs(D(id).score * 10 - Math.round(D(id).score * 10)) < 1e-9)
      && D("a").parts.every((q) => q.key === "drop"), D("a").parts.map((q) => q.key));
    r.check("s24-a 中継サーバーの行は「機器の計測時刻」を行の時刻−経過秒(日本時間)で記録する(止まった機器は進まない)",
      M.deviceTimeFromAge(new Date("2026-12-26T21:07:36.000Z"), 300) === "2026-12-27 06:02:36"
      && M.deviceTimeFromAge(new Date("2026-12-26T21:07:36.000Z"), 23947) === "2026-12-26 23:28:29"
      && M.deviceTimeFromAge(new Date("2026-12-26T21:07:36.000Z"), null) === "",
      [M.deviceTimeFromAge(new Date("2026-12-26T21:07:36.000Z"), 300), M.deviceTimeFromAge(new Date("2026-12-26T21:07:36.000Z"), 23947)]);
    r.check("s24-b CSVの経過秒(age_s)を読む",
      (() => { const row = "2026-12-26T21:07:36+00:00,17,中郷第２樋管,solar,ok,正常,300,1,1,0.0,11543,5,10,-5,1,1,1,3.0,0.0,0.0";
        const o = M.parsePowerCsv("timestamp,id,name,source,status,detail,age_s,pv_mv,pv_ma,pv_w,bat_mv,bat_charge_ma,bat_discharge_ma,bat_net_ma,ld1_ma,ld2_ma,ld3_ma,load_w,gen_wh_today,load_wh_today\n" + row);
        return o.length === 1 && o[0].ageS === 300; })());
    r.check("s23-m 下限の表がindex.htmlと同じ(既定11.5V・北沢9.5V・多呂/梅名2号/芝橋/桜川/中村橋/幸原山橋/中島樋管1号・3号10.5V)",
      M.batteryFloorVoltage("cam11") === 11.5 && M.batteryFloorVoltage("cam03") === 9.5
      && ["cam14", "cam09", "cam43", "cam52", "cam42", "cam55", "cam54", "cam53"].every((id) => M.batteryFloorVoltage(id) === 10.5), M.BATTERY_FLOOR_OVERRIDE_V);
    r.check("s23-p 天気で全拠点が一緒に上下しても倍率は変わらない(曇りの日0.3V・晴れの日0.8Vでも、同じ拠点は同じ倍率)",
      D("fast").drop.days.length === 5 && D("fast").drop.days.every((x) => x.ratio === 1.6) && D("fast").drop.days.some((x) => x.fleetV < 0.5) === false, D("fast").drop);
  }
  {
    // 降下量の外れ値・曇りの日・交換前の値の扱い
    const sitesP = {}, ids = ["a", "b", "c", "d", "e"];
    ids.forEach((id) => { sitesP[id] = { mains: false, lastSwapAt: null, capDaysAfterSwap: null }; });
    sitesP.e.lastSwapAt = dayKey(now - 3 * 24 * HOUR); sitesP.e.capDaysAfterSwap = 3;
    const dm = {}, dd = [];
    for (let back = 9; back >= 0; back--) {
      const k = dayKey(now - back * 24 * HOUR); dd.push(k); dm[k] = {};
      ids.forEach((id) => {
        let drop = 0.5;
        if (back === 0) drop = null;                                   // 今朝の夜明け前の電圧がまだ無い
        if (back === 1 && id === "b") drop = -0.4;                     // 負の降下(欠測・載せ替え)は使わない
        if (back === 2 && id === "b") drop = 3.1;                      // 大きすぎる降下も使わない
        if (back === 4) drop = 0.03;                                   // ほぼ降下が無い日(全拠点の中央値が小さい)は比べない
        if (id === "e" && back >= 3) drop = 1.5;                       // eは3日前に交換: 交換前の大きい降下は使わない
        dm[k][id] = { v0: 12.0, vmax: 13.5, nightVPerH: 0.012, peakV: 13.5, dawnV: drop === null ? null : 13.5 - drop };
      });
    }
    M.attachDegradation(sitesP, dm, dd);
    const P = (id) => sitesP[id].degrade;
    r.check("s23-q 負の降下・大きすぎる降下・全拠点でほぼ降下が無い日・夜明け前の電圧が無い日は使わず、交換前の日も使わない",
      P("b").drop.days.every((x) => x.dropV > 0 && x.dropV < 3 && x.day !== dayKey(now - 4 * 24 * HOUR) && x.day !== dayKey(now))
      && !P("b").drop.days.some((x) => x.day === dayKey(now - 1 * 24 * HOUR) || x.day === dayKey(now - 2 * 24 * HOUR)) && P("b").drop.days.length === 5
      && P("e").drop.days.every((x) => x.day > dayKey(now - 3 * 24 * HOUR)) && P("e").drop.days.length <= 2, [P("b").drop, P("e").drop]);
  }
  {
    // 日次集計: 日中の最大電圧(peakV)と、その日の夜明け前(日の出の30分前)の電圧(dawnV)。日の出の時刻は三島市の計算値
    const rise = M.sunriseMsJst(dayKey(now - 24 * HOUR));
    const riseJst = new Date(rise + 9 * HOUR);
    const riseMin = riseJst.getUTCHours() * 60 + riseJst.getUTCMinutes();
    const mkDay = (litAtDawn) => {
      const rows = [];
      for (let m = 0; m <= 23 * 60 + 55; m += 5) {
        const hh = Math.floor(m / 60), mm = m % 60;
        let bat, pv = 0;
        if (m < riseMin - 20) bat = 12.5;                                // 夜明け前: 12.5V
        else if (hh < 12) bat = 12.6 + (m - 360) / 360 * 0.6;            // 朝は上昇(12:00で13.2V)
        else if (m === 12 * 60) bat = 13.2;
        else if (hh < 17) bat = 13.2 - (m - 720) / 300 * 0.2;
        else bat = 13.0 - Math.min(0.9, (m - 1020) / 300 * 0.9);
        if (hh >= 8 && hh < 17) pv = 20;
        if (litAtDawn && m >= riseMin - 40 && m <= riseMin - 20) pv = 5;  // 夜明け前なのに発電がある
        rows.push(row(hh, mm, Math.round(bat * 1000) / 1000, pv));
      }
      return rows;
    };
    const dsum = M.summarizePowerDay(mkDay(false)).cam03;
    const lsum = M.summarizePowerDay(mkDay(true)).cam03;
    r.check("s23-r 日次集計は日中の最大電圧と、夜明け前(日の出の30分前)の電圧を持つ。夜明け前に発電があれば夜明け前の電圧は出さない",
      dsum && dsum.peakV === 13.2 && dsum.dawnV === 12.5 && lsum.peakV === 13.2 && lsum.dawnV === null, [dsum, lsum, riseMin]);
    r.check("s23-s 三島市の日の出の計算(12/18=6:45〜6:52、6/21=4:20〜4:35 JST)",
      riseMin >= 6 * 60 + 45 && riseMin <= 6 * 60 + 52, riseMin);
  }
  // 曇りが続いた直後の最初の晴れ間は、深く放電した電池が戻りきれないので「届かなかった」と数えない
  {
    // 電池を約10日ごとに載せ替える拠点: 組が9つでも、当てはまりが良ければ容量を出す(測定中のままにしない)
    const mk = (noise) => {
      const ser = []; let v = 12.0;
      const bal = [-60, 70, -50, 80, -70, 60, -55, 90, -65, 45];
      for (let i = 0; i < 10; i++) {
        ser.push({ day: dayKey(now - (12 - i) * 24 * HOUR), d: { v0: Math.round(v * 1000) / 1000, balWh: bal[i] } });
        const rnd = [0.9, -0.7, 0.2, -0.95, 0.6, -0.1, 0.8, -0.5, 0.3, -0.85][i];   // 収支と無関係なばらつき
        v += (noise ? 0 : bal[i] / 400) + noise * rnd;
      }
      return ser;
    };
    const good = M.capacityFromSeries(mk(0), null);
    const bad = M.capacityFromSeries(mk(0.45), null);
    r.check("s22-g 組が10に満たなくても、当てはまりが非常に良ければ容量を出す。悪ければ出さない",
      !!good && good.pairs < M.BATTERY_MIN_DAYS && good.r >= 0.85 && !bad, { good: good && { pairs: good.pairs, r: good.r }, bad });
  }
  {
    const sitesC = { a: {}, b: {}, c: {}, d: {}, x: {} };
    Object.values(sitesC).forEach((o) => Object.assign(o, { mains: false, lastSwapAt: null, capDaysAfterSwap: null }));
    const dm = {}, dd = [];
    for (let back = 12; back >= 0; back--) {
      const k = dayKey(now - back * 24 * HOUR);
      dd.push(k); dm[k] = {};
      const cloudy = back === 4 || back === 5;      // 2日続いた曇りのあとで晴れ
      Object.keys(sitesC).forEach((id) => {
        let vmax = cloudy ? 12.5 : 13.6;
        if (id === "x" && (back === 3 || back === 2)) vmax = 12.8;   // 晴れ間の最初の日と2日目に届かず、3日目に届いた
        dm[k][id] = { v0: 12.0, vmax, nightVPerH: 0.012 };
      });
    }
    M.attachDegradation(sitesC, dm, dd);
    r.check("s23-n 曇り明けの最初の晴れ間は数えない(その日と翌日に届かなくても、直近の晴れた3日で届かなかったのは1日)",
      sitesC.x.degrade.fail13 === false && sitesC.x.degrade.reach.recentMissed === 1, sitesC.x.degrade.reach);
  }
  r.check("s23-l 持ちの計算結果(battery_health.json)に劣化スコアが入る",
    !!(health && health.sites.cam11 && health.sites.cam11.degrade && "score" in health.sites.cam11.degrade && Array.isArray(health.sites.cam11.degrade.parts)),
    health && health.sites.cam11 && health.sites.cam11.degrade);

  r.check("s10-a リポジトリのdata/を汚さない(テストの前後で中身が同じ)", dataDirStamp() === DATA_STAMP_BEFORE, "repo/data");

  return r.finish();
}

if (process.argv[1] && process.argv[1].endsWith("test_poll.mjs")) {
  run().then((c) => process.exit(c.fail ? 1 : 0));
}
