#!/usr/bin/env python3
"""RSS Kreator – silnik kanałów.

Polecenia:
  build   [--only ID] [--force]   odświeża kanały z feeds.json -> docs/feeds/*.xml|json, docs/status.json
  preview --url URL --req ID [--js] [--out DIR]
                                   pobiera stronę, zapisuje oczyszczoną kopię (do klikania w kreatorze),
                                   wykryte kanały RSS i podpowiedzi selektorów
"""
from __future__ import annotations

import argparse
import datetime as dt
import email.utils
import hashlib
import json
import os
import re
import sys
import time
from pathlib import Path
from urllib.parse import urljoin, urlparse

import requests
from lxml import etree, html as lhtml
from lxml.cssselect import CSSSelector

ROOT = Path(__file__).resolve().parent.parent
CONFIG = ROOT / "feeds.json"
DOCS = ROOT / "docs"
FEEDS_DIR = DOCS / "feeds"
STATUS = DOCS / "status.json"
STATUS_PHONE = DOCS / "status-telefon.json"   # kanały pobierane z telefonu (Termux)

UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) "
      "Chrome/131.0.0.0 Safari/537.36 RSS-Kreator/1.0 (prywatny czytnik RSS)")
TIMEOUT = 30
MAX_KEEP = 100          # ile wpisów trzymać w kanale (stare + nowe)
FIELDS = ("title", "link", "date", "description", "image")


def now() -> dt.datetime:
    return dt.datetime.now(dt.timezone.utc).replace(microsecond=0)


def iso(d: dt.datetime) -> str:
    return d.astimezone(dt.timezone.utc).isoformat().replace("+00:00", "Z")


def parse_iso(s: str | None) -> dt.datetime | None:
    if not s:
        return None
    try:
        return dt.datetime.fromisoformat(s.replace("Z", "+00:00"))
    except ValueError:
        return None


# ---------------------------------------------------------------- pobieranie

_session = requests.Session()
_session.headers.update({
    "User-Agent": UA,
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,application/rss+xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "pl-PL,pl;q=0.9,en;q=0.7",
})


def to_text(content: bytes, header_ct: str = "") -> str:
    """Bajty -> tekst: kodowanie z nagłówka HTTP, potem z <meta>, potem UTF-8, na końcu ISO-8859-2."""
    m = re.search(r"charset=[\"']?([\w-]+)", header_ct or "", re.I)
    cands = [m.group(1)] if m else []
    m = re.search(rb"<meta[^>]+charset=[\"']?([\w-]+)", content[:8192], re.I)
    if m:
        cands.append(m.group(1).decode("ascii", "ignore"))
    cands += ["utf-8"]
    for enc in cands:
        try:
            return content.decode(enc)
        except (LookupError, UnicodeDecodeError):
            continue
    return content.decode("iso-8859-2", errors="replace")


def fetch(url: str, js: bool = False) -> tuple[str, str]:
    """Zwraca (treść jako tekst, końcowy URL)."""
    if js:
        return fetch_js(url)
    r = _session.get(url, timeout=TIMEOUT)
    r.raise_for_status()
    return to_text(r.content, r.headers.get("content-type", "")), r.url


def fetch_js(url: str) -> tuple[str, str]:
    from playwright.sync_api import sync_playwright  # instalowane tylko gdy potrzebne

    with sync_playwright() as p:
        b = p.chromium.launch()
        page = b.new_page(user_agent=UA, locale="pl-PL")
        page.goto(url, wait_until="networkidle", timeout=60_000)
        page.wait_for_timeout(1500)
        content, final = page.content(), page.url
        b.close()
    return content, final


def parse_html(content: str, base_url: str):
    content = re.sub(r"^\s*<\?xml[^>]*\?>", "", content)
    return lhtml.fromstring(content, base_url=base_url)


# ---------------------------------------------------------------- wyciąganie

def select(node, sel: str, kind: str):
    if not sel:
        return [node]
    if kind == "xpath":
        res = node.xpath(sel)
        return [r for r in res]
    return CSSSelector(sel)(node)


def text_of(el) -> str:
    if isinstance(el, str):
        return re.sub(r"\s+", " ", el).strip()
    return re.sub(r"\s+", " ", el.text_content()).strip()


def field_value(item, spec: dict | None, kind: str, field: str, base: str) -> str:
    if not spec:
        spec = {}
    sel, attr = spec.get("sel", ""), spec.get("attr", "")
    if not sel and not attr and field not in ("title", "link"):
        return ""
    found = select(item, sel, kind) if sel or attr else []
    # domyślne zachowanie tytułu/linku, gdy brak selektora
    if not found and field == "link" and not sel:
        found = item.xpath("self::a|.//a[@href]")[:1]
        attr = attr or "href"
    if not found and field == "title" and not sel:
        found = item.xpath(".//h1|.//h2|.//h3|.//h4|.//a")[:1]
    if not found:
        return ""
    el = found[0]
    if isinstance(el, str):            # wynik XPath typu @href / text()
        val = el.strip()
    elif attr:
        val = (el.get(attr) or "").strip()
    elif field == "link":
        val = (el.get("href") or "").strip()
        if not val:
            a = el.xpath(".//a[@href]")
            val = a[0].get("href", "") if a else ""
    elif field == "image":
        val = (el.get("src") or el.get("data-src") or "").strip()
        if not val:
            im = el.xpath(".//img")
            val = (im[0].get("src") or im[0].get("data-src") or "") if im else ""
    elif field == "date":
        val = (el.get("datetime") or text_of(el)).strip()
    else:
        val = text_of(el)
    if field in ("link", "image") and val:
        val = urljoin(base, val)
        if urlparse(val).scheme not in ("http", "https"):
            val = ""
    return val


