/* Schlagkartei – einfache Offline-PWA. Daten nur lokal in IndexedDB. */
'use strict';
const VERSION = '1.7.0';
const BACKUP_DAYS = 14;
const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const num = v => { if (v === null || v === undefined) return NaN; let s = String(v).trim().replace(/\s/g, ''); if (/^-?\d{1,3}(\.\d{3})+(,\d+)?$/.test(s)) s = s.replace(/\./g, ''); s = s.replace(',', '.'); return s === '' ? NaN : Number(s); };
const fmt = (n, d = 2) => Number.isFinite(n) ? n.toLocaleString('de-DE', {minimumFractionDigits: 0, maximumFractionDigits: d}) : '';
const today = () => { const d = new Date(); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); };
const deDate = iso => iso ? iso.slice(8, 10) + '.' + iso.slice(5, 7) + '.' + iso.slice(0, 4) : '';
const round = (n, d) => Math.round(n * 10 ** d) / 10 ** d;

/* ---------- IndexedDB ---------- */
let dbh;
function openDB() {
  return new Promise((res, rej) => {
    const r = indexedDB.open('schlagkartei', 4);
    r.onupgradeneeded = ev => {
      const d = r.result;
      if (ev.oldVersion < 1) {
        d.createObjectStore('fields', {keyPath: 'id'});
        d.createObjectStore('entries', {keyPath: 'id'});
        d.createObjectStore('meta', {keyPath: 'key'});
      }
      if (ev.oldVersion < 2) {
        d.createObjectStore('stock', {keyPath: 'id'});
        d.createObjectStore('mittel', {keyPath: 'id'});
      }
      if (ev.oldVersion < 3) d.createObjectStore('invoices', {keyPath: 'id'});
      if (ev.oldVersion < 4) d.createObjectStore('tomb', {keyPath: 'k'});
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
function tx(store, mode, fn) {
  return new Promise((res, rej) => {
    const t = dbh.transaction(store, mode);
    const out = fn(t.objectStore(store));
    t.oncomplete = () => res(out && 'result' in out ? out.result : undefined);
    t.onerror = () => rej(t.error);
    t.onabort = () => rej(t.error);
  });
}
const dbAll = s => tx(s, 'readonly', o => o.getAll());
/* Abgleich: jede Änderung bekommt einen Zeitstempel (_u), jede Löschung einen Grabstein */
const SYNC_STORES = ['fields', 'entries', 'stock', 'mittel', 'invoices'];
const SYNC_META = ['farm', 'measures', 'leaseMonths'];
let lastStamp = 0;
const stamp = () => (lastStamp = Math.max(Date.now(), lastStamp + 1));
const isSynced = (s, v) => SYNC_STORES.includes(s) || (s === 'meta' && SYNC_META.includes(v.key));
const dbPut = (s, v) => { if (isSynced(s, v)) { v._u = stamp(); syncSoon(); } return tx(s, 'readwrite', o => o.put(v)); };
const dbDel = (s, id) => {
  if (!SYNC_STORES.includes(s)) return tx(s, 'readwrite', o => o.delete(id));
  syncSoon();
  return new Promise((res, rej) => {
    const t = dbh.transaction([s, 'tomb'], 'readwrite');
    t.objectStore(s).delete(id); t.objectStore('tomb').put({k: s + '|' + id, s, id, t: stamp()});
    t.oncomplete = () => res(); t.onerror = () => rej(t.error); t.onabort = () => rej(t.error);
  });
};
function dbReplaceAll(data) {
  const names = ['fields', 'entries', 'meta', 'stock', 'mittel', 'invoices', 'tomb'];
  return new Promise((res, rej) => {
    const t = dbh.transaction(names, 'readwrite');
    names.forEach(n => { const o = t.objectStore(n); o.clear(); (data[n] || []).forEach(x => o.put(x)); });
    t.oncomplete = res; t.onerror = () => rej(t.error); t.onabort = () => rej(t.error);
  });
}

const S = {fields: [], entries: [], meta: {}, stock: [], mittel: [], invoices: []};
async function setMeta(key, value) { S.meta[key] = value; await dbPut('meta', {key, value}); }
async function markChanged() { if (!S.meta.changedAt || S.meta.changedAt <= (S.meta.lastBackup || 0)) await setMeta('changedAt', Date.now()); }

/* ---------- Geometrie (ETRS89 / UTM 32N wie iBALIS) ---------- */
proj4.defs('EPSG:25832', '+proj=utm +zone=32 +ellps=GRS80 +towgs84=0,0,0,0,0,0,0 +units=m +no_defs');
const toM = proj4('EPSG:4326', 'EPSG:25832');
function polys(geom) {
  if (!geom) return [];
  if (geom.type === 'Polygon') return [geom.coordinates];
  if (geom.type === 'MultiPolygon') return geom.coordinates;
  return [];
}
function metricPolys(f) {
  if (!f._m || f._mg !== f.geom) { f._m = polys(f.geom).map(p => p.map(r => r.map(c => toM.forward([c[0], c[1]])))); f._mg = f.geom; }
  return f._m;
}
function ringArea(r) { let a = 0; for (let i = 0, j = r.length - 1; i < r.length; j = i++) a += (r[j][0] + r[i][0]) * (r[j][1] - r[i][1]); return Math.abs(a / 2); }
function areaHa(geom) {
  let a = 0;
  for (const p of polys(geom)) {
    const m = p.map(r => r.map(c => toM.forward([c[0], c[1]])));
    a += ringArea(m[0]); for (let k = 1; k < m.length; k++) a -= ringArea(m[k]);
  }
  return a / 10000;
}
function inRing(pt, r) {
  let ins = false;
  for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
    const [xi, yi] = r[i], [xj, yj] = r[j];
    if ((yi > pt[1]) !== (yj > pt[1]) && pt[0] < (xj - xi) * (pt[1] - yi) / (yj - yi) + xi) ins = !ins;
  }
  return ins;
}
function segDist(p, a, b) {
  const dx = b[0] - a[0], dy = b[1] - a[1], l = dx * dx + dy * dy;
  let t = l ? ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l : 0; t = Math.max(0, Math.min(1, t));
  return Math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dy);
}
/** Entfernung in m vom Punkt [lon,lat] zur Schlaggrenze; 0 = innerhalb. */
function fieldDistance(f, lonlat) {
  const mp = metricPolys(f); if (!mp.length) return Infinity;
  const p = toM.forward(lonlat); let best = Infinity;
  for (const poly of mp) {
    if (inRing(p, poly[0]) && !poly.slice(1).some(h => inRing(p, h))) return 0;
    for (const r of poly) for (let i = 0; i < r.length - 1; i++) best = Math.min(best, segDist(p, r[i], r[i + 1]));
  }
  return best;
}
const fieldArea = f => Number.isFinite(f.areaManual) ? f.areaManual : (Number.isFinite(f.areaCalc) ? f.areaCalc : NaN);
const fieldLabel = f => (f.nr ? f.nr + ' · ' : '') + (f.name || 'Ohne Namen');
/* Bewirtschaftung je Jahr: Eigentum/Pacht/Jahrespacht, von/bis, Unterverpachtung */
const TENURE = {eigen: 'Eigentum', pacht: 'Pacht', jahrespacht: 'Jahrespacht'};
const yearOf = d => Number(String(d || today()).slice(0, 4));
/** Datum (YYYY-MM-DD) um k Monate verschieben, lokal. */
function addMonths(iso, k) {
  const [y, m, d] = iso.split('-').map(Number), dt = new Date(y, m - 1 + k, 1);
  const last = new Date(dt.getFullYear(), dt.getMonth() + 1, 0).getDate();
  return dt.getFullYear() + '-' + String(dt.getMonth() + 1).padStart(2, '0') + '-' + String(Math.min(d, last)).padStart(2, '0');
}
/** Alte Jahresangaben (2027) in Datumsangaben umwandeln. */
function migrateField(f) {
  let ch = false;
  if (typeof f.from === 'number') { f.from = f.from + '-01-01'; ch = true; }
  if (typeof f.to === 'number') { if (f.leaseAck === f.to) f.leaseAck = f.to + '-12-31'; f.to = f.to + '-12-31'; ch = true; }
  return ch;
}
/** Status für ein Jahr (Zahl: aktiv, wenn die Bewirtschaftung das Jahr berührt) oder einen Tag ('YYYY-MM-DD'). */
function fieldStatus(f, y) {
  const day = typeof y === 'string', a = day ? y : y + '-01-01', b = day ? y : y + '-12-31', yr = day ? yearOf(y) : y;
  const jp = f.tenure === 'jahrespacht', pa = f.tenure === 'pacht';
  if (f.from && b < f.from) return {active: false, label: (jp ? 'Jahrespacht ' : pa ? 'Pacht ' : 'bewirtschaftet ') + 'ab ' + deDate(f.from)};
  if (f.to && a > f.to) return {active: false, label: (jp ? 'Jahrespacht' : pa ? 'Pacht' : 'Bewirtschaftung') + ' bis ' + deDate(f.to) + ' – beendet'};
  const yv = (f.years || {})[yr];
  if (yv && yv.status === 'unterverpachtet') return {active: false, label: 'unterverpachtet' + (yv.note ? ' an ' + yv.note : '') + (yv.kultur ? ' (' + yv.kultur + ')' : '')};
  return {active: true, label: (TENURE[f.tenure] || '') + (f.to ? ' bis ' + deDate(f.to) : '')};
}
const isActive = (f, y) => fieldStatus(f, y).active;
/** Kultur eines Schlags in einem Jahr (Jahresangabe, sonst häufigste Kultur der Einträge, sonst aktuelle Kultur). */
function kulturIn(f, y) {
  const yr = (f.years || {})[y]; if (yr && yr.kultur) return yr.kultur;
  const cnt = {}; S.entries.forEach(e => { if (e.fieldId === f.id && yearOf(e.date) === y && e.kultur) cnt[e.kultur] = (cnt[e.kultur] || 0) + 1; });
  const best = Object.entries(cnt).sort((a, b) => b[1] - a[1])[0]; if (best) return best[0];
  return y === yearOf(today()) ? (f.kultur || '') : '';
}
const sortFields = arr => arr.slice().sort((a, b) => String(a.nr || '').localeCompare(String(b.nr || ''), 'de', {numeric: true}) || String(a.name).localeCompare(String(b.name), 'de'));

/* ---------- Dialog ---------- */
function dialog(title, bodyHTML, buttons) {
  return new Promise(res => {
    $('dlgTitle').textContent = title;
    $('dlgBody').innerHTML = bodyHTML;
    const bb = $('dlgBtns'); bb.innerHTML = ''; bb.classList.toggle('stack', buttons.length > 2);
    buttons.forEach(b => {
      const el = document.createElement('button'); el.type = 'button';
      el.textContent = b.label; el.className = b.cls || 'ghost';
      el.onclick = () => { if (b.check && !b.check()) return; const v = b.value !== undefined ? b.value : b.label; const data = b.collect ? b.collect() : null; $('dlg').hidden = true; res({value: v, data}); };
      bb.appendChild(el);
    });
    $('dlg').hidden = false;
  });
}
const confirmDlg = async (title, text, okLabel = 'OK', cls = 'primary') => (await dialog(title, '<p>' + esc(text) + '</p>', [{label: 'Abbrechen', value: false}, {label: okLabel, value: true, cls}])).value;
const infoDlg = (title, text) => dialog(title, '<p>' + esc(text) + '</p>', [{label: 'OK', cls: 'primary'}]);

/* ---------- Dateien speichern ---------- */
const isIOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
async function saveFile(blob, name) {
  const file = new File([blob], name, {type: blob.type});
  if (isIOS && navigator.canShare && navigator.canShare({files: [file]})) {
    try { await navigator.share({files: [file]}); return true; }
    catch (e) { if (e.name === 'AbortError') return false; }
  }
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 30000);
  return true;
}

/* ---------- Navigation ---------- */
const TITLES = {erfassen: 'Maßnahme erfassen', kartei: 'Schlagkartei', lager: 'Betriebsmittellager', schlaege: 'Schläge', daten: 'Ökokontrolle & Daten'};
let current = 'erfassen';
function show(v) {
  current = v;
  document.querySelectorAll('.view').forEach(s => s.hidden = s.id !== 'v-' + v);
  document.querySelectorAll('#tabs button').forEach(b => b.classList.toggle('on', b.dataset.v === v));
  $('title').textContent = v === 'erfassen' && editingId ? 'Eintrag bearbeiten' : TITLES[v];
  window.scrollTo(0, 0);
  if (v === 'erfassen' && !editingId) locate();
  if (v === 'kartei') renderList();
  if (v === 'lager') renderStock();
  if (v === 'erfassen' && entryMode === 'multi' && !editingId) fillMulti();
  if (v === 'schlaege') { initMap(); setTimeout(() => map.invalidateSize(), 50); renderFields(); }
  if (v === 'daten') renderDaten();
}
document.querySelectorAll('#tabs button').forEach(b => b.onclick = () => {
  if (b.dataset.v === 'erfassen' && editingId) resetForm();
  show(b.dataset.v);
});

/* ---------- Auswahllisten ---------- */
const DEF_MEASURES = ['Pflügen', 'Grubbern', 'Scheibeneggen', 'Saatbettbereitung', 'Aussaat', 'Walzen', 'Hacken', 'Striegeln', 'Düngung', 'Pflanzenschutz', 'Zwischenfruchtaussaat', 'Mulchen', 'Ernte', 'Transport', 'Sonstige Arbeiten'];
/** Vorgaben + eigene Arbeiten (in Reihenfolge der Vorgabe, eigene danach alphabetisch). */
function allMeasures() {
  const own = uniq([...(S.meta.measures || []), ...S.entries.map(e => e.measure)]).filter(m => !DEF_MEASURES.some(d => d.toLowerCase() === m.toLowerCase()));
  return [...DEF_MEASURES, ...own];
}
const DEF_UNITS = ['kg', 'dt', 't', 'l', 'm³', 'Stk'];
function uniq(arr) { const m = new Map(); arr.forEach(x => { const t = String(x || '').trim(); if (t && !m.has(t.toLowerCase())) m.set(t.toLowerCase(), t); }); return [...m.values()].sort((a, b) => a.localeCompare(b, 'de')); }
const usedKulturen = () => uniq([...S.fields.map(f => f.kultur), ...S.entries.map(e => e.kultur)]);
const usedMittel = () => uniq(S.entries.flatMap(e => (e.items || []).map(i => i.name)));
const allMittel = () => uniq([...usedMittel(), ...S.stock.map(s => s.name), ...S.mittel.map(m => m.name)]);
function fillDatalists() {
  const opt = a => a.map(x => '<option value="' + esc(x) + '">').join('');
  $('dl-measure').innerHTML = opt(allMeasures());
  $('dl-kultur').innerHTML = opt(usedKulturen());
  $('dl-mittel').innerHTML = opt(allMittel());
  $('dl-unit').innerHTML = opt(uniq([...S.entries.flatMap(e => (e.items || []).map(i => i.unit)), ...S.stock.map(s => s.unit), ...DEF_UNITS]));
}
function lastUnitFor(name) {
  const n = name.trim().toLowerCase(); if (!n) return '';
  const es = S.entries.slice().sort((a, b) => (b.updated || 0) - (a.updated || 0));
  for (const e of es) for (const i of e.items || []) if (i.name.toLowerCase() === n && i.unit) return i.unit;
  for (const x of S.stock.slice().reverse()) if (x.name.toLowerCase() === n && x.unit) return x.unit;
  return '';
}

/* ---------- Erfassen ---------- */
let editingId = null, gpsPos = null, presetField = null, areaTouched = false, kulturTouched = false, entryMode = 'single';
function fillFieldSelect(sortedWithDist, selectedId) {
  const sel = $('e-field');
  const y = ($('e-date').value || today());
  const list = (sortedWithDist || sortFields(S.fields).map(f => ({f, d: null}))).filter(({f}) => isActive(f, y) || f.id === selectedId && editingId);
  sel.innerHTML = '<option value="">– Schlag wählen –</option>' + list.map(({f, d}) => {
    let t = fieldLabel(f);
    if (d === 0) t += ' – hier'; else if (Number.isFinite(d)) t += ' – ' + (d < 1000 ? Math.round(d) + ' m' : fmt(d / 1000, 1) + ' km');
    return '<option value="' + esc(f.id) + '">' + esc(t) + '</option>';
  }).join('');
  if (selectedId && S.fields.some(f => f.id === selectedId)) sel.value = selectedId;
}
function sortedByDistance(lonlat) {
  const y = ($('e-date').value || today());
  return S.fields.filter(f => isActive(f, y)).map(f => ({f, d: fieldDistance(f, lonlat)}))
    .sort((a, b) => (a.d - b.d) || fieldLabel(a.f).localeCompare(fieldLabel(b.f), 'de', {numeric: true}));
}
/** GPS einmalig abfragen (keine Hintergrund-Ortung). */
function locate(fresh) {
  if (entryMode !== 'single') return;
  const keep = $('e-field').value || presetField;
  fillFieldSelect(null, keep);
  if (!S.fields.length) { $('gpsState').textContent = 'Noch keine Schläge angelegt. Unter „Schläge“ einzeichnen oder importieren.'; return; }
  if (!navigator.geolocation) { $('gpsState').textContent = 'GPS nicht verfügbar – Schlag bitte manuell wählen.'; return; }
  $('gpsState').textContent = 'Standort wird ermittelt …';
  navigator.geolocation.getCurrentPosition(p => applyPosition([p.coords.longitude, p.coords.latitude], p.coords.accuracy),
    err => { $('gpsState').textContent = (err.code === 1 ? 'Standortzugriff nicht erlaubt' : 'Kein GPS-Empfang') + ' – Schlag bitte manuell wählen.'; },
    {enableHighAccuracy: true, timeout: 15000, maximumAge: fresh ? 0 : 10000});
}
function applyPosition(lonlat, acc) {
  if (editingId || current !== 'erfassen' || entryMode !== 'single') return;
  gpsPos = lonlat;
  const list = sortedByDistance(lonlat);
  const inside = list.find(x => x.d === 0);
  const userPick = $('e-field').value;
  const pick = presetField || (inside ? inside.f.id : userPick);
  fillFieldSelect(list, pick);
  if (pick && pick !== userPick) onFieldChange();
  const a = Number.isFinite(acc) ? ' (±' + Math.round(acc) + ' m)' : '';
  $('gpsState').textContent = inside ? 'Standort' + a + ': im Schlag ' + fieldLabel(inside.f) : 'Standort' + a + ' ermittelt – nächstgelegene Schläge zuerst.';
}
function onFieldChange() {
  const f = S.fields.find(x => x.id === $('e-field').value);
  if (!f) return;
  if (!areaTouched || !$('e-area').value) { $('e-area').value = Number.isFinite(fieldArea(f)) ? fmt(fieldArea(f), 4) : ''; areaTouched = false; }
  if (!kulturTouched || !$('e-kultur').value) { $('e-kultur').value = f.kultur || ''; kulturTouched = false; }
  updateTotals();
}
$('e-date').addEventListener('change', () => { if (editingId) return; if (entryMode === 'multi') fillMulti(); else fillFieldSelect(gpsPos ? sortedByDistance(gpsPos) : null, $('e-field').value); });
$('e-field').onchange = () => { presetField = null; onFieldChange(); };
$('e-area').oninput = () => { areaTouched = true; updateTotals(); };
$('e-kultur').oninput = () => { kulturTouched = true; };
$('e-locate').onclick = () => { presetField = null; locate(true); };

/* Arbeiten: Vorschläge nach Anfangsbuchstaben */
function acRender() {
  const inp = $('e-measure'), v = inp.value.trim().toLowerCase();
  const list = allMeasures().filter(m => m.toLowerCase().startsWith(v));
  const exact = list.length === 1 && list[0].toLowerCase() === v;
  $('ac-measure').innerHTML = exact ? '' : list.map(m => '<button type="button" class="chip" data-m="' + esc(m) + '">' + esc(m) + '</button>').join('') +
    (v && !list.length ? '<span class="note">Neue Arbeit „' + esc(inp.value.trim()) + '“ wird beim Speichern übernommen</span>' : '');
  $('ac-measure').hidden = document.activeElement !== inp || !$('ac-measure').innerHTML;
}
$('e-measure').addEventListener('input', acRender);
$('e-measure').addEventListener('focus', acRender);
$('e-measure').addEventListener('blur', () => setTimeout(() => { if (document.activeElement !== $('e-measure')) $('ac-measure').hidden = true; }, 200));
$('ac-measure').addEventListener('pointerdown', e => e.preventDefault());
$('ac-measure').addEventListener('click', e => { const b = e.target.closest('[data-m]'); if (!b) return; $('e-measure').value = b.dataset.m; $('ac-measure').hidden = true; $('e-measure').blur(); });

/* Sammelbuchung: alle Schläge einer Kultur */
function setEntryMode(m) {
  entryMode = m;
  document.querySelectorAll('#modeSeg button').forEach(b => b.classList.toggle('on', b.dataset.m === m));
  $('singleBox').hidden = $('singleBox2').hidden = m !== 'single';
  $('multiBox').hidden = m !== 'multi';
  if (m === 'multi') fillMulti(); else locate();
  updateTotals();
}
document.querySelectorAll('#modeSeg button').forEach(b => b.onclick = () => setEntryMode(b.dataset.m));
function fillMulti() {
  const y = ($('e-date').value || today());
  const ks = uniq(S.fields.filter(f => isActive(f, y)).map(f => f.kultur)), keep = $('m-kultur').value;
  $('m-kultur').innerHTML = '<option value="">– Kultur wählen –</option>' + ks.map(k => '<option>' + esc(k) + '</option>').join('');
  if (ks.some(k => k === keep)) $('m-kultur').value = keep;
  renderMultiFields();
}
function renderMultiFields() {
  const k = $('m-kultur').value.toLowerCase();
  const y = ($('e-date').value || today());
  const fs = sortFields(S.fields).filter(f => k && isActive(f, y) && (f.kultur || '').toLowerCase() === k);
  $('m-fields').innerHTML = k ? (fs.map(f => '<label><input type="checkbox" value="' + esc(f.id) + '" checked><span>' + esc(fieldLabel(f)) + '</span><b>' +
    (Number.isFinite(fieldArea(f)) ? fmt(fieldArea(f), 2) + ' ha' : 'ohne Fläche') + '</b></label>').join('') || '<p class="note">Kein Schlag mit dieser Kultur.</p>') : '';
  updateTotals();
}
$('m-kultur').onchange = renderMultiFields;
$('m-fields').addEventListener('change', updateTotals);
const multiFields = () => [...$('m-fields').querySelectorAll('input:checked')].map(i => S.fields.find(f => f.id === i.value)).filter(Boolean);
function currentArea() {
  if (entryMode === 'single') return num($('e-area').value);
  const fs = multiFields(); if (!fs.length) return NaN;
  return fs.reduce((s, f) => s + (Number.isFinite(fieldArea(f)) ? fieldArea(f) : 0), 0);
}

/* Betriebsmittel-Zeilen: Menge je ha <-> Gesamtmenge */
function addItem(it = {}) {
  const node = $('itemTpl').content.firstElementChild.cloneNode(true);
  const q = c => node.querySelector(c);
  q('.i-name').value = it.name || '';
  q('.i-rate').value = Number.isFinite(it.rate) ? fmt(it.rate, 6) : '';
  q('.i-unit').value = it.unit || '';
  q('.i-name').addEventListener('change', e => { if (!q('.i-unit').value) q('.i-unit').value = lastUnitFor(e.target.value); updateTotals(); });
  q('.i-rate').addEventListener('input', updateTotals);
  q('.i-tot').addEventListener('input', updateTotals);
  q('.i-del').onclick = () => { node.remove(); updateTotals(); };
  $('items').appendChild(node);
  updateTotals();
  return node;
}
$('e-additem').onclick = () => addItem().querySelector('.i-name').focus();
$('items').addEventListener('input', e => { if (e.target.matches('.i-name,.i-unit')) updateTotals(); });
function updateTotals() {
  const area = currentArea();
  if (entryMode === 'multi') $('m-sum').textContent = multiFields().length ? multiFields().length + ' Schläge, zusammen ' + fmt(area, 4) + ' ha' : '';
  $('items').querySelectorAll('.item').forEach(n => {
    const q = c => n.querySelector(c);
    const u = q('.i-unit').value.trim(), name = q('.i-name').value.trim();
    if (document.activeElement === q('.i-tot')) {
      const t = num(q('.i-tot').value);
      if (Number.isFinite(t) && Number.isFinite(area) && area > 0) q('.i-rate').value = fmt(round(t / area, 6), 6);
    } else {
      const r = num(q('.i-rate').value);
      q('.i-tot').value = Number.isFinite(r) && Number.isFinite(area) ? fmt(r * area, 3) : '';
    }
    q('.i-tot').closest('label').firstChild.textContent = 'Gesamtmenge' + (u ? ' (' + u + ')' : '');
    q('.i-total').innerHTML = name ? itemHint(name, u, num(q('.i-tot').value)) : '';
  });
}
function itemHint(name, unit, total) {
  const parts = [];
  const st = stockOf(name, unit, editingId);
  if (st.tracked) {
    const after = st.qty - (Number.isFinite(total) ? total : 0);
    parts.push('<span class="' + (after < 0 ? 'neg' : '') + '">Lager: ' + fmt(st.qty, 3) + ' ' + esc(unit) + (Number.isFinite(total) ? ' → danach ' + fmt(after, 3) + ' ' + esc(unit) : '') + '</span>');
  }
  const m = mittelRec(name);
  if (m && m.bioland === 'nein') parts.push('<span class="warn">Als nicht Bioland-konform markiert</span>');
  else if (!m || m.bioland !== 'ja') parts.push('<span class="note">Bioland-Nachweis fehlt (Lager)</span>');
  return parts.join('<br>');
}
function readItems() {
  const out = [];
  for (const n of $('items').querySelectorAll('.item')) {
    const q = c => n.querySelector(c);
    const name = q('.i-name').value.trim(), rate = num(q('.i-rate').value), unit = q('.i-unit').value.trim();
    if (!name && !Number.isFinite(rate)) continue;
    if (!name) throw new Error('Bitte bei jeder Aufwandmenge das Betriebsmittel angeben.');
    if (q('.i-rate').value.trim() && !Number.isFinite(rate)) throw new Error('Menge je ha bei „' + name + '“ ist keine Zahl.');
    out.push({name, rate: Number.isFinite(rate) ? rate : null, unit});
  }
  return out;
}
/** Vor dem Buchen: Gesamtmengen anzeigen, korrigierbar; Menge je ha wird angepasst. */
async function confirmBooking(items, area) {
  const rows = items.map((i, k) => ({i, k})).filter(x => Number.isFinite(x.i.rate));
  if (!rows.length) return true;
  const html = '<p>Fläche: ' + fmt(area, 4) + ' ha. Gesamtmenge bei Bedarf korrigieren – die Menge je ha wird angepasst.</p>' + rows.map(({i, k}) => {
    const st = stockOf(i.name, i.unit, editingId), tot = round(i.rate * area, 3);
    return '<div class="item"><label class="full">' + esc(i.name) + ' – Gesamtmenge (' + esc(i.unit) + ')<input id="bk-' + k + '" inputmode="decimal" value="' + fmt(tot, 3) + '"></label>' +
      '<div class="i-total" id="bk-info-' + k + '" data-stock="' + (st.tracked ? st.qty : '') + '"></div></div>';
  }).join('') + '<p id="bk-err" class="msg err"></p>';
  const upd = () => rows.forEach(({i, k}) => {
    const t = num($('bk-' + k).value), el = $('bk-info-' + k), s = el.dataset.stock;
    el.innerHTML = (Number.isFinite(t) && area > 0 ? 'Menge je ha: ' + fmt(t / area, 4) + ' ' + esc(i.unit) : '') +
      (s !== '' ? '<br><span class="' + (Number(s) - t < 0 ? 'neg' : '') + '">Lager: ' + fmt(Number(s), 3) + ' → ' + fmt(Number(s) - (Number.isFinite(t) ? t : 0), 3) + ' ' + esc(i.unit) + '</span>' : '<br><span class="note">Nicht im Lager geführt</span>');
  });
  const p = dialog('Ausbuchung prüfen', html, [{label: 'Abbrechen', value: false}, {label: 'Buchen', value: true, cls: 'primary',
    check: () => { const bad = rows.find(({k}) => !Number.isFinite(num($('bk-' + k).value))); if (bad) { $('bk-err').textContent = 'Bitte gültige Mengen eingeben.'; return false; } return true; },
    collect: () => rows.map(({k}) => num($('bk-' + k).value))}]);
  rows.forEach(({k}) => $('bk-' + k).addEventListener('input', upd)); upd();
  const r = await p;
  if (!r.value) return false;
  rows.forEach(({i}, n) => { const t = r.data[n]; if (Math.abs(t - round(i.rate * area, 3)) > 1e-9 && area > 0) i.rate = round(t / area, 6); });
  return true;
}
function resetForm() {
  editingId = null; presetField = null; areaTouched = false; kulturTouched = false;
  $('entryForm').reset(); $('e-date').value = today(); $('items').innerHTML = '';
  $('editBtns').hidden = true; $('e-save').textContent = 'Speichern'; $('gpsState').hidden = false; $('e-locate').hidden = false; $('modeSeg').hidden = false;
  if (entryMode === 'multi') fillMulti();
  if (current === 'erfassen') $('title').textContent = TITLES.erfassen;
}
function msg(t, ok) { const m = $('formMsg'); m.textContent = t; m.className = 'msg ' + (ok ? 'ok' : 'err'); if (ok) setTimeout(() => { if (m.textContent === t) m.textContent = ''; }, 5000); }
$('entryForm').onsubmit = async ev => {
  ev.preventDefault();
  const date = $('e-date').value, measure = $('e-measure').value.trim();
  if (!date) return msg('Bitte Datum angeben.');
  let targets, kultur;
  if (entryMode === 'single') {
    const f = S.fields.find(x => x.id === $('e-field').value), area = num($('e-area').value);
    if (!f) return msg('Bitte Schlag wählen.');
    if ($('e-area').value.trim() && !Number.isFinite(area)) return msg('Fläche ist keine Zahl.');
    targets = [{f, area: Number.isFinite(area) ? area : null}]; kultur = $('e-kultur').value.trim();
  } else {
    const fs = multiFields();
    if (!fs.length) return msg('Bitte Kultur wählen und mindestens einen Schlag ankreuzen.');
    const noArea = fs.find(f => !Number.isFinite(fieldArea(f)));
    if (noArea) return msg('Schlag ' + fieldLabel(noArea) + ' hat keine Fläche.');
    targets = fs.map(f => ({f, area: fieldArea(f)})); kultur = $('m-kultur').value;
  }
  if (!measure) return msg('Bitte Arbeitsmaßnahme angeben.');
  let items; try { items = readItems(); } catch (e) { return msg(e.message); }
  const sumArea = targets.reduce((s, t) => s + (t.area || 0), 0);
  if (items.some(i => Number.isFinite(i.rate)) && !(sumArea > 0)) return msg('Für Aufwandmengen wird die Fläche benötigt.');
  if (!await confirmBooking(items, sumArea)) return;
  const old = editingId ? S.entries.find(e => e.id === editingId) : null;
  const batch = targets.length > 1 ? uid() : null;
  for (const [n, t] of targets.entries()) {
    const e = {id: (n === 0 && editingId) || uid(), date, fieldId: t.f.id, fieldName: t.f.name, fieldNr: t.f.nr || '', measure, kultur,
      area: t.area, items: items.map(i => ({name: i.name, rate: i.rate, unit: i.unit, total: Number.isFinite(i.rate) && Number.isFinite(t.area) ? round(i.rate * t.area, 3) : null})),
      note: $('e-note').value.trim(), created: old ? old.created : Date.now() + n, updated: Date.now()};
    if (batch) e.batch = batch;
    await dbPut('entries', e);
    S.entries = S.entries.filter(x => x.id !== e.id).concat(e);
  }
  await ensureMittel(items.map(i => i.name));
  if (!allMeasures().some(m => m.toLowerCase() === measure.toLowerCase())) await setMeta('measures', [...(S.meta.measures || []), measure]);
  await markChanged(); fillDatalists(); checkBackup();
  const wasEdit = !!editingId;
  const keepField = targets[0].f.id;
  resetForm();
  if (wasEdit) { show('kartei'); }
  else if (entryMode === 'multi') { msg('Gespeichert: ' + measure + ' auf ' + targets.length + ' Schlägen (' + kultur + ')', true); }
  else { msg('Gespeichert: ' + measure + ' auf ' + fieldLabel(targets[0].f), true); fillFieldSelect(gpsPos ? sortedByDistance(gpsPos) : null, keepField); onFieldChange(); }
};
function editEntry(id) {
  const e = S.entries.find(x => x.id === id); if (!e) return;
  if (entryMode !== 'single') setEntryMode('single');
  resetForm(); editingId = id; areaTouched = true; kulturTouched = true;
  fillFieldSelect(null, e.fieldId);
  if (!S.fields.some(f => f.id === e.fieldId)) { $('e-field').insertAdjacentHTML('beforeend', '<option value="">(gelöscht) ' + esc(e.fieldName) + '</option>'); }
  $('e-date').value = e.date; $('e-measure').value = e.measure; $('e-kultur').value = e.kultur || '';
  $('e-area').value = Number.isFinite(e.area) ? fmt(e.area, 4) : ''; $('e-note').value = e.note || '';
  (e.items || []).forEach(addItem);
  $('editBtns').hidden = false; $('e-save').textContent = 'Änderungen speichern'; $('gpsState').hidden = true; $('e-locate').hidden = true; $('modeSeg').hidden = true;
  show('erfassen');
  updateTotals();
}
$('e-cancel').onclick = () => { resetForm(); show('kartei'); };
$('e-delete').onclick = async () => {
  if (!editingId || !await confirmDlg('Eintrag löschen?', 'Der Eintrag wird endgültig gelöscht. Ausgebuchte Mengen gehen zurück ins Lager.', 'Löschen', 'danger')) return;
  await dbDel('entries', editingId); S.entries = S.entries.filter(x => x.id !== editingId);
  await markChanged(); fillDatalists(); resetForm(); show('kartei');
};

/* ---------- Lager ---------- */
const skey = (n, u) => String(n || '').trim().toLowerCase() + '|' + String(u || '').trim().toLowerCase();
const mkey = n => String(n || '').trim().toLowerCase();
const mittelRec = n => S.mittel.find(m => m.id === mkey(n));
/** Bestand eines Mittels (Name + Einheit). tracked = es gibt Zugänge/Inventur. */
function stockOf(name, unit, excludeEntryId) {
  const k = skey(name, unit); let qty = 0, tracked = false;
  for (const s of S.stock) if (skey(s.name, s.unit) === k) { qty += s.qty; tracked = true; }
  for (const e of S.entries) if (e.id !== excludeEntryId) for (const i of e.items || []) if (Number.isFinite(i.total) && skey(i.name, i.unit) === k) qty -= i.total;
  return {qty: round(qty, 3), tracked};
}
async function ensureMittel(names) {
  for (const n of names) if (n && !mittelRec(n)) { const m = {id: mkey(n), name: n.trim(), bioland: '', checked: '', note: '', doc: null}; S.mittel.push(m); await dbPut('mittel', m); }
}
function stockRows() {
  const map = new Map();
  const add = (name, unit) => { const k = skey(name, unit); if (!map.has(k)) map.set(k, {name: name.trim(), unit: (unit || '').trim()}); };
  S.stock.forEach(s => add(s.name, s.unit));
  S.entries.forEach(e => (e.items || []).forEach(i => add(i.name, i.unit)));
  S.mittel.forEach(m => { if (![...map.values()].some(r => mkey(r.name) === m.id)) add(m.name, ''); });
  return [...map.values()].map(r => ({...r, ...stockOf(r.name, r.unit)})).sort((a, b) => a.name.localeCompare(b.name, 'de') || a.unit.localeCompare(b.unit));
}
function badge(m) { return m && m.bioland === 'ja' ? '<span class="badge b-ok">Bioland ✓</span>' : m && m.bioland === 'nein' ? '<span class="badge b-no">nicht konform</span>' : '<span class="badge b-un">ungeprüft</span>'; }
function renderStock() {
  renderInvoices();
  const rows = stockRows();
  $('stockList').innerHTML = rows.length ? rows.map(r => {
    const m = mittelRec(r.name);
    return '<li data-name="' + esc(r.name) + '"><b>' + esc(r.name) + '</b>' + badge(m) + (m && m.doc ? '<span class="badge b-un">Nachweis</span>' : '') +
      '<div class="meta">' + (r.tracked ? '<span class="' + (r.qty < 0 ? 'neg' : '') + '">Bestand: ' + fmt(r.qty, 3) + ' ' + esc(r.unit) + '</span>' : 'Nicht im Lager geführt' + (r.unit ? ' (' + esc(r.unit) + ')' : '')) + '</div></li>';
  }).join('') : '<p class="note">Noch keine Betriebsmittel. Mit „+ Zugang buchen“ beginnen.</p>';
}
$('stockList').onclick = ev => { const li = ev.target.closest('li[data-name]'); if (li) mittelDialog(li.dataset.name); };
async function addStock(mv) { mv.id = uid(); mv.created = Date.now(); S.stock.push(mv); await dbPut('stock', mv); await ensureMittel([mv.name]); await markChanged(); fillDatalists(); }
async function zugangDialog(preName, preUnit) {
  const r = await dialog('Zugang buchen',
    '<label>Betriebsmittel / Saatgut<input id="z-name" list="dl-mittel" value="' + esc(preName || '') + '"></label>' +
    '<div class="row"><label>Menge<input id="z-qty" inputmode="decimal"></label><label>Einheit<input id="z-unit" list="dl-unit" value="' + esc(preUnit || '') + '"></label></div>' +
    '<label>Datum<input type="date" id="z-date" value="' + today() + '"></label><label>Bemerkung (Lieferant, Charge …)<input id="z-note"></label><p id="z-err" class="msg err"></p>',
    [{label: 'Abbrechen', value: false}, {label: 'Buchen', value: true, cls: 'primary',
      check: () => { const n = $('z-name').value.trim(), q = num($('z-qty').value); $('z-err').textContent = !n ? 'Bitte Mittel angeben.' : !Number.isFinite(q) || q <= 0 ? 'Bitte Menge angeben.' : !$('z-unit').value.trim() ? 'Bitte Einheit angeben.' : ''; return !$('z-err').textContent; },
      collect: () => ({name: $('z-name').value.trim(), qty: num($('z-qty').value), unit: $('z-unit').value.trim(), date: $('z-date').value || today(), note: $('z-note').value.trim(), type: 'in'})}]);
  if (!r.value) return false;
  // gleiche Schreibweise wie vorhandenes Mittel verwenden
  const m = mittelRec(r.data.name); if (m) r.data.name = m.name;
  await addStock(r.data); renderStock(); return true;
}
$('l-in').onclick = () => zugangDialog();
document.addEventListener('change', e => { if (e.target.id === 'z-name' && !$('z-unit').value) $('z-unit').value = lastUnitFor(e.target.value); });
async function mittelDialog(name) {
  await ensureMittel([name]);
  const m = mittelRec(name);
  const units = stockRows().filter(r => mkey(r.name) === m.id);
  const moves = [];
  S.stock.filter(s => mkey(s.name) === m.id).forEach(s => moves.push({date: s.date, text: s.type === 'inventur' ? 'Inventur' + (s.note ? ' – ' + s.note : '') : 'Zugang' + (s.note ? ' – ' + s.note : ''), qty: s.qty, unit: s.unit, id: s.id}));
  S.entries.forEach(e => (e.items || []).forEach(i => { if (mkey(i.name) === m.id && Number.isFinite(i.total)) moves.push({date: e.date, text: e.measure + ' – ' + (e.fieldNr ? e.fieldNr + ' · ' : '') + e.fieldName, qty: -i.total, unit: i.unit}); }));
  moves.sort((a, b) => b.date.localeCompare(a.date));
  const searchUrl = 'https://www.betriebsmittelliste.de/bml-suche.html';
  const html = '<p>' + units.map(u => u.tracked ? '<b class="' + (u.qty < 0 ? 'neg' : '') + '">Bestand: ' + fmt(u.qty, 3) + ' ' + esc(u.unit) + '</b>' : 'Nicht im Lager geführt' + (u.unit ? ' (' + esc(u.unit) + ')' : '')).join('<br>') + '</p>' +
    '<h2>Bioland-Konformität</h2>' +
    '<label>Status<select id="mt-bio"><option value="">ungeprüft</option><option value="ja">Bioland-konform (FiBL-Liste geprüft)</option><option value="nein">nicht konform</option></select></label>' +
    '<label>Geprüft am<input type="date" id="mt-date" value="' + esc(m.checked || '') + '"></label>' +
    '<label>Bemerkung (z. B. Listungsjahr, Hersteller)<input id="mt-note" value="' + esc(m.note || '') + '"></label>' +
    '<a class="btnlink" id="mt-fibl" href="' + searchUrl + '" target="_blank" rel="noopener">In FiBL-Betriebsmittelliste suchen</a>' +
    '<p class="note">Der Name „' + esc(m.name) + '“ wird beim Antippen kopiert – im Suchfeld einfügen, Prüfungsstandard „Bioland“ wählen und die Konformitätsbescheinigung als PDF speichern.</p>' +
    '<h2>Nachweis</h2><div id="mt-doc">' + (m.doc ? '<p>' + esc(m.doc.name) + '</p><div class="row"><button type="button" id="mt-open" class="ghost small">Öffnen</button><button type="button" id="mt-rm" class="ghost small">Entfernen</button></div>' : '<p class="note">Kein Nachweis hinterlegt.</p>') + '</div>' +
    '<button type="button" id="mt-attach" class="ghost" style="width:100%;margin-top:8px">Nachweis (PDF/Foto) hinzufügen</button><input type="file" id="mt-file" accept="application/pdf,image/*" hidden>' +
    '<h2>Bewegungen</h2>' + (moves.length ? '<table class="mv">' + moves.map(x => '<tr><td>' + esc(deDate(x.date)) + '</td><td>' + esc(x.text) + '</td><td class="n ' + (x.qty < 0 ? 'neg' : '') + '">' + (x.qty > 0 ? '+' : '') + fmt(x.qty, 3) + ' ' + esc(x.unit) + '</td><td>' + (x.id ? '<button type="button" class="ghost" data-del="' + esc(x.id) + '">×</button>' : '') + '</td></tr>').join('') + '</table>' : '<p class="note">Keine Bewegungen.</p>');
  let doc = m.doc;
  const p = dialog(m.name, html, [{label: 'Speichern', value: 'save', cls: 'primary', collect: () => ({bio: $('mt-bio').value, date: $('mt-date').value, note: $('mt-note').value.trim()})},
    {label: 'Zugang buchen', value: 'in'}, {label: 'Inventur (Bestand korrigieren)', value: 'inv'}, {label: 'Schließen', value: 'close'}]);
  $('mt-bio').value = m.bioland || '';
  $('mt-fibl').addEventListener('click', () => { try { navigator.clipboard && navigator.clipboard.writeText(m.name).catch(() => {}); } catch (e) {} });
  $('mt-attach').onclick = () => $('mt-file').click();
  $('mt-file').onchange = async ev => {
    const f = ev.target.files[0]; if (!f) return;
    if (f.size > 15e6) { $('mt-doc').innerHTML = '<p class="warn">Datei zu groß (max. 15 MB).</p>'; return; }
    doc = {name: f.name, type: f.type || 'application/pdf', data: await f.arrayBuffer(), added: today()};
    $('mt-doc').innerHTML = '<p>' + esc(f.name) + ' – wird mit „Speichern“ übernommen.</p>';
  };
  const openBtn = $('mt-open'); if (openBtn) openBtn.onclick = () => saveFile(new Blob([m.doc.data], {type: m.doc.type}), m.doc.name);
  const rmBtn = $('mt-rm'); if (rmBtn) rmBtn.onclick = () => { doc = null; $('mt-doc').innerHTML = '<p class="note">Nachweis wird mit „Speichern“ entfernt.</p>'; };
  document.querySelectorAll('#dlgBody [data-del]').forEach(b => b.onclick = async () => {
    b.closest('tr').style.opacity = .4; b.disabled = true;
    const id = b.dataset.del; await dbDel('stock', id); S.stock = S.stock.filter(s => s.id !== id); await markChanged();
  });
  const r = await p;
  if (r.value === 'save') {
    Object.assign(m, {bioland: r.data.bio, checked: r.data.date || (r.data.bio && !m.checked ? today() : m.checked), note: r.data.note, doc});
    await dbPut('mittel', m); await markChanged();
  }
  renderStock();
  if (r.value === 'in') { if (await zugangDialog(m.name, (units.find(u => u.tracked) || units[0] || {}).unit)) mittelDialog(m.name); }
  if (r.value === 'inv') {
    const u0 = units.find(u => u.tracked) || units[0] || {unit: ''};
    const q = await dialog('Inventur: ' + m.name, '<label>Tatsächlicher Bestand<input id="iv-qty" inputmode="decimal"></label><label>Einheit<input id="iv-unit" list="dl-unit" value="' + esc(u0.unit) + '"></label><p id="iv-err" class="msg err"></p>',
      [{label: 'Abbrechen', value: false}, {label: 'Übernehmen', value: true, cls: 'primary', check: () => { const ok = Number.isFinite(num($('iv-qty').value)) && $('iv-unit').value.trim(); $('iv-err').textContent = ok ? '' : 'Bitte Menge und Einheit angeben.'; return !!ok; },
        collect: () => ({qty: num($('iv-qty').value), unit: $('iv-unit').value.trim()})}]);
    if (q.value) {
      const cur = stockOf(m.name, q.data.unit).qty, diff = round(q.data.qty - cur, 3);
      if (diff !== 0 || !stockOf(m.name, q.data.unit).tracked) await addStock({name: m.name, unit: q.data.unit, qty: diff, date: today(), type: 'inventur', note: 'Ist ' + fmt(q.data.qty, 3)});
      renderStock(); mittelDialog(m.name);
    }
  }
}

/* ---------- Kartei ---------- */
function fillFilters() {
  const keep = id => $(id).value;
  const fv = keep('f-field'), kv = keep('f-kultur'), mv = keep('f-mittel');
  const ids = new Set(S.fields.map(f => f.id));
  const gone = uniq(S.entries.filter(e => !ids.has(e.fieldId)).map(e => e.fieldId + '\u0000' + e.fieldName));
  $('f-field').innerHTML = '<option value="">Alle Schläge</option>' + sortFields(S.fields).map(f => '<option value="' + esc(f.id) + '">' + esc(fieldLabel(f)) + '</option>').join('') +
    gone.map(g => { const [id, n] = g.split('\u0000'); return '<option value="' + esc(id) + '">(gelöscht) ' + esc(n) + '</option>'; }).join('');
  $('f-kultur').innerHTML = '<option value="">Alle Kulturen</option>' + uniq(S.entries.map(e => e.kultur)).map(k => '<option>' + esc(k) + '</option>').join('');
  $('f-mittel').innerHTML = '<option value="">Alle Betriebsmittel</option>' + usedMittel().map(k => '<option>' + esc(k) + '</option>').join('');
  $('f-field').value = fv; $('f-kultur').value = kv; $('f-mittel').value = mv;
}
function filtered() {
  const fF = $('f-field').value, from = $('f-from').value, to = $('f-to').value, k = $('f-kultur').value.toLowerCase(), m = $('f-mittel').value.toLowerCase();
  return S.entries.filter(e => (!fF || e.fieldId === fF) && (!from || e.date >= from) && (!to || e.date <= to) &&
    (!k || (e.kultur || '').toLowerCase() === k) && (!m || (e.items || []).some(i => i.name.toLowerCase() === m)))
    .sort((a, b) => b.date.localeCompare(a.date) || (b.created || 0) - (a.created || 0));
}
function renderList() {
  fillFilters();
  const list = filtered();
  const n = ['f-field', 'f-from', 'f-to', 'f-kultur', 'f-mittel'].filter(id => $(id).value).length;
  $('filterInfo').textContent = n ? '(' + n + ' aktiv)' : '';
  $('listCount').textContent = list.length + ' von ' + S.entries.length + ' Einträgen';
  const fname = e => { const f = S.fields.find(x => x.id === e.fieldId); return f ? fieldLabel(f) : (e.fieldNr ? e.fieldNr + ' · ' : '') + e.fieldName + ' (gelöscht)'; };
  $('entryList').innerHTML = list.length ? list.map(e => '<li data-id="' + esc(e.id) + '"><b>' + esc(deDate(e.date)) + ' · ' + esc(e.measure) + '</b>' +
    '<div class="meta">' + esc(fname(e)) + (e.kultur ? ' · ' + esc(e.kultur) : '') + (Number.isFinite(e.area) ? ' · ' + fmt(e.area, 4) + ' ha' : '') + '</div>' +
    ((e.items || []).length ? '<ul class="its">' + e.items.map(i => '<li>' + esc(i.name) + (Number.isFinite(i.rate) ? ': ' + fmt(i.rate, 3) + ' ' + esc(i.unit) + '/ha' + (Number.isFinite(i.total) ? ' = ' + fmt(i.total, 3) + ' ' + esc(i.unit) : '') : '') + '</li>').join('') + '</ul>' : '') +
    (e.note ? '<div class="meta">' + esc(e.note) + '</div>' : '') + '</li>').join('') : '<p class="note">Keine Einträge.</p>';
}
['f-field', 'f-from', 'f-to', 'f-kultur', 'f-mittel'].forEach(id => $(id).onchange = renderList);
$('f-reset').onclick = () => { ['f-field', 'f-from', 'f-to', 'f-kultur', 'f-mittel'].forEach(id => $(id).value = ''); renderList(); };
$('entryList').onclick = ev => { const li = ev.target.closest('li[data-id]'); if (li) editEntry(li.dataset.id); };

/* ---------- CSV ---------- */
function csv(entries) {
  const q = v => { const s = String(v ?? ''); return /[;"\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
  const n = (v, d) => Number.isFinite(v) ? String(round(v, d)).replace('.', ',') : '';
  const rows = [['Datum', 'Schlag-Nr.', 'Schlag', 'Arbeitsmaßnahme', 'Kultur', 'Bearbeitete Fläche (ha)', 'Betriebsmittel', 'Aufwandmenge je ha', 'Einheit', 'Gesamtmenge', 'Bemerkung']];
  entries.slice().sort((a, b) => a.date.localeCompare(b.date) || (a.created || 0) - (b.created || 0)).forEach(e => {
    const f = S.fields.find(x => x.id === e.fieldId);
    const base = [deDate(e.date), f ? f.nr : e.fieldNr, f ? f.name : e.fieldName, e.measure, e.kultur, n(e.area, 4)];
    const its = (e.items || []).length ? e.items : [{name: '', rate: null, unit: '', total: null}];
    its.forEach(i => rows.push([...base, i.name, n(i.rate, 6), i.unit, n(i.total, 3), e.note]));
  });
  return '\uFEFF' + rows.map(r => r.map(q).join(';')).join('\r\n') + '\r\n';
}
async function exportCSV(entries) {
  if (!entries.length) return infoDlg('CSV-Export', 'Keine Einträge zum Exportieren.');
  await saveFile(new Blob([csv(entries)], {type: 'text/csv;charset=utf-8'}), 'Schlagkartei_' + today() + '.csv');
}
$('csvBtn').onclick = () => exportCSV(filtered());
$('d-csv').onclick = () => exportCSV(S.entries);

/* ---------- PDF / Drucken ---------- */
function filterText() {
  const parts = [];
  const from = $('f-from').value, to = $('f-to').value;
  if (from || to) parts.push('Zeitraum: ' + (from ? deDate(from) : '…') + ' – ' + (to ? deDate(to) : '…'));
  if ($('f-kultur').value) parts.push('Kultur: ' + $('f-kultur').value);
  if ($('f-mittel').value) parts.push('Betriebsmittel: ' + $('f-mittel').value);
  return parts.join(' · ');
}
function pdfFooter(doc, title) {
  const n = doc.getNumberOfPages(), farm = (S.meta.farm || '').trim();
  for (let i = 1; i <= n; i++) {
    doc.setPage(i); doc.setFontSize(8); doc.setTextColor(110); doc.setFont('helvetica', 'normal');
    doc.text((title ? title + ' · ' : '') + 'Erstellt am ' + deDate(today()) + (farm ? ' · ' + farm : ''), 14, 203);
    doc.text('Seite ' + i + ' von ' + n, 283, 203, {align: 'right'});
  }
  doc.setTextColor(0);
}
function buildPDF(entries, filterInfo, docIn) {
  const {jsPDF} = window.jspdf;
  const doc = docIn || new jsPDF({orientation: 'landscape', unit: 'mm', format: 'a4'});
  const groups = new Map();
  entries.slice().sort((a, b) => a.date.localeCompare(b.date) || (a.created || 0) - (b.created || 0)).forEach(e => {
    if (!groups.has(e.fieldId)) groups.set(e.fieldId, []); groups.get(e.fieldId).push(e);
  });
  const known = sortFields(S.fields).filter(f => groups.has(f.id)).map(f => f.id);
  const order = [...known, ...[...groups.keys()].filter(id => !known.includes(id))];
  const farm = (S.meta.farm || '').trim(), created = deDate(today());
  order.forEach((fid, gi) => {
    const list = groups.get(fid), f = S.fields.find(x => x.id === fid), e0 = list[0];
    if (gi || docIn) doc.addPage();
    doc.setFont('helvetica', 'bold'); doc.setFontSize(16);
    doc.text('Schlagkartei – ' + (f ? fieldLabel(f) : (e0.fieldNr ? e0.fieldNr + ' · ' : '') + e0.fieldName + ' (gelöscht)'), 14, 16);
    doc.setFont('helvetica', 'normal'); doc.setFontSize(10);
    const info = [farm ? 'Betrieb: ' + farm : '', f && Number.isFinite(fieldArea(f)) ? 'Schlagfläche: ' + fmt(fieldArea(f), 4) + ' ha' : '', f && f.kultur ? 'Kultur: ' + f.kultur : '', filterInfo].filter(Boolean).join('   ·   ');
    doc.text(info, 14, 23);
    const body = [];
    list.forEach(e => {
      const its = (e.items || []).length ? e.items : [null];
      its.forEach((i, k) => {
        const row = [];
        if (k === 0) {
          const span = its.length;
          row.push({content: deDate(e.date), rowSpan: span}, {content: e.measure, rowSpan: span}, {content: e.kultur || '', rowSpan: span}, {content: Number.isFinite(e.area) ? fmt(e.area, 4) : '', rowSpan: span});
        }
        row.push(i ? i.name : '', i && Number.isFinite(i.rate) ? fmt(i.rate, 3) : '', i ? i.unit : '', i && Number.isFinite(i.total) ? fmt(i.total, 3) : '');
        if (k === 0) row.push({content: e.note || '', rowSpan: its.length});
        body.push(row);
      });
    });
    doc.autoTable({startY: 27, head: [['Datum', 'Arbeitsmaßnahme', 'Kultur', 'Fläche (ha)', 'Betriebsmittel', 'Menge je ha', 'Einheit', 'Gesamtmenge', 'Bemerkung']], body,
      theme: 'grid', styles: {font: 'helvetica', fontSize: 9, cellPadding: 1.6, valign: 'top', lineColor: [170, 170, 170], lineWidth: .2},
      headStyles: {fillColor: [36, 69, 47], textColor: 255}, columnStyles: {0: {cellWidth: 20}, 3: {halign: 'right', cellWidth: 18}, 5: {halign: 'right', cellWidth: 22}, 6: {cellWidth: 16}, 7: {halign: 'right', cellWidth: 27}, 8: {cellWidth: 55}},
      margin: {left: 14, right: 14, bottom: 16}});
    const sums = new Map();
    list.forEach(e => (e.items || []).forEach(i => { if (!Number.isFinite(i.total)) return; const k = i.name + '\u0000' + i.unit; sums.set(k, (sums.get(k) || 0) + i.total); }));
    if (sums.size) {
      doc.autoTable({startY: doc.lastAutoTable.finalY + 6, head: [['Summe Betriebsmittel', 'Gesamtmenge', 'Einheit']],
        body: [...sums.entries()].sort((a, b) => a[0].localeCompare(b[0], 'de')).map(([k, v]) => { const [n, u] = k.split('\u0000'); return [n, fmt(v, 3), u]; }),
        theme: 'grid', tableWidth: 130, styles: {fontSize: 9, cellPadding: 1.6, lineColor: [170, 170, 170], lineWidth: .2}, headStyles: {fillColor: [58, 107, 71], textColor: 255}, columnStyles: {1: {halign: 'right'}},
        margin: {left: 14, bottom: 16}});
    }
  });
  if (!docIn) pdfFooter(doc);
  return doc;
}
async function exportPDF(entries, filterInfo) {
  if (!entries.length) return infoDlg('PDF', 'Keine Einträge für das PDF.');
  if (!window.jspdf) return infoDlg('PDF', 'PDF-Funktion konnte nicht geladen werden. App einmal online öffnen.');
  const doc = buildPDF(entries, filterInfo);
  await saveFile(doc.output('blob'), 'Schlagkartei_' + today() + '.pdf');
}
$('pdfBtn').onclick = () => exportPDF(filtered(), filterText());
$('d-pdf').onclick = () => exportPDF(S.entries, '');
$('d-farm').onchange = e => setMeta('farm', e.target.value.trim());

/* ---------- Rechnungen: hochladen, Texterkennung, Positionen buchen ---------- */
const absUrl = p => new URL(p, location.href).href;
function loadScript(src) {
  return new Promise((res, rej) => { if (document.querySelector('script[src="' + src + '"]')) return res(); const sc = document.createElement('script'); sc.src = src; sc.onload = res; sc.onerror = () => rej(new Error('Laden fehlgeschlagen: ' + src)); document.head.appendChild(sc); });
}
async function imageToJpeg(file, maxSide = 2200) {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => rej(new Error('Bild konnte nicht gelesen werden.')); i.src = url; });
    const k = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
    const c = document.createElement('canvas'); c.width = Math.round(img.naturalWidth * k); c.height = Math.round(img.naturalHeight * k);
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    const blob = await new Promise(r => c.toBlob(r, 'image/jpeg', 0.82));
    return {blob, canvas: c};
  } finally { URL.revokeObjectURL(url); }
}
let ocrWorker = null;
async function ocr(canvasOrBlob, progress) {
  await loadScript('vendor/ocr/tesseract.min.js');
  if (!ocrWorker) {
    ocrWorker = await Tesseract.createWorker('deu', 1, {workerPath: absUrl('vendor/ocr/worker.min.js'), corePath: absUrl('vendor/ocr/core'), langPath: absUrl('vendor/ocr/lang'), workerBlobURL: false,
      logger: m => { if (progress && m.status === 'recognizing text') progress(m.progress); }});
  }
  const r = await ocrWorker.recognize(canvasOrBlob);
  return r.data.text || '';
}
async function pdfText(data, progress) {
  await loadScript('vendor/pdf.min.js');
  pdfjsLib.GlobalWorkerOptions.workerSrc = 'vendor/pdf.worker.min.js';
  const pdf = await pdfjsLib.getDocument({data: new Uint8Array(data.slice(0))}).promise;
  let text = '';
  for (let i = 1; i <= Math.min(pdf.numPages, 6); i++) {
    const page = await pdf.getPage(i), tc = await page.getTextContent();
    // Zeilen anhand der y-Position bilden
    const rows = new Map();
    tc.items.forEach(it => { const y = Math.round(it.transform[5] / 3); if (!rows.has(y)) rows.set(y, []); rows.get(y).push(it); });
    let pageText = [...rows.entries()].sort((a, b) => b[0] - a[0]).map(([, its]) => its.sort((a, b) => a.transform[4] - b.transform[4]).map(it => it.str).join(' ')).join('\n');
    if (pageText.replace(/\s/g, '').length < 30) { // gescannte PDF-Seite → Texterkennung
      const vp = page.getViewport({scale: 2}), c = document.createElement('canvas'); c.width = vp.width; c.height = vp.height;
      await page.render({canvasContext: c.getContext('2d'), viewport: vp}).promise;
      pageText = await ocr(c, progress);
    }
    text += pageText + '\n';
  }
  return text;
}
const UNIT_RE = '(kg|dt|t|to|l|ltr|liter|m³|m3|stk|stück|st)';
const UNIT_MAP = {to: 't', ltr: 'l', liter: 'l', m3: 'm³', 'stück': 'Stk', st: 'Stk', stk: 'Stk'};
const numDE = s => { s = String(s).trim(); if (/^\d{1,3}(\.\d{3})+(,\d+)?$/.test(s)) s = s.replace(/\./g, ''); return num(s); };
/** Rechnungstext → Kopfdaten und Positionsvorschläge (Heuristik, wird vom Nutzer geprüft). */
function parseInvoice(text) {
  const lines = text.split(/\r?\n/).map(l => l.replace(/\s+/g, ' ').trim()).filter(Boolean);
  const head = {supplier: '', nr: '', date: ''};
  head.supplier = (lines.find(l => /[A-Za-zÄÖÜäöü]{3}/.test(l) && !/rechnung|seite|datum/i.test(l)) || '').slice(0, 80);
  const nrM = text.match(/(?:Rechnungs?|Beleg)[\s-]*(?:nummer|nr\.?|no\.?)\s*[:.]?\s*([A-Z0-9][\w\/-]{2,})/i); if (nrM) head.nr = nrM[1];
  const dM = text.match(/(?:Rechnungsdatum|Datum)\s*[:.]?\s*(\d{1,2})\.(\d{1,2})\.(\d{2,4})/i) || text.match(/\b(\d{1,2})\.(\d{1,2})\.(20\d{2})\b/);
  if (dM) { const y = dM[3].length === 2 ? '20' + dM[3] : dM[3]; head.date = y + '-' + dM[2].padStart(2, '0') + '-' + dM[1].padStart(2, '0'); }
  const skip = /summe|gesamt|netto|brutto|mwst|ust|steuer|rabatt|skonto|iban|bic|tel|fax|fracht|porto|zahlbar|übertrag|seite/i;
  const items = [];
  const packRe = new RegExp('(\\d+(?:[.,]\\d+)?)\\s*(?:x\\s*)?(?:sack|säcke|sä\\.|gebinde|kanister|bigbag|big bag|ballen|eimer|pal\\.?|palette[n]?)\\s*(?:à|á|ä|a|@|zu|je|x)?\\s*(\\d+(?:[.,]\\d+)?)\\s*' + UNIT_RE + '\\b', 'i');
  const qtyRe = new RegExp('(\\d{1,3}(?:\\.\\d{3})+(?:,\\d+)?|\\d+(?:,\\d+)?)\\s*' + UNIT_RE + '\\b', 'i');
  for (const l of lines) {
    if (skip.test(l) || !/[A-Za-zÄÖÜäöü]{4}/.test(l)) continue;
    let qty, unit, m = l.match(packRe);
    if (m) { qty = numDE(m[1]) * numDE(m[2]); unit = m[3]; }
    else if ((m = l.match(qtyRe))) { qty = numDE(m[1]); unit = m[2]; }
    else continue;
    if (!Number.isFinite(qty) || qty <= 0) continue;
    unit = UNIT_MAP[unit.toLowerCase()] || unit.toLowerCase();
    const name = l.replace(/\d+[.,]?\d*\s*(%|€|eur)?/gi, ' ').replace(new RegExp('\\b' + UNIT_RE + '\\b', 'gi'), ' ').replace(/\b(sack|säcke|gebinde|kanister|bigbag|ballen|eimer|à|je|zu|x|pos|art|nr)\b\.?/gi, ' ')
      .replace(/[^A-Za-zÄÖÜäöüß\- ]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
    if (name.length < 3) continue;
    const known = allMittel().find(x => name.toLowerCase().includes(x.toLowerCase()) || x.toLowerCase().includes(name.toLowerCase()));
    items.push({name: known || name, qty: round(qty, 3), unit});
  }
  return {head, items};
}
function invRowHTML(it, k) {
  return '<div class="item inv-row"><label class="full"><span style="display:flex;gap:10px;align-items:center"><input type="checkbox" class="iv-on" checked style="width:24px;min-height:24px;margin:0"> Position ' + (k + 1) + '</span><input class="iv-name" list="dl-mittel" value="' + esc(it.name) + '"></label>' +
    '<label>Menge<input class="iv-qty" inputmode="decimal" value="' + (Number.isFinite(it.qty) ? fmt(it.qty, 3) : '') + '"></label><label>Einheit<input class="iv-unit" list="dl-unit" value="' + esc(it.unit || '') + '"></label></div>';
}
async function invoiceUpload(file) {
  $('l-scan-state').textContent = 'Rechnung wird gelesen …';
  let stored, text = '';
  try {
    if (/pdf/i.test(file.type) || /\.pdf$/i.test(file.name)) {
      const data = await file.arrayBuffer();
      stored = {name: file.name, type: 'application/pdf', data};
      text = await pdfText(data, p => $('l-scan-state').textContent = 'Texterkennung … ' + Math.round(p * 100) + ' %');
    } else {
      const {blob, canvas} = await imageToJpeg(file);
      stored = {name: (file.name || 'Rechnung').replace(/\.\w+$/, '') + '.jpg', type: 'image/jpeg', data: await blob.arrayBuffer()};
      text = await ocr(canvas, p => $('l-scan-state').textContent = 'Texterkennung … ' + Math.round(p * 100) + ' %');
    }
  } catch (e) {
    console.error(e);
    if (!stored) { $('l-scan-state').textContent = ''; return infoDlg('Rechnung', 'Die Datei konnte nicht gelesen werden: ' + (e.message || e)); }
    text = '';
  }
  $('l-scan-state').textContent = '';
  const {head, items} = parseInvoice(text);
  const html = '<p class="note">' + (items.length ? items.length + ' Positionen erkannt. Bitte prüfen und korrigieren.' : 'Keine Positionen erkannt – bitte von Hand eintragen.') + '</p>' +
    '<label>Lieferant<input id="iv-sup" value="' + esc(head.supplier) + '"></label><div class="row"><label>Rechnungs-Nr.<input id="iv-nr" value="' + esc(head.nr) + '"></label><label>Datum<input type="date" id="iv-date" value="' + esc(head.date || today()) + '"></label></div>' +
    '<div id="iv-rows">' + items.map(invRowHTML).join('') + '</div><button type="button" id="iv-add" class="ghost" style="width:100%;margin-top:8px">+ Position</button>' +
    (text.trim() ? '<details style="margin-top:12px"><summary>Erkannter Text</summary><pre style="white-space:pre-wrap;font-size:13px">' + esc(text.slice(0, 6000)) + '</pre></details>' : '') + '<p id="iv-err" class="msg err"></p>';
  const p = dialog('Rechnung buchen', html, [{label: 'Abbrechen', value: false}, {label: 'Nur Rechnung ablegen', value: 'file', collect: () => readInv(false)},
    {label: 'Positionen einbuchen', value: true, cls: 'primary', check: () => { const r = readInv(true); return !!r; }, collect: () => readInv(true)}]);
  $('iv-add').onclick = () => { $('iv-rows').insertAdjacentHTML('beforeend', invRowHTML({name: '', qty: NaN, unit: ''}, $('iv-rows').children.length)); };
  const r = await p;
  if (!r.value) return;
  const inv = {id: uid(), supplier: r.data.supplier, nr: r.data.nr, date: r.data.date, file: stored, text: text.slice(0, 20000), created: Date.now()};
  await dbPut('invoices', inv); S.invoices.push(inv);
  if (r.value === true) for (const it of r.data.items) {
    const m = mittelRec(it.name);
    await addStock({name: m ? m.name : it.name, qty: it.qty, unit: it.unit, date: inv.date, type: 'in', invoiceId: inv.id, note: 'Rechnung ' + (inv.nr || '') + (inv.supplier ? ' – ' + inv.supplier : '')});
  }
  await markChanged(); renderStock();
  infoDlg('Rechnung', r.value === true ? r.data.items.length + ' Positionen eingebucht, Rechnung abgelegt.' : 'Rechnung abgelegt.');
}
function readInv(withItems) {
  const items = [];
  for (const row of document.querySelectorAll('#iv-rows .inv-row')) {
    if (!row.querySelector('.iv-on').checked) continue;
    const name = row.querySelector('.iv-name').value.trim(), qty = num(row.querySelector('.iv-qty').value), unit = row.querySelector('.iv-unit').value.trim();
    if (!name && !row.querySelector('.iv-qty').value.trim()) continue;
    if (withItems && (!name || !Number.isFinite(qty) || qty <= 0 || !unit)) { $('iv-err').textContent = 'Jede angehakte Position braucht Mittel, Menge und Einheit.'; return null; }
    items.push({name, qty, unit});
  }
  if (withItems && !items.length) { $('iv-err').textContent = 'Keine Position angehakt.'; return null; }
  return {supplier: $('iv-sup').value.trim(), nr: $('iv-nr').value.trim(), date: $('iv-date').value || today(), items};
}
$('l-scan').onclick = () => $('invFile').click();
$('invFile').onchange = ev => { const f = ev.target.files[0]; ev.target.value = ''; if (f) invoiceUpload(f); };
function renderInvoices() {
  const list = S.invoices.slice().sort((a, b) => (b.date || '').localeCompare(a.date || ''));
  $('invList').innerHTML = list.length ? list.map(i => {
    const n = S.stock.filter(s => s.invoiceId === i.id).length;
    return '<li data-inv="' + esc(i.id) + '"><b>' + esc(deDate(i.date)) + ' · ' + esc(i.supplier || 'Rechnung') + '</b><div class="meta">' + (i.nr ? 'Nr. ' + esc(i.nr) + ' · ' : '') + n + ' Positionen eingebucht</div></li>';
  }).join('') : '<p class="note">Noch keine Rechnungen.</p>';
}
$('invList').onclick = async ev => {
  const li = ev.target.closest('li[data-inv]'); if (!li) return;
  const inv = S.invoices.find(i => i.id === li.dataset.inv); if (!inv) return;
  const mv = S.stock.filter(s => s.invoiceId === inv.id);
  const r = await dialog(inv.supplier || 'Rechnung', '<p>' + (inv.nr ? 'Nr. ' + esc(inv.nr) + ' · ' : '') + esc(deDate(inv.date)) + '</p>' +
    (mv.length ? '<table class="mv">' + mv.map(x => '<tr><td>' + esc(x.name) + '</td><td class="n">' + fmt(x.qty, 3) + ' ' + esc(x.unit) + '</td></tr>').join('') + '</table>' : '<p class="note">Keine Positionen eingebucht.</p>'),
    [{label: 'Rechnung öffnen', value: 'open', cls: 'primary'}, {label: 'Rechnung löschen', value: 'del', cls: 'danger'}, {label: 'Schließen', value: 'close'}]);
  if (r.value === 'open') saveFile(new Blob([inv.file.data], {type: inv.file.type}), inv.file.name);
  if (r.value === 'del') {
    const both = mv.length ? (await dialog('Rechnung löschen?', '<p>Sollen auch die ' + mv.length + ' eingebuchten Positionen aus dem Lager entfernt werden?</p>', [{label: 'Abbrechen', value: 'x'}, {label: 'Nur Rechnung', value: 'inv'}, {label: 'Rechnung und Buchungen', value: 'all', cls: 'danger'}])).value
      : (await confirmDlg('Rechnung löschen?', 'Die Rechnung wird gelöscht.', 'Löschen', 'danger')) ? 'inv' : 'x';
    if (both === 'x') return;
    if (both === 'all') for (const x of mv) { await dbDel('stock', x.id); S.stock = S.stock.filter(s => s.id !== x.id); }
    else for (const x of mv) { delete x.invoiceId; await dbPut('stock', x); }
    await dbDel('invoices', inv.id); S.invoices = S.invoices.filter(i => i.id !== inv.id);
    await markChanged(); renderStock();
  }
};

/* ---------- Ökokontrolle: Gesamtunterlagen als PDF ---------- */
function kontrolleRange() { return {from: $('k-from').value || '0000-01-01', to: $('k-to').value || '9999-12-31'}; }
function setYear(y) { $('k-from').value = y + '-01-01'; $('k-to').value = y + '-12-31'; }
$('k-thisyear').onclick = () => setYear(new Date().getFullYear());
$('k-lastyear').onclick = () => setYear(new Date().getFullYear() - 1);
/** Alle Lagerbewegungen (Zugänge, Inventur, Ausbuchungen aus der Kartei). */
function allMoves() {
  const mv = S.stock.map(s => ({date: s.date, name: s.name, unit: s.unit, qty: s.qty, kind: s.type === 'inventur' ? 'Inventur' : 'Zugang', ref: s.note || '', invoiceId: s.invoiceId || null}));
  S.entries.forEach(e => (e.items || []).forEach(i => { if (Number.isFinite(i.total)) mv.push({date: e.date, name: i.name, unit: i.unit, qty: -i.total, kind: 'Ausbuchung', ref: e.measure + ', Schlag ' + (e.fieldNr ? e.fieldNr + ' ' : '') + e.fieldName}); }));
  return mv.sort((a, b) => a.date.localeCompare(b.date));
}
async function buildKontrollePDF() {
  const {jsPDF} = window.jspdf;
  const {from, to} = kontrolleRange();
  const inR = d => d >= from && d <= to;
  const zeitraum = (from > '0000-01-01' ? deDate(from) : 'Beginn') + ' – ' + (to < '9999-12-31' ? deDate(to) : deDate(today()));
  const farm = (S.meta.farm || '').trim();
  const doc = new jsPDF({orientation: 'landscape', unit: 'mm', format: 'a4'});
  const T = {theme: 'grid', styles: {fontSize: 9, cellPadding: 1.6, lineColor: [170, 170, 170], lineWidth: .2}, headStyles: {fillColor: [36, 69, 47], textColor: 255}, margin: {left: 14, right: 14, bottom: 16}};
  const h1 = (t, sub) => { doc.setFont('helvetica', 'bold'); doc.setFontSize(16); doc.text(t, 14, 16); doc.setFont('helvetica', 'normal'); doc.setFontSize(10); if (sub) doc.text(sub, 14, 23); };
  // Anhänge festlegen
  const entries = S.entries.filter(e => inR(e.date));
  const moves = allMoves();
  const movesR = moves.filter(m => inR(m.date));
  const usedNames = new Set(movesR.map(m => mkey(m.name)));
  const invs = S.invoices.filter(i => inR(i.date || '')).sort((a, b) => (a.date || '').localeCompare(b.date || ''));
  const mittel = S.mittel.filter(m => usedNames.has(m.id)).sort((a, b) => a.name.localeCompare(b.name, 'de'));
  const att = [];
  invs.forEach(i => att.push({key: 'inv:' + i.id, label: 'Rechnung ' + deDate(i.date) + ' ' + (i.supplier || '') + (i.nr ? ' Nr. ' + i.nr : ''), file: i.file}));
  mittel.filter(m => m.doc).forEach(m => att.push({key: 'mit:' + m.id, label: 'Nachweis ' + m.name + ' (' + m.doc.name + ')', file: m.doc}));
  att.forEach((a, k) => a.no = 'A' + (k + 1));
  const attNo = key => (att.find(a => a.key === key) || {}).no || '';
  // Deckblatt
  doc.setFont('helvetica', 'bold'); doc.setFontSize(24); doc.text('Unterlagen für die Öko-Kontrolle', 14, 30);
  doc.setFont('helvetica', 'normal'); doc.setFontSize(13);
  doc.text(['Betrieb: ' + (farm || '–'), 'Zeitraum: ' + zeitraum, 'Erstellt am: ' + deDate(today())], 14, 44);
  doc.autoTable({...T, startY: 70, tableWidth: 180, head: [['Inhalt', 'Umfang']], body: [
    ['1. Schlagverzeichnis', S.fields.length + ' Schläge, ' + fmt(S.fields.reduce((s, f) => s + (Number.isFinite(fieldArea(f)) ? fieldArea(f) : 0), 0), 2) + ' ha'],
    ['2. Betriebsmittel: Bioland-Konformität und Lagerbilanz', mittel.length + ' Betriebsmittel'],
    ['3. Lagerbuch (alle Buchungen)', movesR.length + ' Buchungen'],
    ['4. Rechnungen', invs.length + ' Rechnungen'],
    ['5. Schlagkartei (Maßnahmen je Schlag)', entries.length + ' Einträge'],
    ['Anhang', att.length + ' Dokumente (Rechnungen, Nachweise)']]});
  // 1 Schlagverzeichnis
  const y1 = from > '0000-01-01' ? yearOf(from) : Math.min(yearOf(today()), ...S.entries.map(e => yearOf(e.date)));
  const y2 = to < '9999-12-31' ? yearOf(to) : yearOf(today());
  const yrsP = []; for (let y = y1; y <= y2; y++) yrsP.push(y);
  doc.addPage(); h1('1. Schlagverzeichnis und Bewirtschaftung', 'Zeitraum ' + zeitraum + ' · auch nur zeitweise bewirtschaftete, gepachtete und unterverpachtete Schläge');
  const fs = sortFields(S.fields).filter(f => yrsP.some(y => isActive(f, y) || (f.years || {})[y]) || S.entries.some(e => e.fieldId === f.id && inR(e.date)));
  const stTxt = f => yrsP.map(y => { const st = fieldStatus(f, y); return yrsP.length > 1 ? y + ': ' + (st.active ? 'bewirtschaftet' : st.label) : (st.active ? 'bewirtschaftet' : st.label); }).join('\n');
  doc.autoTable({...T, startY: 27, head: [['Nr.', 'Schlag', 'Besitz', 'Kultur ' + y2, 'Fläche (ha)', 'Status im Zeitraum']], body: fs.map(f => [f.nr || '', f.name || '', TENURE[f.tenure] || 'Eigentum', kulturIn(f, y2), Number.isFinite(fieldArea(f)) ? fmt(fieldArea(f), 4) + (Number.isFinite(f.areaManual) ? ' (m)' : '') : '', stTxt(f)]),
    foot: [['', 'Bewirtschaftet ' + y2, '', '', fmt(fs.filter(f => isActive(f, y2)).reduce((s, f) => s + (Number.isFinite(fieldArea(f)) ? fieldArea(f) : 0), 0), 4), '']], footStyles: {fillColor: [227, 236, 228], textColor: 20, fontStyle: 'bold'}, columnStyles: {4: {halign: 'right'}}});
  // Fruchtfolge (letzte 5 Jahre bis Zeitraumende)
  const ffY = []; for (let y = y2 - 4; y <= y2; y++) ffY.push(y);
  doc.autoTable({...T, startY: doc.lastAutoTable.finalY + 8, head: [['Fruchtfolge', ...ffY.map(String)]],
    body: fs.map(f => [fieldLabel(f), ...ffY.map(y => { const st = fieldStatus(f, y), k = kulturIn(f, y); return st.active ? k : (/unterverpachtet/.test(st.label) ? 'unterverp.' + (k ? ' (' + k + ')' : '') : '–'); })])});
  // 2 Betriebsmittel-Übersicht
  doc.addPage(); h1('2. Betriebsmittel: Bioland-Konformität und Lagerbilanz', 'Zeitraum ' + zeitraum + ' · Konformität laut FiBL-Betriebsmittelliste (betriebsmittelliste.de), Prüfungsstandard Bioland');
  const units = new Map();
  moves.forEach(m => { const k = skey(m.name, m.unit); if (!units.has(k)) units.set(k, {name: m.name, unit: m.unit}); });
  const bilanz = [...units.values()].filter(u => usedNames.has(mkey(u.name))).sort((a, b) => a.name.localeCompare(b.name, 'de')).map(u => {
    const ms = moves.filter(m => skey(m.name, m.unit) === skey(u.name, u.unit));
    const sum = f => round(ms.filter(f).reduce((s, m) => s + m.qty, 0), 3);
    const start = sum(m => m.date < from), zu = sum(m => inR(m.date) && m.kind === 'Zugang'), ab = sum(m => inR(m.date) && m.kind === 'Ausbuchung'), inv = sum(m => inR(m.date) && m.kind === 'Inventur');
    const tracked = ms.some(m => m.kind !== 'Ausbuchung');
    const mr = mittelRec(u.name);
    return [u.name, mr && mr.bioland === 'ja' ? 'konform' : mr && mr.bioland === 'nein' ? 'NICHT konform' : 'ungeprüft', mr && mr.checked ? deDate(mr.checked) : '', attNo('mit:' + mkey(u.name)), u.unit,
      tracked ? fmt(start, 3) : '–', fmt(zu, 3), fmt(Math.abs(ab), 3), inv ? fmt(inv, 3) : '', tracked ? fmt(start + zu + ab + inv, 3) : '–'];
  });
  doc.autoTable({...T, startY: 27, head: [['Betriebsmittel', 'Bioland', 'geprüft am', 'Nachweis', 'Einheit', 'Anfangsbestand', 'Zugänge', 'Verbrauch', 'Inventur', 'Endbestand']], body: bilanz.length ? bilanz : [['Keine Betriebsmittel im Zeitraum', '', '', '', '', '', '', '', '', '']],
    columnStyles: {5: {halign: 'right'}, 6: {halign: 'right'}, 7: {halign: 'right'}, 8: {halign: 'right'}, 9: {halign: 'right'}},
    didParseCell: d => { if (d.section === 'body' && d.column.index === 1 && /NICHT/.test(d.cell.raw)) d.cell.styles.textColor = [179, 38, 30]; }});
  // 3 Lagerbuch
  doc.addPage(); h1('3. Lagerbuch', 'Zeitraum ' + zeitraum + ' · Zugänge aus Rechnungen, Ausbuchungen aus der Schlagkartei, Inventurkorrekturen');
  doc.autoTable({...T, startY: 27, head: [['Datum', 'Betriebsmittel', 'Art', 'Menge', 'Einheit', 'Beleg / Verwendung', 'Anhang']],
    body: movesR.length ? movesR.map(m => [deDate(m.date), m.name, m.kind, (m.qty > 0 ? '+' : '') + fmt(m.qty, 3), m.unit, m.ref, m.invoiceId ? attNo('inv:' + m.invoiceId) : '']) : [['Keine Buchungen', '', '', '', '', '', '']],
    columnStyles: {0: {cellWidth: 22}, 3: {halign: 'right'}, 5: {cellWidth: 90}}});
  // 4 Rechnungen
  doc.addPage(); h1('4. Rechnungen', 'Zeitraum ' + zeitraum);
  doc.autoTable({...T, startY: 27, head: [['Datum', 'Lieferant', 'Rechnungs-Nr.', 'Eingebuchte Positionen', 'Anhang']],
    body: invs.length ? invs.map(i => [deDate(i.date), i.supplier || '', i.nr || '', S.stock.filter(s => s.invoiceId === i.id).map(s => s.name + ' ' + fmt(s.qty, 3) + ' ' + s.unit).join('\n'), attNo('inv:' + i.id)]) : [['Keine Rechnungen', '', '', '', '']],
    columnStyles: {3: {cellWidth: 110}}});
  // 5 Schlagkartei
  if (entries.length) buildPDF(entries, 'Zeitraum ' + zeitraum, doc);
  else { doc.addPage(); h1('5. Schlagkartei', 'Keine Einträge im Zeitraum ' + zeitraum); }
  pdfFooter(doc, 'Öko-Kontrolle ' + zeitraum);
  // Anhänge anfügen (pdf-lib)
  if (!att.length) return doc.output('arraybuffer');
  await loadScript('vendor/pdf-lib.min.js');
  const {PDFDocument, StandardFonts, rgb} = PDFLib;
  const out = await PDFDocument.load(doc.output('arraybuffer'));
  const font = await out.embedFont(StandardFonts.HelveticaBold);
  const label = (page, text) => { const {height} = page.getSize(); page.drawRectangle({x: 0, y: height - 22, width: page.getSize().width, height: 22, color: rgb(1, 1, 1), opacity: .85}); page.drawText(text.replace(/[^\u0020-\u00ff€–]/g, '?').slice(0, 110), {x: 12, y: height - 15, size: 10, font, color: rgb(.1, .25, .15)}); };
  for (const a of att) {
    const head = 'Anhang ' + a.no + ': ' + a.label;
    try {
      if (/pdf/.test(a.file.type)) {
        const src = await PDFDocument.load(a.file.data.slice(0), {ignoreEncryption: true});
        const pages = await out.copyPages(src, src.getPageIndices());
        pages.forEach((pg, k) => { out.addPage(pg); label(pg, head + (pages.length > 1 ? ' (Seite ' + (k + 1) + '/' + pages.length + ')' : '')); });
      } else {
        const img = /png/.test(a.file.type) ? await out.embedPng(a.file.data.slice(0)) : await out.embedJpg(a.file.data.slice(0));
        const pg = out.addPage([595.28, 841.89]), k = Math.min((595.28 - 40) / img.width, (841.89 - 70) / img.height);
        pg.drawImage(img, {x: (595.28 - img.width * k) / 2, y: 20, width: img.width * k, height: img.height * k}); label(pg, head);
      }
    } catch (e) {
      const pg = out.addPage([595.28, 841.89]); label(pg, head);
      pg.drawText('Dokument konnte nicht eingebettet werden (' + String(e.message || e).slice(0, 60) + ').', {x: 30, y: 780, size: 11, font});
    }
  }
  return await out.save();
}
$('k-pdf').onclick = async () => {
  const b = $('k-pdf'); b.disabled = true; const t = b.textContent; b.textContent = 'PDF wird erstellt …';
  try {
    const data = await buildKontrollePDF();
    const {from, to} = kontrolleRange();
    await saveFile(new Blob([data], {type: 'application/pdf'}), 'Oekokontrolle_' + (from > '0000' ? from.slice(0, 4) : '') + (to.slice(0, 4) !== from.slice(0, 4) && to < '9999' ? '-' + to.slice(0, 4) : '') + '_' + today() + '.pdf');
  } catch (e) { console.error(e); infoDlg('Ökokontrolle', 'PDF konnte nicht erstellt werden: ' + (e.message || e)); }
  finally { b.disabled = false; b.textContent = t; }
};

/* ---------- Sicherung ---------- */
function stripField(f) { const {_m, _mg, ...rest} = f; return rest; }
function ab2b64(buf) { const u = new Uint8Array(buf); let s = ''; for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000)); return btoa(s); }
function b642ab(b) { const s = atob(b), u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i); return u.buffer; }
async function backup() {
  const mittel = S.mittel.map(m => m.doc ? {...m, doc: {...m.doc, data: ab2b64(m.doc.data)}} : m);
  const invoices = S.invoices.map(i => ({...i, file: {...i.file, data: ab2b64(i.file.data)}}));
  const data = {app: 'schlagkartei', version: 3, created: new Date().toISOString(), farm: S.meta.farm || '', fields: S.fields.map(stripField), entries: S.entries, stock: S.stock, mittel, invoices};
  const ok = await saveFile(new Blob([JSON.stringify(data)], {type: 'application/json'}), 'Schlagkartei_Sicherung_' + today() + '.json');
  if (ok) { await setMeta('lastBackup', Date.now()); checkBackup(); if (current === 'daten') renderDaten(); }
}
$('d-backup').onclick = backup;
$('backupNow').onclick = backup;
$('d-restore').onclick = () => $('restoreFile').click();
$('restoreFile').onchange = async ev => {
  const file = ev.target.files[0]; ev.target.value = ''; if (!file) return;
  let d;
  try { d = JSON.parse(await file.text()); if (d.app !== 'schlagkartei' || !Array.isArray(d.fields) || !Array.isArray(d.entries)) throw 0; }
  catch { return infoDlg('Wiederherstellung', 'Die Datei ist keine gültige Schlagkartei-Sicherung.'); }
  if (!await confirmDlg('Sicherung wiederherstellen?', 'Alle aktuellen Daten auf diesem Gerät werden ersetzt durch: ' + d.fields.length + ' Schläge, ' + d.entries.length + ' Einträge, ' + (d.stock || []).length + ' Lagerbuchungen, ' + (d.invoices || []).length + ' Rechnungen (Stand ' + (d.created || '').slice(0, 10) + ').', 'Wiederherstellen', 'danger')) return;
  const meta = [{key: 'lastBackup', value: Date.now()}, {key: 'changedAt', value: 0}, {key: 'farm', value: d.farm || S.meta.farm || '', _u: stamp()}];
  ['measures', 'leaseMonths'].forEach(k => { if (S.meta[k] !== undefined) meta.push({key: k, value: S.meta[k], _u: stamp()}); });
  const mittel = (d.mittel || []).map(m => m.doc && typeof m.doc.data === 'string' ? {...m, doc: {...m.doc, data: b642ab(m.doc.data)}} : m);
  d.fields.forEach(migrateField);
  const invoices = (d.invoices || []).map(i => i.file && typeof i.file.data === 'string' ? {...i, file: {...i.file, data: b642ab(i.file.data)}} : i);
  const rs = {fields: d.fields, entries: d.entries, stock: d.stock || [], mittel, invoices}, tomb = [];
  for (const n of SYNC_STORES) {
    const keep = new Set(rs[n].map(x => x.id));
    rs[n].forEach(x => { x._u = stamp(); });
    S[n].forEach(x => { if (!keep.has(x.id)) tomb.push({k: n + '|' + x.id, s: n, id: x.id, t: stamp()}); });
  }
  await dbReplaceAll({...rs, meta, tomb});
  S.fields = d.fields; S.entries = d.entries; S.stock = d.stock || []; S.mittel = mittel; S.invoices = invoices; S.meta = {};
  meta.forEach(m => { S.meta[m.key] = m.value; });
  afterDataChange(); renderDaten(); syncSoon();
  infoDlg('Wiederherstellung', 'Daten wurden wiederhergestellt.');
};
function checkBackup() {
  const has = S.fields.length || S.entries.length || S.stock.length;
  const last = S.meta.lastBackup || 0, changed = S.meta.changedAt || 0;
  const days = last ? Math.floor((Date.now() - last) / 864e5) : null;
  const due = has && changed > last && (!last || days >= BACKUP_DAYS);
  $('backupBanner').hidden = !due; document.body.classList.toggle('banner', !!due);
  if (due) $('backupText').textContent = last ? 'Letzte Sicherung vor ' + days + ' Tagen.' : 'Noch keine Datensicherung.';
  document.querySelector('main').style.paddingTop = due ? 'calc(var(--top) + ' + (60 + $('backupBanner').offsetHeight) + 'px)' : '';
}
$('k-lease').onchange = async e => { const n = Math.max(0, Math.min(24, Math.round(Number(e.target.value)))); e.target.value = Number.isFinite(n) ? n : 3; await setMeta('leaseMonths', Number.isFinite(n) ? n : 3); checkLease(); };
function renderDaten() {
  $('k-lease').value = leaseMonths();
  if (!$('k-from').value && !$('k-to').value) setYear(new Date().getFullYear());
  $('ver').textContent = VERSION; $('d-farm').value = S.meta.farm || '';
  const l = S.meta.lastBackup;
  $('backupInfo').textContent = l ? 'Letzte Sicherung: ' + new Date(l).toLocaleString('de-DE') + (S.meta.changedAt > l ? ' – seitdem geändert.' : ' – aktuell.') : 'Noch keine Sicherung erstellt.';
  const y = yearOf(today()), act = S.fields.filter(f => isActive(f, y));
  const tot = act.reduce((s, f) => s + (Number.isFinite(fieldArea(f)) ? fieldArea(f) : 0), 0);
  $('stats').textContent = act.length + ' Schläge bewirtschaftet ' + y + ' (' + fmt(tot, 2) + ' ha)' + (S.fields.length > act.length ? ', ' + (S.fields.length - act.length) + ' inaktiv' : '') + ', ' + S.entries.length + ' Einträge.';
}

