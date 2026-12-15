import type { Terminal } from "@xterm/xterm";

export const VT_SESSION_BOUNDARY_GUARD = "\u001b\\\u001b[0m";
// A plain VT replay tail only needs the parser guard above. SSH session
// boundaries also restore input-related modes so an interrupted full-screen
// program cannot leave cursor, keypad, mouse or focus-reporting modes active
// in the next shell session. Explicit mode changes avoid RIS (`ESC c`), which
// would erase the scrollback the user expects to keep across reconnects.
export const SSH_SESSION_BOUNDARY_GUARD = [
  VT_SESSION_BOUNDARY_GUARD,
  "\u001b[?1l", // Normal cursor-key mode (Home/End use xterm's normal sequences).
  "\u001b>", // Normal keypad mode.
  "\u001b[?7h", // Normal wrapping.
  "\u001b[?25h", // Show the cursor.
  "\u001b[?45l", // Disable reverse wrapping.
  "\u001b[?9l\u001b[?1000l\u001b[?1001l\u001b[?1002l\u001b[?1003l", // Disable mouse tracking.
  "\u001b[?1004l", // Disable focus-in/focus-out reports.
  "\u001b[?1005l\u001b[?1006l\u001b[?1015l\u001b[?1016l", // Reset mouse encodings.
  "\u001b[?1007l", // Disable alternate-scroll mode.
  "\u001b[4l", // Normal replace mode.
  "\u001b[?2004l", // Disable bracketed paste.
  "\u001b[?2026l", // End synchronized output if it was interrupted.
].join("");
const SSH_ALTERNATE_SCREEN_GUARD = "\u001b[?47l\u001b[?1047l\u001b[?1049l";
const connectionBoundaries = new WeakMap<Terminal, { ready: boolean }>();
export const getTerminalConnectionBoundary = (terminal: Terminal) => connectionBoundaries.get(terminal);
export const resetTerminalConnection = (terminal: Terminal | undefined) => {
  if (!terminal) return;
  const boundary = { ready: false };
  connectionBoundaries.set(terminal, boundary);
  // Invalidate pending clipboard reads synchronously, before xterm parses the reset.
  // Leaving an alternate buffer restores its saved cursor. Sending those
  // sequences while already on the primary buffer can restore a stale cursor
  // over existing output, so only do it when xterm confirms the alternate
  // buffer is active.
  const alternateBufferActive = terminal.buffer?.active?.type === "alternate";
  const cursorBuffer = alternateBufferActive ? terminal.buffer?.normal : terminal.buffer?.active;
  const cursorX = cursorBuffer?.cursorX;
  const cursorY = cursorBuffer?.cursorY;
  // DECOM reset moves the cursor home; save and restore its position only
  // when origin mode or an alternate-buffer transition can move it.
  const resetOriginMode = Boolean(terminal.modes?.originMode);
  const restoreCursor = (alternateBufferActive || resetOriginMode) &&
    Number.isInteger(cursorX) && Number.isInteger(cursorY)
    ? `\u001b[${Math.max(1, cursorY! + 1)};${Math.max(1, Math.min(cursorX!, terminal.cols - 1) + 1)}H`
    : "";
  const guard = [
    SSH_SESSION_BOUNDARY_GUARD,
    alternateBufferActive ? SSH_ALTERNATE_SCREEN_GUARD : "",
    resetOriginMode ? "\u001b[?6l" : "",
    restoreCursor,
  ].join("");
  terminal.write(guard, () => { boundary.ready = true; });
};
export const SSH_TAB_OUTPUT_CAP = 512 * 1024;

