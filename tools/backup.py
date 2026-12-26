#!/usr/bin/env python3
"""Save a UV-K5's whole memory (channels, settings, calibration) to a file. Only reads; never writes to the radio.
usage: tools/backup.py NAME [PORT]      e.g. tools/backup.py radio-a
"""
import glob, os, re, select, struct, sys, termios, time, tty

KEY = bytes.fromhex('166c14e62e910d402135d5401303e980')
STAMP = struct.pack('<I', 0x6457396A)
SIZE, STEP, CAL = 0x2000, 0x80, 0x1E00


def xor(b): return bytes(c ^ KEY[i % 16] for i, c in enumerate(b))


def crc16(b):
    c = 0
    for x in b:
        c ^= x << 8
        for _ in range(8): c = (c << 1 ^ (0x1021 if c & 0x8000 else 0)) & 0xFFFF
    return c


class Radio:
    def __init__(self, port):
        self.fd, self.buf = os.open(port, os.O_RDWR | os.O_NOCTTY | os.O_NONBLOCK), b''
        tty.setraw(self.fd)
        a = termios.tcgetattr(self.fd)
        a[2] = a[2] & ~(termios.PARENB | termios.CSTOPB | termios.CRTSCTS) | termios.CS8 | termios.CREAD | termios.CLOCAL
        a[4] = a[5] = termios.B38400
        termios.tcsetattr(self.fd, termios.TCSANOW, a)
        termios.tcflush(self.fd, termios.TCIOFLUSH)

    def ask(self, cmd, data, reply, check=lambda p: True, tries=4):
        body = struct.pack('<HH', cmd, len(data)) + data
        packet = b'\xab\xcd' + struct.pack('<H', len(body)) + xor(body + struct.pack('<H', crc16(body))) + b'\xdc\xba'
        for _ in range(tries):
            os.write(self.fd, packet)
            end = time.monotonic() + 1.5
            while time.monotonic() < end:
                p = self.packet()
                if p is None:
                    if select.select([self.fd], [], [], 0.1)[0]: self.buf += os.read(self.fd, 4096)
                elif p[:2] == b'\x18\x05':
                    sys.exit('The radio is in flashing mode. Turn it off and on normally, then try again.')
                elif p[:2] == struct.pack('<H', reply) and check(p):
                    return p
        return None

    def packet(self):
        while (i := self.buf.find(b'\xab\xcd')) >= 0:
            self.buf = self.buf[i:]
            if len(self.buf) < 4: return None
            n = struct.unpack_from('<H', self.buf, 2)[0]
            if n <= 512:
                if len(self.buf) < n + 8: return None
                if self.buf[n + 6:n + 8] == b'\xdc\xba':
                    p, self.buf = xor(self.buf[4:n + 4]), self.buf[n + 8:]
                    return p
            self.buf = self.buf[2:]
        return None

    def read(self):
        out = b''
        for at in range(0, SIZE, STEP):
            p = self.ask(0x051B, struct.pack('<HBB', at, STEP, 0) + STAMP, 0x051C,
                         lambda p: len(p) >= 8 + STEP and p[4:7] == struct.pack('<HB', at, STEP))
            if not p: sys.exit(f'\nThe radio stopped answering at {at:#06x}. Nothing was saved; push the plug in fully and try again.')
            out += p[8:8 + STEP]
            print(f'\r  {len(out) * 100 // SIZE}%', end='', flush=True)
        print()
        return out


def main():
    if len(sys.argv) not in (2, 3) or not re.fullmatch(r'[\w-]+', sys.argv[1]): sys.exit(__doc__)
    ports = sys.argv[2:] or sorted(glob.glob('/dev/cu.usbserial*') + glob.glob('/dev/cu.wchusbserial*') + glob.glob('/dev/cu.usbmodem*'))
    if len(ports) != 1: sys.exit(f'Expected one cable, found {ports or "none"}. Give the port as the second argument.')
    folder = os.environ.get('K5_BACKUP_DIR') or os.path.join(os.path.dirname(os.path.abspath(__file__)), '../backups')
    path = os.path.normpath(os.path.join(folder, f'{sys.argv[1]}-{time.strftime("%Y%m%d-%H%M%S")}.bin'))

    r = Radio(ports[0])
    p = r.ask(0x0514, STAMP, 0x0515, lambda p: len(p) >= 22)
    if not p: sys.exit('No answer. Turn the radio on normally, push the plug in fully, and close any page or program using the cable.')
    print('Radio firmware:', p[4:20].split(b'\0')[0].decode('ascii', 'replace'))
    if p[20]: sys.exit('This radio has a custom lock key, so it may hide its memory. Nothing was saved.')
    print('Reading'); a = r.read()
    print('Reading again to compare'); b = r.read()
    if a != b: sys.exit('The two reads differ, so nothing was saved. Push the plug in fully and try again.')
    if len(set(a[CAL:])) < 8: sys.exit('The calibration area looks blank. Nothing was saved.')
    os.makedirs(folder, exist_ok=True)
    with open(path, 'xb') as f: f.write(a)
    print(f'Saved {len(a)} bytes, both reads identical:\n{path}')


main()
