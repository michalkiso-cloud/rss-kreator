/* RSS Kreator – interfejs. Działa w przeglądarce, rozmawia tylko z api.github.com.
   Token (fine-grained, tylko do tego repozytorium) jest trzymany w localStorage tej przeglądarki. */
'use strict';

const FIELDS = [
  ['title', 'Tytuł'], ['link', 'Link'], ['date', 'Data'], ['description', 'Opis'], ['image', 'Obrazek'],
];
const INTERVALS = [[30, 'co 30 min'], [60, 'co godzinę'], [120, 'co 2 godz.'], [360, 'co 6 godz.'], [720, 'co 12 godz.'], [1440, 'raz dziennie']];
const DEFAULT_REPO = (() => {
  const m = location.hostname.match(/^([\w-]+)\.github\.io$/);
  const p = location.pathname.split('/').filter(Boolean)[0];
  return m && p ? `${m[1]}/${p}` : 'michalkiso-cloud/rss-kreator';
})();

const S = {
  token: localStorage.getItem('rk_token') || '',
  repo: localStorage.getItem('rk_repo') || DEFAULT_REPO,
  cfg: null, cfgSha: null, status: null,
};
const $app = document.getElementById('app');

/* ------------------------------------------------------------ narzędzia */
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function toast(msg, ms = 3500) {
  const t = document.getElementById('toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(toast._t); toast._t = setTimeout(() => (t.hidden = true), ms);
}
function slug(s) {
  return (s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/ł/g, 'l')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'kanal';
}
function ago(isoStr) {
  if (!isoStr) return '—';
  const s = (Date.now() - new Date(isoStr).getTime()) / 1000;
  if (s < 90) return 'przed chwilą';
  if (s < 3600) return `${Math.round(s / 60)} min temu`;
  if (s < 86400 * 2) return `${Math.round(s / 3600)} godz. temu`;
  return new Date(isoStr).toLocaleString('pl-PL', { dateStyle: 'short', timeStyle: 'short' });
}
const b64decode = (b64) => new TextDecoder().decode(Uint8Array.from(atob(b64.replace(/\n/g, '')), (c) => c.charCodeAt(0)));
function b64encode(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
const pagesUrl = () => (S.cfg?.settings?.pages_url || `https://${S.repo.split('/')[0]}.github.io/${S.repo.split('/')[1]}`).replace(/\/$/, '');
const feedUrl = (id, ext = 'xml') => `${pagesUrl()}/feeds/${id}.${ext}`;

/* ------------------------------------------------------------ GitHub API */
async function api(path, opts = {}) {
  const r = await fetch(`https://api.github.com${path}`, {
    ...opts,
    headers: {
      Authorization: `Bearer ${S.token}`, Accept: opts.accept || 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28', ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
    },
    cache: 'no-store',
  });
  if (!r.ok) {
    const e = new Error(`GitHub ${r.status}: ${(await r.text()).slice(0, 200)}`);
    e.status = r.status; throw e;
  }
  if (opts.raw) return r.text();
  return r.status === 204 ? null : r.json();
}
const getFile = async (path, ref) => {
  const d = await api(`/repos/${S.repo}/contents/${path}${ref ? `?ref=${ref}` : ''}`);
  return { text: b64decode(d.content), sha: d.sha };
};
const getRaw = (path, ref) => api(`/repos/${S.repo}/contents/${path}${ref ? `?ref=${ref}` : ''}`, { accept: 'application/vnd.github.raw+json', raw: true });
const dispatch = (wf, inputs) => api(`/repos/${S.repo}/actions/workflows/${wf}/dispatches`, {
  method: 'POST', body: JSON.stringify({ ref: 'main', inputs }),
});

async function loadConfig() {
  const f = await getFile('feeds.json');
  S.cfg = JSON.parse(f.text); S.cfgSha = f.sha;
  S.cfg.feeds ||= []; S.cfg.settings ||= {};
}
async function loadStatus() {
  try { S.status = JSON.parse(await getRaw('docs/status.json')); } catch { S.status = { feeds: {} }; }
  try {
    const ph = JSON.parse(await getRaw('docs/status-telefon.json'));
    Object.assign(S.status.feeds ||= {}, ph.feeds || {});
    S.status.phoneUpdated = ph.updated;
  } catch { /* brak kanałów z telefonu */ }
}
/* zmiana konfiguracji z ponowieniem, gdy w międzyczasie zmienił ją ktoś inny (np. Actions) */
async function saveConfig(mutate, message) {
  for (let attempt = 0; attempt < 3; attempt++) {
    await loadConfig();
    mutate(S.cfg);
    try {
      const res = await api(`/repos/${S.repo}/contents/feeds.json`, {
        method: 'PUT',
        body: JSON.stringify({ message, content: b64encode(JSON.stringify(S.cfg, null, 2) + '\n'), sha: S.cfgSha }),
      });
      S.cfgSha = res.content.sha; return;
    } catch (e) {
      if (![409, 422].includes(e.status) || attempt === 2) throw e;
      await sleep(1500);
    }
  }
}

/* ------------------------------------------------------------ router */
window.addEventListener('hashchange', route);
async function route() {
  const h = location.hash.replace(/^#\/?/, '').split('?')[0];
  if (!S.token && h !== 'ustawienia') { location.hash = '#/ustawienia'; return; }
  try {
    if (h === 'ustawienia') return viewSettings();
    if (h === 'telefon') return viewPhone();
    if (!S.cfg) await loadConfig();
    if (h === 'nowy') return viewWizard(null);
    if (h === 'prosty') return viewSimple();
    if (h.startsWith('edytuj/')) return viewWizard(decodeURIComponent(h.slice(7)));
    return viewHome();
  } catch (e) {
    $app.innerHTML = `<div class="card"><h2>Nie udało się połączyć z GitHubem</h2><p class="err-text">${esc(e.message)}</p>
      <p>Sprawdź token i nazwę repozytorium w <a href="#/ustawienia">Ustawieniach</a>.</p></div>`;
  }
}

/* ------------------------------------------------------------ ustawienia */
function viewSettings() {
  $app.innerHTML = `
  <div class="card" style="max-width:760px">
    <h1>Ustawienia</h1>
    <p class="muted">Strona działa w całości w Twojej przeglądarce i zapisuje konfigurację w repozytorium na GitHubie.
      Potrzebuje tokenu dostępu, który zostaje tylko w tej przeglądarce.</p>
    <label>Repozytorium</label><input id="s-repo" type="text" value="${esc(S.repo)}">
    <label>Token GitHub (fine-grained)</label><input id="s-token" type="password" value="${esc(S.token)}" placeholder="github_pat_…">
    <details style="margin-top:10px"><summary>Jak zrobić token (2 minuty)</summary>
      <ol class="small">
        <li>Otwórz <a href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noopener">GitHub → Fine-grained token</a>.</li>
        <li>Nazwa: <i>RSS Kreator</i>, ważność: np. 1 rok.</li>
        <li><b>Repository access</b>: <i>Only select repositories</i> → <code>${esc(S.repo)}</code>.</li>
        <li><b>Permissions → Repository</b>: <i>Contents: Read and write</i>, <i>Actions: Read and write</i> (Metadata ustawi się samo).</li>
        <li>Wygeneruj, skopiuj i wklej tutaj.</li>
      </ol></details>
    <label>Adres publikacji kanałów (GitHub Pages)</label>
    <input id="s-pages" type="url" value="${esc(S.cfg?.settings?.pages_url || '')}" placeholder="${esc(pagesUrl())}">
    <p class="small muted">Zostaw puste, żeby użyć domyślnego. Pod tym adresem czytnik RSS pobiera kanały.</p>
    <div class="actions" style="margin-top:14px">
      <button class="primary" id="s-save">Zapisz i sprawdź</button>
      ${S.token ? '<button id="s-logout" class="danger">Usuń token z tej przeglądarki</button>' : ''}
    </div>
    <p id="s-msg"></p>
  </div>`;
  document.getElementById('s-save').onclick = async () => {
    const msg = document.getElementById('s-msg');
    S.repo = document.getElementById('s-repo').value.trim();
    S.token = document.getElementById('s-token').value.trim();
    msg.innerHTML = '<span class="spinner"></span> Sprawdzam…';
    try {
      await api(`/repos/${S.repo}`);
      localStorage.setItem('rk_repo', S.repo); localStorage.setItem('rk_token', S.token);
      await loadConfig();
      const pages = document.getElementById('s-pages').value.trim().replace(/\/$/, '');
      if (pages !== (S.cfg.settings.pages_url || '')) {
        await saveConfig((c) => { c.settings.pages_url = pages; }, 'Ustawienia: adres publikacji');
      }
      msg.innerHTML = '<span class="badge ok">Połączono</span>';
      setTimeout(() => (location.hash = '#/'), 600);
    } catch (e) {
      msg.innerHTML = `<span class="err-text">${esc(e.message)}</span>`;
    }
  };
  const lo = document.getElementById('s-logout');
  if (lo) lo.onclick = () => { localStorage.removeItem('rk_token'); S.token = ''; viewSettings(); };
}

/* ------------------------------------------------------------ telefon (Termux) */
const INSTALL_CMD = 'curl -fsSLo instaluj.sh https://raw.githubusercontent.com/michalkiso-cloud/rss-kreator/main/telefon/instaluj.sh && bash instaluj.sh';
const CMDS = {
  install: INSTALL_CMD,
  run: 'bash ~/rss-kreator/telefon/odswiez.sh --pokaz',
  log: 'tail -n 40 ~/rss-kreator-log.txt',
  jobs: 'termux-job-scheduler --pending',
  cancel: 'termux-job-scheduler --cancel --job-id 4242',
};
const cmdBox = (k) => `<div class="actions" style="margin:6px 0 10px"><code class="feedurl" style="flex:1;padding:8px 10px">${esc(CMDS[k])}</code><button data-cmd="${k}">📋 Kopiuj</button></div>`;

async function viewPhone() {
  try { if (!S.cfg) await loadConfig(); await loadStatus(); } catch { /* bez tokenu też pokaż instrukcję */ }
  const phoneFeeds = (S.cfg?.feeds || []).filter((f) => f.runner === 'telefon');
  const st = S.status?.feeds || {};
  const last = S.status?.phoneUpdated;
  const stale = !last || (Date.now() - new Date(last).getTime()) > 3 * 3600 * 1000;
  $app.innerHTML = `
  <div class="card" style="max-width:900px">
    <h1>📱 Telefon (Termux)</h1>
    <p class="muted">Niektóre strony (np. wprzetargach.pl) blokują serwery GitHuba. Takie kanały pobiera Twój telefon z domowego łącza,
      raz na godzinę, i wysyła gotowy kanał do repozytorium. Do kanału trafia tylko tytuł, link i data.</p>
    <div class="${stale ? 'hint' : 'card'}" style="margin:12px 0">
      <b>Stan:</b> ostatnie odświeżenie z telefonu: <b>${ago(last)}</b>
      ${stale ? '<br><span class="err-text">Telefon nie odświeżał kanałów od ponad 3 godzin (albo jeszcze nigdy). Sprawdź punkt „Coś nie działa” poniżej.</span>' : ''}
      ${phoneFeeds.length ? `<ul class="small" style="margin:8px 0 0">${phoneFeeds.map((f) => `<li>${esc(f.name || f.id)} — ${st[f.id]?.state === 'ok' ? '<span class="badge ok">działa</span>' : st[f.id]?.state === 'błąd' ? `<span class="badge err">błąd</span> <span class="err-text">${esc(st[f.id].error)}</span>` : '<span class="badge off">czeka</span>'} <span class="muted">(${ago(st[f.id]?.last_run)})</span></li>`).join('')}</ul>`
    : '<p class="small muted">Nie masz jeszcze kanałów „z telefonu”. Zaznacz „pobieraj z telefonu” przy tworzeniu kanału.</p>'}
    </div>

    <h2>Instalacja na nowym telefonie</h2>
    <ol>
      <li>Zainstaluj z <a href="https://f-droid.org/packages/com.termux/" target="_blank" rel="noopener">F-Droid</a> dwie aplikacje:
        <b>Termux</b> i <a href="https://f-droid.org/packages/com.termux.api/" target="_blank" rel="noopener"><b>Termux:API</b></a>.
        (Wersje z Google Play są przestarzałe – nie używaj ich.)</li>
      <li>Zrób token dla telefonu:
        <a href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noopener">GitHub → Fine-grained token</a>
        → nazwa <i>RSS Kreator – telefon</i> → <i>Only select repositories</i>: <code>rss-kreator</code>
        → <i>Add permissions</i>: <b>Contents – Read and write</b> i <b>Actions – Read and write</b> → <i>Generate token</i> → skopiuj.
        Możesz też użyć tego samego tokenu co na tej stronie.</li>
      <li>Otwórz Termux, wklej to polecenie i naciśnij Enter:${cmdBox('install')}
        Instalacja trwa kilka minut. Gdy poprosi o token – wklej go (znaków nie widać, to normalne) i Enter.</li>
      <li>Wyłącz oszczędzanie baterii: <i>Ustawienia Androida → Aplikacje → Termux</i> (i <i>Termux:API</i>) → <i>Bateria</i> → <b>Bez ograniczeń</b>.
        Bez tego Android usypia Termuxa i kanały przestają się odświeżać.</li>
      <li>Gotowe. Na końcu instalacja sama odświeży kanały – „Stan” na tej stronie pokaże „przed chwilą”.</li>
    </ol>

    <h2>Gdy zmieniasz telefon</h2>
    <ol>
      <li>Na nowym telefonie zrób kroki 1–4 z instalacji powyżej.</li>
      <li>Na starym telefonie (jeśli jeszcze go masz) wyłącz odświeżanie:${cmdBox('cancel')}
        albo po prostu odinstaluj Termux.</li>
      <li>Jeśli stary telefon miał osobny token – usuń go w
        <a href="https://github.com/settings/personal-access-tokens" target="_blank" rel="noopener">GitHub → Fine-grained tokens</a>
        (przycisk <i>Delete</i>). Tak samo gdy telefon zgubisz.</li>
    </ol>
    <p class="small muted">Dwa telefony naraz nie zepsują kanałów, ale niepotrzebnie pobierają stronę dwa razy.</p>

    <h2>Coś nie działa</h2>
    <ul>
      <li>Odśwież ręcznie i zobacz, co się dzieje:${cmdBox('run')}</li>
      <li>Ostatnie wpisy z dziennika:${cmdBox('log')}</li>
      <li>Czy zadanie co godzinę jest zaplanowane (powinno być widać <i>4242</i>):${cmdBox('jobs')}
        Jeśli nie ma – uruchom ponownie polecenie instalacyjne (nic nie zepsuje, zapyta tylko znowu o token).</li>
      <li>Błąd przy wysyłaniu (<i>Authentication failed</i>, 403) = token wygasł albo został usunięty. Zrób nowy i uruchom instalację ponownie.</li>
    </ul>
  </div>`;
  $app.querySelectorAll('[data-cmd]').forEach((b) => (b.onclick = async () => {
    await navigator.clipboard.writeText(CMDS[b.dataset.cmd]); toast('Skopiowano polecenie');
  }));
}

/* ------------------------------------------------------------ lista kanałów */
async function viewHome() {
  await loadStatus();
  const feeds = S.cfg.feeds;
  const st = S.status.feeds || {};
  const rows = feeds.map((f) => {
    const s = st[f.id] || {};
    const badge = f.enabled === false ? '<span class="badge off">wyłączony</span>'
      : s.state === 'ok' ? '<span class="badge ok">działa</span>'
        : s.state === 'błąd' ? ((s.errors_in_row || 1) < 3
          ? `<span class="badge off" title="Chwilowy problem – kanał spróbuje ponownie w ciągu godziny; wpisy zostają">chwilowy błąd ${s.errors_in_row || 1}/3</span>`
          : '<span class="badge err">błąd</span>') : '<span class="badge off">czeka</span>';
    return `<tr data-id="${esc(f.id)}">
      <td><b>${esc(f.name || f.id)}</b> ${f.source === 'rss' ? '<span class="badge off">filtr RSS</span>' : ''}${f.source === 'zmiany' ? `<span class="badge off">zmiany · ${(f.urls || []).length} str.</span>` : ''}${f.runner === 'telefon' ? ' <span class="badge off" title="Pobierany z telefonu (Termux)">📱 telefon</span>' : ''}<br>
        <a class="small" href="${esc(f.url || (f.urls || [])[0])}" target="_blank" rel="noopener">${esc((f.url || (f.urls || [])[0] || '').replace(/^https?:\/\//, '').slice(0, 60))}</a>
        ${s.error ? `<div class="err-text">${esc(s.error)}</div>` : ''}</td>
      <td>${badge}${s.new ? ` <span class="badge new">+${s.new} nowe</span>` : ''}</td>
      <td class="small">${s.items ?? '—'} wpisów<br><span class="muted">na stronie: ${s.found ?? '—'}, po filtrach: ${s.after_filters ?? '—'}</span></td>
      <td class="small">${ago(s.last_run)}<br><span class="muted">nowy wpis: ${ago(s.last_new)}</span></td>
      <td><div class="actions">
        <button data-a="copy" title="Kopiuj adres RSS">📋 RSS</button>
        <a class="btn" href="${esc(feedUrl(f.id))}" target="_blank" rel="noopener" title="Otwórz kanał">↗</a>
        <button data-a="run" title="Odśwież teraz">⟳</button>
        <a class="btn" href="#/edytuj/${encodeURIComponent(f.id)}">Edytuj</a>
        <button data-a="toggle">${f.enabled === false ? 'Włącz' : 'Wyłącz'}</button>
        <button data-a="del" class="danger" title="Usuń">✕</button>
      </div></td></tr>`;
  }).join('');
  $app.innerHTML = `
    <section class="card hero">
      <h1>Stwórz własny kanał RSS</h1>
      <p class="muted">Z dowolnej strony, która nie ma RSS, albo z istniejącego kanału z filtrem słów.</p>
      <div class="actions">
        <a class="btn primary big" href="#/prosty">Nowy kanał (adres + tytuły)</a>
        <a class="btn big" href="#/nowy">Klikanie w podglądzie</a>
        <a class="btn big" href="#/nowy?reczny">Ustaw ręcznie</a>
        <a class="btn big" href="#/nowy?rss">Filtruj istniejący RSS</a>
        <a class="btn big" href="#/nowy?zmiany">Obserwuj zmiany na stronach</a>
      </div>
    </section>
    <section class="card">
      <div class="actions" style="justify-content:space-between;margin-bottom:8px">
        <h2 style="margin:0">Moje kanały (${feeds.length})</h2>
        <div class="actions">
          <span class="small muted">Ostatnie odświeżenie: ${ago(S.status.updated)}${S.status.phoneUpdated ? ` · telefon: ${ago(S.status.phoneUpdated)}` : ''}</span>
          <button id="run-all">⟳ Odśwież wszystkie</button>
          <button id="opml" title="Pobierz plik do importu wszystkich kanałów w czytniku (np. NewsBlur: Import → Upload OPML)">⬇ OPML</button>
        </div>
      </div>
      ${feeds.length ? `<table><thead><tr><th>Kanał</th><th>Stan</th><th>Wpisy</th><th>Sprawdzono</th><th></th></tr></thead><tbody>${rows}</tbody></table>`
    : '<p class="muted">Nie masz jeszcze kanałów. Kliknij „Nowy kanał”.</p>'}
    </section>
    <section class="features">
      <div class="card"><b>Bez kodu</b><span class="small muted">Wklejasz adres i kilka tytułów, a kreator sam znajduje wpisy, linki i daty.</span></div>
      <div class="card"><b>Strony z JavaScriptem</b><span class="small muted">Opcja „renderuj JavaScript” wczytuje stronę w prawdziwej przeglądarce.</span></div>
      <div class="card"><b>Monitoring</b><span class="small muted">Gdy kanał przestanie działać, GitHub wyśle Ci e-mail.</span></div>
      <div class="card"><b>CSS i XPath</b><span class="small muted">Tryb zaawansowany pozwala wpisać własne selektory.</span></div>
      <div class="card"><b>Filtry słów</b><span class="small muted">Tylko wpisy z wybranymi słowami, albo bez nich.</span></div>
      <div class="card"><b>RSS, JSON i OPML</b><span class="small muted">Każdy kanał jest też w JSON Feed; wszystkie razem w pliku OPML.</span></div>
    </section>`;
  document.getElementById('run-all').onclick = async () => {
    try { await dispatch('feeds.yml', { only: '', force: 'true' }); toast('Uruchomiono odświeżanie. Wyniki za 1–2 minuty.'); pollStatus(); } catch (e) { toast(e.message); }
  };
  document.getElementById('opml').onclick = downloadOpml;
  $app.querySelectorAll('tr[data-id] button').forEach((b) => (b.onclick = () => feedAction(b.closest('tr').dataset.id, b.dataset.a)));
}

function downloadOpml() {
  const x = (v) => esc(v).replace(/\n/g, ' ');
  const rows = S.cfg.feeds.filter((f) => f.enabled !== false).map((f) =>
    `    <outline type="rss" text="${x(f.name || f.id)}" title="${x(f.name || f.id)}" xmlUrl="${x(feedUrl(f.id))}" htmlUrl="${x(f.url || (f.urls || [])[0] || '')}"/>`).join('\n');
  const opml = `<?xml version="1.0" encoding="utf-8"?>\n<opml version="2.0">\n  <head>\n    <title>RSS Kreator – moje kanały</title>\n    <dateCreated>${new Date().toUTCString()}</dateCreated>\n  </head>\n  <body>\n${rows}\n  </body>\n</opml>\n`;
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([opml], { type: 'text/x-opml' }));
  a.download = 'rss-kreator.opml';
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  toast('Pobrano rss-kreator.opml – w NewsBlur: Import → Upload OPML.', 6000);
}

async function feedAction(id, a) {
  try {
    if (a === 'copy') { await navigator.clipboard.writeText(feedUrl(id)); toast('Skopiowano adres kanału'); return; }
    if (a === 'run' && S.cfg.feeds.find((x) => x.id === id)?.runner === 'telefon') { toast('Ten kanał odświeża telefon (co godzinę). Ręcznie: bash ~/rss-kreator/telefon/odswiez.sh --pokaz w Termuxie.', 7000); return; }
    if (a === 'run') { await dispatch('feeds.yml', { only: id, force: 'true' }); toast('Odświeżam kanał… (ok. minuty)'); pollStatus(); return; }
    if (a === 'toggle') {
      await saveConfig((c) => { const f = c.feeds.find((x) => x.id === id); f.enabled = f.enabled === false; }, `Przełącz kanał ${id}`);
      return viewHome();
    }
    if (a === 'del') {
      if (!confirm(`Usunąć kanał „${id}”? Czytniki przestaną go dostawać.`)) return;
      await saveConfig((c) => { c.feeds = c.feeds.filter((x) => x.id !== id); }, `Usuń kanał ${id}`);
      dispatch('feeds.yml', { only: '', force: 'false' }).catch(() => {});
      return viewHome();
    }
  } catch (e) { toast(e.message, 6000); }
}

async function pollStatus() {
  const before = S.status?.updated;
  for (let i = 0; i < 24; i++) {
    await sleep(10000);
    if (location.hash.replace(/^#\/?/, '').split('?')[0] !== '') return;
    await loadStatus();
    if (S.status.updated !== before) { await loadConfig(); return viewHome(); }
  }
}

/* ------------------------------------------------------------ silnik wyboru (taki sam jak w Pythonie) */
const DYNAMIC_CLASS = /\d{3,}|^(active|current|first|last|odd|even|clearfix|hover|selected)$|[A-Za-z]+-[a-f0-9]{5,}$|^(category|tag|post|format|status|author|elementor-repeater-item)-|^rk-/;
const goodClasses = (el) => [...el.classList].filter((c) => !DYNAMIC_CLASS.test(c) && /^[A-Za-z_-][\w-]*$/.test(c)).sort();
function sig(el) {
  return el.tagName.toLowerCase() + goodClasses(el).slice(0, 3).map((c) => '.' + c).join('');
}
function selectAll(ctx, sel, type) {
  if (!sel) return [ctx];
  try {
    if (type === 'xpath') {
      const doc = ctx.ownerDocument || ctx;
      const r = doc.evaluate(sel, ctx, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
      const out = []; for (let i = 0; i < r.snapshotLength; i++) out.push(r.snapshotItem(i)); return out;
    }
    const list = [...ctx.querySelectorAll(sel)];
    if (ctx.matches && ctx.matches(sel)) list.unshift(ctx);   // lxml liczy też sam element
    return list;
  } catch { return []; }
}
const textOf = (n) => (n.nodeType === 1 ? n.textContent : n.nodeValue || '').replace(/\s+/g, ' ').trim();
function absUrl(v, base) {
  try { const u = new URL(v, base); return /^https?:$/.test(u.protocol) ? u.href : ''; } catch { return ''; }
}
function fieldValue(item, spec, type, field, base) {
  spec ||= {};
  let { sel = '', attr = '' } = spec;
  if (!sel && !attr && !['title', 'link'].includes(field)) return '';
  let found = sel || attr ? selectAll(item, sel, type) : [];
  if (!found.length && field === 'link' && !sel) { found = item.matches('a') ? [item] : [...item.querySelectorAll('a[href]')].slice(0, 1); attr ||= 'href'; }
  if (!found.length && field === 'title' && !sel) found = [...item.querySelectorAll('h1,h2,h3,h4,a')].slice(0, 1);
  if (!found.length) return '';
  const el = found[0];
  let val;
  if (el.nodeType !== 1) val = (el.nodeValue || '').trim();
  else if (attr) val = (el.getAttribute(attr) || '').trim();
  else if (field === 'link') val = el.getAttribute('href') || el.querySelector('a[href]')?.getAttribute('href') || '';
  else if (field === 'image') { const im = el.tagName === 'IMG' ? el : el.querySelector('img'); val = im ? im.getAttribute('src') || im.getAttribute('data-src') || '' : ''; }
  else if (field === 'date') val = el.getAttribute('datetime') || textOf(el);
  else val = textOf(el);
  if (['link', 'image'].includes(field) && val) val = absUrl(val, base);
  return val;
}
function relSelector(item, el) {
  if (el === item) return '';
  const parts = [];
  for (let cur = el; cur && cur !== item; cur = cur.parentElement) parts.unshift(sig(cur));
  for (let n = 1; n <= parts.length; n++) {
    const s = parts.slice(-n).join(' ');
    try { if (selectAll(item, s, 'css')[0] === el) return s; } catch { /* */ }
  }
  return parts.join(' > ');
}
function passesFilters(it, f) {
  const hay = `${it.title} ${it.description}`.toLowerCase();
  const inc = (f.include || []).map((w) => w.toLowerCase()).filter(Boolean);
  const exc = (f.exclude || []).map((w) => w.toLowerCase()).filter(Boolean);
  if (inc.length && !inc.some((w) => hay.includes(w))) return false;
  return !exc.some((w) => hay.includes(w));
}

/* ------------------------------------------------------------ kreator */
let W = null;
let DRAFT = null;   // kanał z trybu prostego przekazany do trybu zaawansowanego

/* ---------- tryb prosty: adres + kilka tytułów */
async function fetchSnapshot(url, js, prog) {
  const req = Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  const t0 = Date.now();
  await dispatch('preview.yml', { url, req, js: js ? 'true' : 'false' });
  let info = null;
  while (!info) {
    prog.innerHTML = `<span class="spinner"></span> Serwer GitHuba pobiera stronę${js ? ' w przeglądarce (dłużej)' : ''}… ${Math.round((Date.now() - t0) / 1000)} s`;
    await sleep(4000);
    try { info = JSON.parse(await getRaw(`${req}.json`, 'podglad')); } catch (e) { if (e.status !== 404) throw e; }
    if (Date.now() - t0 > 300000) throw new Error('Strona nie przyszła w 5 minut. Spróbuj jeszcze raz.');
  }
  if (!info.ok) return { info, html: '' };
  return { info, html: await getRaw(`${req}.html`, 'podglad') };
}

function viewSimple() {
  $app.innerHTML = `
  <div class="card simple">
    <h1>Nowy kanał RSS</h1>
    <p class="small muted">Wklej adres strony z listą artykułów i 2–3 tytuły, które na niej widzisz. Kreator sam znajdzie linki, daty i opisy.
      Jeśli wpisy są na kilku podstronach, kliknij „+ dodaj podstronę” – wszystko trafi do jednego kanału.</p>
    <div id="s-pages"></div>
    <div class="actions" style="margin-top:12px">
      <button id="s-add">+ dodaj podstronę</button>
      <button class="primary big" id="s-go">Znajdź wpisy</button>
    </div>
    <p id="s-prog" class="small muted">Pobranie każdej strony trwa zwykle około minuty.</p>
  </div>
  <div class="card" id="s-res" hidden></div>
  <p class="small muted">Inne sposoby: <a href="#/nowy">klikanie w podglądzie</a> · <a href="#/nowy?reczny">selektory ręcznie</a> · <a href="#/nowy?rss">filtr istniejącego RSS</a> · <a href="#/nowy?zmiany">obserwowanie zmian na stronach</a></p>`;
  addSimplePage();
  document.getElementById('s-add').onclick = () => addSimplePage();
  document.getElementById('s-go').onclick = runSimple;
}

function addSimplePage() {
  const box = document.getElementById('s-pages');
  const n = box.children.length + 1;
  const d = document.createElement('div');
  d.className = 's-page';
  d.innerHTML = `
    <div class="actions" style="justify-content:space-between"><b>${n === 1 ? 'Strona' : `Podstrona ${n}`}</b>${n > 1 ? '<button class="s-del" title="Usuń podstronę">✕</button>' : ''}</div>
    <label>Adres</label>
    <input class="s-url" type="url" placeholder="https://www.przyklad.pl/blog/">
    <label>2–3 tytuły wpisów z tej strony (każdy w nowej linii)</label>
    <textarea class="s-titles" rows="3" placeholder="Rażąco niska cena&#10;Rada radzi"></textarea>
    <p class="s-stat small"></p>`;
  box.appendChild(d);
  d.querySelector('.s-del')?.addEventListener('click', () => {
    d.remove();
    [...box.children].forEach((c, i) => (c.querySelector('b').textContent = i ? `Podstrona ${i + 1}` : 'Strona'));
  });
}

async function detectPage(url, titles, prog, label) {
  let js = false, snap, r, doc;
  for (;;) {
    snap = await fetchSnapshot(url, js, { set innerHTML(v) { prog.innerHTML = `${label}: ${v}`; } });
    if (!snap.info.ok) {
      const blocked = /403|401|429/.test(snap.info.error || '');
      throw new Error(blocked
        ? `${label}: strona blokuje serwery GitHuba (${snap.info.error.split(':')[0]}). Taki kanał trzeba ustawić z pobieraniem z telefonu – napisz do Claude'a w czacie.`
        : `${label}: nie udało się pobrać strony (${snap.info.error}).`);
    }
    doc = new DOMParser().parseFromString(snap.html, 'text/html');
    r = RKAuto.detect(doc, titles);
    if (r.ok || js) break;
    js = true;   // tytułów nie ma w HTML – może strona ładuje wpisy JavaScriptem
  }
  if (!r.ok) throw new Error(`${label}: nie znalazłem żadnego z podanych tytułów. Sprawdź adres i czy tytuły są skopiowane dokładnie.`);
  const base = snap.info.final_url || url;
  const page = { url, js, type: 'xpath', item: r.item, fields: r.fields };
  const items = selectAll(doc, page.item, 'xpath').filter((n) => n.nodeType === 1).map((it) => {
    const o = {}; FIELDS.forEach(([k]) => (o[k] = fieldValue(it, page.fields[k], 'xpath', k, base))); return o;
  }).filter((o) => o.title || o.link);
  const got = items.map((o) => RKAuto.norm(o.title));
  const lost = titles.filter((t) => !got.some((g) => g.includes(RKAuto.norm(t))));
  return { page, items, lost, info: snap.info };
}

async function runSimple() {
  const prog = document.getElementById('s-prog');
  const res = document.getElementById('s-res');
  const blocks = [...document.querySelectorAll('.s-page')].map((d) => ({
    d, url: d.querySelector('.s-url').value.trim(),
    titles: d.querySelector('.s-titles').value.split('\n').map((t) => t.replace(/^\s*\d+[.)]\s*/, '').trim()).filter(Boolean),
  })).filter((b) => b.url || b.titles.length);
  if (!blocks.length) { toast('Wklej adres strony i kilka tytułów.'); return; }
  for (const b of blocks) {
    if (!/^https?:\/\//.test(b.url)) { toast('Każdy adres musi zaczynać się od https://'); return; }
    if (!b.titles.length) { toast(`Dodaj przynajmniej jeden tytuł dla ${b.url}`); return; }
  }
  const btn = document.getElementById('s-go'); btn.disabled = true; res.hidden = true;
  try {
    const results = [];
    for (const [i, b] of blocks.entries()) {
      const label = blocks.length > 1 ? (i ? `Podstrona ${i + 1}` : 'Strona') : 'Strona';
      const r = await detectPage(b.url, b.titles, prog, label);
      b.d.querySelector('.s-stat').innerHTML = `✓ ${r.items.length} wpisów${r.lost.length ? ` · <span class="err-text">brak: ${r.lost.map(esc).join(', ')}</span>` : ''}`;
      results.push(r);
    }
    const first = results[0];
    const feed = { ...emptyFeed(), url: first.page.url, js: first.page.js, type: 'xpath', item: first.page.item, fields: first.page.fields,
      name: (first.info.title || '').split(/\s\|\s/)[0].trim().slice(0, 80) };
    if (results.length > 1) { feed.pages = results.map((r) => r.page); feed.max_items = Math.min(100, 30 * results.length); }
    const seen = new Set();
    const items = results.flatMap((r) => r.items).filter((o) => !seen.has(o.link || o.title) && seen.add(o.link || o.title));
    const lost = results.flatMap((r) => r.lost);
    const has = (k) => items.some((o) => o[k]);
    const own = results.flatMap((r) => r.info.feeds || []);
    prog.innerHTML = 'Gotowe. Sprawdź listę poniżej i kliknij „Utwórz kanał”.';
    res.hidden = false;
    res.innerHTML = `
      <h2>Znalazłem ${items.length} wpisów${results.length > 1 ? ` na ${results.length} stronach` : ''}</h2>
      <p class="small">${['Tytuł', has('link') && 'link', has('date') ? 'data' : null, has('description') && 'opis', has('image') && 'obrazek'].filter(Boolean).join(' · ')}${has('date') ? '' : ' · <span class="muted">strona nie podaje dat – nowy wpis dostanie datę wykrycia</span>'}</p>
      ${lost.length ? `<p class="err-text">Tych tytułów nie ma na liście: ${lost.map(esc).join(', ')}. Jeśli to ważne wpisy, użyj klikania w podglądzie.</p>` : ''}
      ${own.length ? `<p class="small muted">Strona ma też własny RSS (${esc(own[0].url)}). Jeśli Twój czytnik go nie czyta, ten kanał go zastąpi.</p>` : ''}
      <div class="preview-items">${items.slice(0, 12).map((o) => `<div class="pi"><b>${esc(o.title || '(bez tytułu)')}</b>
        ${o.date ? `<div class="meta">📅 ${esc(o.date)}</div>` : ''}${o.description ? `<div>${esc(o.description.slice(0, 140))}</div>` : ''}
        <div class="meta">${esc(o.link || '— brak linku —')}</div></div>`).join('')}${items.length > 12 ? `<p class="small muted">…i ${items.length - 12} więcej</p>` : ''}</div>
      <label>Nazwa kanału</label><input id="s-name" type="text" value="${esc(feed.name)}">
      <label>Sprawdzaj</label><select id="s-int">${INTERVALS.map(([v, n]) => `<option value="${v}" ${v === 60 ? 'selected' : ''}>${n}</option>`).join('')}</select>
      <div class="actions" style="margin-top:14px">
        <button class="primary big" id="s-save">Utwórz kanał</button>
        ${results.length === 1 ? '<button id="s-adv">Popraw w trybie zaawansowanym</button>' : ''}
      </div>
      <p id="w-savemsg" class="small"></p>`;
    document.getElementById('s-save').onclick = () => {
      feed.name = document.getElementById('s-name').value.trim() || feed.name || 'Mój kanał';
      feed.interval_min = +document.getElementById('s-int').value;
      let id = slug(feed.name) || 'kanal', n = 2;
      while (S.cfg.feeds.some((x) => x.id === id)) id = `${slug(feed.name)}-${n++}`;
      feed.id = id;
      W = { feed, edit: false };
      persist(feed);
    };
    const adv = document.getElementById('s-adv');
    if (adv) adv.onclick = () => { feed.name = document.getElementById('s-name').value.trim() || feed.name; DRAFT = feed; location.hash = '#/nowy?reczny'; };
  } catch (e) {
    prog.innerHTML = `<span class="err-text">${esc(e.message)}</span>`;
  } finally { btn.disabled = false; }
}

function emptyFeed() {
  return { id: '', name: '', url: '', js: false, type: 'css', item: '', fields: {}, include: [], exclude: [], max_items: 30, interval_min: 60, enabled: true };
}

function viewWizard(editId) {
  const q = location.hash.split('?')[1] || '';
  const existing = editId ? S.cfg.feeds.find((f) => f.id === editId) : null;
  if (editId && !existing) { $app.innerHTML = '<div class="card">Nie ma takiego kanału.</div>'; return; }
  const feed = existing ? JSON.parse(JSON.stringify(existing)) : (DRAFT || emptyFeed());
  DRAFT = null;
  if (!existing && q === 'rss') { feed.source = 'rss'; feed.urls = []; delete feed.item; delete feed.fields; delete feed.type; }
  if (!existing && q === 'zmiany') { feed.source = 'zmiany'; feed.urls = []; feed.prefix = ''; feed.content = 'main'; feed.interval_min = 120; delete feed.item; delete feed.fields; delete feed.type; }
  W = { feed, edit: !!existing, manual: q === 'reczny' || !!existing, doc: null, base: feed.url, mode: 'item', cands: [], candIdx: 0, info: null };
  if (feed.source === 'rss') return renderRssWizard();
  if (feed.source === 'zmiany') return renderChangesWizard();
  renderWizard();
}

function renderWizard() {
  const f = W.feed;
  $app.innerHTML = `
  <div class="card">
    <h1>${W.edit ? `Edycja: ${esc(f.name)}` : 'Nowy kanał ze strony'}</h1>
    <div class="actions" style="margin-top:10px">
      <input id="w-url" type="url" placeholder="https://adres-strony.pl/aktualnosci" value="${esc(f.url)}" style="flex:1;min-width:280px">
      <label class="inline"><input id="w-js" type="checkbox" ${f.js ? 'checked' : ''}> renderuj JavaScript</label>
      <label class="inline" title="Dla stron, które blokują serwery GitHuba (błąd 403). Wymaga Termuxa na telefonie."><input id="w-phone" type="checkbox" ${f.runner === 'telefon' ? 'checked' : ''}> pobieraj z telefonu</label>
      <button class="primary" id="w-detect">${W.edit ? 'Wczytaj podgląd' : 'Wykryj'}</button>
    </div>
    ${f.pages ? `<p class="hint small">Ten kanał zbiera wpisy z ${f.pages.length} podstron (${f.pages.map((x) => esc(x.url)).join(', ')}). Tu zmienisz nazwę, filtry i częstotliwość; podstrony najprościej ustawić od nowa w „Nowy kanał”.</p>` : ''}
    <p id="w-progress" class="small muted">Podaj adres strony z listą artykułów (np. blog, aktualności). Pobranie podglądu trwa zwykle 30–60 s, bo robi to serwer GitHuba.</p>
  </div>
  <div class="wizard">
    <div class="picker-wrap">
      <div class="picker-bar" id="w-bar">
        <span class="small muted">Klikaj w podglądzie:</span>
        <button data-mode="item">1. Wpis</button>
        ${FIELDS.map(([k, n]) => `<button data-mode="${k}">${n}</button>`).join('')}
        <span class="sep"></span>
        <button id="w-wider" title="Zaznacz większy blok jako wpis">⤢ większy</button>
        <button id="w-narrower" title="Zaznacz mniejszy blok">⤡ mniejszy</button>
      </div>
      <iframe class="snap" id="w-frame" sandbox="allow-same-origin" title="Podgląd strony"></iframe>
    </div>
    <div class="side">
      <div class="card" id="w-found" hidden></div>
      <div class="card">
        <h2>Selektory</h2>
        <div class="actions small" style="margin-bottom:6px">
          <label class="inline"><input type="radio" name="w-type" value="css" ${f.type !== 'xpath' ? 'checked' : ''}> CSS</label>
          <label class="inline"><input type="radio" name="w-type" value="xpath" ${f.type === 'xpath' ? 'checked' : ''}> XPath</label>
        </div>
        <div class="field-row"><span>Wpis</span><input id="w-item" type="text" value="${esc(f.item)}" placeholder="article.post"><em class="small muted" id="w-count"></em></div>
        ${FIELDS.map(([k, n]) => `<div class="field-row"><span>${n}</span><input data-f="${k}" data-p="sel" type="text" value="${esc(f.fields?.[k]?.sel || '')}" placeholder="${k === 'title' || k === 'link' ? 'auto' : '—'}"><input data-f="${k}" data-p="attr" type="text" value="${esc(f.fields?.[k]?.attr || '')}" placeholder="atrybut"></div>`).join('')}
        <p class="small muted">Pola są względne wobec wpisu. W XPath zaczynaj od kropki, np. <code>.//h2</code>. Atrybut: np. <code>href</code>, <code>src</code>, <code>datetime</code>.</p>
      </div>
      <div class="card">
        <h2>Podgląd kanału <span class="small muted" id="w-pcount"></span></h2>
        <div class="preview-items" id="w-items"><p class="small muted">Wpisy pojawią się po wczytaniu podglądu i wskazaniu wpisu.</p></div>
      </div>
      <div class="card">
        <h2>Ustawienia kanału</h2>
        <label>Nazwa</label><input id="w-name" type="text" value="${esc(f.name)}" placeholder="np. Blog kancelarii X – zamówienia">
        <label>Identyfikator (adres pliku)</label><input id="w-id" type="text" value="${esc(f.id)}" ${W.edit ? 'disabled' : ''} placeholder="z nazwy">
        <label>Tylko wpisy zawierające (po przecinku)</label><input id="w-inc" type="text" value="${esc((f.include || []).join(', '))}" placeholder="np. KIO, wadium, Pzp">
        <label>Pomijaj wpisy zawierające</label><input id="w-exc" type="text" value="${esc((f.exclude || []).join(', '))}" placeholder="np. webinar, życzenia">
        <div class="grid2">
          <div><label>Maks. wpisów z jednego pobrania</label><input id="w-max" type="number" min="1" max="100" value="${f.max_items || 30}"></div>
          <div><label>Sprawdzaj</label><select id="w-int">${INTERVALS.map(([v, n]) => `<option value="${v}" ${+f.interval_min === v ? 'selected' : ''}>${n}</option>`).join('')}</select></div>
        </div>
        <div class="actions" style="margin-top:14px">
          <button class="primary" id="w-save">Zapisz kanał</button>
          <a class="btn" href="#/">Anuluj</a>
        </div>
        <p id="w-savemsg" class="small"></p>
      </div>
    </div>
  </div>`;

  document.getElementById('w-detect').onclick = runPreview;
  document.getElementById('w-bar').querySelectorAll('[data-mode]').forEach((b) => (b.onclick = () => setMode(b.dataset.mode)));
  document.getElementById('w-wider').onclick = () => shiftCand(1);
  document.getElementById('w-narrower').onclick = () => shiftCand(-1);
  document.getElementById('w-item').oninput = (e) => { f.item = e.target.value.trim(); W.cands = []; refresh(); };
  $app.querySelectorAll('input[data-f]').forEach((inp) => (inp.oninput = () => {
    const k = inp.dataset.f; f.fields ||= {}; f.fields[k] ||= { sel: '', attr: '' };
    f.fields[k][inp.dataset.p] = inp.value.trim(); refresh();
  }));
  $app.querySelectorAll('input[name=w-type]').forEach((r) => (r.onchange = () => { f.type = r.value; refresh(); }));
  const listInput = (id, key) => (document.getElementById(id).oninput = (e) => { f[key] = e.target.value.split(',').map((s) => s.trim()).filter(Boolean); refresh(); });
  listInput('w-inc', 'include'); listInput('w-exc', 'exclude');
  document.getElementById('w-name').oninput = (e) => {
    f.name = e.target.value;
    if (!W.edit && !W.idTouched) document.getElementById('w-id').value = slug(f.name);
  };
  document.getElementById('w-id').oninput = () => (W.idTouched = true);
  document.getElementById('w-save').onclick = saveFeed;
  setMode('item');
  if (W.edit && f.url) document.getElementById('w-progress').textContent = 'Kliknij „Wczytaj podgląd”, żeby klikać w stronę. Selektory możesz też zmieniać ręcznie.';
}

function setMode(m) {
  W.mode = m;
  document.querySelectorAll('#w-bar [data-mode]').forEach((b) => b.classList.toggle('on', b.dataset.mode === m));
}

async function runPreview() {
  const f = W.feed;
  const url = document.getElementById('w-url').value.trim();
  if (!/^https?:\/\//.test(url)) { toast('Podaj pełny adres zaczynający się od https://'); return; }
  f.url = url; f.js = document.getElementById('w-js').checked;
  const prog = document.getElementById('w-progress');
  const btn = document.getElementById('w-detect'); btn.disabled = true;
  const req = Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  const t0 = Date.now();
  try {
    await dispatch('preview.yml', { url, req, js: f.js ? 'true' : 'false' });
    let info = null;
    while (!info) {
      prog.innerHTML = `<span class="spinner"></span> Serwer GitHuba pobiera stronę… ${Math.round((Date.now() - t0) / 1000)} s`;
      await sleep(4000);
      try { info = JSON.parse(await getRaw(`${req}.json`, 'podglad')); } catch (e) { if (e.status !== 404) throw e; }
      if (Date.now() - t0 > 240000) throw new Error('Podgląd nie przyszedł w 4 minuty. Sprawdź zakładkę Actions w repozytorium.');
    }
    W.info = info;
    if (!info.ok) {
      const blocked = /403|401|429/.test(info.error || '');
      throw new Error(`Nie udało się pobrać strony: ${info.error}` + (blocked
        ? ' — strona blokuje serwery GitHuba. Zaznacz „pobieraj z telefonu” i wpisz selektory ręcznie po prawej (podgląd nie zadziała).' : ''));
    }
    const html = await getRaw(`${req}.html`, 'podglad');
    W.base = info.final_url || url;
    prog.innerHTML = `Wczytano „${esc(info.title || url)}”. ${f.item ? '' : 'Wybierz podpowiedź po prawej albo kliknij w podglądzie pierwszy wpis z listy.'}`;
    showFound(info);
    await loadFrame(html);
    if (!f.item && info.suggestions?.length && !W.manual) applySuggestion(0);
  } catch (e) {
    prog.innerHTML = `<span class="err-text">${esc(e.message)}</span>`;
  } finally { btn.disabled = false; }
}

function showFound(info) {
  const box = document.getElementById('w-found');
  const feeds = info.feeds || [];
  const sugg = info.suggestions || [];
  if (!feeds.length && !sugg.length) { box.hidden = true; return; }
  box.hidden = false;
  box.innerHTML = `
    ${feeds.length ? `<div class="hint"><b>Ta strona ma już kanał RSS:</b>${feeds.map((x, i) => `<div style="margin-top:6px"><span class="feedurl">${esc(x.url)}</span>
      <div class="actions" style="margin-top:4px"><button data-copy="${i}">Kopiuj</button><button data-rss="${i}">Filtruj go słowami</button></div></div>`).join('')}
      <p class="small" style="margin:6px 0 0">Możesz go dodać do czytnika bez kreatora albo zrobić wersję z filtrem.</p></div>` : ''}
    ${sugg.length ? `<h3>Podpowiedzi: co jest wpisem</h3>${sugg.map((s, i) => `<div class="sugg" data-s="${i}"><code>${esc(s.item)}</code> <span class="small muted">· ${s.count} wpisów</span>
      <div class="small muted">${esc((s.examples || []).slice(0, 2).join(' · '))}</div></div>`).join('')}` : ''}`;
  box.querySelectorAll('[data-copy]').forEach((b) => (b.onclick = () => { navigator.clipboard.writeText(feeds[b.dataset.copy].url); toast('Skopiowano'); }));
  box.querySelectorAll('[data-rss]').forEach((b) => (b.onclick = () => {
    const x = feeds[b.dataset.rss];
    W.feed = { ...emptyFeed(), source: 'rss', urls: [x.url], name: W.feed.name || x.title || info.title || '' };
    delete W.feed.item; delete W.feed.fields; delete W.feed.type; delete W.feed.url;
    renderRssWizard();
  }));
  box.querySelectorAll('[data-s]').forEach((d) => (d.onclick = () => applySuggestion(+d.dataset.s)));
}

function applySuggestion(i) {
  const s = W.info.suggestions[i];
  const f = W.feed;
  f.type = 'css'; f.item = s.item; f.fields = JSON.parse(JSON.stringify(s.fields || {}));
  if (!f.name) {
    f.name = W.info.title || '';
    const n = document.getElementById('w-name'); if (n) { n.value = f.name; if (!W.edit) document.getElementById('w-id').value = slug(f.name); }
  }
  W.cands = [];
  syncInputs();
  document.querySelectorAll('.sugg').forEach((d) => d.classList.toggle('sel', +d.dataset.s === i));
  refresh();
}

function syncInputs() {
  const f = W.feed;
  document.getElementById('w-item').value = f.item || '';
  $app.querySelectorAll('input[data-f]').forEach((inp) => (inp.value = f.fields?.[inp.dataset.f]?.[inp.dataset.p] || ''));
  $app.querySelectorAll('input[name=w-type]').forEach((r) => (r.checked = r.value === (f.type || 'css')));
}

const FRAME_CSS = `
  .rk-item { outline: 2px dashed #2563eb !important; outline-offset: 2px; background: rgba(37,99,235,.05) !important; }
  .rk-first { outline: 3px solid #2563eb !important; }
  .rk-field { outline: 2px solid #16a34a !important; background: rgba(22,163,74,.10) !important; }
  .rk-hover { outline: 2px solid #f26522 !important; cursor: crosshair !important; }
  * { cursor: crosshair !important; }`;

function cleanSnapshot(html) {
  const d = new DOMParser().parseFromString(html, 'text/html');
  d.querySelectorAll('script,iframe,object,embed,frame,frameset,meta[http-equiv]').forEach((e) => e.remove());
  d.querySelectorAll('*').forEach((el) => {
    for (const a of [...el.attributes]) {
      if (/^on/i.test(a.name) || /javascript:/i.test(a.value.replace(/\s/g, ''))) el.removeAttribute(a.name);
    }
  });
  const st = d.createElement('style'); st.textContent = FRAME_CSS; d.head.appendChild(st);
  return '<!DOCTYPE html>' + d.documentElement.outerHTML;
}

function loadFrame(html) {
  return new Promise((resolve) => {
    const fr = document.getElementById('w-frame');
    fr.onload = () => {
      const doc = fr.contentDocument; W.doc = doc;
      let last = null;
      doc.addEventListener('mouseover', (e) => { last?.classList.remove('rk-hover'); last = e.target; last.classList.add('rk-hover'); }, true);
      doc.addEventListener('mouseout', () => last?.classList.remove('rk-hover'), true);
      const block = (e) => { e.preventDefault(); e.stopPropagation(); };
      doc.addEventListener('submit', block, true);
      doc.addEventListener('auxclick', block, true);
      doc.addEventListener('click', (e) => { block(e); pick(e.target); }, true);
      refresh(); resolve();
    };
    fr.srcdoc = cleanSnapshot(html);
  });
}

function hasLink(el) { return el.matches('a[href]') || !!el.querySelector('a[href]'); }

function itemCandidates(el) {
  const out = [];
  for (let cur = el; cur && cur.tagName && !['BODY', 'HTML'].includes(cur.tagName); cur = cur.parentElement) {
    if (!hasLink(cur)) continue;
    const tag = cur.tagName.toLowerCase();
    // pełny podpis i warianty z jedną klasą; wybierz ten, który łapie najwięcej podobnych bloków
    const variants = [...new Set([sig(cur), ...goodClasses(cur).map((c) => `${tag}.${c}`)])];
    let best = null;
    for (const s of variants) {
      let m; try { m = [...W.doc.querySelectorAll(s)].filter(hasLink); } catch { continue; }
      if (m.length < 2 || m.length > 300) continue;
      if (m.some((a) => m.some((b) => a !== b && a.contains(b)))) continue;
      if (!best || m.length > best.count) best = { sel: s, count: m.length };
    }
    if (!best || (out.length && out[out.length - 1].sel === best.sel)) continue;
    out.push(best);
  }
  return out;
}

function pick(el) {
  if (!el || el.nodeType !== 1) return;
  el.classList.remove('rk-hover');
  const f = W.feed;
  if (W.mode === 'item') {
    const c = itemCandidates(el);
    if (!c.length) { toast('Nie widzę tu powtarzających się bloków z linkami. Kliknij w inny wpis albo wpisz selektor ręcznie.'); return; }
    // największy blok, który powtarza się prawie tyle razy co najmniejszy
    // gołe znaczniki (a, h4, div) łapią zwykle pół strony – zaczynamy od pierwszego bloku z klasą
    let first = c.findIndex((x) => x.sel.includes('.'));
    if (first < 0) first = 0;
    let best = first;
    c.forEach((x, i) => { if (i > first && x.count >= Math.max(2, Math.floor(c[first].count * 0.7))) best = i; });
    W.cands = c; W.candIdx = best;
    f.type = 'css'; f.item = c[best].sel;
    if (!f.fields || !Object.keys(f.fields).length) f.fields = {};
    syncInputs(); refresh();
    toast(`Wpis: ${f.item} (${c[best].count} na stronie). Teraz kliknij Tytuł, Datę itd. — albo zostaw automat.`, 5000);
    return;
  }
  const items = selectAll(W.doc, f.item, f.type).filter((n) => n.nodeType === 1);
  const item = items.find((it) => it.contains(el));
  if (!item) { toast('Kliknij w środek któregoś z niebieskich wpisów.'); return; }
  let target = el, attr = '';
  if (W.mode === 'link') { target = el.closest('a[href]') && item.contains(el.closest('a[href]')) ? el.closest('a[href]') : el.querySelector('a[href]') || el; attr = 'href'; }
  if (W.mode === 'image') { target = el.tagName === 'IMG' ? el : el.querySelector('img') || el; attr = 'src'; }
  if (W.mode === 'date' && target.getAttribute('datetime')) attr = 'datetime';
  if (f.type === 'xpath') {
    toast('Klikanie tworzy selektory CSS — przełączam kanał na CSS.');
    f.type = 'css';
    const c = itemCandidates(item); f.item = c[0]?.sel || sig(item);
  }
  f.fields ||= {};
  f.fields[W.mode] = { sel: relSelector(item, target), attr };
  syncInputs(); refresh();
  const next = { title: 'link', link: 'date', date: 'description', description: 'image' }[W.mode];
  if (next) setMode(next);
}

function shiftCand(d) {
  if (!W.cands.length) { toast('Najpierw kliknij w podglądzie jakiś wpis (tryb „1. Wpis”).'); return; }
  W.candIdx = Math.min(W.cands.length - 1, Math.max(0, W.candIdx + d));
  W.feed.item = W.cands[W.candIdx].sel; syncInputs(); refresh();
}

function refresh() {
  const f = W.feed;
  const box = document.getElementById('w-items');
  const cnt = document.getElementById('w-count');
  if (!W.doc) { cnt.textContent = ''; return; }
  W.doc.querySelectorAll('.rk-item,.rk-field,.rk-first').forEach((e) => e.classList.remove('rk-item', 'rk-field', 'rk-first'));
  if (!f.item) { cnt.textContent = ''; box.innerHTML = '<p class="small muted">Wskaż wpis: kliknij w podglądzie tytuł pierwszego artykułu na liście.</p>'; return; }
  const items = selectAll(W.doc, f.item, f.type).filter((n) => n.nodeType === 1);
  cnt.textContent = `${items.length} szt.`;
  items.forEach((it, i) => it.classList.add('rk-item', ...(i === 0 ? ['rk-first'] : [])));
  const data = items.map((it) => {
    const o = {}; FIELDS.forEach(([k]) => (o[k] = fieldValue(it, f.fields?.[k], f.type, k, W.base)));
    return o;
  }).filter((o) => o.title || o.link);
  items.slice(0, 3).forEach((it) => FIELDS.forEach(([k]) => {
    const sp = f.fields?.[k]; if (!sp?.sel) return;
    const n = selectAll(it, sp.sel, f.type)[0]; if (n && n.nodeType === 1) n.classList.add('rk-field');
  }));
  const pass = data.filter((o) => passesFilters(o, f)).length;
  document.getElementById('w-pcount').textContent = `· ${pass} z ${data.length}${pass !== data.length ? ' po filtrach' : ''}`;
  box.innerHTML = data.length ? data.slice(0, 40).map((o) => `<div class="pi ${passesFilters(o, f) ? '' : 'filtered'}">
      <b>${esc(o.title || '(bez tytułu)')}</b>
      ${o.date ? `<div class="meta">📅 ${esc(o.date)}</div>` : ''}
      ${o.description ? `<div>${esc(o.description.slice(0, 160))}</div>` : ''}
      <div class="meta">${esc(o.link || '— brak linku —')}${o.image ? ' · 🖼' : ''}</div></div>`).join('')
    : '<p class="err-text">Selektor nic nie znajduje.</p>';
}

function readCommon(f) {
  f.name = document.getElementById('w-name').value.trim();
  if (!W.edit) f.id = slug(document.getElementById('w-id').value.trim() || f.name);
  f.max_items = Math.min(100, Math.max(1, +document.getElementById('w-max').value || 30));
  f.interval_min = +document.getElementById('w-int').value;
  const list = (id) => document.getElementById(id).value.split(',').map((s) => s.trim()).filter(Boolean);
  f.include = list('w-inc'); f.exclude = list('w-exc');
}

async function persist(f) {
  const msg = document.getElementById('w-savemsg');
  if (!W.edit && S.cfg.feeds.some((x) => x.id === f.id)) { msg.innerHTML = '<span class="err-text">Kanał o takim identyfikatorze już istnieje – zmień go.</span>'; return; }
  msg.innerHTML = '<span class="spinner"></span> Zapisuję…';
  // usuń puste pola
  if (f.fields) for (const k of Object.keys(f.fields)) if (!f.fields[k].sel && !f.fields[k].attr) delete f.fields[k];
  try {
    await saveConfig((c) => {
      const i = c.feeds.findIndex((x) => x.id === f.id);
      if (i >= 0) c.feeds[i] = f; else c.feeds.push(f);
    }, `${W.edit ? 'Zmień' : 'Dodaj'} kanał ${f.id}`);
    if (f.runner === 'telefon') {
      toast(`Zapisano. Kanał odświeży telefon przy najbliższym uruchomieniu (do godziny): ${feedUrl(f.id)}`, 8000);
    } else {
      await sleep(1500);
      await dispatch('feeds.yml', { only: f.id, force: 'true' });
      toast(`Zapisano. Kanał będzie gotowy za ok. minutę: ${feedUrl(f.id)}`, 6000);
    }
    location.hash = '#/';
    pollStatus();
  } catch (e) { msg.innerHTML = `<span class="err-text">${esc(e.message)}</span>`; }
}

function saveFeed() {
  const f = W.feed;
  f.url = document.getElementById('w-url').value.trim() || f.url;
  f.js = document.getElementById('w-js').checked;
  if (document.getElementById('w-phone').checked) { f.runner = 'telefon'; f.js = false; } else delete f.runner;
  readCommon(f);
  const msg = document.getElementById('w-savemsg');
  if (!/^https?:\/\//.test(f.url || '')) { msg.innerHTML = '<span class="err-text">Brakuje adresu strony.</span>'; return; }
  if (!f.item) { msg.innerHTML = '<span class="err-text">Wskaż, co jest wpisem (selektor „Wpis”).</span>'; return; }
  if (!f.name) { msg.innerHTML = '<span class="err-text">Nadaj kanałowi nazwę.</span>'; return; }
  persist(f);
}

/* ---------- obserwowanie zmian na stronach */
function renderChangesWizard() {
  const f = W.feed;
  $app.innerHTML = `
  <div class="card" style="max-width:820px">
    <h1>${W.edit ? `Edycja: ${esc(f.name)}` : 'Obserwuj zmiany na stronach'}</h1>
    <p class="muted">Kanał sprawdza podane strony i dodaje wpis, gdy pojawi się na nich <b>nowy link</b> (np. nowa aktualność, nowa podstrona)
      albo gdy <b>zmieni się treść</b> (wpis pokazuje, co dodano i co usunięto). Najlepiej podać strony-spisy: aktualności, komunikaty, spis treści.</p>
    <label>Obserwowane strony (każda w osobnej linii)</label>
    <textarea id="c-urls" style="min-height:160px" placeholder="https://www.gov.pl/web/uzp/aktualnosci">${esc((f.urls || []).join('\n'))}</textarea>
    <label>Zgłaszaj tylko linki zaczynające się od</label>
    <input id="c-prefix" type="url" value="${esc(f.prefix || '')}" placeholder="np. https://www.gov.pl/web/uzp/ (puste = wszystkie)">
    <p class="small muted">Dzięki temu nie trafią do kanału linki do innych serwisów, menu portalu itp.</p>
    <label>Część strony do porównywania (selektor CSS)</label>
    <input id="c-content" type="text" value="${esc(f.content || 'main')}" placeholder="main">
    <p class="small muted">Domyślnie <code>main</code> – główna treść bez menu i stopki. Gdy strona nie ma &lt;main&gt;, sprawdzana jest cała.</p>
    <label>Nazwa</label><input id="w-name" type="text" value="${esc(f.name)}">
    <label>Identyfikator (adres pliku)</label><input id="w-id" type="text" value="${esc(f.id)}" ${W.edit ? 'disabled' : ''} placeholder="z nazwy">
    <label>Tylko wpisy zawierające (po przecinku)</label><input id="w-inc" type="text" value="${esc((f.include || []).join(', '))}">
    <label>Pomijaj wpisy zawierające</label><input id="w-exc" type="text" value="${esc((f.exclude || []).join(', '))}">
    <div class="grid2">
      <div><label>Maks. wpisów z jednego sprawdzenia</label><input id="w-max" type="number" min="1" max="100" value="${f.max_items || 30}"></div>
      <div><label>Sprawdzaj</label><select id="w-int">${INTERVALS.map(([v, n]) => `<option value="${v}" ${+f.interval_min === v ? 'selected' : ''}>${n}</option>`).join('')}</select></div>
    </div>
    <label class="inline" style="margin-top:10px"><input id="w-phone" type="checkbox" ${f.runner === 'telefon' ? 'checked' : ''}> pobieraj z telefonu</label>
    <p class="small muted">Pierwsze sprawdzenie tylko zapamiętuje stan stron. Wpisy pojawią się od następnej zmiany.</p>
    <div class="actions" style="margin-top:14px"><button class="primary" id="w-save">Zapisz kanał</button><a class="btn" href="#/">Anuluj</a></div>
    <p id="w-savemsg" class="small"></p>
  </div>`;
  document.getElementById('w-name').oninput = (e) => { if (!W.edit && !W.idTouched) document.getElementById('w-id').value = slug(e.target.value); };
  document.getElementById('w-id').oninput = () => (W.idTouched = true);
  document.getElementById('w-save').onclick = () => {
    f.urls = document.getElementById('c-urls').value.split('\n').map((x) => x.trim()).filter(Boolean);
    f.prefix = document.getElementById('c-prefix').value.trim();
    f.content = document.getElementById('c-content').value.trim() || 'main';
    readCommon(f);
    if (document.getElementById('w-phone').checked) f.runner = 'telefon'; else delete f.runner;
    const msg = document.getElementById('w-savemsg');
    if (!f.urls.length || !f.urls.every((u) => /^https?:\/\//.test(u))) { msg.innerHTML = '<span class="err-text">Podaj co najmniej jeden pełny adres strony.</span>'; return; }
    if (f.urls.length > 60) { msg.innerHTML = '<span class="err-text">Maksymalnie 60 stron w jednym kanale.</span>'; return; }
    if (!f.name) { msg.innerHTML = '<span class="err-text">Nadaj kanałowi nazwę.</span>'; return; }
    f.source = 'zmiany'; f.url = f.urls[0];
    persist(f);
  };
}

/* ---------- kanał-filtr z istniejących RSS */
function renderRssWizard() {
  const f = W.feed;
  $app.innerHTML = `
  <div class="card" style="max-width:820px">
    <h1>${W.edit ? `Edycja: ${esc(f.name)}` : 'Filtr istniejących kanałów RSS'}</h1>
    <p class="muted">Łączy jeden lub kilka kanałów RSS/Atom w jeden i zostawia tylko wpisy z wybranymi słowami. Przydaje się np. dla kancelarii, które piszą o wielu dziedzinach.</p>
    <label>Adresy kanałów (każdy w osobnej linii)</label>
    <textarea id="r-urls" placeholder="https://kancelaria.pl/feed/">${esc((f.urls || []).join('\n'))}</textarea>
    <label>Nazwa</label><input id="w-name" type="text" value="${esc(f.name)}">
    <label>Identyfikator (adres pliku)</label><input id="w-id" type="text" value="${esc(f.id)}" ${W.edit ? 'disabled' : ''} placeholder="z nazwy">
    <label>Tylko wpisy zawierające (po przecinku)</label><input id="w-inc" type="text" value="${esc((f.include || []).join(', '))}" placeholder="np. zamówie, Pzp, KIO, przetarg">
    <p class="small muted">Wystarczy początek słowa: „zamówie” złapie „zamówienia”, „zamówień”, „zamówieniach”.</p>
    <label>Pomijaj wpisy zawierające</label><input id="w-exc" type="text" value="${esc((f.exclude || []).join(', '))}">
    <div class="grid2">
      <div><label>Maks. wpisów z jednego pobrania</label><input id="w-max" type="number" min="1" max="100" value="${f.max_items || 30}"></div>
      <div><label>Sprawdzaj</label><select id="w-int">${INTERVALS.map(([v, n]) => `<option value="${v}" ${+f.interval_min === v ? 'selected' : ''}>${n}</option>`).join('')}</select></div>
    </div>
    <div class="actions" style="margin-top:14px"><button class="primary" id="w-save">Zapisz kanał</button><a class="btn" href="#/">Anuluj</a></div>
    <p id="w-savemsg" class="small"></p>
  </div>`;
  document.getElementById('w-name').oninput = (e) => { if (!W.edit && !W.idTouched) document.getElementById('w-id').value = slug(e.target.value); };
  document.getElementById('w-id').oninput = () => (W.idTouched = true);
  if (!W.edit && f.name) document.getElementById('w-id').value = slug(f.name);
  document.getElementById('w-save').onclick = () => {
    f.urls = document.getElementById('r-urls').value.split('\n').map((s) => s.trim()).filter(Boolean);
    readCommon(f);
    const msg = document.getElementById('w-savemsg');
    if (!f.urls.length || !f.urls.every((u) => /^https?:\/\//.test(u))) { msg.innerHTML = '<span class="err-text">Podaj co najmniej jeden pełny adres kanału.</span>'; return; }
    if (!f.name) { msg.innerHTML = '<span class="err-text">Nadaj kanałowi nazwę.</span>'; return; }
    f.source = 'rss'; f.url = f.urls[0];
    persist(f);
  };
}

route();
