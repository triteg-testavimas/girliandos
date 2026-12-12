/* Girliandos – protokolų branduolys (be DOM, kad būtų galima testuoti Node'e).
 * iDeal LED protokolas perkeltas iš github.com/8none1/idealLED (MIT),
 * MR Star (Findn) – iš github.com/hirotasoshu/ha-findn-led-ble (MIT).
 */
(function (root) {
  'use strict';

  // ------------------------------------------------------------------ AES-128
  const AES = (() => {
    const sbox = new Uint8Array(256), inv = new Uint8Array(256);
    const rotl = (x, s) => ((x << s) | (x >> (8 - s))) & 0xff;
    let p = 1, q = 1;
    do {
      p = (p ^ ((p << 1) & 0xff) ^ (p & 0x80 ? 0x1b : 0)) & 0xff;
      q ^= q << 1; q ^= q << 2; q ^= q << 4; q &= 0xff;
      if (q & 0x80) q ^= 0x09;
      const x = q ^ rotl(q, 1) ^ rotl(q, 2) ^ rotl(q, 3) ^ rotl(q, 4);
      sbox[p] = (x ^ 0x63) & 0xff;
    } while (p !== 1);
    sbox[0] = 0x63;
    for (let i = 0; i < 256; i++) inv[sbox[i]] = i;
    const xt = a => ((a << 1) ^ (a & 0x80 ? 0x1b : 0)) & 0xff;
    const mul = (a, b) => { let r = 0; while (b) { if (b & 1) r ^= a; a = xt(a); b >>= 1; } return r; };
    const RCON = [0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40, 0x80, 0x1b, 0x36];

    function expand(key) {
      const w = new Uint8Array(176);
      w.set(key);
      for (let i = 4; i < 44; i++) {
        let t = w.slice((i - 1) * 4, i * 4);
        if (i % 4 === 0) {
          t = Uint8Array.of(sbox[t[1]], sbox[t[2]], sbox[t[3]], sbox[t[0]]);
          t[0] ^= RCON[i / 4 - 1];
        }
        for (let j = 0; j < 4; j++) w[i * 4 + j] = w[(i - 4) * 4 + j] ^ t[j];
      }
      return w;
    }
    const addKey = (s, w, r) => { for (let i = 0; i < 16; i++) s[i] ^= w[r * 16 + i]; };
    function shift(s, invDir) {
      const t = s.slice();
      for (let r = 1; r < 4; r++)
        for (let c = 0; c < 4; c++)
          s[r + 4 * c] = t[r + 4 * ((c + (invDir ? 4 - r : r)) % 4)];
    }
    function mix(s, invDir) {
      const m = invDir ? [14, 11, 13, 9] : [2, 3, 1, 1];
      for (let c = 0; c < 4; c++) {
        const a = s.slice(4 * c, 4 * c + 4);
        for (let r = 0; r < 4; r++)
          s[4 * c + r] = mul(a[0], m[(4 - r) % 4]) ^ mul(a[1], m[(5 - r) % 4]) ^
                         mul(a[2], m[(6 - r) % 4]) ^ mul(a[3], m[(7 - r) % 4]);
      }
    }
    function encryptBlock(key, block) {
      const w = expand(key), s = Uint8Array.from(block);
      addKey(s, w, 0);
      for (let r = 1; r <= 10; r++) {
        for (let i = 0; i < 16; i++) s[i] = sbox[s[i]];
        shift(s, false);
        if (r !== 10) mix(s, false);
        addKey(s, w, r);
      }
      return s;
    }
    function decryptBlock(key, block) {
      const w = expand(key), s = Uint8Array.from(block);
      addKey(s, w, 10);
      for (let r = 9; r >= 0; r--) {
        shift(s, true);
        for (let i = 0; i < 16; i++) s[i] = inv[s[i]];
        addKey(s, w, r);
        if (r !== 0) mix(s, true);
      }
      return s;
    }
    const ecb = fn => (key, data) => {
      const out = new Uint8Array(data.length);
      for (let i = 0; i < data.length; i += 16) out.set(fn(key, data.slice(i, i + 16)), i);
      return out;
    };
    return { encrypt: ecb(encryptBlock), decrypt: ecb(decryptBlock) };
  })();

  // ------------------------------------------------------------------ pagalbinės
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const hex = b => Array.from(b, x => x.toString(16).padStart(2, '0')).join(' ');
  const ascii = b => Array.from(b, x => (x >= 32 && x < 127 ? String.fromCharCode(x) : '.')).join('');
  const enc = s => Array.from(s, c => c.charCodeAt(0));
  function parseHex(str) {
    const clean = str.replace(/0x/gi, '').replace(/[^0-9a-f]/gi, '');
    if (clean.length % 2) throw new Error('Nelyginis hex simbolių skaičius');
    const out = new Uint8Array(clean.length / 2);
    for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.substr(i * 2, 2), 16);
    return out;
  }
  function hexToRgb(h) {
    if (Array.isArray(h)) return h.map(x => clamp(Math.round(x), 0, 255));
    const m = /^#?([0-9a-f]{6})$/i.exec(String(h).trim());
    if (!m) throw new Error('Netinkama spalva: ' + h);
    const n = parseInt(m[1], 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }
  const rgbToHex = c => '#' + c.map(x => clamp(Math.round(x), 0, 255).toString(16).padStart(2, '0')).join('');
  function rgbToHs([r, g, b]) {
    r /= 255; g /= 255; b /= 255;
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
    let h = 0;
    if (d) {
      if (mx === r) h = ((g - b) / d) % 6; else if (mx === g) h = (b - r) / d + 2; else h = (r - g) / d + 4;
      h *= 60; if (h < 0) h += 360;
    }
    return [h, mx ? (d / mx) * 100 : 0];
  }
  function hsvToRgb(h, s, v) {
    h = ((h % 360) + 360) % 360 / 60; s = clamp(s, 0, 1); v = clamp(v, 0, 1);
    const i = Math.floor(h), f = h - i, p = v * (1 - s), q = v * (1 - s * f), t = v * (1 - s * (1 - f));
    const m = [[v, t, p], [q, v, p], [p, v, t], [p, q, v], [t, p, v], [v, p, q]][i % 6];
    return m.map(x => Math.round(x * 255));
  }
  const mixRgb = (a, b, t) => a.map((x, i) => Math.round(x + (b[i] - x) * t));

  // ------------------------------------------------------------------ iDeal LED
  const IDEAL = {
    SERVICE: '0000fff0-0000-1000-8000-00805f9b34fb',
    WRITE: 'd44bc439-abfd-45a2-b575-925416129600',
    DATA: 'd44bc439-abfd-45a2-b575-92541612960a',
    NOTIFY: 'd44bc439-abfd-45a2-b575-925416129601',
    KEY: Uint8Array.of(0x34, 0x52, 0x2A, 0x5B, 0x7A, 0x6E, 0x49, 0x2C, 0x08, 0x09, 0x0A, 0x9D, 0x8D, 0x2A, 0x23, 0xF8),
    COMMAND_LOOKUP: {
      TYPE1: ['R002-11', 'R002-15', 'R003-01', 'R004-01', 'R005-03'],
      TYPE2: ['R011-04', 'R012-01', 'R002-4'],
    },
    FIRMWARE_OVERRIDE: { 'TR2503R004-01': 'TYPE2' },
    ADVERT_COMPANY: 0x5254,
    ADVERT_TYPES: { 0x0d: 'TYPE1', 0x0e: 'TYPE1', 0x18: 'TYPE1', 0x19: 'TYPE1', 0x1a: 'TYPE1', 0x1b: 'TYPE1', 0x1c: 'TYPE1', 0x10: 'TYPE2', 0x11: 'TYPE2' },
    TYPE1_GRIDS: { 0x0d: [20, 20], 0x0e: [20, 20], 0x18: [16, 16], 0x19: [32, 16], 0x1a: [48, 16], 0x1b: [64, 16], 0x1c: [20, 20] },
    EFFECTS: {
      TYPE1: [1, 2, 3, 4, 5, 6, 7, 8, 10, 11, 12].map((id, i) => ({ name: 'Efektas ' + (i + 1), id })),
      TYPE2: [1, 2, 3, 4, 5, 6, 7, 8, 9, 0].map((id, i) => ({ name: 'Efektas ' + (i + 1), id })),
    },
    STYLES_TYPE2: Array.from({ length: 10 }, (_, i) => ({ name: 'Stilius ' + (i + 1), id: i })),
    PALETTE_TYPE1: [[255, 0, 0], [255, 128, 0], [255, 255, 0], [0, 255, 0], [0, 255, 255], [0, 0, 255], [128, 0, 255]],
    PALETTE_TYPE2: [[255, 0, 0], [255, 162, 0], [255, 255, 0], [0, 255, 0], [0, 0, 255], [255, 0, 255], [255, 255, 255]],
    MOTIONS: {
      TYPE1: { still: 1, blink: 2, move_left: 3, move_right: 4, move_up: 5, move_down: 6 },
      TYPE2: { still: 2, breathe: 1, flash: 0 },
    },
    MOTION_LT: { still: 'Ramus', blink: 'Mirksi', move_left: 'Juda kairėn', move_right: 'Juda dešinėn', move_up: 'Kyla aukštyn', move_down: 'Leidžiasi žemyn', breathe: 'Kvėpuoja', flash: 'Žybsi' },
    TYPE2_MAX_LEDS: 400,
  };

  /** 16 baitų komanda: ilgio baitas, ASCII pavadinimas, argumentai, nuliai. */
  function named(name, args = [], length) {
    const body = [...enc(name), ...args];
    const out = new Uint8Array(16);
    out[0] = length === undefined ? body.length : length;
    out.set(body, 1);
    return out;
  }
  const fixed = h => { const b = parseHex(h); const o = new Uint8Array(16); o.set(b); return o; };

  const IdealPackets = {
    type1On: () => fixed('06 4C 45 44 4F 4E'),
    type1Off: () => fixed('06 4C 45 44 4F 46 46'),
    type2On: () => fixed('05 54 55 52 4E 01'),
    type2Off: () => fixed('05 54 55 52 4E 00'),
    /** TYPE1 COLO: baitų tvarka G(5) R(6) B(7). */
    type1Colour([r, g, b]) { const p = fixed('07 43 4F 4C 4F 00 FF 00'); p[6] = r; p[5] = g; p[7] = b; return p; },
    type1Light: pct => { const p = fixed('06 4C 49 47 48 54 64'); p[6] = clamp(Math.round(pct), 1, 100); return p; },
    type1Speed: spd => { const p = fixed('06 53 50 45 45 44 32'); p[6] = clamp(Math.round(spd), 0, 100); return p; },
    /** TYPE1 EFF kadrai su paletės spalvomis (po 3 kadre). */
    type1EffFrames(effectId, palette = IDEAL.PALETTE_TYPE1) {
      const frames = [];
      for (let i = 0, idx = 0; i < palette.length; i += 3, idx++) {
        const cols = palette.slice(i, i + 3), p = new Uint8Array(16);
        p.set([0x0e, ...enc('EFF')]);
        p[4] = effectId; p[5] = palette.length; p[6] = (idx << 4) | cols.length;
        cols.forEach((c, n) => p.set(c, 7 + n * 3));
        frames.push(p);
      }
      return frames;
    },
    /** TYPE2 SGLS: stilius, dvi spalvos (padaugintos iš ryškumo %), greitis, ryškumas %. */
    type2Sgls(style, c1, c2, pct, speed) {
      pct = clamp(Math.round(pct), 5, 100);
      const p = fixed('0F 53 47 4C 53 00 00 64 32 00 00 00 00 00 00 64');
      p[5] = style; p[6] = 0; p[7] = 100; p[8] = clamp(Math.round(speed), 0, 100);
      p.set(c1.map(c => Math.trunc(c * pct / 100)), 9);
      p.set(c2.map(c => Math.trunc(c * pct / 100)), 12);
      p[15] = pct;
      return p;
    },
    type2Mult(effectId, pct, speed, nColours) {
      pct = clamp(Math.round(pct), 5, 100);
      const p = fixed('0A 4D 55 4C 54 01 00 64 32 07 64');
      p[5] = effectId; p[6] = 0; p[7] = 100; p[8] = clamp(Math.round(speed), 0, 100); p[9] = nColours; p[10] = pct;
      return p;
    },
    /** Spalvų sąrašo / paveikslo kadrai kanalui ...960a: [n+1][index][duomenys], užpildyta nuliais. */
    uploadFrames(data, big) {
      const chunk = big ? 96 : 18, frames = [];
      for (let i = 0, idx = 0; i < data.length; i += chunk, idx++) {
        const part = data.slice(i, i + chunk), f = new Uint8Array(chunk + 2);
        f[0] = part.length + 1; f[1] = idx & 0xff; f.set(part, 2);
        frames.push(f);
      }
      return frames;
    },
    // --- piešimas TYPE2
    den: () => named('DEN', [0]),
    dstop: (keep = true) => named('DSTOP', [keep ? 1 : 0], 5),
    dood(led, rgb, pct, motionName, speed) {
      const pos = led - 1;
      const lit = rgb && (rgb[0] || rgb[1] || rgb[2]);
      const sc = clamp(pct, 1, 100) / 100;
      const [r, g, b] = lit ? rgb.map(c => Math.trunc(c * sc)) : [0, 0, 0];
      const light = lit ? clamp(Math.round(pct), 1, 100) : 100;
      const [mode, spd] = type2ModeSpeed(lit ? motionName : 'still', speed);
      return named('DOOD', [1, (pos >> 8) & 255, pos & 255, mode, spd, r, g, b, light]);
    },
    doot: n => named('DOOT', [n & 255], 4),
    dootcp: () => named('DOOTCP'),
    dtartcy: () => named('DTARTCY', [1]),
    /** Visas paveikslas kaip „bėgimai“: cnt_hi cnt_lo R G B mode speed. */
    type2Runs(pixels, count, pct, speed) {
      const sc = clamp(pct, 1, 100) / 100, runs = [];
      for (let led = 1; led <= count; led++) {
        const px = pixels[led];
        const lit = px && (px.c[0] || px.c[1] || px.c[2]);
        const rgb = lit ? px.c.map(c => Math.trunc(c * sc)) : [0, 0, 0];
        const key = [...rgb, ...type2ModeSpeed(lit ? (px.m || 'still') : 'still', speed)];
        const last = runs[runs.length - 1];
        if (last && last[1].every((v, i) => v === key[i]) && last[0] < 0xffff) last[0]++;
        else runs.push([1, key]);
      }
      return runs.map(([n, k]) => Uint8Array.of((n >> 8) & 255, n & 255, ...k));
    },
    type2BulkFrames(runs, big) {
      const per = big ? 14 : 2, size = per * 7, frames = [];
      for (let i = 0, idx = 0; i < runs.length; i += per, idx++) {
        const data = runs.slice(i, i + per).reduce((a, r) => [...a, ...r], []);
        const f = new Uint8Array(size + 2);
        f[0] = data.length + 1; f[1] = idx & 255; f.set(data, 2);
        frames.push(f);
      }
      return frames;
    },
    // --- piešimas TYPE1
    type1FrameData(pixels, cols, rows) {
      const out = new Uint8Array(cols * rows * 3);
      for (let led = 1; led <= cols * rows; led++) {
        const c = (pixels[led] && pixels[led].c) || [0, 0, 0];
        out.set([c[1], c[0], c[2]], (led - 1) * 3);
      }
      return out;
    },
    dats: len => named('DATS', [1, (len >> 8) & 255, len & 255]),
    datcp: () => named('DATCP'),
    mode: m => named('MODE', [IDEAL.MOTIONS.TYPE1[m] || 1]),
  };
  function type2ModeSpeed(name, speed) {
    const mode = IDEAL.MOTIONS.TYPE2[name] ?? 2;
    return mode === 2 ? [2, 100] : [mode, clamp(Math.round(speed), 1, 100)];
  }

  /** Komandų rinkinys iš programinės įrangos eilutės (kaip integracijoje). */
  function idealTypeFromFirmware(fw) {
    if (!fw) return null;
    for (const [pre, t] of Object.entries(IDEAL.FIRMWARE_OVERRIDE)) if (fw.startsWith(pre)) return t;
    const a = fw.indexOf('R'), b = fw.indexOf('R', a + 1);
    if (b < 0) return null;
    const model = fw.slice(b);
    for (const [t, list] of Object.entries(IDEAL.COMMAND_LOOKUP)) if (list.includes(model)) return t;
    return null;
  }
  /** Reklaminių duomenų (company 0x5254) analizė. data – baitai po company id. */
  function parseIdealAdvert(data) {
    if (!data || data.length < 3 || data[0] !== 0x00 || data[1] !== 0x61) return null;
    const info = { deviceType: data[2] };
    if (data.length >= 12 && data[6] >= 1) {
      info.ledCount = (data[8] << 8) | data[9];
      info.segmentLeds = (data[10] << 8) | data[11];
    }
    return info;
  }

  /**
   * iDeal LED tvarkyklė. io = { writeCmd(Uint8Array), writeData(Uint8Array) }.
   * Pranešimus (iššifruotus) paduoti per onNotify().
   */
  class IdealDriver {
    constructor(io, cfg) {
      this.io = io; this.cfg = cfg; this.waiters = []; this.log = () => {};
      this.isOn = null; this.lastPictureStale = true; this.bulkFailures = 0;
    }
    get type() { return this.cfg.type || 'TYPE2'; }
    get big() { return !!this.cfg.bigMtu; }
    async cmd(plain) { await this.io.writeCmd(AES.encrypt(IDEAL.KEY, plain)); }
    async data(bytes) { await this.io.writeData(bytes); }
    onNotify(raw) {
      const d = AES.decrypt(IDEAL.KEY, raw.slice(0, 16));
      this.log('← ' + ascii(d.slice(1, 1 + Math.min(d[0] || 15, 15))), d);
      for (const w of [...this.waiters]) if (w.test(d)) { w.done(true); }
      return d;
    }
    expect(test, timeout = 1000) {
      let w;
      const pr = new Promise(res => {
        w = { test, done: v => { clearTimeout(w.t); this.waiters = this.waiters.filter(x => x !== w); res(v); } };
        w.t = setTimeout(() => w.done(false), timeout);
      });
      this.waiters.push(w);
      w.promise = pr;
      return w;
    }
    static ackIs(name) { const n = enc(name); return d => d[0] === n.length && n.every((c, i) => d[1 + i] === c); }
    static ackNamed(name) { const n = enc(name); return d => n.every((c, i) => d[1 + i] === c); }
    static isError(d) { return ascii(d.slice(1, 6)) === 'ERROR'; }

    async on() { await this.cmd(this.type === 'TYPE1' ? IdealPackets.type1On() : IdealPackets.type2On()); this.isOn = true; }
    async off() { await this.cmd(this.type === 'TYPE1' ? IdealPackets.type1Off() : IdealPackets.type2Off()); this.isOn = false; }
    async colour(rgb, pct, speed = 50) {
      this.lastPictureStale = true;
      if (this.type === 'TYPE1') {
        await this.cmd(IdealPackets.type1Colour(rgb));
        await this.cmd(IdealPackets.type1Light(pct));
      } else {
        await this.cmd(IdealPackets.type2Sgls(0, rgb, rgb, pct, speed));
      }
    }
    async brightness(pct) {
      if (this.type === 'TYPE1') await this.cmd(IdealPackets.type1Light(pct));
    }
    async style(id, c1, c2, pct, speed) {
      this.lastPictureStale = true;
      await this.cmd(IdealPackets.type2Sgls(id, c1, c2, pct, speed));
    }
    async effect(id, pct, speed) {
      this.lastPictureStale = true;
      if (this.type === 'TYPE1') {
        for (const f of IdealPackets.type1EffFrames(id)) {
          const w = this.expect(d => ascii(d.slice(1, 4)) === 'EFF' && ascii(d.slice(5, 7)) === 'OK');
          await this.cmd(f); await w.promise;
        }
        await sleep(60); await this.cmd(IdealPackets.type1Light(pct));
        await sleep(60); await this.cmd(IdealPackets.type1Speed(speed));
      } else {
        const p = clamp(Math.round(pct), 5, 100);
        const ack = this.expect(IdealDriver.ackIs('MULTOK'));
        await this.cmd(IdealPackets.type2Mult(id, p, speed, IDEAL.PALETTE_TYPE2.length));
        await ack.promise;
        const data = IDEAL.PALETTE_TYPE2.flatMap(c => c.map(x => Math.trunc(x * p / 100)));
        const frames = IdealPackets.uploadFrames(Uint8Array.from(data), this.big);
        for (let i = 0; i < frames.length; i++) {
          let finished = false;
          const done = this.expect(IdealDriver.ackIs('MULTCPOK'), 1000);
          done.promise.then(v => { finished = v; });
          const w = this.expect(d => IdealDriver.ackIs('MULTREOK')(d) || IdealDriver.ackIs('MULTCPOK')(d));
          await this.data(frames[i]); await w.promise;
          await sleep(0);
          if (finished) break;
          if (i === frames.length - 1) done.done(false);
        }
      }
    }
    /** pixels: {led: {c:[r,g,b], m:'still'}} ; opts {motion, speed, brightness} */
    async paint(pixels, opts) {
      const pct = clamp(opts.brightness ?? 100, 1, 100), speed = opts.speed ?? 50;
      if (this.isOn !== true) await this.on();
      if (this.type === 'TYPE1') {
        const cols = this.cfg.cols || 20, rows = this.cfg.rows || 20;
        const data = IdealPackets.type1FrameData(pixels, cols, rows);
        const frames = IdealPackets.uploadFrames(data, this.big);
        const start = this.expect(IdealDriver.ackNamed('DATSOK'));
        await this.cmd(IdealPackets.dats(data.length));
        if (!(await start.promise)) throw new Error('Girlianda neatsakė į DATS');
        for (let i = 0; i < frames.length; i++) {
          let err = false;
          const w = this.expect(d => (IdealDriver.isError(d) && (err = true)) || IdealDriver.ackNamed('REOK')(d));
          await this.data(frames[i]);
          if (!(await w.promise)) throw new Error(`Nėra REOK po kadro ${i + 1}/${frames.length}`);
          if (err) throw new Error('Girlianda atsakė ERROR');
        }
        const done = this.expect(d => IdealDriver.isError(d) || IdealDriver.ackNamed('DATCPOK')(d));
        await this.cmd(IdealPackets.datcp());
        if (!(await done.promise)) throw new Error('Nėra DATCPOK');
        await sleep(50); await this.cmd(IdealPackets.mode(opts.motion || 'still'));
        await sleep(50); await this.cmd(IdealPackets.type1Speed(speed));
        await sleep(50); await this.cmd(IdealPackets.type1Light(pct));
      } else {
        const count = clamp(this.cfg.ledCount || 100, 1, IDEAL.TYPE2_MAX_LEDS);
        if (this.bulkFailures < 2) {
          const frames = IdealPackets.type2BulkFrames(IdealPackets.type2Runs(pixels, count, pct, speed), this.big);
          const start = this.expect(IdealDriver.ackNamed('DOOTOK'));
          await this.cmd(IdealPackets.doot(frames.length));
          if (await start.promise) {
            for (let i = 0; i < frames.length; i++) {
              let err = false;
              const w = this.expect(d => (IdealDriver.isError(d) && (err = true)) || IdealDriver.ackNamed('DOOTREOK')(d));
              await this.data(frames[i]);
              if (!(await w.promise) || err) { this.bulkFailures++; throw new Error(`Nėra DOOTREOK po kadro ${i + 1}/${frames.length}`); }
            }
            const done = this.expect(d => IdealDriver.isError(d) || IdealDriver.ackNamed('DOOTCPOK')(d));
            await this.cmd(IdealPackets.dootcp());
            if (!(await done.promise)) { this.bulkFailures++; throw new Error('Nėra DOOTCPOK'); }
            await this.cmd(IdealPackets.dtartcy());
            this.bulkFailures = 0; this.lastPictureStale = false;
            return;
          }
          this.bulkFailures++;
        }
        // Atsarginis kelias: kiekvienas diodas atskirai (DEN, DOOD..., DSTOP)
        await this.cmd(IdealPackets.den());
        let acked = true;
        for (let led = 1; led <= count; led++) {
          const px = pixels[led];
          const pkt = IdealPackets.dood(led, px && px.c, pct, px && px.m, speed);
          if (acked) {
            const w = this.expect(IdealDriver.ackIs('DOODOK'), 500);
            await this.cmd(pkt);
            if (!(await w.promise)) acked = false;
          } else { await this.cmd(pkt); await sleep(60); }
        }
        await this.cmd(IdealPackets.dstop(true));
        this.lastPictureStale = false;
      }
    }
    effectList() { return IDEAL.EFFECTS[this.type]; }
    motionNames() { return Object.keys(IDEAL.MOTIONS[this.type]); }
    ledCount() { return this.type === 'TYPE1' ? (this.cfg.cols || 20) * (this.cfg.rows || 20) : clamp(this.cfg.ledCount || 100, 1, 400); }
  }

  // ------------------------------------------------------------------ MR Star (Findn)
  const MRSTAR = {
    SERVICE: '0000fff0-0000-1000-8000-00805f9b34fb',
    WRITE: '0000fff3-0000-1000-8000-00805f9b34fb',
    EFFECTS: [
      ['Automatic loop', 0x01], ['Symphony', 0x02], ['Colorful energy', 0x03], ['Colorful jumps', 0x04],
      ['7 colors stobe', 0x07], ['7 colors gradient', 0x0A], ['Colorful fluttering', 0x1A],
      ['Red-green-blue fluttering', 0x1B], ['Colorful brushing', 0x1D], ['Red-green-blue color brushing', 0x1E],
      ['Yellow-cyan-purple color brushing', 0x1F], ['Colorful brush color brush closed-pull', 0x20],
      ['White opening-closing', 0x2C], ['Puprle opening-closing', 0x2B], ['Cyan opening-closing', 0x2A],
      ['Yellow opening-closing', 0x29], ['Blue opening-closing', 0x28], ['Green opening-closing', 0x27],
      ['Red opening-closing', 0x26], ['Yellow-cyan-purple opening-closing', 0x25],
      ['Red-green-blue opening-closing', 0x24], ['7 colors opening-closing', 0x23],
      ['7 colors light-dark transition', 0x2D], ['Blue-red-green light-dark transition', 0x2E],
      ['Violent-green-yellow light-dark transition', 0x2F], ['6 colors light-dark transition red', 0x30],
      ['6 colors light-dark transition green', 0x31], ['6 colors light-dark transition blue', 0x32],
      ['6 colors light-dark transition cyan', 0x33], ['6 colors light-dark transition yellow', 0x34],
      ['6 colors light-dark transition purple', 0x35], ['6 colors light-dark transition white', 0x36],
      ['Blue-purple running water', 0x3E], ['Yellow-cyan running water', 0x3D], ['Yellow-blue running water', 0x3C],
      ['Green-blue running water', 0x3B], ['Red-green running water', 0x3A], ['Purple-green-yellow running water', 0x39],
      ['Blue-green-red running water', 0x38], ['7 colors flowing water', 0x37], ['7 colors tailing', 0x4C],
      ['Red tailing', 0x4D], ['Green tailing', 0x4E], ['Blue tailing', 0x4F], ['Yellow tailing', 0x50],
      ['Cyan tailing', 0x51], ['Purple tailing', 0x52], ['White tailing', 0x53], ['7 colors running', 0x5B],
      ['Blue-green-red running', 0x5C], ['Purple-cyan-yellow running', 0x5D], ['White running', 0x5A],
      ['Purple running', 0x59], ['Cyan running', 0x58], ['Yellow running', 0x57], ['Blue running', 0x56],
      ['Green running', 0x55], ['Red running', 0x54],
    ].map(([name, id]) => ({ name, id })),
  };
  const MrStarPackets = {
    on: () => Uint8Array.of(0xBC, 0x01, 0x01, 0x01, 0x55),
    off: () => Uint8Array.of(0xBC, 0x01, 0x01, 0x00, 0x55),
    /** pct 1–100 → 100–1000 (kaip HA brightness_to_value). */
    brightness(pct) {
      const v = Math.round(100 + (clamp(pct, 1, 100) - 1) * 900 / 99);
      return Uint8Array.of(0xBC, 0x05, 0x06, v >> 8, v & 255, 0, 0, 0, 0, 0x55);
    },
    hs(h, s) {
      const hue = Math.round(h) % 360, sat = Math.round(clamp(s, 0, 100) * 10);
      return Uint8Array.of(0xBC, 0x04, 0x06, hue >> 8, hue & 255, sat >> 8, sat & 255, 0, 0, 0x55);
    },
    effect(id, forward = true) {
      return [Uint8Array.of(0xBC, 0x06, 0x02, 0x00, id, 0x55), Uint8Array.of(0xBC, 0x07, 0x01, forward ? 1 : 0, 0x55)];
    },
  };
  class MrStarDriver {
    constructor(io, cfg) { this.io = io; this.cfg = cfg; this.log = () => {}; this.isOn = null; }
    async send(...pkts) { for (const p of pkts) { await this.io.writeCmd(p); await sleep(100); } }
    async on() { await this.send(MrStarPackets.on()); this.isOn = true; }
    async off() { await this.send(MrStarPackets.off()); this.isOn = false; }
    async colour(rgb, pct) { const [h, s] = rgbToHs(rgb); await this.send(MrStarPackets.hs(h, s), MrStarPackets.brightness(pct)); }
    async brightness(pct) { await this.send(MrStarPackets.brightness(pct)); }
    async effect(id, pct, speed, forward = true) { await this.send(...MrStarPackets.effect(id, forward), MrStarPackets.brightness(pct)); }
    async paint(pixels, opts) {
      // Kol MR Star diodų protokolas nežinomas – rodoma vyraujanti paveikslo spalva.
      const lit = Object.values(pixels).filter(p => p && (p.c[0] || p.c[1] || p.c[2]));
      if (!lit.length) return this.off();
      const avg = [0, 1, 2].map(i => lit.reduce((a, p) => a + p.c[i], 0) / lit.length);
      if (this.isOn !== true) await this.on();
      await this.colour(avg, opts.brightness ?? 100);
    }
    onNotify(raw) { this.log('← ' + hex(raw), raw); }
    effectList() { return MRSTAR.EFFECTS; }
    motionNames() { return []; }
    ledCount() { return this.cfg.ledCount || 100; }
  }

  // ------------------------------------------------------------------ piešinių generatoriai
  function parseLeds(spec, count) {
    if (spec == null || spec === '' || spec === 'all') return Array.from({ length: count }, (_, i) => i + 1);
    const out = new Set();
    for (const part of String(spec).split(',')) {
      const m = /^\s*(\d+)\s*(?:-\s*(\d+)\s*)?$/.exec(part);
      if (!m) continue;
      let a = +m[1], b = +(m[2] || m[1]); if (a > b) [a, b] = [b, a];
      for (let i = Math.max(1, a); i <= Math.min(count, b); i++) out.add(i);
    }
    return [...out].sort((x, y) => x - y);
  }
  /**
   * layout: {count, cols?, rows?} – TYPE1 tinklelis numeruojamas stulpeliais (eil. 0 viršuje).
   * Grąžina {led: {c:[r,g,b], m}}.
   */
  function renderLayers(layers, layout, base = {}, rand = Math.random) {
    const px = {}; for (const k in base) px[k] = { c: base[k].c.slice(), m: base[k].m };
    const pos = led => {
      if (layout.rows) { const i = led - 1; return { row: i % layout.rows, col: Math.floor(i / layout.rows) }; }
      return { row: 0, col: led - 1 };
    };
    for (const L of layers || []) {
      const leds = parseLeds(L.leds, layout.count);
      if (!leds.length) continue;
      const colours = (L.colors || (L.color ? [L.color] : ['#ffffff'])).map(hexToRgb);
      const axis = L.axis || 'index';
      const coord = led => {
        if (axis === 'row' && layout.rows) return pos(led).row;
        if (axis === 'column' && layout.rows) return pos(led).col;
        return leds.indexOf(led);
      };
      const coords = leds.map(coord), cmin = Math.min(...coords), cmax = Math.max(...coords), span = Math.max(1, cmax - cmin);
      const set = (led, c) => { px[led] = { c, m: L.motion || 'still' }; };
      leds.forEach((led, k) => {
        const t = (coords[k] - cmin) / span;
        switch (L.type) {
          case 'off': delete px[led]; break;
          case 'solid': set(led, colours[0]); break;
          case 'gradient': {
            if (colours.length === 1) { set(led, colours[0]); break; }
            const x = t * (colours.length - 1), i = Math.min(colours.length - 2, Math.floor(x));
            set(led, mixRgb(colours[i], colours[i + 1], x - i)); break;
          }
          case 'rainbow': set(led, hsvToRgb((L.offset || 0) + t * 360 * (L.cycles || 1), 1, 1)); break;
          case 'stripes': { const w = Math.max(1, L.width || 1); set(led, colours[Math.floor((coords[k] - cmin) / w) % colours.length]); break; }
          case 'random': if (rand() < (L.density ?? 1)) set(led, colours[Math.floor(rand() * colours.length)]); break;
          case 'every': { const n = Math.max(1, L.every || 2), o = L.start || 0; if ((coords[k] - cmin - o) % n === 0) set(led, colours[0]); break; }
          default: throw new Error('Nežinomas sluoksnio tipas: ' + L.type);
        }
      });
    }
    // Ryškumo daugiklis sluoksniui netaikomas – ryškumas valdomas atskirai.
    return px;
  }
  /** Eksplicitinis sąrašas [[led, "#rrggbb", motion?], ...] */
  function pixelsFromList(list, count) {
    const px = {};
    for (const e of list || []) {
      const led = +e[0]; if (!(led >= 1 && led <= count)) continue;
      const c = hexToRgb(e[1]); if (c[0] || c[1] || c[2]) px[led] = { c, m: e[2] || 'still' };
    }
    return px;
  }
  const pixelsToList = px => Object.keys(px).map(Number).sort((a, b) => a - b).map(l => px[l].m && px[l].m !== 'still' ? [l, rgbToHex(px[l].c), px[l].m] : [l, rgbToHex(px[l].c)]);

  // ------------------------------------------------------------------ scenarijų tikrinimas
  function validateScenario(s) {
    const errs = [];
    if (!s || typeof s !== 'object') return ['Scenarijus turi būti JSON objektas'];
    if (!s.name) errs.push('Trūksta „name“');
    if (!Array.isArray(s.steps) || !s.steps.length) errs.push('„steps“ turi būti netuščias masyvas');
    (s.steps || []).forEach((st, i) => {
      if (!(st.duration > 0)) errs.push(`Žingsnis ${i + 1}: „duration“ (sekundės) turi būti > 0`);
      if (!st.devices || typeof st.devices !== 'object') errs.push(`Žingsnis ${i + 1}: trūksta „devices“`);
      for (const [k, a] of Object.entries(st.devices || {})) {
        const kinds = ['power', 'color', 'effect', 'paint'].filter(x => x in a);
        if (kinds.length !== 1 && !(kinds.length === 0 && 'brightness' in a)) errs.push(`Žingsnis ${i + 1}, „${k}“: veiksmas turi turėti vieną iš power / color / effect / paint`);
        if (a.paint) for (const L of a.paint.layers || []) if (!['off', 'solid', 'gradient', 'rainbow', 'stripes', 'random', 'every'].includes(L.type)) errs.push(`Žingsnis ${i + 1}, „${k}“: nežinomas sluoksnis „${L.type}“`);
      }
    });
    return errs;
  }

  root.GirCore = {
    AES, IDEAL, IdealPackets, IdealDriver, idealTypeFromFirmware, parseIdealAdvert,
    MRSTAR, MrStarPackets, MrStarDriver,
    renderLayers, pixelsFromList, pixelsToList, parseLeds, validateScenario,
    hex, ascii, parseHex, hexToRgb, rgbToHex, rgbToHs, hsvToRgb, sleep, clamp,
  };
})(typeof window !== 'undefined' ? window : globalThis);
