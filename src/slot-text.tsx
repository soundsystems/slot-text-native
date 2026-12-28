import {
  type ComponentRef,
  type ForwardRefExoticComponent,
  forwardRef,
  memo,
  type RefAttributes,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  AccessibilityInfo,
  I18nManager,
  type LayoutChangeEvent,
  Platform,
  type StyleProp,
  StyleSheet,
  Text,
  type TextStyle,
  View,
  type ViewStyle,
} from "react-native";
import Animated, {
  Easing,
  type SharedValue,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";
import type { SlotTextMachineDelegate } from "./state-machine";
import { SlotTextMachine } from "./state-machine";
import type {
  SlotTextController,
  SlotTextControllerRef,
  SlotTextProps,
  TransitionPlan,
} from "./types";
import {
  buildTransitionPlan,
  glyph,
  type Rgba,
  splitGraphemes,
  toRgba,
  toRgbaOrBlack,
  withoutMotion,
} from "./utils";

const DEFAULT_TEXT_COLOR = "#111827";
// Resolved once: calling .factory() per glyph per transition would rebuild the
// bezier solver thousands of times for a line of text.
const WIDTH_EASING = Easing.bezier(0.2, 0, 0, 1).factory();
const DEGREES_PER_BOUNCE = 5;
// Glyphs paint outside their advance width: round letters overshoot, bold
// faces spread, italics lean. Measured cells are exactly one advance wide, so
// without a margin of clip relief the mask shaves the outer edge of a glyph
// mid-roll — most visibly on the first letter of a word.
const INK_BLEED_RATIO = 0.08;
const EMPTY_SIZES: ReadonlyMap<string, GlyphSize> = new Map();
const EMPTY_RUNS: ReadonlyMap<string, number[]> = new Map();
const EMPTY_ADVANCES: number[] = [];

function countLeadingEmpty(chars: string[]): number {
  let count = 0;
  while (count < chars.length && chars[count] === "") {
    count += 1;
  }
  return count;
}

// Cap on simultaneous rolls across every mounted SlotText. A screen-wide data
// change (re-sorting a virtualized list, say) can retarget dozens of labels in
// one commit; past this many in-flight rolls the surplus declines the
// animation (the machine publishes the new text instantly), so a mass update
// costs a handful of visible rolls instead of a measure-and-mount storm.
const MAX_ACTIVE_ROLLS = 16;
let activeRollCount = 0;

/**
 * Test-only: clear the global roll counter. Mounted labels from earlier tests
 * never settle under fake timers, so suites that exercise the cap start from
 * zero explicitly. Not part of the public API.
 *
 * @internal
 */
export function __resetActiveRollsForTesting() {
  activeRollCount = 0;
}

// TextStyle also accepts ViewStyle. Layout belongs to one outer box, never
// the hidden prefix sizers or each individual painted face. Otherwise a
// fixed width on "ABC" also fixes "A" and "AB", yielding advances [w,0,0].
// Rolling faces share clip relief with their neighbours. Painting a fill on
// any one of those widened faces would cover the glyph beside it. Draw the
// label background once behind the ink, inside the relief, not on the row.
const BACKING_PROPERTY = /^(?:background|border|experimental_backgroundImage$)/;
const CORNER_PROPERTY = /^border(?:.*Radius|Curve)$/;
const TEXT_PROPERTY =
  /^(?:font|text|shadow|boxShadow$|color$|includeFontPadding$|letterSpacing$|lineHeight$|userSelect$|verticalAlign$|writingDirection$)/;

function splitTextStyle(style: StyleProp<TextStyle>) {
  const typography: TextStyle = {};
  const layout: ViewStyle = {};
  const flat = StyleSheet.flatten(style) ?? {};
  const { opacity, overflow, ...properties } = flat;
  let backing: ViewStyle | undefined;
  const corners: ViewStyle = {};
  for (const [key, value] of Object.entries(properties)) {
    if (BACKING_PROPERTY.test(key)) {
      if (value !== undefined) {
        backing = Object.assign(backing ?? {}, { [key]: value });
        if (CORNER_PROPERTY.test(key)) {
          Object.assign(corners, { [key]: value });
        }
      }
      continue;
    }
    Object.assign(TEXT_PROPERTY.test(key) ? typography : layout, {
      [key]: value,
    });
  }
  const compositeAlpha =
    typeof opacity === "number" ? opacity > 0 && opacity < 1 : !!opacity;
  return {
    backing,
    compositeAlpha,
    corners,
    layout,
    opacity,
    overflow,
    typography,
  };
}

// Physical text alignment follows the writing direction of the row. Place
// the whole intrinsic label, not each advance. Wrapper distribution wins.
function labelAnchor(
  align: TextStyle["textAlign"],
  direction: ViewStyle["direction"],
  reversed = false
): "center" | "flex-start" | "flex-end" | undefined {
  if (align === "center") {
    return "center";
  }
  if (align !== "left" && align !== "right") {
    return;
  }
  const rtl = direction === "rtl";
  const startOnRight = rtl !== reversed;
  return (align === "right") === startOnRight ? "flex-start" : "flex-end";
}

interface GlyphSize {
  height: number;
  width: number;
}

interface GlyphMetrics {
  key: string;
  /**
   * Kerning-true per-cell advances, one array per measured string, derived
   * from prefix widths: advance[i] = width(text[0..i]) - width(text[0..i-1]).
   * Summed they reproduce the kerned width of the whole string exactly, so a
   * roll never re-flows the row against its resting text.
   */
  runs: Map<string, number[]>;
  /** Per-glyph boxes: heights for the roll band, widths for warm-up. */
  sizes: Map<string, GlyphSize>;
}

// Strings whose advances stay cached per text style. Counters mint a new
// string every tick. Reserve both endpoints, then cache recent extras.
const MAX_CACHED_RUNS = 24;

function restingDeficit(
  sizes: ReadonlyMap<string, GlyphSize>,
  chars: readonly string[],
  advances: readonly number[],
  padding: number
) {
  let deficit = 0;
  for (const [i, advance] of advances.entries()) {
    const width = sizes.get(chars[i + padding] ?? "")?.width ?? 0;
    deficit = Math.max(deficit, width - advance);
  }
  return deficit;
}

interface TransitionState {
  key: number;
  plan: TransitionPlan;
  settled: boolean;
}

function wantsMorphRest(
  sizeTransition: SlotTextProps["sizeTransition"],
  sharedTransitionTag: SlotTextProps["sharedTransitionTag"]
) {
  return sizeTransition !== undefined || sharedTransitionTag !== undefined;
}

function resolveRestPaint({
  fromChars,
  fromRun,
  measured,
  morphRest,
  padFrom,
  padTo,
  restLayout,
  rolling,
  settled,
  sizes,
  toRun,
}: {
  fromChars: readonly string[];
  fromRun: readonly number[] | undefined;
  measured: boolean;
  morphRest: boolean;
  padFrom: number;
  padTo: number;
  restLayout: SlotTextProps["restLayout"];
  rolling: boolean;
  settled: boolean;
  sizes: ReadonlyMap<string, GlyphSize>;
  toRun: readonly number[] | undefined;
}) {
  // While a new run is being measured, keep the previously painted
  // slots. Plain text would remount the outgoing cells.
  const hold =
    restLayout === "slots" &&
    !(settled || rolling) &&
    fromRun !== undefined &&
    fromChars.every((char) => char === "" || sizes.has(char));
  // Morphing needs one native Text at rest so layout and shared
  // transitions can animate fontSize. Slot cells stay for rolls and
  // while a slots layout is holding the outgoing label.
  const restAsAnimatedText = morphRest && settled && !hold;
  return {
    holdingSource: hold,
    showSlots:
      rolling ||
      (!restAsAnimatedText && restLayout === "slots" && (measured || hold)),
    visiblePadding: hold ? padFrom : padTo,
    visibleRun: hold ? fromRun : toRun,
  };
}

/**
 * Everything one glyph needs to draw itself at an arbitrary point on the
 * transition clock. Pure numbers, resolved on the JS thread once per
 * transition, so the UI thread never parses a color or rebuilds an easing.
 */
interface GlyphAnimation {
  colorDelay: number;
  colorDuration: number;
  enterDelay: number;
  exitDelay: number;
  fromWidth: number;
  inY: number;
  outY: number;
  restColor: Rgba;
  slideDuration: number;
  tilt: number;
  tintColor: Rgba | undefined;
  toWidth: number;
  widthDelay: number;
  widthDuration: number;
}

/** Local progress of one sub-animation on the shared transition clock. */
function localProgress(elapsed: number, delay: number, duration: number) {
  "worklet";
  if (duration <= 0) {
    return 1;
  }
  const t = (elapsed - delay) / duration;
  if (t <= 0) {
    return 0;
  }
  return t >= 1 ? 1 : t;
}

function mixColor(from: Rgba, to: Rgba, t: number) {
  "worklet";
  const r = Math.round(from.r + (to.r - from.r) * t);
  const g = Math.round(from.g + (to.g - from.g) * t);
  const b = Math.round(from.b + (to.b - from.b) * t);
  const a = from.a + (to.a - from.a) * t;
  return `rgba(${r}, ${g}, ${b}, ${a})`;
}

export function useSlotTextController(): SlotTextControllerRef {
  return useRef<SlotTextController>(null);
}

// Keep declaration emit on public RN types even when View is a host component.
export const SlotText: ForwardRefExoticComponent<
  SlotTextProps & RefAttributes<ComponentRef<typeof View>>
> = forwardRef<ComponentRef<typeof View>, SlotTextProps>(
  (
    {
      accessibilityLabel,
      controllerRef,
      liveRegion = false,
      options,
      respectReducedMotion = true,
      restLayout = "text",
      revision,
      sharedTransitionStyle,
      sharedTransitionTag,
      sizeTransition,
      style,
      testID,
      text,
      textDirection = "ltr",
      textStyle,
      warmupChars,
      warmupTexts,
    },
    forwardedRef
  ) => {
    const {
      backing,
      compositeAlpha,
      corners,
      layout,
      opacity,
      overflow,
      typography: flattenedTextStyle,
    } = useMemo(() => splitTextStyle(textStyle), [textStyle]);
    const baseColor =
      typeof flattenedTextStyle?.color === "string"
        ? flattenedTextStyle.color
        : DEFAULT_TEXT_COLOR;

    // Reduced motion collapses the timings rather than bypassing the machine,
    // so set/flash/queue semantics and `value` stay identical either way.
    const systemReducedMotion = useReducedMotion();
    const motionless = respectReducedMotion && systemReducedMotion;
    const motionlessRef = useRef(motionless);
    useLayoutEffect(() => {
      motionlessRef.current = motionless;
    }, [motionless]);
    const effectiveOptions = useMemo(
      () => (motionless ? withoutMotion(options) : options),
      [motionless, options]
    );

    const [transition, setTransition] = useState<TransitionState>(() => ({
      key: 0,
      plan: buildTransitionPlan(text, text, effectiveOptions),
      settled: true,
    }));

    const sequenceRef = useRef(0);
    const viewRef = useRef<ComponentRef<typeof View>>(null);
    const initialOptionsRef = useRef(effectiveOptions);
    const initialTextRef = useRef(text);
    const latestTextRef = useRef(text);
    const machineRef = useRef<SlotTextMachine | null>(null);

    // The delegate closes over nothing that changes between renders (refs and
    // the module-level roll counter only), so it is built once. That is what
    // lets the machine live in a ref without any render-phase writes to keep
    // it current.
    const holdsActiveRollRef = useRef(false);
    const delegate = useMemo<SlotTextMachineDelegate>(() => {
      const releaseActiveRoll = () => {
        if (holdsActiveRollRef.current) {
          holdsActiveRollRef.current = false;
          activeRollCount = Math.max(0, activeRollCount - 1);
        }
      };

      return {
        settle(nextText) {
          releaseActiveRoll();
          setTransition((current) => ({
            key: current.key,
            plan: buildTransitionPlan(nextText, nextText, current.plan.options),
            settled: true,
          }));
        },
        startTransition(_fromText, _toText, plan) {
          releaseActiveRoll();
          // An imperative set/flash can override the base duration. It must
          // never override the OS setting, including on a queued flash exit.
          if (motionlessRef.current) {
            return 0;
          }
          const animates = plan.changed && plan.total > 0;

          // Over the global cap, decline: the machine settles immediately and
          // publishes the target without this label joining the pile-up.
          if (animates && activeRollCount >= MAX_ACTIVE_ROLLS) {
            return 0;
          }

          if (animates) {
            holdsActiveRollRef.current = true;
            activeRollCount += 1;
          }

          sequenceRef.current += 1;
          setTransition({
            key: sequenceRef.current,
            plan,
            settled: !plan.changed,
          });
          return plan.total;
        },
      };
    }, []);

    const controller = useMemo<SlotTextController>(
      () => ({
        destroy() {
          machineRef.current?.destroy();
        },
        flash(nextText, flashOptions) {
          machineRef.current?.flash(nextText, flashOptions);
        },
        set(nextText, nextOptions) {
          machineRef.current?.set(nextText, nextOptions);
        },
        get value() {
          return machineRef.current?.value ?? latestTextRef.current;
        },
      }),
      []
    );

    // Declared first so every effect below can rely on the machine existing.
    // Creating it here rather than lazily during render keeps the render pure
    // and survives StrictMode's setup/cleanup/setup replay.
    useLayoutEffect(() => {
      machineRef.current = new SlotTextMachine(
        initialTextRef.current,
        initialOptionsRef.current ?? {},
        delegate
      );

      return () => {
        machineRef.current?.destroy();
        machineRef.current = null;
      };
    }, [delegate]);

    useLayoutEffect(() => {
      machineRef.current?.setBaseOptions(effectiveOptions ?? {});
    }, [effectiveOptions]);

    // Roll only when the text or the animation revision changes. The machine
    // already holds the latest base options, so set() takes none: an inline
    // options object in the parent can never re-fire (and interrupt) a roll.
    const previousTextRef = useRef(text);
    const previousRevisionRef = useRef(revision);
    useEffect(() => {
      latestTextRef.current = text;
      const textChanged = previousTextRef.current !== text;
      const revisionChanged = previousRevisionRef.current !== revision;
      if (!(textChanged || revisionChanged)) {
        return;
      }
      previousTextRef.current = text;
      previousRevisionRef.current = revision;
      machineRef.current?.set(text);
    }, [revision, text]);

    useImperativeHandle(controllerRef, () => controller, [controller]);
    useImperativeHandle(
      forwardedRef,
      () => viewRef.current as ComponentRef<typeof View>,
      []
    );

    // --- Glyph metrics -----------------------------------------------------
    // Held in state keyed by the text style, so a style change derives a fresh
    // cache instead of mutating one during render.
    const styleKey = useMemo(
      () => JSON.stringify(flattenedTextStyle ?? {}),
      [flattenedTextStyle]
    );
    const [metrics, setMetrics] = useState<GlyphMetrics>(() => ({
      key: styleKey,
      runs: new Map(),
      sizes: new Map(),
    }));
    if (metrics.key !== styleKey) {
      setMetrics({ key: styleKey, runs: new Map(), sizes: new Map() });
    }
    const sizes = metrics.key === styleKey ? metrics.sizes : EMPTY_SIZES;
    const runs = metrics.key === styleKey ? metrics.runs : EMPTY_RUNS;

    // onLayout fires once per glyph. Buffering the batch and committing it in
    // a single update turns N re-renders per measure pass into one.
    const pendingRef = useRef(new Map<string, Map<string, GlyphSize>>());
    const flushRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    useEffect(
      () => () => {
        if (flushRef.current !== null) {
          clearTimeout(flushRef.current);
          flushRef.current = null;
          pendingRef.current = new Map();
        }
      },
      []
    );
    const onGlyphMeasured = useCallback(
      (measuredKey: string, char: string, size: GlyphSize) => {
        // Native layout events for two styles can arrive in either order
        // before one deferred flush. Never mix or discard the live batch.
        let pending = pendingRef.current.get(measuredKey);
        if (!pending) {
          pending = new Map();
          pendingRef.current.set(measuredKey, pending);
        }
        pending.set(char, size);

        if (flushRef.current !== null) {
          return;
        }

        flushRef.current = setTimeout(() => {
          flushRef.current = null;
          const batches = pendingRef.current;
          pendingRef.current = new Map();

          setMetrics((current) => {
            const batch = batches.get(current.key);
            if (!batch) {
              return current;
            }

            const next = new Map(current.sizes);
            for (const [key, value] of batch) {
              next.set(key, value);
            }

            return { key: current.key, runs: current.runs, sizes: next };
          });
        }, 0);
      },
      []
    );

    const {
      entries,
      fromChars,
      options: planOptions,
      toChars,
    } = transition.plan;

    // End-aligned plans pad the shorter side at the front with empty cells;
    // advances index against the real string, so cells skip the padding.
    const fromText = useMemo(() => fromChars.join(""), [fromChars]);
    const toText = useMemo(() => toChars.join(""), [toChars]);
    const padFrom = countLeadingEmpty(fromChars);
    const padTo = countLeadingEmpty(toChars);
    const fromRun = fromText === "" ? EMPTY_ADVANCES : runs.get(fromText);
    const toRun = toText === "" ? EMPTY_ADVANCES : runs.get(toText);
    const warmRuns = useMemo(() => {
      // Never request more runs than can stay resident: otherwise each
      // completed measure pass evicts a label that needs measuring again.
      // The warm set is independent of the transition plan. Segment it once
      // per input list, never again just because a new roll started.
      const labels = new Map<string, string[]>();
      for (const label of warmupTexts ?? []) {
        if (label !== "" && !labels.has(label)) {
          labels.set(label, splitGraphemes(label));
        }
        if (labels.size === MAX_CACHED_RUNS - 2) {
          break;
        }
      }
      return labels;
    }, [warmupTexts]);
    const warmupList = useMemo(
      () => [
        ...(warmupChars ? splitGraphemes(warmupChars) : []),
        ...[...warmRuns.values()].flat(),
      ],
      [warmupChars, warmRuns]
    );
    const involvedChars = useMemo(() => {
      const set = new Set<string>();
      for (const char of fromChars) {
        set.add(char);
      }
      for (const char of toChars) {
        set.add(char);
      }
      set.delete("");
      return [...set];
    }, [fromChars, toChars]);
    const unmeasuredChars = useMemo(() => {
      const wanted = new Set(involvedChars);
      for (const char of warmupList) {
        if (char !== "") {
          wanted.add(char);
        }
      }
      return [...wanted].filter((char) => !sizes.has(char));
    }, [involvedChars, sizes, warmupList]);

    // The roll gates on the advances of the two strings it is between;
    // warm-up texts measure alongside without gating anything.
    const neededRunTexts = useMemo(
      () =>
        [...new Set(transition.settled ? [toText] : [fromText, toText])].filter(
          (value) => value !== ""
        ),
      [fromText, toText, transition.settled]
    );
    const wantedRuns = useMemo(() => {
      // The machine already split the endpoints. Reuse that exact grapheme
      // sequence, without the empty alignment cells, to measure each run.
      const wanted = new Map<string, string[]>();
      for (const value of neededRunTexts) {
        const chars = value === toText ? toChars : fromChars;
        wanted.set(
          value,
          chars.filter((char) => char !== "")
        );
      }
      for (const [label, chars] of warmRuns) {
        if (!wanted.has(label)) {
          wanted.set(label, chars);
        }
      }
      return wanted;
    }, [fromChars, neededRunTexts, toChars, toText, warmRuns]);
    const missingRuns = useMemo(
      () => [...wantedRuns].filter(([value]) => !runs.has(value)),
      [runs, wantedRuns]
    );
    // A native layout event can outlive its measurement pass. Use only the
    // committed working set so a retired run cannot evict a live endpoint.
    const committedRuns = useRef(wantedRuns);
    useLayoutEffect(() => {
      committedRuns.current = wantedRuns;
    }, [wantedRuns]);
    const onRunMeasured = useCallback(
      (measuredKey: string, runText: string, advances: number[]) => {
        const activeRuns = committedRuns.current;
        if (!activeRuns.has(runText)) {
          return;
        }
        setMetrics((current) => {
          if (current.key !== measuredKey || current.runs.has(runText)) {
            return current;
          }
          const next = new Map(current.runs);
          if (next.size >= MAX_CACHED_RUNS) {
            for (const previous of next.keys()) {
              if (!activeRuns.has(previous)) {
                next.delete(previous);
                break;
              }
            }
          }
          next.set(runText, advances);
          return { key: measuredKey, runs: next, sizes: current.sizes };
        });
      },
      []
    );
    const runsReady = neededRunTexts.every((value) => runs.has(value));

    const measured =
      runsReady && involvedChars.every((char) => sizes.has(char));
    const rolling = !transition.settled && measured;

    const morphRest = wantsMorphRest(sizeTransition, sharedTransitionTag);
    const { holdingSource, showSlots, visibleRun, visiblePadding } = useMemo(
      () =>
        resolveRestPaint({
          fromChars,
          fromRun,
          measured,
          morphRest,
          padFrom,
          padTo,
          restLayout,
          rolling,
          settled: transition.settled,
          sizes,
          toRun,
        }),
      [
        fromChars,
        fromRun,
        measured,
        morphRest,
        padFrom,
        padTo,
        restLayout,
        rolling,
        sizes,
        toRun,
        transition.settled,
      ]
    );

    let glyphHeight = 0;
    for (const char of involvedChars) {
      glyphHeight = Math.max(glyphHeight, sizes.get(char)?.height ?? 0);
    }

    // Horizontal clip relief. RN has no per-axis overflow, so the vertical
    // roll mask also crops sideways — where the web build keeps overflow-x
    // visible for tilt corners and glyph overhang. Widening the cell by the
    // tilt's horizontal reach and pulling it back with a negative margin
    // restores that room without moving the glyph or the row.
    const overhang = useMemo(() => {
      if (glyphHeight <= 0) {
        return 0;
      }
      const maxTilt = planOptions.bounce * DEGREES_PER_BOUNCE;
      const tiltReach = (glyphHeight * Math.sin((maxTilt * Math.PI) / 180)) / 2;
      // Even when an advance closes to zero, a slowly easing face can
      // still be on screen. Reserve room for the wider ink box at the
      // narrowest point, including inserted, removed and kerned cells.
      let widthDeficit = 0;
      if (rolling) {
        for (const [index, entry] of entries.entries()) {
          const fromWidth = sizes.get(entry.fromChar)?.width ?? 0;
          const toWidth = sizes.get(entry.toChar)?.width ?? 0;
          const narrowest = Math.min(
            fromRun?.[index - padFrom] ?? 0,
            toRun?.[index - padTo] ?? 0
          );
          widthDeficit = Math.max(
            widthDeficit,
            Math.max(fromWidth, toWidth) - narrowest
          );
        }
      } else if (showSlots && visibleRun) {
        // A kerned advance may be narrower than the resting ink as well.
        widthDeficit = restingDeficit(
          sizes,
          holdingSource ? fromChars : toChars,
          visibleRun,
          visiblePadding
        );
      }
      return Math.ceil(
        tiltReach + glyphHeight * INK_BLEED_RATIO + widthDeficit / 2
      );
    }, [
      entries,
      fromRun,
      glyphHeight,
      padFrom,
      padTo,
      planOptions.bounce,
      rolling,
      sizes,
      toRun,
      showSlots,
      visiblePadding,
      visibleRun,
      holdingSource,
      fromChars,
      toChars,
    ]);

    const animations = useMemo<(GlyphAnimation | null)[]>(() => {
      if (!rolling) {
        return [];
      }

      const restColor = toRgbaOrBlack(baseColor);
      const travel = Math.ceil(glyphHeight);
      const outY = planOptions.direction === "down" ? travel : -travel;
      const inY = planOptions.direction === "down" ? -travel : travel;

      return entries.map((entry, index) => {
        // Kerning-true advances: each cell is as wide as its glyph is inside
        // the whole string, so the summed row matches the kerned text exactly
        // at both ends of the roll.
        // Empty padding lies outside the run at either end.
        const fromWidth = fromRun?.[index - padFrom] ?? 0;
        const toWidth = toRun?.[index - padTo] ?? 0;
        const widthChanges = fromWidth !== toWidth;
        if (!(entry.animates || widthChanges)) {
          return null;
        }

        return {
          colorDelay: entry.colorDelay,
          colorDuration: planOptions.colorFade,
          enterDelay: entry.exitDelay,
          exitDelay: entry.timing.base,
          fromWidth,
          inY,
          outY,
          restColor,
          slideDuration: entry.timing.duration,
          tilt: entry.timing.tilt,
          tintColor: entry.toChar === "" ? undefined : toRgba(entry.tint),
          toWidth,
          widthDelay: widthChanges ? entry.width.delay : 0,
          widthDuration: widthChanges ? entry.width.duration : 0,
        } satisfies GlyphAnimation;
      });
    }, [
      baseColor,
      entries,
      fromRun,
      glyphHeight,
      padFrom,
      padTo,
      planOptions,
      rolling,
      toRun,
    ]);

    // One clock for the whole label. Every glyph derives its own slice of the
    // stagger from it, so a roll costs a single animation no matter how long
    // the text is — and a busy JS thread cannot stall the wave halfway.
    const clock = useSharedValue(0);
    const epoch = useSharedValue(-1);
    const easingFn = useMemo(() => {
      const { easing } = planOptions;
      return typeof easing === "function" ? easing : easing.factory();
    }, [planOptions.easing]);

    const { total } = transition.plan;
    useEffect(() => {
      if (!rolling) {
        return;
      }

      // Arming the epoch is what releases the glyphs from their start pose, so
      // the first painted frame is correct even before this effect runs.
      clock.value = 0;
      epoch.value = transition.key;
      clock.value = withTiming(total, {
        duration: total,
        easing: Easing.linear,
      });
      machineRef.current?.notePainted();
    }, [clock, epoch, rolling, total, transition.key]);

    const settledText = toText;
    useEffect(() => {
      if (!(liveRegion && transition.settled)) {
        return;
      }
      if (Platform.OS === "ios") {
        // Android gets this from accessibilityLiveRegion on the row.
        AccessibilityInfo.announceForAccessibility(settledText);
      }
    }, [liveRegion, settledText, transition.settled]);

    const sizerStyle = useMemo(
      () => [flattenedTextStyle, styles.sizer],
      [flattenedTextStyle]
    );
    const faceStyle = useMemo(
      () => [flattenedTextStyle, styles.face, { color: baseColor }],
      [baseColor, flattenedTextStyle]
    );
    const staticFaceStyle = useMemo(
      () => [flattenedTextStyle, styles.staticFace, { color: baseColor }],
      [baseColor, flattenedTextStyle]
    );
    // An auto row can inherit RTL inside an LTR app (or vice versa).
    // Yoga positions a one-point start marker in a two-point row. Its local
    // x changes with inherited direction, without measuring the label again.
    const [nativeDirection, setNativeDirection] = useState<"ltr" | "rtl">(() =>
      I18nManager.isRTL ? "rtl" : "ltr"
    );
    const onInlineStart = useCallback((event: LayoutChangeEvent) => {
      setNativeDirection(event.nativeEvent.layout.x > 0.5 ? "rtl" : "ltr");
    }, []);
    const { rowStyle, clipAnchor, probe } = useMemo(() => {
      const writing =
        textDirection === "auto" ? null : { direction: textDirection };
      const { direction: explicit, flexDirection } =
        StyleSheet.flatten<ViewStyle>([layout, writing, style]);
      const align = flattenedTextStyle.textAlign;
      const inherited = explicit !== "ltr" && explicit !== "rtl";
      const direction = inherited ? nativeDirection : explicit;
      const column =
        flexDirection === "column" || flexDirection === "column-reverse";
      const anchor = labelAnchor(
        align,
        direction,
        flexDirection === "row-reverse"
      );
      const placement = column
        ? { alignItems: anchor }
        : { justifyContent: anchor };
      return {
        // If the mask shrinks below the run width, clip the distant edge.
        clipAnchor: labelAnchor(align, direction),
        probe: inherited && (align === "left" || align === "right"),
        rowStyle: [
          styles.row,
          anchor ? placement : null,
          layout,
          writing,
          style,
        ],
      };
    }, [
      flattenedTextStyle.textAlign,
      layout,
      style,
      textDirection,
      nativeDirection,
    ]);
    // The label is the wrapper's sole in-flow child. It should align as a
    // unit, not redistribute space when a zero-width outgoing cell unmounts.
    // Equal, opposite relief protects ink without changing the advance.
    // Only a caller's explicit clip trims the relief at the intrinsic label
    // edge. The animation's normal mask still protects the surrounding layout.
    const clipToLabel = overflow === "hidden";
    const edgeRelief = clipToLabel ? 0 : overhang;
    const maskStyle = useMemo<StyleProp<ViewStyle>>(
      () => [
        styles.row,
        styles.mask,
        clipAnchor ? { justifyContent: clipAnchor } : null,
        clipToLabel ? corners : null,
        {
          marginHorizontal: -edgeRelief,
          opacity,
          paddingHorizontal: edgeRelief,
        },
      ],
      [clipAnchor, clipToLabel, corners, edgeRelief, opacity]
    );

    return (
      <View
        accessibilityLabel={accessibilityLabel ?? settledText}
        accessibilityLiveRegion={liveRegion ? "polite" : "none"}
        accessible
        ref={viewRef}
        style={rowStyle}
        testID={testID}
      >
        {unmeasuredChars.length > 0 ? (
          <MeasurePass
            chars={unmeasuredChars}
            key={styleKey}
            metricsKey={styleKey}
            onGlyphMeasured={onGlyphMeasured}
            sizerStyle={sizerStyle}
          />
        ) : null}
        {missingRuns.map(([runText, chars]) => (
          <RunMeasurePass
            chars={chars}
            key={JSON.stringify([styleKey, runText])}
            metricsKey={styleKey}
            onRunMeasured={onRunMeasured}
            sizerStyle={sizerStyle}
            text={runText}
          />
        ))}
        {probe ? (
          <View
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
            pointerEvents="none"
            style={styles.probe}
          >
            <View
              onLayout={onInlineStart}
              style={styles.marker}
              testID="slot-inline-start"
            />
          </View>
        ) : null}
        <View
          // Android otherwise applies alpha to overlapping descendants one by
          // one, instead of compositing the backing and ink as one label.
          needsOffscreenAlphaCompositing={compositeAlpha}
          style={maskStyle}
        >
          {backing ? (
            <View
              accessibilityElementsHidden
              importantForAccessibility="no-hide-descendants"
              pointerEvents="none"
              style={[
                styles.backing,
                backing,
                { left: edgeRelief, right: edgeRelief },
              ]}
              testID="slot-label-backing"
            />
          ) : null}
          {showSlots ? (
            entries.map((entry, index) => {
              const animation = rolling ? animations[index] : null;
              const key = `slot-${index - visiblePadding}`;

              if (!animation) {
                const char = holdingSource ? entry.fromChar : entry.toChar;
                return char === "" ? null : (
                  <StaticSlot
                    char={char}
                    faceStyle={staticFaceStyle}
                    height={glyphHeight}
                    key={key}
                    overhang={overhang}
                    width={visibleRun?.[index - visiblePadding] ?? 0}
                  />
                );
              }

              if (!entry.animates) {
                // An unchanged glyph can acquire different kerning when a
                // neighbour changes. Only its box moves; never roll the face.
                return (
                  <HeldSlot
                    animation={animation}
                    clock={clock}
                    epoch={epoch}
                    faceStyle={staticFaceStyle}
                    height={glyphHeight}
                    key={key}
                    overhang={overhang}
                    toChar={entry.toChar}
                    transitionKey={transition.key}
                  />
                );
              }
              return (
                <RollingSlot
                  animation={animation}
                  clock={clock}
                  easing={easingFn}
                  epoch={epoch}
                  faceStyle={faceStyle}
                  fromChar={entry.fromChar}
                  height={glyphHeight}
                  key={key}
                  overhang={overhang}
                  toChar={entry.toChar}
                  transitionKey={transition.key}
                />
              );
            })
          ) : (
            <RestingLabel
              morphRest={morphRest}
              motionless={motionless}
              sharedTransitionStyle={sharedTransitionStyle}
              sharedTransitionTag={sharedTransitionTag}
              sizeTransition={sizeTransition}
              style={staticFaceStyle}
              text={transition.settled ? settledText : fromText}
            />
          )}
        </View>
      </View>
    );
  }
);

SlotText.displayName = "SlotText";

interface RestingLabelProps {
  morphRest: boolean;
  motionless: boolean;
  sharedTransitionStyle: SlotTextProps["sharedTransitionStyle"];
  sharedTransitionTag: SlotTextProps["sharedTransitionTag"];
  sizeTransition: SlotTextProps["sizeTransition"];
  style: StyleProp<TextStyle>;
  text: string;
}

/**
 * Settled labels stay a plain Text unless a morph prop asks for one native
 * Animated.Text that Reanimated can layout- or shared-transition.
 */
const RestingLabel = memo(function RestingLabelImpl({
  morphRest,
  motionless,
  sharedTransitionStyle,
  sharedTransitionTag,
  sizeTransition,
  style,
  text,
}: RestingLabelProps) {
  if (!morphRest) {
    return (
      <Text numberOfLines={1} style={style}>
        {text}
      </Text>
    );
  }

  return (
    <Animated.Text
      layout={motionless ? undefined : sizeTransition}
      numberOfLines={1}
      sharedTransitionStyle={sharedTransitionStyle}
      sharedTransitionTag={sharedTransitionTag}
      style={style}
    >
      {text}
    </Animated.Text>
  );
});

interface MeasurePassProps {
  chars: string[];
  metricsKey: string;
  onGlyphMeasured: (key: string, char: string, size: GlyphSize) => void;
  sizerStyle: StyleProp<TextStyle>;
}

const MeasurePass = memo(function MeasurePassImpl({
  chars,
  metricsKey,
  onGlyphMeasured,
  sizerStyle,
}: MeasurePassProps) {
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      pointerEvents="none"
      style={styles.measurePass}
    >
      {chars.map((char) => (
        <Sizer
          char={char}
          key={char}
          metricsKey={metricsKey}
          onGlyphMeasured={onGlyphMeasured}
          sizerStyle={sizerStyle}
        />
      ))}
    </View>
  );
});

