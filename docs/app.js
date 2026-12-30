"use strict";
const $ = id => document.getElementById(id);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const yen = n => Number(n).toLocaleString("ja-JP") + "円";
const fmt = t => new Date(t).toLocaleString("ja-JP", {month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "Asia/Tokyo"});
const sleep = ms => new Promise(r => setTimeout(r, ms));
const EVERY = [[15, "15分ごと"], [30, "30分ごと"], [60, "1時間ごと"], [180, "3時間ごと"], [360, "6時間ごと"], [720, "12時間ごと"], [1440, "1日ごと"], [0, "しない(手動だけ)"]];
const REPEAT = [["", "なし"], ["1d", "毎日"], ["1w", "毎週"], ["2w", "2週間ごと"], ["1m", "毎月"], ["2m", "2か月ごと"], ["3m", "3か月ごと"], ["6m", "半年ごと"], ["1y", "毎年"]];
const DEFAULT_EVERY = 180, WAIT_MS = 5 * 60e3;
const everyOf = w => w.every ?? DEFAULT_EVERY;
const everyText = n => n ? (EVERY.find(e => e[0] === n)?.[1] || n + "分ごと") + "にサーチ" : "定期サーチなし";

const isTodo = w => w.type === "todo";
const canSearch = w => !isTodo(w);

// 日時は日本時間の「2027-01-05T18:00」で保存する
const dueMs = w => w.due ? Date.parse(w.due + ":00+09:00") : NaN;
const jst = (ms = Date.now()) => new Date(ms + 9 * 36e5).toISOString().slice(0, 16);
function addRepeat(due, r) {
  const d = new Date(due + ":00Z"), n = parseInt(r), u = r.slice(-1);
  if (u === "d" || u === "w") d.setUTCDate(d.getUTCDate() + n * (u === "w" ? 7 : 1));
  else {
    const day = d.getUTCDate();
    d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() + (u === "y" ? 12 * n : n));
    d.setUTCDate(Math.min(day, new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate()));
  }
  return d.toISOString().slice(0, 16);
}
function nextDue(w) { let d = addRepeat(w.due, w.repeat); while (d <= jst()) d = addRepeat(d, w.repeat); return d; }
const isLate = w => isTodo(w) && !w.done && dueMs(w) <= Date.now();
const isMet = w => w.type === "price" ? w.state?.price != null && w.state.price <= w.target : w.type === "keyword" && w.state?.found != null && !!w.state.met;

let repo = "", branch = "main", watches = [], busy = null, token = "", editing = null;

// ---------- GitHub ----------

const store = {
  key: () => "mihariban-token:" + repo,
  get() { try { return localStorage.getItem(this.key()) || ""; } catch { return ""; } },
  set(v) { try { v ? localStorage.setItem(this.key(), v) : localStorage.removeItem(this.key()); } catch { /* 保存できない環境では今回だけ有効 */ } },
};

