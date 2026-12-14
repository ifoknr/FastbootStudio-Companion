'use strict';
// Fastboot Studio Companion WebUI. All data comes from bin/fbs through the root manager's
// WebUI bridge (window.ksu: KernelSU, APatch, MMRL and WebUI X all provide it). Opened in a
// plain browser, demo.js stands in for the bridge with a made-up phone.

const MOD = '/data/adb/modules/fastboot_studio_companion';
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const T = (k, ...a) => i18n.t(k, ...a);
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

/* ---------------------------------------------------------------- bridge */

const Bridge = (() => {
  let n = 0;
  const cbName = kind => `fbs_${kind}_${Date.now()}_${n++}`;
  const quote = a => `'${String(a).replace(/'/g, `'\\''`)}'`;

  function emitter() {
    const listeners = {};
    return {
      on(ev, fn) { (listeners[ev] = listeners[ev] || []).push(fn); },
      emit(ev, ...args) { (listeners[ev] || []).forEach(fn => fn(...args)); },
    };
  }

  // One command, whole output at the end.
  function exec(args) {
    return new Promise((resolve, reject) => {
      const cb = cbName('exec');
      window[cb] = (errno, stdout, stderr) => { delete window[cb]; resolve({ errno, stdout, stderr }); };
      try {
        ksu.exec(['sh', MOD + '/bin/fbs', ...args].map(quote).join(' '), '{}', cb);
      } catch (e) {
        delete window[cb];
        reject(e);
      }
    });
  }

  // A long job: onLine gets each stdout line as it arrives; resolves with the exit code.
  // fbs prints one JSON object per line. Some bridges hand over one line per 'data' (without
  // its newline), others any chunk of the output, which can end in the middle of a line: so
  // the text is kept until it ends in a newline, or until what is kept is a whole JSON object
  // (a part of an object never parses), and the rest is handed over at the exit.
  function spawn(args, onLine) {
    return new Promise((resolve, reject) => {
      const cb = cbName('spawn');
      const child = emitter();
      child.stdin = emitter();
      child.stdout = emitter();
      child.stderr = emitter();
      let held = '';
      const whole = t => { try { JSON.parse(t); return true; } catch { return false; } };
      child.stdout.on('data', d => {
        const parts = (held + String(d)).split('\n');
        held = parts.pop();
        parts.forEach(l => l && onLine(l));
        if (held && whole(held)) { onLine(held); held = ''; }
      });
      child.on('exit', code => {
        if (held) onLine(held);
        held = '';
        delete window[cb];
        resolve(code);
      });
      child.on('error', e => { delete window[cb]; reject(e); });
      window[cb] = child;
      try {
        // The bridge joins the arguments with spaces into one shell line, so each is quoted
        // here, as in exec: a backup folder's name can hold a space or shell characters.
        ksu.spawn('sh', JSON.stringify([MOD + '/bin/fbs', ...args].map(quote)), '{}', cb);
      } catch (e) {
        delete window[cb];
        reject(e);
      }
    });
  }

  return { exec, spawn };
})();

async function fbs(...args) {
  const r = await Bridge.exec(args);
  if (r.errno !== 0 && !r.stdout) throw new Error((r.stderr || '').trim() || 'exit ' + r.errno);
  return r.stdout;
}
const fbsJson = async (...args) => JSON.parse(await fbs(...args));

/* ---------------------------------------------------------------- formatting */

// Left-to-right isolate: keeps "340 MiB" or "boot_a, dtbo_a" in order inside Arabic text.
const iso = s => '\u2066' + s + '\u2069';
// First-strong isolate, for a name that may be Arabic or Latin (a module's name): it keeps its
// own direction and does not reorder the sentence around it.
const fsi = s => '\u2068' + s + '\u2069';
const MiB = 1048576, GiB = 1073741824;
function size(bytes) {
  if (bytes == null || isNaN(bytes)) return '–';
  if (bytes >= GiB) return iso(+(bytes / GiB).toFixed(bytes >= 10 * GiB ? 1 : 2) + ' GiB');
  if (bytes >= MiB) return iso(Math.round(bytes / MiB) + ' MiB');
  return iso(Math.max(1, Math.round(bytes / 1024)) + ' KiB');
}
const sectors = s => (s == null ? null : s * 512);
const celsius = (v, scale) => (v == null ? '–' : (v / scale).toFixed(1) + '°C');
// Search rebuilds a long list; wait until the typing pauses. A filter tap calls the render itself.
function afterInput(fn) {
  let t = 0;
  return () => { clearTimeout(t); t = setTimeout(fn, 150); };
}

let toastTimer;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.setAttribute('role', 'status');
  t.hidden = false;
  FX.toastIn(t);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => FX.toastOut(t, () => { t.hidden = true; }), 3200);
}

async function copy(text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.append(ta);
    ta.select();
    try { document.execCommand('copy'); } catch { /* the text stays selected for a manual copy */ }
    ta.remove();
  }
  toast(T('copied'));
}

// A bottom sheet. buttons: [{label, kind, onClick}]; a button without onClick just closes.
// kind: 'ghost' (the default when there is no kind), '' for the main button, or 'danger'.
// While it is open the page behind is inert: Tab stays in the sheet and a screen reader reads
// only the sheet. A sheet asked for while another one is busy (a delete running) waits its turn.
const sheetQueue = [];
function sheet(title, bodyHtml, buttons) {
  if (sheetBusy) { sheetQueue.push([title, bodyHtml, buttons]); return; }
  $('#sheetTitle').textContent = title;
  $('#sheetBody').innerHTML = bodyHtml;
  const row = $('#sheetBtns');
  row.className = 'row2' + (buttons.length === 1 ? ' one' : '');
  row.innerHTML = '';
  buttons.forEach(b => {
    const el = document.createElement('button');
    el.className = ('btn ' + ('kind' in b ? b.kind : 'ghost')).trim();
    el.textContent = b.label;
    el.onclick = () => { if (b.onClick) b.onClick(); else closeSheet(); };
    row.append(el);
  });
  const el = $('#sheet');
  el.getAnimations({ subtree: true }).forEach(a => a.cancel());
  if (!sheetOpener && !el.contains(document.activeElement)) sheetOpener = document.activeElement;
  sheetOpen++;
  el.hidden = false;
  setInert(true);
  FX.sheetIn(el);
  row.lastElementChild?.focus();
}
function setInert(on) {
  $$('body > header, body > main, body > nav').forEach(x => { x.inert = on; if (on) x.setAttribute('aria-hidden', 'true'); else x.removeAttribute('aria-hidden'); });
}
// The sheet slides away; a sheet opened meanwhile stays open. Closing gives the focus back to
// what opened the sheet, so a keyboard or a screen reader carries on from there.
let sheetOpen = 0, sheetOpener = null;
// focusTo: where the focus goes instead (the opener may be gone, as after a delete).
function closeSheet(focusTo) {
  const el = $('#sheet');
  if (el.hidden) return;
  const mine = sheetOpen;
  FX.sheetOut(el, () => { if (mine === sheetOpen) el.hidden = true; });
  setInert(false);
  const to = focusTo && focusTo.isConnected ? focusTo : sheetOpener;
  sheetOpener = null;
  if (sheetQueue.length) { sheet(...sheetQueue.shift()); sheetOpener = to; return; }
  if (to && to.isConnected) to.focus();
}
// While a sheet's action runs (sheetBusy), the backdrop and Escape do not close it.
let sheetBusy = false;
$('#sheet').addEventListener('click', e => { if (e.target.id === 'sheet' && !sheetBusy) closeSheet(); });
document.addEventListener('keydown', e => {
  if ($('#sheet').hidden) return;
  if (e.key === 'Escape' && !sheetBusy) closeSheet();
  // Tab goes round inside the sheet (inert keeps it there too; this is for older WebViews).
  if (e.key === 'Tab') {
    const f = $$('#sheet button:not([disabled]), #sheet [tabindex="0"], #sheet a[href], #sheet input:not([disabled])').filter(x => x.offsetParent !== null);
    if (!f.length) return;
    const i = f.indexOf(document.activeElement);
    if (e.shiftKey && i <= 0) { e.preventDefault(); f[f.length - 1].focus(); }
    else if (!e.shiftKey && (i === -1 || i === f.length - 1)) { e.preventDefault(); f[0].focus(); }
  }
});

/* ---------------------------------------------------------------- state and tabs */

const S = { info: null, parts: null, view: 'device' };

const VIEWS = ['device', 'parts', 'mods', 'log', 'backup', 'tools'];
function show(view) {
  const from = VIEWS.indexOf(S.view), to = VIEWS.indexOf(view);
  const moved = view !== S.view;
  S.view = view;
  $$('.nav button').forEach(b => {
    b.setAttribute('aria-selected', String(b.dataset.v === view));
    b.tabIndex = b.dataset.v === view ? 0 : -1;
  });
  // Liquid Tabs: going forward the leading edge moves first, going back the other one.
  const nav = $('.nav');
  nav.toggleAttribute('data-back', to < from);
  nav.style.setProperty('--i', Math.max(0, to));
  $$('.view').forEach(v => { v.hidden = v.id !== 'v-' + view; });
  if (moved) FX.page($('#v-' + view), to > from ? 1 : -1);
  if (view === 'log') Log.kick();
  if (view === 'device') Cpu.kick();
  if (view === 'mods' && !Mods.data) loadMods();
  window.scrollTo(0, 0);
}
$$('.nav button').forEach(b => b.addEventListener('click', () => show(b.dataset.v)));
// A tablist: the arrows move between the tabs (and open them), Home and End go to the ends.
// Left and right follow the reading direction; up and down work too, for the side rail.
$('.nav').addEventListener('keydown', e => {
  const tabs = $$('.nav button');
  const i = tabs.indexOf(document.activeElement);
  if (i < 0) return;
  const rtl = document.documentElement.dir === 'rtl';
  const step = { ArrowRight: rtl ? -1 : 1, ArrowLeft: rtl ? 1 : -1, ArrowDown: 1, ArrowUp: -1 }[e.key];
  let to = step ? (i + step + tabs.length) % tabs.length : e.key === 'Home' ? 0 : e.key === 'End' ? tabs.length - 1 : -1;
  if (to < 0) return;
  e.preventDefault();
  tabs[to].focus();
  show(tabs[to].dataset.v);
});
$$('.nav button').forEach(b => { b.tabIndex = b.getAttribute('aria-selected') === 'true' ? 0 : -1; });

/* ---------------------------------------------------------------- device */

function kv(el, rows) {
  el.innerHTML = rows.filter(Boolean).map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v ?? '–')}</dd>`).join('');
}

