// Small shared pieces: dialogs, chips, empty states.
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { X, LoaderCircle, CornerDownLeft } from "lucide-react";
import type { Suggestion } from "./data.ts";

export function Dialog(props: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  wide?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    ref.current?.showModal();
  }, []);
  return (
    <dialog
      ref={ref}
      className={props.wide ? "dialog wide" : "dialog"}
      onClose={props.onClose}
      onClick={(e) => e.target === ref.current && props.onClose()}
    >
      <header>
        <h2>{props.title}</h2>
        <button
          className="icon"
          aria-label="Close"
          onClick={() => props.onClose()}
        >
          <X />
        </button>
      </header>
      <div className="dialog-body">{props.children}</div>
      {props.footer && <footer>{props.footer}</footer>}
    </dialog>
  );
}

// A labelled form row. Set `group` when the control is a Choice dropdown:
// a <label> would re-click the dropdown button when an option inside it is picked.
export function Field(props: {
  label: string;
  hint?: string;
  group?: boolean;
  children: ReactNode;
}) {
  const Tag = props.group ? "div" : "label";
  return (
    <Tag className="field">
      <span>{props.label}</span>
      {props.children}
      {props.hint && <small>{props.hint}</small>}
    </Tag>
  );
}

export function Toggle(props: {
  on: boolean;
  onChange: (on: boolean) => void;
  label: string;
}) {
  return (
    <button
      role="switch"
      aria-checked={props.on}
      aria-label={props.label}
      className="toggle"
      onClick={() => props.onChange(!props.on)}
    >
      <span />
    </button>
  );
}

export function Empty(props: { title: string; children?: ReactNode }) {
  return (
    <div className="empty">
      <strong>{props.title}</strong>
      {props.children}
    </div>
  );
}

// Splits typed or pasted text on commas and whitespace into separate values.
function splitList(text: string) {
  return text
    .split(/[,\s]+/)
    .map((x) => x.trim())
    .filter(Boolean);
}

