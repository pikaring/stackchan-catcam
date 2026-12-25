import Anthropic from "@anthropic-ai/sdk";

const JST_OFFSET_MS = 9 * 3600 * 1000;
const MAX_UPLOAD_BYTES = 1024 * 1024;
const URL_LIFETIME_SEC = 30 * 24 * 3600;
const DIGEST_PHOTO_COUNT = 4;
const DETECTION_MODEL = "@cf/facebook/detr-resnet-50";
const CAT_SCORE_THRESHOLD = 0.6;
// LINE の写真選びでは、人がこのスコア以上で写っている写真を後回しにする。
// 猫のそばに座った人が画面の大半を占める写真が、猫スコアだけで選ばれたことがあった (2026-10-31)
const PERSON_SCORE_THRESHOLD = 0.6;
// 首の向きを決めるための2つ目の判定 (Claude Haiku)。DETR は柵越しや影の猫を見落とすため。
// 見間違いもあるので LINE の写真選びには使わず、首を向ける (aim) だけに使う。
// Workers AI の LLM (Mistral / Llama 4 Scout) は猫のいない写真にも猫ありと答え、位置も当たらなかった (2026-10-27)
const VISION_MODEL = "claude-haiku-5-5"; // 首の向きを決める判定 (写真のたびに聞くので、安いモデル)
// 写真選び・気分・今していることの読み取り (1日に多くても50回ほど) は、読み取りの質を上げるため Sonnet 5.5 にする (2026-12-16)。
// Workers の変数 RATE_MODEL で替えられる (例: claude-opus-5-5)。思考は切らず、effort を low にして使う
const RATE_MODEL = "claude-sonnet-5-5";
const RATE_TIMEOUT_MS = 40000;
const RATE_MAX_TOKENS = 2048; // 思考も max_tokens に入るため、JSON の前に切れないよう余裕を持たせる
const VISION_AIM_SCORE = 0.5; // LLM が猫ありと答えたときに返す aim (ファームの CAT_HINT_SCORE 以上)
// Haiku で猫の有無を聞く写真の種類。動体検知 (motion) にも聞く (2026-12-16)。Haiku は1回あたり 0.0002 ドルほどで、動体検知は1日 150 枚まで
const VISION_KINDS = ["hourly", "search", "center", "motion"];
const AIM_HINT_SCORE = 0.3;   // ファームの CAT_HINT_SCORE と揃える。DETR がこれ未満のときだけ LLM に聞く
const VISION_TIMEOUT_MS = 10000;
// 例に数値を書くと、そのまま写して返すモデルがあったので書かない
const VISION_PROMPT =
  "This is a photo from a pet camera in a room with a wire cat cage. " +
  "Is there a cat anywhere in the image? Cats may be partly hidden behind cage bars, in shadow, or on a shelf. " +
  "If there is a cat, give the center of its body as fractions of the image size: " +
  "x from 0 (left edge) to 1 (right edge), y from 0 (top edge) to 1 (bottom edge). " +
  'Reply with only JSON: {"cat": false} or {"cat": true, "x": <number>, "y": <number>}.';

// 18:05 の写真選びで、人が写っていないか・本当に猫が写っているかを Haiku に聞く。
// 物体検出 (DETR) は後ろ姿や写真の端の袖・腕を人と判定できず (2026-11-01)、壁や暗い棚を猫と判定することもある。
// 2026-11-02 に15枚で試すと、後ろ姿・端の袖・腕だけの写真と、猫と誤判定された2枚も含めて全部当たった
const PHOTO_CHECK_PROMPT =
  "This is a photo from a pet camera in a room. Answer two questions. " +
  "1) Is any part of a human visible, such as a person seen from behind, hair, a back, an arm, a hand, a leg, or a foot? " +
  "Ignore pictures of people on posters, boxes, or screens. " +
  "2) Is a real cat clearly visible? Plush toys and pictures of cats do not count. " +
  'Reply with only JSON: {"person": true or false, "cat": true or false}.';
// 1区間で Haiku に聞く写真の上限 (猫スコアの高い順)。3枚だと、猫スコアの高い誤検知やぶれた写真に押し出されて、
// Haiku が猫ありと答えた寝ている猫の写真まで届かなかった (2026-12-03)
const PHOTO_CHECKS_PER_SLOT = 5;
// 18:05 は区間に分けず、その日いちばんよく撮れた写真を送る (2026-11-11 ユーザー判断)。
// PHOTO_CHECK_PROMPT の2問に、写りの点 (1〜10) を足して Haiku に聞く
const PHOTO_RATE_PROMPT =
  "This is a photo from a pet camera in a room. Answer six questions. " +
  "1) Is any part of a human visible, such as a person seen from behind, hair, a back, an arm, a hand, a leg, or a foot? " +
  "Ignore pictures of people on posters, boxes, or screens. " +
  "2) Is a real cat clearly visible? Plush toys and pictures of cats do not count. " +
  "3) How good is this as a photo of the cat, as an integer from 1 (poor) to 10 (excellent)? " +
  "Rate higher when the cat is large in the frame, its face and eyes are visible, it is sharp, and it is well lit. " +
  "Rate lower when it is blurry, dark, far away, cut off at the edge, or mostly hidden behind cage bars. " +
  "4) Estimate the cat's mood from its face, posture, and movement as probabilities from 0 to 1 that sum to 1: " +
  "relaxed, alert, scared, aggressive. " +
  "5) What is the cat doing in this scene? Look at what is around it: people, a sofa, a litter box, food, a window, the cage, a cat tower. " +
  "Answer in Japanese with one short line of at most 20 characters, written as the cat speaking in the first person and ending in ニャ. " +
  "Examples: 人に甘えているニャ, ソファーから降りるニャ, 歩いているニャ, トイレに入るニャ, ごはんを食べているニャ, ケージの上で丸くなっているニャ. " +
  "Describe only what you can actually see; do not guess. If you cannot tell what the cat is doing, answer an empty string. " +
  "6) If the mood is hard to judge from this photo, why? Choose one of: none, dark, blurry, far, hidden, cut_off, angle " +
  "(dark = poor light, hidden = behind cage bars or objects, cut_off = cut off at the edge, angle = face or body not visible). " +
  'Reply with only flat JSON: {"person": true or false, "cat": true or false, "quality": <integer>, ' +
  '"relaxed": <number>, "alert": <number>, "scared": <number>, "aggressive": <number>, ' +
  '"situation": "<answer to question 5>", "reason": "<one word from question 6>"}.';
