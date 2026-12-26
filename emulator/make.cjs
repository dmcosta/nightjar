/* Packs the emulator and the latest firmware build into one self-contained page. */
const fs = require('fs'), path = require('path');
const fw = process.argv[2] || path.join(__dirname, '../compiled-firmware/work/firmware.bin'), out = process.argv[3] || path.join(__dirname, '../compiled-firmware/k5-emulator.html');
const put = (s, tag, v) => s.replace(tag, () => v);
let h = fs.readFileSync(path.join(__dirname, 'template.html'), 'utf8');
h = put(h, '/*K5*/', fs.readFileSync(path.join(__dirname, 'k5.js'), 'utf8')); h = put(h, '/*FW*/', fs.readFileSync(fw).toString('base64')); h = put(h, '/*NAME*/', path.basename(path.dirname(fw)) + '/' + path.basename(fw));
const elf = fw.replace(/\.bin$/, '.elf'), sym = fs.existsSync(elf) ? require('./lab.cjs').symbols(elf).gScreenToDisplay : null;
if (process.argv[3]) h = put(h, '<!--SITE-->', '<p class="note" style="max-width:1240px;margin:16px auto 0;padding:0 20px;font-size:15px">Two emulated radios running the real firmware. Nothing is transmitted, and everything stays in your browser. <a href="./" style="color:inherit">Read the guide</a></p>');
h = put(h, '/*SCREEN*/', sym ? sym.addr : 0);
fs.writeFileSync(out, h); console.log(path.resolve(out));
