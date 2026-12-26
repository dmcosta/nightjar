/* Morse code (CW) terminal: type and send, receive and decode, hand keying.
 *
 * Runs its own loop, like the spectrum analyser, so nothing else (scanning, dual
 * watch, battery save, messenger) disturbs the timing. Two signal types:
 *   CW   - the carrier itself is switched on and off (A1A); received by RSSI
 *   TONE - a keyed tone on a steady FM carrier (F2A); received by the tone detector
 *
 * Licensed under the Apache License, Version 2.0
 *     http://www.apache.org/licenses/LICENSE-2.0
 */

#include <string.h>

#include "ARMCM0.h"
#include "app/cw.h"
#include "app/messenger.h"
#include "audio.h"
#include "board.h"
#include "bsp/dp32g030/gpio.h"
#include "driver/bk4819.h"
#include "driver/eeprom.h"
#include "driver/gpio.h"
#include "driver/keyboard.h"
#include "driver/st7565.h"
#include "driver/uart.h"
#include "external/printf/printf.h"
#include "functions.h"
#include "helper/battery.h"
#include "misc.h"
#include "radio.h"
#include "settings.h"
#include "ui/helper.h"
#include "ui/status.h"
#include "ui/ui.h"

#define CW_EEPROM      0x1D00   // 4 messages of 32 bytes, then the settings
#define CW_EEPROM_CFG  0x1D80
#define CW_MAGIC       0xC3
#define BEACON_PAUSE   10000    // ms of listening between repeats
#define LINE_CHARS     31

// messenger's multi-tap text entry
extern char lastcMessage[PAYLOAD_LENGTH];
extern unsigned char cIndex, prevKey, prevLetter;
void insertCharInMessage(uint8_t key);
void processBackspace();

extern volatile uint32_t gGlobalSysTickCounter;

bool gCwCarrierKeyed;

static struct {
	uint8_t magic;
	uint8_t wpm;
	uint8_t pitch;      // 10 Hz
	uint8_t tone;       // 0 = CW, 1 = TONE
	uint8_t unused[4];
} cfg;

// Morse, first element in the highest bit below the leading 1; dash = 1. From ' ' to 'Z'
static const uint8_t morse[59] = {
	['!' - 32] = 0x6B, [',' - 32] = 0x73, ['.' - 32] = 0x55, ['/' - 32] = 0x32, ['?' - 32] = 0x4C, ['=' - 32] = 0x31,
	['0' - 32] = 0x3F, 0x2F, 0x27, 0x23, 0x21, 0x20, 0x30, 0x38, 0x3C, 0x3E,
	['A' - 32] = 0x05, 0x18, 0x1A, 0x0C, 0x02, 0x12, 0x0E, 0x10, 0x04, 0x17, 0x0D, 0x14, 0x07,
	0x06, 0x0F, 0x16, 0x1D, 0x0A, 0x08, 0x03, 0x09, 0x11, 0x0B, 0x19, 0x1B, 0x1C
};

static char     lines[4][LINE_CHARS + 1];
static uint8_t  col;
static char     side;            // '<' received, '>' sent
static bool     redraw, aborted, beacon;

static uint32_t ms(void)
{
	uint32_t t, v;
	do {
		t = gGlobalSysTickCounter;
		v = SysTick->VAL;
	} while (t != gGlobalSysTickCounter);
	return t * 10 + (479999 - v) / 48000;
}

static void put(char who, char c)
{
	if (who != side || col >= LINE_CHARS) {
		memmove(lines[0], lines[1], sizeof(lines) - sizeof(lines[0]));
		memset(lines[3], 0, sizeof(lines[3]));
		side        = who;
		lines[3][0] = who;
		lines[3][1] = ' ';
		col         = 2;
	}
	if (c != ' ' || (col > 2 && lines[3][col - 1] != ' '))
		lines[3][col++] = c;
	redraw = true;
}

// ---------------------------------------------------------------- decoder

static uint16_t marks[7];        // lengths of the current character's elements, ms
static uint8_t  nMarks;
static uint16_t unit;            // average of dot and third of a dash, ms
static int16_t  stretch;         // the receiver makes marks this much longer and gaps shorter, ms
static uint16_t lastMark;
static uint32_t edge;            // when the key last changed
static bool     down, wordDone;