// 気分の推定 (MiaoSense の4分類にならう)。写真から Claude Haiku が見た目で推定する目安で、診断ではない
// say は猫 (モモ) のセリフ
export const CAT_NAME = "モモ";
export const MOODS = {
  relaxed: { label: "リラックス", say: "リラックスしているニャ", emoji: "😌", color: "#2E9E5B" },
  alert: { label: "警戒", say: "警戒しているニャ", emoji: "👀", color: "#E0A100" },
  scared: { label: "怖がり", say: "怖いニャ…", emoji: "😨", color: "#3B7DD8" },
  aggressive: { label: "攻撃的", say: "怒っているニャ！", emoji: "😾", color: "#D64545" },
};
const UNCLEAR_SAY = "今の気分は、よくわからないニャ";
// 気分を出すのは、いちばん高い気分の確からしさ (%) がこれを超えたときだけ。60%以下なら気分は出さず、
// 何をしているか・わからない理由を出す。ほぼ同じ写真で気分が食い違ったため (2026-11-27)
const MOOD_MIN_PERCENT = 60;
// 何をしているかもわからないときに出す、わからない理由 (situation が空のとき)
const REASONS = {
  dark: "暗くてよく見えないニャ",
  blurry: "ぶれちゃったニャ",
  far: "遠くてよくわからないニャ",
  hidden: "柵のかげで見えないニャ",
  cut_off: "はしっこで見えないニャ",
  angle: "向きが悪くてわからないニャ",
};
const NEUTRAL_COLOR = "#6B7280";
const UNCLEAR_COLOR = "#9AA0A6";
// 写りの点 (1〜10) がこれ未満の写真は、猫ありと答えられても送らない。猫が端で切れて、黒いクッションが
// 画面の中央にある写真 (点は2) が、一枚目に選ばれたため (2026-12-25)
const MIN_PICK_QUALITY = 3;
const RATE_CANDIDATES = 12;          // Haiku に点を付けさせる写真の上限 (猫スコアの高い順)
const RATE_CANDIDATES_PER_HOUR = 2;  // 探す・寄せるで続けて撮った似た写真ばかりが候補にならないよう、1時間ごとの上限
const DIGEST_MIN_GAP_MIN = 60;       // 送る写真どうしをこの分数以上離す (似た写真が並ばないように)

const encoder = new TextEncoder();

function jstNow(date = new Date()) {
  const iso = new Date(date.getTime() + JST_OFFSET_MS).toISOString();
  return { date: iso.slice(0, 10), time: iso.slice(11, 19).replace(/:/g, "") };
}

function toHex(buf) {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function hmacKey(secret, usage) {
  return crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [usage]);
}

async function sign(env, key, exp) {
  const k = await hmacKey(env.SIGNING_SECRET, "sign");
  return toHex(await crypto.subtle.sign("HMAC", k, encoder.encode(`${key}.${exp}`)));
}

async function signedUrl(env, key) {
  const exp = Math.floor(Date.now() / 1000) + URL_LIFETIME_SEC;
  const sig = await sign(env, key, exp);
  return `${env.PUBLIC_BASE_URL}/img/${key}?exp=${exp}&sig=${sig}`;
}

async function verifySig(env, key, exp, sig) {
  if (!exp || !sig || Number(exp) < Date.now() / 1000) return false;
  const expected = await sign(env, key, exp);
  return expected.length === sig.length && timingSafeEqual(expected, sig);
}

function timingSafeEqual(a, b) {
  const ab = encoder.encode(a);
  const bb = encoder.encode(b);
  if (ab.length !== bb.length) return false;
  return crypto.subtle.timingSafeEqual(ab, bb);
}

function authorized(request, env) {
  const header = request.headers.get("Authorization") || "";
  return env.UPLOAD_TOKEN && timingSafeEqual(header, `Bearer ${env.UPLOAD_TOKEN}`);
}

