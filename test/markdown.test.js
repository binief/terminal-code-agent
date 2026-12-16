import { test } from "node:test";
import assert from "node:assert/strict";

import { createMarkdownStream, renderMarkdown } from "../src/markdown.js";

const styles = {
  bold: { open: "<b>", close: "</b>" },
  code: { open: "<c>", close: "</c>" },
  rail: { open: "<r>", close: "</r>" },
};
const render = (text, extra = {}) => renderMarkdown(text, { styles, ruleWidth: 12, ...extra });

test("renderMarkdown styles bold, inline code, headings, bullets, quotes, rules and fences", () => {
  const text = [
    "Here is the **plan**:",
    "1. Read `src/agent.js` carefully",
    "2. Then run **`npm test`** again",
    "",
    "# Heading one",
    "## Heading **two**",
    "- bullet",
    "  * nested",
    "+ plus",
    "> quoted **text**",
    "---",
    "```python",
    "def f(**kwargs):",
    "    return `x`  # left alone",
    "```",
    "tail",
  ].join("\n");
  assert.equal(
    render(text),
    [
      "Here is the <b>plan</b>:",
      "1. Read <c>src/agent.js</c> carefully",
      "2. Then run <b><c>npm test</c></b> again",
      "",
      "<b>Heading one</b>",
      "<b>Heading two</b>",
      "• bullet",
      "  • nested",
      "• plus",
      "<r>│ quoted <b>text</b><r></r>",
      "<r>────────────</r>",
      "<r>── python ──</r>",
      "<r>│ </r>def f(**kwargs):",
      "<r>│ </r>    return `x`  # left alone",
      "<r>────────────</r>",
      "tail",
    ].join("\n"),
  );
});

test("renderMarkdown leaves unmatched markers, identifiers and math untouched", () => {
  assert.equal(render("plain text, no markdown"), "plain text, no markdown");
  assert.equal(render("a*b, snake_case_name, 2 ** 3 and 4 ** 5"), "a*b, snake_case_name, 2 ** 3 and 4 ** 5");
  assert.equal(render("an unmatched ** here and `also\nnext line"), "an unmatched ** here and `also\nnext line");
  assert.equal(render("**bold\nacross** lines"), "**bold\nacross** lines");
  // An unterminated fence still renders its lines as code (and is closed by end()).
  assert.equal(render("```\ncode\n"), "<r>────────────</r>\n<r>│ </r>code\n");
});

test("renderMarkdown re-emits the base color after a styled span and passes through when disabled", () => {
  assert.equal(render("say **hi** and `x`", { base: "<base>" }), "say <b>hi</b><base> and <c>x</c><base>");
  const raw = "# raw **markdown** `kept`\n- as is\n```\nx\n```";
  assert.equal(renderMarkdown(raw, { enabled: false, styles }), raw);
  // Without styles the text is tidied but carries no escape codes.
  assert.equal(renderMarkdown("# T\n- **a** `b`"), "T\n• a b");
});

test("createMarkdownStream renders identically however the text is chunked, and streams eagerly", () => {
  const text =
    "Intro **bold** and `code`.\n\n## Title\n- one `two` **three**\n> quote\n\n```js\nconst x = **y**;\n```\n\nlast ** line `unterminated";
  const expected = render(text);
  for (const size of [1, 2, 3, 5, 7, 11]) {
    let out = "";
    const stream = createMarkdownStream({ write: (chunk) => (out += chunk), styles, ruleWidth: 12 });
    for (let i = 0; i < text.length; i += size) stream.push(text.slice(i, i + size));
    stream.end();
    assert.equal(out, expected, `chunk size ${size}`);
  }
  // Prose is written through as soon as it arrives; only an open marker is held.
  let out = "";
  const stream = createMarkdownStream({ write: (chunk) => (out += chunk), styles });
  stream.push("Hello there, this is ");
  assert.equal(out, "Hello there, this is ");
  stream.push("**partially bold");
  assert.equal(out, "Hello there, this is ");
  stream.push(" text** done");
  assert.equal(out, "Hello there, this is <b>partially bold text</b> done");
  stream.push(" and `open");
  assert.equal(out, "Hello there, this is <b>partially bold text</b> done and ");
  stream.flush();
  assert.equal(out, "Hello there, this is <b>partially bold text</b> done and `open");
  // A lone trailing "*" waits for its pair but is not lost.
  stream.push("\nstar *");
  assert.equal(out.endsWith("\nstar "), true);
  stream.end();
  assert.equal(out.endsWith("\nstar *"), true);
});

test("createMarkdownStream gives up holding a marker after a long run of text", () => {
  let out = "";
  const stream = createMarkdownStream({ write: (chunk) => (out += chunk), styles });
  stream.push(`**${"x".repeat(500)}`);
  assert.equal(out.startsWith("**xxx"), true);
  assert.equal(out.length, 502);
});