static void decodeReset(uint16_t dot)
{
	unit     = dot;
	nMarks   = 0;
	lastMark = 0;
	down     = false;
	wordDone = true;
	edge     = ms();
}

// call often with the current key state
static void decode(char who, bool key, uint32_t now)
{
	const uint32_t len = now - edge;

	if (key != down) {
		down = key;
		edge = now;
		if (key || len < unit / 4u || len > 1500)
			return;             // a space ended, or too short or long for Morse

		if (nMarks < ARRAY_SIZE(marks))
			marks[nMarks] = len;
		nMarks++;

		// Two neighbours of clearly different length are a dot and a dash and give the
		// speed and the stretch at once; otherwise follow the speed slowly.
		const uint16_t a = MIN(len, lastMark), b = MAX(len, lastMark);
		uint16_t est;
		if (5 * b > 8 * a && b < 5 * a) {
			est     = (a + b) / 4;
			stretch = (stretch + (3 * a - b) / 2) / 2;
			stretch = MAX(-(int)est / 4, MIN(stretch, est / 2));
		}
		else
			est = (3 * unit + (len > 2u * unit ? len / 3 : len)) / 4;
		unit     = MAX(20, MIN(est, 240));
		lastMark = len;
		return;
	}

	if (key)
		return;

	if (nMarks && (int)len > 2 * (unit - stretch)) {        // end of character
		uint8_t code = 1;
		char    c    = '*';
		for (unsigned int i = 0; i < nMarks && i < ARRAY_SIZE(marks); i++)
			code = (code << 1) | (marks[i] > 2 * unit);
		if (nMarks < ARRAY_SIZE(marks))
			for (unsigned int i = 0; i < ARRAY_SIZE(morse); i++)
				if (morse[i] == code)
					c = ' ' + i;
		put(who, c);
		nMarks   = 0;
		wordDone = false;
	}
	else if (!wordDone && (int)len > 5 * unit - 3 * stretch) { // end of word
		put(who, ' ');
		wordDone = true;
	}
}

// ---------------------------------------------------------------- receiver

static uint16_t base, peak;      // level without and with signal
static bool     heard, speaker;
static uint32_t peakAt;
static uint32_t settle;          // the readings are not to be trusted until a while after this

static void listen(void)
{
	RADIO_SetupRegisters(true);
	MSG_EnableRX(false);
	if (!cfg.tone) {
		// tune below the carrier so that it is heard as a tone of the chosen pitch
		BK4819_SetFrequency(gRxVfo->pRX->Frequency + gEeprom.RX_OFFSET - cfg.pitch);
		BK4819_RX_TurnOn();
		RADIO_SetModulation(MODULATION_USB);
	}
	else {
		// SelCall mode of the DTMF detector; 400 to 1300 Hz in steps of 60
		static const uint8_t tones[16] = {122, 121, 119, 116, 114, 111, 108, 105, 102, 98, 94, 90, 86, 82, 77, 73};
		RADIO_SetModulation(MODULATION_FM);
		BK4819_SetToneTable(tones);
		BK4819_WriteRegister(BK4819_REG_24, 0x8000 | 24u << BK4819_REG_24_SHIFT_THRESHOLD | 0x6F);
	}
	heard   = false;
	speaker = false;
	decodeReset(unit);
	settle  = edge;
}

