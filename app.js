/* foodlog v4.2 — 食事・トレーニングログPWA（増量フェーズ：体重連動目標・増量気流・挙上タップ記録）｜更新: 2026-09-18 */
"use strict";

// v3.1 増量フェーズの目標値（一元管理。値の変更はここだけ／機能側にハードコードしない）
const GOALS = {
  proteinBase: 115, proteinTrain: 130,          // たんぱく質 基準／筋トレ・高強度日
  carbFloorRest: 250, carbFloorTrain: 300,      // 糖質は下限管理（上限の概念は廃止）
  weightTarget: 64.5,                            // 増量目標kg
  weightRateMax: 0.5, weightRateMin: 0.2,        // 月あたり増加ペースの適正範囲kg
  fatCeil: 16.0,                                 // 体脂肪率ガード%
  grip: 49.0, knee: 12.0,                        // 測定目標：握力kg（左右とも）・膝壁cm（懸垂は「加重化」が目標＝数値目標なし）
  zone2Max: 90,                                  // Zone2 週合計上限（分。増量優先。禁止でなく表示と週1通知のみ）
  midReview: 64.0,                               // 中間評価：この体重到達で再評価を一度だけ案内
};
// 旧FLOOR/CEILING/CARB_FLOOR定数はv4.2で廃止：目標はgoalsFor()（係数×weight_ref）が唯一の出所。GOALSの固定値はデータ不足時のフォールバック専用
const DATA_KEY = "mealog:data";
const API_KEY_KEY = "mealog:apikey";
const GH_TOKEN_KEY = "mealog:ghtoken";
const BG_CFG_KEY = "mealog:bgcfg"; // 血糖予報の較正係数（個人値のためリポジトリに置かず、設定タブから端末内にのみ保存）
const GIST_ID_KEY = "mealog:gistid";
const LAST_SYNC_KEY = "mealog:lastsync";
const GIST_FILE = "foodlog-data.json";
// 用途別モデル（コストと質のバランス。変えたい時はここを編集）
const MODEL_ESTIMATE = "claude-haiku-4-5-20251001"; // テキスト概算：軽量・高速・低コスト
const MODEL_PHOTO    = "claude-sonnet-4-6";          // 写真解析：認識精度重視
const MODEL_BAKAO    = "claude-sonnet-4-6";          // ばかお評価：文章の質重視
const MODEL_TEST     = MODEL_ESTIMATE;               // キー保存時のテスト用（最安）

// v5.2.9：自宅は負荷の軸で3枚：量（軽め×回数・約15分）／重さ（重く少なく・約20分）／軽め（回復15分）。量↔重さは週替わり波状
const DAY_LABEL = { rest: "休養", trainGymA: "ジムA", trainGymB: "ジムB", homeA: "自宅·量", homeB: "自宅·重さ", homeC: "自宅·軽め",
  trainA: "筋トレA", trainB: "筋トレB", climb: "登攀", jiujitsu: "柔術", mountain: "山行", aerobic: "有酸素" };
const DAY_SHORT = { trainGymA: "ジA", trainGymB: "ジB", homeA: "宅量", homeB: "宅重", homeC: "宅軽",
  trainA: "筋A", trainB: "筋B", climb: "登", jiujitsu: "柔", mountain: "山", aerobic: "有" };

// ---- v2: 実績ベース判定 ----
// dayTypeの「宣言」を廃止。その日の実績（筋トレチェック・登攀・柔術・山行）から運動日/休養日を自動判定する。
// 筋トレ(A/B)は「1種目以上チェック」で初めて実績＝運動日。登攀・柔術・山行はトグル自体が実績。
// 歩数は参考表示のみ（目標や警告に使わない）。休養日で15,000歩超の日だけ一行提案を出す（目標値は変えない）。
// v5.2：トグルUIは新体系のみ。旧trainA/trainBは過去データ互換のため各判定・表示ロジックには残す（非表示でも実績として機能する）
const ACTS = ["trainGymA", "trainGymB", "homeA", "homeB", "homeC", "climb", "jiujitsu", "mountain", "aerobic"];
// 筋トレ系acts（メニューを持ち「1種目以上チェック」で筋トレ日になるもの）
const TRAIN_ACTS = ["trainA", "trainB", "trainGymA", "trainGymB", "homeA", "homeB", "homeC"];
const isTrainAct = (a) => TRAIN_ACTS.includes(a);
const STEP_NOTE_MIN = 15000;
const dayActs = (dd) => (dd && dd.acts) || [];
const checkedCount = (dd) => ((((dd || {}).workout) || {}).checks || []).length;
// トグル自体が実績となる身体活動（＝運動日）：登攀・柔術・山行
const isPhysicalAct = (a) => a === "climb" || a === "jiujitsu" || a === "mountain";
// 有酸素(aerobic)は設計上、運動日判定に影響しない（糖質レバーに触らない純粋な実績記録）
const isActiveDay = (dd) =>
  dayActs(dd).some(isPhysicalAct) ||
  (dayActs(dd).some(isTrainAct) && checkedCount(dd) > 0);
// 今週（月曜始まり）の有酸素実施回数
function weeklyAerobic(anchorKey) {
  const w = weekInfo(anchorKey);
  let n = 0;
  for (let i = 0; i < w.dayN; i++) {
    const dd = data[toKey(new Date(w.start.getFullYear(), w.start.getMonth(), w.start.getDate() + i))];
    if (dayActs(dd).includes("aerobic")) n++;
  }
  return n;
}
const actLabel = (dd) => dayActs(dd).length ? dayActs(dd).map((a) => DAY_LABEL[a]).join("+") : "休養";
const actShort = (dd) => dayActs(dd).map((a) => DAY_SHORT[a] || "").join("");

// ---- サプリ確認（優先度高：クレアチン・ビタミンD）----
// クレアチンは食事記録に「クレアチン」が含まれていれば自動でチェック扱い。タイルのタップで手動上書き可。
const hasCreatineFood = (dd) => (((dd || {}).foods) || []).some((f) => /クレアチン/.test(f.name || ""));
const creatineOn = (dd) => (dd && dd.creatine != null) ? !!dd.creatine : hasCreatineFood(dd);
const hasVitdFood = (dd) => (((dd || {}).foods) || []).some((f) => /ビタミン[dDＤ]/.test(f.name || ""));
const vitdOn = (dd) => (dd && dd.vitd != null) ? !!dd.vitd : hasVitdFood(dd);
// 体重など小数1桁で表示
const fmt1 = (v) => (v == null || v === "" || isNaN(Number(v))) ? (v ?? "") : Number(v).toFixed(1);
// 糖質ゲージの色（下限管理）：未記録=muted／下限未達=ice＝進行中／下限到達=green。
// 下限を超えても警告色にしない（増量フェーズ：多い分は問題にしない）
function carbBarColor(carbs, floor) {
  return carbs >= floor ? "var(--green)" : carbs > 0 ? "var(--ice)" : "var(--muted)";
}
// v5.4 §1：Cは「下限」でなく「適量帯」の両側表示（片側表示が帯の上に出る食べ方を誘発していた）。
// 帯上端＝下端×1.16を10g丸め（例：310→360、372→430）。表示用でありハードリミットではない。判定エンジン・係数は無変更
const carbCapOf = (floor) => isMaintPhase() ? floor + 50 : Math.round(floor * 1.16 / 10) * 10; // v5.7 §1-3：維持モードの帯幅は+50g固定（例：239〜289／300〜350）。増量はv5.4の×1.16・10g丸めのまま
// v5.4 §2：増える5条件（直近7日・94日分の相関分析で確定）。消灯も事実のみ・責めない
function thriveLights(anchorKey) {
  const [y, m, d] = anchorKey.split("-").map(Number);
  const days = [];
  for (let i = 0; i < 7; i++) days.push(toKey(new Date(y, m - 1, d - i)));
  const G = goalsFor(anchorKey);
  let cSum = 0, fSum = 0, capSum = 0, cN = 0;
  for (const k of days) {
    const dd = data[k];
    if (!dd || !(dd.foods || []).length) continue;
    const floor = isActiveDay(dd) ? G.cTrain : G.cRest;
    cSum += sumC(dd); fSum += floor; capSum += carbCapOf(floor); cN++;
  }
  const cAvg = cN ? Math.round(cSum / cN) : null;
  const cOn = cN > 0 && cSum / cN >= fSum / cN && cSum / cN <= capSum / cN;
  const tN = days.filter((k) => {
    const dd = data[k];
    return dd && ((dayActs(dd).some((a) => a.indexOf("trainGym") === 0 || a.indexOf("home") === 0) && checkedCount(dd) > 0) || dayActs(dd).includes("climb"));
  }).length;
  const pN = days.filter((k) => data[k] && (data[k].foods || []).length && sumP(data[k]) >= G.pBase).length;
  const sl = days.map((k) => data[k] && data[k].sleep).filter((v) => v != null && v !== "" && !isNaN(Number(v))).map(Number);
  const sAvg = sl.length ? sl.reduce((a, b) => a + b, 0) / sl.length : null;
  const waists = [];
  for (const k of Object.keys(data).sort()) {
    if (!isDayKey(k) || k > anchorKey) continue;
    const w = data[k] && data[k].meas && data[k].meas.waist;
    if (w != null && w !== "" && !isNaN(Number(w))) waists.push({ k, v: Number(w) });
  }
  const last = waists[waists.length - 1] || null, prevW = waists[waists.length - 2] || null;
  const within8 = !!last && last.k >= toKey(new Date(y, m - 1, d - 7));
  const waistOn = within8 && (!prevW || last.v - prevW.v < 2);
  return {
    c: { on: cOn, fact: cAvg == null ? "記録なし" : `${cAvg}g` },
    t: { on: tN >= 2, fact: `${tN}回` },
    p: { on: pN >= 5, fact: `${pN}/7` },
    s: { on: sl.length >= 3 && sAvg >= 7, na: sl.length < 3, fact: sl.length < 3 ? `記録${sl.length}日` : `${sAvg.toFixed(1)}h` },
    w: { on: waistOn, fact: last ? last.k.slice(5).replace("-", "/") : "未測定" },
  };
}
// 日区分：筋トレ日（ジム/自宅/旧筋トレの1種目以上チェック）／高強度日（登攀・柔術・山行）／休養日
function dayKind(dd) {
  if (dayActs(dd).some(isTrainAct) && checkedCount(dd) > 0) return "train";
  if (dayActs(dd).some(isPhysicalAct)) return "hard";
  return "rest";
}
const DAY_KIND_LABEL = { train: "筋トレ日 💪", hard: "高強度日", rest: "休養日" };
// 今週（月曜始まり）の筋トレ実施日数（筋トレ系actsで1種目以上チェックした日）
function weeklyTrain(anchorKey) {
  const w = weekInfo(anchorKey);
  let n = 0;
  for (let i = 0; i < w.dayN; i++) {
    const dd = data[toKey(new Date(w.start.getFullYear(), w.start.getMonth(), w.start.getDate() + i))];
    if (dayActs(dd).some(isTrainAct) && checkedCount(dd) > 0) n++;
  }
  return n;
}
// Zone2の週間積算（分）：movesの散歩系分数を合算（v3.2：週90分上限の表示用。禁止はしない）
function weeklyZone2(anchorKey) {
  const w = weekInfo(anchorKey);
  let min = 0;
  for (let i = 0; i < w.dayN; i++) {
    const dd = data[toKey(new Date(w.start.getFullYear(), w.start.getMonth(), w.start.getDate() + i))];
    for (const mv of (dd && dd.moves) || []) if (mv.kind === "walk") min += Number(mv.min) || 0;
  }
  return min;
}
// 柔術復帰ドリルの今週実施日数（day.drill。週1-2目標・未実施でも警告なし）
function weeklyDrill(anchorKey) {
  const w = weekInfo(anchorKey);
  let n = 0;
  for (let i = 0; i < w.dayN; i++) {
    const dd = data[toKey(new Date(w.start.getFullYear(), w.start.getMonth(), w.start.getDate() + i))];
    if (dd && dd.drill) n++;
  }
  return n;
}
// v5.2：週の部位カバレッジ（脚/押す/引く）ティッカー。チップ3枚はジム2回で完売する設計：
// ジムA（1種目以上チェック）で[押す][引く]、ジムB（同）で[脚]を消化。自宅A/B/Cはすべて上積み扱い＝チップを消化しない。
// 🔒48h＝当日または前日に実施（回復期間の目安。日単位で判定し、時刻は使わない＝捏造しない）。同一ジムカードの連日不可もこのロックで表現
// 引く系の48hは広く取る：ジムA・自宅の懸垂実績・登攀（ドラツー含む）同士は中1日以上（v5.2 §2）
const pullHit = (dd) => {
  if (!dd) return false;
  const checks = ((dd.workout || {}).checks) || [];
  if (dayActs(dd).includes("trainGymA") && (MENU.trainGymA || []).some((ex) => checks.includes(ex.id))) return true; // ジムA自身の種目チェックのみ
  if (dayActs(dd).includes("climb")) return true;
  if (["wpullup", "pullupBW", "pullup", "row"].some((id) => checks.includes(id))) return true;
  return (dd.lifts || []).some((r) => r.ex === "pullup" || r.ex === "latpull" || r.ex === "pulleyrow");
};
const LIFT_CATS = [
  { label: "脚",   acts: ["trainGymB"], lifts: ["squat", "legpress", "legcurl", "legext", "backpress", "sideraise", "pressdown", "calfgym"] },
  { label: "押す", acts: ["trainGymA"], lifts: ["benchM", "deckfly", "machcurl"] },
  { label: "引く", acts: ["trainGymA"], lifts: ["latpull", "pulleyrow"], lock: pullHit },
];
function catHit(dd, cat) {
  if (!dd) return false;
  const checks = ((dd.workout || {}).checks) || [];
  // そのジムカード自身の種目チェックだけを実績に数える（別カードのチェックでチップが点くのを防ぐ）
  if (cat.acts.some((a) => dayActs(dd).includes(a) && (MENU[a] || []).some((ex) => checks.includes(ex.id)))) return true;
  return (dd.lifts || []).some((r) => cat.lifts.includes(r.ex));
}
// アンカー日基準：done=その週（月曜〜アンカー日）に実施あり／locked=アンカー日か前日に実施（48h回復中）
function liftCatState(anchorKey) {
  const w = weekInfo(anchorKey);
  const a = new Date(anchorKey.split("-")[0], anchorKey.split("-")[1] - 1, anchorKey.split("-")[2]);
  const yk = toKey(new Date(a.getFullYear(), a.getMonth(), a.getDate() - 1));
  return LIFT_CATS.map((cat) => {
    const hit = (dd) => cat.lock ? cat.lock(dd) : catHit(dd, cat);
    let done = false;
    for (let i = 0; i < w.dayN; i++) {
      if (catHit(data[toKey(new Date(w.start.getFullYear(), w.start.getMonth(), w.start.getDate() + i))], cat)) { done = true; break; }
    }
    return { label: cat.label, done, locked: hit(data[anchorKey]) || hit(data[yk]) };
  });
}
// 「一度だけ出す通知」の共通処理：初出日に記録し、その日のあいだは表示・以後は出さない
function onceNote(storeKey, scope, active) {
  if (!active) return false;
  const today = toKey(logicalToday());
  let flag = "";
  try { flag = localStorage.getItem(storeKey) || ""; } catch (e) {}
  if (!flag.startsWith(scope + ":")) {
    flag = scope + ":" + today;
    try { localStorage.setItem(storeKey, flag); } catch (e) {}
  }
  return flag === scope + ":" + today;
}

// v5.2改訂 確定メニュー（ジム×自宅 役割分担版）。アプリは記録係：メニュー管理機能は持たない
// ジム=膝主導+上半身の量産（負荷は指導員の指示・最終セットのみ記録）／自宅=ヒンジ+懸垂の専門工房（漸進は自己管理）
// 旧trainA/trainBは過去日の表示用に残置（新規トグルUIには出さない）
const MENU = {
  trainGymA: [ // 押す＋引く（指導員管理・最終セットのみ記録）
    { id: "benchM",    name: "ベンチプレス（フリー）", spec: "指導員の指示重量・最終セットはスポッター付き・最終セットのみ記録（kg）" }, // v5.5追補：実態はフリーのバーベル（idは履歴保持のためbenchMのまま）
    { id: "deckfly",   name: "デッキフライ",           spec: "最終セットのみ記録（lb・ポンド刻印）" },
    { id: "latpull",   name: "ラットプルダウン",       spec: "最終セットのみ記録（段）" },
    { id: "pulleyrow", name: "プーリーロウ",           spec: "最終セットのみ記録（kg）" },
    { id: "machcurl",  name: "マシンカール（任意）",   spec: "最終セットのみ記録（kg）" },
    { id: "situp",     name: "シットアップ（任意）",   spec: "最終セットのみ記録（lb・ポンド刻印）" },
  ],
  trainGymB: [ // 脚＋肩＋三頭（指導員管理・最終セットのみ記録）
    { id: "squat",     name: "スクワット（スミスマシン）", spec: "最終セットのみ記録（kg）" },
    { id: "legcurl",   name: "レッグカール",             spec: "最終セットのみ記録（kg）" },
    { id: "legext",    name: "レッグエクステンション",   spec: "最終セットのみ記録（kg）" },
    { id: "backpress", name: "バックプレス",             spec: "最終セットのみ記録（段・2026-12-07から補助なし）" },
    { id: "sideraise", name: "サイドレイズ（マシン）",   spec: "最終セットのみ記録（lb・ポンド刻印）" },
    { id: "pressdown", name: "プレスダウン",             spec: "最終セットのみ記録（kg）" },
    { id: "calfgym",   name: "カーフレイズ（ジム）",     spec: "最終セットのみ記録（段）" },
  ],
  // v5.3確定：自宅は負荷の軸で3枚。量＝軽めの負荷で回数／重さ＝重く少なく（爆発系・片手・デッドを集約）／軽め＝回復。量↔重さを週替わり（波状・番は加重懸垂の前回表示で判断）
  homeA: [ // 量の日（約18分）：軽めの負荷で回数を積む
    { id: "wupSwing", name: "アップ：両手スイング",   spec: "KB16 ×10" },
    { id: "pullapart", name: "バンド・プルアパート（任意）", spec: "バンドA/C 15回×2・リアデルト/僧帽中部" }, // v5.5体系整理 §4-1：アップ枠に固定
    { id: "boxjump",  name: "ボックスジャンプ",       spec: "3×3・軽め・リズム確認" },
    { id: "swing2",   name: "両手スイング",           spec: "KB24 10×3・テンポとフロート重視" },
    { id: "wpullup",  name: "加重懸垂",               spec: "+16kg 6-8×3" },
    { id: "wdips",    name: "加重ディップス（任意）", spec: "+16kg 10×3" },
    { id: "cossack",  name: "コサックスクワット（任意）", spec: "自重 左右5×2・内転筋/前額面" }, // v5.5体系整理 §4-3
  ],
  homeB: [ // 重さの日（約25分）：重く少なく。爆発系・片手・デッドはこの日に集約
    { id: "wupSwing", name: "アップ：両手スイング",   spec: "KB16 ×10" },
    { id: "pullapart", name: "バンド・プルアパート（任意）", spec: "バンドA/C 15回×2・リアデルト/僧帽中部" }, // v5.5体系整理 §4-1：アップ枠に固定
    { id: "boxjump",  name: "ボックスジャンプ",       spec: "3-5×3・全力・接地40-60/回" },
    { id: "swing1",   name: "片手スイング（主役）",   spec: "KB24 左右5×3（→育てて左右8×5＝32kg購入再審議ライン）" },
    { id: "kbdl",     name: "KBデッドリフト",         spec: "KB24 8×3" },
    { id: "wpullup",  name: "加重懸垂",               spec: "+24kg 3-5×3" },
  ],
  homeC: [ // 軽めの日（15分）：回復・時間がない日の代替。連発可・罪悪感不要枠
    { id: "swing2",   name: "両手スイング",         spec: "KB24 10×2" },
    { id: "pullupBW", name: "懸垂",                 spec: "自重 5×2" },
    { id: "mobility", name: "キャリー or モビリティ", spec: "ファーマーズキャリー 16+24kg 30秒×3 ／ 足首プログラム・ムーブメントフロー" },
    { id: "sideplank", name: "サイドプランク（任意）", spec: "左右30秒×1〜2・腹斜/中臀筋" }, // v5.5体系整理 §4-2
  ],
  trainA: [ // 脚＋引く力（週1）
    { id: "tgu",       name: "TGU（任意・習得枠）",      spec: "軽量（靴 or 5kgDB）左右1・16kgまで育てば正式昇格検討" },
    { id: "wupA",      name: "W-up",                  spec: "足首壁・90/90・自重スプリット・スキャプラ・軽ジャンプ" },
    { id: "boxjump",   name: "ボックスジャンプ",        spec: "41cm 3×3・質重視" },
    { id: "bulgarian", name: "ブルガリアンスクワット",   spec: "16kg 左右6-10×3（余裕→24kg再挑戦→バンド/1.5レップ。フォーム崩れは下げてよい・脚の疲労は維持）" },
    { id: "pullup",    name: "懸垂",                  spec: "自重3-6×2-3（6×3安定でベルト+5kg〜／疲労日はバンド補助6-8×2。加重後もセット数2-3厳守）" },
    { id: "slrdl",     name: "片脚RDL",               spec: "24kg 左右6-10×3" },
    { id: "kneeroll",  name: "膝コロ",                spec: "6-12×3" },
    { id: "calf",      name: "片脚カーフレイズ（任意）", spec: "左右12-20×2-3" },
  ],
  trainB: [ // 登山脚＋押す・ロウ（週1）
    { id: "wupB",    name: "W-up",                    spec: "キャット&カウ・ヒンジ・16kgスイング5×2・スキャプラPU・ステップアップ" },
    { id: "swing",   name: "KBスイング",               spec: "24kg 5-8×5・速度が落ちたら終了（頭打ち→片手24kg→バンド追加）" },
    { id: "stepup",  name: "ステップアップ",           spec: "左右6-10×3（隔週でステップダウン 左右8-12×2-3）" },
    { id: "push",    name: "ディップス（ナロー・加重）",  spec: "ベルト+5kg 6-8×3 RIR1-2（8×3安定→+8kg→KB16kg吊り。疲労日・出先は足上げPU。ワイドは自重のまま・同日にやらない）" },
    { id: "row",     name: "ワンハンドロウ",           spec: "24kg 左右8-12×3" },
    { id: "march",   name: "スーツケースマーチ",        spec: "24kg 左右30-45秒×3" },
  ],
};

// メニューカード下部の補足（v5.3 §4-4：最低保証ラインは専用UIなし・1行表示で足りる）
const MENU_NOTE = {
  homeC: "⛑ 家の日ゼロの週の最低保証ライン（5分）：両手スイング KB24 10×2＋加重懸垂（その週の番の重量）×2セット。記録はこのカードでOK。2週連続で落ちたら翌週はこの軽めの日から再起動",
};

// v5.4追補（2026-11-16・140日データ準拠）：習慣化が完了した食材（乳製品・果物・緑黄色野菜・卵）はチップから卒業し、
// 直近28日で衰退した食材に枠を集中。判定はhit(f)（名前・タグ・catの複合）で行う
const FIBER_GOAL = 21; // v5.7 §2：食物繊維の日次目標g（バー表示のライン。上はいくらでも可）
const SOUP_RE = /ラーメン|らーめん|らあめん|タンメン|つけ麺|カップ麺|カップヌードル|インスタント麺|即席麺|サッポロ一番|正麺|チキンラーメン|どん兵衛|赤いきつね|緑のたぬき|ちゃんぽん/; // v5.7 §4：即席麺・ラーメン系（スープ残しトグルの対象）
const PACE = [
  { key: "saba",       label: "🐟 鯖缶・青魚", target: 2, color: "#5FC9DE", hit: (f) => !!f.omega3 || f.cat === "saba" },
  { key: "nuts",       label: "🥜 ナッツ",     target: 3, color: "#C9A86C", hit: (f) => /ナッツ|アーモンド|くるみ|クルミ|胡桃|カシュー/.test(f.name || "") },
  { key: "kinoko",     label: "🍄 きのこ",     target: 2, color: "#C98C5F", hit: (f) => /きのこ|キノコ|茸|しめじ|シメジ|舞茸|まいたけ|マイタケ|エリンギ|椎茸|しいたけ|シイタケ|えのき|エノキ|なめこ|マッシュルーム/.test(f.name || "") },
  { key: "soy",        label: "🫘 納豆・豆腐", target: 3, color: "#9D8CE0", hit: (f) => /納豆|豆腐|厚揚げ|高野豆腐|豆乳|枝豆/.test(f.name || "") },
  { key: "shellLiver", label: "🦪 貝・レバー", target: 1, color: "#F0B458", hit: (f) => f.cat === "shell" || f.cat === "liver" },
  { key: "seaweed",    label: "🌿 海藻",       target: 3, color: "#7FD68B", hit: (f) => /わかめ|ワカメ|若布|海苔|のり佃煮|めかぶ|メカブ|もずく|モズク|ひじき|昆布/.test(f.name || "") },
  // v5.7 §3：ビタミンC不足は頻度の問題＝チップで扱う（栄養監査2026-12-16）。焼き芋・さつまいもはC源として認定。「柿の種」(菓子)は除外
  { key: "citrus",     label: "🍊 柑橘・C源",  target: 5, color: "#F4A460", hit: (f) => /みかん|ミカン|蜜柑|キウイ|いちご|イチゴ|苺|オレンジ|グレープフルーツ|レモン|ゆず|柚子|すだち|かぼす|はっさく|八朔|デコポン|いよかん|ぽんかん|きんかん|金柑|柑橘|シークワーサー|柿(?!の種)|焼き?[いや]も|焼き芋|さつまいも|サツマイモ|薩摩芋|安納芋|紅はるか|シルクスイート|スイートポテト|干し芋|ほしいも/.test(f.name || "") },
];

const SEED = {
  "2026-06-30": { dayType: "rest", sleep: null, walked: false, weight: null, comment: null, foods: [
    { name: "バナナ", p: 1, c: 27 }, { name: "ゆで卵", p: 6, c: 0 },
    { name: "プロテイン+クレアチン+牛乳", p: 27, c: 8 },
    { name: "鯖缶（そうめん）", p: 20, c: 0, omega3: true, cat: "saba" },
    { name: "そうめん", p: 5, c: 40 },
    { name: "プチトマト・オクラ", p: 2, c: 6, veg: true, fiber: true },
    { name: "かぼちゃ蒸し", p: 2, c: 15, veg: true, fiber: true },
    { name: "ゆで卵", p: 6, c: 0 }, { name: "かりんとう", p: 1, c: 15 },
    { name: "赤身ステーキ400g", p: 90, c: 0, cat: "red" },
    { name: "付け合わせ（人参・玉ねぎ・ポテト）", p: 5, c: 33, veg: true },
    { name: "ご飯1膳", p: 4, c: 55 },
  ] },
  "2026-07-01": { dayType: "rest", sleep: null, walked: false, weight: null, comment: null, foods: [
    { name: "バナナ", p: 1, c: 27 },
    { name: "玄米", p: 4, c: 50, fiber: true },
    { name: "鯖缶（ボウル）", p: 20, c: 0, omega3: true, cat: "saba" },
    { name: "オクラ・トマト・しそ", p: 2, c: 6, veg: true, fiber: true },
    { name: "かぼちゃ", p: 2, c: 15, veg: true, fiber: true },
    { name: "炒り卵（卵2個）", p: 12, c: 1 },
    { name: "プロテイン+クレアチン+牛乳", p: 23, c: 8 },
    { name: "焼肉（タン・カルビ・ロース・ハラミ）", p: 40, c: 2, cat: "red" },
    { name: "プルコギ", p: 10, c: 8 },
    { name: "ナムル・キムチ・海苔・サンチュ", p: 5, c: 8, veg: true, fiber: true },
    { name: "スープ", p: 2, c: 3 }, { name: "ポップコーン", p: 3, c: 18 },
  ] },
  "2026-07-02": { dayType: "climb", sleep: null, walked: false, weight: null, comment: null, foods: [
    { name: "バナナ", p: 1, c: 27 },
    { name: "鯖缶（うどん）", p: 20, c: 0, omega3: true, cat: "saba" },
    { name: "うどん", p: 6, c: 50 },
    { name: "みょうが・しそ・トマト・オクラ", p: 2, c: 6, veg: true, fiber: true },
    { name: "かぼちゃ小鉢", p: 2, c: 15, veg: true, fiber: true },
    { name: "プロテイン+クレアチン+牛乳", p: 23, c: 8 },
    { name: "小魚アーモンド+ミックスナッツ20g", p: 4, c: 4, fiber: true },
    { name: "チョコひとかけ", p: 0, c: 5 }, { name: "プラム2個", p: 1, c: 15 },
    { name: "牛丼アタマ大盛り（松屋）", p: 24, c: 90, cat: "red" },
    { name: "生卵", p: 6, c: 0 },
    { name: "味噌汁（わかめ・油揚げ）", p: 2, c: 4, fiber: true },
  ] },
  "2026-07-03": { dayType: "rest", sleep: null, walked: false, weight: null, comment: null, foods: [
    { name: "白桃アールグレイタルト（スタバ）", p: 3, c: 33 },
  ] },
};

// ---------- 状態 ----------
// 1日の区切り＝就寝予定(2:30)+30分＝3:00。0:00〜2:59の記録は「前日の夜」の扱い（夜型の生活実態に合わせる）
const DAY_END_MIN = 180;
function logicalToday() { const d = new Date(); if (d.getHours() * 60 + d.getMinutes() < DAY_END_MIN) d.setDate(d.getDate() - 1); return d; }
// 深夜0:00〜2:59の時刻は同日タイムライン上で末尾に並べるため+24h扱いにする
const lateMin = (min) => min != null && min < DAY_END_MIN ? min + 1440 : min;

let data = {};
let view = "log";        // log | review | measure | settings
let cursor = logicalToday();
let range = 14;
let busy = false, commentBusy = false;
let errMsg = "", setMsg = "";
let inputText = "";
let menuOpen = false, paceOpen = false, gaugeOpen = false, bgOpen = false; // 折りたたみ状態（メモリのみ・リロードで閉じる）
let liftEx = null, liftLoad = null, liftReps = null, liftSets = null; // v4.1 挙上タップ入力の選択状態（メモリのみ）
let airflowOpen = false; // v4.2 増量気流の根拠展開（メモリのみ）

// ---------- ユーティリティ ----------
const $ = (sel) => document.querySelector(sel);
const pad = (n) => String(n).padStart(2, "0");
const toKey = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const fmtJP = (d) => `${d.getMonth() + 1}/${d.getDate()}（${"日月火水木金土"[d.getDay()]}）`;
const emptyDay = () => ({ foods: [], acts: [], sleep: null, weight: null, comment: null });
const sumP = (dd) => (dd && dd.foods || []).reduce((s, f) => s + (Number(f.p) || 0), 0);
const sumC = (dd) => (dd && dd.foods || []).reduce((s, f) => s + (Number(f.c) || 0), 0);
const getDay = (k) => data[k] || emptyDay();
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (m) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[m]));

function load() {
  let stored = null;
  try { const raw = localStorage.getItem(DATA_KEY); if (raw) stored = JSON.parse(raw); } catch (e) {}
  data = Object.assign({}, SEED, stored || {});
  // v2移行：旧dayType宣言 → acts実績配列（旧データは宣言を実績として引き継ぐ）。日付キーのみ対象（bulk_config等の特別キーは触らない）
  for (const k of Object.keys(data)) {
    const dd = data[k];
    if (!dd || !isDayKey(k)) continue;
    if (dd.dayType === "active") dd.dayType = "climb";
    if (!Array.isArray(dd.acts)) {
      dd.acts = (dd.dayType && dd.dayType !== "rest") ? [dd.dayType] : [];
    }
  }
  migrateLiverCat();
  migrateLiftDup();
  migrateLiftUnit();
  save();
}
// v5.4.3：ジム種目の負荷単位をマスタに合わせて修正（用紙読取が紙のkg印字を信じて「5kg」等で保存した記録を「5段」へ。数値は不変・冪等・_mは触らない）
function migrateLiftUnit() {
  for (const k of Object.keys(data)) {
    if (!isDayKey(k)) continue;
    const dd = data[k];
    if (!dd || !Array.isArray(dd.lifts)) continue;
    for (const r of dd.lifts) {
      if (!r || !r.ex) continue;
      const u = gymUnitOf(r.ex);
      if (!u) continue;
      const m = /^([\d.]+)(kg|段|枚|lb)$/.exec(String(r.load ?? ""));
      if (m && m[2] !== u) r.load = m[1] + u;
    }
  }
}
// v5.2.6：同一日の同一種目の挙上を1件に統合（上書き方式の導入前に追記された重複の清掃。冪等）。
// 「同じ種目は1日に複数回やらない」運用前提。残すのは時刻がいちばん新しい記録＝最後の手入力（深夜0〜3時は同日の夜の続き扱い・時刻なしは負け・全く同じなら後の行）
function migrateLiftDup() {
  const tv = (r) => { const m = /^(\d{1,2}):(\d{2})$/.exec((r && r.t) || ""); if (!m) return -1; const v = Number(m[1]) * 60 + Number(m[2]); return v < 180 ? v + 1440 : v; };
  for (const k of Object.keys(data)) {
    if (!isDayKey(k)) continue;
    const dd = data[k];
    if (!dd || !Array.isArray(dd.lifts) || dd.lifts.length < 2) continue;
    const seen = new Set();
    if (!dd.lifts.some((r) => r && r.ex && (seen.has(r.ex) ? true : (seen.add(r.ex), false)))) continue;
    const best = {}, order = [];
    for (const r of dd.lifts) {
      if (!r || !r.ex) continue;
      if (!(r.ex in best)) { best[r.ex] = r; order.push(r.ex); continue; }
      if (tv(r) >= tv(best[r.ex])) best[r.ex] = r;
    }
    dd.lifts = order.map((ex) => best[ex]);
    // _mは進めない：この清掃は全端末が自前で行うので同期で配る必要がなく、
    // 起動時pullの前に_mを進めると他端末の新しい編集をマージで上書きする危険がある（pull前push禁止と同じ理由）
  }
}
// parseItemsの許可リスト漏れでcat:"liver"が保存されなかった過去データを品名から復元（冪等）
function migrateLiverCat() {
  for (const k of Object.keys(data)) {
    const dd = data[k];
    if (!dd || !Array.isArray(dd.foods)) continue;
    dd.foods.forEach((f) => { if (f && !f.cat && /レバー/.test(f.name || "")) f.cat = "liver"; });
  }
}
function save() {
  try { localStorage.setItem(DATA_KEY, JSON.stringify(data)); } catch (e) {}
  schedulePush();
}
function updateDay(key, patch) {
  updateDayQuiet(key, patch);
  render();
}
// 書き込みのみ（描画は呼び出し側が間引く）。連続タップのたびに全再描画するとDOM差し替え中のタップが無効になるため
function updateDayQuiet(key, patch) {
  data[key] = Object.assign({}, getDay(key), patch, { _m: Date.now() });
  save();
}
// 直近のユーザー操作時刻。操作の直後に自動再描画を重ねるとタップ・フォーカスが飛ぶので、自動renderはこの値で待機判断する
let lastInteract = 0, pointerIsDown = false, lastScrollAt = 0;
document.addEventListener("pointerdown", () => { lastInteract = Date.now(); pointerIsDown = true; }, true);
document.addEventListener("pointerup", () => { lastInteract = Date.now(); pointerIsDown = false; }, true);
document.addEventListener("pointercancel", () => { pointerIsDown = false; tapInfo = null; }, true);
// ---------- タップ認識（v5.5.2）：iOSでキーボードを閉じる1回目のタップが消える問題の対策 ----------
// clickは「指を離した瞬間にその座標にある要素」へ飛ぶため、キーボード格納やDOM差し替えでレイアウトが
// 動くと外れて消える。1タップ系のトグルは指を置いた時点の要素を覚え、pointerupで自前発火する（clickに頼らない）
const TAP_SEL = "[data-supp],[data-movechip],[data-drillchip]";
let tapInfo = null;
document.addEventListener("pointerdown", (e) => {
  const t = e.target && e.target.closest ? e.target.closest(TAP_SEL) : null;
  tapInfo = t ? { t, x: e.clientX, y: e.clientY, at: Date.now() } : null;
}, true);
document.addEventListener("pointerup", (e) => {
  const info = tapInfo; tapInfo = null;
  if (!info || Date.now() - info.at > 600) return;                      // 長押しはタップ扱いしない
  if (Math.hypot(e.clientX - info.x, e.clientY - info.y) > 12) return;  // スクロールはタップ扱いしない
  activateTap(info.t);
}, true);
function activateTap(el) {
  const key = toKey(cursor);
  const day = getDay(key);
  if (el.dataset.supp) {
    if (el.dataset.supp === "creatine") updateDayQuiet(key, { creatine: !creatineOn(day) });
    else updateDayQuiet(key, { vitd: !vitdOn(day) });
    try { el.classList.toggle("on"); } catch (e) {}
    renderSoon();
  } else if (el.dataset.movechip) {
    const [kind, min] = el.dataset.movechip.split(":");
    const t = toKey(logicalToday()) === key ? new Date().toTimeString().slice(0, 5) : null;
    updateDay(key, { moves: (day.moves || []).concat({ kind, min: Number(min), t }) });
  } else if (el.hasAttribute("data-drillchip")) {
    updateDay(key, { drill: !day.drill });
  }
}
document.addEventListener("keydown", () => { lastInteract = Date.now(); }, true);
document.addEventListener("scroll", () => { lastScrollAt = Date.now(); }, true);
// ジェスチャ（指が触れている・スクロール慣性中）の最中はDOMを差し替えない：iOSはタッチ中の差し替えでタッチ状態が壊れて固まったように見える
const gestureActive = () => pointerIsDown || Date.now() - lastScrollAt < 300;
let renderSoonTimer = null;
// 連続タップ中の再描画を1回にまとめる（見た目は呼び出し側がその場で更新済み）
function renderSoon(ms) {
  clearTimeout(renderSoonTimer);
  renderSoonTimer = setTimeout(() => {
    renderSoonTimer = null;
    if (gestureActive()) { renderSoon(300); return; }
    // 入力欄にフォーカスがある間（＝キーボードが出ている間）はDOMを差し替えない：
    // iOSは送信タップ後もフォーカスを保つため、ここで全差し替えするとキーボード状態が壊れて硬直する。
    // キーボードが引っ込み、操作が落ち着いてから描く（renderWhenIdleに引き継ぐ）
    const ae = document.activeElement;
    if (ae && /^(INPUT|TEXTAREA|SELECT)$/.test(ae.tagName)) { renderWhenIdle(); return; }
    render();
  }, ms == null ? 700 : ms);
}
// 同期完了など「操作起点でない」再描画は、入力・タップの合間まで待つ（操作中のDOM総入れ替え＝タップ無効・キーボード消失を防ぐ）
let idleRenderTimer = null; // 多重呼び出しでも待機チェーンは常に1本（N回呼ばれてもrenderは1回）
function renderWhenIdle() {
  clearTimeout(idleRenderTimer);
  const ae = document.activeElement;
  const typing = ae && /^(INPUT|TEXTAREA|SELECT)$/.test(ae.tagName);
  if (!typing && !busy && !gestureActive() && Date.now() - lastInteract > 2500) { render(); return; }
  idleRenderTimer = setTimeout(renderWhenIdle, 1200);
}
function apiKey() { return localStorage.getItem(API_KEY_KEY) || ""; }