_dateparser = None
PL_MONTHS = {"stycz": 1, "lut": 2, "mar": 3, "kwie": 4, "maj": 5, "maj": 5, "czerw": 6, "lip": 7, "sierp": 8,
             "wrze": 9, "paźdz": 10, "listop": 11, "grud": 12, "jan": 1, "feb": 2, "apr": 4, "may": 5,
             "jun": 6, "jul": 7, "aug": 8, "sep": 9, "oct": 10, "nov": 11, "dec": 12}


def simple_date(s: str) -> dt.datetime | None:
    """Najczęstsze formaty bez zewnętrznych bibliotek (ważne na telefonie)."""
    m = re.search(r"\b(\d{1,2})[.\-/](\d{1,2})[.\-/](\d{4})\b", s)
    if m:
        d, mo, y = map(int, m.groups())
    else:
        m = re.search(r"\b(\d{4})-(\d{2})-(\d{2})\b", s)
        if m:
            y, mo, d = map(int, m.groups())
        else:
            m = re.search(r"\b(\d{1,2})\s+([A-Za-ząćęłńóśźż]+)\.?\s+(\d{4})\b", s, re.I)
            if not m:
                return None
            word = m.group(2).lower()
            mo = next((v for k, v in PL_MONTHS.items() if word.startswith(k)), None)
            if not mo:
                return None
            d, y = int(m.group(1)), int(m.group(3))
    try:
        from zoneinfo import ZoneInfo
        return dt.datetime(y, mo, d, tzinfo=ZoneInfo("Europe/Warsaw"))
    except Exception:
        return None


def parse_date(s: str) -> dt.datetime | None:
    global _dateparser
    if not s:
        return None
    d = parse_iso(s.strip())
    if d:
        return d if d.tzinfo else d.replace(tzinfo=dt.timezone.utc)
    d = simple_date(s)
    if d:
        return d
    if _dateparser is None:
        try:
            import dateparser
        except ImportError:
            return None
        _dateparser = dateparser
    settings = {"PREFER_DATES_FROM": "past", "RETURN_AS_TIMEZONE_AWARE": True, "TIMEZONE": "Europe/Warsaw",
                "DATE_ORDER": "DMY"}
    s = s.strip()[:200]
    d = _dateparser.parse(s, languages=["pl", "en"], settings=settings)
    if d is None:
        from dateparser.search import search_dates
        found = search_dates(s, languages=["pl", "en"], settings=settings) or []
        d = found[0][1] if found else None
    return d


def tidy_item(it: dict, feed: dict) -> dict:
    """Porządki: spacja po kropce sklejonej z kolejnym zdaniem, przepisanie linków (link_rewrite)."""
    it["title"] = re.sub(r"([.?!])([A-ZĄĆĘŁŃÓŚŹŻ])", r"\1 \2", it.get("title", ""))
    for rule in feed.get("link_rewrite") or []:
        if it.get("link"):
            it["link"] = re.sub(rule["from"], rule["to"], it["link"])
    return it


def match_filters(item: dict, feed: dict) -> bool:
    hay = f"{item.get('title', '')} {item.get('description', '')}".lower()
    inc = [w.lower() for w in feed.get("include", []) if w.strip()]
    exc = [w.lower() for w in feed.get("exclude", []) if w.strip()]
    if inc and not any(w in hay for w in inc):
        return False
    if any(w in hay for w in exc):
        return False
    return True


def extract_html(feed: dict) -> list[dict]:
    """Kanał z jednej strony albo z kilku podstron ("pages": każda z własnym adresem i selektorami)."""
    pages = feed.get("pages")
    if not pages:
        return extract_page(feed)
    items, errors = [], []
    for pg in pages:
        try:
            items += extract_page({**feed, **pg})
        except Exception as e:  # jedna niedziałająca podstrona nie psuje całego kanału
            errors.append(f"{pg.get('url')}: {e}")
    if errors and not items:
        raise RuntimeError("; ".join(errors))
    for e in errors:
        print(f"  uwaga – podstrona nie działa: {e}")
    return items


