import { afterEach, describe, expect, it, jest } from "bun:test";
import { createElement, createRef, type ReactElement, StrictMode } from "react";
import {
  act,
  create,
  type ReactTestInstance,
  type ReactTestRenderer,
} from "react-test-renderer";
import { __resetActiveRollsForTesting, SlotText } from "../slot-text";
import type { SlotTextController } from "../types";

const GLYPH = { height: 20, width: 10 };

/** Host elements are plain strings in the react-native test mock. */
const hostType = (node: ReactTestInstance) => node.type as unknown as string;

type Renderer = ReactTestRenderer;

const render = (element: ReactElement) => {
  let renderer: Renderer | undefined;
  act(() => {
    renderer = create(element);
  });
  return renderer as Renderer;
};

/**
 * Fire onLayout for every sizer the measure pass currently renders. Widths
 * scale with the sizer's text length, so prefix sizers yield uniform
 * per-glyph advances of GLYPH.width.
 */
const measure = (renderer: Renderer, size = GLYPH) => {
  act(() => {
    const sizers = renderer.root.findAll(
      (node) => typeof node.props?.onLayout === "function"
    );
    for (const sizer of sizers) {
      const label = String(sizer.props.children ?? "");
      sizer.props.onLayout({
        nativeEvent: {
          layout: { height: size.height, width: size.width * label.length },
        },
      });
    }
    // The measure batch is committed on a single deferred flush.
    jest.advanceTimersByTime(1);
  });
};

const slotsOf = (renderer: Renderer) =>
  renderer.root.findAll((node) => hostType(node) === "AnimatedView");

const plainTextOf = (renderer: Renderer) =>
  renderer.root
    .findAll(
      (node) =>
        hostType(node) === "Text" && typeof node.props?.onLayout !== "function"
    )
    .map((node) => node.props.children)
    .join("");

const measuredChars = (renderer: Renderer) =>
  renderer.root
    .findAll((node) => node.props?.testID === "slot-glyph-sizer")
    .map((node) => node.props.children as string);

afterEach(() => {
  globalThis.__slotTextReducedMotion = false;
  jest.useRealTimers();
});

