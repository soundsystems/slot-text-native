import { describe, expect, it } from "bun:test";
import {
  buildTransitionPlan,
  chromatic,
  getGlyphTiming,
  getWidthTiming,
  normalizeOptions,
  splitGraphemes,
  toRgba,
  withoutMotion,
} from "../utils";

describe("splitGraphemes", () => {
  it("keeps ZWJ emoji sequences in one cell", () => {
    expect(splitGraphemes("a👨‍👩‍👧b")).toEqual(["a", "👨‍👩‍👧", "b"]);
  });

  it("keeps combining marks attached to their base letter", () => {
    expect(splitGraphemes("éx")).toEqual(["é", "x"]);
  });
});

describe("chromatic", () => {
  it("sweeps the hue across the line and wraps past 360", () => {
    const color = chromatic({ from: 60, spread: 320 });
    expect(color(0, 3)).toBe("hsl(60, 92%, 60%)");
    expect(color(2, 3)).toBe("hsl(20, 92%, 60%)");
  });

  it("pins a single glyph to the start of the sweep", () => {
    expect(chromatic()(0, 1)).toBe("hsl(0, 92%, 60%)");
  });
});

describe("getGlyphTiming", () => {
  it("is deterministic for a given index", () => {
    const options = normalizeOptions();
    expect(getGlyphTiming(2, 5, "c", options)).toEqual(
      getGlyphTiming(2, 5, "c", options)
    );
  });

  it("collapses to a single lockstep wave when bounce is zero", () => {
    const options = normalizeOptions({ bounce: 0, duration: 300, stagger: 40 });
    expect(getGlyphTiming(3, 5, "c", options)).toEqual({
      base: 120,
      duration: 300,
      tilt: 0,
    });
  });

  it("pulls tail glyphs into the middle of the wave instead of behind it", () => {
    const options = normalizeOptions({ bounce: 0, duration: 300, stagger: 40 });
    const tail = getGlyphTiming(5, 3, "", options);
    const last = getGlyphTiming(2, 3, "c", options);
    // A glyph rolling out to nothing must not start after the new word lands.
    expect(tail.base).toBeLessThan(last.base + last.duration);
    expect(tail.duration).toBeLessThan(last.duration);
  });
});

describe("getWidthTiming", () => {
  const timing = { base: 100, duration: 300, tilt: 0 };

  it("tracks the glyph's own slide window", () => {
    expect(getWidthTiming(timing)).toEqual({
      delay: 100,
      duration: 300,
    });
  });

  it("finishes opening before a trailing glyph lands", () => {
    // The incoming glyph lands at base + exitOffset + duration; the cell is
    // fully open at base + duration, exitOffset earlier.
    const width = getWidthTiming(timing);
    const exitOffset = 50;
    expect(width.delay + width.duration).toBeLessThan(
      timing.base + exitOffset + timing.duration
    );
  });
});

describe("row width during a roll", () => {
  // The renderer's width interpolation, reproduced with a monotone stand-in
  // easing: summed across cells it must glide from the old total to the new
  // one. Before widths were synced to the glyph windows, a shrinking counter
  // expanded PAST its starting width, then snapped down near the end.
  const widths: Record<string, number> = { ",": 12, ".": 12, $: 28 };
  for (const digit of "0123456789") {
    widths[digit] = 30;
  }
  // Replacement cells share one window (so equal-width swaps never pulse)
  // while inserted and removed cells keep their own glyph window, so the
  // total can drift a few pixels outside the envelope mid-roll. The old
  // behaviour overshot by tens of pixels.
  const TOLERANCE = 6;
  const ease = (t: number) => t * (2 - t);
  const progress = (elapsed: number, delay: number, duration: number) => {
    if (duration <= 0) {
      return 1;
    }
    const t = (elapsed - delay) / duration;
    if (t <= 0) {
      return 0;
    }
    return t >= 1 ? 1 : t;
  };
  const rowWidthAt = (
    plan: ReturnType<typeof buildTransitionPlan>,
    elapsed: number
  ) =>
    plan.entries.reduce((sum, entry) => {
      const fromW = widths[entry.fromChar] ?? 0;
      const toW = widths[entry.toChar] ?? 0;
      if (!entry.animates) {
        return sum + toW;
      }
      const t = ease(
        progress(elapsed, entry.width.delay, entry.width.duration)
      );
      return sum + fromW + (toW - fromW) * t;
    }, 0);

  it("glides monotonically when a counter loses digits", () => {
    const plan = buildTransitionPlan("$9,930.25", "$148.75", { align: "end" });
    const start = rowWidthAt(plan, 0);
    const end = rowWidthAt(plan, plan.total);

    let previous = start;
    for (let t = 0; t <= plan.total; t += 16) {
      const width = rowWidthAt(plan, t);
      // Stays inside the endpoint envelope, give or take a few pixels.
      expect(width).toBeLessThanOrEqual(start + TOLERANCE);
      expect(width).toBeGreaterThanOrEqual(end - TOLERANCE);
      // And never moving back toward the old width.
      expect(width).toBeLessThanOrEqual(previous + TOLERANCE);
      previous = width;
    }
    expect(end).toBeLessThan(start);
  });

  it("glides monotonically when a counter gains digits", () => {
    const plan = buildTransitionPlan("$148.75", "$9,930.25", { align: "end" });
    const start = rowWidthAt(plan, 0);
    const end = rowWidthAt(plan, plan.total);

    let previous = start;
    for (let t = 0; t <= plan.total; t += 16) {
      const width = rowWidthAt(plan, t);
      expect(width).toBeGreaterThanOrEqual(start - TOLERANCE);
      expect(width).toBeLessThanOrEqual(end + TOLERANCE);
      expect(width).toBeGreaterThanOrEqual(previous - TOLERANCE);
      previous = width;
    }
    expect(end).toBeGreaterThan(start);
  });
});