def extract_page(feed: dict) -> list[dict]:
    content, final = fetch(feed["url"], feed.get("js", False))
    doc = parse_html(content, final)
    kind = feed.get("type", "css")
    items = []
    for node in select(doc, feed["item"], kind):
        if isinstance(node, str):
            continue
        it = {f: field_value(node, feed.get("fields", {}).get(f), kind, f, final) for f in FIELDS}
        if not it["title"] and not it["link"]:
            continue
        items.append(it)
    if not items:
        t = doc.xpath("string(//title)")
        FEED_DIAG[feed["url"]] = f"Tytuł pobranej strony: „{text_of(t)[:80]}”, {len(content)} znaków."
    return items


FEED_DIAG: dict[str, str] = {}


def extract_rss(feed: dict) -> list[dict]:
    import feedparser
    items = []
    for url in feed.get("urls") or [feed["url"]]:
        r = _session.get(url, timeout=TIMEOUT)
        r.raise_for_status()
        parsed = feedparser.parse(r.content)
        if not parsed.entries:
            # zapisz, co właściwie przyszło – łatwiej odróżnić antybota od pustego kanału
            head = r.text[:3000]
            m = re.search(r"<title[^>]*>(.*?)</title>", head, re.S | re.I)
            what = text_of(m.group(1))[:80] if m else text_of(re.sub(r"<[^>]+>", " ", head))[:80]
            print(f"  {url}: HTTP {r.status_code}, {r.headers.get('content-type', '?')}, "
                  f"{len(r.content)} B, początek: {what!r}")
            FEED_DIAG[url] = f"HTTP {r.status_code}, {r.headers.get('content-type', '?').split(';')[0]}, „{what}”"
        for e in parsed.entries:
            date = ""
            for key in ("published_parsed", "updated_parsed"):
                if e.get(key):
                    date = iso(dt.datetime(*e[key][:6], tzinfo=dt.timezone.utc))
                    break
            desc = e.get("summary", "")
            desc = text_of(lhtml.fromstring(desc)) if desc.strip() else ""
            image = ""
            for m in e.get("media_content", []) + e.get("media_thumbnail", []):
                image = m.get("url", "")
                break
            items.append({"title": text_of(e.get("title", "")), "link": e.get("link", ""),
                          "date": date, "description": desc, "image": image,
                          "source": parsed.feed.get("title", urlparse(url).netloc)})
    return items


# ---------------------------------------------------------------- monitor zmian na stronach

STATE_DIR = ROOT / "stan"
BLOCK_TAGS = ("p", "li", "h1", "h2", "h3", "h4", "h5", "h6", "div", "tr", "td", "th", "dt", "dd", "br",
              "section", "article", "header", "footer", "blockquote", "pre", "table", "ul", "ol")


def page_lines(root) -> list[str]:
    import copy
    r = copy.deepcopy(root)
    for el in r.iter():
        if not isinstance(el.tag, str):
            continue
        if el.tag in BLOCK_TAGS:
            el.tail = "\n" + (el.tail or "")
            el.text = "\n" + (el.text or "")
        else:
            el.tail = " " + (el.tail or "")
    out = []
    for line in r.text_content().split("\n"):
        line = re.sub(r"\s+", " ", line).strip()
        if line and (not out or out[-1] != line):
            out.append(line)
    return out


DATE_LINE = re.compile(r"\d{1,2}[.\-/]\d{1,2}[.\-/]\d{4}|\d{4}-\d{2}-\d{2}")


def drop_listed(lines: list[str], titles: set[str]) -> list[str]:
    """Usuwa wiersze, które są samą datą albo częścią pozycji z listy (tytuł linku)."""
    return [l for l in lines if not DATE_LINE.fullmatch(l.strip())
            and not any(t in l or l in t for t in titles)]