static void receive(uint32_t now)
{
	const bool open  = BK4819_ReadRegister(BK4819_REG_0C) & 2;
	uint16_t   level = BK4819_GetRSSI();             // 0.5 dB steps

#ifdef ENABLE_CW_LOG
	static uint8_t logged;
	if ((uint8_t)(now - logged) >= 8) {
		const uint16_t audio = BK4819_ReadRegister(BK4819_REG_0B);
		const uint8_t  b[8]  = {0xA5, 0x5A, level, level >> 8, audio, audio >> 8, open | heard << 1 | cfg.tone << 2, now};
		logged = now;
		UART_Send(b, sizeof(b));
	}
#endif

	bool key = false;
	if (now - settle < 150) {
		base = level;
		peak = 0;
	}
	else if (cfg.tone)
		key = open && (BK4819_ReadRegister(BK4819_REG_0B) & 0x1000);
	else {
		// Halfway between silence and signal. A nearby transmitter also leaks a little
		// between the dots, so a strong signal must stay within 12 dB of its peak.
		uint16_t step = 16;
		if (peak > base)
			step = MAX(step, (peak - base > 48) ? peak - base - 24 : (peak - base) / 2);
		key = level > base + step;
	}

	if (key) {
		if (level > peak + 24) {
			if (heard && !cfg.tone)
				edge = now;                       // that was only the leak, the mark starts here
			peak = level;
		}
		else if (level > peak)
			peak += (level - peak + 1) / 2;
		else if ((now ^ peakAt) & ~15u) {         // sinks slowly, or it would follow the end of a mark
			peakAt = now;
			peak--;
		}
		if (now - edge > 2000 && down)
			base = level;                         // not Morse: a steady signal
	}
	else {
		base += ((int)level - base) / 8;
		if (now - edge > 3000)
			peak = 0;                             // next station may be weaker
	}

	if (key != heard) {
		heard = key;
		BK4819_ToggleGpioOut(BK4819_GPIO6_PIN2_GREEN, key);
	}
	decode('<', key, now);

	const bool on = cfg.tone ? open : (down || now - edge < 8u * unit) && peak;
	if (on != speaker) {
		speaker = on;
		if (on)
			AUDIO_AudioPathOn();
		else
			AUDIO_AudioPathOff();
	}
}

// ---------------------------------------------------------------- transmitter

static uint16_t deviation;

static void key(bool on)
{
	if (!cfg.tone) {
		BK4819_ToggleGpioOut(BK4819_GPIO1_PIN29_PA_ENABLE, on);
		BK4819_SetupPowerAmplifier(on ? gCurrentVfo->TXP_CalculatedSetting : 0, gCurrentVfo->pTX->Frequency);
		BK4819_WriteRegister(BK4819_REG_30, on ? 0xC3FA : 0xC3F2);  // the chip's own output stage too, or it leaks
	}
	if (on)
		BK4819_ExitTxMute();
	else
		BK4819_EnterTxMute();
}

static bool txStart(void)
{
	BK4819_ToggleGpioOut(BK4819_GPIO6_PIN2_GREEN, false);
	for (unsigned int i = 0; i < ARRAY_SIZE(gBatteryVoltages); i++)   // the main loop is not running to do this
		BOARD_ADC_GetBatteryInfo(&gBatteryVoltages[i]);
	BATTERY_GetReadings(false);
	gMuteMic        = true;
	gCwCarrierKeyed = !cfg.tone;
	RADIO_SetVfoState(VFO_STATE_NORMAL);          // forget an earlier refusal
	RADIO_PrepareTX();
	gCwCarrierKeyed = false;
	gMuteMic        = false;
	if (RADIO_GetVfoState() != VFO_STATE_NORMAL) {
		listen();
		return false;
	}
	deviation = BK4819_ReadRegister(BK4819_REG_40);
	if (!cfg.tone)
		BK4819_WriteRegister(BK4819_REG_40, 0);   // clean carrier
	// as BK4819_TransmitTone(), which would switch the output stage on
	BK4819_EnterTxMute();
	BK4819_WriteRegister(BK4819_REG_70, BK4819_REG_70_MASK_ENABLE_TONE1 | (66u << BK4819_REG_70_SHIFT_TONE1_TUNING_GAIN));
	BK4819_WriteRegister(BK4819_REG_71, cfg.pitch * 103u + cfg.pitch / 4);
	BK4819_SetAF(BK4819_AF_BEEP);
	if (cfg.tone)
		BK4819_EnableTXLink();
	key(false);
	AUDIO_AudioPathOn();
	aborted = false;
	return true;
}

static void txStop(void)
{
	key(false);
	BK4819_WriteRegister(BK4819_REG_70, 0);
	BK4819_WriteRegister(BK4819_REG_40, deviation);
	BK4819_ExitTxMute();
	listen();
}

// wait until `*t` + `len`, so that drawing and register writes do not add up
static void hold(uint32_t *t, uint32_t len)
{
	*t += len;
	while ((int32_t)(ms() - *t) < 0)
		if (KEYBOARD_Poll() == KEY_EXIT)
			aborted = true;
}

static void element(uint32_t *t, bool dash)
{
	const uint16_t dot = 1200 / cfg.wpm;
	key(true);
	hold(t, dash ? 3 * dot : dot);
	key(false);
	hold(t, dot);
}

