import type { Page } from "playwright-core";

// Playwright's AI snapshot prints a text field's value after the node, including the
// real characters of a password field. Other capture paths read Chrome's accessibility
// tree, which already reports bullets. This brings the AI snapshot in line: the model
// may learn that a password field is filled, and how long it is, never what it holds.
const VALUED_TEXTBOX_LINE = /^(\s*- textbox(?: "(?:[^"\\]|\\.)*")?(?: \[[^\]]*\])*: )(.+)$/;
const MASK_CHAR = "•";
// Below this length a substring match would hide ordinary text, so only whole values match.
const MIN_SUBSTRING_MATCH_LENGTH = 4;

/** True when the snapshot has a text field with a printed value, so masking may apply. */
export function snapshotHasValuedTextbox(snapshot: string): boolean {
  return snapshot.split("\n").some((line) => VALUED_TEXTBOX_LINE.test(line));
}

/** Reads the current values of password inputs in every frame, including open shadow roots. */
export async function collectPasswordFieldValues(page: Page): Promise<string[]> {
  const values = new Set<string>();
  for (const frame of page.frames()) {
    if (frame.isDetached()) {
      continue;
    }
    try {
      const frameValues = await frame.evaluate(() => {
        const out: string[] = [];
        // Iterative on purpose: a named inner function would be rewritten by some
        // bundlers into a helper call that does not exist inside the page.
        const roots: (Document | ShadowRoot)[] = [document];
        for (let root = roots.pop(); root; root = roots.pop()) {
          for (const el of root.querySelectorAll("*")) {
            if (el instanceof HTMLInputElement && el.type === "password" && el.value) {
              out.push(el.value);
            }
            if (el.shadowRoot) {
              roots.push(el.shadowRoot);
            }
          }
        }
        return out;
      });
      for (const value of frameValues) {
        values.add(value);
      }
    } catch (err) {
      // A frame that went away has no fields left to show. Any other failure must not
      // let an unmasked snapshot through.
      if (!frame.isDetached()) {
        throw err;
      }
    }
  }
  return [...values];
}

/** Replaces password field values printed on textbox lines with bullets of the same length. */
export function maskPasswordFieldValues(snapshot: string, values: readonly string[]): string {
  const candidates = values
    .filter((value) => value.length > 0)
    .toSorted((a, b) => b.length - a.length)
    .map((value) => ({
      value,
      // Playwright double-quotes and escapes values that are not plain YAML scalars.
      escaped: JSON.stringify(value).slice(1, -1),
    }));
  if (candidates.length === 0) {
    return snapshot;
  }
  return snapshot
    .split("\n")
    .map((line) => {
      const match = VALUED_TEXTBOX_LINE.exec(line);
      const head = match?.[1];
      const tail = match?.[2];
      if (head === undefined || tail === undefined) {
        return line;
      }
      for (const { value, escaped } of candidates) {
        const whole = tail === value || tail === `"${escaped}"` || tail === `'${value}'`;
        const partial =
          value.length >= MIN_SUBSTRING_MATCH_LENGTH &&
          (tail.includes(value) || tail.includes(escaped));
        if (whole || partial) {
          return `${head}${MASK_CHAR.repeat(value.length)}`;
        }
      }
      return line;
    })
    .join("\n");
}