// 画像内で最もスコアの高い "cat" のスコアと、首を向ける猫の枠の中心の位置を返す。
// 首を向けるのは AIM_HINT_SCORE 以上の猫のうち、枠がいちばん大きいもの。遠くの棚のぬいぐるみが
// 本物の猫より高いスコアで猫と判定され、首が本物の猫から離れたことがあった (2026-10-28)。近くの本物の猫は大きく写る。
// cx は横 (0=左端, 1=右端)、cy は縦 (0=上端, 1=下端)。猫がいなければ null。判定に失敗したら cat は -1（不明）
// person は "person" の最高スコア (LINE の写真選びで人の写った写真を後回しにするため)
export function bestCat(detections, width, height) {
  let best = null;
  let biggest = null;
  let person = 0;
  for (const d of detections) {
    if (d.label === "person") person = Math.max(person, d.score);
    if (d.label !== "cat") continue;
    if (!best || d.score > best.score) best = d;
    if (d.score >= AIM_HINT_SCORE && (!biggest || boxArea(d.box) > boxArea(biggest.box))) biggest = d;
  }
  if (!best) return { cat: 0, cx: null, cy: null, person };
  const { xmin, xmax, ymin, ymax } = (biggest || best).box || {};
  return { cat: best.score, cx: boxCenter(xmin, xmax, width), cy: boxCenter(ymin, ymax, height), person };
}

function boxArea(box) {
  const { xmin, xmax, ymin, ymax } = box || {};
  const area = (xmax - xmin) * (ymax - ymin);
  return Number.isFinite(area) ? area : 0;
}

// 座標が 0-1 の正規化値ならそのまま、ピクセルなら画像の幅 (高さ) で割る
function boxCenter(min, max, size) {
  if (!Number.isFinite(min) || !Number.isFinite(max)) return null;
  const center = (min + max) / 2;
  return max <= 1 ? center : size > 0 ? center / size : null;
}

async function detectCat(env, body, width, height) {
  try {
    const detections = await env.AI.run(DETECTION_MODEL, { image: [...new Uint8Array(body)] });
    return bestCat(detections, width, height);
  } catch (err) {
    console.error("cat detection failed", err);
    return { cat: -1, cx: null, cy: null, person: null };
  }
}

// 起動後最初のアップロードに付く再起動の情報 (リセット理由など) をメタデータ用に取り出す
const BOOT_INFO_KEYS = ["reset", "boots", "heap", "wifi"];
export function bootInfo(params) {
  const info = {};
  for (const k of BOOT_INFO_KEYS) {
    const v = params.get(k);
    if (v && /^[A-Za-z0-9_]{1,16}$/.test(v)) info[k] = v;
  }
  return info;
}

// LLM の返答から {x, y} を取り出す。猫なし・読めなければ null
export function parseVision(text) {
  const m = typeof text === "string" ? text.match(/\{[^}]*\}/) : null;
  if (!m) return null;
  try {
    const j = JSON.parse(m[0]);
    if (j.cat !== true) return null;
    const unit = (v) => (Number.isFinite(Number(v)) && Number(v) >= 0 && Number(v) <= 1 ? Number(v) : null);
    return { x: unit(j.x), y: unit(j.y) };
  } catch {
    return null;
  }
}

// Haiku の答えから「送ってよい写真か」(猫あり、avoidPeople なら人なしも) を取り出す。読めなければ null
export function parsePhotoCheck(text, avoidPeople = true) {
  const m = typeof text === "string" ? text.match(/\{[^}]*\}/) : null;
  if (!m) return null;
  try {
    const j = JSON.parse(m[0]);
    if (typeof j.person !== "boolean" || typeof j.cat !== "boolean") return null;
    return avoidPeople ? !j.person && j.cat : j.cat;
  } catch {
    return null;
  }
}

// 4つの気分の確率から { mood, confidence } を取り出す。確率が読めない・確信が低いときは mood が null (不明瞭)。
// 確率は合計が1になるよう直す。Haiku の「判断できる写りか」の答えでは打ち消さない (不明瞭が多すぎたため、2026-11-27)
export function parseMood(j) {
  const probs = Object.keys(MOODS).map((k) => [k, Number(j[k])]);
  if (probs.some(([, v]) => !Number.isFinite(v) || v < 0)) return { mood: null, confidence: 0 };
  const total = probs.reduce((sum, [, v]) => sum + v, 0);
  if (total <= 0) return { mood: null, confidence: 0 };
  const [mood, top] = probs.reduce((a, b) => (b[1] > a[1] ? b : a));
  const confidence = top / total;
  // 0.6 が 0.5999… になる誤差を避け、% に丸めてから比べる
  return Math.round(confidence * 100) > MOOD_MIN_PERCENT ? { mood, confidence } : { mood: null, confidence };
}

// 何をしているか (モモのセリフ)。短い一文だけ受け取る。空・長すぎる・カギ括弧や改行を含むものは null
const MAX_SITUATION_LENGTH = 30;
export function parseSituation(value) {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (text === "" || text.length > MAX_SITUATION_LENGTH || /[「」\n\r<>]/.test(text)) return null;
  return text;
}

// Haiku の写りの採点から { ok: 送ってよいか, quality: 1〜10, mood, confidence } を取り出す。読めなければ null
// 気分だけ読めなくても写真選びは止めない (mood は null = 不明瞭)
export function parsePhotoRating(text, avoidPeople = true) {
  const ok = parsePhotoCheck(text, avoidPeople);
  if (ok === null) return null;
  const j = JSON.parse(text.match(/\{[^}]*\}/)[0]);
  const quality = Number(j.quality);
  if (!Number.isFinite(quality) || quality < 1 || quality > 10) return null;
  return { ok, quality, ...parseMood(j), situation: parseSituation(j.situation), reason: REASONS[j.reason] ? j.reason : null };
}

