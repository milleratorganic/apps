/* Notvorrat – Fachlogik (ohne DOM, ohne Speicherzugriff). Läuft im Browser und unter Node. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Core = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var FORMAT = 'notvorrat-backup';
  var FORMAT_VERSION = 1;
  var EPS = 1e-9;

  var DEFAULT_SETTINGS = {
    targetDays: null,          // Ziel-Bedarfstage, vom Nutzer festzulegen
    expiryWarnDays: 30,        // Warnschwelle "bald ablaufend" (Tage)
    countExpired: false,       // Abgelaufenes in Reichweite einrechnen
    backupReminderDays: 14     // Backup-Hinweis nach X Tagen ohne Export
  };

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
    person: { name: function (v) { return isStr(v, 100); }, kcal: function (v) { return isNullOr(v, isNonNeg); }, liter: function (v) { return isNullOr(v, isNonNeg); } },
    item: {
      name: function (v) { return isStr(v, 200); }, category: function (v) { return isStr(v, 100); }, unit: function (v) { return isStr(v, 40); },
      lid: function (v) { return isNullOr(v, isId); }, mhd: function (v) { return isNullOr(v, isDate); },
      kcal: function (v) { return isNullOr(v, isNonNeg); }, liter: function (v) { return isNullOr(v, isNonNeg); }, minStock: function (v) { return isNullOr(v, isNonNeg); }
    },
    location: { name: function (v) { return isStr(v, 100); } },
    shop: { name: function (v) { return isStr(v, 200); }, qty: function (v) { return isNullOr(v, isPos); }, unit: function (v) { return isStr(v, 40); }, note: function (v) { return isStr(v, 500); } }
  };
  var SETTING_RULES = {
    targetDays: function (v) { return v === null || (Number.isInteger(v) && v >= 1 && v <= 3650); },
    expiryWarnDays: function (v) { return Number.isInteger(v) && v >= 0 && v <= 3650; },
    countExpired: function (v) { return typeof v === 'boolean'; },
    backupReminderDays: function (v) { return Number.isInteger(v) && v >= 1 && v <= 365; }
  };
  var ENT_KEY = { person: 'pid', item: 'iid', location: 'lid', shop: 'sid' };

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
    'shop.add': function (d) { return isId(d.sid) && isStr(d.name, 200) && d.name.trim() !== '' && validFields('shop', d, 'sid'); },
    'shop.done': function (d) { return isId(d.sid) && typeof d.done === 'boolean'; },
    'shop.delete': function (d) { return isId(d.sid); },
    'stock.in': function (d) { return isId(d.iid) && isPos(d.qty) && (d.note === undefined || isStr(d.note, 500)); },
    'stock.out': function (d) { return isId(d.iid) && isPos(d.qty) && (d.note === undefined || isStr(d.note, 500)); },
    'stock.correct': function (d) { return isId(d.iid) && isNonNeg(d.qty) && (d.note === undefined || isStr(d.note, 500)); },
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
    var st = { persons: {}, items: {}, locations: {}, shop: {}, stock: {}, settings: Object.assign({}, DEFAULT_SETTINGS), opCount: 0 };
    var colls = { person: st.persons, item: st.items, location: st.locations, shop: st.shop };
    var list = normalize(ops);
    st.opCount = list.length;

    function ent(kind, id, ts) {
      var m = colls[kind];
      if (!m[id]) m[id] = { id: id, deleted: false, createdTs: ts, updatedTs: ts, fields: {} };
      return m[id];
    }
    function stockOf(iid) {
      return st.stock[iid] || (st.stock[iid] = { raw: 0, conflict: false, history: [] });
    }

    list.forEach(function (op) {
      var t = op.type.split('.'), kind = t[0], act = t[1], d = op.data;
      if (kind === 'settings') { st.settings[d.key] = d.value; return; }
      if (kind === 'stock') {
        var s = stockOf(d.iid);
        if (act === 'in') s.raw = round9(s.raw + d.qty);
        else if (act === 'out') s.raw = round9(s.raw - d.qty);
        else if (act === 'correct') { s.raw = d.qty; s.conflict = false; }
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
      var it = st.items[iid], s = st.stock[iid] || { raw: 0, conflict: false, history: [] };
      it.raw = s.raw; it.qty = Math.max(0, s.raw); it.conflict = s.conflict; it.history = s.history;
    });
    return st;
  }

  function F(e, k, dflt) { return e && has(e.fields, k) ? e.fields[k] : dflt; }
  function active(map) { return Object.keys(map).map(function (k) { return map[k]; }).filter(function (e) { return !e.deleted; }); }

  /* ---------- Status / Warnungen ---------- */
  function itemStatus(it, settings, today) {
    var s = { expired: false, expiringSoon: false, belowMin: false, conflict: !!it.conflict, empty: it.qty <= EPS, daysLeft: null };
    var mhd = F(it, 'mhd', null), min = F(it, 'minStock', null);
    if (mhd && it.qty > EPS) {
      s.daysLeft = daysBetween(today, mhd);
      if (s.daysLeft < 0) s.expired = true;
      else if (s.daysLeft <= settings.expiryWarnDays) s.expiringSoon = true;
    }
    if (min !== null && min > 0 && it.qty < min - EPS) s.belowMin = true;
    return s;
  }

  function warnings(st, today) {
    var out = [];
    active(st.items).forEach(function (it) {
      var s = itemStatus(it, st.settings, today);
      if (s.conflict) out.push({ kind: 'conflict', iid: it.id, name: F(it, 'name', '') });
      if (s.expired) out.push({ kind: 'expired', iid: it.id, name: F(it, 'name', ''), days: s.daysLeft });
      if (s.expiringSoon) out.push({ kind: 'expiring', iid: it.id, name: F(it, 'name', ''), days: s.daysLeft });
      if (s.belowMin) out.push({ kind: 'belowMin', iid: it.id, name: F(it, 'name', ''), qty: it.qty, min: F(it, 'minStock', null) });
    });
    var order = { conflict: 0, expired: 1, expiring: 2, belowMin: 3 };
    return out.sort(function (a, b) { return order[a.kind] - order[b.kind] || (a.days || 0) - (b.days || 0) || (a.name < b.name ? -1 : 1); });
  }

  /* ---------- Reichweite ----------
     Bedarf/Tag = Summe der Personenwerte. Vorrat = Σ Menge × Wert je Einheit.
     Werte fehlen (null) => "nicht bewertbar"; Wert 0 => wird mit 0 gezählt.
     Jede Artikelmenge wird je Dimension genau einmal gezählt; Konfliktbestände
     zählen mit der Untergrenze max(0, Buchungssaldo). */
  function reach(st, today) {
    var persons = active(st.persons), items = active(st.items), res = {};
    ['kcal', 'liter'].forEach(function (dim) {
      var r = { dim: dim, status: 'ok', reason: null, days: null, need: null, supply: 0, lowerBound: false,
        unrated: [], conflicts: [], excludedExpired: [], missingPersons: [], target: st.settings.targetDays, meetsTarget: null };
      if (persons.length === 0) { r.status = 'not_ratable'; r.reason = 'no_persons'; }
      else {
        r.missingPersons = persons.filter(function (p) { return F(p, dim, null) === null; }).map(function (p) { return F(p, 'name', ''); });
        var need = persons.reduce(function (a, p) { return a + (F(p, dim, null) || 0); }, 0);
        if (r.missingPersons.length) { r.status = 'not_ratable'; r.reason = 'person_missing'; }
        else if (need <= EPS) { r.status = 'not_ratable'; r.reason = 'need_zero'; }
        else r.need = round9(need);
      }
      var rated = 0;
      items.forEach(function (it) {
        var name = F(it, 'name', '');
        if (it.conflict && F(it, dim, null) !== null) r.conflicts.push(name); // Konflikt => Untergrenze, auch bei 0
        if (it.qty <= EPS) return;
        if (!st.settings.countExpired && itemStatus(it, st.settings, today).expired) { r.excludedExpired.push(name); return; }
        var v = F(it, dim, null);
        if (v === null) { r.unrated.push(name); return; }
        rated++;
        r.supply = round9(r.supply + it.qty * v);
      });
      if (r.status === 'ok' && rated === 0 && r.unrated.length > 0) { r.status = 'not_ratable'; r.reason = 'no_values'; }
      if (r.status === 'ok') {
        r.days = r.supply / r.need;
        r.lowerBound = r.unrated.length > 0 || r.conflicts.length > 0;
        if (r.target !== null) r.meetsTarget = r.days >= r.target - EPS ? true : (r.lowerBound ? null : false);
      }
      res[dim] = r;
    });
    return res;
  }
  function floor1(x) { return Math.floor(x * 10 + 1e-6) / 10; }

  /* ---------- Einkaufsliste ---------- */
  function shoppingList(st) {
    var auto = active(st.items).filter(function (it) {
      var m = F(it, 'minStock', null); return m !== null && m > 0 && it.qty < m - EPS;
    }).map(function (it) {
      return { auto: true, iid: it.id, name: F(it, 'name', ''), qty: round9(F(it, 'minStock', 0) - it.qty), unit: F(it, 'unit', '') };
    }).sort(function (a, b) { return a.name < b.name ? -1 : 1; });
    var manual = active(st.shop).map(function (e) {
      return { auto: false, sid: e.id, name: F(e, 'name', ''), qty: F(e, 'qty', null), unit: F(e, 'unit', ''), note: F(e, 'note', ''), done: !!F(e, 'done', false), ts: e.createdTs };
    }).sort(function (a, b) { return (a.done - b.done) || (a.ts - b.ts); });
    return { auto: auto, manual: manual };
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
      appName: 'Notvorrat', nav_overview: 'Übersicht', nav_stock: 'Bestand', nav_shop: 'Einkauf', nav_household: 'Haushalt', nav_more: 'Mehr',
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
      backup_hint: 'Letzter Export: {when}. Bitte Backup erstellen.', backup_never: 'Noch kein Export. Bitte Backup erstellen.', backup_now: 'Jetzt exportieren',
      st_conflict: 'Bestandskonflikt', st_expired: 'Abgelaufen', st_expiring: 'Bald ablaufend', st_belowMin: 'Unter Mindestbestand', st_empty: 'Leer',
      stock_title: 'Bestand', add_item: 'Artikel hinzufügen', search: 'Suchen', no_items: 'Noch keine Artikel.', filter_all: 'Alle Lagerorte',
      item_new: 'Neuer Artikel', item_edit: 'Artikel bearbeiten', f_name: 'Name', f_category: 'Kategorie', f_qty: 'Anfangsmenge', f_unit: 'Einheit',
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
      p_kcal: 'Tagesbedarf kcal', p_liter: 'Tagesbedarf Liter Trinkwasser', p_hint: 'Werte selbst festlegen. Leer = unbekannt.',
      target_days: 'Bedarf für Anzahl Tage', target_days_hint: 'Leer = kein Ziel.', confirm_delete_person: '„{name}“ entfernen?',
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
      ie_corrupt_json: 'Datei ist beschädigt (kein gültiges JSON).', ie_not_backup: 'Keine Notvorrat-Sicherung.', ie_bad_version: 'Ungültige Versionsangabe.',
      ie_too_new: 'Sicherung hat Version {d}, diese App kann nur bis Version {max} lesen. Bitte App aktualisieren.', ie_corrupt_structure: 'Datei ist beschädigt (Struktur).',
      ie_checksum: 'Datei ist beschädigt oder verändert (Prüfsumme stimmt nicht).', ie_invalid_op: 'Datei ist beschädigt (Eintrag {d} ungültig).',
      ie_duplicate_conflict: 'Datei ist beschädigt (doppelte ID mit abweichendem Inhalt).', ie_id_clash: 'Konflikt: gleiche Buchungs-ID mit anderem Inhalt als lokal.',
      ie_read: 'Datei konnte nicht gelesen werden.', ie_storage: 'Speichern fehlgeschlagen. Nichts geändert.',
      reset_title: 'Daten zurücksetzen', reset_btn: 'Alle Daten löschen', reset_confirm: 'Alle Daten auf diesem Gerät endgültig löschen? Tippe LÖSCHEN zur Bestätigung.',
      reset_word: 'LÖSCHEN', reset_ok: 'Alle Daten gelöscht.', reset_wrong: 'Bestätigungswort stimmt nicht.',
      test_title: 'Testfunktionen', sim_conflict: 'Konfliktfall simulieren', sim_conflict_hint: 'Legt „Testartikel Konflikt“ mit 10 Einheiten an; zwei Geräte buchen je 8 Entnahmen à 1 Einheit.',
      sim_ok: 'Konfliktfall erzeugt.', tests_link: 'Automatische Tests öffnen',
      info_title: 'Info', info_device: 'Geräte-ID: {d}', info_ops: 'Buchungen im Journal: {n}', info_version: 'Datenformat-Version: {v}',
      offline_ready: 'Offline verfügbar.', this_device: 'dieses Gerät', initial_stock: 'Anfangsbestand', export_share: 'Export teilen', storage_error: 'Speicher nicht verfügbar. Daten können nicht gesichert werden.', persist_ok: 'Dauerhafter Speicher gewährt.'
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
    itemStatus: itemStatus, warnings: warnings, reach: reach, floor1: floor1, shoppingList: shoppingList,
    buildBackup: buildBackup, parseBackup: parseBackup, planImport: planImport, checksum: checksum, canonical: canonical,
    daysBetween: daysBetween, parseNumber: parseNumber, isDate: isDate, TEXT: TEXT, t: t
  };
});
