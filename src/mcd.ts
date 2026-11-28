import type { McdSpec } from "./types";

/**
 * MCD（Markdown + Custom Directives）解析，与 Go 的 parseMCD 逐行等价。
 *
 *   ::: buttons
 *   - [OK](ok)
 *   :::
 *
 *   ::: input name="text" label="Text" submit="Send"
 */
const RE_BUTTONS_START = /^\s*:::\s*buttons\s*$/;
const RE_INPUT_START = /^\s*:::\s*input\b(.*)$/;
const RE_BLOCK_END = /^\s*:::\s*$/;
const RE_BUTTON_LINE = /^\s*-\s*\[(.*?)\]\((.*?)\)\s*$/;
const RE_ATTR = /(\w+)\s*=\s*"([^"]*)"/g;

export function parseMcd(mcd: string): McdSpec {
  const spec: McdSpec = { buttons: [], input: null };
  let inButtons = false;

  for (const line of mcd.split("\n")) {
    if (inButtons) {
      if (RE_BLOCK_END.test(line)) {
        inButtons = false;
        continue;
      }
      const m = RE_BUTTON_LINE.exec(line);
      if (m) {
        const label = m[1].trim();
        const value = m[2].trim();
        if (label !== "" && value !== "") {
          spec.buttons.push({ label, value });
        }
      }
      continue;
    }

    if (RE_BUTTONS_START.test(line)) {
      inButtons = true;
      continue;
    }

    const m = RE_INPUT_START.exec(line);
    if (m) {
      const input = { name: "text", label: "Text", submit: "Send" };
      RE_ATTR.lastIndex = 0;
      let attr: RegExpExecArray | null;
      while ((attr = RE_ATTR.exec(m[1])) !== null) {
        const key = attr[1].toLowerCase();
        const value = attr[2];
        if (key === "name" && value.trim() !== "") input.name = value;
        else if (key === "label" && value.trim() !== "") input.label = value;
        else if (key === "submit" && value.trim() !== "") input.submit = value;
      }
      spec.input = input;
    }
  }

  return spec;
}
