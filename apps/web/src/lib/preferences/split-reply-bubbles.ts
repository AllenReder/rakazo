import { splitReplyBubblesPreference } from "@rakazo/chat-ui/reply-bubbles";
import { createStoredPreference } from "./stored-preference";

export const splitReplyBubbles = createStoredPreference(splitReplyBubblesPreference);

// The desktop menu bar chat follows this setting. A page's own writes raise no storage event.
splitReplyBubbles.subscribe(() => window.dispatchEvent(new Event("rakazo:split-replies")));