async function api(path, opt = {}) {
  let r;
  try {
    r = await fetch(`https://api.github.com/repos/${repo}${path}`, {
      cache: "no-store", ...opt,
      headers: {Authorization: "Bearer " + (opt.token || token), Accept: opt.accept || "application/vnd.github+json"},
      body: opt.body && JSON.stringify(opt.body)});
  } catch { throw new Error("GitHubにつながりませんでした。通信環境を確かめてください。"); }
  if (r.status === 409 && opt.method && !opt.again) { await sleep(1200); return api(path, {...opt, again: true}); }
  if (r.ok) return r.status === 204 ? null : r.json().catch(() => null);
  const why = {401: "トークンが無効か期限切れです。接続し直してください。",
    403: "トークンの権限が足りません。Actions と Contents を「Read and write」にしてください。",
    404: "見つかりませんでした。トークンの対象リポジトリと権限を確かめてください。",
    409: "ほかの更新と重なりました。もう一度お試しください。"}[r.status];
  throw Object.assign(new Error(why || `GitHubでエラーが起きました(${r.status})。`), {status: r.status});
}
const file = id => `/contents/watches/${encodeURIComponent(id)}.json`;
const b64 = s => btoa(Array.from(new TextEncoder().encode(s), c => String.fromCharCode(c)).join(""));
const unb64 = s => new TextDecoder().decode(Uint8Array.from(atob(s.replace(/\s/g, "")), c => c.charCodeAt(0)));
const latest = () => api(`/contents/docs/data/status.json?ref=${encodeURIComponent(branch)}`, {accept: "application/vnd.github.raw+json"});
/** 登録ファイルを全部まとめて読む。status.jsonは1分ほど遅れるので、設定はこちらを正とする。 */
async function files() {
  const [owner, name] = repo.split("/");
  const r = await fetch("https://api.github.com/graphql", {method: "POST", headers: {Authorization: "Bearer " + token}, body: JSON.stringify({
    query: "query($o:String!,$n:String!,$e:String!){repository(owner:$o,name:$n){object(expression:$e){... on Tree{entries{name object{... on Blob{text}}}}}}}",
    variables: {o: owner, n: name, e: branch + ":watches"}})}).catch(() => null);
  const d = r?.ok ? await r.json() : null;
  if (!d?.data?.repository) throw new Error("最新の一覧を読み込めませんでした。少し前の内容を表示しています。");
  return (d.data.repository.object?.entries || []).filter(f => f.name.endsWith(".json")).map(f => {
    const id = f.name.slice(0, -5);
    try { const w = JSON.parse(f.object.text.replace(/^\uFEFF/, "")); if (w && w.name && w.type) return {...w, id}; } catch { /* 下で扱う */ }
    return {id, name: id, type: "invalid", state: {error: "設定ファイルの書き方が正しくありません"}};
  });
}
async function refresh() {
  const d = await latest();
  branch = d.branch || branch;
  const st = Object.fromEntries(d.watches.map(w => [w.id, w.state]));
  watches = (await files()).map(w => ({...w, state: w.state || st[w.id] || {}}));
}
const runs = event => api(`/actions/workflows/monitor.yml/runs?event=${event}&per_page=10`).then(d => d.workflow_runs || []);

// ---------- 表示 ----------

function notice(text) { $("notice").textContent = text || ""; $("notice").hidden = !text; }
function button(text, cls, fn) { const b = el("button", cls, text); b.type = "button"; b.addEventListener("click", fn); return b; }

function todoRow(w) {
  const li = el("li"), left = el("div"), late = isLate(w), now = el("div", "now" + (late ? " unmet" : ""));
  left.append(el("div", "name", w.name));
  const info = [w.due && new Date(dueMs(w)).toLocaleString("ja-JP", {month: "numeric", day: "numeric", weekday: "short", hour: "2-digit", minute: "2-digit", timeZone: "Asia/Tokyo"}),
    w.repeat && REPEAT.find(r => r[0] === w.repeat)?.[1], !w.done && w.due && w.nag && "済むまで毎日通知"].filter(Boolean).join("　");
  if (info) left.append(el("p", "sub", info));
  if (!w.done && w.due) {
    const days = Math.round((Date.parse(w.due.slice(0, 10)) - Date.parse(jst().slice(0, 10))) / 864e5);
    now.textContent = late ? (days < 0 ? -days + "日すぎ" : "時間です") : days === 0 ? "今日" : days === 1 ? "明日" : "あと" + days + "日";
  }
  li.append(left, now);
  if (w.state?.error) li.append(el("p", "err", w.state.error));
  const links = el("div", "links");
  if (w.done) links.append(button("戻す", "text", () => change(w, {done: undefined}, "戻しました。")));
  else links.append(button("済んだ", "btn small", () => finish(w)), button("編集", "text", () => openEditor(w)));
  links.append(button("削除", "text", () => remove(w)));
  li.append(links);
  return li;
}

