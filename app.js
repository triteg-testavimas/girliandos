/* Girliandos – sąsaja ir Bluetooth valdymas (Chrome Android, Web Bluetooth). */
'use strict';
const C = window.GirCore;
const { IDEAL, MRSTAR, IdealDriver, MrStarDriver, sleep, clamp, hex, ascii, hexToRgb, rgbToHex } = C;

// ------------------------------------------------------------------ būsena
const STORE = 'girliandos.v1';
const S = load();
function load() {
  let s = {};
  try { s = JSON.parse(localStorage.getItem(STORE)) || {}; } catch (e) { s = {}; }
  return Object.assign({ garlands: [], pictures: {}, savedPictures: [], scenarios: [], settings: { autoSend: false, perRow: 10, keepAwake: true } }, s);
}
function save() { try { localStorage.setItem(STORE, JSON.stringify(S)); } catch (e) { toast('Nepavyko išsaugoti: ' + e.message, true); } }
const uid = () => Math.random().toString(36).slice(2, 9);

// ------------------------------------------------------------------ smulkmenos
function el(tag, attrs = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (k === 'class') e.className = v;
    else if (k === 'value') e.value = v;
    else if (k === 'checked') e.checked = !!v;
    else e.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat()) if (k != null && k !== false) e.append(k.nodeType ? k : document.createTextNode(k));
  return e;
}
let toastTimer;
function toast(msg, err = false, ms = 3500) {
  const t = document.getElementById('toast');
  t.textContent = msg; t.className = err ? 'err' : ''; t.style.display = 'block';
  clearTimeout(toastTimer); toastTimer = setTimeout(() => (t.style.display = 'none'), ms);
}
const errMsg = e => (e && (e.message || e.name)) || String(e);
const slider = (val, min, max, oninput) => el('input', { type: 'range', min, max, value: val, oninput });
function select(options, value, onchange) {
  const s = el('select', { onchange });
  for (const o of options) {
    const [v, t] = Array.isArray(o) ? o : [o, o];
    s.append(el('option', { value: v, selected: String(v) === String(value) }, t));
  }
  return s;
}

// ------------------------------------------------------------------ Bluetooth
const SVC = id => `0000${id}-0000-1000-8000-00805f9b34fb`;
const OPTIONAL_SERVICES = ['fff0', 'ffe0', 'ffe5', 'ffd0', 'ffd5', 'ff00', 'ff10', 'ae00', 'ae30', 'fee7', 'fe00', '180a', '180f', 'a032', '5833'].map(SVC);

class Garland {
  constructor(cfg) {
    this.cfg = cfg; this.device = null; this.server = null; this.driver = null;
    this.status = 'off'; this.statusText = 'Neprisijungta';
    this.q = Promise.resolve(); this.actionQ = Promise.resolve();
    this.chars = {};
  }
  get id() { return this.cfg.id; }
  get label() { return this.cfg.alias || this.cfg.name || 'Girlianda'; }
  get connected() { return !!(this.server && this.server.connected && this.driver); }
  setStatus(st, text) { this.status = st; this.statusText = text; if (tab === 'devices') renderDevicesSoon(); renderHeader(); }
  /** Rašymai į Bluetooth eina griežtai po vieną. */
  enqueue(fn) { const p = this.q.then(fn); this.q = p.catch(() => {}); return p; }
  /** Veiksmai (spalva, efektas, piešinys) taip pat neturi persidengti. */
  run(fn) { const p = this.actionQ.then(async () => { await this.ensureConnected(); return fn(this.driver); }); this.actionQ = p.catch(() => {}); return p; }
  async write(ch, bytes) {
    return this.enqueue(() => (ch.properties.writeWithoutResponse ? ch.writeValueWithoutResponse(bytes) : ch.writeValue(bytes)));
  }
  async ensureConnected() {
    if (this.connected) return;
    if (!this.device) await this.findDevice();
    await this.connect();
  }
  async findDevice() {
    if (navigator.bluetooth.getDevices) {
      const list = await navigator.bluetooth.getDevices();
      const d = list.find(x => x.id === this.cfg.id) || list.find(x => x.name && x.name === this.cfg.name);
      if (d) { this.attach(d); return; }
    }
    throw new Error(`„${this.label}“ dar nesusieta šioje sesijoje – spausk „Prisijungti“`);
  }
  attach(device) {
    this.device = device;
    device.addEventListener('gattserverdisconnected', () => { this.driver = null; this.setStatus('off', 'Atsijungė'); });
  }
  async connect() {
    if (!this.device) throw new Error('Nėra įrenginio');
    this.setStatus('busy', 'Jungiamasi…');
    try {
      this.server = await this.device.gatt.connect();
      const svc = await this.server.getPrimaryService(SVC('fff0'));
      const tryChar = async u => { try { return await svc.getCharacteristic(u); } catch (e) { return null; } };
      let kind = this.cfg.kind;
      const iw = await tryChar(IDEAL.WRITE), mw = iw ? null : await tryChar(MRSTAR.WRITE);
      if (!kind || kind === 'auto') kind = iw ? 'ideal' : mw ? 'mrstar' : 'unknown';
      this.cfg.kind = kind; save();
      if (kind === 'ideal') {
        if (!iw) throw new Error('Nerasta iDeal LED rašymo charakteristika');
        const data = await tryChar(IDEAL.DATA), nt = await tryChar(IDEAL.NOTIFY);
        this.chars = { write: iw, data, notify: nt };
        this.cfg.ideal = Object.assign({ type: 'TYPE2', ledCount: 100, cols: 20, rows: 20, bigMtu: false }, this.cfg.ideal || {});
        const drv = new IdealDriver({ writeCmd: b => this.write(iw, b), writeData: b => this.write(data, b) }, this.cfg.ideal);
        drv.log = (m, d) => labLog(`${this.label} ${m}  [${hex(d)}]`);
        if (nt) {
          nt.addEventListener('characteristicvaluechanged', e => drv.onNotify(new Uint8Array(e.target.value.buffer)));
          await nt.startNotifications();
        }
        await this.readFirmware([iw, data, nt].filter(Boolean));
        this.setStatus('busy', 'Laukiama, kol girlianda nusistovės…');
        await sleep(2200); // valdiklis po prisijungimo ~2 s pats atkuria savo būseną
        this.driver = drv;
      } else if (kind === 'mrstar') {
        if (!mw) throw new Error('Nerasta MR Star rašymo charakteristika (fff3)');
        this.chars = { write: mw };
        const drv = new MrStarDriver({ writeCmd: b => this.write(mw, b) }, this.cfg.mrstar || (this.cfg.mrstar = { ledCount: 100 }));
        drv.log = m => labLog(`${this.label} ${m}`);
        try {
          for (const ch of await svc.getCharacteristics())
            if (ch.properties.notify) { ch.addEventListener('characteristicvaluechanged', e => drv.onNotify(new Uint8Array(e.target.value.buffer))); await ch.startNotifications(); }
        } catch (e) { /* pranešimai nebūtini */ }
        this.driver = drv;
      } else {
        throw new Error('Nežinomas valdiklis – atidaryk „Tyrimas“ skiltį');
      }
      this.setStatus('ok', 'Prisijungta');
    } catch (e) {
      this.driver = null;
      try { this.device.gatt.disconnect(); } catch (x) { /* */ }
      this.setStatus('err', 'Klaida: ' + errMsg(e));
      throw e;
    }
  }
  async readFirmware(chars) {
    const ic = this.cfg.ideal;
    if (ic.firmware) return;
    for (const ch of chars) {
      try {
        const d = await ch.getDescriptor('00002901-0000-1000-8000-00805f9b34fb');
        const v = new Uint8Array((await d.readValue()).buffer);
        const fw = new TextDecoder().decode(v).replace(/\0/g, '').trim();
        if (fw) {
          ic.firmware = fw;
          const t = C.idealTypeFromFirmware(fw);
          if (t && !ic.typeManual && !ic.typeFromAdvert) ic.type = t;
          save(); return;
        }
      } catch (e) { /* aprašo nėra */ }
    }
  }
  disconnect() { try { this.device && this.device.gatt.disconnect(); } catch (e) { /* */ } this.driver = null; this.setStatus('off', 'Atsijungta'); }
  layout() {
    if (this.cfg.kind === 'ideal' && (this.cfg.ideal || {}).type === 'TYPE1') return { count: this.cfg.ideal.cols * this.cfg.ideal.rows, cols: this.cfg.ideal.cols, rows: this.cfg.ideal.rows };
    const n = this.cfg.kind === 'ideal' ? clamp(this.cfg.ideal.ledCount || 100, 1, 400) : ((this.cfg.mrstar || {}).ledCount || 100);
    return { count: n };
  }
  effectList() {
    if (this.cfg.kind === 'ideal') return IDEAL.EFFECTS[this.cfg.ideal.type] || [];
    if (this.cfg.kind === 'mrstar') return MRSTAR.EFFECTS;
    return [];
  }
  motionNames() { return this.cfg.kind === 'ideal' ? Object.keys(IDEAL.MOTIONS[this.cfg.ideal.type]) : []; }
  perLedMotion() { return this.cfg.kind === 'ideal' && this.cfg.ideal.type === 'TYPE2'; }
  kindLabel() {
    if (this.cfg.kind === 'ideal') return 'iDeal LED · ' + this.cfg.ideal.type;
    if (this.cfg.kind === 'mrstar') return 'MR Star';
    return 'Nežinomas';
  }
}
const G = S.garlands.map(c => new Garland(c));
const byId = id => G.find(g => g.id === id);

