/* Fachlogik-Tests. Browser: über tests.html. Node: `node tests.js` */
(function (root) {
  'use strict';
  var isNode = typeof module === 'object' && module.exports;
  var Core = isNode ? require('./core.js') : root.Core;

  var results = [];
  function test(name, fn) {
    try { fn(); results.push({ name: name, ok: true }); }
    catch (e) { results.push({ name: name, ok: false, err: e && e.message || String(e) }); }
  }
  function eq(a, b, msg) { if (a !== b) throw new Error((msg || '') + ' erwartet ' + JSON.stringify(b) + ', erhalten ' + JSON.stringify(a)); }
  function near(a, b, msg) { if (typeof a !== 'number' || Math.abs(a - b) > 1e-9) throw new Error((msg || '') + ' erwartet ≈' + b + ', erhalten ' + a); }
  function ok(c, msg) { if (!c) throw new Error(msg || 'Bedingung nicht erfüllt'); }
  function deepEq(a, b, msg) { eq(Core.canonical(a), Core.canonical(b), msg); }

  // Deterministischer Operationsbauer
  var seq = 0;
  function op(type, data, device, ts) { seq++; return { id: (device || 'D1') + '-' + seq, ts: ts !== undefined ? ts : seq * 1000, device: device || 'D1', type: type, data: data }; }
  function shuffle(arr, seed) { var a = arr.slice(), s = seed; for (var i = a.length - 1; i > 0; i--) { s = (s * 9301 + 49297) % 233280; var j = Math.floor(s / 233280 * (i + 1)); var tmp = a[i]; a[i] = a[j]; a[j] = tmp; } return a; }
  var TODAY = '2026-12-20';

  /* Referenzhaushalt (Eingaben frei gewählt, keine Fachwerte):
     Person A: 2000 kcal, 2,0 l/Tag; Person B: 1500 kcal, 1,5 l/Tag
     => Bedarf 3500 kcal/Tag, 3,5 l/Tag */
  function household() {
    return [
      op('person.upsert', { pid: 'pA', name: 'A', kcal: 2000, liter: 2 }),
      op('person.upsert', { pid: 'pB', name: 'B', kcal: 1500, liter: 1.5 })
    ];
  }
  function item(iid, name, qty, f) {
    var d = Object.assign({ iid: iid, name: name, unit: 'Stk', mhd: null, kcal: null, liter: null, minStock: null }, f || {});
    var ops = [op('item.upsert', d)];
    if (qty) ops.push(op('stock.in', { iid: iid, qty: qty }));
    return ops;
  }

  /* ---------- Reichweite: Referenzfälle ---------- */
  test('R1 Grundfall: kcal 18000/3500 = 5,142857 Tage; Wasser 9/3,5 = 2,571428 Tage', function () {
    // Reis: 4 × 3500 kcal = 14000; Konserve: 10 × 400 kcal = 4000; Summe 18000 kcal
    // Wasser: 6 × 1,5 l = 9 l (kcal 0 = bewertet mit 0)
    var ops = household().concat(
      item('i1', 'Reis', 4, { kcal: 3500, liter: 0 }),
      item('i2', 'Konserve', 10, { kcal: 400, liter: 0 }),
      item('i3', 'Wasser', 6, { kcal: 0, liter: 1.5 }));
    var r = Core.reach(Core.computeState(ops), TODAY);
    eq(r.kcal.status, 'ok'); near(r.kcal.need, 3500); near(r.kcal.supply, 18000); near(r.kcal.days, 18000 / 3500); eq(r.kcal.lowerBound, false);
    eq(r.liter.status, 'ok'); near(r.liter.need, 3.5); near(r.liter.supply, 9); near(r.liter.days, 9 / 3.5); eq(r.liter.lowerBound, false);
    eq(Core.floor1(r.kcal.days), 5.1); eq(Core.floor1(r.liter.days), 2.5);
  });

  test('R2 Fehlende Artikelangabe: zählt nicht, Ergebnis als Untergrenze; 0 ≠ nicht bewertbar', function () {
    // Reis 2 × 3500 = 7000 kcal; Nudeln ohne kcal-Angabe; Salz kcal 0 => 7000/3500 = 2 Tage (Untergrenze)
    var ops = household().concat(item('i1', 'Reis', 2, { kcal: 3500 }), item('i2', 'Nudeln', 5), item('i3', 'Salz', 1, { kcal: 0 }));
    var r = Core.reach(Core.computeState(ops), TODAY);
    near(r.kcal.days, 2); eq(r.kcal.lowerBound, true); deepEq(r.kcal.unrated, ['Nudeln']);
    // Wasser: keinem Artikel ist ein Literwert zugeordnet => nicht bewertbar (nicht 0)
    eq(r.liter.status, 'not_ratable'); eq(r.liter.reason, 'no_values'); eq(r.liter.days, null);
  });

  test('R3 Kein Bestand: 0 Tage (bewertet), nicht „nicht bewertbar“', function () {
    var r = Core.reach(Core.computeState(household()), TODAY);
    eq(r.kcal.status, 'ok'); eq(r.kcal.days, 0); eq(r.liter.days, 0);
  });

  test('R4 Personenbedarf fehlt / keine Personen / Bedarf 0 => nicht bewertbar', function () {
    var ops = [op('person.upsert', { pid: 'p', name: 'C', kcal: 2000, liter: null })].concat(item('w', 'Wasser', 10, { liter: 1 }));
    var r = Core.reach(Core.computeState(ops), TODAY);
    eq(r.liter.status, 'not_ratable'); eq(r.liter.reason, 'person_missing'); deepEq(r.liter.missingPersons, ['C']);
    eq(Core.reach(Core.computeState(item('w', 'W', 1, { liter: 1 })), TODAY).liter.reason, 'no_persons');
    var z = [op('person.upsert', { pid: 'p', name: 'Z', kcal: 0, liter: 0 })];
    eq(Core.reach(Core.computeState(z), TODAY).kcal.reason, 'need_zero');
  });

  test('R5 Abgelaufenes zählt standardmäßig nicht, mit Einstellung schon', function () {
    // Konserve (abgelaufen) 5 × 700 = 3500; Reis 1 × 3500 = 3500
    var ops = household().concat(item('a', 'Alt', 5, { kcal: 700, mhd: '2026-12-19' }), item('b', 'Reis', 1, { kcal: 3500, mhd: '2026-12-20' }));
    var r = Core.reach(Core.computeState(ops), TODAY);
    near(r.kcal.days, 1); deepEq(r.kcal.excludedExpired, ['Alt']); // MHD heute = nicht abgelaufen
    ops.push(op('settings.set', { key: 'countExpired', value: true }));
    near(Core.reach(Core.computeState(ops), TODAY).kcal.days, 2);
  });

  test('R6 Gleiche Menge zählt nie doppelt (doppelte Buchung, Einkaufsliste, Entnahme)', function () {
    var base = household().concat(item('i', 'Reis', 3, { kcal: 3500 }));
    var dup = base.concat([base[base.length - 1]]);             // gleiche Zugangsbuchung zweimal
    near(Core.reach(Core.computeState(dup), TODAY).kcal.days, 3);  // 3 × 3500 / 3500
    var withShop = base.concat([op('shop.add', { sid: 's', name: 'Reis', qty: 5 })]);
    near(Core.reach(Core.computeState(withShop), TODAY).kcal.days, 3);
    var withOut = base.concat([op('stock.out', { iid: 'i', qty: 1 })]);
    near(Core.reach(Core.computeState(withOut), TODAY).kcal.days, 2);
  });

  test('R7 Ziel-Tage: erreicht / nicht erreicht / bei Untergrenze offen', function () {
    var ops = household().concat(item('i', 'Reis', 7, { kcal: 3500 }), [op('settings.set', { key: 'targetDays', value: 10 })]);
    eq(Core.reach(Core.computeState(ops), TODAY).kcal.meetsTarget, false);
    ops = ops.concat(item('j', 'Unbekannt', 1));
    eq(Core.reach(Core.computeState(ops), TODAY).kcal.meetsTarget, null);
    ops = ops.concat(item('k', 'Mehr', 3, { kcal: 3500 }));
    eq(Core.reach(Core.computeState(ops), TODAY).kcal.meetsTarget, true);
  });

  /* ---------- Journal ---------- */
  test('J1 Doppelte Operations-ID wird nur einmal angewendet', function () {
    var ops = item('i', 'X', 0);
    var o = op('stock.in', { iid: 'i', qty: 5 });
    var st = Core.computeState(ops.concat([o, o, Object.assign({}, o)]));
    eq(st.items.i.qty, 5); eq(st.items.i.history.length, 1);
  });

  test('J2 Verkehrte / zufällige Reihenfolge ergibt identischen Zustand', function () {
    var ops = household().concat(item('i', 'X', 10, { kcal: 100 }), [
      op('stock.out', { iid: 'i', qty: 3 }), op('stock.correct', { iid: 'i', qty: 4 }), op('stock.in', { iid: 'i', qty: 2 }),
      op('item.upsert', { iid: 'i', name: 'Y' }), op('person.upsert', { pid: 'pA', kcal: 2100 })]);
    var ref = Core.computeState(ops);
    eq(ref.items.i.qty, 6); eq(Core.field(ref.items.i, 'name'), 'Y');
    [ops.slice().reverse(), shuffle(ops, 7), shuffle(ops, 42)].forEach(function (v) {
      var s = Core.computeState(v);
      eq(s.items.i.qty, 6); eq(Core.field(s.items.i, 'name'), 'Y'); eq(Core.field(s.persons.pA, 'kcal'), 2100);
      deepEq(s.items.i.history.map(function (h) { return h.id; }), ref.items.i.history.map(function (h) { return h.id; }));
    });
  });

  test('J3 Gleicher Zeitstempel: Reihenfolge nach Gerät und ID (deterministisch)', function () {
    var a = { id: 'B-1', ts: 5, device: 'B', type: 'item.upsert', data: { iid: 'i', name: 'von B' } };
    var b = { id: 'A-1', ts: 5, device: 'A', type: 'item.upsert', data: { iid: 'i', name: 'von A' } };
    eq(Core.field(Core.computeState([a, b]).items.i, 'name'), 'von B');
    eq(Core.field(Core.computeState([b, a]).items.i, 'name'), 'von B');
  });

  test('J4 Konfliktfall: 2 Geräte × 8 Entnahmen à 1 bei Bestand 10', function () {
    var ops = household().concat(item('k', 'Konflikt', 10, { kcal: 100, liter: 1 }));
    var t0 = 100000;
    for (var n = 0; n < 8; n++) {
      ops.push({ id: 'A-out-' + n, ts: t0 + n * 10, device: 'A', type: 'stock.out', data: { iid: 'k', qty: 1 } });
      ops.push({ id: 'B-out-' + n, ts: t0 + n * 10 + 5, device: 'B', type: 'stock.out', data: { iid: 'k', qty: 1 } });
    }
    var st = Core.computeState(ops), it = st.items.k;
    eq(it.history.length, 17, 'alle Buchungen bleiben im Journal'); eq(it.raw, -6); eq(it.qty, 0); eq(it.conflict, true);
    ok(Core.itemStatus(it, st.settings, TODAY).conflict);
    ok(Core.warnings(st, TODAY).some(function (w) { return w.kind === 'conflict'; }));
    var r = Core.reach(st, TODAY);
    eq(r.kcal.days, 0); ok(r.kcal.days >= 0, 'nie negativ'); eq(r.kcal.lowerBound, true); deepEq(r.kcal.conflicts, ['Konflikt']);
    // Korrekturbuchung (gezählt: 2) löst den Konflikt auf
    ops.push({ id: 'A-corr', ts: t0 + 1000, device: 'A', type: 'stock.correct', data: { iid: 'k', qty: 2, note: 'gezählt' } });
    st = Core.computeState(ops);
    eq(st.items.k.conflict, false); eq(st.items.k.qty, 2); eq(st.items.k.history.length, 18);
    r = Core.reach(st, TODAY); near(r.kcal.days, 200 / 3500); eq(r.kcal.lowerBound, false);
  });

  test('J5 Löschmarker: Datensatz bleibt im Journal, ist endgültig (auch bei späterem Upsert)', function () {
    var ops = item('i', 'X', 4).concat([op('item.delete', { iid: 'i' }), op('item.upsert', { iid: 'i', name: 'Wieder' })]);
    var st = Core.computeState(ops);
    eq(st.items.i.deleted, true); eq(Core.field(st.items.i, 'name'), 'X'); eq(Core.active(st.items).length, 0);
    eq(st.opCount, 4);
  });

  test('J6 Ungültige Operationen werden erkannt', function () {
    ok(!Core.validateOp({ id: 'x', ts: 1, device: 'D', type: 'stock.in', data: { iid: 'i', qty: -1 } }));
    ok(!Core.validateOp({ id: 'x', ts: 1, device: 'D', type: 'stock.out', data: { iid: 'i', qty: 0 } }));
    ok(!Core.validateOp({ id: 'x', ts: 1, device: 'D', type: 'item.upsert', data: { iid: 'i', mhd: '2026-02-30' } }));
    ok(!Core.validateOp({ id: 'x', ts: 1, device: 'D', type: 'unbekannt', data: {} }));
    ok(!Core.validateOp({ id: 'x', ts: 1, device: 'D', type: 'item.upsert', data: { iid: 'i', foo: 1 } }));
    ok(Core.validateOp({ id: 'x', ts: 1, device: 'D', type: 'stock.correct', data: { iid: 'i', qty: 0 } }));
  });

  /* ---------- Warnungen / Einkaufsliste ---------- */
  test('W1 Warnungen: abgelaufen, bald ablaufend (Schwelle einstellbar), unter Mindestbestand', function () {
    var ops = item('a', 'Alt', 1, { mhd: '2026-12-10' }).concat(item('b', 'Bald', 1, { mhd: '2027-01-10' }), item('c', 'Fern', 1, { mhd: '2027-06-01' }),
      item('d', 'Knapp', 1, { minStock: 3 }), item('e', 'LeerAlt', 0, { mhd: '2020-01-01' }));
    var w = Core.warnings(Core.computeState(ops), TODAY);
    deepEq(w.map(function (x) { return x.kind + ':' + x.name; }), ['expired:Alt', 'expiring:Bald', 'belowMin:Knapp']);
    ops.push(op('settings.set', { key: 'expiryWarnDays', value: 10 }));
    w = Core.warnings(Core.computeState(ops), TODAY);
    ok(!w.some(function (x) { return x.name === 'Bald'; }), 'Schwelle 10 Tage: 21 Tage Rest => keine Warnung');
  });

  test('E1 Einkaufsliste: automatisch aus Mindestbestand + manuell', function () {
    var ops = item('d', 'Knapp', 1, { minStock: 3, unit: 'Dose' }).concat(item('e', 'Genug', 5, { minStock: 3 }),
      [op('shop.add', { sid: 's1', name: 'Batterien', qty: 4, unit: 'Stk' }), op('shop.add', { sid: 's2', name: 'Kerzen' }), op('shop.delete', { sid: 's2' }), op('shop.done', { sid: 's1', done: true })]);
    var l = Core.shoppingList(Core.computeState(ops));
    eq(l.auto.length, 1); eq(l.auto[0].name, 'Knapp'); eq(l.auto[0].qty, 2); eq(l.auto[0].unit, 'Dose');
    eq(l.manual.length, 1); eq(l.manual[0].name, 'Batterien'); eq(l.manual[0].done, true);
  });

  /* ---------- Backup / Import ---------- */
  function backupOf(ops) { return Core.buildBackup(ops, { exportedAt: '2026-12-01T10:00:00Z', deviceId: 'D1', appVersion: 't' }); }

  test('B1 Export → Import Rundlauf identisch', function () {
    var ops = household().concat(item('i', 'Reis', 3, { kcal: 3500 }));
    var p = Core.parseBackup(JSON.stringify(backupOf(ops)));
    ok(p.ok); deepEq(Core.normalize(p.backup.journal), Core.normalize(ops));
  });

  test('B2 Beschädigte Datei wird abgelehnt (JSON, Prüfsumme, Eintrag, Struktur, fremde Datei)', function () {
    var txt = JSON.stringify(backupOf(item('i', 'Reis', 3)));
    eq(Core.parseBackup(txt.slice(0, txt.length - 20)).code, 'corrupt_json');
    eq(Core.parseBackup(txt.replace('"Reis"', '"Raus"')).code, 'checksum');
    var b = JSON.parse(txt); b.journal[1].data.qty = -5; b.checksum = Core.checksum(b.journal);
    eq(Core.parseBackup(JSON.stringify(b)).code, 'invalid_op');
    b = JSON.parse(txt); b.journal = 'x'; eq(Core.parseBackup(JSON.stringify(b)).code, 'corrupt_structure');
    eq(Core.parseBackup('{"hallo":1}').code, 'not_backup');
    b = JSON.parse(txt); b.journal.push(Object.assign({}, b.journal[0], { ts: 999 })); b.opCount++; b.checksum = Core.checksum(b.journal);
    eq(Core.parseBackup(JSON.stringify(b)).code, 'duplicate_conflict');
  });

  test('B3 Zu neue Version wird abgelehnt', function () {
    var b = backupOf(item('i', 'X', 1)); b.version = Core.FORMAT_VERSION + 1;
    var p = Core.parseBackup(JSON.stringify(b)); eq(p.ok, false); eq(p.code, 'too_new'); eq(p.detail, Core.FORMAT_VERSION + 1);
  });

  test('B4 Altes Backup stellt Gelöschtes nicht unbemerkt wieder her', function () {
    var old = item('i', 'Reis', 3).concat(item('j', 'Nudeln', 2));
    var bk = backupOf(old);
    var local = old.concat([op('item.delete', { iid: 'i' })]);
    // Zusammenführen: bleibt gelöscht und wird getrennt ausgewiesen
    var m = Core.planImport(local, bk, { mode: 'merge' });
    ok(m.ok); deepEq(m.summary.items.keptDeleted, ['Reis']); deepEq(m.summary.items.restored, []);
    eq(Core.computeState(m.journal).items.i.deleted, true);
    // Wiederherstellen mit Beibehaltung lokaler Löschungen (Standard)
    var r = Core.planImport(local, bk, { mode: 'replace' });
    deepEq(r.summary.items.keptDeleted, ['Reis']); eq(Core.computeState(r.journal).items.i.deleted, true); eq(r.newDeviceId, true);
    // Wiederherstellen ohne Beibehaltung: Rückkehr wird ausdrücklich ausgewiesen
    var r2 = Core.planImport(local, bk, { mode: 'replace', keepLocalDeletions: false });
    deepEq(r2.summary.items.restored, ['Reis']); eq(Core.computeState(r2.journal).items.i.deleted, false);
  });

  test('B5 Vorschau weist verlorene, neue, gelöschte und Konflikt-Datensätze aus', function () {
    var bkOps = item('i', 'Reis', 10).concat(item('n', 'NurBackup', 1), [op('stock.out', { iid: 'i', qty: 8 }, 'B', 5e6)]);
    var local = item('i', 'Reis', 0).slice(0, 0).concat(bkOps.slice(0, 2), item('x', 'NurLokal', 1), [op('stock.out', { iid: 'i', qty: 8 }, 'A', 5e6)]);
    var m = Core.planImport(local, backupOf(bkOps), { mode: 'merge' });
    deepEq(m.summary.items.added, ['NurBackup']); deepEq(m.summary.newConflicts, ['Reis']);
    var r = Core.planImport(local, backupOf(bkOps), { mode: 'replace' });
    deepEq(r.summary.items.lost, ['NurLokal']); ok(r.summary.removedOps > 0);
    var del = Core.planImport(bkOps, backupOf(bkOps.concat([op('item.delete', { iid: 'n' })])), { mode: 'merge' });
    deepEq(del.summary.items.deletedByImport, ['NurBackup']);
  });

  test('B6 Planung/abgebrochener Import verändert lokale Daten nicht', function () {
    var local = item('i', 'Reis', 3);
    var snap = Core.canonical(local);
    var p = Core.planImport(local, backupOf(item('j', 'Neu', 1)), { mode: 'replace' });
    ok(p.ok); eq(Core.canonical(local), snap);
  });

  test('B7 Gleiche Op-ID mit anderem Inhalt als lokal wird abgelehnt', function () {
    var local = item('i', 'Reis', 3);
    var changed = JSON.parse(JSON.stringify(local)); changed[1].data.qty = 99;
    var p = Core.planImport(local, backupOf(changed), { mode: 'merge' });
    eq(p.ok, false); eq(p.code, 'id_clash');
  });

  test('B8 Wiederholter Import desselben Backups ist idempotent', function () {
    var local = item('i', 'Reis', 3), bk = backupOf(item('j', 'Neu', 2));
    var a = Core.planImport(local, bk, { mode: 'merge' }).journal;
    var b = Core.planImport(a, bk, { mode: 'merge' });
    eq(b.journal.length, a.length); eq(b.summary.addedOps, 0);
  });

  /* ---------- Sonstiges ---------- */
  test('T1 Alle Import-Fehlercodes und Statuscodes haben Texte', function () {
    ['corrupt_json', 'not_backup', 'bad_version', 'too_new', 'corrupt_structure', 'checksum', 'invalid_op', 'duplicate_conflict', 'id_clash'].forEach(function (c) { ok(Core.TEXT.de['ie_' + c], c); });
    ['no_persons', 'person_missing', 'need_zero', 'no_values'].forEach(function (c) { ok(Core.TEXT.de['reason_' + c], c); });
  });
  test('T2 Zahleneingabe mit Komma/Punkt; leer = null', function () {
    eq(Core.parseNumber('1,5'), 1.5); eq(Core.parseNumber('2.25'), 2.25); eq(Core.parseNumber(''), null); ok(isNaN(Core.parseNumber('1,2,3')));
  });

  var summary = { passed: results.filter(function (r) { return r.ok; }).length, failed: results.filter(function (r) { return !r.ok; }).length, results: results };
  if (isNode) {
    results.forEach(function (r) { console.log((r.ok ? '✔ ' : '✘ ') + r.name + (r.ok ? '' : '\n    ' + r.err)); });
    console.log('\n' + summary.passed + ' bestanden, ' + summary.failed + ' fehlgeschlagen');
    if (require.main === module) process.exitCode = summary.failed ? 1 : 0;
    module.exports = summary;
  } else root.CoreTestResults = summary;
})(typeof self !== 'undefined' ? self : this);