def extract_changes(feed: dict) -> list[dict]:
    """Obserwuje listę stron: zgłasza nowe linki (nowe podstrony) i zmiany treści."""
    STATE_DIR.mkdir(exist_ok=True)
    state_p = STATE_DIR / f"{feed['id']}.json"
    try:
        state = json.loads(state_p.read_text("utf-8"))
    except Exception:
        state = {}
    pages = state.setdefault("pages", {})
    first_run = not pages
    prefix = feed.get("prefix") or ""
    content_sel = feed.get("content") or "main"
    skip_pat = feed.get("skip_urls") or ["/attachment/", "/photo/", "?", ".pdf", ".doc", ".xls", ".zip"]
    crawl = feed.get("crawl") or {}
    max_depth = int(crawl.get("depth") or 0)
    max_pages = int(crawl.get("max_pages") or 500)
    stamp = now().strftime("%Y%m%d%H%M")
    items, errors = [], []
    start = feed.get("urls") or [feed["url"]]
    queue = [(u, 0) for u in start]
    seen_urls: set[str] = set()
    visited: list[str] = []
    while queue:
        url, depth = queue.pop(0)
        if url in seen_urls:
            continue
        seen_urls.add(url)
        if len(visited) >= max_pages:
            errors.append(f"osiągnięto limit {max_pages} stron – reszta pominięta")
            break
        visited.append(url)
        try:
            text, final = fetch(url, feed.get("js", False))
        except Exception as e:  # noqa: BLE001
            errors.append(f"{url}: {e}")
            continue
        # skasowana podstrona bywa przekierowana poza obserwowany dział (np. na stronę główną gov.pl)
        if prefix and url.startswith(prefix) and not (final.rstrip("/") + "/").startswith(prefix):
            print(f"[info] {feed['id']}: pomijam {url} – przekierowuje na {final}")
            pages.pop(url, None)
            continue
        doc = parse_html(text, final)
        root = None
        for sel in content_sel.split("||"):          # np. "article || main" – pierwszy pasujący
            found = CSSSelector(sel.strip())(doc) if sel.strip() else []
            if found:
                root = found[0]
                break
        if root is None:
            root = (doc.xpath("//body") or [doc])[0]
        t = doc.find(".//title")
        title = text_of(t).split(" - ")[0] if t is not None else url
        lines = page_lines(root)
        links = {}
        for a in root.xpath(".//a[@href]"):
            href = urljoin(final, a.get("href")).split("#")[0]
            if urlparse(href).scheme not in ("http", "https") or (prefix and not href.startswith(prefix)):
                continue
            lt = text_of(a)
            if len(lt) >= 4:
                links.setdefault(href, lt)
        if depth < max_depth:
            for x in links:
                if x not in seen_urls and not any(pat in x for pat in skip_pat):
                    queue.append((x, depth + 1))
        h = hashlib.sha1("\n".join(lines).encode("utf-8")).hexdigest()
        old = pages.get(url)
        if old:
            new_links = [x for x in links if x not in old.get("links", {})]
            for x in new_links:
                items.append({"title": links[x], "link": x, "date": "", "image": "",
                              "description": f"Nowa pozycja na stronie: {title}"})
            if h != old.get("hash"):
                before, after = set(old.get("lines", [])), set(lines)
                added = [l for l in lines if l not in before]
                removed = [l for l in old.get("lines", []) if l not in after]
                if new_links:
                    # nowa pozycja ma już własny wpis; jej tytuł, data i to, co przez nią wypadło z listy,
                    # nie są osobną zmianą
                    gone = {t for x, t in old.get("links", {}).items() if x not in links}
                    added = drop_listed(added, {links[x] for x in new_links})
                    removed = drop_listed(removed, gone)
                if added or removed:
                    parts = []
                    if added:
                        parts.append("DODANO: " + " | ".join(added[:10]))
                    if removed:
                        parts.append("USUNIĘTO: " + " | ".join(removed[:10]))
                    items.append({"title": f"Zmiana na stronie: {title}", "link": f"{url}#zmiana-{stamp}",
                                  "date": "", "image": "", "description": " ".join(parts)[:1500]})
        pages[url] = {"title": title, "hash": h, "lines": lines[:1500], "links": links, "depth": depth}
        time.sleep(1)
    if not any("limit" in e for e in errors):
        for u in list(pages):
            if u not in seen_urls:
                pages.pop(u)
    print(f"[info] {feed['id']}: sprawdzono {len(visited)} stron")
    state_p.write_text(json.dumps(state, ensure_ascii=False, indent=0), "utf-8")
    if errors and len([e for e in errors if "limit" not in e]) >= len(visited):
        raise RuntimeError("Żadna strona się nie pobrała: " + "; ".join(errors)[:400])
    if first_run:
        items.append({"title": f"Rozpoczęto obserwowanie {len(pages)} stron", "link": f"{feed['url']}#start-{stamp}",
                      "date": "", "image": "", "description": "Od teraz każda nowa podstrona i zmiana treści "
                      "na obserwowanych stronach pojawi się w tym kanale."})
    for e in errors:
        print(f"[uwaga] {feed['id']}: {e}", file=sys.stderr)
    return items


# ---------------------------------------------------------------- wyjście

def item_id(it: dict) -> str:
    key = it.get("link") or it.get("title", "")
    return hashlib.sha1(key.encode("utf-8")).hexdigest()[:16]


def load_previous(fid: str) -> list[dict]:
    p = FEEDS_DIR / f"{fid}.json"
    if not p.exists():
        return []
    try:
        return json.loads(p.read_text("utf-8")).get("items", [])
    except Exception:
        return []


def merge(feed: dict, fresh: list[dict]) -> tuple[list[dict], int]:
    """Łączy nowe wpisy z poprzednimi (JSON Feed). Zwraca (lista, ile nowych)."""
    prev = {i["id"]: i for i in load_previous(feed["id"])}
    t = now()
    out, new_count, seen = [], 0, set()
    max_items = int(feed.get("max_items") or 30)
    for it in fresh[:max_items]:
        iid = item_id(it)
        if iid in seen:
            continue
        seen.add(iid)
        old = prev.get(iid)
        d = parse_date(it.get("date", ""))
        published = iso(d) if d else (old or {}).get("date_published") or iso(t)
        if not old:
            new_count += 1
        e = {"id": iid, "url": it.get("link") or feed["url"], "title": it.get("title") or "(bez tytułu)",
             "content_text": it.get("description", ""), "date_published": published,
             "_first_seen": (old or {}).get("_first_seen", iso(t))}
        if it.get("image"):
            e["image"] = it["image"]
        if it.get("source"):
            e["_source"] = it["source"]
        out.append(e)
    # zachowaj starsze wpisy, których już nie ma na stronie
    for iid, old in prev.items():
        if iid not in seen:
            out.append(old)
    out.sort(key=lambda e: e.get("date_published", ""), reverse=True)
    return out[:MAX_KEEP], new_count


