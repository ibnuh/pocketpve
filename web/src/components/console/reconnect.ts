/** What a program leaves switched on when its connection drops, switched off again before the next
 *  session writes: without this, a shell opened after a drop inside vim or htop sat on that
 *  program's screen, and every touch typed mouse reports into it.
 *
 *  CAN ends a sequence that was cut off. The cursor is saved first because leaving the program's
 *  screen restores it: on the normal screen it then stays where it is. DECSTR covers the cursor,
 *  the scroll region, colours, bracketed paste and application keys, but not the mouse. */
export const NEW_SESSION = "\x18\x1b7\x1b[?1049l\x1b[?1000l\x1b[?1006l\x1b[!p\x1b[0 q";

export const RECONNECTING = `${NEW_SESSION}\r\n\x1b[2m--- reconnecting ---\x1b[0m\r\n`;
