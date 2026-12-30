"""watches/*.json の条件を確認し、満たされた瞬間に通知する。結果は docs/data/status.json に保存。

使い方: python scripts/check.py [--dry-run]   (--dry-run は通知も保存もしない)
環境変数 TARGET: due=サーチ時刻が来たものだけ / all=全部 / それ以外=そのIDの1件だけ
"""
import json
import os
import re
import sys
import time
import unicodedata
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import urlsplit
from urllib.robotparser import RobotFileParser

import requests
from bs4 import BeautifulSoup

ROOT = Path(__file__).resolve().parent.parent
REPO = os.environ.get("GITHUB_REPOSITORY", "")
UA = "mihariban/1.0" + (f" (+https://github.com/{REPO})" if REPO else "")
TIMEOUT = 25
MAX_BYTES = 5_000_000
ERRORS_BEFORE_NOTICE = 3
DEFAULT_EVERY = 180  # 分
MIN_EVERY = 15
SLACK = 5  # 起動時刻のずれを許す分数
JST = timezone(timedelta(hours=9))
REPEATS = ("1d", "1w", "2w", "1m", "2m", "3m", "6m", "1y")
KEEPALIVE_DAYS = 20  # 更新が長く無いと、GitHubが定期実行を止めてしまうため
HISTORY_MAX = 200


class CheckError(Exception):
    """画面にそのまま表示する、確認できなかった理由。"""


# ---------- 設定 ----------

def validate(w):
    if not isinstance(w, dict):
        raise CheckError("設定ファイルの形式が正しくありません")
    if not str(w.get("name") or "").strip():
        raise CheckError("name(名前)がありません")
    if w.get("type") == "todo":
        if w.get("due"):
            try:
                due_at(w)
            except (TypeError, ValueError):
                raise CheckError("due(日時)は 2027-01-05T18:00 の形で書いてください") from None
        if w.get("repeat") and (w["repeat"] not in REPEATS or not w.get("due")):
            raise CheckError("repeat(繰り返し)の値が正しくないか、due(日時)がありません")
        return
    u = urlsplit(str(w.get("url") or ""))
    if u.scheme not in ("http", "https") or not u.hostname:
        raise CheckError("url は http:// か https:// で始めてください")
    if w.get("type") == "price":
        t = w.get("target")
        if isinstance(t, bool) or not isinstance(t, (int, float)) or t <= 0:
            raise CheckError("target(目標価格)は正の数字で書いてください")
    elif w.get("type") == "keyword":
        if not squash(str(w.get("keyword") or "")):
            raise CheckError("keyword(監視する言葉)がありません")
        if w.get("when", "appears") not in ("appears", "disappears"):
            raise CheckError("when は appears か disappears です")
    else:
        raise CheckError("type は todo・price・keyword のどれかです")
    e = w.get("every", DEFAULT_EVERY)
    if isinstance(e, bool) or not isinstance(e, int) or (e != 0 and e < MIN_EVERY):
        raise CheckError(f"every(サーチ間隔)は {MIN_EVERY} 以上の分数か、0(定期サーチなし)です")


def condition_key(w):
    """監視条件が書き換えられたら過去の状態を捨てるための目印。"""
    if w["type"] == "todo":
        return json.dumps(["todo", w.get("due"), bool(w.get("done"))])
    return json.dumps([w.get(k) for k in ("type", "url", "target", "keyword", "when", "selector")],
                      ensure_ascii=False)


def due_at(w):
    """due は日本時間の「2027-01-05T18:00」。"""
    return datetime.strptime(w["due"], "%Y-%m-%dT%H:%M").replace(tzinfo=JST)


def process_todo(w, prev, now, notify):
    """日時が来たら通知。nag が true なら、済むまで1日1回くり返す。"""
    key = condition_key(w)
    s = prev if prev.get("key") == key else {"key": key}
    if w.get("done") or not w.get("due"):
        return s
    at = datetime.fromisoformat(now)
    if at < due_at(w):
        return s
    if s.get("notifiedAt"):
        since = at - datetime.fromisoformat(s["notifiedAt"])
        if not w.get("nag") or since < timedelta(days=1, minutes=-SLACK):
            return s
    d = due_at(w)
    if notify(f"リマインド: {w['name']}", f"予定 {d.month}月{d.day}日 {d:%H:%M}", app_url()):
        s = {**s, "notifiedAt": now}
    return s