async function askVision(env, body) {
  const text = await askHaiku(env, body, VISION_PROMPT);
  return text === null ? { answered: false, cat: null } : { answered: true, cat: parseVision(text) };
}

// R2 の写真が送ってよいもの (猫あり、avoidPeople なら人なしも) かを Haiku に聞く。true / false、答えられなければ null
async function checkPhoto(env, key, avoidPeople = true) {
  const object = await env.PHOTOS.get(key);
  if (!object) return null;
  return parsePhotoCheck(await askHaiku(env, await object.arrayBuffer(), PHOTO_CHECK_PROMPT), avoidPeople);
}

// R2 の写真を Haiku に採点させる。{ ok, quality }、答えられなければ null
async function ratePhoto(env, key, avoidPeople = true) {
  const object = await env.PHOTOS.get(key);
  if (!object) return null;
  const text = await askHaiku(env, await object.arrayBuffer(), PHOTO_RATE_PROMPT, {
    model: env.RATE_MODEL || RATE_MODEL,
    timeoutMs: RATE_TIMEOUT_MS,
    maxTokens: RATE_MAX_TOKENS,
  });
  const rating = parsePhotoRating(text, avoidPeople);
  // 読めなかった理由を後で調べられるよう、答えの頭を残す (気分が読めなかったときも)
  if (rating === null || rating.mood === null) console.log("rate", key, rating === null ? "unreadable" : "mood-null", JSON.stringify(String(text).slice(0, 300)));
  return rating;
}

// 画像と質問を Haiku に送り、答えの文字列を返す。キーがない・拒否・エラーなら null
async function askHaiku(env, body, prompt, { model = VISION_MODEL, timeoutMs = VISION_TIMEOUT_MS, maxTokens = 1024 } = {}) {
  if (!env.ANTHROPIC_API_KEY) return null;
  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY, timeout: timeoutMs, maxRetries: 0 });
  const data = btoa(Array.from(new Uint8Array(body), (c) => String.fromCharCode(c)).join(""));
  try {
    const msg = await client.messages.create({
      model,
      max_tokens: maxTokens,
      output_config: { effort: "low" },
      messages: [
        {
          role: "user",
          content: [
            { type: "image", source: { type: "base64", media_type: "image/jpeg", data } },
            { type: "text", text: prompt },
          ],
        },
      ],
    });
    if (msg.stop_reason === "refusal") return null;
    // 答えの前に説明文が付くことがあるので、呼び出し側が JSON の部分だけを読む
    return msg.content.filter((b) => b.type === "text").map((b) => b.text).join("");
  } catch (err) {
    console.error("haiku check failed", err instanceof Anthropic.APIError ? `${err.status} ${err.message}` : err);
    return null;
  }
}

async function handleUpload(request, env) {
  if (!authorized(request, env)) return new Response("unauthorized", { status: 401 });
  const params = new URL(request.url).searchParams;
  const kind = ["motion", "center", "search"].includes(params.get("kind")) ? params.get("kind") : "hourly";
  const width = Number(params.get("w")) || 0;
  const height = Number(params.get("h")) || 0;
  const body = await request.arrayBuffer();
  if (body.byteLength === 0 || body.byteLength > MAX_UPLOAD_BYTES) {
    return new Response("bad size", { status: 413 });
  }
  const head = new Uint8Array(body, 0, 2);
  if (head[0] !== 0xff || head[1] !== 0xd8) return new Response("not a jpeg", { status: 400 });

  const { cat, cx, cy, person } = await detectCat(env, body, width, height);
  // aim/aimCx/aimCy は首の向きを決めるためだけの値。cat (DETR) は LINE の写真選びに使う
  let aim = cat;
  let aimCx = cx;
  let aimCy = cy;
  const extra = {};
  if (person !== null) extra.person = person.toFixed(3);
  if (cat >= 0 && cat < AIM_HINT_SCORE && VISION_KINDS.includes(kind)) {
    const vision = await askVision(env, body);
    if (vision.answered) extra.vision = vision.cat ? "cat" : "none";
    if (vision.cat) {
      aim = VISION_AIM_SCORE;
      aimCx = vision.cat.x;
      aimCy = vision.cat.y;
      if (aimCx !== null) extra.vx = aimCx.toFixed(2);
      if (aimCy !== null) extra.vy = aimCy.toFixed(2);
    }
  }
  const { date, time } = jstNow();
  const key = `photos/${date}/${time}-${kind}.jpg`;
  await env.PHOTOS.put(key, body, {
    httpMetadata: { contentType: "image/jpeg" },
    customMetadata: { kind, cat: cat.toFixed(3), ...extra, ...bootInfo(params) },
  });
  return Response.json({ key, cat, cx, cy, aim, aimCx, aimCy });
}

