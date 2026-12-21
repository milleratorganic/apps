/* Strichcode-Erkennung EAN-13 / EAN-8 / UPC-A ohne externe Bibliothek.
   Arbeitet auf Helligkeitswerten (Array 0..255, Breite × Höhe) – kein DOM, auch unter Node lauffähig. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Barcode = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  // Breiten (Module) der vier Elemente je Ziffer im L-Code (Leer, Strich, Leer, Strich)
  var L = [[3, 2, 1, 1], [2, 2, 2, 1], [2, 1, 2, 2], [1, 4, 1, 1], [1, 1, 3, 2], [1, 2, 3, 1], [1, 1, 1, 4], [1, 3, 1, 2], [1, 2, 1, 3], [3, 1, 1, 2]];
  var G = L.map(function (p) { return p.slice().reverse(); });
  var PARITY = ['LLLLLL', 'LLGLGG', 'LLGGLG', 'LLGGGL', 'LGLLGG', 'LGGLLG', 'LGGGLL', 'LGLGLG', 'LGLGGL', 'LGGLGL'];
  var MAX_ERR = 1.3;

  function checkDigitOk(code) {
    if (!/^\d{8}$|^\d{12,14}$/.test(code)) return false;
    var sum = 0, n = code.length;
    for (var i = 0; i < n - 1; i++) sum += Number(code[n - 2 - i]) * (i % 2 === 0 ? 3 : 1);
    return (10 - sum % 10) % 10 === Number(code[n - 1]);
  }

  function matchDigit(w, tables) {
    var s = w[0] + w[1] + w[2] + w[3], best = null;
    if (s <= 0) return null;
    for (var t = 0; t < tables.length; t++) {
      for (var d = 0; d < 10; d++) {
        var p = tables[t][d], e = 0;
        for (var k = 0; k < 4; k++) e += Math.abs(w[k] * 7 / s - p[k]);
        if (!best || e < best.err) best = { digit: d, table: t, err: e };
      }
    }
    return best && best.err <= MAX_ERR ? best : null;
  }

  function guardOk(runs, i, n, M) {
    for (var k = 0; k < n; k++) { var r = runs[i + k] / M; if (r < 0.35 || r > 2.2) return false; }
    return true;
  }

  // runs: Breiten, beginnend mit einem Strich (dunkel) an Index 0, abwechselnd hell/dunkel
  function tryDecodeAt(runs, i, kind) {
    var nRuns = kind === 13 ? 59 : 43, modules = kind === 13 ? 95 : 67, half = kind === 13 ? 6 : 4;
    if (i + nRuns > runs.length) return null;
    var W = 0; for (var k = 0; k < nRuns; k++) W += runs[i + k];
    var M = W / modules;
    if (!guardOk(runs, i, 3, M)) return null;
    if (runs[i - 1] < 4 * M) return null; // Ruhezone vor dem Code
    var digits = [], parity = '', j = i + 3, r;
    for (var d = 0; d < half; d++, j += 4) {
      r = matchDigit([runs[j], runs[j + 1], runs[j + 2], runs[j + 3]], kind === 13 ? [L, G] : [L]);
      if (!r) return null;
      digits.push(r.digit); parity += r.table === 0 ? 'L' : 'G';
    }
    if (!guardOk(runs, j, 5, M)) return null;
    j += 5;
    for (d = 0; d < half; d++, j += 4) {
      r = matchDigit([runs[j], runs[j + 1], runs[j + 2], runs[j + 3]], [L]);
      if (!r) return null;
      digits.push(r.digit);
    }
    if (!guardOk(runs, j, 3, M)) return null;
    if (j + 3 < runs.length && runs[j + 3] < 3 * M) return null; // Ruhezone danach
    var code;
    if (kind === 13) {
      var first = PARITY.indexOf(parity);
      if (first < 0) return null;
      code = first + digits.join('');
    } else code = digits.join('');
    return checkDigitOk(code) ? code : null;
  }

  // Schwellwerte je Pixel: 0 = global (Perzentile), 1 = gleitender Mittelwert
  function threshold(line, mode) {
    var n = line.length, thr = new Float32Array(n), i;
    var sorted = Array.prototype.slice.call(line).sort(function (a, b) { return a - b; });
    var lo = sorted[Math.floor(n * 0.05)], hi = sorted[Math.floor(n * 0.95)];
    if (hi - lo < 30) return null;
    if (mode === 0) { thr.fill((lo + hi) / 2); return thr; }
    var win = Math.max(10, Math.round(n / 10)), pre = new Float64Array(n + 1);
    for (i = 0; i < n; i++) pre[i + 1] = pre[i] + line[i];
    for (i = 0; i < n; i++) {
      var a = Math.max(0, i - win), b = Math.min(n, i + win + 1);
      thr[i] = (pre[b] - pre[a]) / (b - a);
    }
    return thr;
  }

  // Läufe mit Subpixel-Kanten; Index 0 = Ruhezone vor dem ersten Strich, danach abwechselnd Strich/Lücke
  function runsOf(line, thr) {
    var n = line.length, edges = [], prevDark = line[0] < thr[0];
    for (var i = 1; i < n; i++) {
      var dark = line[i] < thr[i];
      if (dark !== prevDark) {
        var t0 = line[i - 1] - thr[i - 1], t1 = line[i] - thr[i];
        var f = t0 === t1 ? 0.5 : t0 / (t0 - t1);
        edges.push({ pos: i - 1 + Math.max(0, Math.min(1, f)), dark: dark });
        prevDark = dark;
      }
    }
    var k = 0; while (k < edges.length && !edges[k].dark) k++;
    if (k >= edges.length) return [];
    var runs = [edges[k].pos]; // Ruhezone
    for (var j = k + 1; j < edges.length; j++) runs.push(edges[j].pos - edges[j - 1].pos);
    runs.push(n - edges[edges.length - 1].pos);
    return runs;
  }

  function scanLine(line) {
    for (var dir = 0; dir < 2; dir++) {
      var l = dir === 0 ? line : Float32Array.from(line).reverse();
      for (var mode = 0; mode < 2; mode++) {
        var thr = threshold(l, mode);
        if (!thr) return null;
        var runs = runsOf(l, thr);
        for (var i = 1; i < runs.length; i += 2) {
          var c = tryDecodeAt(runs, i, 13) || tryDecodeAt(runs, i, 8);
          if (c) return c;
        }
      }
    }
    return null;
  }

  /* lum: Helligkeit je Pixel (Länge w*h). Liefert { code, hits } oder null. */
  function decode(lum, w, h, opts) {
    opts = opts || {};
    var lines = opts.lines || 24, counts = {}, best = null, y, x, k, line;
    for (k = 0; k < lines; k++) { // Zeilen
      y = Math.round(h * (0.15 + 0.7 * k / (lines - 1)));
      line = new Float32Array(w);
      var y0 = Math.max(0, y - 1), y2 = Math.min(h - 1, y + 1); // 3 Zeilen mitteln: weniger Rauschen, keine Unschärfe quer
      for (x = 0; x < w; x++) line[x] = (lum[y0 * w + x] + lum[y * w + x] + lum[y2 * w + x]) / 3;
      add(scanLine(line));
    }
    if (!best || best.hits < 2) {
      for (k = 0; k < lines; k++) { // Spalten (gedrehter Code)
        x = Math.round(w * (0.15 + 0.7 * k / (lines - 1)));
        line = new Float32Array(h);
        var x0 = Math.max(0, x - 1), x2 = Math.min(w - 1, x + 1);
        for (y = 0; y < h; y++) line[y] = (lum[y * w + x0] + lum[y * w + x] + lum[y * w + x2]) / 3;
        add(scanLine(line));
      }
    }
    return best;
    function add(c) {
      if (!c) return;
      counts[c] = (counts[c] || 0) + 1;
      if (!best || counts[c] > best.hits) best = { code: c, hits: counts[c] };
    }
  }

  function rgbaToLum(data, w, h) {
    var out = new Uint8Array(w * h);
    for (var i = 0, j = 0; i < out.length; i++, j += 4) out[i] = (data[j] * 77 + data[j + 1] * 150 + data[j + 2] * 29) >> 8;
    return out;
  }

  /* Hilfsfunktion für Tests: Modulfolge (1 = Strich) für einen gültigen Code */
  function encode(code) {
    if (!checkDigitOk(code) || (code.length !== 13 && code.length !== 8)) throw new Error('ungültiger Code');
    var m = [], d = code.split('').map(Number);
    function put(widths, startDark) { var c = startDark ? 1 : 0; widths.forEach(function (wd) { for (var i = 0; i < wd; i++) m.push(c); c ^= 1; }); }
    var left = code.length === 13 ? d.slice(1, 7) : d.slice(0, 4), right = code.length === 13 ? d.slice(7) : d.slice(4);
    var par = code.length === 13 ? PARITY[d[0]] : 'LLLL';
    put([1, 1, 1], true);
    left.forEach(function (x, i) { put(par[i] === 'L' ? L[x] : G[x], false); });
    put([1, 1, 1, 1, 1], false);
    right.forEach(function (x) { put(L[x], true); });
    put([1, 1, 1], true);
    return m;
  }

  return { decode: decode, scanLine: scanLine, rgbaToLum: rgbaToLum, checkDigitOk: checkDigitOk, encode: encode };
});
