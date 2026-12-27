import { expect, it } from "vitest";
import { richMarkdown, TelegramApi, telegramMentions } from "./client-api.js";

const bot = `712345:${"fake".repeat(8)}`;
const signal = new AbortController().signal;

it("downgrades only an unsupported Telegram method, keeping the stop id on ordinary drafts", async () => {
  const calls: { method: string; body: { draft_id: number; text?: string; can_stop?: boolean } }[] =
    [];
  const api = new TelegramApi(bot, signal, async (url, init) => {
    const method = String(url).split("/").at(-1)!;
    calls.push({ method, body: JSON.parse(String(init?.body)) });
    return method === "sendMessageDraft"
      ? Response.json({ ok: true, result: true })
      : Response.json({ ok: false, error_code: 404 }, { status: 404 });
  });
  const text = `# Log\n\n${"😀".repeat(2900)}tail`;
  await api.draft("31", 123, text, signal);
  await api.draft("31", 123, `${text}!`, signal);
  expect(calls.map((c) => c.method)).toEqual([
    "sendRichMessageDraft",
    "sendMessageDraft",
    "sendMessageDraft",
  ]);
  for (const { body } of calls.slice(1)) {
    expect(body).toMatchObject({ can_stop: true, draft_id: 123 });
    expect(body.text).toContain("tail");
    expect(body.text!.length).toBeLessThanOrEqual(4096);
    expect(body.text).not.toMatch(/[\uD800-\uDFFF]/u);
  }
  await expect(api.call("getMe")).rejects.toMatchObject({ kind: "invalidToken" });
});

it("does not repost a rich preview as plain text when delivery is uncertain", async () => {
  let attempts = 0;
  const api = new TelegramApi(bot, signal, async (url) => {
    attempts++;
    throw new Error(String(url));
  });
  const sent = api.draft("31", 28, "## Timeline\n\n- project", signal);
  await expect(sent).rejects.toMatchObject({ kind: "offline" });
  await expect(sent).rejects.not.toThrow(bot);
  expect(attempts).toBe(1);
});

it("preserves structured Markdown while excluding external media and out-of-range rich messages", () => {
  const table = "| Day | Cost |\n| --- | --- |\n| Thu | 2 |";
  expect(richMarkdown(table)).toBe(table);
  expect(richMarkdown("# Album\n\n![photo](https://example.test/p.jpg)")).toBeUndefined();
  expect(richMarkdown("# Details\n\n[open](tg://user?id=1)")).toBeUndefined();
  expect(richMarkdown("😀".repeat(32768))).toHaveLength(65536);
  expect(richMarkdown("x".repeat(32769))).toBeUndefined();
});

it("routes nested rich mentions without treating a code sample, link or ordinary name as a recipient", () => {
  const ref = { type: "mention" as const, username: "GardenBot", text: "@GardenBot" };
  const found = telegramMentions({
    message_id: 12,
    chat: { id: -12, type: "group" },
    date: 100,
    rich_message: {
      blocks: [
        { type: "heading", size: 2, text: "@Unlinked" },
        {
          type: "details",
          summary: "People",
          blocks: [
            {
              type: "list",
              items: [
                {
                  label: "1",
                  blocks: [{ type: "paragraph", text: [{ type: "bold", text: ref }] }],
                },
              ],
            },
            {
              type: "table",
              cells: [
                [
                  {
                    align: "left",
                    valign: "top",
                    text: {
                      type: "text_mention",
                      text: "Team assistant",
                      user: { id: 55211, is_bot: true, first_name: "Team" },
                    },
                  },
                ],
              ],
            },
          ],
        },
        { type: "pre", text: ref },
        {
          type: "paragraph",
          text: [
            { type: "url", url: "https://example.test/", text: ref },
            { type: "code", text: ref },
          ],
        },
      ],
    },
  });
  expect(found).toEqual({ usernames: ["gardenbot"], userIds: ["55211"] });
});
