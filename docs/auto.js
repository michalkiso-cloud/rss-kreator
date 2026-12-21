/* RSS Kreator – tryb prosty: z adresu strony i kilku przykładowych tytułów sam ustala, co jest wpisem,
   tytułem, linkiem, datą, opisem i obrazkiem. Zwraca konfigurację XPath, którą rozumie też silnik w Pythonie.
   Działa na dowolnym dokumencie DOM (np. z DOMParser). */
'use strict';
window.RKAuto = (() => {
  const BAD_CLASS = /\d{3,}|^(active|current|first|last|odd|even|clearfix|hover|selected|show|open)$|[A-Za-z]+-[a-f0-9]{5,}$|^(category|tag|post|format|status|author|elementor-repeater-item)-|^rk-/;
  const classesOf = (el) => [...el.classList].filter((c) => !BAD_CLASS.test(c) && /^[A-Za-z_-][\w-]*$/.test(c));
  const norm = (s) => String(s || '').toLowerCase().replace(/[„”"“'’«»]/g, '').replace(/[–—]/g, '-').replace(/\s+/g, '');
  const txt = (el) => norm(el.textContent);
  const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'HEAD', 'TITLE', 'META', 'SVG', 'OPTION']);
  const MONTHS = 'stycz|lut|mar|kwie|maj|czerw|lip|sierp|wrze|pa[zź]dz|listop|grud|jan|feb|apr|may|jun|jul|aug|sep|oct|nov|dec';
  const DATE_RE = new RegExp(`\\b\\d{1,2}[./-]\\d{1,2}[./-]\\d{4}\\b|\\b\\d{4}-\\d{2}-\\d{2}\\b|\\b\\d{1,2}\\s+(${MONTHS})[a-ząćęłńóśźż]*\\.?\\s+\\d{4}\\b|\\b(${MONTHS})[a-ząćęłńóśźż]*\\.?\\s+\\d{1,2},?\\s+\\d{4}\\b`, 'i');

  const xpLit = (s) => (s.includes("'") ? `concat('${s.split("'").join("', \"'\", '")}')` : `'${s}'`);
  const clsPred = (c) => `[contains(concat(' ',normalize-space(@class),' '),${xpLit(' ' + c + ' ')})]`;
  const pat = (tag, classes) => (tag || '*') + classes.slice(0, 3).map(clsPred).join('');

  function xpAll(ctx, xp) {
    const doc = ctx.ownerDocument || ctx;
    try {
      const r = doc.evaluate(xp, ctx, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
      const out = []; for (let i = 0; i < r.snapshotLength; i++) out.push(r.snapshotItem(i)); return out;
    } catch { return []; }
  }

  // wspólny wzorzec (znacznik + wspólne klasy) dla grupy elementów
  function common(els) {
    const tags = new Set(els.map((e) => e.tagName.toLowerCase()));
    const tag = tags.size === 1 ? [...tags][0] : '*';
    let cls = classesOf(els[0]);
    for (const e of els.slice(1)) { const c = new Set(classesOf(e)); cls = cls.filter((x) => c.has(x)); }
    return { tag, cls };
  }

  // 1. element, w którym widać dany tytuł (najgłębszy), albo element z takim atrybutem title/alt
  function findTitle(doc, title) {
    const t = norm(title);
    if (t.length < 3) return null;
    let best = null;
    const walk = (el) => {
      if (SKIP.has(el.tagName)) return;
      const s = txt(el);
      const hit = s.includes(t) || (s.length >= 15 && t.startsWith(s.replace(/(\.\.\.|…)$/, '').trim()));
      if (!hit) return;
      let deeper = false;
      for (const ch of el.children) { if (walk(ch)) deeper = true; }
      if (!deeper && !best) best = { el, attr: '' };
      return true;
    };
    walk(doc.body || doc.documentElement);
    if (best) return best;
    for (const el of doc.querySelectorAll('[title],img[alt]')) {
      for (const a of ['title', 'alt']) {
        const v = norm(el.getAttribute(a));
        if (v && (v === t || v.includes(t))) {
          const host = a === 'alt' && el.closest('a[title]') ? el.closest('a[title]') : el;
          return { el: host, attr: host === el ? a : 'title' };
        }
      }
    }
    return null;
  }

  // ile poziomów można iść w górę, zanim blok obejmie drugi tytuł
  function climb(el, all) {
    let k = 0, cur = el;
    while (cur.parentElement && !['BODY', 'HTML'].includes(cur.parentElement.tagName)) {
      const p = cur.parentElement;
      if (all.some((o) => o !== el && p.contains(o))) break;
      cur = p; k++;
    }
    return k;
  }
  const up = (el, k) => { let c = el; for (let i = 0; i < k; i++) c = c.parentElement; return c; };

  // względny XPath, który w każdym wpisie trafia jako pierwszy w dany element
  function relFor(items, targets, extra = '') {
    const pairs = items.map((it, i) => [it, targets[i]]).filter(([, t]) => t);
    if (!pairs.length) return '';
    const els = pairs.map(([, t]) => t);
    const c = common(els);
    const pc = common(els.map((e) => e.parentElement));
    const cands = [
      `descendant-or-self::${pat(c.tag, c.cls)}`,
      `descendant-or-self::${pat(pc.tag, pc.cls)}/${pat(c.tag, c.cls)}`,
      `descendant-or-self::${pat(c.tag, c.cls)}${extra}`,
      `descendant-or-self::${pat(pc.tag, pc.cls)}/${pat(c.tag, c.cls)}${extra}`,
    ];
    let best = cands[0], bestScore = -1;
    for (const x of cands) {
      const score = pairs.filter(([it, t]) => xpAll(it, x)[0] === t).length;
      if (score > bestScore) { best = x; bestScore = score; }
      if (score === pairs.length) break;
    }
    return best;
  }

  // najkrótszy element z datą w każdym wpisie
  function dateEl(item, skip) {
    const t = item.querySelector('time[datetime]');
    if (t) return { el: t, attr: 'datetime' };
    let best = null;
    for (const el of item.querySelectorAll('*')) {
      if (SKIP.has(el.tagName) || (skip && (skip.contains(el) || el.contains(skip)))) continue;
      const s = el.textContent.replace(/\s+/g, '');
      if (s.length > 60 || !DATE_RE.test(s)) continue;
      if (!best || s.length < best.len) best = { el, len: s.length };
    }
    return best ? { el: best.el, attr: '' } : null;
  }
  function descEl(item, skip) {
    let best = null;
    for (const el of item.querySelectorAll('p,div,span')) {
      if (skip.some((s) => s && (s.contains(el) || el.contains(s)))) continue;
      if (el.querySelector('p,div,ul,h1,h2,h3,h4')) continue;
      const s = el.textContent.replace(/\s+/g, '');
      if (s.length < 60) continue;
      if (!best || s.length > best.len) best = { el, len: s.length };
    }
    return best?.el || null;
  }

  function detect(doc, titles) {
    const found = [], missing = [];
    for (const t of titles.map((x) => x.trim()).filter(Boolean)) {
      const f = findTitle(doc, t);
      if (f) found.push({ ...f, title: t }); else missing.push(t);
    }
    if (!found.length) return { ok: false, missing, why: 'none' };

    // 2. grupy tytułów o tym samym znaczniku; wzorzec ma pasować też do innych wpisów na stronie
    const groups = new Map();
    for (const f of found) {
      const key = f.el.tagName + '|' + f.attr;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(f);
    }
    const parts = [];
    for (const g of groups.values()) {
      const c = common(g.map((x) => x.el));
      let xp = '//' + pat(c.tag, c.cls) + (g[0].attr ? `[@${g[0].attr}]` : '');
      // goły znacznik (a, span) łapie pół strony – dodaj rodzica
      if (!c.cls.length && ['a', 'span', 'div', 'p', '*'].includes(c.tag)) {
        const pc = common(g.map((x) => x.el.parentElement));
        xp = '//' + pat(pc.tag, pc.cls) + '/' + xp.slice(2);
      }
      parts.push({ g, xp, c, rel: xp.replace(/^\/\//, '').replace(/\[@(title|alt)\]$/, '') });
    }
    const allTitleEls = parts.flatMap((p) => xpAll(doc, p.xp));
    const given = found.map((f) => f.el);
    for (const e of given) if (!allTitleEls.includes(e)) allTitleEls.push(e);

    // 3. wpis = przodek tytułu, który nie obejmuje już innego tytułu
    const itemParts = [], items0 = [];
    for (const p of parts) {
      const ks = p.g.map((x) => climb(x.el, allTitleEls));
      const k = Math.min(...ks);
      const tops = p.g.map((x) => up(x.el, k));
      const ct = common(tops);
      let xp = p.xp;
      if (k > 0) xp += '/parent::*'.repeat(k - 1) + '/parent::' + pat(ct.tag, ct.cls.slice(0, 2));
      p.k = k; itemParts.push(xp); items0.push(...tops);
    }
    const itemXp = itemParts.join(' | ');
    const items = xpAll(doc, itemXp);

    // 4. pola względem wpisu
    const titleRel = parts.map((p) => {
      const base = `descendant-or-self::${p.rel}`;
      return p.g[0].attr ? `${base}/@${p.g[0].attr}` : base;
    }).join(' | ');
    const fields = { title: { sel: titleRel, attr: '' } };

    const tEls = found.map((f) => f.el);
    const linkEls = tEls.map((e) => e.closest('a[href]') || e.querySelector('a[href]'));
    if (linkEls.every(Boolean)) {
      const tr = parts.map((p) => `descendant-or-self::${p.rel}`);
      const viaAnc = tEls.every((e) => e.closest('a[href]'));
      fields.link = { sel: tr.map((x) => viaAnc ? `${x}/ancestor-or-self::a[@href][1]/@href` : `${x}//a[@href]/@href`).join(' | '), attr: '' };
    }
    const half = (arr) => arr.filter(Boolean).length >= Math.max(1, Math.ceil(items0.length / 2));
    const dates = items0.map((it, i) => dateEl(it, tEls[i]));
    if (half(dates)) {
      if (dates.every((d) => !d || d.attr === 'datetime')) fields.date = { sel: 'descendant::time[@datetime]/@datetime', attr: '' };
      else fields.date = { sel: relFor(items0, dates.map((d) => d && d.el)), attr: '' };
    }
    const descs = items0.map((it, i) => descEl(it, [tEls[i], dates[i] && dates[i].el]));
    if (half(descs)) fields.description = { sel: relFor(items0, descs, '[string-length(normalize-space())>60]'), attr: '' };
    if (items0.every((it) => it.querySelector('img[src]'))) fields.image = { sel: 'descendant::img[@src][1]/@src', attr: '' };

    return { ok: true, item: itemXp, fields, count: items.length, missing, found: found.length };
  }

  return { detect, norm };
})();