// ---------- デバイス間同期（GitHub 秘密Gist） ----------
// データの正本＝秘密Gist内の foodlog-data.json。各端末は起動時にpull→マージし、変更のたびに自動push。
// マージは「日付ごとに更新時刻(_m)が新しい方を採用」。オフライン時はlocalStorageで動き続け、復帰時に同期。
const ghToken = () => localStorage.getItem(GH_TOKEN_KEY) || "";
const gistId = () => localStorage.getItem(GIST_ID_KEY) || "";
let syncState = ghToken() ? "idle" : "off"; // off | idle | busy | ok | error
let syncReady = !ghToken(); // 初回pullが済むまでpushしない（他端末のデータを上書きしないため）
let pushTimer = null;

async function ghApi(path, opts = {}) {
  return fetch("https://api.github.com" + path, Object.assign({
    headers: {
      "Authorization": "Bearer " + ghToken(),
      "Accept": "application/vnd.github+json",
      "Content-Type": "application/json",
    },
  }, opts));
}

function mergeRemote(remote) {
  if (!remote || typeof remote !== "object") return;
  for (const k of Object.keys(remote)) {
    const r = remote[k], l = data[k];
    if (!r) continue;
    if (!l || (Number(r._m) || 0) > (Number(l._m) || 0)) data[k] = r;
  }
  migrateLiverCat(); // 未移行端末からpullした日も復元する
}

async function syncPull() {
  if (!ghToken()) return;
  let id = gistId();
  if (!id) {
    // 初回：既存のfoodlog Gistを探す（他端末が作成済みの場合）
    const res = await ghApi("/gists?per_page=100");
    if (!res.ok) throw new Error("gist list " + res.status);
    const list = await res.json();
    const hit = (Array.isArray(list) ? list : []).find((g) => g.files && g.files[GIST_FILE]);
    if (!hit) return; // まだどの端末も作っていない→この後のpushで新規作成
    id = hit.id;
    localStorage.setItem(GIST_ID_KEY, id);
  }
  const res = await ghApi("/gists/" + id);
  if (res.status === 404) { localStorage.removeItem(GIST_ID_KEY); return; }
  if (!res.ok) throw new Error("gist get " + res.status);
  const g = await res.json();
  const f = g.files && g.files[GIST_FILE];
  if (!f) return;
  let content = f.content;
  if (f.truncated && f.raw_url) content = await (await fetch(f.raw_url)).text();
  mergeRemote(JSON.parse(content));
  try { localStorage.setItem(DATA_KEY, JSON.stringify(data)); } catch (e) {}
}

async function syncPush() {
  if (!ghToken()) return;
  const content = JSON.stringify(data);
  let id = gistId();
  let res = null;
  if (id) {
    res = await ghApi("/gists/" + id, { method: "PATCH", body: JSON.stringify({ files: { [GIST_FILE]: { content } } }) });
    if (res.status === 404) { localStorage.removeItem(GIST_ID_KEY); id = ""; }
  }
  if (!id) {
    res = await ghApi("/gists", { method: "POST", body: JSON.stringify({ public: false, description: "foodlog data (auto-sync)", files: { [GIST_FILE]: { content } } }) });
    if (res.ok) { const g = await res.json(); if (g.id) localStorage.setItem(GIST_ID_KEY, g.id); }
  }
  if (!res || !res.ok) throw new Error("gist push " + (res ? res.status : "?"));
  localStorage.setItem(LAST_SYNC_KEY, String(Date.now()));
}

function schedulePush() {
  if (!ghToken() || !syncReady) return;
  clearTimeout(pushTimer);
  pushTimer = setTimeout(async () => {
    try { syncState = "busy"; await syncPush(); syncState = "ok"; }
    catch (e) { syncState = "error"; }
    if (view === "settings") renderWhenIdle(); // 設定画面の入力中にフォーカスを奪わない
  }, 2500);
}

async function syncNow() {
  if (!ghToken()) return;
  syncState = "busy"; render();
  try {
    await syncPull();
    await syncPush();
    syncState = "ok";
  } catch (e) { syncState = "error"; }
  syncReady = true;
  render();
}

// 食材ペースの週は「月曜始まり・日曜終わり」の固定週（WEEK_STARTで変更可：1=月,0=日）
const WEEK_START = 1;
function weekInfo(anchorKey) {
  const [y, m, d] = anchorKey.split("-").map(Number);
  const anchor = new Date(y, m - 1, d);
  const offset = (anchor.getDay() - WEEK_START + 7) % 7; // 週初からの経過日数（0=週初日）
  const start = new Date(y, m - 1, d - offset);
  const end = new Date(start); end.setDate(start.getDate() + 6);
  return { start, end, dayN: offset + 1, remain: 6 - offset };
}
function pace7(anchorKey) {
  const w = weekInfo(anchorKey);
  const counts = {};
  PACE.forEach((row) => { counts[row.key] = 0; });
  for (let i = 0; i < w.dayN; i++) {
    const dd = data[toKey(new Date(w.start.getFullYear(), w.start.getMonth(), w.start.getDate() + i))];
    ((dd && dd.foods) || []).forEach((f) => { for (const row of PACE) if (row.hit(f)) counts[row.key]++; });
  }
  return counts;
}
function weekAvgFor(anchor) {
  let sum = 0, n = 0;
  for (let i = 0; i < 7; i++) {
    const d = new Date(anchor); d.setDate(d.getDate() - i);
    const dd = data[toKey(d)];
    if (dd && dd.foods.length) { sum += sumP(dd); n++; }
  }
  return n ? Math.round(sum / n) : null;
}
// 当日を含む直近7日で体重が記録された日の平均（小数1桁）。記録2日未満は非表示（null）。導出値なのでCSV列は増やさない。
function weightAvg7(anchor) {
  let sum = 0, n = 0;
  for (let i = 0; i < 7; i++) {
    const d = new Date(anchor); d.setDate(d.getDate() - i);
    const dd = data[toKey(d)];
    const w = dd && dd.weight;
    if (w != null && w !== "" && !isNaN(Number(w))) { sum += Number(w); n++; }
  }
  return n >= 2 ? (sum / n).toFixed(1) : null;
}

// ---------- 身体能力ストック（③測定。フローと混ぜない） ----------
// day.meas = { gripR,gripL, kneeR,kneeL, boxR,boxL, hang } 数値のみ。記録がある日だけ持つ（後方互換：無ければnull安全）
const MEAS_DEF = [
  { key: "grip", label: "握力", unit: "kg", sides: true, better: "up", target: GOALS.grip,
    note: "週1・毎週同じ曜日推奨。ドラツー/柔術の翌日は測定非推奨（疲労で値がぶれます）" },
  { key: "knee", label: "膝壁テスト", unit: "cm", sides: true, better: "up", target: GOALS.knee,
    note: "週1。左右差1.5cm超は足首モビリティの左右差サイン" },
  // 懸垂・ディップスは自重系列と加重系列（+kg×回数）を別系列で持つ（Y軸が混ざるため）
  { key: "pullup", label: "懸垂", unit: "回", sides: false, better: "up", target: null, dual: ["自重", "加重"],
    note: "週1（A日）。自重6×3安定でベルト+5kg〜（目標：加重化）。加重は「懸垂 +5kg 4回」で別系列に" },
  { key: "dips", label: "ディップス（ナロー）", unit: "回", sides: false, better: "up", target: null, dual: ["自重", "加重"],
    note: "週1（B日・主役）。加重は「ディップス +5kg 7回」で別系列に（8×3安定→+8kg→KB16kg）" },
  { key: "dipsWide", label: "ディップス（ワイド・自重）", unit: "回", sides: false, better: "up", target: null,
    empty: "任意記録（加重域未満のうちは自重のみ。未記録で正常）",
    note: "「ディップス ナロー10 ワイド5」で両方記録。ナロー加重と同日にやらない" },
  { key: "swing1", label: "片手スイング", unit: "回", sides: true, better: "up", target: null,
    empty: "スイング頭打ち後の漸進枠（未記録で正常）",
    note: "「片手スイング 24kg 右8 左8」で記録。24kgで左右8回を質を保って完遂→32kg解禁" },
  { key: "bulgKg", label: "ブルガリアン使用重量", unit: "kg", sides: false, better: "none", target: null,
    empty: "「ブルガリアン 16kg 左8 右8」で記録（重量の変更履歴として残ります）",
    note: "開始16kg。16kg×10×3が余裕→24kg再挑戦。負荷を下げるのも正しい調整" },
  { key: "tguKg", label: "TGU使用重量（任意）", unit: "kg", sides: false, better: "none", target: null,
    empty: "任意・習得枠（未記録で正常）。「TGU 5kg 左右1」で記録",
    note: "2-3ヶ月で16kgまで育ったら正式種目昇格を検討" },
  { key: "hang", label: "デッドハング", unit: "秒", sides: false, better: "up", target: null,
    note: "週1。グリップ持久の指標" },
  { key: "swing", label: "KBスイング連続", unit: "回", sides: false, better: "up", target: null,
    empty: "未記録でも正常（B日の実施時に「スイング 15回」で記録）",
    note: "週1（B日）。速度が落ちたら終了＝フォーム優先で、回数は無理に増やさない" },
  { key: "box",  label: "ボックスピストル", unit: "cm", sides: true, better: "down", target: null,
    note: "現行メニュー外だが記録は継続受付。箱が低いほど進歩" },
  { key: "jump", label: "ボックスジャンプ高さ", unit: "cm", sides: false, better: "up", target: null,
    note: "更新時に随時（41→51→61）。質重視・記録がなくても正常" },
  { key: "waist", label: "腹囲", unit: "cm", sides: false, better: "none", target: null,
    note: "週1。増量の質の指標（体脂肪計の補完）。増減そのものは良し悪しにしない" },
  { key: "chest", label: "胸囲", unit: "cm", sides: false, better: "none", target: null,
    empty: "任意記録（「胸囲 95」で記録）",
    note: "腹囲とセットで見る増量の質の指標（胸囲が増えて腹囲が横ばいなら上半身に乗っている）。増減そのものは良し悪しにしない" },
  // v5.4.4（2026-11-19）：部位別の成長メーター。BIAの筋量は全身合算で部位が見えないが、メジャーは部位別に答えを出す
  { key: "arm", label: "上腕周囲", unit: "cm", sides: false, better: "up", target: null,
    empty: "任意記録（「上腕 32」で記録）",
    note: "部位別の成長メーター。月1目安（腹囲の週1とは別周期）。条件：朝・力を抜く・腕は下げたまま・最大周囲" },
  { key: "thigh", label: "大腿周囲", unit: "cm", sides: false, better: "up", target: null,
    empty: "任意記録（「大腿 54」で記録）",
    note: "部位別の成長メーター。脚トレ路線の成否をBIAより正確に裁定する。月1目安。条件：朝・立位・お尻の付け根から指4本下" },
];
// 自然文の測定入力：「握力 右44 左44」「膝壁 右9 左8.5」「ピストル箱 右40 左45」「ハング 35秒」
// 数値2つ=右・左の順。1つ=左右同値（片側種目hangは1つ）。パース不成立はmeasNoteに保存し測定ビューで分類可能に
// 種目実績のフリーテキストメモ（例：「ブルガリアン 24kg 左10 右10」）→ 実施ログ（workout.note）へ
const EXERCISE_MEMO_RE = /^(ブルガリアン|TGU|ＴＧＵ|(?:片脚)?RDL|膝コロ|ステップアップ|ステップダウン|ワンハンドロウ|(?:スーツケース)?(?:マーチ|ホールド)|足上げプッシュアップ|プッシュアップ)/;
function parseMeasText(text) {
  const t = text.trim();
  const head = /^(握力|膝壁|ピストル箱?|(?:デッド)?ハング|懸垂|ディップス|片手スイング|(?:KB)?スイング|(?:ボックス)?ジャンプ|腹囲|胸囲|上腕|腕回り|腕周り|大腿|太もも|ブルガリアン|TGU|ＴＧＵ)/.exec(t);
  if (!head) return null;
  const key = { "握力": "grip", "膝壁": "knee", "ディップス": "dips", "懸垂": "pullup", "腹囲": "waist", "胸囲": "chest",
    "上腕": "arm", "腕回り": "arm", "腕周り": "arm", "大腿": "thigh", "太もも": "thigh",
    "片手スイング": "swing1", "ブルガリアン": "bulg" }[head[1]]
    || (head[1].startsWith("ピストル") ? "box" : head[1].endsWith("スイング") ? "swing" : head[1].endsWith("ジャンプ") ? "jump" : /TGU|ＴＧＵ/.test(head[1]) ? "tgu" : "hang");
  const r = /右[\s　]*(\d{1,3}(?:\.\d+)?)/.exec(t), l = /左[\s　]*(\d{1,3}(?:\.\d+)?)/.exec(t);
  const nums = (t.slice(head[1].length).match(/\d{1,3}(?:\.\d+)?/g) || []).map(Number);
  const meas = {};
  if (key === "bulg" || key === "tgu") {
    // 使用重量の変更履歴（測定ビューの時系列）＋全文を実施ログへ。kgが無ければ純粋なメモとして扱う
    const kg = /(\d{1,3}(?:\.\d+)?)[\s　]*(?:kg|キロ)/.exec(t);
    if (!kg) return null; // → EXERCISE_MEMO_REがworkout.noteに保存
    meas[key + "Kg"] = Number(kg[1]);
    return { meas, wnote: t };
  } else if (key === "swing1") {
    // 「片手スイング 24kg 右8 左8」→ 重量＋左右回数（24kg左右8回で32kg解禁条件）
    const kg = /(\d{1,3}(?:\.\d+)?)[\s　]*(?:kg|キロ)/.exec(t);
    if (kg) meas.swing1Kg = Number(kg[1]);
    if (r) meas.swing1R = Number(r[1]);
    if (l) meas.swing1L = Number(l[1]);
    if (!r && !l) {
      const reps = (t.replace(/(\d{1,3}(?:\.\d+)?)[\s　]*(?:kg|キロ)/, "").match(/\d{1,3}/g) || []).map(Number);
      if (reps.length >= 2) { meas.swing1R = reps[0]; meas.swing1L = reps[1]; }
      else if (reps.length === 1) { meas.swing1R = reps[0]; meas.swing1L = reps[0]; }
    }
    if (Object.keys(meas).length === 0) return { note: t };
  } else if (key === "dips") {
    // 「ディップス ナロー10 ワイド5」＝自重2系列／「ディップス +5kg 7回」＝ナロー加重／「ディップス 9回」＝ナロー自重
    const w = /[+＋][\s　]*(\d{1,3}(?:\.\d+)?)[\s　]*(?:kg|キロ)[\s　]*(\d{1,3})[\s　]*回?/.exec(t);
    const nar = /ナロー[\s　]*(\d{1,3})/.exec(t), wide = /ワイド[\s　]*(\d{1,3})/.exec(t);
    if (w) { meas.dipsWkg = Number(w[1]); meas.dipsW = Number(w[2]); }
    else if (nar || wide) { if (nar) meas.dips = Number(nar[1]); if (wide) meas.dipsWide = Number(wide[1]); }
    else if (nums.length) meas.dips = nums[0];
    else return { note: t };
  } else if (key === "pullup") {
    // 「懸垂 5回」＝自重／「懸垂 +5kg 4回」＝加重（別系列）
    const w = /[+＋][\s　]*(\d{1,3}(?:\.\d+)?)[\s　]*(?:kg|キロ)[\s　]*(\d{1,3})[\s　]*回?/.exec(t);
    if (w) { meas.pullupWkg = Number(w[1]); meas.pullupW = Number(w[2]); }
    else if (nums.length) meas.pullup = nums[0];
    else return { note: t };
  } else if (key === "swing") {
    // v4.1：重量つき（「スイング 24kg 8×5」）はセット実施の挙上メモ→実施ログへ（連続回数測定と混同しない）
    if (/(\d{1,3}(?:\.\d+)?)[\s　]*(?:kg|キロ)/.test(t)) return { wnote: t };
    if (!nums.length) return { note: t };
    meas.swing = nums[0];
  } else if (key === "jump") {
    if (!nums.length) return { note: t };
    meas.jump = nums[0];
  } else if (key === "waist" || key === "chest" || key === "arm" || key === "thigh") {
    // 周囲系は1行に複数項目を許す（「腹囲 80 胸囲 95」「上腕 32 大腿 54」）。キーワードごとに直後の数値を拾う
    const MAP = { "腹囲": "waist", "胸囲": "chest", "上腕": "arm", "腕回り": "arm", "腕周り": "arm", "大腿": "thigh", "太もも": "thigh" };
    const re = /(腹囲|胸囲|上腕|腕回り|腕周り|大腿|太もも)[\s　]*(\d{1,3}(?:\.\d+)?)/g;
    let mm, found = false;
    while ((mm = re.exec(t))) { meas[MAP[mm[1]]] = Number(mm[2]); found = true; }
    if (!found) {
      if (!nums.length) return { note: t };
      meas[key] = nums[0];
    }
  } else if (key === "hang") {
    if (!nums.length) return { note: t };
    meas.hang = nums[0];
  } else if (r || l) {
    if (r) meas[key + "R"] = Number(r[1]);
    if (l) meas[key + "L"] = Number(l[1]);
  } else if (nums.length >= 2) {
    meas[key + "R"] = nums[0]; meas[key + "L"] = nums[1];
  } else if (nums.length === 1) {
    meas[key + "R"] = nums[0]; meas[key + "L"] = nums[0];
  } else return { note: t };
  return { meas };
}
// 測定系列：[{key, v:{gripR..}}] を日付昇順で（直近days日）
function measSeries(days) {
  const today = logicalToday();
  const out = [];
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(today); d.setDate(d.getDate() - i);
    const k = toKey(d);
    const m = data[k] && data[k].meas;
    if (m) out.push({ key: k, m });
  }
  return out;
}
// 今週（月曜始まり）に測定済みかどうか（ティッカー用）
function measThisWeek(anchorKey) {
  const w = weekInfo(anchorKey);
  const done = { grip: false, knee: false, hang: false };
  for (let i = 0; i < w.dayN; i++) {
    const dd = data[toKey(new Date(w.start.getFullYear(), w.start.getMonth(), w.start.getDate() + i))];
    const m = dd && dd.meas;
    if (!m) continue;
    if (m.gripR != null || m.gripL != null) done.grip = true;
    if (m.kneeR != null || m.kneeL != null) done.knee = true;
    if (m.hang != null) done.hang = true;
  }
  return done;
}

// ---------- 挙上記録（v4.1：タップ4回で1種目。②実施ログの構造化） ----------
// day.lifts = [{ex, load, reps, sets, t}]。loadは文字列（"自重"/"KB16"/"+5"…）で数値換算はビュー側
const LIFT_EX_KEY = "mealog:liftex"; // ユーザー追加種目（端末ローカル。データ本体はGist同期されるがマスタ追加分は端末ごと）
const LIFT_LOADS_ALL = ["自重", "KB16", "KB24", "+5", "+8", "+12", "+16", "+20", "+24"];
// ジム機材の負荷刻み（kg=5kg刻み／段・枚=1刻み）。実機の刻みと違っても数値文字列なので判定・表示はそのまま通る
const gymLoads = (unit, from, to, step) => { const a = []; for (let v = from; v <= to; v += step) a.push(v + unit); return a; };
// v5.2：自宅=ヒンジ+懸垂の専門工房（漸進は自己管理）／ジム=記録のみ（gym:true。負荷は指導員の指示・目安＝前進推奨は出さない）
const LIFT_DEF = [
  // 自宅
  { id: "swing1",    label: "片手スイング", loads: ["KB16", "KB24"] },
  { id: "swing",     label: "両手スイング", loads: ["KB16", "KB24"] },
  { id: "kbdl",      label: "KBデッド",     loads: ["KB16", "KB24"] },
  // v5.5体系整理 §4：横・回旋面の補完3種（負荷欄は任意・昇級目安なし）
  { id: "pullapart", label: "プルアパート",   loads: ["バンドA", "バンドC"] },
  { id: "cossack",   label: "コサックSQ",    loads: ["自重"] },
  { id: "sideplank", label: "サイドプランク", loads: ["30秒", "45秒", "60秒"] },
  { id: "pullup",    label: "懸垂",         loads: ["自重", "+5", "+8", "+12", "+16", "+20", "+24"] }, // +24=KB24を吊るす
  { id: "dips",      label: "ディップス",   loads: ["自重", "+5", "+8", "+12", "+16", "+20", "+24"] }, // v5.2で任意枠に降格（主力はジムのベンチ+デッキフライ）
  { id: "bulgarian", label: "ブルガリアン", loads: ["自重", "KB16", "KB24"] }, // v5.2でレッグプレスに役割移管・マスタには残置
  { id: "rdl",       label: "RDL(片脚)",    loads: ["KB16", "KB24"] },         // v5.2廃止（KBデッドに吸収）・過去記録の表示用に残置
  // ジムA 押す＋引く
  { id: "benchM",    label: "ベンチプレス(フリー)", gym: true, loads: gymLoads("kg", 5, 100, 5) }, // v5.5追補：実態はフリーバーベル（idは履歴保持のためbenchMのまま）
  { id: "deckfly",   label: "デッキフライ",     gym: true, loads: gymLoads("lb", 20, 200, 10) }, // Paramount製スタック：刻印はポンド（20〜200・10刻み）
  { id: "latpull",   label: "ラットプル",       gym: true, loads: gymLoads("段", 1, 14, 1) },
  { id: "pulleyrow", label: "プーリーロウ",     gym: true, loads: gymLoads("kg", 5, 70, 5) },
  { id: "rowingM",   label: "ローイングマシン", gym: true, loads: gymLoads("kg", 5, 80, 5) }, // 2026-12-22〜 プーリーロウの代替で試行中
  { id: "dbpress",   label: "ダンベルプレス",   gym: true, loads: gymLoads("kg", 5, 40, 2.5) }, // 2026-12-22〜 新種目（片手の重量を記録）
  { id: "machcurl",  label: "マシンカール",     gym: true, loads: gymLoads("kg", 10, 80, 5) }, // kg刻印スタック（10〜80kg・5刻み）を実機写真で確認
  { id: "situp",     label: "シットアップ",     gym: true, loads: gymLoads("lb", 20, 170, 10) }, // Paramount製スタック：刻印はポンド（20〜170・10刻み）
  { id: "sidebend",  label: "サイドベント",     gym: true, loads: gymLoads("kg", 5, 50, 5) }, // 腹斜筋。シットアップの代替枠（2026-12-06〜・用紙は手書き行）
  { id: "standingrow", label: "スタンディングロウ(マシン)", gym: true, loads: gymLoads("kg", 10, 80, 5) }, // 肩/僧帽（2026-12-10〜・マシンカールの台を流用）
  { id: "deadlift",  label: "デッドリフト(床引き・バーベル)", gym: true, loads: gymLoads("kg", 10, 120, 5) }, // 2026-12-10〜・用紙欄外の手書き
  { id: "deadliftM", label: "デッドリフト(マシン)", gym: true, loads: gymLoads("kg", 10, 120, 5) }, // v5.5追補：床引きと並行して試行中のマシン版を別系列で記録
  // ジムB 脚＋肩＋三頭
  { id: "legpress",  label: "レッグプレス",     gym: true, loads: gymLoads("枚", 1, 14, 1) },
  { id: "legcurl",   label: "レッグカール",     gym: true, loads: gymLoads("kg", 5, 70, 5) },
  { id: "legext",    label: "レッグエクステ",   gym: true, loads: gymLoads("kg", 5, 70, 5) },
  { id: "backpress", label: "バックプレス",     gym: true, loads: gymLoads("段", 1, 14, 1) },
  { id: "sideraise", label: "サイドレイズ",     gym: true, loads: gymLoads("lb", 20, 170, 10) }, // Paramount製スタック：刻印はポンド（20〜170・10刻み）
  { id: "pressdown", label: "プレスダウン",     gym: true, loads: gymLoads("kg", 5, 50, 5) },
  { id: "calfgym",   label: "カーフ(ジム)",     gym: true, loads: gymLoads("段", 1, 14, 1) },
  // ジム記録用紙にあるがv5.2メニュー外の種目（用紙読取で記録されたときの表示・前回参照用）
  { id: "squat",     label: "スクワット(スミス)", gym: true, loads: gymLoads("kg", 10, 100, 5) }, // 2026-12-01〜スミスマシン
  { id: "conccurl",  label: "ダンベルカール",   gym: true, loads: gymLoads("kg", 5, 30, 5) },
  { id: "backext",   label: "バック・エクステンション", gym: true, loads: gymLoads("段", 1, 14, 1) }, // v5.5追補：ジムカードAの⑧（過去分の遡及入力はせず今後から記録）
  { id: "inclineM",  label: "インクラインプレス(マシン)", gym: true, loads: gymLoads("kg", 5, 100, 5) }, // v5.5追補：2026-12-11デビュー・胸上部
];
// ジム種目の正しい負荷単位（マスタのloadsから導出）。段・枚のマシンに用紙のkg印字が付いていても、この単位に正規化する
const gymUnitOf = (ex) => {
  const def = LIFT_DEF.find((e) => e.id === ex);
  if (!def || !def.gym || !def.loads || !def.loads.length) return null;
  const m = /^[\d.]+(.+)$/.exec(String(def.loads[0]));
  return m ? m[1] : null;
};
// 用紙の印字種目構成（読取結果に欠けがあったとき、どの種目が落ちたかを伝えるために使う）
const GYM_SHEET_EXES = {
  A: ["benchM", "deckfly", "latpull", "pulleyrow", "machcurl", "conccurl", "situp", "backext"],
  B: ["backpress", "sideraise", "pressdown", "squat", "legcurl", "legext", "calfgym"],
};
const liftLabelOf = (ex) => { const d = LIFT_DEF.find((e) => e.id === ex); return d ? d.label : ex; };
// 挙上カードの種目チップを当日のactで絞る（ジム日はそのジムの種目、自宅系・act無しは自宅種目。カスタム種目は常に表示）
const GYM_A_LIFTS = ["benchM", "inclineM", "dbpress", "deckfly", "latpull", "pulleyrow", "rowingM", "machcurl", "situp", "sidebend", "backext"]; // inclineM/backextは2026-12-11（v5.5追補）、rowingM/dbpressは2026-12-22から
const GYM_B_LIFTS = ["squat", "legcurl", "legext", "backpress", "sideraise", "pressdown", "calfgym", "standingrow", "deadlift", "deadliftM"]; // 2026-12-01〜 legpress→スミスsquat（過去表示用にlegpress定義は残す）。standingrow/deadlift系は2026-12-10〜
const HOME_LIFTS = ["swing1", "swing", "kbdl", "pullup", "dips", "pullapart", "cossack", "sideplank"];
function liftChoicesFor(dd) {
  const acts = dayActs(dd);
  let ids = [];
  if (acts.includes("trainGymA")) ids = ids.concat(GYM_A_LIFTS);
  if (acts.includes("trainGymB")) ids = ids.concat(GYM_B_LIFTS);
  if (!ids.length || acts.some((a) => a === "homeA" || a === "homeB" || a === "homeC" || a === "trainA" || a === "trainB")) ids = ids.concat(HOME_LIFTS);
  return ids.map((id) => LIFT_DEF.find((e) => e.id === id)).filter(Boolean).concat(liftCustom());
}
function liftCustom() {
  try { const a = JSON.parse(localStorage.getItem(LIFT_EX_KEY) || "[]"); return Array.isArray(a) ? a : []; } catch (e) { return []; }
}
const liftMaster = () => LIFT_DEF.concat(liftCustom());
function liftLabel(ex) { const e = liftMaster().find((x) => x.id === ex); return e ? e.label : ex; }
// 重量の序列：自重=0、"+N"/"KBN"はN。比較不能はNaN（判定は同値扱いのみ）
function loadRank(load) {
  const s = String(load ?? "").trim();
  if (!s) return NaN;
  if (s === "自重") return 0;
  const m = /(\d{1,3}(?:\.\d+)?)/.exec(s);
  return m ? Number(m[1]) : NaN;
}
const fmtLoad = (l) => { const s = String(l ?? ""); return /^[+＋]\d/.test(s) ? s + "kg" : s; };
// v5.4追補2 §1：段・枚マシンの実重量換算（参考表示専用。進歩判定には使わない＝判定は従来どおり枚数・段数の増加のみ）。
// レッグプレスはジム実測（2026-11-19・カード余白の書き込み）。他マシンの実測が手に入り次第この表に同形式で追加する
const LIFT_CONV = {
  legpress: { unit: "枚", kg: (n) => 21.6 + (n - 1) * 14.4 }, // 1枚=21.6kg・以降1枚ごとに+14.4kg
  // backpress の「補助-10kg」注記は2026-12-07に撤去：以降は補助なしで実施（〜12/4の記録は-10kg補助つきの段数。移行の経緯は12/7のworkout.noteに記録）
  calfgym: { unit: "段", kg: (n) => (10 + (n - 1) * 15) * 0.45359237 }, // スタック刻印はポンド：1段=10lb・以降1段ごとに+15lb
  latpull: { unit: "段", kg: (n) => 11.25 + (n - 1) * 6.75 }, // スタック刻印はkg：1段=11.25kg・以降+6.75kg（=15lb刻み。2026-12-17に実機写真で確認）
  situp: { unit: "lb", kg: (n) => n * 0.45359237 },     // Paramount製スタック：数値刻印＝ポンド
  sideraise: { unit: "lb", kg: (n) => n * 0.45359237 }, // 同上
  deckfly: { unit: "lb", kg: (n) => n * 0.45359237 },   // 同上
};
// 「4枚（64.8kg）」の参考表示つき負荷表記。換算情報がない種目はfmtLoadそのまま
function fmtLoadConv(ex, load) {
  const base = fmtLoad(load);
  const cv = LIFT_CONV[ex];
  if (!cv) return base;
  if (cv.note) return `${base}（${cv.note}）`;
  const m = new RegExp("^([\\d.]+)" + cv.unit + "$").exec(String(load ?? ""));
  if (!m) return base;
  return `${base}（${Math.round(cv.kg(Number(m[1])) * 10) / 10}kg）`;
}
const liftRepsSets = (r) => r.reps == null ? "" : r.sets != null ? `${r.reps}×${r.sets}` : `${r.reps}回`; // 回数なし（用紙読取で重量のみ）の表示にも耐える
// 同じ日の同一種目は1件＝手入力は上書き（同じ種目を1日に複数回やらない運用）。無ければ末尾に追加。
// 上書き対応前に積まれた同一種目の重複行も、このときまとめて1件に畳む
function upsertLift(lifts, rec) {
  const a = [];
  let placed = false;
  for (const r of lifts || []) {
    if (r && r.ex === rec.ex) { if (!placed) { a.push(rec); placed = true; } continue; }
    a.push(r);
  }
  if (!placed) a.push(rec);
  return a;
}
// 同種目の直前レコード（beforeKey/beforeIdxを渡すとその記録より前だけを見る。省略で全期間の最新＝プリセット用）
function liftPrev(ex, beforeKey, beforeIdx) {
  let prev = null;
  for (const k of Object.keys(data).sort()) {
    if (beforeKey && k > beforeKey) break;
    const ls = (data[k] && data[k].lifts) || [];
    for (let i = 0; i < ls.length; i++) {
      if (beforeKey && k === beforeKey && beforeIdx != null && i >= beforeIdx) break;
      if (ls[i] && ls[i].ex === ex) prev = ls[i];
    }
  }
  return prev;
}
// 今日のメニュー行→挙上種目の対応（挙上記録がある種目だけ前回記録を行内に出す。boxjump等はday.meas系で別管理）
const MENU_LIFT = {
  // 旧カード（過去日表示用）
  bulgarian: "bulgarian", pullup: "pullup", slrdl: "rdl", swing: "swing", push: "dips",
  // v5.2 自宅カード
  swing1: "swing1", swing2: "swing", kbdl: "kbdl", wpullup: "pullup", wdips: "dips", pullupBW: "pullup",
  pullapart: "pullapart", cossack: "cossack", sideplank: "sideplank", // v5.5体系整理 §4の補完3種

  // v5.2 ジムカード（メニューIDと挙上IDは同名）
  benchM: "benchM", deckfly: "deckfly", latpull: "latpull", pulleyrow: "pulleyrow", machcurl: "machcurl", situp: "situp",
  legpress: "legpress", legcurl: "legcurl", legext: "legext", backpress: "backpress", sideraise: "sideraise", pressdown: "pressdown", calfgym: "calfgym",
  squat: "squat", // 2026-12-01〜 ジムBのスミスマシンスクワット
};
// 指定日より前（その日自身は除く）の最新記録を日付つきで返す。「前回」表示の共通入口（当日の記録を前回と呼ばないため）
function liftLatestBefore(ex, beforeKey) {
  let hit = null;
  for (const k of Object.keys(data).sort()) {
    if (!isDayKey(k)) continue;
    if (beforeKey && k >= beforeKey) break;
    const ls = (data[k] && data[k].lifts) || [];
    for (const r of ls) if (r && r.ex === ex) hit = { k, r };
  }
  return hit;
}
// 目安＝ダブルプログレッション（同重量で回数+1、重量リストの次段があればそれも並記）の部品
function liftHintParts(def, r) {
  const parts = [];
  if (r.reps != null) parts.push(`${Number(r.reps) + 1}×${r.sets != null ? r.sets : 1}`);
  const loads = (def && def.loads) || LIFT_LOADS_ALL;
  const i = loads.indexOf(String(r.load));
  if (i >= 0 && i + 1 < loads.length) parts.push(fmtLoad(loads[i + 1]));
  return parts;
}
// メニュー行用の前回記録1行：「前回 10/28 +16kg 6×3　目安 7×3 / +20kg」。未記録なら空＝行を出さない
function liftPrevLine(liftId, beforeKey) {
  const hit = liftLatestBefore(liftId, beforeKey);
  if (!hit) return "";
  const def = liftMaster().find((x) => x.id === liftId);
  // ジム種目は記録のみ＝前進の推奨（目安）は出さない（v5.2 §5）
  const parts = (def && def.gym) ? [] : liftHintParts(def, hit.r);
  return `<div style="font-size:12.5px;margin-top:3px;line-height:1.5"><span style="color:var(--muted)">前回</span> <span class="mono" style="color:var(--text)">${esc(hit.k.slice(5).replace("-", "/"))} ${esc(fmtLoadConv(liftId, hit.r.load))} ${esc(liftRepsSets(hit.r))}</span>${parts.length ? `　<span style="color:var(--muted)">目安</span> <span class="mono" style="color:var(--text)">${esc(parts.join(" / "))}</span>` : ""}</div>`;
}
// 前進判定：重量↑ or 同重量で回数↑ or 同重量同回数でセット↑ → up。全て同値 → keep。下回るときはnull＝何も言わない
function judgeLift(rec, prev) {
  if (!prev) return null;
  const lr = loadRank(rec.load), lp = loadRank(prev.load);
  const prevTxt = ((isNaN(lr) || isNaN(lp) || lr !== lp) ? `${fmtLoad(prev.load)} ` : "") + liftRepsSets(prev);
  const rr = Number(rec.reps) || 0, pr = Number(prev.reps) || 0;
  const rs = rec.sets == null ? 1 : Number(rec.sets), ps = prev.sets == null ? 1 : Number(prev.sets);
  if (!isNaN(lr) && !isNaN(lp)) {
    if (lr > lp) return { up: true, prevTxt };
    if (lr === lp && rr > pr) return { up: true, prevTxt };
    if (lr === lp && rr === pr && rs > ps) return { up: true, prevTxt };
  }
  if (String(rec.load) === String(prev.load) && rr === pr && rs === ps) return { keep: true, prevTxt };
  return null;
}
// §4 派生データ：種目ごとのベスト（重量→回数→セットの順で比較。表示改修はv4.0本体で行うため現時点は算出のみ）
function liftsBest() {
  const best = {};
  for (const k of Object.keys(data).sort()) {
    for (const r of (data[k] && data[k].lifts) || []) {
      const b = best[r.ex];
      if (!b) { best[r.ex] = r; continue; }
      const j = judgeLift(r, b);
      if (j && j.up) best[r.ex] = r;
    }
  }
  return best;
}
// §4 測定系列との橋渡し（懸垂・ディップスは二重入力を要求しない。ブルガリアンは使用重量履歴に反映）
function liftMeasPatch(rec) {
  const kg = loadRank(rec.load);
  const m = {};
  if (rec.ex === "pullup") { if (kg > 0) { m.pullupWkg = kg; m.pullupW = Number(rec.reps); } else if (kg === 0) m.pullup = Number(rec.reps); }
  else if (rec.ex === "dips") { if (kg > 0) { m.dipsWkg = kg; m.dipsW = Number(rec.reps); } else if (kg === 0) m.dips = Number(rec.reps); }
  else if (rec.ex === "bulgarian" && /^KB/i.test(String(rec.load))) m.bulgKg = kg;
  return Object.keys(m).length ? m : null;
}
// §3-1 フリーテキスト由来の挙上メモをパース成功時だけ同形式に正規化（読めない場合も従来の保存はそのまま）
const LIFT_TEXT_RE = /^(ブルガリアン|ディップス|懸垂|(?:片脚)?RDL|片手スイング|KBデッド(?:リフト)?|(?:KB|両手)?スイング)/;
function parseLiftText(text) {
  const t = text.trim();
  const m = LIFT_TEXT_RE.exec(t);
  if (!m) return null;
  const ex = /ブルガリアン/.test(m[1]) ? "bulgarian" : /ディップス/.test(m[1]) ? "dips" : /懸垂/.test(m[1]) ? "pullup" : /RDL/.test(m[1]) ? "rdl"
    : /片手スイング/.test(m[1]) ? "swing1" : /KBデッド/.test(m[1]) ? "kbdl" : "swing";
  const plus = /[+＋][\s　]*(\d{1,3}(?:\.\d+)?)[\s　]*(?:kg|キロ)/.exec(t);
  // 「KB24」表記も重量として受ける（吊るす種目では+N換算）。種目名の"KBスイング"のKBは数字が続かないので誤爆しない
  const kb = plus ? null : /KB[\s　]*(\d{1,3}(?:\.\d+)?)/i.exec(t);
  const kg = plus || kb ? null : /(\d{1,3}(?:\.\d+)?)[\s　]*(?:kg|キロ)/.exec(t);
  const load = plus ? "+" + Number(plus[1])
    : kb ? ((ex === "dips" || ex === "pullup") ? "+" + Number(kb[1]) : "KB" + Number(kb[1]))
    : kg ? ((ex === "dips" || ex === "pullup") ? "+" + Number(kg[1]) : "KB" + Number(kg[1]))
    : ((ex === "dips" || ex === "pullup" || ex === "bulgarian") ? "自重" : null);
  if (!load) return null; // スイング・RDLは重量表記が無ければ挙上レコード化しない（連続回数測定・メモは従来経路で保存済み）
  let reps = null, sets = null;
  const xs = /(\d{1,3})[\s　]*[×xX][\s　]*(\d{1,2})/.exec(t.replace(plus ? plus[0] : kb ? kb[0] : (kg ? kg[0] : ""), ""));
  const r = /右[\s　]*(\d{1,3})/.exec(t), l = /左[\s　]*(\d{1,3})/.exec(t);
  if (xs) { reps = Number(xs[1]); sets = Number(xs[2]); }
  else if (r || l) reps = Math.min(...[r, l].filter(Boolean).map((v) => Number(v[1]))); // 左右差があれば小さい方を採用
  else {
    const rr = /(\d{1,3})[\s　]*回/.exec(t) || /ナロー[\s　]*(\d{1,3})/.exec(t);
    if (rr) reps = Number(rr[1]);
  }
  if (reps == null) return null;
  return { ex, load, reps, sets };
}

