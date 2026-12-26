// Dropdown.
// A button opens a popover listbox: arrow keys wrap, Home/End jump, typing
// jumps to a matching label, and lists longer than 8 get a filter box.
// Takes an optional placeholder for an empty value and an optional
// trailing note. `step` is exported for the search palette.
import React, {
  useState,
  useRef,
  useEffect,
  useId,
  useLayoutEffect,
} from "react";
import { Check, ChevronDown, Search, type LucideIcon } from "lucide-react";

export function step(key: string, index: number, size: number) {
  if (!size) return;
  switch (key) {
    case "ArrowDown":
      return (index + 1) % size;
    case "ArrowUp":
      return (index + size - 1) % size;
    case "Home":
      return 0;
    case "End":
      return size - 1;
  }
}

export type Option = { value: string; label: string; detail?: string };

export function Choice({
  label,
  options,
  value,
  onChange,
  placeholder,
  icon: Icon,
  trailing,
}: {
  label: string;
  options: Option[];
  value?: string;
  onChange?: (next: string) => void;
  placeholder?: string;
  icon?: LucideIcon;
  // Short text at the end of the button, such as the chosen model's cost.
  trailing?: { text: string; hint?: string } | null;
}) {
  const id = useId();
  const [own, setOwn] = useState(options[0]?.value);
  const selected = value ?? own;
  const button = useRef<HTMLButtonElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const [open, toggle] = useState(false);
  const [query, find] = useState("");
  const [index, move] = useState(0);
  const searchable = options.length > 8;
  const list = options.filter((o) =>
    (o.label + " " + (o.detail || ""))
      .toLowerCase()
      .includes(query.trim().toLowerCase()),
  );
  const current = options.find((o) => o.value === selected);
  const prefix = useRef({ text: "", time: 0 });
  function close() {
    popup.current?.hidePopover();
    toggle(false);
    button.current?.focus({ preventScroll: true });
  }
  function show() {
    find("");
    move(
      Math.max(
        0,
        options.findIndex((o) => o.value === selected),
      ),
    );
    popup.current?.showPopover();
    toggle(true);
  }
  function pick(option: Option) {
    close();
    setOwn(option.value);
    onChange?.(option.value);
  }
  // Fixed-position menu under the button, or above it when there is more room there.
  useLayoutEffect(() => {
    const box = popup.current;
    if (!open || !box) return;
    function place() {
      if (!box || !button.current) return;
      const r = button.current.getBoundingClientRect();
      const below = innerHeight - r.bottom - 14,
        above = r.top - 14;
      const up =
        below < Math.min(330, options.length * 38 + 60) && above > below;
      const width = Math.min(
        innerWidth - 24,
        Math.max(r.width, searchable ? 268 : 205),
      );
      Object.assign(box.style, {
        width: width + "px",
        left: Math.max(12, Math.min(r.left, innerWidth - width - 12)) + "px",
        top: up ? "auto" : r.bottom + 6 + "px",
        bottom: up ? innerHeight - r.top + 6 + "px" : "auto",
        maxHeight: Math.max(80, Math.min(340, up ? above : below)) + "px",
        transformOrigin: up ? "bottom" : "top",
      });
    }
    place();
    (box.querySelector("input") || box).focus({ preventScroll: true });
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open, searchable, options.length]);
  useEffect(() => {
    if (open)
      document
        .getElementById(id + "-" + index)
        ?.scrollIntoView({ block: "nearest" });
  }, [index, open, query, id]);
  function onKey(event: React.KeyboardEvent) {
    const next = step(event.key, index, list.length);
    if (event.key === "Tab") {
      close();
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    if (next !== undefined) {
      move(next);
      event.preventDefault();
      return;
    }
    if (event.key === "Enter" || (!searchable && event.key === " ")) {
      event.preventDefault();
      if (list[index]) pick(list[index]);
      return;
    }
    // Type-ahead: letters typed within 600ms build up a prefix to jump to.
    if (
      !searchable &&
      event.key.length === 1 &&
      !event.ctrlKey &&
      !event.metaKey
    ) {
      event.preventDefault();
      event.stopPropagation();
      const now = Date.now();
      const text =
        (now - prefix.current.time < 600 ? prefix.current.text : "") +
        event.key.toLowerCase();
      prefix.current = { time: now, text };
      const target = list.findIndex((o) =>
        o.label.toLowerCase().startsWith(text),
      );
      if (target >= 0) move(target);
    }
  }
  return (
    <div className="choice">
      <button
        type="button"
        ref={button}
        className="choice-button"
        role="combobox"
        aria-label={label}
        aria-haspopup="listbox"
        aria-controls={id}
        aria-expanded={open}
        disabled={!options.length}
        popoverTarget={searchable ? id + "-popup" : id}
        onClick={(e) => {
          // Associate the trigger with the popover so light dismissal skips it.
          e.preventDefault();
          if (popup.current?.matches(":popover-open")) close();
          else show();
        }}
        onKeyDown={(e) => {
          if (["ArrowDown", "ArrowUp"].includes(e.key)) {
            e.preventDefault();
            show();
          }
        }}
      >
        {Icon && <Icon />}
        <span data-empty={!current}>
          {current?.label ?? placeholder ?? label}
        </span>
        {trailing && (
          <small className="choice-trailing" data-hint={trailing.hint}>
            {trailing.text}
          </small>
        )}
        <ChevronDown />
      </button>
      <div
        className="choice-menu"
        popover="auto"
        ref={popup}
        tabIndex={-1}
        onToggle={(e) => toggle(e.currentTarget.matches(":popover-open"))}
        onKeyDown={onKey}
        role={searchable ? undefined : "listbox"}
        id={searchable ? id + "-popup" : id}
        aria-label={label}
        aria-activedescendant={
          !searchable && open ? id + "-" + index : undefined
        }
      >
        {open && (
          <>
            {searchable && (
              <label>
                <Search />
                <input
                  role="combobox"
                  aria-label={"Find " + label}
                  placeholder="Find an option..."
                  aria-controls={id}
                  aria-expanded
                  aria-activedescendant={
                    list.length ? id + "-" + index : undefined
                  }
                  value={query}
                  onChange={(e) => {
                    find(e.target.value);
                    move(0);
                  }}
                />
              </label>
            )}
            <div
              className="choice-options"
              id={searchable ? id : undefined}
              role={searchable ? "listbox" : undefined}
              aria-label={searchable ? label : undefined}
            >
              {list.map((o, i) => (
                <div
                  role="option"
                  aria-selected={selected === o.value}
                  data-active={index === i}
                  id={id + "-" + i}
                  key={o.value}
                  onPointerMove={() => move(i)}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => pick(o)}
                >
                  <span>
                    {o.label}
                    {o.detail && <small>{o.detail}</small>}
                  </span>
                  {o.value === selected && <Check />}
                </div>
              ))}
              {!list.length && <p>No matches</p>}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