async function addGarland() {
  if (!navigator.bluetooth) return toast('Ši naršyklė nepalaiko Bluetooth – atidaryk per Chrome', true);
  let device;
  try {
    if (navigator.bluetooth.getAvailability && !(await navigator.bluetooth.getAvailability()))
      return toast('Bluetooth nepasiekiamas: įjunk telefono Bluetooth ir leisk Chrome naudoti „Įrenginiai netoliese“ bei vietą.', true, 8000);
    try {
      device = await navigator.bluetooth.requestDevice({ acceptAllDevices: true, optionalServices: OPTIONAL_SERVICES, optionalManufacturerData: [IDEAL.ADVERT_COMPANY] });
    } catch (e) {
      if (e.name !== 'TypeError') throw e;
      device = await navigator.bluetooth.requestDevice({ acceptAllDevices: true, optionalServices: OPTIONAL_SERVICES });
    }
  } catch (e) { btError(e); return; }
  let g = byId(device.id);
  if (!g) {
    const cfg = { id: device.id, name: device.name || 'Be pavadinimo', alias: '', kind: 'auto' };
    S.garlands.push(cfg); g = new Garland(cfg); G.push(g);
    cfg.alias = 'girlianda' + G.length;
  }
  g.attach(device);
  await readAdvert(g);
  save(); renderDevices();
  try { await g.connect(); toast(`Prisijungta: ${g.label} (${g.kindLabel()})`); } catch (e) { toast(errMsg(e), true); }
  renderDevices();
}
/** Bandome perskaityti reklamos duomenis (įrenginio tipą, diodų skaičių). Veikia ne visuose Chrome. */
async function readAdvert(g) {
  if (!g.device.watchAdvertisements) return;
  try {
    const got = new Promise(res => {
      const h = e => {
        const md = e.manufacturerData && e.manufacturerData.get(IDEAL.ADVERT_COMPANY);
        if (md) { g.device.removeEventListener('advertisementreceived', h); res(new Uint8Array(md.buffer)); }
      };
      g.device.addEventListener('advertisementreceived', h);
      setTimeout(() => res(null), 3500);
    });
    await g.device.watchAdvertisements();
    const data = await got;
    try { g.device.unwatchAdvertisements && g.device.unwatchAdvertisements(); } catch (e) { /* */ }
    const info = C.parseIdealAdvert(data);
    if (info) {
      const ic = g.cfg.ideal = Object.assign({ type: 'TYPE2', ledCount: 100, cols: 20, rows: 20, bigMtu: false }, g.cfg.ideal || {});
      ic.advertType = info.deviceType;
      const t = IDEAL.ADVERT_TYPES[info.deviceType];
      if (t && !ic.typeManual) { ic.type = t; ic.typeFromAdvert = true; }
      if (IDEAL.TYPE1_GRIDS[info.deviceType]) [ic.cols, ic.rows] = IDEAL.TYPE1_GRIDS[info.deviceType];
      if (info.ledCount) ic.ledCount = Math.min(400, info.ledCount);
    }
  } catch (e) { /* nepalaikoma – tipas bus nustatytas pagal programinę įrangą */ }
}
/** Bluetooth klaidų paaiškinimai (atšaukimas nerodomas). */
function btError(e) {
  const m = errMsg(e);
  if (/cancel/i.test(m)) return;
  let hint = '';
  if (/adapter|not available|unavailable/i.test(m)) hint = ' – įjunk Bluetooth ir vietos nustatymą.';
  else if (/permission|denied|NotAllowed/i.test(m + e.name)) hint = ' – Chrome nustatymuose leisk „Įrenginiai netoliese“ ir vietą.';
  else if (/gesture/i.test(m)) hint = ' – paspausk mygtuką dar kartą.';
  toast(`Bluetooth klaida: ${m}${hint}`, true, 9000);
  labLog('Bluetooth klaida: ' + e.name + ': ' + m);
}
async function connectGarland(g) {
  try {
    if (!g.device) {
      try { await g.findDevice(); } catch (e) {
        const d = await navigator.bluetooth.requestDevice({ filters: [{ name: g.cfg.name }], optionalServices: OPTIONAL_SERVICES });
        g.attach(d);
        if (d.id !== g.cfg.id) { // Chrome gali suteikti naują ID – perkeliame nustatymus
          if (S.pictures[g.cfg.id]) { S.pictures[d.id] = S.pictures[g.cfg.id]; delete S.pictures[g.cfg.id]; }
          g.cfg.id = d.id; save();
        }
      }
    }
    await g.connect();
    toast('Prisijungta: ' + g.label);
  } catch (e) { if (e.name !== 'NotFoundError') toast(errMsg(e), true); }
}
const onThen = fn => async d => { if (d.isOn !== true) await d.on(); return fn(d); };
async function act(g, fn, okMsg) {
  try { await g.run(fn); if (okMsg) toast(okMsg); } catch (e) { toast(`${g.label}: ${errMsg(e)}`, true); }
}

// ------------------------------------------------------------------ navigacija
let tab = 'devices';
document.querySelectorAll('nav button').forEach(b => b.addEventListener('click', () => show(b.dataset.tab)));
function show(t) {
  tab = t;
  document.querySelectorAll('nav button').forEach(b => b.classList.toggle('act', b.dataset.tab === t));
  ({ devices: renderDevices, paint: renderPaint, scenes: renderScenes, lab: renderLab })[t]();
  renderHeader();
  window.scrollTo(0, 0);
}
function renderHeader() {
  const x = document.getElementById('hdrExtra');
  const n = G.filter(g => g.connected).length;
  x.textContent = player.running ? `▶ ${player.name}` : `${n}/${G.length} prisijungta`;
  x.className = 'mut';
}
let rdTimer;
function renderDevicesSoon() { clearTimeout(rdTimer); rdTimer = setTimeout(() => tab === 'devices' && renderDevices(), 50); }