describe("buildTransitionPlan width windows", () => {
  it("shares one width window across replacement cells", () => {
    const plan = buildTransitionPlan("Wi", "iW");
    const [first, second] = plan.entries;
    expect(first?.width).toEqual(second?.width);
  });

  it("keeps inserted and removed cells on their own glyph window", () => {
    const plan = buildTransitionPlan("99", "100", { align: "end" });
    const [inserted] = plan.entries;
    expect(inserted?.fromChar).toBe("");
    expect(inserted?.width).toEqual({
      delay: inserted?.timing.base,
      duration: inserted?.timing.duration,
    });
    const [removed] = buildTransitionPlan("100", "99", {
      align: "end",
    }).entries;
    expect(removed?.toChar).toBe("");
    expect(removed?.width).toEqual({
      delay: removed?.timing.base,
      duration: removed?.timing.duration,
    });
  });
});

describe("buildTransitionPlan", () => {
  it("holds unchanged glyphs static and rolls the rest", () => {
    const plan = buildTransitionPlan("Copy", "Copied");
    expect(plan.entries.map((entry) => entry.animates)).toEqual([
      false,
      false,
      false,
      true,
      true,
      true,
    ]);
    expect(plan.changed).toBe(true);
    expect(plan.maxLen).toBe(6);
  });

  it("rolls every glyph when skipUnchanged is off", () => {
    const plan = buildTransitionPlan("Copy", "Copied", {
      skipUnchanged: false,
    });
    expect(plan.entries.every((entry) => entry.animates)).toBe(true);
  });

  it("reports no change and no duration for identical text", () => {
    const plan = buildTransitionPlan("Copy", "Copy");
    expect(plan.changed).toBe(false);
    expect(plan.total).toBe(0);
  });

  it("marks a zero-duration swap as changed but instant", () => {
    const plan = buildTransitionPlan("Copy", "Paste", { duration: 0 });
    expect(plan.changed).toBe(true);
    expect(plan.total).toBe(0);
    expect(plan.entries.every((entry) => entry.animates)).toBe(false);
  });

  it("covers the slowest glyph, its colour fade and its width close", () => {
    const plan = buildTransitionPlan("ab", "xyz", {
      bounce: 0,
      color: "#ff0000",
      colorFade: 200,
      duration: 300,
      exitOffset: 50,
      stagger: 40,
    });
    // Last glyph: base 80 + exitOffset 50 + duration 300 + fade 200, + tail.
    expect(plan.total).toBe(710);
  });

  it("finishes outgoing faces and widths even when incoming faces lead", () => {
    for (const [from, to] of [
      ["AW", "A"],
      ["A", "AW"],
      ["AW", "AV"],
    ] as const) {
      const plan = buildTransitionPlan(from, to, {
        bounce: 0,
        duration: 200,
        exitOffset: -150,
        stagger: 0,
      });
      const [, cell] = plan.entries;
      expect(cell.exitDelay).toBe(-150);
      expect(plan.total).toBeGreaterThan(
        cell.timing.base + cell.timing.duration
      );
      expect(plan.total).toBeGreaterThan(
        cell.width.delay + cell.width.duration
      );
    }
  });

  it("splits graphemes once and hands the arrays to the renderer", () => {
    const plan = buildTransitionPlan("añ", "año");
    expect(plan.fromChars).toEqual(["a", "ñ"]);
    expect(plan.toChars).toEqual(["a", "ñ", "o"]);
  });
});

