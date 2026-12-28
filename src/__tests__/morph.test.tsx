import { afterEach, describe, expect, it, jest } from "bun:test";
import { createRef, type ReactElement } from "react";
import {
  act,
  create,
  type ReactTestInstance,
  type ReactTestRenderer,
} from "react-test-renderer";
import { SlotCounter } from "../slot-counter";
import { SlotText } from "../slot-text";
import type { SlotTextController, SlotTextProps } from "../types";

const GLYPH = { height: 20, width: 10 };
const SIZE_TRANSITION = {
  duration: 320,
} as unknown as SlotTextProps["sizeTransition"];
const SHARED_STYLE = {
  duration: 600,
} as unknown as SlotTextProps["sharedTransitionStyle"];

const hostType = (node: ReactTestInstance) => node.type as unknown as string;

const render = (element: ReactElement) => {
  let renderer: ReactTestRenderer | undefined;
  act(() => {
    renderer = create(element);
  });
  return renderer as ReactTestRenderer;
};

const measure = (renderer: ReactTestRenderer, size = GLYPH) => {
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
    jest.advanceTimersByTime(1);
  });
};

const slotsOf = (renderer: ReactTestRenderer) =>
  renderer.root.findAll((node) => hostType(node) === "AnimatedView");

const restingPlainText = (renderer: ReactTestRenderer) =>
  renderer.root.findAll(
    (node) =>
      hostType(node) === "Text" && typeof node.props?.onLayout !== "function"
  );

const restingAnimatedText = (renderer: ReactTestRenderer) =>
  renderer.root.findAll(
    (node) =>
      hostType(node) === "AnimatedText" &&
      (node.parent === null || hostType(node.parent) !== "AnimatedView")
  );

const wrapperOf = (renderer: ReactTestRenderer) =>
  renderer.root.find((node) => node.props?.accessible === true);

afterEach(() => {
  globalThis.__slotTextReducedMotion = false;
  jest.useRealTimers();
});