def app_url():
    owner, _, name = REPO.partition("/")
    if not name:
        return ""
    host = f"{owner.lower()}.github.io"
    return f"https://{host}/" + ("" if name.lower() == host else f"{name}/")


def is_due(w, state, now):
    """定期サーチの時刻が来たか。新規や条件変更の直後は間隔に関係なくサーチする。"""
    if state.get("key") != condition_key(w) or not state.get("checkedAt"):
        return True
    every = w.get("every", DEFAULT_EVERY)
    if not every:
        return False
    elapsed = datetime.fromisoformat(now) - datetime.fromisoformat(state["checkedAt"])
    return elapsed.total_seconds() >= (every - SLACK) * 60


# ---------- 取得 ----------

_robots = {}


def allowed_by_robots(url):
    p = urlsplit(url)
    origin = f"{p.scheme}://{p.netloc}"
    if origin not in _robots:
        rp = RobotFileParser()
        try:
            r = requests.get(origin + "/robots.txt", headers={"User-Agent": UA}, timeout=TIMEOUT)
            rp.parse(r.text.splitlines() if r.ok else [])
        except requests.RequestException:
            rp.parse([])
        _robots[origin] = rp
    return _robots[origin].can_fetch(UA, url)


def fetch(url):
    if not allowed_by_robots(url):
        raise CheckError("このサイトは自動アクセスを禁止しています(robots.txt)")
    try:
        with requests.get(url, headers={"User-Agent": UA, "Accept-Language": "ja,en;q=0.5"},
                          timeout=TIMEOUT, stream=True) as r:
            if r.status_code in (401, 403, 429, 503):
                raise CheckError(f"サイト側に自動アクセスを断られました(HTTP {r.status_code})")
            if not r.ok:
                raise CheckError(f"ページを開けませんでした(HTTP {r.status_code})")
            body = b""
            for chunk in r.iter_content(65536):
                body += chunk
                if len(body) > MAX_BYTES:
                    raise CheckError("ページが大きすぎます")
            ctype = r.headers.get("Content-Type", "")
            enc = r.encoding if "charset" in ctype.lower() else None
            return BeautifulSoup(body, "html.parser", from_encoding=enc)
    except requests.RequestException as e:
        raise CheckError(f"ページに接続できませんでした({type(e).__name__})") from e


# ---------- 読み取り ----------

NUM = r"\d[\d,]*(?:\.\d+)?"


def to_number(value):
    """「¥3,980(税込)」などから金額を取り出す。通貨記号が付いた数字を優先。"""
    if isinstance(value, bool) or value is None:
        return None
    s = unicodedata.normalize("NFKC", str(value))
    m = (re.search(rf"[¥\\$€£]\s*({NUM})", s) or re.search(rf"({NUM})\s*円", s)
         or re.search(rf"(?<![\d.,])({NUM})(?![\d.,]*\s*%)", s))
    if not m:
        return None
    n = float(m.group(1).replace(",", ""))
    return int(n) if n.is_integer() else n


def _as_list(x):
    return x if isinstance(x, list) else [x]


def _products(node):
    if isinstance(node, list):
        for n in node:
            yield from _products(n)
    elif isinstance(node, dict):
        if set(_as_list(node.get("@type"))) & {"Product", "ProductGroup"}:
            yield node
        for key in ("@graph", "mainEntity", "hasVariant"):
            yield from _products(node.get(key))


def _offer_price(offers):
    for o in _as_list(offers):
        if not isinstance(o, dict):
            continue
        spec = [s for s in _as_list(o.get("priceSpecification")) if isinstance(s, dict)]
        for v in [o.get("price"), o.get("lowPrice")] + [s.get("price") for s in spec]:
            n = to_number(v)
            if n:
                return n
        n = _offer_price(o.get("offers")) if o.get("offers") else None
        if n:
            return n
    return None