// ------------------------------------------------------------------ 1. Girliandos
function renderDevices() {
  document.getElementById('title').textContent = 'Girliandos';
  const v = document.getElementById('view'); v.innerHTML = '';
  if (!navigator.bluetooth) v.append(el('div', { class: 'banner' },
    'Ši naršyklė nepalaiko Web Bluetooth. Atidaryk programėlę per Chrome telefone (adresas turi prasidėti https://).'));
  const diag = el('div', { class: 'mut', id: 'btDiag' }, 'Tikrinamas Bluetooth…');
  v.append(diag);
  (async () => {
    if (!navigator.bluetooth) { diag.textContent = '❌ Naršyklė nepalaiko Bluetooth. Atidaryk šį adresą Chrome programėlėje.'; return; }
    let av = null; try { av = navigator.bluetooth.getAvailability ? await navigator.bluetooth.getAvailability() : null; } catch (e) { /* */ }
    diag.textContent = av === false ? '❌ Bluetooth nepasiekiamas – įjunk Bluetooth ir leisk Chrome „Įrenginiai netoliese“.' : '✅ Bluetooth pasiekiamas' + (window.isSecureContext ? '' : ' (bet puslapis ne https!)');
  })();
  v.append(el('div', { class: 'row' },
    el('button', { class: 'pri grow', onclick: addGarland }, '+ Pridėti girliandą'),
    G.length ? el('button', { onclick: () => Promise.all(G.map(g => !g.connected && connectGarland(g))) }, 'Prijungti visas') : null));
  if (G.length > 1) {
    const col = el('input', { type: 'color', value: '#ff2a00' });
    v.append(el('div', { class: 'card' }, el('h3', {}, 'Visos girliandos'),
      el('div', { class: 'row' },
        el('button', { onclick: () => G.forEach(g => act(g, d => d.on())) }, 'Įjungti'),
        el('button', { onclick: () => G.forEach(g => act(g, d => d.off())) }, 'Išjungti'),
        col, el('button', { onclick: () => G.forEach(g => act(g, onThen(d => d.colour(hexToRgb(col.value), 100)))) }, 'Spalva visoms'))));
  }
  if (!G.length) v.append(el('div', { class: 'card' }, el('h3', {}, 'Kaip pradėti'),
    el('ol', { class: 'steps' },
      el('li', {}, 'Telefono programėlėse (iDeal LED, MR Star) atsijunk nuo girliandų – Bluetooth girlianda vienu metu priima tik vieną prisijungimą.'),
      el('li', {}, 'Įjunk telefono Bluetooth ir vietos nustatymą (Location).'),
      el('li', {}, 'Spausk „+ Pridėti girliandą“ ir sąraše pasirink girliandą (iDeal dažniausiai vadinasi ISP-…, IDL-… ar ULK-…).'),
      el('li', {}, 'Pakartok su kitomis girliandomis.'))));
  for (const g of G) v.append(deviceCard(g));
}
function deviceCard(g) {
  const dot = el('span', { class: 'dot ' + (g.status === 'ok' ? 'ok' : g.status === 'busy' ? 'busy' : g.status === 'err' ? 'err' : '') });
  const card = el('div', { class: 'card' },
    el('h3', {}, dot, g.label, el('span', { class: 'tag' }, g.kindLabel())),
    el('div', { class: 'mut' }, `${g.cfg.name} · ${g.statusText}`));
  card.append(el('div', { class: 'row' },
    g.connected ? el('button', { onclick: () => g.disconnect() }, 'Atsijungti') : el('button', { class: 'pri', onclick: () => connectGarland(g).then(renderDevices) }, 'Prisijungti'),
    el('button', { onclick: () => act(g, d => d.on()) }, 'Įjungti'),
    el('button', { onclick: () => act(g, d => d.off()) }, 'Išjungti')));
  // spalva + ryškumas
  const st = g.cfg.ui || (g.cfg.ui = { colour: '#ff2a00', bri: 80, speed: 50, effect: null, forward: true });
  const effIds = g.effectList().map(e => e.id);
  if (effIds.length && !effIds.includes(st.effect)) st.effect = effIds[0];
  const col = el('input', { type: 'color', value: st.colour, onchange: e => { st.colour = e.target.value; save(); } });
  const briVal = el('span', { class: 'mut' }, st.bri + '%');
  card.append(el('div', { class: 'row' }, el('label', {}, 'Spalva'), col,
    el('button', { onclick: () => act(g, onThen(d => d.colour(hexToRgb(st.colour), st.bri, st.speed))) }, 'Rodyti spalvą')));
  card.append(el('div', { class: 'row' }, el('label', {}, 'Ryškumas'),
    slider(st.bri, 1, 100, e => { st.bri = +e.target.value; briVal.textContent = st.bri + '%'; }), briVal,
    el('button', { onclick: () => { save(); act(g, d => (g.cfg.kind === 'ideal' && g.cfg.ideal.type === 'TYPE2') ? d.colour(hexToRgb(st.colour), st.bri, st.speed) : d.brightness(st.bri)); } }, 'OK')));
  // efektai
  const effs = g.effectList();
  if (effs.length) {
    const spdVal = el('span', { class: 'mut' }, String(st.speed));
    card.append(el('div', { class: 'row' }, el('label', {}, 'Efektas'),
      select(effs.map(e => [e.id, e.name]), st.effect, e => { st.effect = +e.target.value; save(); }),
      g.cfg.kind === 'mrstar' ? select([['1', 'Pirmyn'], ['0', 'Atgal']], st.forward ? '1' : '0', e => { st.forward = e.target.value === '1'; save(); }) : null,
      el('button', { onclick: () => act(g, onThen(d => d.effect(st.effect, st.bri, st.speed, st.forward))) }, 'Paleisti')));
    if (g.cfg.kind === 'ideal') card.append(el('div', { class: 'row' }, el('label', {}, 'Greitis'),
      slider(st.speed, 0, 100, e => { st.speed = +e.target.value; spdVal.textContent = st.speed; }), spdVal));
  }
  // nustatymai
  const set = el('details', {}, el('summary', {}, 'Nustatymai'));
  set.append(el('div', { class: 'row' }, el('label', {}, 'Trumpas vardas'),
    el('input', { type: 'text', class: 'grow', value: g.cfg.alias, onchange: e => { g.cfg.alias = e.target.value.trim().replace(/\s+/g, '_') || g.cfg.alias; save(); renderDevices(); } })),
    el('div', { class: 'mut' }, 'Trumpas vardas naudojamas scenarijuose (pvz., „virsus“, „apacia“).'));
  set.append(el('div', { class: 'row' }, el('label', {}, 'Valdiklis'),
    select([['auto', 'Nustatyti automatiškai'], ['ideal', 'iDeal LED'], ['mrstar', 'MR Star']], g.cfg.kind, e => { g.cfg.kind = e.target.value; if (g.cfg.kind === 'ideal') g.cfg.ideal = Object.assign({ type: 'TYPE2', ledCount: 100, cols: 20, rows: 20 }, g.cfg.ideal || {}); save(); renderDevices(); })));
  if (g.cfg.kind === 'ideal') {
    const ic = g.cfg.ideal;
    set.append(el('div', { class: 'row' }, el('label', {}, 'Komandos'),
      select([['TYPE1', 'TYPE1 (eglutės, užuolaidos)'], ['TYPE2', 'TYPE2 (juostos, girliandos)']], ic.type, e => { ic.type = e.target.value; ic.typeManual = true; save(); renderDevices(); })));
    set.append(el('div', { class: 'mut' }, `Programinė įranga: ${ic.firmware || 'nežinoma'}${ic.advertType != null ? ` · reklamos tipas 0x${ic.advertType.toString(16)}` : ''}`));
    if (ic.type === 'TYPE1') set.append(el('div', { class: 'row' }, el('label', {}, 'Tinklelis'),
      el('input', { type: 'number', min: 1, max: 64, value: ic.cols, style: 'width:80px', onchange: e => { ic.cols = clamp(+e.target.value, 1, 64); save(); } }), '×',
      el('input', { type: 'number', min: 1, max: 32, value: ic.rows, style: 'width:80px', onchange: e => { ic.rows = clamp(+e.target.value, 1, 32); save(); } }),
      el('span', { class: 'mut' }, 'stulpeliai × eilutės')));
    else set.append(el('div', { class: 'row' }, el('label', {}, 'Diodų sk.'),
      el('input', { type: 'number', min: 1, max: 400, value: ic.ledCount, onchange: e => { ic.ledCount = clamp(+e.target.value, 1, 400); save(); } })));
    set.append(el('div', { class: 'row' }, el('label', {}, 'Dideli kadrai'),
      el('input', { type: 'checkbox', checked: ic.bigMtu, onchange: e => { ic.bigMtu = e.target.checked; save(); } }),
      el('span', { class: 'mut' }, 'Greitesnis piešinio siuntimas. Įjunk, tik jei veikia (MTU ≥ 100).')));
  }
  set.append(el('div', { class: 'row' }, el('button', { class: 'dan', onclick: () => {
    if (!confirm(`Pašalinti „${g.label}“ iš programėlės?`)) return;
    g.disconnect(); G.splice(G.indexOf(g), 1); S.garlands = S.garlands.filter(c => c !== g.cfg); delete S.pictures[g.id]; save(); renderDevices();
  } }, 'Pašalinti girliandą')));
  card.append(set);
  return card;
}