interface SizerProps extends Omit<MeasurePassProps, "chars"> {
  char: string;
}

const Sizer = memo(function SizerImpl({
  char,
  metricsKey,
  onGlyphMeasured,
  sizerStyle,
}: SizerProps) {
  const handleLayout = useCallback(
    (event: LayoutChangeEvent) => {
      onGlyphMeasured(metricsKey, char, {
        height: event.nativeEvent.layout.height,
        width: event.nativeEvent.layout.width,
      });
    },
    [char, metricsKey, onGlyphMeasured]
  );

  return (
    <Text
      numberOfLines={1}
      onLayout={handleLayout}
      style={sizerStyle}
      testID="slot-glyph-sizer"
    >
      {glyph(char)}
    </Text>
  );
});

interface RunMeasurePassProps {
  chars: readonly string[];
  metricsKey: string;
  onRunMeasured: (key: string, text: string, advances: number[]) => void;
  sizerStyle: StyleProp<TextStyle>;
  text: string;
}

/**
 * Measures every prefix of a string in one hidden pass. Adjacent-prefix
 * differences give each glyph's advance inside the whole string — kerning
 * included — which per-glyph boxes cannot provide.
 */
const RunMeasurePass = memo(function RunMeasurePassImpl({
  chars,
  metricsKey,
  onRunMeasured,
  sizerStyle,
  text,
}: RunMeasurePassProps) {
  const prefixes = useMemo(() => {
    let prefix = "";
    return chars.map((char) => {
      // A space and a non-breaking space can have different advances.
      // Only the isolated faces need the non-breaking placeholder.
      prefix += char;
      return prefix;
    });
  }, [chars]);

  // This component is keyed by style and string. Interrupted passes
  // release partial widths on unmount instead of accumulating in a map.
  const pending = useRef(new Map<number, number>());
  const onPrefixMeasured = useCallback(
    (index: number, width: number) => {
      const widths = pending.current;
      if (widths.has(index)) {
        return;
      }
      widths.set(index, width);
      if (widths.size === prefixes.length) {
        onRunMeasured(
          metricsKey,
          text,
          prefixes.map(
            (_, i) => (widths.get(i) ?? 0) - (widths.get(i - 1) ?? 0)
          )
        );
      }
    },
    [metricsKey, onRunMeasured, prefixes, text]
  );

  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      pointerEvents="none"
      style={styles.measurePass}
    >
      {prefixes.map((prefix, index) => (
        <PrefixSizer
          index={index}
          key={index}
          onPrefixMeasured={onPrefixMeasured}
          prefix={prefix}
          sizerStyle={sizerStyle}
        />
      ))}
    </View>
  );
});