function renderDevice() {
  const i = S.info;
  const name = i.model && i.brand && !i.model.toLowerCase().startsWith(i.brand.toLowerCase()) ? `${i.brand} ${i.model}` : i.model || i.brand;
  // "slot" stays as it is in both languages: this line is the phone's own Latin names.
  // No break inside "slot _a": a narrow Arabic screen put "_a" alone on the next line.
  $('#whoLine').textContent = [name, i.platform, i.slot ? 'slot\u00a0' + i.slot : ''].filter(Boolean).join(' · ');
  const root = $('#rootChip');
  root.textContent = i.root;
  root.hidden = !i.root || i.root === 'unknown';
  $('#betaChip').hidden = i.channel !== 'beta';

  const vb = (i.boot.vbstate || '').toLowerCase();
  const avb = $('#avbChip');
  avb.textContent = vb ? 'AVB ' + vb : 'AVB ?';
  avb.className = 'chip ' + (vb === 'green' ? '' : vb === 'orange' ? 'warn' : vb ? 'danger' : 'mute');
  // Not known stays "?": showing "locked" would be a guess.
  const unlocked = i.boot.device_state ? i.boot.device_state === 'unlocked' : typeof i.boot.locked === 'boolean' ? !i.boot.locked : null;
  kv($('#bootKv'), [
    [T('boot.bootloader'), unlocked === null ? '?' : unlocked ? T('boot.unlocked') : T('boot.locked')],
    ['SELinux', i.selinux],
    i.root && i.root !== 'unknown' && [T('boot.root'), i.root + (i.root_also ? ' · ' + T('boot.rootAlso', i.root_also) : '')],
    [T('boot.slot'), i.slot || T('boot.none')],
    // A/B and A-only are the names everyone uses for the two layouts, in any language.
    [T('boot.layout'), [i.slot ? 'A/B' : 'A-only', T(i.dynamic ? 'boot.dynamic' : 'boot.static')].join(' · ')],
    [T('boot.treble'), i.treble ? [T('yes'), i.vndk && 'VNDK ' + i.vndk, i.arch].filter(Boolean).join(' · ') : T('no')],
  ]);
  $('#spoofNote').hidden = !i.boot.spoofed;
  // The bootloader's word is shown as it is; when it does not fit with root, a line says so.
  const odd = $('#oddNote');
  odd.hidden = !i.boot.root_contradicts;
  if (i.boot.root_contradicts) {
    odd.textContent = T('boot.odd', T(i.boot.bootloader_word === 'locked' ? 'boot.locked' : 'boot.green'));
  }

  $('#kmiChip').hidden = !i.kmi;
  kv($('#kernelKv'), [
    [T('kernel.version'), i.kernel],
    ['KMI', i.kmi || T('kernel.nokmi')],
    [T('kernel.patch'), i.patch],
    [T('kernel.android'), i.android && `${i.android} (SDK ${i.sdk})`],
    [T('kernel.build'), i.build],
  ]);

  const stats = [];
  const b = i.battery;
  if (b.health != null) {
    const cls = b.health >= 80 ? 'good' : b.health >= 60 ? 'warn' : 'bad';
    stats.push(dial(T('stat.battery'), b.health, T('dial.health'), T('stat.cycles', b.cycles ?? '–', iso(celsius(b.temp_dc, 10))), cls));
  } else if (b.level != null) {
    stats.push(dial(T('stat.battery'), b.level, T('dial.charge'), T('stat.level', b.level), ''));
  }
  const st = i.storage;
  if (st) {
    const life = Math.max(parseInt(st.life_a, 16) || 0, parseInt(st.life_b, 16) || 0);
    const eol = parseInt(st.eol, 16) || 0;
    if (life) {
      const used = life >= 11 ? T('stat.exceeded') : `${(life - 1) * 10}–${life * 10}%`;
      const cls = life >= 9 || eol >= 3 ? 'bad' : life >= 6 || eol === 2 ? 'warn' : '';
      const note = (eol ? T('stat.eol.' + Math.min(eol, 3)) + ' · ' : '') + T('stat.life', iso(st.life_a || '?'));
      stats.push(stat(T('stat.storage', st.type === 'emmc' ? 'eMMC' : 'UFS'), used, note, Math.min(life, 10) * 10, cls));
    }
  }
  // Memory is live in the CPU card below.
  $('#stats').innerHTML = stats.join('');
  $('#stats').style.gridTemplateColumns = stats.length === 1 ? '1fr' : '';
  // The ring fills from empty once it is on screen.
  requestAnimationFrame(() => requestAnimationFrame(() => $$('#stats .dialw').forEach(w => {
    const v = Number(w.dataset.v), L = Number(w.dataset.l);
    w.querySelector('.arc').style.strokeDashoffset = (L * (1 - v / 100)).toFixed(1);
    w.querySelector('.kn').style.transform = `rotate(${(270 * v / 100).toFixed(1)}deg)`;
    if (!w.dataset.done) { w.dataset.done = '1'; FX.countTo(w.querySelector('.mid b i'), v); }
  })));
}

// Range Dial: a 270 degree ring, the knob riding the end of the arc.
function dial(label, pct, inner, note, cls) {
  const v = Math.max(0, Math.min(100, Math.round(pct)));
  const L = (2 * Math.PI * 52 * 0.75).toFixed(1);
  return `<div class="stat dial ${cls}" role="meter" aria-label="${esc(label)}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${v}" aria-valuetext="${v}%">` +
    `<span class="l">${esc(label)}</span><div class="dialw" data-v="${v}" data-l="${L}"><svg viewBox="0 0 128 128" aria-hidden="true">` +
    `<circle class="trk" cx="64" cy="64" r="52" fill="none" stroke-width="10" stroke-linecap="round" stroke-dasharray="${L} 999"/>` +
    `<circle class="arc" cx="64" cy="64" r="52" fill="none" stroke-width="10" stroke-linecap="round" stroke-dasharray="${L} 999" stroke-dashoffset="${L}"/>` +
    `<g class="kn"><circle cx="116" cy="64" r="9" stroke-width="4"/></g></svg>` +
    `<span class="mid"><b><i style="font-style:normal">${v}</i><small>%</small></b><span>${esc(inner)}</span></span></div>` +
    `<span class="n">${esc(note)}</span></div>`;
}

// Ghosty in an empty or waiting state: one picture per theme.
function ghost(kind, text) {
  return `<div class="ghost"><img class="gimg-d" src="ghosty/${kind}-dark.webp" alt="" width="112" height="112">` +
    `<img class="gimg-l" src="ghosty/${kind}-light.webp" alt="" width="112" height="112">` +
    (text ? `<p class="note">${esc(text)}</p>` : '') + '</div>';
}

function stat(label, value, note, pct, cls) {
  return `<div class="stat ${cls}"><span class="l">${esc(label)}</span><span class="v">${esc(value)}</span>` +
    `<span class="n">${esc(note)}</span><div class="meter"><i style="width:${Math.max(0, Math.min(100, pct)).toFixed(0)}%"></i></div></div>`;
}

// The device as a few lines of text, for a message or a bug report. English on purpose (it is
// read by whoever helps), and no serial number: fbs info does not carry one.
function factsText() {
  const i = S.info;
  const state = i.boot.device_state || (typeof i.boot.locked === 'boolean' ? (i.boot.locked ? 'locked' : 'unlocked') : '?');
  return [
    `Fastboot Studio Companion v${i.fbs}`,
    `Device: ${[i.brand, i.model].filter(Boolean).join(' ')} (${i.device || '?'})`,
    `Android: ${i.android || '?'} (SDK ${i.sdk || '?'}) · patch ${i.patch || '?'}`,
    `Build: ${i.build || '?'}`,
    `Chip: ${[i.platform, i.soc, i.arch].filter(Boolean).join(' · ')}`,
    `Kernel: ${i.kernel || '?'}`,
    i.kmi && `KMI: ${i.kmi}`,
    `Slot: ${i.slot || 'none'} · ${i.slot ? 'A/B' : 'A-only'} · ${i.dynamic ? 'dynamic' : 'static'}`,
    `Bootloader: ${state} · AVB ${i.boot.vbstate || '?'}${i.boot.spoofed ? ' (properties say otherwise)' : ''}`,
    `SELinux: ${i.selinux || '?'}`,
    `Root: ${i.root || '?'}${i.root_also ? ' (files of ' + i.root_also + ' are also there)' : ''}`,
    i.boot.root_contradicts && `Note: the bootloader reports ${i.boot.bootloader_word || 'green'}, yet root is present`,
  ].filter(Boolean).join('\n');
}
$('#factsCopy').onclick = () => { if (S.info) copy(factsText()); };

/* The black box: the previous boot's kernel log from pstore. */
const PANIC = /Kernel panic|Internal error: Oops|\bOops\b|BUG: |Unable to handle kernel|hard LOCKUP|watchdog bite|Fatal exception|SError/i;

async function loadBlackBox() {
  const out = await fbs('last', '200');
  const lines = out.split('\n');
  const reason = (lines.find(l => l.startsWith('#reason=')) || '').slice(8);
  const source = (lines.find(l => l.startsWith('#source=')) || '').slice(8);
  const body = lines.filter(l => !l.startsWith('#') && l !== '');
  const hit = body.findIndex(l => PANIC.test(l));
  const bad = hit >= 0 || /panic|watchdog|oops|hw_reset|thermal/i.test(reason) || /dmesg-ramoops/.test(source);
  const box = $('#blackbox');
  const showLog = () => sheet(`${T('bb.sheet')} · ${reason || '?'}`,
    `<p class="note ltr">${esc(source || '')}</p><pre class="code wrap">${body.map(l => PANIC.test(l) ? `<span class="hit">${esc(l)}</span>` : esc(l)).join('\n')}</pre>`,
    [{ label: T('copy'), onClick: () => copy(body.join('\n')) }, { label: T('close'), kind: '' }]);

  if (!source) {
    box.innerHTML = `<div class="card calm"><span class="dot" style="background:var(--faint)"></span><span class="note" style="margin:0">${esc(T('bb.none'))}${reason ? ' · ' + esc(reason) : ''}</span></div>`;
    return;
  }
  if (bad) {
    box.innerHTML = `<div class="card alert"><h3><span style="color:var(--danger)">${esc(T('bb.title'))}</span><span class="chip danger ltr">${esc(reason || '?')}</span></h3>` +
      (hit >= 0 ? `<pre class="code wrap">${body.slice(Math.max(0, hit - 2), hit + 4).map(l => PANIC.test(l) ? `<span class="hit">${esc(l)}</span>` : esc(l)).join('\n')}</pre>` : '') +
      `<button class="btn ghost" id="bbShow" style="margin-top:10px">${esc(T('bb.show'))}</button></div>`;
  } else {
    box.innerHTML = `<div class="card calm"><span class="dot"></span><div style="flex:1;min-width:0"><div style="font-size:13px">${esc(T('bb.ok'))}</div>` +
      `<div class="note ltr" style="margin:0">${esc(reason || '?')}</div></div><button class="btn-s" id="bbShow">${esc(T('bb.show'))}</button></div>`;
  }
  $('#bbShow').onclick = showLog;
}

