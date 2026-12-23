import { describe, it } from "node:test";
import { expect } from "./expect.ts";
import { pushBounded, pushTextBounded } from "../evidence/sessionShared.ts";

// A long session is judged on its newest part: when a list is full, the
// oldest entry goes, not the new one (a session of two weeks was reviewed on
// its first day only, and the day's mistakes were never read).
describe("bounded session lists", () => {
  it("keep the newest entries when full", () => {
    const state = { truncated: false } as never as Parameters<typeof pushBounded>[3];
    const items: number[] = [];
    for (let i = 1; i <= 5; i++) pushBounded(items, i, 3, state);
    expect(items).toEqual([3, 4, 5]);
    expect((state as { truncated: boolean }).truncated).toBe(true);
  });

  it("keep the newest prompts when full", () => {
    const state = { truncated: false } as never as Parameters<typeof pushTextBounded>[3];
    const items: { timestamp?: string; text: string }[] = [];
    for (let i = 1; i <= 4; i++) pushTextBounded(items, { timestamp: `2026-01-0${i}T00:00:00.000Z`, text: `prompt ${i}` }, 2, state);
    expect(items.map((item) => item.text)).toEqual(["prompt 3", "prompt 4"]);
  });
});
