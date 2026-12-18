import { describe, expect, test } from "vitest";
import { escapeHtml, htmlToPlainText, plainTextToHtml, stripHtml } from "../utils";

describe("HTML helpers", () => {
  test("escapeHtml and stripHtml are inverses for the escaped characters", () => {
    const text = `Tom & "Jerry" <cat's>`;
    expect(escapeHtml(text)).toBe("Tom &amp; &quot;Jerry&quot; &lt;cat&#39;s&gt;");
    expect(stripHtml(escapeHtml(text))).toBe(text);
  });

  test("stripHtml decodes each entity once", () => {
    expect(stripHtml("&amp;lt;b&amp;gt;")).toBe("&lt;b&gt;");
  });

  test("stripHtml drops the head, styles and scripts", () => {
    expect(
      stripHtml("<html><head><title>T</title></head><body><style>p{}</style>Hi<script>x()</script></body></html>"),
    ).toBe("Hi");
  });

  test("htmlToPlainText keeps line breaks", () => {
    expect(htmlToPlainText("<p>Hi<br>there</p><div>Bye</div>")).toBe("Hi\nthere\nBye");
  });

  test("plainTextToHtml turns blank lines into paragraphs and line breaks into <br>", () => {
    expect(plainTextToHtml("a\nb\n\n<c>")).toBe("<p>a<br>b</p><p>&lt;c&gt;</p>");
  });
});
