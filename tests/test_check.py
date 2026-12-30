import sys
from pathlib import Path

import pytest
from bs4 import BeautifulSoup

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))
import check as c

S = lambda h: BeautifulSoup(h, "html.parser")
P = {"name": "a", "type": "price", "url": "https://x.test/", "target": 1000}
K = {"name": "a", "type": "keyword", "url": "https://x.test/", "keyword": "開催中"}


@pytest.mark.parametrize("text,n", [("¥3,980(税込)", 3980), ("３，９８０円", 3980), ("20%OFF 3,980円", 3980),
                                    ("1980.00", 1980), (12.5, 12.5), ("売切", None), ("20%", None)])
def test_number(text, n):
    assert c.to_number(text) == n


@pytest.mark.parametrize("html", [
    '<script type="application/ld+json">{"@graph":[{"@type":"Product","offers":[{"price":"900"}]}]}</script>',
    '<script type="application/ld+json">{"@type":"Product","offers":{"lowPrice":900}}</script>',
    '<meta property="product:price:amount" content="900">',
    '<span itemprop="price">900円</span>'])
def test_auto_price(html):
    assert c.extract_price(S(html)) == 900


def test_no_guess():
    with pytest.raises(c.CheckError):
        c.extract_price(S("<p>送料 500円</p>"))
    assert c.extract_price(S("<p class=p>¥500</p>"), ".p") == 500


def drive(w, pages, ok=True):
    sent, s = [], {}
    for p in pages:
        def get(_):
            if p is None:
                raise c.CheckError("x")
            return S(p)
        s = c.process(w, s, "t", get=get, notify=lambda *a: sent.append(a) or ok)
    return sent, s


def price(n):
    return f'<b itemprop="price">{n}</b>'


def test_notifies_once_then_rearms():
    assert len(drive(P, map(price, [1500, 1000, 900]))[0]) == 1
    assert len(drive(P, map(price, [900, 1500, 900]))[0]) == 2


def test_error_does_not_renotify_and_reports_once():
    assert len(drive(P, [price(900), None, price(900)])[0]) == 1
    assert len(drive(P, [None] * 6)[0]) == 1


def test_failed_send_retries():
    assert len(drive(P, [price(900)] * 3, ok=False)[0]) == 3


def test_keyword():
    assert len(drive(K, ["準備中", "開 催 中", "開催中"])[0]) == 1
    assert not drive(K, ["<script>開催中</script>"])[0]


def test_disappears_needs_to_be_seen_first():
    w = {**K, "when": "disappears"}
    assert not drive(w, ["エラー", "エラー"])[0]
    assert len(drive(w, ["開催中", "終了", "終了"])[0]) == 1


def test_changed_target_resets():
    s = c.process(P, {}, "t", get=lambda _: S(price(900)), notify=lambda *a: True)
    sent = []
    c.process({**P, "target": 950}, s, "t", get=lambda _: S(price(900)), notify=lambda *a: sent.append(a) or True)
    assert len(sent) == 1


@pytest.mark.parametrize("bad", [{"url": "javascript:1"}, {"target": "9"}, {"target": True}, {"type": "z"}, {"name": ""}])
def test_validate(bad):
    with pytest.raises(c.CheckError):
        c.validate({**P, **bad})


T0, T10, T30 = "2026-01-01T00:00:00+00:00", "2026-01-01T00:10:00+00:00", "2026-01-01T00:30:00+00:00"


def test_due():
    s = {"key": c.condition_key(P), "checkedAt": T0}
    assert c.is_due(P, {}, T0)
    assert not c.is_due(P, s, T30)                    # 省略時は3時間
    assert c.is_due({**P, "every": 30}, s, T30)
    assert c.is_due({**P, "every": 15}, s, T10)       # 起動が少し早くても見逃さない
    assert not c.is_due({**P, "every": 30}, s, T10)
    assert not c.is_due({**P, "every": 0}, s, "2027-01-01T00:00:00+00:00")
    assert c.is_due({**P, "every": 0, "target": 5}, s, T10)  # 条件変更直後


@pytest.mark.parametrize("e", [5, -1, "30", True, 1.5])
def test_bad_interval(e):
    with pytest.raises(c.CheckError):
        c.validate({**P, "every": e})


def test_run_targets_and_skips_saving(tmp_path, monkeypatch):
    import json
    (tmp_path / "watches").mkdir()
    for i in "ab":
        (tmp_path / f"watches/{i}.json").write_text(json.dumps({**P, "every": 30}))
    (tmp_path / "watches/z.json").write_text("{")
    monkeypatch.setattr(c, "process", lambda w, s, now, notify: {"key": c.condition_key(w), "checkedAt": now})
    monkeypatch.setattr(c.time, "sleep", lambda _: None)
    at = lambda r: [w["state"]["checkedAt"] for w in r]
    assert c.run(tmp_path, target="due", now=T0)[1]
    r, changed = c.run(tmp_path, target="due", now=T10)
    assert not changed and at(r) == [T0] * 3
    r, changed = c.run(tmp_path, target="b", now=T10)
    assert changed and at(r) == [T0, T10, T0]


TODO = {"name": "味噌", "type": "todo", "due": "2026-01-01T09:20"}  # = T0の20分後


def todo_run(w, times, ok=True):
    s, sent = {}, []
    for t in times:
        s = c.process_todo(w, s, t, lambda *a: sent.append(a) or ok)
    return len(sent), s


def test_todo():
    day2, day3 = "2026-01-02T00:29:00+00:00", "2026-01-03T00:28:00+00:00"
    assert todo_run(TODO, [T0, T10])[0] == 0
    assert todo_run(TODO, [T10, T30, day2, day3])[0] == 1
    assert todo_run({**TODO, "nag": True}, [T30, T30, day2, day3])[0] == 3
    assert todo_run({**TODO, "nag": True, "done": True}, [T30])[0] == 0
    assert todo_run({"name": "a", "type": "todo"}, [T30])[0] == 0
    assert todo_run(TODO, [T30, T30], ok=False)[0] == 2
    s = todo_run(TODO, [T30])[1]                      # 次の予定日に進んだら、また通知する
    sent = []
    c.process_todo({**TODO, "due": "2026-01-02T09:00"}, s, day2, lambda *a: sent.append(a) or True)
    assert len(sent) == 1


def test_todo_validate():
    c.validate(TODO)
    c.validate({"name": "a", "type": "todo"})
    for bad in ({"due": "明日"}, {"repeat": "9x"}, {"due": None, "repeat": "1w"}):
        with pytest.raises(c.CheckError):
            c.validate({**TODO, **bad})
