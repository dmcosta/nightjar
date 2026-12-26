#ifndef APP_CW_H
#define APP_CW_H

#ifdef ENABLE_CW
#include <stdbool.h>

// true while real CW is being keyed: transmit setup must then leave the PA off
extern bool gCwCarrierKeyed;

void APP_RunCW(void);
void UI_DisplayCW(void);
#endif

#endif