// Chips with an input: Enter, comma or blur adds; Backspace on empty removes the last.
// With `load`, focusing it pulls suggestions (branches, bots, folders, labels) from the
// host and shows them in a menu that filters as you type. Typed values still work,
// so patterns like release/* can be added even when nothing matches.
export function TagInput(props: {
  values: string[];
  onChange: (values: string[]) => void;
  placeholder: string;
  mono?: boolean;
  load?: () => Promise<Suggestion[]>;
  source?: string; // e.g. "GitHub", shown under the menu
}) {
  const [draft, setDraft] = useState("");
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<Suggestion[] | null>(null);
  const [active, setActive] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const id = useId();
  // Typed or pasted text splits on commas and spaces; a picked suggestion is added whole,
  // since some account names contain spaces.
  const add = (text = draft, whole = false) => {
    const next = (whole ? [text.trim()] : splitList(text)).filter(
      (v) => v && !props.values.includes(v),
    );
    if (next.length) props.onChange([...props.values, ...next]);
    setDraft("");
    setActive(0);
  };
  const show = () => {
    // A disabled fieldset (a locked settings tab) disables the input too.
    if (!props.load || input.current?.matches(":disabled")) return;
    setOpen(true);
    // Pull once per mount; the host list rarely changes while the page is open.
    if (!items) props.load().then(setItems, () => setItems([]));
  };
  const q = draft.trim().toLowerCase();
  const matches = (items ?? []).filter(
    (s) =>
      !props.values.includes(s.value) &&
      (s.value + " " + (s.detail ?? "")).toLowerCase().includes(q),
  );
  // Typed text that isn't an exact suggestion can still be added as-is.
  const custom =
    q &&
    !matches.some((s) => s.value.toLowerCase() === q) &&
    !props.values.includes(draft.trim())
      ? draft.trim()
      : null;
  const options: Suggestion[] = [
    ...matches,
    ...(custom ? [{ value: custom, detail: "add as typed" }] : []),
  ];
  const menu = open && props.load;
  useEffect(() => {
    if (menu)
      document
        .getElementById(id + "-" + active)
        ?.scrollIntoView({ block: "nearest" });
  }, [active, menu, id]);
  return (
    <div
      className="tags"
      onClick={() => {
        input.current?.focus();
        show();
      }}
    >
      {props.values.map((v) => (
        <span key={v} className={props.mono ? "tag mono" : "tag"}>
          {v}
          <button
            aria-label={"Remove " + v}
            onClick={(e) => {
              e.stopPropagation();
              props.onChange(props.values.filter((x) => x !== v));
            }}
          >
            <X />
          </button>
        </span>
      ))}
      <input
        ref={input}
        value={draft}
        placeholder={props.placeholder}
        role={props.load ? "combobox" : undefined}
        aria-expanded={props.load ? !!menu : undefined}
        aria-controls={props.load ? id : undefined}
        aria-activedescendant={
          menu && options[active] ? id + "-" + active : undefined
        }
        onFocus={show}
        onChange={(e) => {
          setDraft(e.target.value);
          setActive(0);
          show();
        }}
        onBlur={() => {
          setOpen(false);
          add();
        }}
        onKeyDown={(e) => {
          if (
            menu &&
            options.length &&
            (e.key === "ArrowDown" || e.key === "ArrowUp")
          ) {
            e.preventDefault();
            const n = options.length;
            setActive((a) => (a + (e.key === "ArrowDown" ? 1 : n - 1)) % n);
          } else if (e.key === "Enter") {
            e.preventDefault();
            if (menu && options[active]) add(options[active].value, true);
            else add();
          } else if (e.key === ",") {
            e.preventDefault();
            add();
          } else if (e.key === "Escape" && menu) {
            e.stopPropagation();
            setOpen(false);
          } else if (e.key === "Backspace" && !draft && props.values.length)
            props.onChange(props.values.slice(0, -1));
        }}
      />
      {menu && (
        <div
          className="suggest-menu"
          role="listbox"
          id={id}
          onMouseDown={(e) => e.preventDefault()}
        >
          {items === null ? (
            <p className="suggest-note">
              <LoaderCircle className="spin" /> Loading from{" "}
              {props.source ?? "the host"}…
            </p>
          ) : options.length === 0 ? (
            <p className="suggest-note">
              {q ? "No matches" : "Everything here is already added"}
            </p>
          ) : (
            options.map((o, i) => (
              <div
                key={
                  o.value +
                  (o === options[options.length - 1] && custom ? "-custom" : "")
                }
                id={id + "-" + i}
                role="option"
                aria-selected={i === active}
                data-active={i === active}
                onPointerMove={() => setActive(i)}
                onClick={(e) => {
                  e.stopPropagation();
                  add(o.value, true);
                  input.current?.focus();
                }}
              >
                {o.color && (
                  <i className="label-dot" style={{ background: o.color }} />
                )}
                <span>
                  <span className={props.mono ? "mono" : undefined}>
                    {o.value}
                  </span>
                  {o.detail && <small>{o.detail}</small>}
                </span>
                {i === active && <CornerDownLeft />}
              </div>
            ))
          )}
          {items !== null && props.source && (
            <footer>From {props.source}</footer>
          )}
        </div>
      )}
    </div>
  );
}

// A labelled on/off row with a description.
export function SwitchRow(props: {
  title: string;
  description: string;
  on: boolean;
  onChange: (on: boolean) => void;
  children?: ReactNode;
}) {
  return (
    <div className="switch-row">
      <div className="switch-row-head">
        <div>
          <strong>{props.title}</strong>
          <p className="dim small">{props.description}</p>
        </div>
        <Toggle label={props.title} on={props.on} onChange={props.onChange} />
      </div>
      {props.on && props.children && (
        <div className="switch-row-body">{props.children}</div>
      )}
    </div>
  );
}

// Open a popover menu under its button, right edges aligned, kept inside the
// window. Call it from the popover's toggle event.
export function placeUnder(
  box: HTMLElement | null,
  button: HTMLElement | null,
) {
  const r = button?.getBoundingClientRect();
  if (!box || !r) return;
  box.style.top = r.bottom + 6 + "px";
  box.style.left =
    Math.max(
      12,
      Math.min(r.right - box.offsetWidth, innerWidth - box.offsetWidth - 12),
    ) + "px";
}

// Copy text to the clipboard. Falls back to a hidden text area where the
// Clipboard API is missing, as on a console served over plain HTTP.
export async function copyText(text: string) {
  try {
    await navigator.clipboard.writeText(text);
    return;
  } catch {
    // Fall through to the older way below.
  }
  const area = document.createElement("textarea");
  area.value = text;
  area.setAttribute("readonly", "");
  area.style.position = "fixed";
  area.style.opacity = "0";
  document.body.append(area);
  area.select();
  const ok = document.execCommand("copy");
  area.remove();
  if (!ok) throw new Error("Could not copy. Select the text and copy it.");
}