interface PrefixSizerProps {
  index: number;
  onPrefixMeasured: (index: number, width: number) => void;
  prefix: string;
  sizerStyle: StyleProp<TextStyle>;
}

const PrefixSizer = memo(function PrefixSizerImpl({
  index,
  onPrefixMeasured,
  prefix,
  sizerStyle,
}: PrefixSizerProps) {
  const handleLayout = useCallback(
    (event: LayoutChangeEvent) => {
      onPrefixMeasured(index, event.nativeEvent.layout.width);
    },
    [index, onPrefixMeasured]
  );

  return (
    <Text
      numberOfLines={1}
      onLayout={handleLayout}
      style={sizerStyle}
      testID="slot-run-sizer"
    >
      {prefix}
    </Text>
  );
});

interface StaticSlotProps {
  char: string;
  faceStyle: StyleProp<TextStyle>;
  height: number;
  overhang: number;
  width: number;
}

/**
 * A cell that is not moving this transition. It keeps the same geometry as a
 * rolling cell so held glyphs never shift when their neighbours animate.
 */
const StaticSlot = memo(function StaticSlotImpl({
  char,
  faceStyle,
  height,
  overhang,
  width,
}: StaticSlotProps) {
  const slotStyle = useMemo(
    () => [
      styles.slot,
      {
        height,
        marginHorizontal: -overhang,
        width: width + overhang * 2,
      },
    ],
    [height, overhang, width]
  );

  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={slotStyle}
    >
      <Text numberOfLines={1} style={[faceStyle, styles.heldFace]}>
        {glyph(char)}
      </Text>
    </View>
  );
});

