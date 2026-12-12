// The command palette: Ctrl+K, type a few letters, Enter. It can go anywhere in
// the island, start the timer, launch an app by name, or search the web.

import { clear, h, svg } from "./dom";
import { ICONS } from "./icons";
import { Bridge } from "../core/bridge";
import { History } from "../core/history";
import { State } from "../core/state";
import { Timer } from "../core/timer";
import { t, tl } from "../i18n/i18n";
import type { ViewActions, ViewHost } from "./views";

interface Item {
  label: string;
  hint?: string;
  icon: string;
  /** Draw the path as a stroke (open glyphs like the arrows and the chevron). */
  stroke?: number;
  run: () => void;
}

export function buildPalette(actions: ViewActions): ViewHost {
  const input = h("input", {
    class: "palette-input",
    type: "text",
    placeholder: tl("Type a command…"),
    autocomplete: "off",
    spellcheck: "false",
  }) as HTMLInputElement;
  const list = h("div", { class: "palette-list" });

  let items: Item[] = [];
  let selected = 0;

  const el = h(
    "div",
    { class: "view palette" },
    h(
      "div",
      { class: "card palette-card" },
      h("div", { class: "palette-search" }, svg(ICONS.search, 13), input),
      list,
    ),
  );

  function baseItems(): Item[] {
    return [
      { label: t("Today"), icon: ICONS.calendar, run: () => actions.setView("today") },
      { label: t("Tasks"), icon: ICONS.check, stroke: 2, run: () => actions.setView("tasks") },
      { label: t("History"), icon: ICONS.history, run: () => actions.setView("history") },
      { label: t("Start a new chat"), icon: ICONS.plus, run: () => void newChat() },
      {
        label: t("Direct browser demo"),
        icon: ICONS.play,
        run: () => {
          State.demoPanelOpen = true;
          actions.setView("prompt");
        },
      },
      {
        label: `${t("Focus")} 25 min`,
        hint: "25:00",
        icon: ICONS.timer,
        run: () => {
          Timer.start(25, "focus");
          actions.collapse();
        },
      },
      {
        label: `${t("Break")} 5 min`,
        hint: "05:00",
        icon: ICONS.timer,
        run: () => {
          Timer.start(5, "break");
          actions.collapse();
        },
      },
      {
        label: t("Stop the timer"),
        icon: ICONS.stop,
        run: () => {
          Timer.stop();
          actions.collapse();
        },
      },
      { label: t("Open Settings"), icon: ICONS.gear, run: () => void Bridge.openSettingsWindow() },
      { label: t("Settings"), icon: ICONS.gear, run: () => actions.setView("settings") },
      { label: t("Mute / unmute sounds"), icon: ICONS.speakerOn, run: () => actions.toggleSound() },
      {
        label: t("Reset position"),
        icon: ICONS.arrowClockwise,
        stroke: 1.7,
        run: () => {
          void Bridge.resetIslandPosition();
          actions.collapse();
        },
      },
      { label: t("Hide island"), icon: ICONS.chevronUp, stroke: 1.7, run: () => actions.collapse() },
    ];
  }

  async function newChat() {
    if (State.stateOverride === "thinking") return;
    await Bridge.chatReset();
    History.startNew();
    State.chatHistory = [];
    State.droppedFile = null;
    State.screenFile = null;
    State.promptContext = null;
    actions.setView("prompt");
  }

  function dynamic(query: string): Item[] {
    const trimmed = query.trim();
    if (!trimmed) return [];
    return [
      {
        label: t("Open app “{name}”", { name: trimmed }),
        icon: ICONS.arrowUpRight,
        run: () => {
          void Bridge.launchApp(trimmed);
          actions.collapse();
        },
      },
      {
        label: t("Search the web for “{query}”", { query: trimmed }),
        icon: ICONS.search,
        run: () => {
          void Bridge.openUrl(`https://duckduckgo.com/?q=${encodeURIComponent(trimmed)}`);
          actions.collapse();
        },
      },
    ];
  }

  function choose() {
    const item = items[selected];
    if (!item) return;
    actions.blip();
    item.run();
  }

  function draw() {
    const query = input.value.trim().toLowerCase();
    const matches = baseItems().filter((item) => item.label.toLowerCase().includes(query));
    items = query && matches.length === 0 ? dynamic(input.value) : matches;
    selected = Math.min(selected, Math.max(0, items.length - 1));

    clear(list);
    if (items.length === 0) {
      list.append(h("div", { class: "today-empty", text: t("No command found.") }));
      return;
    }
    items.forEach((item, index) => {
      const row = h(
        "button",
        {
          class: index === selected ? "palette-row on" : "palette-row",
          onclick: () => {
            selected = index;
            choose();
          },
        },
        svg(item.icon, 12, item.stroke ? { stroke: item.stroke } : {}),
        h("span", { class: "palette-label", text: item.label }),
        item.hint ? h("span", { class: "palette-hint", text: item.hint }) : null,
      );
      row.addEventListener("mouseenter", () => {
        if (selected === index) return;
        selected = index;
        list.querySelectorAll(".palette-row").forEach((el, i) => {
          el.classList.toggle("on", i === index);
        });
      });
      list.append(row);
    });
  }

  input.addEventListener("input", () => {
    selected = 0;
    draw();
  });

  input.addEventListener("keydown", (event) => {
    const key = event.key;
    if (key === "ArrowDown") {
      event.preventDefault();
      selected = Math.min(items.length - 1, selected + 1);
      draw();
    } else if (key === "ArrowUp") {
      event.preventDefault();
      selected = Math.max(0, selected - 1);
      draw();
    } else if (key === "Enter") {
      event.preventDefault();
      choose();
    } else if (key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      actions.collapse();
    }
    event.stopPropagation();
  });

  return {
    el,
    sync() {
      draw();
    },
    focus() {
      input.value = "";
      selected = 0;
      draw();
      input.focus();
    },
  };
}