def extract_price(soup, selector=None):
    if selector:
        el = select(soup, selector)
        n = to_number(el.get("content") or el.get_text(" ", strip=True))
        if n is None:
            raise CheckError("セレクタの場所に金額が見つかりませんでした")
        return n
    for tag in soup.find_all("script", type="application/ld+json"):
        try:
            data = json.loads(tag.string or "", strict=False)
        except ValueError:
            continue
        for product in _products(data):
            n = _offer_price(product.get("offers"))
            if n:
                return n
    for attrs in ({"property": "product:price:amount"}, {"property": "og:price:amount"},
                  {"itemprop": "price"}):
        el = soup.find(attrs=attrs)
        if el:
            n = to_number(el.get("content") or el.get_text(" ", strip=True))
            if n:
                return n
    raise CheckError("価格を自動で見つけられませんでした。CSSセレクタの指定を試してください")


def select(soup, selector):
    try:
        el = soup.select_one(selector)
    except Exception as e:
        raise CheckError("CSSセレクタの書き方が正しくありません") from e
    if el is None:
        raise CheckError("CSSセレクタに合う場所がページにありませんでした")
    return el


def squash(s):
    """全角半角・大文字小文字・空白の違いを無視して比較する。"""
    return re.sub(r"\s+", "", unicodedata.normalize("NFKC", s)).casefold()


def has_keyword(soup, keyword, selector=None):
    if selector:
        soup = select(soup, selector)
    for t in soup.find_all(["script", "style", "noscript", "template"]):
        t.extract()
    return squash(keyword) in squash(soup.get_text(" "))


# ---------- 判定 ----------

def evaluate(w, prev, soup, now):
    """(新しい状態, 条件を満たしているか) を返す。"""
    s = dict(prev)
    if w["type"] == "price":
        price = extract_price(soup, w.get("selector"))
        hist = list(s.get("history") or [])
        if not hist or hist[-1]["p"] != price:
            hist.append({"t": now, "p": price})
        s["history"] = hist[-HISTORY_MAX:]
        s["lowest"] = min(price, s.get("lowest", price))
        s["price"] = price
        return s, price <= w["target"]
    found = has_keyword(soup, w["keyword"], w.get("selector"))
    s["found"] = found
    if w.get("when", "appears") == "appears":
        return s, found
    # 「消えたら」は、一度は表示を確認してから。エラー画面などでの誤報を防ぐ。
    s["seen"] = bool(s.get("seen") or found)
    return s, s["seen"] and not found


def message(w, s):
    if w["type"] == "price":
        return (f"{w['name']} が目標価格以下になりました",
                f"現在 {s['price']:,}円(目標 {w['target']:,}円以下)")
    verb = "表示されました" if w.get("when", "appears") == "appears" else "消えました"
    return f"{w['name']}: 「{w['keyword']}」が{verb}", f"ページ上で「{w['keyword']}」が{verb}。"


def process(w, prev, now, get=fetch, notify=None):
    """1件を確認する。条件が「満たされていない→満たされた」に変わった時だけ通知。"""
    prev = prev if prev.get("key") == condition_key(w) else {}
    s = {**prev, "key": condition_key(w), "checkedAt": now}
    try:
        s, met = evaluate(w, s, get(w["url"]), now)
    except CheckError as e:
        s["error"] = str(e)
        s["errors"] = prev.get("errors", 0) + 1
        if s["errors"] >= ERRORS_BEFORE_NOTICE and not prev.get("errorNotified"):
            s["errorNotified"] = notify(f"{w['name']} を確認できていません",
                                        f"{s['errors']}回続けて失敗しました。理由: {e}", w["url"])
        return s
    for k in ("error", "errors", "errorNotified"):
        s.pop(k, None)
    s["okAt"] = now
    s["met"] = met
    if not met:
        s["notified"] = False
    elif not prev.get("notified"):
        title, body = message(w, s)
        s["notified"] = notify(title, body, w["url"])  # 失敗なら次回もう一度送る
        if s["notified"]:
            s["notifiedAt"] = now
    return s


# ---------- 通知 ----------