interface RollingSlotProps {
  animation: GlyphAnimation;
  clock: SharedValue<number>;
  easing: (t: number) => number;
  epoch: SharedValue<number>;
  faceStyle: StyleProp<TextStyle>;
  fromChar: string;
  height: number;
  overhang: number;
  toChar: string;
  transitionKey: number;
}

type HeldSlotProps = Omit<RollingSlotProps, "easing" | "fromChar">;

function useCellWidth({
  animation,
  clock,
  epoch,
  overhang,
  transitionKey,
}: HeldSlotProps) {
  return useAnimatedStyle(() => {
    const elapsed = epoch.value === transitionKey ? clock.value : 0;
    const t = localProgress(
      elapsed,
      animation.widthDelay,
      animation.widthDuration
    );
    const width =
      animation.widthDuration <= 0
        ? animation.toWidth
        : animation.fromWidth +
          (animation.toWidth - animation.fromWidth) * WIDTH_EASING(t);

    return { width: width + overhang * 2 };
  }, [animation, overhang, transitionKey]);
}

const HeldSlot = memo(function HeldSlotImpl(props: HeldSlotProps) {
  const { faceStyle, height, overhang, toChar } = props;
  const slotStyle = useCellWidth(props);
  return (
    <Animated.View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={[styles.slot, { height, marginHorizontal: -overhang }, slotStyle]}
    >
      <Text numberOfLines={1} style={[faceStyle, styles.heldFace]}>
        {glyph(toChar)}
      </Text>
    </Animated.View>
  );
});

