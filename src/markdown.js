/**
 * Lightweight, streaming Markdown-to-terminal renderer.
 *
 * Models answer in Markdown; in a terminal the raw markers (`**bold**`,
 * `` `code` ``, ``` fences, `#` headings, `-` bullets) are noise. This module
 * turns them into ANSI styling while the text is still streaming, token by
 * token, without waiting for whole paragraphs:
 *
 *   - plain prose is written through immediately;
 *   - at the start of a line, output waits only until the block kind is known
 *     (a few characters: heading, bullet, quote, fence, rule);
 *   - an opening `**` or backtick holds the text that follows until its
 *     closing marker arrives (or the line ends, or the hold exceeds
 *     HOLD_MAX_CHARS), then emits the styled span; unmatched markers are
 *     printed literally, so nothing is ever lost;
 *   - fenced code blocks are framed by rules (`── python ──`) and their
 *     lines get a gray rail; the content is left untouched.
 *
 * It is deliberately small: bold, inline code, fences, headings, bullets,
 * block quotes, horizontal rules. Italics, links, and tables pass through
 * unchanged (underscores and asterisks inside identifiers must survive).
 *
 * `styles` holds ANSI open/close pairs; with `enabled: false` the renderer is
 * a pure pass-through, so piped output stays byte-identical to the model's.
 */

const HOLD_MAX_CHARS = 400;
const RULE_WIDTH = 40;

/** @typedef {{ open: string, close: string }} Style */

/**
 * @param {object} options
 * @param {(text: string) => void} options.write  Sink for rendered text.
 * @param {boolean} [options.enabled]  false → pass-through.
 * @param {{ bold?: Style, code?: Style, rail?: Style, heading?: Style }} [options.styles]
 * @param {string} [options.base]  ANSI sequence re-emitted after a styled span
 *   closes, so text that is itself colored (e.g. a thinking block) keeps its
 *   color. Defaults to "".
 * @param {number} [options.ruleWidth]
 */