/* Live clocks, temperature and memory, once a second while the Device tab is open. */
const Cpu = {
  timer: null,
  busy: false,
  kick() { if (!this.timer && !this.busy) this.tick(); },
  async tick() {
    this.timer = null;
    if (S.view !== 'device' || document.hidden) return;
    this.busy = true;
    try {
      const c = await fbsJson('cpu');
      const cores = $('#cores');
      if (cores.children.length !== c.cores.length) {
        cores.style.setProperty('--n', c.cores.length);
        const top = Math.max(...c.cores.map(x => x.max || 0));
        cores.innerHTML = c.cores.map((x, n) => `<div class="core${x.max && x.max >= top && c.cores.some(y => y.max < top) ? ' big' : ''}"><div class="bar"></div><span>${n}</span></div>`).join('');
      }
      const top = Math.max(...c.cores.map(x => x.max || 0)) || 1;
      c.cores.forEach((x, n) => {
        const bar = cores.children[n].firstElementChild;
        bar.style.height = x.cur ? Math.max(4, (x.cur / top) * 100).toFixed(0) + '%' : '0';
        cores.children[n].title = x.cur ? Math.round(x.cur / 1000) + ' MHz' : T('cpu.offline');
      });
      $('#cpuTemp').textContent = c.cpu_temp == null ? '–' : celsius(c.cpu_temp, c.cpu_temp > 1000 ? 1000 : 1);
      // RAM and swap are left as they are: the names of the two things, not words.
      if (c.mem_total_kb) {
        $('#memLine').textContent = `RAM ${size((c.mem_total_kb - c.mem_avail_kb) * 1024)} / ${size(c.mem_total_kb * 1024)}`;
      }
      $('#swapLine').textContent = c.swap_used_kb ? `swap ${size(c.swap_used_kb * 1024)}` : '';
    } catch { /* one missed second is fine */ }
    this.busy = false;
    this.timer = setTimeout(() => this.tick(), 1000);
  },
};

/* ---------------------------------------------------------------- partitions */

const Parts = { f: 'all', q: '' };

function renderParts() {
  const p = S.parts;
  const rows = $('#partRows');
  if (!p || !p.dir) {
    rows.innerHTML = `<tr><td class="note">${esc(T('parts.none'))}</td></tr>`;
    $('#partCount').textContent = '';
    return;
  }
  const q = Parts.q.toLowerCase();
  const list = p.parts.filter(x =>
    (Parts.f === 'all' || x.cat === Parts.f || (Parts.f === 'other' && !['critical', 'boot'].includes(x.cat))) &&
    (!q || x.name.toLowerCase().includes(q)));
  rows.innerHTML = list.map(x => {
    const tag = { critical: ['warn', T('cat.critical')], boot: ['info', T('cat.boot')], super: ['', 'super'], never: ['danger', T('cat.never')] }[x.cat] ||
      // Maybe a whole disk, not a partition: listed, and left out of the backup sets.
      (x.sure === false ? ['mute', T('cat.unsure')] : null);
    return `<tr><td><div class="pn">${esc(x.name)}</div><div class="pd">${esc(x.dev)}</div></td>` +
      `<td class="pt">${tag ? `<span class="chip ${tag[0]}">${esc(tag[1])}</span>` : ''}</td><td class="ps">${size(sectors(x.sectors))}</td></tr>`;
  }).join('');
  $('#partCount').textContent = T('parts.count', list.length, p.parts.length, iso(p.dir));
}

const renderPartsLater = afterInput(renderParts);
$('#partQ').addEventListener('input', e => { Parts.q = e.target.value.trim(); renderPartsLater(); });
$$('#partF .fbtn').forEach(b => b.addEventListener('click', () => {
  Parts.f = b.dataset.f;
  $$('#partF .fbtn').forEach(x => x.setAttribute('aria-pressed', String(x === b)));
  renderParts();
}));

const SUPER_COLORS = ['#7BE3C8', '#3FA58C', '#FFC46B', '#8FB3C2', '#FF8A8A', '#8EE6A8', '#C9CDD2', '#5E8F86'];

function renderSuper(s) {
  let total = 0, list = [];
  if (s.source === 'lpdump') {
    total = Number(s.lp?.block_devices?.[0]?.size || 0);
    list = (s.lp?.partitions || []).map(x => ({ name: x.name, bytes: Number(x.size || 0) }));
  } else {
    total = sectors(s.super_sectors) || 0;
    list = (s.parts || []).map(x => ({ name: x.name, bytes: sectors(x.sectors) || 0 }));
  }
  if (!total && !list.length) return;
  const slot = S.info?.slot || '';
  const mine = list.filter(x => x.bytes > 0 && (!slot || !/_[ab]$/.test(x.name) || x.name.endsWith(slot))).sort((a, b) => b.bytes - a.bytes);
  const other = list.filter(x => x.bytes > 0 && !mine.includes(x)).reduce((a, x) => a + x.bytes, 0);
  const used = mine.reduce((a, x) => a + x.bytes, 0) + other;
  const segs = mine.map((x, n) => ({ ...x, c: SUPER_COLORS[n % SUPER_COLORS.length] }));
  if (other) segs.push({ name: T('super.other'), bytes: other, c: 'var(--line)' });
  $('#superBar').innerHTML = total ? segs.map(x => `<i title="${esc(x.name)}" style="width:${(x.bytes / total * 100).toFixed(2)}%;background:${x.c}"></i>`).join('') : '';
  $('#superLegend').innerHTML = segs.map(x => `<div><b style="--c:${x.c}">${esc(x.name)}</b><span>${size(x.bytes)}</span></div>`).join('');
  $('#superFree').textContent = total ? T('super.free', size(Math.max(0, total - used))) + ' / ' + size(total) : '';
  $('#superNote').textContent = s.source === 'lpdump' ? T('super.lpdump') : T('super.mapper');
  $('#superCard').hidden = false;
}

/* ---------------------------------------------------------------- logs */

const AVC = /avc:\s+denied\s+\{([^}]+)\}.*?scontext=(\S+).*?tcontext=(\S+).*?tclass=(\S+)/;

function avcOf(line) {
  const m = line.match(AVC);
  if (!m) return null;
  const type = ctx => ctx.split(':')[2] || ctx;
  return { s: type(m[2]), t: type(m[3]), c: m[4], perms: m[1].trim().split(/\s+/), permissive: /permissive=1/.test(line) };
}
const permSet = p => (p.length > 1 ? `{ ${p.join(' ')} }` : p[0]);
const ruleOf = a => `allow ${a.s} ${a.t} ${a.c} ${permSet(a.perms)}`;
const teOf = a => `allow ${a.s} ${a.t}:${a.c} ${permSet(a.perms)};`;

const LEVEL_APP = /^\d\d-\d\d \d\d:\d\d:\d\d\.\d+\s+\d+\s+\d+\s+([VDIWEF])\s/;
function classify(src, text) {
  if (/avc:\s+denied/.test(text)) return 's';
  if (src === 'app') {
    const m = text.match(LEVEL_APP);
    return m ? (m[1] === 'E' || m[1] === 'F' ? 'e' : m[1] === 'W' ? 'w' : '') : '';
  }
  if (/panic|oops|BUG:|\berror\b|\bfail(ed|ure)?\b|fatal|segfault/i.test(text)) return 'e';
  if (/\bwarn(ing)?\b|throttl|lowmemorykiller|\bkill(ed|ing)?\b|timeout|denied/i.test(text)) return 'w';
  return '';
}

// Where the new batch continues after the stored tail. -1 means the tail is gone (a gap).
// The longest suffix of the tail wins, then the rightmost copy of it, so one repeated line
// does not swallow its neighbors, and a batch that only still holds the last line still joins.
function logOverlap(win, batch) {
  const w = win.length;
  for (let n = w; n > 0; n--) {
    const off = w - n;
    for (let i = batch.length - n; i >= 0; i--) {
      let same = true;
      for (let j = 0; j < n; j++) if (batch[i + j] !== win[off + j]) { same = false; break; }
      if (same) return i + n;
    }
  }
  return batch.length && w ? -1 : 0;
}