/* ---------- Karte ---------- */
let map, fieldLayer, layerById = {}, mode = null, editLayer = null, selectedField = null, pendingGeomFor = null;
function initMap() {
  if (map) return;
  map = L.map('map', {zoomControl: true, tap: false}).setView([48.95, 11.4], 8);
  L.tileLayer.wms('https://geoservices.bayern.de/od/wms/dop/v1/dop20?', {
    layers: 'by_dop20c', format: 'image/jpeg', version: '1.1.1', maxZoom: 21,
    attribution: 'Luftbild: Bayerische Vermessungsverwaltung – <a href="https://www.geodaten.bayern.de" target="_blank" rel="noopener">www.geodaten.bayern.de</a>, <a href="https://creativecommons.org/licenses/by/4.0/deed.de" target="_blank" rel="noopener">CC BY 4.0</a>'
  }).addTo(map);
  map.attributionControl.setPrefix('<a href="https://leafletjs.com" target="_blank" rel="noopener">Leaflet</a>');
  map.pm.setLang('de');
  map.pm.setGlobalOptions({allowSelfIntersection: false, snappable: true, snapDistance: 15});
  fieldLayer = L.featureGroup().addTo(map);
  map.on('pm:create', async e => {
    const g = e.layer.toGeoJSON().geometry; map.removeLayer(e.layer); const fid = pendingGeomFor; endMode();
    const f = fid && S.fields.find(x => x.id === fid);
    if (f) { f.geom = cleanGeom(g); f.areaCalc = round(areaHa(f.geom), 4); await saveField(f); } else newFieldDialog(g);
  });
  drawFields(true);
}
function drawFields(fit) {
  if (!map) return;
  fieldLayer.clearLayers(); layerById = {};
  S.fields.forEach(f => {
    if (!polys(f.geom).length) return;
    const act = isActive(f, listYear());
    const lay = L.geoJSON(f.geom, {style: () => ({color: f.id === selectedField ? '#e3a72f' : act ? '#ffe14d' : '#c8c8c8', weight: f.id === selectedField ? 4 : 2.5, dashArray: act ? null : '6 6', fillOpacity: act ? .12 : .04})}).getLayers()[0];
    lay.bindTooltip(esc(f.nr ? f.nr + ' ' + f.name : f.name), {permanent: true, direction: 'center', className: 'flabel'});
    lay.on('click', () => { if (!mode) selectField(f.id, true); });
    fieldLayer.addLayer(lay); layerById[f.id] = lay;
  });
  if (fit && fieldLayer.getLayers().length) map.fitBounds(fieldLayer.getBounds(), {padding: [20, 20]});
}
function selectField(id, fromMap) {
  selectedField = id; drawFields(false); renderFields();
  const li = document.querySelector('#fieldList li[data-id="' + id + '"]');
  if (fromMap && li) li.scrollIntoView({block: 'nearest'});
  else if (layerById[id]) map.fitBounds(layerById[id].getBounds(), {padding: [30, 30], maxZoom: 18});
  if (!fromMap) fieldDialog(id);
}
function listYear() { const v = Number($('s-year').value); return v || yearOf(today()); }
function fillYearSelect() {
  const cur = yearOf(today()), keep = $('s-year').value || String(cur);
  let min = cur; S.entries.forEach(e => { min = Math.min(min, yearOf(e.date)); }); S.fields.forEach(f => { if (f.from) min = Math.min(min, yearOf(f.from)); Object.keys(f.years || {}).forEach(y => { min = Math.min(min, Number(y)); }); });
  let max = cur + 1; S.fields.forEach(f => { if (f.to) max = Math.max(max, yearOf(f.to) + 1); if (f.from) max = Math.max(max, yearOf(f.from)); Object.keys(f.years || {}).forEach(y => { max = Math.max(max, Number(y)); }); });
  const ys = []; for (let y = max; y >= min; y--) ys.push(y);
  $('s-year').innerHTML = ys.map(y => '<option' + (String(y) === keep ? ' selected' : '') + '>' + y + '</option>').join('');
}
function fieldLi(f, y) {
  const st = fieldStatus(f, y), k = kulturIn(f, y);
  return '<li data-id="' + esc(f.id) + '" class="' + (f.id === selectedField ? 'sel' : '') + (st.active ? '' : ' off') + '"><b>' + esc(fieldLabel(f)) + '</b>' + (f.tenure && f.tenure !== 'eigen' ? '<span class="badge b-un">' + esc(TENURE[f.tenure]) + '</span>' : '') + '<div class="meta">' +
    (st.active ? (k ? esc(k) + ' · ' : '') : '<span class="warn">' + esc(st.label) + '</span> · ') + (Number.isFinite(fieldArea(f)) ? fmt(fieldArea(f), 4) + ' ha' : 'ohne Fläche') + (Number.isFinite(f.areaManual) ? ' (manuell)' : '') +
    (polys(f.geom).length ? '' : ' · ohne Grenze') + '</div></li>';
}
function renderFields() {
  fillYearSelect();
  const y = listYear(), fs = sortFields(S.fields), act = fs.filter(f => isActive(f, y)), off = fs.filter(f => !isActive(f, y));
  const sum = act.reduce((s, f) => s + (Number.isFinite(fieldArea(f)) ? fieldArea(f) : 0), 0);
  $('fieldList').innerHTML = fs.length ? '<p class="note">' + act.length + ' Schläge bewirtschaftet in ' + y + ', ' + fmt(sum, 2) + ' ha</p>' + act.map(f => fieldLi(f, y)).join('') +
    (off.length ? '<h2>Nicht bewirtschaftet in ' + y + '</h2>' + off.map(f => fieldLi(f, y)).join('') : '') : '<p class="note">Noch keine Schläge. Schlag einzeichnen oder iBALIS-Shapefile importieren.</p>';
}
$('s-year').onchange = () => { drawFields(false); renderFields(); };
$('fieldList').onclick = ev => { const li = ev.target.closest('li[data-id]'); if (li) selectField(li.dataset.id, false); };