describe("SlotText", () => {
  it("renders the resting label as one plain Text", () => {
    jest.useFakeTimers();
    const renderer = render(<SlotText text="Copy" />);
    measure(renderer);

    expect(slotsOf(renderer)).toHaveLength(0);
    expect(plainTextOf(renderer)).toBe("Copy");
    expect(
      renderer.root.findAll((n) => hostType(n) === "View")[0]?.props
        .accessibilityLabel
    ).toBe("Copy");
  });

  it("measures the initial glyphs at mount so the first roll does not stall", () => {
    jest.useFakeTimers();
    const renderer = render(<SlotText text="ab" />);

    // The measure pass runs while the label is still at rest.
    expect(measuredChars(renderer).sort()).toEqual(["a", "b"]);
  });

  it("warms up glyphs the label has not shown yet", () => {
    jest.useFakeTimers();
    const renderer = render(<SlotText text="1" warmupChars="234" />);

    expect(measuredChars(renderer).sort()).toEqual(["1", "2", "3", "4"]);
  });

  it("rolls immediately when every glyph is already warm", () => {
    jest.useFakeTimers();
    const controllerRef = createRef<SlotTextController>();
    const renderer = render(
      <SlotText
        controllerRef={controllerRef}
        text="ab"
        warmupChars="xy"
        warmupTexts={["xy"]}
      />
    );
    measure(renderer);

    act(() => {
      controllerRef.current?.set("xy", { skipUnchanged: false });
    });

    // No second measure pass, and the cells are already rolling.
    expect(measuredChars(renderer)).toEqual([]);
    expect(slotsOf(renderer)).toHaveLength(2);
  });

  it("holds the previous text until the new glyphs have been measured", () => {
    jest.useFakeTimers();
    const controllerRef = createRef<SlotTextController>();
    const renderer = render(
      <SlotText controllerRef={controllerRef} text="ab" />
    );
    measure(renderer);

    act(() => {
      controllerRef.current?.set("xy");
    });

    expect(slotsOf(renderer)).toHaveLength(0);
    expect(plainTextOf(renderer)).toBe("ab");
    expect(measuredChars(renderer).sort()).toEqual(["x", "y"]);

    measure(renderer);
    expect(slotsOf(renderer)).toHaveLength(2);
  });

  it("holds unchanged glyphs static while the rest roll", () => {
    jest.useFakeTimers();
    const controllerRef = createRef<SlotTextController>();
    const renderer = render(
      <SlotText
        controllerRef={controllerRef}
        text="Copy"
        warmupChars="ied"
        warmupTexts={["Copied"]}
      />
    );
    measure(renderer);

    act(() => {
      controllerRef.current?.set("Copied");
    });

    // C, o, p hold; y→i, ""→e, ""→d roll.
    expect(slotsOf(renderer)).toHaveLength(3);
  });

  it("starts the roll at its start pose before the clock is armed", () => {
    jest.useFakeTimers();
    const controllerRef = createRef<SlotTextController>();
    const renderer = render(
      <SlotText
        controllerRef={controllerRef}
        options={{ bounce: 0, direction: "down" }}
        text="a"
        warmupChars="b"
        warmupTexts={["b"]}
      />
    );
    measure(renderer);

    act(() => {
      controllerRef.current?.set("b");
    });

    const [slot] = slotsOf(renderer);
    const faces =
      slot?.findAll((node) => hostType(node) === "AnimatedText") ?? [];
    const [outgoing, incoming] = faces.map(
      (face) => face.props.style.at(-1).transform
    );

    // Outgoing glyph still at rest; incoming glyph parked one cell above.
    expect(outgoing).toEqual([{ translateY: 0 }, { rotateZ: "0deg" }]);
    expect(incoming).toEqual([{ translateY: -20 }, { rotateZ: "0deg" }]);
  });

  it("keeps the row's layout advance while widening the clip box", () => {
    jest.useFakeTimers();
    const controllerRef = createRef<SlotTextController>();
    const renderer = render(
      <SlotText
        controllerRef={controllerRef}
        options={{ bounce: 0.6 }}
        text="a"
        warmupChars="b"
        warmupTexts={["b"]}
      />
    );
    measure(renderer);

    act(() => {
      controllerRef.current?.set("b");
    });

    const style = slotsOf(renderer)[0]?.props.style;
    const flat = Object.assign({}, ...style.flat(Number.POSITIVE_INFINITY));
    // Cells are widened by the tilt's horizontal reach on both sides and
    // pulled back by the same amount, so the glyph advance is unchanged:
    // width - 2 * |marginHorizontal| must equal the measured glyph width.
    expect(flat.marginHorizontal).toBeLessThan(0);
    expect(flat.width + flat.marginHorizontal * 2).toBe(GLYPH.width);
    expect(flat.height).toBe(GLYPH.height);
    expect(flat.overflow).toBe("hidden");
  });

  it("still relieves the clip when nothing tilts, for ink overflow alone", () => {
    jest.useFakeTimers();
    const controllerRef = createRef<SlotTextController>();
    const renderer = render(
      <SlotText
        controllerRef={controllerRef}
        options={{ bounce: 0 }}
        text="a"
        warmupChars="b"
        warmupTexts={["b"]}
      />
    );
    measure(renderer);

    act(() => {
      controllerRef.current?.set("b");
    });

    const style = slotsOf(renderer)[0]?.props.style;
    const flat = Object.assign({}, ...style.flat(Number.POSITIVE_INFINITY));
    // No tilt to clear, but a glyph still paints past its advance width, so
    // the cell keeps a margin of relief. Layout advance is unchanged either way.
    expect(flat.marginHorizontal).toBeLessThan(0);
    expect(flat.width + flat.marginHorizontal * 2).toBe(GLYPH.width);
    // ...and it is tighter than a tilting roll needs.
    expect(Math.abs(flat.marginHorizontal)).toBeLessThan(3);
  });

  it("settles instantly when the OS asks for reduced motion", () => {
    jest.useFakeTimers();
    globalThis.__slotTextReducedMotion = true;
    const controllerRef = createRef<SlotTextController>();
    const renderer = render(
      <SlotText
        controllerRef={controllerRef}
        text="ab"
        warmupChars="xy"
        warmupTexts={["xy"]}
      />
    );
    measure(renderer);

    act(() => {
      controllerRef.current?.set("xy");
    });

    expect(slotsOf(renderer)).toHaveLength(0);
    expect(plainTextOf(renderer)).toBe("xy");
    expect(controllerRef.current?.value).toBe("xy");
  });

  it("keeps per-glyph cells mounted at rest with restLayout slots", () => {
    jest.useFakeTimers();
    const renderer = render(<SlotText restLayout="slots" text="abc" />);
    measure(renderer);

    // Three resting cells, and no single collapsed Text for the whole label.
    expect(
      renderer.root.findAll(
        (node) => hostType(node) === "View" && node.props?.style?.length === 2
      )
    ).toHaveLength(3);
    expect(plainTextOf(renderer)).toBe("abc");
  });

  it("re-rolls unchanged text when the revision changes", () => {
    jest.useFakeTimers();
    const renderer = render(
      <SlotText options={{ skipUnchanged: false }} revision={1} text="ab" />
    );
    measure(renderer);

    act(() => {
      renderer.update(
        <SlotText options={{ skipUnchanged: false }} revision={2} text="ab" />
      );
    });

    expect(slotsOf(renderer)).toHaveLength(2);
  });

  it("does not re-fire a roll when the parent passes a fresh options object", () => {
    jest.useFakeTimers();
    const controllerRef = createRef<SlotTextController>();
    const renderer = render(
      <SlotText
        controllerRef={controllerRef}
        options={{}}
        text="ab"
        warmupChars="xy"
        warmupTexts={["xy"]}
      />
    );
    measure(renderer);

    act(() => {
      controllerRef.current?.set("xy");
    });
    const startedAt = slotsOf(renderer)[0]?.props.style;

    act(() => {
      // A new inline object every render must not interrupt the running roll.
      renderer.update(
        <SlotText
          controllerRef={controllerRef}
          options={{}}
          text="ab"
          warmupChars="xy"
        />
      );
    });

    expect(controllerRef.current?.value).toBe("xy");
    expect(slotsOf(renderer)).toHaveLength(2);
    expect(slotsOf(renderer)[0]?.props.style).toEqual(startedAt);
  });

  it("pins the cell row to LTR so an RTL app cannot reverse the label", () => {
    jest.useFakeTimers();
    const renderer = render(<SlotText text="ab" />);
    const [row] = renderer.root.findAll((node) => hostType(node) === "View");

    expect(row?.props.style).toContainEqual({ direction: "ltr" });
  });

  it("inherits the writing direction when asked to", () => {
    jest.useFakeTimers();
    const renderer = render(<SlotText text="ab" textDirection="auto" />);
    const [row] = renderer.root.findAll((node) => hostType(node) === "View");

    expect(row?.props.style).not.toContainEqual({ direction: "ltr" });
  });

  it("declines rolls past the global concurrency cap and swaps instantly", () => {
    jest.useFakeTimers();
    __resetActiveRollsForTesting();
    const count = 18;
    const refs = Array.from({ length: count }, () =>
      createRef<SlotTextController>()
    );
    const labels = (
      <>
        {refs.map((ref, index) => (
          <SlotText
            controllerRef={ref}
            key={index}
            text="a"
            warmupChars="b"
            warmupTexts={["b"]}
          />
        ))}
      </>
    );
    const renderer = render(labels);
    measure(renderer);

    act(() => {
      for (const ref of refs) {
        ref.current?.set("b");
      }
    });

    // 16 labels roll; the two past the cap settle straight to the new text.
    expect(slotsOf(renderer)).toHaveLength(16);
    expect(plainTextOf(renderer)).toBe("bb");
    for (const ref of refs) {
      expect(ref.current?.value).toBe("b");
    }

    // Let the rolling labels settle so the counter drains for later suites.
    act(() => {
      jest.advanceTimersByTime(5000);
    });
    expect(slotsOf(renderer)).toHaveLength(0);
  });

  it("measures warmupTexts at mount alongside the current text", () => {
    jest.useFakeTimers();
    const renderer = render(
      <SlotText text="ab" warmupTexts={["xy", "", "ab"]} />
    );
    const runSizers = renderer.root.findAll(
      (n) => n.props.testID === "slot-run-sizer"
    );
    // "ab" (current) and "xy" (warm-up) each get one sizer per prefix;
    // the empty string and the duplicate add nothing.
    expect(runSizers.map((n) => n.props.children).sort()).toEqual([
      "a",
      "ab",
      "x",
      "xy",
    ]);
  });

  it("waits one layout pass for an unwarmed string, then rolls", () => {
    jest.useFakeTimers();
    const controllerRef = createRef<SlotTextController>();
    const renderer = render(
      <SlotText controllerRef={controllerRef} text="ab" warmupChars="xy" />
    );
    measure(renderer);
    act(() => controllerRef.current?.set("xy"));
    // Glyph boxes are warm but "xy" has no advances yet: nothing rolls.
    expect(slotsOf(renderer)).toHaveLength(0);
    measure(renderer);
    expect(slotsOf(renderer).length).toBeGreaterThan(0);
  });

  it("rolls on the same frame when warmupTexts already measured the string", () => {
    jest.useFakeTimers();
    const controllerRef = createRef<SlotTextController>();
    const renderer = render(
      <SlotText
        controllerRef={controllerRef}
        text="ab"
        warmupChars="xy"
        warmupTexts={["xy"]}
      />
    );
    measure(renderer);
    act(() => controllerRef.current?.set("xy"));
    expect(slotsOf(renderer).length).toBeGreaterThan(0);
  });

  it("derives kerned advances from prefix widths", () => {
    jest.useFakeTimers();
    const renderer = render(<SlotText restLayout="slots" text="AV" />);

    // Kerned font: "A" is 10 wide, but "AV" is 17 — the pair kerns by 3.
    const cums: Record<string, number> = { A: 10, AV: 17, V: 10 };
    act(() => {
      const sizers = renderer.root.findAll(
        (node) => typeof node.props?.onLayout === "function"
      );
      for (const sizer of sizers) {
        const label = String(sizer.props.children ?? "");
        sizer.props.onLayout({
          nativeEvent: {
            layout: { height: 20, width: cums[label] ?? 10 * label.length },
          },
        });
      }
      jest.advanceTimersByTime(1);
    });

    const cells = renderer.root.findAll(
      (node) => hostType(node) === "View" && node.props?.style?.length === 2
    );
    const widths = cells.map((cell) => {
      const flat = Object.assign(
        {},
        ...cell.props.style.flat(Number.POSITIVE_INFINITY)
      );
      return flat.width + flat.marginHorizontal * 2;
    });
    // Advances come from prefix differences: [10, 17 - 10]. Their sum is the
    // kerned width of the whole string, so the row never re-flows against
    // plain text.
    expect(widths).toEqual([10, 7]);
  });

  it("recreates its controller during StrictMode effect replay", () => {
    jest.useFakeTimers();
    const controllerRef = createRef<SlotTextController>();

    act(() => {
      create(
        <StrictMode>
          <SlotText
            controllerRef={controllerRef}
            options={{ duration: 0 }}
            text="A"
          />
        </StrictMode>
      );
    });

    act(() => {
      controllerRef.current?.set("B", { duration: 0 });
    });

    expect(controllerRef.current?.value).toBe("B");
  });
});

