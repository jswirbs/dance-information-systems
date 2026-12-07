import { useCallback, useEffect, useLayoutEffect, useRef, useState, type InputHTMLAttributes, type ReactNode } from "react";

export const TOOLTIP_DELAY = 800;

export type TipPlace = {
  top: number;
  left: number;
  above: boolean;
  /** `end` hangs the tip off the anchor's right edge. `start` grows from its left edge. */
  align: "start" | "end";
};

function placeTip(box: DOMRect): TipPlace {
  const above = window.innerHeight - box.bottom < 160 && box.top > 160;
  const align = box.right < 200 ? "start" : "end";
  return {
    top: Math.round(above ? box.top : box.bottom),
    left: Math.round(align === "start" ? box.left : box.right),
    above,
    align,
  };
}

function samePlace(a: TipPlace, b: TipPlace): boolean {
  return a.top === b.top && a.left === b.left && a.above === b.above && a.align === b.align;
}

export function useDelayedTip<T extends HTMLElement>(enabled: boolean, delay = TOOLTIP_DELAY) {
  const ref = useRef<T>(null);
  const timer = useRef<number | null>(null);
  const over = useRef(false);
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  const [tip, setTip] = useState<TipPlace | null>(null);
  const open = tip != null;

  const clear = useCallback(() => {
    if (timer.current != null) window.clearTimeout(timer.current);
    timer.current = null;
  }, []);

  const hide = useCallback(() => {
    clear();
    setTip((current) => (current == null ? current : null));
  }, [clear]);

  const drop = useCallback(() => {
    over.current = false;
    hide();
  }, [hide]);

  const reveal = useCallback(() => {
    const anchor = ref.current;
    if (!anchor || !anchor.matches(":hover")) return;
    const next = placeTip(anchor.getBoundingClientRect());
    setTip((current) => (current && samePlace(current, next) ? current : next));
  }, []);

  const show = useCallback(() => {
    clear();
    if (!enabledRef.current) return;
    timer.current = window.setTimeout(() => {
      timer.current = null;
      if (!enabledRef.current || !over.current) return;
      reveal();
    }, delay);
  }, [clear, delay, reveal]);

  const enter = useCallback(() => {
    over.current = true;
    show();
  }, [show]);

  const leave = useCallback(() => {
    drop();
  }, [drop]);

  useEffect(() => hide, [hide]);

  useEffect(() => {
    if (!enabled) {
      hide();
      return;
    }
    if (over.current) show();
  }, [enabled, hide, show]);

  // mouseenter and mouseleave are missed when the anchor moves out from under a still pointer.
  useEffect(() => {
    const onPointer = (event: PointerEvent) => {
      const anchor = ref.current;
      if (!anchor) return;
      const inside = event.target instanceof Node && anchor.contains(event.target);
      if (inside) {
        if (!over.current) {
          over.current = true;
          show();
        }
        return;
      }
      if (over.current) drop();
    };
    window.addEventListener("pointermove", onPointer, true);
    return () => window.removeEventListener("pointermove", onPointer, true);
  }, [drop, show]);

  useEffect(() => {
    if (!open) return;
    let frame = 0;
    const tick = () => {
      const anchor = ref.current;
      if (!anchor || !anchor.matches(":hover")) {
        drop();
        return;
      }
      const next = placeTip(anchor.getBoundingClientRect());
      setTip((current) => (current && samePlace(current, next) ? current : next));
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [open, drop]);

  useEffect(() => {
    if (!open) return;
    window.addEventListener("scroll", hide, true);
    window.addEventListener("resize", hide);
    return () => {
      window.removeEventListener("scroll", hide, true);
      window.removeEventListener("resize", hide);
    };
  }, [open, hide]);

  return { ref, tip: enabled ? tip : null, enter, leave };
}

/** Native title tooltip, the same kind as the theme and settings buttons, and only while `text` is cut off. */
export function useOverflowTitle<T extends HTMLElement>(text: string) {
  const ref = useRef<T>(null);
  const [title, setTitle] = useState<string | undefined>(undefined);

  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;

    const measure = () => {
      const cut = lineIsCut(node, text);
      const next = cut && text ? text : undefined;
      setTitle((current) => (current === next ? current : next));
    };

    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    document.fonts?.addEventListener("loadingdone", measure);
    return () => {
      observer.disconnect();
      document.fonts?.removeEventListener("loadingdone", measure);
    };
  }, [text]);

  return { ref, title };
}

/** An input whose placeholder or value is cut off gets the same native title tooltip. */
export function OverflowInput({
  tip,
  inputRef,
  title,
  ...props
}: InputHTMLAttributes<HTMLInputElement> & {
  tip: string;
  inputRef?: (node: HTMLInputElement | null) => void;
}) {
  const overflow = useOverflowTitle<HTMLInputElement>(tip);
  return (
    <input
      {...props}
      ref={(node) => {
        overflow.ref.current = node;
        inputRef?.(node);
      }}
      title={overflow.title ?? title}
    />
  );
}

let textCanvas: CanvasRenderingContext2D | null | undefined;

function lineIsCut(node: HTMLElement, text: string): boolean {
  if (node.clientWidth <= 0) return false;
  // An empty input's scroll width ignores the placeholder, so measure that string.
  if (node instanceof HTMLInputElement && node.value.length === 0) return textWidth(node, text) > contentWidth(node);
  return node.scrollWidth > node.clientWidth;
}

function contentWidth(node: HTMLElement): number {
  const style = getComputedStyle(node);
  return node.clientWidth - (Number.parseFloat(style.paddingLeft) || 0) - (Number.parseFloat(style.paddingRight) || 0);
}

function textWidth(node: HTMLElement, text: string): number {
  if (textCanvas === undefined) textCanvas = document.createElement("canvas").getContext("2d");
  if (!textCanvas) return 0;
  textCanvas.font = getComputedStyle(node).font;
  return textCanvas.measureText(text).width;
}

export function HoverTip({ tip, children }: { tip: TipPlace; children: ReactNode }) {
  return (
    <span className={`hover-tip ${tip.above ? "above" : "below"} align-${tip.align}`} role="tooltip" style={{ top: tip.top, left: tip.left }}>
      {children}
    </span>
  );
}