const Log = {
  src: 'kernel',
  lines: { kernel: [], app: [] },
  lvl: 'all',
  q: '',
  paused: false,
  timer: null,
  busy: false,
  delay: 1000,
  gen: 0,
  MAX: 3000,

  kick() {
    this.render();
    if (this.busy) return;
    clearTimeout(this.timer);
    this.timer = null;
    this.delay = 1000;
    this.poll();
  },

  match(l) {
    if (l.gap) return this.lvl === 'all' && !this.q;
    return (this.lvl === 'all' || l.c === this.lvl) && (!this.q || l.text.toLowerCase().includes(this.q));
  },
  html(l) {
    if (l.gap) return `<p class="gap">··· ${esc(T('log.gap'))} ···</p>`;
    // A SELinux line opens a sheet, so it is a button for the keyboard and a screen reader too.
    return l.c === 's' ? `<p class="s" role="button" tabindex="0">${esc(l.text)}</p>` : `<p class="${l.c}">${esc(l.text)}</p>`;
  },
  render() {
    const box = $('#logBox');
    const list = this.lines[this.src].filter(l => this.match(l));
    box.innerHTML = list.length ? list.slice(-1500).map(l => this.html(l)).join('') : `<p class="empty">${esc(T('log.empty'))}</p>`;
    box.scrollTop = box.scrollHeight;
    this.updateRules();
  },

  async poll() {
    this.timer = null;
    if (S.view !== 'log' || this.paused || document.hidden) return;
    this.busy = true;
    const src = this.src;
    const gen = this.gen;
    const arr = this.lines[src];
    const tail = arr.length ? arr[arr.length - 1] : null;
    let added = 0;
    let failed = false;
    try {
      let args;
      if (src === 'kernel') args = ['log', 'kernel', '400'];
      else args = ['log', 'app', tail && tail.t ? tail.t : '300'];
      const batch = (await fbs(...args)).split('\n').filter(Boolean);
      const win = [];
      for (let i = arr.length - 1; i >= 0 && win.length < 3; i--) {
        if (!arr[i].gap) win.push(arr[i].text);
      }
      win.reverse();
      const at = logOverlap(win, batch);
      const start = at < 0 ? 0 : at;
      const gap = at < 0;
      const fresh = batch.slice(start).map(text => ({
        text, c: classify(src, text), t: src === 'app' && /^\d\d-\d\d \d\d:/.test(text) ? text.slice(0, 18) : null,
      }));
      if (fresh.length && src === this.src) {
        if (gap) fresh.unshift({ gap: true });
        arr.push(...fresh);
        if (arr.length > this.MAX) arr.splice(0, arr.length - this.MAX);
        this.append(fresh);
        added = fresh.length;
      }
    } catch { failed = true; }
    this.busy = false;
    if (gen !== this.gen || added || failed) this.delay = 1000;
    else this.delay = Math.min(this.delay * 2, 8000);
    this.timer = setTimeout(() => this.poll(), this.delay);
  },

  append(fresh) {
    const box = $('#logBox');
    const atEnd = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
    const shown = fresh.filter(l => this.match(l));
    if (!shown.length) return this.updateRules();
    box.querySelector('.empty')?.remove();
    box.insertAdjacentHTML('beforeend', shown.map(l => this.html(l)).join(''));
    while (box.childElementCount > 1500) box.firstElementChild.remove();
    if (atEnd) box.scrollTop = box.scrollHeight;
    this.updateRules();
  },

  rules() {
    const merged = new Map();
    for (const src of ['kernel', 'app']) {
      for (const l of this.lines[src]) {
        if (l.c !== 's') continue;
        const a = avcOf(l.text);
        if (!a) continue;
        const key = `${a.s} ${a.t} ${a.c}`;
        const m = merged.get(key) || { ...a, perms: [] };
        a.perms.forEach(p => { if (!m.perms.includes(p)) m.perms.push(p); });
        merged.set(key, m);
      }
    }
    return [...merged.values()];
  },
  updateRules() { $('#rulesBtn').textContent = T('log.rules', this.rules().length); },
};

$('#srcKernel').onclick = () => switchSource('kernel');
$('#srcApp').onclick = () => switchSource('app');
function switchSource(src) {
  Log.src = src;
  $('#srcKernel').setAttribute('aria-pressed', String(src === 'kernel'));
  $('#srcApp').setAttribute('aria-pressed', String(src === 'app'));
  Log.render();
  clearTimeout(Log.timer);
  Log.timer = null;
  Log.gen++;
  Log.delay = 1000;
  if (!Log.busy) Log.poll();
}
const renderLogLater = afterInput(() => Log.render());
$('#logQ').addEventListener('input', e => { Log.q = e.target.value.trim().toLowerCase(); renderLogLater(); });
$$('#logF .fbtn[data-l]').forEach(b => b.addEventListener('click', () => {
  Log.lvl = b.dataset.l;
  $$('#logF .fbtn[data-l]').forEach(x => x.setAttribute('aria-pressed', String(x === b)));
  Log.render();
}));
$('#logPause').onclick = e => {
  Log.paused = !Log.paused;
  e.currentTarget.setAttribute('aria-pressed', String(Log.paused));
  e.currentTarget.textContent = T(Log.paused ? 'log.resume' : 'log.pause');
  if (!Log.paused) Log.kick();
};
$('#logBox').addEventListener('click', e => {
  const p = e.target.closest('p.s');
  if (!p) return;
  const a = avcOf(p.textContent);
  if (!a) return;
  sheet(T('avc.title'),
    `<pre class="code wrap">${esc(p.textContent)}</pre>` +
    `<p class="note">${esc(T('avc.rule'))}</p><pre class="code">${esc(ruleOf(a))}</pre>` +
    `<p class="note">${esc(T('avc.te'))}</p><pre class="code">${esc(teOf(a))}</pre>` +
    (a.permissive ? `<p class="note">${esc(T('avc.permissive'))}</p>` : '') +
    `<p class="note warn">${esc(T('avc.warn'))}</p>`,
    [{ label: T('copy'), onClick: () => copy(ruleOf(a)) }, { label: T('close'), kind: '' }]);
});
$('#logBox').addEventListener('keydown', e => {
  if ((e.key === 'Enter' || e.key === ' ') && e.target.matches('p.s')) { e.preventDefault(); e.target.click(); }
});
$('#rulesBtn').onclick = () => {
  const rules = Log.rules();
  const text = rules.map(ruleOf).join('\n');
  sheet(T('avc.all'),
    rules.length ? `<pre class="code">${esc(text)}</pre><p class="note warn">${esc(T('avc.warn'))}</p>` : `<p class="note">${esc(T('avc.none'))}</p>`,
    rules.length ? [{ label: T('copy'), onClick: () => copy(text) }, { label: T('close'), kind: '' }] : [{ label: T('close'), kind: '' }]);
};

/* ---------------------------------------------------------------- backup */

// The same choices fbs makes in backup_run, so the numbers shown match what gets copied.
function backupSet(set) {
  const p = S.parts?.parts || [];
  const slot = S.info?.slot || '';
  return p.filter(x => {
    if (x.cat === 'never' || x.sectors == null) return false;
    // Maybe a whole disk (see part_list): copied only under a name fbs knows.
    if (x.sure === false && x.cat !== 'critical' && x.cat !== 'boot') return false;
    if (set === 'custom') return Custom.picked.has(x.name);
    if (set === 'critical') return x.cat === 'critical';
    if (set === 'boot') return x.cat === 'boot' && (!slot || !/_[ab]$/.test(x.name) || x.name.endsWith(slot));
    return true;
  });
}

function renderSets() {
  const names = l => iso(l.slice(0, 5).map(x => x.name).join(', ') + (l.length > 5 ? '…' : ''));
  const sum = l => T('set.sum', l.length, size(l.reduce((a, x) => a + sectors(x.sectors), 0)));
  const c = backupSet('critical'), b = backupSet('boot'), f = backupSet('full');
  // The count and size go on a line of their own: after a wrapped list of Latin names, an
  // Arabic line put the number at the far end of the names.
  const put = (id, desc, l) => {
    const el = $(id), s = document.createElement('span');
    el.textContent = desc;
    s.className = 'sum';
    s.textContent = sum(l);
    el.append(s);
  };
  put('#setCritical', T('set.desc.critical', names(c)), c);
  put('#setBoot', T('set.desc.boot', names(b), iso(S.info?.slot || '')), b);
  put('#setFull', T('set.desc.full'), f);
  renderCustom();
  renderFree();
}

/* A set picked by hand. The rules are fbs's own (backup_run): userdata is never copied, and a
   link that may be a whole disk only under a name fbs knows; such rows are shown, with the
   reason, and cannot be ticked. The pick is kept between visits. */
const Custom = { picked: new Set(), q: '' };
try { JSON.parse(localStorage.getItem('fbs.custom') || '[]').forEach(n => Custom.picked.add(String(n))); } catch { /* an empty pick */ }
const BIG_PICK = 4 * GiB;
const pickable = x => x.cat !== 'never' && x.sectors != null && !(x.sure === false && x.cat !== 'critical' && x.cat !== 'boot');
const groupOf = x => (x.cat === 'critical' || x.cat === 'boot' ? x.cat : x.cat === 'super' ? 'super' : 'other');
function saveCustom() {
  try { localStorage.setItem('fbs.custom', JSON.stringify([...Custom.picked])); } catch { /* per-session only */ }
}
function customTotals() {
  const all = S.parts?.parts || [];
  // A partition that is gone, or may no longer be picked, leaves the pick.
  const ok = new Set(all.filter(pickable).map(x => x.name));
  if (all.length) [...Custom.picked].forEach(n => { if (!ok.has(n)) Custom.picked.delete(n); });
  const chosen = backupSet('custom');
  const bytes = chosen.reduce((a, x) => a + sectors(x.sectors), 0);
  // Nothing picked is 0, not the "1 KiB" the smallest size is rounded up to.
  const total = bytes ? size(bytes) : iso('0 MiB');
  const sum = document.createElement('span');
  $('#setCustom').textContent = T('set.desc.custom');
  sum.className = 'sum';
  sum.textContent = T('custom.sum', chosen.length, total);
  $('#setCustom').append(sum);
  $('#customCard').hidden = $('input[name="set"]:checked').value !== 'custom';
  $('#customSum').textContent = T('custom.sum', chosen.length, total);
  const big = $('#customBig');
  big.hidden = bytes < BIG_PICK;
  if (!big.hidden) big.textContent = T('custom.big', size(bytes));
  $$('#customG .fbtn').forEach(b => {
    const g = all.filter(x => pickable(x) && groupOf(x) === b.dataset.g);
    b.disabled = !g.length;
    b.setAttribute('aria-pressed', String(g.length > 0 && g.every(x => Custom.picked.has(x.name))));
  });
  return all;
}
function renderCustom() {
  const all = customTotals();
  const q = Custom.q.toLowerCase();
  const list = all.filter(x => !q || x.name.toLowerCase().includes(q));
  const rows = $('#customRows');
  const top = rows.scrollTop;
  rows.innerHTML = list.length ? list.map(x => {
    const can = pickable(x);
    const why = can ? '' : x.cat === 'never' ? T('custom.never') : x.sectors == null ? '–' : T('cat.unsure');
    const tag = { critical: ['warn', T('cat.critical')], boot: ['info', T('cat.boot')], super: ['', 'super'], never: ['danger', T('cat.never')] }[x.cat];
    return `<label class="crow${can ? '' : ' off'}"><input type="checkbox" value="${esc(x.name)}"${Custom.picked.has(x.name) ? ' checked' : ''}${can ? '' : ' disabled'}>` +
      `<span class="cn"><span class="pn">${esc(x.name)}</span>${why ? `<small>${esc(why)}</small>` : ''}</span>` +
      `${tag ? `<span class="chip ${tag[0]}">${esc(tag[1])}</span>` : ''}<span class="ps">${size(sectors(x.sectors))}</span></label>`;
  }).join('') : `<p class="note">${esc(T('log.empty'))}</p>`;
  rows.scrollTop = top;
}
$('#customRows').addEventListener('change', e => {
  const box = e.target;
  if (!box.matches('input[type="checkbox"]')) return;
  if (box.checked) Custom.picked.add(box.value); else Custom.picked.delete(box.value);
  saveCustom();
  customTotals();
  renderFree();
});
const renderCustomLater = afterInput(renderCustom);
$('#customQ').addEventListener('input', e => { Custom.q = e.target.value.trim(); renderCustomLater(); });
// One tap takes or drops a whole kind. super is not in a kind: it is picked on its own, being
// several GiB.
$$('#customG .fbtn').forEach(b => b.addEventListener('click', () => {
  const g = (S.parts?.parts || []).filter(x => pickable(x) && groupOf(x) === b.dataset.g);
  const allIn = g.every(x => Custom.picked.has(x.name));
  g.forEach(x => { if (allIn) Custom.picked.delete(x.name); else Custom.picked.add(x.name); });
  saveCustom();
  $$('#customRows input').forEach(box => { if (!box.disabled) box.checked = Custom.picked.has(box.value); });
  customTotals();
  renderFree();
}));
$$('input[name="set"]').forEach(r => r.addEventListener('change', renderCustom));