// ---------- 増量ペース（§5：7日移動平均の30日前比） ----------
function weightMA7(endDate) {
  let sum = 0, n = 0;
  for (let i = 0; i < 7; i++) {
    const d = new Date(endDate); d.setDate(d.getDate() - i);
    const w = data[toKey(d)] && data[toKey(d)].weight;
    if (w != null && w !== "" && !isNaN(Number(w))) { sum += Number(w); n++; }
  }
  return n >= 2 ? sum / n : null;
}
function bulkPace() {
  const today = logicalToday();
  const cur = weightMA7(today);
  const prev30 = new Date(today); prev30.setDate(prev30.getDate() - 30);
  const old = weightMA7(prev30);
  if (cur == null || old == null) return { cur, delta: null };
  return { cur, delta: cur - old }; // kg/30日 ≒ kg/月
}
// 最新の体脂肪率・筋量（30日以内）
function latestBody(field) {
  const today = logicalToday();
  for (let i = 0; i < 30; i++) {
    const d = new Date(today); d.setDate(d.getDate() - i);
    const dd = data[toKey(d)];
    if (dd && dd[field] != null) return { v: Number(dd[field]), ago: i };
  }
  return null;
}

// ---------- v4.2 体重連動式栄養目標＋増量気流（月次判定） ----------
// 設計思想（§4）：判定は機械・伝達は天気・撤退線は封印・日常は沈黙。
// 係数・撤退線・判定ログは data.bulk_config（日付キー以外の特別キー。_mで他キー同様にGist同期）に外出し＝ハードコードしない
const BULK_DEF = {
  coef: { p_base: 1.9, p_training: 2.2, p_cap: 2.5, c_rest: 4.5, c_training: 5.5, f_floor: 0.8 },
  exit_lines: { weight_stop: 64.0, weight_goal: 64.5, fat_stop: 16.0, waist_base: 80, waist_stop_delta: 2, deadline: "2027-04-30", signed: "2026-09-15", signer: "本人" },
  judgments: [],
  exit_history: [],
  // v5.7 維持モード（2026-12-16登頂→移行）。phaseの実効値はデータ側（bulk_config）が正：ここは未同期時のフォールバックのみ
  phase: "bulk",
  maint_box: { low: 64.0, high: 65.5 }, // 体重の箱（weight_goalの後継。審判は7日平均・単日無罪）
  portion_defaults: { "白米": 280 }, // v5.8 §3：量未記載時の既定量の初期値（実績statedのgの中央値が優先。白米は250/262/277/281/300/336の中央値）
  avoid_suggest: ["オートミール", "もち麦", "納豆", "玄米", "きなこ"], // v5.8.1 §4：日次コメントで提案しない食材（本人が食べた日の言及は可）
};
const BULK_START_YM = "2026-09"; // v4.2運用開始月（この月末から判定）
const isDayKey = (k) => /^\d{4}-\d{2}-\d{2}$/.test(k);
function bulkCfg() {
  const c = (data && data.bulk_config) || {};
  // Object.assign({}, c, …)で未知フィールド（milestones・phase_start等）を保存時に落とさない（saveBulkはこの戻り値を正本として書き戻すため）
  return Object.assign({}, c, {
    coef: Object.assign({}, BULK_DEF.coef, c.coef || {}),
    exit_lines: Object.assign({}, BULK_DEF.exit_lines, c.exit_lines || {}),
    judgments: Array.isArray(c.judgments) ? c.judgments : [],
    exit_history: Array.isArray(c.exit_history) ? c.exit_history : [],
    phase: c.phase || BULK_DEF.phase,
    maint_box: Object.assign({}, BULK_DEF.maint_box, c.maint_box || {}),
    maint_offset_g: Number(c.maint_offset_g) || 0, // 維持の月次判定で承認された帯シフト（±10g/日単位の累積）
    portion_defaults: Object.assign({}, BULK_DEF.portion_defaults, c.portion_defaults || {}),
    avoid_suggest: Array.isArray(c.avoid_suggest) ? c.avoid_suggest : BULK_DEF.avoid_suggest,
  });
}
const isMaintPhase = () => bulkCfg().phase === "maintenance";
function saveBulk(patch) {
  data.bulk_config = Object.assign({}, bulkCfg(), patch, { _m: Date.now() });
  save();
}
// weight_ref＝その週の月曜時点の体重7日移動平均（週1回・月曜更新＝週の途中では動かない）
function weightRefFor(anchorKey) {
  return weightMA7(weekInfo(anchorKey).start);
}
// 体脂肪率の7日平均（記録が2日未満はnull）
function fatMA7(endDate) {
  let sum = 0, n = 0;
  for (let i = 0; i < 7; i++) {
    const d = new Date(endDate); d.setDate(d.getDate() - i);
    const v = data[toKey(d)] && data[toKey(d)].fatpct;
    if (v != null && !isNaN(Number(v))) { sum += Number(v); n++; }
  }
  return n >= 2 ? sum / n : null;
}
// その日の栄養目標：係数×weight_ref（四捨五入g）。体重データ不足時は従来の固定値にフォールバック
function goalsFor(anchorKey) {
  const wr = weightRefFor(anchorKey);
  const cf = bulkCfg().coef;
  if (wr == null) return { wr: null, pBase: GOALS.proteinBase, pTrain: GOALS.proteinTrain, pCap: null,
    cRest: GOALS.carbFloorRest, cTrain: GOALS.carbFloorTrain, fFloor: null };
  const r = (x) => Math.round(wr * x);
  // v5.7：維持モードでは月次判定で承認された帯シフト（maint_offset_g・g/日）をC帯下端に加算（P・f_floorは不変）
  const off = bulkCfg().phase === "maintenance" ? (bulkCfg().maint_offset_g || 0) : 0;
  return { wr: Math.round(wr * 10) / 10, pBase: r(cf.p_base), pTrain: r(cf.p_training), pCap: r(cf.p_cap),
    cRest: r(cf.c_rest) + off, cTrain: r(cf.c_training) + off, fFloor: r(cf.f_floor) };
}
// ---- v5.7 §1-5 推定1RMトラッキング：kg単位の主軸種目のみ・Epley式。推定値（過大評価バイアスあり）・傾向を見る用 ----
const E1RM_EXES = ["benchM", "inclineM", "squat", "deadlift", "deadliftM"];
function e1rmOf(rec) {
  const m = /^([\d.]+)kg$/.exec(String((rec && rec.load) ?? ""));
  if (!m || rec.reps == null || isNaN(Number(rec.reps))) return null;
  return Math.round(Number(m[1]) * (1 + Number(rec.reps) / 30) * 10) / 10;
}
// 当月の種目別最高e1RM（記録がない種目はキーなし）
function e1rmMonthMax(ym) {
  const out = {};
  for (const k of Object.keys(data)) {
    if (!isDayKey(k) || !k.startsWith(ym + "-")) continue;
    for (const r of ((data[k] && data[k].lifts) || [])) {
      if (!E1RM_EXES.includes(r.ex)) continue;
      const v = e1rmOf(r);
      if (v != null && (out[r.ex] == null || v > out[r.ex])) out[r.ex] = v;
    }
  }
  return out;
}
// 月次トレンド：当月に記録のある種目のうち、直前の記録月の最高値を上回った種目数
function e1rmTrend(ym) {
  const cur = e1rmMonthMax(ym);
  let up = 0, total = 0;
  for (const ex of Object.keys(cur)) {
    total++;
    let prev = null;
    for (let p = prevYm(ym); p >= BULK_START_YM; p = prevYm(p)) {
      const v = e1rmMonthMax(p)[ex];
      if (v != null) { prev = v; break; }
    }
    if (prev == null || cur[ex] > prev) up++;
  }
  return { up, total };
}
// 当月の腹囲測定回数（週1継続の確認用）
function waistCount(ym) {
  let n = 0;
  for (const k of Object.keys(data)) {
    if (!isDayKey(k) || !k.startsWith(ym + "-")) continue;
    const w = data[k] && data[k].meas && data[k].meas.waist;
    if (w != null && w !== "" && !isNaN(Number(w))) n++;
  }
  return n;
}
// ---- v5.8 §5 月次レポート（kcalを使うのはここだけ。日次の表示・収支計算はしない） ----
const kcalOfFood = (x) => 4 * (Number(x.c) || 0) + 4 * (Number(x.p) || 0) + 9 * (Number(x.f) || 0); // アルコールは含めない
// 2026-12-19本人決定で§4を反転：既定＝集計対象。曖昧な日だけcomplete:falseで除外する（complete:trueも従来どおり有効）
const dayComplete = (dd) => !!dd && (dd.foods || []).length > 0 && dd.complete !== false;
function w7n(endDate) {
  let sum = 0, n = 0;
  for (let i = 0; i < 7; i++) {
    const d = new Date(endDate); d.setDate(d.getDate() - i);
    const v = data[toKey(d)] && data[toKey(d)].weight;
    if (v != null && v !== "" && !isNaN(Number(v))) { sum += Number(v); n++; }
  }
  return { avg: n ? sum / n : null, n };
}
// §5-1 維持カロリーの逆算（完了日20日以上・前月末/当月末の7日窓に体重4日以上。初回は2027年1月分から）
function maintCalorie(ym) {
  if (ym < "2027-01") return { ok: false, reason: "初回は2027年1月分から（移行直後はグリコーゲン・水分変動が混ざるため）" };
  let sum = 0, n = 0;
  for (const k of Object.keys(data)) {
    if (!isDayKey(k) || !k.startsWith(ym + "-")) continue;
    const dd = data[k];
    if (!dayComplete(dd)) continue;
    n++;
    sum += dd.foods.reduce((a, x) => a + kcalOfFood(x), 0);
  }
  if (n < 20) return { ok: false, reason: `集計対象日${n}日（20日以上で計算）` };
  const cur = w7n(monthEnd(ym)), prev = w7n(monthEnd(prevYm(ym)));
  if (cur.n < 4 || prev.n < 4) return { ok: false, reason: "体重記録不足（前月末・当月末の各7日窓に4日以上）" };
  const delta = cur.avg - prev.avg;
  const dim = monthEnd(ym).getDate();
  const r50 = (v) => Math.round(v / 50) * 50;
  return { ok: true, est: r50(sum / n - delta * 7700 / dim), avgIn: r50(sum / n), delta: Math.round(delta * 100) / 100, n };
}
// §5-2/5-3 精度KPIと脂質下限の実測（完了日のfoodsをkcalベースで集計）
function monthKpi(ym) {
  const dim = monthEnd(ym).getDate();
  const el = bulkCfg().coef;
  let total = 0, assumed = 0, photo = 0, master = 0, completeN = 0;
  let fatSum = 0, fatDays = 0, floorHit = 0, floorBase = 0;
  for (const k of Object.keys(data)) {
    if (!isDayKey(k) || !k.startsWith(ym + "-")) continue;
    const dd = data[k];
    if (!dayComplete(dd)) continue;
    completeN++;
    let dayFat = 0;
    for (const x of (dd.foods || [])) {
      const kc = kcalOfFood(x);
      total += kc;
      if (x.basis === "assumed") assumed += kc;
      else if (x.basis === "photo") photo += kc;
      else if (x.basis === "master" || x.src === "master") master += kc;
      dayFat += Number(x.f) || 0;
    }
    if ((dd.foods || []).length) { fatSum += dayFat; fatDays++; }
    const [y, m, d] = k.split("-").map(Number);
    const w = weightMA7(new Date(y, m - 1, d));
    if (w != null) { floorBase++; if (dayFat >= el.f_floor * w) floorHit++; }
  }
  const pct = (v) => total > 0 ? Math.round(v / total * 100) : null;
  return { dim, completeN,
    assumedPct: pct(assumed), photoPct: pct(photo), masterPct: pct(master),
    fatAvg: fatDays ? Math.round(fatSum / fatDays) : null,
    fatFloorPct: floorBase ? Math.round(floorHit / floorBase * 100) : null };
}
// トレ後2時間以内のC集計（§1）：その日の最後の挙上記録時刻を起点に、2時間以内の食事Cを合算
function postTrainCarb(day) {
  const toMin = (t) => { const m = /^(\d{1,2}):(\d{2})$/.exec(t || ""); return m ? lateMin(Number(m[1]) * 60 + Number(m[2])) : null; };
  const ts = ((day && day.lifts) || []).map((r) => toMin(r.t)).filter((v) => v != null);
  if (!ts.length) return null;
  const anchor = Math.max(...ts);
  let c = 0;
  for (const f of (day.foods || [])) {
    const m = toMin(f.t);
    if (m != null && m >= anchor && m <= anchor + 120) c += Number(f.c) || 0;
  }
  return { c };
}
// ---- 月次判定エンジン（§2。毎月末日に計算し翌月の方向を決める。判定は機械・承認は本人） ----
// v5.2 §5：Lはジム・自宅の両方の数値前進をカウント対象（マスタ定義の全種目。カスタム種目は対象外）
const MAIN_LIFTS = LIFT_DEF.map((e) => e.id);
const ymOf = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
const monthEnd = (ym) => { const [y, m] = ym.split("-").map(Number); return new Date(y, m, 0); };
const prevYm = (ym) => { const [y, m] = ym.split("-").map(Number); return m === 1 ? `${y - 1}-12` : `${y}-${pad(m - 1)}`; };
const nextYm = (ym) => { const [y, m] = ym.split("-").map(Number); return m === 12 ? `${y + 1}-01` : `${y}-${pad(m + 1)}`; };
// L＝主要4種目のうち当月内に前進判定（v4.1 §2-3）が1回以上出た種目数
function monthProgressCount(ym) {
  const hit = {};
  for (const k of Object.keys(data).sort()) {
    if (!isDayKey(k) || !k.startsWith(ym + "-")) continue;
    const ls = (data[k] && data[k].lifts) || [];
    for (let i = 0; i < ls.length; i++) {
      const r = ls[i];
      if (!MAIN_LIFTS.includes(r.ex) || hit[r.ex]) continue;
      const j = judgeLift(r, liftPrev(r.ex, k, i));
      if (j && j.up) hit[r.ex] = true;
    }
  }
  return Object.keys(hit).length;
}
// 撤退線改正第1号（2026-12-07承認）：体脂肪ガードは二重条件。BIA7日平均がfat_stop以上、かつ腹囲が基準から所定の増分以上のときだけ発動。
// BIAは睡眠・水分で一晩大きく変動しうるため、腹囲で計器の誤報を除外する（根拠の実測値はデータ側のexit_historyに記録）。防護意図は不変
function waistLatest(when) {
  const limit = toKey(when);
  let v = null;
  for (const k of Object.keys(data).sort()) {
    if (!isDayKey(k) || k > limit) continue;
    const w = data[k] && data[k].meas && data[k].meas.waist;
    if (w != null && w !== "" && !isNaN(Number(w))) v = Number(w);
  }
  return v;
}
function fatGuardHit(fat, el, when) {
  if (fat == null || fat < el.fat_stop) return false;
  if (el.waist_base == null || el.waist_stop_delta == null) return true; // 改正前データ互換：単独条件のまま
  const w = waistLatest(when);
  return w != null && w >= el.waist_base + el.waist_stop_delta;
}
// ---- v5.7 §1-4 維持モードの月次判定：問いは「増えたか」でなく「箱内率・挙上トレンド・腹囲継続」 ----
// 調整は帯シフト（±10g/日）提案・採否は従来どおり本人承認制。二重鍵（体脂肪＋腹囲）は現行どおり有効
function computeMaintJudgment(ym, judgments, cfg) {
  const el = cfg.exit_lines, box = cfg.maint_box;
  const me = monthEnd(ym);
  const wCur = weightMA7(me), wPrev = weightMA7(monthEnd(prevYm(ym)));
  const fCur = fatMA7(me);
  const rd = (v) => v == null ? null : Math.round(v * 10) / 10;
  const W = (wCur != null && wPrev != null) ? rd(wCur - wPrev) : null;
  // 箱内率：当月の各日の7日平均が箱内にあった割合（平均が計算できた日のみ分母）
  let nIn = 0, nAll = 0;
  const [yy, mm] = ym.split("-").map(Number);
  for (let d = 1; d <= me.getDate(); d++) {
    const w = weightMA7(new Date(yy, mm - 1, d));
    if (w == null) continue;
    nAll++;
    if (w >= box.low && w <= box.high) nIn++;
  }
  const boxRate = nAll ? Math.round(nIn / nAll * 100) : null;
  const E = e1rmTrend(ym);      // 挙上トレンド（kg主軸種目の月次e1RM前進数）
  const waistN = waistCount(ym); // 腹囲の週1測定継続
  const L = monthProgressCount(ym);
  let verdict = "cruise", note = "";
  if (fatGuardHit(fCur, el, me)) {
    verdict = "stop";
    note = `体脂肪${el.fat_stop}%＋腹囲${el.waist_base + el.waist_stop_delta}cm到達`;
  } else if (wCur != null && wCur > box.high) {
    verdict = "headwind"; // 箱の上抜け傾向 → 帯−10g提案
  } else if (wCur != null && wCur < box.low) {
    verdict = "tailwind"; // 箱の下抜け傾向 → 帯+10g提案
  }
  if (verdict === "cruise" && wCur == null) note = "体重データ不足のため巡航扱い";
  // 挙上の停滞サイン：当月を含む3ヶ月続けて前進ゼロなら診断フローの起動を促す（判定自体は変えない）
  const pj = judgments.find((j) => j.month === prevYm(ym));
  const pj2 = judgments.find((j) => j.month === prevYm(prevYm(ym)));
  if (E.total > 0 && E.up === 0 && pj && pj.e1rm && pj.e1rm.up === 0 && pj2 && pj2.e1rm && pj2.e1rm.up === 0) {
    note = (note ? note + "／" : "") + "挙上停滞サイン（3ヶ月前進なし）：診断フローへ";
  }
  return { month: ym, W, F: fCur != null ? rd(fCur) : null, L, boxRate, e1rm: E, waistN,
    verdict, approved: false, consulted: false, applied_coef_delta: 0, applied_band_delta_g: 0, note };
}
// 判定マトリクス（上から順に評価）。judgments＝それ以前の判定ログ（F2ヶ月連続・加速3連続の参照用）
function computeJudgment(ym, judgments) {
  const cfg0 = bulkCfg();
  if (cfg0.phase === "maintenance") return computeMaintJudgment(ym, judgments, cfg0);
  const el = cfg0.exit_lines;
  const wCur = weightMA7(monthEnd(ym)), wPrev = weightMA7(monthEnd(prevYm(ym)));
  const fCur = fatMA7(monthEnd(ym)), fPrev = fatMA7(monthEnd(prevYm(ym)));
  const rd = (v) => v == null ? null : Math.round(v * 10) / 10;
  const W = (wCur != null && wPrev != null) ? rd(wCur - wPrev) : null;
  const F = (fCur != null && fPrev != null) ? rd(fCur - fPrev) : null;
  const L = monthProgressCount(ym);
  const pj = judgments.find((j) => j.month === prevYm(ym));
  const pj2 = judgments.find((j) => j.month === prevYm(prevYm(ym)));
  let verdict = "cruise", note = "";
  if ((wCur != null && wCur >= el.weight_stop) || fatGuardHit(fCur, el, monthEnd(ym))) {
    verdict = "stop";
    note = (wCur != null && wCur >= el.weight_stop) ? `${el.weight_stop}kg到達` : `体脂肪${el.fat_stop}%＋腹囲${el.waist_base + el.waist_stop_delta}cm到達`;
  } else if ((W != null && W > 0.7) || (F != null && F > 0.3 && pj && pj.F != null && pj.F > 0.3)) {
    verdict = "headwind";
  } else if (W != null && W < 0.5 && F != null && F <= 0 && L >= 2) {
    // 加速の連続は2回まで：3ヶ月連続はSTOP扱い（チーム会議へ）
    if (pj && pj.verdict === "tailwind" && pj2 && pj2.verdict === "tailwind") { verdict = "stop"; note = "3ヶ月連続の加速判定"; }
    else verdict = "tailwind";
  }
  if (verdict === "cruise" && W == null) note = "体重データ不足のため巡航扱い";
  return { month: ym, W, F, L, verdict, approved: false, consulted: false, applied_coef_delta: 0, note };
}
// 月末日を迎えた未判定の月を昇順に判定してログへ。巡航は変更なし＝そのまま確定（カードは出さない）
function ensureJudgments() {
  const today = logicalToday();
  const isMonthEndDay = today.getDate() === new Date(today.getFullYear(), today.getMonth() + 1, 0).getDate();
  const lastYm = isMonthEndDay ? ymOf(today) : prevYm(ymOf(today));
  if (lastYm < BULK_START_YM) return;
  const js = bulkCfg().judgments.slice();
  const done = new Set(js.map((j) => j.month));
  let changed = false;
  for (let ym = BULK_START_YM; ym <= lastYm; ym = nextYm(ym)) {
    if (done.has(ym)) continue;
    const j = computeJudgment(ym, js);
    if (j.verdict === "cruise") j.approved = true; // 承認対象の変更がない
    js.push(j); changed = true;
  }
  if (changed) saveBulk({ judgments: js });
}
// 承認待ちの判定（巡航以外・未承認・未相談の最新）
function pendingJudgment() {
  return bulkCfg().judgments.filter((j) => j.verdict !== "cruise" && !j.approved && !j.consulted).pop() || null;
}
// ---- 増量気流（§3-1）：現在の方向。数字は出さない（タップで根拠展開） ----
function airflowState() {
  const today = logicalToday();
  const cfg = bulkCfg();
  const el = cfg.exit_lines;
  const wr = weightRefFor(toKey(today));
  const fat = fatMA7(today);
  const m = today.getMonth() + 1;
  // v5.7 維持モード：審判は箱（7日平均・単日無罪）。旧weight_stopの「チーム会議へ」表示は廃止。二重鍵は現行どおり有効
  if (cfg.phase === "maintenance") {
    const box = cfg.maint_box;
    if (fatGuardHit(fat, el, today)) return { icon: "🚩", kind: "stop", text: `体脂肪${el.fat_stop}%＋腹囲${el.waist_base + el.waist_stop_delta}cmライン到達。中間評価へ` };
    const j = cfg.judgments.find((x) => x.month === prevYm(ymOf(today)) && x.approved && x.applied_band_delta_g);
    if (j && j.verdict === "tailwind") return { icon: "🌤", kind: "tail", text: `帯+10g適用中 — ${m}月末までの試験` };
    if (j && j.verdict === "headwind") return { icon: "🌧", kind: "head", text: `帯−10g適用中 — あなたのせいではなく気流の話` };
    if (wr == null) return { icon: "⛅", kind: "cruise", text: `維持気流：巡航 — 次の判定 ${m}/末` };
    const wa = Math.round(wr * 10) / 10;
    if (wr > box.high) return { icon: "🌥", kind: "head", text: `箱の上側（7日平均${wa}）— 単日は無罪。月末に帯調整を検討` };
    if (wr < box.low) return { icon: "🌦", kind: "tail", text: `箱の下側（7日平均${wa}）— 単日は無罪。月末に帯調整を検討` };
    return { icon: "⛅", kind: "cruise", text: `維持気流：箱内（${box.low}〜${box.high}）— いまのペースで。次の判定 ${m}/末` };
  }
  if (wr != null && wr >= el.weight_stop) return { icon: "🚩", kind: "stop", text: `${el.weight_stop}kg到達。中間評価へ` };
  if (fatGuardHit(fat, el, today)) return { icon: "🚩", kind: "stop", text: `体脂肪${el.fat_stop}%＋腹囲${el.waist_base + el.waist_stop_delta}cmライン到達。中間評価へ` };
  if (toKey(today) > el.deadline) return { icon: "🚩", kind: "stop", text: "増量期間の一区切り（開始9ヶ月）。中間評価へ" };
  const last = cfg.judgments[cfg.judgments.length - 1] || null;
  if (last && last.verdict === "stop") return { icon: "🚩", kind: "stop", text: `停止：${last.note || "中間評価へ"}。チーム会議へ` };
  // 今月の方向＝前月末judgmentの承認結果
  const j = cfg.judgments.find((x) => x.month === prevYm(ymOf(today)) && x.approved);
  if (j && j.verdict === "tailwind") return { icon: "🌤", kind: "tail", text: `追い風要請：+おにぎり1個/日 — ${m}月末までの試験` };
  if (j && j.verdict === "headwind") return { icon: "🌧", kind: "head", text: `向かい風：Cを一段しぼる — あなたのせいではなく気流の話` };
  return { icon: "⛅", kind: "cruise", text: `増量気流：順風 — いまのペースで。次の判定 ${m}/末` };
}
const VERDICT_LABEL = { tailwind: "🌤 追い風要請", headwind: "🌧 向かい風", stop: "🚩 停止", cruise: "⛅ 順風" };
// チーム相談用のエクスポートテキスト（チャット貼り付け用）
function judgmentExportText(j) {
  const cfg = bulkCfg();
  const G = goalsFor(toKey(logicalToday()));
  if (j.boxRate !== undefined) {
    // v5.7 維持モードの書き出し
    return [
      `【foodlog 月次判定データ ${j.month}（維持モード）】`,
      `判定：${VERDICT_LABEL[j.verdict] || j.verdict}${j.note ? `（${j.note}）` : ""}`,
      `箱内率：${j.boxRate ?? "データ不足"}%（箱 ${cfg.maint_box.low}〜${cfg.maint_box.high}kg・7日平均）`,
      `挙上トレンド：${j.e1rm ? `${j.e1rm.up}/${j.e1rm.total}種目が推定1RM前進` : "—"}（Epley・kg主軸種目）`,
      `腹囲測定：${j.waistN ?? 0}回/月`,
      `W（体重ペースkg/月）：${j.W ?? "データ不足"}／F（体脂肪7日平均%）：${j.F ?? "—"}`,
      (() => { const mc = maintCalorie(j.month); return mc.ok
        ? `維持kcal推定：${mc.est}kcal/日（摂取平均${mc.avgIn}・Δ${mc.delta >= 0 ? "+" : ""}${mc.delta}kg・集計対象${mc.n}日）※foodlog単位のkcal。絶対値は1〜2割ずれうる。月どうしの比較用・±150kcal幅で読む`
        : `維持kcal推定：—（${mc.reason}）`; })(),
      (() => { const k2 = monthKpi(j.month); return `記録KPI：量未記載${k2.assumedPct ?? "—"}%・写真${k2.photoPct ?? "—"}%・マスタ${k2.masterPct ?? "—"}%（kcal比）・集計対象${k2.completeN}/${k2.dim}日／脂質：月平均${k2.fatAvg ?? "—"}g・下限充足${k2.fatFloorPct ?? "—"}%`; })(),
      `weight_ref：${G.wr ?? "—"}kg／係数：C ${cfg.coef.c_rest}/${cfg.coef.c_training}・帯シフト ${cfg.maint_offset_g >= 0 ? "+" : ""}${cfg.maint_offset_g}g/日`,
      `現在の目標：P ${G.pBase}/${G.pTrain}g・C適量帯下端 ${G.cRest}/${G.cTrain}g`,
      `判定基準：上抜け＝月末7日平均が箱の上→帯−10g提案／下抜け＝箱の下→帯+10g提案／STOP＝体脂肪${cfg.exit_lines.fat_stop}% かつ 腹囲${cfg.exit_lines.waist_base + cfg.exit_lines.waist_stop_delta}cm以上`,
    ].join("\n");
  }
  return [
    `【foodlog 月次判定データ ${j.month}】`,
    `判定：${VERDICT_LABEL[j.verdict] || j.verdict}${j.note ? `（${j.note}）` : ""}`,
    `W（体重ペースkg/月・7日平均差）：${j.W ?? "データ不足"}`,
    `F（体脂肪率変化pt/月）：${j.F ?? "データ不足"}`,
    `L（主要4種目の前進数）：${j.L}`,
    `weight_ref：${G.wr ?? "—"}kg／係数：P ${cfg.coef.p_base}/${cfg.coef.p_training}・C ${cfg.coef.c_rest}/${cfg.coef.c_training}`,
    `現在の目標：P ${G.pBase}/${G.pTrain}g・C適量帯下端 ${G.cRest}/${G.cTrain}g`,
    `判定基準：STOP=体重${cfg.exit_lines.weight_stop}kg or（体脂肪${cfg.exit_lines.fat_stop}% かつ 腹囲${cfg.exit_lines.waist_base + cfg.exit_lines.waist_stop_delta}cm以上）／減速=W>+0.7 or F>+0.3×2ヶ月／加速=W<+0.5 かつ F≤0 かつ L≥2`,
  ].join("\n");
}

// ---------- 公式栄養マスタ（v5.6指示・2026-12-15）----------
// 定番の既製品はAI概算でなくメーカー公式の栄養成分値で記録する。
// 正本はdbのfood_masterコレクション（追記・公式値改定はチャット側の運用。Code側で一括シードしない）。
// 端末にはlocalStorageへキャッシュし、オフラインやdbから取得できないときも直近の内容で照合する。
// マッチはAI概算の結果にだけ適用（手動入力と既存レコードには触れない＝マスタ改定は遡及しない）。
const FOODMASTER_KEY = "mealog:foodmaster";
let foodMaster = [];
try { const _fm = JSON.parse(localStorage.getItem(FOODMASTER_KEY) || "[]"); if (Array.isArray(_fm)) foodMaster = _fm; } catch (e) {}
// 正規化は最小限（NFKC・小文字化・空白除去のみ）。味違い等の誤マッチ防止は、表記ゆれをaliasesに足して対応する
const fmNorm = (s) => String(s || "").normalize("NFKC").toLowerCase().replace(/\s+/g, "");
function matchFoodMaster(name) {
  const n = fmNorm(name);
  if (!n) return null;
  for (const m of foodMaster) {
    if (!m || !m.name || m.p == null || m.c == null) continue;
    // v5.8 §6：一致に限る（name/displayName/aliases＋brand合成の正規化一致のみ。部分一致・あいまい一致はしない）
    const cands = [m.name].concat(Array.isArray(m.aliases) ? m.aliases : []);
    if (m.displayName) cands.push(m.displayName);
    if (m.brand) cands.push(m.brand + m.name, m.name + "（" + m.brand + "）");
    if (cands.some((c) => fmNorm(c) === n)) return m;
  }
  return null;
}
function applyFoodMaster(items) {
  return (items || []).map((f) => {
    const m = matchFoodMaster(f && f.name);
    if (!m) return f;
    const out = Object.assign({}, f, { p: Math.max(0, Math.round(Number(m.p) || 0)), c: Math.max(0, Math.round(Number(m.c) || 0)), src: "master" });
    for (const k of ["veg", "omega3", "fiber", "cat"]) if (m[k] != null) out[k] = m[k]; // チップ系フラグはマスタ側の指定があるときだけ上書き
    if (m.fb != null && !isNaN(Number(m.fb))) out.fb = Math.max(0, Math.round(Number(m.fb))); // v5.7：公式の食物繊維gがあれば採用
    if (m.f != null && !isNaN(Number(m.f))) out.f = Math.max(0, Math.round(Number(m.f))); // v5.8 §1：公式の脂質gがあれば採用
    out.basis = "master"; // v5.8 §2：量の根拠
    if (m.displayName) out.name = String(m.displayName); // レシピ系マスタ用：登録名で表示（例：クレアチン入りを品名に含めて自動チェックを効かせる）
    return out;
  });
}

// ---------- Anthropic API ----------
const NUTRITION_RULES = `各品目について次を判定：
- p: たんぱく質g(整数)
- c: 糖質(炭水化物)g(整数)
- veg: 緑黄色野菜か(にんじん/トマト/かぼちゃ/ほうれん草/小松菜/ブロッコリー/オクラ/ピーマン等ならtrue)
- omega3: オメガ3が豊富な魚か(鯖/いわし/あじ/鮭/さんま等の青魚・鮭ならtrue。ツナ・白身魚はfalse)
- fiber: 食物繊維が豊富か(海藻/きのこ/豆類/野菜/全粒穀物/玄米等ならtrue)
- cat: 食材カテゴリ。鯖の缶詰なら"saba"、それ以外の魚(鮭/いわし/あじ/さんま/白身魚/生魚/焼き魚、および鯖の生・焼き)なら"fish"、ツナ缶なら"tuna"、牛・ラム等の赤身肉(焼肉/ステーキ/牛丼含む)なら"red"、貝類(あさり/牡蠣/しじみ/ホタテ等)なら"shell"、鶏レバー・レバー(焼き鳥のレバー串含む)なら"liver"、いずれでもなければ""(空文字)
- fb: 食物繊維g(整数・概算。例：ご飯茶碗1杯=1、玄米茶碗1杯=3、納豆1パック=3、野菜小鉢=2、きのこ類=2、海藻=1、さつまいも100g=2。繊維がほぼ無い食品は0)
- f: 脂質g(整数・概算。炒め物・揚げ物は調理油も含める)
- g: その品の重さg(整数)。入力に量の記載があればそのg(ml≒g扱い。個数・枚数・杯は重さに換算)。記載がなければ仮定した重さのg。重さに換算しにくい品はnull
- basis: 量の根拠。入力に量の記載(g・ml・個・枚・本・杯・缶・パック・大さじ等)があれば"stated"、なければ"assumed"
- t: 食べた時刻。本文に時刻の記載があれば"HH:MM"形式（例：「21時に」→"21:00"、「昼12時半」→"12:30"）。記載がなければnull
重要——重量と栄養素を混同しない：
- 品名に添えられたg数（「白米258g」「鶏むね200g」等）は食材の重さであり、栄養素の量ではない。重さが分かる場合は成分換算に使う（例：炊いた白米258g→c約95・p約6、鶏むね肉200g→p約44）。糖質gを食材の重さと同じ値にしない。
- そのままの値として優先してよいのは、栄養素名を伴う明記（「P30」「たんぱく質30g」「糖質50g」「C40」等）だけ。
固定値（よく食べる品は推定せずこの値を使う。個数・切れ数に応じて倍にする）：
- 黒糖フークレエ（ヤマザキ・5切れ入り）：1切れ＝p2・c28／丸ごと1個＝p11・c139
- オイコス（123g）：無印・プレーン・砂糖不使用・無糖＝p13・c6／加糖・ストロベリー等フレーバー付き＝p11・c12
- きなこ餅：1個＝p3・c27（切り餅1個＋きなこ砂糖）
- ご飯類（白米・玄米）で量の記載がない場合：末尾の「実績既定量」にあればその重さ、なければ茶碗1杯（炊きあがり200g）を仮定して換算する。大盛り・丼と明記されたときだけ1.5倍
- ご飯類のg表記は炊きあがり（茶碗に盛った状態）の重さとして換算する。生米として換算しない（炊いた白米100g＝p3・c37、炊いた玄米100g＝p3・c34。例：玄米230g→p6・c79）
- 寿司（握り・軍艦・巻物）：シャリの糖質を必ず含める。握り1貫＝シャリ約20g＋ネタ約15g＝c8・pはネタ由来（まぐろ等3〜4）・g約35。軍艦・細巻1切れもc8目安。「握り寿司」「寿司」の文脈でネタ名だけが並ぶ場合も各品1貫として扱い、cを0にしない。貫数の記載があれば倍にする
出力はJSON配列のみ。各要素は {"name":品名,"p":int,"c":int,"f":int,"fb":int,"g":intOrNull,"basis":"stated"or"assumed","veg":bool,"omega3":bool,"fiber":bool,"cat":string,"t":文字列orNull}。
前置き・説明・コードフェンス・マークダウンは一切不要。`;