/**
 * One cell mid-roll. Every value is derived from the shared clock inside a
 * worklet, so the whole staggered timeline is declared once instead of being
 * scheduled as six animations per glyph — and the cell survives across
 * transitions rather than remounting, because only its props change.
 */
const RollingSlot = memo(function RollingSlotImpl(props: RollingSlotProps) {
  const {
    animation,
    clock,
    easing,
    epoch,
    faceStyle,
    fromChar,
    height,
    overhang,
    toChar,
    transitionKey,
  } = props;
  const slotStyle = useCellWidth(props);

  const oldFaceStyle = useAnimatedStyle(() => {
    const elapsed = epoch.value === transitionKey ? clock.value : 0;
    const progress = easing(
      localProgress(elapsed, animation.exitDelay, animation.slideDuration)
    );

    return {
      transform: [
        { translateY: animation.outY * progress },
        { rotateZ: `${-animation.tilt * progress}deg` },
      ],
    };
  }, [animation, easing, transitionKey]);

  const newFaceStyle = useAnimatedStyle(() => {
    const elapsed = epoch.value === transitionKey ? clock.value : 0;
    const remaining =
      1 -
      easing(
        localProgress(elapsed, animation.enterDelay, animation.slideDuration)
      );
    const transform = [
      { translateY: animation.inY * remaining },
      { rotateZ: `${animation.tilt * remaining}deg` },
    ];

    // Untinted rolls skip color entirely rather than rebuilding an rgba()
    // string every frame; the base style already carries the resting color.
    if (!animation.tintColor) {
      return { transform };
    }

    return {
      color: mixColor(
        animation.tintColor,
        animation.restColor,
        localProgress(elapsed, animation.colorDelay, animation.colorDuration)
      ),
      transform,
    };
  }, [animation, easing, transitionKey]);

  const containerStyle = useMemo(
    () => [styles.slot, { height, marginHorizontal: -overhang }, slotStyle],
    [height, overhang, slotStyle]
  );

  return (
    <Animated.View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={containerStyle}
    >
      {fromChar === "" ? null : (
        <Animated.Text numberOfLines={1} style={[faceStyle, oldFaceStyle]}>
          {glyph(fromChar)}
        </Animated.Text>
      )}
      {toChar === "" ? null : (
        <Animated.Text numberOfLines={1} style={[faceStyle, newFaceStyle]}>
          {glyph(toChar)}
        </Animated.Text>
      )}
    </Animated.View>
  );
});

const styles = StyleSheet.create({
  backing: { bottom: 0, position: "absolute", top: 0 },
  face: {
    bottom: 0,
    includeFontPadding: false,
    left: 0,
    position: "absolute",
    right: 0,
    textAlign: "center",
    top: 0,
  },
  heldFace: { textAlign: "center" },
  marker: { height: 1, width: 1 },
  mask: { overflow: "hidden" },
  measurePass: {
    flexDirection: "row",
    left: 0,
    opacity: 0,
    position: "absolute",
    top: 0,
  },
  probe: {
    flexDirection: "row",
    height: 1,
    opacity: 0,
    position: "absolute",
    width: 2,
  },
  row: {
    alignItems: "center",
    flexDirection: "row",
    flexShrink: 1,
    minWidth: 0,
  },
  sizer: {
    includeFontPadding: false,
    opacity: 0,
  },
  slot: {
    overflow: "hidden",
    position: "relative",
  },
  staticFace: {
    includeFontPadding: false,
  },
});