/* Speed and time left for a long job, made so they do not jump: the speed moves slowly
   towards each new sample, and the time is said in round steps. */
function Rate(totalKb) {
  let last = null, speed = 0;
  return {
    feed(doneKb) {
      const now = Date.now();
      if (!last) { last = { t: now, kb: doneKb }; return; }
      if (now - last.t < 800) return;
      const s = (doneKb - last.kb) / ((now - last.t) / 1000);
      if (s >= 0) speed = speed ? speed * 0.7 + s * 0.3 : s;
      last = { t: now, kb: doneKb };
    },
    text(doneKb) {
      if (!speed) return '';
      const left = Math.max(0, totalKb - doneKb) / speed;
      const eta = left < 10 ? T('eta.soon') : left < 90 ? T('eta.sec', Math.ceil(left / 10) * 10) : T('eta.min', Math.ceil(left / 60));
      // "/s" goes inside the isolate with its number, or an Arabic line puts it before it.
      return `${size(speed * 1024).replace('\u2069', '/s\u2069')} · ${eta}`;
    },
  };
}

// Free space next to the button, and a warning before the tap when the chosen set does not
// fit. fbs keeps 256 MiB spare and refuses by itself; this only says so earlier.
const Backups = { items: null, root: '', free: null, known: false };
function renderFree() {
  const el = $('#backupFree');
  if (Backups.free == null) {
    // df gave no answer: said, rather than nothing (fbs goes ahead, and says so again).
    el.textContent = Backups.known ? T('backup.freeUnknown') : '';
    el.className = 'note';
    return;
  }
  const set = $('input[name="set"]:checked').value;
  const needKb = backupSet(set).reduce((a, x) => a + Math.floor(x.sectors / 2), 0);
  const low = S.parts && needKb + 262144 > Backups.free;
  el.textContent = low ? T('err.space', size(needKb * 1024), size(Backups.free * 1024)) : T('backup.free', size(Backups.free * 1024));
  el.className = 'note' + (low ? ' warn' : '');
}
$$('input[name="set"]').forEach(r => r.addEventListener('change', renderFree));

function backupError(ev) {
  if (ev.msg === 'bad-name') return T('err.bad-name', iso(ev.name || '?'));
  if (ev.msg === 'space') return T('err.space', size(ev.need_kb * 1024), size(ev.free_kb * 1024));
  if (ev.msg === 'storage') return T('err.storage', iso('/sdcard/FastbootStudio'));
  const key = 'err.' + ev.msg;
  return T(key) === key ? T('err.generic', iso(ev.msg)) : T(key);
}

let backupRunning = false;
$('#backupGo').onclick = () => {
  if (backupRunning) return;
  const set = $('input[name="set"]:checked').value;
  const l = backupSet(set);
  const bytes = l.reduce((a, x) => a + sectors(x.sectors), 0);
  const names = set === 'custom' ? l.map(x => x.name) : [];
  if (set === 'custom' && !l.length) return toast(T('custom.none'));
  if (set === 'full' || (set === 'custom' && bytes >= BIG_PICK)) {
    sheet(T(set === 'full' ? 'backup.confirm' : 'set.custom'), `<p class="note">${esc(T('backup.confirmBody', l.length, size(bytes), iso('/sdcard/FastbootStudio/Backups')))}</p>`,
      [{ label: T('cancel') }, { label: T('backup.start'), kind: '', onClick: () => { closeSheet(); runBackup(set, names); } }]);
  } else {
    runBackup(set, names);
  }
};

// A long job's lines, one JSON object each.
const parseLine = fn => line => { let ev; try { ev = JSON.parse(line); } catch { return; } fn(ev); };

/* A backup on screen: the progress card, filled from the job's lines. They come from the
   spawn that started it, or, for a backup that was already running when the page opened, from
   fbs status (followJob). end() puts the result up: a backup that lost a partition stays on
   screen, with the names, until it is dismissed. */
function backupView() {
  backupRunning = true;
  const go = $('#backupGo');
  go.disabled = true;
  go.textContent = T('backup.running');
  const rows = $('#progRows');
  rows.innerHTML = '';
  $('#progGhost').innerHTML = ghost('load', T('backup.running'));
  $('#progCard').hidden = false;
  $('#progTitle').textContent = '';
  $('#progCount').textContent = '';
  $('#progBar').style.width = '0';
  $('#progEta').textContent = '';
  $('#progNote').hidden = true;
  $('#progNote').className = 'note warn';
  delete $('#progNote').dataset.hash;
  delete $('#progNote').dataset.warn;
  $('#progResult').hidden = true;
  const cancel = $('#progCancel');
  cancel.hidden = false;
  cancel.disabled = false;
  cancel.textContent = T('job.cancel');
  let plan = null, doneKb = 0, saved = 0, rate = null, finish = null, error = null;
  const failed = [];
  const rowOf = name => rows.querySelector(`[data-n="${CSS.escape(name)}"]`);
  const row = name => rowOf(name)?.querySelector('.st');
  // The big bar goes by bytes, not by how many partitions are done: super alone is most of a
  // full backup.
  const overall = curKb => {
    if (!plan || !plan.kb) return;
    $('#progBar').style.width = Math.min(100, ((doneKb + curKb) / plan.kb) * 100).toFixed(1) + '%';
    rate.feed(doneKb + curKb);
    $('#progEta').textContent = rate.text(doneKb + curKb);
  };
  function onEvent(ev) {
    if (ev.event === 'error') {
      error = ev;
    } else if (ev.event === 'warn') {
      const n = $('#progNote');
      delete n.dataset.hash;
      n.dataset.warn = '1';
      n.className = 'note warn';
      n.textContent = T('warn.' + ev.msg) === 'warn.' + ev.msg ? ev.msg : T('warn.' + ev.msg);
      n.hidden = false;
    } else if (ev.event === 'plan') {
      plan = ev;
      rate = Rate(ev.kb);
      rate.feed(0);
      $('#progTitle').textContent = ev.folder;
      $('#progCount').textContent = `0 / ${ev.count}`;
    } else if (ev.event === 'start') {
      if (rowOf(ev.name)) return;
      rows.insertAdjacentHTML('afterbegin', `<div class="prow run" data-n="${esc(ev.name)}"><span class="pn">${esc(ev.name)}.img</span><span class="st">${size(ev.kb * 1024)}…</span><div class="meter"><i></i></div></div>`);
      ev.kb && (row(ev.name).dataset.kb = ev.kb);
    } else if (ev.event === 'progress') {
      const r = rowOf(ev.name);
      if (r && r.classList.contains('run')) {
        const b = Number(ev.bytes), of = Number(ev.of) || 0;
        r.dataset.p = '1';
        r.querySelector('.meter i').style.width = (of ? Math.min(100, (b / of) * 100) : 0).toFixed(1) + '%';
        r.querySelector('.st').textContent = `${size(b)} / ${size(of)}`;
        overall(b / 1024);
      }
    } else if (ev.event === 'hash') {
      const r = rowOf(ev.name);
      if (r) {
        r.classList.add('hash');
        r.querySelector('.meter i').style.width = '100%';
        r.querySelector('.st').textContent = T('backup.hashing');
        r.querySelector('.st').classList.add('txt');
        overall(Number(r.querySelector('.st').dataset.kb || 0));
      }
      const n = $('#progNote');
      if (!n.dataset.warn) {
        n.className = 'note';
        n.textContent = T('backup.hashNote');
        n.hidden = false;
        n.dataset.hash = '1';
      }
    } else if (ev.event === 'done' || ev.event === 'fail') {
      const st = row(ev.name);
      if (st) {
        rowOf(ev.name).classList.remove('run', 'hash');
        doneKb += Number(st.dataset.kb || 0);
        st.textContent = ev.event === 'done' ? '✓ ' + size(Number(ev.bytes)) : '✗';
        st.className = 'st ' + (ev.event === 'done' ? 'ok' : 'bad');
        if (ev.event === 'fail') { st.title = ev.msg; st.setAttribute('aria-label', '✗ ' + ev.msg); }
      }
      if (ev.event === 'done') saved++; else failed.push(ev.name);
      if (plan) {
        $('#progCount').textContent = `${rows.childElementCount} / ${plan.count}`;
        overall(0);
      }
    } else if (ev.event === 'finish') {
      finish = ev;
      $('#progBar').style.width = '100%';
    }
  }
  async function end() {
    backupRunning = false;
    go.disabled = false;
    go.textContent = T('backup.start');
    cancel.hidden = true;
    $('#progGhost').innerHTML = '';
    $('#progEta').textContent = '';
    const note = $('#progNote');
    if (note.dataset.hash && !note.dataset.warn) { note.hidden = true; delete note.dataset.hash; }
    const res = $('#progResult');
    const say = (text, bad) => {
      $('#progResultText').textContent = text;
      res.classList.toggle('bad', !!bad);
      res.setAttribute('role', bad ? 'alert' : 'status');
      res.hidden = false;
    };
    if (finish) {
      const missing = finish.missing || failed;
      if (finish.failed) say(T('backup.incomplete', finish.saved, iso(missing.join(', '))), true);
      else say(T('backup.done', finish.saved), false);
    } else if (error && error.msg === 'cancelled') {
      say(T('backup.cancelled'), false);
    } else {
      // Refused before anything was copied (busy, space, a name): said, and the card goes.
      toast(backupError(error || { msg: 'backup' }));
      $('#progCard').hidden = true;
    }
    if (saved) {
      await loadBackups();
      // Read the new backup back and check it, unless that was switched off.
      if (finish && finish.saved && $('#verifyAfter').checked) runVerify(finish.folder);
    }
  }
  return { onEvent, end };
}
$('#progDismiss').onclick = () => {
  $('#progCard').hidden = true;
  $('#backupGo').focus();
};