def pages_base() -> str:
    """Pełny adres strony na GitHub Pages – potrzebny w OPML i linkach „self” (czytniki nie znają adresów względnych)."""
    cfg = load_config()
    url = cfg.get("settings", {}).get("pages_url", "").rstrip("/")
    if url:
        return url
    repo = os.environ.get("GITHUB_REPOSITORY", "michalkiso-cloud/rss-kreator")
    owner, name = repo.split("/", 1)
    return f"https://{owner.lower()}.github.io/{name}"


def write_feed(feed: dict, items: list[dict]) -> None:
    FEEDS_DIR.mkdir(parents=True, exist_ok=True)
    base = pages_base()
    fid = feed["id"]
    jf = {"version": "https://jsonfeed.org/version/1.1", "title": feed.get("name", fid),
          "home_page_url": feed.get("url"), "feed_url": f"{base}/feeds/{fid}.json" if base else None,
          "description": feed.get("description", ""), "items": items}
    (FEEDS_DIR / f"{fid}.json").write_text(json.dumps(jf, ensure_ascii=False, indent=1), "utf-8")

    rss = etree.Element("rss", version="2.0", nsmap={"atom": "http://www.w3.org/2005/Atom",
                                                     "media": "http://search.yahoo.com/mrss/"})
    ch = etree.SubElement(rss, "channel")
    etree.SubElement(ch, "title").text = feed.get("name", fid)
    etree.SubElement(ch, "link").text = feed.get("url", "")
    etree.SubElement(ch, "description").text = feed.get("description") or f"Kanał z {feed.get('url', '')}"
    etree.SubElement(ch, "language").text = feed.get("language", "pl")
    etree.SubElement(ch, "lastBuildDate").text = email.utils.format_datetime(now())
    etree.SubElement(ch, "generator").text = "RSS Kreator"
    if base:
        etree.SubElement(ch, "{http://www.w3.org/2005/Atom}link", href=f"{base}/feeds/{fid}.xml",
                         rel="self", type="application/rss+xml")
    for e in items:
        it = etree.SubElement(ch, "item")
        etree.SubElement(it, "title").text = e["title"]
        etree.SubElement(it, "link").text = e["url"]
        etree.SubElement(it, "guid", isPermaLink="false").text = e["id"]
        d = parse_iso(e.get("date_published"))
        if d:
            etree.SubElement(it, "pubDate").text = email.utils.format_datetime(d)
        desc = e.get("content_text", "")
        if e.get("_source"):
            desc = f"[{e['_source']}] {desc}"
        if desc:
            etree.SubElement(it, "description").text = desc
        if e.get("image"):
            etree.SubElement(it, "{http://search.yahoo.com/mrss/}content", url=e["image"], medium="image")
    (FEEDS_DIR / f"{fid}.xml").write_bytes(etree.tostring(rss, xml_declaration=True, encoding="utf-8",
                                                          pretty_print=True))


def write_opml(cfg: dict) -> None:
    base = pages_base()
    opml = etree.Element("opml", version="2.0")
    head = etree.SubElement(opml, "head")
    etree.SubElement(head, "title").text = "RSS Kreator – moje kanały"
    body = etree.SubElement(opml, "body")
    for f in cfg.get("feeds", []):
        if f.get("enabled", True):
            etree.SubElement(body, "outline", type="rss", text=f.get("name", f["id"]),
                             title=f.get("name", f["id"]), xmlUrl=f"{base}/feeds/{f['id']}.xml",
                             htmlUrl=f.get("url", ""))
    (DOCS / "feeds.opml").write_bytes(etree.tostring(opml, xml_declaration=True, encoding="utf-8",
                                                     pretty_print=True))


# ---------------------------------------------------------------- build

def load_config() -> dict:
    return json.loads(CONFIG.read_text("utf-8"))


def load_status(path: Path = STATUS) -> dict:
    if path.exists():
        try:
            return json.loads(path.read_text("utf-8"))
        except Exception:
            pass
    return {"feeds": {}}


ALERT_AFTER = 3


def is_due(feed: dict, st: dict) -> bool:
    last = parse_iso(st.get("last_run"))
    if not last:
        return True
    interval = int(feed.get("interval_min") or 60)
    if st.get("state") == "błąd":
        interval = min(interval, 60)   # po błędzie ponów najpóźniej za godzinę
    return (now() - last).total_seconds() >= interval * 60 - 300