static void sendText(void)
{
	const uint16_t dot = 1200 / cfg.wpm;

	if (cMessage[0]) {
		memcpy(lastcMessage, cMessage, sizeof(lastcMessage));
		memset(cMessage, 0, sizeof(cMessage));
		cIndex = prevKey = 0;
	}
	if (!lastcMessage[0] || !txStart())
		return;

	side = 0;                                     // start on a new line
	uint32_t t = ms();
	hold(&t, 300);                                // let the other side's squelch open
	for (const char *p = lastcMessage; *p && !aborted; p++) {
		char c = *p;
		if (c >= 'a')
			c -= 32;
		put('>', c);
		UI_DisplayCW();
		const uint8_t code = morse[c - 32];
		if (!code)
			hold(&t, 4 * dot);
		else {
			uint8_t bit = 0x80;
			while (!(code & bit))
				bit >>= 1;
			while ((bit >>= 1) && !aborted)
				element(&t, code & bit);
			hold(&t, 2 * dot);
		}
	}
	side = 0;
	txStop();
	if (aborted) {
		beacon = false;
		while (KEYBOARD_Poll() == KEY_EXIT) {}    // only stop, do not leave as well
	}
}

static bool ptt(void)
{
	return !GPIO_CheckBit(&GPIOC->DATA, GPIOC_PIN_PTT);
}

// PTT is a straight key, the side keys send dots and dashes
static void handKey(void)
{
	const uint16_t rxUnit = unit, dot = 1200 / cfg.wpm;
	const int16_t  rxStretch = stretch;

	if (!txStart()) {
		while (ptt()) {}
		return;
	}
	decodeReset(dot);
	stretch = 0;
	side = 0;

	uint32_t last = ms();
	while (ms() - last < 500u + 7 * dot && !gTxTimeoutReached) {
		const KEY_Code_t k   = KEYBOARD_Poll();
		const bool       on  = ptt();
		uint32_t         now = ms();

		if (on != down)
			key(on);
		decode('>', on, now);
		if (on)
			last = now;
		else if (k == KEY_SIDE1 || k == KEY_SIDE2) {
			decode('>', true, now);
			element(&now, k == KEY_SIDE2);
			decode('>', false, now - dot);
			last = now;
		}
		if (redraw && !on)
			UI_DisplayCW();
	}
	side = 0;
	unit = rxUnit;
	stretch = rxStretch;
	txStop();
	while (ptt()) {}
}

// ---------------------------------------------------------------- screen and keys

void UI_DisplayCW(void)
{
	char s[40];
	const uint32_t f = gRxVfo->pRX->Frequency;

	redraw = false;
	memset(gFrameBuffer, 0, sizeof(gFrameBuffer));

	sprintf(s, "%u.%03u %s", (unsigned)(f / 100000), (unsigned)(f / 100 % 1000), cfg.tone ? "TONE" : "CW");
	if (RADIO_GetVfoState() != VFO_STATE_NORMAL)
		strcpy(s, VfoStateNames[RADIO_GetVfoState()]);
	UI_PrintStringSmall(s, 1, 0, 0);

	for (unsigned int i = 0; i < ARRAY_SIZE(lines); i++)
		GUI_DisplaySmallest(lines[i], 2, 9 + i * 7, false, true);

	sprintf(s, "%s TX%u RX%u WPM %uHZ%s", keyboardType == NUMERIC ? "12" : "AB", cfg.wpm, 1200 / (unit - stretch / 2), cfg.pitch * 10, beacon ? " RPT" : "");
	GUI_DisplaySmallest(s, 2, 39, false, true);
	sprintf(s, "%s_", cMessage);
	GUI_DisplaySmallest(s, 2, 48, false, true);

	ST7565_BlitFullScreen();
}

