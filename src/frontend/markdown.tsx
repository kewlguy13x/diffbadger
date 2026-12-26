// Host Markdown (GitHub flavored) rendered the way the pull request shows it,
// so Activity matches the comments DiffBadger posted. The text comes from a
// model that read the pull request, so the HTML is sanitized after rendering.
import { useMemo } from "react";
import { Marked } from "marked";
import DOMPurify from "dompurify";

const escapeHtml = (text: string) =>
  text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

const marked = new Marked({
  gfm: true,
  // GitHub comments keep single line breaks.
  breaks: true,
  renderer: {
    code({ text, lang }) {
      const body = `<pre><code>${escapeHtml(text)}</code></pre>`;
      // GitHub shows a suggestion as a change to apply, and draws Mermaid.
      // The portal labels both and shows the text.
      if (lang === "suggestion")
        return `<div class="md-block"><div class="md-block-head">Suggested change</div>${body}</div>`;
      if (lang === "mermaid")
        return `<div class="md-block"><div class="md-block-head">Diagram (Mermaid, drawn on the pull request)</div>${body}</div>`;
      return body;
    },
  },
});

let hooked = false;
function sanitize(html: string) {
  if (!hooked) {
    // Links open on the host, never in the portal's own tab.
    DOMPurify.addHook("afterSanitizeAttributes", (node) => {
      if (node.tagName === "A") {
        node.setAttribute("target", "_blank");
        node.setAttribute("rel", "noopener noreferrer");
      }
    });
    hooked = true;
  }
  return DOMPurify.sanitize(html, {
    FORBID_TAGS: ["img", "style", "form", "input", "button", "iframe"],
    FORBID_ATTR: ["style"],
  });
}

export function renderMarkdown(text: string) {
  // DiffBadger's markers are HTML comments, which the host hides too.
  const source = text.replace(/<!--[\s\S]*?-->/g, "").trim();
  return sanitize(marked.parse(source, { async: false }));
}

export function Markdown({ text }: { text: string }) {
  const html = useMemo(() => renderMarkdown(text), [text]);
  return (
    <div className="markdown" dangerouslySetInnerHTML={{ __html: html }} />
  );
}