describe("measurement and interruption regressions", () => {
  it("never publishes a superseded target while waiting for measurements", () => {
    jest.useFakeTimers();
    const renderer = render(<SlotText text="A" />);
    measure(renderer);
    act(() => renderer.update(<SlotText text="B" />));
    act(() => renderer.update(<SlotText text="C" />));
    expect(plainTextOf(renderer)).toBe("A");
    expect(measuredChars(renderer)).toEqual(["C"]);
    measure(renderer);
    expect(slotsOf(renderer)).toHaveLength(1);
    act(() => {
      jest.advanceTimersByTime(2000);
    });
    expect(plainTextOf(renderer)).toBe("C");
  });

  it("flushes only current style measurements if two styles land in one tick", () => {
    jest.useFakeTimers();
    const renderer = render(<SlotText text="A" textStyle={{ fontSize: 10 }} />);
    const glyphSizer = () =>
      renderer.root.find((n) => n.props.testID === "slot-glyph-sizer");
    const runSizer = () =>
      renderer.root.find((n) => n.props.testID === "slot-run-sizer");
    const oldLayout = glyphSizer().props.onLayout;
    const oldRunLayout = runSizer().props.onLayout;
    act(() =>
      renderer.update(<SlotText text="A" textStyle={{ fontSize: 30 }} />)
    );
    const newLayout = glyphSizer().props.onLayout;
    const newRunLayout = runSizer().props.onLayout;
    act(() => {
      oldLayout({ nativeEvent: { layout: GLYPH } });
      oldRunLayout({ nativeEvent: { layout: GLYPH } });
      newLayout({ nativeEvent: { layout: { height: 30, width: 18 } } });
      newRunLayout({ nativeEvent: { layout: { height: 30, width: 18 } } });
      jest.advanceTimersByTime(1);
    });
    expect(measuredChars(renderer)).toEqual([]);
    act(() =>
      renderer.update(<SlotText text="B" textStyle={{ fontSize: 30 }} />)
    );
    measure(renderer, { height: 30, width: 18 });
    const styles = slotsOf(renderer)[0]?.props.style;
    expect(styles.at(-1).width + 2 * styles[1].marginHorizontal).toBe(18);
  });

  it("centres held faces in clip relief and hides sizers and glyphs from assistive tech", () => {
    jest.useFakeTimers();
    const renderer = render(<SlotText restLayout="slots" text="A" />);
    const passes = renderer.root.findAll(
      (n) => n.props.pointerEvents === "none"
    );
    // One glyph pass and one prefix pass, both hidden from screen readers.
    expect(passes).toHaveLength(2);
    for (const pass of passes) {
      expect(pass.props.importantForAccessibility).toBe("no-hide-descendants");
      expect(pass.props.accessibilityElementsHidden).toBe(true);
    }
    measure(renderer);
    const held = renderer.root.find((n) => hostType(n) === "Text");
    expect(held.props.style.flat().at(-1).textAlign).toBe("center");
    expect(held.parent?.props.accessibilityElementsHidden).toBe(true);
    expect(held.parent?.props.importantForAccessibility).toBe(
      "no-hide-descendants"
    );
  });

  it("honours reduced motion even with explicit controller and flash timings", () => {
    jest.useFakeTimers();
    globalThis.__slotTextReducedMotion = true;
    const ref = createRef<SlotTextController>();
    const renderer = render(
      <SlotText controllerRef={ref} text="A" warmupChars="BC" />
    );
    measure(renderer);
    act(() => ref.current?.set("B", { duration: 200 }));
    expect(plainTextOf(renderer)).toBe("B");
    act(() =>
      ref.current?.flash("C", {
        enter: { duration: 200 },
        exit: { duration: 200 },
        revertAfter: 40,
      })
    );
    expect(plainTextOf(renderer)).toBe("C");
    act(() => {
      jest.advanceTimersByTime(41);
    });
    expect(plainTextOf(renderer)).toBe("B");
    expect(slotsOf(renderer)).toHaveLength(0);
  });
});