describe("buildTransitionPlan alignment", () => {
  it("keeps the ones column still when a number grows a digit", () => {
    const plan = buildTransitionPlan("99", "100", { align: "end" });
    expect(plan.entries.map((entry) => [entry.fromChar, entry.toChar])).toEqual(
      [
        ["", "1"],
        ["9", "0"],
        ["9", "0"],
      ]
    );
  });

  it("keeps the ones column still when a number loses a digit", () => {
    const plan = buildTransitionPlan("100", "99", { align: "end" });
    expect(plan.entries.map((entry) => [entry.fromChar, entry.toChar])).toEqual(
      [
        ["1", ""],
        ["0", "9"],
        ["0", "9"],
      ]
    );
  });

  it("still joins back to the original strings after padding", () => {
    const plan = buildTransitionPlan("99", "100", { align: "end" });
    expect(plan.fromChars.join("")).toBe("99");
    expect(plan.toChars.join("")).toBe("100");
  });

  it("defaults to start alignment, matching the web library", () => {
    const plan = buildTransitionPlan("99", "100");
    expect(plan.entries.map((entry) => [entry.fromChar, entry.toChar])).toEqual(
      [
        ["9", "1"],
        ["9", "0"],
        ["", "0"],
      ]
    );
  });

  it("indexes the chromatic sweep against real glyphs, not padding", () => {
    const plan = buildTransitionPlan("9", "100", {
      align: "end",
      color: (index, total) => `${index}/${total}`,
    });
    expect(plan.entries.map((entry) => entry.tint)).toEqual([
      "0/3",
      "1/3",
      "2/3",
    ]);
  });
});

describe("withoutMotion", () => {
  it("zeroes every timing while preserving behavioural options", () => {
    const reduced = withoutMotion({
      color: "#ff0000",
      duration: 300,
      interrupt: false,
      skipUnchanged: false,
      stagger: 45,
    });
    expect(reduced).toEqual({
      bounce: 0,
      color: "#ff0000",
      colorFade: 0,
      duration: 0,
      exitOffset: 0,
      interrupt: false,
      skipUnchanged: false,
      stagger: 0,
    });
  });
});

describe("toRgba", () => {
  it("unpacks a processed colour into channels once", () => {
    expect(toRgba("#ff0000")).toEqual({ a: 1, b: 0, g: 0, r: 255 });
  });

  it("returns undefined for an absent colour", () => {
    expect(toRgba(undefined)).toBeUndefined();
  });
});

it("keeps horizontal advance steady when proportional glyphs trade places", () => {
  const plan = buildTransitionPlan("iW", "Wi", {
    bounce: 0,
    duration: 300,
    stagger: 80,
  });
  const [left, right] = plan.entries;
  expect(left.timing.base).not.toBe(right.timing.base);
  expect(left.width).toEqual(right.width);
});

it("does not resize a late replacement during a held prefix", () => {
  const plan = buildTransitionPlan("abcdW", "abcdi", {
    bounce: 0,
    duration: 300,
    stagger: 80,
  });
  expect(plan.entries[4].width).toEqual({ delay: 320, duration: 300 });
});

for (const [from, to] of [
  ["AV", "V"],
  ["V", "AV"],
] as const) {
  it(`does not delay held widths for tint or offset during ${from} to ${to}`, () => {
    for (const exitOffset of [-100, 0, 100]) {
      const plan = (colorFade: number) =>
        buildTransitionPlan(from, to, {
          align: "end",
          bounce: 0,
          color: "#ff0000",
          colorFade,
          duration: 200,
          exitOffset,
          stagger: 0,
        });
      const plain = plan(0);
      const tinted = plan(600);
      const [moving, held] = tinted.entries;
      expect(held.animates).toBe(false);
      expect(held.width).toEqual(moving.width);
      expect(held.width).toEqual(plain.entries[1].width);
      const insert = from === "V";
      const widthAt = (time: number) => {
        const progress = ({ delay, duration }: typeof held.width) =>
          Math.min(1, Math.max(0, (time - delay) / duration));
        const a = progress(moving.width);
        const v = progress(held.width);
        return insert ? 10 * a + 10 - 3 * v : 10 * (1 - a) + 7 + 3 * v;
      };
      const until = moving.width.delay + moving.width.duration;
      expect(widthAt(until / 2)).toBeCloseTo(13.5);
      expect(widthAt(until)).toBe(insert ? 17 : 10);
      expect(widthAt(tinted.total)).toBe(widthAt(until));
      if (insert) {
        expect(tinted.total).toBeGreaterThan(moving.colorDelay + 600);
      } else {
        expect(tinted.total).toEqual(plain.total);
      }
    }
  });
}
