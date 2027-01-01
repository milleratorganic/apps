/* Fachlogik-Tests. Browser: über tests.html. Node: `node tests.js` */
(function (root) {
  'use strict';
  var isNode = typeof module === 'object' && module.exports;
  var Core = isNode ? require('./core.js') : root.Core;
  var Barcode = isNode ? require('./barcode.js') : root.Barcode;
  var BLS = isNode ? require('./bls.js') : root.BLS;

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

  test('R2 Fehlende Artikelangabe: zählt nicht, Untergrenze; 0 ≠ nicht bewertbar; Lebensmittel zählen nicht für Wasser', function () {
    // Reis 2 × 3500 = 7000 kcal; Nudeln ohne kcal-Angabe; Salz kcal 0 => 7000/3500 = 2 Tage (Untergrenze)
    var ops = household().concat(item('i1', 'Reis', 2, { kcal: 3500 }), item('i2', 'Nudeln', 5), item('i3', 'Salz', 1, { kcal: 0 }));
    var r = Core.reach(Core.computeState(ops), TODAY);
    near(r.kcal.days, 2); eq(r.kcal.lowerBound, true); deepEq(r.kcal.unrated, ['Nudeln']);
    // Wasser: Lebensmittel ohne Literangabe sind für Trinkwasser nicht relevant => 0 Tage, nicht „nicht bewertbar“
    eq(r.liter.status, 'ok'); eq(r.liter.days, 0); deepEq(r.liter.unrated, []);
    // Ein Getränk ohne Literangabe ist dagegen nicht bewertbar
    var r2 = Core.reach(Core.computeState(ops.concat(item('g', 'Saft', 2, { category: 'Getränke' }))), TODAY);
    eq(r2.liter.status, 'not_ratable'); eq(r2.liter.reason, 'no_values');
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

  test('J7 Chargen: eigenes MHD je Zugang, Entnahme ältestes MHD zuerst, gezielte Entnahme und Korrektur', function () {
    var ops = item('k', 'Konserve', 0, { unit: 'Dose', kcal: 400 }).concat([
      op('stock.in', { iid: 'k', qty: 5, mhd: '2027-03-01' }), op('stock.in', { iid: 'k', qty: 3, mhd: '2026-12-25' }), op('stock.in', { iid: 'k', qty: 2 })]);
    var it = Core.computeState(ops).items.k;
    eq(it.qty, 10); deepEq(it.batches.map(function (b) { return b.effMhd + ':' + b.qty; }), ['2026-12-25:3', '2027-03-01:5', 'null:2']);
    ops.push(op('stock.out', { iid: 'k', qty: 4 }));                          // 3 aus Dez., 1 aus März
    it = Core.computeState(ops).items.k; deepEq(it.batches.map(function (b) { return b.effMhd + ':' + b.qty; }), ['2027-03-01:4', 'null:2']);
    ops.push(op('stock.out', { iid: 'k', qty: 1, mhd: null }));               // gezielt aus „ohne MHD“
    ops.push(op('stock.correct', { iid: 'k', qty: 6, mhd: '2027-03-01' }));   // März-Charge gezählt: 6
    it = Core.computeState(ops).items.k; deepEq(it.batches.map(function (b) { return b.effMhd + ':' + b.qty; }), ['2027-03-01:6', 'null:1']); eq(it.qty, 7);
    ops.push(op('stock.correct', { iid: 'k', qty: 4 }));                      // Gesamt gezählt: 4 -> ältestes zuerst reduzieren
    it = Core.computeState(ops).items.k; deepEq(it.batches.map(function (b) { return b.effMhd + ':' + b.qty; }), ['2027-03-01:3', 'null:1']);
  });
  test('J8 Chargen: abgelaufene Teilmenge zählt nicht, Warnung mit Menge; falsche Charge gewählt wird ausgeglichen', function () {
    var ops = household().concat(item('k', 'Konserve', 0, { unit: 'Dose', kcal: 700 }), [
      op('stock.in', { iid: 'k', qty: 2, mhd: '2026-12-01' }), op('stock.in', { iid: 'k', qty: 5, mhd: '2027-06-01' })]);
    var st = Core.computeState(ops), r = Core.reach(st, TODAY);
    near(r.kcal.supply, 5 * 700); deepEq(r.kcal.excludedExpired, ['Konserve (2)']);
    var w = Core.warnings(st, TODAY).filter(function (x) { return x.kind === 'expired'; })[0]; eq(w.qty, 2); eq(w.days, -19);
    // Entnahme von 3 aus der Dezember-Charge (nur 2 da): Rest wird aus der nächsten Charge genommen, kein Konflikt
    ops.push(op('stock.out', { iid: 'k', qty: 3, mhd: '2026-12-01' }));
    var it = Core.computeState(ops).items.k; eq(it.qty, 4); eq(it.conflict, false); deepEq(it.batches.map(function (b) { return b.effMhd + ':' + b.qty; }), ['2027-06-01:4']);
    // Mehr entnommen als vorhanden -> Konflikt, Gesamtkorrektur löst ihn
    ops.push(op('stock.out', { iid: 'k', qty: 6 }, 'B'));
    it = Core.computeState(ops).items.k; eq(it.conflict, true); eq(it.qty, 0);
    ops.push(op('stock.correct', { iid: 'k', qty: 1 }));
    it = Core.computeState(ops).items.k; eq(it.conflict, false); eq(it.qty, 1);
  });
  test('J9 Älterer Bestand ohne Chargen-MHD nutzt weiter das MHD am Artikel', function () {
    var it = Core.computeState(item('a', 'Alt', 3, { mhd: '2027-01-10' })).items.a;
    eq(it.batches[0].effMhd, '2027-01-10'); eq(it.batches[0].legacy, true);
    ok(!Core.validateOp({ id: 'x', ts: 1, device: 'D', type: 'stock.in', data: { iid: 'a', qty: 1, mhd: '2027-02-30' } }));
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

  /* ---------- Version 2: Inhalt, kcal je 100, Quellen ---------- */
  test('K1 kcal je Einheit aus kcal/100 g × Inhalt: Butter 250 g à 747 kcal/100 g = 1867,5 kcal', function () {
    // 747 × 250 / 100 = 1867,5
    var it = Core.computeState(item('b', 'Butter', 2, { kcal: null, content: 250, contentUnit: 'g', kcal100: 747, kcalBasis: 'g', kcalSrc: 'BLS 4.0' })).items.b;
    near(Core.kcalPerUnit(it), 1867.5);
    var r = Core.reach(Core.computeState(household().concat(item('b', 'Butter', 2, { content: 250, contentUnit: 'g', kcal100: 747, kcalBasis: 'g' }))), TODAY);
    near(r.kcal.days, 2 * 1867.5 / 3500); // 3735 / 3500 = 1,0671
  });
  test('K2 Fester Wert je Einheit hat Vorrang; g↔ml wird nicht umgerechnet (nicht bewertbar)', function () {
    var a = Core.computeState(item('a', 'A', 1, { kcal: 500, content: 250, contentUnit: 'g', kcal100: 747, kcalBasis: 'g' })).items.a;
    eq(Core.kcalPerUnit(a), 500);
    var b = Core.computeState(item('b', 'Öl', 1, { content: 1000, contentUnit: 'ml', kcal100: 900, kcalBasis: 'g' })).items.b;
    eq(Core.kcalPerUnit(b), null);
    var w = Core.computeState(item('w', 'Wasser', 1, { content: 1500, contentUnit: 'ml', kcal100: 0, kcalBasis: 'g' })).items.w;
    eq(Core.kcalPerUnit(w), 0, '0 kcal bleibt 0 unabhängig vom Bezug');
    var r = Core.reach(Core.computeState(household().concat(item('b', 'Öl', 1, { content: 1000, contentUnit: 'ml', kcal100: 900, kcalBasis: 'g' }))), TODAY);
    eq(r.kcal.status, 'not_ratable'); deepEq(r.kcal.unrated, ['Öl']);
  });
  test('K5 Tomatensoße: 352 kcal/100 g × 350 g = 1232 kcal je Glas; Einheit „g“ ohne Inhalt; Verdacht „je 100 g“ als Wert je Einheit', function () {
    var a = Core.computeState(item('t', 'Tomatensoße', 2, { unit: 'Glas', content: 350, contentUnit: 'g', kcal100: 352, kcalBasis: 'g' })).items.t;
    near(Core.kcalPerUnit(a), 1232); eq(Core.kcalExplain(a).method, 'calc');
    var b = Core.computeState(item('m', 'Mehl', 1500, { unit: 'g', kcal100: 340, kcalBasis: 'g' })).items.m;   // Einheit g: 1 g je Einheit
    near(Core.kcalPerUnit(b), 3.4); eq(Core.kcalExplain(b).method, 'unit');
    var c = Core.computeState(item('k', 'Reis', 2, { unit: 'kg', kcal100: 350, kcalBasis: 'g' })).items.k;      // Einheit kg: 1000 g
    near(Core.kcalPerUnit(c), 3500);
    var d = Core.computeState(item('s', 'Soße alt', 2, { unit: 'Glas', content: 350, contentUnit: 'g', kcal: 352 })).items.s;
    var sp = Core.kcalSuspect(d); near(sp.per100, 352 / 350 * 100); eq(sp.value, 352);
    eq(Core.kcalSuspect(a), null);
  });
  test('K3 Format: neue Felder validiert; v1-Backup wird angenommen; zu neue Version abgelehnt', function () {
    ok(!Core.validateOp({ id: 'x', ts: 1, device: 'D', type: 'item.upsert', data: { iid: 'i', contentUnit: 'oz' } })); ok(Core.validateOp({ id: 'x', ts: 1, device: 'D', type: 'item.upsert', data: { iid: 'i', contentUnit: 'kg' } }));
    ok(!Core.validateOp({ id: 'x', ts: 1, device: 'D', type: 'item.upsert', data: { iid: 'i', barcode: '12ab' } }));
    ok(Core.validateOp({ id: 'x', ts: 1, device: 'D', type: 'alias.set', data: { key: 'BUTTER', iid: null } }));
    var b1 = backupOf(item('i', 'Reis', 3)); b1.version = 1;
    ok(Core.parseBackup(JSON.stringify(b1)).ok, 'v1');
    var b3 = backupOf(item('i', 'Reis', 3)); b3.version = Core.FORMAT_VERSION + 1;
    eq(Core.parseBackup(JSON.stringify(b3)).code, 'too_new');
  });

  test('K4 Trinkwasser: Liter je Einheit aus Einheit „Liter“/ml oder Inhalt; sonst unbekannt', function () {
    var st = Core.computeState(household().concat(item('t', 'Trinkwasser', 400, { unit: 'Liter', category: 'Trinkwasser', kcal100: 0, kcalBasis: 'g' }),
      item('f', 'Flaschen', 6, { unit: 'Flasche', category: 'Trinkwasser', content: 1500, contentUnit: 'ml' }), item('s', 'Saft', 4, { unit: 'Liter', category: 'Getränke' }),
      item('g', 'Birnensaft', 3, { unit: 'Flasche', category: 'Getränke', content: 750, contentUnit: 'ml' }), item('x', 'Cola', 2, { unit: 'Flasche', category: 'Getränke' }), item('k', 'Kaffee', 2, { unit: 'Packung', category: 'Kaffee & Tee', content: 500, contentUnit: 'g' })));
    eq(Core.literPerUnit(st.items.t), 1); eq(Core.literPerUnit(st.items.f), 1.5); eq(Core.literPerUnit(st.items.s), 1); // Säfte zählen als Getränk (BBK)
    eq(Core.literPerUnit(st.items.g), 0.75); eq(Core.literPerUnit(st.items.x), null); eq(Core.literPerUnit(st.items.k), null);
    var r = Core.reach(st, TODAY); near(r.liter.supply, 415.25); deepEq(r.liter.unrated, ['Cola']); // 400 + 9 + 4 + 2,25 l; Cola ohne Angabe
    eq(Core.blsShortName('Zucker weiß (Raffinadezucker/Weißzucker)'), 'Zucker weiß');
  });
  test('R8 Getrennte Ziel-Tage für Lebensmittel und Trinkwasser: 400 l / 10,5 l = 38,1 Tage, Wasser-Ziel 30 erreicht, kcal-Ziel 180 nicht', function () {
    var ops = [op('person.upsert', { pid: 'p', name: 'A', kcal: 2000, liter: 10.5 })].concat(item('t', 'Tank', 400, { unit: 'Liter', category: 'Trinkwasser' }), item('r', 'Reis', 10, { kcal: 3500 }),
      [op('settings.set', { key: 'targetDays', value: 180 }), op('settings.set', { key: 'targetDaysWater', value: 30 })]);
    var r = Core.reach(Core.computeState(ops), TODAY);
    near(r.liter.days, 400 / 10.5); eq(r.liter.target, 30); eq(r.liter.meetsTarget, true);
    eq(r.kcal.target, 180); eq(r.kcal.meetsTarget, false); // 35000 / 2000 = 17,5 Tage
    eq(Core.reach(Core.computeState(ops.slice(0, -1)), TODAY).liter.target, null, 'ohne Wasser-Ziel kein Ziel');
  });
  test('A1 Austausch/Reinigung: Monatsrechnung, fällig/überfällig/unbekannt, jüngstes Datum gewinnt', function () {
    eq(Core.addMonths('2026-01-31', 1), '2026-02-28'); eq(Core.addMonths('2024-01-31', 1), '2024-02-29'); eq(Core.addMonths('2026-11-15', 6), '2027-05-15'); eq(Core.addMonths('2026-12-21', 12), '2027-12-21');
    var ops = item('t', 'Tankwasser', 400, { unit: 'Liter', category: 'Trinkwasser', exchangeMonths: 6, cleanMonths: 12 });
    var st = Core.computeState(ops), cs = Core.careStatus(st.items.t, st.settings, TODAY);
    deepEq(cs.map(function (c) { return c.kind + ':' + c.state; }), ['exchange:unknown', 'clean:unknown']);
    // Austausch am 01.07.2026 -> fällig 01.01.2027 = in 12 Tagen ab Testdatum 20.12.2026 (Warnschwelle 30); Reinigung 10.12.2025 -> fällig 10.12.2026 = überfällig seit 10 Tagen
    // zusätzlich ein älteres, später gebuchtes Austauschdatum: darf das jüngere nicht überschreiben
    ops = ops.concat([op('care.done', { iid: 't', kind: 'exchange', date: '2026-07-01' }), op('care.done', { iid: 't', kind: 'clean', date: '2025-12-10' }), op('care.done', { iid: 't', kind: 'exchange', date: '2026-03-01' })]);
    st = Core.computeState(ops); cs = Core.careStatus(st.items.t, st.settings, TODAY);
    eq(cs[0].last, '2026-07-01'); eq(cs[0].due, '2027-01-01'); eq(cs[0].days, 12); eq(cs[0].state, 'soon');
    eq(cs[1].due, '2026-12-10'); eq(cs[1].days, -10); eq(cs[1].state, 'overdue');
    var w = Core.warnings(st, TODAY).map(function (x) { return x.kind + ':' + x.care; });
    deepEq(w, ['careOverdue:clean', 'careSoon:exchange']);
    ok(!Core.validateOp({ id: 'x', ts: 1, device: 'D', type: 'care.done', data: { iid: 't', kind: 'putzen', date: '2026-01-01' } }));
    ok(!Core.validateOp({ id: 'x', ts: 1, device: 'D', type: 'item.upsert', data: { iid: 't', exchangeMonths: 0 } }));
  });
  test('A2 Aufgaben je Lagerort: Status, Warnungen, Löschmarker, gelöschter Lagerort', function () {
    var ops = [op('location.upsert', { lid: 'k', name: 'Kühlschrank' }), op('location.upsert', { lid: 'w', name: 'Wassertank' }),
      op('task.upsert', { tid: 't1', lid: 'k', name: 'Reinigen', months: 3 }), op('task.upsert', { tid: 't2', lid: 'w', name: 'Wasser tauschen', months: 6 }),
      op('task.upsert', { tid: 't3', lid: 'w', name: 'Reinigen', months: 12 }),
      op('task.done', { tid: 't1', date: '2026-08-01' }),   // +3 Monate = 01.11.2026 -> überfällig seit 49 Tagen (Testdatum 20.12.2026)
      op('task.done', { tid: 't2', date: '2026-07-10' })];  // +6 Monate = 10.01.2027 -> fällig in 21 Tagen
    var st = Core.computeState(ops), tl = Core.taskList(st, TODAY);
    deepEq(tl.map(function (x) { return x.name + ':' + x.state + ':' + x.days; }), ['Reinigen:overdue:-49', 'Reinigen:unknown:null', 'Wasser tauschen:soon:21']);
    var w = Core.warnings(st, TODAY).map(function (x) { return x.kind + ':' + x.name; });
    deepEq(w, ['taskOverdue:Kühlschrank: Reinigen', 'taskSoon:Wassertank: Wasser tauschen', 'taskUnknown:Wassertank: Reinigen']);
    st = Core.computeState(ops.concat([op('task.delete', { tid: 't3' }), op('location.delete', { lid: 'k' })]));
    deepEq(Core.taskList(st, TODAY).map(function (x) { return x.tid; }), ['t2']);
    ok(!Core.validateOp({ id: 'x', ts: 1, device: 'D', type: 'task.upsert', data: { tid: 't', lid: 'k', name: '', months: 3 } }));
    ok(!Core.validateOp({ id: 'x', ts: 1, device: 'D', type: 'task.upsert', data: { tid: 't', lid: 'k', name: 'X', months: 0 } }));
  });
  test('R9 Nicht-Lebensmittel (Hygiene, Trinkwasser …) zählen nicht für kcal; Lebensmittel nicht für Wasser', function () {
    var ops = household().concat(item('r', 'Reis', 1, { kcal: 3500, category: 'Getreide, Mehl & Reis' }), item('h', 'Seife', 5, { category: 'Hygiene' }),
      item('w', 'Wasser', 10, { unit: 'Liter', category: 'Trinkwasser' }), item('u', 'Ohne Kategorie', 1));
    var r = Core.reach(Core.computeState(ops), TODAY);
    deepEq(r.kcal.unrated, ['Ohne Kategorie']); near(r.kcal.days, 1);
    deepEq(r.liter.unrated, []); near(r.liter.days, 10 / 3.5);
    ok(!Core.kcalRelevant('Trinkwasser') && Core.kcalRelevant('Getränke') && Core.kcalRelevant(''));
    ok(Core.literRelevant('Getränke') && Core.literRelevant('') && !Core.literRelevant('Fette & Öle'));
  });
  /* ---------- Verbrauch lernen ---------- */
  var D0 = Date.UTC(2025, 0, 1), DAYMS = 86400000;
  function isoOf(day) { return new Date(D0 + day * DAYMS).toISOString().slice(0, 10); }
  function outAt(iid, day, qty, n) { return { id: 'o-' + iid + '-' + n, ts: D0 + day * DAYMS + 12 * 3600000, device: 'D1', type: 'stock.out', data: { iid: iid, qty: qty } }; }
  test('V1 Zucker: 1 Packung alle 91 Tage (beim Öffnen gebucht) = 3/273 × 30,4375 = 0,3345 Packungen/Monat', function () {
    var ops = [{ id: 'z0', ts: D0 - DAYMS, device: 'D1', type: 'item.upsert', data: { iid: 'z', name: 'Zucker', unit: 'Packung' } }, { id: 'z1', ts: D0 - DAYMS + 1, device: 'D1', type: 'stock.in', data: { iid: 'z', qty: 10 } }];
    [0, 91, 182, 273].forEach(function (d, i) { ops.push(outAt('z', d, 1, i)); });
    var u = Core.usageStats(Core.computeState(ops), 'z', isoOf(280));
    near(u.longPerMonth, Math.round(3 / 273 * Core.MONTH_DAYS * 1e9) / 1e9); eq(u.recentPerMonth, null, 'zu wenig Historie für Vergleichsfenster (2 × 273 Tage)');
    var a = Core.advice(Core.computeState(ops), isoOf(280));
    deepEq(a.map(function (x) { return x.type; }), ['useNew']);
    // Weniger als 30 Tage Daten: kein Hinweis
    eq(Core.usageStats(Core.computeState(ops.slice(0, 3).concat([outAt('z', 20, 1, 9)])), 'z', isoOf(25)).longPerMonth, null);
  });
  test('V2 Seife: Änderung in den letzten 30 Tagen → Frage; Bestätigen/„neu beginnen“ wirken', function () {
    var ops = [{ id: 's0', ts: D0 - DAYMS, device: 'D1', type: 'item.upsert', data: { iid: 's', name: 'Seife', unit: 'Stück', usePerMonth: 4.3 } }, { id: 's1', ts: D0 - DAYMS + 1, device: 'D1', type: 'stock.in', data: { iid: 's', qty: 100 } }], n = 0, d;
    for (d = 0; d <= 140; d += 7) ops.push(outAt('s', d, 1, n++));      // 21 Stück, 1 pro Woche
    for (d = 142; d <= 170; d += 2) ops.push(outAt('s', d, 1, n++));    // 15 Stück, alle 2 Tage
    var st = Core.computeState(ops), today = isoOf(170), u = Core.usageStats(st, 's', today);
    // lang: 35 Stück / 170 Tage × 30,4375 = 6,267; Fenster 30 Tage (Ø-Abstand 4,9 Tage): 15 / 30 × 30,4375 = 15,22
    near(u.longPerMonth, Math.round(35 / 170 * Core.MONTH_DAYS * 1e9) / 1e9); eq(u.windowDays, 30); near(u.recentPerMonth, Math.round(15 / 30 * Core.MONTH_DAYS * 1e9) / 1e9);
    var types = Core.advice(st, today).map(function (x) { return x.type; });
    deepEq(types, ['useDiff', 'useShift']); // eingestellt 4,3 vs. Ø 6,27 (> 25 %); letzte 30 Tage vs. Ø
    // „Im Schnitt einfließen lassen“ = Bestätigung des aktuellen Werts -> Frage verschwindet
    st = Core.computeState(ops.concat([op('advice.ack', { key: 'useShift:s', value: u.recentPerMonth }), op('advice.ack', { key: 'useDiff:s', value: u.longPerMonth })]));
    deepEq(Core.advice(st, today), []);
    // „Grundlegend geändert“ = Lernen ab Änderungsdatum neu beginnen
    st = Core.computeState(ops.concat([op('rate.reset', { key: 's', date: isoOf(140) })]));
    var u2 = Core.usageStats(st, 's', today); eq(u2.n, 16); near(u2.longPerMonth, Math.round(15 / 30 * Core.MONTH_DAYS * 1e9) / 1e9); // ab Tag 140: 15 Stück / 30 Tage
  });
  test('V3 Kalorien: Saisonfaktoren erst ab 12 vollen Monaten; Dezember doppelt → kürzere Reichweite', function () {
    var ops = household().concat([{ id: 'm0', ts: D0 - DAYMS, device: 'D1', type: 'item.upsert', data: { iid: 'm', name: 'Mehl', unit: 'kg', kcal: 3500 } },
      { id: 'm1', ts: D0 - DAYMS + 1, device: 'D1', type: 'stock.in', data: { iid: 'm', qty: 10000 } }]), n = 0;
    for (var d = 0; d < 760; d++) { var mo = new Date(D0 + d * DAYMS).getUTCMonth(); ops.push(outAt('m', d, mo === 11 ? 0.2 : 0.1, n++)); } // 350 kcal/Tag, Dez. 700
    var today = isoOf(760); // 31.01.2027
    var st = Core.computeState(ops), f = Core.seasonFactors(st, today);
    ok(f && f.length === 12); ok(f[11] > 1.8 && f[11] < 2.0, 'Dez. ' + (f && f[11])); ok(f[6] > 0.9 && f[6] < 1, 'Juli ' + (f && f[6])); // Mittel = (11×350 + 700)/12 = 379,2 -> Dez 1,846, sonst 0,923
    eq(Core.seasonFactors(Core.computeState(ops.slice(0, 300)), isoOf(298)), null, 'unter 12 Monaten keine Faktoren');
    // Reichweite ab 01.12. mit Bedarf 3500/Tag und Vorrat 31 × 3500: mit Dezember-Faktor ca. 16,8 Tage statt 31
    var days = Core.seasonalDays(31 * 3500, 3500, f, '2026-12-01');
    ok(days > 16 && days < 17.5, String(days));
    var k = Core.kcalUsage(st, today); ok(k.longPerDay > 370 && k.longPerDay < 385, String(k.longPerDay));
  });
  test('V5 Saisonal erwartete Änderung (Dezember) löst keine Frage aus, untypische schon', function () {
    var base = household().concat([{ id: 'm0', ts: D0 - DAYMS, device: 'D1', type: 'item.upsert', data: { iid: 'm', name: 'Mehl', unit: 'kg', kcal: 3500, usePerMonth: 3.5 } },
      { id: 'm1', ts: D0 - DAYMS + 1, device: 'D1', type: 'stock.in', data: { iid: 'm', qty: 10000 } }]);
    function run(decFactor, julyFactor) {
      var ops = base.slice(), n = 0;
      for (var d = 0; d < 730; d++) { var mo = new Date(D0 + d * DAYMS).getUTCMonth(); ops.push(outAt('m', d, mo === 11 ? 0.1 * decFactor : mo === 6 && d > 700 ? 0.1 * julyFactor : 0.1, n++)); }
      return ops;
    }
    // 2 Jahre, Dezember jeweils doppelt; Stichtag 31.12.2026: letzte 30 Tage liegen im Dezember -> saisonal erwartet, keine Frage
    var a = Core.advice(Core.computeState(run(2, 1)), isoOf(729)).map(function (x) { return x.type; });
    ok(a.indexOf('useShift') < 0 && a.indexOf('kcalShift') < 0, a.join());
    // Ohne Saisonmuster würde dieselbe Dezember-Menge eine Frage auslösen: nur 300 Tage Historie
    var b = Core.advice(Core.computeState(run(2, 1).slice(0, 4 + 300).concat([])), isoOf(299)).map(function (x) { return x.type; });
    ok(b.indexOf('useShift') < 0, 'kein Dezember im 300-Tage-Fenster: ' + b.join());
  });
  test('V4 Verbrauchsartikel: Reichweite in Monaten, Ziel und Einkaufsliste', function () {
    var ops = item('s', 'Seife', 6, { unit: 'Stück', usePerMonth: 2 }).concat(item('p', 'Pflaster', 50, { usePerMonth: 5 }), [op('settings.set', { key: 'targetMonthsUse', value: 6 })]);
    var st = Core.computeState(ops), sp = Core.supplies(st);
    deepEq(sp.map(function (x) { return x.name + ':' + x.months + ':' + x.meetsTarget + ':' + x.missing; }), ['Seife:3:false:6', 'Pflaster:10:true:0']);
    var l = Core.shoppingList(st).auto; eq(l.length, 1); eq(l[0].qty, 6); eq(l[0].reason, 'target'); // 6 Monate × 2 − 6 = 6
  });
  /* ---------- BLS ---------- */
  test('L1 BLS-Daten vollständig geladen (7140 Lebensmittel, kcal je 100 g)', function () {
    eq(BLS.items.length, 7140); ok(/Max Rubner-Institut/.test(BLS.source));
    ok(BLS.items.every(function (r) { return /^[A-Z][0-9A-Z]{6}$/.test(r[0]) && r[1] && typeof r[2] === 'number' && r[2] >= 0 && r[2] <= 900; }), 'Format/Wertebereich');
  });
  test('L2 BLS-Suche findet Grundnahrungsmittel zuerst; Werte stammen 1:1 aus der Tabelle', function () {
    var top = function (q) { return Core.searchBls(BLS.items, q, 3).map(function (x) { return x.name; }); };
    ok(top('butter')[0].indexOf('Butter') === 0, top('butter')[0]);
    ok(top('zucker').some(function (n) { return n.indexOf('Zucker weiß') === 0; }), top('zucker').join());
    ok(top('weizenmehl')[0].indexOf('Weizen Mehl') === 0, top('weizenmehl')[0]);
    ok(top('nudeln')[0].indexOf('Teigwaren') === 0, top('nudeln')[0]);
    ok(top('haferflocken')[0] === 'Hafer Flocken', top('haferflocken')[0]);
    var z = BLS.items.filter(function (r) { return r[0] === 'S111000'; })[0];
    eq(z[1], 'Zucker weiß (Raffinadezucker/Weißzucker)'); eq(z[2], 400);
  });
  test('L3 Kategorien vorgegeben; BLS-Gruppe → Kategorie; Wasser → Trinkwasser', function () {
    ok(Core.CATEGORIES.length >= 20);
    eq(Core.blsCategory('S111000', 'Zucker weiß'), 'Zucker, Honig & Süßwaren');
    eq(Core.blsCategory('N128000', 'Natürliches Mineralwasser still'), 'Trinkwasser');
    ok(BLS.items.every(function (r) { return Core.CATEGORIES.indexOf(Core.blsCategory(r[0], r[1])) >= 0; }), 'jede BLS-Gruppe zugeordnet');
  });

  test('L4 Kategorie Konserven & Eingelegtes (Dose und Glas); eigene Kategorien als Journal-Eintrag', function () {
    var K = 'Konserven & Eingelegtes'; ok(Core.CATEGORIES.indexOf(K) >= 0);
    var mais = BLS.items.filter(function (r) { return /konserve/i.test(r[1]) && r[0][0] === 'G'; })[0];
    ok(mais, 'BLS hat Gemüsekonserven'); eq(Core.blsCategory(mais[0], mais[1]), K);
    eq(Core.blsCategory('G520802', 'Gurke gesäuert (Gewürzgurke) abgetropft'), K);
    eq(Core.guessCategory('Abtropfgewicht 285 g', 'Mais', BLS.items), K);
    eq(Core.guessCategory('', 'Peperoni mild eingelegt', BLS.items), K);
    ['Malzkaffee', 'Caro Malzkaffee', 'Kaffee gemahlen', 'Espresso Bohnen', 'Pfefferminztee', 'Schwarzer Tee'].forEach(function (n) { eq(Core.guessCategory('', n, BLS.items), 'Kaffee & Tee', n); });
    eq(Core.guessCategory('', 'Eistee Pfirsich', BLS.items), 'Getränke');
    ['Süßstoff', 'Stevia', 'Erythrit', 'Birkenzucker', 'Agavendicksaft'].forEach(function (n) { eq(Core.guessCategory('', n, BLS.items), 'Zucker, Honig & Süßwaren', n); });
    ['Protein Cookie Dough', 'Whey Protein Vanille', 'Proteinriegel', 'Protein Pudding'].forEach(function (n) { eq(Core.guessCategory('', n, BLS.items), 'Protein- & Sportnahrung', n); }); ok(Core.kcalRelevant('Kaffee & Tee')); ok(!Core.literRelevant('Kaffee & Tee'));
    var stK = Core.computeState([op('person.upsert', { pid: 'p', name: 'A', kcal: 2000, liter: 2 }),
      op('item.upsert', { iid: 'm', name: 'Malzkaffee', category: 'Kaffee & Tee', content: 200, contentUnit: 'g', kcal100: 362, kcalBasis: 'g' }), op('stock.in', { iid: 'm', qty: 1 }),
      op('item.upsert', { iid: 'k', name: 'Kaffee gemahlen', category: 'Kaffee & Tee' }), op('stock.in', { iid: 'k', qty: 2 })]);
    var rK = Core.reach(stK, '2027-01-01').kcal; eq(rK.supply, 724); deepEq(rK.unrated, []); // Malzkaffee zählt, Kaffee ohne Angabe wird still übergangen
    eq(Core.guessCategory('', 'Tomatensoße, Bolognese mit Linsen', BLS.items), 'Fertiggerichte, Suppen & Saucen');
    eq(Core.parseProductBack('Verwenden vor/\n09/2031 Mm', '2026-12-21').mhd, '2031-09-30');
    eq(Core.parseProductBack('Mindestens haltbar bis Ende: 02.2028', '2026-12-21').mhd, '2028-02-29');
    eq(Core.parseProductBack('MHD 12.03.2027', '2026-12-21').mhd, '2027-03-12');
    eq(Core.guessCategory('Paradies POWER ALKALIN MIGNON LR6 - 15V', 'Power Alkaline'), 'Energie & Licht');
    ['Haltbare Milch 1,5 %', 'Hafermilch', 'Haferdrink', 'Kondensmilch'].forEach(function (n) { eq(Core.guessCategory('', n, BLS.items), 'Milch & Käse', n); });
    eq(Core.guessCategory('', 'Milchschokolade', BLS.items) === 'Milch & Käse', false);
    var st = Core.computeState([op('category.upsert', { cid: 'c1', name: 'Camping' }), op('category.upsert', { cid: 'c2', name: 'Weg' }), op('category.delete', { cid: 'c2' })]);
    deepEq(Core.active(st.categories).map(function (c) { return Core.field(c, 'name'); }), ['Camping']);
    ok(!Core.validateOp({ id: 'x', ts: 1, device: 'D', type: 'category.upsert', data: { cid: 'c', name: ' ' } }));
  });

  test('P1 kcal-Bedarf nach Alter (DGE), eigener Wert hat Vorrang, Reichweite wächst mit', function () {
    var P = function (f) { return { fields: f }; };
    eq(Core.personKcal(P({ birthYear: 2020 }), '2026-12-21').kcal, 1600);           // 6 J., PAL 1,6, Geschlecht unbekannt -> höherer Wert
    eq(Core.personKcal(P({ birthYear: 2020, sex: 'w' }), '2026-12-21').kcal, 1500);
    eq(Core.personKcal(P({ birthYear: 2020 }), '2027-01-01').kcal, 1900);           // 7 J. ab neuem Jahr
    eq(Core.personKcal(P({ birthYear: 2024, pal: 1.8 }), '2026-12-21').kcal, 1300); // 1–<4: kein PAL-1,8-Wert -> 1,6
    eq(Core.personKcal(P({ birthYear: 1980, sex: 'm', pal: 1.4 }), '2026-12-21').kcal, 2300);
    eq(Core.personKcal(P({ birthYear: 1980, kcal: 2000 }), '2026-12-21').source, 'own');
    eq(Core.personKcal(P({}), '2026-12-21').kcal, null);
    var st = Core.computeState([op('person.upsert', { pid: 'p1', name: 'Kind', birthYear: 2020, sex: 'w', pal: 1.6, kcal: null, liter: 2 })]);
    eq(Core.reach(st, '2026-12-21').kcal.need, 1500);
    ok(!Core.validateOp({ id: 'x', ts: 1, device: 'D', type: 'person.upsert', data: { pid: 'p', pal: 1.5 } }));
  });
  test('F1 Einfrieren: Charge bekommt neues Datum, kein Verbrauch', function () {
    var st = Core.computeState([op('item.upsert', { iid: 'i1', name: 'Butter' }), op('stock.in', { iid: 'i1', qty: 3, mhd: '2027-01-10' }),
      op('stock.freeze', { iid: 'i1', qty: 2, mhd: '2027-01-10', newMhd: '2027-06-21', date: '2026-12-21' })]);
    var b = st.items.i1.batches;
    deepEq(b.map(function (x) { return [x.mhd, x.qty, x.frozenOn]; }), [['2027-01-10', 1, null], ['2027-06-21', 2, '2026-12-21']]);
    eq(st.items.i1.qty, 3); eq(Core.usageStats ? st.items.i1.history.filter(function (o) { return o.type === 'stock.out'; }).length : 0, 0);
    eq(Core.freezeSuggest('Butter', '').months, 6); eq(Core.freezeSuggest('Frischkäse', '').months, 10); eq(Core.freezeSuggest('Brot', ''), null);
  });

  test('F2 Chargen je Lagerort, beim Einlagern eingefroren', function () {
    var st = Core.computeState([op('item.upsert', { iid: 'i1', name: 'Butter', lid: 'L1' }),
      op('stock.in', { iid: 'i1', qty: 2, mhd: '2027-06-21', lid: 'T1', frozen: '2026-12-21' }),
      op('stock.in', { iid: 'i1', qty: 3, mhd: '2027-06-21', lid: 'T2', frozen: '2026-12-21' }),
      op('stock.in', { iid: 'i1', qty: 1, mhd: '2027-01-10' }),
      op('stock.out', { iid: 'i1', qty: 1, mhd: '2027-06-21', lid: 'T2' }),
      op('stock.freeze', { iid: 'i1', qty: 1, mhd: '2027-01-10', newMhd: '2027-06-21', date: '2026-12-21', toLid: 'T3' })]);
    var it = st.items.i1;
    deepEq(it.batches.map(function (b) { return [b.mhd, b.lid, b.qty, b.frozenOn]; }),
      [['2027-06-21', 'T1', 2, '2026-12-21'], ['2027-06-21', 'T2', 2, '2026-12-21'], ['2027-06-21', 'T3', 1, '2026-12-21']]);
    eq(it.qty, 5); deepEq(Core.itemLids(it), ['L1', 'T1', 'T2', 'T3']);
    var st2 = Core.computeState([op('item.upsert', { iid: 'i1', name: 'B', lid: 'L1' }), op('stock.in', { iid: 'i1', qty: 2, mhd: '2027-01-01', lid: 'T1' }),
      op('stock.out', { iid: 'i1', qty: 1 })]);
    eq(st2.items.i1.qty, 1); // FEFO über Lagerorte hinweg
    var st3 = Core.computeState([op('item.upsert', { iid: 'i1', name: 'B' }), op('stock.in', { iid: 'i1', qty: 1, mhd: '2027-06-21', lid: 'T1', frozen: '2026-12-21', origMhd: '2027-01-05' }),
      op('stock.in', { iid: 'i1', qty: 1, mhd: '2027-01-10' }), op('stock.freeze', { iid: 'i1', qty: 1, newMhd: '2027-07-01', date: '2027-01-01' })]);
    deepEq(st3.items.i1.batches.map(function (b) { return [b.mhd, b.origMhd]; }), [['2027-06-21', '2027-01-05'], ['2027-07-01', '2027-01-10']]);
    ok(Core.validateOp({ id: 'x', ts: 1, device: 'D', type: 'stock.freeze', data: { iid: 'i', qty: 1, newMhd: '2027-01-01', date: '2026-12-21', toLid: null } }));
  });

  test('R9 Abgelaufene Lebensmittel erscheinen nicht bei Trinkwasser', function () {
    var st = Core.computeState([op('person.upsert', { pid: 'p1', name: 'A', kcal: 2000, liter: 2 }),
      op('item.upsert', { iid: 'i1', name: 'Senf', category: 'Würzmittel, Salz & Backzutaten', kcal: 100 }), op('stock.in', { iid: 'i1', qty: 1, mhd: '2025-01-01' }),
      op('item.upsert', { iid: 'i2', name: 'Wasser', category: 'Trinkwasser', liter: 1.5 }), op('stock.in', { iid: 'i2', qty: 2, mhd: '2025-01-01' })]);
    var r = Core.reach(st, '2026-12-21');
    deepEq(r.liter.excludedExpired, ['Wasser']); deepEq(r.kcal.excludedExpired, ['Senf']);
  });

  test('V1 Buchung stornieren: Bestand und Verbrauch ohne diese Buchung', function () {
    var o1 = op('item.upsert', { iid: 'i1', name: 'Butter' }), o2 = op('stock.in', { iid: 'i1', qty: 16 }), o3 = op('stock.out', { iid: 'i1', qty: 2 }), o4 = op('stock.out', { iid: 'i1', qty: 1 });
    var st = Core.computeState([o1, o2, o3, o4, op('op.void', { ref: o4.id })]);
    eq(st.items.i1.qty, 14); eq(st.items.i1.history.length, 2);
    var st2 = Core.computeState([o1, o2, o3, o4, op('op.void', { ref: o1.id })]); eq(st2.items.i1.deleted, false); // nur Lagerbuchungen
    var v = op('op.void', { ref: o4.id }); eq(Core.computeState([o1, o2, o3, o4, v, v]).items.i1.qty, 14); // doppelt = einmal
  });

  test('E1 Rechtzeitig verbrauchen: 100 Dosen, 1 je Woche', function () {
    var mk = function (q, mhd) { return Core.computeState([op('item.upsert', { iid: 'i1', name: 'Ravioli', unit: 'Dose', usePerMonth: 52 / 12 }), op('stock.in', { iid: 'i1', qty: q, mhd: mhd })]); };
    eq(Core.eatPlan(mk(100, '2029-12-23'), '2026-12-23').length, 0);          // reicht locker
    var e = Core.eatPlan(mk(100, '2028-12-01'), '2026-12-23')[0];           // 709 Tage Rest, ca. 703 nötig -> Erinnerung, noch kein Verfall
    ok(e && e.surplus === 0 && e.need === 703);
    var o = Core.eatPlan(mk(100, '2027-02-23'), '2026-12-23')[0];           // 62 Tage: ca. 91 Dosen verfallen
    eq(Math.round(o.surplus), 91);
    var w = Core.warnings(mk(100, '2027-02-23'), '2026-12-23').map(function (x) { return x.kind; }); ok(w.indexOf('eatOver') >= 0);
    var none = Core.computeState([op('item.upsert', { iid: 'i1', name: 'X' }), op('stock.in', { iid: 'i1', qty: 100, mhd: '2027-01-30' })]);
    eq(Core.eatPlan(none, '2026-12-23').length, 0);                          // ohne bekannten Verbrauch keine Rechnung
  });

  test('K9 Inhalt in kg/l; Vorrat mit Gewicht/Volumen', function () {
    var it = function (f) { return { fields: f }; };
    eq(Core.kcalPerUnit(it({ content: 2.5, contentUnit: 'kg', kcal100: 350, kcalBasis: 'g' })), 8750);
    eq(Core.kcalPerUnit(it({ content: 1.5, contentUnit: 'l', kcal100: 40, kcalBasis: 'ml' })), 600);
    eq(Core.literPerUnit(it({ category: 'Trinkwasser', content: 1.5, contentUnit: 'l' })), 1.5);
    ok(Core.validateOp({ id: 'x', ts: 1, device: 'D', type: 'item.upsert', data: { iid: 'i', content: 50, contentUnit: 'stk' } }));
    eq(Core.kcalPerUnit(it({ content: 10, contentUnit: 'stk', kcal100: 150, kcalBasis: 'g' })), null); eq(Core.kcalPerUnit(it({ content: 10, contentUnit: 'stk', kcal: 900 })), 900);
    var st = Core.computeState([op('person.upsert', { pid: 'p', name: 'A', kcal: 2000, liter: 2 }),
      op('item.upsert', { iid: 'a', name: 'Reis', content: 1, contentUnit: 'kg', kcal100: 350, kcalBasis: 'g' }), op('stock.in', { iid: 'a', qty: 5 }),
      op('item.upsert', { iid: 'b', name: 'Milch', content: 1, contentUnit: 'l', kcal100: 64, kcalBasis: 'ml' }), op('stock.in', { iid: 'b', qty: 6 }),
      op('item.upsert', { iid: 'c', name: 'Dose', kcal: 400 }), op('stock.in', { iid: 'c', qty: 2 })]);
    var r = Core.reach(st, '2026-12-23').kcal; eq(r.massG, 5000); eq(r.volMl, 6000); eq(r.massMissing, 1);
  });

  test('S1 Läden je Artikel und Einkaufseintrag', function () {
    var st = Core.computeState([op('item.upsert', { iid: 'a', name: 'Zahnpasta', minStock: 3, shops: ['dm'] }), op('item.upsert', { iid: 'b', name: 'Reis', minStock: 2, shops: ['Aldi', 'Lidl'] }),
      op('item.upsert', { iid: 'c', name: 'Salz', minStock: 1 }), op('shop.add', { sid: 's1', name: 'Shampoo', qty: null, shops: ['DM'] })]);
    var l = Core.shoppingList(st);
    deepEq(l.auto.map(function (x) { return x.name + ':' + x.shops.join('/'); }), ['Reis:Aldi/Lidl', 'Salz:', 'Zahnpasta:dm']);
    deepEq(l.manual[0].shops, ['DM']); deepEq(Core.allShops(st), ['Aldi', 'dm', 'Lidl']); // Schreibweise des ersten Vorkommens
    ok(!Core.validateOp({ id: 'x', ts: 1, device: 'D', type: 'item.upsert', data: { iid: 'i', shops: [''] } }));
    ok(Core.validateOp({ id: 'x', ts: 1, device: 'D', type: 'item.upsert', data: { iid: 'i', shops: null } }));
  });

  test('G1 Verbrauchsgruppe: gemeinsamer Verbrauch, Mindestbestand, eine Einkaufszeile', function () {
    var D = 86400000, base = Date.UTC(2026, 0, 1), k = 0;
    var o = function (type, data, day) { k++; return { id: 'D-' + k, ts: base + day * D, device: 'D', type: type, data: data }; };
    var ops = [o('group.upsert', { gid: 'g1', name: 'Kakaopulver', minStock: 3, usePerMonth: null }, 0),
      o('item.upsert', { iid: 'a', name: 'Kaba', unit: 'Packung', gid: 'g1', shops: ['dm'] }, 0), o('stock.in', { iid: 'a', qty: 2 }, 0),
      o('stock.out', { iid: 'a', qty: 1 }, 10), o('stock.out', { iid: 'a', qty: 1 }, 40),
      o('item.upsert', { iid: 'b', name: 'Pulver 2', unit: 'Packung', gid: 'g1', shops: ['Aldi'] }, 41), o('stock.in', { iid: 'b', qty: 2 }, 41),
      o('stock.out', { iid: 'b', qty: 1 }, 70), o('item.delete', { iid: 'a' }, 71)];
    var st = Core.computeState(ops), u = Core.usageStats(st, 'b', '2026-03-15');
    eq(u.n, 3); eq(Math.round(u.longPerMonth * 100) / 100, 1.01);   // Kaba-Entnahmen laufen im Nachfolger weiter
    var sl = Core.shoppingList(st).auto; eq(sl.length, 1); eq(sl[0].name, 'Kakaopulver'); eq(sl[0].qty, 2); eq(sl[0].members.length, 1);
    var w = Core.warnings(st, '2026-03-15').filter(function (x) { return x.kind === 'belowMin'; }); eq(w.length, 1); eq(w[0].name, 'Kakaopulver');
    var st2 = Core.computeState(ops.slice(0, 8)); // beide aktiv
    var sl2 = Core.shoppingList(st2).auto[0]; eq(sl2.qty, 2); deepEq(sl2.members.map(function (m) { return m.name; }), ['Pulver 2', 'Kaba']); deepEq(sl2.shops, ['Aldi', 'dm']);
    eq(Core.advice(st2, '2026-03-15').filter(function (a) { return a.type === 'useNew'; }).length, 1); // ein Hinweis je Gruppe, nicht je Produkt
  });

  test('B1 Ausgewogenheit nach BBK-Gruppen', function () {
    var I = function (f) { return { fields: f }; };
    eq(Core.foodGroupOf(I({ name: 'Mais', category: 'Konserven & Eingelegtes' })).group, 'veg');
    eq(Core.foodGroupOf(I({ name: 'Thunfisch in Öl', category: 'Konserven & Eingelegtes' })).group, 'protein');
    eq(Core.foodGroupOf(I({ name: 'Ravioli', category: 'Fertiggerichte, Suppen & Saucen' })).group, 'other');
    eq(Core.foodGroupOf(I({ name: 'Voelkel Birnensaft', category: 'Getränke', kcalSrc: 'BLS 4.0: Apfelsaft (F110600)' })).group, 'other'); // Saft = Getränk (BBK)
    eq(Core.foodGroupOf(I({ name: 'Orangennektar', category: 'Getränke' })).group, 'other');
    eq(Core.foodGroupOf(I({ name: 'Birnen in Saft', category: 'Konserven & Eingelegtes' })).group, 'fruit');
    eq(Core.foodGroupOf(I({ name: 'Ravioli', foodGroup: 'grain' })).auto, false);
    var st = Core.computeState([op('person.upsert', { pid: 'p', name: 'A', kcal: 2200, liter: 2 }), op('settings.set', { key: 'targetDays', value: 10 }),
      op('item.upsert', { iid: 'a', name: 'Reis', category: 'Getreide, Mehl & Reis', content: 1, contentUnit: 'kg', kcal100: 350, kcalBasis: 'g' }), op('stock.in', { iid: 'a', qty: 3.5 }),
      op('item.upsert', { iid: 'b', name: 'Pfirsiche', category: 'Konserven & Eingelegtes', content: 500, contentUnit: 'g', kcal100: 60, kcalBasis: 'g' }), op('stock.in', { iid: 'b', qty: 2 }),
      op('item.upsert', { iid: 'c', name: 'Erbsen', category: 'Gemüse', kcal: 200 }), op('stock.in', { iid: 'c', qty: 4 })]);
    var b = Core.balance(st, '2026-12-27'), by = {}; b.groups.forEach(function (g) { by[g.key] = g; });
    eq(b.factor, 1); eq(by.grain.pct, 100); eq(by.fruit.pct, 40); deepEq(by.veg.missing, ['Erbsen']);
  });

  test('M1 Mindestbestand-Vorschläge: Tage je Kategorie, MHD-Obergrenze, Quittieren', function () {
    var D = 86400000, t0 = Date.UTC(2026, 0, 1, 12);
    var st = Core.computeState([
      op('item.upsert', { iid: 'w', name: 'Waschmittel', category: 'Hygiene', usePerMonth: 1 }), op('stock.in', { iid: 'w', qty: 1 }),
      op('item.upsert', { iid: 'r', name: 'Ravioli', category: 'Konserven & Eingelegtes', usePerMonth: 2, minStock: 3 }),
      op('stock.in', { iid: 'r', qty: 4, mhd: '2028-01-01' }, 'D1', t0),
      op('item.upsert', { iid: 'n', name: 'Nudeln', category: 'Teigwaren & Eier' })]);
    var s = Core.minSuggestions(st, '2026-06-01'), by = {}; s.forEach(function (x) { by[x.iid] = x; });
    eq(by.w.mode, 'days'); eq(by.w.days, 30); eq(by.w.sugg, 1); eq(by.w.extreme, false); // 1/Monat × 30 Tage = 0,99 -> 1
    eq(by.r.mode, 'mhd'); eq(by.r.shelf, 730); eq(by.r.sugg, Math.floor(2 / Core.MONTH_DAYS * (730 - 30))); eq(by.r.extreme, true);
    eq(by.n, undefined); // ohne Verbrauch kein Vorschlag
    var st2 = Core.computeState(st.__ops || [].concat([
      op('item.upsert', { iid: 'w', name: 'Waschmittel', category: 'Hygiene', usePerMonth: 1 }),
      op('settings.set', { key: 'minDays', value: { Hygiene: 90 } })]));
    eq(Core.minSuggestions(st2, '2026-06-01')[0].sugg, 3);
    eq(Core.validateOp(op('settings.set', { key: 'minDays', value: { Hygiene: 1000 } })), false); eq(Core.validateOp(op('settings.set', { key: 'minDays', value: { Hygiene: 999 } })), true);
    var st3 = Core.computeState([op('item.upsert', { iid: 'r', name: 'Ravioli', usePerMonth: 2, minStock: 3 }), op('stock.in', { iid: 'r', qty: 4, mhd: '2028-01-01' }, 'D1', t0),
      op('advice.ack', { key: 'min:r', value: 45 })]);
    eq(Core.minSuggestions(st3, '2026-06-01')[0].dismissed, true);
  });

  test('E1 Einkaufsliste: MHD mind./ideal aus Bestand und Verbrauch', function () {
    var st = Core.computeState([op('item.upsert', { iid: 'r', name: 'Ravioli', usePerMonth: 30.4375, minStock: 10 }),
      op('stock.in', { iid: 'r', qty: 4, mhd: '2027-06-01' }), op('stock.in', { iid: 'r', qty: 1, mhd: '2026-01-01' }),
      op('item.upsert', { iid: 'w', name: 'Seife', usePerMonth: 1, minStock: 2 })]);
    var l = Core.shoppingList(st, '2027-01-01').auto, by = {}; l.forEach(function (x) { by[x.iid] = x; });
    eq(by.r.qty, 5); // 10 − 5 (inkl. abgelaufener Packung im Bestand)
    eq(by.r.mhd.stock, 4); eq(by.r.mhd.days, 9); eq(by.r.mhd.min, '2027-01-10'); eq(by.r.mhd.ideal, '2027-02-09'); // 1/Tag: 4 + 5 = 9 Tage, + 30 Tage Vorlauf
    eq(by.w.mhd, null); // ohne MHD keine Angabe
    eq(Core.shoppingList(st).auto[0].mhd, null);
  });

  test('G1 Toleranz nach MHD (graceMonths)', function () {
    var st = Core.computeState([op('person.upsert', { pid: 'p', name: 'A', kcal: 2000, liter: 2 }),
      op('item.upsert', { iid: 'k', name: 'Kaba', kcal: 1000, graceMonths: 24 }), op('stock.in', { iid: 'k', qty: 2, mhd: '2026-06-30' })]);
    var it = st.items.k; eq(it.batches[0].useBy, '2028-06-30');
    var s = Core.itemStatus(it, st.settings, '2027-01-01'); eq(s.expired, false); eq(Core.reach(st, '2027-01-01').kcal.supply, 2000);
    eq(Core.itemStatus(it, st.settings, '2028-07-01').expired, true);
    var st2 = Core.computeState([op('item.upsert', { iid: 'k', name: 'Kaba', kcal: 1000 }), op('stock.in', { iid: 'k', qty: 2, mhd: '2026-06-30' })]);
    eq(Core.itemStatus(st2.items.k, st2.settings, '2027-01-01').expired, true);
  });

  /* ---------- Open Food Facts / Mengen ---------- */
  test('O1 Mengenangaben', function () {
    deepEq(Core.parseQuantity('500 g'), { content: 500, unit: 'g', packs: 1 });
    deepEq(Core.parseQuantity('1,5 l'), { content: 1500, unit: 'ml', packs: 1 });
    deepEq(Core.parseQuantity('6 x 1,5 L'), { content: 1500, unit: 'ml', packs: 6 });
    deepEq(Core.parseQuantity('0.25kg'), { content: 250, unit: 'g', packs: 1 });
    eq(Core.parseQuantity('3 Stück'), null);
  });
  test('O2 Open-Food-Facts-Antwort auswerten (gefunden / nicht gefunden / nur kJ)', function () {
    var p = Core.parseOffProduct({ status: 1, product: { product_name: 'Haferflocken zart', brands: 'Kölln, X', product_quantity: '500', product_quantity_unit: 'g', nutriments: { 'energy-kcal_100g': 372 } } });
    eq(p.name, 'Haferflocken zart (Kölln)'); eq(p.content, 500); eq(p.contentUnit, 'g'); eq(p.kcal100, 372); eq(p.kcalBasis, 'g'); eq(p.kcalSrc, 'Open Food Facts');
    eq(Core.parseOffProduct({ status: 0, status_verbose: 'product not found' }), null);
    var q = Core.parseOffProduct({ status: 1, product: { product_name: 'Saft', quantity: '1 l', nutriments: { 'energy-kj_100g': 188 } } });
    eq(q.kcal100, 45); eq(q.kcalBasis, 'ml'); ok(/kJ/.test(q.kcalSrc)); // 188 / 4,184 = 44,9 -> 45
  });

  /* ---------- Nährwerttabelle ---------- */
  test('N1 kcal aus erkanntem Etikett-Text', function () {
    var c = function (t) { var r = Core.parseNutritionKcal(t); return r && [r.kcal100, r.basis, r.method].join('|'); };
    eq(c('Nährwerte pro 100 g\nBrennwert 1523 kJ / 364 kcal\nFett 1,5 g'), '364|g|kJ/kcal');
    eq(c('Durchschnittliche Nährwerte je 100 ml\nEnergie 188 kJ/45 kcal'), '45|ml|kJ/kcal');
    eq(c('pro 100 g: Energie 2,1 kcal'), '2.1|g|kcal');
    eq(c('je 100g Brennwert kJ/kcal 1523/364'), '364|g|kJ/kcal');
    eq(c('Energie 1523 kJ\n100 g'), '364|g|kJ');  // 1523 / 4,184 = 364,0
    eq(c('Zutaten: Weizen, Salz'), null);
    eq(c('Brennwert 1523 kJ / 364 kcaI'), '364||kJ/kcal'); // OCR-Fehler "kcaI"
  });

  /* ---------- Produktfotos ---------- */
  test('P1 Vorderseite: größte Schrift = Name, Menge erkannt, Zahlen/Kleintext ignoriert', function () {
    var lines = [{ text: 'Balea', height: 40, conf: 90 }, { text: 'HANDCREME', height: 70, conf: 88 }, { text: 'Granatapfel & Sheabutter', height: 30, conf: 85 },
      { text: '100 ml e', height: 35, conf: 80 }, { text: 'x7Z', height: 90, conf: 20 }];
    var r = Core.parseProductFront(lines, lines.map(function (l) { return l.text; }).join('\n'));
    eq(r.name, 'Handcreme'); eq(r.content, 100); eq(r.contentUnit, 'ml');
    var r2 = Core.parseProductFront([{ text: 'Eintopf', height: 62, y: 300, conf: 90 }, { text: 'Kichererbsen', height: 60, y: 200, conf: 90 }, { text: '400 g', height: 20, y: 500, conf: 90 }]);
    eq(r2.name, 'Kichererbsen Eintopf'); eq(r2.content, 400);
    eq(Core.findQuantity('100 mi ©').content, 100); eq(Core.findQuantity('100 mi ©').unit, 'ml'); eq(Core.findQuantity('Nährwerte je 100 g\nInhalt: 400 g').content, 400);
  });
  test('P2 Rückseite: kcal, MHD nur mit Stichwort, Kategorie aus Hinweisen bzw. BLS', function () {
    var food = 'Zutaten: Kichererbsen, Wasser, Salz\nNährwerte je 100 g\nBrennwert 420 kJ / 100 kcal\nMindestens haltbar bis: 12.08.2028\nInhalt 400 g';
    var r = Core.parseProductBack(food, '2026-12-21');
    eq(r.kcal.kcal100, 100); eq(r.kcal.basis, 'g'); eq(r.mhd, '2028-08-12'); eq(r.quantity.content, 400);
    eq(Core.parseProductBack('Charge 12.08.2028', '2026-12-21').mhd, null, 'Datum ohne Stichwort');
    eq(Core.parseProductBack('mindestens haltbar bis 01.01.2020', '2026-12-21').mhd, null, 'vergangen');
    eq(Core.guessCategory('INGREDIENTS: Aqua, Glycerin, Parfum', 'Handcreme', BLS.items), 'Hygiene');
    eq(Core.guessCategory('Alkaline LR6 AA 1,5 V', 'Batterien', BLS.items), 'Energie & Licht');
    eq(Core.guessCategory('Nährwerte je 100 g', 'Haferflocken', BLS.items), 'Getreide, Mehl & Reis');
    eq(Core.guessCategory('', 'Xyzabc', BLS.items), '');
  });

  /* ---------- Kassenbon ---------- */
  var BON = 'REWE Markt GmbH\nMusterstr. 1\nEUR\nH-MILCH 3,5%           1,19 B\nBUTTER DT.MARKEN       2,58 B\n  2 Stk x   1,29\nKARTOFFELN             1,62 B\n  0,812 kg x  1,99 EUR/kg\nTRAGETASCHE            0,20 A\nPFAND 0,25             0,25 A\nRABATT                -0,30 B\nSUMME                  5,54\nEC-Cash                5,54\nMWST 7% 4,94';
  test('Q1 Kassenbon zerlegen: Positionen, Mengen, Gewicht; Summe/Pfand/Rabatt ignoriert', function () {
    var l = Core.parseReceipt(BON);
    deepEq(l.map(function (x) { return x.key + '|' + x.qty + '|' + (x.qtyUnit || ''); }), ['H MILCH|1|', 'BUTTER DT MARKEN|2|', 'KARTOFFELN|0.812|kg', 'TRAGETASCHE|1|']);
    eq(l[1].price, 2.58);
  });
  test('Q2 Zuordnung: Vorschlag per Ähnlichkeit, gemerkte Zuordnung, gemerktes Ignorieren', function () {
    var ops = item('m', 'H-Milch 3,5 %', 1).concat(item('b', 'Butter', 1), item('n', 'Nudeln', 1));
    var st = Core.computeState(ops), l = Core.parseReceipt(BON);
    var m0 = Core.matchReceiptLine(l[0], st), m1 = Core.matchReceiptLine(l[1], st), m3 = Core.matchReceiptLine(l[3], st);
    eq(m0.status, 'suggest'); eq(m0.iid, 'm'); eq(m1.status, 'suggest'); eq(m1.iid, 'b'); eq(m3.status, 'unknown');
    ops = ops.concat([op('alias.set', { key: 'BUTTER DT MARKEN', iid: 'b' }), op('alias.set', { key: 'TRAGETASCHE', iid: null })]);
    st = Core.computeState(ops);
    eq(Core.matchReceiptLine(l[1], st).status, 'alias'); eq(Core.matchReceiptLine(l[3], st).status, 'ignore');
  });

  /* ---------- Strichcode ---------- */
  function withCheck(s) { var sum = 0; for (var i = 0; i < s.length; i++) sum += Number(s[s.length - 1 - i]) * (i % 2 === 0 ? 3 : 1); return s + ((10 - sum % 10) % 10); }
  function renderBarcode(code, scale, opts) { // 2D-Bild mit Kantenglättung, Rauschen, ungleichmäßiger Helligkeit
    opts = opts || {};
    var m = Barcode.encode(code), q = Math.round(14 * scale), w = Math.round(m.length * scale) + 2 * q, h = Math.round(w * 0.5), lum = new Uint8Array(w * h), seed = 7;
    for (var y = 0; y < h; y++) for (var x = 0; x < w; x++) {
      var dark = 0;
      for (var ss = 0; ss < 4; ss++) { var mod = Math.floor((x + ss / 4 - q) / scale); if (y > h * 0.1 && y < h * 0.9 && mod >= 0 && mod < m.length && m[mod]) dark++; }
      seed = (seed * 16807) % 2147483647;
      var light = 200 - (opts.gradient ? 90 * x / w : 0), v = light - (light - 40) * dark / 4 + ((seed / 2147483647) - 0.5) * (opts.noise || 0);
      lum[y * w + x] = Math.max(0, Math.min(255, v));
    }
    if (opts.rotate) { var r = new Uint8Array(w * h); for (y = 0; y < h; y++) for (x = 0; x < w; x++) r[x * h + (h - 1 - y)] = lum[y * w + x]; return { lum: r, w: h, h: w }; }
    return { lum: lum, w: w, h: h };
  }
  test('C1 Strichcode-Prüfziffer', function () {
    ok(Barcode.checkDigitOk('4006381333931')); ok(!Barcode.checkDigitOk('4006381333932')); ok(Barcode.checkDigitOk('96385074')); ok(Barcode.checkDigitOk('036000291452'));
  });
  test('C2 EAN-13/EAN-8 aus Bild erkannt (Maßstab, Rauschen, Verlauf, gedreht, kopfüber)', function () {
    var codes = [withCheck('400638133393'), withCheck('426012345678'), withCheck('001234567890'), withCheck('9638507')];
    var cases = [{ s: 3 }, { s: 4.4, noise: 50 }, { s: 3.5, gradient: true, noise: 20 }, { s: 3, rotate: true }, { s: 6, noise: 30 }];
    codes.forEach(function (c) {
      cases.forEach(function (o) {
        var img = renderBarcode(c, o.s, o);
        var r = Barcode.decode(img.lum, img.w, img.h);
        ok(r && r.code === c && r.hits >= 2, c + ' ' + JSON.stringify(o) + ' -> ' + JSON.stringify(r));
      });
      var img = renderBarcode(c, 3.2, {}), flipped = Uint8Array.from(img.lum).reverse(); // 180° gedreht
      eq((Barcode.decode(flipped, img.w, img.h) || {}).code, c, 'kopfüber');
    });
  });
  test('C3 Keine Fehlerkennung in Rauschen und Text-ähnlichen Mustern', function () {
    var seed = 3, n = 0;
    for (var t = 0; t < 40; t++) {
      var w = 640, h = 120, lum = new Uint8Array(w * h);
      for (var i = 0; i < lum.length; i++) { seed = (seed * 16807) % 2147483647; lum[i] = (t % 2) ? (seed % 256) : ((Math.floor(i % w / (2 + t % 7)) + (seed % 3)) % 2 ? 30 : 220); }
      if (Barcode.decode(lum, w, h)) n++;
    }
    eq(n, 0);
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