function setMode(m, text) {
  mode = m; $('mapBar').hidden = !m; $('mapBarText').textContent = text || '';
  $('mapBarOk').hidden = m === 'draw';
}
function endMode() {
  if (mode === 'draw') map.pm.disableDraw();
  if (editLayer) { editLayer.pm.disable(); editLayer = null; }
  pendingGeomFor = null; setMode(null);
}
$('s-draw').onclick = () => {
  initMap(); endMode(); window.scrollTo(0, 0);
  setMode('draw', 'Eckpunkte antippen, zum Abschließen ersten Punkt erneut antippen.');
  map.pm.enableDraw('Polygon', {snappable: true, templineStyle: {color: '#e3a72f'}, hintlineStyle: {color: '#e3a72f', dashArray: [5, 5]}, pathOptions: {color: '#e3a72f'}});
};
$('mapBarCancel').onclick = () => { endMode(); drawFields(false); };
$('mapBarOk').onclick = async () => {
  if (mode !== 'edit' || !editLayer) return endMode();
  const id = editLayer._fid, f = S.fields.find(x => x.id === id);
  const g = editLayer.toGeoJSON().geometry;
  endMode();
  if (f) { f.geom = cleanGeom(g); f.areaCalc = round(areaHa(f.geom), 4); await saveField(f); }
};
$('s-nomap').onclick = () => newFieldDialog(null);
function cleanGeom(g) {
  const r = c => [round(c[0], 7), round(c[1], 7)];
  if (g.type === 'Polygon') return {type: 'Polygon', coordinates: g.coordinates.map(ring => ring.map(r))};
  if (g.type === 'MultiPolygon') return {type: 'MultiPolygon', coordinates: g.coordinates.map(p => p.map(ring => ring.map(r)))};
  return null;
}
async function saveField(f) {
  await dbPut('fields', stripField(f));
  S.fields = S.fields.filter(x => x.id !== f.id).concat(f);
  await markChanged(); afterDataChange();
}
function afterDataChange() { drawFields(false); renderFields(); fillDatalists(); checkBackup(); checkLease(); if (current === 'erfassen' && !editingId) fillFieldSelect(gpsPos ? sortedByDistance(gpsPos) : null, $('e-field').value); }

