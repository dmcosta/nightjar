# Changes

Based on [kamilsss655/uv-k5-firmware-custom](https://github.com/kamilsss655/uv-k5-firmware-custom), commit `5be5b19`.
Nightjar is independent of it. Changed source files say "Modified 2026" at the top.

## Added
- Morse terminal (`F` then `7`): type and send, decode, straight key, dots and dashes on the side buttons, four stored messages, repeat. Real CW and tone over FM.
- Emulator that runs the real firmware in a browser or in Node, with automated tests (`emulator/`).
- `tools/backup.py`: read-only backup of a radio's settings and calibration.
- `docs/`: user guide and online emulator.

## Fixed
- The new-message envelope keeps blinking until the messenger is opened. It used to vanish after about 0.3 s.
- A refused transmission shows the reason, for example BAT LOW or TX DISABLE.

## Removed, to make room
- Voice activation (VOX), power-on password and message encryption. They are still in the source and can be switched on in the `Makefile`, but not everything fits at once.

## Changed inside
- The bold font is generated from the normal one, and the messenger's letter table is shared with the Morse screen.

## Credits
- Keying a clean carrier: learned from [CEC](https://github.com/phdlee/uvk5cec) (Apache 2.0).
- Receiving tones with the chip's own detector: learned from [sotto](https://github.com/baitisj/sotto) (MIT).
- Everything NUNU is built on: see the credits in `README.md`.
