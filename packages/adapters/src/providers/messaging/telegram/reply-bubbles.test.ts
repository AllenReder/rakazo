import { expect, it } from "vitest";
import { replyBubbles } from "./reply-bubbles.js";

it("sends each complete block on its own and keeps a heading with its text", () => {
  const pieces = [
    "First line\nsecond line",
    "## Plan\n\nThe short version.",
    "- first\n\n- second",
    "| City | Days |\n| --- | ---: |\n| Rome | 2 |",
    "~~~ts\nconst n = 2;\n\nprint(n);\n~~~",
    "$$\nx + y\n\n= z\n$$",
    "\\[\nx\n\n= y\n\\]",
    "Last line",
  ];
  expect(replyBubbles(pieces.join("\n\n"), 10)).toEqual(pieces);
  expect(replyBubbles("One\n\n---\n\nTwo", 10)).toEqual(["One", "Two"]);
});

it("leaves one-block replies and shared references whole", () => {
  for (const text of [
    "Only a line\nand another",
    "See the [guide].\n\nMore.\n\n[guide]: https://example.com/guide",
    "A note[^1].\n\nMore.\n\n> [^1]: detail",
  ])
    expect(replyBubbles(text, 10)).toEqual([text]);
});

it("joins the shortest neighbours past the limit without dropping text", () => {
  const long = "word ".repeat(40).trim();
  expect(replyBubbles([long, "a", "b", long].join("\n\n"), 3)).toEqual([long, "a\n\nb", long]);
});