// ------------------------------------------------------------------ 2. Piešimas
let paintSel = null, tool = 'brush', brushColour = '#ff2a00', colour2 = '#00a0ff', brushMotion = 'still', sendTimer = null;
function picture(g) {
  const p = S.pictures[g.id] || (S.pictures[g.id] = { list: [], motion: 'still', speed: 50, brightness: 80 });
  if (!p.px) p.px = C.pixelsFromList(p.list, g.layout().count);
  return p;
}
function savePicture(g) { const p = picture(g); p.list = C.pixelsToList(p.px); const px = p.px; delete p.px; save(); p.px = px; }
function renderPaint() {
  document.getElementById('title').textContent = 'Piešimas';
  const v = document.getElementById('view'); v.innerHTML = '';
  if (!G.length) { v.append(el('div', { class: 'card' }, 'Pirmiausia pridėk girliandą skiltyje „Girliandos“.')); return; }
  if (!paintSel || !byId(paintSel)) paintSel = G[0].id;
  const g = byId(paintSel), pic = picture(g), L = g.layout();
  v.append(el('div', { class: 'row' }, el('label', {}, 'Girlianda'), select(G.map(x => [x.id, `${x.label} (${x.kindLabel()})`]), paintSel, e => { paintSel = e.target.value; renderPaint(); })));
  if (g.cfg.kind === 'mrstar') v.append(el('div', { class: 'banner' }, 'MR Star kol kas negali rodyti kiekvieno diodo atskirai – girlianda parodys vyraujančią piešinio spalvą. Kai iššifruosime jos protokolą (skiltis „Tyrimas“), piešinys veiks pilnai.'));
  if (g.cfg.kind !== 'ideal' && g.cfg.kind !== 'mrstar') v.append(el('div', { class: 'banner' }, 'Šios girliandos tipas dar nežinomas – pirmiausia prisijunk prie jos.'));
  // drobė
  const cv = el('canvas');
  const card = el('div', { class: 'card' });
  v.append(card);
  const tools = [['brush', '🖌 Teptukas'], ['erase', '⌫ Trintukas'], ['pick', '💧 Pipetė']];
  const toolRow = el('div', { class: 'row' });
  const drawTools = () => { toolRow.innerHTML = ''; tools.forEach(([t, n]) => toolRow.append(el('button', { class: tool === t ? 'on' : '', onclick: () => { tool = t; drawTools(); } }, n))); };
  drawTools();
  const bc = el('input', { type: 'color', value: brushColour, oninput: e => (brushColour = e.target.value) });
  const c2 = el('input', { type: 'color', value: colour2, oninput: e => (colour2 = e.target.value) });
  card.append(el('div', { class: 'row' }, el('label', {}, 'Spalvos'), bc, c2, el('span', { class: 'mut' }, 'pagrindinė ir antra (gradientams)')));
  card.append(toolRow);
  if (g.perLedMotion()) card.append(el('div', { class: 'row' }, el('label', {}, 'Teptuko judesys'),
    select(g.motionNames().map(m => [m, IDEAL.MOTION_LT[m]]), brushMotion, e => (brushMotion = e.target.value))));
  card.append(cv);
  if (!L.rows) card.append(el('div', { class: 'row' }, el('label', {}, 'Eilutėje'),
    select([5, 10, 15, 20, 25], S.settings.perRow, e => { S.settings.perRow = +e.target.value; save(); draw(); }), el('span', { class: 'mut' }, `diodų · iš viso ${L.count}`)));
  else card.append(el('div', { class: 'mut' }, `Tinklelis ${L.cols}×${L.rows} = ${L.count} diodų; numeruojama stulpeliais iš viršaus.`));

  const geom = () => {
    const cols = L.rows ? L.cols : S.settings.perRow, rows = L.rows ? L.rows : Math.ceil(L.count / cols);
    const W = cv.clientWidth || 340, cell = Math.max(10, Math.floor(W / cols));
    return { cols, rows, cell };
  };
  const cellOf = led => { const i = led - 1; return L.rows ? { c: Math.floor(i / L.rows), r: i % L.rows } : { c: i % S.settings.perRow, r: Math.floor(i / S.settings.perRow) }; };
  const ledAt = (c, r) => { const led = L.rows ? c * L.rows + r + 1 : r * S.settings.perRow + c + 1; return led >= 1 && led <= L.count ? led : null; };
  function draw() {
    const { cols, rows, cell } = geom(), dpr = window.devicePixelRatio || 1;
    cv.width = cols * cell * dpr; cv.height = rows * cell * dpr; cv.style.height = rows * cell + 'px'; cv.style.width = cols * cell + 'px';
    const x = cv.getContext('2d'); x.scale(dpr, dpr); x.clearRect(0, 0, cols * cell, rows * cell);
    for (let led = 1; led <= L.count; led++) {
      const { c, r } = cellOf(led), p = pic.px[led], cx = c * cell + cell / 2, cy = r * cell + cell / 2;
      x.beginPath(); x.arc(cx, cy, cell * 0.38, 0, Math.PI * 2);
      if (p) { x.fillStyle = rgbToHex(p.c); x.fill(); } else { x.strokeStyle = '#33473a'; x.lineWidth = 1; x.stroke(); }
      if (p && p.m && p.m !== 'still' && cell >= 16) { x.fillStyle = '#000'; x.font = `${Math.floor(cell * 0.4)}px sans-serif`; x.textAlign = 'center'; x.textBaseline = 'middle'; x.fillText(p.m === 'breathe' ? 'k' : 'ž', cx, cy); }
    }
  }
  let last = null, drawing = false;
  const hit = e => { const b = cv.getBoundingClientRect(), { cell } = geom(); return ledAt(Math.floor((e.clientX - b.left) / cell), Math.floor((e.clientY - b.top) / cell)); };
  const apply = led => {
    if (!led || led === last) return; last = led;
    if (tool === 'brush') pic.px[led] = { c: hexToRgb(brushColour), m: g.perLedMotion() ? brushMotion : 'still' };
    else if (tool === 'erase') delete pic.px[led];
    else if (tool === 'pick' && pic.px[led]) { brushColour = rgbToHex(pic.px[led].c); bc.value = brushColour; }
    draw();
  };
  cv.addEventListener('pointerdown', e => { drawing = true; last = null; cv.setPointerCapture(e.pointerId); apply(hit(e)); });
  cv.addEventListener('pointermove', e => drawing && apply(hit(e)));
  const end = () => { if (!drawing) return; drawing = false; savePicture(g); if (S.settings.autoSend) scheduleSend(g); };
  cv.addEventListener('pointerup', end); cv.addEventListener('pointercancel', end);
  requestAnimationFrame(draw);

  // generatoriai
  const gen = layers => { pic.px = C.renderLayers(layers, L, {}); if (g.perLedMotion() && brushMotion !== 'still') for (const k in pic.px) pic.px[k].m = brushMotion; savePicture(g); draw(); if (S.settings.autoSend) scheduleSend(g); };
  const axisSel = L.rows ? select([['row', 'Vertikaliai'], ['column', 'Aplink'], ['index', 'Pagal numerį']], 'row', () => {}) : null;
  const ax = () => (axisSel ? axisSel.value : 'index');
  v.append(el('div', { class: 'card' }, el('h3', {}, 'Greiti raštai'),
    axisSel ? el('div', { class: 'row' }, el('label', {}, 'Kryptis'), axisSel) : null,
    el('div', { class: 'row' },
      el('button', { onclick: () => gen([{ type: 'solid', color: brushColour }]) }, 'Užpildyti'),
      el('button', { onclick: () => gen([{ type: 'gradient', colors: [brushColour, colour2], axis: ax() }]) }, 'Gradientas'),
      el('button', { onclick: () => gen([{ type: 'rainbow', axis: ax() }]) }, 'Vaivorykštė'),
      el('button', { onclick: () => gen([{ type: 'stripes', colors: [brushColour, colour2], width: 3, axis: ax() }]) }, 'Juostos'),
      el('button', { onclick: () => gen([{ type: 'stripes', colors: ['#ff0000', '#ffffff'], width: 2, axis: ax() }]) }, 'Saldainis'),
      el('button', { onclick: () => gen([{ type: 'solid', color: '#0a2a6a' }, { type: 'random', colors: ['#ffffff', '#ffe9a8'], density: 0.18 }]) }, 'Žvaigždės'),
      el('button', { onclick: () => gen([{ type: 'random', colors: ['#ff0000', '#00c000', '#ffb000', '#0050ff', '#ff00a0'], density: 1 }]) }, 'Spalvota'),
      el('button', { class: 'dan', onclick: () => gen([]) }, 'Išvalyti'))));

  // judesys ir siuntimas
  const ctl = el('div', { class: 'card' }, el('h3', {}, 'Rodymas girliandoje'));
  if (g.cfg.kind === 'ideal' && !g.perLedMotion()) ctl.append(el('div', { class: 'row' }, el('label', {}, 'Judesys'),
    select(g.motionNames().map(m => [m, IDEAL.MOTION_LT[m]]), pic.motion, e => { pic.motion = e.target.value; savePicture(g); })));
  const sv = el('span', { class: 'mut' }, String(pic.speed)), bv = el('span', { class: 'mut' }, pic.brightness + '%');
  if (g.cfg.kind === 'ideal') ctl.append(el('div', { class: 'row' }, el('label', {}, 'Greitis'), slider(pic.speed, 1, 100, e => { pic.speed = +e.target.value; sv.textContent = pic.speed; savePicture(g); }), sv));
  ctl.append(el('div', { class: 'row' }, el('label', {}, 'Ryškumas'), slider(pic.brightness, 1, 100, e => { pic.brightness = +e.target.value; bv.textContent = pic.brightness + '%'; savePicture(g); }), bv));
  ctl.append(el('div', { class: 'row' },
    el('button', { class: 'pri grow', onclick: () => sendPicture(g) }, 'Rodyti girliandoje'),
    el('label', { class: 'mut' }, el('input', { type: 'checkbox', checked: S.settings.autoSend, onchange: e => { S.settings.autoSend = e.target.checked; save(); } }), ' siųsti automatiškai')));
  ctl.append(el('div', { class: 'mut' }, g.cfg.kind === 'ideal' && g.cfg.ideal.type === 'TYPE1'
    ? 'TYPE1 girlianda kaskart gauna visą paveikslą (~1–3 s).' : 'TYPE2 girlianda gauna paveikslą vienu paketu; kiekvienas diodas gali turėti savo judesį.'));
  v.append(ctl);

  // išsaugoti piešiniai
  const nameIn = el('input', { type: 'text', class: 'grow', placeholder: 'Piešinio pavadinimas' });
  const lib = el('div', { class: 'card' }, el('h3', {}, 'Piešinių biblioteka'),
    el('div', { class: 'row' }, nameIn, el('button', { onclick: () => {
      const n = nameIn.value.trim(); if (!n) return toast('Įrašyk pavadinimą', true);
      S.savedPictures = S.savedPictures.filter(p => p.name !== n);
      S.savedPictures.push({ name: n, leds: L.count, layout: L, list: C.pixelsToList(pic.px), motion: pic.motion, speed: pic.speed, brightness: pic.brightness });
      save(); toast('Išsaugota: ' + n); renderPaint();
    } }, 'Išsaugoti')));
  for (const sp of S.savedPictures) lib.append(el('div', { class: 'row' }, el('span', { class: 'grow' }, `${sp.name} `, el('span', { class: 'mut' }, `${sp.list.length} diod.`)),
    el('button', { onclick: () => { pic.px = C.pixelsFromList(sp.list, L.count); pic.motion = sp.motion || 'still'; pic.speed = sp.speed || 50; pic.brightness = sp.brightness || 80; savePicture(g); renderPaint(); } }, 'Įkelti'),
    el('button', { class: 'dan', onclick: () => { S.savedPictures = S.savedPictures.filter(x => x !== sp); save(); renderPaint(); } }, '✕')));
  v.append(lib);
}
function scheduleSend(g) { clearTimeout(sendTimer); sendTimer = setTimeout(() => sendPicture(g, true), 500); }
async function sendPicture(g, quiet) {
  const pic = picture(g), t0 = Date.now();
  if (!quiet) toast('Siunčiama…');
  try { await g.run(d => d.paint(pic.px, { motion: pic.motion, speed: pic.speed, brightness: pic.brightness })); toast(`Parodyta per ${((Date.now() - t0) / 1000).toFixed(1)} s`); }
  catch (e) { toast(`${g.label}: ${errMsg(e)}`, true); }
}

