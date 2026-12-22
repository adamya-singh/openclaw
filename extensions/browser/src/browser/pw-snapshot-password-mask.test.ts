import type { Page } from "playwright-core";
import { describe, expect, it, vi } from "vitest";
import {
  collectPasswordFieldValues,
  maskPasswordFieldValues,
  snapshotHasValuedTextbox,
} from "./pw-snapshot-password-mask.js";

const SECRET = "practice-not-a-secret";

describe("AI snapshot password masking", () => {
  it("replaces a filled password field's value with bullets of the same length", () => {
    const snapshot = [
      '- textbox "Username" [ref=e6]: practice-user',
      `- textbox "Password" [active] [ref=e8]: ${SECRET}`,
      '- button "Sign in" [ref=e11]',
    ].join("\n");

    expect(maskPasswordFieldValues(snapshot, [SECRET])).toBe(
      [
        '- textbox "Username" [ref=e6]: practice-user',
        `- textbox "Password" [active] [ref=e8]: ${"•".repeat(SECRET.length)}`,
        '- button "Sign in" [ref=e11]',
      ].join("\n"),
    );
  });

  it("masks values Playwright quoted and escaped", () => {
    const value = 'p"w: #1';
    const snapshot = `    - textbox "Password" [ref=f1e2]: ${JSON.stringify(value)}`;

    expect(maskPasswordFieldValues(snapshot, [value])).toBe(
      `    - textbox "Password" [ref=f1e2]: ${"•".repeat(value.length)}`,
    );
  });

  it("leaves field names, other fields, and short coincidental text alone", () => {
    const snapshot = [
      '- textbox "Password" [ref=e1]',
      '- textbox "abc" [ref=e2]: xabcx',
      "- paragraph [ref=e3]: abc",
    ].join("\n");

    expect(maskPasswordFieldValues(snapshot, ["Password", "abc"])).toBe(snapshot);
    expect(snapshotHasValuedTextbox(snapshot)).toBe(true);
    expect(snapshotHasValuedTextbox('- textbox "Password" [ref=e1]\n- button "Go"')).toBe(false);
  });

  it("collects values from every live frame and fails closed on a live frame error", async () => {
    const frame = (values: string[] | Error, detached = false) => ({
      isDetached: () => detached,
      evaluate: vi.fn(async () => {
        if (values instanceof Error) {
          throw values;
        }
        return values;
      }),
    });
    const page = (frames: unknown[]) => ({ frames: () => frames }) as unknown as Page;

    await expect(
      collectPasswordFieldValues(page([frame(["one"]), frame(["two", "one"]), frame([], true)])),
    ).resolves.toEqual(["one", "two"]);
    await expect(
      collectPasswordFieldValues(page([frame(new Error("evaluate failed"))])),
    ).rejects.toThrow("evaluate failed");
  });
});
