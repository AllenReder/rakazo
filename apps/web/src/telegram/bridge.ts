import { applyResolvedAppearance, uiAppearancePreference } from "../lib/preferences/ui-appearance";
import { post } from "./native";
import "./telegram.css";

type Receive = (event: string, params?: Record<string, unknown>) => void;
type Native = Window & {
  Telegram?: { WebView?: { receiveEvent: Receive } };
  TelegramGameProxy?: { receiveEvent: Receive };
  TelegramGameProxy_receiveEvent?: Receive;
};
const host = window as Native;

function applyTheme(theme: unknown) {
  if (
    !theme ||
    typeof theme !== "object" ||
    !("bg_color" in theme) ||
    uiAppearancePreference.get() !== "system"
  )
    return;
  const color = theme.bg_color;
  if (typeof color !== "string" || !/^#[0-9a-f]{6}$/i.test(color)) return;
  const number = Number.parseInt(color.slice(1), 16);
  const brightness =
    (number >> 16) * 0.299 + ((number >> 8) & 255) * 0.587 + (number & 255) * 0.114;
  applyResolvedAppearance(brightness < 128 ? "dark" : "light");
}

export function telegramBridge() {
  if (!document.documentElement.dataset.telegram) return;
  const root = document.documentElement;
  const viewport = window.visualViewport;
  if (viewport) {
    const fitKeyboard = () => {
      if (viewport.scale !== 1 || viewport.height < 120) return;
      root.style.setProperty("--tg-visual-height", `${viewport.height}px`);
      root.style.setProperty("--tg-visual-top", `${Math.max(0, viewport.offsetTop)}px`);
    };
    fitKeyboard();
    viewport.addEventListener("resize", fitKeyboard);
    viewport.addEventListener("scroll", fitKeyboard);
  }
  // A closing warning belongs to unfinished edits, including form fields in a sheet.
  const edits = new Set<HTMLElement>();
  let confirming = false;
  const updateClosing = () => {
    for (const node of edits) {
      if (
        !node.isConnected ||
        (node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement
          ? !node.value
          : !node.textContent?.trim())
      )
        edits.delete(node);
    }
    const pending = edits.size > 0;
    if (pending !== confirming)
      post("web_app_setup_closing_behavior", { need_confirmation: pending });
    confirming = pending;
  };
  document.addEventListener("input", (event) => {
    const node = event.target;
    if (!(node instanceof HTMLElement)) return;
    if (
      node.isContentEditable ||
      node instanceof HTMLTextAreaElement ||
      (node instanceof HTMLInputElement && ["text", "email", "password", "url"].includes(node.type))
    )
      edits.add(node);
    updateClosing();
  });
  const refresh = () => {
    if (edits.size) requestAnimationFrame(updateClosing);
  };
  document.addEventListener("click", refresh, true);
  document.addEventListener("keyup", refresh, true);
  document.addEventListener("submit", refresh, true);
  const receive: Receive = (event, data = {}) => {
    if (event === "back_button_pressed") {
      const focused = document.activeElement;
      const overlay = document.querySelector(
        '[role="dialog"],[role="alertdialog"],[role="listbox"],[role="menu"]',
      );
      if (
        focused instanceof HTMLElement &&
        (focused.isContentEditable || focused.matches("input, textarea"))
      ) {
        focused.blur();
        return;
      }
      const panel = document.querySelector('aside[data-panel]:not([data-panel="closed"])');
      const drawer =
        matchMedia("(max-width: 767px)").matches &&
        document.querySelector('[data-space-switch="sidebar"]:not([inert])');
      const computer = document.querySelector("[data-computer-close]");
      if (overlay || panel || drawer || computer) {
        const escapeKey = new KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true,
        });
        (focused ?? document).dispatchEvent(escapeKey);
        refresh();
        if (overlay || drawer || computer || escapeKey.defaultPrevented) return;
        if (panel) {
          // Editors own their dismissal and any unsaved-change confirmation.
          panel.querySelector<HTMLButtonElement>("[data-panel-back]")?.click();
          return;
        }
      }
      // Launch options can remain in the URL after closing a drawer. They are
      // part of this same entry, so going back must not reload the document.
      const list = document.querySelector<HTMLButtonElement>("[data-artifact-back]");
      if (history.state?.idx > 0) history.back();
      else if (list?.getClientRects().length) list.click();
      else post("web_app_close");
    }
    if (event === "theme_changed") applyTheme(data.theme_params);
    if (event === "safe_area_changed" || event === "content_safe_area_changed") {
      for (const side of ["top", "bottom", "left", "right"]) {
        const value = data[side];
        if (typeof value === "number" && Number.isFinite(value))
          root.style.setProperty(
            `--tg-${event === "safe_area_changed" ? "safe" : "content"}-${side}`,
            `${Math.max(0, Math.min(value, 160))}px`,
          );
      }
    }
    if (event === "viewport_changed" && typeof data.height === "number" && data.height > 120) {
      root.style.setProperty("--tg-height", `${data.height}px`);
    }
    if (event === "activated") window.dispatchEvent(new Event("focus"));
  };
  host.Telegram ??= {};
  host.Telegram.WebView = { receiveEvent: receive };
  host.TelegramGameProxy = { receiveEvent: receive };
  host.TelegramGameProxy_receiveEvent = receive;
  post("web_app_ready");
  post("web_app_expand");
  post("web_app_request_theme");
  post("web_app_request_viewport");
  post("web_app_request_safe_area");
  post("web_app_request_content_safe_area");
  post("web_app_set_header_color", { color_key: "bg_color" });
  post("web_app_setup_back_button", { is_visible: location.pathname !== "/telegram" });
}