// ------------------------------------------------------------------ 3. Scenarijai
const player = { running: false, token: 0, name: '', step: -1, wake: null };
function targetsFor(step) {
  const map = new Map();
  const assign = (gs, a, prio) => gs.forEach(g => { const cur = map.get(g); if (!cur || cur.prio <= prio) map.set(g, { a, prio }); });
  for (const [key, a] of Object.entries(step.devices || {})) {
    if (key === '*') assign(G, a, 0);
    else if (key === 'ideal' || key === 'mrstar') assign(G.filter(g => g.cfg.kind === key), a, 1);
    else assign(G.filter(g => g.cfg.alias === key || g.id === key || g.cfg.name === key), a, 2);
  }
  return [...map].map(([g, v]) => [g, v.a]);
}
async function applyAction(g, a) {
  const d = g.driver, bri = a.brightness ?? 100, spd = a.speed ?? 50;
  if ('power' in a) return a.power === 'off' ? d.off() : d.on();
  if (d.isOn !== true) await d.on();
  if ('color' in a) return d.colour(hexToRgb(a.color), bri, spd);
  if ('effect' in a) {
    const list = g.effectList();
    const e = typeof a.effect === 'number' ? list.find(x => x.id === a.effect) : list.find(x => x.name.toLowerCase() === String(a.effect).toLowerCase());
    if (!e) throw new Error(`Efektas „${a.effect}“ nerastas`);
    return d.effect(e.id, bri, spd, a.direction !== 'backward');
  }
  if ('paint' in a) {
    const L = g.layout(), p = a.paint || {};
    let px = {};
    if (p.picture) { const sp = S.savedPictures.find(x => x.name === p.picture); if (!sp) throw new Error(`Piešinys „${p.picture}“ nerastas`); px = C.pixelsFromList(sp.list, L.count); }
    if (p.pixels) Object.assign(px, C.pixelsFromList(p.pixels, L.count));
    if (p.layers) px = C.renderLayers(p.layers, L, px);
    if (a.motion && g.perLedMotion()) for (const k in px) if (!px[k].m || px[k].m === 'still') px[k].m = a.motion;
    return d.paint(px, { motion: a.motion || 'still', speed: spd, brightness: bri });
  }
  if ('brightness' in a) return d.brightness(bri);
}
async function play(sc) {
  stop();
  const errs = C.validateScenario(sc); if (errs.length) return toast(errs[0], true);
  const tok = ++player.token;
  Object.assign(player, { running: true, name: sc.name, step: -1 });
  try { if (S.settings.keepAwake && navigator.wakeLock) player.wake = await navigator.wakeLock.request('screen'); } catch (e) { /* */ }
  renderHeader(); if (tab === 'scenes') renderScenes();
  try {
    do {
      for (let i = 0; i < sc.steps.length && tok === player.token; i++) {
        player.step = i; if (tab === 'scenes') renderScenes();
        const st = sc.steps[i], t0 = Date.now();
        const res = await Promise.allSettled(targetsFor(st).map(([g, a]) => g.run(() => applyAction(g, a)).catch(e => { throw new Error(`${g.label}: ${errMsg(e)}`); })));
        const bad = res.filter(r => r.status === 'rejected'); if (bad.length) toast(bad[0].reason.message, true);
        let rest = st.duration * 1000 - (Date.now() - t0);
        while (rest > 0 && tok === player.token) { await sleep(Math.min(rest, 250)); rest -= 250; }
      }
    } while (sc.loop && tok === player.token);
  } finally {
    if (tok === player.token) stop();
  }
}
function stop() {
  player.token++; player.running = false; player.step = -1;
  if (player.wake) { player.wake.release().catch(() => {}); player.wake = null; }
  renderHeader(); if (tab === 'scenes') renderScenes();
}
let editing = null;
function renderScenes() {
  document.getElementById('title').textContent = 'Scenarijai';
  const v = document.getElementById('view'); v.innerHTML = '';
  if (editing) return renderEditor(v);
  v.append(el('div', { class: 'row' },
    el('button', { class: 'pri grow', onclick: () => { editing = { name: 'Naujas scenarijus', loop: true, steps: [{ duration: 10, devices: { '*': { color: '#ff2a00', brightness: 80 } } }] }; editing._new = true; renderScenes(); } }, '+ Naujas'),
    el('button', { onclick: importDialog }, 'Importuoti JSON'),
    el('button', { onclick: copyForClaude }, 'Informacija Claude')));
  if (player.running) v.append(el('div', { class: 'card playing' }, el('h3', {}, '▶ ', player.name),
    el('div', { class: 'mut' }, `Žingsnis ${player.step + 1}`), el('div', { class: 'row' }, el('button', { class: 'dan', onclick: stop }, '■ Stabdyti'))));
  v.append(el('div', { class: 'row' }, el('label', { class: 'mut' }, el('input', { type: 'checkbox', checked: S.settings.keepAwake, onchange: e => { S.settings.keepAwake = e.target.checked; save(); } }),
    ' Neužgesinti ekrano, kol groja scenarijus (Android sustabdo Bluetooth fone)')));
  if (!S.scenarios.length) v.append(el('div', { class: 'card' }, el('h3', {}, 'Scenarijų dar nėra'),
    el('div', { class: 'mut' }, 'Sukurk scenarijų čia, įrašyk piešinį kaip žingsnį (skiltis „Piešimas“) arba paspausk „Informacija Claude“, įklijuok tekstą pokalbyje su Claude ir paprašyk sukurti scenarijų. Gautą JSON importuok čia.')));
  for (const sc of S.scenarios) {
    const tot = sc.steps.reduce((a, s) => a + (+s.duration || 0), 0);
    v.append(el('div', { class: 'card' + (player.running && player.name === sc.name ? ' playing' : '') }, el('h3', {}, sc.name),
      el('div', { class: 'mut' }, `${sc.steps.length} žingsn. · ${tot} s${sc.loop ? ' · kartojasi' : ''}`),
      el('div', { class: 'row' },
        el('button', { class: 'pri', onclick: () => play(sc) }, '▶ Paleisti'),
        el('button', { onclick: () => { editing = JSON.parse(JSON.stringify(sc)); editing._orig = sc; renderScenes(); } }, 'Redaguoti'),
        el('button', { onclick: () => copy(JSON.stringify(sc, null, 2), 'JSON nukopijuotas') }, 'Kopijuoti'),
        el('button', { class: 'dan', onclick: () => { if (confirm(`Ištrinti „${sc.name}“?`)) { S.scenarios = S.scenarios.filter(x => x !== sc); save(); renderScenes(); } } }, '✕'))));
  }
}
function renderEditor(v) {
  const sc = editing;
  v.append(el('div', { class: 'card' },
    el('div', { class: 'row' }, el('label', {}, 'Pavadinimas'), el('input', { type: 'text', class: 'grow', value: sc.name, onchange: e => (sc.name = e.target.value) })),
    el('div', { class: 'row' }, el('label', { class: 'mut' }, el('input', { type: 'checkbox', checked: sc.loop, onchange: e => (sc.loop = e.target.checked) }), ' Kartoti be pabaigos'))));
  const keys = [['*', 'Visos'], ['ideal', 'Visos iDeal'], ['mrstar', 'Visos MR Star'], ...G.map(g => [g.cfg.alias, g.label])];
  sc.steps.forEach((st, i) => {
    const box = el('div', { class: 'step' },
      el('div', { class: 'row' }, el('b', {}, `Žingsnis ${i + 1}`), el('span', { class: 'grow' }),
        el('input', { type: 'number', min: 1, value: st.duration, style: 'width:80px', onchange: e => (st.duration = Math.max(1, +e.target.value)) }), 's',
        el('button', { onclick: () => { if (i > 0) { [sc.steps[i - 1], sc.steps[i]] = [st, sc.steps[i - 1]]; renderScenes(); } } }, '↑'),
        el('button', { onclick: () => { sc.steps.splice(i + 1, 0, JSON.parse(JSON.stringify(st))); renderScenes(); } }, '⧉'),
        el('button', { class: 'dan', onclick: () => { sc.steps.splice(i, 1); renderScenes(); } }, '✕')));
    for (const [key, a] of Object.entries(st.devices)) box.append(actionRow(st, key, a, keys));
    box.append(el('button', { onclick: () => { const k = keys.find(([k]) => !(k in st.devices)); if (!k) return toast('Visos girliandos jau turi veiksmą', true); st.devices[k[0]] = { color: '#ffffff', brightness: 80 }; renderScenes(); } }, '+ Veiksmas'));
    v.append(box);
  });
  v.append(el('div', { class: 'row' }, el('button', { onclick: () => { sc.steps.push({ duration: 10, devices: { '*': { color: '#00ff40', brightness: 80 } } }); renderScenes(); } }, '+ Žingsnis')));
  const ta = el('textarea', {}, JSON.stringify(strip(sc), null, 2));
  v.append(el('details', { class: 'card' }, el('summary', {}, 'JSON (išplėstinis redagavimas)'), ta,
    el('div', { class: 'row' }, el('button', { onclick: () => { try { const n = JSON.parse(ta.value); Object.assign(editing, n); renderScenes(); toast('JSON pritaikytas'); } catch (e) { toast('JSON klaida: ' + e.message, true); } } }, 'Pritaikyti JSON'))));
  v.append(el('div', { class: 'row' },
    el('button', { class: 'pri grow', onclick: () => {
      const errs = C.validateScenario(strip(sc)); if (errs.length) return toast(errs[0], true);
      const clean = strip(sc);
      if (sc._orig) S.scenarios[S.scenarios.indexOf(sc._orig)] = clean; else S.scenarios.push(clean);
      save(); editing = null; renderScenes(); toast('Išsaugota');
    } }, 'Išsaugoti'),
    el('button', { onclick: () => play(strip(sc)) }, '▶ Išbandyti'),
    el('button', { onclick: () => { editing = null; renderScenes(); } }, 'Atšaukti')));
}
const strip = sc => { const o = JSON.parse(JSON.stringify(sc, (k, val) => (k.startsWith('_') ? undefined : val))); return o; };
function actionRow(st, key, a, keys) {
  const kind = 'power' in a ? (a.power === 'off' ? 'off' : 'on') : 'color' in a ? 'color' : 'effect' in a ? 'effect' : 'paint' in a ? 'paint' : 'bri';
  const row = el('div', { class: 'act-row' });
  row.append(select(keys, key, e => { const nk = e.target.value; if (nk in st.devices) return toast('Ši girlianda jau turi veiksmą', true); st.devices[nk] = a; delete st.devices[key]; renderScenes(); }));
  row.append(select([['on', 'Įjungti'], ['off', 'Išjungti'], ['color', 'Spalva'], ['effect', 'Efektas'], ['paint', 'Piešinys'], ['bri', 'Ryškumas']], kind, e => {
    const k = e.target.value, b = a.brightness ?? 80;
    st.devices[key] = { on: { power: 'on' }, off: { power: 'off' }, color: { color: '#ff2a00', brightness: b }, effect: { effect: 1, brightness: b, speed: 50 }, paint: { paint: { picture: (S.savedPictures[0] || {}).name || '' }, brightness: b }, bri: { brightness: b } }[k];
    renderScenes();
  }));
  if (kind === 'color') row.append(el('input', { type: 'color', value: a.color, onchange: e => (a.color = e.target.value) }));
  if (kind === 'effect') {
    const g = G.find(x => x.cfg.alias === key) || G.find(x => key === '*' || x.cfg.kind === key);
    const list = g ? g.effectList() : [];
    row.append(list.length ? select(list.map(e => [e.id, e.name]), typeof a.effect === 'number' ? a.effect : (list.find(e => e.name === a.effect) || {}).id, e => (a.effect = +e.target.value))
      : el('input', { type: 'text', value: a.effect, onchange: e => (a.effect = e.target.value) }));
    row.append(el('span', { class: 'mut' }, 'greitis'), el('input', { type: 'number', min: 0, max: 100, value: a.speed ?? 50, style: 'width:70px', onchange: e => (a.speed = +e.target.value) }));
  }
  if (kind === 'paint') {
    const opts = [['', '(sluoksniai iš JSON)'], ...S.savedPictures.map(p => [p.name, p.name])];
    row.append(select(opts, a.paint.picture || '', e => { if (e.target.value) a.paint = { picture: e.target.value }; else delete a.paint.picture; }));
  }
  if (kind !== 'on' && kind !== 'off') row.append(el('span', { class: 'mut' }, 'ryšk.'), el('input', { type: 'number', min: 1, max: 100, value: a.brightness ?? 80, style: 'width:70px', onchange: e => (a.brightness = +e.target.value) }));
  row.append(el('button', { class: 'dan', onclick: () => { delete st.devices[key]; renderScenes(); } }, '✕'));
  return row;
}
function importDialog() {
  const v = document.getElementById('view'); v.innerHTML = '';
  const ta = el('textarea', { placeholder: 'Įklijuok scenarijaus JSON (vieną objektą arba masyvą)' });
  v.append(el('div', { class: 'card' }, el('h3', {}, 'Importuoti scenarijų'), ta,
    el('div', { class: 'row' },
      el('button', { class: 'pri', onclick: () => {
        try {
          let data = JSON.parse(ta.value.trim().replace(/^```(?:json)?|```$/g, ''));
          if (!Array.isArray(data)) data = data.scenarios || [data];
          for (const sc of data) { const e = C.validateScenario(sc); if (e.length) throw new Error(`„${sc.name || '?'}“: ${e[0]}`); }
          for (const sc of data) { S.scenarios = S.scenarios.filter(x => x.name !== sc.name); S.scenarios.push(sc); }
          for (const p of (JSON.parse(ta.value.trim().replace(/^```(?:json)?|```$/g, '')).pictures || [])) { S.savedPictures = S.savedPictures.filter(x => x.name !== p.name); S.savedPictures.push(p); }
          save(); toast(`Importuota scenarijų: ${data.length}`); renderScenes();
        } catch (e) { toast('Klaida: ' + e.message, true); }
      } }, 'Importuoti'),
      el('button', { onclick: async () => { try { ta.value = await navigator.clipboard.readText(); } catch (e) { toast('Nepavyko nuskaityti iškarpinės', true); } } }, 'Įklijuoti'),
      el('button', { onclick: renderScenes }, 'Atgal'))));
}
function copy(text, msg) { navigator.clipboard.writeText(text).then(() => toast(msg), () => toast('Nepavyko nukopijuoti', true)); }
function copyForClaude() {
  const info = {
    garlands: G.map(g => ({
      alias: g.cfg.alias, kind: g.cfg.kind, commands: g.cfg.kind === 'ideal' ? g.cfg.ideal.type : undefined,
      leds: g.layout().count, grid: g.layout().rows ? `${g.layout().cols}x${g.layout().rows} (numeruojama stulpeliais, eilutė 0 viršuje)` : undefined,
      perLedMotions: g.perLedMotion() ? g.motionNames() : undefined,
      pictureMotions: g.cfg.kind === 'ideal' && !g.perLedMotion() ? g.motionNames() : undefined,
      perLedPaint: g.cfg.kind === 'ideal', effects: g.effectList().map(e => e.name),
    })),
    savedPictures: S.savedPictures.map(p => p.name),
  };
  const text = `Sukurk scenarijų mano girliandų programėlei. Atsakyk tik JSON.

Mano girliandos:
${JSON.stringify(info, null, 1)}

Formatas: {"name": "...", "loop": true, "steps": [{"duration": sekundės, "devices": {"<alias> | * | ideal | mrstar": veiksmas}}]}
Veiksmai: {"power":"on"|"off"} · {"color":"#rrggbb","brightness":1-100} · {"effect":"pavadinimas","speed":0-100,"brightness":1-100,"direction":"forward"|"backward"} · {"paint":{"layers":[...],"pixels":[[led,"#rrggbb","motion?"]],"picture":"išsaugoto pavadinimas"},"motion":"...","speed":1-100,"brightness":1-100}
Sluoksniai: {"type":"solid|gradient|rainbow|stripes|random|every|off","color":"#..","colors":[...],"leds":"1-50,60","axis":"index|row|column","width":n,"density":0-1,"every":n,"start":n,"cycles":n,"offset":laipsniai,"motion":"..."}
Pastabos: diodų piešiniai veikia tik iDeal girliandoje (MR Star rodo vyraujančią spalvą); vienas piešinio siuntimas trunka ~1–3 s, todėl žingsnis turi būti bent 3 s; specifinis alias turi pirmenybę prieš „*“.`;
  copy(text, 'Nukopijuota – įklijuok pokalbyje su Claude');
}