def runner_of(feed: dict) -> str:
    return feed.get("runner") or "github"


def build(only: str | None, force: bool, runner: str = "github") -> int:
    cfg = load_config()
    status_path = STATUS if runner == "github" else STATUS_PHONE
    status = load_status(status_path)
    newly_broken = []
    mine = [f for f in cfg.get("feeds", []) if runner_of(f) == runner]
    for feed in mine:
        fid = feed["id"]
        st = status["feeds"].setdefault(fid, {})
        if only and fid != only:
            continue
        if not feed.get("enabled", True):
            st["state"] = "wyłączony"
            continue
        if not (force or only) and not is_due(feed, st):
            continue
        if runner == "telefon":
            # kanał publiczny: tylko tytuł, link i data – bez przedrukowywania treści
            feed = {**feed, "fields": {k: v for k, v in (feed.get("fields") or {}).items()
                                       if k in ("title", "link", "date")}}
        t0 = time.time()
        try:
            src = feed.get("source")
            fresh = (extract_rss(feed) if src == "rss" else extract_changes(feed) if src == "zmiany"
                     else extract_html(feed))
            total = len(fresh)
            fresh = [tidy_item(i, feed) for i in fresh]
            fresh = [i for i in fresh if match_filters(i, feed)]
            if total == 0 and src != "zmiany":
                if feed.get("source") == "rss":
                    diag = "; ".join(FEED_DIAG.get(u, "") for u in (feed.get("urls") or [feed.get("url")]) if FEED_DIAG.get(u))
                    raise RuntimeError("Kanał nie zwrócił żadnych wpisów – serwer mógł dostać stronę weryfikacji "
                                       "(antybot) zamiast RSS" + (f". Odpowiedź: {diag}" if diag else "") +
                                       ("." if runner == "telefon" else ". Spróbuj opcji „pobieraj z telefonu”."))
                urls = [feed.get("url")] + [p.get("url") for p in feed.get("pages") or []]
                diag = " ".join(dict.fromkeys(FEED_DIAG[u] for u in urls if u in FEED_DIAG))
                raise RuntimeError("Selektor nie znalazł żadnego wpisu – strona mogła zmienić wygląd "
                                   "albo pokazać weryfikację (antybot)." + (f" {diag}" if diag else ""))
            if runner == "telefon":
                for i in fresh:
                    i["description"], i["image"] = "", ""
            items, new = merge(feed, fresh)
            write_feed(feed, items)
            st.update(state="ok", error="", found=total, after_filters=len(fresh), new=new,
                      items=len(items))
            if new:
                st["last_new"] = iso(now())
            print(f"[ok] {fid}: znaleziono {total}, po filtrach {len(fresh)}, nowe {new}")
        except Exception as e:  # noqa: BLE001
            st.update(state="błąd", error=f"{type(e).__name__}: {e}"[:500])
            st["errors_in_row"] = st.get("errors_in_row", 0) + 1
            print(f"[BŁĄD] {fid}: {e}", file=sys.stderr)
            # pojedyncze potknięcie (chwilowa weryfikacja, „429”, przerwa serwera) nie jest awarią:
            # e-mail dopiero przy ALERT_AFTER nieudanych próbach z rzędu; stare wpisy zostają w kanale
            if st["errors_in_row"] == ALERT_AFTER:
                newly_broken.append(fid)
        else:
            st["errors_in_row"] = 0
        st["last_run"] = iso(now())
        st["duration_s"] = round(time.time() - t0, 1)
        time.sleep(1)  # grzecznie wobec serwerów
    mine_ids = {f["id"] for f in mine}
    all_ids = {f["id"] for f in cfg.get("feeds", [])}
    for fid in list(status["feeds"]):
        if fid not in mine_ids:
            status["feeds"].pop(fid)
    if runner == "github":
        # pliki kanałów skasowanych z konfiguracji
        for p in FEEDS_DIR.glob("*.*") if FEEDS_DIR.exists() else []:
            if p.suffix in (".xml", ".json") and p.stem not in all_ids:
                p.unlink()
        for p in STATE_DIR.glob("*.json") if STATE_DIR.exists() else []:
            if p.stem not in all_ids:
                p.unlink()
    status["updated"] = iso(now())
    status_path.parent.mkdir(parents=True, exist_ok=True)
    status_path.write_text(json.dumps(status, ensure_ascii=False, indent=1), "utf-8")
    if runner == "github":
        write_opml(cfg)
    if newly_broken and runner == "github":
        # nieudane uruchomienie = e-mail od GitHuba; raz, przy ALERT_AFTER-tym błędzie z rzędu
        print(f"::error::Przestały działać kanały: {', '.join(newly_broken)}")
        return 1
    return 0


# ---------------------------------------------------------------- preview

UNSAFE_TAGS = ("script", "noscript", "iframe", "object", "embed", "frame", "frameset", "base", "form", "meta")