async function handleImage(request, env, key) {
  const url = new URL(request.url);
  if (!(await verifySig(env, key, url.searchParams.get("exp"), url.searchParams.get("sig")))) {
    return new Response("forbidden", { status: 403 });
  }
  const object = await env.PHOTOS.get(key);
  if (!object) return new Response("not found", { status: 404 });
  return new Response(object.body, {
    headers: { "Content-Type": "image/jpeg", "Cache-Control": "private, max-age=86400" },
  });
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

// 写真を押したときに開くページ。LINE の画像は押すと画像ファイルだけが開き、メッセージの文字は付かないため、
// 写真とモモのセリフを並べて出す。文字は URL の t (セリフ)・s (確からしさなど)・c (色。# なしの16進) で受け取る
export function viewerHtml(imgSrc, text, sub, color) {
  const c = /^[0-9A-Fa-f]{6}$/.test(color) ? `#${color}` : UNCLEAR_COLOR;
  return `<!doctype html>
<html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>${escapeHtml(CAT_NAME)}の写真</title>
<style>body{margin:0;background:#111;color:#fff;font-family:system-ui,-apple-system,"Hiragino Sans",sans-serif}main{max-width:900px;margin:0 auto}
img{display:block;width:100%;height:auto}.cap{padding:14px 16px 28px;border-top:6px solid ${c}}.t{font-size:20px;font-weight:700;color:${c}}.s{margin-top:6px;font-size:13px;color:#aaa}</style>
</head><body><main><img src="${escapeHtml(imgSrc)}" alt="">
<div class="cap"><div class="t">${escapeHtml(text)}</div>${sub ? `<div class="s">${escapeHtml(sub)}</div>` : ""}</div></main></body></html>`;
}

async function handleViewer(request, env, key) {
  const url = new URL(request.url);
  const exp = url.searchParams.get("exp");
  const sig = url.searchParams.get("sig");
  if (!(await verifySig(env, key, exp, sig))) return new Response("forbidden", { status: 403 });
  const imgSrc = `/img/${key}?exp=${encodeURIComponent(exp)}&sig=${encodeURIComponent(sig)}`;
  const html = viewerHtml(imgSrc, url.searchParams.get("t") || "", url.searchParams.get("s") || "", url.searchParams.get("c") || "");
  return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "private, no-store" } });
}

// LINE の URI は1000文字まで。気分つきの写真を押したときに開くページの URL (長すぎれば null = 写真そのもの)
async function viewerUrl(env, key, caption) {
  const exp = Math.floor(Date.now() / 1000) + URL_LIFETIME_SEC;
  const sig = await sign(env, key, exp);
  const q = `exp=${exp}&sig=${sig}&t=${encodeURIComponent(caption.text)}&s=${encodeURIComponent(caption.sub || "")}&c=${caption.color.slice(1)}`;
  const url = `${env.PUBLIC_BASE_URL}/photo/${key}?${q}`;
  return url.length <= 1000 ? url : null;
}

// 選んだ写真の、画像の URL・気分・押したときに開くページ
async function photoLinks(env, picks) {
  const urls = await Promise.all(picks.map((o) => signedUrl(env, o.key)));
  const moods = picks.map((o) => o.moodResult);
  const taps = await Promise.all(picks.map((o) => (o.moodResult ? viewerUrl(env, o.key, moodCaption(o.moodResult)) : null)));
  return { urls, moods, taps };
}

export function catScoreOf(object) {
  const score = Number(object.customMetadata?.cat);
  return Number.isFinite(score) ? score : -1;
}

// 人が写っているか。person の記録がない写真 (2026-10-31 より前) は人なしとみなす
export function hasPerson(object) {
  const score = Number(object.customMetadata?.person);
  return Number.isFinite(score) && score >= PERSON_SCORE_THRESHOLD;
}

// 猫が写っている写真だけを対象に、時系列で4等分した各区間から猫スコア最大の1枚を選ぶ。
// avoidPeople なら、区間に人の写っていない写真があれば、その中から選ぶ (なければ人ありからも選ぶ)
export function pickPhotos(objects, count = DIGEST_PHOTO_COUNT, threshold = CAT_SCORE_THRESHOLD, avoidPeople = true) {
  const person = avoidPeople ? hasPerson : () => false;
  const cats = catPhotos(objects, threshold);
  if (cats.length <= count) {
    const noPerson = cats.filter((o) => !person(o));
    return noPerson.length > 0 ? noPerson : cats;
  }
  // 人なしを優先し、どちらも同じなら猫スコアの高い方
  const better = (a, b) => {
    if (person(a) !== person(b)) return person(a) ? b : a;
    return catScoreOf(b) > catScoreOf(a) ? b : a;
  };
  const picks = [];
  for (let i = 0; i < count; i++) {
    const from = Math.floor((i * cats.length) / count);
    const to = Math.floor(((i + 1) * cats.length) / count);
    picks.push(cats.slice(from, to).reduce(better));
  }
  return picks;
}

// Haiku が「猫あり」と答えた写真か (R2 のメタデータ vision。首の向きを決めるときに聞く)
export function visionSaysCat(object) {
  return object.customMetadata?.vision === "cat";
}

// 候補にする猫スコア。withVision なら、Haiku が猫ありと答えた写真は、物体検出が低くても足切りの値として扱う。
// 丸くなって寝ている猫は物体検出が苦手で、いちばんよく撮れた写真 (物体検出 0.185) が候補から外れたため (2026-12-03)。
// 見間違いもあるので、Haiku で写真を確かめる選び方 (pickCheckedPhotos / pickBestPhotos) でだけ使う
function candidateScore(object, withVision) {
  const score = catScoreOf(object);
  return withVision && visionSaysCat(object) ? Math.max(score, CAT_SCORE_THRESHOLD) : score;
}