// ------------------------------------------------------------------ 4. Tyrimas
let labLines = [];
function labLog(line) {
  labLines.push(new Date().toLocaleTimeString('lt-LT') + ' ' + line); if (labLines.length > 600) labLines.shift();
  const box = document.getElementById('labLog'); if (box) { box.textContent = labLines.join('\n'); box.scrollTop = box.scrollHeight; }
}
let labDev = null;
function renderLab() {
  document.getElementById('title').textContent = 'Tyrimas';
  const v = document.getElementById('view'); v.innerHTML = '';
  v.append(el('div', { class: 'banner' }, '⚠ Čia galima siųsti bet kokius baitus. Nežinomos komandos gali sugadinti valdiklį – siųsk tik tai, ką pasiūlė Claude arba kas matyta žurnale.'));
  v.append(el('details', { class: 'card' }, el('summary', {}, 'Kaip įrašyti MR Star Bluetooth žurnalą (Samsung S25)'),
    el('ol', { class: 'steps' },
      el('li', {}, 'Nustatymai → Apie telefoną → Programinės įrangos informacija → 7 kartus bakstelėk „Komplektacijos numeris“ (įsijungs kūrėjo parinktys).'),
      el('li', {}, 'Nustatymai → Kūrėjo parinktys → įjunk „Įgalinti Bluetooth HCI šnipinėjimo žurnalą“ (angl. Enable Bluetooth HCI snoop log). Išjunk ir vėl įjunk Bluetooth.'),
      el('li', {}, 'Atidaryk MR Star programėlę ir lėtai atlik veiksmus po vieną, užsirašydamas laiką: įjungti, išjungti, raudona, žalia, tada „DIY“ / „Graffiti“ režime nuspalvink 1-ą diodą raudonai, 2-ą žaliai, paskutinį mėlynai.'),
      el('li', {}, 'Kūrėjo parinktys → „Pateikti pranešimą apie triktį“ (Take bug report) → „Interaktyvi ataskaita“. Kai paruoš, pasidalink ZIP failu (Google Drive arba el. paštu).'),
      el('li', {}, 'Atsiųsk ZIP Claude pokalbyje kartu su užrašytais laikais – iš btsnoop_hci.log iššifruosime diodų komandas.'))));
  const card = el('div', { class: 'card' }, el('h3', {}, 'Įrenginio naršyklė'));
  card.append(el('div', { class: 'row' }, el('button', { class: 'pri', onclick: labConnect }, 'Prisijungti prie įrenginio'),
    labDev ? el('span', { class: 'mut' }, labDev.name || labDev.id) : null));
  const tree = el('div', { id: 'labTree' }); card.append(tree);
  v.append(card);
  const logCard = el('div', { class: 'card' }, el('h3', {}, 'Žurnalas'), el('div', { class: 'log', id: 'labLog' }, labLines.join('\n')),
    el('div', { class: 'row' }, el('button', { onclick: () => copy(labLines.join('\n'), 'Žurnalas nukopijuotas') }, 'Kopijuoti'), el('button', { onclick: () => { labLines = []; renderLab(); } }, 'Išvalyti')));
  v.append(logCard);
  if (labDev && labDev.gatt.connected) labTree(tree);
}
async function labConnect() {
  try {
    labDev = await navigator.bluetooth.requestDevice({ acceptAllDevices: true, optionalServices: OPTIONAL_SERVICES });
    labLog(`Jungiamasi prie ${labDev.name || labDev.id}…`);
    await labDev.gatt.connect();
    labLog('Prisijungta');
    renderLab();
  } catch (e) { btError(e); }
}
async function labTree(box) {
  box.innerHTML = '';
  const props = p => Object.entries({ read: 'R', write: 'W', writeWithoutResponse: 'w', notify: 'N', indicate: 'I' }).filter(([k]) => p[k]).map(([, v]) => v).join('');
  try {
    for (const s of await labDev.gatt.getPrimaryServices()) {
      box.append(el('div', { class: 'mut', style: 'margin-top:10px' }, 'Paslauga ' + s.uuid));
      for (const ch of await s.getCharacteristics()) {
        const inp = el('input', { type: 'text', class: 'grow', placeholder: 'hex, pvz. bc 01 01 01 55' });
        const encChk = el('input', { type: 'checkbox' });
        const short = (/^0000(....)-0000-1000-8000-00805f9b34fb$/.exec(ch.uuid) || [])[1] || ch.uuid;
        const row = el('div', { class: 'act-row' }, el('code', {}, short), el('span', { class: 'tag' }, props(ch.properties)));
        if (ch.properties.notify || ch.properties.indicate) row.append(el('button', { onclick: async () => {
          ch.addEventListener('characteristicvaluechanged', e => { const b = new Uint8Array(e.target.value.buffer); labLog(`N ${ch.uuid.slice(4, 8)} ${hex(b)}  |${ascii(b)}|` + (b.length === 16 ? `  dešifr.: ${ascii(C.AES.decrypt(IDEAL.KEY, b))}` : '')); });
          await ch.startNotifications(); labLog('Klausomasi ' + ch.uuid); } }, 'Klausyti'));
        if (ch.properties.read) row.append(el('button', { onclick: async () => { const b = new Uint8Array((await ch.readValue()).buffer); labLog(`R ${ch.uuid.slice(4, 8)} ${hex(b)} |${ascii(b)}|`); } }, 'Skaityti'));
        if (ch.properties.write || ch.properties.writeWithoutResponse) row.append(inp, el('label', { class: 'mut' }, encChk, ' iDeal šifr.'), el('button', { onclick: async () => {
          try {
            let b = C.parseHex(inp.value);
            if (encChk.checked) { const p = new Uint8Array(16); p.set(b.slice(0, 16)); b = C.AES.encrypt(IDEAL.KEY, p); }
            await (ch.properties.writeWithoutResponse ? ch.writeValueWithoutResponse(b) : ch.writeValue(b));
            labLog(`W ${ch.uuid.slice(4, 8)} ${hex(b)}`);
          } catch (e) { toast(errMsg(e), true); }
        } }, 'Siųsti'));
        box.append(row);
      }
    }
  } catch (e) { labLog('Klaida: ' + errMsg(e)); }
}

// ------------------------------------------------------------------ paleidimas
if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
show('devices');
// Bandome tyliai atkurti anksčiau leistus įrenginius (jei naršyklė leidžia)
(async () => {
  if (!navigator.bluetooth || !navigator.bluetooth.getDevices) return;
  try { const list = await navigator.bluetooth.getDevices(); for (const d of list) { const g = byId(d.id); if (g) g.attach(d); } } catch (e) { /* */ }
})();