def sanitize(doc, base: str) -> str:
    for el in list(doc.iter(*UNSAFE_TAGS)):
        if el.tag == "form":        # formularze zamieniamy na zwykłe bloki (treść zostaje)
            el.tag = "div"
            el.attrib.clear()
            continue
        el.drop_tree()
    for el in doc.iter():
        if not isinstance(el.tag, str):
            continue
        for a in list(el.attrib):
            v = el.attrib[a]
            if a.lower().startswith("on") or "javascript:" in v.lower().replace(" ", ""):
                del el.attrib[a]
        # leniwe obrazki -> pokaż od razu
        if el.tag == "img" and not el.get("src") and el.get("data-src"):
            el.set("src", el.get("data-src"))
        for a in ("href", "src"):
            if el.get(a):
                el.set(a, urljoin(base, el.get(a)))
        if el.get("srcset"):
            del el.attrib["srcset"]
    headl = doc.find("head")
    if headl is None:
        headl = etree.Element("head")
        doc.insert(0, headl)
    b = etree.Element("base", href=base)
    headl.insert(0, b)
    m = etree.Element("meta", charset="utf-8")
    headl.insert(0, m)
    return lhtml.tostring(doc, encoding="unicode", doctype="<!DOCTYPE html>")


DYNAMIC_CLASS = re.compile(r"\d{3,}|^(active|current|first|last|odd|even|clearfix|hover|selected)$"
                           r"|[A-Za-z]+-[a-f0-9]{5,}$|^(category|tag|post|format|status|author|elementor-repeater-item)-")


def good_classes(el) -> list[str]:
    return sorted(c for c in (el.get("class") or "").split() if c and not DYNAMIC_CLASS.search(c)
                  and re.match(r"^[A-Za-z_-][\w-]*$", c))


def sig(el) -> str:
    return el.tag + "".join("." + c for c in good_classes(el)[:3])


NAV_WORDS = re.compile(r"menu|nav|breadcrumb|footer|header|cookie|social|share|pagination|tag", re.I)


def title_links(el) -> list:
    out = []
    for a in el.xpath("self::a[@href]|.//a[@href]"):
        if (a.get("href") or "").startswith("#"):
            continue
        if len(text_of(a)) >= 15 or a.xpath(".//h1|.//h2|.//h3|.//h4|.//h5"):
            out.append(a)
    return out


def suggest(doc, base: str) -> list[dict]:
    """Szuka powtarzających się bloków, z których każdy ma jeden link-tytuł (kandydaci na 'wpis')."""
    cands: set[str] = set()
    for a in doc.iter("a"):
        if a not in title_links(a):
            continue
        el, depth = a, 0
        while el is not None and depth < 7 and el.tag not in ("body", "html"):
            cands.add(sig(el))
            for c in good_classes(el):
                cands.add(f"{el.tag}.{c}")
            el = el.getparent()
            depth += 1
    out = []
    for s in cands:
        try:
            matched = CSSSelector(s)(doc)
        except Exception:
            continue
        if len(matched) < 3 or len(matched) > 300:
            continue
        mset = set(matched)
        if any(anc in mset for m in matched for anc in m.iterancestors()):
            continue                                   # bloki zagnieżdżone w sobie
        per = [len({a.get("href") for a in title_links(m)}) for m in matched]   # różne adresy
        valid = [m for m, n in zip(matched, per) if n >= 1]
        if len(valid) < 3:
            continue
        avg_links = sum(per) / len(valid)
        in_nav = sum(1 for m in valid if NAV_WORDS.search(sig(m)) or
                     m.xpath("ancestor::nav|ancestor::header|ancestor::footer"))
        titles = []
        for m in valid[:5]:
            h = m.xpath(".//h1|.//h2|.//h3|.//h4|.//h5")
            tl = title_links(m)
            titles.append(text_of(h[0] if h else (max(tl, key=lambda a: len(text_of(a))) if tl else m))[:100])
        avg_title = sum(len(t) for t in titles) / len(titles)
        fields = guess_fields(valid)
        score = len(valid) * (1 + min(avg_title, 120) / 40) * (1 + 0.4 * len(fields))
        if avg_links > 1.6:
            score *= 0.15                              # blok z wieloma wpisami = kontener, nie wpis
        if in_nav > len(valid) / 2:
            score *= 0.1
        if s == "a":
            score *= 0.3
        elif s.startswith("a."):
            score *= 0.6
        if "." not in s:
            score *= 0.7
        out.append({"item": s, "count": len(valid), "examples": titles, "score": round(score, 1),
                    "fields": fields})
    out.sort(key=lambda x: -x["score"])
    # usuń duplikaty dające te same elementy (np. article.a.b i article.b)
    uniq, seen = [], set()
    for o in out:
        key = (o["count"], tuple(o["examples"][:3]))
        if key not in seen:
            seen.add(key)
            uniq.append(o)
    return uniq[:8]