function fieldFormHTML(f, calc) {
  return '<label>Schlagname<input id="ff-name" value="' + esc(f.name || '') + '"></label>' +
    '<label>Schlagnummer<input id="ff-nr" value="' + esc(f.nr || '') + '"></label>' +
    '<label>Kultur<input id="ff-kultur" list="dl-kultur" value="' + esc(f.kultur || '') + '"></label>' +
    '<label>Fläche (ha)<input id="ff-area" inputmode="decimal" placeholder="' + (Number.isFinite(calc) ? fmt(calc, 4) : '0,00') + '" value="' + (Number.isFinite(f.areaManual) ? fmt(f.areaManual, 4) : '') + '"></label>' +
    '<p class="note">' + (Number.isFinite(calc) ? 'Aus der Grenze berechnet: ' + fmt(calc, 4) + ' ha. Feld leer lassen, um diesen Wert zu verwenden.' : 'Keine Grenze vorhanden – Fläche bitte eingeben.') + '</p>' +
    '<label>Besitzverhältnis<select id="ff-ten"><option value="eigen">Eigentum</option><option value="pacht">Pacht</option><option value="jahrespacht">Jahrespacht</option></select></label>' +
    '<div class="row"><label>Pachtbeginn / ab<input type="date" id="ff-from" value="' + esc(f.from || '') + '"></label><label>Pachtende / bis<input type="date" id="ff-to" value="' + esc(f.to || '') + '"></label></div>' +
    '<p class="note">Leer = unbegrenzt. Nach dem Pachtende bleibt der Schlag mit Historie erhalten, wird aber bei der Erfassung ausgeblendet. ' + leaseMonths() + ' Monate vorher erinnert die App: verlängern oder beenden (einstellbar unter „Kontrolle“).</p><p id="ff-err" class="msg err"></p>';
}
function fruchtfolgeHTML(f) {
  const cur = yearOf(today()); const ys = []; for (let y = cur + 1; y >= cur - 5; y--) ys.push(y);
  const rows = ys.map(y => { const st = fieldStatus(f, y), k = kulturIn(f, y); return (k || !st.active || y <= cur) ? '<tr><td>' + y + '</td><td>' + esc(k || '–') + '</td><td>' + esc(st.active ? 'bewirtschaftet' : st.label) + '</td></tr>' : ''; }).join('');
  return '<h2>Fruchtfolge / Jahresstatus</h2><table class="mv">' + rows + '</table>';
}
/** Jahrespacht gewählt → ein Pachtjahr ab heute vorschlagen (bis einen Tag vor dem Jahrestag). */
function tenureAutofill() {
  if ($('ff-ten').value !== 'jahrespacht' || $('ff-from').value || $('ff-to').value) return;
  const a = today(), t = new Date(addMonths(a, 12) + 'T12:00'); t.setDate(t.getDate() - 1);
  $('ff-from').value = a; $('ff-to').value = t.getFullYear() + '-' + String(t.getMonth() + 1).padStart(2, '0') + '-' + String(t.getDate()).padStart(2, '0');
}
document.addEventListener('change', e => { if (e.target.id === 'ff-ten') tenureAutofill(); });
const readFieldForm = () => ({name: $('ff-name').value.trim(), nr: $('ff-nr').value.trim(), kultur: $('ff-kultur').value.trim(), areaRaw: $('ff-area').value.trim(),
  tenure: $('ff-ten').value, from: $('ff-from').value || null, to: $('ff-to').value || null});