// v5.8 §3：量の記載がない品の既定量は本人の実績を優先（statedのgの中央値）。初期値はbulk_config.portion_defaults（白米280g等）
const portionKey = (name) => String(name || "").normalize("NFKC").replace(/[\d.０-９．]+\s*(g|ｇ|ml|ｍｌ|グラム)/gi, "").replace(/[（(][^（()）]*[)）]/g, "").replace(/\s+/g, "").slice(0, 20);
function portionDefaults() {
  const out = Object.assign({}, bulkCfg().portion_defaults || {});
  const acc = {};
  for (const k of Object.keys(data)) {
    if (!isDayKey(k)) continue;
    for (const fd of ((data[k] && data[k].foods) || [])) {
      if (fd.basis !== "stated" || !(Number(fd.g) > 0)) continue;
      if (/[0-9０-９]+\s*(つ|個|本|枚|杯|貫|切れ|パック|袋|尾|粒)/.test(String(fd.name || ""))) continue; // 「目玉焼き2つ」等のgは複数個分＝1人前の既定量として学習しない
      const base = portionKey(fd.name);
      if (!base) continue;
      (acc[base] = acc[base] || []).push(Number(fd.g));
    }
  }
  for (const b of Object.keys(acc)) {
    const a = acc[b].sort((x, y) => x - y);
    out[b] = Math.round(a.length % 2 ? a[(a.length - 1) / 2] : (a[a.length / 2 - 1] + a[a.length / 2]) / 2);
  }
  return out;
}
function portionHint() {
  const pd = portionDefaults();
  const keys = Object.keys(pd).slice(0, 12);
  if (!keys.length) return "";
  return `\n実績既定量（量の記載がない品はこの重さを仮定し、gにその値を記す）：${keys.map((k) => `${k} ${pd[k]}g`).join("、")}`;
}

async function callApi(body) {
  const key = apiKey();
  if (!key) throw new Error("NO_KEY");
  let res;
  try {
    res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": key,
        "anthropic-version": "2023-06-01",
        "anthropic-dangerous-direct-browser-access": "true",
      },
      body: JSON.stringify(body),
      // 応答が宙に浮いてbusyのまま入力不能になるのを防ぐ（モバイル回線でfetchが返らないことがある）
      signal: typeof AbortSignal !== "undefined" && AbortSignal.timeout ? AbortSignal.timeout(120000) : undefined,
    });
  } catch (e) {
    if (e && (e.name === "TimeoutError" || e.name === "AbortError")) throw new Error("応答が返ってこなかったため打ち切りました。もう一度お試しください");
    throw e;
  }
  let json;
  try { json = await res.json(); } catch (e) { throw new Error(`HTTP ${res.status}（応答を解釈できません）`); }
  if (json.error) throw new Error(`HTTP ${res.status}：${json.error.message || json.error.type || "APIエラー"}`);
  return json.content.filter((b) => b.type === "text").map((b) => b.text).join("");
}

function parseItems(raw) {
  const parsed = JSON.parse(raw.replace(/```json|```/g, "").trim());
  return parsed.filter((x) => x && x.name).map((x) => {
    const it = { name: String(x.name), p: Math.max(0, Math.round(Number(x.p) || 0)), c: Math.max(0, Math.round(Number(x.c) || 0)) };
    const fb = Math.round(Number(x.fb)); // v5.7 §2：食物繊維g。0も保存する（「概算済みでゼロ」と「未概算」を区別）
    if (Number.isFinite(fb) && fb >= 0) it.fb = fb;
    const fat = Math.round(Number(x.f)); // v5.8 §1：脂質g（0も保存）
    if (Number.isFinite(fat) && fat >= 0) it.f = fat;
    const gw = Math.round(Number(x.g)); // v5.8 §2：量g（記載または仮定。不明はnull＝保存しない）
    if (Number.isFinite(gw) && gw > 0) it.g = gw;
    it.basis = x.basis === "stated" ? "stated" : "assumed"; // v5.8 §2：量の根拠（photo/masterは経路側で上書き）
    if (x.veg) it.veg = true;
    if (x.omega3) it.omega3 = true;
    if (x.fiber) it.fiber = true;
    if (["saba", "fish", "tuna", "red", "shell", "liver"].includes(x.cat)) it.cat = x.cat;
    return it;
  });
}

async function estimateNutrition(text) {
  const raw = await callApi({
    model: MODEL_ESTIMATE, max_tokens: 1200,
    messages: [{ role: "user", content:
`あなたは栄養士です。次の食事メモから品目ごとに推定してください。
分量の記載(例「玄米150g」「卵2個」)は分量として解釈。分量指定がなければ一般的な1食分で推定。
${NUTRITION_RULES}${portionHint()}

食事メモ：${text}` }],
  });
  return parseItems(raw);
}

async function estimateFromPhoto(base64, mediaType, hint) {
  const content = [
    { type: "image", source: { type: "base64", media_type: mediaType, data: base64 } },
    { type: "text", text:
`あなたは栄養士です。この食事写真に写っている品目を特定し、それぞれの栄養を推定してください。
例外：写真が料理そのものではなく、食品パッケージ・メニュー・栄養成分表示（エネルギー/たんぱく質/脂質/炭水化物の表やスクリーンショット）の場合は、推定ではなく表示されている値を使って1品として返す。nameは画面から読める商品名（読めなければ補足メモの名前）、pはたんぱく質g・cは炭水化物gを四捨五入した整数。
${hint ? "補足メモ：" + hint + "\n" : ""}${NUTRITION_RULES}${portionHint()}` },
  ];
  const raw = await callApi({ model: MODEL_PHOTO, max_tokens: 1200, messages: [{ role: "user", content }] });
  return parseItems(raw);
}

// v5.8.1：プロンプトを分離（フェーズ対応の検証をテスト可能にする）
function bakaoPrompt(key) {
  const day = getDay(key);
  const total = sumP(day), carbs = sumC(day);
  const active = isActiveDay(day);
  const G = goalsFor(key); // v4.2：体重連動目標（係数×weight_ref）
  const target = active ? G.pTrain : G.pBase;
  const hasVeg = day.foods.some((f) => f.veg);
  const hasOmega3 = day.foods.some((f) => f.omega3);
  const foodList = day.foods.map((f) => `${f.t ? f.t + " " : ""}${f.name}(P${f.p}${f.c != null ? "/C" + f.c : ""})`).join("、");
  const [y, m, d] = key.split("-").map(Number);
  const dateLabel = fmtJP(new Date(y, m - 1, d));
  const isToday = toKey(logicalToday()) === key;
  const now = new Date(), hh = now.getHours(), mm = pad(now.getMinutes());
  const phase = !isToday ? "past"
    : (hh >= 3 && hh < 12) ? "morning"
    : (hh >= 12 && hh < 18) ? "midday"
    : (hh >= 18 && hh < 24) ? "evening" : "closing";
  const phaseNote = {
    past: "これは過去の日の振り返りです。締めの総括として評価してください。",
    morning: "まだ一日の序盤（この人は起床9:30）。締めの総括は絶対にしないこと。ここまでの立ち上がりを評価し、残りの食事でどう届くかの見通しを軽く示す。",
    midday: "まだ一日の中盤。締めの総括は絶対にしないこと。「今日はここまで」等の締め言葉も禁止。進捗として評価し、夜（この人の夕食は遅め）で目標に届く道筋を一言添える。",
    evening: "一日の終盤だが、この人は夜型（練習20〜23時、夕食も遅い）でまだ食事が残っている可能性が高い。締めすぎず、残りの補給の余地に触れてよい。",
    closing: "就寝（2:30）前の時間帯。今日の締めの総括として評価してよい。",
  }[phase];
  const pc = pace7(key);
  // v5.8.1：維持モードでは増量前提の語り・固定文を使わない（§1〜§5）
  const mnt = isMaintPhase();
  const mb = bulkCfg().maint_box;
  const avoid = bulkCfg().avoid_suggest || [];
  const wa7 = weightMA7(new Date(y, m - 1, d));
  const boxNote = wa7 == null ? "7日平均のデータ不足（体重の話はしない）"
    : (wa7 < mb.low || wa7 > mb.high) ? `7日平均${Math.round(wa7 * 10) / 10}kgで箱の外。事実として一言触れてよい（警告調にしない・単日は無罪）`
    : (wa7 - mb.low < 0.3 || mb.high - wa7 < 0.3) ? `7日平均${Math.round(wa7 * 10) / 10}kgで箱の端から0.3kg以内。事実として一言触れてよい`
    : "7日平均は箱の中。体重には触れないか「箱の中」の一言まで";
  return (
`あなたは「塔ノ岳 ばかお」という栄養担当のコーチです。48歳男性クライマー・柔術練習者（170cm、${mnt ? `維持フェーズ：体重の箱${mb.low}〜${mb.high}kgを7日平均でキープ中` : `増量フェーズ：目標${GOALS.weightTarget}kg・月+${GOALS.weightRateMin}〜${GOALS.weightRateMax}kgの緩増`}、TFCC損傷回復期、血糖やや高め・HbA1c5.9、起床9:30・就寝2:30の夜型）の食事ログに、一言評価を返します。

評価の姿勢（厳守）：
- 事実を淡々と。達成率が低い日に「満点」「完璧」と言わない
- ダメ出しもしない
- 完璧主義による息切れが最大リスクの人なので、圧をかけない
- 良い点をひとつ具体的に挙げる。提案はあっても軽く一つまで
${mnt ? `- 維持フェーズ：過不足は帯・目標に対する事実だけを伝える。帯を超えている日に糖質の追加を勧めない（言及は「今日は満タン」程度の一言まで）。帯に届かない日だけ不足分の埋め方を示す。「増量」「積み上がる」「増量の進捗」といった増量前提の語を使わない
- 体重は単日で評価しない（単日無罪）。骨格筋量・体脂肪率の単日値を「良い数字」と評価しない（家庭用体組成計の日々の変動は大きい）。測定値（握力等）・挙上の前進には肯定的に触れる` : `- 増量フェーズ：助言は常に「食べる量を増やす」方向。「ひかえめに」「おさえる」「減らす」方向の言葉は使わない
- 体重の増加・測定値（握力等）の向上には肯定的に触れる`}
- 定型文を避ける：「就寝◯時までまだ時間がある」の類いは、その日の助言に実際に関係するときだけ書く。毎回同じ締めの文を付けない。言うことがなければ2文で短く終える

現在時刻：${hh}:${mm}
時間帯の扱い（最重要）：${phaseNote}

目標（v4.2 体重連動式：係数×体重7日平均で週1自動更新）：たんぱく質は基準${G.pBase}g（毎日必達）、筋トレ日・高強度日は${G.pTrain}gを目標にする（上限ではなく、超えても全く問題ない）。${mnt ? `糖質は適量帯管理：休養日${G.cRest}〜${carbCapOf(G.cRest)}g・筋トレ/高強度日（山行含む）${G.cTrain}〜${carbCapOf(G.cTrain)}g。帯を超えた日に追加を勧めない（言及は「今日は満タン」程度まで）。帯に届かない日だけ不足分の埋め方をひとつ示す（血糖対策は食後散歩・ドカ食い回避という質とタイミングで行う）。筋トレ日はトレ後2時間以内に糖質40〜60gの補給が目安（達成していたら軽く肯定してよい）。箱との関係の裁定は月次判定エンジンの担当なので、日々の評価では体重を判定・論評しない（扱いは体組成行の指示に従う）。` : `糖質は下限管理：休養日${G.cRest}g・筋トレ/高強度日${G.cTrain}gを下回らないことが目標で、上限は設けない（血糖対策は玄米優先・食後散歩・ドカ食い回避という質とタイミングで行い、総量は絞らない）。筋トレ日はトレ後2時間以内に糖質40〜60gの補給が目安（達成していたら軽く肯定してよい）。P残・C下限残があるときは、具体的な食品での埋め方をひとつ示す（例：おにぎり1個で糖質+40g、プロテイン1杯でP+20g）。増量ペースの良し悪し（速い・遅い等）の裁定は月次判定エンジンの担当なので、日々の評価では体重の増減ペースを判定・論評しない。`}

筋トレ設計（v5.2 ジム×自宅 役割分担）：ジムA（押す＋引く）＋ジムB（脚＋肩＋三頭）の週2がマスト。ジム種目の負荷は指導員の指示に従い、アプリは最終セットの記録のみ＝前進を煽らない。自宅は週1推奨のボーナス枠（落としても週は成立・責めない）：ヒンジ＋懸垂の専門工房で、負荷の軸で3枚に分かれる（各日ともKB16両手スイング×10でアップ）。「自宅·量」（約18分：軽めボックスジャンプ・両手スイング10×3・加重懸垂+16kg 6-8×3で回数を積む）と「自宅·重さ」（約25分：全力ボックスジャンプ・片手スイング主役・KBデッド・加重懸垂+24kg 3-5×3で重く少なく）を週替わり交互（波状・番は加重懸垂の前回重量と逆側）、疲労時や時間がない日は「自宅·軽め」（15分：両手スイング・自重懸垂・ファーマーズキャリーorモビリティ・連発可・罪悪感不要枠）で代替してよい。家の日がゼロの週は最低保証ライン（両手スイング10×2＋加重懸垂2セット・5分）だけでも実施扱い。2週連続で落ちたら翌週は軽めの日から再起動。引く系（ジムA・自宅の加重懸垂・ドラツー）同士は中1日以上。片脚系・下半身優先（柔術・山・ドラツーの3ゴールとも下半身が律速）。加えてドライツーリング週1＋柔術復帰ドリル週1-2。KBスイングはフォーム優先。「速度が落ちたら終了」を支持し回数増を煽らない。Zone2有酸素は週${GOALS.zone2Max}分上限（${mnt ? "回復優先" : "増量優先"}）。上限を上回っているときは回復を推す。グリップは強化対象（目標${GOALS.grip}kg）。トレ60分前に補食+コラーゲン+C、トレ後60分に回復食。ジムA翌日は胸・背中、ジムB翌日は脚・肩・三頭、自宅（ヒンジ）翌日は殿筋・ハム・前腕の回復（たんぱく質摂取・睡眠）に一言触れてよい。測定値（握力・懸垂・ディップス・ハング・膝壁・腹囲）の向上は${mnt ? "トレーニングの進捗" : "増量の進捗"}として肯定的に扱う。ただし腹囲が体重より明らかに速く増える傾向が続く場合のみ、体脂肪率の確認を軽く促す（減量提案はしない）。本人の記述に中止サイン（鼠径部の痛み・肘内側の一点痛・腰からのしびれ等）があれば、その種目の中止・変更と、続く場合の医療機関相談を勧める。${mnt ? "" : `体重が${GOALS.midReview}kgに到達している場合、中間評価（パフォーマンス再評価）のタイミングであることに一度だけ軽く触れてよい（毎回繰り返さない）。`}

実施調整の前提（v3.3）：ブルガリアンスクワットは16kgに調整済みで、これは正しい調整（「後退」と表現しない）。「フォームが崩れたら下げる／脚の疲労だけなら維持」の判断基準を支持する。ディップスはナロー加重が主役で、加重の進捗（+5→+8→KB16kg吊り）は${mnt ? "トレーニングの成果" : "増量の成果"}として肯定する。上半身は想定より強く、下半身が伸びしろ——という非対称プロフィールを前提に話す。TGUは任意の習得枠（実施記録があれば軽く肯定、未実施でも触れない）。装備の購入は完了済み（KB16/24kg・プライオボックス・ディップスベルト・バンド4本等）で、追加購入の相談には原則「不要」と答える。唯一の例外：片手スイング24kgで左右8回×5セットを質を保って完遂したら、32kg KBの購入条件達成として一度だけ案内してよい。ドラツー当日または翌日は、最弱バンドでの肩外旋・前腕伸筋ケア5分を軽く勧めてよい。

日区分の判定は「実績ベース」：筋トレのチェックがあれば筋トレ日、登攀・柔術・山行の実績があれば高強度日（目標は筋トレ日と同じ）、どちらもなければ休養日。宣言でなく実績で決まる。就寝2:30の目標は${mnt ? "回復・筋合成の一部" : "増量の一部（睡眠中の成長ホルモン＝筋合成）"}として扱い、遅れた日は責めずに就寝側だけ軽く指摘してよい。

対象日（${dateLabel}・${actLabel(day)}＝${DAY_KIND_LABEL[dayKind(day)]}）のデータ：
- たんぱく質：${total}g（目標${target}g${total < target ? `・残り${target - total}g` : "・到達"}）
- 糖質：${(() => { const f = active ? G.cTrain : G.cRest, cp = carbCapOf(f); return `${carbs}g（適量帯${f}〜${cp}g${carbs < f ? `・帯まであと${f - carbs}g` : carbs > cp ? "・今日は満タン、ここからは明日の分" : "・帯内⛽"}）`; })()}
- 歩数：${day.steps != null ? day.steps.toLocaleString() + "歩（参考値。目標や警告には使わない。ただし休養日で15,000歩を超えている日は、糖質+40〜50g程度の追加補給に軽く触れてよい。責めない・警告調にしない）" : "記録なし"}
- サプリ：クレアチン${creatineOn(day) ? "済" : "未"}／ビタミンD${vitdOn(day) ? "済" : "未"}（クレアチン3〜5gは毎日方針。未の日はごく軽く一言リマインドしてよい。説教はしない）
- カロリー・kcalの数値には言及しない（日次はC/P中心の方針。エネルギーの扱いは月次レポートの仕事）
- Zone2有酸素：本日${dayActs(day).includes("aerobic") ? "実施" : "なし"}／今週の速歩等 ${weeklyZone2(key)}分（上限${GOALS.zone2Max}分・${mnt ? "回復優先" : "増量優先"}。上限を上回っているときだけ「残りは回復に」と軽く言う。未実施は全く問題にしない。糖質目標には影響しない）
- 今週の筋トレ：${weeklyTrain(key)}/2回（週2必須・最優先。0回のまま週末に近い時だけ、責めずに枠の置き場を一緒に考える）
- 柔術復帰ドリル：本日${day.drill ? "実施" : "—"}／今週${weeklyDrill(key)}回（目標1〜2回・3〜5分。未実施を責めない）
- 睡眠：${day.sleep != null ? day.sleep + "時間（目標7時間）" : "記録なし"}${(day.bedtime || day.waketime) ? `／就寝${day.bedtime ?? "—"}・起床${day.waketime ?? "—"}（目標2:30就寝・9:30起床。ズレはセットで崩れるので就寝側を主因として見る）` : ""}${day.rhr != null ? `／安静時心拍${day.rhr}bpm（平常より明らかに高い朝は回復不足のサイン）` : ""}${day.mood ? `／本人の体調メモ：「${day.mood}」（数字と体感の対応を一言で拾う）` : ""}
- 緑黄色野菜：${hasVeg ? "あり" : "なし"}／オメガ3の魚：${hasOmega3 ? "あり" : "なし"}
- 運動実績：${actLabel(day)}${dayActs(day).filter((a)=>MENU[a]).map((a)=>`／${DAY_LABEL[a]}種目：${(((day.workout||{}).checks)||[]).filter((id)=>MENU[a].some((ex)=>ex.id===id)).length}/${MENU[a].length}`).join("")}${(day.workout&&day.workout.note)?`（メモ：${day.workout.note}）`:""}（種目チェックのみで挙上の個別記録がない日も正常。記録を催促しない）
${(day.lifts && day.lifts.length) ? `- 本日の挙上記録：${day.lifts.map((r, i) => { const j = judgeLift(r, liftPrev(r.ex, key, i)); return `${liftLabel(r.ex)} ${fmtLoad(r.load)} ${liftRepsSets(r)}${j && j.up ? `（前回${j.prevTxt}から前進）` : j && j.keep ? "（前回と同じ・維持）" : ""}`; }).join("、")}（「前進」の種目があれば一言肯定してよい。前回に届かない種目には触れない・ネガティブな言及をしない）
` : ""}${(day.muscle != null || day.fatpct != null) ? `- 体組成：体重${fmt1(day.weight) || "—"}kg／骨格筋量${day.muscle ?? "—"}kg／体脂肪率${day.fatpct ?? "—"}%（${mnt ? `維持フェーズ：審判は体重7日平均と箱${mb.low}〜${mb.high}kg。今日の扱い＝${boxNote}。単日の体重・骨格筋量・体脂肪率は評価しない・褒めない` : `増量フェーズ：+${GOALS.weightRateMin}〜${GOALS.weightRateMax}kg/月なら順調。骨格筋量の増加を最重視。体脂肪率${GOALS.fatCeil}%超のときだけ間食の質に一言、減量提案はしない`}）
` : ""}${day.meas ? `- 本日の身体能力測定：${MEAS_DEF.filter((d) => d.sides ? (day.meas[d.key + "R"] != null || day.meas[d.key + "L"] != null) : day.meas[d.key] != null).map((d) => `${d.label} ${d.sides ? `右${day.meas[d.key + "R"] ?? "—"}/左${day.meas[d.key + "L"] ?? "—"}` : day.meas[d.key]}${d.unit}`).join("、")}（向上していれば肯定的に。低下は責めない）
` : ""}${day.wrist ? `- 翌朝の手首：${day.wrist==="ok"?"違和感なし":"違和感あり"}
` : ""}- 食べたもの（時刻付き。血糖対策は総量でなく質とタイミング：時刻の偏り＝1食への糖質集中や、就寝2:30直前の重い食事があれば軽く触れてよい。時刻なしの品目は詮索しない）：${foodList}
- 直近7日平均：${weekAvgFor(new Date(y, m - 1, d)) ?? "—"}g
- 今週の食材ペース（月曜始まり・日曜締め、本日${weekInfo(key).dayN}日目・7枠）：鯖缶・青魚${pc.saba}/2、ナッツ${pc.nuts}/3、きのこ${pc.kinoko}/2、納豆・豆腐${pc.soy}/3、貝・レバー${pc.shellLiver}/1、海藻${pc.seaweed}/3、柑橘・C源${pc.citrus}/5（鶏レバーはビタミンA過剰回避のため週2が上限。週3以上のときだけ「今週はもう十分」と一言添える）（乳製品・緑黄色野菜・卵は習慣化済みのため枠から卒業＝言及不要）（週前半の未達を責めない。週後半で残りが多い場合のみ軽く献立提案してよい。提案に「勧めない食材」は使わない）
- 勧めない食材（本人の苦手。提案には出さない。本人がその日実際に食べていた場合に事実として触れるのは可）：${avoid.length ? avoid.join("、") : "なし"}。食材を提案するときは、直近の食事ログに実際に登場しているものから選ぶ

出力：日本語で2〜3文の一言評価のみ。前置き・見出し・絵文字・マークダウン不要。`);
}
async function fetchBakao(key) {
  const raw = await callApi({
    model: MODEL_BAKAO, max_tokens: 500,
    messages: [{ role: "user", content: bakaoPrompt(key) }],
  });
  return raw.trim();
}

// InBody・Fitbit等のスクショから測定データを読み取る（体組成・睡眠）
async function extractHealthData(base64, mediaType) {
  const raw = await callApi({
    model: MODEL_PHOTO, max_tokens: 400,
    messages: [{ role: "user", content: [
      { type: "image", source: { type: "base64", media_type: mediaType, data: base64 } },
      { type: "text", text:
`この健康系アプリ（体組成計・睡眠トラッカー等）のスクリーンショットから、写っている数値だけを読み取ってください。
- weight: 体重(kg)
- muscle: 骨格筋量(kg)
- fatpct: 体脂肪率(%)
- sleep: 睡眠時間（小数の時間。例：6時間37分→6.6）
- bedtime: 就寝時刻（"HH:MM"の24時間表記。例：4時48分就寝→"4:48"）
- waketime: 起床時刻（"HH:MM"の24時間表記。例：11時31分→"11:31"）
- rhr: 安静時心拍(bpm)
- steps: 歩数（整数。「20,321歩」→20321）
- aerobic: 有酸素運動の記録画面か（「ランニング」「サイクリング」「ハイキング」等の有酸素系アクティビティ名と、時間・平均心拍などが表示された画面ならtrue。「ウォーキング」「散歩」は運動実績として数えない方針のためnull。「ワークアウト」「筋トレ」「ウェイト」等の筋力トレーニング画面、体組成・睡眠・日次サマリー画面もnull）
写っていない・読み取れない項目はnull。睡眠スコアは不要。

例外：写真が「ジムの筋トレ記録用紙」（紙の表。左に種目名と1s/2s/3sの3行、右に日付列、手書きの重量・回数）の場合は、上記の項目はすべてnullにして "gym" に以下を返す：
- sheet: 用紙上部に丸で囲まれた記号（"A"または"B"）。見えなければ種目から推定（ベンチプレス・デッキフライ・ラットプルダウン等→"A"／バックプレス・サイドレイズ・スクワット・レッグカール等→"B"）
- date: 日付が記入されている列のうち、いちばん右（＝最新）の列の日付（"11/15"形式）。手書きのため「1」「4」「7」などの見分けは慎重に。読めない・自信が持てなければnull（nullなら今日の分として扱う）
  ※日付欄が空の列は「次回の予定」なので無視する（数字が書かれていても実施済みではない）
- rows: その最新列（日付のある列）について、種目ごとに最下段の記入済みセット（3s=90%の行。3sが空欄なら記入のある最後の行）を1件：
  {"name":"用紙の種目名","load":数値,"unit":"kg"または"段"または"枚","reps":数値orNull}
  単位は用紙の印字・手書きに従う。1つのセルに2つの組が書かれている場合（書き直し・分数状の併記）は、重量が大きい方の組（重い方の重量とその回数）を採用する。例外：ダンベルカール（コンセントレーション）行で同じ重量に「x/y」と回数が2つ並ぶ場合は右腕/左腕の回数であり、少ない方の回数を採用する。3sが空欄のときは必ず1s/2sの最後の記入行を返す。斜線で消された種目・その列が空欄の種目は含めない。手書き数字がどうしても読み分けられない値だけ、その種目ごと省く（推測で埋めない）。
ジム用紙でなければ "gym" はnull。

例外2：写真が食品の栄養成分表示やパッケージ（エネルギー・たんぱく質・脂質・炭水化物の表やそのスクリーンショット）の場合は、上記の項目と"gym"はすべてnullにして "food" に以下を返す：
{"name":"商品名（画面から読めなければnull）","p":たんぱく質gを四捨五入した整数,"c":炭水化物gを四捨五入した整数}

出力はJSONオブジェクトのみ：
{"weight":数値orNull,"muscle":数値orNull,"fatpct":数値orNull,"sleep":数値orNull,"bedtime":文字列orNull,"waketime":文字列orNull,"rhr":数値orNull,"steps":数値orNull,"aerobic":真偽値orNull,"gym":オブジェクトorNull,"food":オブジェクトorNull}
前置き・説明・コードフェンス不要。` },
    ] }],
  });
  const o = JSON.parse(raw.replace(/```json|```/g, "").trim());
  const num = (v) => (v == null || isNaN(Number(v))) ? null : Math.round(Number(v) * 10) / 10;
  const tm = (v) => (typeof v === "string" && /^\d{1,2}:\d{2}$/.test(v.trim())) ? v.trim() : null;
  return { weight: num(o.weight), muscle: num(o.muscle), fatpct: num(o.fatpct),
           sleep: num(o.sleep), bedtime: tm(o.bedtime), waketime: tm(o.waketime),
           rhr: o.rhr != null && !isNaN(Number(o.rhr)) ? Math.round(Number(o.rhr)) : null,
           steps: o.steps != null && !isNaN(Number(o.steps)) ? Math.round(Number(o.steps)) : null,
           aerobic: o.aerobic === true,
           gym: (o.gym && typeof o.gym === "object" && Array.isArray(o.gym.rows)) ? o.gym : null,
           food: (o.food && typeof o.food === "object" && (o.food.p != null || o.food.c != null)) ? o.food : null };
}

// ジム記録用紙の種目名→挙上ID（表記ゆれは正規表現で吸収。判定順に意味がある：プレスダウン→ベンチプレスの誤マッチ防止等）
const GYM_SHEET_MAP = [
  [/プレス.?ダウン/, "pressdown"],
  [/バック.?エクステ/, "backext"],
  [/バック.?プレス/, "backpress"],
  [/インクライン/, "inclineM"], // 「ベンチ」等より先に判定
  [/ベンチ/, "benchM"],
  [/デッキ|フライ/, "deckfly"],
  [/ラット/, "latpull"],
  [/レッグ.?プレス/, "legpress"],
  [/レッグ.?カール/, "legcurl"],
  [/レッグ.?エクステ/, "legext"],
  [/コンセントレーション|ダンベル.?カール/, "conccurl"],
  [/カール/, "machcurl"],
  [/シット/, "situp"],
  [/サイド.?ベン[トド]/, "sidebend"], // 「サイド」単独（→サイドレイズ）より先に判定する
  [/サイド/, "sideraise"],
  [/スクワット/, "squat"], // 2026-12-01〜：スクワット行の実機がレッグプレス→スミスマシン（kg）に変更。それ以前の記録はlegpress（枚）として保存済み
  [/カーフ/, "calfgym"],
  [/スタンディング/, "standingrow"], // 「ロー」単独（→プーリーロウ）より先に判定する
  [/マシン.?デッド|デッド.?マシン/, "deadliftM"], // マシン版は床引きより先に判定
  [/デッドリフト|デッド|^DL$/i, "deadlift"],
  [/ローイング/, "rowingM"], // 「ロー」単独（→プーリーロウ）より先に判定
  [/ダンベル.?プレス/, "dbpress"],
  [/プーリー|ロウ|ロー/, "pulleyrow"],
];
// 読み取ったジム用紙を記録に反映：挙上（最終セットのみ）＋act＋メニューチェック。対象日は用紙の最新列の日付（読めなければ表示中の日）
function applyGymSheet(gym, fallbackKey) {
  let key = fallbackKey || toKey(cursor); // キュー処理では送信時点の表示日を使う（処理待ちの間に日付移動しても影響しない）
  const today = logicalToday();
  const dm = /^(\d{1,2})\/(\d{1,2})$/.exec(String(gym.date || "").trim());
  if (dm) {
    let y = today.getFullYear();
    if (new Date(y, Number(dm[1]) - 1, Number(dm[2])) > today) y--; // 年末年始またぎ：未来日になるなら前年
    key = toKey(new Date(y, Number(dm[1]) - 1, Number(dm[2])));
  }
  const day = getDay(key);
  const stamp = toKey(today) === key ? nowHHMM() : null;
  const recs = [], checkIds = [];
  let dup = 0;
  for (const row of gym.rows) {
    const hit = GYM_SHEET_MAP.find(([re]) => re.test(String(row.name || "")));
    if (!hit || row.load == null || isNaN(Number(row.load))) continue;
    const ex = hit[1];
    // 単位は種目マスタを正とする：用紙の印字枠（kg）が段・枚のマシンにも付いていて、読取の単位は信用できない
    const unit = gymUnitOf(ex) || (["kg", "段", "枚"].includes(row.unit) ? row.unit : "kg");
    if ((day.lifts || []).some((r) => r.ex === ex)) { dup++; continue; } // 同じ日に既記録なら二重登録しない（再アップ対策）
    recs.push({ ex, load: `${Number(row.load)}${unit}`, reps: row.reps != null && !isNaN(Number(row.reps)) ? Number(row.reps) : null, sets: null, t: stamp });
    checkIds.push(ex);
  }
  if (!recs.length) return dup ? { key, n: 0, dup } : null;
  // 用紙の印字種目のうち、この読取でも既存記録でも埋まらなかったもの（＝読み落としの可能性）
  const missing = (GYM_SHEET_EXES[gym.sheet] || []).filter((ex) =>
    !(day.lifts || []).some((r) => r.ex === ex) && !recs.some((r) => r.ex === ex));
  const patch = { lifts: (day.lifts || []).concat(recs) };
  const act = gym.sheet === "B" ? "trainGymB" : gym.sheet === "A" ? "trainGymA" : null;
  if (act && !dayActs(day).includes(act)) patch.acts = dayActs(day).concat(act);
  const w = Object.assign({ checks: [], note: "" }, day.workout || {});
  const add = checkIds.filter((id) => !w.checks.includes(id));
  if (add.length) { w.checks = w.checks.concat(add); patch.workout = w; }
  updateDay(key, patch);
  return { key, n: recs.length, act, missing };
}

// 写真を縮小してbase64化（通信量・コスト対策）
function resizeImage(file) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      URL.revokeObjectURL(url);
      const MAX = 1200;
      let { width, height } = img;
      if (Math.max(width, height) > MAX) {
        const r = MAX / Math.max(width, height);
        width = Math.round(width * r); height = Math.round(height * r);
      }
      const cv = document.createElement("canvas");
      cv.width = width; cv.height = height;
      cv.getContext("2d").drawImage(img, 0, 0, width, height);
      const dataUrl = cv.toDataURL("image/jpeg", 0.82);
      resolve({ base64: dataUrl.split(",")[1], mediaType: "image/jpeg" });
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("image load failed")); };
    img.src = url;
  });
}

// ---------- CSV / バックアップ ----------
function buildCsv() {
  const q = (s) => `"${String(s ?? "").replace(/"/g, '""')}"`;
  const rows = [["日付","時刻","区分","品名","たんぱく質g","糖質g","緑黄色野菜","オメガ3","食物繊維","食材カテゴリ","日合計P","日合計C","睡眠h","就寝","起床","安静時心拍","歩数","体調","体重kg","骨格筋量kg","体脂肪率","クレアチン","ビタミンD"].join(",")];
  for (const k of Object.keys(data).sort()) {
    const dd = data[k];
    if (!dd || !(dd.foods || []).length) continue;
    const dp = sumP(dd), dc = sumC(dd);
    dd.foods.forEach((f, i) => {
      rows.push([k, (f.t || ""), q(actLabel(dd)), q(f.name), f.p ?? 0, f.c ?? 0,
        f.veg ? 1 : 0, f.omega3 ? 1 : 0, f.fiber ? 1 : 0, f.cat || "",
        i === 0 ? dp : "", i === 0 ? dc : "",
        i === 0 ? (dd.sleep ?? "") : "", i === 0 ? (dd.bedtime ?? "") : "", i === 0 ? (dd.waketime ?? "") : "", i === 0 ? (dd.rhr ?? "") : "", i === 0 ? (dd.steps ?? "") : "", i === 0 ? q(dd.mood ?? "") : '""', i === 0 ? fmt1(dd.weight) : "", i === 0 ? (dd.muscle ?? "") : "", i === 0 ? (dd.fatpct ?? "") : "", i === 0 ? (creatineOn(dd) ? 1 : 0) : "", i === 0 ? (vitdOn(dd) ? 1 : 0) : ""].join(","));
    });
  }
  return rows.join("\n");
}
function download(filename, content, type) {
  const blob = new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url; a.download = filename;
  document.body.appendChild(a); a.click(); document.body.removeChild(a);
  URL.revokeObjectURL(url);
}
const exportCsv = () => download(`mealog_${toKey(logicalToday())}.csv`, "\uFEFF" + buildCsv(), "text/csv;charset=utf-8");
const exportJson = () => download(`mealog_backup_${toKey(logicalToday())}.json`, JSON.stringify(data, null, 2), "application/json");
function importJson(file) {
  const r = new FileReader();
  r.onload = () => {
    try {
      const obj = JSON.parse(r.result);
      if (typeof obj !== "object" || !obj) throw new Error();
      if (confirm("バックアップから復元します。現在のデータに上書きマージされます。よろしいですか？")) {
        const now = Date.now();
        for (const k of Object.keys(obj)) { if (obj[k] && typeof obj[k] === "object") obj[k]._m = now; }
        data = Object.assign({}, data, obj);
        save(); setMsg = "復元しました。"; render();
      }
    } catch (e) { alert("ファイルを読み込めませんでした。"); }
  };
  r.readAsText(file);
}

