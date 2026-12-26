/* One emulated radio with its serial port on stdin/stdout. usage: node emulator/serial.cjs [memory-out.bin] */
const fs = require('fs'), { Lab } = require('./lab.cjs');
const l = new Lab(['A']), r = l.A;
for (let i = 0x1D00; i < 0x1D80; i++) r.eeprom[i] = i * 7 & 255; // something recognisable
l.run(3);
r.onUart = b => process.stdout.write(Buffer.from([b]));
process.stdin.on('data', d => r.serialIn(d));
process.stdin.on('end', () => { if (process.argv[2]) fs.writeFileSync(process.argv[2], Buffer.from(r.eeprom)); process.exit(0); });
setInterval(() => l.run(0.05), 5);