function applyFieldForm(f, v) {
  const a = num(v.areaRaw);
  if (v.to !== f.to) delete f.leaseAck;
  Object.assign(f, {name: v.name || v.nr, nr: v.nr, kultur: v.kultur, areaManual: Number.isFinite(a) ? a : null, tenure: v.tenure, from: v.from, to: v.to});
  if (v.kultur) { f.years = f.years || {}; const y = yearOf(today()); f.years[y] = {...(f.years[y] || {}), kultur: v.kultur}; }
}
const checkFieldForm = () => {
  const v = readFieldForm();
  if (!v.name && !v.nr) { $('ff-err').textContent = 'Bitte Name oder Nummer angeben.'; return false; }
  if (v.areaRaw && !Number.isFinite(num(v.areaRaw))) { $('ff-err').textContent = 'Fläche ist keine Zahl.'; return false; }
  if (v.from && v.to && v.to < v.from) { $('ff-err').textContent = 'Pachtende liegt vor Pachtbeginn.'; return false; }
  return true;
};
async function newFieldDialog(geom) {
  geom = geom ? cleanGeom(geom) : null;
  const calc = geom ? round(areaHa(geom), 4) : NaN;
  const p = dialog('Neuer Schlag', fieldFormHTML({}, calc), [{label: 'Abbrechen', value: false}, {label: 'Speichern', value: true, cls: 'primary', check: checkFieldForm, collect: readFieldForm}]);
  $('ff-ten').value = 'eigen';
  const r = await p;
  if (!r.value) return;
  const f = {id: uid(), geom, areaCalc: Number.isFinite(calc) ? calc : null, created: Date.now()};
  applyFieldForm(f, r.data);
  await saveField(f); selectedField = f.id; drawFields(false); renderFields();
}
/* Erinnerung Pachtende */
const leaseMonths = () => Number.isFinite(S.meta.leaseMonths) ? S.meta.leaseMonths : 3;
function leaseDue() {
  const t = today(), k = leaseMonths();
  return sortFields(S.fields).filter(f => (f.tenure === 'pacht' || f.tenure === 'jahrespacht') && f.to && addMonths(f.to, -k) <= t && f.leaseAck !== f.to);
}
function checkLease() {
  const due = leaseDue();
  $('leaseBanner').hidden = !due.length;
  if (due.length) $('leaseText').textContent = 'Pacht endet: ' + (due.length > 3 ? due.length + ' Schläge' : due.map(fieldLabel).join(', ')) + ' – verlängern oder beenden?';
}
async function leaseDialog() {
  const due = leaseDue(); if (!due.length) return checkLease();
  const p = dialog('Pachtende prüfen',
    '<p class="note">Angehakte Schläge gemeinsam verlängern oder enden lassen. Beendete Schläge bleiben mit Historie erhalten.</p>' +
    '<div class="checks">' + due.map(f => '<label><input type="checkbox" class="ls" value="' + esc(f.id) + '" checked><span>' + esc(fieldLabel(f)) + '</span><b>' + esc(TENURE[f.tenure]) + ' bis ' + deDate(f.to) + '</b></label>').join('') + '</div>' +
    '<label>Verlängern um (Jahre)<input id="ls-n" inputmode="numeric" value="1"></label>' +
    '<label>oder bis Datum (für alle angehakten)<input type="date" id="ls-to"></label><p id="ls-err" class="msg err"></p>',
    [{label: 'Ausgewählte verlängern', value: 'ext', cls: 'primary', check: () => { const n = Number($('ls-n').value); const ok = (Number.isInteger(n) && n > 0 || $('ls-to').value) && document.querySelector('.ls:checked'); $('ls-err').textContent = ok ? '' : 'Schläge anhaken und Jahre oder Datum angeben.'; return !!ok; },
      collect: () => ({ids: [...document.querySelectorAll('.ls:checked')].map(i => i.value), n: Number($('ls-n').value), to: $('ls-to').value})},
     {label: 'Ausgewählte enden lassen', value: 'end', cls: 'danger', check: () => !!document.querySelector('.ls:checked'), collect: () => ({ids: [...document.querySelectorAll('.ls:checked')].map(i => i.value)})},
     {label: 'Später erinnern', value: false}]);
  const r = await p;
  if (!r.value) return;
  for (const id of r.data.ids) {
    const f = S.fields.find(x => x.id === id); if (!f) continue;
    if (r.value === 'ext') { f.to = r.data.to || addMonths(f.to, 12 * r.data.n); delete f.leaseAck; } else f.leaseAck = f.to;
    await dbPut('fields', stripField(f));
  }
  await markChanged(); afterDataChange(); checkLease();
  if (leaseDue().length) leaseDialog();
}
$('leaseBtn').onclick = leaseDialog;
async function yearDialog(f) {
  const y0 = yearOf(today()) + (new Date().getMonth() >= 9 ? 1 : 0);
  const yrs = Object.entries(f.years || {}).filter(([, v]) => v.status === 'unterverpachtet').sort();
  const p = dialog('Jahresstatus ' + fieldLabel(f),
    (yrs.length ? '<table class="mv">' + yrs.map(([y, v]) => '<tr><td>' + y + '</td><td>unterverpachtet' + (v.note ? ' an ' + esc(v.note) : '') + (v.kultur ? ' (' + esc(v.kultur) + ')' : '') + '</td></tr>').join('') + '</table>' : '') +
    '<label>Jahr<input id="yr-y" inputmode="numeric" value="' + y0 + '"></label>' +
    '<label>Status<select id="yr-s"><option value="unterverpachtet">unterverpachtet (für dieses Jahr deaktiviert)</option><option value="">selbst bewirtschaftet (wieder aktiv)</option></select></label>' +
    '<label>Kultur in diesem Jahr (für die Fruchtfolge)<input id="yr-k" list="dl-kultur"></label>' +
    '<label>Pächter / Bemerkung<input id="yr-n"></label><p id="yr-err" class="msg err"></p>',
    [{label: 'Abbrechen', value: false}, {label: 'Übernehmen', value: true, cls: 'primary',
      check: () => { const ok = /^(19|20)\d\d$/.test($('yr-y').value.trim()); $('yr-err').textContent = ok ? '' : 'Jahr bitte vierstellig angeben.'; return ok; },
      collect: () => ({y: Number($('yr-y').value.trim()), status: $('yr-s').value, kultur: $('yr-k').value.trim(), note: $('yr-n').value.trim()})}]);
  const fillY = () => { const v = (f.years || {})[$('yr-y').value.trim()] || {}; $('yr-s').value = v.status || 'unterverpachtet'; $('yr-k').value = v.kultur || ''; $('yr-n').value = v.note || ''; };
  $('yr-y').addEventListener('input', fillY); fillY();
  const r = await p;
  if (!r.value) return;
  f.years = f.years || {};
  const v = {status: r.data.status || undefined, kultur: r.data.kultur || undefined, note: r.data.note || undefined};
  Object.keys(v).forEach(k => v[k] === undefined && delete v[k]);
  if (Object.keys(v).length) f.years[r.data.y] = v; else delete f.years[r.data.y];
  await saveField(f);
}
async function fieldDialog(id) {
  const f = S.fields.find(x => x.id === id); if (!f) return;
  const hasG = polys(f.geom).length > 0;
  const n = S.entries.filter(e => e.fieldId === id).length;
  const p = dialog(fieldLabel(f), fieldFormHTML(f, f.areaCalc) + '<p class="note">' + n + ' Einträge in der Kartei.</p>' + fruchtfolgeHTML(f), [
    {label: 'Speichern', value: 'save', cls: 'primary', check: checkFieldForm, collect: readFieldForm},
    {label: 'Jahr unterverpachten / Jahresstatus', value: 'year', check: checkFieldForm, collect: readFieldForm},
    {label: 'Maßnahme erfassen', value: 'entry', collect: readFieldForm},
    {label: hasG ? 'Grenze bearbeiten' : 'Grenze einzeichnen', value: 'geom'},
    {label: 'Löschen', value: 'del', cls: 'danger'},
    {label: 'Schließen', value: 'close'}]);
  $('ff-ten').value = f.tenure || 'eigen';
  const r = await p;
  if (r.value === 'save') {
    applyFieldForm(f, r.data);
    await saveField(f);
  } else if (r.value === 'year') {
    applyFieldForm(f, r.data); await saveField(f);
    await yearDialog(f); fieldDialog(id);
  } else if (r.value === 'entry') {
    resetForm(); presetField = id; show('erfassen'); fillFieldSelect(gpsPos ? sortedByDistance(gpsPos) : null, id); onFieldChange();
  } else if (r.value === 'geom') {
    initMap(); window.scrollTo(0, 0);
    if (hasG) {
      editLayer = layerById[id]; editLayer._fid = id; map.fitBounds(editLayer.getBounds(), {padding: [30, 30], maxZoom: 18});
      editLayer.pm.enable({allowSelfIntersection: false, snappable: true});
      setMode('edit', 'Punkte verschieben; Mitte zwischen Punkten antippen = neuer Punkt; Punkt lange antippen = löschen.');
    } else {
      setMode('draw', 'Grenze für ' + fieldLabel(f) + ' einzeichnen.'); pendingGeomFor = id;
      map.pm.enableDraw('Polygon', {snappable: true, pathOptions: {color: '#e3a72f'}});
    }
  } else if (r.value === 'del') {
    if (!await confirmDlg('Schlag löschen?', fieldLabel(f) + ' wird gelöscht. Die ' + n + ' Einträge bleiben in der Kartei erhalten.', 'Löschen', 'danger')) return;
    await dbDel('fields', id); S.fields = S.fields.filter(x => x.id !== id); selectedField = null;
    await markChanged(); afterDataChange();
  }
}