function catPhotos(objects, threshold = CAT_SCORE_THRESHOLD, withVision = false) {
  return objects.filter((o) => candidateScore(o, withVision) >= threshold).sort((a, b) => (a.key < b.key ? -1 : 1));
}

// 18:05 の写真選び。pickPhotos と同じ区間ごとに、猫スコアの高い順に Haiku に確かめ、
// 最初に「人なしで猫あり」と答えた写真を選ぶ。聞いた写真がどれも駄目な区間は飛ばす (送る枚数が減る)。
// Haiku が答えられないときだけ pickPhotos の結果を使う。答えたのに送れる写真がなければ、何も選ばない (写りの点が MIN_PICK_QUALITY 未満の写真も送らない)。
// check は (key) => true (送ってよい) / false / null (答えられない)。テストで差し替えられるよう引数にしている
export async function pickCheckedPhotos(objects, check, count = DIGEST_PHOTO_COUNT, avoidPeople = true) {
  const fallback = pickPhotos(objects, count, CAT_SCORE_THRESHOLD, avoidPeople);
  const cats = catPhotos(objects, CAT_SCORE_THRESHOLD, true);
  const slots = [];
  if (cats.length <= count) {
    for (const o of cats) slots.push([o]);
  } else {
    for (let i = 0; i < count; i++) {
      slots.push(cats.slice(Math.floor((i * cats.length) / count), Math.floor(((i + 1) * cats.length) / count)));
    }
  }
  const picks = [];
  for (const slot of slots) {
    const candidates = slot
      .filter((o) => !avoidPeople || !hasPerson(o))
      .sort((a, b) => candidateScore(b, true) - candidateScore(a, true))
      .slice(0, PHOTO_CHECKS_PER_SLOT);
    let chosen = null;
    for (const o of candidates) {
      const result = await check(o.key);
      if (result === null) return fallback; // Haiku が答えられないときは物体検出の結果だけで選ぶ
      // check は true / false か、気分つきの { ok, quality, mood, confidence } を返す
      const ok = typeof result === "object" ? result.ok && result.quality >= MIN_PICK_QUALITY : result;
      if (ok) {
        if (typeof result === "object") {
          o.moodResult = { mood: result.mood, confidence: result.confidence, situation: result.situation, reason: result.reason };
        }
        chosen = o;
        break;
      }
    }
    picks.push(chosen);
  }
  // Haiku が答えたのに、どの写真も送れないときは、物体検出だけの選び方にはしない (黒いクッションなどの誤検知が並ぶため)
  return picks.filter((o) => o);
}

// key (photos/<日付>/HHMMSS-<kind>.jpg) の撮った時刻を分で返す。18:05 は前日分もまたぐので日付も含める
function minuteOf(key) {
  return Date.parse(key.slice(7, 17)) / 60000 + Number(key.slice(18, 20)) * 60 + Number(key.slice(20, 22));
}

// 18:05 の写真選び (digestRange の24時間分)。猫スコアの高い写真 (1時間に2枚まで、合わせて12枚まで) を Haiku に採点させ、
// 「人なしで猫あり」の中から点の高い順に、すでに選んだ写真と1時間以上離れたものを count 枚まで選ぶ。
// 送るときは時間順に並べる。Haiku が答えられないときだけ pickPhotos の結果を使う。答えたのに送れる写真がなければ、何も選ばない。
// rate は (key) => { ok, quality } / null (答えられない)。テストで差し替えられるよう引数にしている
export async function pickBestPhotos(objects, rate, count = DIGEST_PHOTO_COUNT, avoidPeople = true) {
  const fallback = pickPhotos(objects, count, CAT_SCORE_THRESHOLD, avoidPeople);
  const perHour = new Map();
  const candidates = [];
  for (const o of catPhotos(objects, CAT_SCORE_THRESHOLD, true)
    .filter((o) => !avoidPeople || !hasPerson(o))
    .sort((a, b) => candidateScore(b, true) - candidateScore(a, true))) {
    const hour = o.key.slice(7, 20); // 日付/時
    if ((perHour.get(hour) ?? 0) >= RATE_CANDIDATES_PER_HOUR) continue;
    perHour.set(hour, (perHour.get(hour) ?? 0) + 1);
    candidates.push(o);
    if (candidates.length >= RATE_CANDIDATES) break;
  }
  const ratings = await Promise.all(candidates.map((o) => rate(o.key)));
  if (ratings.some((r) => r === null)) return fallback; // Haiku が答えられないときは物体検出の結果だけで選ぶ
  const ranked = candidates
    .map((o, i) => ({ o, ...ratings[i] }))
    .filter((c) => c.ok && c.quality >= MIN_PICK_QUALITY)
    .sort((a, b) => b.quality - a.quality || catScoreOf(b.o) - catScoreOf(a.o));
  const picks = [];
  for (const { o, mood, confidence, situation, reason } of ranked) {
    if (picks.length >= count) break;
    if (picks.every((p) => Math.abs(minuteOf(p.key) - minuteOf(o.key)) >= DIGEST_MIN_GAP_MIN)) {
      o.moodResult = { mood, confidence, situation, reason }; // LINE の写真に添える気分 (buildFlex に渡す)
      picks.push(o);
    }
  }
  picks.sort((a, b) => (a.key < b.key ? -1 : 1));
  return picks; // Haiku が答えたのに選べないときも、物体検出だけの選び方にはしない (pickCheckedPhotos と同じ)
}