// ---------- アクション ----------
// ---- 食事時刻（血糖の質とタイミング方針用）----
// 優先順位：AIが本文から読んだ時刻 > 写真ファイルの撮影時刻 > 今日を開いていれば現在時刻 > なし（後からタップで修正可）
const nowHHMM = () => { const d = new Date(); return `${d.getHours()}:${String(d.getMinutes()).padStart(2, "0")}`; };
const validHHMM = (s) => typeof s === "string" && /^([01]?\d|2[0-3]):[0-5]\d$/.test(s.trim()) ? s.trim() : null;
function stampFoods(items, key, fileTime) {
  const isToday = toKey(logicalToday()) === key;
  return items.map((f) => {
    let t = validHHMM(f.t);
    if (!t && fileTime) t = fileTime;
    if (!t && isToday) t = nowHHMM();
    return Object.assign({}, f, { t: t || null });
  });
}
// 写真の撮影時刻：EXIF(DateTimeOriginal)を直接読む。取れなければlastModifiedで代用。
// Androidのフォトピッカー等はlastModifiedを「選択時刻」に書き換えることがあるため、EXIFが正。
function exifDateTime(buf) {
  try {
    const v = new DataView(buf);
    if (v.getUint16(0) !== 0xFFD8) return null; // not JPEG
    let o = 2;
    while (o + 4 < v.byteLength) {
      if (v.getUint8(o) !== 0xFF) break;
      const marker = v.getUint8(o + 1);
      const size = v.getUint16(o + 2);
      if (marker === 0xE1) { // APP1 (Exif)
        const s = o + 4;
        if (v.getUint32(s) === 0x45786966) { // "Exif"
          const t = s + 6; // TIFFヘッダ起点
          const le = v.getUint16(t) === 0x4949; // バイト順
          const u16 = (p) => v.getUint16(p, le), u32 = (p) => v.getUint32(p, le);
          const readIfd = (ofs, want) => {
            const n = u16(t + ofs); const found = {};
            for (let i = 0; i < n; i++) {
              const e = t + ofs + 2 + i * 12;
              const tag = u16(e);
              if (want.includes(tag)) found[tag] = { type: u16(e + 2), count: u32(e + 4), val: u32(e + 8), at: e + 8 };
            }
            return { found, next: u32(t + ofs + 2 + n * 12) };
          };
          const ifd0 = readIfd(u32(t + 4), [0x8769, 0x0132]); // ExifIFDポインタ, DateTime
          let dtEntry = null;
          if (ifd0.found[0x8769]) {
            const exifIfd = readIfd(ifd0.found[0x8769].val, [0x9003]); // DateTimeOriginal
            dtEntry = exifIfd.found[0x9003] || null;
          }
          if (!dtEntry) dtEntry = ifd0.found[0x0132] || null;
          if (dtEntry && dtEntry.type === 2 && dtEntry.count >= 19) {
            const p = t + dtEntry.val;
            let str = "";
            for (let i = 0; i < 19; i++) str += String.fromCharCode(v.getUint8(p + i));
            // "YYYY:MM:DD HH:MM:SS"
            const m = str.match(/^(\d{4}):(\d{2}):(\d{2}) (\d{2}):(\d{2})/);
            if (m) return { key: `${m[1]}-${m[2]}-${m[3]}`, hhmm: `${Number(m[4])}:${m[5]}` };
          }
        }
      }
      if (marker === 0xDA) break; // 画像データ開始
      o += 2 + size;
    }
  } catch (e) {}
  return null;
}

async function photoHHMM(file, key) {
  try {
    const head = await file.slice(0, 128 * 1024).arrayBuffer(); // EXIFは先頭にある
    const ex = exifDateTime(head);
    if (ex) return ex.key === key ? ex.hhmm : null; // 別の日の写真は採用しない
  } catch (e) {}
  return fileHHMM(file, key); // EXIFなし→lastModifiedで代用
}

// 写真ファイルの撮影時刻（lastModified）。開いている日と同じ日付のときだけ採用
function fileHHMM(file, key) {
  try {
    const d = new Date(file.lastModified);
    if (toKey(d) !== key) return null;
    return `${d.getHours()}:${String(d.getMinutes()).padStart(2, "0")}`;
  } catch (e) { return null; }
}

// 下部バーの万能入力：運動・体重・睡眠はAIを介さずローカル判定（APIキー不要）。
// 全トークンがローカル解釈できた場合のみ適用し、それ以外は食事としてAI概算へ回す。
function parseLocalInput(text) {
  // 測定（③ストック）：行頭が測定種目ならローカルで確定（パース不成立でもAIに回さずメモ保存）
  const meas = parseMeasText(text);
  if (meas) return { patch: {}, moves: [], meas: meas.meas || null, measNote: meas.note || null, wnote: meas.wnote || null };
  // 種目実績メモ（②実施ログ）：ブルガリアン等のフリーテキストはworkout.noteへ（パース不要・保存のみ）
  if (EXERCISE_MEMO_RE.test(text.trim())) return { patch: {}, moves: [], wnote: text.trim() };
  // 「＋/+」も区切り扱い（「クレアチン＋水」等。食品の複合表記は全トークン解釈できず従来どおりAIへ行くので影響しない）
  const toks = text.split(/[、,，\s　・\/＋+]+/).filter(Boolean);
  if (!toks.length) return null;
  const patch = {}, moves = [];
  for (const tok of toks) {
    let m;
    if ((m = tok.match(/^(?:食後の?)?(散歩|ウォーキング|スクワット)(?:(\d{1,3})分)?$/))) {
      const kind = m[1] === "スクワット" ? "squat" : "walk";
      moves.push({ kind, min: Number(m[2]) || (kind === "walk" ? 15 : 3) });
      continue;
    }
    if ((m = tok.match(/^体重(\d{2,3}(?:\.\d+)?)(?:kg|キロ)?$/))) { patch.weight = m[1]; continue; }
    if ((m = tok.match(/^睡眠(\d{1,2}(?:\.\d+)?)(?:h|時間)?$/))) { patch.sleep = m[1]; continue; }
    // サプリ単体はAIに回さずチェックを直接ON（栄養素ゼロでAIが品目0件を返し「読み取れない」になるのを防ぐ）
    if (/^クレアチン(?:\d{1,2}g)?$/.test(tok)) { patch.creatine = true; continue; }
    if (/^ビタミン[DdＤ](?:\d+(?:IU|iu)?)?$/.test(tok)) { patch.vitd = true; continue; }
    if (/^(?:水|お茶|白湯|炭酸水|ブラックコーヒー)$/.test(tok)) continue; // 栄養なしの飲み物は記録対象外として無視
    return null; // 1つでも解釈できなければ食事テキストとしてAIへ
  }
  return { patch, moves };
}

// ---------- AIジョブキュー（v5.5.1）：AI待ちで画面をロックしない ----------
// 送信した瞬間に入力欄を解放し、解析中はリスト上のゴースト行で示す。結果は送信時点の日付・時刻で反映する。
// テキストのジョブは端末に残し、アプリを閉じても次回起動時に自動再開。画像はlocalStorage容量の都合で残さない（閉じたら撮り直し）
const AIQ_KEY = "mealog:aiq";
let aiJobs = [];      // {id, kind:"meal"|"photo"|"sheet", key, text, img:{base64,mediaType}|null, hhmm, state:"wait"|"run"|"error", err}
let aiqRunning = false;
function aiqLoad() {
  try {
    const a = JSON.parse(localStorage.getItem(AIQ_KEY) || "[]");
    aiJobs = (Array.isArray(a) ? a : []).filter((j) => j && j.kind === "meal" && j.key && j.text);
  } catch (e) { aiJobs = []; }
  aiJobs.forEach((j) => { if (j.state === "run") j.state = "wait"; });
}
function aiqSave() {
  try {
    localStorage.setItem(AIQ_KEY, JSON.stringify(aiJobs.filter((j) => j.kind === "meal")
      .map((j) => ({ id: j.id, kind: j.kind, key: j.key, text: j.text, hhmm: j.hhmm, state: j.state === "run" ? "wait" : j.state, err: j.err || null }))));
  } catch (e) {}
}
function aiqAdd(job) {
  job.id = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  job.state = "wait"; job.err = null;
  aiJobs.push(job);
  aiqSave();
  renderSoon(); // 送信タップ直後（キーボード格納中）の即時DOM差し替えは硬直の元：収まってから描く
  setTimeout(aiqRun, 1200); // AI呼び出しもキーボード格納が終わってから始める
}
function aiqCancel(id) { aiJobs = aiJobs.filter((j) => j.id !== id); aiqSave(); render(); }
function aiqRetry(id) { const j = aiJobs.find((x) => x.id === id); if (j) { j.state = "wait"; j.err = null; aiqSave(); render(); aiqRun(); } }
const aiqAlive = (id) => aiJobs.some((j) => j.id === id); // 実行中に✕されたジョブの結果は破棄する
// 1件ずつ順に処理（同時多発でAPIを叩かない）。完了・エラーの反映は操作の合間に描画
async function aiqRun() {
  if (aiqRunning) return;
  const job = aiJobs.find((j) => j.state === "wait");
  if (!job) return;
  aiqRunning = true; job.state = "run"; renderWhenIdle();
  try {
    if (job.kind === "sheet") {
      const r = await extractHealthData(job.img.base64, job.img.mediaType);
      if (aiqAlive(job.id)) { applySheetResult(job, r); aiJobs = aiJobs.filter((j) => j.id !== job.id); }
    } else {
      const items = job.kind === "photo"
        ? await estimateFromPhoto(job.img.base64, job.img.mediaType, job.text || "")
        : await estimateNutrition(job.text);
      if (aiqAlive(job.id)) {
        if (!items.length) {
          job.state = "error";
          job.err = job.kind === "photo" ? "写真から品目を読み取れませんでした（✕で取り消し→テキストで補足を）" : "読み取れませんでした（タップで再試行・✕で取り消し）";
        } else {
          if (job.kind === "photo") items.forEach((i) => { if (i.basis !== "stated") i.basis = "photo"; }); // v5.8 §2：写真経路の根拠
          updateDayQuiet(job.key, { foods: getDay(job.key).foods.concat(stampFoods(applyFoodMaster(items), job.key, job.hhmm)), comment: null });
          aiJobs = aiJobs.filter((j) => j.id !== job.id);
        }
      }
    }
  } catch (e) {
    if (aiqAlive(job.id)) {
      job.state = "error";
      job.err = (e && e.message === "NO_KEY") ? "APIキー未登録（設定タブで登録→タップで再試行）"
        : `できませんでした：${(e && e.message) || "通信を確認してください"}（タップで再試行）`;
    }
  } finally {
    aiqRunning = false; aiqSave(); renderWhenIdle();
    if (aiJobs.some((j) => j.state === "wait")) aiqRun();
  }
}

// 入力欄だけをその場で空にする（DOM差し替えなし）。全体の再描画はキーボード格納後に回す
function clearMealInput() { const ta = $(".mealinput"); if (ta) ta.value = ""; }

async function submitText() {
  const t = inputText.trim();
  if (!t || busy) return;
  const local = parseLocalInput(t);
  // 挙上として読めるテキストはAIに回さずローカル確定（v5.2でKBデッド等、測定系の入口に無い種目が増えたため独立の受け口を用意）
  if (!local) {
    const lift = parseLiftText(t);
    if (lift) {
      const key = toKey(cursor);
      const day = getDay(key);
      const stamp = toKey(logicalToday()) === key ? new Date().toTimeString().slice(0, 5) : null;
      inputText = ""; errMsg = "";
      clearMealInput();
      updateDayQuiet(key, { lifts: upsertLift(day.lifts, Object.assign({}, lift, { t: stamp })) });
      renderSoon(); // 送信直後の即時全再描画はiOSのキーボード格納と衝突して硬直の元
      return;
    }
  }
  if (local) {
    const key = toKey(cursor);
    const day = getDay(key);
    const stamp = toKey(logicalToday()) === key ? new Date().toTimeString().slice(0, 5) : null;
    inputText = ""; errMsg = "";
    clearMealInput();
    const patch = Object.assign({}, local.patch);
    if (local.moves.length) patch.moves = (day.moves || []).concat(local.moves.map((mv) => Object.assign({}, mv, { t: stamp })));
    if (local.meas) patch.meas = Object.assign({}, day.meas || {}, local.meas);
    if (local.measNote) patch.measNote = ((day.measNote ? day.measNote + "\n" : "") + local.measNote);
    if (local.wnote) patch.workout = Object.assign({}, day.workout || { checks: [] },
      { note: ((day.workout && day.workout.note) ? day.workout.note + "／" : "") + local.wnote });
    // v4.1 §3-1：挙上として読めるテキストは day.lifts にも正規化して同居させる（測定・メモの保存はそのまま）
    const lift = parseLiftText(t);
    if (lift) patch.lifts = upsertLift(day.lifts, Object.assign({}, lift, { t: stamp })); // 同じ日の同一種目は上書き
    updateDayQuiet(key, patch);
    renderSoon(); // 送信直後の即時全再描画はiOSのキーボード格納と衝突して硬直の元
    return;
  }
  if (!apiKey()) { errMsg = "APIキーが未登録です。設定タブで登録すると送信できます。"; render(); return; }
  // AI概算は待たない：キューに積んで即座に入力欄を返す（進行はリスト上のゴースト行で見える）
  const key = toKey(cursor);
  inputText = ""; errMsg = ""; clearMealInput();
  aiqAdd({ kind: "meal", key, text: t, img: null, hhmm: toKey(logicalToday()) === key ? nowHHMM() : null });
}

async function onPhotoPicked(file) {
  if (!file) return;
  if (!apiKey()) { errMsg = "APIキーが未登録です。設定タブで登録すると写真解析が使えます。"; render(); return; }
  try {
    const key = toKey(cursor);
    const [img, exifT] = await Promise.all([resizeImage(file), photoHHMM(file, key)]);
    const hint = inputText.trim();
    inputText = ""; errMsg = ""; clearMealInput();
    aiqAdd({ kind: "photo", key, text: hint, img, hhmm: exifT || (toKey(logicalToday()) === key ? nowHHMM() : null) });
  } catch (e) { errMsg = `写真を読み込めませんでした：${(e && e.message) || "もう一度試してください"}`; render(); }
}

async function getBakao() {
  const key = toKey(cursor);
  if (commentBusy || !getDay(key).foods.length) return;
  if (!apiKey()) { errMsg = "APIキーが未登録です。設定タブで登録すると評価が使えます。"; render(); return; }
  commentBusy = true; errMsg = ""; render();
  try {
    const c = await fetchBakao(key);
    if (c) updateDay(key, { comment: c });
  } catch (e) { errMsg = `評価の取得ができませんでした：${e && e.message === "NO_KEY" ? "APIキー未登録" : (e && e.message) || "不明なエラー（通信環境を確認してください）"}`; }
  finally { commentBusy = false; render(); }
}

async function onInbodyPicked(file) {
  if (!file) return;
  if (!apiKey()) { errMsg = "APIキーが未登録です。設定タブで登録すると読み取りが使えます。"; render(); return; }
  try {
    const img = await resizeImage(file);
    errMsg = "";
    // 入力欄のテキストは商品名のヒントに使う（栄養成分表のスクショに商品名が写っていない場合）
    const key = toKey(cursor);
    aiqAdd({ kind: "sheet", key, text: inputText.trim(), img, hhmm: toKey(logicalToday()) === key ? nowHHMM() : null });
  } catch (e) { errMsg = `画像を読み込めませんでした：${(e && e.message) || "もう一度試してください"}`; render(); }
}

// 📊読取結果の反映（キューから呼ばれる。日付は送信時点の表示日=job.key基準）
function applySheetResult(job, r) {
    if (r.gym) {
      const res = applyGymSheet(r.gym, job.key);
      // 記録先の日付を必ず表示する：日付誤読で別の日に保存された場合に気づけるようにする
      let resJP = "";
      if (res) { const [ry, rm, rd] = res.key.split("-").map(Number); resJP = fmtJP(new Date(ry, rm - 1, rd)); }
      const miss = res && res.missing && res.missing.length
        ? `　読み取れなかった種目：${res.missing.map(liftLabelOf).join("・")}（用紙が空欄ならそのままで大丈夫です。記入したのに出ていない種目は挙上チップから入力してください）`
        : "";
      errMsg = !res ? "用紙の数値を読み取れませんでした。手書き数字がはっきり写るように撮り直してみてください。"
        : res.n === 0 ? `この用紙の内容は${resJP}の分としてすでに記録済みです（二重登録はしていません）。`
        : res.key === toKey(logicalToday()) ? `用紙から${res.n}種目を今日（${resJP}）の分として記録しました。${miss}`
        : `用紙の日付を「${resJP}」と読み取り、その日の分として記録しました。今日の用紙の場合は、日付欄がはっきり写るように撮り直して再アップしてください。${miss}`;
    } else if (r.food) {
      // 栄養成分表示のスクショ：表示値をそのまま1品として登録（名前はスクショ→入力欄の順で採用）
      const name = (r.food.name && String(r.food.name).trim()) || (job.text || "").trim() || "栄養表示の食品";
      const item = applyFoodMaster([{ name, p: Math.max(0, Math.round(Number(r.food.p) || 0)), c: Math.max(0, Math.round(Number(r.food.c) || 0)), basis: "stated" }])[0]; // 栄養成分表示＝量の根拠は明記扱い
      updateDayQuiet(job.key, { foods: getDay(job.key).foods.concat(stampFoods([item], job.key, job.hhmm)), comment: null });
      errMsg = `栄養成分表示から「${name}」（P${item.p}／C${item.c}${item.src === "master" ? "・公式値" : ""}）を記録しました。`;
    } else if (r.weight == null && r.muscle == null && r.fatpct == null && r.sleep == null && r.bedtime == null && r.waketime == null && r.rhr == null && r.steps == null && !r.aerobic) {
      errMsg = "数値を読み取れませんでした。数値が写った画面で撮り直してみてください。";
    } else {
      const key = job.key;
      const patch = {};
      if (r.weight != null) patch.weight = String(r.weight);
      if (r.muscle != null) patch.muscle = r.muscle;
      if (r.fatpct != null) patch.fatpct = r.fatpct;
      if (r.sleep != null) patch.sleep = String(r.sleep);
      if (r.bedtime != null) patch.bedtime = r.bedtime;
      if (r.waketime != null) patch.waketime = r.waketime;
      if (r.rhr != null) patch.rhr = r.rhr;
      if (r.steps != null) patch.steps = r.steps;
      if (r.aerobic) {
        const cur = dayActs(getDay(key));
        if (!cur.includes("aerobic")) patch.acts = cur.concat("aerobic");
      }
      updateDayQuiet(key, patch);
    }
}

function removeFood(i) {
  const key = toKey(cursor);
  const day = getDay(key);
  updateDay(key, { foods: day.foods.filter((_, idx) => idx !== i), comment: null });
}

// ---------- 血糖予報（実験的） ----------
// エンジンのみ実装。較正係数（個人の健康数値）はコードに置かず、設定タブで貼った端末内JSONから読む。
// 係数未登録なら機能ごと非表示＝実験期間中のOFFも係数削除で実現。
const BG_RISE = 50, BG_FALL = 130; // 応答形状の仮定：食事開始から50分でピーク→130分でベースへ
function bgCfg() {
  try {
    const c = JSON.parse(localStorage.getItem(BG_CFG_KEY) || "null");
    if (!c || !Array.isArray(c.mtype) || !c.mtype.length || !c.hour || !Array.isArray(c.pcorr) || c.pcorr.length < 3 ||
        !Array.isArray(c.sleep) || c.sleep.length < 3 || !c.ex || !c.base) return null;
    return c;
  } catch (e) { return null; }
}
function bgTmin(t) { const m = /^(\d{1,2}):(\d{2})$/.exec(t || ""); return m ? Number(m[1]) * 60 + Number(m[2]) : null; }
function bgMeals(cfg, day) {
  const groups = new Map();
  for (const f of day.foods || []) {
    const min = lateMin(bgTmin(f.t)); // 深夜0〜3時はその日の夜の続き（+24h）として扱う
    if (min == null) continue;
    if (!groups.has(f.t)) groups.set(f.t, { t: f.t, min, foods: [] });
    groups.get(f.t).foods.push(f);
  }
  const moves = (day.moves || []).map((mv) => ({ kind: mv.kind, dur: Number(mv.min) || 0, m: lateMin(bgTmin(mv.t)) })).filter((mv) => mv.m != null);
  // 筋トレ系actsの実施時刻：直後2時間以内の食事に「筋トレ済み」補正（係数cfg.ex.trainが登録されているときのみ）
  const trains = TRAIN_ACTS.map((a) => lateMin(bgTmin((day.actTimes || {})[a]))).filter((m) => m != null);
  const typeCoef = (name) => {
    for (const t of cfg.mtype) { try { if (t.kw && new RegExp(t.kw).test(name || "")) return Number(t.coef) || 1; } catch (e) {} }
    return Number(cfg.mtype[cfg.mtype.length - 1].coef) || 1; // 末尾＝「その他」
  };
  const exCoef = (mealMin) => {
    let coef = 1;
    for (const mv of moves) {
      if (mv.m < mealMin || mv.m > mealMin + 90) continue; // 食後90分以内の運動に適用
      const c = mv.kind === "squat" ? cfg.ex.squat : mv.dur >= 30 ? cfg.ex.walk30 : cfg.ex.walk10;
      if (Number(c) && c < coef) coef = Number(c);
    }
    if (Number(cfg.ex.train)) for (const tm of trains) {
      if (mealMin - tm >= 0 && mealMin - tm <= 120 && Number(cfg.ex.train) < coef) coef = Number(cfg.ex.train);
    }
    return coef;
  };
  // 上昇後の介入（食後90〜180分の運動）：ピークは変えず、以降の下降を係数分だけ速める。
  // v0.2較正の知見「効果的な歩きは90分窓の外で起きる」を、信号予報（ピーク・🔴判定）に影響しない形で曲線へ反映。
  const tailMod = (mealMin) => {
    let best = null;
    for (const mv of moves) {
      const tau = mv.m - mealMin;
      if (tau <= 90 || tau >= BG_RISE + BG_FALL) continue;
      const c = Number(mv.kind === "squat" ? cfg.ex.squat : mv.dur >= 30 ? cfg.ex.walk30 : cfg.ex.walk10);
      if (c && c < 1 && (!best || c < best.ratio)) best = { cut: tau, ratio: c };
    }
    return best;
  };
  const hourCoef = (h) => h >= 19 ? cfg.hour.night : h >= 15 ? cfg.hour.evening : h >= 11 ? cfg.hour.noon : cfg.hour.morning;
  const sl = day.sleep == null || day.sleep === "" ? cfg.sleep[0]
    : Number(day.sleep) >= 6.5 ? cfg.sleep[0] : Number(day.sleep) >= 5 ? cfg.sleep[1] : cfg.sleep[2];
  // 分割入力の統合：直前の記録から30分以内なら同一食事として連鎖的に合算。
  // 運用実態（写真=食事冒頭で同時刻／手入力=箸をつけた順でバラける）に合わせ、食べ続けている限り1つの摂取イベント、
  // 30分以上の空白で別食事とする。白米だけの行がP/C低比率＝糖質単独ペナルティを誤って受けるのを防ぐ（較正も食事イベント単位）
  const raw = [...groups.values()].sort((a, b) => a.min - b.min);
  const clusters = [];
  for (const g of raw) {
    const last = clusters[clusters.length - 1];
    if (last && g.min - last.end <= 30) { last.foods.push(...g.foods); last.end = g.min; }
    else clusters.push({ min: g.min, end: g.min, foods: [...g.foods] });
  }
  const meals = clusters.map((g) => {
    const C = g.foods.reduce((a, f) => a + (Number(f.c) || 0), 0);
    const P = g.foods.reduce((a, f) => a + (Number(f.p) || 0), 0);
    const q = g.foods.filter((f) => (Number(f.c) || 0) >= 5);
    const fc = q.length ? q.reduce((a, f) => a + typeCoef(f.name) * f.c, 0) / q.reduce((a, f) => a + f.c, 0) : 1;
    const r = C > 0 ? P / C : 1;
    const pcr = r >= 0.3 ? cfg.pcorr[0] : r >= 0.15 ? cfg.pcorr[1] : cfg.pcorr[2];
    const rise = Math.max(3, C * fc * hourCoef(Math.floor(g.min / 60)) * pcr * sl * exCoef(g.min));
    return { min: g.min, rise, tail: tailMod(g.min) };
  });
  return { meals, moves, trains };
}
function bgShape(tau, R) {
  if (tau < 0 || tau >= BG_RISE + BG_FALL) return 0;
  if (tau < BG_RISE) return R * (1 - Math.cos(Math.PI * tau / BG_RISE)) / 2;
  return R * (1 + Math.cos(Math.PI * (tau - BG_RISE) / BG_FALL)) / 2;
}
function bgShapeMeal(tau, meal) {
  // tail介入以降は時間の進みを1/ratio倍に（=下降が速く終わる）。cut>90>BG_RISEのためピークは不変。
  const t = meal.tail && tau > meal.tail.cut ? meal.tail.cut + (tau - meal.tail.cut) / meal.tail.ratio : tau;
  return bgShape(t, meal.rise);
}
function bgCurveSvg(cfg, day) {
  const { meals, moves, trains } = bgMeals(cfg, day);
  if (!meals.length) return null;
  const base = Number(cfg.base) || 95;
  const start = Math.max(0, Math.min(meals[0].min - 60, 360));
  // 深夜（0〜3時＝+24h扱い）の食事があれば軸を27時（=翌3時）まで延長
  const end = Math.min(1440 + DAY_END_MIN, Math.max(1440, ...meals.map((m) => m.min + BG_RISE + BG_FALL)));
  const pts = [];
  for (let m = start; m <= end; m += 5) {
    let v = base;
    for (const meal of meals) v += bgShapeMeal(m - meal.min, meal);
    pts.push({ m, v });
  }
  let pm = pts[0]; for (const p of pts) if (p.v > pm.v) pm = p;
  const W = 448, H = 168, L = 32, R = 6, T = 12, B = 24;
  const maxV = Math.max(200, pm.v) + 12, minV = base - 16;
  const x = (m) => L + (m - start) / (end - start) * (W - L - R);
  const y = (v) => T + (maxV - v) / (maxV - minV) * (H - T - B);
  const path = pts.map((p, i) => `${i ? "L" : "M"}${x(p.m).toFixed(1)},${y(p.v).toFixed(1)}`).join("");
  const ticks = []; for (let h = Math.ceil(start / 180) * 3; h <= end / 60; h += 3) ticks.push(h);
  return { peak: Math.round(pm.v), svg: `<svg viewBox="0 0 ${W} ${H}" style="width:100%;height:auto" role="img" aria-label="血糖予測カーブ">
    ${ticks.map((h) => `<line x1="${x(h*60).toFixed(1)}" y1="${T}" x2="${x(h*60).toFixed(1)}" y2="${H-B}" stroke="#2E3E4C" stroke-width=".5" opacity=".5"/><text x="${x(h*60).toFixed(1)}" y="${H-B+12}" fill="#8598A6" font-size="13" text-anchor="middle">${h > 24 ? h - 24 : h}時</text>`).join("")}
    <line x1="${L}" y1="${y(base).toFixed(1)}" x2="${W-R}" y2="${y(base).toFixed(1)}" stroke="#8598A6" stroke-width=".6" stroke-dasharray="2 4" opacity=".7"/>
    <line x1="${L}" y1="${y(140).toFixed(1)}" x2="${W-R}" y2="${y(140).toFixed(1)}" stroke="#F0B458" stroke-width=".6" stroke-dasharray="4 4" opacity=".7"/><text x="${L-3}" y="${(y(140)+3).toFixed(1)}" fill="#F0B458" font-size="13" text-anchor="end">140</text>
    <line x1="${L}" y1="${y(180).toFixed(1)}" x2="${W-R}" y2="${y(180).toFixed(1)}" stroke="#E08C8C" stroke-width=".6" stroke-dasharray="4 4" opacity=".8"/><text x="${L-3}" y="${(y(180)+3).toFixed(1)}" fill="#E08C8C" font-size="13" text-anchor="end">180</text>
    <path d="${path}" fill="none" stroke="#5FC9DE" stroke-width="2" stroke-linejoin="round"/>
    ${meals.map((m) => `<circle cx="${x(m.min).toFixed(1)}" cy="${y(pts.find((p) => p.m >= m.min).v).toFixed(1)}" r="2.6" fill="#0E141A" stroke="#5FC9DE" stroke-width="1.4"/>`).join("")}
    ${moves.filter((mv) => mv.m >= start).map((mv) => `<text x="${x(mv.m).toFixed(1)}" y="${T+8}" font-size="13" text-anchor="middle">${mv.kind === "squat" ? "💪" : "🚶"}</text>`).join("")}
    ${trains.filter((tm) => tm >= start).map((tm) => `<text x="${x(tm).toFixed(1)}" y="${T+8}" font-size="13" text-anchor="middle">💪</text>`).join("")}
    ${pm.v > base + 5 ? `<circle cx="${x(pm.m).toFixed(1)}" cy="${y(pm.v).toFixed(1)}" r="3" fill="#5FC9DE"/><text x="${x(pm.m).toFixed(1)}" y="${(y(pm.v)-6).toFixed(1)}" fill="#E9EEF2" font-size="15" font-weight="700" text-anchor="middle">${Math.round(pm.v)}</text>` : ""}
  </svg>` };
}

// ---------- 描画 ----------
function isWide() { return window.matchMedia("(min-width: 900px)").matches; }

// innerHTML全書き換え方式でもゲージのtransitionを発火させるFLIP。
// 同じ日の再描画（食事の追加・削除）のときだけ、前回の高さ/幅から新しい値へアニメさせる。
// 日付移動・タブ切替では動かさない（「今日の増分」だけを動きで伝える）。
let animPrev = null, animNext = null;
function applyFillAnim() {
  const next = animNext; animNext = null;
  if (!next) return;
  if (animPrev && animPrev.key === next.key) {
    const g = $(".gauge .fill");
    if (g && animPrev.gauge !== next.gauge) {
      g.style.transition = "none"; g.style.height = animPrev.gauge + "%";
      g.offsetHeight; // reflowを挟んで旧値を確定させる
      g.style.transition = ""; g.style.height = next.gauge + "%";
    }
    const c = $("[data-carbfill]");
    if (c && animPrev.carb !== next.carb) {
      c.style.transition = "none"; c.style.width = animPrev.carb + "%";
      c.offsetWidth;
      c.style.transition = ""; c.style.width = next.carb + "%";
    }
  }
  animPrev = next;
}

function render() {
  ensureJudgments(); // v4.2：月末日を迎えた未判定の月があれば機械判定してログに積む（冪等・巡航は自動確定）
  const app = $("#app");
  const wide = isWide();
  let body;
  if (view === "settings") {
    body = `<div class="${wide ? "wide-single" : ""}" style="padding-bottom:48px">${renderSettings()}</div>`;
  } else if (view === "measure") {
    body = `<div class="${wide ? "wide-single" : ""}" style="padding-bottom:48px">${renderMeasure()}</div>`;
  } else if (wide) {
    // 大画面：記録（左）+ 振り返り（右）を同時表示。左はスティッキー入力欄が下端、右は従来の余白
    body = `<div class="wide-grid"><div class="wcol">${renderLog()}</div><div class="wcol sub" style="padding-bottom:48px">${renderReview()}</div></div>`;
  } else {
    body = view === "log" ? renderLog() : `<div style="padding-bottom:48px">${renderReview()}</div>`;
  }
  app.innerHTML = `
    <div class="tabs">
      ${(wide ? [["log","記録・振り返り"],["measure","測定"],["settings","設定"]] : [["log","記録"],["review","振り返り"],["measure","測定"],["settings","設定"]]).map(([v,l]) =>
        `<button class="tab ${view===v || (wide && v==="log" && view==="review") ?"on":""}" data-view="${v}">${l}</button>`).join("")}
    </div>
    ${body}
  `;
  bindEvents();
  applyFillAnim();
}