it("leaves room for a wide face until its staggered exit actually starts", () => {
  jest.useFakeTimers();
  const options = { bounce: 0, duration: 300, stagger: 250 };
  const label = render(
    <SlotText options={options} text="iW" warmupTexts={["Wi"]} />
  );
  act(() => {
    for (const node of label.root.findAll((n) => !!n.props.onLayout)) {
      const text = String(node.props.children ?? "");
      node.props.onLayout({
        nativeEvent: {
          layout: {
            height: 24,
            width: [...text].reduce(
              (sum, ch) => sum + (ch === "W" ? 20 : 5),
              0
            ),
          },
        },
      });
    }
    jest.advanceTimersByTime(1);
  });
  act(() =>
    label.update(<SlotText options={options} text="Wi" warmupTexts={["Wi"]} />)
  );
  const [, mask] = label.root.findAll((n) => hostType(n) === "View");
  const relief = mask.props.style.at(-1).paddingHorizontal;
  // Re-evaluate the real slot worklet at the boundary of the second exit.
  // At that moment W is still on the baseline, but the advance is shrinking.
  const slot = label.root
    .findAll((n) => n.props.fromChar === "W" && !!n.props.animation)
    .at(-1);
  if (!slot || typeof slot.type === "string") {
    throw new Error("Missing replacement cell");
  }
  const frame = render(
    createElement(slot.type, {
      ...slot.props,
      clock: { value: 250 },
      epoch: { value: slot.props.transitionKey },
    })
  );
  const [cell] = slotsOf(frame);
  const [outgoing] = cell.findAll((n) => hostType(n) === "AnimatedText");
  expect(outgoing.props.style.at(-1).transform[0].translateY).toBeCloseTo(0);
  const styles = cell.props.style;
  const advance = styles.at(-1).width + styles[1].marginHorizontal * 2;
  expect(advance).toBeLessThan(20);
  expect(styles.at(-1).width).toBeGreaterThanOrEqual(20);
  expect(advance + 2 * relief).toBeGreaterThanOrEqual(20);
});

describe("pre-measurement under pressure", () => {
  it("warms glyph boxes as well as advances with only warmupTexts", () => {
    jest.useFakeTimers();
    const controllerRef = createRef<SlotTextController>();
    const renderer = render(
      <SlotText controllerRef={controllerRef} text="ab" warmupTexts={["xy"]} />
    );
    measure(renderer);
    act(() => controllerRef.current?.set("xy"));
    expect(measuredChars(renderer)).toEqual([]);
    expect(slotsOf(renderer)).toHaveLength(2);
    act(() => renderer.unmount());
  });

  it("quiesces oversized warmups rather than repeatedly evicting and measuring active runs", () => {
    jest.useFakeTimers();
    const labels = Array.from({ length: 30 }, (_, i) => `cell${i}`);
    const ref = createRef<SlotTextController>();
    const renderer = render(
      <SlotText controllerRef={ref} text="base" warmupTexts={labels} />
    );
    const pending = () =>
      renderer.root
        .findAll((n) => n.props.testID === "slot-run-sizer")
        .map((n) => n.props.children as string);
    expect(pending()).toContain("cell21");
    expect(pending()).not.toContain("cell22");
    measure(renderer);
    expect(pending()).toEqual([]);
    act(() => ref.current?.set("cell29"));
    expect(pending()).toContain("cell29");
    measure(renderer);
    expect(slotsOf(renderer).length).toBeGreaterThan(0);
    act(() => ref.current?.set("cell28"));
    measure(renderer);
    expect(
      renderer.root.findAll((n) => n.props.testID === "slot-run-sizer").length
    ).toBe(0);
    act(() => renderer.unmount());
  });
});