function imageBox(url, tapUrl = url) {
  return {
    type: "image",
    url,
    size: "full",
    aspectMode: "cover",
    aspectRatio: "4:3",
    flex: 1,
    action: { type: "uri", uri: tapUrl },
  };
}

// 気分の表示 (モモのセリフ)。result が undefined (気分を調べていない) なら null
// sub は確からしさ (気分がわかったときだけ)
export function moodCaption(result) {
  if (!result) return null;
  const m = result.mood && MOODS[result.mood];
  if (m) {
    return { text: `${m.emoji} ${CAT_NAME}「${m.say}」`, sub: `確からしさ ${Math.round(result.confidence * 100)}%`, color: m.color };
  }
  // 気分がわからないときは、何をしているかを出す。それもわからなければ、わからない理由
  if (result.situation) return { text: `😺 ${CAT_NAME}「${result.situation}」`, sub: "気分は、よくわからないニャ", color: NEUTRAL_COLOR };
  return { text: `❔ ${CAT_NAME}「${REASONS[result.reason] || UNCLEAR_SAY}」`, sub: null, color: UNCLEAR_COLOR };
}

// 気分があれば、写真を気分の色の枠で囲み、下に気分と確からしさを添える
function photoCell(url, result, tapUrl = url) {
  const caption = moodCaption(result);
  if (!caption) return imageBox(url, tapUrl);
  return {
    type: "box",
    layout: "vertical",
    flex: 1,
    spacing: "xs",
    paddingAll: "xs",
    cornerRadius: "md",
    borderWidth: "medium",
    borderColor: caption.color,
    contents: [
      imageBox(url, tapUrl),
      { type: "text", text: caption.text, size: "xs", weight: "bold", color: caption.color, align: "center", wrap: true },
      ...(caption.sub ? [{ type: "text", text: caption.sub, size: "xxs", color: "#9AA0A6", align: "center" }] : []),
    ],
  };
}

// moods は urls と同じ順の気分の配列 (省略すると気分を添えない)。
// taps は写真を押したときに開くページ (省略すると写真そのもの)。気分つきの写真は、モモのセリフつきのページを開く
export function buildFlex(date, urls, title = `今日の猫 ${date}`, moods = [], taps = []) {
  const rows = [];
  for (let i = 0; i < urls.length; i += 2) {
    rows.push({
      type: "box",
      layout: "horizontal",
      spacing: "sm",
      contents: urls.slice(i, i + 2).map((url, j) => photoCell(url, moods[i + j], taps[i + j] || url)),
    });
  }
  if (moods.some(Boolean)) {
    rows.push({ type: "text", text: `${CAT_NAME}の気分は、写真から AI が見た目で推定した目安です`, size: "xxs", color: "#9AA0A6", wrap: true });
  }
  return {
    type: "flex",
    altText: title,
    contents: {
      type: "bubble",
      size: "mega",
      header: {
        type: "box",
        layout: "vertical",
        contents: [{ type: "text", text: `🐱 ${title}`, weight: "bold" }],
      },
      body: { type: "box", layout: "vertical", spacing: "sm", contents: rows },
    },
  };
}

// to が空なら友だち全員へ broadcast
async function lineSend(env, message, to = env.LINE_TO) {
  const endpoint = to ? "push" : "broadcast";
  const payload = to ? { to, messages: [message] } : { messages: [message] };
  const res = await fetch(`https://api.line.me/v2/bot/message/${endpoint}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}`,
    },
    body: JSON.stringify(payload),
  });
  if (!res.ok) throw new Error(`LINE ${endpoint} failed: ${res.status} ${await res.text()}`);
}

// to を渡すとその人だけへ送る (確認用。POST /digest?owner=1 で持ち主へ)
// 18:05 の対象は前日 18:05 から。当日だけだと、猫のよく写る夕方〜夜 (18:05 以降) の写真がどの日にも入らなかった (2026-11-17)
export function digestRange(now = new Date()) {
  const today = jstNow(now);
  const yesterday = jstNow(new Date(now.getTime() - 24 * 3600 * 1000));
  return { date: today.date, dates: [yesterday.date, today.date], fromKey: `${yesterday.date}/180500` };
}

async function sendDigest(env, to = env.LINE_TO) {
  const { date, dates, fromKey } = digestRange();
  let objects = [];
  for (const d of dates) {
    const listed = await env.PHOTOS.list({ prefix: `photos/${d}/`, include: ["customMetadata"] });
    objects = objects.concat(listed.objects);
  }
  objects = objects.filter((o) => o.key.slice("photos/".length) >= fromKey);
  // 6:00・12:00 に持ち主へ送った写真も含め、全部から選ぶ。持ち主への送信は確認用で、18:05 は全員へ送るため (2026-11-11)
  // 人が写っていても選ぶ (avoidPeople = false)。人を避けるのをやめた (2026-11-25)
  const picks = await pickBestPhotos(objects, (key) => ratePhoto(env, key, false), DIGEST_PHOTO_COUNT, false);
  if (picks.length === 0) {
    await lineSend(env, { type: "text", text: `${date} は猫が写った写真がありませんでした。` }, to);
    return { date, sent: 0 };
  }
  const { urls, moods, taps } = await photoLinks(env, picks);
  await lineSend(env, buildFlex(date, urls, undefined, moods, taps), to);
  return { date, sent: picks.length };
}