def notify_all(title, body, url):
    """使える通知先すべてに送る。1つでも届けば True。"""
    env = os.environ.get
    jobs = []
    if env("GITHUB_TOKEN") and REPO:
        jobs.append(("GitHub", lambda: send_issue(title, body, url)))
    if env("DISCORD_WEBHOOK_URL"):
        jobs.append(("Discord", lambda: requests.post(
            env("DISCORD_WEBHOOK_URL"), timeout=TIMEOUT,
            json={"content": f"**{title}**\n{body}\n{url}"[:1900], "allowed_mentions": {"parse": []}})))
    if env("NTFY_TOPIC"):
        jobs.append(("ntfy", lambda: requests.post(
            "https://ntfy.sh/", timeout=TIMEOUT,
            json={"topic": env("NTFY_TOPIC"), "title": title, "message": body, **({"click": url} if url else {})})))
    ok = False
    for name, send in jobs:
        try:
            r = send()
            print(f"  通知 {name}: HTTP {r.status_code}")
            ok = ok or r.ok
        except requests.RequestException as e:
            print(f"  通知 {name}: 失敗 {type(e).__name__}")  # URLに秘密が含まれるので詳細は出さない
    if not jobs:
        print("  通知先がありません")
    return ok


def send_issue(title, body, url):
    owner = REPO.split("/")[0]
    api = f"https://api.github.com/repos/{REPO}/issues"
    head = {"Authorization": f"Bearer {os.environ['GITHUB_TOKEN']}",
            "Accept": "application/vnd.github+json"}
    data = {"title": title[:240], "body": f"@{owner}\n\n{body}\n\n{url}"}
    r = requests.post(api, headers=head, json={**data, "assignees": [owner]}, timeout=TIMEOUT)
    if r.status_code == 422:  # 組織のリポジトリでは担当者にできない
        r = requests.post(api, headers=head, json=data, timeout=TIMEOUT)
    return r


# ---------- 実行 ----------

def run(root=ROOT, dry=False, target="all", now=None):
    """(結果一覧, 保存内容が変わったか) を返す。"""
    out = root / "docs/data/status.json"
    try:
        old = json.loads(out.read_text("utf-8"))
    except (OSError, ValueError):
        old = {}
    states = {w["id"]: w.get("state") or {} for w in old.get("watches", [])}
    now = now or datetime.now(timezone.utc).isoformat(timespec="seconds")

    def notify(title, body, url):
        print(f"  → {title} / {body}")
        return False if dry else notify_all(title, body, url)

    result, searched = [], 0
    for path in sorted((root / "watches").glob("*.json")):
        old_state = states.get(path.stem, {})
        chosen = target in ("all", path.stem)
        try:
            w = json.loads(path.read_text("utf-8-sig"))
            validate(w)
        except (ValueError, CheckError) as e:
            why = str(e) if isinstance(e, CheckError) else "JSONの書き方が正しくありません"
            print(f"{path.stem}: {why}")
            name = w.get("name") if isinstance(e, CheckError) and isinstance(w, dict) else None
            keep = old_state.get("error") == why and not chosen
            result.append({"id": path.stem, "name": str(name or path.stem), "type": "invalid",
                           "state": old_state if keep else {"error": why, "checkedAt": now}})
            continue
        if w["type"] == "todo":
            result.append({**w, "id": path.stem, "state": process_todo(w, old_state, now, notify)})
            continue
        state = old_state
        if chosen or (target == "due" and is_due(w, old_state, now)):
            if searched:
                time.sleep(1.5)  # 相手サイトに負担をかけない
            searched += 1
            try:
                state = process(w, old_state, now, notify=notify)
            except Exception as e:  # 1件の想定外エラーで全体を止めない
                state = {**old_state, "key": condition_key(w), "checkedAt": now,
                         "error": f"想定外のエラー({type(e).__name__})"}
            print(f"{w['name']}: {state.get('error') or ('条件達成' if state.get('met') else '条件未達')}")
        result.append({**w, "id": path.stem, "state": state})

    last = old.get("updatedAt")
    stale = not last or (datetime.fromisoformat(now) - datetime.fromisoformat(last)).days >= KEEPALIVE_DAYS
    changed = stale or result != old.get("watches")
    if changed and not dry:
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(json.dumps({"repo": REPO, "branch": os.environ.get("GITHUB_REF_NAME", "main"),
                                   "updatedAt": now, "watches": result},
                                  ensure_ascii=False, indent=1) + "\n", "utf-8")
    print(f"{searched}件サーチ")
    return result, changed


if __name__ == "__main__":
    is_dry = "--dry-run" in sys.argv
    _, has_changed = run(dry=is_dry, target=os.environ.get("TARGET") or "all")
    if os.environ.get("GITHUB_OUTPUT"):
        with open(os.environ["GITHUB_OUTPUT"], "a") as f:
            f.write(f"changed={str(has_changed).lower()}\n")