async function runBackup(set, names = []) {
  const v = backupView();
  try {
    await Bridge.spawn(['backup', set, ...names], parseLine(v.onEvent));
  } catch (e) {
    toast(T('err.generic', e.message || e));
  }
  await v.end();
}

/* A job that was started before this page was opened (the WebUI was closed while a backup
   ran): followed through fbs status, once a second, until it ends. "id" tells it apart from
   a job started later. */
async function followJob(first, onEvent) {
  let seen = 0, last = '';
  const take = st => {
    st.events.forEach(onEvent);
    seen = st.count;
    if (st.running && st.progress) {
      const k = JSON.stringify(st.progress);
      if (k !== last) { last = k; onEvent(st.progress); }
    }
  };
  take(first);
  for (;;) {
    await new Promise(r => setTimeout(r, 1000));
    let st;
    try { st = await fbsJson('status', String(seen)); } catch { continue; }
    if (st.id !== first.id) break;
    take(st);
    if (!st.running) break;
  }
}

// On start: a backup or an archive that is running is shown, and can be followed or stopped.
async function resumeJob() {
  let st;
  try { st = await fbsJson('status'); } catch { return; }
  if (!st || !st.running) return;
  if (st.kind === 'backup' && !backupRunning) {
    const v = backupView();
    await followJob(st, v.onEvent);
    await v.end();
  } else if (st.kind === 'archive') {
    runArchive(st.name, st);
  }
}

/* Stopping a long job. fbs cancel stops it the way a cut-off job is cleaned up: the copy is
   stopped and the unfinished folder or file removed. The job's own lines then end with
   "cancelled". */
function askCancel(kind) {
  sheet(T(kind === 'archive' ? 'job.cancelArchive' : 'job.cancelTitle'), `<p class="note">${esc(T('job.cancelBody'))}</p>`, [
    { label: T('job.keep') },
    { label: T('job.stop'), kind: 'danger', onClick: async () => {
      closeSheet();
      const btn = $('#progCancel');
      if (kind === 'backup') { btn.disabled = true; btn.textContent = T('job.stopping'); }
      try {
        const r = await fbsJson('cancel');
        if (!r.ok && r.msg !== 'none') toast(T('err.generic', iso(r.msg)));
      } catch (e) { toast(T('err.generic', e.message || e)); }
    } },
  ]);
}
$('#progCancel').onclick = () => askCancel('backup');

// What a check found, by backup name: 'running', or { ok, bad, names }. Kept here, not in the
// list's elements, so it is still shown after the list is drawn again (a new backup, a
// language switch).
const Verified = new Map();

async function loadBackups() {
  try {
    const b = await fbsJson('backups');
    Backups.items = b.items;
    Backups.root = b.root;
    Backups.free = typeof b.free_kb === 'number' ? b.free_kb : null;
    Backups.known = true;
    paintBackups();
    renderFree();
  } catch (e) {
    $('#backupList').innerHTML = `<p class="note">${esc(T('err.generic', e.message || e))}</p>`;
  }
}

// An archive being made, by backup name: { pct, text }.
const Archiving = new Map();

// What a backup's line says while a job runs on it, or what it holds.
function itemMeta(x) {
  const v = Verified.get(x.name), ar = Archiving.get(x.name);
  const job = ar || (v && v.running ? v : null);
  const meta = job ? esc(job.text)
    : !v ? esc(T('backup.files', x.files, x.kb == null ? '–' : size(x.kb * 1024)))
      : v.bad ? `<span style="color:var(--danger)">✗ ${esc(T('backup.bad', v.bad))}: ${esc(iso(v.names.join(', ')))}</span>`
        : `<span style="color:var(--ok)">✓ ${esc(T('backup.ok', v.ok))}</span>`;
  // A backup that lost a partition says so whatever else is shown: it is not the whole set.
  const miss = x.missing && x.missing.length ? `<span class="miss">⚠ ${esc(T('backup.missing', iso(x.missing.join(', '))))}</span>` : '';
  return meta + miss;
}

function paintBackups() {
  const list = $('#backupList');
  if (!Backups.items) return;
  $('#backupRoot').textContent = Backups.root;
  if (!Backups.items.length) {
    list.innerHTML = ghost('empty', T('backup.none'));
    return;
  }
  list.innerHTML = Backups.items.map(x => {
    const v = Verified.get(x.name), ar = Archiving.get(x.name);
    const busy = (v && v.running) || ar;
    const job = ar || (v && v.running ? v : null);
    return `<div class="bitem" data-name="${esc(x.name)}"><span class="p">${esc(x.name)}/</span>` +
      `<span class="m">${itemMeta(x)}</span>` +
      (job ? `<div class="meter"><i style="width:${job.pct.toFixed(1)}%"></i></div>` : '') +
      `<div class="bacts"><button class="btn-s" data-act="verify"${x.sums && !busy ? '' : ' disabled'}>${esc(T(v && v.running ? 'backup.verifying' : 'backup.verify'))}</button>` +
      // While its archive is being made, that button stops it.
      (ar ? `<button class="btn-s" data-act="cancel">${esc(T('job.cancel'))}</button>`
        : `<button class="btn-s" data-act="${x.tar ? 'share' : 'archive'}"${busy ? ' disabled' : ''}>${esc(T(x.tar ? 'share.go' : 'archive.go'))}</button>`) +
      `<button class="btn-s danger" data-act="delete"${busy ? ' disabled' : ''}>${esc(T('backup.delete'))}</button></div></div>`;
  }).join('');
}

// While a job runs on one backup, only its own line and meter change: the list is not drawn
// again each second (that would also move a screen reader's place and a pressed button).
function paintJob(name) {
  const el = $(`#backupList .bitem[data-name="${CSS.escape(name)}"]`);
  const x = Backups.items?.find(i => i.name === name);
  const job = Archiving.get(name) || Verified.get(name);
  const meter = el?.querySelector('.meter i');
  if (!el || !x || !job || !meter) return paintBackups();
  el.querySelector('.m').innerHTML = itemMeta(x);
  meter.style.width = (job.pct || 0).toFixed(1) + '%';
}

async function runVerify(name) {
  if (Verified.get(name)?.running) return;
  const state = { running: true, pct: 0, text: T('backup.verifying') };
  Verified.set(name, state);
  paintBackups();
  let result = null, error = '', rate = null, total = 0, doneKb = 0, n = 0, count = 0;
  const bad = [];
  // sha256sum says nothing while it reads, so the bar moves once per file; the time left
  // comes from the files already read.
  const show = () => {
    state.pct = total ? Math.min(100, (doneKb / total) * 100) : 0;
    state.text = [T('backup.checking', iso(`${n} / ${count}`)), rate ? rate.text(doneKb) : ''].filter(Boolean).join(' · ');
    paintJob(name);
  };
  try {
    await Bridge.spawn(['verify', name], parseLine(ev => {
      if (ev.event === 'plan') { total = ev.kb || 0; count = ev.count; rate = Rate(total); rate.feed(0); show(); }
      if (ev.event === 'start') { n++; state.cur = ev.kb || 0; show(); }
      if (ev.event === 'file') {
        if (ev.state !== 'ok') bad.push(ev.name);
        doneKb += state.cur || 0;
        if (rate) rate.feed(doneKb);
        show();
      }
      if (ev.event === 'finish') result = ev;
      if (ev.event === 'error') error = ev.msg;
    }));
  } catch (e) { error = error || String(e.message || e); }
  if (result) {
    Verified.set(name, { ok: result.ok, bad: result.bad, names: bad });
  } else {
    Verified.delete(name);
    toast(backupError({ msg: error || 'verify' }));
  }
  paintBackups();
}

// One .tar of a backup, next to its folder, to send as a single file. attach: the status of
// an archive that was already running when the page opened (followed, not started).
async function runArchive(name, attach) {
  if (Archiving.has(name)) return;
  const state = { pct: 0, text: T('archive.running') };
  Archiving.set(name, state);
  paintBackups();
  let done = null, error = null, rate = null, total = 0;
  const onEvent = ev => {
    if (ev.event === 'plan') { total = ev.kb || 0; rate = Rate(total); rate.feed(0); }
    if (ev.event === 'progress' && total) {
      const kb = Number(ev.bytes) / 1024;
      rate.feed(kb);
      state.pct = Math.min(100, (kb / total) * 100);
      state.text = [`${T('archive.running')} ${iso(`${size(kb * 1024)} / ${size(total * 1024)}`)}`, rate.text(kb)].filter(Boolean).join(' · ');
      paintJob(name);
    }
    if (ev.event === 'finish') done = ev;
    if (ev.event === 'error') error = ev;
  };
  try {
    if (attach) await followJob(attach, onEvent);
    else await Bridge.spawn(['archive', name], parseLine(onEvent));
  } catch (e) { error = error || { msg: String(e.message || e) }; }
  Archiving.delete(name);
  if (done) {
    await loadBackups();
    askShare(done.file, T('archive.done', size((done.kb || 0) * 1024)));
  } else {
    toast(error && error.msg === 'cancelled' ? T('archive.cancelled') : backupError(error || { msg: 'tar' }));
    paintBackups();
  }
}

/* Sharing. fbs opens Android's share sheet only when it has an address for the file that
   another app can read; "ok" means the sheet was asked for, never that something was sent.
   When it cannot, the file's place is shown with a button to copy it. */
function askShare(file, title) {
  sheet(title, `<pre class="code wrap">${esc(file)}</pre>`,
    [{ label: T('close') }, { label: T('share.go'), kind: '', onClick: () => { closeSheet(); shareFile(file); } }]);
}
async function shareFile(file) {
  let r = null;
  try { r = JSON.parse(await fbs('share', file)); } catch { /* shown as not possible below */ }
  if (r && r.ok) return toast(T('share.opened'));
  sheet(T('share.title'), `<p class="note">${esc(T('share.cannot'))}</p><pre class="code wrap">${esc(file)}</pre>`,
    [{ label: T('close') }, { label: T('share.copy'), kind: '', onClick: () => { copy(file); closeSheet(); } }]);
}

$('#backupList').addEventListener('click', e => {
  const btn = e.target.closest('button');
  if (!btn || btn.disabled) return;
  const name = btn.closest('.bitem').dataset.name;
  if (btn.dataset.act === 'delete') return askDelete(name);
  if (btn.dataset.act === 'archive') return runArchive(name);
  if (btn.dataset.act === 'cancel') return askCancel('archive');
  if (btn.dataset.act === 'share') return shareFile(`${Backups.root}/${name}.tar`);
  runVerify(name);
});