for (const [source, target] of [
  ["AV", "XV"],
  ["AV", "V"],
  ["V", "AV"],
] as const) {
  it(`interpolates held V during ${source} to ${target}`, () => {
    jest.useFakeTimers();
    const ref = createRef<SlotTextController>();
    const renderer = render(
      <SlotText
        controllerRef={ref}
        options={{ align: "end", skipUnchanged: true }}
        text={source}
        warmupTexts={[target]}
      />
    );
    act(() => {
      for (const n of renderer.root.findAll(
        (node) => typeof node.props?.onLayout === "function"
      )) {
        const label = String(n.props.children);
        const width = label === "AV" ? 17 : 10 * label.length;
        n.props.onLayout({ nativeEvent: { layout: { height: 20, width } } });
      }
      jest.advanceTimersByTime(1);
    });
    act(() => ref.current?.set(target));
    const [held] = renderer.root.findAll(
      (n) => hostType(n) === "Text" && n.props.children === "V"
    );
    const box = Object.assign({}, ...(held.parent?.props.style ?? []));
    expect(box.width + box.marginHorizontal * 2).toBe(source === "V" ? 10 : 7);
    expect(
      slotsOf(renderer)
        .flatMap((slot) => slot.findAll((n) => hostType(n) === "AnimatedText"))
        .map((n) => n.props.children)
    ).toEqual(target === "XV" ? ["A", "X"] : ["A"]);
    const cell = renderer.root
      .findAll(
        (n) =>
          n.props.toChar === "V" && !n.props.fromChar && !!n.props.animation
      )
      .at(-1);
    if (!cell || typeof cell.type === "string") {
      throw new Error("Missing held slot");
    }
    const { widthDelay, widthDuration } = cell.props.animation;
    expect(widthDuration).toBeGreaterThan(1);
    const advance = (progress: number) => {
      const frame = render(
        createElement(cell.type, {
          ...cell.props,
          clock: { value: widthDelay + progress * widthDuration },
          epoch: { value: cell.props.transitionKey },
        })
      );
      const [inner] = slotsOf(frame);
      const style = Object.assign({}, ...inner.props.style);
      act(() => frame.unmount());
      return style.width + 2 * style.marginHorizontal;
    };
    const mid = advance(0.5);
    expect(mid).toBeGreaterThan(7);
    expect(mid).toBeLessThan(10);
    expect(advance(1)).toBe(target === "AV" ? 7 : 10);
    act(() => renderer.unmount());
  });
}

it("keeps the measured source cells while an uncached destination is measured", () => {
  jest.useFakeTimers();
  const renderer = render(
    <SlotText restLayout="slots" text="11" warmupChars="2" />
  );
  measure(renderer);
  const cells = () =>
    renderer.root.findAll((n) => hostType(n) === "Text" && !n.props.onLayout);
  const before = cells();
  expect(before.map((n) => n.props.children)).toEqual(["1", "1"]);
  act(() =>
    renderer.update(<SlotText restLayout="slots" text="12" warmupChars="2" />)
  );
  expect(cells()[0]).toBe(before[0]);
  expect(cells()[1]).toBe(before[1]);
  expect(plainTextOf(renderer)).toBe("11");
  measure(renderer);
  expect(slotsOf(renderer).length).toBeGreaterThan(0);
  act(() => renderer.unmount());
});

it("keeps the full outgoing mask as a wide trailing glyph slowly exits", () => {
  jest.useFakeTimers();
  const ref = createRef<SlotTextController>();
  const renderer = render(
    <SlotText
      controllerRef={ref}
      options={{
        bounce: 0,
        duration: 400,
        easing: (t: number) => t ** 3,
        stagger: 0,
      }}
      text="AW"
      warmupTexts={["A"]}
    />
  );
  measure(renderer, { height: 24, width: 20 });
  act(() => ref.current?.set("A"));
  const slot = renderer.root
    .findAll((n) => n.props.fromChar === "W" && !!n.props.animation)
    .at(-1);
  if (!slot || typeof slot.type === "string") {
    throw new Error("Missing removal");
  }
  const frame = render(
    createElement(slot.type, {
      ...slot.props,
      clock: { value: 150 },
      epoch: { value: slot.props.transitionKey },
    })
  );
  const [cell] = slotsOf(frame);
  const [face] = cell.findAll((n) => hostType(n) === "AnimatedText");
  expect(Math.abs(face.props.style.at(-1).transform[0].translateY)).toBeCloseTo(
    3
  );
  const box = Object.assign({}, ...cell.props.style);
  expect(box.width + 2 * box.marginHorizontal).toBeLessThan(20);
  expect(box.width).toBeGreaterThanOrEqual(20);
  const [, mask] = renderer.root.findAll((n) => hostType(n) === "View");
  expect(mask.props.style.at(-1).paddingHorizontal).toBe(-box.marginHorizontal);
  act(() => {
    frame.unmount();
    renderer.unmount();
  });
});

