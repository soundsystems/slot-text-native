# slot-text-native

**Text that rolls like a slot machine — for React Native and Expo.**

> ### A port of [slot-text](https://www.npmjs.com/package/slot-text) by Daniel Belyi
>
> The animation design, the option names, the defaults and the feel are all
> his — this is his library rebuilt for React Native on Reanimated, because the
> original is a browser-only DOM utility. Not affiliated with or endorsed by
> the original author. This port is Apache-2.0 licensed; the original remains
> MIT licensed, with its copyright and permission notice preserved in
> [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md).
>
> **Building for the web? Use [slot-text](https://www.npmjs.com/package/slot-text) instead.**

[![npm](https://img.shields.io/npm/v/slot-text-native)](https://www.npmjs.com/package/slot-text-native)
[![bundle](https://img.shields.io/bundlephobia/minzip/slot-text-native)](https://bundlephobia.com/package/slot-text-native)
[![license](https://img.shields.io/badge/license-Apache--2.0-blue)](./LICENSE)

Every character sits in its own clipped cell and changes by sliding. The new
glyph enters from one side while the old one leaves the other, chasing it by a
stagger step, with a springy overshoot so each letter lands with a little
bounce. Counters, prices, live stats, sort labels, Copy → Copied buttons.

Works with **any string**, not just digits — `Recently added` → `Top rated`
rolls just as cleanly as `999` → `1,000`.

<p align="center">
  <img
    alt="A balance counter rolling to a new value, a sort label rolling with a chromatic sweep, and a Copy button flashing Copied"
    src="https://gitlab.com/soundsystems/slot-text-native/-/raw/main/docs/demo.gif"
    width="640"
  >
</p>

```tsx
<SlotCounter value={balance} prefix="$" />
<SlotText text={copied ? "Copied" : "Copy"} />
```

## Why this one

- **Arbitrary text, not just numbers.** Most React Native "slot" packages are
  odometers: `from` → `to`, digits only. This animates any string, including
  length changes, with per-glyph measurement and eased cell resizing so a wide
  glyph is never cropped by a suddenly-narrow cell.
- **One animation per roll, not one per letter.** A single Reanimated clock
  drives the whole label; each cell derives its own slice of the stagger inside
  its worklet. A long label costs the same as a short one, and a busy JS thread
  can't freeze the wave half-way through a word.
- **Zero runtime dependencies.** One peer (Reanimated, which you already have).
  No SVG, no masked view, no gradient library, no native module, no config
  plugin. Works in bare React Native as well as Expo.
- **Interruptible.** Spam the trigger. Rolls interrupt cleanly or queue behind
  each other, and `flash()` handles the whole Copy → Copied → Copy cycle.
- **Accessible by default.** Reduce Motion collapses rolls to instant swaps
  with no behaviour change; mid-roll cells are hidden from screen readers.

## Install

```bash
pnpx expo install slot-text-native react-native-reanimated
```

Reanimated 4+ with its babel plugin configured. That's the whole setup.

Peer range is deliberately wide (`react-native >=0.78`, `reanimated >=4.0`),
but the library, its tests and the example app are all developed and verified
against one stack — the one Expo SDK 57 pins:

| | |
|---|---|
| react-native | 0.86.3 |
| react-native-reanimated | 4.5.1 |
| react-native-worklets | 0.10.1 |
| react | 19.2.3 |

## Counters

`SlotCounter` is `SlotText` with counter-shaped defaults, so the ones column
stays put as the number gains or loses digits:

```tsx
import { SlotCounter } from "slot-text-native";

<SlotCounter value={1234567} />                        // 1,234,567
<SlotCounter value={42.5} prefix="$" minimumFractionDigits={2} />
<SlotCounter value={total} locale="de-DE" />           // 1.234.567
<SlotCounter value={views} format={(n) => `${n / 1000}k`} />
```

What it sets up for you:

| | |
|---|---|
| `align: "end"` | `99 → 100` grows a new cell on the **left**. The ones column stays put, like a real odometer. |
| Direction follows the delta | Rising values roll up, falling values roll down. |
| Digits pre-measured | Digit boxes, separators and affixes warm at mount. New formatted values still need a layout pass for kerning. |
| `tabular-nums` | Equal-width digit cells, so nothing shimmies as the number changes. |
| `restLayout: "slots"` | Keep the previous cells visible while a new value is measured. |

All of it is overridable: `options`, `restLayout`, `tabularNums`, `textStyle`.

Props: `value`, `prefix`, `suffix`, `locale`, `minimumFractionDigits`,
`maximumFractionDigits`, `useGrouping`, `format`, `tabularNums`, plus
everything `SlotText` takes.

## Text

```tsx
import { SlotText, chromatic } from "slot-text-native";

export function CopyLabel({ copied }: { copied: boolean }) {
  return (
    <SlotText
      text={copied ? "Copied" : "Copy"}
      textStyle={{ fontSize: 16, fontWeight: "600" }}
      options={{
        direction: copied ? "up" : "down",
        color: copied ? chromatic() : undefined,
      }}
    />
  );
}
```

`chromatic()` tints each incoming glyph its own hue and fades it back to the
resting colour as it lands — a spectrum sweep across the word.

### Imperative control

`flash()` shows temporary text and rolls back on its own. It's spam-safe:
repeated flashes restart the revert timer instead of queueing extra rolls, and
an explicit `set()` cancels a pending revert.

```tsx
import { SlotText, useSlotTextController } from "slot-text-native";

function CopyButton() {
  const label = useSlotTextController();

  return (
    <Pressable onPress={() => label.current?.flash("Copied")}>
      <SlotText controllerRef={label} text="Copy" />
    </Pressable>
  );
}
```

```ts
label.current.set("Copied", { direction: "up" });
label.current.flash("Copied", {
  revertAfter: 1400,
  enter: { direction: "up", color: chromatic() },
  exit: { direction: "down" },
});
label.current.value;     // the text currently targeted
label.current.destroy();
```

## Options

```ts
type SlotOptions = {
  align?: "start" | "end";   // "start" — which end holds still on a length change
  direction?: "up" | "down"; // "down"
  stagger?: number;          // 45   — per-character delay
  duration?: number;         // 300  — slide duration per character
  exitOffset?: number;       // 50   — how far the incoming glyph trails
  easing?: EasingFunction;   // Easing.bezier(0.34, 1.56, 0.64, 1)
  bounce?: number;           // 0.6  — per-letter speed and tilt variation
  color?: string | ((index, total) => string);
  colorFade?: number;        // 280  — tint fade-back
  skipUnchanged?: boolean;   // true — hold identical glyphs still
  interrupt?: boolean;       // true — cut a running roll, or queue behind it
};
```

`interrupt: true` cuts off a visible roll and starts fresh from its target.
If the previous target is still waiting for glyph measurements, the roll
starts from the visible label instead.
`interrupt: false` lets the current roll finish and plays the latest call made
mid-roll once it lands — good for spam-prone triggers.

`skipUnchanged: true` holds identical characters at the same index still, which
is what you want for aligned labels (`Copy` → `Copied`). Turn it off when the
two strings share nothing, so the whole line rolls as one.

A custom `easing` runs on the UI thread, so a plain function must be a worklet.
Anything from Reanimated's `Easing` already is.

### Presets

Curated option sets for common jobs — spread one and override what you need:

```tsx
import { presets, SlotText } from "slot-text-native";

<SlotText text={sortLabel} options={presets.snappy} />
<SlotText text={status} options={{ ...presets.calm, direction: "up" }} />
```

| Preset | Feel | For |
|---|---|---|
| `snappy` | Quick, tight | Interface labels — sort controls, tabs, button text |
| `calm` | Barely-there | Dense or serious surfaces where motion should whisper |
| `odometer` | End-aligned digits | Pre-formatted numbers `SlotCounter` can't express |
| `jackpot` | Slow chromatic wave | Celebratory reveals — totals, wins |

No preset at all gives the library default: a springy 300 ms roll.

## Props

| Prop | Default | |
|---|---|---|
| `text` | — | The label. A change rolls to it. |
| `options` | | Roll options. Safe to pass inline — a new object identity never re-fires a roll. |
| `textStyle` | | Font and paint for the label and glyphs. Layout such as width or margin applies once to the wrapper; explicit `style` takes precedence. |
| `style` | | Wrapper layout. Alignment and distribution position the label as a unit. For glyph spacing use `textStyle.letterSpacing`, not `gap` or `columnGap`. |
| `controllerRef` | | Ref receiving the imperative controller. |
| `revision` | | Change it to re-roll the *same* text. Pair with `skipUnchanged: false` for a full spin. |
| `restLayout` | `"text"` | `"text"` is cheapest at rest; `"slots"` keeps cells mounted. See below. |
| `sizeTransition` | | Layout transition on the resting `Animated.Text`, e.g. `LinearTransition.duration(320)`. See below. |
| `sharedTransitionTag` | | Shared element tag on the resting `Animated.Text`, never the wrapper. See below. |
| `sharedTransitionStyle` | | Shared transition style for `sharedTransitionTag`. |
| `warmupChars` | | Pre-measure individual glyph boxes at mount. |
| `warmupTexts` | | Pre-measure glyph boxes and kerned widths for up to 22 labels. |
| `respectReducedMotion` | `true` | Collapse rolls to instant swaps when the OS asks. |
| `textDirection` | `"ltr"` | Writing direction of the cell row. |
| `liveRegion` | `false` | Announce settled text to screen readers. |
| `accessibilityLabel` | `text` | |

### `restLayout`

Cell advances use the font’s spacing for the whole string. Both modes use
the same measured widths at the start and end of a roll. Layout styles
such as `gap` apply only to the wrapper, not between individual cells.
In a wider box, `textStyle.textAlign` (`left`, `center` or `right`) places
the label as a unit unless you explicitly align it with `style`. With
`textDirection="auto"`, physical left and right follow the native row's
inherited direction after layout. A `textStyle.backgroundColor` paints
one backing the width of the label, including any text corner radius.
Use `style.backgroundColor` to fill the entire wrapper instead.

- **`"text"`** — one plain `<Text>` at rest. Cheapest, and native pair spacing
  is pixel-perfect while the label sits still; during a roll each glyph is
  centred in its own cell, so individual letters can shift slightly.
- **`"slots"`** keeps per-glyph cells at rest and while the next label is
  measured, at the cost of one view per character at rest.

`"slots"` for labels that animate often (counters, live values); `"text"` for
labels that rarely change. `SlotCounter` picks `"slots"` for you.

### Text size morphing

Reanimated 4.9.0 with React Native 0.89+ can morph `fontSize`, `lineHeight`
and `letterSpacing` on a shared or layout-animated `Text`. Pass
`sizeTransition` and/or `sharedTransitionTag` to rest the settled label as
one `Animated.Text` — including `restLayout="slots"` and `SlotCounter` —
so both screens expose the same native text node. Rolls still use per-glyph
cells. With Reduce Motion on, `layout` is omitted so a size change snaps.

```tsx
import { LinearTransition, SharedTransition } from "react-native-reanimated";

<SlotText
  text={title}
  sizeTransition={LinearTransition.duration(320)}
  sharedTransitionTag="article-title"
  sharedTransitionStyle={SharedTransition.duration(600)}
  textStyle={{ fontSize: expanded ? 34 : 17 }}
/>
```

Wrap each screen in `SharedTransitionBoundary`. On React Native 0.89+ the
iOS back gesture can scrub the shared `Text` morph. Without a morph prop
the label still rests as a plain `<Text>`.

### `warmupChars` and `warmupTexts`

A glyph can only roll once it's been measured, and measurement costs a layout
pass — glyph boxes for the roll band, and each string's kerned advances for
the cell widths. The initial text is measured at mount. To start a roll
without another layout pass, warm the exact labels ahead of time:

```tsx
<SlotText
  text={sortLabel}
  warmupTexts={["Recently added", "Lowest price", "Top rated"]}
/>
```

`warmupTexts` measures both glyph boxes and prefix widths for the first 22
distinct nonempty labels. The bounded cache reserves space for the two ends
of a roll. Longer lists still work: extra labels measure on demand, usually
one layout pass. Use `warmupChars` to warm individual glyph boxes when the
full strings aren't known in advance, as in `SlotCounter`.

## Example app

An interactive playground lives in [`example/`](./example) — every option as a
live control, the counter, all four presets, and the flash button:

```bash
pnpm install
pnpm --filter slot-text-native-example ios
```

It consumes the library straight from `src/`, so edits hot-reload without a
rebuild.

## How it works

One Reanimated shared value drives the whole label: a clock animated linearly
across the transition. Each cell derives its own slice of the stagger from that
clock inside its worklet, so a roll costs a **single animation** no matter how
long the text is.

That matters for more than allocation counts. A timer-driven stagger — one
`setTimeout` per letter — freezes on a half-swapped word the moment the JS
thread blocks on app work. Declaring the whole timeline up front and reading it
from a UI-thread clock means the wave finishes even when JavaScript doesn't.

Cell widths come from measuring every prefix of the string in one hidden pass:
adjacent-prefix differences give each glyph's advance *inside the string*,
including kerning. A roll uses the measured widths of both labels, subject
to native layout rounding. Replacement cells resize together. Incoming
tint fades do not extend the width animation of a held neighbour.
Inserted and removed cells resize on their own staggered timelines. An inserted
cell starts opening at its scheduled time. Its face enters `exitOffset` ms
later (earlier for a negative offset). During a mixed roll
the row can temporarily be wider or narrower than either
endpoint. Text is segmented with
`Intl.Segmenter`, so ZWJ emoji (👨‍👩‍👧) and combining marks stay in one cell.

Rolls are also capped globally: when a screen-wide data change retargets more
than 16 labels in one commit — a virtualized list re-sorting, say — the surplus
labels swap instantly instead of piling a measure-and-mount storm onto the JS
thread. The visible handful still roll; the rest just update.

## Font support

Works well with monospace fonts (every cell identical) and proportional
Latin/Cyrillic/Greek fonts including italics and glyphs with overhang.

Known tradeoffs, inherent to any per-character slot animation:

- **Pair spacing can change while rolling.** Each glyph centres in its own
  cell, so how much a tight pair like `AV` shifts depends on the font and size.
  Measuring the advances preserves the pair’s overall width, not the exact
  position of each letter.
- **Ligatures won't form** — `fi`, `fl` and coding ligatures stay separate.
- **Joined scripts are unsupported.** Arabic, Devanagari and other shaping
  scripts need contextual letterforms across the whole string.
- **Right-to-left text** needs `textDirection="auto"`; the default pins the row
  to LTR so Latin labels keep their order inside an RTL app.
- **Tall display fonts** may clip against the vertical roll mask. React Native
  has no per-axis overflow, so cells are widened by the tilt's horizontal reach
  and pulled back with a negative margin to keep that clip off the glyph.

Ideal for short labels, numbers, statuses and commands — in essentially any
font you'd use for those.

## Differences from the web `slot-text`

Same options and defaults, with these deliberate divergences:

1. **Grapheme-correct splitting.** The web build indexes by UTF-16 code unit;
   this one segments graphemes, so emoji and combining marks survive.
2. **Flash dwell starts after the entry roll settles**, not when `flash()` is
   called — a slow entry roll no longer eats into the dwell.
3. **Chromatic spread covers the target text**, not the longer of the two
   strings, so a shrinking label still lands a full sweep.
4. **`align` and `revision`** have no web equivalent.
5. **Replacement cells resize together** while their vertical motion staggers.
   Swapping wide and narrow letters no longer pushes neighbouring views around.
6. **Interruptions skip unpainted labels** so waiting for a native layout pass
   never makes an outdated value flash on screen.
7. **Cell widths ride the glyph wave.** Upstream opens a growing cell on a
   fixed early timer and holds a shrinking cell wide until 55% before closing
   late, so on a length change the row's total width overshoots, hangs, then
   snaps into place — visible layout shift on counters. Here a removed cell
   narrows during its exit, and an inserted cell opens on its glyph’s schedule
   independently of the incoming face’s `exitOffset`.

## Credits

The animation this implements is Daniel Belyi's, from
[slot-text](https://www.npmjs.com/package/slot-text) — the clipped per-character
cell, the chasing entry, the springy settle, the per-letter wobble, the option
names and their defaults. This package ports that design to React Native and
adds the platform's missing pieces: glyph measurement, a UI-thread clock,
end-alignment and a counter preset.

This port is licensed under [Apache 2.0](./LICENSE), with attribution in
[NOTICE](./NOTICE). The original `slot-text` remains MIT licensed; its complete
copyright and permission notice ships in
[THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md).

The public GitHub mirror is [soundsystems/slot-text-native](https://github.com/soundsystems/slot-text-native).
Development and merge requests remain on [GitLab](https://gitlab.com/soundsystems/slot-text-native).

If this is useful to you, star [the original](https://www.npmjs.com/package/slot-text) too.
