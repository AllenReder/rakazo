import { createContext } from "react";

export type TelegramChat = { botId: string; clientId: string };
export const TelegramChatContext = createContext<TelegramChat | null>(null);