for (const spacing of [{ columnGap: 3 }, { gap: 4 }] as const) {
  it(`keeps caller margins but no glyph gap through removal (${Object.keys(spacing)[0]})`, () => {
    jest.useFakeTimers();
    const ref = createRef<SlotTextController>();
    const renderer = render(
      <SlotText
        controllerRef={ref}
        options={{ bounce: 0, skipUnchanged: false }}
        style={{ ...spacing, marginHorizontal: 8 }}
        text="AW"
        warmupTexts={["A"]}
      />
    );
    measure(renderer, { height: 24, width: 20 });
    const maskGap = () => {
      const [outer, mask] = renderer.root.findAll(
        (n) => hostType(n) === "View"
      );
      const inner = Object.assign({}, ...mask.props.style);
      expect(inner.marginHorizontal + inner.paddingHorizontal).toBe(0);
      const style = Object.assign({}, ...outer.props.style);
      expect(style).toMatchObject({ ...spacing, marginHorizontal: 8 });
      return inner.columnGap ?? inner.gap ?? 0;
    };
    expect(plainTextOf(renderer)).toBe("AW");
    act(() => ref.current?.set("A"));
    const gap = maskGap();
    const cells = renderer.root.findAll(
      (n) => !!n.props.animation && typeof n.type !== "string"
    );
    expect(cells).toHaveLength(2);
    // The zero-width departing slot is still a flex child on the last frame.
    const rowWidth = (elapsed: number) =>
      cells.reduce(
        (sum, cell) => {
          if (typeof cell.type === "string") {
            throw new Error("Expected a slot");
          }
          const frame = render(
            createElement(cell.type, {
              ...cell.props,
              clock: { value: elapsed },
              epoch: { value: cell.props.transitionKey },
            })
          );
          const [box] = slotsOf(frame);
          const style = Object.assign({}, ...box.props.style);
          act(() => frame.unmount());
          return sum + style.width + 2 * style.marginHorizontal;
        },
        (cells.length - 1) * gap
      );
    expect([rowWidth(0), rowWidth(1000)]).toEqual([40, 20]);
    act(() => {
      jest.advanceTimersByTime(1000);
    });
    expect(plainTextOf(renderer)).toBe("A");
    expect(maskGap()).toBe(0);
    act(() => renderer.unmount());
  });
}

it("keeps enough relief for a tightly kerned slot at rest and while waiting", () => {
  jest.useFakeTimers();
  const ref = createRef<SlotTextController>();
  const renderer = render(
    <SlotText
      controllerRef={ref}
      options={{ bounce: 0 }}
      restLayout="slots"
      text="AV"
    />
  );
  act(() => {
    for (const n of renderer.root.findAll((node) => !!node.props.onLayout)) {
      n.props.onLayout({
        nativeEvent: {
          layout: { height: 20, width: n.props.children === "AV" ? 15 : 10 },
        },
      });
    }
    jest.advanceTimersByTime(1);
  });
  const box = () => {
    const v = renderer.root.find(
      (n) =>
        hostType(n) === "Text" && n.props.children === "V" && !n.props.onLayout
    );
    return Object.assign({}, ...(v.parent?.props.style ?? []));
  };
  expect(box().width).toBeGreaterThanOrEqual(10);
  expect(box().width + 2 * box().marginHorizontal).toBe(5);
  act(() => ref.current?.set("X"));
  expect(box().width).toBeGreaterThanOrEqual(10);
  act(() => renderer.unmount());
});

it("ignores a retired prefix callback when the new endpoints fill the cache", () => {
  jest.useFakeTimers();
  const ref = createRef<SlotTextController>();
  const labels = Array.from({ length: 22 }, (_, i) => `warm${i}`);
  const renderer = render(
    <SlotText
      controllerRef={ref}
      text="A"
      warmupChars="BC"
      warmupTexts={labels}
    />
  );
  measure(renderer);
  act(() => ref.current?.set("B"));
  const saved = renderer.root.find(
    (n) => n.props.testID === "slot-run-sizer" && n.props.children === "B"
  ).props.onLayout;
  act(() => ref.current?.set("C", { interrupt: true }));
  measure(renderer);
  expect(slotsOf(renderer).length).toBeGreaterThan(0);
  act(() => saved({ nativeEvent: { layout: GLYPH } }));
  expect(
    renderer.root.findAll((n) => n.props.testID === "slot-run-sizer")
  ).toHaveLength(0);
  expect(slotsOf(renderer).length).toBeGreaterThan(0);
  act(() => renderer.unmount());
});

it("measures and paints intrinsic text even with a constrained caller layout", () => {
  jest.useFakeTimers();
  const font = {
    fontFamily: "GeistMono_600SemiBold",
    fontSize: 13,
    letterSpacing: 1,
    textAlign: "right",
  } as const;
  const constraints = {
    marginTop: 2,
    minWidth: 50,
    paddingHorizontal: 4,
    width: 60,
  };
  const renderLabel = (width: number) => (
    <SlotText
      restLayout="slots"
      style={{ width }}
      text="ABC"
      textStyle={[font, constraints]}
    />
  );
  const renderer = render(renderLabel(100));
  const sizers = renderer.root.findAll(
    (n) => n.props.testID === "slot-run-sizer"
  );
  expect(sizers).toHaveLength(3);
  for (const sizer of sizers) {
    const style = Object.assign({}, ...sizer.props.style);
    expect(style).toMatchObject(font);
    expect(style.width).toBeUndefined();
    expect(style.minWidth).toBeUndefined();
    expect(style.paddingHorizontal).toBeUndefined();
  }
  measure(renderer);
  const wrapper = renderer.root.find((n) => n.props.accessible);
  expect(Object.assign({}, ...wrapper.props.style)).toMatchObject({
    ...constraints,
    width: 100,
  });
  const faces = renderer.root.findAll((n) => hostType(n) === "Text");
  expect(
    faces.map((face) => {
      const style = Object.assign({}, ...face.props.style.flat());
      expect(style.width).toBeUndefined();
      expect(style.marginTop).toBeUndefined();
      expect(style.fontFamily).toBe(font.fontFamily);
      const cell = Object.assign({}, ...(face.parent?.props.style ?? []));
      return cell.width + 2 * cell.marginHorizontal;
    })
  ).toEqual([10, 10, 10]);
  act(() => renderer.update(renderLabel(80)));
  expect(renderer.root.findAll((n) => !!n.props.onLayout)).toHaveLength(0);
  act(() => renderer.unmount());
});