$('#verifyAfter').checked = readPref('verifyAfter', ['0', '1']) !== '0';
$('#verifyAfter').addEventListener('change', e => savePref('verifyAfter', e.target.checked ? '1' : '0'));

// How to put a backup back. Words only: nothing here writes to a partition.
$('#restoreHelp').onclick = () => {
  const cmd = 'fastboot flash boot_a boot_a.img';
  sheet(T('restore.title'),
    `<ol class="steps"><li>${esc(T('restore.1'))}</li><li>${esc(T('restore.2'))}</li><li>${esc(T('restore.3'))}</li></ol>` +
    `<pre class="code">${esc(cmd)}</pre><p class="note warn">${esc(T('restore.warn'))}</p>`,
    [{ label: T('copy'), onClick: () => copy(cmd) }, { label: T('close'), kind: '' }]);
};

function askDelete(name) {
  sheet(T('backup.deleteTitle'), `<p class="note">${esc(T('backup.deleteBody', iso(name)))}</p>` + slider(T('slide.delete'), T('slide.deleting'), T('slide.confirm')),
    [{ label: T('cancel') }]);
  slideTo($('#sheetBody .slide'), async () => {
    // The delete has started: Cancel and the backdrop can't close the sheet until it ends.
    sheetBusy = true;
    document.querySelectorAll('#sheetBtns button').forEach(b => { b.disabled = true; });
    // Where the focus goes after: the next backup in the list (or the one before), as the
    // button that opened the sheet goes with its backup.
    const names = (Backups.items || []).map(x => x.name);
    const at = names.indexOf(name);
    const next = names[at + 1] ?? names[at - 1];
    try {
      const r = await fbsJson('delete', name);
      toast(r.ok ? T('backup.deleted') : r.msg === 'busy' ? T('err.busy') : T('err.generic', r.msg));
      if (r.ok) Verified.delete(name);
    } catch (e) {
      toast(T('err.generic', e.message || e));
    }
    await loadBackups();
    sheetBusy = false;
    const to = (next != null && $(`#backupList .bitem[data-name="${CSS.escape(next)}"] button`)) || $('#backupList');
    closeSheet(to);
  });
}

/* Slide to Confirm: the knob commits at 85% of the track; the arrow keys (all four), Enter
   and End work too. A tap on the knob without a slide (what TalkBack's double tap gives, and
   Switch Access) shows a plain button that confirms instead: a second, explicit step. */
function slider(label, done, confirm) {
  return `<div class="slide"><div class="fill" aria-hidden="true"></div><span class="lbl" aria-hidden="true">${esc(label)}</span>` +
    `<button type="button" class="knob" role="slider" aria-label="${esc(label)}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0">` +
    `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h14M13 6l6 6-6 6"/></svg></button>` +
    `<div class="ok" role="status"><svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" style="fill:none;stroke:currentColor;stroke-width:2.4;stroke-linecap:round;stroke-linejoin:round"><path d="M5 12.5l4.5 4.5L19 7"/></svg><span>${esc(done)}</span></div></div>` +
    `<button type="button" class="btn danger slide-confirm" hidden>${esc(confirm)}</button>`;
}
function slideTo(el, onDone) {
  const knob = el.querySelector('.knob');
  const confirm = el.nextElementSibling?.classList.contains('slide-confirm') ? el.nextElementSibling : null;
  let p = 0, drag = null, moved = false;
  const max = () => el.clientWidth - knob.offsetWidth - 8;
  const set = v => {
    p = Math.min(1, Math.max(0, v));
    el.style.setProperty('--x', (p * max()).toFixed(1) + 'px');
    el.style.setProperty('--p', p.toFixed(3));
    knob.setAttribute('aria-valuenow', Math.round(p * 100));
  };
  const commit = () => {
    if (el.classList.contains('done')) return;
    drag = null;
    el.classList.remove('drag');
    el.classList.add('done');
    if (confirm) confirm.hidden = true;
    set(1);
    FX.click();
    onDone();
  };
  const sign = () => (document.documentElement.dir === 'rtl' ? -1 : 1);
  knob.addEventListener('pointerdown', e => {
    if (el.classList.contains('done')) return;
    try { knob.setPointerCapture(e.pointerId); } catch { /* fine without */ }
    drag = { x0: e.clientX, p0: p };
    moved = false;
    el.classList.add('drag');
  });
  knob.addEventListener('pointermove', e => {
    if (!drag) return;
    if (Math.abs(e.clientX - drag.x0) > 6) moved = true;
    const v = drag.p0 + (e.clientX - drag.x0) * sign() / max();
    if (v >= 0.85) commit(); else set(v);
  });
  const up = () => { if (!drag) return; drag = null; el.classList.remove('drag'); set(0); };
  knob.addEventListener('pointerup', up);
  knob.addEventListener('pointercancel', up);
  // A tap, not a slide: the explicit button comes up, and takes the focus.
  knob.addEventListener('click', () => {
    if (el.classList.contains('done') || moved || !confirm) { moved = false; return; }
    confirm.hidden = false;
    confirm.focus();
  });
  if (confirm) confirm.addEventListener('click', commit);
  knob.addEventListener('keydown', e => {
    if (el.classList.contains('done')) return;
    const fw = sign() > 0 ? 'ArrowRight' : 'ArrowLeft', bk = sign() > 0 ? 'ArrowLeft' : 'ArrowRight';
    let v = p;
    if (e.key === fw || e.key === 'ArrowUp' || e.key === 'PageUp') v += 0.25;
    else if (e.key === bk || e.key === 'ArrowDown' || e.key === 'PageDown') v -= 0.25;
    else if (e.key === 'Enter' || e.key === ' ' || e.key === 'End') v = 1;
    else if (e.key === 'Home' || e.key === 'Escape') v = 0;
    else return;
    e.preventDefault();
    if (v >= 0.85) commit(); else set(v);
  });
}

/* ---------------------------------------------------------------- modules */

const Mods = { data: null, busy: false };

async function loadMods() {
  if (Mods.busy) return;
  Mods.busy = true;
  const btn = $('#modsScan');
  btn.disabled = true;
  btn.textContent = T('mods.scanning');
  try {
    Mods.data = await fbsJson('modules', 'fresh');
    renderMods();
  } catch (e) {
    $('#modsSummary').textContent = T('err.generic', e.message || e);
  }
  Mods.busy = false;
  btn.disabled = false;
  btn.textContent = T('mods.scan');
}
$('#modsScan').onclick = loadMods;

function renderMods() {
  const d = Mods.data;
  if (!d) return;
  const byId = Object.fromEntries(d.modules.map(m => [m.id, m]));
  const name = id => (byId[id] && byId[id].name) || id;
  const chips = ids => `<div class="mchips">${ids.map(id => `<span class="chip mute">${esc(name(id))}</span>`).join('')}</div>`;
  const on = d.modules.filter(m => m.enabled && !m.removing).length;
  const n = d.conflicts.length;
  const chip = $('#modsChip');
  chip.textContent = n ? T('mods.found', n) : T('mods.none');
  chip.className = 'chip ' + (n ? 'danger' : '');
  $('#modsSummary').textContent = T('mods.count', d.modules.length, on);

  $('#modsConflicts').innerHTML = d.conflicts.map(c => {
    if (c.kind === 'file') {
      const more = c.count > c.paths.length ? '\n' + T('conflict.more', c.count - c.paths.length) : '';
      return `<div class="card conflict"><h3>${esc(T('conflict.file'))}<span class="chip danger">${c.count}</span></h3>${chips(c.modules)}` +
        `<p class="note">${esc(T('conflict.file.body', c.count))}</p><pre class="paths">${esc(c.paths.join('\n') + more)}</pre></div>`;
    }
    if (c.kind === 'replace') {
      return `<div class="card conflict"><h3>${esc(T('conflict.replace'))}</h3>${chips([c.by, ...c.modules])}` +
        `<p class="note">${esc(T('conflict.replace.body', fsi(name(c.by)), c.modules.map(id => fsi(name(id))).join(i18n.lang === 'ar' ? '، ' : ', ')))}</p><pre class="paths">${esc(c.path)}</pre></div>`;
    }
    if (c.kind === 'remove') {
      return `<div class="card conflict"><h3>${esc(T('conflict.remove'))}</h3>${chips([c.by, ...c.modules])}` +
        `<p class="note">${esc(T('conflict.remove.body', fsi(name(c.by)), c.modules.map(id => fsi(name(id))).join(i18n.lang === 'ar' ? '، ' : ', ')))}</p><pre class="paths">${esc(c.path)}</pre></div>`;
    }
    // A kind this page does not know (a newer fbs): nothing, rather than a wrong card.
    if (c.kind !== 'prop') return '';
    return `<div class="card conflict prop"><h3>${esc(T('conflict.prop'))}</h3><pre class="paths">${esc(c.key)}</pre>` +
      `<div class="pvals">${c.values.map(v => `<b>${esc(name(v.module))}</b><code>${esc(v.value)}</code>`).join('')}</div>` +
      `<p class="note">${esc(T('conflict.prop.body'))}</p></div>`;
  }).join('');

  $('#modsRows').innerHTML = d.modules.length ? d.modules.map(m => {
    const flags = [
      !m.enabled && `<span class="chip mute">${esc(T('flag.off'))}</span>`,
      m.removing && `<span class="chip danger">${esc(T('flag.removing'))}</span>`,
      m.enabled && !m.mount && `<span class="chip info">${esc(T('flag.nomount'))}</span>`,
      m.webui && '<span class="chip">WebUI</span>',
      m.action && '<span class="chip">Action</span>',
    ].filter(Boolean).join('');
    const counts = [m.files && T('mods.files', m.files), m.props && T('mods.props', m.props)].filter(Boolean).join(' · ');
    return `<tr class="${m.enabled && !m.removing ? '' : 'off'}"><td><div class="mn"><b>${esc(m.name)}</b><small class="ltr">${esc(m.version)}</small></div>` +
      `<div class="mm"><span class="pd">${esc(m.id)}</span>${counts ? `<span>${esc(counts)}</span>` : ''}</div></td><td><div class="mflags">${flags}</div></td></tr>`;
  }).join('') : `<tr><td>${ghost('empty', T('mods.empty'))}</td></tr>`;
}

/* ---------------------------------------------------------------- tools */