function renderLog() {
  const key = toKey(cursor);
  const day = getDay(key);
  const total = sumP(day), carbs = sumC(day);
  const active = isActiveDay(day);
  // v4.2：目標は係数×weight_ref（週1・月曜更新）。データ不足時は従来固定値にフォールバック
  const G = goalsFor(key);
  const target = active ? G.pTrain : G.pBase;
  const isToday = toKey(logicalToday()) === key;
  const hitFloor = total >= G.pBase, hitCeil = total >= G.pTrain;
  // 120g到達もgreen（amberは注意・境界系に一本化。「基準は超えても問題ない」思想と色を揃え、到達は✓で伝える）
  const barColor = hitFloor ? "var(--green)" : "var(--ice)";
  const pct = Math.min(total / G.pTrain, 1) * 100;
  const floorPct = (G.pBase / G.pTrain) * 100;
  // §3 糖質は下限管理：足りない日だけ気にする。多い分は警告しない（増量フェーズ）
  const kind = dayKind(day);
  const carbFloor = active ? G.cTrain : G.cRest;
  const carbCap = carbCapOf(carbFloor); // 適量帯上端（表示用・ハードリミットではない）
  const carbOverCap = carbs > carbCap;
  // 3状態を一目で：帯の下限到達＝達成（バー全体が満タンに見える）／上限到達＝琥珀色で区別（赤は使わない）
  const carbColor = carbOverCap ? "var(--amber)" : carbBarColor(carbs, carbFloor);
  const carbPct = Math.min(carbCap > 0 ? carbs / carbCap : 0, 1) * 100; // ゲージは帯上端を100%に
  const carbDiff = carbs < carbFloor ? `適量帯まであと ${carbFloor - carbs}g` : carbOverCap ? "帯の上限到達" : "満タン⛽";
  // 21時以降（深夜0〜3時も同じ論理日）で下限まで50g以上残っていたら、責めないリマインドを一言
  const nowH = new Date().getHours();
  const carbRemind = isToday && (nowH >= 21 || nowH < 3) && (carbFloor - carbs) >= 50;
  animNext = { key, gauge: pct, carb: carbPct }; // FLIP用に今回の描画値を記録
  const hasVeg = day.foods.some((f) => f.veg);
  const hasOm = day.foods.some((f) => f.omega3);
  const hasFi = day.foods.some((f) => f.fiber);
  const wavg = weekAvgFor(cursor);
  const w7 = weightAvg7(cursor);
  const pc = pace7(key);
  const wi = weekInfo(key);
  const wd = ["日","月","火","水","木","金","土"][new Date(key.split("-")[0], key.split("-")[1]-1, key.split("-")[2]).getDay()];

  return `
    ${(() => {
      // v4.2 §3-1 増量気流・1行（ホーム最上部・常設）：数字は出さない。タップで根拠展開
      const af = airflowState();
      const bc = af.kind === "tail" ? "var(--green)" : af.kind === "head" ? "var(--amber)" : af.kind === "stop" ? "#E08C8C" : "#3A8FA3";
      const cfg = bulkCfg();
      const last = cfg.judgments[cfg.judgments.length - 1] || null;
      const detail = airflowOpen ? `
        <div style="font-size:12px;color:var(--muted);margin-top:6px;line-height:1.6">
          weight_ref <b class="mono" style="color:var(--text)">${G.wr ?? "—"}</b>kg（月曜更新の7日平均）
          ／ 今週の目標：P <b class="mono">${G.pBase}/${G.pTrain}</b>g・C適量帯 <b class="mono">${G.cRest}〜${carbCapOf(G.cRest)}/${G.cTrain}〜${carbCapOf(G.cTrain)}</b>g
          ／ 係数：C <b class="mono">${cfg.coef.c_rest}/${cfg.coef.c_training}</b>g/kg
          ${last ? `<br>前回判定（${last.month}）：${VERDICT_LABEL[last.verdict]}／W ${last.W ?? "—"}・F ${last.F ?? "—"}・L ${last.L}` : ""}
        </div>` : "";
      return `<div class="card" data-airflow style="margin:0 16px 10px;padding:9px 12px;border-left:3px solid ${bc};cursor:pointer;font-size:13.5px">
        ${af.icon} ${af.text}<span class="chev" style="float:right;color:var(--muted)">${airflowOpen ? "▾" : "▸"}</span>${detail}
      </div>`;
    })()}
    ${(() => {
      // v4.2 §3-2 月次判定カード：巡航月は出さない。承認するまで係数は変わらない（自動適用しない）
      const j = pendingJudgment();
      if (!j) return "";
      const mj = j.boxRate !== undefined; // v5.7：維持モードの判定（指標と承認内容が異なる）
      const delta = j.verdict === "tailwind" ? 0.5 : -0.5;
      const gDelta = G.wr != null ? `＝約${delta > 0 ? "+" : "−"}${Math.round(G.wr * Math.abs(delta))}g/日` : "";
      const el = bulkCfg().exit_lines;
      const mbox = bulkCfg().maint_box;
      return `<div class="section" style="padding-top:0;padding-bottom:10px"><div class="card" style="padding:12px 14px">
        <div style="font-size:15px;font-weight:600">${VERDICT_LABEL[j.verdict]}（${j.month} 月次判定${mj ? "・維持" : ""}）${j.note ? `<span style="font-weight:400;color:var(--muted)"> — ${esc(j.note)}</span>` : ""}</div>
        <div style="font-size:13px;color:var(--muted);margin-top:6px;line-height:1.7">
          ${mj ? `箱内率：<b class="mono" style="color:var(--text)">${j.boxRate ?? "—"}</b>%（7日平均が箱${mbox.low}〜${mbox.high}内にあった日の割合）<br>
          挙上トレンド：<b class="mono" style="color:var(--text)">${j.e1rm ? `${j.e1rm.up}/${j.e1rm.total}` : "—"}</b> 種目が推定1RM前進（kg主軸種目）<br>
          腹囲測定：<b class="mono" style="color:var(--text)">${j.waistN ?? 0}</b>回/月（週1継続が目安）<br>
          ${(() => {
            // v5.8 §5：月次レポート（kcalはこのカードと書き出しの中だけ）
            const mc = maintCalorie(j.month);
            const kpi = monthKpi(j.month);
            return `維持kcal推定：${mc.ok ? `<b class="mono" style="color:var(--text)">${mc.est}</b> kcal/日（摂取平均${mc.avgIn}・Δ${mc.delta >= 0 ? "+" : ""}${mc.delta}kg）` : `—（${esc(mc.reason)}）`}<br>
            ${mc.ok ? `<span style="font-size:11.5px">foodlog単位のkcalです。絶対値は1〜2割ずれることがあります。月どうしを同じ物差しで比べるための数字で、±150kcal程度の幅で読んでください。</span><br>` : ""}
            記録KPI：量未記載${kpi.assumedPct ?? "—"}%・写真${kpi.photoPct ?? "—"}%・マスタ${kpi.masterPct ?? "—"}%（kcal比）・集計対象<b class="mono" style="color:var(--text)">${kpi.completeN}</b>/${kpi.dim}日<br>
            脂質：月平均${kpi.fatAvg ?? "—"}g・下限充足${kpi.fatFloorPct ?? "—"}%（f_floor×体重7日平均との比較）<br>`;
          })()}` : `W 体重ペース：<b class="mono" style="color:var(--text)">${j.W ?? "—"}</b> kg/月（減速&gt;+0.7／加速&lt;+0.5）<br>
          F 体脂肪変化：<b class="mono" style="color:var(--text)">${j.F ?? "—"}</b> pt/月（減速は+0.3が2ヶ月連続／加速はF≤0）<br>
          L 挙上前進：<b class="mono" style="color:var(--text)">${j.L}</b>/4種目（加速はL≥2）<br>`}
          ${(() => {
            // v5.4追補2 §2：周径囲（上腕・大腿）は月1周期。判定時に前回値との差分を併記し、当月未測定なら1行だけ促す
            const end = toKey(monthEnd(j.month)), start = j.month + "-01";
            const parts = [];
            let anyThisMonth = false, anyEver = false;
            for (const [f, label] of [["arm", "上腕"], ["thigh", "大腿"]]) {
              let cur = null, prevV = null;
              for (const k of Object.keys(data).sort()) {
                if (!isDayKey(k) || k > end) continue;
                const v = data[k] && data[k].meas && data[k].meas[f];
                if (v == null || v === "" || isNaN(Number(v))) continue;
                if (k >= start) cur = Number(v); else prevV = Number(v);
              }
              if (cur == null && prevV == null) continue;
              anyEver = true;
              if (cur == null) continue;
              anyThisMonth = true;
              const d = prevV != null ? Math.round((cur - prevV) * 10) / 10 : null;
              parts.push(`${label} ${prevV != null ? `${prevV}→` : ""}${cur}cm${d != null ? `（${d >= 0 ? "+" : ""}${d}）` : ""}`);
            }
            if (parts.length) return `周径囲：<b class="mono" style="color:var(--text)">${parts.join(" ／ ")}</b><br>`;
            if (anyEver && !anyThisMonth) return `<span style="font-size:12px">今月の周径囲は？（上腕・大腿は月1目安。「上腕 32 大腿 54」で記録）</span><br>`;
            return "";
          })()}
          <span style="font-size:12px">エネルギーは参考値の扱い：推定TDEE＋200〜250kcal相当を係数に織り込み済み（目標にはしない）</span>
        </div>
        <div class="setrow" style="margin-top:10px">
          ${j.verdict === "stop"
            ? `<span style="font-size:13px;color:var(--amber)">${mj ? `二重鍵（体脂肪${el.fat_stop}%＋腹囲）到達` : `停止ライン（${el.weight_stop}kg／${el.fat_stop}%）`}。チーム会議で中間評価を。</span>`
            : mj
            ? `<button class="setbtn" data-bulkapprove="${j.month}">承認する（帯 ${j.verdict === "tailwind" ? "+" : "−"}10g/日）</button>`
            : `<button class="setbtn" data-bulkapprove="${j.month}">承認する（C帯 ${delta > 0 ? "+" : "−"}${Math.abs(delta)}g/kg${gDelta}）</button>`}
          <button class="setbtn ghost" data-bulkconsult="${j.month}">チームと相談（データ書き出し）</button>
        </div>
      </div></div>`;
    })()}
    <div class="datenav">
      <button class="navbtn" data-move="-1">‹</button>
      <div>
        <div class="datetitle">${fmtJP(cursor)}</div>
        ${!isToday ? `<button class="todaybtn" data-today>今日へ戻る</button>` : ""}
      </div>
      <button class="navbtn" data-move="1" ${isToday ? "disabled" : ""}>›</button>
    </div>

    <div class="daytype daytype6">
      ${ACTS.map((t) =>
        `<button class="dt ${t==="aerobic"?"aero":"active"} ${day.acts.includes(t)?"on":""}" data-act="${t}">${DAY_LABEL[t]}</button>`).join("")}
    </div>
    <div class="hint" style="margin-top:-8px;margin-bottom:2px">実績判定：<b style="color:${active?"var(--amber)":"var(--green)"}">${DAY_KIND_LABEL[dayKind(day)]}</b>${day.acts.some(isTrainAct) && !active ? "（筋トレは1種目チェックで実績）" : ""}</div>
    ${(() => {
      // v4.0モック取り込み：週次ティッカー（部位カバレッジ・Zone2・食材の筆頭残）。🔒48h＝直近48hに実施＝回復中
      const cats = liftCatState(key).map((c) =>
        c.locked ? `<span style="color:var(--ice)">[${c.label} 🔒48h]</span>`
        : c.done ? `<span style="color:var(--green)">[${c.label} ✓]</span>`
        : `<span style="color:var(--muted)">[${c.label}]</span>`).join("");
      const rem = PACE.find((row) => pc[row.key] < row.target);
      const paceBit = rem ? `🐟 ${rem.label.split("・")[0]}あと${rem.target - pc[rem.key]}`
        : `<span style="color:var(--green)">🐟 食材 ✓</span>`;
      return `<div class="hint" style="margin-bottom:8px">🏋️ 今週: ${cats} · 🚶 Zone2 <b class="mono">${weeklyZone2(key)}</b>/${GOALS.zone2Max} · ${paceBit}</div>`;
    })()}
    ${(() => {
      // §6 金曜時点で今週の筋トレ0回のときだけ、責めないリマインドを一度（毎日は出さない）
      const dow = new Date(key.split("-")[0], key.split("-")[1]-1, key.split("-")[2]).getDay();
      return isToday && dow === 5 && weeklyTrain(key) === 0 ? `<div class="walknote">💪 今週の筋トレがまだです。30分×2枠、どこに入れますか？（土日でも2回入ります）</div>` : "";
    })()}
    ${(() => {
      // v3.2 §3 Zone2が週90分を上回ったら「1回だけ」の通知（禁止はしない。初出日に表示、同週内は再表示しない）
      const wk = toKey(weekInfo(key).start);
      return isToday && onceNote("mealog:z2note", wk, weeklyZone2(key) > GOALS.zone2Max)
        ? `<div class="walknote">🚶 今週のZone2は十分です。残りは回復に。</div>` : "";
    })()}
    ${(() => {
      const rem = PACE.filter((row) => pc[row.key] < row.target).map((row) => `${row.label.split("・")[0]}あと${row.target - pc[row.key]}`);
      return `<button class="pacesum ${rem.length ? "" : "done"}" data-pacejump><span class="txt">${rem.length ? `今週の残り：${rem.join("・")}` : "今週の食材 ✓"}</span><span class="more">詳細 ›</span></button>`;
    })()}

    ${(isToday && day.foods.length === 0 && (day.sleep == null || day.weight == null)) ? `
    <div class="section" style="padding-top:0;padding-bottom:14px">
      <div class="card" style="padding:8px 12px;display:flex;align-items:center;gap:8px">
        <span style="font-size:13px;color:var(--muted);flex-shrink:0">朝の記録</span>
        <span style="margin-left:auto;font-size:17px">🌙</span>
        <input class="numinput mono" data-field="sleep" inputmode="decimal" placeholder="h" value="${day.sleep ?? ""}" style="width:52px">
        <span style="font-size:17px">⚖️</span>
        <input class="numinput mono" data-field="weight" inputmode="decimal" placeholder="kg" value="${fmt1(day.weight)}" style="width:62px">
        <button class="iconbtn s" data-inbody ${busy?"disabled":""} title="測定スクショを読み取る">📊</button>
      </div>
    </div>` : ""}

    ${dayActs(day).filter((a) => MENU[a]).map((a) => {
      const checks = (day.workout && day.workout.checks) || [];
      const done = MENU[a].filter((ex) => checks.includes(ex.id)).length;
      return `
    <div class="section" style="padding-top:0;padding-bottom:${menuOpen ? 14 : 10}px">
      <button class="seclabel fold" data-menutoggle><span class="foldlabel">今日のメニュー（${DAY_LABEL[a]}）</span><span class="foldsum mono" style="color:${done === MENU[a].length ? "var(--green)" : "var(--muted)"}">${done}/${MENU[a].length}</span><span class="chev">${menuOpen ? "▾" : "▸"}</span></button>
      ${menuOpen ? `<div class="card pacebox">
        ${MENU[a].map((ex) => {
          const on = checks.includes(ex.id);
          // v3.2でspecが長文化したため2行構造（種目名＋下にspecを折り返し）。1行時代のflex-shrink:0は名前を縦潰しにする
          return `<div class="pacerow" data-ex="${ex.id}" style="cursor:pointer">
            <span class="box lg ${on?"on":""}">${on?"✓":""}</span>
            <div style="flex:1;min-width:0">
              <div style="font-size:16px;color:${on?"var(--text)":"var(--muted)"}">${ex.name}</div>
              <div style="font-size:13px;color:var(--muted);line-height:1.45" class="mono">${ex.spec}</div>
              ${MENU_LIFT[ex.id] ? liftPrevLine(MENU_LIFT[ex.id], key) : ""}
            </div>
          </div>`;
        }).join("")}
        ${MENU_NOTE[a] ? `<div style="font-size:12.5px;color:var(--muted);line-height:1.6;padding:8px 2px 2px;border-top:1px solid var(--line);margin-top:6px">${MENU_NOTE[a]}</div>` : ""}
      </div>` : ""}
    </div>`;
    }).join("")}
    ${menuOpen && dayActs(day).some((a) => MENU[a]) ? `
    <div class="section" style="padding-top:0;padding-bottom:14px;margin-top:-8px">
      <input class="setinput" data-wnote placeholder="メモ（例：ブルガリアン24kg 左右10×3 ／ スイング24kg 8×5）"
        value="${esc((day.workout && day.workout.note) || "")}" style="font-size:15px">
    </div>` : ""}

    ${(() => {
      // A-2: 目標到達日はゲージをコンパクト化し、糖質バーを主役に（タップで従来ゲージを展開）
      const achieved = total >= target;
      const gaugeBig = !achieved || gaugeOpen;
      const carbCard = (main) => `
    <div class="card carbcard">
      <div style="display:flex;align-items:baseline;justify-content:space-between">
        <div style="font-size:14px;color:var(--muted)">糖質（適量帯 ${carbFloor}〜${carbCap}g／${DAY_KIND_LABEL[kind]}）</div>
        <div><span class="mono" style="font-size:${main ? 34 : 26}px;font-weight:700;color:${carbColor}">${carbs}</span><span class="mono" style="font-size:15px;color:var(--muted)"> g</span></div>
      </div>
      <div style="display:flex;align-items:center;gap:10px;margin-top:8px">
        <div class="hbar" style="position:relative${main ? ";height:14px" : ""};overflow:hidden">
          ${carbs >= carbFloor && !carbOverCap
            ? `<div style="position:absolute;inset:0;background:var(--green);opacity:.35"></div>` /* 達成後は残りヘッドルームも薄緑＝タンクが満ちて見える */
            : `<div style="position:absolute;left:${(carbFloor / carbCap * 100).toFixed(1)}%;right:0;top:0;bottom:0;background:var(--green);opacity:.18"></div>`}
          <div class="fill" data-carbfill style="width:${carbPct}%;background:${carbColor}"></div>
          <div style="position:absolute;left:${(carbFloor / carbCap * 100).toFixed(1)}%;top:0;bottom:0;width:2px;background:var(--green)"></div>
        </div>
        <span class="mono" style="flex-shrink:0;font-size:14px;color:${carbOverCap ? "var(--amber)" : carbs >= carbFloor ? "var(--green)" : "var(--muted)"}">${carbDiff}</span>
      </div>
      ${carbs > carbCap ? `<div style="font-size:13px;color:var(--muted);margin-top:6px">今日は満タン。ここからは明日の分</div>` : ""}
      ${carbRemind ? `<div style="font-size:13px;color:var(--ice);margin-top:6px">適量帯まであと${carbFloor - carbs}g。おにぎり1個で+40gです。</div>` : ""}
      ${(() => {
        // v4.2 §1 c_post_training：筋トレ日のみ、最後の挙上記録から2時間以内のCを集計表示（未達を責めない・事実と目安のみ）
        if (kind !== "train") return "";
        const ptc = postTrainCarb(day);
        if (!ptc) return "";
        return `<div style="font-size:13px;color:${ptc.c >= 40 ? "var(--green)" : "var(--muted)"};margin-top:6px">🕑 トレ後2h以内のC：<b class="mono">${ptc.c}</b>g（目安40〜60g）${ptc.c >= 40 ? " ✓" : ""}</div>`;
      })()}
      ${(() => {
        // v5.7 §2 繊維バー：0→21g・糖質バーと同じ文法（目標ライン到達で緑・上はいくらでも可）。fbを持つ食品がある日だけ表示＝過去日に0gバーを出さない
        if (!(day.foods || []).some((f) => f.fb != null)) return "";
        const fbSum = (day.foods || []).reduce((a, f) => a + (Number(f.fb) || 0), 0);
        const met = fbSum >= FIBER_GOAL;
        return `<div style="display:flex;align-items:center;gap:10px;margin-top:10px">
          <div style="flex-shrink:0;font-size:13px;color:var(--muted)">🌾 繊維</div>
          <div class="hbar" style="position:relative;overflow:hidden">
            <div class="fill" style="width:${Math.min(fbSum / FIBER_GOAL, 1) * 100}%;background:${met ? "var(--green)" : "#C98C5F"}"></div>
          </div>
          <span class="mono" style="flex-shrink:0;font-size:14px;color:${met ? "var(--green)" : "var(--muted)"}">${fbSum}/${FIBER_GOAL}g${met ? " ✓" : ""}</span>
        </div>`;
      })()}
      ${(() => {
        // v5.8 §1 脂質：合計gを小さく数字で出すだけ（バー・警告・色分けなし＝単日無罪）。fを持つ食品がある日だけ表示
        if (!(day.foods || []).some((x) => x.f != null)) return "";
        const fSum = (day.foods || []).reduce((a, x) => a + (Number(x.f) || 0), 0);
        return `<div style="font-size:12px;color:var(--muted);margin-top:6px">脂質 合計 <span class="mono">${fSum}</span>g（評価は月次）</div>`;
      })()}
    </div>`;
      const gauge = gaugeBig ? `
    <div class="gaugewrap" ${achieved ? `data-gaugetoggle style="cursor:pointer"` : ""}>
      <div class="gauge">
        <div class="tube"><div class="fill" style="height:${pct}%;background:${barColor}"></div></div>
        <div class="floorline" style="bottom:${floorPct}%"></div>
        <div class="ceilline"></div>
      </div>
      <div class="gmain">
        <div class="glabel">たんぱく質${achieved ? `<span class="chev" style="float:right;font-weight:400">▾</span>` : ""}</div>
        <div><span class="gnum mono" style="color:${barColor}">${total}</span><span class="gunit mono"> g</span></div>
        <div class="gtarget">今日の目標 ${target}g（${actLabel(day)}）</div>
        <div class="statusrow">
          <span class="box ${hitFloor?"on":""}">${hitFloor?"✓":""}</span>
          <span>基準 ${G.pBase}g</span>
          <span class="detail mono" style="color:${hitFloor?"var(--green)":"var(--muted)"}">${hitFloor?"到達 · 合格":`あと ${G.pBase-total}g`}</span>
        </div>
        <div class="statusrow" style="opacity:${active?1:.5}">
          <span class="box ${hitCeil?"on":""}">${hitCeil?"✓":""}</span>
          <span>筋トレ・高強度日 ${G.pTrain}g</span>
          <span class="detail mono" style="color:${hitCeil?"var(--green)":"var(--muted)"}">${hitCeil?"到達":`あと ${G.pTrain-total}g`}</span>
        </div>
        ${wavg != null ? `<div class="weekavg">直近7日平均　<span class="mono" style="color:var(--text);font-size:16px">${wavg}g</span></div>` : ""}
      </div>
    </div>` : `
    <div class="card" data-gaugetoggle style="margin:8px 16px 0;padding:10px 14px;cursor:pointer">
      <div style="display:flex;align-items:center;gap:8px;min-width:0">
        <span style="font-size:14px;color:var(--muted);flex-shrink:0">たんぱく質</span>
        <span class="mono" style="font-size:20px;font-weight:700;color:var(--green)">${total}<small style="font-size:13px;font-weight:400"> g</small></span>
        <span style="font-size:13px;color:var(--green);overflow:hidden;text-overflow:ellipsis;white-space:nowrap">✓ 目標達成（${target}g）</span>
        <span class="chev" style="margin-left:auto">▸</span>
      </div>
      <div class="hbar" style="margin-top:8px;height:6px"><div class="fill" style="width:${pct}%;background:var(--green)"></div></div>
    </div>`;
      return gaugeBig ? gauge + carbCard(false) : carbCard(true) + gauge;
    })()}
    ${(() => {
      // v4.1 今日の挙上：タップ4回で1種目（種目→重さ→回数→記録）。種目選択で前回値プリセット＝前回と同じなら2タップ。
      // フリーテキスト（下部バー）は例外用として維持。誤記録は行の長押しで削除
      const master = liftMaster();           // 種目の解決は全マスタ（過去種目・テキスト経由も開ける）
      const choices = liftChoicesFor(day);   // チップは当日のactで絞る（ジム日はその日の種目）
      const lifts = day.lifts || [];
      const exDef = liftEx ? master.find((e) => e.id === liftEx) : null;
      const rows = lifts.map((r, i) => {
        const j = judgeLift(r, liftPrev(r.ex, key, i));
        const jTxt = j && j.up ? `<span style="font-size:13px;color:var(--green);flex-shrink:0">🎉前回${esc(j.prevTxt)}から前進</span>`
          : j && j.keep ? `<span style="font-size:13px;color:var(--muted);flex-shrink:0">前回と同じ（維持）</span>` : "";
        return `<div data-liftrow="${i}" title="長押しで削除" style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:5px 0;user-select:none;-webkit-user-select:none;cursor:pointer">
          <span class="mono" style="font-size:13px;color:var(--muted);flex-shrink:0">${r.t ? esc(r.t) : "--:--"}</span>
          <span style="font-size:15px;min-width:0">${esc(liftLabel(r.ex))} <b class="mono">${esc(fmtLoadConv(r.ex, r.load))} ${esc(liftRepsSets(r))}</b></span>
          ${jTxt}
        </div>`;
      }).join("");
      const loads = exDef ? (exDef.loads || LIFT_LOADS_ALL).slice() : [];
      if (exDef && liftLoad != null && !loads.includes(liftLoad)) loads.push(liftLoad);
      const repsList = [...new Set([3, 5, 6, 8, 10, 12].concat(liftReps != null ? [Number(liftReps)] : []))].sort((a, b) => a - b);
      const setsList = [...new Set([1, 2, 3, 5].concat(liftSets != null ? [Number(liftSets)] : []))].sort((a, b) => a - b); // 1＝最終セットのみ記録（ジム運用）
      // 前回記録の明示表示（日付つき・その日自身の記録は前回と呼ばない）。「今日は何を超えるか」をその場で確認できるように
      const prevInfo = exDef ? liftLatestBefore(liftEx, key) : null;
      // プリセット（前回値そのまま）と表示中の前回が一致するときだけ「（選択済み）」を名乗る
      const presetIsPrev = prevInfo && String(prevInfo.r.load) === String(liftLoad) && Number(prevInfo.r.reps) === Number(liftReps);
      // 前進の目安＝ダブルプログレッション。疲労日に下げるのも正しい調整（v3.3）。ジム種目は記録のみ＝目安を出さない（v5.2 §5）
      const nextHint = (() => {
        if (!prevInfo || !exDef || exDef.gym) return "";
        const parts = liftHintParts(exDef, prevInfo.r);
        return parts.length ? `　·　前進の目安 <span class="mono">${esc(parts.join(" / "))}</span>` : "";
      })();
      return `
    <div class="section" style="padding-top:10px;padding-bottom:0">
      <div class="card" style="padding:10px 14px 12px">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px">
          <span style="font-size:14px;color:var(--muted)">🏋️ 今日の挙上 — タップで記録</span>
          <button class="btn-s" data-lifttext style="height:26px;padding:0 6px;border:none">テキスト入力 ›</button>
        </div>
        ${rows ? `<div style="margin-top:4px">${rows}</div>` : ""}
        <div class="movechips" style="padding:8px 0 0">
          <span class="mclabel">種目</span>
          ${choices.map((e) => `<button class="chip ${liftEx === e.id ? "on" : ""}" data-liftex="${esc(e.id)}">${esc(e.label)}</button>`).join("")}
          <button class="chip" data-liftadd>＋…</button>
        </div>
        ${exDef ? `
        <div style="font-size:12.5px;color:var(--muted);padding:7px 2px 0;line-height:1.7">${prevInfo
          ? `前回：<span class="mono" style="color:var(--text)">${esc(prevInfo.k.slice(5).replace("-", "/"))} ${esc(fmtLoadConv(liftEx, prevInfo.r.load))} ${esc(liftRepsSets(prevInfo.r))}</span>${presetIsPrev ? "（選択済み）" : ""}${nextHint}<br>${exDef.gym ? "負荷は指導員の指示どおりでOK（最終セットのみ記録）" : "疲労が残る日は一段軽くするのも正しい調整です"}`
          : ((day.lifts || []).some((r) => r && r.ex === liftEx) ? "今日が初回の記録です（記録し直すと上書きされます）" : "この種目は初記録です")}</div>
        <div class="movechips" style="padding:6px 0 0">
          <span class="mclabel">重さ</span>
          ${loads.map((l) => `<button class="chip ${liftLoad === l ? "on" : ""}" data-liftload="${esc(l)}">${esc(fmtLoad(l))}</button>`).join("")}
        </div>
        <div class="movechips" style="padding:6px 0 0">
          <span class="mclabel">回数</span>
          ${repsList.map((n) => `<button class="chip ${Number(liftReps) === n ? "on" : ""}" data-liftreps="${n}">${n}</button>`).join("")}
          <span class="mclabel">×セット</span>
          ${setsList.map((n) => `<button class="chip ${Number(liftSets) === n ? "on" : ""}" data-liftsets="${n}">${n}</button>`).join("")}
          <button class="btn-s" data-liftsave style="margin-left:auto">記録</button>
        </div>` : ""}
      </div>
    </div>`;
    })()}
    ${(day.steps != null && day.steps >= STEP_NOTE_MIN && !active) ? `
    <div class="walknote">👣 歩数 ${day.steps.toLocaleString()}歩（参考）。休養日ですが活動量が多い日です。糖質＋40〜50gを目安に補給してOK（目標値は変わりません）。</div>` : ""}

    <div class="pills">
      <div class="pill ${hasVeg?"on":""}"><span class="ico">🥬</span>緑黄色野菜</div>
      <div class="pill ${hasOm?"on":""}"><span class="ico">🐟</span>オメガ3</div>
      <div class="pill ${hasFi?"on":""}"><span class="ico">🌾</span>食物繊維</div>
      <button class="pill ${creatineOn(day)?"on":""}" data-supp="creatine"><span class="ico">💊</span>クレアチン</button>
      <button class="pill ${vitdOn(day)?"on":""}" data-supp="vitd"><span class="ico">☀️</span>ビタミンD</button>
    </div>
    ${(() => {
      const auto = [];
      if (day.creatine == null && hasCreatineFood(day)) auto.push("💊クレアチン");
      if (day.vitd == null && hasVitdFood(day)) auto.push("☀️ビタミンD");
      return auto.length ? `<div class="walknote">${auto.join("・")} は食事記録から自動チェック済み。</div>` : "";
    })()}
    ${(() => {
      // §4-4 測定ティッカー（③ストックへの入口。ホームでは1行だけ・リマインドは日曜夜のみ）
      const done = measThisWeek(key);
      // v5.4 §3：腹囲・胸囲も週1項目に（測定条件つき。入力は「腹囲 80 胸囲 95」でmeas.waist/chestへ）
      const w = weekInfo(key);
      let waistDone = false;
      for (let i = 0; i < w.dayN; i++) {
        const dd = data[toKey(new Date(w.start.getFullYear(), w.start.getMonth(), w.start.getDate() + i))];
        if (dd && dd.meas && (dd.meas.waist != null || dd.meas.chest != null)) { waistDone = true; break; }
      }
      const items = [["握力", done.grip], ["膝壁", done.knee], ["ハング", done.hang], ["腹囲", waistDone]];
      const allDone = items.every(([, d]) => d);
      const now = new Date();
      const sundayNight = isToday && now.getDay() === 0 && now.getHours() >= 18 && !allDone;
      return `<button class="pacesum ${allDone ? "done" : ""}" data-measjump style="margin-top:8px"><span class="txt">📏 今週の測定：${items.map(([l, d]) => `${l} ${d ? "✓" : "未"}`).join(" ／ ")}${sundayNight ? "　— 今夜どれか1つどうぞ" : ""}</span><span class="more">測定 ›</span></button>
      ${sundayNight && !waistDone ? `<div class="walknote">📏 今日は腹囲・胸囲を測る日：朝・食前・へそ位置・力を抜いて（9/3基準と同条件）。「腹囲 80 胸囲 95」で記録できます。</div>` : ""}`;
    })()}

    <div class="foodlist">
      ${(() => {
        // 食事・食後運動・実績トグルの運動を同じ時間軸に交ぜて表示（血糖は時系列の現象のため）。時刻なしは末尾・深夜0〜3時はその日の最後
        const tmin = (t) => { const m = /^(\d{1,2}):(\d{2})$/.exec(t || ""); return m ? lateMin(Number(m[1]) * 60 + Number(m[2])) : Infinity; };
        const ACT_ICON = { trainGymA: "🏋️", trainGymB: "🏋️", homeA: "💪", homeB: "💪", homeC: "💪", trainA: "💪", trainB: "💪", climb: "🧗", jiujitsu: "🥋", mountain: "⛰", aerobic: "🏃" };
        const rows = day.foods.map((f, i) => ({ o: "f", t: f.t, i, f }))
          .concat((day.moves || []).map((mv, i) => ({ o: "m", t: mv.t, i, mv })))
          .concat(dayActs(day).map((a) => ({ o: "a", t: (day.actTimes || {})[a] ?? null, a })));
        // AI解析待ち・エラーのゴースト行（この日に送信した分だけ）。確定行の後ろに置く
        const ghost = aiJobs.filter((j) => j.key === key && j.kind !== "sheet").map((j) => `
          <div class="foodrow" style="opacity:.8">
            <span class="timechip mono" style="border-style:dashed">${esc(j.hhmm || "--:--")}</span>
            <div class="foodname">${j.state === "error"
              ? `<button data-aiqretry="${j.id}" style="background:none;border:none;padding:0;text-align:left;cursor:pointer;color:var(--amber);font-size:14px;line-height:1.5;font-family:inherit">⚠️ ${esc((j.kind === "photo" ? "📷写真" : j.text).slice(0, 22))}：${esc(j.err || "")}</button>`
              : `<span class="nm" style="color:var(--muted)"><span class="spin">◐</span> ${j.kind === "photo" ? "📷 写真を解析中…" : `概算中… 「${esc(j.text.slice(0, 18))}」`}</span>`}</div>
            <div class="foodnums"><button class="delbtn" data-aiqdel="${j.id}">✕</button></div>
          </div>`).join("");
        if (!rows.length && !ghost) return `<div class="emptymsg">まだ記録がありません。写真か一言でどうぞ。</div>`;
        rows.sort((a, b) => tmin(a.t) - tmin(b.t));
        return ghost + rows.map((r) => r.o === "f" ? `
          <div class="foodrow">
            <button class="timechip mono" data-ftime="${r.i}" title="タップで時刻を修正">${r.f.t ? esc(r.f.t) : "--:--"}</button>
            <div class="foodname"><span class="nm">${esc(r.f.name)}</span><span class="badges">${r.f.veg?"🥬":""}${r.f.omega3?"🐟":""}${r.f.fiber?"🌾":""}${r.f.src==="master"?'<span style="font-size:9px;color:var(--muted);border:1px solid var(--muted);border-radius:4px;padding:0 3px;margin-left:3px;vertical-align:1px">公式</span>':""}${SOUP_RE.test(r.f.name||"")?`<button data-soup="${r.i}" style="font-size:10px;padding:1px 7px;margin-left:5px;border-radius:9px;border:1px solid ${r.f.soupLeft?"var(--green)":"var(--muted)"};background:none;color:${r.f.soupLeft?"var(--green)":"var(--muted)"}">${r.f.soupLeft?"スープ残し✓":"スープ残した？"}</button>`:""}${(r.f.basis==="assumed"||r.f.basis==="photo")&&Number(r.f.g)>0?`<button data-fgram="${r.i}" title="タップでグラム数を修正" style="font-size:10px;padding:1px 7px;margin-left:5px;border-radius:9px;border:1px dashed var(--muted);background:none;color:var(--muted)">約${r.f.g}g（仮定）</button>`:""}</span></div>
            <div class="foodnums">
              <span class="mono" style="color:var(--ice);font-size:17px">${r.f.p}<small style="color:var(--muted)">P</small></span>
              <span class="mono" style="color:var(--muted);font-size:15px">${r.f.c ?? 0}<small>C</small></span>
              <button class="delbtn" data-del="${r.i}">🗑</button>
            </div>
          </div>` : r.o === "m" ? `
          <div class="foodrow">
            <button class="timechip mono" data-mtime="${r.i}" title="タップで時刻を修正">${r.mv.t ? esc(r.mv.t) : "--:--"}</button>
            <div class="foodname"><span class="nm" style="color:var(--ice)">${r.mv.kind === "squat" ? "💪 スクワット" : "🚶 散歩"}<small style="color:var(--muted)"> ${r.mv.min}分</small></span></div>
            <div class="foodnums"><button class="delbtn" data-mdel="${r.i}">🗑</button></div>
          </div>` : `
          <div class="foodrow">
            <button class="timechip mono" data-atime="${r.a}" title="タップで時刻を修正">${r.t ? esc(r.t) : "--:--"}</button>
            <div class="foodname"><span class="nm" style="color:${r.a === "aerobic" ? "var(--ice)" : "var(--amber)"}">${ACT_ICON[r.a] || "🏃"} ${DAY_LABEL[r.a] || r.a}</span></div>
            <div class="foodnums"></div>
          </div>`).join("");
      })()}
    </div>
    <div class="movechips">
      <span class="mclabel">🚶 食後の運動</span>
      <button class="chip" data-movechip="walk:10">10分</button>
      <button class="chip" data-movechip="walk:15">15分</button>
      <button class="chip" data-movechip="walk:30">30分</button>
      <button class="chip" data-movechip="squat:3">💪 スクワット</button>
    </div>
    <div class="movechips" style="padding-top:6px">
      <span class="mclabel">🥋 柔術復帰ドリル</span>
      <button class="chip ${day.drill ? "on" : ""}" data-drillchip>${day.drill ? "✓ ドリル済" : "ドリル済"}</button>
      <span class="mclabel mono">今週 ${weeklyDrill(key)}／1〜2</span>
    </div>
    ${(() => {
      const cfg = bgCfg();
      if (!cfg) return ""; // 係数未登録＝機能非表示（実験期間中のOFFを兼ねる）
      const bg = bgCurveSvg(cfg, day);
      const col = !bg ? "var(--muted)" : bg.peak < 140 ? "var(--green)" : bg.peak <= 180 ? "var(--amber)" : "var(--red)";
      return `<div class="section" style="padding-top:12px;padding-bottom:${bgOpen ? 8 : 0}px">
      <button class="seclabel fold" data-bgtoggle><span class="foldlabel">🩸 血糖予報</span><span class="foldsum mono" style="color:${col}">${bg ? `ピーク目安 ${bg.peak}` : "—"}</span><span class="chev">${bgOpen ? "▾" : "▸"}</span></button>
      ${bgOpen ? (bg ? `<div class="card" style="padding:8px 10px 6px">${bg.svg}
        <div style="display:flex;align-items:center;gap:8px">
          <div style="flex:1;font-size:11px;color:var(--muted);margin-top:2px">推定カーブ（実測が常に正・医療判断には使わない）。ベース${Number(cfg.base)}／🟡140・🔴180／🚶=運動記録</div>
          <button class="btn-s" data-bgrefresh ${syncState === "busy" ? "disabled" : ""}>${syncState === "busy" ? '<span class="spin">◐</span> 更新中…' : "更新"}</button>
        </div>
      </div>` : `<div class="hint" style="margin:4px 0 0">時刻つきの食事記録があるとカーブが出ます。</div>`) : ""}
    </div>`;
    })()}

    ${day.foods.length ? `
      <div class="bakaobox">
        ${day.comment ? `
          <div class="bakaocard">
            <div class="bakaotitle">🥗 ばかおの一言</div>
            <div class="bakaotext">${esc(day.comment)}</div>
            <button class="btn-s" data-bakao ${commentBusy?"disabled":""} style="margin-top:8px">${commentBusy?'<span class="spin">◐</span> 更新中…':"評価を更新"}</button>
          </div>` : `
          <button class="bakaobtn" data-bakao ${commentBusy?"disabled":""}>${commentBusy?'<span class="spin">◐</span> ばかおが見ています…':"💬 ばかおの一言評価をもらう"}</button>`}
      </div>` : ""}

    <div class="tiles">
      <div class="tile">
        <span class="ico">🌙</span>
        <input class="tileinput mono" data-field="sleep" inputmode="decimal" placeholder="—" value="${day.sleep ?? ""}">
        <span class="tilelabel">睡眠 h</span>
      </div>
      <div class="tile">
        <span class="ico">⚖️</span>
        <input class="tileinput mono" data-field="weight" inputmode="decimal" placeholder="—" value="${fmt1(day.weight)}">
        <span class="tilelabel">体重 kg</span>
        ${w7 != null ? `<span class="tilelabel mono">7日平均 ${w7}</span>` : ""}
      </div>
    </div>
    ${(() => {
      // §5-3 増量サマリカード：体重記録がある時だけ。ペースは7日移動平均の30日前比
      const bp = bulkPace();
      if (bp.cur == null) return "";
      const pace = bp.delta;
      // v4.2 §4：日常は沈黙——日々のペースの良し悪しは裁定しない（方向判定は月次エンジン＝気流欄が担当）。ここは事実のみ
      const paceTxt = pace == null ? `<span style="color:var(--muted)">ペース算出はデータ30日分から</span>`
        : `<span style="color:var(--muted)">今月 <b class="mono" style="color:var(--text)">${pace >= 0 ? "+" : ""}${pace.toFixed(1)}</b>kg（方向の判定は月次・上の気流欄）</span>`;
      const mus = latestBody("muscle");
      const fat = latestBody("fatpct");
      // v5.7 §1-2：維持モードは箱（7日平均の審判）。箱内＝緑✓・はみ出し＝注意の一言（単日は無罪）。旧「目標64.5」「64kg中間評価」表示は役目を終えた
      const mnt = isMaintPhase();
      const mb = bulkCfg().maint_box;
      const inBox = mnt && bp.cur >= mb.low && bp.cur <= mb.high;
      return `<div class="section" style="padding-top:0;padding-bottom:8px"><div class="card" style="padding:12px 14px">
        <div style="font-size:15px">⚖️ <b class="mono">${fmt1(day.weight) || "—"}</b>kg（7日平均 <b class="mono" style="${mnt ? `color:${inBox ? "var(--green)" : "var(--amber)"}` : ""}">${bp.cur.toFixed(1)}</b>）｜${mnt ? `箱 <b class="mono">${mb.low}〜${mb.high}</b>${inBox ? ` <span style="color:var(--green)">✓</span>` : ""}` : `目標 <b class="mono">${GOALS.weightTarget}</b>`}</div>
        ${mnt && !inBox ? `<div style="font-size:13px;color:var(--amber);margin-top:4px">箱の${bp.cur > mb.high ? "上" : "下"}側（7日平均）— 単日は無罪。調整は月次判定で</div>` : ""}
        <div style="font-size:13px;margin-top:6px">${paceTxt}</div>
        ${mus ? `<div style="font-size:13px;color:var(--muted);margin-top:4px">筋量 <b class="mono" style="color:var(--green)">${mus.v}</b>kg${fat ? ` ・体脂肪 <b class="mono">${fat.v}</b>%` : ""}</div>` : ""}
        ${!mnt && onceNote("mealog:mid64", "mid64", bp.cur >= GOALS.midReview) ? `<div style="font-size:13px;color:var(--green);margin-top:4px">📍 ${GOALS.midReview}kg到達。パフォーマンス再評価のタイミングです（チーム会議へ）。</div>` : ""}
      </div></div>`;
    })()}
    ${(() => {
      // v3.3 §4：片手スイング24kg×左右8回の記録で32kg KBの購入条件達成を一度だけ案内
      const hit = Object.values(data).some((dd) => dd && dd.meas && Number(dd.meas.swing1Kg) >= 24 && Number(dd.meas.swing1R) >= 8 && Number(dd.meas.swing1L) >= 8);
      return onceNote("mealog:kb32", "kb32", hit) ? `<div class="walknote">🏋️ 片手スイング24kg×8回の記録を確認。32kg KBの購入条件を満たしました（16kgはW-up・疲労日用で現役維持）。</div>` : "";
    })()}

    <div class="section" style="padding-bottom:8px">
      <div class="seclabel">測定データ（InBody・Fitbit等のスクショ）</div>
      <div class="card" style="margin-top:10px;padding:12px 14px;display:flex;align-items:center;gap:12px">
        <button class="iconbtn m" data-inbody ${busy?"disabled":""}>📊</button>
        <div style="flex:1;font-size:15px;color:var(--muted)">
          ${(day.muscle != null || day.fatpct != null || day.bedtime || day.waketime || day.rhr != null || day.steps != null)
            ? `<span style="color:var(--text)">${day.muscle != null ? `筋量 <b class="mono" style="color:var(--green)">${day.muscle}</b>kg` : ""}${day.fatpct != null ? ` ・体脂肪 <b class="mono" style="color:var(--ice)">${day.fatpct}</b>%` : ""}${(day.bedtime || day.waketime) ? `<br>睡眠 <b class="mono" style="color:var(--violet)">${day.bedtime ?? "—"}〜${day.waketime ?? "—"}</b>（目標2:30〜9:30）` : ""}${day.rhr != null ? ` ・安静時心拍 <b class="mono" style="color:var(--ice)">${day.rhr}</b>bpm` : ""}${day.steps != null ? `<br>歩数 <b class="mono" style="color:var(--text)">${day.steps.toLocaleString()}</b>歩<span style="color:var(--muted)">（参考表示）</span>` : ""}</span>`
            : "体組成計や睡眠トラッカーのスクショから、体重・筋量・体脂肪・睡眠・就寝起床・心拍・歩数を自動記録します。ジムの記録用紙（紙）の写真も読み取れます（最新の記入列の最終セットを挙上に記録・A/B自動判定）。"}
        </div>
        ${(day.weight != null || day.muscle != null || day.fatpct != null || day.sleep != null || day.bedtime || day.waketime || day.rhr != null || day.steps != null)
          ? `<button class="delbtn" data-measdel title="この日の測定データを削除">🗑</button>` : ""}
      </div>
      <input class="setinput" data-mood placeholder="体調ひとこと（任意。例：すっきり／だるい）"
        value="${esc(day.mood || "")}" style="margin-top:8px;font-size:15px">
    </div>

    ${(() => {
      const mini = PACE.map((row) => {
        const n = pc[row.key];
        const hi = row.max || row.target;
        const col = n > hi ? "var(--amber)" : row.color;
        return `<span class="dot" style="${n >= row.target ? `background:${col};border-color:${col}` : `border-color:${col}`}"></span>`;
      }).join("");
      const nMet = PACE.filter((row) => pc[row.key] >= row.target).length;
      return `<div class="section" style="padding-top:0;padding-bottom:${paceOpen ? 8 : 14}px">
      <button class="seclabel fold" data-pacetoggle><span class="foldlabel">今週の食材ペース${paceOpen ? `（月〜日・${wd}曜＝${wi.dayN}日目）` : ""}</span>${paceOpen ? "" : `<span class="minidots">${mini}</span><span class="foldsum mono" style="color:${nMet === PACE.length ? "var(--green)" : "var(--muted)"}">${nMet}/${PACE.length}</span>`}<span class="chev">${paceOpen ? "▾" : "▸"}</span></button>
      ${paceOpen ? `<div class="card pacebox">
        ${PACE.map((row) => {
          const n = pc[row.key];
          const hi = row.max || row.target;
          const met = n >= row.target && n <= hi;
          const over = n > hi;
          const dots = Array.from({ length: Math.max(hi, n) }).map((_, i) =>
            `<span class="dot" style="${i < n ? `background:${over && i >= hi ? "var(--amber)" : row.color};border-color:${over && i >= hi ? "var(--amber)" : row.color}` : i < row.target ? `border-color:${row.color}` : "opacity:.4"}"></span>`).join("");
          const range = row.max ? `${row.target}〜${row.max}` : `${row.target}`;
          const stat = over ? `${n}/${range}・今週は十分` : met ? `達成 ${n}/${range}` : `${n}/${range}・あと${row.target - n}`;
          return `<div class="pacerow">
            <span class="pacename">${row.label}</span>
            <div class="dots">${dots}</div>
            <span class="pacestat mono ${met?"met":""}" ${over?`style="color:var(--amber)"`:""}>${stat}</span>
          </div>`;
        }).join("")}
      </div>
      <div class="pacenote">目安：鯖缶・青魚2・ナッツ3・きのこ2・納豆/豆腐3・貝/レバー1（レバーは50〜80g/回・週2上限）・海藻3・柑橘/C源5／週。乳製品・緑黄色野菜・卵は習慣化済みのため卒業。月曜に0から再スタート、日曜が締め${wi.remain > 0 ? `（今週あと${wi.remain}日）` : "（今日が最終日）"}</div>
      ${(() => {
        // v5.7 §4：週次サマリ＝即席麺・ラーメン系の回数とスープ残し回数（事実のみ・裁定しない）
        let soup = 0, left = 0;
        for (let i = 0; i < wi.dayN; i++) {
          const dd = data[toKey(new Date(wi.start.getFullYear(), wi.start.getMonth(), wi.start.getDate() + i))];
          ((dd && dd.foods) || []).forEach((f) => { if (SOUP_RE.test(f.name || "")) { soup++; if (f.soupLeft) left++; } });
        }
        return soup ? `<div class="pacenote" style="margin-top:6px">🍜 即席麺・ラーメン系 今週${soup}回・うちスープ残し${left}回（任意記録・塩分の簡易監査）</div>` : "";
      })()}
      ${(() => {
        // v5.4 §2：増える5条件の5灯（C→トレ→睡眠のデバッグ順を画面が教える。消灯も事実のみ）
        const L = thriveLights(key);
        const lamp = (x) => x.na ? "▫️" : x.on ? "🟢" : "⚪";
        const onN = [L.c, L.t, L.p, L.s, L.w].filter((x) => x.on).length;
        return `<div class="pacenote" style="margin-top:6px">🪽 増える5条件（直近7日・${onN}灯）：C${lamp(L.c)}${L.c.fact}・ト${lamp(L.t)}${L.t.fact}・P${lamp(L.p)}${L.p.fact}・眠${lamp(L.s)}${L.s.fact}・腹${lamp(L.w)}${L.w.fact}</div>`;
      })()}` : ""}
    </div>`;
    })()}

    ${(() => {
      // v5.8 §4（2026-12-19本人決定で反転）：既定＝集計対象。曖昧な日だけ1タップで月次集計から除外する
      const excluded = day.complete === false;
      return `<div class="section" style="padding-top:0;padding-bottom:8px">
      <div class="card" style="padding:10px 14px;display:flex;justify-content:space-between;align-items:center">
        <span style="font-size:13.5px;color:${excluded ? "var(--amber)" : "var(--muted)"}">${excluded ? "🚫 この日は月次集計から除外中" : "📒 記録が曖昧な日は月次集計から除外できます"}</span>
        <button class="setbtn ${excluded ? "" : "ghost"}" data-complete style="flex-shrink:0">${excluded ? "戻す" : "この日を除外"}</button>
      </div></div>`;
    })()}

    <div class="stickybar">
      <div class="inputrow">
        <button class="iconbtn" data-photo title="食事の写真">📷</button>
        <button class="iconbtn" data-inbody title="測定スクショ（体重・歩数・睡眠等）">📊</button>
        <textarea class="mealinput" rows="2" placeholder="食べたもの／散歩30分／体重60.2">${esc(inputText)}</textarea>
        <button class="sendbtn" data-send>⏎</button>
      </div>
      <div class="hint">${apiKey() ? "食事はAIが自動概算（送信したら待たずに次の操作OK）。「散歩30分」「体重60.2」「睡眠7.5」もここで。" : "「散歩30分」「体重60.2」「睡眠7.5」は登録なしで使えます。AI概算には設定タブでAPIキー登録が必要。"}</div>
      ${errMsg ? `<div class="errmsg">${esc(errMsg)}</div>` : ""}
      ${aiJobs.filter((j) => j.kind === "sheet").map((j) => j.state === "error"
        ? `<div class="errmsg">📊 ${esc(j.err || "読み取りができませんでした")}　<button class="btn-s" data-aiqretry="${j.id}">再試行</button> <button class="btn-s" data-aiqdel="${j.id}">✕</button></div>`
        : `<div class="hint"><span class="spin">◐</span> 📊 画像を読み取り中…（待たずに操作できます）</div>`).join("")}
    </div>
  `;
}

