/* Helpers for scripting emulated radios from Node (used by test.cjs). */
const fs = require('fs'), path = require('path');
const K5 = require('./k5.js');
const DIR = process.env.K5_FW_DIR || path.join(__dirname, '../compiled-firmware/work');

function symbols(file) { // ELF32 symbol table -> {name: {addr, size}}
  const b = fs.readFileSync(file), sh = b.readUInt32LE(32), n = b.readUInt16LE(48), out = {};
  const sec = i => ({ type: b.readUInt32LE(sh + i * 40 + 4), off: b.readUInt32LE(sh + i * 40 + 16), size: b.readUInt32LE(sh + i * 40 + 20), link: b.readUInt32LE(sh + i * 40 + 24) });
  for (let i = 0; i < n; i++) { const s = sec(i); if (s.type !== 2) continue; const str = sec(s.link).off;
    for (let o = s.off; o < s.off + s.size; o += 16) { const p = str + b.readUInt32LE(o), name = b.toString('latin1', p, b.indexOf(0, p)); if (name) out[name.replace(/\.(lto_priv|constprop|isra|part).*$/, '')] = { addr: b.readUInt32LE(o + 4), size: b.readUInt32LE(o + 8) }; } }
  return out;
}

class Lab {
  constructor(names = ['A'], { eeprom } = {}) {
    this.air = new K5.Air(); this.sym = symbols(path.join(DIR, 'firmware.elf'));
    const firmware = fs.readFileSync(path.join(DIR, 'firmware.bin'));
    for (const n of names) this[n] = new K5.Radio({ firmware, air: this.air, name: n, eeprom: eeprom && eeprom(n) });
  }
  run(s) { this.air.run(s); for (const r of this.air.radios) if (r.fault) throw new Error(`radio ${r.name} crashed: ${r.fault.msg} in ${this.where(r.fault.pc)}, called from ${this.where(r.fault.lr)}`); return this; }
  where(pc) { let best = '?', at = -1; for (const [n, s] of Object.entries(this.sym)) { const a = s.addr & ~1; if (s.size && a <= pc && pc < a + s.size && a > at) { best = n; at = a; } } return `${best} (0x${(pc >>> 0).toString(16)})`; }
  tap(r, key, hold = 0.12, gap = 0.18) { r.press(key); this.run(hold); r.release(key); this.run(gap); return this; }
  type(r, text, cw) { for (const k of K5.keystrokes(text, cw)) { if (k.wait) this.run(k.wait); this.tap(r, k.key); } return this; }
  openMessenger(r) { this.tap(r, 'F'); this.tap(r, 'MENU'); return this.run(0.2); }
  openCW(r) { this.tap(r, 'F'); this.tap(r, '7'); return this.run(0.3); }
  /* another station sending Morse on 433.500; returns the time it needs */
  station(text, { wpm = 18, dbm = -70, jitter = 0, tone = false, delay = 0.5, freq = 43350000 } = {}) {
    let i = 0; const t0 = this.air.radios[0].seconds + delay + (tone ? 0.4 : 0), m = K5.morseMarks(text, wpm, { start: t0, jitter, rand: () => this.air.rand() }), end = m[m.length - 1][0] + m[m.length - 1][1];
    const on = t => { while (i < m.length - 1 && t > m[i][0] + m[i][1]) i++; while (i > 0 && t < m[i][0]) i--; return m.some((x, k) => Math.abs(k - i) < 3 && t >= x[0] && t < x[0] + x[1]); };
    this.air.beacons = [tone ? { freq, dbm, on: t => t > t0 - 0.4 && t < end + 0.4, tone: on } : { freq, dbm, on }];
    return end - this.air.radios[0].seconds + 12 / wpm + 0.5;
  }
  cwLines(r) { const m = this.mem(r, 'lines'), out = []; for (let i = 0; i < 4; i++) out.push(Buffer.from(m.subarray(i * 32, i * 32 + 32)).toString('latin1').split('\0')[0].trimEnd()); return out.filter(Boolean); }
  text(r, name) { return Buffer.from(this.mem(r, name)).toString('latin1').split('\0')[0]; }
  mem(r, name) { const s = this.sym[name]; if (!s) throw new Error('no symbol ' + name); const o = s.addr - 0x20000000; return r.ram.subarray(o, o + s.size); }
  messages(r) { const m = this.mem(r, 'rxMessage'), out = []; for (let i = 0; i < 4; i++) out.push(Buffer.from(m.subarray(i * 32, i * 32 + 32)).toString('latin1').split('\0')[0]); return out.filter(Boolean); }
}
module.exports = { Lab, K5, symbols };