describe("text morphing", () => {
  it("rests as one plain Text when no morph prop is set", () => {
    jest.useFakeTimers();
    const renderer = render(<SlotText text="Copy" />);
    measure(renderer);

    expect(slotsOf(renderer)).toHaveLength(0);
    expect(restingAnimatedText(renderer)).toHaveLength(0);
    expect(
      restingPlainText(renderer).map((node) => node.props.children)
    ).toEqual(["Copy"]);
    act(() => renderer.unmount());
  });

  it("rests as Animated.Text with sizeTransition on the layout prop", () => {
    jest.useFakeTimers();
    const renderer = render(
      <SlotText sizeTransition={SIZE_TRANSITION} text="Copy" />
    );
    measure(renderer);

    const [label] = restingAnimatedText(renderer);
    expect(slotsOf(renderer)).toHaveLength(0);
    expect(restingPlainText(renderer)).toHaveLength(0);
    expect(label?.props.children).toBe("Copy");
    expect(label?.props.layout).toBe(SIZE_TRANSITION);
    act(() => renderer.unmount());
  });

  it("places sharedTransitionTag and sharedTransitionStyle on Animated.Text, not the wrapper View", () => {
    jest.useFakeTimers();
    const renderer = render(
      <SlotText
        sharedTransitionStyle={SHARED_STYLE}
        sharedTransitionTag="title"
        text="Copy"
      />
    );
    measure(renderer);

    const wrapper = wrapperOf(renderer);
    const [label] = restingAnimatedText(renderer);
    expect(wrapper.props.sharedTransitionTag).toBeUndefined();
    expect(wrapper.props.sharedTransitionStyle).toBeUndefined();
    expect(label?.props.sharedTransitionTag).toBe("title");
    expect(label?.props.sharedTransitionStyle).toBe(SHARED_STYLE);
    expect(label?.props.children).toBe("Copy");
    act(() => renderer.unmount());
  });

  it("rests restLayout slots as one Animated.Text when a morph prop is set", () => {
    jest.useFakeTimers();
    const renderer = render(
      <SlotText
        restLayout="slots"
        sizeTransition={SIZE_TRANSITION}
        text="abc"
      />
    );
    measure(renderer);

    expect(slotsOf(renderer)).toHaveLength(0);
    expect(restingPlainText(renderer)).toHaveLength(0);
    expect(
      restingAnimatedText(renderer).map((node) => node.props.children)
    ).toEqual(["abc"]);
    act(() => renderer.unmount());
  });

  it("lets SlotCounter rest as one Animated.Text when morph props are set", () => {
    jest.useFakeTimers();
    const renderer = render(
      <SlotCounter
        locale="en-US"
        sharedTransitionTag="balance"
        sizeTransition={SIZE_TRANSITION}
        value={42}
      />
    );
    measure(renderer);

    const [label] = restingAnimatedText(renderer);
    expect(slotsOf(renderer)).toHaveLength(0);
    expect(label?.props.children).toBe("42");
    expect(label?.props.layout).toBe(SIZE_TRANSITION);
    expect(label?.props.sharedTransitionTag).toBe("balance");
    act(() => renderer.unmount());
  });

  it("still rolls with slot cells and returns to Animated.Text on settle", () => {
    jest.useFakeTimers();
    const controllerRef = createRef<SlotTextController>();
    const renderer = render(
      <SlotText
        controllerRef={controllerRef}
        restLayout="slots"
        sizeTransition={SIZE_TRANSITION}
        text="ab"
        warmupChars="xy"
        warmupTexts={["xy"]}
      />
    );
    measure(renderer);

    expect(restingAnimatedText(renderer)[0]?.props.children).toBe("ab");

    act(() => {
      controllerRef.current?.set("xy", { skipUnchanged: false });
    });

    expect(slotsOf(renderer)).toHaveLength(2);
    expect(restingAnimatedText(renderer)).toHaveLength(0);

    act(() => {
      jest.advanceTimersByTime(5000);
    });

    expect(slotsOf(renderer)).toHaveLength(0);
    expect(restingAnimatedText(renderer)[0]?.props.children).toBe("xy");
    expect(restingAnimatedText(renderer)[0]?.props.layout).toBe(
      SIZE_TRANSITION
    );
    act(() => renderer.unmount());
  });

  it("keeps slot cells while restLayout slots holds the source during measurement", () => {
    jest.useFakeTimers();
    const renderer = render(
      <SlotText
        restLayout="slots"
        sizeTransition={SIZE_TRANSITION}
        text="11"
        warmupChars="2"
      />
    );
    measure(renderer);
    expect(restingAnimatedText(renderer)[0]?.props.children).toBe("11");

    act(() =>
      renderer.update(
        <SlotText
          restLayout="slots"
          sizeTransition={SIZE_TRANSITION}
          text="12"
          warmupChars="2"
        />
      )
    );

    expect(restingAnimatedText(renderer)).toHaveLength(0);
    expect(
      restingPlainText(renderer).map((node) => node.props.children)
    ).toEqual(["1", "1"]);

    measure(renderer);
    expect(slotsOf(renderer).length).toBeGreaterThan(0);
    act(() => renderer.unmount());
  });

  it("drops layout when Reduce Motion is on so size changes snap", () => {
    jest.useFakeTimers();
    globalThis.__slotTextReducedMotion = true;
    const renderer = render(
      <SlotText
        sizeTransition={SIZE_TRANSITION}
        text="Copy"
        textStyle={{ fontSize: 16 }}
      />
    );
    measure(renderer);

    const [label] = restingAnimatedText(renderer);
    expect(label?.props.layout).toBeUndefined();
    expect(label?.props.children).toBe("Copy");

    act(() =>
      renderer.update(
        <SlotText
          sizeTransition={SIZE_TRANSITION}
          text="Copy"
          textStyle={{ fontSize: 28 }}
        />
      )
    );
    measure(renderer, { height: 28, width: 16 });

    expect(restingAnimatedText(renderer)[0]?.props.layout).toBeUndefined();
    act(() => renderer.unmount());
  });

  it("keeps layout when respectReducedMotion is false", () => {
    jest.useFakeTimers();
    globalThis.__slotTextReducedMotion = true;
    const renderer = render(
      <SlotText
        respectReducedMotion={false}
        sizeTransition={SIZE_TRANSITION}
        text="Copy"
      />
    );
    measure(renderer);

    expect(restingAnimatedText(renderer)[0]?.props.layout).toBe(
      SIZE_TRANSITION
    );
    act(() => renderer.unmount());
  });
});