function renderTools() {
  const i = S.info;
  const targets = [
    ['bootloader', 'Bootloader', 'reboot bootloader', true, ''],
    ['fastboot', 'fastbootd', 'reboot fastboot', i.dynamic, T('reboot.fastbootd')],
    ['recovery', 'Recovery', 'reboot recovery', true, ''],
    ['edl', 'EDL', 'reboot edl', i.soc === 'qualcomm', T('reboot.edl')],
  ];
  $('#rebootGrid').innerHTML = targets.map(([id, name, cmd, ok, why]) =>
    `<button class="rbtn" data-r="${id}"${ok ? '' : ' disabled'}><b>${name}</b><small class="ltr">${esc(ok ? cmd : why)}</small></button>`).join('');
  $('#aboutVer').textContent = 'v' + i.fbs;
  kv($('#aboutKv'), [
    [T('about.version'), 'v' + i.fbs + (i.channel === 'beta' ? ' · ' + T('beta') : '')],
    // A zero-width space after each slash: a narrow screen breaks the path there, not mid-word.
    [T('about.backups'), '/sdcard/FastbootStudio/Backups'.replace(/\//g, '/\u200b')],
  ]);
}

$('#rebootGrid').addEventListener('click', e => {
  const b = e.target.closest('button[data-r]');
  if (!b || b.disabled) return;
  const name = b.querySelector('b').textContent;
  sheet(T('reboot.ask', name), `<p class="note">${esc(T('reboot.body'))}</p>`, [
    { label: T('cancel') },
    { label: T('reboot.go'), kind: 'danger', onClick: async () => {
      closeSheet();
      // fbs answers before it restarts the phone; a refusal ({"ok":false}) is said, not dropped.
      try {
        const out = (await fbs('reboot', b.dataset.r)).trim();
        const r = out ? JSON.parse(out) : { ok: true };
        if (!r.ok) toast(r.msg === 'edl-qualcomm-only' ? `EDL: ${T('reboot.edl')}` : T('err.generic', iso(r.msg)));
      } catch (err) { toast(T('err.generic', err.message || err)); }
    } },
  ]);
});

$('#bundleGo').onclick = async e => {
  const btn = e.currentTarget;
  btn.disabled = true;
  btn.textContent = T('bundle.making');
  try {
    const r = await fbsJson(...($('#redact').checked ? ['bundle'] : ['bundle', 'plain']));
    // The masking is by patterns and can miss something: the file is looked over first.
    $('#bundleOut').textContent = r.ok ? T('bundle.saved', iso(r.file)) + ' ' + T(r.redacted ? 'bundle.check' : 'bundle.plain') : T('err.generic', r.msg);
    // One file, so it can be shared as it is.
    const share = $('#bundleShare');
    share.hidden = !r.ok;
    share.onclick = () => shareFile(r.file);
  } catch (err) {
    $('#bundleOut').textContent = T('err.generic', err.message || err);
  }
  btn.disabled = false;
  btn.textContent = T('bundle.go');
};

// A saved choice, or one forced from the address (?lang=ar, ?theme=light) for previews.
function readPref(key, allowed) {
  const forced = new URLSearchParams(location.search).get(key);
  if (allowed.includes(forced)) return forced;
  try {
    const v = localStorage.getItem('fbs.' + key);
    return allowed.includes(v) ? v : 'auto';
  } catch { return 'auto'; }
}
function savePref(key, value) {
  try { localStorage.setItem('fbs.' + key, value); } catch { /* per-session only */ }
}
const readLang = () => readPref('lang', ['auto', 'ar', 'en']);
$$('#langSeg button').forEach(b => b.addEventListener('click', () => {
  savePref('lang', b.dataset.lang);
  setLang(b.dataset.lang);
}));
function setLang(choice) {
  i18n.pick(choice);
  $$('#langSeg button').forEach(x => x.setAttribute('aria-pressed', String(x.dataset.lang === choice)));
  $('#logPause').textContent = T(Log.paused ? 'log.resume' : 'log.pause');
  if (S.info) { renderDevice(); renderTools(); loadBlackBox().catch(() => {}); }
  if (S.parts) { renderParts(); renderSets(); }
  if (S.super) renderSuper(S.super);
  renderMods();
  $('#modsScan').textContent = T(Mods.busy ? 'mods.scanning' : 'mods.scan');
  if (backupRunning) $('#backupGo').textContent = T('backup.running');
  if (!$('#progCancel').disabled) $('#progCancel').textContent = T('job.cancel');
  if ($('#bundleGo').disabled) $('#bundleGo').textContent = T('bundle.making');
  Log.updateRules();
  Log.render();
  loadBackups();
  renderLinks();
  setTheme(Theme.choice);
}

/* ---------------------------------------------------------------- day and night */

// auto follows the phone; dark and light stick. The header cycles auto → dark → light.
// data-dark is the appearance on screen, and it picks the sun or moon icon.
const Theme = {
  choice: 'auto',
  media: matchMedia('(prefers-color-scheme: light)'),
  dark() {
    const t = document.documentElement.dataset.theme;
    return t ? t === 'dark' : !this.media.matches;
  },
};
function themeStep(choice) {
  if (choice === 'auto') return 'dark';
  if (choice === 'dark') return 'light';
  return 'auto';
}
function setTheme(choice) {
  Theme.choice = choice;
  const root = document.documentElement;
  if (choice === 'auto') delete root.dataset.theme; else root.dataset.theme = choice;
  root.dataset.dark = Theme.dark() ? '1' : '0';
  $$('#themeSeg button').forEach(x => x.setAttribute('aria-pressed', String(x.dataset.theme === choice)));
  const next = themeStep(choice);
  const btn = $('#themeBtn');
  btn.title = btn.ariaLabel = T(next === 'auto' ? 'theme.toAuto' : next === 'dark' ? 'theme.toDark' : 'theme.toLight');
}
Theme.media.addEventListener('change', () => setTheme(Theme.choice));
$('#themeBtn').addEventListener('click', () => {
  const next = themeStep(Theme.choice);
  savePref('theme', next);
  setTheme(next);
});
$$('#themeSeg button').forEach(b => b.addEventListener('click', () => {
  savePref('theme', b.dataset.theme);
  setTheme(b.dataset.theme);
}));

/* ---------------------------------------------------------------- links */

// An entry with an empty url is not shown.
const LINKS = [
  { id: 'app', url: 'https://github.com/ifoknr/FastbootStudio/releases/latest', icon: '<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/>' },
  { id: 'group', url: 'https://t.me/BeNeXTBrO', icon: '<circle cx="9" cy="8" r="3.2"/><path d="M3 20c0-3.3 2.7-6 6-6s6 2.7 6 6"/><path d="M16 4.5a3 3 0 0 1 0 6M18 14.5c1.8.8 3 2.7 3 5.5"/>' },
  { id: 'dm', url: 'https://t.me/IFOKNR1', icon: '<path d="M21 4 3 11l7 2.5L12.5 21 21 4z"/><path d="m10 13.5 4.5-4.5"/>' },
  { id: 'source', url: 'https://github.com/ifoknr/FastbootStudio-Companion', icon: '<path d="m8 8-4 4 4 4M16 8l4 4-4 4M13.5 5l-3 14"/>' },
  { id: 'tools', url: 'https://ifoknr.com', icon: '<rect x="3" y="3" width="7" height="7" rx="2"/><rect x="14" y="3" width="7" height="7" rx="2"/><rect x="3" y="14" width="7" height="7" rx="2"/><rect x="14" y="14" width="7" height="7" rx="2"/>' },
];
function renderLinks() {
  const html = LINKS.filter(l => l.url).map(l =>
    `<button class="lbtn" type="button" data-url="${esc(l.url)}"><svg viewBox="0 0 24 24">${l.icon}</svg>` +
    `<span><b>${esc(T('links.' + l.id))}</b><small>${esc(l.url.replace(/^https:\/\//, ''))}</small></span></button>`).join('');
  $$('[data-links]').forEach(el => { el.innerHTML = html; });
}
// The root manager's WebView keeps links inside itself, so hand them to Android instead:
// Telegram links open Telegram, the rest the browser.
document.addEventListener('click', async e => {
  const b = e.target.closest('.lbtn[data-url]');
  if (!b) return;
  const url = b.dataset.url;
  if (window.FBS_DEMO) { window.open(url, '_blank', 'noopener'); return; }
  try {
    const r = JSON.parse(await fbs('open', url));
    if (!r.ok) throw new Error(r.msg);
  } catch {
    copy(url);
  }
});

/* ---------------------------------------------------------------- sound */

$('#soundSw').checked = FX.sound();
$('#soundSw').addEventListener('change', e => FX.setSound(e.target.checked));
FX.watchSegs();

/* ---------------------------------------------------------------- fit */

// The log box fills the screen: the header and, on phones, the bottom tab bar come off.
function fit() {
  const nav = $('.nav');
  const bottomBar = nav.getBoundingClientRect().width > nav.getBoundingClientRect().height;
  const chrome = $('.appbar').offsetHeight + (bottomBar ? nav.offsetHeight : 0);
  document.documentElement.style.setProperty('--chrome', chrome + 'px');
}
addEventListener('resize', fit);

/* ---------------------------------------------------------------- start */

document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  if (S.view === 'device') Cpu.kick();
  if (S.view === 'log') Log.kick();
});

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src;
    s.onload = resolve;
    s.onerror = reject;
    document.head.append(s);
  });
}

async function start() {
  const first = location.hash.slice(1);
  if (typeof ksu === 'undefined') {
    // Only for previews in a browser: the module zip leaves demo.js out, so a WebUI host
    // without the bridge gets the error card below rather than made-up data.
    try {
      await loadScript('demo.js');
      window.FBS_DEMO = true;
    } catch { /* fbs() fails next and the error card shows */ }
  }
  Theme.choice = readPref('theme', ['auto', 'dark', 'light']);
  setLang(readLang());
  fit();
  if (window.FBS_DEMO) toast(T('demo'));
  try {
    S.info = await fbsJson('info');
  } catch {
    $('#v-device').innerHTML = `<div class="card alert"><p class="note" style="margin:0">${esc(T('err.noroot'))}</p></div><div class="card">${ghost('err', '')}</div>`;
    return;
  }
  renderDevice();
  renderTools();
  Cpu.kick();
  loadBlackBox().catch(() => {});
  if (['parts', 'mods', 'log', 'backup', 'tools'].includes(first)) show(first);
  try {
    S.parts = await fbsJson('parts');
    renderParts();
    renderSets();
  } catch { /* the Partitions tab shows the empty state */ }
  try {
    S.super = await fbsJson('super');
    renderSuper(S.super);
  } catch { /* no super card */ }
  resumeJob();
}

start();