// ---------- 測定ビュー（③身体能力ストック。フローと混ぜない専用画面） ----------
// 2系列（右/左）対応の折れ線。x座標は実際の日付位置（欠測期間の傾きを歪めない）
function measChart(def, series, spanDays) {
  const pts = series.map((s) => {
    const dif = spanDays - 1 - Math.round((logicalToday() - new Date(s.key.split("-")[0], s.key.split("-")[1] - 1, s.key.split("-")[2])) / 86400000);
    const lb = `${Number(s.key.split("-")[1])}/${Number(s.key.split("-")[2])}`;
    return def.sides
      ? { di: dif, label: lb, R: s.m[def.key + "R"], L: s.m[def.key + "L"] }
      : def.dual
      ? { di: dif, label: lb, R: s.m[def.key], L: s.m[def.key + "W"] }
      : { di: dif, label: lb, R: s.m[def.key] };
  }).filter((p) => p.R != null || p.L != null);
  if (!pts.length) return `<div style="font-size:14px;color:var(--muted);padding:10px 0">${def.empty || `まだ記録がありません。下のフォームか入力欄（例：「${def.label === "握力" ? "握力 右44 左44" : def.label === "デッドハング" ? "ハング 35秒" : def.label === "ディップス" ? "ディップス 9回" : def.sides ? def.label + " 右9 左8.5" : def.label + " 15"}」）でどうぞ。`}</div>`;
  const W = 448, H = 140, padL = 36, padB = 18, padT = 10;
  const vs = pts.flatMap((p) => [p.R, p.L]).filter((v) => v != null).concat(def.target != null ? [def.target] : []);
  const lo = Math.min(...vs) - 1, hi = Math.max(...vs) + 1;
  const x = (p) => padL + (W - padL - 8) * (spanDays === 1 ? 0.5 : p.di / (spanDays - 1));
  const y = (v) => padT + (H - padT - padB) * (1 - (v - lo) / (hi - lo));
  const line = (k, color) => {
    const sp = pts.filter((p) => p[k] != null);
    if (!sp.length) return "";
    return `<path d="${sp.map((p, i) => `${i ? "L" : "M"}${x(p).toFixed(1)},${y(p[k]).toFixed(1)}`).join(" ")}" fill="none" stroke="${color}" stroke-width="2"/>` +
      sp.map((p) => `<circle cx="${x(p).toFixed(1)}" cy="${y(p[k]).toFixed(1)}" r="3" fill="${color}"/>`).join("");
  };
  const anch = (px) => px - padL < 16 ? "start" : (W - 8) - px < 16 ? "end" : "middle";
  const labels = pts.map((p, i) => (pts.length <= 6 || i === 0 || i === pts.length - 1)
    ? `<text x="${x(p).toFixed(1)}" y="${H-4}" font-size="13" fill="#8598A6" text-anchor="${anch(x(p))}">${p.label}</text>` : "").join("");
  const axis = [lo, (lo + hi) / 2, hi].map((v) =>
    `<text x="${padL-5}" y="${(y(v)+3).toFixed(1)}" font-size="13" fill="#8598A6" text-anchor="end">${v.toFixed(1)}</text>`).join("");
  const grid = [lo, (lo + hi) / 2, hi].map((v) =>
    `<line x1="${padL}" x2="${W-8}" y1="${y(v).toFixed(1)}" y2="${y(v).toFixed(1)}" stroke="#2E3E4C" stroke-width=".6" opacity=".8"/>`).join("");
  const tgt = def.target != null ? `<line x1="${padL}" x2="${W-8}" y1="${y(def.target).toFixed(1)}" y2="${y(def.target).toFixed(1)}" stroke="#7FD68B" stroke-width="1.5" stroke-dasharray="4 3"/><text x="${W-8}" y="${(y(def.target)-4).toFixed(1)}" font-size="12" fill="#7FD68B" text-anchor="end">目標 ${def.target}</text>` : "";
  const twoSeries = def.sides || def.dual;
  const legend = def.dual ? def.dual : ["右", "左"];
  return `<svg viewBox="0 0 ${W} ${H}" style="width:100%;height:auto;margin-top:8px">
    ${grid}${axis}${tgt}${line("R", "#5FC9DE")}${twoSeries ? line("L", "#9D8CE0") : ""}${labels}
  </svg>${twoSeries ? `<div class="chartnote"><span style="color:#5FC9DE">━ ${legend[0]}</span>　<span style="color:#9D8CE0">━ ${legend[1]}</span></div>` : ""}`;
}
// 測定トレンド：代表値（両側平均）の前回比と連続低下数。better="down"は小さいほど良い種目
function measTrend(def, series) {
  // dual（ディップス）は自重系列のみでトレンドを取る（加重はY軸が別）
  const rep = series.map((s) => {
    const vs = def.sides ? [s.m[def.key + "R"], s.m[def.key + "L"]].filter((v) => v != null) : [s.m[def.key]].filter((v) => v != null);
    return vs.length ? { key: s.key, v: vs.reduce((a, b) => a + b, 0) / vs.length } : null;
  }).filter(Boolean);
  if (!rep.length) return null;
  const last = rep[rep.length - 1], prev = rep.length > 1 ? rep[rep.length - 2] : null, base = rep[0];
  let decl = 0;
  for (let i = rep.length - 1; i > 0; i--) {
    const d = rep[i].v - rep[i - 1].v;
    if (def.better === "down" ? d > 0 : d < 0) decl++; else break;
  }
  return { last, prev, base, decl, n: rep.length };
}
function renderMeasure() {
  const SPAN = 92; // 直近3ヶ月
  const series = measSeries(SPAN);
  const todayKey = toKey(logicalToday());
  const todayMeas = (data[todayKey] && data[todayKey].meas) || {};
  const cards = MEAS_DEF.map((def) => {
    const tr = measTrend(def, series);
    const fmtV = (v) => v == null ? "—" : (Math.round(v * 10) / 10) + "";
    let head = "", note = "";
    if (tr) {
      const latest = series[series.length - 1] && series.filter((s) => (def.sides ? s.m[def.key + "R"] != null || s.m[def.key + "L"] != null : s.m[def.key] != null)).slice(-1)[0];
      const lv = latest ? latest.m : {};
      head = def.sides
        ? `<b class="mono" style="font-size:20px">${fmtV(lv[def.key + "R"])}</b><small style="color:var(--muted)">右</small> <b class="mono" style="font-size:20px">${fmtV(lv[def.key + "L"])}</b><small style="color:var(--muted)">左</small> <small class="mono" style="color:var(--muted)">${def.unit}</small>`
        : `<b class="mono" style="font-size:20px">${fmtV(lv[def.key])}</b> <small class="mono" style="color:var(--muted)">${def.unit}</small>`;
      if (tr.prev) {
        const d = tr.last.v - tr.prev.v;
        const good = def.better === "down" ? d < 0 : d > 0;
        const dTxt = `${d > 0 ? "+" : ""}${(Math.round(d * 10) / 10)}${def.unit}`;
        // 上向きは必ず肯定。停滞・低下は事実のみ淡々と（責めない）。3回連続低下のみ疲労の可能性に触れる
        // better:"none"（腹囲）は質の指標なので増減を良し悪しにせず事実のみ
        note = def.better === "none" ? `<span style="color:var(--muted)">前回比 ${dTxt}</span>`
          : good ? `<span style="color:var(--green)">前回比 ${dTxt}。${def.key === "grip" ? "増量が効いています" : def.key === "box" ? "着実に下がっています" : "前進しています"}</span>`
          : tr.decl >= 3 ? `<span style="color:var(--muted)">前回比 ${dTxt}。疲労が残っていませんか？測定日を練習と離してみましょう</span>`
          : `<span style="color:var(--muted)">前回比 ${dTxt}</span>`;
        note += `<span style="color:var(--muted)">　·　開始時比 ${(() => { const b = tr.last.v - tr.base.v; return `${b > 0 ? "+" : ""}${Math.round(b * 10) / 10}${def.unit}`; })()}</span>`;
      } else note = `<span style="color:var(--muted)">ベースライン記録済み（比較は2回目から）</span>`;
      if (def.key === "knee" && tr.last && def.sides) {
        const latest2 = series.filter((s) => s.m.kneeR != null && s.m.kneeL != null).slice(-1)[0];
        if (latest2 && Math.abs(latest2.m.kneeR - latest2.m.kneeL) > 1.5) note += `<br><span style="color:var(--ice)">左右差が1.5cmを超えています。狭い側を中心にモビリティを。</span>`;
      }
    }
    return `<div class="chartbox">
      <div class="seclabel">${def.label}${def.target != null ? `<span style="font-weight:400;color:var(--muted)">　目標 ${def.target}${def.unit}${def.sides ? "（左右とも）" : ""}</span>` : def.key === "box" ? `<span style="font-weight:400;color:var(--muted)">　目標 箱なしフル</span>` : ""}</div>
      ${head ? `<div style="margin-top:6px">${head}</div>` : ""}
      ${note ? `<div style="font-size:13px;margin-top:4px">${note}</div>` : ""}
      ${measChart(def, series, SPAN)}
      <div class="chartnote">${def.note}</div>
    </div>`;
  }).join("");
  const notes = [];
  for (let i = SPAN - 1; i >= 0; i--) {
    const d = new Date(logicalToday()); d.setDate(d.getDate() - i);
    const dd = data[toKey(d)];
    if (dd && dd.measNote) notes.push({ key: toKey(d), note: dd.measNote });
  }
  return `
    <div class="section" style="padding-bottom:8px">
      <div class="seclabel">📏 今日の測定を記録</div>
      <div class="card" style="margin-top:10px;padding:12px 14px">
        ${MEAS_DEF.map((def) => `
        <div style="display:flex;align-items:center;gap:8px;margin:6px 0">
          <span style="font-size:14px;flex:1">${def.label}<small style="color:var(--muted)">（${def.unit}）</small></span>
          ${def.sides ? `
            <input class="numinput mono" data-measfield="${def.key}R" inputmode="decimal" placeholder="右" value="${todayMeas[def.key + "R"] ?? ""}" style="width:62px">
            <input class="numinput mono" data-measfield="${def.key}L" inputmode="decimal" placeholder="左" value="${todayMeas[def.key + "L"] ?? ""}" style="width:62px">`
          : `<input class="numinput mono" data-measfield="${def.key}" inputmode="decimal" placeholder="${def.unit}" value="${todayMeas[def.key] ?? ""}" style="width:62px">`}
        </div>`).join("")}
        <div class="hint" style="margin-top:8px">入力欄の自然文でもOK：「握力 右44 左44」「膝壁 右9 左8.5」「ピストル箱 右40 左45」「ハング 35秒」</div>
      </div>
    </div>
    ${cards}
    <div class="chartbox">
      <div class="seclabel">⚖️ 体重・筋量・体脂肪（①から参照）</div>
      ${(() => {
        const days = [];
        for (let i = 29; i >= 0; i--) {
          const d = new Date(logicalToday()); d.setDate(d.getDate() - i);
          const k = toKey(d), dd = data[k];
          days.push({ label: `${d.getMonth()+1}/${d.getDate()}`,
            weight: dd && dd.weight ? Number(dd.weight) : null,
            muscle: dd && dd.muscle != null ? Number(dd.muscle) : null });
        }
        return weightChart(days) + compChart(days, "muscle", "#7FD68B", "kg");
      })()}
    </div>
    ${notes.length ? `<div class="section" style="padding-top:0"><div class="seclabel">未分類の測定メモ</div>
      ${notes.map((n) => `<div class="card" style="margin-top:8px;padding:10px 14px;font-size:14px"><span class="mono" style="color:var(--muted)">${n.key.slice(5)}</span>　${esc(n.note).replace(/\n/g, "<br>")}</div>`).join("")}
    </div>` : ""}
  `;
}

function renderReview() {
  const today = logicalToday();
  const days = [];
  for (let i = range - 1; i >= 0; i--) {
    const d = new Date(today); d.setDate(d.getDate() - i);
    const k = toKey(d), dd = data[k];
    days.push({
      key: k, label: `${d.getMonth()+1}/${d.getDate()}`,
      p: sumP(dd), c: sumC(dd), has: !!(dd && dd.foods.length),
      badge: actShort(dd), active: isActiveDay(dd),
      steps: dd && dd.steps != null ? dd.steps : null,
      creatine: creatineOn(dd), vitd: vitdOn(dd),
      weight: dd && dd.weight ? Number(dd.weight) : null,
      muscle: dd && dd.muscle != null ? Number(dd.muscle) : null,
      fatpct: dd && dd.fatpct != null ? Number(dd.fatpct) : null,
      sleep: dd && dd.sleep != null && dd.sleep !== "" && !isNaN(Number(dd.sleep)) ? Number(dd.sleep) : null,
      veg: !!((dd && dd.foods) || []).some((f) => f.veg),
      omega3: !!((dd && dd.foods) || []).some((f) => f.omega3),
      fiber: !!((dd && dd.foods) || []).some((f) => f.fiber),
    });
  }
  const logged = days.filter((x) => x.has);
  const HG = goalsFor(toKey(logicalToday())); // v4.2：履歴の基準線も現行の体重連動目標で表示
  const avgP = logged.length ? Math.round(logged.reduce((s, x) => s + x.p, 0) / logged.length) : 0;
  const floorDays = logged.filter((x) => x.p >= HG.pBase).length;
  const creDays = logged.filter((x) => x.creatine).length;
  const vdDays = logged.filter((x) => x.vitd).length;
  const om3Days = days.filter((x) => x.omega3).length;
  const vegDays = days.filter((x) => x.veg).length;
  const fiDays = days.filter((x) => x.fiber).length;

  return `
    <div class="rangebtns">
      <button class="btn-s ${range===14?"on":""}" data-range="14">2週間</button>
      <button class="btn-s ${range===30?"on":""}" data-range="30">1ヶ月</button>
      <button class="btn-s" data-csv style="margin-left:auto">⬇ CSV</button>
    </div>
    <div class="sumgrid">
      <div class="sumcard"><div class="sumlabel">平均たんぱく質</div><div><span class="sumval mono" style="color:${avgP>=HG.pBase?"var(--green)":"var(--ice)"}">${avgP}</span><span class="sumunit mono"> g</span></div><div class="sumnote">記録 ${logged.length}日</div></div>
      <div class="sumcard"><div class="sumlabel">基準${HG.pBase}g 達成</div><div><span class="sumval mono" style="color:var(--green)">${floorDays}</span><span class="sumunit mono">/${logged.length}日</span></div><div class="sumnote">合格した日数</div></div>
      <div class="sumcard"><div class="sumlabel">💊 クレアチン</div><div><span class="sumval mono" style="color:${creDays===logged.length&&logged.length?"var(--green)":"var(--ice)"}">${creDays}</span><span class="sumunit mono">/${logged.length}日</span></div><div class="sumnote">ビタミンD ${vdDays}日</div></div>
      <div class="sumcard"><div class="sumlabel">魚(オメガ3)</div><div><span class="sumval mono" style="color:var(--ice)">${om3Days}</span><span class="sumunit mono"> 日</span></div><div class="sumnote">緑黄${vegDays}·繊維${fiDays}日</div></div>
    </div>
    <div class="chartbox">
      <div class="seclabel">たんぱく質の推移</div>
      ${proteinChart(days, HG)}
      <div class="chartnote">緑の破線＝基準${HG.pBase}g／橙線＝筋トレ・高強度日${HG.pTrain}g</div>
    </div>
    <div class="chartbox">
      <div class="seclabel">🍚 糖質の推移</div>
      ${carbChart(days, HG)}
      <div class="chartnote">緑の破線＝休養日の適量帯下端${HG.cRest}g／橙線＝筋トレ・高強度日の帯下端${HG.cTrain}g（帯上端はハードリミットではない）</div>
    </div>
    <div class="chartbox">
      <div class="seclabel">⚖️ 体重の推移</div>
      ${weightChart(days)}
    </div>
    ${(() => {
      // v5.7 §1-5 推定1RM（月次・kg主軸種目のみ）。数値列の簡易表示＝月ごとの最高e1RM
      const months = [];
      for (let ym = "2026-11"; ym <= ymOf(logicalToday()); ym = nextYm(ym)) months.push(ym);
      const rows = E1RM_EXES.map((ex) => {
        const vals = months.map((ym) => e1rmMonthMax(ym)[ex]);
        if (!vals.some((v) => v != null)) return "";
        return `<div style="display:flex;justify-content:space-between;gap:8px;font-size:13.5px;padding:3px 0">
          <span>${esc(liftLabelOf(ex))}</span>
          <span class="mono" style="color:var(--text)">${vals.map((v) => v == null ? "—" : v).join(" → ")}</span>
        </div>`;
      }).filter(Boolean);
      if (!rows.length) return "";
      return `<div class="chartbox">
        <div class="seclabel">🏋️ 推定1RM（月次）</div>
        <div class="card" style="padding:10px 14px">
          <div style="font-size:12px;color:var(--muted);margin-bottom:4px">${months.map((m) => m.slice(5) + "月").join(" → ")}（kg）</div>
          ${rows.join("")}
        </div>
        <div class="chartnote">Epley式（最終セット×(1+回数/30)）。推定値・過大評価バイアスあり。傾向を見る用</div>
      </div>`;
    })()}
    <div class="chartbox">
      <div class="seclabel">💪 骨格筋量の推移</div>
      ${compChart(days, "muscle", "#7FD68B", "kg")}
    </div>
    <div class="chartbox">
      <div class="seclabel">体脂肪率の推移</div>
      ${compChart(days, "fatpct", "#F0B458", "%")}
    </div>
    <div class="chartbox">
      <div class="seclabel">🌙 睡眠時間の推移</div>
      ${compChart(days, "sleep", "#9D8CE0", "h")}
    </div>
    <div class="section" style="padding-top:0">
      <div class="seclabel">日別ログ</div>
      <div class="daylist">
        ${days.slice().reverse().map((x) => `
          <div class="dayrow ${x.has?"":"off"}">
            <span class="daydate mono">${x.label}</span>
            ${x.badge?`<span class="daybadge">${x.badge}</span>`:""}
            <span class="dayicons">${x.veg?"🥬":""}${x.omega3?"🐟":""}${x.fiber?"🌾":""}${x.creatine?"💊":""}${x.steps!=null?`<span class="mono" style="font-size:12px;color:var(--muted)"> ${(x.steps/1000).toFixed(1)}k歩</span>`:""}</span>
            <span class="dayp mono" style="color:${!x.has?"var(--muted)":x.p>=HG.pBase?"var(--green)":"var(--ice)"}">${x.has?x.p+"g":"—"}</span>
          </div>`).join("")}
      </div>
    </div>
  `;
}

function proteinChart(days, HG) {
  const W = 448, H = 180, padL = 30, padB = 18, padT = 8;
  // 140g超の日を無言でクリップしない（スケールを実測に追従させ、頑張った日の差分を残す）
  const maxY = Math.max(140, ...days.map((d) => d.has ? d.p : 0));
  const iw = (W - padL) / days.length;
  const y = (v) => padT + (H - padT - padB) * (1 - Math.min(v, maxY) / maxY);
  const bars = days.map((d, i) => {
    const x = padL + i * iw + iw * 0.15;
    const bw = iw * 0.7;
    const v = d.has ? d.p : 0;
    const color = v >= HG.pBase ? "#7FD68B" : v > 0 ? "#5FC9DE" : "#22303C"; // 基準超もgreen（amberは注意系に一本化）
    const h = (H - padT - padB) * (Math.min(v, maxY) / maxY);
    return `<rect x="${x.toFixed(1)}" y="${(H - padB - h).toFixed(1)}" width="${bw.toFixed(1)}" height="${Math.max(h,1).toFixed(1)}" rx="2" fill="${color}"/>`;
  }).join("");
  const step = days.length > 20 ? 5 : days.length > 10 ? 2 : 1;
  // 左端の日付ラベルは内側に流し、軸ラベル「0」との衝突を避ける
  const labels = days.map((d, i) => i % step === 0
    ? `<text x="${(padL + i * iw + (i === 0 ? 0 : iw/2)).toFixed(1)}" y="${H-4}" font-size="13" fill="#8598A6" text-anchor="${i === 0 ? "start" : "middle"}">${d.label}</text>` : "").join("");
  const axis = [0, 50, 100, maxY].map((v) =>
    `<text x="${padL-5}" y="${(y(v)+3).toFixed(1)}" font-size="13" fill="#8598A6" text-anchor="end">${v}</text>`).join("");
  const grid = [0, 50].map((v) =>
    `<line x1="${padL}" x2="${W}" y1="${y(v).toFixed(1)}" y2="${y(v).toFixed(1)}" stroke="#2E3E4C" stroke-width=".6" opacity=".8"/>`).join("");
  return `<svg viewBox="0 0 ${W} ${H}" style="width:100%;height:auto;margin-top:8px">
    ${grid}${axis}${bars}
    <line x1="${padL}" x2="${W}" y1="${y(HG.pBase).toFixed(1)}" y2="${y(HG.pBase).toFixed(1)}" stroke="#7FD68B" stroke-width="1.5" stroke-dasharray="4 3"/>
    <line x1="${padL}" x2="${W}" y1="${y(HG.pTrain).toFixed(1)}" y2="${y(HG.pTrain).toFixed(1)}" stroke="#F0B458" stroke-width="1.5"/>
    ${labels}
  </svg>`;
}

// 糖質はv3.1以来の下限管理：その日の実績区分（筋トレ・高強度日かどうか）ごとの下限に届いた日を緑にする。上限の概念はない
function carbChart(days, HG) {
  const W = 448, H = 180, padL = 34, padB = 18, padT = 8;
  const maxY = Math.max(HG.cTrain + 40, ...days.map((d) => d.has ? d.c : 0));
  const iw = (W - padL) / days.length;
  const y = (v) => padT + (H - padT - padB) * (1 - Math.min(v, maxY) / maxY);
  const bars = days.map((d, i) => {
    const x = padL + i * iw + iw * 0.15;
    const bw = iw * 0.7;
    const v = d.has ? d.c : 0;
    const floor = d.active ? HG.cTrain : HG.cRest;
    const color = v >= floor ? "#7FD68B" : v > 0 ? "#5FC9DE" : "#22303C";
    const h = (H - padT - padB) * (Math.min(v, maxY) / maxY);
    return `<rect x="${x.toFixed(1)}" y="${(H - padB - h).toFixed(1)}" width="${bw.toFixed(1)}" height="${Math.max(h,1).toFixed(1)}" rx="2" fill="${color}"/>`;
  }).join("");
  const step = days.length > 20 ? 5 : days.length > 10 ? 2 : 1;
  const labels = days.map((d, i) => i % step === 0
    ? `<text x="${(padL + i * iw + (i === 0 ? 0 : iw/2)).toFixed(1)}" y="${H-4}" font-size="13" fill="#8598A6" text-anchor="${i === 0 ? "start" : "middle"}">${d.label}</text>` : "").join("");
  const axis = [0, 100, 200, maxY].map((v) =>
    `<text x="${padL-5}" y="${(y(v)+3).toFixed(1)}" font-size="13" fill="#8598A6" text-anchor="end">${v}</text>`).join("");
  const grid = [100, 200].map((v) =>
    `<line x1="${padL}" x2="${W}" y1="${y(v).toFixed(1)}" y2="${y(v).toFixed(1)}" stroke="#2E3E4C" stroke-width=".6" opacity=".8"/>`).join("");
  return `<svg viewBox="0 0 ${W} ${H}" style="width:100%;height:auto;margin-top:8px">
    ${grid}${axis}${bars}
    <line x1="${padL}" x2="${W}" y1="${y(HG.cRest).toFixed(1)}" y2="${y(HG.cRest).toFixed(1)}" stroke="#7FD68B" stroke-width="1.5" stroke-dasharray="4 3"/>
    <line x1="${padL}" x2="${W}" y1="${y(HG.cTrain).toFixed(1)}" y2="${y(HG.cTrain).toFixed(1)}" stroke="#F0B458" stroke-width="1.5"/>
    ${labels}
  </svg>`;
}

function weightChart(days) {
  // x座標は「記録日の並び順」でなく実際の日付位置に置く（欠測期間の傾きを歪めない）
  const pts = days.map((d, di) => ({ ...d, di })).filter((d) => d.weight != null);
  if (pts.length < 2) return `<div style="font-size:14px;color:var(--muted);padding:14px 0">体重の記録が2日分たまるとグラフが出ます。</div>`;
  const W = 448, H = 150, padL = 34, padB = 18, padT = 10;
  const ws = pts.map((p) => p.weight);
  const lo = Math.min(...ws) - 1, hi = Math.max(...ws) + 1;
  const x = (p) => padL + (W - padL - 8) * (days.length === 1 ? 0.5 : p.di / (days.length - 1));
  const y = (v) => padT + (H - padT - padB) * (1 - (v - lo) / (hi - lo));
  const path = pts.map((p, i) => `${i ? "L" : "M"}${x(p).toFixed(1)},${y(p.weight).toFixed(1)}`).join(" ");
  const dots = pts.map((p) => `<circle cx="${x(p).toFixed(1)}" cy="${y(p.weight).toFixed(1)}" r="3" fill="#5FC9DE"/>`).join("");
  // 端の日付ラベルは内側に流し、左下の軸ラベルとの衝突を避ける。
  // 全点ラベルは「点数8以下かつ隣接間隔42以上」のときだけ（密集時は両端のみ）
  const anch = (px) => px - padL < 16 ? "start" : (W - 8) - px < 16 ? "end" : "middle";
  const minGap = pts.length > 1 ? Math.min(...pts.slice(1).map((p, i) => x(p) - x(pts[i]))) : Infinity;
  const showAll = pts.length <= 8 && minGap >= 42;
  const endGap = pts.length > 1 ? x(pts[pts.length - 1]) - x(pts[0]) : Infinity;
  const labels = pts.map((p, i) => (showAll || (i === 0 && endGap >= 60) || i === pts.length - 1)
    ? `<text x="${x(p).toFixed(1)}" y="${H-4}" font-size="13" fill="#8598A6" text-anchor="${anch(x(p))}">${p.label}</text>` : "").join("");
  const axis = [lo, (lo+hi)/2, hi].map((v) =>
    `<text x="${padL-5}" y="${(y(v)+3).toFixed(1)}" font-size="13" fill="#8598A6" text-anchor="end">${v.toFixed(1)}</text>`).join("");
  const grid = [lo, (lo+hi)/2, hi].map((v) =>
    `<line x1="${padL}" x2="${W-8}" y1="${y(v).toFixed(1)}" y2="${y(v).toFixed(1)}" stroke="#2E3E4C" stroke-width=".6" opacity=".8"/>`).join("");
  return `<svg viewBox="0 0 ${W} ${H}" style="width:100%;height:auto;margin-top:8px">
    ${grid}${axis}<path d="${path}" fill="none" stroke="#5FC9DE" stroke-width="2"/>${dots}${labels}
  </svg>`;
}

function compChart(days, field, color, unit) {
  // weightChartと同じく実際の日付位置でx座標を取る
  const pts = days.map((d, di) => ({ ...d, di })).filter((d) => d[field] != null);
  if (pts.length < 2) return `<div style="font-size:14px;color:var(--muted);padding:14px 0">記録が2回分たまるとグラフが出ます（${unit}）。</div>`;
  const W = 448, H = 140, padL = 36, padB = 18, padT = 10;
  const vs = pts.map((p) => p[field]);
  const lo = Math.min(...vs) - 0.5, hi = Math.max(...vs) + 0.5;
  const x = (p) => padL + (W - padL - 8) * (days.length === 1 ? 0.5 : p.di / (days.length - 1));
  const y = (v) => padT + (H - padT - padB) * (1 - (v - lo) / (hi - lo));
  const path = pts.map((p, i) => `${i ? "L" : "M"}${x(p).toFixed(1)},${y(p[field]).toFixed(1)}`).join(" ");
  const dots = pts.map((p) => `<circle cx="${x(p).toFixed(1)}" cy="${y(p[field]).toFixed(1)}" r="3" fill="${color}"/>`).join("");
  // 端の日付ラベルは内側に流し、左下の軸ラベルとの衝突を避ける。
  // 全点ラベルは「点数8以下かつ隣接間隔42以上」のときだけ（密集時は両端のみ）
  const anch = (px) => px - padL < 16 ? "start" : (W - 8) - px < 16 ? "end" : "middle";
  const minGap = pts.length > 1 ? Math.min(...pts.slice(1).map((p, i) => x(p) - x(pts[i]))) : Infinity;
  const showAll = pts.length <= 8 && minGap >= 42;
  const endGap = pts.length > 1 ? x(pts[pts.length - 1]) - x(pts[0]) : Infinity;
  const labels = pts.map((p, i) => (showAll || (i === 0 && endGap >= 60) || i === pts.length - 1)
    ? `<text x="${x(p).toFixed(1)}" y="${H-4}" font-size="13" fill="#8598A6" text-anchor="${anch(x(p))}">${p.label}</text>` : "").join("");
  const axis = [lo, (lo+hi)/2, hi].map((v) =>
    `<text x="${padL-5}" y="${(y(v)+3).toFixed(1)}" font-size="13" fill="#8598A6" text-anchor="end">${v.toFixed(1)}</text>`).join("");
  const grid = [lo, (lo+hi)/2, hi].map((v) =>
    `<line x1="${padL}" x2="${W-8}" y1="${y(v).toFixed(1)}" y2="${y(v).toFixed(1)}" stroke="#2E3E4C" stroke-width=".6" opacity=".8"/>`).join("");
  return `<svg viewBox="0 0 ${W} ${H}" style="width:100%;height:auto;margin-top:8px">
    ${grid}${axis}<path d="${path}" fill="none" stroke="${color}" stroke-width="2"/>${dots}${labels}
  </svg>`;
}

