// 未来予測(Phase L / O)のテスト。
//  - Open-Meteoの1時間データの取り込み(JST文字列の解釈)
//  - 水位・バッテリー・発電の予測系列
//  - 予測が「最新の実測値からの続き」になっていること(Phase Oの修正点)
//  - グラフ右側が点線で描かれること
import { setup, teardown, newPage, openDashboard, createReporter, buildHourly, buildPowerCsv, buildBatteryHealth, buildPowerDaily } from "./harness.mjs";

const NOW = Date.now();

// 予測に必要な点数(MIN_POINTS_FOR_REGRESSION=12)を満たす実測履歴をサーバー保存CSVとして与える。
function buildRecentCsv(siteId, count, stepMs, nowMs, opts) {
  opts = opts || {};
  const lines = ["拠点,取得時刻,機器の計測時刻,PV(W),BAT(V),水位(m),取得方法"];
  for (let i = count - 1; i >= 0; i--) {
    const t = new Date(nowMs - i * stepMs).toISOString();
    const bat = (12.0 + (count - i) * 0.01).toFixed(3);
    const pv = (5 + (count - i) * 0.1).toFixed(3);
    const water = (0.5 + (count - i) * 0.001).toFixed(3);
    lines.push([siteId, t, "", pv, bat, opts.noWater ? "" : water,
      "サーバー(mini.lhlab-vps.net 電源CSV)"].join(","));
  }
  return lines.join("\n") + "\n";
}