/* ---------- Shapefile-Import (iBALIS) ---------- */
const DHDN = '+ellps=bessel +towgs84=598.1,73.7,418.2,0.202,0.045,-2.455,6.7 +units=m +no_defs';
const ETRS = '+ellps=GRS80 +towgs84=0,0,0,0,0,0,0 +units=m +no_defs';
/** Ermittelt aus der PRJ-Datei (WKT) eine proj4-Definition. null = bereits WGS84/geografisch. */
function crsFromPrj(wkt) {
  const w = wkt.replace(/\s+/g, ' ');
  const P = name => { const m = w.match(new RegExp('PARAMETER\\["' + name + '",\\s*(-?[\\d.eE+-]+)', 'i')); return m ? Number(m[1]) : null; };
  const isProj = /^\s*PROJCS|PROJCRS/i.test(w);
  const bessel = /bessel|DHDN|Deutsches_Hauptdreiecksnetz|Potsdam/i.test(w);
  if (!isProj) return {def: null, label: bessel ? 'DHDN geografisch' : 'WGS84 / ETRS89 geografisch', geoBessel: bessel};
  if (/Transverse_Mercator|UTM|Gauss/i.test(w)) {
    let lon0 = P('Central_Meridian') ?? P('longitude_of_origin'), x0 = P('False_Easting'), k = P('Scale_Factor') ?? 1, lat0 = P('Latitude_Of_Origin') ?? 0, y0 = P('False_Northing') ?? 0;
    const zm = w.match(/UTM[_ ]zone[_ ](\d{2})/i);
    if (lon0 === null && zm) { lon0 = Number(zm[1]) * 6 - 183; x0 = 500000; k = 0.9996; }
    if (lon0 !== null && x0 !== null) {
      const def = '+proj=tmerc +lat_0=' + lat0 + ' +lon_0=' + lon0 + ' +k=' + k + ' +x_0=' + x0 + ' +y_0=' + y0 + ' ' + (bessel ? DHDN : ETRS);
      let label = bessel ? 'DHDN / Gauß-Krüger (Mittelmeridian ' + lon0 + '°)' : (Math.abs(k - 0.9996) < 1e-6 ? 'ETRS89 / UTM Zone ' + Math.round((lon0 + 183) / 6) + 'N' : 'Transversale Mercator (' + lon0 + '°)');
      if (x0 > 1e7) label += ', mit Zonenkennung';
      return {def, label};
    }
  }
  return {def: wkt, label: 'aus PRJ-Datei (proj4)'};
}
/** Ohne PRJ: Koordinatensystem anhand der Wertebereiche schätzen. */
function crsGuess(x, y) {
  if (x > -180 && x < 180 && y > -90 && y < 90) return {def: null, label: 'WGS84 (geschätzt, keine PRJ-Datei)'};
  if (x > 32e6 && x < 33e6) return {def: '+proj=tmerc +lat_0=0 +lon_0=9 +k=0.9996 +x_0=32500000 +y_0=0 ' + ETRS, label: 'ETRS89 / UTM 32N mit Zonenkennung (geschätzt)'};
  if (x > 33e6 && x < 34e6) return {def: '+proj=tmerc +lat_0=0 +lon_0=15 +k=0.9996 +x_0=33500000 +y_0=0 ' + ETRS, label: 'ETRS89 / UTM 33N mit Zonenkennung (geschätzt)'};
  if (x > 3e6 && x < 6e6) { const z = Math.floor(x / 1e6); return {def: '+proj=tmerc +lat_0=0 +lon_0=' + (z * 3) + ' +k=1 +x_0=' + (z * 1e6 + 5e5) + ' +y_0=0 ' + DHDN, label: 'DHDN / Gauß-Krüger Zone ' + z + ' (geschätzt)'}; }
  return {def: '+proj=utm +zone=32 ' + ETRS, label: 'ETRS89 / UTM 32N (geschätzt, keine PRJ-Datei)'};
}
function firstCoordOfShp(buf) {
  // Bounding Box aus dem Shapefile-Header (Bytes 36–68, little endian)
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  return [dv.getFloat64(36, true), dv.getFloat64(44, true)];
}
async function parseShapeZip(arrayBuffer) {
  const files = fflate.unzipSync(new Uint8Array(arrayBuffer));
  const byBase = {};
  for (const [path, data] of Object.entries(files)) {
    if (/__MACOSX\//.test(path)) continue;
    const m = path.match(/^(.*)\.(shp|dbf|prj|cpg)$/i); if (!m) continue;
    (byBase[m[1]] = byBase[m[1]] || {})[m[2].toLowerCase()] = data;
  }
  const dec = new TextDecoder('utf-8');
  const out = [];
  for (const [base, p] of Object.entries(byBase)) {
    if (!p.shp) continue;
    let crs = p.prj ? crsFromPrj(dec.decode(p.prj)) : crsGuess(...firstCoordOfShp(p.shp));
    const obj = {shp: p.shp.buffer.slice(p.shp.byteOffset, p.shp.byteOffset + p.shp.byteLength)};
    if (p.dbf) obj.dbf = p.dbf.buffer.slice(p.dbf.byteOffset, p.dbf.byteOffset + p.dbf.byteLength);
    if (p.cpg) obj.cpg = dec.decode(p.cpg);
    if (crs.geoBessel) crs = {def: '+proj=longlat ' + DHDN.replace(' +units=m', ''), label: crs.label};
    if (crs.def) obj.prj = crs.def;
    const gj = await shp(obj);
    const feats = (gj.features || []).filter(f => f.geometry && /Polygon/.test(f.geometry.type));
    if (feats.length) out.push({name: base.split('/').pop(), crs: crs.label, features: feats});
  }
  return out;
}
const guessKey = (keys, res) => { for (const re of res) { const k = keys.find(k => re.test(k)); if (k) return k; } return ''; };
$('s-import').onclick = () => $('shpFile').click();
$('shpFile').onchange = async ev => {
  const file = ev.target.files[0]; ev.target.value = ''; if (!file) return;
  let layers;
  try { layers = await parseShapeZip(await file.arrayBuffer()); }
  catch (e) { console.error(e); return infoDlg('Import fehlgeschlagen', 'Die ZIP-Datei konnte nicht gelesen werden: ' + (e.message || e)); }
  if (!layers.length) return infoDlg('Import', 'In der ZIP-Datei wurden keine Flächen (Polygon-Shapefile) gefunden.');
  const L0 = layers.length > 1 ? layers.slice().sort((a, b) => b.features.length - a.features.length) : layers;
  const lay = L0[0];
  const keys = [...new Set(lay.features.flatMap(f => Object.keys(f.properties || {})))];
  const gN = guessKey(keys, [/^schlagbez/i, /^(sl|schlag)_?(name|bez)/i, /bezeich/i, /name/i]);
  const gR = guessKey(keys, [/^schlag_?nr$/i, /^(sl|schlag)_?(nr|num)/i, /schlagnummer/i, /^snr$/i, /^nr$/i, /nummer/i]);
  const gK = guessKey(keys, [/nutzung.*(bez|text|txt)/i, /kultur.*(bez|text|txt)/i, /^nutzung$/i, /^kultur$/i, /nutz/i, /kultur/i, /^nc/i]);
  const sel = (id, g) => '<select id="' + id + '"><option value="">– keins –</option>' + keys.map(k => '<option' + (k === g ? ' selected' : '') + '>' + esc(k) + '</option>').join('') + '</select>';
  const prev = '<div class="scroll"><table class="prev"><tr>' + keys.slice(0, 8).map(k => '<th>' + esc(k) + '</th>').join('') + '</tr>' +
    lay.features.slice(0, 3).map(f => '<tr>' + keys.slice(0, 8).map(k => '<td>' + esc(f.properties[k]) + '</td>').join('') + '</tr>').join('') + '</table></div>';
  const r = await dialog('Shapefile importieren',
    '<p><b>' + lay.features.length + ' Flächen</b> in „' + esc(lay.name) + '“.<br>Koordinatensystem: ' + esc(lay.crs) + ' → WGS84.</p>' + prev +
    '<label>Spalte für Schlagname' + sel('im-name', gN) + '</label><label>Spalte für Schlagnummer' + sel('im-nr', gR) + '</label><label>Spalte für Kultur' + sel('im-k', gK) + '</label>' +
    '<label style="display:flex;gap:10px;align-items:center"><input type="checkbox" id="im-upd" checked style="width:28px;min-height:28px;margin:0"> Vorhandene Schläge mit gleicher Nummer aktualisieren (Grenze und Fläche)</label>',
    [{label: 'Abbrechen', value: false}, {label: 'Importieren', value: true, cls: 'primary', collect: () => ({n: $('im-name').value, r: $('im-nr').value, k: $('im-k').value, upd: $('im-upd').checked})}]);
  if (!r.value) return;
  const {n, r: rk, k, upd} = r.data;
  let added = 0, updated = 0;
  for (const ft of lay.features) {
    const p = ft.properties || {}, geom = cleanGeom(ft.geometry); if (!geom) continue;
    const nr = rk ? String(p[rk] ?? '').trim() : '', name = n ? String(p[n] ?? '').trim() : '', kultur = k ? String(p[k] ?? '').trim() : '';
    const area = round(areaHa(geom), 4);
    const ex = upd && nr ? S.fields.find(f => String(f.nr) === nr) : null;
    if (ex) { ex.geom = geom; ex.areaCalc = area; if (!ex.name && name) ex.name = name; if (!ex.kultur && kultur) ex.kultur = kultur; await dbPut('fields', stripField(ex)); updated++; }
    else { const f = {id: uid(), name: name || nr || ('Schlag ' + (S.fields.length + 1)), nr, kultur, geom, areaCalc: area, areaManual: null, created: Date.now()}; await dbPut('fields', f); S.fields.push(f); added++; }
  }
  await markChanged(); afterDataChange(); drawFields(true);
  infoDlg('Import abgeschlossen', added + ' Schläge neu angelegt, ' + updated + ' aktualisiert.');
};

/* ---------- Abgleich über OneDrive (Microsoft Graph, App-Ordner) ---------- */
// Anmeldung direkt aus der App (OAuth 2.0 mit PKCE, ohne Server). Daten liegen nur im OneDrive-Ordner „Apps/Schlagkartei“.
const OD_DEFAULT = {client: '', tenant: ''};
const OD_SCOPE = 'openid profile offline_access https://graph.microsoft.com/Files.ReadWrite.AppFolder';
const GR = 'https://graph.microsoft.com/v1.0/me/drive/special/approot';
const DOC_PROPS = {mittel: 'doc', invoices: 'file'};
const odCfg = () => { try { return {...OD_DEFAULT, ...JSON.parse(localStorage.getItem('sk_od_cfg') || '{}')}; } catch { return OD_DEFAULT; } };
const odState = () => { try { return JSON.parse(localStorage.getItem('sk_od') || '{}'); } catch { return {}; } };
const odSave = st => localStorage.setItem('sk_od', JSON.stringify(st));
const odConfigured = () => !!(odCfg().client && odCfg().tenant);
const odAuthBase = () => 'https://login.microsoftonline.com/' + encodeURIComponent(odCfg().tenant) + '/oauth2/v2.0/';
const odRedirect = () => new URL('./', location.href).href;
class NeedLogin extends Error {}
class SyncConflict extends Error {}
const b64url = u => btoa(String.fromCharCode(...new Uint8Array(u))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const randStr = n => b64url(crypto.getRandomValues(new Uint8Array(n)));
async function sha256hex(buf) { const h = new Uint8Array(await crypto.subtle.digest('SHA-256', buf)); return Array.from(h, b => b.toString(16).padStart(2, '0')).join(''); }

// Selbstständige Erneuerung: beim Öffnen mit Netz still zu Microsoft weiterleiten (prompt=none, keine Eingabe).
// Besteht dort keine Sitzung mehr, kommt sofort ein Fehler zurück – dann Hinweis mit Button, keine Schleife.
const odBusy = () => !!editingId || !!$('e-measure').value || !$('dlg').hidden;
function odAutoLogin() {
  const st = odState();
  if (!odConfigured() || !st.connected || st.rt || !navigator.onLine || odBusy()) return false;
  if (Date.now() - (st.autoTry || 0) < 30 * 60000) return false;
  st.autoTry = Date.now(); odSave(st); odLogin(true); return true;
}
async function odLogin(silent) {
  silent = silent === true;
  if (!silent && (editingId || $('e-measure').value) && current === 'erfassen' && !await confirmDlg('Anmeldung bei Microsoft', 'Die noch nicht gespeicherte Eingabe geht dabei verloren.', 'Trotzdem anmelden')) return;
  const v = randStr(48), state = randStr(16);
  const ch = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(v)));
  localStorage.setItem('sk_od_pkce', JSON.stringify({v, state, silent}));
  const q = new URLSearchParams({client_id: odCfg().client, response_type: 'code', redirect_uri: odRedirect(), response_mode: 'query', scope: OD_SCOPE, state, code_challenge: ch, code_challenge_method: 'S256'});
  if (silent) q.set('prompt', 'none');
  const hint = odState().user; if (hint) q.set('login_hint', hint);
  location.href = odAuthBase() + 'authorize?' + q;
}
async function odTokenRequest(params) {
  const r = await fetch(odAuthBase() + 'token', {method: 'POST', headers: {'Content-Type': 'application/x-www-form-urlencoded'}, body: new URLSearchParams({client_id: odCfg().client, scope: OD_SCOPE, ...params})});
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) { const e = new Error(j.error_description || j.error || ('HTTP ' + r.status)); e.oauth = j.error || ''; throw e; }
  const st = odState();
  if (j.id_token) try { const c = JSON.parse(decodeURIComponent(escape(atob(j.id_token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))))); st.user = c.preferred_username || st.user; } catch {}
  delete st.autoTry;
  Object.assign(st, {connected: true, at: j.access_token, atExp: Date.now() + (j.expires_in || 3600) * 1000, rt: j.refresh_token || st.rt});
  odSave(st); return j.access_token;
}
async function odHandleRedirect() {
  const q = new URLSearchParams(location.search);
  if (!q.has('code') && !q.has('error')) return;
  history.replaceState(null, '', location.pathname);
  const p = JSON.parse(localStorage.getItem('sk_od_pkce') || '{}'); localStorage.removeItem('sk_od_pkce');
  if (q.has('error')) return p.silent ? undefined : infoDlg('OneDrive', 'Anmeldung nicht erfolgt: ' + (q.get('error_description') || q.get('error')));
  if (!p.v || q.get('state') !== p.state) return infoDlg('OneDrive', 'Anmeldung ungültig. Bitte erneut verbinden.');
  try { await odTokenRequest({grant_type: 'authorization_code', code: q.get('code'), redirect_uri: odRedirect(), code_verifier: p.v}); }
  catch (e) { infoDlg('OneDrive', 'Anmeldung fehlgeschlagen: ' + e.message); }
}
async function odToken(force) {
  const st = odState();
  if (!force && st.at && st.atExp > Date.now() + 60000) return st.at;
  if (!st.rt) throw new NeedLogin();
  try { return await odTokenRequest({grant_type: 'refresh_token', refresh_token: st.rt}); }
  catch (e) { if (e.oauth) { const s2 = odState(); delete s2.rt; delete s2.at; odSave(s2); throw new NeedLogin(); } throw e; }
}
async function gfetch(url, opt = {}, retry = true) {
  const at = await odToken(!retry);
  const r = await fetch(url, {...opt, headers: {...(opt.headers || {}), Authorization: 'Bearer ' + at}});
  if (r.status === 401 && retry) return gfetch(url, opt, false);
  return r;
}
async function gDownload(path) {
  const r = await gfetch(GR + ':/' + path);
  if (r.status === 404) return null;
  if (!r.ok) throw new Error('OneDrive ' + r.status);
  const m = await r.json(), d = await fetch(m['@microsoft.graph.downloadUrl']);
  if (!d.ok) throw new Error('OneDrive-Download ' + d.status);
  return {eTag: m.eTag, buf: await d.arrayBuffer()};
}
async function gList(folder) {
  const names = new Set(); let url = GR + ':/' + folder + ':/children?$select=name&$top=999';
  while (url) {
    const r = await gfetch(url);
    if (r.status === 404) return null;
    if (!r.ok) throw new Error('OneDrive ' + r.status);
    const j = await r.json(); (j.value || []).forEach(x => names.add(x.name)); url = j['@odata.nextLink'];
  }
  return names;
}

