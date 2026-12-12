# Changelog

## 0.2.0 — 2026-12-12

- Rows no longer shift when a roll starts or ends. Cell widths now follow the
  font's kerning, measured once per string, so the rolling row matches the
  resting text.
- Inserted and removed cells open and close with their glyph's own motion, so
  counters that gain or lose digits glide instead of lurching.
- Use `warmupTexts` to pre-measure up to 22 labels, including their glyphs
  and kerning. Other labels are measured on demand.

## 0.1.1 — 2026-12-12

- Superseded labels no longer flash while glyphs are still being measured.
  Changing fonts during measurement keeps the latest sizes.
- Held glyphs stay centred during rolls. Swapping wide and narrow letters
  no longer makes equal-width rows pulse as the stagger travels across them.
- Hidden measurement and held-cell views no longer compete with the label
  for screen reader focus. Reduce Motion also applies to controller timings.
- `SlotCounter` no longer gets stuck rendering a `NaN` value.
- Keep the forwarded View ref declaration portable on React Native 0.88.

## 0.1.0 — 2026-12-12

First release. React Native port of
[slot-text](https://www.npmjs.com/package/slot-text) by Daniel Belyi.

- `SlotText` — slot-machine roll for arbitrary strings, driven by a single
  Reanimated clock so a roll costs one animation regardless of length.
- `SlotCounter` — counter preset: end-aligned cells, delta-driven direction,
  pre-measured digits, tabular figures, Intl formatting.
- `presets` — curated option sets: `snappy`, `calm`, `odometer`, `jackpot`.
- `align` option, with no web equivalent: `"end"` keeps the last character in
  the last cell, so a number growing a digit leaves the ones column alone.
- Imperative controller with `set`, `flash`, `destroy` and interrupt/queue
  semantics.
- A global cap on simultaneous rolls, so a screen-wide retarget costs a
  bounded number of visible animations instead of a measure-and-mount storm.
  Labels over the cap publish their new text immediately.
- Grapheme-correct segmentation, per-style glyph measurement with warm-up,
  reduced-motion support, and an LTR-pinned cell row.