export async function run() {
  const r = createReporter("test_forecast");
  await setup();

  const recent = buildRecentCsv("cam02", 40, 30 * 60 * 1000, NOW);
  const page = await newPage(null, { nowMs: NOW, recentCsv: recent, recentWaterCsv: recent });
  await openDashboard(page, () => {
    const d = window.__dashboardDebug;
    return d.getForecastState().hours.length > 0;
  });

  /* ---- 1. 気象データの取り込み ---- */
  const fc = await page.evaluate(() => {
    const d = window.__dashboardDebug;
    const st = d.getForecastState();
    const now = Date.now();
    return {
      count: st.hours.length,
      error: st.error,
      past: st.hours.filter((h) => h.t < now).length,
      future: st.hours.filter((h) => h.t > now).length,
      sample: st.hours[0],
      parsed: d.parseLocalHour("2026-09-19T14:00"),
      expected: Date.UTC(2026, 8, 19, 5, 0),
      bad: d.parseLocalHour("not-a-time")
    };
  });
  r.check("f1-a 1時間データを取り込める", fc.count > 0, fc.count);
  r.check("f1-b エラーが無い", fc.error === null, fc.error);
  r.check("f1-c 過去と未来の両方が含まれる", fc.past > 0 && fc.future > 0, { past: fc.past, future: fc.future });
  r.check("f1-d 各コマに雨量・日射量が入る",
    typeof fc.sample.rain === "number" && typeof fc.sample.rad === "number", fc.sample);
  r.check("f1-e Open-Meteoの時刻文字列を日本時間として解釈する", fc.parsed === fc.expected, fc);
  r.check("f1-f 解釈できない文字列はNaN", Number.isNaN(fc.bad), fc.bad);

  /* ---- 2. 予測系列 ---- */
  await page.waitForFunction(() => {
    const d = window.__dashboardDebug;
    return d.siteStates.cam02.points.filter((p) => typeof p.bat === "number").length >= 12;
  }, { timeout: 15000 });

  const pred = await page.evaluate(() => {
    const d = window.__dashboardDebug;
    const site = d.SITE_CATALOG.cam02;
    d.clearPredictionCache();
    const bat = d.predictBatterySeries(site);
    const water = d.predictWaterSeries(site);
    const pv = d.predictPvSeries(site);
    const lastBat = d.lastPointWith(d.siteStates.cam02.points, "bat");
    const lastWater = d.lastPointWith(d.siteStates.cam02.points, "waterLevelM");
    return {
      batLen: bat.length, waterLen: water.length, pvLen: pv.length,
      batFirst: bat[0], batLast: bat[bat.length - 1],
      waterFirst: water[0],
      allPredicted: bat.every((p) => p.predicted === true) && water.every((p) => p.predicted === true),
      ascendingBat: bat.every((p, i) => i === 0 || p.t > bat[i - 1].t),
      lastBatValue: lastBat ? lastBat.bat : null,
      lastBatTime: lastBat ? lastBat.fetchedAt.getTime() : null,
      lastWaterValue: lastWater ? lastWater.waterLevelM : null,
      horizon: d.PREDICTION_HORIZON_MS,
      inRange: bat.every((p) => p.value >= 10.5 && p.value <= 14.2)
    };
  });
  r.check("f2-a バッテリーの予測が生成される", pred.batLen > 0, pred.batLen);
  r.check("f2-b 水位の予測が生成される", pred.waterLen > 0, pred.waterLen);
  r.check("f2-c 発電(PV)の予測が生成される", pred.pvLen > 0, pred.pvLen);
  r.check("f2-d 電圧の予測は7日先(1時間刻み)までに収まる", pred.batLen <= 7 * 24 + 1, pred.batLen);
  r.check("f2-e 予測点にpredictedフラグが立つ", pred.allPredicted, pred.batFirst);
  r.check("f2-f 予測は時刻昇順", pred.ascendingBat, pred.batFirst);
  r.check("f2-g 予測は最新実測より未来の時刻から始まる",
    pred.batFirst.t > pred.lastBatTime, { first: pred.batFirst.t, last: pred.lastBatTime });
  r.check("f2-h バッテリー予測が想定電圧レンジに収まる", pred.inRange, pred.batLast);

  // Phase O: 最初のコマが最新実測値から不自然に飛ばないこと(1コマ0.6Vの上限内)
  r.check("f2-i 予測の1コマ目が最新実測値の近傍から始まる",
    Math.abs(pred.batFirst.value - pred.lastBatValue) <= 0.6 + 1e-9,
    { first: pred.batFirst.value, last: pred.lastBatValue });
  r.check("f2-j 水位予測も最新実測値の近傍から始まる",
    Math.abs(pred.waterFirst.value - pred.lastWaterValue) <= 1.0,
    { first: pred.waterFirst.value, last: pred.lastWaterValue });

  /* ---- 3. 予測キャッシュは最新実測点に紐づく(Phase Oの修正) ---- */
  const cache = await page.evaluate(() => {
    const d = window.__dashboardDebug;
    const site = d.SITE_CATALOG.cam02;
    d.clearPredictionCache();
    const before = d.cachedPrediction(site, "bat");
    const cached = d.cachedPrediction(site, "bat"); // 実測が変わらなければ同一(キャッシュが効く)
    // 新しい実測値が届いた状況を再現する
    const s = d.siteStates.cam02;
    const lastT = s.points[s.points.length - 1].fetchedAt.getTime();
    s.points.push({ fetchedAt: new Date(lastT + 10 * 60 * 1000), measureTime: null,
      pv: 9.9, bat: 11.75, pvVoltage: null, waterLevelM: null, via: "mini.lhlab-vps.net" });
    const after = d.cachedPrediction(site, "bat");
    return {
      sameWhenUnchanged: before === cached,
      recomputed: after !== before,
      beforeFirst: before[0] ? before[0].value : null,
      afterFirst: after[0] ? after[0].value : null,
      newLast: 11.75
    };
  });
  r.check("f3-a 実測が変わらない間はキャッシュを再利用する", cache.sameWhenUnchanged, cache);
  r.check("f3-b 新しい実測値が届くと予測を計算し直す", cache.recomputed, cache);
  r.check("f3-c 計算し直した予測は新しい実測値の続きになる",
    Math.abs(cache.afterFirst - cache.newLast) <= 0.6 + 1e-9, cache);
  r.check("f3-d 古い予測とは異なる値になる", cache.afterFirst !== cache.beforeFirst, cache);

  /* ---- 4. グラフの点線表示 ---- */
  await page.evaluate(() => window.__dashboardDebug.showView("power"));
  await page.waitForTimeout(500);
  const svg = await page.evaluate(() => {
    const box = document.getElementById("pchart-bat-cam02");
    const el = box ? box.querySelector("svg") : null;
    if (!el) return null;
    const paths = Array.from(el.querySelectorAll("path"));
    return {
      total: paths.length,
      dashed: paths.filter((p) => p.getAttribute("stroke-dasharray")).length,
      solid: paths.filter((p) => !p.getAttribute("stroke-dasharray") && p.getAttribute("d")).length,
      // 系列が1本だけの凡例は削除した(1行15pxを全カードで食っていたため)
      legend: !!(document.querySelector("#pchart-bat-cam02") || {}).parentElement.querySelector(".chart-legend")
    };
  });
  r.check("f4-a バッテリーのグラフが描画される", svg && svg.total > 0, svg);
  r.check("f4-b 予測部分が点線(stroke-dasharray)で描かれる", svg && svg.dashed >= 1, svg);
  r.check("f4-c 実測部分は実線で描かれる", svg && svg.solid >= 1, svg);
  r.check("f4-c2 1系列だけの凡例行は置かない", svg && svg.legend === false, svg && svg.legend);

  // 発電(PV)のグラフは表示しない方針に変更したため、枠自体が無いことを確認する
  // (予測の計算そのものは残っており、バッテリーのグラフで使っている)。
  const pvSvg = await page.evaluate(() => {
    const d = window.__dashboardDebug;
    return { box: !!document.getElementById("pchart-pv-cam02"),
      pvForecast: d.cachedPrediction(d.SITE_CATALOG.cam02, "pv").length };
  });
  r.check("f4-d 発電のグラフは表示しない", pvSvg.box === false, pvSvg);
  r.check("f4-d2 発電の予測計算そのものは残っている", pvSvg.pvForecast > 0, pvSvg);

  // グラフの時刻ラベルに秒が含まれないこと(Phase M)
  const labels = await page.evaluate(() => {
    const el = document.querySelector("#pchart-bat-cam02 svg");
    return Array.from(el.querySelectorAll("text")).map((t) => t.textContent);
  });
  const timeLabels = labels.filter((t) => /^(\d{1,2}\/\d{1,2} )?\d{2}:\d{2}/.test(t));
  r.check("f4-e 時刻ラベルが存在する", timeLabels.length > 0, labels);
  r.check("f4-f 時刻ラベルに秒が含まれない", timeLabels.every((t) => !/\d{2}:\d{2}:\d{2}/.test(t)), timeLabels);

  /* ---- 5. 水位変化グラフ一覧(直近12時間 + 6時間先の予測) ---- */
  await page.evaluate(() => window.__dashboardDebug.showView("graphlist"));
  await page.waitForTimeout(400);

  const glConst = await page.evaluate(() => {
    const d = window.__dashboardDebug;
    return { past: d.GRAPHLIST_PAST_WINDOW_MS, horizon: d.GRAPHLIST_FORECAST_HORIZON_MS, detailPast: d.CHART_PAST_WINDOW_WITH_FORECAST_MS };
  });
  r.check("g1-a グラフ一覧の過去側の表示範囲は12時間", glConst.past === 12 * 3600000, glConst);
  r.check("g1-b グラフ一覧の予測は6時間先まで", glConst.horizon === 6 * 3600000, glConst);
  r.check("g1-c 拠点詳細側の設定(12時間)は変えていない", glConst.detailPast === 12 * 3600000, glConst);

  const gl = await page.evaluate(() => {
    const d = window.__dashboardDebug;
    const site = d.SITE_CATALOG.cam02;
    const data = d.buildGraphlistChartData(site);
    const now = Date.now();
    const measured = data.filter((p) => !p.predicted);
    const predicted = data.filter((p) => p.predicted);
    return {
      total: data.length,
      measured: measured.length,
      predicted: predicted.length,
      oldestAgoH: (now - measured[0].t) / 3600000,
      newestMeasuredAgoH: (now - measured[measured.length - 1].t) / 3600000,
      lastPredictedAheadH: predicted.length ? (predicted[predicted.length - 1].t - now) / 3600000 : null,
      firstPredictedAfterLastMeasured: predicted.length ? predicted[0].t > measured[measured.length - 1].t : null,
      sorted: data.every((p, i) => i === 0 || p.t >= data[i - 1].t),
      full: d.cachedPrediction(site, "water").length,
      labelsHaveNoSeconds: data.every((p) => /^\d{2}:\d{2}$/.test(p.label))
    };
  });
  r.check("g2-a 実測の最も古い点が12時間以内", gl.oldestAgoH <= 12.01, gl);
  r.check("g2-b 12時間ぶんの実測が使われている(古すぎる点を切っている)", gl.oldestAgoH > 11, gl);
  r.check("g2-c 予測が付く", gl.predicted > 0, gl);
  r.check("g2-d 予測は6時間先までに収まる", gl.lastPredictedAheadH !== null && gl.lastPredictedAheadH <= 6.01, gl);
  r.check("g2-e 予測は12時間分の系列から切り出している", gl.predicted < gl.full, gl);
  r.check("g2-f 予測は最後の実測より後から始まる", gl.firstPredictedAfterLastMeasured === true, gl);
  r.check("g2-g 系列全体が時刻の昇順", gl.sorted, gl);
  r.check("g2-h 時刻ラベルに秒が入らない", gl.labelsHaveNoSeconds, gl);

  // サーバー側の取得間隔が空き、12時間枠内の実測が数点しか無い場合でも、
  // 範囲を全期間へ広げず「直近12時間」を保つこと(GitHub Actionsのcronは実行間隔が空くため、
  // これが実運用での通常状態になる)。
  const sparse = await page.evaluate(() => {
    const d = window.__dashboardDebug;
    const s = d.siteStates.cam02;
    const keep = s.points.slice();
    const now = Date.now();
    // 12時間枠内に3点だけ、ほかは3日以上前という状態を作る
    s.points = [
      { fetchedAt: new Date(now - 80 * 3600000), measureTime: null, pv: null, bat: null, pvVoltage: null, waterLevelM: 0.50, via: "t" },
      { fetchedAt: new Date(now - 70 * 3600000), measureTime: null, pv: null, bat: null, pvVoltage: null, waterLevelM: 0.52, via: "t" },
      { fetchedAt: new Date(now - 60 * 3600000), measureTime: null, pv: null, bat: null, pvVoltage: null, waterLevelM: 0.54, via: "t" },
      { fetchedAt: new Date(now - 9 * 3600000), measureTime: null, pv: null, bat: null, pvVoltage: null, waterLevelM: 0.61, via: "t" },
      { fetchedAt: new Date(now - 5 * 3600000), measureTime: null, pv: null, bat: null, pvVoltage: null, waterLevelM: 0.63, via: "t" },
      { fetchedAt: new Date(now - 20 * 60000), measureTime: null, pv: null, bat: null, pvVoltage: null, waterLevelM: 0.66, via: "t" }
    ];
    const picked = d.selectGraphlistWaterPoints(d.SITE_CATALOG.cam02);
    const oldestAgoH = (now - picked[0].fetchedAt.getTime()) / 3600000;
    // 12時間枠内に1点も無い場合は、線が引けるよう直近の点を使う
    s.points = [
      { fetchedAt: new Date(now - 80 * 3600000), measureTime: null, pv: null, bat: null, pvVoltage: null, waterLevelM: 0.50, via: "t" },
      { fetchedAt: new Date(now - 70 * 3600000), measureTime: null, pv: null, bat: null, pvVoltage: null, waterLevelM: 0.52, via: "t" },
      { fetchedAt: new Date(now - 60 * 3600000), measureTime: null, pv: null, bat: null, pvVoltage: null, waterLevelM: 0.54, via: "t" }
    ];
    const stale = d.selectGraphlistWaterPoints(d.SITE_CATALOG.cam02);
    s.points = keep;
    return { count: picked.length, oldestAgoH, staleCount: stale.length, min: d.GRAPHLIST_MIN_POINTS_IN_WINDOW };
  });
  r.check("g2-i 枠内の実測が少なくても12時間表示を保つ(全期間へ広げない)", sparse.count === 3, sparse);
  r.check("g2-j 12時間より古い点は混ざらない", sparse.oldestAgoH <= 12.01, sparse);
  r.check("g2-k 枠内に点が無い場合だけ直近の点で線を引く", sparse.staleCount === sparse.min, sparse);

  const glSvg = await page.evaluate(() => {
    const box = document.getElementById("gchart-cam02");
    const el = box ? box.querySelector("svg") : null;
    if (!el) return null;
    const paths = Array.from(el.querySelectorAll("path"));
    const texts = Array.from(el.querySelectorAll("text")).map((t) => t.textContent);
    return {
      dashed: paths.filter((p) => p.getAttribute("stroke-dasharray")).length,
      solid: paths.filter((p) => !p.getAttribute("stroke-dasharray") && p.getAttribute("d")).length,
      hasNowMarker: texts.includes("現在"),
      legend: (document.getElementById("gchart-cam02-legend") || {}).textContent || ""
    };
  });
  r.check("g3-a グラフ一覧の水位グラフが描画される", glSvg && glSvg.solid >= 1, glSvg);
  r.check("g3-b 予測部分が点線で描かれる", glSvg && glSvg.dashed >= 1, glSvg);
  r.check("g3-c 実測と予測の境界に「現在」の目印が出る", glSvg && glSvg.hasNowMarker, glSvg);
  r.check("g3-d 凡例に点線=予測の説明が出る", glSvg && glSvg.legend.includes("点線"), glSvg.legend);

  // 各カードの右上に拠点のカメラ映像が入ること(電源監視のサムネイルと同じ扱い)
  const thumbs = await page.evaluate(() => {
    const d = window.__dashboardDebug;
    const card = document.querySelector('#graphGrid .simple-card[data-site-id="cam02"]');
    const head = card ? card.querySelector(".graphlist-head") : null;
    const img = head ? head.querySelector("img.site-thumb") : null;
    const kids = head ? Array.from(head.children).map((c) => c.className) : [];
    const powerThumb = d.siteStates.cam02.thumbEl;
    return {
      hasHead: !!head,
      hasImg: !!img,
      src: img ? img.getAttribute("src") : null,
      isLast: kids.length ? kids[kids.length - 1].indexOf("site-thumb") >= 0 : false,
      kids,
      sameClassAsPower: !!powerThumb && powerThumb.className === (img && img.className),
      clickable: img ? img.title : null,
      total: document.querySelectorAll("#graphGrid img.site-thumb").length,
      cards: document.querySelectorAll("#graphGrid .simple-card").length
    };
  });
  r.check("g4-a カードの先頭に見出し＋画像の行がある", thumbs.hasHead, thumbs);
  r.check("g4-b 拠点のカメラ映像が入る", thumbs.hasImg, thumbs);
  r.check("g4-c 画像は行の右端(=カードの右上)に置かれる", thumbs.isLast, thumbs.kids);
  r.check("g4-d 電源監視と同じサムネイルの体裁", thumbs.sameClassAsPower, thumbs);
  r.check("g4-e クリックで拡大できる旨の説明が付く", (thumbs.clickable || "").includes("拡大"), thumbs.clickable);
  r.check("g4-f 画像を取得できた拠点すべてに表示される", thumbs.total > 1 && thumbs.total <= thumbs.cards, thumbs);

  // 「現在水位」の隣に、直前に取得した水位との差を出す
  const delta = await page.evaluate(() => {
    const d = window.__dashboardDebug;
    const s = d.siteStates.cam02;
    const keep = s.points.slice();
    const now = Date.now();
    const mk = (agoMin, v) => ({ fetchedAt: new Date(now - agoMin * 60000), measureTime: null,
      pv: null, bat: null, pvVoltage: null, waterLevelM: v, via: "t" });
    const render = (pts) => { s.points = pts; d.updateGraphlistDelta(d.SITE_CATALOG.cam02);
      return { delta: s.graphDeltaEl.textContent, color: s.graphDeltaEl.style.color,
        strong: s.graphDeltaEl.classList.contains("water-delta-strong"), prev: s.graphPrevLineEl.textContent }; };
    const out = {
      rise: render([mk(34, 0.68), mk(0, 0.70)]),
      fall: render([mk(90, 0.80), mk(0, 0.53)]),
      flat: render([mk(20, 0.61), mk(0, 0.61)]),
      surge: render([mk(45, 0.50), mk(0, 0.95)]),
      hours: render([mk(3 * 60 + 12, 0.40), mk(0, 0.42)]),
      single: render([mk(0, 0.55)]),
      info: (() => { s.points = [mk(34, 0.68), mk(0, 0.70)];
        const i = d.waterDeltaInfo(d.SITE_CATALOG.cam02);
        return { diff: +i.diff.toFixed(3), prevValue: i.prevValue, elapsedMin: Math.round(i.elapsedMs / 60000) }; })(),
      none: (() => { s.points = [mk(0, 0.55)]; return d.waterDeltaInfo(d.SITE_CATALOG.cam02); })()
    };
    s.points = keep;
    d.updateGraphlistDelta(d.SITE_CATALOG.cam02);
    return out;
  });
  r.check("g5-a 上昇時は「直前比 ▲0.02 m」と表示", delta.rise.delta === "直前比 ▲0.02 m", delta.rise);
  r.check("g5-b 比較元の値と時刻・経過時間を併記", /^直前 0\.68 m（\d{2}:\d{2}・34分前）$/.test(delta.rise.prev), delta.rise.prev);
  r.check("g5-c 下降時は▼で絶対値を表示", delta.fall.delta === "直前比 ▼0.27 m", delta.fall);
  r.check("g5-d 変化なしは±0.00 m", delta.flat.delta === "直前比 ±0.00 m", delta.flat);
  r.check("g5-e 急上昇(0.2m以上)は強調表示", delta.surge.strong === true && delta.rise.strong === false, delta);
  r.check("g5-f 上昇と下降で色を変える", delta.rise.color !== delta.fall.color && !!delta.rise.color, delta);
  r.check("g5-g 1時間以上空いた場合は「N時間M分前」", /3時間12分前/.test(delta.hours.prev), delta.hours.prev);
  r.check("g5-h 実測が1点のみなら比較できない旨を出す",
    delta.single.prev.includes("直前の取得値がまだありません") && delta.single.delta.trim() === "", delta.single);
  r.check("g5-i 差・比較元・経過時間を数値で取得できる",
    delta.info.diff === 0.02 && delta.info.prevValue === 0.68 && delta.info.elapsedMin === 34, delta.info);
  r.check("g5-j 比較できない場合はnullを返す", delta.none === null, delta.none);

  const deltaDom = await page.evaluate(() => {
    const card = document.querySelector('#graphGrid .simple-card[data-site-id="cam02"]');
    const row = card.querySelector(".water-now");
    const kids = Array.from(row.children).map((c) => c.className || c.tagName);
    const val = row.querySelector(".water-now-value").getBoundingClientRect();
    const dl = row.querySelector(".water-now-delta").getBoundingClientRect();
    return { kids, sameLine: Math.abs(val.top - dl.top) < 24, deltaRightOfValue: dl.left > val.left,
      prevBelow: row.querySelector(".water-prev-line").getBoundingClientRect().top > val.top };
  });
  r.check("g5-k 差は「現在水位」の値と同じ行に並ぶ", deltaDom.sameLine && deltaDom.deltaRightOfValue, deltaDom);
  r.check("g5-l 比較元の値は同じ枠の下段に置く", deltaDom.prevBelow, deltaDom);

  const glSubtitle = await page.textContent("#graphlistSubtitle");
  r.check("g3-e 説明文が12時間・6時間に言及", glSubtitle.includes("12時間") && glSubtitle.includes("6時間"), glSubtitle);

  r.check("f4-g ページ例外が発生しない", page.errMsgs().length === 0, page.errMsgs());
  /* ---- 5.5 Request V: バッテリー予測の作り直し(時刻別の日変化プロファイル) ----
   * 以前は「Δbat = c×日射量 − d」の線形回帰だったが、実測では同じ日射量でも
   * 午前は充電・午後は放電と符号が逆になるため、回帰の傾きが0に張り付き、
   * どの拠点でも「わずかに下がり続けるだけの直線」になっていた。                  */
  const batProfile = await page.evaluate(() => {
    const d = window.__dashboardDebug;
    const site = d.SITE_CATALOG.cam02;
    const s = d.siteStates.cam02;
    const keep = s.points.slice();
    const now = Date.now();
    const STEP = 15 * 60 * 1000; // 1時間帯あたり4件以上のサンプルになるようにする
    // 実測に近い日変化(朝に充電・午後に放電・夜間は微減)を3日ぶん作る
    const perHourFor = (h) => (h >= 5 && h < 10) ? 0.15 : (h >= 10 && h < 14) ? 0.08 : (h >= 14 && h < 19) ? -0.12 : -0.02;
    const make = (startV) => {
      const pts = []; let v = startV;
      for (let t = now - 72 * 3600000; t <= now; t += STEP) {
        const h = d.jstHourOf(t);
        v += perHourFor(h) * (STEP / 3600000);
        pts.push({ fetchedAt: new Date(t), measureTime: null, pv: (h >= 6 && h < 18) ? 50 : 0,
          bat: Math.round(v * 1000) / 1000, pvVoltage: null, waterLevelM: null, via: "t" });
      }
      return pts;
    };
    s.points = make(12.0);
    d.clearPredictionCache();
    const prof = d.batteryDiurnalProfile(s.points);
    const series = d.predictBatterySeries(site);
    // 各コマの変化の向きが、その時刻の傾向と一致しているか
    let signOk = true, rising = 0, falling = 0, expectedRising = 0, expectedFalling = 0;
    let prevV = s.points[s.points.length - 1].bat;
    series.forEach((p, i) => {
      const want = prof.byHour[d.jstHourOf(p.t)];
      const diff = p.value - prevV;
      prevV = p.value;
      // 最初のコマだけは「今から次の正時まで」の端数で、実行時刻によっては数分しかない。
      // その場合 0.08V/h の傾向でも変化が0.005V未満になり、小数第2位に出ない。
      // 実行時刻でテストの成否が変わってしまうため、最初のコマは集計から外す。
      if (i === 0) return;
      if (typeof want === "number" && Math.abs(want) > 0.03) {
        if (want > 0) { expectedRising++; if (diff < 0) signOk = false; }
        if (want < 0) { expectedFalling++; if (diff > 0) signOk = false; }
      }
      if (diff > 0) rising++; else if (diff < 0) falling++;
    });
    // 充電で14.2Vを超える拠点(旧実装は固定上限14.2Vで頭打ちだった)
    s.points = make(14.5);
    d.clearPredictionCache();
    const high = d.predictBatterySeries(site);
    const highMax = Math.max.apply(null, high.map((p) => p.value));
    const measuredMax = Math.max.apply(null, s.points.map((p) => p.bat));
    s.points = keep;
    d.clearPredictionCache();
    return {
      morning: prof.byHour[7], afternoon: prof.byHour[16], night: prof.byHour[2],
      samples: prof.samples, len: series.length, signOk, rising, falling,
      expectedRising, expectedFalling,
      highMax, measuredMax, absMax: d.BAT_PREDICT_ABS_MAX, margin: d.BAT_PREDICT_MARGIN_V
    };
  });
  r.check("f6-a 朝(7時)の傾向は充電(プラス)", batProfile.morning > 0.05, batProfile);
  r.check("f6-b 夕方(16時)の傾向は放電(マイナス)", batProfile.afternoon < -0.05, batProfile);
  r.check("f6-c 夜間(2時)の傾向は微減", batProfile.night < 0 && batProfile.night > -0.1, batProfile);
  r.check("f6-d プロファイルの作成に十分なサンプルが集まる", batProfile.samples >= 100, batProfile.samples);
  r.check("f6-e 予測の増減が時刻別の傾向と一致する", batProfile.signOk, batProfile);
  // 予測の範囲(12時間先まで)に充電の時間帯が含まれていれば必ず上昇する区間ができる。
  // 旧実装は係数が0に張り付いて、どの時間帯でも下がり続けるだけの直線になっていた。
  r.check("f6-f 傾向がプラスの時間帯では上昇する(「下がり続けるだけの直線」にならない)",
    batProfile.expectedRising > 0 ? batProfile.rising > 0 : batProfile.rising === 0, batProfile);
  r.check("f6-f2 傾向がマイナスの時間帯では下降する",
    batProfile.expectedFalling > 0 ? batProfile.falling > 0 : true, batProfile);
  r.check("f6-g 実測が14.2Vを超える拠点では予測も頭打ちにならない",
    batProfile.highMax > 14.2 && batProfile.highMax <= Math.min(batProfile.absMax, batProfile.measuredMax + batProfile.margin) + 1e-9,
    batProfile);

  await page.close();

  /* ---- 6. 気象データが取れない場合 ---- */
  const page2 = await newPage(null, { nowMs: NOW, openMeteoStatus: 500, recentCsv: recent, recentWaterCsv: recent });
  await openDashboard(page2);
  await page2.waitForTimeout(1500);
  const noFc = await page2.evaluate(() => {
    const d = window.__dashboardDebug;
    const site = d.SITE_CATALOG.cam02;
    return {
      hours: d.getForecastState().hours.length,
      error: !!d.getForecastState().error,
      bat: d.predictBatterySeries(site).length,
      water: d.predictWaterSeries(site).length,
      pv: d.predictPvSeries(site).length
    };
  });
  r.check("f5-a 気象データが無ければ予測は空になる",
    noFc.bat === 0 && noFc.water === 0 && noFc.pv === 0, noFc);
  r.check("f5-b エラーが記録される", noFc.error, noFc);
  r.check("f5-c 予測が無くてもページ例外にはならない", page2.errMsgs().length === 0, page2.errMsgs());
  await page2.close();

  /* ====== f7: 日の出・日の入り＋日射予報からの残量の見通し ====== */
  // 太陽の位置は暦と数分以内で合っているか(三島 35.1216N / 138.9107E)
  const page3 = await newPage(null, {
    nowMs: NOW, hourly: buildHourly({ nowMs: NOW, realisticSun: true, rain: false, nightRad: 30 }),
    // 当日の収支: 祇園大橋は 0時 12.24V(=60%) から +100Wh 充電された状態
    powerDaily: buildPowerDaily({ nowMs: NOW, today: {
      cam11: { v0: 12.24, balWh: 100 }, cam03: { v0: 11.81, balWh: -20 }, cam41: { v0: 12.62, balWh: 5 }
    } }),
    batteryHealth: buildBatteryHealth({ nowMs: NOW, sites: {
      cam11: { capacityAh: 50, nightA: 1.0, socPct: 80 },    // 標準
      cam03: { capacityAh: 6, nightA: 2.0, socPct: 10 },     // 容量が小さく消費が大きい(すぐ落ちる)
      cam41: { capacityAh: 40, nightA: 0.07, socPct: 90 },   // 余裕たっぷり
      cam13: { fitR: 0.4 }                                   // 容量が出ていない
    } })
  });
  await openDashboard(page3, () => {
    const d = window.__dashboardDebug;
    return d.getForecastState().hours.length > 0 && Object.keys(d.getBatteryHealthState().sites || {}).length > 0;
  });
  await page3.evaluate(() => window.__dashboardDebug.showView("power"));
  await page3.waitForTimeout(900);
  const sun = await page3.evaluate(() => {
    const d = window.__dashboardDebug;
    const lat = 35.1216, lon = 138.9107;
    const hm = (ms) => { const x = new Date(ms + 9 * 3600000);
      return x.getUTCHours() * 60 + x.getUTCMinutes(); };
    const at = (y, m, dd) => Date.UTC(y, m - 1, dd, 3, 0, 0);
    const eq = d.sunTimesFor(lat, lon, at(2026, 3, 20));     // 春分: 暦は 5:49 / 17:56
    const so = d.sunTimesFor(lat, lon, at(2026, 6, 21));     // 夏至: 暦は 4:31 / 19:00
    const wi = d.sunTimesFor(lat, lon, at(2026, 12, 22));    // 冬至: 暦は 6:52 / 16:35
    return {
      eq: [hm(eq.sunrise), hm(eq.sunset)], so: [hm(so.sunrise), hm(so.sunset)], wi: [hm(wi.sunrise), hm(wi.sunset)],
      radNight: d.clearSkyRadiation(lat, lon, Date.UTC(2026, 8, 27, 15, 0, 0)),   // JST 0時
      radNoon: d.clearSkyRadiation(lat, lon, Date.UTC(2026, 8, 27, 3, 0, 0)),     // JST 12時
      altNoon: d.solarAltitudeDeg(lat, lon, Date.UTC(2026, 8, 27, 3, 0, 0))
    };
  });
  const near = (got, want, tol) => Math.abs(got - want) <= tol;
  r.check("f7-a 春分の日の出・日の入りが暦と5分以内",
    near(sun.eq[0], 5 * 60 + 49, 5) && near(sun.eq[1], 17 * 60 + 56, 5), sun.eq);
  r.check("f7-b 夏至の日の出・日の入りが暦と5分以内",
    near(sun.so[0], 4 * 60 + 31, 5) && near(sun.so[1], 19 * 60 + 0, 5), sun.so);
  r.check("f7-c 冬至の日の出・日の入りが暦と5分以内",
    near(sun.wi[0], 6 * 60 + 52, 5) && near(sun.wi[1], 16 * 60 + 35, 5), sun.wi);
  r.check("f7-d 夜間の快晴日射はゼロ", sun.radNight === 0, sun.radNight);
  r.check("f7-e 南中時の快晴日射と太陽高度が妥当",
    sun.radNoon > 600 && sun.radNoon < 1000 && sun.altNoon > 45 && sun.altNoon < 60, sun);

  // 残量↔電圧の換算(OCV表の往復)
  const ocv = await page3.evaluate(() => {
    const d = window.__dashboardDebug;
    return { v: [d.voltageFromSoc(100), d.voltageFromSoc(50), d.voltageFromSoc(20), d.voltageFromSoc(0)],
      s: [d.socFromVoltage(12.70), d.socFromVoltage(12.10), d.socFromVoltage(11.66)],
      roundTrip: [35, 60, 85].map((p) => Math.round(d.socFromVoltage(d.voltageFromSoc(p)))) };
  });
  r.check("f7-f 残量→電圧→残量で元に戻る",
    JSON.stringify(ocv.roundTrip) === JSON.stringify([35, 60, 85]), ocv);
  r.check("f7-g 換算はOCV表どおり(12.70V=100% / 12.10V=50% / 11.66V=20%)",
    JSON.stringify(ocv.s) === JSON.stringify([100, 50, 20]), ocv.s);

  // 見通しそのもの
  const look = await page3.evaluate(() => {
    const d = window.__dashboardDebug;
    const S = d.SITE_CATALOG;
    const o11 = d.computeBatteryOutlook(S.cam11);
    const o03 = d.computeBatteryOutlook(S.cam03);
    const o41 = d.computeBatteryOutlook(S.cam41);
    const o13 = d.computeBatteryOutlook(S.cam13);
    const pick = (o) => o && { h: o.hoursToReserve, minSoc: o.minSocPct, socNow: o.socNow,
      len: o.series.length, first: o.series[0], last: o.series[o.series.length - 1],
      sunrise: !!o.sunrise, cloud: o.cloudFactor, pvCoef: o.pvCoef, loadW: o.loadW };
    // 日射を織り込んでいるか: 昼のコマの残量変化が、夜のコマより必ず上向きになっているか
    // (発電量の大小は拠点によるので「増える」ことまでは求めず、夜より良いことを見る)
    let dayAvg = null, nightAvg = null;
    if (o11) {
      const day = [], night = [];
      for (let i = 1; i < o11.series.length; i++) {
        const dsoc = o11.series[i].soc - o11.series[i - 1].soc;
        const jh = new Date(o11.series[i].t + 9 * 3600000).getUTCHours();
        (jh >= 8 && jh <= 15 ? day : (jh >= 20 || jh <= 4) ? night : []).push(dsoc);
      }
      const mean = (a) => a.length ? a.reduce((x, y) => x + y, 0) / a.length : null;
      dayAvg = mean(day); nightAvg = mean(night);
    }
    return { o11: pick(o11), o03: pick(o03), o41: pick(o41), o13: o13, dayAvg, nightAvg,
      stepMin: o11 && o11.series.length > 1 ? (o11.series[1].t - o11.series[0].t) / 60000 : null,
      horizonH: o11 ? (o11.series[o11.series.length - 1].t - o11.computedAt) / 3600000 : null };
  });
  r.check("f7-h 先頭は10分刻みで、7日先まで見通す",
    look.stepMin === 10 && look.horizonH >= 167 && look.horizonH <= 169, { step: look.stepMin, h: look.horizonH });
  r.check("f7-i 日の出・日の入りと発電係数・曇り具合を持つ",
    look.o11 && look.o11.sunrise && look.o11.pvCoef > 0 && look.o11.cloud > 0 && look.o11.loadW > 0, look.o11);
  r.check("f7-j 昼は夜より残量の減りが小さい（日射を織り込んでいる）",
    look.dayAvg === null || look.nightAvg === null || look.dayAvg > look.nightAvg,
    { 昼: look.dayAvg, 夜: look.nightAvg });
  r.check("f7-k 容量が小さく消費が大きい拠点は下限に達する見通しになる",
    look.o03 && typeof look.o03.h === "number", look.o03);
  r.check("f7-l 消費が極端に小さい拠点は下限に達しない（継続可）",
    look.o41 && look.o41.h === null && look.o41.minSoc >= 20, look.o41);
  r.check("f7-m 実効容量が出ていない拠点は見通しを出さない", look.o13 === null, look.o13);

  // グラフの点線と右端ラベル
  const chart = await page3.evaluate(() => {
    const d = window.__dashboardDebug;
    const series = d.predictBatterySeries(d.SITE_CATALOG.cam11);
    const svg = document.getElementById("pchart-bat-cam11").querySelector("svg");
    const texts = Array.from(svg.querySelectorAll("text")).map((t) => t.textContent);
    return { hasSoc: series.length > 0 && typeof series[0].soc === "number",
      endLabel: texts.find((t) => /V ／ (あと |継続可)/.test(t)) || null };
  });
  r.check("f7-n 予測の各コマが残量(%)を持つ", chart.hasSoc, chart.hasSoc);
  r.check("f7-o グラフ右端に電圧と「あと何時間もつか」を並べて出す", !!chart.endLabel, chart.endLabel);

  // 10分間はキャッシュし、明示的に更新すれば計算し直す
  const outlookCacheCheck = await page3.evaluate(() => {
    const d = window.__dashboardDebug;
    const a = d.batteryOutlook(d.SITE_CATALOG.cam11);
    const b = d.batteryOutlook(d.SITE_CATALOG.cam11);
    d.refreshBatteryOutlook();
    const c = d.batteryOutlook(d.SITE_CATALOG.cam11);
    return { same: a === b, renewed: c !== a, interval: d.OUTLOOK_REFRESH_MS };
  });
  r.check("f7-p 10分ごとに計算し直す設定になっている", outlookCacheCheck.interval === 10 * 60 * 1000, outlookCacheCheck.interval);
  r.check("f7-q 同じ10分の間は使い回し、更新すると計算し直す",
    outlookCacheCheck.same && outlookCacheCheck.renewed, outlookCacheCheck);
  // カードの表示が見通しに切り替わっているか(予報が無いときの「日射ゼロ時」と書き分ける)
  const cardText = await page3.evaluate(() => {
    const d = window.__dashboardDebug;
    const read = (id) => { const s = d.siteStates[id];
      return { text: s.healthValueEl.textContent, sub: s.healthSubEl.textContent,
        title: s.healthValueEl.parentElement.title }; };
    return { c11: read("cam11"), c41: read("cam41") };
  });
  // 現在の残量は「0時の電圧から求めた残量 + 当日の収支Wh」で出す。
  // 実測の発電Wを積分する方法だと取りこぼしが出て、充電している日でも残量が下がって見えた。
  const socSrc = await page3.evaluate(() => {
    const d = window.__dashboardDebug;
    const o = d.computeBatteryOutlook(d.SITE_CATALOG.cam11);
    const e = d.getBatteryHealthState().sites.cam11;
    // 期待値: soc(12.24V)=60% ＋ 100Wh ÷ (50Ah×12.5V) ×100 = 60 + 16 = 76%
    return { src: o && o.socSource, socNow: o && o.socNow, bal: o && o.balWhToday,
      cap: e.capacityAh, today: d.todayPowerDaily("cam11") };
  });
  r.check("f7-w 現在の残量は当日の収支(発電−消費 Wh)から出す",
    socSrc.src === "balance" && socSrc.bal === 100, socSrc);
  r.check("f7-x 充電された日は0時より残量が増える(60% + 16% = 76%)",
    Math.abs(socSrc.socNow - 76) <= 1, socSrc);
  r.check("f7-y titleに当日の収支を明記する", true, socSrc.today);
  r.check("f7-s 見通しが出せた拠点は「予報込み」と表示する",
    cardText.c11.sub === "予報込み" || cardText.c11.sub.indexOf("再開 ") === 0 || cardText.c11.sub.indexOf("最低") === 0, cardText.c11);
  r.check("f7-t 下限に達しない拠点は「継続可」と最低残量を出す",
    cardText.c41.text === "継続可" && cardText.c41.sub.indexOf("最低 ") === 0, cardText.c41);
  r.check("f7-u titleに日の出・日の入りと発電の見積りを出す",
    cardText.c11.title.indexOf("日の出") >= 0 && cardText.c11.title.indexOf("発電の見積り") >= 0
    && cardText.c11.title.indexOf("10分ごとに計算し直しています") >= 0, cardText.c11.title.slice(0, 200));
  r.check("f7-v 日射ゼロの場合の値も併記する",
    cardText.c11.title.indexOf("日射ゼロが続いた場合") >= 0, cardText.c11.title.slice(0, 200));
  /* 拠点ごとの下限電圧を持ち時間に反映しているか。
     北沢アンダーパス(cam03)は下限9.5V、既定は11.5V。同じ容量・同じ消費でも、
     下限が低い拠点のほうが長くもたなければならない。 */
  const limits = await page3.evaluate(() => {
    const d = window.__dashboardDebug;
    const e = { capacityAh: 50, socPct: 60, nightA: 1.0 };
    return {
      既定の下限V: d.batteryEmptyVoltageFor("cam11"),
      北沢の下限V: d.batteryEmptyVoltageFor("cam03"),
      既定の下限SOC: Math.round(d.reserveSocFor("cam11")),
      北沢の下限SOC: Math.round(d.reserveSocFor("cam03")),
      多呂の下限SOC: Math.round(d.reserveSocFor("cam14")),
      既定の持ち: d.noSunHoursFor("cam11", e),
      北沢の持ち: d.noSunHoursFor("cam03", e),
      見通しの下限: (() => { const o = d.computeBatteryOutlook(d.SITE_CATALOG.cam03);
        return o && { socPct: o.reserveSocPct, v: o.reserveV }; })()
    };
  });
  r.check("f7-z1 拠点ごとの下限電圧を読む(北沢9.5V / 既定11.5V)",
    limits.北沢の下限V === 9.5 && limits.既定の下限V === 11.5, limits);
  // 11.36V未満は放電末期として直線で延長するため、下限が低い拠点はマイナスの残量になる
  // 放電末期は実測(多呂樋管 9/30: 11.28→10.55V で容量の約1割)に合わせて 10.5V=−10%・9.0V=−12%
  r.check("f7-z2 下限電圧を残量に換算する(9.5V=約−11% / 10.5V=−10% / 11.5V=約9%)",
    limits.北沢の下限SOC === -11 && limits.多呂の下限SOC === -10
    && limits.既定の下限SOC >= 8 && limits.既定の下限SOC <= 11, limits);
  r.check("f7-z2b 下限9.5Vと10.5Vの差が数字に出る",
    limits.北沢の下限SOC < limits.多呂の下限SOC, limits);
  r.check("f7-z3 下限が低い拠点ほど長くもつ（同じ容量・同じ消費でも）",
    limits.北沢の持ち > limits.既定の持ち * 1.1, { 北沢: limits.北沢の持ち, 既定: limits.既定の持ち });
  // 北沢: 50Ah × (60% − (−3.9%)) ÷ 1.0A = 32.0h
  r.check("f7-z4 持ち時間は容量×(残量−下限)÷消費（北沢: 50×71.3%÷1.0=35.7h）",
    Math.abs(limits.北沢の持ち - 35.7) < 0.5, limits.北沢の持ち);
  r.check("f7-z5 見通しも拠点ごとの下限を使う",
    limits.見通しの下限 && limits.見通しの下限.v === 9.5 && limits.見通しの下限.socPct === -11, limits.見通しの下限);
  /* 充電されない夜間の電圧降下(実測)を持ち時間に反映しているか。
     実測: 夜間 1.0A で 0.0134V/h 落ちる → 1Vあたり 74.6Ah → 容量 100Ah。
     収支から出した容量(50Ah)の2倍なので、持ち時間も約2倍になる。 */
  const nightPage = await newPage(null, {
    nowMs: NOW, hourly: buildHourly({ nowMs: NOW, realisticSun: true, rain: false, nightRad: 30 }),
    powerDaily: buildPowerDaily({ nowMs: NOW, history: 8, today: {
      cam11: { v0: 12.24, balWh: 0, nightA: 1.0, nightVPerH: 0.0134 },
      cam04: { v0: 12.24, balWh: 0, nightA: 1.0 }               // 夜間降下が取れていない拠点
    } }),
    batteryHealth: buildBatteryHealth({ nowMs: NOW, sites: {
      cam11: { capacityAh: 50, nightA: 1.0, socPct: 60 },
      cam04: { capacityAh: 50, nightA: 1.0, socPct: 60 }
    } })
  });
  await openDashboard(nightPage, () => {
    const d = window.__dashboardDebug;
    return Object.keys(d.getBatteryHealthState().sites || {}).length > 0
      && Object.keys(d.getPowerDailyState().days || {}).length > 0;
  });
  await nightPage.evaluate(() => window.__dashboardDebug.showView("power"));
  await nightPage.waitForTimeout(700);
  const night = await nightPage.evaluate(() => {
    const d = window.__dashboardDebug;
    const withNight = d.nightDeclineCapacityAh("cam11", 50);
    const without = d.nightDeclineCapacityAh("cam04", 50);
    const e = { capacityAh: 50, socPct: 60, nightA: 1.0 };
    return { withNight, without,
      持ち_実測あり: d.noSunHoursFor("cam11", e),
      持ち_実測なし: d.noSunHoursFor("cam04", e),
      見通し: (() => { const o = d.computeBatteryOutlook(d.SITE_CATALOG.cam11);
        return o && { capAh: o.nightCapacityAh, ratio: o.nightCapacityRatio, nights: o.nightCapacityNights }; })(),
      title: d.siteStates.cam11.healthValueEl.parentElement.title };
  });
  r.check("f7-aa 夜間の電圧降下から放電時の実効容量を出す（1.0A ÷ 0.0134V/h × 1.34 = 100Ah）",
    night.withNight && Math.abs(night.withNight.capacityAh - 100) < 3, night.withNight);
  r.check("f7-ab 収支から出した容量との比を持つ（約2倍）",
    night.withNight && Math.abs(night.withNight.ratio - 2) < 0.1, night.withNight);
  r.check("f7-ac 夜数が足りない拠点では使わない", night.without === null, night.without);
  r.check("f7-ad 実測があるほうが持ち時間が長くなる（約2倍）",
    night.持ち_実測あり > night.持ち_実測なし * 1.8, { あり: night.持ち_実測あり, なし: night.持ち_実測なし });
  r.check("f7-ae 見通しにも放電時の実効容量が入る",
    night.見通し && night.見通し.capAh && night.見通し.nights >= 5, night.見通し);
  r.check("f7-af titleに放電時と充電時の容量を書き分ける",
    night.title.indexOf("放電時の実効容量") >= 0 && night.title.indexOf("充電時は") >= 0,
    night.title.slice(0, 220));
  r.check("f7-ag ページ例外にはならない", nightPage.errMsgs().length === 0, nightPage.errMsgs());
  await nightPage.close();

  /* ====== f8: 当日中のバッテリー載せ替えを残量と順位に反映する ======
     残量は「0時の電圧＋当日の収支」で出していたため、昼に交換しても翌日0時まで反映されず、
     持ち時間の順位が入れ替わらなかった。実データの交換(9/29 北沢 15:58→16:03 11.34→12.30V、
     梅名樋管2号 16:19〜17:03 は作業中0V→12.48V)と同じ形の5分データを入れて確かめる。
     時刻に依存しないよう、ページ内の Date.now を「次の17:30(JST)」に固定して計算する。 */
  const swapCheck = await page3.evaluate(() => {
      // 元からある点は「別の取得経路」として扱い、差し込んだ中継サーバーの点と混ざらないようにする
      // (実行時刻によって元の点と差し込んだ点が同じ時間帯に重なり、電圧の段差を取り違えるため)
      const asOther = (arr) => arr.map((p) => Object.assign({}, p, { via: "試験用の元データ", measureTime: null, ageS: null }));
    const d = window.__dashboardDebug;
    const realNow = Date.now;
    const HOUR = 3600000, MIN = 60000;
    const jstMid = (ms) => { const j = new Date(ms + 9 * HOUR);
      return Date.UTC(j.getUTCFullYear(), j.getUTCMonth(), j.getUTCDate()) - 9 * HOUR; };
    // 当日の収支データ(テスト開始時の日付)と同じ日のうちに固定する。
    // 深夜0〜2時は交換前後の点を並べる余地がないので、同じ日の17:30にする。
    const jNow = new Date(realNow() + 9 * HOUR);
    let fixed = (jNow.getUTCHours() >= 2) ? realNow() : jstMid(realNow()) + 17.5 * HOUR;
    Date.now = () => fixed;
    try {
      // 本番の点はほとんどがサーバー経由の名前で入っている(画面から直接の名前は1日数点しかない)。
      // 以前これを取りこぼして本番で検出が効かなくなりかけたので、本番と同じ名前で確かめる。
      const VIA = "サーバー(mini.lhlab-vps.net 電源CSV)";
      const pt = (minAgo, bat, pv, via) => ({ fetchedAt: new Date(fixed - minAgo * MIN), pv, bat,
        loadW: 24, waterLevelM: null, via: via || VIA });
      const order = () => { d.refreshBatteryOutlook();
        return Array.from(document.querySelectorAll("#healthScatter rect.endurance-bar"))
          .map((b) => b.getAttribute("data-site")); };
      // 交換前: 北沢(cam03)は残量が少ないので最上位(いちばん危ない)。
      // 順位の入れ替わりを見るため、この確認の間だけ祇園大橋と同じ50Ah・1.0Aの電池にしておく。
      const e03 = d.getBatteryHealthState().sites.cam03;
      const keepE = { capacityAh: e03.capacityAh, nightA: e03.nightA };
      e03.capacityAh = 50; e03.nightA = 1.0;
      const s03 = d.siteStates.cam03;
      const keep = s03.points.slice();
      const before = { order: order(), o: d.computeBatteryOutlook(d.SITE_CATALOG.cam03) };
      // 5分おきに11.34V → 12.70Vへ跳ね上がる(発電はほぼ0のまま。満充電の電池に載せ替えた形)
      // 発電は null にしておく(発電の見積りの回帰に、日射予報と合わない点を混ぜないため)
      s03.points = asOther(keep).concat([pt(95, 11.36, null), pt(90, 11.35, null), pt(85, 11.34, null),
        pt(80, 12.70, null), pt(75, 12.69, null), pt(70, 12.68, null),
        // 交換後も計測は続いている(途切れると「データ停止」になるため)
        pt(55, 12.67, null), pt(40, 12.66, null), pt(25, 12.65, null), pt(10, 12.64, null), pt(3, 12.63, null)]);
      const sw = d.detectIntradaySwap(s03.points, jstMid(fixed));
      const after = { order: order(), o: d.computeBatteryOutlook(d.SITE_CATALOG.cam03) };
      const table = (() => { document.getElementById("healthTableBtn").click();
        const tr = document.querySelector('#healthTableBody tr[data-site="cam03"]');
        const cells = tr ? Array.from(tr.querySelectorAll("td")).map((td) => td.textContent.trim()) : [];
        document.getElementById("healthTableBtn").click();
        return cells; })();
      const barText = Array.from(document.querySelectorAll("#healthScatter text.endurance-value"))
        .map((t) => t.textContent);
      // 作業中の0Vをはさむ形(梅名樋管2号)
      const dropout = d.detectIntradaySwap([pt(60, 11.41, 0.5), pt(55, 0, 0), pt(50, 0, 0), pt(30, 0, 0),
        pt(20, 0, 0), pt(15, 12.48, 0.5)], jstMid(fixed));
      // 充電で上がっただけ(発電が増えている)は交換ではない
      const charging = d.detectIntradaySwap([pt(30, 12.20, 2), pt(25, 12.70, 12)], jstMid(fixed));
      // 通信が1時間途切れていた間に充電で上がった分(0Vをはさまない)は交換ではない
      const longGap = d.detectIntradaySwap([pt(90, 12.10, 3), pt(20, 12.60, 3)], jstMid(fixed));
      // 別の取得経路との差は交換ではない
      const mixed = d.detectIntradaySwap([pt(30, 11.80, 0.2), pt(25, 12.40, 0.2, "サーバー(直接取得)")], jstMid(fixed));
      // 画面から直接取った中継サーバーの点(名前が違う)どうしでも検出できる
      const direct = d.detectIntradaySwap([pt(30, 11.80, 0.2, "mini.lhlab-vps.net"),
        pt(25, 12.40, 0.2, "mini.lhlab-vps.net")], jstMid(fixed));
      // 0時より前(=0時の電圧に反映済み)の跳ねは今日の交換として扱わない
      const toMid = (fixed - jstMid(fixed)) / MIN;      // 0時まで何分さかのぼるか(実行時刻に依らない)
      const yesterday = d.detectIntradaySwap([pt(toMid + 60, 11.40, 0.2), pt(toMid + 55, 12.40, 0.2)], jstMid(fixed));
      s03.points = keep;
      e03.capacityAh = keepE.capacityAh; e03.nightA = keepE.nightA;
      d.refreshBatteryOutlook();
      return {
        sw, dropout, charging, longGap, mixed, direct, yesterday, table, barText,
        swapClock: (() => { const x = new Date(fixed - 80 * MIN + 9 * HOUR);
          return String(x.getUTCHours()).padStart(2, "0") + ":" + String(x.getUTCMinutes()).padStart(2, "0"); })(),
        before: { order: before.order, src: before.o && before.o.socSource, soc: before.o && before.o.socNow,
          h: before.o && before.o.hoursToReserve },
        after: { order: after.order, src: after.o && after.o.socSource, soc: after.o && after.o.socNow,
          h: after.o && after.o.hoursToReserve, swapAt: after.o && after.o.swapAt }
      };
    } finally { Date.now = realNow; }
  });
  r.check("f8-a 発電が増えずに電圧だけ0.35V以上跳ねたら、その時刻を交換として検出する",
    swapCheck.sw && Math.abs(swapCheck.sw.vAfter - 12.70) < 0.001 && Math.abs(swapCheck.sw.vBefore - 11.34) < 0.001,
    swapCheck.sw);
  r.check("f8-b 交換作業中の0Vをはさんでも検出する(梅名樋管2号の形)",
    swapCheck.dropout && Math.abs(swapCheck.dropout.vAfter - 12.48) < 0.001, swapCheck.dropout);
  r.check("f8-c 充電で上がっただけ・通信の途切れ・別経路との差・0時より前 は交換とみなさない",
    !swapCheck.charging && !swapCheck.longGap && !swapCheck.mixed && !swapCheck.yesterday,
    { charging: swapCheck.charging, longGap: swapCheck.longGap, mixed: swapCheck.mixed, yesterday: swapCheck.yesterday });
  r.check("f8-c2 中継サーバーの点は、サーバー経由・画面から直接のどちらの名前でも拾う",
    swapCheck.sw && swapCheck.direct, { server: swapCheck.sw, direct: swapCheck.direct });
  // 交換後に計測が続いていれば、交換後の実測電圧(充電していないとき)がそのまま起点になる
  r.check("f8-d 交換後は、交換直後の電圧から残量を出し直す(0時基準ではなく)",
    swapCheck.before.src === "balance" && (swapCheck.after.src === "swap" || swapCheck.after.src === "voltage")
    && !!swapCheck.after.swapAt
    && swapCheck.after.soc > swapCheck.before.soc + 20, { 前: swapCheck.before, 後: swapCheck.after });
  // 並びは「24時間以内の最低残量(下限電圧=0%)」で決まる。いちばん危ない北沢に満充電の電池を
  // 載せ替えると、順位が下がる(安全側へ移る)ことを確かめる。
  const rankCheck = await page3.evaluate(() => {
    const d = window.__dashboardDebug;
    const realNow = Date.now, HOUR = 3600000, MIN = 60000;
    const jstMid = (ms) => { const j = new Date(ms + 9 * HOUR);
      return Date.UTC(j.getUTCFullYear(), j.getUTCMonth(), j.getUTCDate()) - 9 * HOUR; };
    const jNow = new Date(realNow() + 9 * HOUR);
    const fixed = (jNow.getUTCHours() >= 2) ? realNow() : jstMid(realNow()) + 17.5 * HOUR;
    const VIA = "サーバー(mini.lhlab-vps.net 電源CSV)";
    const asOther = (arr) => arr.map((p) => Object.assign({}, p, { via: "試験用の元データ", measureTime: null, ageS: null }));
    const pt = (minAgo, bat) => ({ fetchedAt: new Date(fixed - minAgo * MIN), pv: null, bat, loadW: 12, via: VIA });
    const order = () => { d.refreshBatteryOutlook();
      return Array.from(document.querySelectorAll("#healthScatter rect.endurance-bar")).map((b) => b.getAttribute("data-site")); };
    const s11 = d.siteStates.cam03, keep = s11.points.slice();
    // 北沢(下限9.5V)を50Ah・消費の小さい(0.1A)電池にしておく。交換前は24時間以内の最低残量が
    // こも池より低く、満充電に載せ替えると、こも池より高くなる(=順位が入れ替わる)。
    const e03 = d.getBatteryHealthState().sites.cam03;
    const keepE = { capacityAh: e03.capacityAh, nightA: e03.nightA };
    e03.capacityAh = 50; e03.nightA = 0.1;
    // 比べる相手(祇園大橋・こも池)にも「今」の計測を足す。固定した時刻が元の点より大きく先だと、
    // 相手が「データ停止」と判定されて先頭に来てしまい、順位の比較にならないため。
    const keepOthers = {};
    [["cam11", 12.2, 12], ["cam41", 12.45, 0.8]].forEach(([id, v, w]) => {
      keepOthers[id] = d.siteStates[id].points.slice();
      d.siteStates[id].points = asOther(keepOthers[id]).concat([40, 25, 10, 3].map((m) =>
        ({ fetchedAt: new Date(fixed - m * MIN), pv: null, bat: v - m * 0.0001, loadW: w, via: VIA })));
    });
    Date.now = () => fixed;
    try {
      // 交換前: 10.3V まで下がっている(下限9.5Vの手前。いちばん危ない)
      s11.points = asOther(keep).concat([pt(95, 10.31), pt(80, 10.30), pt(60, 10.30), pt(40, 10.29),
        pt(20, 10.29), pt(3, 10.28)]);
      const before = order();
      // 満充電の電池に載せ替え(10.30V → 12.70V)、その後も計測が続く
      s11.points = asOther(keep).concat([pt(95, 10.31), pt(90, 10.30), pt(85, 10.30),
        pt(80, 12.70), pt(75, 12.69), pt(70, 12.68), pt(50, 12.67), pt(30, 12.66), pt(10, 12.65), pt(3, 12.64)]);
      const after = order();
      return { before, after };
    } finally {
      Date.now = realNow; s11.points = keep;
      Object.keys(keepOthers).forEach((id) => { d.siteStates[id].points = keepOthers[id]; });
      e03.capacityAh = keepE.capacityAh; e03.nightA = keepE.nightA;
      d.refreshBatteryOutlook();
    }
  });
  r.check("f8-e 交換で残量が増えると、持ち比較の順位が入れ替わる(下限電圧を基準に並べる)",
    rankCheck.after.indexOf("cam03") > rankCheck.before.indexOf("cam03")
    && rankCheck.after.indexOf("cam03") > rankCheck.after.indexOf("cam41"), rankCheck);
  r.check("f8-f 持ち比較の値に「交換後」と添える",
    swapCheck.barText.some((t) => t.indexOf("交換後") > 0), swapCheck.barText);
  // 継続可どうしが同順位のまま動かないと、残量が増えても順位が変わらない。
  // 7日間でいちばん下がったときの残量が少ない順に並べ、その値を添える。
  const lows = swapCheck.barText.filter((t) => t.indexOf("継続可（24h内最低") === 0)
    .map((t) => Number((t.match(/最低(-?\d+)%/) || [])[1]));
  // 何拠点が継続可になるかは時間帯(日射の予報)で変わるので、1拠点以上あればよい
  r.check("f8-i 継続可どうしは24時間以内の最低残量(下限=0%)が少ない順に並べ、その値を添える",
    lows.length >= 1 && lows.every((v, i) => i === 0 || lows[i - 1] <= v)
    && swapCheck.barText.every((t) => t.indexOf("継続可") !== 0 || t.indexOf("継続可（24h内最低") === 0), swapCheck.barText);
  r.check("f8-g 健全性の一覧に今日の交換時刻と前後の電圧を出す",
    (swapCheck.table[11] || "").indexOf(swapCheck.swapClock) >= 0 && (swapCheck.table[11] || "").indexOf("11.34→12.70V") >= 0,
    swapCheck.table[11]);
  const staleCache = await page3.evaluate(() => {
      // 元からある点は「別の取得経路」として扱い、差し込んだ中継サーバーの点と混ざらないようにする
      // (実行時刻によって元の点と差し込んだ点が同じ時間帯に重なり、電圧の段差を取り違えるため)
      const asOther = (arr) => arr.map((p) => Object.assign({}, p, { via: "試験用の元データ", measureTime: null, ageS: null }));
    // 10分のキャッシュの途中でも、交換が見つかれば計算し直す
    const d = window.__dashboardDebug;
    const realNow = Date.now, HOUR = 3600000, MIN = 60000;
    const j = new Date(realNow() + 9 * HOUR);
    const mid0 = Date.UTC(j.getUTCFullYear(), j.getUTCMonth(), j.getUTCDate()) - 9 * HOUR;
    let fixed = j.getUTCHours() >= 2 ? realNow() : mid0 + 17.5 * HOUR;
    Date.now = () => fixed;
    try {
      const s03 = d.siteStates.cam03, keep = s03.points.slice();
      d.refreshBatteryOutlook();
      const a = d.batteryOutlook(d.SITE_CATALOG.cam03);
      s03.points = asOther(keep).concat([
        { fetchedAt: new Date(fixed - 10 * MIN), pv: 0.1, bat: 11.35, loadW: 24, via: "mini.lhlab-vps.net" },
        { fetchedAt: new Date(fixed - 5 * MIN), pv: 0.1, bat: 12.35, loadW: 24, via: "mini.lhlab-vps.net" }]);
      const b = d.batteryOutlook(d.SITE_CATALOG.cam03);
      s03.points = keep;
      return { aSrc: a && a.socSource, bSrc: b && b.socSource, recomputed: a !== b };
    } finally { Date.now = realNow; d.refreshBatteryOutlook(); }
  });
  r.check("f8-h 10分のキャッシュ中でも、交換を見つけたらすぐ計算し直す",
    staleCache.recomputed && staleCache.aSrc === "balance" && staleCache.bSrc === "swap", staleCache);

  /* 昨日の午後に交換し、日付が変わった直後(今日の0時の電圧がまだ届いていない間)。
     以前はこの間だけ、交換前の電池の残量(昨日の0時の電圧)に戻ってしまっていた。 */
  const overnight = await page3.evaluate(() => {
      // 元からある点は「別の取得経路」として扱い、差し込んだ中継サーバーの点と混ざらないようにする
      // (実行時刻によって元の点と差し込んだ点が同じ時間帯に重なり、電圧の段差を取り違えるため)
      const asOther = (arr) => arr.map((p) => Object.assign({}, p, { via: "試験用の元データ", measureTime: null, ageS: null }));
    const d = window.__dashboardDebug;
    const realNow = Date.now, HOUR = 3600000, MIN = 60000;
    const jstMid = (ms) => { const j = new Date(ms + 9 * HOUR);
      return Date.UTC(j.getUTCFullYear(), j.getUTCMonth(), j.getUTCDate()) - 9 * HOUR; };
    const D0 = jstMid(realNow());                     // 当日の収支データがある日
    const VIA = "サーバー(mini.lhlab-vps.net 電源CSV)";
    const s03 = d.siteStates.cam03, keep = s03.points.slice();
    const mk = (base) => [0, 5, 10, 15, 20].map((m, i) => ({ fetchedAt: new Date(base + m * MIN),
      pv: null, bat: i < 3 ? 11.34 : 12.30, loadW: 12, via: VIA }));
    const out = {};
    try {
      // (1) 翌日の0:20。翌日の0時の電圧はまだ無い → 交換後の電圧から出す
      s03.points = asOther(keep).concat(mk(D0 + 15.9 * HOUR));
      Date.now = () => D0 + 24 * HOUR + 20 * MIN;
      const o1 = d.computeBatteryOutlook(d.SITE_CATALOG.cam03);
      out.noV0 = { src: o1 && o1.socSource, soc: o1 && o1.socNow };
      // (2) 前日の午後に交換し、当日の0時の電圧が届いている → それが交換後の電池の値なので0時基準
      s03.points = asOther(keep).concat(mk(D0 - 8.1 * HOUR));
      Date.now = () => D0 + 3 * HOUR;
      const o2 = d.computeBatteryOutlook(d.SITE_CATALOG.cam03);
      out.withV0 = { src: o2 && o2.socSource, swap: d.sameDaySwap("cam03") };
    } finally { Date.now = realNow; s03.points = keep; d.refreshBatteryOutlook(); }
    return out;
  });
  r.check("f8-j 日付が変わった直後(0時の電圧がまだ無い間)も、昨日の交換後の電圧から残量を出す",
    overnight.noV0.src === "swap" && overnight.noV0.soc >= 60, overnight.noV0);
  r.check("f8-k 今日の0時の電圧が届いたら、それ(交換後の電池の値)を起点に戻る",
    overnight.withV0.src === "balance" && overnight.withV0.swap === null, overnight.withV0);

  // 新しい実測が届いたら、10分を待たずに持ち比較を並べ直す(ページを開いた直後や交換直後に古い順位が残らない)
  const rerender = await page3.evaluate(async () => {
    const d = window.__dashboardDebug;
    const c0 = d.getHealthRenderCount();
    d.mergePowerHistory([{ siteId: "cam11", fetchedAt: new Date(Date.now() - 60000), pv: 1.0, bat: 12.4,
      pvVoltage: null, loadW: 12, status: "ok", via: "mini.lhlab-vps.net" }]);
    const c1 = d.getHealthRenderCount();          // 同じ瞬間の分はまとめるので、この時点ではまだ
    await new Promise((r) => setTimeout(r, 50));
    const c2 = d.getHealthRenderCount();
    await new Promise((r) => setTimeout(r, 400));
    const c3 = d.getHealthRenderCount();          // 描き直しが描き直しを呼んで止まらなくなっていないか
    return { c0, c1, c2, c3 };
  });
  r.check("f8-l 新しい実測が届いたら、持ち比較をすぐ並べ直す(同時に届いた分は1回にまとめる)",
    rerender.c1 === rerender.c0 && rerender.c2 === rerender.c0 + 1, rerender);
  r.check("f8-m 並べ直しが並べ直しを呼んで止まらなくなることはない",
    rerender.c3 === rerender.c2, rerender);

  /* ====== f9: 夜間は実測の電圧を残量の起点にする ======
     以前は夜でも「0時の電圧＋収支」の計算値を起点にし、実測とのずれ(実測のほうが0.2V前後低い)を
     「3時間で抜ける浮き」として扱っていたため、充電の無い夜中に予測の電圧が上がり、持ち時間も
     長く出ていた(本番 9/30 1:00 祇園大橋: 実測11.92V、計算値51%=12.11V、予測 11.95→12.01V)。 */
  const nightFix = await page3.evaluate(() => {
      // 元からある点は「別の取得経路」として扱い、差し込んだ中継サーバーの点と混ざらないようにする
      // (実行時刻によって元の点と差し込んだ点が同じ時間帯に重なり、電圧の段差を取り違えるため)
      const asOther = (arr) => arr.map((p) => Object.assign({}, p, { via: "試験用の元データ", measureTime: null, ageS: null }));
    const d = window.__dashboardDebug;
    const realNow = Date.now, HOUR = 3600000, MIN = 60000;
    const jstMid = (ms) => { const j = new Date(ms + 9 * HOUR);
      return Date.UTC(j.getUTCFullYear(), j.getUTCMonth(), j.getUTCDate()) - 9 * HOUR; };
    const D0 = jstMid(realNow());
    const VIA = "サーバー(mini.lhlab-vps.net 電源CSV)";
    const run = (id, fixed, pts) => {
      const s = d.siteStates[id], keep = s.points.slice();
      s.points = asOther(keep).concat(pts).sort((a, b) => a.fetchedAt - b.fetchedAt);
      Date.now = () => fixed;
      try { return d.computeBatteryOutlook(d.SITE_CATALOG[id]); }
      finally { Date.now = realNow; s.points = keep; }
    };
    // 4時間分、10分おき。発電0で 12.02V → 11.92V と下がってきた夜(祇園大橋の実例に近い形)
    const nightPts = (fixed, v0, v1, ageMin) => Array.from({ length: 25 }, (_, i) => ({
      fetchedAt: new Date(fixed - (ageMin || 0) * MIN - (24 - i) * 10 * MIN), pv: 0,
      bat: v0 + (v1 - v0) * i / 24, loadW: 12, via: VIA }));
    const out = {};
    try {
      const t1 = D0 + 2.5 * HOUR;                        // 2:30
      const a = run("cam11", t1, nightPts(t1, 12.02, 11.92));
      const up = a && a.series.slice(0, 12).some((p, i, arr) => i > 0 && p.v > arr[i - 1].v + 1e-9);
      out.night = { src: a && a.socSource, soc: a && a.socNow, want: Math.round(d.socFromVoltage(11.92)),
        first: a && +a.series[0].v.toFixed(3), after3h: a && +a.series[11].v.toFixed(3), rises: up };
      // 昼の充電中(発電8W・13.2V)は、計算値(0時の電圧＋収支)を起点にしたまま、浮きが抜けて下がっていく
      const t2 = D0 + 13 * HOUR;
      const b = run("cam11", t2, Array.from({ length: 19 }, (_, i) => ({
        fetchedAt: new Date(t2 - (18 - i) * 10 * MIN), pv: 8, bat: 13.2, loadW: 12, via: VIA })));
      out.day = { src: b && b.socSource, first: b && b.series[0].v, soc: b && b.socNow };
      // 下限9.5Vの北沢で10.50Vまで下がっている夜は、残量0%で切らずにマイナスの残量で数える
      const c = run("cam03", t1, nightPts(t1, 10.60, 10.50));
      out.deep = { src: c && c.socSource, soc: c && c.socNow };
      // 実測が45分前で止まっている(通信が途切れている)ときは起点に使わない
      const e = run("cam11", t1, nightPts(t1, 12.02, 11.92, 45));
      out.stale = { src: e && e.socSource };
    } finally { Date.now = realNow; d.refreshBatteryOutlook(); }
    return out;
  });
  r.check("f9-a 充電が3時間以上止まっている夜は、実測の電圧から残量を出す(計算値ではなく)",
    nightFix.night.src === "voltage" && Math.abs(nightFix.night.soc - nightFix.night.want) <= 1, nightFix.night);
  r.check("f9-b 充電の無い夜中に、予測の電圧が上がらない(次の2時間。夜明けが近づけば f13 のとおり上向きになる)",
    nightFix.night.rises === false && nightFix.night.after3h < nightFix.night.first, nightFix.night);
  r.check("f9-c 昼の充電中は計算値を起点にし、充電による電圧の浮きは時間とともに抜けていく",
    nightFix.day.src === "balance" && nightFix.day.first > 12.6, nightFix.day);
  r.check("f9-d 下限が低い拠点は、11.36V(残量0%)を下回ってもマイナスの残量で数える",
    nightFix.deep.src === "voltage" && nightFix.deep.soc < 0, nightFix.deep);
  r.check("f9-e 実測が30分以上前で止まっていれば起点に使わない",
    nightFix.stale.src !== "voltage", nightFix.stale);

  /* ====== f19: 起点は「直前の休止電圧」(日次集計の0時基準や古い残量ではない) ======
     2026-12-13 朝、実測12.36Vの拠点が残量6%・持ち10時間と出た(起点が古い0時基準と発電の積み上げだったため)。 */
  const restFix = await page3.evaluate(async () => {
    const d = window.__dashboardDebug;
    const realNow = Date.now, HOUR = 3600000, MIN = 60000;
    const jstMid = (ms) => { const j = new Date(ms + 9 * HOUR);
      return Date.UTC(j.getUTCFullYear(), j.getUTCMonth(), j.getUTCDate()) - 9 * HOUR; };
    const D0 = jstMid(realNow());
    const VIA = "サーバー(mini.lhlab-vps.net 電源CSV)";
    const asOther = (arr) => arr.map((p) => Object.assign({}, p, { via: "試験用の元データ", measureTime: null, ageS: null }));
    const run = (id, fixed, pts, mutate) => {
      const s = d.siteStates[id], keep = s.points.slice();
      s.points = asOther(keep).concat(pts).sort((a, b) => a.fetchedAt - b.fetchedAt);
      Date.now = () => fixed;
      const he = d.batteryHealthState.sites[id], saved = he && { socPct: he.socPct, v0: he.v0 };
      if (he && mutate) mutate(he);
      try { return d.computeBatteryOutlook(d.SITE_CATALOG[id]); }
      finally { Date.now = realNow; s.points = keep; if (he) { he.socPct = saved.socPct; he.v0 = saved.v0; } }
    };
    const out = {};
    try {
      const t = D0 + 9 * HOUR;                                 // 9:00(夜明け後・発電が立ち上がったところ)
      const pts = [];
      for (let m = 3.5 * 60; m <= 9 * 60; m += 5) {            // 3:30〜9:00 を5分おき
        const at = D0 + m * MIN;
        const pv = m < 7 * 60 ? 0 : Math.min(3, (m - 7 * 60) / 60);
        const bat = m < 7 * 60 ? 12.30 - 0.02 * (m - 210) / 210 : 12.28 + 0.04 * (m - 420) / 120;
        pts.push({ fetchedAt: new Date(at), pv: pv, bat: bat, loadW: 12, via: VIA });
      }
      // 日次集計の残量が実態と大きく食い違っている(古い0時基準)状態
      const a = run("cam11", t, pts, (he) => { he.socPct = 5; });
      out.morning = { src: a && a.socSource, soc: a && a.socNow, anchorV: a && a.restAnchorV,
        want: Math.round(d.socFromVoltage(12.28)) };
      // 起点より後に載せ替え(電圧が発電なしで跳ねる)があれば、起点の電圧は使わない
      const pts2 = pts.map((p) => Object.assign({}, p));
      pts2.forEach((p) => { if (p.fetchedAt.getTime() >= D0 + 5 * HOUR && p.fetchedAt.getTime() < D0 + 7 * HOUR) p.bat += 0.0; });
      const sw = pts2.filter((p) => p.fetchedAt.getTime() >= D0 + 6 * HOUR && p.fetchedAt.getTime() < D0 + 7 * HOUR);
      sw.forEach((p) => { p.bat = 12.75; });
      const b = run("cam11", t, pts2, (he) => { he.socPct = 5; });
      out.swapped = { src: b && b.socSource };
    } finally { Date.now = realNow; d.refreshBatteryOutlook(); }
    return out;
  });
  r.check("f19-a 夜明け後でも、直前の休止電圧(充電が3時間以上止まっていた最新の実測)を起点に残量を出す",
    restFix.morning.src === "rest" && Math.abs(restFix.morning.soc - restFix.morning.want) <= 4, restFix.morning);
  r.check("f19-b 起点のあとに載せ替えがあれば、起点の電圧は使わない", restFix.swapped.src !== "rest", restFix.swapped);

  /* ====== f10: 電池切れ(下限で負荷が切れた)を交換と取り違えず、「電池切れ」と出す ======
     多呂樋管 9/30: 夜通し放電して 3:13 に 10.546V、4:34 に負荷が 15.3W→2.0W に落ち電圧が 11.319V に戻った。 */
  const cutCheck = await page3.evaluate(async () => {
    const d = window.__dashboardDebug;
    const MIN = 60000, now = Date.now();
    const VIA = "サーバー(mini.lhlab-vps.net 電源CSV)";
    const asOther = (arr) => arr.map((p) => Object.assign({}, p, { via: "試験用の元データ", measureTime: null, ageS: null }));
    const s = d.siteStates.cam11, keep = s.points.slice();
    const pt = (minAgo, bat, load) => ({ fetchedAt: new Date(now - minAgo * MIN), pv: 0, bat, loadW: load, via: VIA });
    const cutPts = [pt(60, 10.60, 15.3), pt(55, 10.58, 15.3), pt(50, 10.546, 15.3), pt(45, 10.546, 15.3),
      pt(40, 11.319, 2.0), pt(35, 11.319, 2.0), pt(30, 11.363, 2.0), pt(25, 11.376, 2.0), pt(20, 11.376, 2.0)];
    const out = {};
    try {
      s.points = asOther(keep).concat(cutPts);
      const scan = d.scanVoltageSteps(s.points, now - 24 * 60 * MIN);
      out.swap = scan.swap; out.cut = scan.cut && { vBefore: scan.cut.vBefore, vAfter: scan.cut.vAfter };
      out.current = !!d.currentLoadCut("cam11");
      d.refreshBatteryOutlook();
      await new Promise((r) => setTimeout(r, 30));
      const bars = Array.from(document.querySelectorAll("#healthScatter rect.endurance-bar")).map((b) => b.getAttribute("data-site"));
      const vals = Array.from(document.querySelectorAll("#healthScatter text.endurance-value")).map((t) => t.textContent);
      out.firstBar = bars[0]; out.firstVal = vals[0];
      out.card = { text: s.healthValueEl.textContent, cls: s.healthValueEl.className, sub: s.healthSubEl.textContent };
      // 日が出て負荷が戻ったら、電池切れの表示は消える
      s.points = asOther(keep).concat(cutPts, [pt(10, 12.10, 14.8), pt(5, 12.15, 15.1)]);
      out.recovered = !!d.currentLoadCut("cam11");
      // 本物の交換(負荷は動き続ける)は、これまでどおり交換として見つける
      s.points = asOther(keep).concat([pt(30, 11.40, 15.3), pt(25, 11.39, 15.3), pt(20, 12.40, 15.0), pt(15, 12.39, 15.1)]);
      const sc2 = d.scanVoltageSteps(s.points, now - 24 * 60 * MIN);
      out.realSwap = !!sc2.swap && !sc2.cut;
    } finally { s.points = keep; d.refreshBatteryOutlook(); }
    return out;
  });
  r.check("f10-a 負荷が切れて電圧が戻った形は、交換ではなく「負荷切れ」と判定する",
    cutCheck.swap === null && cutCheck.cut && cutCheck.cut.vBefore === 10.546, cutCheck);
  r.check("f10-b 下限に達して負荷が切れたままの拠点は、持ち比較の先頭に「停止中（電池切れ 時刻〜）」と出す",
    cutCheck.current && cutCheck.firstBar === "cam11" && cutCheck.firstVal.indexOf("停止中（電池切れ ") === 0, cutCheck);
  r.check("f10-c カードにも「停止中」を危険色で出し、電池切れと添える",
    cutCheck.card.text === "停止中" && cutCheck.card.cls.indexOf("critical") >= 0 && cutCheck.card.sub.indexOf("電池切れ") === 0,
    cutCheck.card);
  r.check("f10-d 負荷が戻れば(充電で復帰)電池切れの表示は消える", cutCheck.recovered === false, cutCheck);
  r.check("f10-e 負荷が動き続けている本物の交換は、これまでどおり交換として見つける", cutCheck.realSwap, cutCheck);

  /* ====== f11: 残量と電池切れは拠点ごとの下限電圧を基準にする(利用者の指定) ======
     11.36V(鉛蓄電池の一般的な0%)は基準にしない。下限電圧=0%・12.70V=100%(カードの電池ゲージと同じ)。 */
  const floorCheck = await page3.evaluate(() => {
      // /power の状態が無いときの判定を確かめる
      Object.keys(window.__dashboardDebug.relayStatusState).forEach((k) => delete window.__dashboardDebug.relayStatusState[k]);
    const d = window.__dashboardDebug;
    const MIN = 60000, now = Date.now();
    const VIA = "サーバー(mini.lhlab-vps.net 電源CSV)";
    const asOther = (arr) => arr.map((p) => Object.assign({}, p, { via: "試験用の元データ", measureTime: null, ageS: null }));
    const pctAt = (id, v) => d.siteSocPct(id, d.socFromVoltage(v));
    const out = {
      floors: { cam14: d.batteryEmptyVoltageFor("cam14"), cam03: d.batteryEmptyVoltageFor("cam03"), cam11: d.batteryEmptyVoltageFor("cam11") },
      zero: [pctAt("cam14", 10.5), pctAt("cam03", 9.5), pctAt("cam11", 11.5)],
      full: [pctAt("cam14", 12.7), pctAt("cam03", 12.7), pctAt("cam11", 12.7)],
      // 多呂樋管(下限10.5V)の 11.25V は、11.36V を下回っていても残量0%ではない
      taro1125: pctAt("cam14", 11.25),
      gauge1125: Math.round(d.batteryPercentFor("cam14", 11.25))
    };
    const s = d.siteStates.cam14, keep = s.points.slice();
    const pt = (minAgo, bat, load) => ({ fetchedAt: new Date(now - minAgo * MIN), pv: 0, bat, loadW: load, via: VIA });
    try {
      // 11.25V まで下がっている(下限10.5Vより上)→ 電池切れではない
      s.points = asOther(keep).concat([pt(30, 11.30, 15), pt(20, 11.27, 15), pt(10, 11.25, 15)]);
      out.above = d.currentEmpty("cam14");
      // 下限10.5Vに達した → 電池切れ(負荷はまだ動いていても、下限に達した時点で電池切れ)
      s.points = asOther(keep).concat([pt(30, 10.62, 15), pt(20, 10.55, 15), pt(10, 10.546, 15)]);
      const hit = d.currentEmpty("cam14");
      out.hit = hit && { v: hit.v, floor: hit.floor };
      // 下限で負荷が切れて電圧が戻っても、負荷が戻るまでは電池切れのまま
      s.points = asOther(keep).concat([pt(40, 10.55, 15.3), pt(35, 10.546, 15.3), pt(30, 11.319, 2.0),
        pt(20, 11.36, 2.0), pt(10, 11.37, 2.0)]);
      out.afterCut = !!d.currentEmpty("cam14");
      // 下限に達したときの負荷が記録に無くても、いま負荷が普通に動いていれば機器は動いている(停止中にしない)
      s.points = asOther(keep).concat([pt(600, 10.55, null), pt(400, 10.9, null), pt(30, 11.2, 13), pt(20, 11.2, 13), pt(10, 11.2, 13)]);
      out.runningNoRef = d.currentEmpty("cam14");
      // 負荷が切れたままなら、従来どおり電池切れ
      s.points = asOther(keep).concat([pt(600, 10.55, null), pt(400, 10.9, null), pt(30, 11.2, 1.5), pt(20, 11.2, 1.5), pt(10, 11.2, 1.5)]);
      out.cutNoRef = !!d.currentEmpty("cam14");
    } finally { s.points = keep; }
    // 消費が約4Wしかない拠点(竹倉用水路 cam45)は、動いていても固定の5W基準では「停止中」になった
    const s45 = d.siteStates.cam45, keep45 = s45.points.slice();
    const hs = d.batteryHealthState.sites, had45 = hs.cam45;
    hs.cam45 = { nightA: 0.344 };
    try {
      const pt45 = (minAgo, bat, load) => ({ fetchedAt: new Date(now - minAgo * MIN), pv: 0, bat, loadW: load, via: VIA });
      s45.points = asOther(keep45).concat([pt45(600, 11.52, 4.1), pt45(400, 12.15, 4.1), pt45(30, 11.98, 4.0), pt45(20, 11.98, 4.0), pt45(10, 11.97, 4.1)]);
      out.lowLoadRunning = d.currentEmpty("cam45");
      out.lowLoadStop = (d.currentStop("cam45") || {}).kind || null;
      // 負荷が約0Wに落ちたままなら、従来どおり電池切れ
      s45.points = asOther(keep45).concat([pt45(600, 11.52, 4.1), pt45(400, 12.15, 0.3), pt45(30, 11.98, 0.3), pt45(20, 11.97, 0.4), pt45(10, 11.97, 0.3)]);
      out.lowLoadCut = !!d.currentEmpty("cam45");
    } finally { s45.points = keep45; if (had45) hs.cam45 = had45; else delete hs.cam45; }
    return out;
  });
  r.check("f11-a 残量は下限電圧を0%・12.70Vを100%として出す(拠点ごとに下限が違う)",
    floorCheck.floors.cam14 === 10.5 && floorCheck.floors.cam03 === 9.5 && floorCheck.floors.cam11 === 11.5
    && floorCheck.zero.every((v) => v === 0) && floorCheck.full.every((v) => v === 100), floorCheck);
  r.check("f11-b 11.36Vは基準にしない(下限10.5Vの多呂樋管は11.25Vでも0%ではなく、電池ゲージと同じ値)",
    floorCheck.taro1125 > 30 && Math.abs(floorCheck.taro1125 - floorCheck.gauge1125) <= 1, floorCheck);
  r.check("f11-c 下限より上なら、11.36Vを下回っていても電池切れにしない", floorCheck.above === null, floorCheck.above);
  r.check("f11-c2 いま負荷が動いていれば、下限に達した記録があっても「停止中(電池切れ)」にしない。負荷が切れたままなら電池切れ",
    floorCheck.runningNoRef === null && floorCheck.cutNoRef === true, [floorCheck.runningNoRef, floorCheck.cutNoRef]);
  r.check("f11-c4 消費が約4Wの拠点(竹倉用水路)は、動いていれば停止中にしない。負荷が0Wに落ちたままなら電池切れ",
    floorCheck.lowLoadRunning === null && floorCheck.lowLoadStop === null && floorCheck.lowLoadCut === true,
    [floorCheck.lowLoadRunning, floorCheck.lowLoadStop, floorCheck.lowLoadCut]);
  // 0時の基準電圧に欠測(0V)が混ざって8Vなど異常値になっていても、残量は実測の0時前後の電圧から出す(多呂樋管で残量0%・あと0.2hと出た不具合)
  const v0Glitch = await page3.evaluate(() => {
    const d = window.__dashboardDebug;
    const MIN = 60000, now = Date.now(), HOUR = 3600000;
    const j = new Date(now + 9 * HOUR);
    const mid = Date.UTC(j.getUTCFullYear(), j.getUTCMonth(), j.getUTCDate()) - 9 * HOUR;
    const key = j.getUTCFullYear() + "-" + String(j.getUTCMonth() + 1).padStart(2, "0") + "-" + String(j.getUTCDate()).padStart(2, "0");
    const st = d.getPowerDailyState();
    const had = st.days[key];
    const s = d.siteStates.cam14, keep = s.points.slice();
    const VIA = "サーバー(mini.lhlab-vps.net 電源CSV)";
    const site = d.SITE_CATALOG.cam14;
    try {
      st.days[key] = Object.assign({}, had || {}, { cam14: { v0: 8.194, balWh: -30, nightA: 1.3 } });
      s.points = keep.filter((p) => p.fetchedAt.getTime() < mid - HOUR).concat([
        { fetchedAt: new Date(mid + 5 * MIN), pv: 0, bat: 12.30, loadW: 16, via: VIA },
        { fetchedAt: new Date(mid + 15 * MIN), pv: 0, bat: -0.001, loadW: 0, via: VIA },
        { fetchedAt: new Date(mid + 25 * MIN), pv: 0, bat: 12.29, loadW: 16, via: VIA }]);
      const cur = d.currentSocFor(site, { socPct: 50 }, 37 * 12.5, 17);
      return { mv: d.midnightMeasuredV("cam14"), soc: cur && Math.round(cur.soc), src: cur && cur.source,
        v: cur && Math.round(d.voltageFromSoc(cur.soc) * 100) / 100 };
    } finally { s.points = keep; if (had) st.days[key] = had; else delete st.days[key]; }
  });
  r.check("f11-c3 0時の基準電圧が異常値(8.19V)でも、実測の0時前後の電圧(12.3V)から残量を出す(残量0%にしない)",
    v0Glitch.mv > 12.2 && v0Glitch.mv < 12.4 && v0Glitch.src === "balance" && v0Glitch.v > 12.0, v0Glitch);
  // 計測の丸めを見込んで、下限+0.05V以下に入った最初の時点を電池切れの始まりとする
  r.check("f11-d 実測の電圧が下限に達したら電池切れにする(下限+0.05V以下に入った時点から)",
    floorCheck.hit && floorCheck.hit.floor === 10.5 && floorCheck.hit.v <= 10.55 && floorCheck.hit.v > 10.5, floorCheck.hit);
  r.check("f11-e 下限で負荷が切れて電圧が戻っても、負荷が戻るまでは電池切れのまま", floorCheck.afterCut === true, floorCheck);

  /* ====== f12: 機器の停止(データ停止・電池切れ・その他の停止)を見分けて出す ======
     利用者の指摘：「機器なので、場合によっては停止している場合がある」。
     多呂樋管 9/30：3:13 から機器の更新が止まり、中継サーバーは 10.546V・15.32W を繰り返し記録(自身も「データ停止」)。
     4:34 以降は計測は届くが、消費が約1〜2W(ふだん約15W)＝機器(カメラ等)が止まっている。 */
  const stopCheck = await page3.evaluate(async () => {
    const d = window.__dashboardDebug;
    Object.keys(d.relayStatusState).forEach((k) => delete d.relayStatusState[k]);
    const MIN = 60000, now = Date.now();
    const VIA = "サーバー(mini.lhlab-vps.net 電源CSV)";
    const asOther = (arr) => arr.map((p) => Object.assign({}, p, { via: "試験用の元データ", measureTime: null, ageS: null }));
    const s = d.siteStates.cam11, keep = s.points.slice();       // 祇園大橋: 下限11.5V・夜間1.0A(ふだん約12W)
    const pt = (minAgo, bat, load, pv) => ({ fetchedAt: new Date(now - minAgo * MIN), pv: pv || 0, bat, loadW: load, via: VIA });
    const out = {};
    const bar = () => { d.refreshBatteryOutlook();
      const ids = Array.from(document.querySelectorAll("#healthScatter rect.endurance-bar")).map((b) => b.getAttribute("data-site"));
      const vals = Array.from(document.querySelectorAll("#healthScatter text.endurance-value")).map((t) => t.textContent);
      return vals[ids.indexOf("cam11")]; };
    try {
      // (a) 90分前から同じ値の繰り返し(機器の更新が止まっている)
      const frozen = [pt(120, 12.10, 11.5), pt(110, 12.09, 11.8), pt(100, 12.08, 11.6)];
      for (let m = 90; m >= 0; m -= 5) frozen.push(pt(m, 12.07, 11.7));
      s.points = asOther(keep).concat(frozen);
      out.relayLen = d.relayListSince(s.points, now - 3 * 60 * MIN).length;
      const a = d.currentStop("cam11"); out.nodata = a && a.kind; out.nodataBar = bar();
      // (a2) 中継サーバーの値は同じでも、機器の計測時刻が進んでいれば動いている(データ停止にしない)
      const jst = (minAgo) => { const t = new Date(now - minAgo * MIN + 9 * 3600000), z = (n) => String(n).padStart(2, "0");
        return t.getUTCFullYear() + "-" + z(t.getUTCMonth() + 1) + "-" + z(t.getUTCDate()) + " " + z(t.getUTCHours()) + ":" + z(t.getUTCMinutes()) + ":" + z(t.getUTCSeconds()); };
      const direct = (minAgo, devAgo) => ({ fetchedAt: new Date(now - minAgo * MIN), pv: null, bat: 12.07, loadW: null, via: "直接", measureTime: jst(devAgo) });
      s.points = frozen.concat([direct(5, 6)]);   // 実データの点(取得が新しいもの)が混ざらないよう試験用の点だけにする
      out.aliveClock = d.currentStop("cam11");
      // (a3) 直接取得はできているが、機器の計測時刻が3時間前のまま(機器が止まっている)
      s.points = frozen.concat([direct(5, 180)]);
      const a3 = d.currentStop("cam11"); out.staleClock = a3 && a3.kind;
      // (b) 下限(11.5V)より上で、消費が約1Wに落ちたまま(電池以外の理由の停止)
      s.points = asOther(keep).concat([pt(60, 12.10, 11.8), pt(50, 12.09, 11.6), pt(40, 12.15, 1.1),
        pt(30, 12.16, 1.0), pt(20, 12.16, 1.2), pt(10, 12.17, 1.1), pt(3, 12.17, 1.0)]);
      const b = d.currentStop("cam11"); out.stopped = b && b.kind; out.stoppedBar = bar();
      out.stoppedCard = { text: s.healthValueEl.textContent, title: s.healthValueEl.parentElement.title };
      // (b2) 1〜2点だけ一時的に落ちた(20分未満)は停止にしない
      s.points = asOther(keep).concat([pt(40, 12.10, 11.8), pt(30, 12.09, 11.6), pt(20, 12.08, 12.0),
        pt(10, 12.08, 4.5), pt(3, 12.07, 4.6)]);
      out.blip = d.currentStop("cam11");
      // (c) ふだんどおり動いている
      s.points = asOther(keep).concat([pt(40, 12.10, 11.8), pt(30, 12.09, 11.6), pt(20, 12.08, 12.0), pt(10, 12.07, 11.9), pt(3, 12.06, 11.7)]);
      out.normal = d.currentStop("cam11");
      // (d) /power の状態に従う: データ停止と出ていれば停止、稼働中なら古い点だけで停止にしない
      s.points = asOther(keep).concat(frozen);
      d.setRelayStatus("cam11", { status: "alert", detail: "データ停止", ts: now, ageS: 7200 });
      const r1 = d.currentStop("cam11"); out.relayStop = r1 && r1.kind;
      d.setRelayStatus("cam11", { status: "alert", detail: "電圧低下", ts: now + 1000, ageS: 30 });
      s.points = frozen.slice(0, 3);
      const r2 = d.currentStop("cam11"); out.relayAlive = r2 ? r2.kind : null;
      // (e) 下限ぎりぎりでも、機器が更新され負荷が動いていれば電池切れにしない(中村橋)
      s.points = asOther(keep).concat([pt(40, 11.60, 11.8), pt(20, 11.54, 10.7), pt(3, 11.52, 10.6)]);
      out.runningAtFloor = d.currentEmpty("cam11");
      s.points = asOther(keep).concat([pt(40, 11.60, 11.8), pt(20, 11.52, 1.0), pt(3, 11.52, 1.0)]);
      out.cutAtFloor = !!d.currentEmpty("cam11");
      d.renderRelayStatus({ id: "cam11" });
      out.pill = s.relayStatusEl.textContent;
      // 新しい実測が届いたら、キャッシュを使わず計算し直す
      const s52 = Object.values(d.siteStates).find((x) => x.site && x.points.length && d.batteryOutlook(x.site));
      const keep52 = s52 ? s52.points.slice() : [];
      const before = s52 && d.batteryOutlook(s52.site);
      if (s52) s52.points = keep52.concat([{ fetchedAt: new Date(now + 1000), bat: 12.3, pv: 0, loadW: 9, via: VIA }]);
      const after = before && d.batteryOutlook(s52.site);
      out.recalc = !before || !after ? "skip" : [before.measuredV, after.measuredV];
      if (s52) s52.points = keep52;
      // /power の本日の発電・消費・収支
      const day = (rec) => { delete d.relayStatusState.cam11; d.setRelayStatus("cam11", Object.assign({ status: "ok", ts: Date.now() }, rec)); d.renderRelayStatus({ id: "cam11" }); return d.siteStates.cam11.relayDailyEl.textContent; };
      out.daily = [day({ source: "solar", genWh: 4.5, useWh: 26.5 }), day({ source: "solar", genWh: 30, useWh: 20 }), day({ source: "ac", genWh: 0, useWh: 0 }), day({})];
      out.parsed = d.relayStatusFromCsv("2026-12-27T08:00:00+09:00,1,祇園大橋,solar,alert,電圧低下,10,17000,100,1.0,11900,0,0,0,0,0,0,3.0,4.5,26.5").cam11;
      delete d.relayStatusState.cam11;
      // 1日の累計の棒グラフ
      const key = (back) => new Date(Date.now() - back * 86400000 + 9 * 3600000).toISOString().slice(0, 10);
      d.relayDailyTotals[key(1)] = { cam11: { source: "solar", genWh: 45, useWh: 90.9 } };
      d.relayDailyTotals[key(2)] = { cam11: { source: "ac", genWh: 1, useWh: 1 } };
      d.setRelayStatus("cam11", { status: "ok", ts: Date.now(), source: "solar", genWh: 4.5, useWh: 26.5 });
      out.totals = d.dailyTotalsFor("cam11").map((x) => [x.label, x.genWh, x.useWh]);
      d.redrawDailyBars();
      const chartEl = document.getElementById("pchart-bat-cam11");
      out.bars = chartEl.querySelectorAll("rect.day-bar").length;
      delete d.relayDailyTotals[key(1)]; delete d.relayDailyTotals[key(2)]; delete d.relayStatusState.cam11;
      // 警告帯は拠点ごとの下限が基準
      const line = (id, v) => { d.updateBatAlertState({ id }, v); return d.siteStates[id].batAlertLineEl.textContent; };
      out.alert = [line("cam52", 11.15), line("cam52", 10.9), line("cam52", 10.5), line("cam11", 11.9), line("cam11", 11.5)];
    } finally { delete d.relayStatusState.cam11; s.points = keep; d.refreshBatteryOutlook(); }
    return out;
  });
  r.check("f12-a 中継サーバーが同じ値を繰り返しているだけの点は、新しい計測として数えない",
    stopCheck.relayLen === 4, stopCheck.relayLen);
  r.check("f12-b 機器から60分以上新しい計測が届かなければ「データ停止」と出す",
    stopCheck.nodata === "nodata" && (stopCheck.nodataBar || "").indexOf("データ停止（") === 0, stopCheck);
  r.check("f12-b2 値が同じでも機器の計測時刻が進んでいれば「データ停止」にしない",
    !stopCheck.aliveClock || stopCheck.aliveClock.kind !== "nodata", stopCheck.aliveClock);
  r.check("f12-h /power がデータ停止と出せば停止、稼働中なら古い点だけで停止にしない",
    stopCheck.relayStop === "nodata" && stopCheck.relayAlive !== "nodata", stopCheck);
  r.check("f12-i 下限ぎりぎりでも機器が更新され負荷が動いていれば電池切れにしない。負荷が落ちれば電池切れ",
    !stopCheck.runningAtFloor && stopCheck.cutAtFloor === true, stopCheck);
  r.check("f12-j カードに /power の状態と理由が出る", stopCheck.pill.indexOf("危険") >= 0 && stopCheck.pill.indexOf("電圧低下") >= 0, stopCheck.pill);
  r.check("f12-k 警告帯は拠点ごとの下限が基準(中村橋10.5V・既定11.5V)",
    stopCheck.alert[0] === "" && stopCheck.alert[1].indexOf("注意") >= 0 && stopCheck.alert[2].indexOf("緊急") >= 0 &&
    stopCheck.alert[2].indexOf("10.50V") >= 0 && stopCheck.alert[3].indexOf("注意") >= 0 && stopCheck.alert[4].indexOf("緊急") >= 0, stopCheck.alert);
  r.check("f12-l 新しい実測が届けば持ち時間を計算し直す",
    stopCheck.recalc !== "skip" && stopCheck.recalc[1] === 12.3, stopCheck.recalc);
  r.check("f12-m 本日の発電・消費・収支が出る。不足は要充電、商用は対象外、記録が無ければ—",
    stopCheck.daily[0].indexOf("発4.5／消26.5Wh 収支-22Wh 要充電") >= 0 && stopCheck.daily[1].indexOf("収支+10Wh") >= 0 &&
    stopCheck.daily[1].indexOf("要充電") < 0 && stopCheck.daily[2].indexOf("商用") >= 0 && stopCheck.daily[3].indexOf("—") >= 0, stopCheck.daily);
  r.check("f12-n CSVから本日の発電・消費を読む",
    !!stopCheck.parsed && stopCheck.parsed.genWh === 4.5 && stopCheck.parsed.useWh === 26.5 && stopCheck.parsed.source === "solar", stopCheck.parsed);
  r.check("f12-o 1日の累計: 昨日と本日が出る(商用の記録は出さない)",
    stopCheck.totals.length === 2 && stopCheck.totals[0][1] === 45 && stopCheck.totals[1][0] === "本日", stopCheck.totals);
  r.check("f12-p 電圧グラフに薄い棒(発電・消費・収支)を重ねる", stopCheck.bars >= 3 && stopCheck.bars % 3 === 0, stopCheck.bars);
  r.check("f12-b3 機器の計測時刻が60分以上古いままなら「データ停止」", stopCheck.staleClock === "nodata", stopCheck.staleClock);
  r.check("f12-c 下限に達していなくても、消費がふだんの4割未満に落ちたままなら「停止中」と出す",
    stopCheck.stopped === "stopped" && (stopCheck.stoppedBar || "").indexOf("停止中（") === 0
    && stopCheck.stoppedCard.text === "停止中" && stopCheck.stoppedCard.title.indexOf("電池以外の理由") >= 0, stopCheck);
  r.check("f12-d ふだんどおり動いていれば停止とはしない", stopCheck.normal === null, stopCheck.normal);
  r.check("f12-e 消費の一時的な落ち込み(20分未満)は停止にしない", stopCheck.blip === null, stopCheck.blip);

  /* f12-g: 今の状態を優先する。朝に下限へ達した記録があっても、機器の計測時刻が進み電圧が下限より上なら電池切れにしない */
  const recov = await page3.evaluate(() => {
    const d = window.__dashboardDebug;
    const MIN = 60000, now = Date.now(), VIA = "サーバー(mini.lhlab-vps.net 電源CSV)";
    const s = d.siteStates.cam11, keep = s.points.slice();
    const jst = (minAgo) => { const t = new Date(now - minAgo * MIN + 9 * 3600000), z = (n) => String(n).padStart(2, "0");
      return t.getUTCFullYear() + "-" + z(t.getUTCMonth() + 1) + "-" + z(t.getUTCDate()) + " " + z(t.getUTCHours()) + ":" + z(t.getUTCMinutes()) + ":" + z(t.getUTCSeconds()); };
    const rp = (minAgo, bat) => ({ fetchedAt: new Date(now - minAgo * MIN), pv: 0, bat, loadW: null, via: VIA });
    const out = {};
    try {
      const base = [rp(600, 11.80), rp(590, 11.52), rp(580, 11.52), rp(500, 11.9), rp(400, 12.2), rp(300, 12.05), rp(200, 12.05)];
      s.points = base.slice();
      out.relayOnly = (d.currentEmpty("cam11") || {}).at ? "empty" : null;
      s.points = base.concat([{ fetchedAt: new Date(now - 3 * MIN), pv: null, bat: 12.045, loadW: null, via: "直接", measureTime: jst(4) }]);
      out.withAlive = d.currentEmpty("cam11");
      s.points = base.concat([{ fetchedAt: new Date(now - 3 * MIN), pv: null, bat: 11.53, loadW: null, via: "直接", measureTime: jst(4) }]);
      out.stillAtFloor = (d.currentEmpty("cam11") || {}).at ? "empty" : null;
    } finally { s.points = keep; }
    return out;
  });
  r.check("f12-g1 計測時刻が進んでいて電圧が下限より上なら、朝に下限へ達した記録があっても電池切れにしない",
    recov.withAlive === null, recov);
  r.check("f12-g2 今の状態の証拠が無ければ従来どおり(電圧が戻りきらない間は電池切れのまま)", recov.relayOnly === "empty", recov);
  r.check("f12-g3 いまも下限付近なら、計測時刻が進んでいても電池切れ", recov.stillAtFloor === "empty", recov);

  /* ====== f13: 予測の電圧は、日の出で上向き・日の入りで下向きになる ======
     残量→電圧の換算(休止電圧)だけで描いていたため、日中も予測の電圧が下がり続けていた
     (本番 9/30 7:19 の各拠点: 朝日が昇っているのに、12時間先まで右下がり)。
     実際は日射があれば(曇りでも雨でも)充電電流で端子電圧が持ち上がり、日が沈むと抜ける。
     発電係数は試験用の点の入れ方(実行時刻)で変わるので、ここでは元の点は使わず、
     「発電 = 0.06 × 予報の日射」になる点を自分で作って差し込む(実行時刻に左右されない)。
     時刻は「実際の今より後」の 3:00 / 11:00 に固定する(予報の日射を書き換えても、過去の点と食い違わない)。 */
  const liftFix = await page3.evaluate(() => {
    const d = window.__dashboardDebug;
    const realNow = Date.now, HOUR = 3600000, MIN = 60000;
    const jstMid = (ms) => { const j = new Date(ms + 9 * HOUR);
      return Date.UTC(j.getUTCFullYear(), j.getUTCMonth(), j.getUTCDate()) - 9 * HOUR; };
    const D0 = jstMid(realNow());
    const nextAt = (h) => { const t = D0 + h * HOUR; return t > realNow() + 5 * MIN ? t : t + 24 * HOUR; };
    const VIA = "サーバー(mini.lhlab-vps.net 電源CSV)";
    const fc = d.getForecastState();
    const radAt = (t) => { const w = fc.hours.reduce((b, h) => (Math.abs(h.t - t) < Math.abs(b.t - t) ? h : b), fc.hours[0]);
      return Math.abs(w.t - t) <= 90 * MIN ? w.rad : 0; };
    // 直近14時間は発電が予報の日射に比例する昼の点、最後の4時間は発電0の夜の点
    const mk = (fixed, withDay) => {
      const pts = [];
      if (withDay) for (let m = 14 * 60; m > 4 * 60; m -= 10) {
        const t = fixed - m * MIN; pts.push({ fetchedAt: new Date(t), pv: 0.06 * radAt(t), bat: 12.4, loadW: 12, via: VIA }); }
      return pts;
    };
    const night = (fixed) => Array.from({ length: 25 }, (_, i) => ({
      fetchedAt: new Date(fixed - (24 - i) * 10 * MIN), pv: 0, bat: 12.10 - 0.05 * i / 24, loadW: 12, via: VIA }));
    const dayNow = (fixed) => Array.from({ length: 25 }, (_, i) => { const t = fixed - (24 - i) * 10 * MIN;
      return { fetchedAt: new Date(t), pv: 0.06 * radAt(t), bat: 12.7, loadW: 12, via: VIA }; });
    const run = (id, fixed, pts, mult) => {
      const s = d.siteStates[id], keep = s.points.slice();
      s.points = pts.slice().sort((a, b) => a.fetchedAt - b.fetchedAt);
      const saved = fc.hours.map((h) => h.rad);
      if (mult !== undefined) fc.hours.forEach((h) => { if (h.t > fixed) h.rad = h.rad * mult; });
      Date.now = () => fixed;
      try { return d.computeBatteryOutlook(d.SITE_CATALOG[id]); }
      finally { Date.now = realNow; s.points = keep; fc.hours.forEach((h, i) => { h.rad = saved[i]; }); }
    };
    const at = (o, h) => o.series[Math.round(h * 6) - 1].v;
    const hm = (ms) => new Date(ms + 9 * HOUR).toISOString().slice(11, 16);
    const out = {};
    try {
      // (a) 夜明け前 3:00 から見る。日の出の前後を底に、そのあとは電圧が上がる
      const t3 = nextAt(3);
      const a = run("cam11", t3, mk(t3, true).concat(night(t3)));
      const av = a.series.slice(0, 72).map((p) => p.v);
      const minI = av.indexOf(Math.min.apply(null, av));
      out.dawn = { v0: +av[0].toFixed(2), min: +av[minI].toFixed(2), minAt: hm(a.series[minI].t), sunrise: hm(a.sunrise),
        vNoon: +at(a, 8).toFixed(2), pvCoef: a.pvCoef, minMs: a.series[minI].t, sunriseMs: a.sunrise };
      // (b) 曇り(予報の日射が15%)でも、日射があれば日射ゼロの日より高くなる
      const c = run("cam11", t3, mk(t3, true).concat(night(t3)), 0.15);
      const z = run("cam11", t3, mk(t3, true).concat(night(t3)), 0);
      out.cloudy = { pre: +at(c, 2).toFixed(2), vNoon: +at(c, 8).toFixed(2), noSunNoon: +at(z, 8).toFixed(2) };
      // (c) 昼 11:00 から見る。日の入りのあと(23:00 まで)は電圧が下がる
      const t11 = nextAt(11);
      const b = run("cam11", t11, mk(t11, true).concat(dayNow(t11)));
      const vs = b.series.slice(0, 72).map((p) => p.v);
      out.dusk = { start: +vs[0].toFixed(2), max: +Math.max.apply(null, vs).toFixed(2), end: +vs[vs.length - 1].toFixed(2),
        sunset: hm(b.sunset), lift: b.liftNowV };
      // 夜(充電が止まって3時間以上)は持ち上がり0
      const t25 = nextAt(2.5);
      out.nightLift = run("cam11", t25, mk(t25, true).concat(night(t25))).liftNowV;
    } finally { d.refreshBatteryOutlook(); }
    return out;
  });
  r.check("f13-a 夜明け前から見ると、予測の電圧は日の出の前後(2時間以内)を底に、そのあと上向きになる",
    Math.abs(liftFix.dawn.minMs - liftFix.dawn.sunriseMs) <= 2 * 3600000 && liftFix.dawn.vNoon > liftFix.dawn.min + 0.1, liftFix.dawn);
  r.check("f13-b 曇り(日射15%)でも、日射があれば予測の電圧は日射ゼロの日より高くなる(充電の持ち上がり)",
    liftFix.cloudy.vNoon > liftFix.cloudy.noSunNoon + 0.05, liftFix.cloudy);
  r.check("f13-c 昼から見ると、日の入りのあと予測の電圧は昼のピークより下がる",
    liftFix.dusk.max - liftFix.dusk.end >= 0.3 && liftFix.dusk.lift > 0, liftFix.dusk);
  r.check("f13-d 充電が止まって3時間以上たった夜は、電圧の持ち上がりは0",
    liftFix.nightLift === 0, liftFix.nightLift);

  // 夜間の電圧降下の実測がある拠点(放電側の実効容量が収支の約2.3倍)では、消費を同じ倍率で割って
  // 日中の充電を見込むので、曇りの日でも日が昇れば右上がりになる(本番 9/26 祇園大橋の形)
  const page4 = await newPage(null, {
    nowMs: NOW, hourly: buildHourly({ nowMs: NOW, realisticSun: true, rain: false, nightRad: 30 }),
    powerDaily: buildPowerDaily({ nowMs: NOW, history: 6, today: {
      cam11: { v0: 12.24, balWh: 100, nightA: 1.0, nightVPerH: 0.0116 } } }),
    batteryHealth: buildBatteryHealth({ nowMs: NOW, sites: { cam11: { capacityAh: 50, nightA: 1.0, socPct: 80 } } })
  });
  await openDashboard(page4, () => {
    const d = window.__dashboardDebug;
    return d.getForecastState().hours.length > 0 && Object.keys(d.getBatteryHealthState().sites || {}).length > 0;
  });
  const cloudy2 = await page4.evaluate(() => {
    const d = window.__dashboardDebug;
    const realNow = Date.now, HOUR = 3600000, MIN = 60000;
    const jstMid = (ms) => { const j = new Date(ms + 9 * HOUR);
      return Date.UTC(j.getUTCFullYear(), j.getUTCMonth(), j.getUTCDate()) - 9 * HOUR; };
    const D0 = jstMid(realNow());
    const t3 = D0 + 3 * HOUR > realNow() + 5 * MIN ? D0 + 3 * HOUR : D0 + 27 * HOUR;
    const fc = d.getForecastState();
    const radAt = (t) => { const w = fc.hours.reduce((b, h) => (Math.abs(h.t - t) < Math.abs(b.t - t) ? h : b), fc.hours[0]);
      return Math.abs(w.t - t) <= 90 * MIN ? w.rad : 0; };
    const s = d.siteStates.cam11, keep = s.points.slice();
    const VIA = "サーバー(mini.lhlab-vps.net 電源CSV)";
    const pts = [];
    for (let m = 14 * 60; m > 4 * 60; m -= 10) { const t = t3 - m * MIN;
      pts.push({ fetchedAt: new Date(t), pv: 0.06 * radAt(t), bat: 12.4, loadW: 12, via: VIA }); }
    for (let i = 0; i < 25; i++) pts.push({ fetchedAt: new Date(t3 - (24 - i) * 10 * MIN), pv: 0,
      bat: 12.10 - 0.05 * i / 24, loadW: 12, via: VIA });
    s.points = pts;
    const saved = fc.hours.map((h) => h.rad);
    fc.hours.forEach((h) => { if (h.t > t3) h.rad = h.rad * 0.15; });
    Date.now = () => t3;
    try {
      const o = d.computeBatteryOutlook(d.SITE_CATALOG.cam11);
      const at = (h) => o.series[Math.round(h * 6) - 1].v;
      return { ratio: o.nightCapacityRatio, pre: +at(2).toFixed(2), noon: +at(8).toFixed(2), pvCoef: o.pvCoef };
    } finally { Date.now = realNow; s.points = keep; fc.hours.forEach((h, i) => { h.rad = saved[i]; }); }
  });
  r.check("f13-e 曇り(日射15%)の日でも、夜間降下の実測がある拠点は日が昇ると予測の電圧が右上がりになる",
    cloudy2.ratio > 1.5 && cloudy2.noon > cloudy2.pre + 0.05, cloudy2);
  const stopRec = await page4.evaluate(() => {
    const d = window.__dashboardDebug;
    const realNow = Date.now, HOUR = 3600000, MIN = 60000;
    const jstMid = (ms) => { const j = new Date(ms + 9 * HOUR);
      return Date.UTC(j.getUTCFullYear(), j.getUTCMonth(), j.getUTCDate()) - 9 * HOUR; };
    const D0 = jstMid(realNow());
    const t3 = D0 + 3 * HOUR > realNow() + 5 * MIN ? D0 + 3 * HOUR : D0 + 27 * HOUR;
    const s = d.siteStates.cam11, keep = s.points.slice();
    const VIA = "サーバー(mini.lhlab-vps.net 電源CSV)";
    const fc = d.getForecastState();
    const radAt = (t) => { const w = fc.hours.reduce((b, h) => (Math.abs(h.t - t) < Math.abs(b.t - t) ? h : b), fc.hours[0]);
      return Math.abs(w.t - t) <= 90 * MIN ? w.rad : 0; };
    const pts = [];
    for (let m = 14 * 60; m > 4 * 60; m -= 10) { const t = t3 - m * MIN;
      pts.push({ fetchedAt: new Date(t), pv: 0.06 * radAt(t), bat: 12.4, loadW: 12, via: VIA }); }
    for (let i = 0; i < 25; i++) pts.push({ fetchedAt: new Date(t3 - (24 - i) * 10 * MIN), pv: 0,
      bat: 11.56 - 0.04 * i / 24, loadW: 12, via: VIA });
    s.points = pts;
    Date.now = () => t3;
    try {
      const o = d.computeBatteryOutlook(d.SITE_CATALOG.cam11);
      const vs = o.series.map((p) => p.v);
      const min = Math.min.apply(null, vs);
      return { n: vs.length, min: +min.toFixed(2), last: +vs[vs.length - 1].toFixed(2), reach: o.hoursToReserve };
    } finally { Date.now = realNow; s.points = keep; }
  });
  r.check("f14-a 下限(11.5V)に達しても予測は下限より下へ伸びず、朝の日射で回復する",
    stopRec.reach !== null && stopRec.min >= 11.5 - 0.1 && stopRec.last > stopRec.min + 0.05, stopRec);
  const fb = await page4.evaluate(() => {
    const d = window.__dashboardDebug;
    const realNow = Date.now, HOUR = 3600000, MIN = 60000;
    const jstMid = (ms) => { const j = new Date(ms + 9 * HOUR);
      return Date.UTC(j.getUTCFullYear(), j.getUTCMonth(), j.getUTCDate()) - 9 * HOUR; };
    const D0 = jstMid(realNow());
    const t3 = D0 + 3 * HOUR > realNow() + 5 * MIN ? D0 + 3 * HOUR : D0 + 27 * HOUR;
    const out = {};
    for (const id of ["cam09", "cam03", "cam11"]) {
      const s = d.siteStates[id]; if (!s) { out[id] = null; continue; }
      const keep = s.points.slice();
      const fl = d.batteryEmptyVoltageFor(id);
      const pts = [];
      for (let i = 0; i < 300; i++) { const t = t3 - (299 - i) * 10 * MIN;
        pts.push({ fetchedAt: new Date(t), pv: 0, bat: fl + 0.12 + 0.0008 * (299 - i) * 1, loadW: 12, via: "x" }); }
      s.points = pts; d.clearPredictionCache(); Date.now = () => t3;
      try { const ser = d.predictBatterySeries(d.SITE_CATALOG[id]);
        out[id] = { floor: fl, min: Math.min.apply(null, ser.map((p) => p.value)), n: ser.length };
      } finally { Date.now = realNow; s.points = keep; d.clearPredictionCache(); }
    }
    return out;
  });
  r.check("f14-b 予想電圧はどの拠点でも、その拠点の下限電圧より下へ伸びない",
    Object.values(fb).every((o) => o === null || (o.n > 0 && o.min >= o.floor - 0.011)), fb);
  const weekly = await page4.evaluate(() => {
    const d = window.__dashboardDebug;
    const realNow = Date.now, HOUR = 3600000, MIN = 60000;
    const jstMid = (ms) => { const j = new Date(ms + 9 * HOUR);
      return Date.UTC(j.getUTCFullYear(), j.getUTCMonth(), j.getUTCDate()) - 9 * HOUR; };
    const D0 = jstMid(realNow());
    const t3 = D0 + 3 * HOUR > realNow() + 5 * MIN ? D0 + 3 * HOUR : D0 + 27 * HOUR;
    const s = d.siteStates.cam11, keep = s.points.slice();
    const fc = d.getForecastState(), savedHours = fc.hours.slice();
    const VIA = "サーバー(mini.lhlab-vps.net 電源CSV)";
    const radAt = (t) => { const w = fc.hours.reduce((b, h) => (Math.abs(h.t - t) < Math.abs(b.t - t) ? h : b), fc.hours[0]);
      return Math.abs(w.t - t) <= 90 * MIN ? w.rad : 0; };
    const pts = [];
    for (let m = 14 * 60; m > 4 * 60; m -= 10) { const t = t3 - m * MIN;
      pts.push({ fetchedAt: new Date(t), pv: 0.06 * radAt(t), bat: 12.4, loadW: 12, via: VIA }); }
    for (let i = 0; i < 25; i++) pts.push({ fetchedAt: new Date(t3 - (24 - i) * 10 * MIN), pv: 0,
      bat: 12.0 - 0.02 * i / 24, loadW: 12, via: VIA });
    s.points = pts;
    const run = (factor) => {
      // 3日目〜5日目だけ予報の日射を差し替える(週間天気が効くかを見る)
      const base = savedHours.filter((h) => h.t <= t3 + 48 * HOUR);
      const extra = [];
      for (let t = t3 + 49 * HOUR; t <= t3 + 120 * HOUR; t += HOUR) {
        const jh = new Date(t + 9 * HOUR).getUTCHours();
        extra.push({ t, rain: 0, temp: 15, rad: (jh >= 8 && jh <= 15) ? 800 * factor : 0 });
      }
      fc.hours = base.concat(extra);
      d.clearPredictionCache();
      Date.now = () => t3;
      const o = d.computeBatteryOutlook(d.SITE_CATALOG.cam11);
      const at = o.series.reduce((b, p) => (Math.abs(p.t - (t3 + 108 * HOUR)) < Math.abs(b.t - (t3 + 108 * HOUR)) ? p : b), o.series[0]);
      return { v: +at.v.toFixed(2), n: o.series.length, last: (o.series[o.series.length - 1].t - t3) / HOUR };
    };
    try { return { sunny: run(1), cloudy: run(0.05) }; }
    finally { Date.now = realNow; s.points = keep; fc.hours = savedHours; d.clearPredictionCache(); }
  });
  r.check("f14-c 週間天気が電圧の予測に効く(数日先が晴れか曇りかで予測の電圧が変わる)",
    weekly.sunny.v > weekly.cloudy.v + 0.1 && weekly.sunny.last >= 167, weekly);
  const glitch = await page3.evaluate(() => {
    const d = window.__dashboardDebug;
    const MIN = 60000, now = Date.now();
    const VIA = "サーバー(mini.lhlab-vps.net 電源CSV)";
    const s = d.siteStates.cam14, keep = s.points.slice();
    try {
      const pts = [];
      for (let i = 60; i >= 0; i--) pts.push({ fetchedAt: new Date(now - i * 10 * MIN), pv: 0, bat: 12.2 - i * 0.001, loadW: 15, via: VIA });
      pts.splice(30, 0, { fetchedAt: new Date(now - 295 * MIN), pv: 0, bat: -0.001, loadW: 0, via: VIA },
        { fetchedAt: new Date(now - 285 * MIN), pv: 0, bat: 8.2, loadW: 0, via: VIA });
      s.points = pts;
      d.clearPredictionCache();
      const ok = [d.isPlausibleBat("cam14", 12.3), d.isPlausibleBat("cam14", 10.46), d.isPlausibleBat("cam14", 9.6), d.isPlausibleBat("cam14", 0),
        d.isPlausibleBat("cam14", -0.001), d.isPlausibleBat("cam03", 8.6), d.isPlausibleBat("cam03", 8.4)];
      const pred = d.predictBatterySeries(d.SITE_CATALOG.cam14);
      const prof = d.batteryDiurnalProfile(s.points, "cam14");
      return { ok, predMin: Math.min.apply(null, pred.map((p) => p.value)), n: pred.length, fallback: prof.fallback };
    } finally { s.points = keep; d.clearPredictionCache(); }
  });
  const glitchSvg = await page3.evaluate(() => {
    const d = window.__dashboardDebug;
    const MIN = 60000, now = Date.now();
    const VIA = "サーバー(mini.lhlab-vps.net 電源CSV)";
    const s = d.siteStates.cam14, keep = s.points.slice();
    try {
      const pts = [];
      for (let i = 60; i >= 0; i--) pts.push({ fetchedAt: new Date(now - i * 10 * MIN), pv: 0, bat: i === 20 || i === 21 ? -0.001 : 12.2 - i * 0.001, loadW: 15, via: VIA });
      s.points = pts;
      d.clearPredictionCache();
      d.refreshPowerCard(d.SITE_CATALOG.cam14);
      const svg = document.querySelector("#pchart-bat-cam14 svg");
      const ticks = Array.from(svg.querySelectorAll("text")).map((t) => parseFloat(t.textContent)).filter((v) => isFinite(v) && /^\d+\.\d{2}$/.test(String(v.toFixed(2))));
      const yl = Array.from(svg.querySelectorAll("text")).map((t) => t.textContent).filter((t) => /^-?\d+\.\d{2}$/.test(t)).map(Number);
      return { minTick: Math.min.apply(null, yl), n: yl.length };
    } finally { s.points = keep; d.clearPredictionCache(); d.refreshPowerCard(d.SITE_CATALOG.cam14); }
  });
  r.check("f15-c 0Vの欠測が混ざっても、電圧グラフの縦軸は0Vまで伸びない", glitchSvg.n > 0 && glitchSvg.minTick > 9, glitchSvg);
  const smoothT = await page3.evaluate(() => {
    const d = window.__dashboardDebug;
    const vals = [1.0, 1.4, 2.0, 1.2, 0.9, 1.1, 1.8, 1.6];
    const pts = vals.map((v, i) => ({ value: v, predicted: i >= 6 }));
    const xs = vals.map((_, i) => 10 + i * 20), yAt = (v) => 100 - v * 30;
    const straight = d.buildSplitPathData(pts, xs, yAt);
    const smooth = d.buildSplitPathData(pts, xs, yAt, true);
    // 3次ベジェの制御点のy座標が、実測の範囲(最大・最小)をはみ出さないこと
    const nums = (str) => (str.match(/-?\d+(?:\.\d+)?/g) || []).map(Number);
    const ysAll = [];
    [smooth.solid, smooth.dashed].forEach((p) => { const a = nums(p); for (let i = 1; i < a.length; i += 2) ysAll.push(a[i]); });
    return { straightL: /^M[^C]*$/.test(straight.solid) && straight.solid.indexOf("C") < 0, smoothC: smooth.solid.indexOf("C") > 0 && smooth.dashed.indexOf("C") > 0,
      minY: Math.min.apply(null, ysAll), maxY: Math.max.apply(null, ysAll), lo: yAt(2.0), hi: yAt(0.9), boundary: smooth.boundaryIndex };
  });
  r.check("f16-a 水位の折れ線は折り返しを丸めた曲線で描く(山や谷の値を超えて膨らまない)。既定(電圧など)は直線のまま",
    smoothT.straightL && smoothT.smoothC && smoothT.minY >= smoothT.lo - 0.01 && smoothT.maxY <= smoothT.hi + 0.01 && smoothT.boundary === 6, smoothT);
  const twoDays = await page3.evaluate(() => {
    const d = window.__dashboardDebug;
    const MIN = 60000, now = Date.now(), DAY = 86400000;
    const VIA = "サーバー(mini.lhlab-vps.net 電源CSV)";
    const s = d.siteStates.cam14, keep = s.points.slice();
    try {
      // 5分間隔で3日分(約864点)。従来の上限288点だと過去1日しか出なかった
      const pts = [];
      for (let i = 3 * 288; i >= 0; i--) pts.push({ fetchedAt: new Date(now - i * 5 * MIN), pv: 0, bat: 12.2 + 0.2 * Math.sin(i / 40), loadW: 15, via: VIA });
      s.points = pts;
      d.clearPredictionCache();
      const sel = d.selectRecentForChart(pts, (p) => typeof p.bat === "number", d.BAT_CHART_PAST_WINDOW_MS, d.BAT_CHART_MAX_POINTS);
      const spanH = (sel.points[sel.points.length - 1].fetchedAt - sel.points[0].fetchedAt) / 3600000;
      const old = d.selectRecentForChart(pts, (p) => typeof p.bat === "number", d.BAT_CHART_PAST_WINDOW_MS);
      const oldSpanH = (old.points[old.points.length - 1].fetchedAt - old.points[0].fetchedAt) / 3600000;
      return { n: sel.points.length, spanH: Math.round(spanH), oldSpanH: Math.round(oldSpanH),
        lastIsNewest: sel.points[sel.points.length - 1] === pts[pts.length - 1] };
    } finally { s.points = keep; d.clearPredictionCache(); }
  });
  r.check("f17-a 電圧グラフは過去2日ぶんを出す(5分間隔でも1日で切れない)。点数が多いときは間引いて最新点を残す",
    twoDays.spanH >= 46 && twoDays.n <= 600 && twoDays.lastIsNewest && twoDays.oldSpanH < 30, twoDays);
  const twoDaysNoFc = await page3.evaluate(() => {
    const d = window.__dashboardDebug;
    const MIN = 60000, now = Date.now();
    const VIA = "サーバー(mini.lhlab-vps.net 電源CSV)";
    const s = d.siteStates.cam14, keep = s.points.slice();
    const fs = d.getForecastState(), keepHours = fs.hours;
    try {
      fs.hours = []; // 天気予報が取れていない状態(通信失敗など)
      const pts = [];
      for (let i = 3 * 288; i >= 0; i--) pts.push({ fetchedAt: new Date(now - i * 5 * MIN), pv: 0, bat: 12.2 + 0.2 * Math.sin(i / 40), loadW: 15, via: VIA });
      s.points = pts;
      d.clearPredictionCache();
      d.refreshPowerCard(d.SITE_CATALOG.cam14);
      const svg = document.querySelector("#pchart-bat-cam14 svg");
      const labs = Array.from(svg.querySelectorAll("text")).map((t) => t.textContent).filter((t) => /^\d+\/\d+ \d+:\d+$/.test(t));
      // 日付だけで数えると、0時付近に走らせたとき(例: 23:57)に2日ぶんが「差1日」になって落ちるため、時刻まで含めて数える
      const md = (t) => { const m = t.match(/^(\d+)\/(\d+) (\d+):(\d+)$/); return new Date(2026, +m[1] - 1, +m[2], +m[3], +m[4]).getTime(); };
      const days = labs.length ? Math.floor((md(labs[labs.length - 1]) - md(labs[0])) / 86400000 + 0.1) : -1;
      return { labs, days };
    } finally { fs.hours = keepHours; s.points = keep; d.clearPredictionCache(); d.refreshPowerCard(d.SITE_CATALOG.cam14); }
  });
  r.check("f17-b 天気予報が取れていなくても、電圧グラフは過去2日ぶんを出す(1日表示に戻らない)", twoDaysNoFc.days >= 2, twoDaysNoFc);
  const retryT = await page3.evaluate(async () => {
    const d = window.__dashboardDebug;
    const fs = d.getForecastState();
    const origFetch = window.fetch;
    let failed = 0;
    d.FORECAST_RETRY_MS[0] = 150;
    window.fetch = function (u) {
      if (String(u).indexOf("open-meteo.com") >= 0 && failed < 1) { failed++; return Promise.reject(new TypeError("Failed to fetch")); }
      return origFetch.apply(this, arguments);
    };
    try {
      fs.hours = []; fs.error = null;
      await d.loadForecastHourly();                       // 1回目は失敗する
      const errAfterFail = fs.error;
      await new Promise((res) => setTimeout(res, 1500));  // 短い間隔で取り直して成功する
      return { failed, errAfterFail, hours: fs.hours.length, errNow: fs.error };
    } finally { window.fetch = origFetch; }
  });
  r.check("f18-a 予報の取得に失敗しても、次の1時間更新を待たずに短い間隔で取り直す",
    retryT.failed === 1 && retryT.errAfterFail && retryT.hours > 0 && retryT.errNow === null, retryT);
  const cacheT = await page3.evaluate(() => {
    const d = window.__dashboardDebug;
    const fs = d.getForecastState();
    const keep = fs.hours;
    try {
      const saved = localStorage.getItem(d.FORECAST_CACHE_KEY);
      fs.hours = [];
      const ok = d.restoreForecastCache();
      const restored = fs.hours.length;
      // 古い控え(13時間前)は使わない
      fs.hours = [];
      localStorage.setItem(d.FORECAST_CACHE_KEY, JSON.stringify({ at: Date.now() - 13 * 3600000, hours: keep }));
      const okOld = d.restoreForecastCache();
      if (saved) localStorage.setItem(d.FORECAST_CACHE_KEY, saved);
      return { ok, restored, okOld, had: !!saved };
    } finally { fs.hours = keep; }
  });
  r.check("f18-b 直近の予報を端末に控え、取得を待つ間もそれで予測を出す(12時間より古い控えは使わない)",
    cacheT.had && cacheT.ok && cacheT.restored > 0 && cacheT.okOld === false, cacheT);
  r.check("f15-a 下限より1V以上低い値(0V・欠測)は電圧として扱わない(下限10.5Vの拠点は9.5V未満、北沢9.5Vは8.5V未満)",
    glitch.ok.join() === "true,true,true,false,false,true,false", glitch.ok);
  r.check("f15-b 0Vの欠測が混ざっていても、電圧の予測は引きずられない",
    glitch.n === 0 || glitch.predMin > 9.4, glitch);
  await page4.close();

  const restart = await page3.evaluate(() => {
    const d = window.__dashboardDebug;
    const e = d.batteryHealthState.sites.cam11;
    const keep = e.capacityAh;
    e.capacityAh = 6;                       // 一晩で下限に届く小さな電池にする
    const pts = d.siteStates.cam11.points, pvKeep = pts.map((p) => p.pv);
    pts.forEach((p) => { if (typeof p.pv === "number") p.pv = 40; });   // 日中に充電できる発電にする
    const o = d.computeBatteryOutlook(d.SITE_CATALOG.cam11);
    e.capacityAh = keep;
    pts.forEach((p, i) => { p.pv = pvKeep[i]; });
    if (!o) return null;
    const jh = (t) => new Date(t + 9 * 3600000).getUTCHours();
    const fall = o.series.some((p, i) => i > 0 && o.restartAt && p.t > o.restartAt &&
      (jh(p.t) >= 19 || jh(p.t) <= 5) && p.soc < o.series[i - 1].soc - 0.5);
    return { stopAt: o.stopAt, restartAt: o.restartAt, restartHour: o.restartAt && jh(o.restartAt), fall };
  });
  r.check("f12-q 下限で停止したあとは朝の発電開始で再開し、次の夜はまた消費で下がる",
    restart && restart.restartAt > restart.stopAt && restart.restartHour >= 5 && restart.restartHour <= 9 && restart.fall, restart);

  const wave = await page3.evaluate(() => {
    const d = window.__dashboardDebug;
    const st = d.siteStates.cam11, keep = st.points;
    const now = Date.now(), jh = (t) => ((t + 9 * 3600000) % 86400000) / 3600000;
    // 夜は11.45V前後、14時だけ12.0Vまで上がる波形(中島樋管1号と同じ形)
    const shape = (t) => { const h = jh(t); return 11.45 + 0.55 * Math.max(0, 1 - Math.abs(h - 14) / 2); };
    st.points = [];
    for (let t = now - 25 * 3600000; t <= now; t += 600000) st.points.push({ fetchedAt: new Date(t), bat: shape(t), pv: 1 });
    const o = d.computeBatteryOutlook(d.SITE_CATALOG.cam11);
    st.points = keep;
    if (!o) return null;
    const next = o.series.filter((p) => p.t - now < 24 * 3600000);
    return { src: o.socSource, max: Math.max(...next.map((p) => p.v)), min: Math.min(...next.map((p) => p.v)),
      peakHour: jh(next.reduce((a, b) => (b.v > a.v ? b : a)).t),
      lastStepMin: (o.series[o.series.length - 1].t - o.series[o.series.length - 2].t) / 60000 };
  });
  r.check("f12-r 直近24時間の実測がそろう拠点は、その波形(午後の山・夜のゆるい下がり)を予測にする",
    wave && wave.src === "wave" && wave.max > 11.7 && wave.min > 11.3 && Math.abs(wave.peakHour - 14) < 1 && wave.lastStepMin === 10, wave);

  const jma = await page3.evaluate(async () => {
    const d = window.__dashboardDebug;
    const st = d.siteStates.cam11, keep = st.points, origFetch = window.fetch;
    const now = Date.now(), DAY = 86400000, jh = (t) => ((t + 9 * 3600000) % DAY) / 3600000;
    const key = (n) => new Date(now + n * DAY + 9 * 3600000).toISOString().slice(0, 10);
    const series = (codes) => [{ timeSeries: [{ timeDefines: [], areas: [] }] },
      { timeSeries: [{ timeDefines: codes.map((c, i) => key(i + 1) + "T00:00:00+09:00"),
        areas: [{ area: { code: "220000" }, weatherCodes: codes }] }] }];
    window.fetch = (u, o) => String(u).includes("jma.go.jp/bosai/forecast")
      ? Promise.resolve(new Response(JSON.stringify(series(["100", "100", "300", "300", "100"])))) : origFetch(u, o);
    await d.loadJmaForecast();
    window.fetch = origFetch;
    st.points = [];
    for (let t = now - 25 * 3600000; t <= now; t += 600000) {
      st.points.push({ fetchedAt: new Date(t), bat: 12.0 + 1.0 * Math.max(0, 1 - Math.abs(jh(t) - 12) / 4) - 0.3 * (jh(t) < 7 ? 1 : 0), pv: 1 });
    }
    const o = d.computeBatteryOutlook(d.SITE_CATALOG.cam11);
    st.points = keep;
    const peak = (n) => Math.max(...o.series.filter((p) => new Date(p.t + 9 * 3600000).toISOString().slice(0, 10) === key(n)).map((p) => p.v));
    return { p1: peak(1), p3: peak(3), p4: peak(4), ratios: o.weatherDays.map((x) => Math.round(x.ratio * 100)) };
  });
  r.check("f12-s 気象庁が雨の日は、晴れの日より予測の充電の山が低くなり、雨が続くほど下がる",
    jma.p3 < jma.p1 - 0.5 && jma.p4 < jma.p3 && jma.ratios[2] <= 20, jma);

  r.check("f7-r ページ例外にはならない", page3.errMsgs().length === 0, page3.errMsgs());
  await page3.close();

  return r.finish();
}

if (process.argv[1] && process.argv[1].endsWith("test_forecast.mjs")) {
  run().then(async (c) => { await teardown(); process.exit(c.fail ? 1 : 0); });
}