/* Zusammenführen: pro Datensatz gilt die neueste Änderung; Grabsteine (Löschungen) gelten, wenn sie jünger sind. Reine Funktion. */
function mergeSync(L, R) {
  R = R || {stores: {}, meta: [], tomb: []};
  const out = {stores: {}, meta: [], tomb: [], put: {}, del: {}, metaPut: [], seen: {}, upload: false};
  const tl = {}, tr = {}, tm = {};
  (L.tomb || []).forEach(t => { tl[t.k] = t; });
  (R.tomb || []).forEach(t => { tr[t.k] = t; });
  for (const k of new Set([...Object.keys(tl), ...Object.keys(tr)])) {
    const a = tl[k], b = tr[k], w = !b || (a && a.t > b.t) ? a : b;
    tm[k] = w; out.tomb.push(w);
    if (!b || a && a.t > b.t) out.upload = true;
  }
  const one = (name, lr, rr, key, tombs) => {
    const lm = new Map(lr.map(x => [x[key], x])), rm = new Map(rr.map(x => [x[key], x])), res = [], put = [], del = [], seen = {};
    for (const id of new Set([...lm.keys(), ...rm.keys()])) {
      const l = lm.get(id), r = rm.get(id), lt = l ? l._u || 0 : -1, rt = r ? r._u || 0 : -1;
      const t = tombs && tombs[name + '|' + id];
      seen[id] = lt;
      if (t && t.t >= Math.max(lt, rt)) { if (l) del.push(id); if (r) out.upload = true; continue; }
      if (rt > lt) { res.push(r); put.push(r); }
      else { res.push(l); if (lt > rt) out.upload = true; }
    }
    return {res, put, del, seen};
  };
  for (const n of SYNC_STORES) {
    const o = one(n, (L.stores || {})[n] || [], (R.stores || {})[n] || [], 'id', tm);
    out.stores[n] = o.res; out.put[n] = o.put; out.del[n] = o.del; out.seen[n] = o.seen;
  }
  const om = one('meta', L.meta || [], R.meta || [], 'key', null);
  out.meta = om.res; out.metaPut = om.put; out.seen.meta = om.seen;
  return out;
}
// Für die Übertragung: Belege ohne Inhalt, nur mit Prüfsumme
const stripDoc = (n, x) => { const p = DOC_PROPS[n]; if (!p || !x[p]) return x; const {data, ...d} = x[p]; return {...x, [p]: d}; };
const stripLocal = (n, x) => { const {_m, _mg, ...r} = x; return stripDoc(n, r); };

