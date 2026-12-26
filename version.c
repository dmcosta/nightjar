/* Modified 2026, see CHANGES.md */

#ifdef VERSION_STRING
	#define VER     " "VERSION_STRING
#else
	#define VER     ""
#endif


const char Version[]      = AUTHOR_STRING VER;
_Static_assert(sizeof(Version) <= 16, "name and version must fit the 16 bytes sent to the computer");
const char UART_Version[] = "UV-K5 Firmware, Open Edition, " AUTHOR_STRING VER "\r\n";