// 6:00 と 12:00 JST に、持ち主 (LINE_OWNER_ID) だけへ途中経過の写真を送る。人が写っていてもよい。
// 6:00 は前日 12:00 から、12:00 は当日 6:00 からの写真が対象。Mac がスリープしていても届くよう Worker から送る
export const OWNER_REPORT_CRONS = { "0 21 * * *": 6, "0 3 * * *": 12 };

export function ownerReportRange(now = new Date()) {
  const today = jstNow(now);
  const hour = Number(today.time.slice(0, 2));
  if (hour < 12) {
    const yesterday = jstNow(new Date(now.getTime() - 24 * 3600 * 1000));
    return { title: "朝の猫", dates: [yesterday.date, today.date], fromKey: `${yesterday.date}/120000` };
  }
  return { title: "昼の猫", dates: [today.date], fromKey: `${today.date}/060000` };
}

// 試し送りでは、期間を from / to (JST の "2026-11-25/120000" の形) で指定できる。省略すると、時刻に応じた期間
const RANGE_KEY = /^\d{4}-\d{2}-\d{2}\/\d{6}$/;
// dry なら LINE へは送らず、選んだ写真と、Haiku に確かめた全部の答えを返す (写真が少ない理由を調べるため)
async function sendOwnerReport(env, now = new Date(), range = null, dry = false) {
  if (!env.LINE_OWNER_ID) return { sent: 0, reason: "LINE_OWNER_ID is not set" };
  const { title, dates, fromKey } = range
    ? { title: "試し送り", dates: [...new Set([range.from.slice(0, 10), range.to.slice(0, 10)])], fromKey: range.from }
    : ownerReportRange(now);
  let objects = [];
  for (const date of dates) {
    const listed = await env.PHOTOS.list({ prefix: `photos/${date}/`, include: ["customMetadata"] });
    objects = objects.concat(listed.objects);
  }
  objects = objects.filter((o) => o.key.slice("photos/".length) >= fromKey && (!range || o.key.slice("photos/".length) <= range.to));
  // 写りの点は使わないが、気分を添えるため、18:05 と同じ採点の質問で確かめる
  const checked = [];
  const picks = await pickCheckedPhotos(
    objects,
    async (key) => {
      const r = await ratePhoto(env, key, false);
      checked.push({ key: key.slice("photos/".length), ...(r ?? { ok: null }) });
      return r;
    },
    DIGEST_PHOTO_COUNT,
    false,
  );
  if (dry) return { dry: true, model: env.RATE_MODEL || RATE_MODEL, photos: objects.length, picked: picks.map((o) => o.key.slice("photos/".length)), checked };
  if (picks.length === 0) {
    const last = objects.map((o) => o.key).sort().pop();
    const text = last
      ? `${title}: 猫が写った写真なし（写真 ${objects.length} 枚、最後は ${last.slice(7, 24)}）`
      : `${title}: 写真が1枚もありません。カメラが止まっているかもしれません（電源・Wi-Fi を確認）`;
    await lineSend(env, { type: "text", text }, env.LINE_OWNER_ID);
    return { sent: 0, photos: objects.length };
  }
  const { urls, moods, taps } = await photoLinks(env, picks);
  const times = picks.map((o) => `${o.key.slice(18, 20)}:${o.key.slice(20, 22)}`).join(" ");
  await lineSend(env, buildFlex(dates.at(-1), urls, `${title} ${times}`, moods, taps), env.LINE_OWNER_ID);
  return { sent: picks.length, photos: objects.length };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "POST" && url.pathname === "/upload") return handleUpload(request, env);
    if (request.method === "GET" && url.pathname.startsWith("/photo/")) {
      return handleViewer(request, env, decodeURIComponent(url.pathname.slice("/photo/".length)));
    }
    if (request.method === "GET" && url.pathname.startsWith("/img/")) {
      return handleImage(request, env, decodeURIComponent(url.pathname.slice("/img/".length)));
    }
    if (request.method === "POST" && url.pathname === "/digest") {
      if (!authorized(request, env)) return new Response("unauthorized", { status: 401 });
      if (url.searchParams.get("owner") === "1" && !env.LINE_OWNER_ID) return new Response("LINE_OWNER_ID is not set", { status: 400 });
      return Response.json(await sendDigest(env, url.searchParams.get("owner") === "1" ? env.LINE_OWNER_ID : env.LINE_TO));
    }
    if (request.method === "POST" && url.pathname === "/owner-report") {
      if (!authorized(request, env)) return new Response("unauthorized", { status: 401 });
      const from = url.searchParams.get("from");
      const to = url.searchParams.get("to");
      if ((from || to) && !(RANGE_KEY.test(from || "") && RANGE_KEY.test(to || "") && from < to)) {
        return new Response("from and to must be like 2026-11-25/120000, from < to", { status: 400 });
      }
      return Response.json(await sendOwnerReport(env, new Date(), from ? { from, to } : null, url.searchParams.get("dry") === "1"));
    }
    return new Response("not found", { status: 404 });
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(event.cron in OWNER_REPORT_CRONS ? sendOwnerReport(env) : sendDigest(env));
  },
};
