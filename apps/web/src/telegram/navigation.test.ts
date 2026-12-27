import { expect, it } from "vitest";
import { telegramDestination } from "./navigation";

it("keeps an item under its original group and permits only registered paths", () => {
  const target = (open: string) => telegramDestination("primary", open);
  expect(target("group:work:message:m1")).toBe("/app/g/work?m=m1");
  expect(target("group:home:page:p1")).toBe("/app/g/home?page=p1");
  expect(target("link:team-tools")).toBe("/app/x/team-tools");
  expect(target("calendar")).toBe("/app/calendar");
  for (const open of [
    "https://example.test",
    "link:../admin",
    "group:work:message:id?next=x",
    "link:%2fapp",
    "message:..",
    "group:home:page:123:next",
    "group:home:settings:models",
    "settings:foo:bar",
  ])
    expect(target(open)).toBe("/app/primary");
});
