/* Vorratsfuchs – Fachlogik (ohne DOM, ohne Speicherzugriff). Läuft im Browser und unter Node. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Core = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var FORMAT = 'notvorrat-backup';
  var FORMAT_VERSION = 15; // 15: Mindestbestand-Tage je Kategorie (settings.minDays); // 14: Toleranz nach MHD je Artikel (graceMonths); // 13: Lebensmittelgruppe je Artikel (Ausgewogenheit); // 12: Verbrauchsgruppen (group, item.gid); // 11: Läden je Artikel/Einkaufseintrag; // 10: Buchungen stornieren (op.void); // 9: Geburtsjahr/Geschlecht/PAL je Person, Einfrieren, Gefrierort; 8: eigene Kategorien; 7: Chargen mit eigenem MHD; 6: Verbrauch pro Monat, Lernhinweise; 2: Packungsinhalt, kcal je 100, Quelle, Strichcode, Kassenbon; 3: Austausch-/Reinigungsintervalle; 4: eigenes Wasser-Ziel; 5: Aufgaben je Lagerort
  var EPS = 1e-9;

  var DEFAULT_SETTINGS = {
    targetDays: null,          // Ziel-Tage Lebensmittel (kcal), vom Nutzer festzulegen
    targetDaysWater: null,     // Ziel-Tage Trinkwasser, getrennt einstellbar
    expiryWarnDays: 30,        // Warnschwelle "bald ablaufend" (Tage)
    countExpired: false,       // Abgelaufenes in Reichweite einrechnen
    backupReminderDays: 14,    // Backup-Hinweis nach X Tagen ohne Export
    targetMonthsUse: null,     // Ziel Verbrauchsartikel: Vorrat für … Monate
    adviceDeviation: 25,       // Hinweis ab Abweichung in % zwischen eingestelltem und erfasstem Verbrauch
    adviceMinDays: 30,         // Mindestzeitraum in Tagen, bevor erfasster Verbrauch bewertet wird
    minDays: null              // Mindestbestand-Vorschlag: Tage je Kategorie { Kategorie: Tage }; fehlend = MIN_DAYS_DEFAULT
  };
  /* Standard 30 Tage = 3 × die 10 Tage, für die das BBK einen Vorrat empfiehlt (Ratgeber für Notfallvorsorge). */
  var MIN_DAYS_DEFAULT = 30, MIN_DAYS_SRC = 'BBK: Vorrat für 10 Tage empfohlen; Standard hier 3 × 10 = 30 Tage';

  /* ---------- Hilfsfunktionen ---------- */
  function isObj(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }
  function isStr(v, max) { return typeof v === 'string' && v.length <= (max || 500); }
  function isId(v) { return typeof v === 'string' && v.length > 0 && v.length <= 100; }
  function isNum(v) { return typeof v === 'number' && isFinite(v); }
  function isNonNeg(v) { return isNum(v) && v >= 0; }
  function isPos(v) { return isNum(v) && v > 0; }
  function isNullOr(v, fn) { return v === null || fn(v); }
  function isDate(v) {
    if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
    var p = v.split('-').map(Number), d = new Date(Date.UTC(p[0], p[1] - 1, p[2]));
    return d.getUTCFullYear() === p[0] && d.getUTCMonth() === p[1] - 1 && d.getUTCDate() === p[2];
  }
  function round9(x) { return Math.round(x * 1e9) / 1e9; }
  function has(o, k) { return Object.prototype.hasOwnProperty.call(o, k); }

  function canonical(v) {
    if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
    if (isObj(v)) return '{' + Object.keys(v).sort().map(function (k) { return JSON.stringify(k) + ':' + canonical(v[k]); }).join(',') + '}';
    return JSON.stringify(v === undefined ? null : v);
  }
  function checksum(journal) { // FNV-1a 32 Bit über kanonisches JSON
    var s = canonical(journal), h = 0x811c9dc5;
    for (var i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
    return ('00000000' + h.toString(16)).slice(-8);
  }
  function daysBetween(fromIso, toIso) {
    var a = fromIso.split('-').map(Number), b = toIso.split('-').map(Number);
    return Math.round((Date.UTC(b[0], b[1] - 1, b[2]) - Date.UTC(a[0], a[1] - 1, a[2])) / 86400000);
  }
  function parseNumber(s) { // akzeptiert Komma und Punkt; leer -> null; ungültig -> NaN
    if (s === null || s === undefined) return null;
    s = String(s).trim().replace(/\s/g, '');
    if (s === '') return null;
    if (!/^-?\d+([.,]\d+)?$/.test(s)) return NaN;
    return Number(s.replace(',', '.'));
  }

  /* ---------- Operationen ---------- */
  var FIELD_RULES = {
    person: { name: function (v) { return isStr(v, 100); }, kcal: function (v) { return isNullOr(v, isNonNeg); }, liter: function (v) { return isNullOr(v, isNonNeg); },
      birthYear: function (v) { return v === null || (Number.isInteger(v) && v >= 1900 && v <= 2200); }, sex: function (v) { return v === null || v === 'm' || v === 'w'; },
      pal: function (v) { return v === null || v === 1.4 || v === 1.6 || v === 1.8; } },
    item: {
      name: function (v) { return isStr(v, 200); }, category: function (v) { return isStr(v, 100); }, unit: function (v) { return isStr(v, 40); },
      lid: function (v) { return isNullOr(v, isId); }, mhd: function (v) { return isNullOr(v, isDate); },
      kcal: function (v) { return isNullOr(v, isNonNeg); }, liter: function (v) { return isNullOr(v, isNonNeg); }, minStock: function (v) { return isNullOr(v, isNonNeg); },
      content: function (v) { return isNullOr(v, isPos); }, contentUnit: isCUnit, kcal100: function (v) { return isNullOr(v, isNonNeg); }, kcalBasis: isUnit,
      exchangeMonths: isMonths, cleanMonths: isMonths, usePerMonth: function (v) { return isNullOr(v, isPos); },
      graceMonths: function (v) { return v === null || (Number.isInteger(v) && v >= 0 && v <= 240); },
      foodGroup: function (v) { return v === null || FG_KEYS.indexOf(v) >= 0; }, shops: isShops, gid: function (v) { return isNullOr(v, isId); },
      kcalSrc: function (v) { return isNullOr(v, function (x) { return isStr(x, 200); }); }, barcode: function (v) { return v === null || (typeof v === 'string' && /^\d{8,14}$/.test(v)); }
    },
    location: { name: function (v) { return isStr(v, 100); }, freezer: function (v) { return typeof v === 'boolean'; } },
    category: { name: function (v) { return isStr(v, 60) && v.trim() !== ''; } },
    task: { lid: isId, name: function (v) { return isStr(v, 100) && v.trim() !== ''; }, months: function (v) { return Number.isInteger(v) && v >= 1 && v <= 240; } },
    group: { name: function (v) { return isStr(v, 100); }, minStock: function (v) { return isNullOr(v, isNonNeg); }, usePerMonth: function (v) { return isNullOr(v, isPos); } },
    shop: { shops: isShops, name: function (v) { return isStr(v, 200); }, qty: function (v) { return isNullOr(v, isPos); }, unit: function (v) { return isStr(v, 40); }, note: function (v) { return isStr(v, 500); } }
  };
  function okNote(d) { return d.note === undefined || isStr(d.note, 500); }
  function okMhd(d) { return (d.mhd === undefined || d.mhd === null || isDate(d.mhd)) && (d.lid === undefined || isId(d.lid)) && (d.frozen === undefined || isDate(d.frozen)) && (d.origMhd === undefined || isDate(d.origMhd)); }
  // Chargen-Schlüssel: MHD ('' = ohne eigenes Datum) plus optional „@Lagerort“ (Charge liegt woanders als der Artikel)
  function bKey(mhd, lid) { return (mhd || '') + (lid ? '@' + lid : ''); }
  function keyMhd(k) { return k.split('@')[0]; }
  function keyLid(k) { return k.split('@')[1] || null; }
  function isMonths(v) { return v === null || (Number.isInteger(v) && v >= 1 && v <= 240); }
  function isUnit(v) { return v === null || v === 'g' || v === 'ml'; }
  // Läden: Liste von Namen (z. B. ["dm", "Aldi"]), höchstens 10
  function isShops(v) { return v === null || (Array.isArray(v) && v.length <= 10 && v.every(function (x) { return isStr(x, 60) && x.trim() !== ''; })); }
  function isCUnit(v) { return isUnit(v) || v === 'kg' || v === 'l' || v === 'stk'; } // Inhalt auch in kg/l/Stück // Inhalt auch in kg/l
  var SETTING_RULES = {
    targetDays: function (v) { return v === null || (Number.isInteger(v) && v >= 1 && v <= 3650); },
    targetDaysWater: function (v) { return v === null || (Number.isInteger(v) && v >= 1 && v <= 3650); },
    expiryWarnDays: function (v) { return Number.isInteger(v) && v >= 0 && v <= 3650; },
    countExpired: function (v) { return typeof v === 'boolean'; },
    targetMonthsUse: function (v) { return v === null || (Number.isInteger(v) && v >= 1 && v <= 120); },
    adviceDeviation: function (v) { return Number.isInteger(v) && v >= 5 && v <= 500; },
    adviceMinDays: function (v) { return Number.isInteger(v) && v >= 7 && v <= 365; },
    backupReminderDays: function (v) { return Number.isInteger(v) && v >= 1 && v <= 365; },
    minDays: function (v) { return v === null || (isObj(v) && Object.keys(v).length <= 300 && Object.keys(v).every(function (k) { return k.length > 0 && k.length <= 80 && Number.isInteger(v[k]) && v[k] >= 1 && v[k] <= 999; })); }
  };
  var ENT_KEY = { person: 'pid', item: 'iid', location: 'lid', shop: 'sid', task: 'tid', category: 'cid', group: 'gid' };

  function validFields(kind, data, idKey) {
    var rules = FIELD_RULES[kind];
    for (var k in data) {
      if (!has(data, k) || k === idKey) continue;
      if (!rules[k] || !rules[k](data[k])) return false;
    }
    return true;
  }
  var OP_TYPES = {
    'person.upsert': function (d) { return isId(d.pid) && validFields('person', d, 'pid'); },
    'person.delete': function (d) { return isId(d.pid); },
    'item.upsert': function (d) { return isId(d.iid) && validFields('item', d, 'iid'); },
    'item.delete': function (d) { return isId(d.iid); },
    'location.upsert': function (d) { return isId(d.lid) && validFields('location', d, 'lid'); },
    'location.delete': function (d) { return isId(d.lid); },
    'category.upsert': function (d) { return isId(d.cid) && validFields('category', d, 'cid'); },
    'category.delete': function (d) { return isId(d.cid); },
    // Verbrauchsgruppe: mehrere Produkte teilen Verbrauch, Mindestbestand und üblichen Verbrauch (z. B. zwei Kakaopulver)
    'group.upsert': function (d) { return isId(d.gid) && validFields('group', d, 'gid'); },
    'group.delete': function (d) { return isId(d.gid); },
    'task.upsert': function (d) { return isId(d.tid) && validFields('task', d, 'tid'); },
    'task.delete': function (d) { return isId(d.tid); },
    'advice.ack': function (d) { return typeof d.key === 'string' && d.key.length > 0 && d.key.length <= 120 && isNonNeg(d.value); },
    'rate.reset': function (d) { return (d.key === 'kcal' || isId(d.key)) && isDate(d.date); },
    'task.done': function (d) { return isId(d.tid) && isDate(d.date) && (d.note === undefined || isStr(d.note, 500)); },
    'shop.add': function (d) { return isId(d.sid) && isStr(d.name, 200) && d.name.trim() !== '' && validFields('shop', d, 'sid'); },
    'shop.done': function (d) { return isId(d.sid) && typeof d.done === 'boolean'; },
    'shop.delete': function (d) { return isId(d.sid); },
    'care.done': function (d) { return isId(d.iid) && (d.kind === 'exchange' || d.kind === 'clean') && isDate(d.date) && (d.note === undefined || isStr(d.note, 500)); },
    // mhd: undefined = ohne Angabe (Zugang: Charge ohne Datum, Entnahme: ältestes MHD zuerst, Korrektur: Gesamtbestand),
    //      null = Charge ohne Datum, 'JJJJ-MM-TT' = Charge mit diesem MHD
    'stock.in': function (d) { return isId(d.iid) && isPos(d.qty) && okNote(d) && okMhd(d); },
    'stock.out': function (d) { return isId(d.iid) && isPos(d.qty) && okNote(d) && okMhd(d); },
    // Einfrieren: Menge einer Charge bekommt ein neues Datum (Einfriertag + Lagerdauer); kein Verbrauch, kein Zugang
    'stock.freeze': function (d) { return isId(d.iid) && isPos(d.qty) && okMhd(d) && isDate(d.newMhd) && isDate(d.date) && (d.toLid === undefined || d.toLid === null || isId(d.toLid)); },
    // Storno: eine Lagerbuchung (Zugang, Entnahme, Korrektur, Einfrieren) gilt als nicht geschehen; Bestand wird neu berechnet
    'op.void': function (d) { return isStr(d.ref, 200); },
    'stock.correct': function (d) { return isId(d.iid) && isNonNeg(d.qty) && okNote(d) && okMhd(d); },
    'alias.set': function (d) { return typeof d.key === 'string' && d.key.length > 0 && d.key.length <= 120 && (d.iid === null || isId(d.iid)); },
    'settings.set': function (d) { return typeof d.key === 'string' && has(SETTING_RULES, d.key) && SETTING_RULES[d.key](d.value); }
  };

  function validateOp(op) {
    return isObj(op) && isId(op.id) && Number.isInteger(op.ts) && op.ts >= 0 && isId(op.device) &&
      typeof op.type === 'string' && has(OP_TYPES, op.type) && isObj(op.data) && OP_TYPES[op.type](op.data);
  }

  function makeOp(type, data, ctx) { // ctx: { device, now(), rand() } – wird von außen gestellt
    var ts = ctx.now();
    var op = { id: ctx.device + '-' + ts.toString(36) + '-' + ctx.rand(), ts: ts, device: ctx.device, type: type, data: data };
    if (!validateOp(op)) throw new Error('Ungültige Operation: ' + type);
    return op;
  }

  function cmpOp(a, b) {
    if (a.ts !== b.ts) return a.ts - b.ts;
    if (a.device !== b.device) return a.device < b.device ? -1 : 1;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  }

  /* Entfernt doppelte Operations-IDs (erste gewinnt) und sortiert deterministisch. */
  function normalize(ops) {
    var seen = Object.create(null), out = [];
    for (var i = 0; i < ops.length; i++) {
      if (seen[ops[i].id]) continue;
      seen[ops[i].id] = true; out.push(ops[i]);
    }
    return out.sort(cmpOp);
  }

  /* ---------- Zustand aus Journal ---------- */
  function computeState(ops) {
    var st = { persons: {}, items: {}, locations: {}, shop: {}, stock: {}, aliases: {}, care: {}, tasks: {}, taskDone: {}, categories: {}, groups: {}, acks: {}, rateReset: {}, settings: Object.assign({}, DEFAULT_SETTINGS), opCount: 0 };
    var colls = { person: st.persons, item: st.items, location: st.locations, shop: st.shop, task: st.tasks, category: st.categories, group: st.groups };
    var list = normalize(ops);
    st.opCount = list.length;
    var voided = {}; // nur Lagerbuchungen sind stornierbar
    list.forEach(function (op) { if (op.type === 'op.void') voided[op.data.ref] = op; });
    list = list.filter(function (op) { return op.type !== 'op.void' && !(voided[op.id] && /^stock\./.test(op.type)); });
    st.voidedCount = Object.keys(voided).length;

    function ent(kind, id, ts) {
      var m = colls[kind];
      if (!m[id]) m[id] = { id: id, deleted: false, createdTs: ts, updatedTs: ts, fields: {} };
      return m[id];
    }
    function stockOf(iid) {
      return st.stock[iid] || (st.stock[iid] = { raw: 0, conflict: false, history: [], batches: {} });
    }

    list.forEach(function (op) {
      var t = op.type.split('.'), kind = t[0], act = t[1], d = op.data;
      if (kind === 'settings') { st.settings[d.key] = d.value; return; }
      if (kind === 'alias') { st.aliases[d.key] = d.iid; return; }
      if (kind === 'advice') { st.acks[d.key] = d.value; return; }
      if (kind === 'rate') { if (!st.rateReset[d.key] || d.date > st.rateReset[d.key]) st.rateReset[d.key] = d.date; return; }
      if (kind === 'care') { // jüngstes Datum gewinnt, unabhängig von der Buchungsreihenfolge
        var c = st.care[d.iid] || (st.care[d.iid] = { exchange: null, clean: null, history: [] });
        if (!c[d.kind] || d.date > c[d.kind]) c[d.kind] = d.date;
        c.history.push(op); return;
      }
      if (kind === 'task' && act === 'done') { // jüngstes Datum gewinnt
        var td = st.taskDone[d.tid] || (st.taskDone[d.tid] = { last: null, history: [] });
        if (!td.last || d.date > td.last) td.last = d.date;
        td.history.push(op); return;
      }
      if (kind === 'stock') {
        var s = stockOf(d.iid), b = s.batches, itm = st.items[d.iid], itemMhd = itm ? F(itm, 'mhd', null) : null;
        var key = bKey(d.mhd, d.lid);
        if (act === 'in') {
          b[key] = round9((b[key] || 0) + d.qty);
          if (d.frozen) (s.frozen || (s.frozen = {}))[key] = d.frozen;
          if (d.origMhd) (s.orig || (s.orig = {}))[key] = d.origMhd;
        }
        else if (act === 'freeze') {
          // Original-MHD merken: gewählte Charge bzw. älteste (FEFO); bei schon eingefrorener Charge deren Original
          var srcKey = d.mhd !== undefined ? key : fefoKeys(b, itemMhd).filter(function (k) { return b[k] > EPS; })[0];
          var orig = srcKey !== undefined ? ((s.orig && s.orig[srcKey]) || keyMhd(srcKey) || itemMhd || null) : null;
          if (d.mhd !== undefined) b[key] = round9((b[key] || 0) - d.qty); else takeFefo(b, d.qty, itemMhd);
          var nk = bKey(d.newMhd, d.toLid !== undefined ? d.toLid : d.lid);
          b[nk] = round9((b[nk] || 0) + d.qty);
          (s.frozen || (s.frozen = {}))[nk] = d.date;
          if (orig) (s.orig || (s.orig = {}))[nk] = orig;
        }
        else if (act === 'out') {
          if (d.mhd !== undefined) b[key] = round9((b[key] || 0) - d.qty);
          else takeFefo(b, d.qty, itemMhd);
        } else if (act === 'correct') {
          if (d.mhd !== undefined) b[key] = d.qty;                       // eine Charge gezählt
          else {                                                          // Gesamtbestand gezählt
            Object.keys(b).forEach(function (k) { if (b[k] < 0) b[k] = 0; });
            var delta = round9(d.qty - sumOf(b));
            if (delta < 0) takeFefo(b, -delta, itemMhd); else if (delta > 0) b[''] = round9((b[''] || 0) + delta);
          }
        }
        normalizeBatches(b, itemMhd);
        s.raw = round9(sumOf(b));
        if (act === 'correct' && s.raw >= -EPS) s.conflict = false;
        if (s.raw < -EPS) s.conflict = true;
        s.history.push(op);
        return;
      }
      var e = ent(kind, d[ENT_KEY[kind]], op.ts);
      if (act === 'delete') { if (!e.deleted) { e.deleted = true; e.deletedTs = op.ts; } return; }
      if (e.deleted) return; // Löschmarker ist endgültig
      if (act === 'upsert' || act === 'add') {
        for (var k in d) if (has(d, k) && k !== ENT_KEY[kind]) e.fields[k] = d[k];
        e.updatedTs = op.ts;
      } else if (act === 'done') { e.fields.done = d.done; e.updatedTs = op.ts; }
    });

    // Artikel anreichern
    Object.keys(st.items).forEach(function (iid) {
      var it = st.items[iid], s = st.stock[iid] || { raw: 0, conflict: false, history: [], batches: {} };
      it.raw = s.raw; it.qty = Math.max(0, s.raw); it.conflict = s.conflict; it.history = s.history;
      var im = F(it, 'mhd', null);
      it.batches = Object.keys(s.batches).filter(function (k) { return s.batches[k] > EPS; }).map(function (k) {
        var km = keyMhd(k);
        return { key: k, mhd: km || null, lid: keyLid(k), effMhd: km || im || null, qty: s.batches[k], legacy: !km, frozenOn: (s.frozen && k && s.frozen[k]) || null, origMhd: (s.orig && s.orig[k]) || null };
      }).sort(function (a, b) { return (a.effMhd || '9999-99-99') < (b.effMhd || '9999-99-99') ? -1 : (a.effMhd || '9999-99-99') > (b.effMhd || '9999-99-99') ? 1 : 0; });
      var grace = F(it, 'graceMonths', null) || 0; // Toleranz nach MHD: Warnungen/Reichweite rechnen mit „verwendbar bis“
      it.batches.forEach(function (bt) { bt.useBy = bt.effMhd ? (grace ? addMonths(bt.effMhd, grace) : bt.effMhd) : null; });
      var at0 = F(it, 'lid', null), ats = {};
      it.batches.forEach(function (bt) { bt.at = bt.lid || at0; ats[bt.at] = 1; });
      it.batches.forEach(function (bt) { bt.showAt = Object.keys(ats).length > 1 && !!bt.at; }); // Lagerort nur zeigen, wenn Chargen verteilt liegen
      var cr = st.care[iid] || { exchange: null, clean: null, history: [] };
      it.lastExchange = cr.exchange; it.lastClean = cr.clean; it.careHistory = cr.history;
    });
    return st;
  }

  /* Chargen: Schlüssel = MHD (JJJJ-MM-TT) oder '' für „ohne eigenes Datum“ (dafür gilt ggf. das MHD am Artikel) */
  function sumOf(b) { var t = 0; for (var k in b) t += b[k]; return round9(t); }
  function fefoKeys(b, itemMhd) {
    return Object.keys(b).sort(function (x, y) { var a = keyMhd(x) || itemMhd || '9999-99-99', c = keyMhd(y) || itemMhd || '9999-99-99'; return a < c ? -1 : a > c ? 1 : (x < y ? -1 : 1); });
  }
  function takeFefo(b, qty, itemMhd) { // ältestes MHD zuerst
    var left = qty;
    fefoKeys(b, itemMhd).forEach(function (k) { if (left > EPS && b[k] > EPS) { var t = Math.min(b[k], left); b[k] = round9(b[k] - t); left = round9(left - t); } });
    if (left > EPS) b[''] = round9((b[''] || 0) - left);
  }
  function normalizeBatches(b, itemMhd) { // Fehlmenge einer Charge (falsche Charge gewählt) aus den anderen decken
    Object.keys(b).forEach(function (k) {
      if (b[k] < -EPS && k !== '') { var def = -b[k]; b[k] = 0; takeFefo(b, def, itemMhd); }
    });
    if (b[''] < -EPS) { var def2 = -b['']; b[''] = 0; takeFefo(b, def2, itemMhd); } // Rest bleibt ggf. negativ = Bestandskonflikt
    Object.keys(b).forEach(function (k) { if (Math.abs(b[k]) <= EPS) delete b[k]; });
  }
  function F(e, k, dflt) { return e && has(e.fields, k) && e.fields[k] !== undefined ? e.fields[k] : dflt; }

  /* kcal je Einheit: 1. direkt eingetragener Wert, 2. kcal je 100 × Inhalt/100, wenn Bezug (g/ml) passt, 3. sonst unbekannt.
     Keine Umrechnung zwischen g und ml (Dichte unbekannt). */
  // Einheit des Artikels ist selbst ein Maß (z. B. „g“, „kg“, „l“): Inhalt je Einheit ergibt sich daraus
  var MEASURE_UNITS = { g: [1, 'g'], gramm: [1, 'g'], kg: [1000, 'g'], kilogramm: [1000, 'g'], ml: [1, 'ml'], milliliter: [1, 'ml'], l: [1000, 'ml'], liter: [1000, 'ml'], ltr: [1000, 'ml'] };
  function contentOf(it) {
    var c = F(it, 'content', null), cu = F(it, 'contentUnit', null);
    if (c !== null && cu === 'stk') return null; // Stückzahl: kein Gewicht/Volumen (kcal dann je Einheit angeben)
    if (c !== null && cu) return cu === 'kg' ? { content: round9(c * 1000), unit: 'g', from: 'content' } : cu === 'l' ? { content: round9(c * 1000), unit: 'ml', from: 'content' } : { content: c, unit: cu, from: 'content' };
    var m = MEASURE_UNITS[String(F(it, 'unit', '')).trim().toLowerCase()];
    return m ? { content: m[0], unit: m[1], from: 'unit' } : null;
  }
  /* Rechenweg für kcal je Einheit (auch für die Anzeige): { value, method, k100, content, unit, reason } */
  function kcalExplain(it) {
    var direct = F(it, 'kcal', null), k100 = F(it, 'kcal100', null), kb = F(it, 'kcalBasis', null), c = contentOf(it);
    if (direct !== null) return { value: direct, method: 'direct' };
    if (k100 === null) return { value: null, method: null, reason: 'no_kcal' };
    if (k100 === 0) return { value: 0, method: 'zero', k100: 0 };
    if (!c) return { value: null, method: null, reason: 'no_content', k100: k100 };
    if (c.unit !== kb) return { value: null, method: null, reason: 'basis', k100: k100, content: c.content, unit: c.unit, basis: kb };
    return { value: round9(k100 * c.content / 100), method: c.from === 'unit' ? 'unit' : 'calc', k100: k100, content: c.content, unit: c.unit };
  }
  /* kcal je Einheit: 1. festgelegter Wert, 2. kcal je 100 × Inhalt / 100 (Inhalt aus Feld oder aus Einheit g/kg/ml/l),
     3. sonst unbekannt. Keine Umrechnung zwischen g und ml (Dichte unbekannt). */
  function kcalPerUnit(it) { return kcalExplain(it).value; }
  /* Verdacht: festgelegter Wert je Einheit ist eigentlich ein Wert je 100 g/ml */
  function kcalSuspect(it) {
    var direct = F(it, 'kcal', null), c = contentOf(it);
    if (direct === null || F(it, 'kcal100', null) !== null || !c || c.content === 100) return null;
    return { per100: round9(direct / c.content * 100), content: c.content, unit: c.unit, value: direct };
  }
  function active(map) { return Object.keys(map).map(function (k) { return map[k]; }).filter(function (e) { return !e.deleted; }); }

  /* Liter Trinkwasser je Einheit: 1. eingetragener Wert, 2. bei Kategorie Trinkwasser aus der Einheit (l/ml)
     oder dem Inhalt in ml (reine Maßumrechnung), 3. sonst unbekannt. */
  function literPerUnit(it) {
    var direct = F(it, 'liter', null);
    if (direct !== null) return direct;
    if (!isDrink(it)) return null; // Trinkwasser und Getränke (Säfte usw., BBK: Getränke): Liter aus Einheit oder Inhalt
    var u = String(F(it, 'unit', '')).trim().toLowerCase();
    if (u === 'l' || u === 'liter' || u === 'ltr') return 1;
    if (u === 'ml' || u === 'milliliter') return 0.001;
    var cu = F(it, 'contentUnit', null), c = F(it, 'content', null);
    if (c !== null && cu === 'ml') return round9(c / 1000);
    if (c !== null && cu === 'l') return c;
    return null;
  }

  var DRINK_CATEGORIES = ['Trinkwasser', 'Getränke'];
  function isDrink(it) { return DRINK_CATEGORIES.indexOf(F(it, 'category', '')) >= 0; }
  // Kategorien ohne Kalorienbezug für Menschen: kcal wird dort nicht abgefragt und zählt nicht
  var NO_KCAL_CATEGORIES = ['Trinkwasser', 'Tiernahrung', 'Hygiene', 'Medizin & Erste Hilfe', 'Energie & Licht', 'Werkzeug & Sonstiges'];
  // Kaffee & Tee: zählt nur, wenn kcal angegeben sind (z. B. Malzkaffee, Instantpulver); sonst still übergehen, nicht als „ohne Angabe“ melden
  var OPTIONAL_KCAL = ['Kaffee & Tee'];
  function kcalRelevant(category) { return NO_KCAL_CATEGORIES.indexOf(category || '') < 0; }
  function literRelevant(category) { return !category || DRINK_CATEGORIES.indexOf(category) >= 0; }

  /* ---------- Status / Warnungen ---------- */
  function itemStatus(it, settings, today) {
    var s = { expired: false, expiringSoon: false, belowMin: false, conflict: !!it.conflict, empty: it.qty <= EPS, daysLeft: null,
      expiredQty: 0, expiredDays: null, expiringQty: 0, expiringDays: null };
    var min = F(it, 'minStock', null);
    (it.batches || []).forEach(function (bt) {
      var ub = bt.useBy || bt.effMhd; if (!ub) return;
      var dl = daysBetween(today, ub);
      if (dl < 0) { s.expired = true; s.expiredQty = round9(s.expiredQty + bt.qty); if (s.expiredDays === null || dl < s.expiredDays) s.expiredDays = dl; }
      else if (dl <= settings.expiryWarnDays) { s.expiringSoon = true; s.expiringQty = round9(s.expiringQty + bt.qty); if (s.expiringDays === null || dl < s.expiringDays) s.expiringDays = dl; }
      if (s.daysLeft === null || dl < s.daysLeft) s.daysLeft = dl;
    });
    if (min !== null && min > 0 && it.qty < min - EPS) s.belowMin = true;
    return s;
  }

  /* ---------- Austausch / Reinigung (Intervalle in Monaten, vom Nutzer festgelegt) ---------- */
  function addMonths(iso, m) {
    var p = iso.split('-').map(Number), y = p[0], mo = p[1] - 1 + m, d = p[2];
    y += Math.floor(mo / 12); mo = ((mo % 12) + 12) % 12;
    var last = new Date(Date.UTC(y, mo + 1, 0)).getUTCDate();
    return y + '-' + ('0' + (mo + 1)).slice(-2) + '-' + ('0' + Math.min(d, last)).slice(-2);
  }
  /* Liefert je eingestelltem Intervall: { kind, months, last, due, days, state: 'ok'|'soon'|'overdue'|'unknown' } */
  function careStatus(it, settings, today) {
    var out = [];
    [['exchange', 'exchangeMonths', it.lastExchange], ['clean', 'cleanMonths', it.lastClean]].forEach(function (k) {
      var m = F(it, k[1], null);
      if (m === null) return;
      var r = { kind: k[0], months: m, last: k[2] || null, due: null, days: null, state: 'unknown' };
      if (r.last) {
        r.due = addMonths(r.last, m); r.days = daysBetween(today, r.due);
        r.state = r.days < 0 ? 'overdue' : r.days <= settings.expiryWarnDays ? 'soon' : 'ok';
      }
      out.push(r);
    });
    return out;
  }

  /* Aufgaben je Lagerort (z. B. Reinigung, Wasserwechsel): aktive Aufgaben aktiver Lagerorte mit Status */
  function taskList(st, today, lid) {
    return active(st.tasks).filter(function (tk) {
      var l = st.locations[F(tk, 'lid', '')];
      return l && !l.deleted && (!lid || l.id === lid);
    }).map(function (tk) {
      var done = st.taskDone[tk.id] || { last: null, history: [] }, m = F(tk, 'months', 1);
      var r = { tid: tk.id, lid: F(tk, 'lid'), name: F(tk, 'name', ''), months: m, last: done.last, history: done.history, due: null, days: null, state: 'unknown' };
      if (r.last) {
        r.due = addMonths(r.last, m); r.days = daysBetween(today, r.due);
        r.state = r.days < 0 ? 'overdue' : r.days <= st.settings.expiryWarnDays ? 'soon' : 'ok';
      }
      return r;
    }).sort(function (a, b) { return a.name.localeCompare(b.name); });
  }

  /* ---------- Rechtzeitig verbrauchen ----------
     Je Artikel mit bekanntem Verbrauch (eingestellt oder gelernt): Chargen nach MHD aufsummieren und prüfen,
     ob der normale Verbrauch bis zum jeweiligen MHD reicht. Erinnert, sobald die nötige Zeit plus Vorlauf
     (Warnschwelle „bald ablaufend“) die Restzeit erreicht. Beispiel: 100 Dosen, 1 pro Woche -> ca. 100 Wochen + Vorlauf vorher. */
  function eatPlan(st, today) {
    var out = [], lead = st.settings.expiryWarnDays;
    units(st).forEach(function (un) {
      if (!(un.qty > EPS)) return;
      var it = { id: un.rep.id, batches: un.batches }, set = un.usePerMonth, u = usageStats(st, un.rep.id, today);
      var perMonth = set !== null ? set : u.longPerMonth; if (!perMonth || perMonth <= 0) return;
      var perDay = perMonth / MONTH_DAYS, cum = 0, worst = null;
      (it.batches || []).forEach(function (bt) {
        var ub = bt.useBy || bt.effMhd;
        if (!(bt.qty > EPS) || !ub) return;
        var left = daysBetween(today, ub); if (left < 0) return; // Abgelaufenes meldet die Ablauf-Warnung
        cum = round9(cum + bt.qty);
        var need = cum / perDay, surplus = round9(cum - perDay * left), slack = left - need;
        if (need + lead < left) return;
        var c = { mhd: ub, left: left, cum: cum, need: Math.ceil(need), surplus: surplus > EPS ? surplus : 0, slack: slack,
          needPerMonth: left > 0 ? cum / left * MONTH_DAYS : null };
        if (!worst || c.surplus > worst.surplus || (c.surplus === worst.surplus && c.slack < worst.slack)) worst = c;
      });
      if (worst) out.push(Object.assign({ iid: un.rep.id, gid: un.group ? un.gid : null, members: un.members.map(function (m) { return m.id; }), name: un.name, unit: un.unit, perMonth: perMonth, src: set !== null ? 'set' : 'learned' }, worst));
    });
    return out.sort(function (a, b) { return (b.surplus > 0) - (a.surplus > 0) || a.slack - b.slack; });
  }

  function warnings(st, today) {
    var out = [];
    active(st.items).forEach(function (it) {
      var s = itemStatus(it, st.settings, today);
      if (s.conflict) out.push({ kind: 'conflict', iid: it.id, name: F(it, 'name', '') });
      if (s.expired) out.push({ kind: 'expired', iid: it.id, name: F(it, 'name', ''), days: s.expiredDays, qty: s.expiredQty, unit: F(it, 'unit', '') });
      if (s.expiringSoon) out.push({ kind: 'expiring', iid: it.id, name: F(it, 'name', ''), days: s.expiringDays, qty: s.expiringQty, unit: F(it, 'unit', '') });
      if (s.belowMin && !groupOfItem(st, it)) out.push({ kind: 'belowMin', iid: it.id, name: F(it, 'name', ''), qty: it.qty, min: F(it, 'minStock', null) });
      careStatus(it, st.settings, today).forEach(function (c) {
        if (c.state === 'ok') return;
        out.push({ kind: c.state === 'overdue' ? 'careOverdue' : c.state === 'soon' ? 'careSoon' : 'careUnknown', care: c.kind, iid: it.id, name: F(it, 'name', ''), days: c.days, due: c.due });
      });
    });
    units(st).forEach(function (un) { // Mindestbestand einer Gruppe: eine Warnung für die ganze Gruppe
      if (un.group && un.minStock !== null && un.minStock > 0 && un.qty < un.minStock - EPS) out.push({ kind: 'belowMin', iid: un.rep.id, gid: un.gid, name: un.name, qty: un.qty, min: un.minStock });
    });
    eatPlan(st, today).forEach(function (e) { out.push(Object.assign({ kind: e.surplus > 0 ? 'eatOver' : 'eatSoon', days: e.left }, e)); });
    taskList(st, today).forEach(function (tk) {
      if (tk.state === 'ok') return;
      out.push({ kind: tk.state === 'overdue' ? 'taskOverdue' : tk.state === 'soon' ? 'taskSoon' : 'taskUnknown', lid: tk.lid, tid: tk.tid,
        name: F(st.locations[tk.lid], 'name', '') + ': ' + tk.name, days: tk.days, due: tk.due });
    });
    var order = { conflict: 0, expired: 1, careOverdue: 2, taskOverdue: 2, expiring: 3, eatOver: 3, eatSoon: 4, careSoon: 4, taskSoon: 4, belowMin: 5, careUnknown: 6, taskUnknown: 6 };
    return out.sort(function (a, b) { return order[a.kind] - order[b.kind] || (a.days || 0) - (b.days || 0) || (a.name < b.name ? -1 : 1); });
  }

  /* ---------- Reichweite ----------
     Bedarf/Tag = Summe der Personenwerte. Vorrat = Σ Menge × Wert je Einheit.
     Werte fehlen (null) => "nicht bewertbar"; Wert 0 => wird mit 0 gezählt.
     Jede Artikelmenge wird je Dimension genau einmal gezählt; Konfliktbestände
     zählen mit der Untergrenze max(0, Buchungssaldo). */
  /* ---------- Personen: kcal-Tagesbedarf ----------
     Eigener Wert hat Vorrang. Sonst Richtwert der DGE nach Alter (aus Geburtsjahr), Geschlecht und PAL.
     Quelle: DGE, Referenzwerte Energie (dge.de/wissenschaft/referenzwerte/energie, Ableitung 2015);
     Säuglinge (PAL-unabhängig, 4 bis unter 12 Monate): DGE-FAQ Energie 2015.
     Geschlecht unbekannt: höherer Wert (Reichweite eher zu knapp als zu großzügig). PAL unbekannt: 1,6. */
  var DGE_KCAL = [ // [bis unter Alter, PAL1.4 m, w, PAL1.6 m, w, PAL1.8 m, w]
    [1, 700, 600, 700, 600, 700, 600], [4, 1200, 1100, 1300, 1200, null, null], [7, 1400, 1300, 1600, 1500, 1800, 1700],
    [10, 1700, 1500, 1900, 1800, 2100, 2000], [13, 1900, 1700, 2200, 2000, 2400, 2200], [15, 2300, 1900, 2600, 2200, 2900, 2500],
    [19, 2600, 2000, 3000, 2300, 3400, 2600], [25, 2400, 1900, 2800, 2200, 3100, 2500], [51, 2300, 1800, 2700, 2100, 3000, 2400],
    [65, 2200, 1700, 2500, 2000, 2800, 2200], [999, 2100, 1700, 2500, 1900, 2800, 2100]];
  var DGE_SRC = 'DGE-Richtwert Energiezufuhr (Referenzwerte, Stand Ableitung 2015)';
  function personAge(p, today) { var by = F(p, 'birthYear', null); return by === null ? null : Math.max(0, Number(String(today).slice(0, 4)) - by); }
  function personKcal(p, today) {
    var own = F(p, 'kcal', null);
    if (own !== null) return { kcal: own, source: 'own', age: personAge(p, today) };
    var age = personAge(p, today); if (age === null) return { kcal: null, source: null, age: null };
    var row = DGE_KCAL.filter(function (r) { return age < r[0]; })[0], pal = F(p, 'pal', null) || 1.6, sex = F(p, 'sex', null);
    var col = pal === 1.4 ? 1 : pal === 1.8 ? 5 : 3;
    if (row[col] === null) col = 3; // 1 bis unter 4 Jahre: kein Wert für PAL 1,8 -> 1,6
    var m = row[col], w = row[col + 1];
    return { kcal: sex === 'm' ? m : sex === 'w' ? w : Math.max(m, w), source: 'dge', age: age, pal: pal, sex: sex };
  }
  function itemLids(it) { // Lagerort des Artikels plus abweichende Lagerorte einzelner Chargen
    var l = []; var m = F(it, 'lid', null); if (m) l.push(m);
    (it.batches || []).forEach(function (bt) { if (bt.lid && l.indexOf(bt.lid) < 0) l.push(bt.lid); });
    return l;
  }
  function personNeed(p, dim, today) { return dim === 'kcal' ? personKcal(p, today).kcal : F(p, dim, null); }

  /* ---------- Einfrieren: Lagerdauer bei −18 °C (Richt-/Erfahrungswerte, jeweils unterer Wert) ---------- */
  var FREEZE = [
    [/frischk(ä|ae)se|quark/i, 10, 'Verbraucherzentrale NRW: 10–12 Monate'],
    [/butter/i, 6, 'Verbraucherzentrale NRW: 6–9 Monate'],
    [/(hart|schnitt)k(ä|ae)se|gouda|emmentaler|bergk(ä|ae)se|parmesan|gerieben|\bk(ä|ae)se\b/i, 2, 'Verbraucherzentrale NRW: 2–4 Monate'],
    [/hack/i, 1, 'Verbraucherzentrale (lt. Öko-Test): 1–3 Monate (mager), 1 Monat (fett)'],
    [/rind/i, 10, 'Verbraucherzentrale (lt. Öko-Test): 10–12 Monate'],
    [/kalb/i, 9, 'Verbraucherzentrale (lt. Öko-Test): 9–12 Monate'],
    [/schwein/i, 4, 'Verbraucherzentrale (lt. Öko-Test): 6–8 Monate mager, 4 Monate fett'],
    [/h(ä|ae)hnchen|huhn|geflügel|pute/i, 8, 'Verbraucherzentrale (lt. Öko-Test): 8–10 Monate'],
    [/lachs|makrele|hering|thunfisch/i, 2, 'BZfE (lt. Öko-Test): fetter Seefisch 2 Monate'],
    [/kabeljau|scholle|seelachs|seehecht|fisch/i, 5, 'BZfE (lt. Öko-Test): magerer Seefisch 5 Monate'],
    [/kr(ä|ae)uter|petersilie|schnittlauch|basilikum|dill/i, 3, 'Verbraucherzentrale Niedersachsen: 3–4 Monate']
  ];
  var FREEZE_CAT = { 'Gemüse': [6, 'Verbraucherzentrale Niedersachsen: 6–12 Monate'], 'Obst': [9, 'Verbraucherzentrale Niedersachsen: 9–12 Monate'] };
  function freezeSuggest(name, category) {
    for (var i = 0; i < FREEZE.length; i++) if (FREEZE[i][0].test(name || '')) return { months: FREEZE[i][1], src: FREEZE[i][2] };
    if (FREEZE_CAT[category]) return { months: FREEZE_CAT[category][0], src: FREEZE_CAT[category][1] };
    return null;
  }

  /* ---------- Ausgewogenheit nach Lebensmittelgruppen (BBK) ----------
     Grundvorrat pro Person für 10 Tage bei ca. 2.200 kcal/Tag laut BBK-„Ratgeber für Notfallvorsorge“ (Checkliste).
     Umgerechnet auf den kcal-Bedarf des Haushalts und das Ziel in Tagen. Gewicht aus Inhalt je Einheit (ml ≈ g). */
  var FOOD_GROUPS = [['grain', 3500], ['veg', 4000], ['fruit', 2500], ['dairy', 2600], ['protein', 1500], ['fat', 357]];
  var FG_KEYS = FOOD_GROUPS.map(function (g) { return g[0]; }).concat(['other']);
  var BBK_KCAL = 2200, BBK_SRC = 'BBK, Ratgeber für Notfallvorsorge: 10-Tage-Grundvorrat je Person (ca. 2.200 kcal/Tag)';
  var FG_NAME = [ // Reihenfolge zählt: „Thunfisch in Öl“ = Eiweiß, „Erdnussbutter“ = Nüsse
    ['protein', /(fleisch|wurst|schinken|salami|corned|fisch|hering|makrele|sardine|lachs|sprotte|h(ä|ae)hnchen|huhn|gefl(ü|ue)gel|pute|rind|schwein|\beier\b|\bei\b|volleipulver|tofu)/i],
    ['fruit', /(obst|pfirsich|birne|apfel|(ä|ae)pfel|aprikose|kirsch|mandarin|orange|ananas|pflaume|zwetschge|mirabelle|beere|frucht|kompott|n(u|ü)ss|mandel|rosine|dattel|feige|banane|mango|papaya|kiwi|melone|traube|zitrone|limette|quitte|rhabarber|litschi|lychee|cranberr|holunder|physalis|maracuja)/i],
    ['veg', /(gem(ü|ue)se|bohne|erbse|linse|kichererbse|\bmais\b|karotte|m(ö|oe)hre|tomate|gurke|paprika|sauerkraut|rote bete|k(ü|ue)rbis|pilz|champignon|spargel|sellerie|zwiebel|spinat|kohl|peperoni|oliven)/i],
    ['fat', /(\b(ö|oe)l\b|olivenöl|rapsöl|sonnenblumenöl|butter(?!milch|keks)|margarine|schmalz|ghee|kokosfett)/i],
    ['dairy', /(milch|k(ä|ae)se|joghurt|jogurt|quark|sahne|kefir|skyr|pudding)/i],
    ['grain', /(reis|nudel|pasta|spaghetti|teigwaren|mehl|haferflocken|flocken|brot|zwieback|kn(ä|ae)cke|m(ü|ue)sli|gr(ie|ei)(ß|ss)|couscous|bulgur|kartoffel|cracker|hirse|quinoa|polenta)/i]
  ];
  var FG_CAT = { 'Getreide, Mehl & Reis': 'grain', 'Brot & Backwaren': 'grain', 'Kartoffeln, Pilze & Stärke': 'grain', 'Teigwaren & Eier': 'grain', 'Gemüse': 'veg',
    'Hülsenfrüchte, Nüsse & Samen': 'veg', 'Obst': 'fruit', 'Milch & Käse': 'dairy', 'Fleisch': 'protein', 'Wurst & Fleischwaren': 'protein', 'Fisch': 'protein', 'Fette & Öle': 'fat' };
  var FG_DRINK = /(saft|säfte|nektar|schorle|smoothie)(\b|[^a-zäöüß])/i, FG_NODRINK = /(eigenen saft|dicksaft|saftschinken|saftkorn|nektarine|nektarhonig|im saft|in saft)/i;
  function foodGroupOf(it) { // { group, auto } – eigener Wert vor BLS-Code vor Name vor Kategorie
    var own = F(it, 'foodGroup', null); if (own) return { group: own, auto: false };
    var name = F(it, 'name', ''), src = F(it, 'kcalSrc', '') || '', m = src.match(/\(([A-Z])\d{6}\)/);
    // Säfte, Nektare, Schorlen, Smoothies zählen laut BBK-Checkliste zu den Getränken, nicht zu Obst/Gemüse
    if (FG_DRINK.test(name) && !FG_NODRINK.test(name)) return { group: 'other', auto: true };
    if (m) {
      var c = m[1];
      if (c === 'E') return { group: /\bei/i.test(src) && !/teigwar|nudel/i.test(src) ? 'protein' : 'grain', auto: true };
      if (c === 'H') return { group: /(n(u|ü)ss|mandel|samen|kern)/i.test(src) ? 'fruit' : 'veg', auto: true };
      if (c === 'K') return { group: /pilz|champignon/i.test(src) ? 'veg' : 'grain', auto: true };
      var byCode = { B: 'grain', C: 'grain', D: 'grain', F: 'fruit', G: 'veg', M: 'dairy', Q: 'fat', T: 'protein', U: 'protein', V: 'protein', W: 'protein' }[c];
      if (byCode) return { group: byCode, auto: true };
    }
    for (var i = 0; i < FG_NAME.length; i++) if (FG_NAME[i][1].test(name)) return { group: FG_NAME[i][0], auto: true };
    return { group: FG_CAT[F(it, 'category', '')] || 'other', auto: true };
  }
  function balance(st, today) {
    var r = reach(st, today), need = r.kcal.need, days = st.settings.targetDays || 10;
    var res = { factor: null, days: days, groups: [], missing: [], src: BBK_SRC };
    if (need === null || !(need > 0)) return res;
    res.factor = need / BBK_KCAL * days / 10;
    var have = {}, miss = {}, names = {}; res.other = [];
    active(st.items).forEach(function (it) {
      if (!(it.qty > EPS) || !kcalRelevant(F(it, 'category', ''))) return;
      var fg = foodGroupOf(it).group; if (fg === 'other') { res.other.push(F(it, 'name', '')); return; }
      var usable = it.qty;
      if (!st.settings.countExpired) usable = round9(it.qty - itemStatus(it, st.settings, today).expiredQty);
      if (usable <= EPS) return;
      var co = contentOf(it);
      if (!co) { (miss[fg] || (miss[fg] = [])).push(F(it, 'name', '')); return; }
      have[fg] = (have[fg] || 0) + usable * co.content; (names[fg] || (names[fg] = [])).push(F(it, 'name', ''));
    });
    res.groups = FOOD_GROUPS.map(function (g) {
      var target = g[1] * res.factor, h = have[g[0]] || 0;
      return { key: g[0], target: target, have: h, pct: target > 0 ? Math.round(h / target * 100) : null, missing: miss[g[0]] || [], items: names[g[0]] || [] };
    });
    return res;
  }

  function reach(st, today) {
    var persons = active(st.persons), items = active(st.items), res = {};
    ['kcal', 'liter'].forEach(function (dim) {
      var r = { dim: dim, status: 'ok', reason: null, days: null, need: null, supply: 0, massG: 0, volMl: 0, massMissing: 0, lowerBound: false,
        unrated: [], conflicts: [], excludedExpired: [], missingPersons: [], target: dim === 'kcal' ? st.settings.targetDays : st.settings.targetDaysWater, meetsTarget: null };
      if (persons.length === 0) { r.status = 'not_ratable'; r.reason = 'no_persons'; }
      else {
        r.missingPersons = persons.filter(function (p) { return personNeed(p, dim, today) === null; }).map(function (p) { return F(p, 'name', ''); });
        var need = persons.reduce(function (a, p) { return a + (personNeed(p, dim, today) || 0); }, 0);
        if (r.missingPersons.length) { r.status = 'not_ratable'; r.reason = 'person_missing'; }
        else if (need <= EPS) { r.status = 'not_ratable'; r.reason = 'need_zero'; }
        else r.need = round9(need);
      }
      var rated = 0;
      items.forEach(function (it) {
        var name = F(it, 'name', '');
        if (it.conflict && (dim === 'kcal' ? kcalPerUnit(it) : literPerUnit(it)) !== null) r.conflicts.push(name); // Konflikt => Untergrenze, auch bei 0
        if (it.qty <= EPS) return;
        var v = dim === 'kcal' ? kcalPerUnit(it) : literPerUnit(it);
        // Trinkwasser: nur Trinkwasser/Getränke und Artikel mit Literangabe zählen; Lebensmittel sind dafür nicht relevant
        if (v === null && dim === 'liter' && !isDrink(it)) return;
        if (v === null && dim === 'kcal' && (!kcalRelevant(F(it, 'category', '')) || OPTIONAL_KCAL.indexOf(F(it, 'category', '')) >= 0)) return; // z. B. Trinkwasser, Hygiene; Kaffee ohne Angabe
        if (v === 0) return; // zählt für diese Reichweite nicht (z. B. 0 l bei Lebensmitteln)
        var usable = it.qty;
        if (!st.settings.countExpired) { // abgelaufene Chargen nicht einrechnen (nur bei Artikeln, die hier zählen)
          var exq = itemStatus(it, st.settings, today).expiredQty;
          if (exq > EPS) { usable = round9(it.qty - exq); r.excludedExpired.push(usable > EPS ? name + ' (' + exq + ')' : name); }
          if (usable <= EPS) return;
        }
        if (v === null) { r.unrated.push(name); return; }
        rated++;
        r.supply = round9(r.supply + usable * v);
        if (dim === 'kcal') { var co = contentOf(it); if (co) { if (co.unit === 'g') r.massG += usable * co.content; else r.volMl += usable * co.content; } else r.massMissing++; }
      });
      if (r.status === 'ok' && rated === 0 && r.unrated.length > 0) { r.status = 'not_ratable'; r.reason = 'no_values'; }
      if (r.status === 'ok') {
        r.days = r.supply / r.need;
        if (dim === 'kcal' && today) {
          var sf = seasonFactors(st, today);
          if (sf) { r.plainDays = r.days; r.days = seasonalDays(r.supply, r.need, sf, today); r.season = sf; }
        }
        r.lowerBound = r.unrated.length > 0 || r.conflicts.length > 0;
        if (r.target !== null) r.meetsTarget = r.days >= r.target - EPS ? true : (r.lowerBound ? null : false);
      }
      res[dim] = r;
    });
    return res;
  }
  /* ---------- Verbrauch lernen ----------
     Entnahmen werden beim Öffnen gebucht. Der Verbrauch ergibt sich aus den Abständen zwischen Entnahmen:
     (Summe aller Entnahmen außer der ersten) / (Zeit zwischen erster und letzter Entnahme). */
  var DAY = 86400000, MONTH_DAYS = 365.25 / 12;
  function dayTs(iso) { var p = iso.split('-').map(Number); return Date.UTC(p[0], p[1] - 1, p[2]); }
  function endTs(today) { return dayTs(today) + DAY; }
  function dev(a, b) { return Math.abs(a - b) / Math.max(Math.abs(b), 1e-9); }
  function groupOfItem(st, it) { var g = it && F(it, 'gid', null); return g && st.groups[g] && !st.groups[g].deleted ? st.groups[g] : null; }
  function groupMembers(st, gid, withDeleted) { return Object.keys(st.items).map(function (k) { return st.items[k]; }).filter(function (x) { return F(x, 'gid', null) === gid && (withDeleted || !x.deleted); }); }
  function outsOf(st, iid) {
    var it = st.items[iid], g = groupOfItem(st, it), key = g ? g.id : iid, from = st.rateReset[key] ? dayTs(st.rateReset[key]) : 0;
    var hist = g ? groupMembers(st, g.id, true).reduce(function (a, m) { return a.concat(m.history || []); }, []).sort(function (a, b) { return a.ts - b.ts; }) : (it && it.history || []);
    return hist.filter(function (o) { return o.type === 'stock.out' && o.ts >= from; });
  }
  /* Planungseinheiten: einzelne Artikel oder ganze Verbrauchsgruppen (ein Eintrag je Gruppe).
     Mindestbestand/üblicher Verbrauch kommen bei Gruppen von der Gruppe, Bestand und Chargen werden zusammengezählt. */
  function units(st) {
    var out = [], seen = {};
    active(st.items).forEach(function (it) {
      var g = groupOfItem(st, it);
      if (!g) { out.push({ group: false, id: it.id, rep: it, members: [it], name: F(it, 'name', ''), unit: F(it, 'unit', ''), qty: it.qty, conflict: it.conflict,
        minStock: F(it, 'minStock', null), usePerMonth: F(it, 'usePerMonth', null), batches: it.batches || [], shops: F(it, 'shops', null) || [] }); return; }
      if (seen[g.id]) return; seen[g.id] = 1;
      var ms = groupMembers(st, g.id).sort(function (a, b) { return lastIn(b) - lastIn(a); }); // zuletzt eingelagertes Produkt zuerst
      var bs = []; ms.forEach(function (m) { (m.batches || []).forEach(function (b) { bs.push(Object.assign({ iid: m.id }, b)); }); });
      bs.sort(function (a, b) { var x = a.useBy || a.effMhd || '9999', y = b.useBy || b.effMhd || '9999'; return x < y ? -1 : x > y ? 1 : 0; });
      var sh = [], seenS = {}; ms.forEach(function (m) { (F(m, 'shops', null) || []).forEach(function (n) { if (!seenS[n.toLowerCase()]) { seenS[n.toLowerCase()] = 1; sh.push(n); } }); });
      out.push({ group: true, id: g.id, gid: g.id, rep: ms[0], members: ms, name: F(g, 'name', ''), unit: F(ms[0], 'unit', ''), qty: round9(ms.reduce(function (a, m) { return a + m.qty; }, 0)),
        conflict: ms.some(function (m) { return m.conflict; }), minStock: F(g, 'minStock', null), usePerMonth: F(g, 'usePerMonth', null), batches: bs, shops: sh,
        mixedUnits: ms.some(function (m) { return F(m, 'unit', '') !== F(ms[0], 'unit', ''); }) });
    });
    return out;
  }
  function lastIn(it) { var h = (it.history || []).filter(function (o) { return o.type === 'stock.in'; }); return h.length ? h[h.length - 1].ts : 0; }
  function usageStats(st, iid, today) {
    var outs = outsOf(st, iid), n = outs.length, now = endTs(today), minD = st.settings.adviceMinDays;
    var r = { n: n, total: round9(outs.reduce(function (a, o) { return a + o.data.qty; }, 0)), since: n ? outs[0].ts : null, spanDays: 0, longPerMonth: null, recentPerMonth: null, windowDays: null };
    if (n < 2) return r;
    var span = (outs[n - 1].ts - outs[0].ts) / DAY;
    r.spanDays = span;
    if (span < minD) return r;
    var sum = 0; for (var i = 1; i < n; i++) sum += outs[i].data.qty;
    r.longPerMonth = round9(sum / span * MONTH_DAYS);
    var W = Math.max(minD, 3 * span / (n - 1));
    if ((now - outs[0].ts) / DAY >= 2 * W) {
      var rs = 0; outs.forEach(function (o) { if (o.ts > now - W * DAY) rs += o.data.qty; });
      r.windowDays = Math.round(W); r.recentPerMonth = round9(rs / W * MONTH_DAYS);
    }
    return r;
  }
  function kcalEvents(st) {
    var from = st.rateReset.kcal ? dayTs(st.rateReset.kcal) : 0, ev = [];
    Object.keys(st.items).forEach(function (iid) {
      var it = st.items[iid], k = kcalPerUnit(it);
      if (k === null || k === 0) return;
      (it.history || []).forEach(function (o) { if (o.type === 'stock.out' && o.ts >= from) ev.push({ ts: o.ts, kcal: o.data.qty * k }); });
    });
    return ev.sort(function (a, b) { return a.ts - b.ts; });
  }
  function kcalUsage(st, today) {
    var ev = kcalEvents(st), now = endTs(today), minD = st.settings.adviceMinDays;
    var r = { n: ev.length, since: ev.length ? ev[0].ts : null, longPerDay: null, recentPerDay: null, windowDays: minD };
    if (!ev.length) return r;
    var total = (now - ev[0].ts) / DAY, sum = ev.reduce(function (a, e) { return a + e.kcal; }, 0);
    if (total >= minD) r.longPerDay = sum / total;
    if (total >= 2 * minD) r.recentPerDay = ev.filter(function (e) { return e.ts > now - minD * DAY; }).reduce(function (a, e) { return a + e.kcal; }, 0) / minD;
    return r;
  }
  /* Verbrauch je Kalendermonat (letzte n Monate): key = 'kcal' oder Artikel-ID */
  function monthly(st, key, today, n) {
    var ev = key === 'kcal' ? kcalEvents(st) : outsOf(st, key).map(function (o) { return { ts: o.ts, kcal: o.data.qty }; });
    var p = today.split('-').map(Number), out = [];
    for (var i = (n || 12) - 1; i >= 0; i--) {
      var d = new Date(Date.UTC(p[0], p[1] - 1 - i, 1)), ym = d.getUTCFullYear() + '-' + ('0' + (d.getUTCMonth() + 1)).slice(-2);
      out.push({ ym: ym, value: 0 });
    }
    ev.forEach(function (e) {
      var d = new Date(e.ts), ym = d.getUTCFullYear() + '-' + ('0' + (d.getUTCMonth() + 1)).slice(-2);
      out.forEach(function (m) { if (m.ym === ym) m.value = round9(m.value + e.kcal); });
    });
    return out;
  }
  /* Saisonfaktoren je Monat aus dem kcal-Verbrauch des Vorrats; erst ab 12 vollständigen Monaten Daten. */
  function seasonFactors(st, today) { return factorsFromEvents(kcalEvents(st), today); }
  /* Saisonfaktoren für einen Artikel: nur bei häufigen Entnahmen (mind. 24) über mind. 12 Monate sinnvoll */
  function itemSeason(st, iid, today) {
    var outs = outsOf(st, iid);
    if (outs.length < 24) return null;
    return factorsFromEvents(outs.map(function (o) { return { ts: o.ts, kcal: o.data.qty }; }), today);
  }
  /* mittlerer Saisonfaktor der letzten w Tage */
  function windowFactor(f, today, w) {
    if (!f) return 1;
    var end = dayTs(today), sum = 0;
    for (var i = 0; i < w; i++) sum += f[new Date(end - i * DAY).getUTCMonth()];
    return sum / w;
  }
  function factorsFromEvents(ev, today) {
    if (!ev.length) return null;
    var first = new Date(ev[0].ts), firstFull = Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 1);
    var p = today.split('-').map(Number), curStart = Date.UTC(p[0], p[1] - 1, 1);
    var perMonth = {}; // 'YYYY-MM' -> kcal/Tag, nur vollständige Monate
    ev.forEach(function (e) {
      if (e.ts < firstFull || e.ts >= curStart) return;
      var d = new Date(e.ts), k = d.getUTCFullYear() + '-' + d.getUTCMonth();
      perMonth[k] = (perMonth[k] || 0) + e.kcal;
    });
    var byM = [], cnt = [];
    for (var m = 0; m < 12; m++) { byM[m] = 0; cnt[m] = 0; }
    for (var t = firstFull; t < curStart;) {
      var d2 = new Date(t), y = d2.getUTCFullYear(), mo = d2.getUTCMonth(), days = new Date(Date.UTC(y, mo + 1, 0)).getUTCDate();
      byM[mo] += (perMonth[y + '-' + mo] || 0) / days; cnt[mo]++;
      t = Date.UTC(y, mo + 1, 1);
    }
    if (cnt.some(function (c) { return c === 0; })) return null;
    var avg = byM.map(function (v, i) { return v / cnt[i]; }), mean = avg.reduce(function (a, b) { return a + b; }, 0) / 12;
    if (mean <= 0) return null;
    return avg.map(function (v) { return Math.min(3, Math.max(0.3, round9(v / mean))); });
  }
  function seasonalDays(supply, needPerDay, f, today) {
    var p = today.split('-').map(Number), t = Date.UTC(p[0], p[1] - 1, p[2]), left = supply, days = 0;
    while (days < 36500) {
      var use = needPerDay * f[new Date(t).getUTCMonth()];
      if (use >= left) return days + left / use;
      left -= use; days++; t += DAY;
    }
    return days;
  }
  /* Hinweise zum Verbrauch (nie automatisch übernommen). Bestätigte Werte unterdrücken den Hinweis, bis sich der Wert erneut deutlich ändert. */
  function advice(st, today) {
    var thr = st.settings.adviceDeviation / 100, out = [];
    function acked(key, v) { return has(st.acks, key) && dev(v, st.acks[key]) <= thr; }
    units(st).forEach(function (un) {
      var it = un.rep, u = usageStats(st, it.id, today), set = un.usePerMonth, name = un.name, unit = un.unit, gk = un.group ? 'g:' + un.gid : null;
      if (gk) it = { id: it.id, gid: un.gid, ackId: gk }; else it = { id: it.id, gid: null, ackId: it.id };
      if (u.longPerMonth !== null) {
        if (set === null && !acked('useNew:' + it.ackId, u.longPerMonth)) out.push({ type: 'useNew', key: 'useNew:' + it.ackId, iid: it.id, gid: it.gid, name: name, unit: unit, value: u.longPerMonth, since: u.since, n: u.n });
        else if (set !== null && dev(u.longPerMonth, set) > thr && !acked('useDiff:' + it.ackId, u.longPerMonth)) out.push({ type: 'useDiff', key: 'useDiff:' + it.ackId, iid: it.id, gid: it.gid, name: name, unit: unit, set: set, value: u.longPerMonth, since: u.since, n: u.n });
      }
      if (u.recentPerMonth !== null && u.longPerMonth !== null) {
        var fi = itemSeason(st, it.id, today), expI = u.longPerMonth * windowFactor(fi, today, u.windowDays); // saisonal erwarteter Wert
        if (dev(u.recentPerMonth, expI) > thr && !acked('useShift:' + it.ackId, u.recentPerMonth))
          out.push({ type: 'useShift', key: 'useShift:' + it.ackId, iid: it.id, gid: it.gid, name: name, unit: unit, long: u.longPerMonth, expected: fi ? expI : null, value: u.recentPerMonth, windowDays: u.windowDays });
      }
    });
    var k = kcalUsage(st, today);
    if (k.recentPerDay !== null && k.longPerDay !== null) {
      var fk = seasonFactors(st, today), expK = k.longPerDay * windowFactor(fk, today, k.windowDays);
      if (dev(k.recentPerDay, expK) > thr && !acked('kcalShift', k.recentPerDay))
        out.push({ type: 'kcalShift', key: 'kcalShift', long: k.longPerDay, expected: fk ? expK : null, value: k.recentPerDay, windowDays: k.windowDays });
    }
    return out;
  }
  /* ---------- Mindestbestand-Vorschläge (nie automatisch übernommen) ----------
     Verbrauch je Tag aus eingestelltem oder erfasstem Verbrauch.
     Ohne MHD: Mindestbestand = Verbrauch × Tage der Kategorie (aufgerundet).
     Mit MHD (aus den Einlagerungen): so viel, wie bis zum MHD (+ Toleranz) abzüglich Vorlauf verbraucht wird (abgerundet),
     denn die Einkaufsliste füllt genau bis zum Mindestbestand auf. */
  function minDaysFor(st, cat) { var m = st.settings.minDays; return m && has(m, cat) ? m[cat] : MIN_DAYS_DEFAULT; }
  function minSuggestions(st, today) {
    var out = [], lead = st.settings.expiryWarnDays;
    units(st).forEach(function (un) {
      var u = usageStats(st, un.rep.id, today), set = un.usePerMonth, perMonth = set !== null ? set : u.longPerMonth;
      if (!perMonth || perMonth <= 0) return;
      var perDay = perMonth / MONTH_DAYS, cat = F(un.rep, 'category', ''), days = minDaysFor(st, cat), shelf = [], sugg, mode;
      un.members.forEach(function (m) {
        var grace = F(m, 'graceMonths', null) || 0;
        (m.history || []).forEach(function (o) {
          if (o.type !== 'stock.in' || !o.data.mhd) return;
          var d0 = new Date(o.ts), iso = d0.getFullYear() + '-' + ('0' + (d0.getMonth() + 1)).slice(-2) + '-' + ('0' + d0.getDate()).slice(-2);
          var dd = daysBetween(iso, grace ? addMonths(o.data.mhd, grace) : o.data.mhd); if (dd > 0) shelf.push(dd);
        });
      });
      var avgShelf = shelf.length ? shelf.reduce(function (a, b) { return a + b; }, 0) / shelf.length : null;
      if (avgShelf !== null) { mode = 'mhd'; sugg = Math.max(0, Math.floor(perDay * Math.max(0, avgShelf - lead) + 1e-6)); }
      else { mode = 'days'; sugg = Math.ceil(perDay * days - 1e-6); }
      var cur = un.minStock === null ? 0 : un.minStock;
      if (Math.abs(sugg - cur) < EPS) return;
      var hi = Math.max(sugg, cur), lo = Math.min(sugg, cur), key = 'min:' + (un.group ? 'g:' + un.gid : un.rep.id);
      var extreme = hi - lo >= 2 && (lo === 0 || hi / lo >= 2);
      out.push({ key: key, iid: un.rep.id, gid: un.group ? un.gid : null, name: un.name, unit: un.unit, category: cat, cur: un.minStock, sugg: sugg, perMonth: perMonth,
        src: set !== null ? 'set' : 'learned', mode: mode, days: days, shelf: avgShelf === null ? null : Math.round(avgShelf), nShelf: shelf.length, lead: lead,
        extreme: extreme, dismissed: has(st.acks, key) && st.acks[key] === sugg });
    });
    return out.sort(function (a, b) { return (b.extreme - a.extreme) || (a.name < b.name ? -1 : 1); });
  }
  /* Verbrauchsartikel: Reichweite je Artikel in Monaten (eingestellter Verbrauch pro Monat) */
  function supplies(st) {
    var target = st.settings.targetMonthsUse;
    return units(st).filter(function (un) { return un.usePerMonth !== null; }).map(function (un) {
      var u = un.usePerMonth, months = un.qty / u;
      return { iid: un.rep.id, gid: un.group ? un.gid : null, name: un.name, unit: un.unit, qty: un.qty, perMonth: u, months: months, conflict: un.conflict,
        meetsTarget: target === null ? null : months >= target - EPS, missing: target === null ? 0 : Math.max(0, round9(target * u - un.qty)) };
    }).sort(function (a, b) { return a.months - b.months; });
  }

  function floor1(x) { return Math.floor(x * 10 + 1e-6) / 10; }

  /* ---------- Einkaufsliste ---------- */
  function addDays(iso, n) { var p = iso.split('-').map(Number), d = new Date(Date.UTC(p[0], p[1] - 1, p[2] + n)); return d.toISOString().slice(0, 10); }
  /* MHD beim Einkauf (nur Artikel mit MHD und bekanntem Verbrauch): die neue Ware wird nach dem vorhandenen, noch haltbaren Bestand verbraucht.
     mind. = heute + (Bestand + Einkaufsmenge) / Verbrauch je Tag; ideal = mind. + Vorlauf (Warnschwelle), dann kommt keine Verbrauchs-Erinnerung.
     Toleranz nach MHD wird abgezogen (das aufgedruckte MHD darf um die Toleranz früher liegen). */
  function buyMhd(st, un, qty, today) {
    if (!today) return null;
    var withMhd = un.members.some(function (m) { return (m.history || []).some(function (o) { return o.type === 'stock.in' && o.data.mhd; }); });
    if (!withMhd) return null;
    var u = usageStats(st, un.rep.id, today), perMonth = un.usePerMonth !== null ? un.usePerMonth : u.longPerMonth;
    if (!perMonth || perMonth <= 0) return null;
    var stock = 0; (un.batches || []).forEach(function (bt) { var ub = bt.useBy || bt.effMhd; if (bt.qty > EPS && (!ub || ub >= today)) stock += bt.qty; });
    var days = Math.ceil((stock + qty) / (perMonth / MONTH_DAYS) - 1e-6), grace = F(un.rep, 'graceMonths', null) || 0, lead = st.settings.expiryWarnDays;
    var mn = addDays(today, days), id = addDays(today, days + lead);
    if (grace) { mn = addMonths(mn, -grace); id = addMonths(id, -grace); }
    if (mn < today) mn = today;
    return { min: mn, ideal: id < mn ? mn : id, days: days, lead: lead, perMonth: perMonth, stock: round9(stock) };
  }
  function shoppingList(st, today) {
    var target = st.settings.targetMonthsUse;
    var auto = units(st).map(function (un) {
      var m = un.minStock, u = un.usePerMonth;
      var a = m !== null && m > 0 && un.qty < m - EPS ? round9(m - un.qty) : 0;
      var b = target !== null && u !== null && un.qty < target * u - EPS ? round9(target * u - un.qty) : 0;
      var q = Math.max(a, b);
      return { auto: true, iid: un.rep.id, gid: un.group ? un.gid : null, name: un.name, qty: q, unit: un.unit, reason: b > a ? 'target' : 'min', shops: un.shops, mhd: q > 0 ? buyMhd(st, un, q, today) : null,
        members: un.group ? un.members.map(function (x) { return { iid: x.id, name: F(x, 'name', ''), shops: F(x, 'shops', null) || [] }; }) : null };
    }).filter(function (x) { return x.qty > 0; }).sort(function (a, b) { return a.name < b.name ? -1 : 1; });
    var manual = active(st.shop).map(function (e) {
      return { auto: false, sid: e.id, name: F(e, 'name', ''), qty: F(e, 'qty', null), unit: F(e, 'unit', ''), note: F(e, 'note', ''), done: !!F(e, 'done', false), ts: e.createdTs, shops: F(e, 'shops', null) || [] };
    }).sort(function (a, b) { return (a.done - b.done) || (a.ts - b.ts); });
    return { auto: auto, manual: manual };
  }
  // Alle bekannten Läden (aus Artikeln und Einkaufseinträgen), Schreibweise des ersten Vorkommens
  function allShops(st) {
    var seen = {}, out = [];
    active(st.items).concat(active(st.shop)).forEach(function (e) { (F(e, 'shops', null) || []).forEach(function (n) { var k = n.toLowerCase(); if (!seen[k]) { seen[k] = 1; out.push(n); } }); });
    return out.sort(function (a, b) { return a.localeCompare(b, 'de'); });
  }

  /* ---------- Kategorien und BLS ---------- */
  var CATEGORIES = ['Trinkwasser', 'Getränke', 'Kaffee & Tee', 'Getreide, Mehl & Reis', 'Teigwaren & Eier', 'Brot & Backwaren', 'Kartoffeln, Pilze & Stärke',
    'Hülsenfrüchte, Nüsse & Samen', 'Gemüse', 'Obst', 'Milch & Käse', 'Fleisch', 'Wurst & Fleischwaren', 'Fisch', 'Fette & Öle',
    'Zucker, Honig & Süßwaren', 'Protein- & Sportnahrung', 'Würzmittel, Salz & Backzutaten', 'Fertiggerichte, Suppen & Saucen', 'Konserven & Eingelegtes', 'Alkoholische Getränke',
    'Babynahrung', 'Tiernahrung', 'Hygiene', 'Medizin & Erste Hilfe', 'Energie & Licht', 'Werkzeug & Sonstiges'];
  // Zuordnung der BLS-Hauptgruppe (erster Buchstabe des BLS-Codes) zu den App-Kategorien
  var BLS_GROUPS = { B: 'Brot & Backwaren', C: 'Getreide, Mehl & Reis', D: 'Brot & Backwaren', E: 'Teigwaren & Eier', F: 'Obst', G: 'Gemüse',
    H: 'Hülsenfrüchte, Nüsse & Samen', K: 'Kartoffeln, Pilze & Stärke', M: 'Milch & Käse', N: 'Getränke', P: 'Alkoholische Getränke', Q: 'Fette & Öle',
    R: 'Würzmittel, Salz & Backzutaten', S: 'Zucker, Honig & Süßwaren', T: 'Fisch', U: 'Fleisch', V: 'Fleisch', W: 'Wurst & Fleischwaren',
    X: 'Fertiggerichte, Suppen & Saucen', Y: 'Fertiggerichte, Suppen & Saucen' };
  function blsCategory(code, name) {
    if (code[0] === 'N' && /wasser/i.test(name) && !/(tonic|zucker|gesüßt|aroma)/i.test(name)) return 'Trinkwasser';
    if (code[0] === 'N' && /(kaffee|espresso|tee\b|zichorie)/i.test(name) && !/eistee/i.test(name)) return 'Kaffee & Tee';
    if (/(konserve|gesäuert|eingelegt|milchsauer fermentiert)/i.test(name)) return 'Konserven & Eingelegtes'; // Dose oder Glas
    return BLS_GROUPS[code[0]] || '';
  }
  function blsShortName(name) { return String(name).split(' (')[0].trim(); } // "Zucker weiß (Raffinadezucker/Weißzucker)" -> "Zucker weiß"
  function fold(s) {
    return String(s || '').toLowerCase().replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss').replace(/[^a-z0-9]+/g, ' ').trim();
  }
  var BLS_SYN = { malzkaffee: ['kaffeeersatzpulver', 'malzhaltig'], caro: ['kaffeeersatzpulver', 'malzhaltig'], malzgetraenk: ['malzhaltig', 'malzgetraenk'], getreidekaffee: ['kaffeeersatzpulver'], kaba: ['getraenkepulver'], nesquik: ['getraenkepulver'], kakao: ['kakaopulver', 'getraenkepulver'], nudeln: ['teigwaren'], pasta: ['teigwaren'], spaghetti: ['teigwaren'], dosenbrot: ['konserve'], konserve: ['konserve'], wasser: ['mineralwasser', 'trinkwasser'] };
  var PREPARED = /\b(gebraten|gekocht|frittiert|gebacken|geduenstet|gegrillt|pochiert|zubereitet|gedaempft|geschmort)\b/;
  function tokenHit(words, tok) {
    var best = 0;
    for (var w = 0; w < words.length; w++) {
      var x = words[w], first = w === 0, sc = 0;
      if (x === tok) sc = first ? 70 : 30;
      else if (x.length >= tok.length + 4 && x.lastIndexOf(tok) === x.length - tok.length) sc = first ? 40 : 8; // Kompositum: Rapsöl, Speisesalz (nicht „Schmalz“ für „Malz“)
      else if (x.indexOf(tok) === 0) sc = first ? 25 : 10;
      else if (x.indexOf(tok) > 0) sc = 2;
      if (sc > best) best = sc;
    }
    return best;
  }
  function variants(tok) { // einfache Pluralformen: linsen -> linse, nudeln -> nudel
    var v = [tok];
    if (tok.length > 4 && /en$/.test(tok)) v.push(tok.slice(0, -1), tok.slice(0, -2));
    else if (tok.length > 4 && /[ln]$/.test(tok)) v.push(tok.slice(0, -1));
    return v.concat(BLS_SYN[tok] || []);
  }
  /* BLS-Suche: alle Suchwörter müssen vorkommen; ganze Wörter, Wortanfänge, kurze Bezeichnungen und Rohware zuerst. */
  function searchBls(items, query, limit) {
    var q = fold(query).split(' ').filter(Boolean);
    if (!q.length) return [];
    var res = searchTokens(items, q, 0);
    if (!res.length && q.length > 1) q.forEach(function (tok) { res = res.concat(searchTokens(items, [tok], 6)); }); // Markennamen u. Ä.: einzelne Wörter
    if (q.length === 1 && q[0].length >= 7) { // Komposita zerlegen: weizenmehl -> weizen mehl, haferflocken -> hafer flocken
      for (var k = 3; k <= q[0].length - 3; k++) res = res.concat(searchTokens(items, [q[0].slice(0, k), q[0].slice(k)], 4));
    }
    var seen = {}, out = [];
    res.sort(function (x, y) { return y.score - x.score || x.name.localeCompare(y.name); }).forEach(function (r) { if (!seen[r.code]) { seen[r.code] = 1; out.push(r); } });
    return out.slice(0, limit || 8);
  }
  function searchTokens(items, q, penalty) {
    var out = [];
    for (var i = 0; i < items.length; i++) {
      var n = fold(items[i][1]), words = n.split(' '), sc = 0, ok = true;
      for (var j = 0; j < q.length; j++) {
        var alts = variants(q[j]), hit = 0;
        for (var a = 0; a < alts.length; a++) hit = Math.max(hit, tokenHit(words, alts[a]) - (a ? 3 : 0));
        if (!hit) { ok = false; break; }
        sc += hit;
      }
      if (!ok) continue;
      sc -= n.length / 4;
      if (/\broh\b/.test(n)) sc += 3;
      if (PREPARED.test(n)) sc -= 10;
      if (items[i][0][0] === 'X' || items[i][0][0] === 'Y') sc -= 15;
      out.push({ code: items[i][0], name: items[i][1], kcal100: items[i][2], score: sc - penalty });
    }
    return out;
  }

  /* ---------- Mengenangaben ---------- */
  function parseQuantity(s) { // "500 g", "1,5 l", "6 x 1,5 l", "250ml" -> { content, unit, packs }
    if (!s) return null;
    var m = String(s).toLowerCase().replace(/,/g, '.').match(/(?:(\d+)\s*[x×]\s*)?(\d+(?:\.\d+)?)\s*(kg|g|mg|l|cl|ml)\b/);
    if (!m) return null;
    var v = Number(m[2]), u = m[3], f = { kg: [1000, 'g'], g: [1, 'g'], mg: [0.001, 'g'], l: [1000, 'ml'], cl: [10, 'ml'], ml: [1, 'ml'] }[u];
    return { content: round9(v * f[0]), unit: f[1], packs: m[1] ? Number(m[1]) : 1 };
  }

  /* Packungsinhalt aus freiem Text: Bezugsangaben („je 100 g“) ignorieren, „Inhalt/Füllmenge/℮“ bevorzugen */
  function findQuantity(text) {
    // typische Texterkennungsfehler bei Einheiten: „100 mi“/„100 mI“ = 100 ml, „1 k9“ = 1 kg
    var t = String(text || '').replace(/(\d)\s*m[iI1|]\b/g, '$1 ml').replace(/(\d)\s*k[9q]\b/g, '$1 kg');
    var re = /(?:(\d+)\s*[x×]\s*)?(\d+(?:[.,]\d+)?)\s*(kg|g|mg|l|cl|ml)\b/gi, m, best = null;
    while ((m = re.exec(t))) {
      var before = t.slice(Math.max(0, m.index - 14), m.index).toLowerCase();
      if (/(je|pro|per|in|of)\s*$/.test(before)) continue;
      if (m.index > 0 && !/[\s(:\/]/.test(t[m.index - 1])) continue; // Zahl muss frei stehen (kein Lesemüll wie „“7L“)
      var q = parseQuantity(m[0]); if (!q) continue;
      var sc = /(inhalt|füllmenge|nettofüllmenge|netto|abtropfgewicht|gewicht)\W*$/.test(before) ? 3 : 0;
      if (/^\s*[e℮]\b/.test(t.slice(m.index + m[0].length, m.index + m[0].length + 3))) sc += 2;
      if (!best || sc > best.sc) best = { q: q, sc: sc };
    }
    return best ? best.q : null;
  }

  /* ---------- Open Food Facts (Antwort auswerten) ---------- */
  function parseOffProduct(json) {
    if (!isObj(json) || json.status !== 1 || !isObj(json.product)) return null;
    var p = json.product, n = isObj(p.nutriments) ? p.nutriments : {};
    var name = String(p.product_name_de || p.product_name || '').trim();
    var brand = String(p.brands || '').split(',')[0].trim();
    var q = null;
    if (isNum(Number(p.product_quantity)) && Number(p.product_quantity) > 0 && /^(g|ml|kg|l|cl)$/i.test(p.product_quantity_unit || '')) q = parseQuantity(p.product_quantity + ' ' + p.product_quantity_unit);
    if (!q) q = parseQuantity(p.quantity);
    var kcal = null, src = 'Open Food Facts';
    if (isNum(Number(n['energy-kcal_100g'])) && n['energy-kcal_100g'] !== '' && n['energy-kcal_100g'] !== undefined) kcal = Number(n['energy-kcal_100g']);
    else if (isNum(Number(n['energy-kj_100g'])) && n['energy-kj_100g'] !== undefined) { kcal = Math.round(Number(n['energy-kj_100g']) / 4.184); src += ' (aus kJ umgerechnet)'; }
    var basis = q && q.unit === 'ml' ? 'ml' : 'g'; // OFF: flüssige Produkte je 100 ml, sonst je 100 g
    return { name: (brand && name.toLowerCase().indexOf(brand.toLowerCase()) < 0 ? name + ' (' + brand + ')' : name) || brand, content: q ? q.content : null,
      contentUnit: q ? q.unit : null, packs: q ? q.packs : 1, kcal100: kcal, kcalBasis: kcal === null ? null : basis, kcalSrc: kcal === null ? null : src };
  }

  /* ---------- Nährwerttabelle (Texterkennung) ---------- */
  function parseNutritionKcal(text) {
    var t = String(text || '').replace(/(\d)[,](\d)/g, '$1.$2').replace(/kca[il1|]/gi, 'kcal').replace(/k[jJ]\b/g, 'kJ').replace(/\bKJ\b/g, 'kJ');
    var basis = /100\s*m[lI1]/i.test(t) ? 'ml' : (/100\s*g/i.test(t) ? 'g' : null);
    var pair = /(\d{2,4}(?:\.\d)?)\s*(?:kJ)?\s*[\/|]\s*(\d{1,3}(?:\.\d)?)\s*(?:kcal)?/g, m, best = null;
    while ((m = pair.exec(t))) {
      var kj = Number(m[1]), kc = Number(m[2]), ratio = kj / kc;
      if (kc > 0 && ratio > 3.9 && ratio < 4.4) { best = { kcal100: kc, basis: basis, method: 'kJ/kcal' }; break; }
    }
    if (!best) {
      var direct = /(\d{1,3}(?:\.\d)?)\s*kcal/g;
      while ((m = direct.exec(t))) { if (Number(m[1]) <= 950) { best = { kcal100: Number(m[1]), basis: basis, method: 'kcal' }; break; } }
    }
    if (!best) {
      var kjOnly = /(\d{2,4}(?:\.\d)?)\s*kJ/.exec(t);
      if (kjOnly && Number(kjOnly[1]) <= 4000) best = { kcal100: Math.round(Number(kjOnly[1]) / 4.184), basis: basis, method: 'kJ' };
    }
    if (best && best.kcal100 === 0 && !/\b0\s*kcal/.test(t)) best = null;
    return best;
  }

  /* ---------- Produktfotos (Vorder-/Rückseite) auslesen ----------
     Eingabe: erkannte Textzeilen [{ text, height, conf }] bzw. Volltext. Ergebnis sind Vorschläge, die der Nutzer prüft. */
  var CATEGORY_HINTS = [
    ['Trinkwasser', /\b(mineralwasser|tafelwasser|quellwasser|trinkwasser)\b/i],
    ['Tiernahrung', /(alleinfuttermittel|ergänzungsfuttermittel|für (hunde|katzen)|katzenfutter|hundefutter)/i],
    ['Babynahrung', /(säuglings|babynahrung|folgemilch|anfangsmilch|nach dem \d+\.? monat)/i],
    ['Medizin & Erste Hilfe', /(arzneimittel|packungsbeilage|wirkstoff|tabletten|kapseln|pflaster|verband|apotheke|schmerz)/i],
    ['Energie & Licht', /(batterie|baterij|akku|alkaline|mignon|\bmicro\b|\bmonozelle|\bbabyzelle|\bmah\b|\blr\s?6\b|\blr\s?03\b|\bkerze|teelicht|leuchtmittel|taschenlampe)/i],
    ['Hygiene', /(\baqua\b|\bparfum\b|ingredients|handcreme|hautcreme|duschgel|shampoo|spülung|seife|zahnpasta|zahncreme|deodorant|\bdeo\b|bodylotion|toilettenpapier|taschentücher|rasier|binden|tampons|windeln|kosmetik|kondom|feuchttücher|wattepads|wattestäbchen|zahnbürste|zahnseide|slipeinlage|menstruation)/i],
    // Kaffee, Tee und Kaffeeersatz (Malzkaffee, Caro, Zichorie): fast ohne Kalorien, zählen weder für kcal noch Trinkwasser
    // Protein-/Fitnessprodukte vor allem anderen (sonst z. B. „Protein Pudding“ -> Backwaren)
    ['Protein- & Sportnahrung', /(protein|whey|eiwei(ß|ss)pulver|casein|kasein|isolat|bcaa|kreatin|creatin|sportriegel|energy ?gel|cookie ?dough)/i],
    ['Zucker, Honig & Süßwaren', /(s(ü|ue)(ß|ss)stoff|s(ü|ue)(ß|ss)ungsmittel|stevia|erythrit|xylit|birkenzucker|sucralose|fl(ü|ue)ssigs(ü|ue)(ß|ss)e|kokosbl(ü|ue)tenzucker|agavendicksaft|ahornsirup|reissirup|dattelsirup)/i],
    ['Getränke', /eistee/i],
    ['Kaffee & Tee', /(kaffee|espresso|cappuccino|caro\b|zichorie|tee\b|teebeutel|rooibos|\bmate\b)/i],
    ['Getränke', /(fruchtsaft|direktsaft|nektar|limonade|erfrischungsgetränk|\bsaft\b|eistee)/i],
    ['Milch & Käse', /(\bh-?milch|haltbare (voll)?milch|\bmilch\b|milchpulver|kondensmilch|(hafer|soja|mandel|reis|dinkel|erbsen)-?(milch|drink))/i],
    ['Konserven & Eingelegtes', /(konserve|\bdose\b|\bdosen|abtropfgewicht|eingelegt|essiggurke|gewürzgurke|gurken|peperoni|pfefferoni|sauerkraut|rote bete|\bin lake\b|aufguss|süß-?sauer|sauer eingelegt)/i],
    ['Fertiggerichte, Suppen & Saucen', /(so(ß|ss)e|sauce|\bsugo|bolognese|eintopf|suppe|ravioli|fertiggericht|chili con)/i]
  ];
  function guessCategory(text, name, blsItems) {
    var all = (text || '') + ' ' + (name || '');
    for (var i = 0; i < CATEGORY_HINTS.length; i++) if (CATEGORY_HINTS[i][1].test(all)) return CATEGORY_HINTS[i][0];
    if (blsItems && name) { // Lebensmittel: Kategorie des besten BLS-Treffers, nur bei eindeutigem Wortanfang
      var r = searchBls(blsItems, name.split(' ').slice(0, 2).join(' '), 1)[0];
      if (r && r.score >= 40) return blsCategory(r.code, r.name);
    }
    return '';
  }
  function cleanName(t) {
    t = String(t || '').replace(/[|_~^*"“”„®©™<>{}\[\]\\]/g, ' ').replace(/\s+/g, ' ').trim();
    if (t === t.toUpperCase() && /[A-ZÄÖÜ]{3,}/.test(t)) t = t.toLowerCase().replace(/(^|[\s\-\/])([a-zäöü])/g, function (m, a, b) { return a + b.toUpperCase(); });
    return t;
  }
  /* Vorderseite: größte Schrift = Produktname (+ zweitgrößte Zeile, wenn ähnlich groß), Menge aus dem Text */
  function parseProductFront(lines, fullText) {
    var cand = (lines || []).filter(function (l) {
      var txt = String(l.text || '').trim(), letters = (txt.match(/[A-Za-zÄÖÜäöüß]/g) || []).length;
      return letters >= 3 && letters / Math.max(1, txt.replace(/\s/g, '').length) >= 0.6 && (l.conf === undefined || l.conf >= 45) && !parseQuantity(txt);
    }).sort(function (a, b) { return b.height - a.height; });
    var name = '';
    if (cand.length) {
      name = cleanName(cand[0].text);
      if (cand[1] && cand[1].height >= cand[0].height * 0.7 && name.length < 30) { // zwei große Zeilen in Lesereihenfolge
        var two = [cand[0], cand[1]].sort(function (a, b) { return (a.y || 0) - (b.y || 0); });
        name = cleanName(two[0].text + ' ' + two[1].text);
      }
    }
    var q = findQuantity(fullText || (lines || []).map(function (l) { return l.text; }).join('\n'));
    return { name: name, content: q ? q.content : null, contentUnit: q ? q.unit : null };
  }
  /* Rückseite: kcal je 100, Menge, MHD (nur mit Stichwort), Kategorie-Hinweise */
  function parseProductBack(text, today) {
    var t = String(text || ''), r = { kcal: parseNutritionKcal(t), quantity: findQuantity(t), mhd: null };
    var KW = '(mindestens haltbar bis|haltbar bis|mhd|zu verbrauchen bis|verwenden vor|verwendbar bis|best before|use by|exp\\.?)';
    var m = t.match(new RegExp(KW + '[^0-9]{0,25}(\\d{1,2})[.\\/](\\d{1,2})[.\\/](\\d{2,4})', 'i'));
    var iso = null, y;
    if (m) { y = Number(m[4]); if (y < 100) y += 2000; iso = y + '-' + ('0' + m[3]).slice(-2) + '-' + ('0' + m[2]).slice(-2); }
    else { // nur Monat/Jahr (z. B. Batterien „Verwenden vor 09/2031“): letzter Tag des Monats
      m = t.match(new RegExp(KW + '(?:\\s*ende)?[^0-9]{0,25}(\\d{1,2})[.\\/\\-](\\d{4}|\\d{2})(?!\\d)', 'i'));
      if (m && Number(m[2]) >= 1 && Number(m[2]) <= 12) {
        y = Number(m[3]); if (y < 100) y += 2000;
        var last = new Date(Date.UTC(y, Number(m[2]), 0)).getUTCDate();
        iso = y + '-' + ('0' + m[2]).slice(-2) + '-' + last;
      }
    }
    if (iso && isDate(iso) && (!today || iso >= today)) r.mhd = iso;
    return r;
  }

  /* ---------- Kassenbon ---------- */
  function receiptKey(s) {
    return String(s || '').toUpperCase().replace(/Ä/g, 'AE').replace(/Ö/g, 'OE').replace(/Ü/g, 'UE').replace(/ß/g, 'SS')
      .replace(/[^A-Z0-9 ]+/g, ' ').replace(/\b\d+\b/g, ' ').replace(/\s+/g, ' ').trim();
  }
  var RECEIPT_STOP = /^(SUMME|ZU ZAHLEN|ZWISCHENSUMME|GESAMT|TOTAL|BAR|GEGEBEN|RUECKGELD|EC|KARTE|KARTENZAHLUNG|GIROCARD|VISA|MASTERCARD)\b/;
  var RECEIPT_SKIP = /^(MWST|UST|NETTO|BRUTTO|STEUER|PFAND|LEERGUT|RABATT|PREISVORTEIL|COUPON|BON|KASSE|BEDIENER|DATUM|UHRZEIT|TSE|EUR|ARTIKEL|ANZAHL|POS|SIGNATUR|SERIENNUMMER|KUNDENBELEG|VIELEN DANK|DANKE|TEL|WWW|UID|ST NR|FILIALE|MARKT)\b/;
  function parseReceipt(text) {
    var out = [], pending = null;
    String(text || '').split(/\r?\n/).forEach(function (raw) {
      if (out.stop) return;
      var line = raw.replace(/\s+/g, ' ').trim();
      if (!line) return;
      var key = receiptKey(line);
      if (RECEIPT_STOP.test(key)) { out.stop = true; return; }
      var qm = line.match(/^(\d{1,3})\s*(?:stk|st|x)?\.?\s*[x×*]\s*(\d{1,4}[.,]\d{2})/i);
      var wm = line.match(/(\d{1,3}[.,]\d{1,3})\s*kg\s*[x×*]/i);
      if (qm || wm) {
        var q = qm ? Number(qm[1]) : Number(wm[1].replace(',', '.'));
        var target = out.length && out[out.length - 1].qty === null && !out[out.length - 1].qtyFromNext ? out[out.length - 1] : null;
        if (target) { target.qty = q; target.qtyUnit = wm ? 'kg' : null; }
        else pending = { qty: q, unit: wm ? 'kg' : null };
        var rest = line.replace(qm ? qm[0] : wm[0], '').trim();
        if (!/[A-Za-zÄÖÜäöü]{3,}/.test(rest.replace(/EUR|kg|Stk/gi, ''))) return;
      }
      var m = line.match(/^(.*?[A-Za-zÄÖÜäöüß]{2,}.*?)\s+(-?\d{1,4}[.,]\d{2})\s*(?:€|EUR)?\s*[A-Z0-9*]?\s*$/);
      if (!m) return;
      var name = m[1].replace(/\s+\d{1,3}\s*[x×*]\s*$/, '').trim(), price = Number(m[2].replace(',', '.'));
      if (price < 0 || RECEIPT_SKIP.test(receiptKey(name)) || !receiptKey(name)) return;
      var item = { raw: line, name: name, key: receiptKey(name), price: price, qty: null, qtyUnit: null };
      if (pending) { item.qty = pending.qty; item.qtyUnit = pending.unit; item.qtyFromNext = true; pending = null; }
      out.push(item);
    });
    return out.map(function (x) { return { raw: x.raw, name: x.name, key: x.key, price: x.price, qty: x.qty === null ? 1 : x.qty, qtyUnit: x.qtyUnit }; });
  }
  function bigrams(s) { var b = {}; s = s.replace(/ /g, ''); for (var i = 0; i < s.length - 1; i++) b[s.substr(i, 2)] = (b[s.substr(i, 2)] || 0) + 1; return b; }
  function dice(a, b) {
    var A = bigrams(a), B = bigrams(b), inter = 0, na = 0, nb = 0, k;
    for (k in A) { na += A[k]; if (B[k]) inter += Math.min(A[k], B[k]); }
    for (k in B) nb += B[k];
    return na + nb ? 2 * inter / (na + nb) : 0;
  }
  function tokenScore(rk, ik) { // Kassenbon-Abkürzungen: "BUTT DT MARKEN" ~ "BUTTER DEUTSCHE MARKENBUTTER"
    var rt = rk.split(' ').filter(function (x) { return x.length >= 3; }), it = ik.split(' ');
    if (!rt.length) return 0;
    var hit = rt.filter(function (r) { return it.some(function (i) { return i.indexOf(r) === 0 || r.indexOf(i) === 0 && i.length >= 3; }); }).length;
    return hit / rt.length;
  }
  /* Liefert { status: 'alias'|'ignore'|'suggest'|'unknown', iid, score } */
  function matchReceiptLine(line, st) {
    if (has(st.aliases, line.key)) {
      var a = st.aliases[line.key];
      if (a === null) return { status: 'ignore', iid: null, score: 1 };
      if (st.items[a] && !st.items[a].deleted) return { status: 'alias', iid: a, score: 1 };
    }
    var best = null;
    active(st.items).forEach(function (it) {
      var ik = receiptKey(F(it, 'name', ''));
      var sc = Math.max(dice(line.key, ik), tokenScore(line.key, ik));
      if (!best || sc > best.score) best = { iid: it.id, score: sc };
    });
    if (best && best.score >= 0.5) return { status: 'suggest', iid: best.iid, score: best.score };
    return { status: 'unknown', iid: null, score: best ? best.score : 0 };
  }

  /* ---------- Backup / Import ---------- */
  function buildBackup(journal, meta) {
    var j = normalize(journal);
    return { format: FORMAT, version: FORMAT_VERSION, exportedAt: meta.exportedAt, deviceId: meta.deviceId, appVersion: meta.appVersion || '', opCount: j.length, checksum: checksum(j), journal: j };
  }

  function migrate(b) { return b; } // Platzhalter für künftige Formatversionen (< FORMAT_VERSION)

  function parseBackup(text) {
    var o;
    try { o = JSON.parse(text); } catch (e) { return { ok: false, code: 'corrupt_json' }; }
    if (!isObj(o) || o.format !== FORMAT) return { ok: false, code: 'not_backup' };
    if (!Number.isInteger(o.version) || o.version < 1) return { ok: false, code: 'bad_version' };
    if (o.version > FORMAT_VERSION) return { ok: false, code: 'too_new', detail: o.version };
    if (!Array.isArray(o.journal)) return { ok: false, code: 'corrupt_structure' };
    // Version 1 ist eine Teilmenge von Version 2: keine Umwandlung nötig, wird aber geprüft.
    if (typeof o.checksum !== 'string' || o.checksum !== checksum(o.journal)) return { ok: false, code: 'checksum' };
    if (o.opCount !== undefined && o.opCount !== o.journal.length) return { ok: false, code: 'corrupt_structure' };
    var seen = Object.create(null);
    for (var i = 0; i < o.journal.length; i++) {
      var op = o.journal[i];
      if (!validateOp(op)) return { ok: false, code: 'invalid_op', detail: i + 1 };
      if (seen[op.id] !== undefined && seen[op.id] !== canonical(op)) return { ok: false, code: 'duplicate_conflict', detail: op.id };
      seen[op.id] = canonical(op);
    }
    return { ok: true, backup: migrate(o) };
  }

  /* Plant einen Import, ohne Daten zu verändern. mode: 'merge' | 'replace'. */
  function planImport(localOps, backup, opts) {
    opts = opts || {};
    var mode = opts.mode === 'replace' ? 'replace' : 'merge';
    var keepDel = opts.keepLocalDeletions !== false;
    var local = normalize(localOps), bj = normalize(backup.journal);
    var localById = Object.create(null);
    local.forEach(function (op) { localById[op.id] = canonical(op); });
    for (var i = 0; i < bj.length; i++) {
      if (localById[bj[i].id] !== undefined && localById[bj[i].id] !== canonical(bj[i])) return { ok: false, code: 'id_clash', detail: bj[i].id };
    }
    var result;
    if (mode === 'merge') result = normalize(local.concat(bj));
    else {
      result = bj.slice();
      if (keepDel) {
        var bState = computeState(bj);
        local.forEach(function (op) {
          var t = op.type.split('.');
          if (t[1] !== 'delete') return;
          var coll = { person: bState.persons, item: bState.items, location: bState.locations, shop: bState.shop }[t[0]];
          var e = coll[op.data[ENT_KEY[t[0]]]];
          if (e && !e.deleted) result.push(op);
        });
        result = normalize(result);
      }
    }
    var L = computeState(local), R = computeState(result), B = computeState(bj);
    var resultIds = Object.create(null); result.forEach(function (op) { resultIds[op.id] = 1; });
    var summary = {
      mode: mode, addedOps: result.filter(function (op) { return localById[op.id] === undefined; }).length,
      removedOps: local.filter(function (op) { return !resultIds[op.id]; }).length, resultOps: result.length,
      backupExportedAt: backup.exportedAt, backupOps: bj.length
    };
    ['items', 'persons', 'locations'].forEach(function (c) {
      var g = { added: [], deletedByImport: [], keptDeleted: [], restored: [], lost: [], changed: [] };
      var ids = Object.keys(Object.assign({}, L[c], R[c]));
      ids.forEach(function (id) {
        var l = L[c][id], r = R[c][id], b = B[c][id];
        var name = F(r || l || b, 'name', id);
        var lAct = l && !l.deleted, rAct = r && !r.deleted;
        if (rAct && !l) g.added.push(name);
        else if (lAct && r && r.deleted) g.deletedByImport.push(name);
        else if (lAct && !r) g.lost.push(name);
        else if (l && l.deleted && rAct) g.restored.push(name);
        else if (l && l.deleted && b && !b.deleted) g.keptDeleted.push(name);
        else if (lAct && rAct && (canonical(l.fields) !== canonical(r.fields) || (c === 'items' && Math.abs(l.raw - r.raw) > EPS))) g.changed.push(name);
      });
      summary[c] = g;
    });
    summary.newConflicts = active(R.items).filter(function (it) { return it.conflict && !(L.items[it.id] && L.items[it.id].conflict); }).map(function (it) { return F(it, 'name', ''); });
    return { ok: true, journal: result, summary: summary, newDeviceId: mode === 'replace' };
  }

  /* ---------- Texte (zentral, übersetzbar) ---------- */
  var TEXT = {
    de: {
      appName: 'Vorratsfuchs', nav_overview: 'Übersicht', nav_stock: 'Bestand', nav_shop: 'Einkauf', nav_household: 'Haushalt', nav_more: 'Mehr',
      reach_title: 'Reichweite', reach_kcal: 'Kalorien', reach_liter: 'Trinkwasser', days: '{n} Tage', day1: '1 Tag',
      not_ratable: 'nicht bewertbar', lower_bound: 'mindestens', lower_bound_note: 'Untergrenze',
      reason_no_persons: 'Keine Personen im Haushalt.', reason_person_missing: 'Tagesbedarf fehlt bei: {names}.',
      reason_need_zero: 'Tagesbedarf ist 0.', reason_no_values: 'Keinem Artikel ist ein Wert je Einheit zugeordnet.',
      unrated_items: 'Nicht bewertbar (ohne Angabe): {names}', conflict_items: 'Bestandskonflikt (als Untergrenze gezählt): {names}',
      expired_excluded: 'Abgelaufen, nicht eingerechnet: {names}',
      need_per_day: 'Bedarf/Tag: {need}', supply_total: 'Vorrat: {supply}', target: 'Ziel: {n} Tage', target_unset: 'Ziel-Tage nicht festgelegt',
      target_met: 'Ziel erreicht', target_missed: 'Ziel nicht erreicht', target_unknown: 'Ziel evtl. nicht erreicht',
      warnings_title: 'Warnungen', no_warnings: 'Keine Warnungen.',
      w_conflict: 'Bestandskonflikt – Korrekturbuchung nötig', w_expired: 'abgelaufen seit {n} Tagen', w_expired0: 'abgelaufen',
      w_expiring: 'läuft in {n} Tagen ab', w_expiring0: 'läuft heute ab', w_belowMin: 'unter Mindestbestand ({qty} von {min})',
      w_eatOver: 'Zu viel bis MHD {d}: {q} – bei {r} verfallen ca. {s}. Nötig wären {n}.',
      w_eatSoon: 'Jetzt regelmäßig verbrauchen: {q} bis MHD {d} – bei {r} bleiben nur {w} Puffer.',
      w_eatOver_s: 'Zu viel bis MHD {d} – ca. {s} verfallen', w_eatSoon_s: 'Bis MHD {d} nur knapp – regelmäßig verbrauchen', more_details: 'Mehr', show_all_n: '{n} weitere anzeigen',
      per_week: '{v}/Woche', per_month: '{v}/Monat',
      backup_hint: 'Letzter Export: {when}. Bitte Backup erstellen.', backup_never: 'Noch kein Export. Bitte Backup erstellen.', backup_now: 'Jetzt exportieren',
      st_conflict: 'Bestandskonflikt', st_expired: 'Abgelaufen', st_expiring: 'Bald ablaufend', st_belowMin: 'Unter Mindestbestand', st_empty: 'Leer',
      stock_title: 'Bestand', add_item: 'Artikel hinzufügen', search: 'Suchen', no_items: 'Noch keine Artikel.', filter_all: 'Alle Lagerorte',
      item_new: 'Neuer Artikel', item_edit: 'Artikel bearbeiten', f_name: 'Name', f_category: 'Kategorie', f_qty: 'Anfangsmenge', f_qty_short: 'Menge', f_unit: 'Einheit',
      f_location: 'Lagerort', f_none: '– keiner –', f_mhd: 'Mindesthaltbarkeitsdatum', f_kcal: 'kcal je Einheit (optional)', f_liter: 'Liter Trinkwasser je Einheit (optional)',
      f_minStock: 'Mindestbestand (optional)', f_note: 'Notiz (optional)', f_amount: 'Menge', f_counted: 'Gezählte Menge',
      hint_optional_value: 'Leer lassen = unbekannt (nicht bewertbar). 0 = enthält nichts.',
      save: 'Speichern', cancel: 'Abbrechen', delete: 'Löschen', edit: 'Bearbeiten', back: 'Zurück', close: 'Schließen', confirm: 'Bestätigen',
      b_in: 'Zugang', b_out: 'Entnahme', b_correct: 'Korrektur', history: 'Verlauf', no_history: 'Keine Buchungen.',
      h_in: 'Zugang +{q}', h_out: 'Entnahme −{q}', h_correct: 'Korrektur auf {q}', h_device: 'Gerät {d}',
      qty_label: 'Bestand', mhd_label: 'MHD', kcal_label: 'kcal/Einheit', liter_label: 'Liter/Einheit', min_label: 'Mindestbestand', unknown: 'unbekannt',
      conflict_explain: 'Die Buchungen ergeben einen negativen Saldo ({raw}). Angezeigt wird die Untergrenze 0. Bitte zählen und eine Korrektur buchen.',
      err_required: 'Bitte ausfüllen.', err_number: 'Bitte eine Zahl ≥ 0 eingeben.', err_positive: 'Bitte eine Zahl > 0 eingeben.', err_integer: 'Bitte eine ganze Zahl eingeben.',
      err_exceeds: 'Mehr als der Bestand ({qty}). Bei Abweichung bitte Korrektur buchen.', err_date: 'Ungültiges Datum.',
      confirm_delete_item: '„{name}“ löschen? Der Verlauf bleibt im Journal erhalten.', deleted_ok: 'Gelöscht.', saved_ok: 'Gespeichert.', booked_ok: 'Gebucht.',
      shop_title: 'Einkaufsliste', shop_auto: 'Automatisch (unter Mindestbestand)', shop_manual: 'Manuell', shop_add: 'Eintrag hinzufügen', shop_empty: 'Keine Einträge.',
      shop_book: 'Zugang buchen', shop_done: 'Erledigt', shop_need: 'fehlt: {q}',
      household_title: 'Haushalt', person_add: 'Person hinzufügen', person_new: 'Neue Person', person_edit: 'Person bearbeiten', no_persons: 'Noch keine Personen.',
      p_kcal: 'Eigener kcal-Tagesbedarf (optional)', p_kcal_hint: 'Leer = automatisch nach Alter (DGE-Richtwert). Eigener Wert hat Vorrang.', p_liter: 'Tagesbedarf Liter Trinkwasser', p_hint: 'Der kcal-Bedarf passt sich jedes Jahr automatisch dem Alter an.',
      p_src: 'Automatische kcal-Werte: {s}. Alter aus dem Geburtsjahr; Wechsel jeweils zum 1. Januar.', p_birthYear: 'Geburtsjahr', p_sex: 'Geschlecht', sex_none: 'keine Angabe (höherer Wert)', sex_m: 'männlich', sex_w: 'weiblich',
      p_pal: 'Aktivität', pal_14: 'wenig (überwiegend sitzend, PAL 1,4)', pal_16: 'mittel (PAL 1,6)', pal_18: 'viel (überwiegend stehend/gehend, PAL 1,8)',
      p_kcal_dge: '{k} kcal · DGE-Richtwert, {a} Jahre', p_kcal_own: '{k} kcal · eigener Wert', err_year: 'Jahr zwischen 1900 und heute.',
      f_freezer: 'Gefrierort (Gefrierschrank/-truhe)', freeze: 'Einfrieren', freeze_title: 'Einfrieren', freeze_months: 'Lagerdauer im Gefrierschrank (Monate)',
      freeze_hint_src: 'Vorschlag: {m} Monate ({s}, bei −18 °C).', freeze_hint_none: 'Kein Richtwert hinterlegt – bitte selbst festlegen.',
      freeze_new: 'Neues Datum: {d}', freeze_move: 'Lagerort auf „{l}“ ändern', frozen_on: 'eingefroren am {d}', freeze_ok: 'Eingefroren.',
      f_freeze_batch: 'Welche Charge?', f_batch_loc: 'Lagerort dieser Menge', freeze_in: 'Wird eingefroren – MHD = heute + Lagerdauer', freeze_to: 'Lagerort nach dem Einfrieren', loc_keep: 'unverändert', f_origMhd: 'MHD auf der Packung (optional, zur Info)', orig_mhd: 'Original-MHD {d}', f_freeze_date: 'Eingefroren am',
      target_days: 'Ziel Lebensmittel: Vorrat für … Tage', target_days_water: 'Ziel Trinkwasser: Vorrat für … Tage', target_days_water_hint: 'Getrennt einstellbar, z. B. kürzer als bei Lebensmitteln. Leer = kein Ziel.', target_days_hint: 'Leer = kein Ziel.', confirm_delete_person: '„{name}“ entfernen?',
      more_title: 'Mehr', locations_title: 'Lagerorte', location_add: 'Lagerort hinzufügen', location_new: 'Neuer Lagerort', no_locations: 'Noch keine Lagerorte.',
      location_in_use: 'Lagerort wird von {n} Artikel(n) verwendet und kann nicht gelöscht werden.', confirm_delete_location: '„{name}“ löschen?',
      settings_title: 'Einstellungen', s_expiry: 'Warnung „bald ablaufend“ ab Tagen vor MHD', s_countExpired: 'Abgelaufene Artikel in Reichweite einrechnen',
      s_backupDays: 'Backup-Hinweis nach Tagen ohne Export', s_theme: 'Darstellung', theme_auto: 'Wie System', theme_light: 'Hell', theme_dark: 'Dunkel',
      export_title: 'Daten sichern', export_btn: 'Export (JSON-Datei)', import_btn: 'Import / Wiederherstellen', export_ok: 'Export erstellt: {file}',
      import_preview: 'Import-Vorschau', import_mode: 'Art des Imports', mode_merge: 'Zusammenführen (Journal vereinigen)', mode_replace: 'Wiederherstellen (lokale Daten ersetzen, neue Geräte-ID)',
      keep_deletions: 'Lokale Löschungen beibehalten', import_apply: 'Import ausführen', import_ok: 'Import abgeschlossen.', import_cancelled: 'Import abgebrochen. Nichts geändert.',
      imp_backup: 'Backup vom {when}, {n} Buchungen', imp_added_ops: 'Neue Buchungen: {n}', imp_removed_ops: 'Lokale Buchungen, die entfallen: {n}',
      imp_added: 'Neu', imp_changed: 'Geändert', imp_deletedByImport: 'Werden durch Import gelöscht', imp_keptDeleted: 'Lokal gelöscht – bleiben gelöscht',
      imp_restored: 'Lokal gelöscht – werden WIEDERHERGESTELLT', imp_lost: 'Fehlen im Backup – gehen VERLOREN', imp_newConflicts: 'Neue Bestandskonflikte',
      imp_items: 'Artikel', imp_persons: 'Personen', imp_locations: 'Lagerorte', imp_nothing: 'Keine Änderungen.',
      ie_corrupt_json: 'Datei ist beschädigt (kein gültiges JSON).', ie_not_backup: 'Keine Vorratsfuchs-Sicherung.', ie_bad_version: 'Ungültige Versionsangabe.',
      ie_too_new: 'Sicherung hat Version {d}, diese App kann nur bis Version {max} lesen. Bitte App aktualisieren.', ie_corrupt_structure: 'Datei ist beschädigt (Struktur).',
      ie_checksum: 'Datei ist beschädigt oder verändert (Prüfsumme stimmt nicht).', ie_invalid_op: 'Datei ist beschädigt (Eintrag {d} ungültig).',
      ie_duplicate_conflict: 'Datei ist beschädigt (doppelte ID mit abweichendem Inhalt).', ie_id_clash: 'Konflikt: gleiche Buchungs-ID mit anderem Inhalt als lokal.',
      ie_read: 'Datei konnte nicht gelesen werden.', ie_storage: 'Speichern fehlgeschlagen. Nichts geändert.',
      reset_title: 'Daten zurücksetzen', reset_btn: 'Alle Daten löschen', reset_confirm: 'Alle Daten auf diesem Gerät endgültig löschen? Tippe LÖSCHEN zur Bestätigung.', sort_label: 'Sortieren', sort_mhd: 'Ablaufdatum (nächstes zuerst)', sort_name: 'Name A–Z', sort_category: 'nach Kategorie', sort_location: 'nach Lagerort', no_category: 'Ohne Kategorie', no_location: 'Ohne Lagerort', reset_step1: 'Möchtest du vorher ein Backup exportieren? Damit lässt sich später alles wiederherstellen.', reset_backup_first: 'Erst Backup exportieren',
      reset_skip_backup: 'Ohne Backup weiter', reset_saved: 'Backup wurde gespeichert.', reset_unsaved: 'Kein neues Backup gespeichert – ohne Backup lassen sich die Daten nicht wiederherstellen.',
      reset_step2: 'Alle Daten werden unwiderruflich aus der App gelöscht. Bist du absolut sicher? Dann tippe LÖSCHEN ein.', reset_word_label: 'Zur Bestätigung LÖSCHEN eintippen', reset_final_btn: 'Endgültig löschen',
      reset_word: 'LÖSCHEN', reset_ok: 'Alle Daten gelöscht.', reset_wrong: 'Bestätigungswort stimmt nicht.',
      test_title: 'Testfunktionen', sim_conflict: 'Konfliktfall simulieren', sim_conflict_hint: 'Legt „Testartikel Konflikt“ mit 10 Einheiten an; zwei Geräte buchen je 8 Entnahmen à 1 Einheit.',
      sim_ok: 'Konfliktfall erzeugt.', tests_link: 'Automatische Tests öffnen',
      info_title: 'Info', info_device: 'Geräte-ID: {d}', info_ops: 'Buchungen im Journal: {n}', info_version: 'Datenformat-Version: {v}',
      offline_ready: 'Offline verfügbar.',
      care_title: 'Austausch & Reinigung', f_exchangeMonths: 'Austausch alle … Monate (optional)', f_cleanMonths: 'Reinigung alle … Monate (optional)',
      hint_care: 'Intervall selbst festlegen, z. B. für Tankwasser oder Kanister. Leer = keine Erinnerung.',
      care_exchange: 'Austausch', care_clean: 'Reinigung', care_last: 'zuletzt: {d}', care_never: 'noch nicht erfasst', care_next: 'fällig: {d}',
      care_done_exchange: 'Austausch erledigt', care_done_clean: 'Reinigung erledigt', care_date: 'Datum', care_history: '{k} am {d}',
      care_every: 'alle {n} Monate', care_ok: 'im Plan', care_missing: 'Datum fehlt', st_careDue: 'Austausch/Reinigung fällig',
      w_careOverdue_exchange: 'Austausch überfällig seit {n} Tagen', w_careOverdue_clean: 'Reinigung überfällig seit {n} Tagen',
      w_careSoon_exchange: 'Austausch fällig in {n} Tagen', w_careSoon_clean: 'Reinigung fällig in {n} Tagen',
      w_careUnknown_exchange: 'Datum des letzten Austauschs eintragen', w_careUnknown_clean: 'Datum der letzten Reinigung eintragen',
      err_future: 'Datum liegt in der Zukunft.', unit_new: '+ Neue Einheit …', unit_new_label: 'Neue Einheit', hint_unit_new: 'Z. B. Eimer, Karton, 1,5-l-Flasche.', day: 'Tag', month: 'Monat', year: 'Jahr', day_ph: 'TT', month_ph: 'MM', year_ph: 'JJJJ', months_short: 'Jan Feb Mär Apr Mai Jun Jul Aug Sep Okt Nov Dez', save_next: 'Speichern & nächster', cat_new: '+ Neue Kategorie …', cat_new_label: 'Neue Kategorie', err_cat_exists: 'Diese Kategorie gibt es schon.',
      receipt_tick_hint: 'Beim Einräumen abhaken und MHD eintragen.', receipt_all: 'Alle zugeordneten abhaken', receipt_tick: 'Eingeräumt',
      receipt_book_n: 'Abgehakte einbuchen ({n})', receipt_need_item: 'Abgehakte Position braucht einen Artikel (zuordnen oder neu anlegen).', receipt_none_ticked: 'Nichts abgehakt.',
      f_mhd_initial: 'Mindesthaltbarkeitsdatum der Anfangsmenge', f_mhd_legacy: 'MHD für Bestand ohne eigenes Datum', f_mhd_new: 'Mindesthaltbarkeitsdatum dieser Lieferung',
      hint_mhd_new: 'Wird als eigene Charge geführt. Leer = ohne Datum.', f_batch_out: 'Aus Charge', batch_auto: 'automatisch – ältestes MHD zuerst',
      f_batch_correct: 'Was wurde gezählt?', batch_all: 'Gesamtbestand', no_mhd: 'ohne MHD', batches_label: 'Chargen', batches_n: '{n} Chargen',
      calc_title: 'Rechenweg', calc_direct: '{v} kcal je Einheit (festgelegt)', calc_calc: '{k} kcal/100 {u} × {c} {u} = {v} kcal je Einheit', calc_zero: '0 kcal',
      calc_unit: '{k} kcal/100 {u} × {c} {u} (aus Einheit) = {v} kcal je Einheit', calc_no_kcal: 'kein kcal-Wert', calc_no_content: '{k} kcal/100 – Inhalt je Einheit fehlt',
      calc_basis: '{k} kcal je 100 {b}, Inhalt in {u} – g/ml nicht umrechenbar', calc_line: '{n}: {q} × {k} = {t} kcal', calc_sum: 'Summe: {t} kcal',
      suspect: 'Prüfen: {v} kcal je Einheit festgelegt. Bei {c} {u} Inhalt wären das nur {p} kcal je 100 {u}. Ist {v} eigentlich der Wert je 100 {u}?',
      suspect_fix: 'Ja, {v} kcal je 100 {u} – umrechnen', suspect_short: 'prüfen',
      photo_read: 'Aus Fotos ausfüllen', photo_front: 'Vorderseite fotografieren', photo_back: 'Rückseite fotografieren',
      photo_hint: 'Name und Menge von vorn, Nährwerte/Zutaten von hinten. Erkannte Werte bitte prüfen.',
      photo_filled: 'Übernommen: {f} – bitte prüfen.', photo_nomore: 'Text erkannt, aber keine weiteren Angaben für leere Felder gefunden.', photo_nothing: 'Nichts Verwertbares erkannt. Näher heran, gerade und scharf fotografieren.',
      fld_name: 'Name', fld_content: 'Inhalt', fld_kcal: 'kcal', fld_category: 'Kategorie', fld_mhd: 'MHD', f_usePerMonth: 'Üblicher Verbrauch (optional)', f_useBasis: 'je', basis_month: 'Monat', basis_week: 'Woche', hint_usePerMonth: 'In der Einheit des Artikels, z. B. 1 je Woche. Damit erinnert die App rechtzeitig, wenn der Vorrat bis zum MHD nicht aufgebraucht wird. Wird sonst aus Entnahmen gelernt.', eat_norate: 'Tipp: Üblichen Verbrauch eintragen (Bearbeiten) – dann erinnert die App rechtzeitig, bevor zu viel abläuft.',
      hint_out_open: 'Bitte beim Öffnen buchen, nicht beim Wegwerfen – so lernt die App den Verbrauch richtig.',
      usage_label: 'Verbrauch', usage_set: 'eingestellt {v}/Monat', usage_set2: 'eingestellt {v}', usage_learned: 'erfasst Ø {v}/Monat ({n} seit {since}, zusammen {q})', usage_few: 'erfasst: {n}, zusammen {q} – für einen Schnitt nötig: mind. 2 Entnahmen über {d} Tage', outs_1: '1 Entnahme', outs_n: '{n} Entnahmen',
      months: '{n} Monate', supplies_title: 'Verbrauchsartikel', supplies_target_unset: 'Ziel in Monaten unter Haushalt festlegen.', supplies_below: '{n} Artikel unter Ziel ({m} Monate)', supplies_ok: 'Alle erreichen das Ziel ({m} Monate)',
      supplies_line: '{q} · {u}/Monat', supplies_line2: '{q} · {u}', usage_all: 'Alle anzeigen', target_months_use: 'Ziel Verbrauchsartikel: Vorrat für … Monate', target_months_use_hint: 'Für Artikel mit „Verbrauch pro Monat“, z. B. Seife, Medikamente. Leer = kein Ziel.',
      shop_need_target: 'für Ziel {m} Monate: {q}', s_adviceDev: 'Hinweis bei Abweichung ab … %', s_adviceDays: 'Verbrauch frühestens bewerten nach … Tagen',
      advice_title: 'Hinweise zum Verbrauch', adv_take: 'Übernehmen', adv_later: 'Nicht jetzt', adv_keep: 'Eingestellten Wert behalten', adv_changed: 'Ja, grundlegend geändert – neuen Wert übernehmen',
      adv_average: 'Nein, im Gesamtschnitt einfließen lassen', adv_kcal_changed: 'Ja, geändert – Haushalt prüfen',
      adv_useNew: '{name}: erfasster Verbrauch Ø {v}/Monat ({n} Entnahmen seit {since}). Als Verbrauch pro Monat übernehmen?',
      adv_useDiff: '{name}: eingestellt {set}/Monat, erfasst Ø {v}/Monat ({n} Entnahmen seit {since}). Erfassten Wert übernehmen?',
      adv_useShift: '{name}: In den letzten {w} Tagen {v}/Monat, im Gesamtschnitt {long}/Monat. Hat sich grundlegend etwas geändert?', adv_expected: ' (Für diese Jahreszeit erwartet: {e}.)',
      adv_kcalShift: 'Kalorien aus dem Vorrat: letzte {w} Tage Ø {v} kcal/Tag, Gesamtschnitt {long} kcal/Tag. Hat sich etwas verändert (z. B. neues Familienmitglied)?',
      kcal_used: 'Aus dem Vorrat verbraucht: Ø {k} kcal/Tag', season_note: 'Inkl. Saisonverlauf (ohne: {d})', usage_title: 'Verbrauch', usage_kcal_month: 'Kalorien aus dem Vorrat je Monat',
      usage_recent_kcal: 'Letzte {w} Tage: Ø {k} kcal/Tag', usage_kcal_few: 'Noch zu wenige Daten (mind. {d} Tage).', usage_kcal_hint: 'Nur Entnahmen aus dem Vorrat mit kcal-Angabe; frische Lebensmittel sind nicht enthalten.',
      season_title: 'Saisonverlauf', season_active: 'Wird in der Kalorien-Reichweite berücksichtigt.', season_inactive: 'Wird ab 12 vollständigen Monaten mit Entnahmen berechnet und dann in der Reichweite berücksichtigt.',
      usage_items: 'Verbrauch je Artikel', usage_none: 'Noch keine Entnahmen gebucht.',
      hint_care_legacy: 'Ältere Einstellung je Artikel. Neu: Aufgaben beim Lagerort (Mehr → Lagerorte). Felder leeren, um sie hier zu entfernen.', task_s_clean: 'Reinigen', task_s_water: 'Wasser tauschen', task_s_defrost: 'Abtauen', task_s_check: 'Kontrolle',
      tasks_title: 'Aufgaben', task_add: 'Aufgabe hinzufügen', task_new: 'Neue Aufgabe', task_edit: 'Aufgabe bearbeiten', task_name: 'Aufgabe',
      task_months: 'Alle … Monate', task_last: 'Zuletzt erledigt am (optional)', task_done: 'Erledigt', task_done_title: 'Erledigt: {n}',
      no_tasks: 'Keine Aufgaben. Z. B. „Reinigen“ alle 12 Monate oder „Wasser tauschen“ alle 6 Monate.', tasks_hint: 'Intervalle selbst festlegen.',
      confirm_delete_task: 'Aufgabe „{name}“ löschen?', task_hist: 'erledigt am {d}', tasks_due: '{n} fällig',
      w_taskOverdue: 'überfällig seit {n} Tagen', w_taskSoon: 'fällig in {n} Tagen', w_taskUnknown: 'Datum der letzten Erledigung eintragen',
      f_content: 'Inhalt je Einheit', f_contentUnit: 'Maß', kcal_stk_hint: 'Bei Inhalt in Stück lässt sich „kcal je 100 g“ nicht umrechnen – bitte kcal je Einheit eintragen.', supply_mass: '{p}{v}', supply_min: 'mind. ', energy: 'Energie', f_kcal100: 'kcal je 100', f_basis: 'Bezug', per100g: 'je 100 g', per100ml: 'je 100 ml',
      f_kcal_override: 'kcal je Einheit festlegen (optional)', hint_kcal_override: 'Nur ausfüllen, wenn der Wert abweichend festgelegt werden soll. Leer = aus Inhalt berechnet.',
      hint_bls: 'Beim Tippen werden Lebensmittel aus dem Bundeslebensmittelschlüssel vorgeschlagen.', bls_pick: 'Standardwert übernehmen (BLS 4.0, je 100 g):',
      bls_ml_hint: 'BLS-Werte gelten je 100 g. Bei Inhalt in ml wird nicht umgerechnet – Wert vom Etikett verwenden.',
      source: 'Quelle: {s}', src_manual: 'manuell', src_label: 'Etikett (Foto, bitte prüfen)', src_from_kj: '(aus kJ umgerechnet)', per_unit: 'Einheit',
      kcal_calc: '= {k} kcal je {u}', kcal_basis_mismatch: 'Nicht berechenbar: Inhalt und kcal-Bezug passen nicht (g ↔ ml).', kcal_need_content: 'Für die Berechnung fehlt der Inhalt je Einheit.',
      kcal_unknown: 'kcal je Einheit: nicht bewertbar', fixed: 'festgelegt', liter_derived: 'aus Einheit/Inhalt', kcal100_label: 'kcal je 100 {b}',
      f_barcode: 'Strichcode (EAN)', err_barcode: 'Ungültiger Strichcode (Prüfziffer).', err_barcode_dup: 'Dieser Strichcode gehört bereits zu einem anderen Artikel.',
      label_photo: 'Nährwerttabelle fotografieren', label_found: 'Erkannt: {k} kcal je {b} – bitte prüfen.', label_none: 'Kein kcal-Wert erkannt. Bitte von Hand eintragen.', basis_unknown: '100 g/ml (Bezug prüfen)',
      ocr_running: 'Texterkennung läuft … {p} %', ocr_failed: 'Texterkennung fehlgeschlagen. Beim ersten Mal ist eine Internetverbindung nötig.', ocr_first_hint: 'Beim ersten Mal werden die Erkennungsdaten (ca. 5 MB) geladen.',
      scan_btn: 'Scannen', scan_in: 'Scannen & einlagern', scan_out: 'Scannen & verbrauchen', quick_title: 'Buchen', q_in: 'Einlagern', q_out: 'Verbrauchen', scan_find: 'Per Strichcode suchen', scan_find_short: 'Scan', q_new: '+ Neuer Artikel', q_nobarcode: 'Ohne Strichcode: Artikel im Bestand wählen', fg_grain: 'Getreide, Brot, Kartoffeln', fg_veg: 'Gemüse, Hülsenfrüchte', fg_fruit: 'Obst, Nüsse', fg_dairy: 'Milch, Milchprodukte',
      fg_protein: 'Fisch, Fleisch, Eier', fg_fat: 'Fette, Öle', fg_other: 'Sonstiges (zählt nicht)', f_foodGroup: 'Lebensmittelgruppe (Ausgewogenheit)', f_grace: 'Nach MHD noch verwendbar (Monate, optional)', hint_grace: 'Für Lange-Haltbares wie Kakaopulver, Zucker, Nudeln. Warnungen und Reichweite rechnen dann mit MHD + diesen Monaten. Selbst prüfen (Aussehen, Geruch, Geschmack).', use_by: 'verwendbar bis {d}', grace_label: 'Toleranz nach MHD', grace_val: '+{m} Monate', fg_auto: 'automatisch: {g}',
      hint_foodGroup: 'Für die Ausgewogenheits-Prüfung nach BBK. Bei Konserven, Fertiggerichten u. Ä. bei Bedarf selbst wählen.',
      bal_title: 'Ausgewogenheit', auto_short: 'automatisch', bal_ok: 'Alle Lebensmittelgruppen zu mindestens 80 % gedeckt.', bal_low: 'Zu wenig: {l}', bal_line: '{h} von {t} kg ({p} %)',
      bal_noneed: 'Erst Personen mit kcal-Bedarf anlegen.', bal_missing: 'Ohne Inhaltsangabe, nicht mitgezählt: {n}', bal_other: 'Keiner Gruppe zugeordnet (zählt nicht): {n}. Falls falsch: im Artikel unter „Bearbeiten“ die Lebensmittelgruppe wählen.', bal_basis: 'Ziel: {d} Tage für den Haushalt (Faktor {f} gegenüber 1 Person/10 Tage). Quelle: {s}. Gewicht aus „Inhalt je Einheit“, ml wie g gerechnet.', f_group: 'Gruppe (gemeinsamer Verbrauch)', group_none: 'keine', group_new: '+ Neue Gruppe …', group_new_label: 'Name der Gruppe',
      hint_group: 'Z. B. „Kakaopulver“ für Kaba und ein anderes Pulver: Verbrauch, Mindestbestand und üblicher Verbrauch gelten dann für alle zusammen – auch wenn ein Produkt ersetzt wird.',
      f_minStock_group: 'Mindestbestand der Gruppe {g}', f_use_group: 'Üblicher Verbrauch der Gruppe {g}', group_info: 'Gruppe „{g}“: {n} Produkte, zusammen {q}', group_mixed: 'Achtung: Die Produkte der Gruppe haben unterschiedliche Einheiten – Summen sind dann nur bedingt aussagekräftig.',
      group_pick_title: 'Welches Produkt?', next_step: 'Weiter', group_pick: 'Gekauft wurde', group_products: 'Produkte', f_shops: 'Laden (wo kaufen?)', shops_label: 'Läden', f_shop_new: 'Anderer Laden (nur einmal eintippen)', hint_shop_new: 'Steht danach immer oben zur Auswahl. Mehrere mit Komma trennen.',
      shop_filter: 'Laden', shop_all: 'Alle Läden', shop_none: 'Ohne Laden', shop_count: '{n} ({c})', void_btn: 'Löschen', void_title: 'Buchung löschen', void_confirm: '„{b}“ vom {d} löschen?', void_effect: 'Bestand und Verbrauch werden ohne diese Buchung neu berechnet.', void_ok: 'Buchung gelöscht.', take_next: 'Entnehmen & nächster', book_next: 'Einlagern & nächster', take_title: 'Verbrauch buchen', take_unknown: 'Kein Artikel mit Strichcode {c} im Bestand.', take_empty: '{n} ist nicht mehr im Bestand.', take_store_instead: 'Stattdessen einlagern', scan_title: 'Strichcode scannen', scan_starting: 'Kamera wird gestartet …', scan_hint: 'Strichcode waagerecht ins Bild halten.', shop_mhd: 'MHD mind. {a} · ideal ab {b}', mp_title: 'Mindestbestand anpassen', mp_intro: 'Vorschläge aus deinem Verbrauch. Ohne MHD: Verbrauch × Tage der Kategorie. Mit MHD: so viel, wie bis zum MHD verbraucht wird.', mp_days_link: 'Tage je Kategorie einstellen', mp_none: 'Keine Änderung vorgeschlagen. Artikel ohne üblichen oder erfassten Verbrauch (mind. 2 Entnahmen über {d} Tage) fehlen hier.', mp_all: 'Alle auswählen', mp_apply: 'Markierte übernehmen ({n})', mp_dismiss: 'Alle verwerfen', mp_row: 'Mindestbestand {a} → {b} {u}', mp_basis_days: '{r}/Monat ({s}) × {d} Tage ({c})', mp_basis_mhd: '{r}/Monat ({s}), haltbar Ø {h} Tage (aus {n} {e}) − {l} Tage Vorlauf', mp_src_set: 'eingestellt', mp_src_learned: 'erfasst', mp_extreme: 'starke Abweichung', mp_applied: '{n} übernommen', mp_card: 'Mindestbestand: {n} Vorschläge mit starker Abweichung', mp_card_btn: 'Ansehen', mp_check: 'Mindestbestand prüfen', md_title: 'Mindestbestand: Tage je Kategorie', md_intro: 'Für Artikel ohne MHD: Vorrat für so viele Tage. Standard {d} Tage = 3 × die 10 Tage, die das BBK empfiehlt. Artikel mit MHD richten sich nach der Haltbarkeit.', md_save: 'Speichern', md_days: 'Tage', none_short: 'keiner', scan_hint_slow: 'Noch nichts erkannt: Abstand ca. 20 cm, gutes Licht, Code ruhig halten. Sonst „Foto aufnehmen“ oder Nummer eintippen.',
      scan_nocam: 'Kamera nicht verfügbar. Foto aufnehmen oder Nummer eingeben.', scan_photo: 'Foto aufnehmen', scan_photo_running: 'Foto wird ausgewertet …',
      scan_photo_fail: 'Kein Strichcode erkannt. Näher heran, scharf und waagerecht fotografieren oder Nummer eingeben.', scan_manual: 'Nummer eingeben',
      lookup_running: 'Produkt wird gesucht …', lookup_local: 'Daten aus einem früheren Artikel übernommen.', lookup_off: 'Daten von {db} – bitte prüfen.',
      lookup_notfound: 'Produkt in den offenen Produktdatenbanken nicht gefunden. Bitte Angaben ergänzen – beim nächsten Scan erkennt die App es dann selbst.', lookup_offline: 'Offline: Produkt kann nicht nachgeschlagen werden. Bitte Angaben ergänzen.',
      lookup_error: 'Produktdatenbanken nicht erreichbar. Bitte Angaben ergänzen.', db_notfound: 'nicht gefunden', db_error: 'nicht erreichbar', db_code: 'Code {c}', off_multipack: 'Mehrfachpackung ({n} Stück) – Inhalt gilt je Einzelpackung.',
      receipt_btn: 'Kassenbon', receipt_title: 'Kassenbon', receipt_none: 'Kein Kassenbon geladen.', receipt_ocr: 'Kassenbon wird gelesen …',
      receipt_found: '{n} Positionen erkannt.', receipt_open: '{n} noch offen – bitte zuordnen oder ignorieren.', receipt_item: 'Artikel', receipt_choose: '– bitte wählen –',
      receipt_new: '+ Neuer Artikel …', receipt_ignore: 'Ignorieren (merken)', receipt_weight: 'Bon: {q} kg', receipt_book: 'Einbuchen', receipt_discard: 'Verwerfen',
      receipt_text: 'Erkannter Text', receipt_nolines: 'Keine Positionen erkannt. Bon gerade und gut beleuchtet fotografieren.', receipt_note: 'Kassenbon', receipt_booked: '{n} Positionen eingebucht.',
      rs_alias: 'bekannt', rs_new: 'neu angelegt', rs_suggest: 'Vorschlag', rs_unknown: 'unbekannt', rs_ignore: 'ignoriert',
      recog_title: 'Erkennung', off_privacy: 'Strichcode-Suche: Nur bei unbekannten Strichcodes wird die Nummer an die offenen Produktdatenbanken (Open Food/Beauty/Pet Food/Products Facts) gesendet (technisch bedingt mit IP-Adresse und Browserkennung). Bestand, Haushalt und alle anderen Daten bleiben auf dem Gerät.',
      ocr_info: 'Texterkennung (Kassenbon, Nährwerttabelle) läuft vollständig auf dem Gerät. Fotos werden nicht gespeichert.',
      ocr_preload: 'Texterkennung offline bereitstellen', ocr_preload_running: 'Erkennungsdaten werden geladen …', ocr_preload_ok: 'Texterkennung ist offline verfügbar.', ocr_preload_fail: 'Laden fehlgeschlagen. Bitte mit Internet erneut versuchen.',
      bls_source: 'Standardwerte: {s}', this_device: 'dieses Gerät', initial_stock: 'Anfangsbestand', export_share: 'Export teilen', storage_error: 'Speicher nicht verfügbar. Daten können nicht gesichert werden.', persist_ok: 'Dauerhafter Speicher gewährt.'
    }
  };
  function t(key, params, lang) {
    var s = (TEXT[lang || 'de'] || TEXT.de)[key];
    if (s === undefined) return '⟨' + key + '⟩';
    if (params) s = s.replace(/\{(\w+)\}/g, function (m, k) { return params[k] !== undefined ? params[k] : m; });
    return s;
  }

  return {
    FORMAT: FORMAT, FORMAT_VERSION: FORMAT_VERSION, DEFAULT_SETTINGS: DEFAULT_SETTINGS, OP_TYPES: Object.keys(OP_TYPES),
    validateOp: validateOp, makeOp: makeOp, normalize: normalize, computeState: computeState, field: F, active: active,
    kcalPerUnit: kcalPerUnit, kcalExplain: kcalExplain, kcalSuspect: kcalSuspect, contentOf: contentOf, literPerUnit: literPerUnit, blsShortName: blsShortName, CATEGORIES: CATEGORIES, blsCategory: blsCategory, searchBls: searchBls, fold: fold, parseQuantity: parseQuantity,
    parseOffProduct: parseOffProduct, parseProductFront: parseProductFront, findQuantity: findQuantity, parseProductBack: parseProductBack, guessCategory: guessCategory, parseNutritionKcal: parseNutritionKcal, parseReceipt: parseReceipt, matchReceiptLine: matchReceiptLine, receiptKey: receiptKey,
    itemStatus: itemStatus, warnings: warnings, careStatus: careStatus, addMonths: addMonths, usageStats: usageStats, kcalUsage: kcalUsage, monthly: monthly, seasonFactors: seasonFactors, itemSeason: itemSeason, windowFactor: windowFactor,
    seasonalDays: seasonalDays, foodGroupOf: foodGroupOf, balance: balance, FG_KEYS: FG_KEYS, BBK_SRC: BBK_SRC, units: units, groupOfItem: groupOfItem, groupMembers: groupMembers, allShops: allShops, eatPlan: eatPlan, personKcal: personKcal, itemLids: itemLids, personAge: personAge, DGE_SRC: DGE_SRC, freezeSuggest: freezeSuggest, advice: advice, minSuggestions: minSuggestions, minDaysFor: minDaysFor, MIN_DAYS_DEFAULT: MIN_DAYS_DEFAULT, MIN_DAYS_SRC: MIN_DAYS_SRC, supplies: supplies, MONTH_DAYS: MONTH_DAYS, taskList: taskList, kcalRelevant: kcalRelevant, literRelevant: literRelevant, reach: reach, floor1: floor1, shoppingList: shoppingList,
    buildBackup: buildBackup, parseBackup: parseBackup, planImport: planImport, checksum: checksum, canonical: canonical,
    daysBetween: daysBetween, parseNumber: parseNumber, isDate: isDate, TEXT: TEXT, t: t
  };
});