static void keyPress(KEY_Code_t k, bool held)
{
	const int8_t step = (k == KEY_UP) ? 1 : -1;

	beacon = false;
	RADIO_SetVfoState(VFO_STATE_NORMAL);
	redraw = true;

	if (k <= KEY_9) {
		if (!held)
			insertCharInMessage(k);
		else if (k >= KEY_1 && k <= KEY_4) {     // message memories: store what is typed, else recall
			const uint16_t a = CW_EEPROM + (k - KEY_1) * 32;
			for (unsigned int i = 0; i < 32; i += 8) {
				char b[8] = {0};
				if (cIndex) {
					memcpy(b, cMessage + i, MIN(8u, sizeof(cMessage) - i));
					EEPROM_WriteBuffer(a + i, b, true);
				}
			}
			if (!cIndex) {
				EEPROM_ReadBuffer(a, cMessage, sizeof(cMessage));
				if ((uint8_t)cMessage[0] == 0xFF)
					cMessage[0] = 0;
				cMessage[sizeof(cMessage) - 1] = 0;
				cIndex = strlen(cMessage);
			}
			prevKey = 0;
		}
		return;
	}

	switch (k) {
		case KEY_UP:
		case KEY_DOWN:
			if (held) {
				cfg.pitch = MAX(40, MIN(cfg.pitch + 5 * step, 120));
				listen();
			}
			else
				cfg.wpm = MAX(5, MIN(cfg.wpm + step, 40));
			break;
		case KEY_STAR:
			if (held) {
				cfg.tone ^= 1;
				listen();
			}
			else
				keyboardType = (keyboardType == NUMERIC) ? UPPERCASE : NUMERIC;
			break;
		case KEY_F:
			if (held) {
				memset(lines, 0, sizeof(lines));
				memset(cMessage, 0, sizeof(cMessage));
				cIndex = side = 0;
			}
			else
				processBackspace();
			break;
		case KEY_MENU:
			beacon = held;
			sendText();
			break;
		default:
			break;
	}
}

void APP_RunCW(void)
{
	const ModulationMode_t modulation = gTxVfo->Modulation;
	KEY_Code_t             last       = KEYBOARD_Poll();   // ignore the key that opened us
	bool                   used       = true;
	uint32_t               since      = 0, typed = 0;

	EEPROM_ReadBuffer(CW_EEPROM_CFG, &cfg, sizeof(cfg));
	if (cfg.magic != CW_MAGIC || cfg.wpm < 5 || cfg.wpm > 40 || cfg.pitch < 40 || cfg.pitch > 120) {
		cfg.magic = CW_MAGIC;
		cfg.wpm   = 18;
		cfg.pitch = 70;
		cfg.tone  = 0;
	}

	// stay on the selected VFO, and transmit whatever its voice mode is
	gEeprom.RX_VFO     = gEeprom.TX_VFO;
	gRxVfo             = gTxVfo;
	gRxVfoIsActive     = true;
	gCurrentVfo        = gTxVfo;
	gTxVfo->Modulation = MODULATION_FM;
	gScreenToDisplay   = DISPLAY_CW;
	if (keyboardType == LOWERCASE)
		keyboardType = UPPERCASE;
	beacon = false;
	unit   = 1200 / cfg.wpm;
	redraw = true;
	UI_DisplayStatus();                           // clears the F indicator
	listen();

	while (1) {
		const uint32_t   now = ms();
		const KEY_Code_t k   = KEYBOARD_Poll();

		receive(now);

		if (ptt() || ((k == KEY_SIDE1 || k == KEY_SIDE2) && last == k)) {
			beacon = false;
			handKey();
			last = KEY_INVALID;
			continue;
		}

		if (k != last) {
			if (now - since > 20 && !used && last != KEY_INVALID) {
				if (last == KEY_EXIT)
					break;
				if (now - typed > 1000)
					prevKey = 0;                  // the same key again starts a new letter
				typed = now;
				keyPress(last, false);
			}
			last  = k;
			used  = false;
			since = now;
		}
		else if (k != KEY_INVALID && !used && now - since > 500) {
			used = true;
			keyPress(k, true);
		}

		if (beacon && nMarks == 0 && ms() - edge > BEACON_PAUSE)
			sendText();

		if (redraw)
			UI_DisplayCW();
	}

	EEPROM_WriteBuffer(CW_EEPROM_CFG, &cfg, true);
	AUDIO_AudioPathOff();
	BK4819_SetToneTable(DtmfTones);
	gTxVfo->Modulation = modulation;
	gScreenToDisplay   = DISPLAY_MAIN;
	RADIO_SelectVfos();
	RADIO_SetupRegisters(true);
	RADIO_SetModulation(modulation);
	gUpdateDisplay = true;
	gUpdateStatus  = true;
}
