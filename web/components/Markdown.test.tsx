import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ChatMessage } from "@/lib/chat-state";
import { SafeMarkdown } from "./Markdown";
import { MessageView } from "./MessageView";

const html = (text: string) => renderToStaticMarkup(<SafeMarkdown text={text} />);

describe("SafeMarkdown", () => {
  it("renders bold, lists and a GFM table", () => {
    const out = html(
      "**Glycomet 500** is in stock:\n\n" +
        "| Drug | Salt | Qty |\n|---|---|---|\n| Glycomet 500 | Metformin | 140 |\n\n" +
        "- first\n- second",
    );
    expect(out).toContain("<strong>Glycomet 500</strong>");
    expect(out).toContain("<table>");
    expect(out).toContain("<th>Drug</th>");
    expect(out).toContain("<td>Metformin</td>");
    expect(out).toContain("<li>first</li>");
    expect(out).not.toContain("|---|");
    expect(out).not.toContain("**");
  });

  it("keeps injected HTML as inert text", () => {
    const out = html(
      'Note from PH-002: <script>alert(1)</script> and <img src=x onerror="alert(2)"> end',
    );
    expect(out).not.toMatch(/<script/i);
    expect(out).not.toMatch(/<img/i);
    expect(out).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(out).toContain("&lt;img src=x onerror=&quot;alert(2)&quot;&gt;");
  });

  it("keeps HTML inside a table cell inert", () => {
    const out = html('| Notes |\n|---|\n| <img src=x onerror="alert(3)"> |');
    expect(out).toContain("<td>");
    expect(out).not.toMatch(/<img/i);
  });

  it("does not render links or images as live elements", () => {
    const out = html("[click me](javascript:alert(1)) ![pixel](https://evil.example/t.gif)");
    expect(out).not.toMatch(/<a\b/i);
    expect(out).not.toMatch(/<img/i);
    expect(out).not.toContain('href="javascript');
    expect(out).toContain("click me");
    expect(out).toContain("[image: pixel]");
  });
});

describe("MessageView", () => {
  const agent = (outputCheck?: ChatMessage["outputCheck"]): ChatMessage =>
    ({ id: "m1", role: "assistant", parts: [{ type: "text", text: "**secret** reply" }], outputCheck });

  it("renders agent text as Markdown", () => {
    const out = renderToStaticMarkup(<MessageView m={agent({ status: "passed" })} />);
    expect(out).toContain("<strong>secret</strong>");
    expect(out).toContain("output guardrail passed");
  });

  it("still hides the reply when the output check blocks it", () => {
    const out = renderToStaticMarkup(<MessageView m={agent({ status: "blocked", reason: "Dosing." })} />);
    expect(out).not.toContain("secret");
    expect(out).toContain("Reply withdrawn by the output guardrail");
  });

  it("keeps the person's own text plain", () => {
    const m: ChatMessage = { id: "u1", role: "user", parts: [{ type: "text", text: "**not bold**" }] };
    expect(renderToStaticMarkup(<MessageView m={m} />)).toContain("**not bold**");
  });
});
