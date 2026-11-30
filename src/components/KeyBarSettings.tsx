import { FoldVertical, Hand, History, Keyboard, MessageSquareText, Move, Paperclip, TextQuote, Vibrate } from "lucide-react";

import "./KeyBarSettings.css";

import { chooseKeyBarLayout, DEFAULT_KEY_BAR_ITEMS, KEY_BAR_LEAN_ITEMS, keyBarItemId, keyBarItemLabel, keyBarLayoutOf, type KeyBarItem, type KeyBarLayout } from "../lib/keyBar.ts";
import { loadSettings, useSettings } from "../lib/settings.ts";
import { useT } from "../lib/i18n.ts";
import { useMediaQuery } from "../lib/useMediaQuery.ts";
import { KeyBarEditor } from "./KeyBarEditor.tsx";
import { SettingsBare, SettingsGroup, SettingsRow, Toggle } from "./SettingsControls.tsx";

function PhonePreview({ keyboard, bar }: { keyboard: boolean; bar: "keys" | "folded" }) {
  return (
    <span className="key-bar-phone" data-keyboard={keyboard ? "up" : "down"} data-bar={bar}>
      <span className="key-bar-phone-screen" />
      <span className="key-bar-phone-bar" />
      <span className="key-bar-phone-keyboard" />
    </span>
  );
}

const LAYOUT_PREVIEW_CAPS = 12;

/** a layout's keys as tiny caps, the way the bar draws them */
function LayoutPreview({ items }: { items: readonly KeyBarItem[] }) {
  return (
    <span className="key-bar-layout-preview" aria-hidden="true">
      {items.slice(0, LAYOUT_PREVIEW_CAPS).map((item) => (
        <span className="key-bar-layout-cap" key={keyBarItemId(item)}>
          {item.type === "panel" ? item.panel === "arrows" ? <Move /> : item.panel === "replies" ? <TextQuote /> : <History /> : keyBarItemLabel(item)}
        </span>
      ))}
      {items.length > LAYOUT_PREVIEW_CAPS && <span className="key-bar-layout-cap">…</span>}
    </span>
  );
}

/** Settings → Terminal's key bar layouts: Lean, All keys, or the custom bar the editor holds */
export function KeyBarLayouts({ onEdit }: { onEdit: () => void }) {
  const t = useT();
  const { settings, update } = useSettings();
  const current = keyBarLayoutOf(settings.keyBarItems);
  const customItems = current === "custom" ? settings.keyBarItems : settings.keyBarCustomItems;
  const choose = (layout: KeyBarLayout): void => {
    if (layout === "custom" && customItems === null) {
      onEdit();
      return;
    }
    // from what is stored now: another tab may have saved a custom bar since this one rendered
    const stored = loadSettings();
    if (layout !== keyBarLayoutOf(stored.keyBarItems)) update(chooseKeyBarLayout(layout, stored.keyBarItems, stored.keyBarCustomItems));
  };
  const layouts: { value: KeyBarLayout; name: string; items: readonly KeyBarItem[] | null }[] = [
    { value: "lean", name: t("Lean|key bar layout"), items: KEY_BAR_LEAN_ITEMS },
    { value: "full", name: t("All keys|key bar layout"), items: DEFAULT_KEY_BAR_ITEMS },
    { value: "custom", name: t("Custom|key bar layout"), items: customItems },
  ];
  return (
    <div className="key-bar-layouts" role="group" aria-label={t("Key bar layout")}>
      {layouts.map((layout) => (
        <button type="button" className="key-bar-layout" key={layout.value} aria-pressed={current === layout.value} onClick={() => choose(layout.value)}>
          <span className="key-bar-layout-name">{layout.name}</span>
          {layout.items === null ? <span className="key-bar-layout-hint">{t("Edit key bar")}</span> : <LayoutPreview items={layout.items} />}
        </button>
      ))}
    </div>
  );
}

export function KeyBarToggles() {
  const t = useT();
  const { settings, update } = useSettings();
  const touch = useMediaQuery("(pointer: coarse)");
  if (!touch) return null;
  // iOS has no vibration for a web page: the row is offered where it can work
  const vibrates = typeof navigator.vibrate === "function";
  return (
    <SettingsBare.Provider value={true}>
      <SettingsGroup>
        <SettingsRow label={t("Don't open the keyboard when tapping the terminal")} description={t("On this device, a tap on the terminal no longer brings up the keyboard; the key bar's keyboard key shows and hides it.")} icon={Keyboard} preview={<PhonePreview keyboard={!settings.terminalKeyboardOnRequest} bar="keys" />} reset={["terminalKeyboardOnRequest"]} keywords={t("Keyboard only from the key bar")}>
          <Toggle label={t("Don't open the keyboard when tapping the terminal")} checked={settings.terminalKeyboardOnRequest} onChange={(terminalKeyboardOnRequest) => update({ terminalKeyboardOnRequest })} />
        </SettingsRow>
        <SettingsRow label={t("Hide the key bar in the input line")} description={t("On this device, with Input line chosen, the key bar stays folded under the line until its Terminal keys button opens it.")} icon={FoldVertical} preview={<PhonePreview keyboard bar={settings.terminalFoldKeyBar ? "folded" : "keys"} />} reset={["terminalFoldKeyBar"]} keywords={t("Fold the key bar")}>
          <Toggle label={t("Hide the key bar in the input line")} checked={settings.terminalFoldKeyBar} onChange={(terminalFoldKeyBar) => update({ terminalFoldKeyBar })} />
        </SettingsRow>
        <SettingsRow label={t("Attach files button")} description={t("Adds a button that picks files on this device, uploads them to the PC and puts their paths in the terminal. It sits in the input line, or in the key bar while you type directly.")} icon={Paperclip} reset={["terminalAttachButton"]}>
          <Toggle label={t("Attach files button")} checked={settings.terminalAttachButton} onChange={(terminalAttachButton) => update({ terminalAttachButton })} />
        </SettingsRow>
        <SettingsRow label={t("Keys over the keyboard in Chat")} description={t("While you type in Chat, a row of Esc, Tab, arrows and Enter sits over the keyboard, to pick from an agent's menu or stop it without going to the terminal.")} icon={MessageSquareText} reset={["chatKeyRow"]}>
          <Toggle label={t("Keys over the keyboard in Chat")} checked={settings.chatKeyRow} onChange={(chatKeyRow) => update({ chatKeyRow })} />
        </SettingsRow>
        <SettingsRow label={t("Double-tap the terminal to paste")} description={t("Two quick taps anywhere on the terminal paste, like the key bar's Paste key.")} icon={Hand} reset={["terminalDoubleTapPaste"]}>
          <Toggle label={t("Double-tap the terminal to paste")} checked={settings.terminalDoubleTapPaste} onChange={(terminalDoubleTapPaste) => update({ terminalDoubleTapPaste })} />
        </SettingsRow>
        {vibrates && <SettingsRow label={t("Vibrate on key press")} description={t("A short buzz on each key bar key.")} icon={Vibrate} reset={["keyBarHaptics"]}>
          <Toggle label={t("Vibrate on key press")} checked={settings.keyBarHaptics} onChange={(keyBarHaptics) => update({ keyBarHaptics })} />
        </SettingsRow>}
      </SettingsGroup>
    </SettingsBare.Provider>
  );
}

export function KeyBarSettings() {
  return <KeyBarEditor><KeyBarToggles /></KeyBarEditor>;
}