let syncing = false, syncAgain = false, syncTimer = null;
function syncSoon() {
  if (typeof localStorage === 'undefined' || !odConfigured() || !odState().rt) return;
  clearTimeout(syncTimer); syncTimer = setTimeout(() => { syncTimer = null; syncNow(); }, 2500);
}
async function syncNow(opened) {
  if (!odConfigured() || !odState().connected) return syncUI();
  if (opened === true && !odState().rt && odAutoLogin()) return;
  if (syncing) { syncAgain = true; return; }
  if (!navigator.onLine) return syncUI('Kein Netz – Abgleich folgt später.');
  syncing = true; syncUI('Abgleich läuft …');
  let msg = '';
  try {
    for (let i = 0; ; i++) {
      try { await runSync(); break; }
      catch (e) { if (!(e instanceof SyncConflict) || i >= 3) throw e; }
    }
    const st = odState(); st.last = Date.now(); delete st.err; odSave(st);
  } catch (e) {
    if (e instanceof NeedLogin && opened === true && odAutoLogin()) return;
    if (!(e instanceof NeedLogin)) { console.error(e); const st = odState(); st.err = e.message || String(e); odSave(st); }
  } finally {
    syncing = false; syncUI(msg);
    if (syncAgain) { syncAgain = false; syncSoon(); }
  }
}
async function runSync() {
  // 1. Lokaler Stand (Belege bekommen bei Bedarf eine Prüfsumme)
  const L = {stores: {}, meta: [], tomb: await dbAll('tomb')};
  const local = {};
  for (const n of SYNC_STORES) {
    L.stores[n] = await dbAll(n);
    const p = DOC_PROPS[n];
    if (p) for (const x of L.stores[n]) if (x[p] && x[p].data) {
      if (!x[p].sha) { x[p].sha = await sha256hex(x[p].data); await tx(n, 'readwrite', o => o.put(x)); }
      local[x[p].sha] = x[p].data;
    }
  }
  L.meta = (await dbAll('meta')).filter(m => SYNC_META.includes(m.key));
  // 2. Stand in OneDrive
  const f = await gDownload('schlagkartei.json');
  let R = null;
  if (f) { R = JSON.parse(new TextDecoder().decode(f.buf)); if (R.app !== 'schlagkartei-sync') throw new Error('Unbekannte Datei im OneDrive-Ordner'); }
  const M = mergeSync(L, R);
  // 3. Fehlende Belege herunterladen
  for (const n in DOC_PROPS) {
    const p = DOC_PROPS[n];
    M.put[n] = (await Promise.all(M.put[n].map(async x => {
      if (!x[p]) return x;
      if (!x[p].sha) return {...x, [p]: null};
      let data = local[x[p].sha];
      if (!data) { const d = await gDownload('belege/' + x[p].sha).catch(() => null); if (!d) return null; data = local[x[p].sha] = d.buf; }
      return {...x, [p]: {...x[p], data}};
    }))).filter(Boolean);
  }
  // 4. Lokal übernehmen – nur, wenn der Datensatz seit dem Lesen nicht erneut geändert wurde
  const changed = SYNC_STORES.some(n => M.put[n].length || M.del[n].length) || M.metaPut.length;
  if (changed || M.tomb.length !== L.tomb.length) await new Promise((res, rej) => {
    const t = dbh.transaction([...SYNC_STORES, 'meta', 'tomb'], 'readwrite');
    const guard = (o, id, seen, fn) => { o.get(id).onsuccess = ev => { const c = ev.target.result; if ((c ? c._u || 0 : -1) <= seen) fn(); }; };
    for (const n of SYNC_STORES) {
      const o = t.objectStore(n);
      M.put[n].forEach(x => guard(o, x.id, M.seen[n][x.id], () => o.put(x)));
      M.del[n].forEach(id => guard(o, id, M.seen[n][id], () => o.delete(id)));
    }
    const om = t.objectStore('meta');
    M.metaPut.forEach(x => guard(om, x.key, M.seen.meta[x.key], () => om.put(x)));
    const ot = t.objectStore('tomb'); M.tomb.forEach(x => ot.put(x));
    t.oncomplete = res; t.onerror = () => rej(t.error); t.onabort = () => rej(t.error);
  });
  // 5. Eigene Belege hochladen, die in OneDrive noch fehlen
  let have = await gList('belege');
  const need = new Set();
  for (const n in DOC_PROPS) M.stores[n].forEach(x => { const d = x[DOC_PROPS[n]]; if (d && d.sha && local[d.sha]) need.add(d.sha); });
  const missing = [...need].filter(s => !have || !have.has(s));
  if (missing.length && !have) {
    const r = await gfetch(GR + '/children', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({name: 'belege', folder: {}, '@microsoft.graph.conflictBehavior': 'fail'})});
    if (!r.ok && r.status !== 409) throw new Error('OneDrive-Ordner ' + r.status);
  }
  for (const sha of missing) {
    const r = await gfetch(GR + ':/belege/' + sha + ':/content', {method: 'PUT', headers: {'Content-Type': 'application/octet-stream'}, body: local[sha]});
    if (!r.ok) throw new Error('Beleg-Upload ' + r.status);
  }
  // 6. Zusammengeführten Stand hochladen (nur wenn OneDrive etwas fehlt)
  if (M.upload || !R) {
    const body = JSON.stringify({app: 'schlagkartei-sync', v: 1, saved: new Date().toISOString(),
      stores: Object.fromEntries(SYNC_STORES.map(n => [n, M.stores[n].map(x => stripLocal(n, x))])), meta: M.meta, tomb: M.tomb});
    const r = await gfetch(GR + ':/schlagkartei.json:/content' + (f ? '' : '?@microsoft.graph.conflictBehavior=fail'),
      {method: 'PUT', headers: {'Content-Type': 'application/json', ...(f ? {'If-Match': f.eTag} : {})}, body});
    if (r.status === 412 || r.status === 409) throw new SyncConflict();
    if (!r.ok) throw new Error('OneDrive-Upload ' + r.status);
  }
  // 7. Ansicht aktualisieren
  if (changed) {
    const [fi, en, st, mi, iv, me] = await Promise.all([dbAll('fields'), dbAll('entries'), dbAll('stock'), dbAll('mittel'), dbAll('invoices'), dbAll('meta')]);
    fi.forEach(migrateField);
    S.fields = fi; S.entries = en; S.stock = st; S.mittel = mi; S.invoices = iv;
    me.forEach(x => { S.meta[x.key] = x.value; });
    await markChanged();
    afterDataChange();
    if (['kartei', 'lager', 'daten'].includes(current)) show(current);
  }
}
function syncUI(msg) {
  const cfg = odConfigured(), st = odState(), need = cfg && st.connected && !st.rt;
  $('syncBanner').hidden = !need;
  $('sync-login').hidden = !cfg || (st.connected && !need);
  $('sync-login').textContent = need ? 'Neu anmelden' : 'Mit OneDrive verbinden';
  $('sync-now').hidden = $('sync-off').hidden = !cfg || !st.connected || need;
  $('syncInfo').textContent = !cfg ? 'Noch nicht eingerichtet.'
    : !st.connected ? 'Nicht verbunden. Daten liegen nur auf diesem Gerät.'
    : need ? 'Anmeldung abgelaufen – bitte neu anmelden. Änderungen bleiben gespeichert und werden danach abgeglichen.'
    : msg || (st.err ? 'Letzter Abgleich fehlgeschlagen: ' + st.err : st.last ? 'Verbunden. Letzter Abgleich: ' + new Date(st.last).toLocaleString('de-DE') : 'Verbunden.');
}
$('sync-login').onclick = odLogin;
$('syncBannerBtn').onclick = odLogin;
$('sync-now').onclick = () => syncNow();
$('sync-off').onclick = async () => {
  if (!await confirmDlg('Verbindung trennen?', 'Die Daten bleiben auf diesem Gerät und in OneDrive erhalten, es wird nur nicht mehr abgeglichen.', 'Trennen')) return;
  localStorage.removeItem('sk_od'); syncUI();
};
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && Date.now() - (odState().last || 0) > 30000) syncNow(true); });
window.addEventListener('online', () => syncNow());

/* ---------- Start ---------- */
async function start() {
  try { dbh = await openDB(); }
  catch (e) { $('gpsState').textContent = 'Lokaler Speicher nicht verfügbar. Bitte privaten Modus beenden.'; return; }
  const [f, e, m, st, mi, iv] = await Promise.all([dbAll('fields'), dbAll('entries'), dbAll('meta'), dbAll('stock'), dbAll('mittel'), dbAll('invoices')]);
  S.fields = f; S.entries = e; S.stock = st; S.mittel = mi; S.invoices = iv;
  for (const x of S.fields) if (migrateField(x)) await dbPut('fields', stripField(x)); m.forEach(x => S.meta[x.key] = x.value);
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  resetForm(); fillDatalists(); checkBackup(); checkLease(); show('erfassen');
  await odHandleRedirect();
  syncUI(); syncNow(true);
}
// Updates: gemeinsame Update-Steuerung (update.js); Einstellung je Gerät unter „Kontrolle“ → Updates
if (window.AppUpdate) {
  AppUpdate.init({ app: 'schlagkartei', version: VERSION, isBusy: () => !$('dlg').hidden || !!editingId || !!$('e-measure').value });
  AppUpdate.renderSettings($('updSettings'));
}
window.SK = {S, mergeSync, syncNow, odState, syncIdle: () => !syncing && !syncTimer, dbPut, dbDel, addMonths, allMeasures, leaseDue, checkLease, fieldStatus, kulturIn, buildPDF, stockOf, parseInvoice, buildKontrollePDF, setYear, areaHa, fieldDistance, applyPosition, parseShapeZip, csv, crsFromPrj, locate};
start();