def rel_selector(item, el) -> str:
    parts = []
    cur = el
    while cur is not None and cur is not item:
        parts.append(sig(cur))
        cur = cur.getparent()
    parts.reverse()
    for n in range(1, len(parts) + 1):
        s = " ".join(parts[-n:])
        try:
            if CSSSelector(s)(item)[:1] == [el]:
                return s
        except Exception:
            pass
    return " > ".join(parts)


def coverage(items: list, sel: str) -> int:
    n = 0
    for it in items[:20]:
        try:
            if CSSSelector(sel)(it) if sel else True:
                n += 1
        except Exception:
            pass
    return n


def best_sel(items: list, el) -> str:
    """Selektor względny, który działa w jak największej liczbie wpisów (nie tylko w pierwszym)."""
    item = items[0]
    if el is item:
        return ""
    opts = [rel_selector(item, el), el.tag]
    cls = good_classes(el)
    opts += [f"{el.tag}.{c}" for c in cls]
    scored = []
    for o in opts:
        try:
            found = CSSSelector(o)(item)
            if not found or found[0] is not el:
                continue
        except Exception:
            continue
        scored.append((o, coverage(items, o)))
    if not scored:
        return opts[0]
    top = max(n for _, n in scored)
    # pierwszy (najdokładniejszy) selektor, który działa prawie tak szeroko jak najlepszy
    for o, n in scored:
        if n >= 0.8 * top:
            return o
    return scored[0][0]


def guess_fields(items) -> dict:
    if not isinstance(items, list):
        items = [items]
    item = items[0]
    f = {}
    h = item.xpath(".//h1|.//h2|.//h3|.//h4|.//h5")
    links = [a for a in item.xpath("self::a[@href]|.//a[@href]") if not (a.get("href") or "").startswith("#")]
    if h:
        f["title"] = {"sel": best_sel(items, h[0]), "attr": ""}
        ha = h[0].xpath(".//a[@href]") or h[0].xpath("ancestor::a[@href]")
        if ha and (ha[0] is item or item in ha[0].iterancestors()):
            f["link"] = {"sel": best_sel(items, ha[0]), "attr": "href"}
    if "link" not in f and links:
        best = max(links, key=lambda a: len(text_of(a)))
        f["link"] = {"sel": best_sel(items, best), "attr": "href"}
        if "title" not in f:
            f["title"] = {"sel": best_sel(items, best), "attr": ""}
    t = item.xpath(".//time")
    if t:
        f["date"] = {"sel": best_sel(items, t[0]), "attr": "datetime" if t[0].get("datetime") else ""}
    else:
        d = item.xpath(".//*[contains(@class,'date') or contains(@class,'data') or contains(@class,'time')]")
        if d:
            f["date"] = {"sel": best_sel(items, d[0]), "attr": ""}
    p = item.xpath(".//p")
    if p:
        f["description"] = {"sel": best_sel(items, max(p, key=lambda x: len(text_of(x)))), "attr": ""}
    im = item.xpath(".//img")
    if im:
        f["image"] = {"sel": best_sel(items, im[0]), "attr": "src"}
    return f


def detect_feeds(doc, base: str) -> list[dict]:
    out = []
    for l in doc.xpath("//link[@rel='alternate']"):
        t = (l.get("type") or "").lower()
        if "rss" in t or "atom" in t or "feed+json" in t:
            out.append({"title": l.get("title") or "", "url": urljoin(base, l.get("href", "")), "type": t})
    return out


def preview(url: str, req: str, js: bool, outdir: Path) -> None:
    outdir.mkdir(parents=True, exist_ok=True)
    info = {"req": req, "url": url, "time": iso(now()), "ok": False}
    try:
        content, final = fetch(url, js)
        doc = parse_html(content, final)
        info["final_url"] = final
        info["title"] = text_of(doc.find(".//title")) if doc.find(".//title") is not None else ""
        info["feeds"] = detect_feeds(doc, final)
        info["suggestions"] = suggest(doc, final)
        snap = sanitize(doc, final)
        (outdir / f"{req}.html").write_text(snap, "utf-8")
        info["ok"] = True
        info["size"] = len(snap)
    except Exception as e:  # noqa: BLE001
        info["error"] = f"{type(e).__name__}: {e}"[:500]
    (outdir / f"{req}.json").write_text(json.dumps(info, ensure_ascii=False, indent=1), "utf-8")
    print(json.dumps({k: v for k, v in info.items() if k != "suggestions"}, ensure_ascii=False))


def main() -> None:
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    b = sub.add_parser("build")
    b.add_argument("--only")
    b.add_argument("--force", action="store_true")
    b.add_argument("--runner", default="github", choices=["github", "telefon"])
    p = sub.add_parser("preview")
    p.add_argument("--url", required=True)
    p.add_argument("--req", required=True)
    p.add_argument("--js", action="store_true")
    p.add_argument("--out", default="podglad")
    a = ap.parse_args()
    if a.cmd == "build":
        sys.exit(build(a.only or None, a.force, a.runner))
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", a.req):
        sys.exit("zły identyfikator podglądu")
    preview(a.url, a.req, a.js, Path(a.out))


if __name__ == "__main__":
    main()
