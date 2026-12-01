import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";

/**
 * Renders the agent's reply as Markdown, safely.
 *
 * The text is model output and can quote untrusted pharmacy `notes`, so it must never become
 * live HTML, a fetch, or a clickable lure:
 * - No `rehype-raw`: react-markdown turns raw HTML (`<script>`, `<img onerror>`) into plain text.
 * - Links render as plain text with the URL shown, so a quoted note can't plant a clickable link.
 * - Images render as their alt text, so a quoted note can't make the browser fetch a tracking URL.
 */
const components: Components = {
  a: ({ children, href }) => (
    <span className="rx-md-link">
      {children}
      {href && String(children) !== href ? <span className="rx-mono"> ({href})</span> : null}
    </span>
  ),
  img: ({ alt }) => <span className="rx-mono">[image{alt ? `: ${alt}` : ""}]</span>,
  table: ({ children }) => (
    <div className="rx-md-table-wrap">
      <table>{children}</table>
    </div>
  ),
};

export function SafeMarkdown({ text }: { text: string }) {
  return (
    <div className="rx-md">
      <Markdown remarkPlugins={[remarkGfm]} components={components} skipHtml={false}>
        {text}
      </Markdown>
    </div>
  );
}