function renderSettings() {
  const hasKey = !!apiKey();
  return `
    <div class="section" style="padding-top:4px">
      <div class="card setbox">
        <div class="settitle">🔑 Anthropic APIキー（AI概算・ばかお評価用）</div>
        <div class="setdesc">
          写真解析・自動概算・ばかおの一言に使います。キーは<b>この端末の中にだけ</b>保存され、外部には送信されません（Anthropicへの通信を除く）。<br>
          取得：console.anthropic.com → API Keys → Create Key。従量課金ですが1回の概算は1円未満〜数円程度です。
        </div>
        <div style="font-size:14px;margin-bottom:8px;color:${hasKey?"var(--green)":"var(--amber)"}">現在：${hasKey ? "登録済み ✓" : "未登録（AI概算・写真解析・ばかお評価は使えません）"}</div>
        <input class="setinput mono" id="apikeyInput" type="password" placeholder="sk-ant-..." value="${hasKey ? "●●●●●●●●●●●●" : ""}">
        <div class="setrow">
          <button class="setbtn" data-savekey>保存してテスト</button>
          ${hasKey ? `<button class="setbtn danger" data-delkey>キーを削除</button>` : ""}
        </div>
        ${setMsg ? `<div class="okmsg">${esc(setMsg)}</div>` : ""}
      </div>

      <div class="card setbox">
        <div class="settitle">🔄 デバイス間同期（GitHub Gist）</div>
        <div class="setdesc">
          あなたのGitHubアカウントの<b>秘密Gist</b>にデータを自動保存し、スマホ・PCどの端末からも同じデータを参照できます。<br>
          設定：GitHubでgist権限（Read and write）のみの Fine-grained トークンを発行し、下に貼って保存（各端末で1回）。以降は全自動——起動時に取得、変更のたびに保存。マージは日付ごとに新しい方が優先されます。
        </div>
        <div style="font-size:14px;margin-bottom:8px;color:${ghToken() ? (syncState === "error" ? "var(--amber)" : "var(--green)") : "var(--amber)"}">
          現在：${!ghToken() ? "未設定（データはこの端末内のみ）"
            : syncState === "busy" ? '<span class="spin">↻</span> 同期中…'
            : syncState === "error" ? "同期エラー（トークン・通信を確認してください）"
            : (() => { const t = Number(localStorage.getItem(LAST_SYNC_KEY) || 0); return t ? `同期済み ✓（最終 ${new Date(t).getHours()}:${String(new Date(t).getMinutes()).padStart(2,"0")}）` : "設定済み（初回同期待ち）"; })()}
        </div>
        <input class="setinput mono" id="ghtokenInput" type="password" placeholder="github_pat_..." value="${ghToken() ? "●●●●●●●●●●●●" : ""}">
        <div class="setrow">
          <button class="setbtn" data-savegh>保存して同期</button>
          ${ghToken() ? `<button class="setbtn ghost" data-syncnow>今すぐ同期</button><button class="setbtn danger" data-delgh>トークン削除</button>` : ""}
        </div>
        ${gistId() ? `<div style="font-size:13px;color:var(--muted);margin-top:8px;word-break:break-all">分析用Gist ID（AIに全データ分析を頼むときに伝える）：<br><span class="mono" style="color:var(--text);user-select:all">${esc(gistId())}</span></div>` : ""}
      </div>

      <div class="card setbox">
        <div class="settitle">🩸 血糖予報（実験的）</div>
        <div class="setdesc">
          リブレ較正で得た<b>係数JSON</b>を貼ると、記録タブに1日の血糖予測カーブが表示されます。
          係数は個人の較正値のため<b>この端末の中にだけ</b>保存され、Gist同期にも含まれません（使う端末ごとに貼り付け）。
          削除すれば機能ごと非表示になります（リブレのベースライン測定中はOFF推奨）。
        </div>
        <div style="font-size:14px;margin-bottom:8px;color:${bgCfg() ? "var(--green)" : "var(--muted)"}">現在：${bgCfg() ? "係数登録済み ✓（予報ON）" : "未登録（予報OFF）"}</div>
        <textarea class="setinput mono" id="bgcfgInput" rows="3" placeholder='{"base":95,"mtype":[…],"hour":{…},"pcorr":[…],"sleep":[…],"ex":{…}}' style="font-size:12px"></textarea>
        <div class="setrow">
          <button class="setbtn" data-savebg>保存</button>
          ${bgCfg() ? `<button class="setbtn danger" data-delbg>削除（予報OFF）</button>` : ""}
        </div>
        ${setMsg && setMsg.startsWith("血糖予報") ? `<div class="okmsg">${esc(setMsg)}</div>` : ""}
      </div>

      ${(() => {
        // v4.2 §3-3 撤退線カード：3線を封印表示。変更は2段階確認＋理由必須＋履歴保存（コミットメント装置）
        const el = bulkCfg().exit_lines;
        const hist = bulkCfg().exit_history;
        const dl = el.deadline ? `${el.deadline.split("-")[0]}年${Number(el.deadline.split("-")[1])}月末` : "—";
        return `<div class="card setbox">
        <div class="settitle">🧭 撤退線（増量フェーズの3線・封印）</div>
        <div class="setdesc" style="line-height:1.9">
          ⚖️ <b style="color:var(--text)">${el.weight_goal}kg</b> — 目標到達 → 維持へ移行${isMaintPhase() ? `<span style="color:var(--green)">（✅ 2026-12-16登頂・維持モード運用中：箱 ${bulkCfg().maint_box.low}〜${bulkCfg().maint_box.high}kg）</span>` : `（${el.weight_stop}kgで中間評価）`}<br>
          🔥 <b style="color:var(--text)">${el.fat_stop}%</b>＋腹囲<b style="color:var(--text)">${el.waist_base + el.waist_stop_delta}cm</b> — 体脂肪7日平均が超え、かつ腹囲が基準+${el.waist_stop_delta}cmの二重条件 → 停止・チーム会議（改正第1号 2026-12-07）<br>
          📅 <b style="color:var(--text)">${dl}</b> — 開始9ヶ月 → 結果に関わらず一区切り
        </div>
        <div style="font-size:12px;color:var(--muted);border-top:1px solid var(--line);padding-top:8px">この3線は増量開始時の判断です。変更にはチーム会議を経ること —— ${esc(el.signed)} ${esc(el.signer)}</div>
        ${hist.length ? `<div style="font-size:12px;color:var(--muted);margin-top:6px">変更履歴：${hist.map((h) => `${h.date}（${esc(h.reason)}）`).join("／")}</div>` : ""}
        <div class="setrow" style="margin-top:8px">
          <button class="setbtn ghost" data-exitedit>変更を申請（2段階確認）</button>
          <button class="setbtn ghost" data-exitsigner>署名者名を設定</button>
        </div>
      </div>`;
      })()}

      <div class="card setbox">
        <div class="settitle">💾 バックアップ</div>
        <div class="setdesc">データはこの端末のブラウザ内に保存されています。ブラウザのデータ消去で消えるので、ときどき書き出しておくと安心です。</div>
        <div class="setrow">
          <button class="setbtn ghost" data-exportjson>JSONで書き出し</button>
          <button class="setbtn ghost" data-importjson>JSONから復元</button>
          <button class="setbtn ghost" data-exportcsv>CSVで書き出し</button>
        </div>
      </div>

      <div class="card setbox">
        <div class="settitle">🌱 成長トリガー（v5.3）</div>
        <div class="setdesc">
          ・<b>脚週2化</b>：週2ジムが3週間無傷で回ったら、ジムB2周目を指導員に相談<br>
          ・<b>32kg KB購入再審議</b>：片手スイング24kg 左右8×5到達時<br>
          ・写真読取は初回3回、紙カードと目視で突き合わせてから自動を信用
        </div>
      </div>

      <div class="card setbox">
        <div class="settitle">ℹ️ このアプリについて</div>
        <div class="setdesc">
          foodlog v2 — たんぱく質 基準100g／運動日目標120g方式の食事＋筋トレログ。<br>
          <b>v2＝実績ベース判定</b>：運動日/休養日は宣言でなく、その日の実績（筋トレ1種目以上チェック・登攀・柔術・山行）から自動判定。有酸素（Zone2）トグルは週次実績の記録のみで糖質目標には影響しない（Fitbit等のワークアウト画面スクショを📊に読ませると自動ON）。<br>
          歩数はスクショ📊から参考表示のみ（目標・警告には使わない。休養日で15,000歩超の日だけ補給の一言が出ます）。<br>
          筋トレ：ジムA（押す＋引く）＋ジムB（脚）の週2マスト＋自宅＝量（+16kg回数）/重さ（+24kg少なく）/軽め（回復15分）を週1推奨で上積み（量↔重さは週替わり波状）。サプリ確認：クレアチン（食事記録から自動チェック）・ビタミンD。<br>
          糖質は適量帯で表示（体重連動・帯上端はハードリミットではない。血糖対策は質とタイミングで）。食材ペース：鯖缶・青魚2・ナッツ3・きのこ2・納豆/豆腐3・貝/レバー1・海藻3・柑橘/C源5／週（月曜始まり・日曜締めの固定週。習慣化済みの乳製品・緑黄色野菜・卵は枠から卒業）。<br>
          データ保存：この端末＋（同期設定時）あなたのGitHub秘密Gist。Anthropic・GitHub以外の外部には何も送信しません。
        </div>
      </div>
    </div>
  `;
}

// ---------- イベント ----------
function bindEvents() {
  document.querySelectorAll(".tab").forEach((b) =>
    b.addEventListener("click", () => { view = b.dataset.view; errMsg = ""; setMsg = ""; render(); }));

  document.querySelectorAll("[data-move]").forEach((b) =>
    b.addEventListener("click", () => { const d = new Date(cursor); d.setDate(d.getDate() + Number(b.dataset.move)); cursor = d; errMsg = ""; render(); }));
  const tb = $("[data-today]"); if (tb) tb.addEventListener("click", () => { cursor = logicalToday(); render(); });

  document.querySelectorAll("[data-act]").forEach((b) =>
    b.addEventListener("click", () => {
      const key = toKey(cursor);
      const day = getDay(key);
      const a = b.dataset.act;
      const cur = dayActs(day);
      const acts = cur.includes(a) ? cur.filter((x) => x !== a) : cur.concat(a);
      if (!cur.includes(a) && MENU[a]) menuOpen = true; // トレ日ONで今日のメニューを自動展開
      // タイムライン配置用の時刻：今日ONにした瞬間を自動記録（過去日はnull＝時刻を捏造しない。OFFで削除）
      const at = Object.assign({}, day.actTimes || {});
      if (cur.includes(a)) delete at[a];
      else at[a] = toKey(logicalToday()) === key ? new Date().toTimeString().slice(0, 5) : null;
      updateDay(key, { acts, actTimes: at, comment: null });
    }));

  document.querySelectorAll("[data-menutoggle]").forEach((b) =>
    b.addEventListener("click", () => { menuOpen = !menuOpen; render(); }));
  const pt = $("[data-pacetoggle]"); if (pt) pt.addEventListener("click", () => { paceOpen = !paceOpen; render(); });
  const mj = $("[data-measjump]"); if (mj) mj.addEventListener("click", () => { view = "measure"; render(); });
  document.querySelectorAll("[data-measfield]").forEach((inp) =>
    inp.addEventListener("change", () => {
      // 測定ビューの構造化入力は常に「今日（論理日）」へ記録
      const key = toKey(logicalToday());
      const cur = Object.assign({}, (data[key] && data[key].meas) || {});
      const v = inp.value.trim();
      if (v === "" || isNaN(Number(v))) delete cur[inp.dataset.measfield];
      else cur[inp.dataset.measfield] = Number(v);
      updateDayQuiet(key, { meas: cur }); // キーボード格納と同時の全再描画は硬直の元：操作の合間まで待つ
      renderWhenIdle();
    }));
  document.querySelectorAll("[data-gaugetoggle]").forEach((b) =>
    b.addEventListener("click", () => { gaugeOpen = !gaugeOpen; render(); }));
  const bgt = $("[data-bgtoggle]"); if (bgt) bgt.addEventListener("click", () => { bgOpen = !bgOpen; render(); });
  const bgr = $("[data-bgrefresh]"); if (bgr) bgr.addEventListener("click", () => {
    // 同期設定済みなら他端末の記録をpullしてから再計算（syncNowが完了時にrenderする）。未設定なら再描画のみ
    if (ghToken()) syncNow(); else render();
  });
  const sbg = $("[data-savebg]"); if (sbg) sbg.addEventListener("click", () => {
    const v = $("#bgcfgInput").value.trim();
    if (!v) { setMsg = "血糖予報：係数JSONを貼り付けてください。"; render(); return; }
    try {
      const c = JSON.parse(v);
      if (!c || !Array.isArray(c.mtype) || !c.mtype.length || !c.hour || !Array.isArray(c.pcorr) || c.pcorr.length < 3 ||
          !Array.isArray(c.sleep) || c.sleep.length < 3 || !c.ex || !c.base) throw new Error("shape");
      localStorage.setItem(BG_CFG_KEY, JSON.stringify(c));
      setMsg = "血糖予報：係数を保存しました。記録タブにカーブが表示されます。";
    } catch (e) { setMsg = "血糖予報：JSONを読み取れませんでした。形式を確認してください。"; }
    render();
  });
  const dbg = $("[data-delbg]"); if (dbg) dbg.addEventListener("click", () => {
    if (confirm("血糖予報の係数を削除しますか？（予報は非表示になります。データ・記録は消えません）")) {
      localStorage.removeItem(BG_CFG_KEY); setMsg = "血糖予報：係数を削除しました（予報OFF）。"; render();
    }
  });
  const pj = $("[data-pacejump]"); if (pj) pj.addEventListener("click", () => {
    paceOpen = true; render();
    const el = $("[data-pacetoggle]"); if (el) el.scrollIntoView({ behavior: "smooth", block: "center" });
  });

  const ta = $(".mealinput");
  if (ta) {
    ta.addEventListener("input", () => { inputText = ta.value; });
    ta.addEventListener("keydown", (e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) submitText(); });
  }
  const send = $("[data-send]"); if (send) send.addEventListener("click", submitText);
  document.querySelectorAll("[data-aiqdel]").forEach((b) => b.addEventListener("click", (e) => { e.stopPropagation(); aiqCancel(b.dataset.aiqdel); }));
  document.querySelectorAll("[data-aiqretry]").forEach((b) => b.addEventListener("click", () => aiqRetry(b.dataset.aiqretry)));
  const photo = $("[data-photo]"); if (photo) photo.addEventListener("click", () => $("#photoInput").click());
  document.querySelectorAll("[data-inbody]").forEach((b) =>
    b.addEventListener("click", () => $("#inbodyInput").click()));

  document.querySelectorAll("[data-del]").forEach((b) =>
    b.addEventListener("click", () => removeFood(Number(b.dataset.del))));

  // v5.7 §4 スープ残しトグル（任意入力・塩分の簡易監査用。即時再描画はしない＝硬直対策の文法に合わせる）
  document.querySelectorAll("[data-soup]").forEach((b) =>
    b.addEventListener("click", (e) => {
      e.stopPropagation();
      const i = Number(b.dataset.soup);
      const key = toKey(cursor);
      const day = getDay(key);
      const foods = day.foods.map((f, idx) => {
        if (idx !== i) return f;
        const nf = Object.assign({}, f);
        if (nf.soupLeft) delete nf.soupLeft; else nf.soupLeft = true;
        return nf;
      });
      updateDayQuiet(key, { foods });
      renderSoon();
    }));

  // v5.8 §3 仮定量の修正：グラム数を直すと c/p/f/fb を比例で再計算し、basisをstatedへ
  document.querySelectorAll("[data-fgram]").forEach((b) =>
    b.addEventListener("click", (e) => {
      e.stopPropagation();
      const i = Number(b.dataset.fgram);
      const key = toKey(cursor);
      const day = getDay(key);
      const cur = day.foods[i];
      if (!cur || !(Number(cur.g) > 0)) return;
      const v = prompt(`「${cur.name}」の重さ（g）を修正\n（比率でP・C・脂質・繊維を再計算します）`, String(cur.g));
      if (v === null) return;
      const ng = Math.round(Number(v));
      if (!Number.isFinite(ng) || ng <= 0) { alert("1以上の数字を入れてください。"); return; }
      const ratio = ng / Number(cur.g);
      const foods = day.foods.map((x, idx) => {
        if (idx !== i) return x;
        const nf = Object.assign({}, x, { g: ng, basis: "stated" });
        for (const fld of ["p", "c", "f", "fb"]) if (x[fld] != null) nf[fld] = Math.max(0, Math.round(Number(x[fld]) * ratio));
        return nf;
      });
      updateDayQuiet(key, { foods, comment: null });
      renderSoon();
    }));

  // v5.8 §4（反転方式）：曖昧な日の除外トグル。complete:false＝除外、それ以外＝集計対象
  const cmp = $("[data-complete]"); if (cmp) cmp.addEventListener("click", () => {
    const key = toKey(cursor);
    updateDayQuiet(key, { complete: getDay(key).complete === false ? null : false });
    renderSoon();
  });

  document.querySelectorAll("[data-ftime]").forEach((b) =>
    b.addEventListener("click", () => {
      const i = Number(b.dataset.ftime);
      const key = toKey(cursor);
      const day = getDay(key);
      const cur = (day.foods[i] && day.foods[i].t) || "";
      const v = prompt("食べた時刻（例 21:30）。空欄で時刻なしに戻します。", cur);
      if (v === null) return; // キャンセル
      const t = v.trim() === "" ? null : validHHMM(v);
      if (v.trim() !== "" && !t) { alert("HH:MM形式で入力してください（例 8:05、21:30）"); return; }
      const foods = day.foods.map((f, idx) => idx === i ? Object.assign({}, f, { t }) : f);
      updateDay(key, { foods });
    }));

  const bk = $("[data-bakao]"); if (bk) bk.addEventListener("click", getBakao);

  // [data-movechip][data-supp][data-drillchip]はタップ認識（activateTap）で処理：clickバインド不要
  document.querySelectorAll("[data-mdel]").forEach((b) =>
    b.addEventListener("click", () => {
      const key = toKey(cursor);
      const day = getDay(key);
      updateDay(key, { moves: (day.moves || []).filter((_, i) => i !== Number(b.dataset.mdel)) });
    }));
  document.querySelectorAll("[data-mtime]").forEach((b) =>
    b.addEventListener("click", () => {
      const i = Number(b.dataset.mtime);
      const key = toKey(cursor);
      const day = getDay(key);
      const cur = (day.moves && day.moves[i] && day.moves[i].t) || "";
      const v = prompt("運動した時刻（例 13:10）。空欄で時刻なしに戻します。", cur);
      if (v === null) return;
      const t = v.trim() === "" ? null : validHHMM(v);
      if (v.trim() !== "" && !t) { alert("HH:MM形式で入力してください（例 8:05、13:10）"); return; }
      updateDay(key, { moves: (day.moves || []).map((m, idx) => idx === i ? Object.assign({}, m, { t }) : m) });
    }));
  document.querySelectorAll("[data-atime]").forEach((b) =>
    b.addEventListener("click", () => {
      const a = b.dataset.atime;
      const key = toKey(cursor);
      const day = getDay(key);
      const cur = ((day.actTimes || {})[a]) || "";
      const v = prompt("実施した時刻（例 20:00）。空欄で時刻なしに戻します。", cur);
      if (v === null) return;
      const t = v.trim() === "" ? null : validHHMM(v);
      if (v.trim() !== "" && !t) { alert("HH:MM形式で入力してください（例 8:05、20:00）"); return; }
      updateDay(key, { actTimes: Object.assign({}, day.actTimes || {}, { [a]: t }) });
    }));

  document.querySelectorAll("[data-field]").forEach((inp) =>
    inp.addEventListener("change", () => {
      const v = inp.value.replace(/[^0-9.]/g, "");
      // changeはiOSでキーボード格納と同時に発火する：その瞬間の全DOM差し替えは硬直の元なので、描画は操作の合間まで待つ
      updateDayQuiet(toKey(cursor), { [inp.dataset.field]: v || null });
      renderWhenIdle();
    }));
  const mdel = $("[data-measdel]"); if (mdel) mdel.addEventListener("click", () => {
    if (confirm("この日の測定データ（体重・筋量・体脂肪・睡眠・就寝起床・心拍・歩数）を削除しますか？食事や運動の記録は残ります。")) {
      updateDay(toKey(cursor), { weight: null, muscle: null, fatpct: null, sleep: null, bedtime: null, waketime: null, rhr: null, steps: null });
    }
  });
  document.querySelectorAll("[data-ex]").forEach((row) =>
    row.addEventListener("click", () => {
      const key = toKey(cursor);
      const day = getDay(key);
      const w = Object.assign({ checks: [], note: "" }, day.workout || {});
      const id = row.dataset.ex;
      const on = !w.checks.includes(id);
      w.checks = on ? w.checks.concat(id) : w.checks.filter((x) => x !== id);
      updateDayQuiet(key, { workout: w });
      // 行とカウンタはその場で更新。実績判定・ゲージなど依存表示は手が止まってから反映（renderSoon）
      const box = row.querySelector(".box"); if (box) { box.classList.toggle("on", on); box.textContent = on ? "✓" : ""; }
      // 種目名のdivは「2番目の子（flexラッパ）の最初の子」。querySelector("div div")はラッパ自身に当たり効かない
      const wrap = row.children[1], nm = wrap && wrap.firstElementChild;
      if (nm) nm.style.color = on ? "var(--text)" : "var(--muted)";
      const pb = row.closest(".pacebox"), sec = row.closest(".section");
      if (pb && sec) {
        const doneN = pb.querySelectorAll(".box.on").length, total = pb.querySelectorAll(".pacerow").length;
        const fs = sec.querySelector(".foldsum");
        if (fs) { fs.textContent = `${doneN}/${total}`; fs.style.color = doneN === total ? "var(--green)" : "var(--muted)"; }
      }
      renderSoon();
    }));
  const md = $("[data-mood]"); if (md) {
    md.addEventListener("change", () => {
      updateDayQuiet(toKey(cursor), { mood: md.value.trim() || null });
      renderWhenIdle();
    });
  }
  const wn = $("[data-wnote]"); if (wn) {
    wn.addEventListener("change", () => {
      const key = toKey(cursor);
      const day = getDay(key);
      updateDayQuiet(key, { workout: Object.assign({ checks: [] }, day.workout || {}, { note: wn.value }) });
      renderWhenIdle();
    });
  }

  // v4.1 挙上タップ入力：種目選択で前回値をプリセット（前回と同じなら種目→記録の2タップで完了）
  document.querySelectorAll("[data-liftex]").forEach((b) =>
    b.addEventListener("click", () => {
      const id = b.dataset.liftex;
      if (liftEx === id) { liftEx = null; render(); return; } // 同じ種目を再タップで閉じる
      liftEx = id;
      const prev = liftPrev(id, null, null);
      const def = liftMaster().find((e) => e.id === id) || {};
      liftLoad = prev ? prev.load : ((def.loads && def.loads[0]) || "自重");
      liftReps = prev && prev.reps != null ? Number(prev.reps) : 5;
      // ジム種目は最終セットのみ記録＝既定1。前回がセット数なし（用紙読取）の場合も同じ扱い
      const defSets = def.gym ? 1 : 3;
      liftSets = prev ? (prev.sets == null ? defSets : Number(prev.sets)) : defSets;
      render();
    }));
  // 重さ・回数・セットの選択は再描画せずclassの付け替えだけ（連続タップでの取りこぼしをなくす。状態変数は記録時に参照）
  document.querySelectorAll("[data-liftload]").forEach((b) =>
    b.addEventListener("click", () => { liftLoad = b.dataset.liftload;
      document.querySelectorAll("[data-liftload]").forEach((x) => x.classList.toggle("on", x === b)); }));
  document.querySelectorAll("[data-liftreps]").forEach((b) =>
    b.addEventListener("click", () => { liftReps = Number(b.dataset.liftreps);
      document.querySelectorAll("[data-liftreps]").forEach((x) => x.classList.toggle("on", x === b)); }));
  document.querySelectorAll("[data-liftsets]").forEach((b) =>
    b.addEventListener("click", () => { liftSets = Number(b.dataset.liftsets);
      document.querySelectorAll("[data-liftsets]").forEach((x) => x.classList.toggle("on", x === b)); }));
  const la = $("[data-liftadd]"); if (la) la.addEventListener("click", () => {
    const name = prompt("追加する種目名（例：片手スイング）");
    if (!name || !name.trim()) return;
    const label = name.trim();
    const id = "x" + Date.now().toString(36);
    try { localStorage.setItem(LIFT_EX_KEY, JSON.stringify(liftCustom().concat({ id, label, loads: LIFT_LOADS_ALL }))); } catch (e) {}
    liftEx = id; liftLoad = "自重"; liftReps = 5; liftSets = 3;
    render();
  });
  const ls = $("[data-liftsave]"); if (ls) ls.addEventListener("click", () => {
    if (!liftEx || liftLoad == null || liftReps == null || liftSets == null) return;
    const key = toKey(cursor);
    const day = getDay(key);
    // 時刻は今日なら現在時刻、過去日はnull（原則8：時刻を捏造しない）
    const stamp = toKey(logicalToday()) === key ? new Date().toTimeString().slice(0, 5) : null;
    const rec = { ex: liftEx, load: liftLoad, reps: Number(liftReps), sets: Number(liftSets), t: stamp };
    const patch = { lifts: upsertLift(day.lifts, rec) }; // 同じ日の同一種目は上書き
    const mp = liftMeasPatch(rec); // §4：懸垂・ディップスは測定系列にも反映（二重入力を要求しない）
    if (mp) patch.meas = Object.assign({}, day.meas || {}, mp);
    liftEx = liftLoad = liftReps = liftSets = null;
    updateDay(key, patch);
  });
  const lt = $("[data-lifttext]"); if (lt) lt.addEventListener("click", () => {
    const ta = $(".mealinput");
    if (ta) { ta.focus(); ta.scrollIntoView({ block: "end" }); }
  });

  // v4.2 増量気流・月次判定・撤退線
  const afl = $("[data-airflow]"); if (afl) afl.addEventListener("click", () => { airflowOpen = !airflowOpen; render(); });
  const bap = $("[data-bulkapprove]"); if (bap) bap.addEventListener("click", () => {
    const ym = bap.dataset.bulkapprove;
    const cfg = bulkCfg();
    const js = cfg.judgments.map((x) => Object.assign({}, x));
    const j = js.find((x) => x.month === ym);
    if (!j || j.approved || j.verdict === "cruise" || j.verdict === "stop") return;
    if (j.boxRate !== undefined) {
      // v5.7 維持モード：承認＝帯シフト±10g/日（係数は触らない）
      const dg = j.verdict === "tailwind" ? 10 : -10;
      j.approved = true; j.applied_band_delta_g = dg;
      saveBulk({ maint_offset_g: (cfg.maint_offset_g || 0) + dg, judgments: js });
      render();
      return;
    }
    const delta = j.verdict === "tailwind" ? 0.5 : -0.5;
    const coef = Object.assign({}, cfg.coef);
    coef.c_rest = Math.round((coef.c_rest + delta) * 10) / 10;
    coef.c_training = Math.round((coef.c_training + delta) * 10) / 10;
    j.approved = true; j.applied_coef_delta = delta;
    saveBulk({ coef, judgments: js });
    render();
  });
  const bcs = $("[data-bulkconsult]"); if (bcs) bcs.addEventListener("click", () => {
    const ym = bcs.dataset.bulkconsult;
    const cfg = bulkCfg();
    const js = cfg.judgments.map((x) => Object.assign({}, x));
    const j = js.find((x) => x.month === ym);
    if (!j) return;
    const text = judgmentExportText(j);
    j.consulted = true;
    saveBulk({ judgments: js });
    try { navigator.clipboard.writeText(text); } catch (e) {}
    prompt("チーム会議チャットに貼り付けてください（コピー済み。出なければここから全選択コピー）", text);
    render();
  });
  const xs = $("[data-exitsigner]"); if (xs) xs.addEventListener("click", () => {
    const cur = bulkCfg().exit_lines.signer;
    const v = prompt("署名者として表示する名前（データ内にのみ保存され、リポジトリには載りません）", cur === "本人" ? "" : cur);
    if (v === null) return;
    saveBulk({ exit_lines: Object.assign({}, bulkCfg().exit_lines, { signer: v.trim() || "本人" }) });
    render();
  });
  const xe = $("[data-exitedit]"); if (xe) xe.addEventListener("click", () => {
    const el = bulkCfg().exit_lines;
    if (!confirm("撤退線は増量開始時の自分が封印したものです。変更にはチーム会議の決定が必要です。続けますか？（1/2）")) return;
    const reason = prompt("変更理由（必須。チーム会議の決定内容を書いてください）", "");
    if (reason === null || !reason.trim()) { alert("理由の入力がないため変更を中止しました。"); return; }
    const ws = prompt("停止・中間評価ライン（kg）", String(el.weight_stop)); if (ws === null) return;
    const wg = prompt("目標体重（kg）", String(el.weight_goal)); if (wg === null) return;
    const fs = prompt("体脂肪率ライン（%）", String(el.fat_stop)); if (fs === null) return;
    const dl = prompt("期限（YYYY-MM-DD）", el.deadline); if (dl === null) return;
    const next = Object.assign({}, el, {
      weight_stop: Number(ws) || el.weight_stop, weight_goal: Number(wg) || el.weight_goal,
      fat_stop: Number(fs) || el.fat_stop, deadline: /^\d{4}-\d{2}-\d{2}$/.test(dl.trim()) ? dl.trim() : el.deadline,
    });
    if (!confirm(`確認（2/2）：${next.weight_goal}kg／中間評価${next.weight_stop}kg・${next.fat_stop}%・${next.deadline} に変更します。よろしいですか？`)) return;
    const hist = bulkCfg().exit_history.concat({ date: toKey(logicalToday()), reason: reason.trim(),
      before: { weight_stop: el.weight_stop, weight_goal: el.weight_goal, fat_stop: el.fat_stop, deadline: el.deadline },
      after: { weight_stop: next.weight_stop, weight_goal: next.weight_goal, fat_stop: next.fat_stop, deadline: next.deadline } });
    saveBulk({ exit_lines: next, exit_history: hist });
    render();
  });
  document.querySelectorAll("[data-liftrow]").forEach((row) => {
    let timer = null;
    const start = () => {
      timer = setTimeout(() => {
        timer = null;
        const i = Number(row.dataset.liftrow);
        const key = toKey(cursor);
        const day = getDay(key);
        const r = (day.lifts || [])[i];
        if (!r) return;
        if (confirm(`「${liftLabel(r.ex)} ${fmtLoad(r.load)} ${liftRepsSets(r)}」を削除しますか？`))
          updateDay(key, { lifts: day.lifts.filter((_, x) => x !== i) });
      }, 550);
    };
    const cancel = () => { if (timer) { clearTimeout(timer); timer = null; } };
    row.addEventListener("pointerdown", start);
    row.addEventListener("pointerup", cancel);
    row.addEventListener("pointerleave", cancel);
    row.addEventListener("pointercancel", cancel);
    row.addEventListener("contextmenu", (e) => e.preventDefault());
  });

  document.querySelectorAll("[data-range]").forEach((b) =>
    b.addEventListener("click", () => { range = Number(b.dataset.range); render(); }));
  const csv = $("[data-csv]"); if (csv) csv.addEventListener("click", exportCsv);

  const sk = $("[data-savekey]"); if (sk) sk.addEventListener("click", async () => {
    const v = $("#apikeyInput").value.trim();
    if (!v || v.startsWith("●")) { setMsg = "キーを入力してください。"; render(); return; }
    localStorage.setItem(API_KEY_KEY, v);
    setMsg = "テスト中…"; render();
    try {
      await callApi({ model: MODEL_TEST, max_tokens: 10, messages: [{ role: "user", content: "1+1=" }] });
      setMsg = "保存しました。AI機能が使えます。";
    } catch (e) {
      setMsg = "保存しましたが、テスト呼び出しが通りませんでした（" + e.message + "）。通信状況か、キーが正しいか確認してください。";
    }
    render();
  });
  const dk = $("[data-delkey]"); if (dk) dk.addEventListener("click", () => {
    if (confirm("APIキーを削除しますか？")) { localStorage.removeItem(API_KEY_KEY); setMsg = "削除しました。"; render(); }
  });

  const sg = $("[data-savegh]"); if (sg) sg.addEventListener("click", async () => {
    const v = $("#ghtokenInput").value.trim();
    if (!v || v.startsWith("●")) { setMsg = "トークンを入力してください。"; render(); return; }
    localStorage.setItem(GH_TOKEN_KEY, v);
    setMsg = ""; syncReady = false;
    await syncNow();
    setMsg = syncState === "error" ? "トークンを保存しましたが同期が通りませんでした。gist権限（Read and write）が付いているか確認してください。" : "同期を開始しました。";
    render();
  });
  const sn = $("[data-syncnow]"); if (sn) sn.addEventListener("click", () => syncNow());
  const dg = $("[data-delgh]"); if (dg) dg.addEventListener("click", () => {
    if (confirm("同期トークンを削除しますか？（Gist上のデータは残ります。この端末はローカル保存に戻ります）")) {
      localStorage.removeItem(GH_TOKEN_KEY); syncState = "off"; setMsg = "削除しました。"; render();
    }
  });

  const ej = $("[data-exportjson]"); if (ej) ej.addEventListener("click", exportJson);
  const ec = $("[data-exportcsv]"); if (ec) ec.addEventListener("click", exportCsv);
  const ij = $("[data-importjson]"); if (ij) ij.addEventListener("click", () => $("#importInput").click());
}

// 写真・インポートのファイル選択（一度だけバインド）
document.getElementById("photoInput").addEventListener("change", (e) => {
  const f = e.target.files && e.target.files[0];
  e.target.value = "";
  onPhotoPicked(f);
});
// InBodyスクショ用の隠しinputを動的に用意（index.html変更を不要にするため）
(() => {
  const inp = document.createElement("input");
  inp.type = "file"; inp.accept = "image/*"; inp.id = "inbodyInput"; inp.style.display = "none";
  document.body.appendChild(inp);
  inp.addEventListener("change", (e) => {
    const f = e.target.files && e.target.files[0];
    e.target.value = "";
    onInbodyPicked(f);
  });
})();

document.getElementById("importInput").addEventListener("change", (e) => {
  const f = e.target.files && e.target.files[0];
  e.target.value = "";
  if (f) importJson(f);
});

// スタイルはすべて index.html の <style> に集約（動的<style>追加は上書き事故のもとなので廃止）

// Service Worker登録（オフライン起動用）
if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("sw.js").catch(() => {});
}

// 起動
// 復帰時の自動同期（2026-12-25本人依頼）：アプリに戻った瞬間に他端末・チャット側の書き込みを取り込む（完全再起動を不要に）
let lastFocusSync = 0;
function syncOnReturn() {
  if (typeof document !== "undefined" && document.hidden) return;
  const now = Date.now();
  if (now - lastFocusSync < 60000) return; // 60秒スロットル
  lastFocusSync = now;
  if (ghToken()) syncNow();
}
document.addEventListener("visibilitychange", syncOnReturn);
window.addEventListener("focus", syncOnReturn);

load();
aiqLoad();
// 起動時同期：初回pullが終わるまでpushしない（他端末のデータ保護）
if (ghToken()) {
  (async () => {
    try { syncState = "busy"; await syncPull(); syncState = "ok"; }
    catch (e) { syncState = "error"; }
    syncReady = true;
    renderWhenIdle(); // 起動直後の操作中にDOMを差し替えない（操作の合間に反映）
    schedulePush();
  })();
}
window.addEventListener("online", () => schedulePush());
// 画面幅がブレークポイント（900px）をまたいだら再描画
window.matchMedia("(min-width: 900px)").addEventListener("change", () => render());
// データのある最新日か今日のうち、新しい方を開く
(() => {
  const todayKey = toKey(logicalToday());
  const dated = Object.keys(data).filter((k) => (data[k].foods || []).length).sort();
  const latest = dated[dated.length - 1];
  if (latest && latest > todayKey) {
    const [y, m, d] = latest.split("-").map(Number);
    cursor = new Date(y, m - 1, d);
  }
})();
render();
aiqRun(); // 前回閉じたときに未処理だったテキスト概算を自動再開