export function createMarkdownStream({ write, enabled = true, styles = {}, base = "", ruleWidth = RULE_WIDTH } = {}) {
  const bold = styles.bold ?? { open: "", close: "" };
  const code = styles.code ?? { open: "", close: "" };
  const rail = styles.rail ?? { open: "", close: "" };
  const heading = styles.heading ?? bold;

  let pending = ""; // received, not yet emitted
  let atLineStart = true;
  let lineKind = "plain"; // "plain" | "heading" | "quote" | "code"
  let fence = null; // marker of the open fenced block, e.g. "```"
  let emittedAny = false;
  let outputAtLineStart = true;

  const emit = (text) => {
    if (text.length === 0) return;
    write(text);
    emittedAny = true;
    outputAtLineStart = text.endsWith("\n");
  };
  const rule = (label) => {
    const bar = "─".repeat(Math.max(4, ruleWidth));
    const text = label ? `── ${label} ${"─".repeat(Math.max(2, ruleWidth - label.length - 4))}` : bar;
    return `${rail.open}${text}${rail.close}${base}\n`;
  };
  /** Code span and bold span rendering (bold may contain code spans). */
  const spanCode = (inner) => `${code.open}${inner}${code.close}${base}`;
  const renderCodeSpans = (text) =>
    text.replace(/(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)/g, (m, ticks, inner) => spanCode(inner));

  function startLine(force) {
    const nl = pending.indexOf("\n");
    const head = nl === -1 ? pending : pending.slice(0, nl);
    const complete = nl !== -1 || force;

    if (fence) {
      const closing = new RegExp(`^\\s{0,3}${fence[0] === "`" ? "`{3,}" : "~{3,}"}\\s*$`);
      if (!complete && /^\s{0,3}[`~]{0,3}$/.test(head)) return false; // could be the closing fence
      if (complete && closing.test(head)) {
        pending = pending.slice(nl === -1 ? pending.length : nl + 1);
        fence = null;
        emit(rule());
        atLineStart = true;
        return pending.length > 0;
      }
      lineKind = "code";
      emit(`${rail.open}│ ${rail.close}${base}`);
      atLineStart = false;
      return true;
    }

    // Not enough text to tell what kind of line this is: wait (unless flushing).
    if (!complete && head.length < 4 && /^[\s#\-*+>`~_=\d.]*$/.test(head)) return false;

    const fenceOpen = /^\s{0,3}(`{3,}|~{3,})\s*([\w+.#-]*)\s*$/.exec(head);
    if (fenceOpen && complete) {
      fence = fenceOpen[1];
      pending = pending.slice(nl === -1 ? pending.length : nl + 1);
      emit(rule(fenceOpen[2]));
      atLineStart = true;
      return pending.length > 0;
    }
    if (!complete && /^\s{0,3}(`{3,}|~{3,})/.test(head)) return false; // fence opener still arriving

    if (complete && /^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(head)) {
      pending = pending.slice(nl === -1 ? pending.length : nl + 1);
      emit(rule());
      atLineStart = true;
      return pending.length > 0;
    }
    const headingMatch = /^\s{0,3}#{1,6}\s+/.exec(head);
    if (headingMatch) {
      pending = pending.slice(headingMatch[0].length);
      emit(heading.open);
      lineKind = "heading";
      atLineStart = false;
      return true;
    }
    const bullet = /^(\s*)[-*+]\s+/.exec(head);
    if (bullet) {
      pending = pending.slice(bullet[0].length);
      emit(`${bullet[1]}• `);
      lineKind = "plain";
      atLineStart = false;
      return true;
    }
    const quote = /^\s{0,3}>\s?/.exec(head);
    if (quote) {
      pending = pending.slice(quote[0].length);
      emit(`${rail.open}│ `);
      lineKind = "quote";
      atLineStart = false;
      return true;
    }
    lineKind = "plain";
    atLineStart = false;
    return true;
  }

  function endLine() {
    if (lineKind === "heading") emit(heading.close + base);
    else if (lineKind === "quote") emit(rail.close + base);
    emit("\n");
    atLineStart = true;
    lineKind = "plain";
  }

  /** @returns {boolean} false when waiting for more input */
  function inline(force) {
    while (pending.length > 0) {
      if (lineKind === "code") {
        const nl = pending.indexOf("\n");
        if (nl === -1) {
          emit(pending);
          pending = "";
          return true;
        }
        emit(pending.slice(0, nl));
        pending = pending.slice(nl + 1);
        endLine();
        return true;
      }
      const next = /\n|`|\*\*/.exec(pending);
      if (!next) {
        // A trailing lone "*" may be the first half of a "**" still arriving.
        if (!force && pending.endsWith("*")) {
          emit(pending.slice(0, -1));
          pending = "*";
          return false;
        }
        emit(pending);
        pending = "";
        return true;
      }
      if (next.index > 0) {
        emit(pending.slice(0, next.index));
        pending = pending.slice(next.index);
      }
      if (pending[0] === "\n") {
        pending = pending.slice(1);
        endLine();
        return true;
      }
      const nl = pending.indexOf("\n");
      const limit = nl === -1 ? pending.length : nl;
      if (pending[0] === "`") {
        const ticks = /^`+/.exec(pending)[0];
        const close = pending.indexOf(ticks, ticks.length);
        if (close !== -1 && close < limit) {
          emit(spanCode(pending.slice(ticks.length, close)) + (lineKind === "heading" ? heading.open : lineKind === "quote" ? rail.open : ""));
          pending = pending.slice(close + ticks.length);
          continue;
        }
        if (nl !== -1 || force || pending.length > HOLD_MAX_CHARS) {
          emit(ticks);
          pending = pending.slice(ticks.length);
          continue;
        }
        return false;
      }
      // "**": an opener is not followed by whitespace and a closer is not
      // preceded by it (so "2 ** 3 and 4 ** 5" stays literal).
      if (pending.length < 3 && !force && nl === -1) return false;
      let close = /\s/.test(pending[2] ?? "") ? -1 : pending.indexOf("**", 3);
      while (close !== -1 && /\s/.test(pending[close - 1])) close = pending.indexOf("**", close + 1);
      if (close > 2 && close < limit) {
        const inner = pending.slice(2, close);
        // Headings are already bold: just drop the markers.
        emit(lineKind === "heading" ? renderCodeSpans(inner) : `${bold.open}${renderCodeSpans(inner)}${bold.close}${base}${lineKind === "quote" ? rail.open : ""}`);
        pending = pending.slice(close + 2);
        continue;
      }
      if (nl !== -1 || force || pending.length > HOLD_MAX_CHARS) {
        emit("**");
        pending = pending.slice(2);
        continue;
      }
      return false;
    }
    return true;
  }

  function drain(force) {
    // Alternate between line-start classification and inline rendering
    // until the input is consumed or more text is needed.
    let progress = true;
    while (pending.length > 0 && progress) {
      progress = atLineStart ? startLine(force) : inline(force);
      if (atLineStart && progress && pending.length > 0) progress = true;
    }
  }

  return {
    /** Feed streamed text. */
    push(text) {
      if (typeof text !== "string" || text.length === 0) return;
      if (!enabled) {
        emit(text);
        return;
      }
      pending += text.replace(/\r\n?/g, "\n");
      drain(false);
    },
    /** Emit everything held back (unmatched markers become literal text). */
    flush() {
      if (!enabled) return;
      drain(true);
    },
    /**
     * End of the current message: flush, close any open line style, and
     * reset block state. Does not add a newline (the caller decides).
     */
    end() {
      this.flush();
      if (enabled && !atLineStart) {
        if (lineKind === "heading") emit(heading.close + base);
        else if (lineKind === "quote") emit(rail.close + base);
      }
      atLineStart = true;
      lineKind = "plain";
      fence = null;
      pending = "";
    },
    /** Whether the rendered output currently sits at the start of a line. */
    atLineStart() {
      return !emittedAny || outputAtLineStart;
    },
    get enabled() {
      return enabled;
    },
  };
}

/**
 * Render a complete Markdown text in one go (no streaming holds).
 * @returns {string}
 */
export function renderMarkdown(text, options = {}) {
  let out = "";
  const stream = createMarkdownStream({ ...options, write: (s) => (out += s) });
  stream.push(text);
  stream.end();
  return out;
}