export const stripAnsi = (value: string) =>
  value.replace(/[\u001B\u009B][[\]()#;?]*(?:(?:(?:[a-zA-Z\d]*(?:;[-a-zA-Z\d/#&.:=?%@~_]+)*)?\u0007)|(?:(?:\d{1,4}(?:[;:][\d;]*)*)?[\dA-PR-TZcf-nq-uy=><~]))/g, "");

type RecordingParserState = "text" | "escape" | "csi" | "string";

/** Removes terminal protocol bytes from the recording's plain transcript.
 * The parser is stateful because SSH output can split one VT sequence across
 * multiple Tauri events. This is intentionally separate from stripAnsi: the
 * live terminal and prompt detection must keep their existing behavior.
 *
 * The parser also maintains a real line buffer with a cursor column, so the
 * transcript reflects what the screen actually shows after shell line editing
 * (history recall with the arrow keys, backspace, in-place overwrites).
 * Earlier versions only tracked the column and never removed characters, so
 * an edited recalled command was recorded as the old line with the new
 * characters appended on top -- the "overlapping" transcript. Printable
 * characters now overwrite at the cursor (like a terminal in non-insert
 * mode), `\b` moves the cursor left (readline deletes with `\b \b`), `\r`
 * returns to column 0 for redraws, and the cursor-movement / erase-line CSI
 * sequences readline emits while editing are applied to the buffer. */
export class RecordingPlainTranscript {
  private state: RecordingParserState = "text";
  private stringTerminatedByEscape = false;
  private line = "";
  private column = 0;
  private csiParameters = "";

  consume(value: string) {
    let plain = "";
    for (const character of value) {
      const code = character.charCodeAt(0);
      if (this.state === "escape") {
        if (character === "[") { this.state = "csi"; this.csiParameters = ""; }
        else if (character === "]" || character === "P" || character === "^" || character === "_") {
          this.state = "string";
          this.stringTerminatedByEscape = false;
        } else this.state = "text";
        continue;
      }
      if (this.state === "csi") {
        if (code >= 0x30 && code <= 0x3f) {
          // Parameter/intermediate bytes: digits, ';', and the 0x30-0x3f range.
          this.csiParameters += character;
          continue;
        }
        if (code >= 0x40 && code <= 0x7e) {
          this.state = "text";
          this.applyCsiFinalByte(character);
          continue;
        }
        // Anything else invalidates the sequence; stay in text mode.
        this.state = "text";
        continue;
      }
      if (this.state === "string") {
        if (this.stringTerminatedByEscape) {
          this.stringTerminatedByEscape = false;
          if (character === "\\") this.state = "text";
        } else if (code === 0x07) this.state = "text";
        else if (code === 0x1b) this.stringTerminatedByEscape = true;
        continue;
      }
      if (character === "\u001b") {
        this.state = "escape";
        continue;
      }
      if (code === 0x9b) {
        this.state = "csi";
        this.csiParameters = "";
        continue;
      }
      if (character === "\n") {
        plain += this.line;
        plain += character;
        this.line = "";
        this.column = 0;
        continue;
      }
      if (character === "\r") {
        this.column = 0;
        continue;
      }
      if (character === "\t") {
        const spaces = 8 - (this.column % 8);
        this.insertText(" ".repeat(spaces));
        continue;
      }
      if (character === "\b") {
        this.column = Math.max(0, this.column - 1);
        continue;
      }
      if (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) continue;
      this.insertText(character);
    }
    return plain;
  }

  /** Insert text at the cursor: overwrite existing characters (terminal
   * non-insert mode) or append past the end of the line. */
  private insertText(text: string) {
    const end = Math.min(this.line.length, this.column + text.length);
    this.line = this.line.slice(0, this.column) + text + this.line.slice(end);
    this.column += text.length;
  }

  /** Apply one CSI final byte that affects the current line's content or
   * cursor column. Vertical movement, scrolling and everything else is
   * ignored: the plain transcript only models the line being edited. */
  private applyCsiFinalByte(finalByte: string) {
    const parameters = this.csiParameters
      .split(";")
      .map((parameter) => (Number.parseInt(parameter, 10) || 0));
    // Cursor-movement / insert / delete commands default their count to 1
    // when the parameter is omitted or 0 (`ESC [ D` moves one column left);
    // erase-in-line defaults to 0 (erase to end of line).
    const count = (value: number) => (value || 1);
    switch (finalByte) {
      case "C": // Cursor forward: move right, clamped at the line end.
        this.column = Math.min(this.line.length, this.column + count(parameters[0]));
        break;
      case "D": // Cursor backward: move left.
        this.column = Math.max(0, this.column - count(parameters[0]));
        break;
      case "G": // Cursor horizontal absolute.
        this.column = Math.max(0, Math.min(this.line.length, count(parameters[0]) - 1));
        break;
      case "H":
      case "f": // Cursor position (row;column): only the column matters here.
        this.column = Math.max(0, Math.min(this.line.length, count(parameters[1]) - 1));
        break;
      case "K": { // Erase in line: 0/omitted = to end, 1 = from start, 2 = whole line.
        const mode = parameters[0] || 0;
        if (mode === 1) {
          this.line = this.line.slice(this.column);
          this.column = 0;
        } else if (mode === 2) {
          this.line = "";
          this.column = 0;
        } else {
          this.line = this.line.slice(0, this.column);
        }
        break;
      }
      case "P": // Delete characters at the cursor.
        this.line = this.line.slice(0, this.column) + this.line.slice(this.column + count(parameters[0]));
        break;
      case "@": // Insert blank characters at the cursor.
        this.insertText(" ".repeat(count(parameters[0])));
        break;
      default:
        break;
    }
  }

  /** Returns the buffered partial line (everything after the last newline)
   * without emitting it, so a recording stopped mid-line does not lose the
   * current line from the plain transcript -- a shell prompt has no trailing
   * newline, so this is the normal state when recording stops. */
  pendingLine() {
    return this.line;
  }

}

export const normalizeTerminalPasteText = (value: string) =>
  value.replace(/\r\n?/g, "\n");

export const isTerminalPasteShortcut = (event: Pick<KeyboardEvent, "type" | "key" | "code" | "ctrlKey" | "metaKey" | "shiftKey" | "altKey" | "isComposing" | "keyCode" | "getModifierState">) =>
  event.type === "keydown" && !event.altKey && !event.isComposing && event.keyCode !== 229 && !event.getModifierState?.("AltGraph") && (
    ((event.key === "v" || event.key === "V" || event.code === "KeyV") && (event.ctrlKey || event.metaKey)) ||
    (event.key === "Insert" && event.shiftKey && !event.ctrlKey && !event.metaKey)
  );

export const appendSshTabOutput = (output: string, chunk: string) => {
  const next = output + chunk;
  if (next.length <= SSH_TAB_OUTPUT_CAP) return next;
  const cutFrom = next.length - SSH_TAB_OUTPUT_CAP;
  const newlineAt = next.indexOf("\n", cutFrom);
  return newlineAt === -1 ? next.slice(cutFrom) : next.slice(newlineAt + 1);
};

export const makeSshTabId = () => typeof crypto.randomUUID === "function"
  ? crypto.randomUUID()
  : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
