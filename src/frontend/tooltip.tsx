// Shared hover card.
// Any element with data-hint shows it: the first line is bold, "\n" starts a
// new line, it follows the pointer and flips below when it would cover the
// top bar. One overlay for the whole page so it can escape scrolling cards.
import { useEffect, useRef } from "react";

export function HoverHint() {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const tip = ref.current!;
    const controller = new AbortController();
    const options = { signal: controller.signal, capture: true };
    let current: Element | null = null;
    let x = 0,
      y = 0;
    // Repaint when the hovered element's hint changes under the pointer.
    const observer = new MutationObserver(paint);
    function hide() {
      observer.disconnect();
      tip.hidden = true;
      current = null;
    }
    function paint() {
      const el = current;
      if (!el?.isConnected) return hide();
      const text = el.getAttribute("data-hint");
      if (!text) return hide();
      if (tip.textContent !== text) tip.textContent = text;
      tip.hidden = false;
      const rect = el.getBoundingClientRect();
      // Tall targets (chart columns) anchor at the pointer, short ones at their edge.
      const anchor =
        rect.height > 140
          ? Math.max(rect.top, Math.min(rect.bottom, y))
          : rect.top;
      const header =
        document.querySelector(".d-top")?.getBoundingClientRect().bottom ?? 0;
      const above = anchor - tip.offsetHeight - 12;
      const below = (rect.height > 140 ? anchor : rect.bottom) + 12;
      tip.style.left =
        Math.max(
          8,
          Math.min(innerWidth - tip.offsetWidth - 8, x - tip.offsetWidth / 2),
        ) + "px";
      tip.style.top =
        Math.max(
          8,
          Math.min(
            innerHeight - tip.offsetHeight - 8,
            above < header + 4 ? below : above,
          ),
        ) + "px";
    }
    const target = (node: EventTarget | null) =>
      (node as Element | null)?.closest?.("[data-hint]") ?? null;
    function show(e: Event) {
      const el = target(e.target);
      if (!el) return hide();
      const rect = el.getBoundingClientRect();
      // Keyboard focus and keyboard clicks center on the element instead of a stale pointer.
      const mouse =
        "clientX" in e && (e.type !== "click" || (e as MouseEvent).detail > 0)
          ? (e as MouseEvent)
          : null;
      x = mouse?.clientX ?? rect.left + rect.width / 2;
      y = mouse?.clientY ?? rect.top + rect.height / 2;
      if (current !== el) {
        observer.disconnect();
        current = el;
        observer.observe(el, {
          attributes: true,
          attributeFilter: ["data-hint"],
        });
      }
      paint();
    }
    for (const type of ["pointerover", "focusin", "click"])
      document.addEventListener(type, show, options);
    document.addEventListener(
      "pointerout",
      (e) => {
        if (e.pointerType !== "touch" && current !== target(e.relatedTarget))
          hide();
      },
      options,
    );
    document.addEventListener(
      "focusout",
      (e) => {
        if (current === target(e.target)) hide();
      },
      options,
    );
    document.addEventListener(
      "keydown",
      (e) => {
        if (e.key === "Escape") hide();
      },
      options,
    );
    // A scroll event can arrive after pointerover or keyboard focus.
    window.addEventListener(
      "scroll",
      () => {
        if (current?.matches(":hover, :focus-visible")) paint();
        else hide();
      },
      options,
    );
    window.addEventListener("resize", hide, options);
    window.addEventListener("blur", hide, options);
    return () => {
      hide();
      controller.abort();
    };
  }, []);
  return <div role="tooltip" className="hint-pop" ref={ref} hidden />;
}