function row(w) {
  if (isTodo(w)) return todoRow(w);
  const s = w.state || {}, met = isMet(w), known = w.type === "price" ? s.price != null : s.found != null;
  const li = el("li", met ? "met" : ""), left = el("div"), now = el("div", "now" + (known ? (met ? " met" : " unmet") : ""));
  let cond = "設定を直してください";
  if (w.type === "price") {
    cond = yen(w.target) + "以下で通知";
    if (known) {
      now.textContent = yen(s.price);
      now.append(el("small", "", met ? "目標達成" : "あと" + yen(s.price - w.target)));
      const prev = (s.history || []).at(-2);
      cond += "　最安 " + yen(s.lowest) + (prev ? "　変更前 " + yen(prev.p) : "");
    }
  } else if (w.type === "keyword") {
    const gone = w.when === "disappears";
    cond = `「${w.keyword}」が${gone ? "消えたら" : "出たら"}通知`;
    if (known) now.textContent = met ? (gone ? "消えた" : "出た") : s.found ? "まだ表示中" : "まだ出ていない";
  }
  if (!now.textContent) now.textContent = s.error ? "読み取れず" : "未サーチ";
  left.append(el("div", "name", w.name), el("p", "sub", cond));
  if (w.type !== "invalid") left.append(el("p", "sub", everyText(everyOf(w)) + (s.checkedAt ? "　前回 " + fmt(s.checkedAt) : "")));
  if (s.notifiedAt) left.append(el("p", "sub", "最後の通知 " + fmt(s.notifiedAt)));
  li.append(left, now);
  if (s.error) li.append(el("p", "err", s.error + (s.okAt ? `(表示は${fmt(s.okAt)}時点)` : "")));
  const links = el("div", "links"), mine = busy === w.id || busy === "*";
  const go = button(mine ? "サーチ中…" : "今すぐサーチ", "btn quiet small", () => search(w.id));
  go.disabled = !!busy;
  links.append(go);
  if (/^https?:\/\//.test(w.url || "")) { const a = el("a", "", "ページを開く"); a.href = w.url; a.target = "_blank"; a.rel = "noopener"; links.append(a); }
  links.append(button("編集", "text", () => openEditor(w)), button("削除", "text", () => remove(w)));
  li.append(links);
  return li;
}

function section(title, items, cls) {
  if (!items.length) return [];
  const h = el("h2", "sec", title), ul = el("ul", cls);
  h.append(el("span", "", items.length + "件")); ul.append(...items.map(row));
  return [h, ul];
}

function render() {
  const open = watches.filter(w => !w.done), done = watches.filter(w => w.done), hot = w => isLate(w) || isMet(w);
  const byDue = (a, b) => (dueMs(a) || Infinity) - (dueMs(b) || Infinity) || 0;
  const wasOpen = $("list").querySelector("details")?.open;
  const out = [...section("今やること", open.filter(hot).sort((a, b) => isTodo(b) - isTodo(a) || byDue(a, b))),
    ...section("これから", open.filter(w => isTodo(w) && !hot(w)).sort(byDue)),
    ...section("見張り中", open.filter(w => canSearch(w) && !hot(w)))];
  if (!open.length) out.push(el("p", "empty", "忘れたくないことはありません。上の欄から追加できます。"));
  if (done.length) {
    const d = el("details"), ul = el("ul", "done-list");
    d.open = !!wasOpen; d.style.marginTop = "28px"; ul.append(...done.map(row)); d.append(el("summary", "", `済んだもの ${done.length}件`), ul); out.push(d);
  }
  $("list").replaceChildren(...out);
  const ws = watches.filter(canSearch), last = ws.map(w => w.state?.checkedAt).filter(Boolean).sort((a, b) => new Date(a) - new Date(b)).at(-1);
  const late = ws.some(w => w.type !== "invalid" && everyOf(w) && w.state?.checkedAt && Date.now() - new Date(w.state.checkedAt) > (everyOf(w) + 1440) * 6e4);
  $("updated").textContent = last ? "最終サーチ " + fmt(last) + (late ? "　定期サーチが1日以上遅れています" : "") : "リマインドと見張りの一覧";
  $("updated").classList.toggle("late", late);
  $("all").hidden = !ws.length; $("all").disabled = !!busy;
  $("all").textContent = busy === "*" ? "サーチ中…" : "全部サーチ";
  $("conn").textContent = token ? "登録内容は公開されます。GitHubと接続済み。" : "見るだけの状態です。追加やサーチをするには接続が必要です。";
  $("connect").textContent = token ? "接続を解除" : "GitHubと接続する";
}

function apply(d) { watches = d.watches || []; branch = d.branch || "main"; }

async function load() {
  let d = {watches: []}, failed = false;
  try { const r = await fetch("data/status.json?t=" + Date.now()); if (!r.ok) throw 0; d = await r.json(); } catch { failed = true; }
  const m = location.hostname.match(/^(.+)\.github\.io$/);
  repo = d.repo || (m ? m[1] + "/" + (location.pathname.split("/")[1] || location.hostname) : "");
  token = repo ? store.get() : "";
  apply(d); render();
  if (token) try { await refresh(); failed = false; render(); } catch (e) { notice(e.message); return; }
  if (failed) notice("結果を読み込めませんでした。ページを再読み込みしてください。");
}

// ---------- 接続 ----------

function needToken() {
  if (token) return false;
  if (!repo) { notice("GitHub Pagesで公開すると使えるようになります。"); return true; }
  $("tokenLink").href = "https://github.com/settings/personal-access-tokens/new?" + new URLSearchParams({name: "mihariban", description: repo, contents: "write", actions: "write"});
  $("repoName").textContent = repo; $("suMsg").textContent = ""; $("setup").showModal();
  return true;
}
$("tokenForm").addEventListener("submit", async e => {
  e.preventDefault();
  const t = $("token").value.trim();
  try { await api("", {token: t}); } catch (err) { $("suMsg").textContent = err.message; return; }
  token = t; store.set(t); $("token").value = ""; $("setup").close();
  notice("接続しました。"); render();
  try { await refresh(); render(); } catch (err) { notice(err.message); }
});
$("connect").addEventListener("click", () => {
  if (!token) return needToken();
  token = ""; store.set(""); render();
  notice("接続を解除しました。もう使わない場合は、GitHubの設定画面でトークンも削除してください。");
});

// ---------- サーチ ----------

const stamps = ws => Object.fromEntries(ws.map(w => [w.id, w.state?.checkedAt]));

/** ids すべてのサーチ結果が保存されるまで待つ。 */
async function waitResult(ids, before, event, lastRun) {
  const end = Date.now() + WAIT_MS;
  while (Date.now() < end) {
    await sleep(4000);
    const now = stamps((await latest()).watches);
    if (ids.every(id => now[id] && now[id] !== before[id])) return refresh();
    const run = (await runs(event))[0];
    if (run && run.id > lastRun && run.status === "completed" && run.conclusion !== "success")
      throw new Error(run.conclusion === "cancelled" ? "ほかの更新と重なって中止されました。もう一度お試しください。" : "サーチに失敗しました。GitHubのActionsで詳細を確認できます。");
  }
  throw new Error("時間がかかっています。GitHubが混んでいるかもしれません。少し待って再読み込みしてください。");
}

async function working(id, text, fn) {
  busy = id; notice(text); render();
  try { notice(await fn()); } catch (e) { notice(e.message); }
  busy = null; render();
}

function report(id) {
  const w = watches.find(x => x.id === id), s = w?.state || {};
  if (!w) return "サーチしました。";
  if (s.error) return `${w.name}: ${s.error}`;
  return `${w.name}: ` + (w.type === "price" ? yen(s.price) + (isMet(w) ? "。目標達成です。" : `。あと${yen(s.price - w.target)}です。`) : s.met ? "条件を満たしました。" : "まだ条件を満たしていません。");
}

function search(id) {
  if (busy || needToken()) return;
  const name = id === "*" ? "全部" : watches.find(w => w.id === id).name;
  return working(id, `${name}をサーチしています。1分ほどかかります。`, async () => {
    const last = (await runs("workflow_dispatch"))[0]?.id || 0;
    const ids = id === "*" ? watches.filter(canSearch).map(w => w.id) : [id], before = stamps(watches);
    await api("/actions/workflows/monitor.yml/dispatches", {method: "POST", body: {ref: branch, inputs: {id: id === "*" ? "" : id}}});
    await waitResult(ids, before, "workflow_dispatch", last);
    return id === "*" ? "全部サーチしました。" : report(id);
  });
}
$("all").addEventListener("click", () => search("*"));

// ---------- やること ----------

const configOf = ({id, state, ...w}) => w;
let queue = Promise.resolve();

/** 画面を先に変え、保存は順番に行う。失敗したら最新の内容に戻す。 */
function save(w, message) {
  watches = [...watches.filter(x => x.id !== w.id), w]; render();
  return queue = queue.then(async () => {
    let sha;
    try { sha = (await api(`${file(w.id)}?ref=${encodeURIComponent(branch)}`)).sha; } catch (e) { if (e.status !== 404) throw e; }
    await api(file(w.id), {method: "PUT", body: {message, content: b64(JSON.stringify(configOf(w), null, 2) + "\n"), branch, ...(sha && {sha})}});
    return true;
  }).catch(async e => {
    try { await refresh(); render(); } catch { /* 元のエラーを表示する */ }
    notice("保存できませんでした。" + e.message);
    return false;
  });
}
async function change(w, patch, done) {
  if (needToken()) return;
  if (await save({...w, ...patch}, `更新: ${w.name}`)) notice(done);
}
function finish(w) {
  if (!w.repeat) return change(w, {done: true}, `「${w.name}」を済みにしました。`);
  const due = nextDue(w);
  return change(w, {due, state: {}}, `「${w.name}」を済みにしました。次は${fmt(dueMs({due}))}です。`);
}

function quickOptions() {
  const today = jst().slice(0, 10), next = jst(Date.now() + 864e5).slice(0, 10), o = [["", "通知なし"]];
  if (jst() < today + "T18:00") o.push([today + "T18:00", "今日 18:00"]);
  o.push([next + "T09:00", "明日 9:00"], [next + "T18:00", "明日 18:00"], ["pick", "日時を選ぶ…"]);
  $("qWhen").replaceChildren(...o.map(([v, t]) => { const e = el("option", "", t); e.value = v; return e; }));
}
quickOptions();
$("quick").addEventListener("submit", async e => {
  e.preventDefault();
  const name = $("qName").value.trim(), due = $("qWhen").value;
  if (!name) return;
  if (due === "pick") return openEditor(null, {type: "todo", name, nag: true});
  if (needToken()) return;
  $("qName").value = ""; quickOptions(); $("qName").focus();
  if (await save({id: "todo-" + Date.now(), name, type: "todo", ...(due && {due, nag: true}), state: {}}, `追加: ${name}`))
    notice(`「${name}」を追加しました。`);
});

// ---------- 追加・編集・削除 ----------

const type = () => document.querySelector("[name=type]:checked").value;
function sync() {
  document.querySelectorAll("[data-for]").forEach(e => e.hidden = !e.dataset.for.split(" ").includes(type()));
  for (const [id, on] of [["target", type() === "price"], ["keyword", type() === "keyword"], ["url", type() !== "todo"]]) { $(id).required = on; $(id).disabled = !on; }
  $("due").required = type() === "todo" && !!$("repeat").value;
}
$("repeat").replaceChildren(...REPEAT.map(([v, t]) => { const o = el("option", "", t); o.value = v; return o; }));
$("repeat").addEventListener("change", sync);
document.querySelectorAll("[name=type]").forEach(r => r.addEventListener("change", sync));

async function openEditor(w, preset) {
  if (busy) return notice("サーチが終わってから操作してください。");
  if (w && needToken()) return;
  let cur = preset || {}, sha;
  if (w) try {
    await queue;
    const f = await api(`${file(w.id)}?ref=${encodeURIComponent(branch)}`);
    sha = f.sha;
    try { cur = JSON.parse(unb64(f.content).replace(/^\uFEFF/, "")) || {}; } catch { cur = {}; }
  } catch (e) { return notice(e.message); }
  editing = {id: w?.id, sha, cur};
  const n = cur.every ?? DEFAULT_EVERY;
  const opts = EVERY.some(e => e[0] === n) ? EVERY : [[n, n + "分ごと"], ...EVERY];
  $("every").replaceChildren(...opts.map(([v, t]) => { const o = el("option", "", t); o.value = v; return o; }));
  $("form").reset();
  document.querySelector(`[name=type][value=${["todo", "keyword"].includes(cur.type) ? cur.type : "price"}]`).checked = true;
  for (const k of ["name", "url", "target", "keyword", "selector", "due", "repeat"]) $(k).value = cur[k] ?? "";
  $("when").value = cur.when === "disappears" ? "disappears" : "appears";
  $("every").value = n;
  $("nag").checked = cur.type === "todo" ? !!cur.nag : true;
  $("more").open = !!cur.selector;
  $("edTitle").textContent = w ? "編集" : "追加";
  $("save").textContent = token ? "保存する" : "GitHubで登録する";
  $("save").disabled = false;
  $("edNote").textContent = (token ? "" : "GitHubの画面が開きます。「Commit changes」を押すと登録完了です。") + "登録内容は公開されます。";
  $("edMsg").textContent = "";
  sync(); $("editor").showModal();
}
$("add").addEventListener("click", () => openEditor(null, {type: "price"}));

const sameCondition = (a, b) => ["type", "url", "target", "keyword", "when", "selector"].every(k => a[k] === b[k]);

$("form").addEventListener("submit", async e => {
  e.preventDefault();
  const {id: oldId, sha, cur} = editing, w = {...cur, name: $("name").value.trim(), type: type()};
  for (const k of ["url", "target", "keyword", "when", "selector", "every", "due", "repeat", "nag"]) delete w[k];
  if (w.type === "todo") {
    if ($("due").value) { w.due = $("due").value.slice(0, 16); w.nag = $("nag").checked; if ($("repeat").value) w.repeat = $("repeat").value; }
  } else {
    delete w.done;
    w.url = $("url").value.trim(); w.every = Number($("every").value);
    if ($("selector").value.trim()) w.selector = $("selector").value.trim();
  }
  if (w.type === "price") w.target = Number($("target").value);
  if (w.type === "keyword") { w.keyword = $("keyword").value.trim(); w.when = $("when").value; }
  if (!w.name || (w.type === "keyword" && !w.keyword)) { $("edMsg").textContent = "空白だけの項目があります。"; return; }
  const id = oldId || (w.type === "todo" ? "todo-" : "watch-") + Date.now(), text = JSON.stringify(w, null, 2) + "\n";
  if (!token) {
    if (!repo) { $("edMsg").textContent = "GitHub Pagesで公開すると登録できるようになります。"; return; }
    window.open(`https://github.com/${repo}/new/${branch}?` + new URLSearchParams({filename: `watches/${id}.json`, value: text}), "_blank", "noopener");
    $("editor").close();
    return;
  }
  $("save").disabled = true;
  let last;
  try {
    last = (await runs("push"))[0]?.id || 0;
    await api(file(id), {method: "PUT", body: {message: `${oldId ? "編集" : "追加"}: ${w.name}`, content: b64(text), branch, ...(sha && {sha})}});
  } catch (err) { $("edMsg").textContent = err.message; $("save").disabled = false; return; }
  $("editor").close();
  if (!oldId) { $("qName").value = ""; quickOptions(); }
  const old = watches.find(x => x.id === id), again = !old || !sameCondition(cur, w), before = stamps(watches);
  watches = [...watches.filter(x => x.id !== id), {...w, id, state: again ? {} : old.state}];
  if (!again || isTodo(w)) { notice("保存しました。"); render(); return; }
  working(id, "保存しました。続けて最初のサーチをしています。1分ほどかかります。", async () => { await waitResult([id], before, "push", last); return report(id); });
});

async function remove(w) {
  if (busy) return notice("サーチが終わってから操作してください。");
  if (needToken() || !confirm(`「${w.name}」を削除しますか?`)) return;
  try {
    await queue;
    const f = await api(`${file(w.id)}?ref=${encodeURIComponent(branch)}`);
    await api(file(w.id), {method: "DELETE", body: {message: `削除: ${w.name}`, sha: f.sha, branch}});
  } catch (e) { return notice(e.message); }
  watches = watches.filter(x => x.id !== w.id);
  notice("削除しました。"); render();
}

document.querySelectorAll("[data-close]").forEach(b => b.addEventListener("click", () => b.closest("dialog").close()));
load();
setInterval(() => { if (!document.querySelector("dialog[open]")) render(); }, 60e3);