it("keeps distributed layout on the wrapper, not the retiring glyphs", () => {
  jest.useFakeTimers();
  const ref = createRef<SlotTextController>();
  const style = { justifyContent: "space-between", width: 100 } as const;
  const renderer = render(
    <SlotText
      controllerRef={ref}
      restLayout="slots"
      style={style}
      text="ABC"
      warmupTexts={["AB"]}
    />
  );
  measure(renderer);
  const check = () => {
    const [outer, mask] = renderer.root.findAll((n) => hostType(n) === "View");
    expect(Object.assign({}, ...outer.props.style)).toMatchObject(style);
    const inner = Object.assign({}, ...mask.props.style);
    expect(inner.justifyContent).toBeUndefined();
    expect(inner.flexGrow ?? 0).toBe(0);
  };
  check();
  act(() => ref.current?.set("AB"));
  check();
  act(() => {
    jest.advanceTimersByTime(1000);
  });
  check();
  act(() => renderer.unmount());
});

it("measures literal spaces in runs while keeping glyph placeholders hidden", () => {
  jest.useFakeTimers();
  const renderer = render(<SlotText restLayout="slots" text="A B" />);
  const sizers = renderer.root.findAll(
    (n) => n.props.testID === "slot-run-sizer"
  );
  expect(sizers.map((sizer) => sizer.props.children)).toEqual([
    "A",
    "A ",
    "A B",
  ]);
  const widths: Record<string, number> = { A: 10, "A ": 14, "A B": 24, B: 10 };
  act(() => {
    for (const n of renderer.root.findAll((node) => !!node.props.onLayout)) {
      n.props.onLayout({
        nativeEvent: {
          layout: { height: 20, width: widths[n.props.children] ?? 6 },
        },
      });
    }
    jest.advanceTimersByTime(1);
  });
  const faces = renderer.root.findAll((n) => hostType(n) === "Text");
  expect(
    faces.map((face) => {
      expect(face.parent?.props.accessibilityElementsHidden).toBe(true);
      const cell = Object.assign({}, ...(face.parent?.props.style ?? []));
      return cell.width + 2 * cell.marginHorizontal;
    })
  ).toEqual([10, 4, 10]);
  expect(
    renderer.root.find((n) => n.props.accessible).props.accessibilityLabel
  ).toBe("A B");
  act(() => renderer.unmount());
});

for (const restLayout of ["text", "slots"] as const) {
  it(`anchors the whole ${restLayout} label as its width changes`, () => {
    jest.useFakeTimers();
    __resetActiveRollsForTesting();
    const ref = createRef<SlotTextController>();
    const label = (
      textAlign: "left" | "center" | "right",
      textDirection: "ltr" | "rtl",
      override = false
    ) => (
      <SlotText
        controllerRef={ref}
        restLayout={restLayout}
        style={override ? { justifyContent: "space-around" } : undefined}
        text="ABC"
        textDirection={textDirection}
        textStyle={{ textAlign, width: 100 }}
        warmupTexts={["A"]}
      />
    );
    const renderer = render(label("right", "ltr"));
    measure(renderer);
    const align = () => {
      const outer = renderer.root.find((n) => n.props.accessible);
      return Object.assign({}, ...outer.props.style).justifyContent;
    };
    expect(align()).toBe("flex-end");
    act(() => ref.current?.set("A"));
    expect(align()).toBe("flex-end");
    act(() => {
      jest.advanceTimersByTime(1500);
    });
    expect(align()).toBe("flex-end");
    act(() => ref.current?.set("ABC"));
    expect(align()).toBe("flex-end");
    act(() => {
      jest.advanceTimersByTime(1500);
    });
    act(() => renderer.update(label("center", "ltr")));
    expect(align()).toBe("center");
    act(() => renderer.update(label("right", "rtl")));
    expect(align()).toBe("flex-start");
    act(() => renderer.update(label("left", "rtl")));
    expect(align()).toBe("flex-end");
    act(() => renderer.update(label("right", "ltr", true)));
    expect(align()).toBe("space-around");
    act(() => renderer.unmount());
  });

  it(`keeps text paint independent of the ${restLayout} wrapper at rest and during a roll`, () => {
    jest.useFakeTimers();
    __resetActiveRollsForTesting();
    const ref = createRef<SlotTextController>();
    const paint = {
      backgroundColor: "gold",
      opacity: 0.5,
      textShadowColor: "purple",
    };
    const label = (selected: boolean) => (
      <SlotText
        controllerRef={ref}
        restLayout={restLayout}
        style={{ backgroundColor: "blue", opacity: 0.8, width: 120 }}
        text="AV"
        textStyle={{
          ...paint,
          backgroundColor: selected ? paint.backgroundColor : undefined,
          borderColor: "red",
          borderRadius: 8,
          borderWidth: 1,
          overflow: "hidden",
        }}
        warmupTexts={["AX"]}
      />
    );
    const renderer = render(label(true));
    const check = (selected: boolean) => {
      const wrapper = renderer.root.find((n) => n.props.accessible);
      const row = Object.assign({}, ...wrapper.props.style);
      expect(row.backgroundColor).toBe("blue");
      expect(row.opacity).toBe(0.8);
      expect(row.borderColor).toBeUndefined();
      expect(row.borderRadius).toBeUndefined();
      expect(row.borderWidth).toBeUndefined();
      expect(row.overflow).toBeUndefined();
      const faces = renderer.root.findAll(
        (n) =>
          ["AnimatedText", "Text"].includes(hostType(n)) && !n.props.onLayout
      );
      for (const face of faces) {
        const ink = Object.assign({}, ...face.props.style.flat());
        expect(ink).toMatchObject({
          textShadowColor: paint.textShadowColor,
        });
        expect(ink.backgroundColor).toBeUndefined();
        expect(ink.opacity).toBeUndefined();
      }
      const fill = renderer.root.find(
        (n) => n.props.testID === "slot-label-backing"
      );
      expect(Object.assign({}, ...fill.props.style)).toMatchObject({
        borderColor: "red",
        borderRadius: 8,
        borderWidth: 1,
      });
      expect(Object.assign({}, ...fill.props.style).backgroundColor).toBe(
        selected ? paint.backgroundColor : undefined
      );
      expect(Object.assign({}, ...fill.props.style).opacity).toBeUndefined();
      const group = fill.parent;
      expect(Object.assign({}, ...(group?.props.style ?? []))).toMatchObject({
        borderRadius: 8,
        opacity: 0.5,
        overflow: "hidden",
      });
      expect(group?.props.needsOffscreenAlphaCompositing).toBe(true);
      return faces.map((n) => n.props.children);
    };
    for (const n of renderer.root.findAll((node) => !!node.props.onLayout)) {
      expect(Object.assign({}, ...n.props.style).opacity).toBe(0);
    }
    measure(renderer);
    expect(check(true).join("")).toBe("AV");
    act(() => renderer.update(label(false)));
    expect(check(false).join("")).toBe("AV");
    act(() => renderer.update(label(true)));
    act(() => ref.current?.set("AX"));
    expect(check(true).join("")).toBe("AVX");
    act(() => renderer.update(label(false)));
    expect(check(false).join("")).toBe("AVX");
    act(() => renderer.unmount());
  });
}

