/* Quansheng UV-K5 emulator core.
 *
 * Runs the real firmware.bin: ARMv6-M (Cortex-M0) CPU plus the parts of the radio
 * the firmware talks to (DP32G030 peripherals, ST7565 LCD, keypad, I2C EEPROM,
 * BK1080 FM receiver, BK4819 RF chip with FSK modem).
 * No dependencies; works in a browser (window.K5) and in Node (require).
 *
 * The CPU and digital buses are emulated at instruction / pin level. RF is a MODEL:
 * see Air and BK4819 below for exactly what is and is not simulated.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.K5 = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const HZ = 48000000;
  const FLASH_SIZE = 0x10000, RAM_BASE = 0x20000000, RAM_SIZE = 0x4000;
  const hex = (v, n = 8) => (v >>> 0).toString(16).padStart(n, '0');

  class Fault extends Error {}

  // ---------------------------------------------------------------- LCD
  class ST7565 {
    constructor() { this.ram = new Uint8Array(8 * 132); this.reset(); }
    reset() { this.page = 0; this.col = 0; this.inverse = false; this.allOn = false; this.on = false; this.wantEv = false; this.contrast = 31; this.start = 0; this.version = 0; }
    command(b) {
      this.version++;
      if (this.wantEv) { this.contrast = b & 63; this.wantEv = false; return; }
      if ((b & 0xF0) === 0xB0) this.page = b & 7;
      else if ((b & 0xF0) === 0x10) this.col = (this.col & 0x0F) | ((b & 0x0F) << 4);
      else if ((b & 0xF0) === 0x00) this.col = (this.col & 0xF0) | (b & 0x0F);
      else if ((b & 0xC0) === 0x40) this.start = b & 63;
      else if (b === 0x81) this.wantEv = true;
      else if ((b & 0xFE) === 0xA6) this.inverse = !!(b & 1);
      else if ((b & 0xFE) === 0xA4) this.allOn = !!(b & 1);
      else if ((b & 0xFE) === 0xAE) this.on = !!(b & 1);
      else if (b === 0xE2) { this.page = this.col = this.start = 0; }
    }
    data(b) { if (this.col < 132) this.ram[this.page * 132 + this.col] = b; if (this.col < 132) this.col++; this.version++; }
    pixel(x, y) { // visible 128x64 window starts at column 4
      if (!this.on) return 0;
      if (this.allOn) return 1;
      y = (y + this.start) & 63;
      const p = (this.ram[(y >> 3) * 132 + x + 4] >> (y & 7)) & 1;
      return this.inverse ? p ^ 1 : p;
    }
    toText() { // two pixel rows per text row
      let s = '';
      for (let y = 0; y < 64; y += 2) { let l = ''; for (let x = 0; x < 128; x++) l += ' ▀▄█'[this.pixel(x, y) | (this.pixel(x, y + 1) << 1)]; s += l.trimEnd() + '\n'; }
      return s;
    }
  }

  // ---------------------------------------------------------------- I2C bus: 24C64 EEPROM + BK1080
  class I2CBus {
    constructor(eeprom, fm) { this.eeprom = eeprom; this.fm = fm; this.scl = 1; this.sda = 1; this.drive = 1; this.mode = 'idle'; this.writes = 0; }
    get line() { return this.sda & this.drive; }
    update(scl, sda) {
      const pl = this.sda, pc = this.scl; this.scl = scl; this.sda = sda;
      if (pc && scl && pl !== sda) {
        if (!sda) { this.mode = 'rx'; this.cnt = 0; this.sh = 0; this.n = 0; this.dev = 0; this.drive = 1; }
        else { this.mode = 'idle'; this.drive = 1; }
        return;
      }
      if (this.mode === 'idle' || pc === scl) return;
      if (scl) {
        if (this.mode === 'rx') { if (this.cnt < 8) this.sh = ((this.sh << 1) | sda) & 0xFF; }
        else if (this.cnt === 8) this.masterAck = !sda;
        this.cnt++;
      } else if (this.mode === 'rx') {
        if (this.cnt === 8) this.drive = this.byteIn(this.sh) ? 0 : 1;
        else if (this.cnt === 9) { this.drive = 1; this.cnt = 0; this.sh = 0; if (this.toTx) { this.toTx = false; this.mode = 'tx'; this.load(); } }
      } else {
        if (this.cnt < 8) this.drive = (this.out >> (7 - this.cnt)) & 1;
        else if (this.cnt === 8) this.drive = 1;
        else if (this.masterAck) { this.cnt = 0; this.load(); }
        else { this.mode = 'idle'; this.drive = 1; }
      }
    }
    load() { this.out = this.byteOut(); this.drive = (this.out >> 7) & 1; }
    byteIn(b) {
      const n = this.n++;
      if (n === 0) { this.dev = b & 0xFE; if (this.dev === 0xA0) { this.toTx = !!(b & 1); return true; } return this.dev === 0x80; }
      if (this.dev === 0xA0) {
        if (n === 1) this.addr = b << 8; else if (n === 2) this.addr = (this.addr | b) & 0x1FFF;
        else { if (this.eeprom[this.addr] !== b) { this.eeprom[this.addr] = b; this.writes++; } this.addr = (this.addr & ~31) | ((this.addr + 1) & 31); }
      } else {
        if (n === 1) { this.reg = b >> 1; this.half = 0; this.toTx = !!(b & 1); }
        else if (this.half ^= 1) this.hi = b; else this.fm.write(this.reg++, (this.hi << 8) | b);
      }
      return true;
    }
    byteOut() {
      if (this.dev === 0xA0) { const v = this.eeprom[this.addr]; this.addr = (this.addr + 1) & 0x1FFF; return v; }
      const v = this.fm.read(this.reg); if (this.half ^= 1) return v >> 8; this.reg++; return v & 0xFF;
    }
  }

  class BK1080 {
    constructor() { this.r = new Uint16Array(128); this.chan = 0; this.stations = [887, 912, 946, 973, 1001, 1043, 1062]; }
    write(a, v) {
      a &= 127; this.r[a] = v;
      if (a === 3 && (v & 0x8000)) this.chan = v & 0x3FF;
      if (a === 2 && (v & 0x100)) {
        const f = this.chan + 875, up = v & 0x200, s = this.stations;
        const next = up ? s.find(x => x > f) ?? s[0] : [...s].reverse().find(x => x < f) ?? s[s.length - 1];
        this.chan = next - 875;
      }
    }
    read(a) { a &= 127; if (a === 10) return 0x4000 | 40; if (a === 11) return this.chan; return this.r[a]; }
  }

  // ---------------------------------------------------------------- the ether
  /* Links radios together. A transmission reaches another radio when that radio's
   * receiver is on and tuned within 6 kHz. FSK packets are carried as bytes with
   * the real timing (preamble + sync + data at the configured baud rate); `ber` is
   * the chance of any single bit flipping. Morse is carried as keying: a carrier that
   * comes and goes, or a tone on a steady FM carrier. A beacon may have `on(sec)` (carrier
   * present?) and `tone(sec)` (audio tone present?) to act as another station. Not modelled: fading, collisions summing
   * up, adjacent-channel leakage, filter shape, audio. */
  class Air {
    constructor() { this.radios = []; this.pathDbm = -70; this.leakDb = 40; this.rssiSettle = 0.03; this.rssiFall = 0; /* dB per ms, 0 = at once */ this.toneLag = 0.01; this.noiseDbm = -122; this.ber = 0; this.beacons = []; this.log = []; this.onPacket = null; this.seed = 1; }
    rand() { let t = (this.seed = (this.seed + 0x6D2B79F5) | 0); t = Math.imul(t ^ (t >>> 15), 1 | t); t ^= t + Math.imul(t ^ (t >>> 7), 61 | t); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }
    signalAt(rx, freq) {
      let best = -999;
      for (const o of this.radios) if (o !== rx && o.rf.onAir && Math.abs(o.rf.freq - freq) <= 600) best = Math.max(best, this.pathDbm);
      for (const o of this.radios) if (o !== rx && o.rf.leak < 999 && Math.abs(o.rf.freq - freq) <= 600) best = Math.max(best, this.pathDbm - o.rf.leak);
      for (const b of this.beacons) if (Math.abs(b.freq - freq) <= 600 && (!b.on || b.on(rx.seconds))) best = Math.max(best, b.dbm);
      return best;
    }
    toneAt(rx, freq, lag = 0) { // pitch of the tone on an FM signal on this frequency `lag` seconds ago, or 0
      const t = rx.seconds - lag, near = f => Math.abs(f - freq) <= 600;
      for (const o of this.radios) if (o !== rx && o.rf.onAir && near(o.rf.freq)) {
        const m = o.morse, on = o.rf.keyedTone ? m.start !== null && t >= m.start || (m.entry && m.entry.marks.some(x => t >= x[0] && t < x[0] + x[1])) : m.entry && m.entry.marks.slice(-2).some(x => t >= x[0] && t < x[0] + x[1]);
        if (on) return o.rf.r[0x71] / 10.32444;
      }
      for (const b of this.beacons) if (b.tone && near(b.freq) && (!b.on || b.on(t)) && b.tone(t)) return b.pitch || 700;
      return 0;
    }
    /* Morse log: one entry per over, marks as [start, length] in seconds */
    morse(k5, kind, on) {
      const m = k5.morse, t = k5.seconds;
      if (on) {
        if (!m.entry || t - m.end > 3 || m.entry.kind !== kind) { m.entry = { from: k5.name, t, freq: k5.rf.freq, kind, marks: [] }; m.fresh = true; }
        m.start = t;
      } else if (m.entry && m.start !== null) {
        if (t - m.start > 0.005) { m.entry.marks.push([m.start, t - m.start]); m.end = t; if (m.fresh) { this.log.push(m.entry); m.fresh = false; if (this.log.length > 500) this.log.shift(); } }
        m.start = null;
      }
    }
    transmit(from, pkt) {
      const entry = { from: from.name, t: from.seconds, ...pkt, heardBy: [] };
      this.log.push(entry); if (this.log.length > 500) this.log.shift();
      for (const o of this.radios) if (o !== from) o.rf.incoming(pkt, from, entry);
      if (this.onPacket) this.onPacket(entry);
    }
    /* step all radios together so that their clocks stay within one slice */
    run(seconds, sliceUs = 500) {
      const slice = sliceUs * 48; let n = Math.round(seconds * HZ / slice);
      while (n-- > 0) for (const r of this.radios) if (r.powered) r.run(slice);
    }
  }

  // ---------------------------------------------------------------- BK4819 RF chip
  const IRQ = { TX_DONE: 1 << 15, RX_DONE: 1 << 13, FIFO: 1 << 12, SQ_CLOSE: 1 << 3, SQ_OPEN: 1 << 2, SYNC: 1 << 1 };
  class BK4819 {
    constructor(k5, air) { this.k5 = k5; this.air = air; this.reset(); this.scn = this.scl = this.sda = 1; this.out = 1; }
    reset() {
      this.r = new Uint16Array(128); this.r[0x40] = 0x34F0; /* FM deviation on, as after power-up */ this.pending = 0; this.latched = 0; this.txFifo = []; this.rxFifo = [];
      this.sqOpen = false; this.rx = null; this.rxSince = 0; this.coef = new Array(16).fill(0); this.symbol = 0; this.level = -999; this.levelAt = 0; this.armed = false; this.txUntil = 0; this.onAir = false; this.morseOn = ''; this.stats = { tx: 0, rx: 0, missed: 0 };
    }
    get freq() { return ((this.r[0x39] << 16) | this.r[0x38]) >>> 0; }          // 10 Hz units
    get rxOn() { return (this.r[0x30] & 0x0011) !== 0 && (this.r[0x30] & 1) !== 0; }
    get baud() { return Math.round(this.r[0x72] / 10.32444); }
    get mode() { return (this.r[0x58] >> 13) & 7; }
    get sync() { return [this.r[0x5A] >> 8, this.r[0x5A] & 255, this.r[0x5B] >> 8, this.r[0x5B] & 255].slice(0, this.r[0x59] & 8 ? 4 : 2); }
    // 3-wire bus
    pins(scn, scl, sda) {
      const pc = this.scl, ps = this.scn; this.scn = scn; this.scl = scl; this.sda = sda;
      if (scn) { if (!ps && this.n === 24 && !(this.addr & 0x80)) this.write(this.addr & 127, this.sh & 0xFFFF); this.out = 1; return; }
      if (ps) { this.n = 0; this.sh = 0; this.addr = 0; return; }
      if (scl && !pc) { this.n++; if (this.n <= 8 || !(this.addr & 0x80)) this.sh = ((this.sh << 1) | sda) & 0xFFFFFF; if (this.n === 8) this.addr = this.sh & 255; }
      else if (!scl && pc && this.n >= 8 && (this.addr & 0x80)) { if (this.n === 8) this.val = this.read(this.addr & 127); this.out = (this.val >> (23 - this.n)) & 1; }
    }
    raise(bits) { this.pending |= bits; }
    read(a) {
      const rnd = this.air.rand();
      switch (a) {
        case 0x02: return this.latched;
        case 0x0C: return ((this.pending & this.r[0x3F]) ? 1 : 0) | (this.sqOpen ? 2 : 0);
        case 0x5F: return this.rxFifo.length ? this.rxFifo.shift() : 0;
        case 0x63: return this.quality() > 6 ? 5 + (rnd * 10 | 0) : 40 + (rnd * 60 | 0);
        case 0x64: return this.onAir ? 300 + (rnd * 200 | 0) : 10;   // microphone level: it does not follow received audio
        case 0x0B: return 0xC006 | (this.toneSeen() ? 0x1000 | this.symbol << 8 : 0);
        case 0x65: return this.quality() > 6 ? 10 + (rnd * 16 | 0) : 84 + (rnd * 40 | 0);
        case 0x67: return this.rssi();
        default: return this.r[a];
      }
    }
    quality() { return this.air.signalAt(this.k5, this.freq) - this.air.noiseDbm; } // dB over noise
    rssi() {
      if (!this.rxOn) return 0;
      if (this.k5.seconds - this.rxSince < this.air.rssiSettle) return 40; // reads low until the receiver has settled
      let s = Math.max(this.air.signalAt(this.k5, this.freq), this.air.noiseDbm); const t = this.k5.seconds;
      if (this.air.rssiFall) s = Math.max(s, this.level - (t - this.levelAt) * 1000 * this.air.rssiFall);
      this.level = s; this.levelAt = t;
      const d = s + (this.air.rand() * 5 - 2.5);
      return Math.max(0, Math.min(511, Math.round((d + 160) * 2)));
    }
    write(a, v) {
      if (this.k5.onRfWrite) this.k5.onRfWrite(a, v);
      const old = this.r[a]; this.r[a] = v;
      switch (a) {
        case 0x00: if (v & 0x8000) { const s = this.stats; this.reset(); this.stats = s; } break;
        case 0x09: this.coef[v >> 12] = v & 0xFFF; break;
        case 0x02: this.latched = this.pending & this.r[0x3F]; this.pending = 0; break;
        case 0x5F: if (this.txFifo.length < 128) this.txFifo.push(v & 255, v >> 8); break;
        case 0x59:
          if (v & 0x8000) this.txFifo.length = 0;
          if (v & 0x4000) this.rxFifo.length = 0;
          this.r[a] = v & 0x3FFF; // clear bits read back as 0
          this.armed = !!(v & 0x1000); if (!this.armed) this.rx = null;
          if ((v & 0x0800) && !(old & 0x0800)) this.startTx();
          break;
        case 0x38: case 0x39: if (v !== old) this.rx = null; break;
        case 0x30: if (!(v & 1)) { this.rx = null; } else if (!(old & 1)) this.rxSince = this.k5.seconds; break;
      }
      this.updateAir();
    }
    get toneRunning() { return !!(this.r[0x70] & 0x8000) && !(this.r[0x50] & 0x8000); }
    get keyedTone() { return this.toneRunning && !!(this.r[0x40] & 0x1000); } // tone reaches the FM modulator only with deviation enabled
    /* SelCall detector: is one of the 16 programmed tones present? Follows a tone about 10 ms late. */
    toneSeen() {
      const t = this.r[0x24]; if (!this.rxOn || !(t & 0x20) || (t & 0x10) || this.quality() <= 6) return false;
      const f = this.air.toneAt(this.k5, this.freq, this.air.toneLag); if (!f) return false;
      const i = this.coef.findIndex(c => c > 0 && c < 128 && Math.abs(Math.acos(c / 128) / (2 * Math.PI) * 8463 - f) <= 45); if (i < 0) return false;
      this.symbol = i; return true;
    }
    get leak() { // synthesizer running with the power amplifier off: a weak carrier still gets out; much weaker with the chip's PA gain stage off
      return !this.onAir && (this.r[0x30] & 0xF2) === 0xF2 ? (this.r[0x30] & 8 ? this.air.leakDb : this.air.leakDb + 30) : 999; }
    updateAir() { // transmitter on: PLL + PA gain + TX DSP, and the PA enable line (GPIO1)
      const on = (this.r[0x30] & 0x9A) === (0x9A & 0xFA) && !!(this.r[0x33] & 0x20);
      if (on !== this.onAir) { this.onAir = on; if (!on && this.txPkt) { this.txPkt.cut = true; this.txPkt = null; } }
      const m = !on || !this.toneRunning ? '' : this.r[0x40] & 0x1000 ? 'tone' : 'carrier';
      if (m !== this.morseOn) { if (this.morseOn) this.air.morse(this.k5, this.morseOn, false); if (m) this.air.morse(this.k5, m, true); this.morseOn = m; }
    }
    startTx() {
      if (!(this.r[0x58] & 1)) return;
      const len = (this.r[0x5D] >> 8) + 1, sync = this.sync, byte = 8 / Math.max(1, this.baud);
      const data = this.txFifo.splice(0, len); while (data.length < len) data.push(0);
      const pre = ((this.r[0x59] >> 4) & 15) + 1;
      const pkt = { freq: this.freq, baud: this.baud, mode: this.mode, sync, data, byte, syncAt: (pre + sync.length) * byte, dur: (pre + sync.length + len) * byte, cut: false };
      this.stats.tx++;
      this.k5.after(pkt.dur, () => { this.raise(IRQ.TX_DONE); if (this.txPkt === pkt) this.txPkt = null; });
      if (this.onAir) { this.txPkt = pkt; this.air.transmit(this.k5, pkt); }
    }
    incoming(pkt, from, entry) {
      const skew = from.cycles - this.k5.cycles;
      this.k5.after(pkt.syncAt + skew / HZ, () => {
        const why = !this.rxOn ? 'receiver off/asleep' : Math.abs(this.freq - pkt.freq) > 600 ? 'tuned elsewhere'
          : !this.armed || !(this.r[0x58] & 1) ? 'modem not listening' : this.baud !== pkt.baud || this.mode !== pkt.mode ? 'different modulation'
          : this.sync.join() !== pkt.sync.join() ? 'different sync word' : pkt.cut ? 'transmission cut' : this.rx ? 'busy' : null;
        const res = { radio: this.k5.name, result: why ? 'missed: ' + why : 'receiving' };
        entry.heardBy.push(res);
        if (why) { this.stats.missed++; return; }
        const want = (this.r[0x5D] >> 8) + 1, words = want >> 1, rx = this.rx = { pkt };
        this.raise(IRQ.SYNC);
        const flip = b => { if (this.air.ber > 0) for (let i = 0; i < 8; i++) if (this.air.rand() < this.air.ber) b ^= 1 << i; return b; };
        const at = i => i < pkt.data.length && !pkt.cut ? flip(pkt.data[i]) : (this.air.rand() * 256) | 0; // after the data: noise
        let i = 0;
        const next = () => {
          if (this.rx !== rx) { res.result = 'lost: receiver retuned or slept mid-packet'; return; }
          if (this.rxFifo.length < 64) this.rxFifo.push(at(i * 2) | (at(i * 2 + 1) << 8));
          i++;
          if (this.rxFifo.length >= Math.max(1, this.r[0x5E] & 7)) this.raise(IRQ.FIFO);
          if (i < words) this.k5.after(2 * pkt.byte, next);
          else { this.raise(IRQ.RX_DONE); this.rx = null; this.armed = false; this.stats.rx++; res.result = 'received'; }
        };
        this.k5.after(2 * pkt.byte, next);
      });
    }
    tick() { // every 5 ms: squelch
      if (!this.rxOn) { this.sqOpen = false; return; }
      const rssi = this.rssi() >> 0, noise = this.read(0x65), t = this.r[0x78], n = this.r[0x4F];
      if (!this.sqOpen && rssi >= (t >> 8) && noise <= (n & 127)) { this.sqOpen = true; this.raise(IRQ.SQ_OPEN); }
      else if (this.sqOpen && (rssi < (t & 255) || noise > ((n >> 8) & 127))) { this.sqOpen = false; this.raise(IRQ.SQ_CLOSE); }
    }
  }

  // ---------------------------------------------------------------- keypad
  const KEYS = { // name: [row pin on GPIOA (3..6), column pin (10..13) or null = straight to ground]
    SIDE1: [3, null], SIDE2: [4, null],
    MENU: [3, 10], 1: [4, 10], 4: [5, 10], 7: [6, 10],
    UP: [3, 11], 2: [4, 11], 5: [5, 11], 8: [6, 11],
    DOWN: [3, 12], 3: [4, 12], 6: [5, 12], 9: [6, 12],
    EXIT: [3, 13], '*': [4, 13], 0: [5, 13], F: [6, 13],
  };

  /* A sane "factory" memory chip: 433.500 MHz on both VFOs, messenger on, plus
   * typical calibration values. Not a copy of any real radio; load your own dump
   * for exact behaviour. */
  function defaultEeprom() {
    const e = new Uint8Array(0x2000).fill(0xFF), put = (a, ...b) => e.set(b, a), w = (a, ...v) => v.forEach((x, i) => { e[a + i * 2] = x & 255; e[a + i * 2 + 1] = x >> 8; });
    for (const base of [0x0D20, 0x0D30]) { const f = 43350000; put(base, f & 255, (f >> 8) & 255, (f >> 16) & 255, f >>> 24, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0); }
    put(0x0D60 + 200 + 5, 0x05);
    put(0x0E70, 0, 2, 1, 0, 0, 0, 4, 4);                 // squelch 2, VOX off
    put(0x0E78, 10, 1, 0, 0, 0, 5, 0xFF, 1);             // backlight, display freq, battery save off, dual watch off
    put(0x0E80, 205, 0, 205, 205, 0, 205, 0xFF, 0xFF);   // both VFOs on band 6
    put(0x0E90, 1, 5, 1, 6, 0, 1, 0, 1);                 // beep on
    put(0x0E98, 0xFF, 0xFF, 0xFF, 0xFF, 0, 0, 0, 0);     // no RX offset
    put(0x0EA0, 4, 1, 0, 0b00100011);                    // messenger: receive + ack, AFSK 1200, no encryption
    put(0x0EA8, 0, 0, 0xFF, 0, 0, 50);
    put(0x0F30, ...Array.from({ length: 16 }, (_, i) => i + 1));
    put(0x0F40, 0, 0, 0, 0, 0, 1, 0, 0xFF);
    for (const [base, open] of [[0x1E00, 150], [0x1E60, 150]]) for (let l = 0; l < 10; l++) {
      put(base + l, open + l * 5); put(base + 16 + l, 88 + l * 4); put(base + 32 + l, 45 - l * 2); put(base + 48 + l, 60 - l * 2); put(base + 64 + l, 90 - l * 5); put(base + 80 + l, 100 - l * 5);
    }
    for (const a of [0x1EC0, 0x1EC8]) w(a, 110, 130, 150, 170);
    for (let b = 0; b < 7; b++) put(0x1ED0 + b * 16, 40, 40, 40, 80, 80, 80, 130, 130, 130);
    w(0x1F40, 1300, 1722, 1810, 1900, 2000, 2300);
    put(0x1F88, 4, 0, 0x46, 0, 0x50, 0, 0x2C, 0x0E);
    return e;
  }

  // ---------------------------------------------------------------- the radio
  class Radio {
    constructor({ firmware, eeprom, air, name = 'A' }) {
      this.name = name; this.air = air || new Air(); this.air.radios.push(this);
      this.flash = new Uint8Array(FLASH_SIZE).fill(0xFF); this.f16 = new Uint16Array(this.flash.buffer); this.f32 = new Int32Array(this.flash.buffer);
      this.ram = new Uint8Array(RAM_SIZE); this.r16 = new Uint16Array(this.ram.buffer); this.r32 = new Int32Array(this.ram.buffer);
      this.eeprom = new Uint8Array(0x2000); this.eeprom.set((eeprom || defaultEeprom()).subarray(0, 0x2000));
      this.lcd = new ST7565(); this.fm = new BK1080(); this.rf = new BK4819(this, this.air); this.i2c = new I2CBus(this.eeprom, this.fm);
      this.keys = new Set(); this.batteryVolts = 8.0; this.uart = ''; this.onUart = null; this.onReset = null;
      this.R = new Int32Array(16); this.cycles = 0; this.morse = { entry: null, start: null, end: 0, fresh: false };
      this.loadFirmware(firmware);
    }
    loadFirmware(bin) {
      if (bin.length > 0xF000) throw new Error('firmware is ' + bin.length + ' bytes, the radio only has room for 61440');
      this.flash.fill(0xFF); this.flash.set(bin); this.reset();
    }
    reset() {
      this.ram.fill(0); this.events = []; this.fault = null; this.powered = true; this.inIrq = false; this.primask = 0;
      this.gpio = [[0, 0], [0, 0], [0, 0]]; this.io = new Map(); this.uartIdx = 0; this.tickCtrl = 0; this.tickLoad = 0; this.tickStart = 0; this.nextTick = Infinity; this.crc = 0;
      this.lcd.ram.fill(0); this.lcd.reset(); this.rf.reset(); this.maxStack = RAM_BASE + RAM_SIZE; this.bootCycle = this.cycles;
      this.R.fill(0); this.R[13] = this.f32[0]; this.R[15] = this.f32[1] & ~1; this.N = this.Z = this.C = this.V = 0;
      this.nextRfTick = this.cycles + 240000;
    }
    get seconds() { return this.cycles / HZ; }
    press(k) { if (k !== 'PTT' && !KEYS[k]) throw new Error('no such key: ' + k); this.keys.add(String(k)); }
    release(k) { this.keys.delete(String(k)); }
    get led() { const g = this.rf.r[0x33]; return this.rf.onAir || (g & 2) ? 'red' : g & 1 ? 'green' : 'off'; }
    get flashlight() { return !!(this.gpio[2][0] & 8); }
    get backlight() { return Math.min(1, ((this.io.get(0x400B4020) || 0) & 1023) / 1023); }
    get tone() { // Hz of a beep currently reaching the speaker, or 0
      const r = this.rf.r; return (this.gpio[2][0] & 16) && ((r[0x47] >> 8) & 15) === 3 && (r[0x70] & 0x8000) && !(r[0x50] & 0x8000) ? Math.round(r[0x71] / 10.32444) : 0;
    }
    after(sec, fn) { const t = this.cycles + Math.max(0, sec) * HZ, e = this.events; let i = e.length; while (i > 0 && e[i - 1].t < t) i--; e.splice(i, 0, { t, fn }); } // soonest last
    serialIn(bytes) { // through DMA channel 0 as on the real radio
      const dst = this.io.get(0x4000110C) || 0, len = (((this.io.get(0x40001100) || 0) >> 1) & 0xFFF) + 1;
      for (const b of bytes) { const a = dst - RAM_BASE + this.uartIdx; if (a >= 0 && a < RAM_SIZE) this.ram[a] = b; this.uartIdx = (this.uartIdx + 1) % len; }
    }
    die(msg) { throw new Fault(msg); }

    // ---- peripherals
    pinsA() {
      const [d, dir] = this.gpio[0]; let v = d & dir | (~dir & 0xFFFF);
      for (const k of this.keys) { const m = KEYS[k]; if (m && (m[1] === null || ((dir >> m[1]) & 1 && !((d >> m[1]) & 1)))) v &= ~(1 << m[0]); }
      if (!((dir >> 11) & 1) && !this.i2c.drive) v &= ~(1 << 11);
      return v;
    }
    ioRead(a) {
      a >>>= 0;
      switch (a) {
        case 0x40060000: return this.pinsA();
        case 0x40060800: return this.gpio[1][0];
        case 0x40061000: { const [d, dir] = this.gpio[2]; let v = d; if (!(dir & 4)) v = (v & ~4) | (this.rf.out << 2); return this.keys.has('PTT') ? v & ~32 : v | 32; }
        case 0x40060004: return this.gpio[0][1]; case 0x40060804: return this.gpio[1][1]; case 0x40061004: return this.gpio[2][1];
        case 0x400B8014: case 0x400B8018: return 0;                 // SPI always ready
        case 0x4006B814: return 0;                                  // UART never full
        case 0x40001110: return this.uartIdx;
        case 0x4000300C: return this.crc;
        case 0xE000E010: return this.tickCtrl; case 0xE000E014: return this.tickLoad;
        case 0xE000E018: return this.tickCtrl & 1 ? this.tickLoad - ((this.cycles - this.tickStart) % (this.tickLoad + 1)) : 0;
      }
      if (a >= 0x400BA010 && a < 0x400BA090) { // ADC channels: {status, data}
        if (!(a & 4)) return 1;
        const ch = (a - 0x400BA010) >> 3, cal = this.eeprom[0x1F46] | (this.eeprom[0x1F47] << 8);
        return ch === 4 ? Math.round(this.batteryVolts * 100 * cal / 760) & 4095 : 0;
      }
      if (a >= 0x40000000 && a < 0x40100000 || a >= 0xE0000000) return this.io.get(a) || 0;
      return this.die('read from unmapped address 0x' + hex(a));
    }
    ioWrite(a, v) {
      a >>>= 0;
      switch (a) {
        case 0x40060000: case 0x40060004: { const g = this.gpio[0]; g[(a >> 2) & 1] = v; this.i2c.update((g[0] >> 10) & 1, (g[1] >> 11) & 1 ? (g[0] >> 11) & 1 : 1); return; }
        case 0x40060800: this.gpio[1][0] = v; return; case 0x40060804: this.gpio[1][1] = v; return;
        case 0x40061000: this.gpio[2][0] = v; this.rf.pins(v & 1, (v >> 1) & 1, (v >> 2) & 1); return;
        case 0x40061004: this.gpio[2][1] = v; return;
        case 0x400B8004: if ((this.gpio[1][0] >> 9) & 1) this.lcd.data(v & 255); else this.lcd.command(v & 255); return;
        case 0x4006B808: this.uart = (this.uart + String.fromCharCode(v & 255)).slice(-4096); if (this.onUart) this.onUart(v & 255); return;
        case 0x40003000: if ((v & 1) && !((this.io.get(a) || 0) & 1)) this.crc = (this.io.get(0x40003004) || 0) & 0xFFFF; break;
        case 0x40003008: { let c = this.crc ^ ((v & 255) << 8); for (let i = 0; i < 8; i++) c = c & 0x8000 ? (c << 1) ^ 0x1021 : c << 1; this.crc = c & 0xFFFF; return; }
        case 0xE000E010: this.tickCtrl = v & 7; this.armTick(); return;
        case 0xE000E014: this.tickLoad = v & 0xFFFFFF; return;
        case 0xE000E018: this.tickStart = this.cycles; this.armTick(); return;
        case 0xE000ED0C: if ((v & 0xFFFF0004) === ((0x05FA0004) | 0)) this.wantReset = true; return;
      }
      if (a >= 0x40000000 && a < 0x40100000 || a >= 0xE0000000) { this.io.set(a, v); return; }
      this.die('write to unmapped address 0x' + hex(a));
    }
    armTick() { const p = this.tickLoad + 1; this.nextTick = (this.tickCtrl & 3) === 3 ? this.tickStart + (Math.floor((this.cycles - this.tickStart) / p) + 1) * p : Infinity; }

    // ---- memory
    rd32(a) { if (a & 3) this.die('unaligned 32-bit read at 0x' + hex(a)); const o = a - RAM_BASE; if (o >= 0 && o < RAM_SIZE) return this.r32[o >> 2]; if (a >= 0 && a < FLASH_SIZE) return this.f32[a >> 2]; return this.ioRead(a) | 0; }
    rd16(a) { if (a & 1) this.die('unaligned 16-bit read at 0x' + hex(a)); const o = a - RAM_BASE; if (o >= 0 && o < RAM_SIZE) return this.r16[o >> 1]; if (a >= 0 && a < FLASH_SIZE) return this.f16[a >> 1]; return (this.ioRead(a & ~3) >>> ((a & 2) * 8)) & 0xFFFF; }
    rd8(a) { const o = a - RAM_BASE; if (o >= 0 && o < RAM_SIZE) return this.ram[o]; if (a >= 0 && a < FLASH_SIZE) return this.flash[a]; return (this.ioRead(a & ~3) >>> ((a & 3) * 8)) & 0xFF; }
    wr32(a, v) { if (a & 3) this.die('unaligned 32-bit write at 0x' + hex(a)); const o = a - RAM_BASE; if (o >= 0 && o < RAM_SIZE) this.r32[o >> 2] = v; else if (a >= 0 && a < 0x20000000) this.die('write to flash address 0x' + hex(a)); else this.ioWrite(a, v); }
    wr16(a, v) { if (a & 1) this.die('unaligned 16-bit write at 0x' + hex(a)); const o = a - RAM_BASE; if (o >= 0 && o < RAM_SIZE) this.r16[o >> 1] = v; else this.wrNarrow(a, v & 0xFFFF, 0xFFFF); }
    wr8(a, v) { const o = a - RAM_BASE; if (o >= 0 && o < RAM_SIZE) this.ram[o] = v; else this.wrNarrow(a, v & 0xFF, 0xFF); }
    wrNarrow(a, v, m) { if (a >= 0 && a < 0x20000000) this.die('write to flash address 0x' + hex(a)); const s = (a & 3) * 8, w = a & ~3; this.ioWrite(w, (this.ioRead(w) & ~(m << s)) | (v << s)); }

    // ---- exceptions
    enterIrq(vec) {
      const R = this.R; let sp = R[13], pad = sp & 4 ? 1 : 0; sp = (sp - 32 - (pad ? 4 : 0)) | 0;
      const psr = ((this.N << 31) | (this.Z << 30) | (this.C << 29) | (this.V << 28) | (pad << 9)) | 0;
      [R[0], R[1], R[2], R[3], R[12], R[14], R[15], psr].forEach((v, i) => this.wr32(sp + i * 4, v));
      R[13] = sp; R[14] = -7; R[15] = this.f32[vec] & ~1; this.inIrq = true; this.cycles += 16;
    }
    leaveIrq() {
      const R = this.R, sp = R[13], g = i => this.rd32(sp + i * 4); R[0] = g(0); R[1] = g(1); R[2] = g(2); R[3] = g(3); R[12] = g(4); R[14] = g(5); R[15] = g(6) & ~1;
      const p = g(7); this.N = p >>> 31; this.Z = (p >>> 30) & 1; this.C = (p >>> 29) & 1; this.V = (p >>> 28) & 1; R[13] = (sp + 32 + (p & 512 ? 4 : 0)) | 0; this.inIrq = false; this.cycles += 16;
    }

    /* run for about n CPU cycles */
    run(n) {
      if (!this.powered || this.fault) { this.cycles += n; return; }
      const end = this.cycles + n;
      try {
        while (this.cycles < end) {
          const ev = this.events;
          while (ev.length && ev[ev.length - 1].t <= this.cycles) ev.pop().fn();
          if (this.cycles >= this.nextRfTick) { this.nextRfTick += 240000; this.rf.tick(); }
          if (this.cycles >= this.nextTick) { this.tickPending = true; this.armTick(); }
          if (this.tickPending && !this.inIrq && !this.primask) { this.tickPending = false; this.enterIrq(15); }
          this.exec(Math.min(end, this.nextTick, this.nextRfTick, ev.length ? ev[ev.length - 1].t : Infinity));
          if (this.R[13] < this.maxStack) this.maxStack = this.R[13];
          if (this.wantReset) { this.wantReset = false; this.reset(); if (this.onReset) this.onReset(); }
        }
      } catch (e) {
        if (!(e instanceof Fault)) throw e;
        this.fault = { msg: e.message, pc: this.R[15], lr: this.R[14] >>> 0, regs: Array.from(this.R, x => hex(x)) };
      }
    }

    exec(until) {
      const R = this.R, F = this.f16; let N = this.N, Z = this.Z, C = this.C, V = this.V, pc = R[15], cyc = this.cycles;
      const start = pc; let a, b, res, op = 0, d, u;
      // MMIO needs up-to-date time; R[15] is kept for fault reports
      try {
        while (cyc < until) {
          op = F[pc >>> 1]; R[15] = pc; pc += 2; cyc++;
          switch (op >>> 11) {
            case 0: { const s = (op >> 6) & 31; a = R[(op >> 3) & 7]; if (s) { C = (a >>> (32 - s)) & 1; a <<= s; } R[op & 7] = a; N = a >>> 31; Z = a === 0 ? 1 : 0; break; }
            case 1: { const s = (op >> 6) & 31; a = R[(op >> 3) & 7]; if (s) { C = (a >>> (s - 1)) & 1; a = a >>> s | 0; } else { C = a >>> 31; a = 0; } R[op & 7] = a; N = a >>> 31; Z = a === 0 ? 1 : 0; break; }
            case 2: { const s = (op >> 6) & 31; a = R[(op >> 3) & 7]; if (s) { C = (a >>> (s - 1)) & 1; a >>= s; } else { C = a >>> 31; a >>= 31; } R[op & 7] = a; N = a >>> 31; Z = a === 0 ? 1 : 0; break; }
            case 3: { a = R[(op >> 3) & 7]; b = op & 0x400 ? (op >> 6) & 7 : R[(op >> 6) & 7];
              if (op & 0x200) { res = (a - b) | 0; C = (a >>> 0) >= (b >>> 0) ? 1 : 0; V = ((a ^ b) & (a ^ res)) >>> 31; }
              else { res = (a + b) | 0; C = (res >>> 0) < (a >>> 0) ? 1 : 0; V = (~(a ^ b) & (a ^ res)) >>> 31; }
              R[op & 7] = res; N = res >>> 31; Z = res === 0 ? 1 : 0; break; }
            case 4: a = op & 255; R[(op >> 8) & 7] = a; N = 0; Z = a === 0 ? 1 : 0; break;
            case 5: a = R[(op >> 8) & 7]; b = op & 255; res = (a - b) | 0; C = (a >>> 0) >= b ? 1 : 0; V = ((a ^ b) & (a ^ res)) >>> 31; N = res >>> 31; Z = res === 0 ? 1 : 0; break;
            case 6: d = (op >> 8) & 7; a = R[d]; b = op & 255; res = (a + b) | 0; C = (res >>> 0) < (a >>> 0) ? 1 : 0; V = (~(a ^ b) & (a ^ res)) >>> 31; R[d] = res; N = res >>> 31; Z = res === 0 ? 1 : 0; break;
            case 7: d = (op >> 8) & 7; a = R[d]; b = op & 255; res = (a - b) | 0; C = (a >>> 0) >= b ? 1 : 0; V = ((a ^ b) & (a ^ res)) >>> 31; R[d] = res; N = res >>> 31; Z = res === 0 ? 1 : 0; break;
            case 8:
              if (!(op & 0x400)) { // data processing
                d = op & 7; a = R[d]; b = R[(op >> 3) & 7];
                switch ((op >> 6) & 15) {
                  case 0: res = R[d] = a & b; break;
                  case 1: res = R[d] = a ^ b; break;
                  case 2: b &= 255; if (b) { if (b < 32) { C = (a >>> (32 - b)) & 1; a <<= b; } else { C = b === 32 ? a & 1 : 0; a = 0; } } res = R[d] = a; break;
                  case 3: b &= 255; if (b) { if (b < 32) { C = (a >>> (b - 1)) & 1; a = a >>> b | 0; } else { C = b === 32 ? a >>> 31 : 0; a = 0; } } res = R[d] = a; break;
                  case 4: b &= 255; if (b) { if (b < 32) { C = (a >>> (b - 1)) & 1; a >>= b; } else { C = a >>> 31; a >>= 31; } } res = R[d] = a; break;
                  case 5: u = (a >>> 0) + (b >>> 0) + C; res = u | 0; C = u > 4294967295 ? 1 : 0; V = (~(a ^ b) & (a ^ res)) >>> 31; R[d] = res; break;
                  case 6: b = ~b; u = (a >>> 0) + (b >>> 0) + C; res = u | 0; C = u > 4294967295 ? 1 : 0; V = (~(a ^ b) & (a ^ res)) >>> 31; R[d] = res; break;
                  case 7: b &= 255; if (b) { b &= 31; if (b) a = (a >>> b) | (a << (32 - b)); C = a >>> 31; } res = R[d] = a; break;
                  case 8: res = a & b; break;
                  case 9: res = (-b) | 0; C = b === 0 ? 1 : 0; V = (b & res) >>> 31; R[d] = res; break;
                  case 10: res = (a - b) | 0; C = (a >>> 0) >= (b >>> 0) ? 1 : 0; V = ((a ^ b) & (a ^ res)) >>> 31; break;
                  case 11: res = (a + b) | 0; C = (res >>> 0) < (a >>> 0) ? 1 : 0; V = (~(a ^ b) & (a ^ res)) >>> 31; break;
                  case 12: res = R[d] = a | b; break;
                  case 13: res = R[d] = Math.imul(a, b); break;
                  case 14: res = R[d] = a & ~b; break;
                  default: res = R[d] = ~b;
                }
                N = res >>> 31; Z = res === 0 ? 1 : 0;
              } else { // high registers, BX
                d = (op & 7) | ((op >> 4) & 8); const m = (op >> 3) & 15; b = m === 15 ? pc + 2 : R[m];
                switch ((op >> 8) & 3) {
                  case 0: a = d === 15 ? pc + 2 : R[d]; a = (a + b) | 0; if (d === 15) { pc = a & ~1; cyc += 2; } else R[d] = d === 13 ? a & ~3 : a; break;
                  case 1: a = R[d]; res = (a - b) | 0; C = (a >>> 0) >= (b >>> 0) ? 1 : 0; V = ((a ^ b) & (a ^ res)) >>> 31; N = res >>> 31; Z = res === 0 ? 1 : 0; break;
                  case 2: if (d === 15) { pc = b & ~1; cyc += 2; } else R[d] = d === 13 ? b & ~3 : b; break;
                  default: {
                    cyc += 2;
                    if (op & 0x80) R[14] = pc | 1;
                    if ((b >>> 0) >= 0xFFFFFFF0 && this.inIrq) { this.cycles = cyc; this.leaveIrq(); cyc = this.cycles; N = this.N; Z = this.Z; C = this.C; V = this.V; pc = R[15]; if (this.tickPending) until = 0; }
                    else { if (!(b & 1)) this.die('jump to non-Thumb address 0x' + hex(b)); pc = b & ~1; }
                  }
                }
              }
              break;
            case 9: cyc++; R[(op >> 8) & 7] = this.rd32(((pc + 2) & ~3) + (op & 255) * 4); break;
            case 10: case 11: { cyc++; this.cycles = cyc; a = (R[(op >> 3) & 7] + R[(op >> 6) & 7]) | 0; d = op & 7;
              switch ((op >> 9) & 7) {
                case 0: this.wr32(a, R[d]); break; case 1: this.wr16(a, R[d]); break; case 2: this.wr8(a, R[d]); break;
                case 3: R[d] = this.rd8(a) << 24 >> 24; break; case 4: R[d] = this.rd32(a); break; case 5: R[d] = this.rd16(a); break;
                case 6: R[d] = this.rd8(a); break; default: R[d] = this.rd16(a) << 16 >> 16;
              } break; }
            case 12: cyc++; this.cycles = cyc; this.wr32((R[(op >> 3) & 7] + ((op >> 4) & 124)) | 0, R[op & 7]); if (this.wantReset) until = 0; if (this.nextTick < until) until = this.nextTick; break;
            case 13: cyc++; this.cycles = cyc; R[op & 7] = this.rd32((R[(op >> 3) & 7] + ((op >> 4) & 124)) | 0); break;
            case 14: cyc++; this.cycles = cyc; this.wr8((R[(op >> 3) & 7] + ((op >> 6) & 31)) | 0, R[op & 7]); break;
            case 15: cyc++; this.cycles = cyc; R[op & 7] = this.rd8((R[(op >> 3) & 7] + ((op >> 6) & 31)) | 0); break;
            case 16: cyc++; this.cycles = cyc; this.wr16((R[(op >> 3) & 7] + ((op >> 5) & 62)) | 0, R[op & 7]); break;
            case 17: cyc++; this.cycles = cyc; R[op & 7] = this.rd16((R[(op >> 3) & 7] + ((op >> 5) & 62)) | 0); break;
            case 18: cyc++; this.wr32((R[13] + (op & 255) * 4) | 0, R[(op >> 8) & 7]); break;
            case 19: cyc++; R[(op >> 8) & 7] = this.rd32((R[13] + (op & 255) * 4) | 0); break;
            case 20: R[(op >> 8) & 7] = ((pc + 2) & ~3) + (op & 255) * 4; break;
            case 21: R[(op >> 8) & 7] = (R[13] + (op & 255) * 4) | 0; break;
            case 22: case 23:
              switch ((op >> 8) & 15) {
                case 0: a = (op & 127) * 4; R[13] = op & 128 ? R[13] - a : R[13] + a; break;
                case 2: a = R[(op >> 3) & 7]; d = op & 7; switch ((op >> 6) & 3) { case 0: R[d] = a << 16 >> 16; break; case 1: R[d] = a << 24 >> 24; break; case 2: R[d] = a & 0xFFFF; break; default: R[d] = a & 0xFF; } break;
                case 4: case 5: a = R[13]; if (op & 256) { a -= 4; this.wr32(a, R[14]); cyc++; } for (d = 7; d >= 0; d--) if (op & (1 << d)) { a -= 4; this.wr32(a, R[d]); cyc++; } R[13] = a; if (a < this.maxStack) this.maxStack = a; break;
                case 6: this.primask = op & 16 ? 1 : 0; if (!this.primask) until = Math.min(until, cyc + 1); break;
                case 10: a = R[(op >> 3) & 7]; d = op & 7; switch ((op >> 6) & 3) { case 0: R[d] = (a >>> 24) | ((a >>> 8) & 0xFF00) | ((a << 8) & 0xFF0000) | (a << 24); break; case 1: R[d] = ((a >>> 8) & 0x00FF00FF) | ((a << 8) & 0xFF00FF00); break; case 3: R[d] = (((a >>> 8) & 0xFF) | ((a & 0xFF) << 8)) << 16 >> 16; break; default: this.die('undefined instruction'); } break;
                case 12: case 13: a = R[13]; for (d = 0; d < 8; d++) if (op & (1 << d)) { R[d] = this.rd32(a); a += 4; cyc++; }
                  if (op & 256) { b = this.rd32(a); a += 4; R[13] = a; cyc += 3;
                    if ((b >>> 0) >= 0xFFFFFFF0 && this.inIrq) { this.cycles = cyc; this.leaveIrq(); cyc = this.cycles; N = this.N; Z = this.Z; C = this.C; V = this.V; pc = R[15]; if (this.tickPending) until = 0; }
                    else { if (!(b & 1)) this.die('return to bad address 0x' + hex(b) + ' (stack corrupted?)'); pc = b & ~1; } }
                  else R[13] = a; break;
                case 14: this.die('breakpoint'); break;
                case 15: break; // NOP and other hints
                default: this.die('undefined instruction 0x' + hex(op, 4));
              } break;
            case 24: d = (op >> 8) & 7; a = R[d]; for (let i = 0; i < 8; i++) if (op & (1 << i)) { this.cycles = ++cyc; this.wr32(a, R[i]); a = (a + 4) | 0; } R[d] = a; break;
            case 25: d = (op >> 8) & 7; a = R[d]; for (let i = 0; i < 8; i++) if (op & (1 << i)) { this.cycles = ++cyc; R[i] = this.rd32(a); a = (a + 4) | 0; } if (!(op & (1 << d))) R[d] = a; break;
            case 26: case 27: { let t;
              switch ((op >> 8) & 15) {
                case 0: t = Z; break; case 1: t = !Z; break; case 2: t = C; break; case 3: t = !C; break; case 4: t = N; break; case 5: t = !N; break; case 6: t = V; break; case 7: t = !V; break;
                case 8: t = C && !Z; break; case 9: t = !C || Z; break; case 10: t = N === V; break; case 11: t = N !== V; break; case 12: t = !Z && N === V; break; case 13: t = Z || N !== V; break;
                default: this.die(op & 256 ? 'SVC' : 'undefined instruction 0x' + hex(op, 4));
              }
              if (t) { pc += 2 + (op << 24 >> 23); cyc += 2; } break; }
            case 28: a = 2 + (op << 21 >> 20); pc += a; cyc += 2; if (a === -2) { this.die(this.inIrq ? 'firmware hung in an exception handler' : 'firmware stopped in an endless loop'); } break;
            case 30: { const o2 = F[pc >>> 1]; pc += 2;
              if ((o2 & 0xD000) === 0xD000) { const s = (op >> 10) & 1, i1 = ~((o2 >> 13) ^ s) & 1, i2 = ~((o2 >> 11) ^ s) & 1; R[14] = pc | 1; pc = pc + (((s ? -1 : 0) << 24) | (i1 << 23) | (i2 << 22) | ((op & 1023) << 12) | ((o2 & 2047) << 1)); cyc += 3; }
              else if ((op & 0xFFF0) === 0xF3B0) { /* DSB / DMB / ISB */ }
              else if ((op & 0xFFF0) === 0xF380) { if ((o2 & 255) === 16) this.primask = R[op & 15] & 1; if ((o2 & 255) === 8) R[13] = R[op & 15] & ~3; }
              else if (op === 0xF3EF) { const s = o2 & 255; R[(o2 >> 8) & 15] = s === 16 ? this.primask : s === 8 ? R[13] : s === 5 ? (this.inIrq ? 15 : 0) : 0; }
              else this.die('undefined instruction 0x' + hex(op, 4)); break; }
            default: this.die('undefined instruction 0x' + hex(op, 4));
          }
        }
        R[15] = pc;
      } finally { this.N = N; this.Z = Z; this.C = C; this.V = V; this.cycles = cyc; }
    }
  }

  const MORSE = { A: '.-', B: '-...', C: '-.-.', D: '-..', E: '.', F: '..-.', G: '--.', H: '....', I: '..', J: '.---', K: '-.-', L: '.-..', M: '--', N: '-.', O: '---', P: '.--.', Q: '--.-', R: '.-.', S: '...', T: '-', U: '..-', V: '...-', W: '.--', X: '-..-', Y: '-.--', Z: '--..',
    0: '-----', 1: '.----', 2: '..---', 3: '...--', 4: '....-', 5: '.....', 6: '-....', 7: '--...', 8: '---..', 9: '----.', '.': '.-.-.-', ',': '--..--', '?': '..--..', '!': '-.-.--', '/': '-..-.', '=': '-...-' };
  /* text -> [[start, length]] in seconds. jitter = random spread of every length, 0.2 = +-20 % (a human fist) */
  function morseMarks(text, wpm, { start = 0, jitter = 0, rand = Math.random } = {}) {
    const dit = 1.2 / wpm, j = n => n * dit * (1 + (rand() * 2 - 1) * jitter), out = []; let t = start;
    for (const word of text.toUpperCase().split(' ')) { for (const c of word) { for (const e of MORSE[c] || '') { const d = j(e === '-' ? 3 : 1); out.push([t, d]); t += d + j(1); } t += j(2); } t += j(4); }
    return out;
  }
  /* marks -> {code, text, wpm}, judged with the whole over in view; independent of the firmware's own decoder */
  function readMarks(marks) {
    if (!marks.length) return { code: '', text: '', wpm: 0 };
    const len = marks.map(m => m[1]), lo = Math.min(...len), hi = Math.max(...len), gaps = marks.slice(1).map((m, i) => m[0] - marks[i][0] - marks[i][1]);
    const dit = hi > 2 * lo ? lo : Math.min(lo, ...gaps); let code = '';
    marks.forEach((m, i) => { code += m[1] > 2 * dit ? '-' : '.'; const g = gaps[i]; if (g > 5 * dit) code += ' / '; else if (g > 2 * dit) code += ' '; });
    const back = Object.fromEntries(Object.entries(MORSE).map(([k, v]) => [v, k]));
    return { code, text: code.split(' / ').map(w => w.split(' ').map(c => back[c] || '*').join('')).join(' '), wpm: 1.2 / dit };
  }

  /* text -> multi-tap key presses as the messenger expects them (upper case mode) */
  const T9 = { ' ': ['0', 1] };
  ['ABC', 'DEF', 'GHI', 'JKL', 'MNO', 'PQRS', 'TUV', 'WXYZ'].forEach((s, i) => [...s].forEach((c, j) => { T9[c] = [String(i + 2), j + 1]; }));
  [...',.?!'].forEach((c, j) => { T9[c] = ['1', j + 1]; });
  function keystrokes(text, cw = false) { // [{key, wait}] - wait = pause in seconds before pressing
    const out = []; let prev = '', digits = false; // * steps through the letter modes: two in the CW screen, three in the messenger
    const mode = d => { if (d !== digits) { for (let i = d && !cw ? 2 : 1; i > 0; i--) out.push({ key: '*', wait: 0 }); digits = d; prev = ''; } };
    for (const c of text.toUpperCase() + '\n') {
      if (c === '\n') { mode(false); break; }
      if (c >= '0' && c <= '9') { mode(true); out.push({ key: c, wait: 0 }); continue; }
      if (!T9[c]) continue; mode(false); const [key, n] = T9[c]; for (let i = 0; i < n; i++) out.push({ key, wait: i === 0 && key === prev && key !== '0' ? 1.2 : 0 }); prev = key; }
    return out;
  }

  return { Radio, Air, defaultEeprom, KEYS, HZ, keystrokes, morseMarks, readMarks };
});