for (const restLayout of ["text", "slots"] as const) {
  it(`follows native direction changes for inherited ${restLayout} alignment`, () => {
    jest.useFakeTimers();
    const label = (textAlign: "left" | "right", explicit = false) => (
      <SlotText
        restLayout={restLayout}
        style={explicit ? { justifyContent: "center" } : undefined}
        text="ABC"
        textDirection="auto"
        textStyle={{ textAlign, width: 100 }}
      />
    );
    const renderer = render(label("right"));
    const align = () =>
      Object.assign(
        {},
        ...renderer.root.find((n) => n.props.accessible).props.style
      ).justifyContent;
    const nativeDirection = (x: number) => {
      const marker = renderer.root.find(
        (n) => n.props.testID === "slot-inline-start"
      );
      expect(marker.parent?.props.accessibilityElementsHidden).toBe(true);
      act(() => marker.props.onLayout({ nativeEvent: { layout: { x } } }));
    };
    nativeDirection(1);
    expect(align()).toBe("flex-start");
    act(() => renderer.update(label("left")));
    expect(align()).toBe("flex-end");
    nativeDirection(0);
    expect(align()).toBe("flex-start");
    act(() => renderer.update(label("left", true)));
    expect(align()).toBe("center");
    act(() => renderer.unmount());
  });

  it(`keeps one rounded backing behind ${restLayout} wide exits, independent of ink relief`, () => {
    jest.useFakeTimers();
    __resetActiveRollsForTesting();
    const ref = createRef<SlotTextController>();
    const renderer = render(
      <SlotText
        controllerRef={ref}
        options={{ bounce: 0, stagger: 400 }}
        restLayout={restLayout}
        style={{ backgroundColor: "blue", width: 140 }}
        text="iiW"
        textStyle={{
          backgroundColor: "gold",
          borderRadius: 8,
          opacity: 0.5,
        }}
        warmupTexts={["ii"]}
      />
    );
    act(() => {
      for (const n of renderer.root.findAll((item) => !!item.props.onLayout)) {
        const label = String(n.props.children);
        n.props.onLayout({
          nativeEvent: {
            layout: {
              height: 24,
              width: [...label].reduce(
                (sum, c) => sum + (c === "W" ? 20 : 5),
                0
              ),
            },
          },
        });
      }
      jest.advanceTimersByTime(1);
    });
    const check = () => {
      const wrapper = Object.assign(
        {},
        ...renderer.root.find((n) => n.props.accessible).props.style
      );
      expect(wrapper.backgroundColor).toBe("blue");
      expect(wrapper.borderRadius).toBeUndefined();
      expect(wrapper.overflow).toBeUndefined();
      const back = renderer.root.find(
        (n) => n.props.testID === "slot-label-backing"
      );
      const relief = back.parent?.props.style.at(-1).paddingHorizontal;
      expect(Object.assign({}, ...back.props.style)).toMatchObject({
        backgroundColor: "gold",
        borderRadius: 8,
        left: relief,
        position: "absolute",
        right: relief,
      });
      expect(back.parent?.children[0]).toBe(back);
      for (const face of renderer.root.findAll((n) =>
        ["AnimatedText", "Text"].includes(hostType(n))
      )) {
        expect(
          Object.assign({}, ...face.props.style.flat()).backgroundColor
        ).toBeUndefined();
      }
      return relief;
    };
    check();
    act(() => ref.current?.set("ii"));
    expect(check()).toBe(12);
    act(() => {
      jest.advanceTimersByTime(1800);
    });
    check();
    act(() => renderer.unmount());
  });
}
