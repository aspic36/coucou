// Chat view — DOM port of PromptView / ChatBubble / TypingDotsView /
// ModelPickerView from IslandViewContent.swift.
//
// Answers are rendered as Markdown (markdown.ts). A local model streams its
// answer: Rust sends `chat-delta` events with the text visible so far. The
// model name above the text field opens the picker: provider chips, then the
// models of the chosen provider, asked for only once it is picked.

import { h, svg, clear } from "./dom";
import { ICONS } from "./icons";
import { renderMarkdown } from "./markdown";
import { Bridge, onEvent, type ChatContext, type ModelInfo } from "../core/bridge";
import { History } from "../core/history";
import {
  activeModel, pickModel, providerDef, visibleProviders, withModel, type ProviderDef,
} from "../core/providers";
import { Sound } from "../core/sound";
import { State, type ChatAction, type ChatMessage } from "../core/state";
import { ISLAND } from "../island/island";
import type { ViewHost } from "./views";
import { N_, t, tl } from "../i18n/i18n";

const STRINGS = {
  placeholderFirst: N_("Ask me anything…"),
  placeholderNext: N_("Continue…"),
  send: N_("Send"),
  sending: N_("Sending…"),
  switchModel: N_("Switch provider or model"),
  noModel: N_("Choose a model"),
  loading: N_("Loading models…"),
  noKey: N_("No API key — add it in Settings."),
  openSettings: N_("Open Settings"),
};

let nextId = 1;

function bubble(message: ChatMessage): HTMLElement {
  if (message.role === "user") {
    return h(
      "div",
      { class: "chat-row user" },
      h("div", { class: "bubble", text: message.content }),
    );
  }
  const reply = h("div", { class: "reply" });
  renderMarkdown(reply, message.content);
  return h("div", { class: "chat-row" }, reply);
}

function typingDots(): HTMLElement {
  return h(
    "div",
    { class: "chat-row" },
    h("div", { class: "typing" }, h("i"), h("i"), h("i")),
  );
}

/** The coloured chip showing what the question is about (a dropped file). */
function contextChip(label: string): HTMLElement {
  const chip = h("div", { class: "chip" }, h("i", { class: "chip-dot" }), h("span", { text: label }));
  requestAnimationFrame(() => chip.classList.add("settled"));
  return chip;
}

function saveSettings() {
  void Bridge.saveSettings(State.settings);
}

// ── Model picker ──────────────────────────────────────────────────────────────

interface Picker {
  el: HTMLElement;
  open(): void;
  close(): void;
  readonly isOpen: boolean;
}

/** Provider chips, then the chosen provider's models — ModelPickerView. */
function buildPicker(onChange: () => void): Picker {
  const chips = h("div", { class: "picker-chips" });
  const list = h("div", { class: "picker-list" });
  const el = h("div", { class: "picker" }, chips, h("div", { class: "picker-rule" }), list);

  /** Models already asked for, by provider; a model server is asked again each time. */
  const cache = new Map<string, ModelInfo[]>();
  let isOpen = false;
  let request = 0;

  function drawChips() {
    clear(chips);
    for (const p of visibleProviders(State.settings)) {
      const on = p.id === State.settings.chatProvider;
      const chip = h(
        "button",
        { class: on ? "picker-chip on" : "picker-chip", style: `--accent:${p.accent}` },
        h("i", { class: "picker-dot" }),
        h("span", { text: t(p.name) }),
      );
      chip.addEventListener("click", () => {
        if (p.id === State.settings.chatProvider) return;
        State.settings = { ...State.settings, chatProvider: p.id };
        saveSettings();
        Sound.play("pop");
        drawChips();
        void loadModels();
        onChange();
      });
      chips.append(chip);
    }
  }

  function status(text: string, withSettings = false) {
    clear(list);
    const line = h("div", { class: "picker-status", text });
    if (withSettings) {
      line.append(
        h("button", {
          class: "picker-link",
          text: tl(STRINGS.openSettings),
          onclick: () => void Bridge.openSettingsWindow(),
        }),
      );
    }
    list.append(line);
  }

  function drawModels(p: ProviderDef, models: ModelInfo[]) {
    clear(list);
    const current = activeModel(State.settings);
    for (const m of models) {
      const on = m.id === current;
      const row = h(
        "button",
        { class: on ? "picker-model on" : "picker-model", style: `--accent:${p.accent}`, title: m.id },
        h("span", { class: "picker-model-name", text: m.label }),
        on ? svg(ICONS.check, 11, { stroke: 2.2 }) : null,
      );
      row.addEventListener("click", () => {
        State.settings = withModel(State.settings, p.id, m.id);
        saveSettings();
        Sound.play("blip");
        close();
      });
      list.append(row);
    }
    list.querySelector(".picker-model.on")?.scrollIntoView({ block: "nearest" });
  }

  async function loadModels() {
    const p = providerDef(State.settings.chatProvider);
    const ticket = ++request;
    const cached = p.urlField ? undefined : cache.get(p.id);
    if (cached) {
      drawModels(p, cached);
      return;
    }
    // Nothing is asked of a provider that has no key yet.
    if (p.key && !(await Bridge.secretPresent(p.key))) {
      if (ticket === request) status(t(STRINGS.noKey), true);
      return;
    }
    if (ticket !== request) return;
    status(t(STRINGS.loading));
    try {
      const models = await Bridge.chatModels(p.id);
      if (ticket !== request) return;
      if (!p.urlField) cache.set(p.id, models);
      const keep = pickModel(p, models.map((m) => m.id), activeModel(State.settings));
      if (keep && keep !== activeModel(State.settings)) {
        State.settings = withModel(State.settings, p.id, keep);
        saveSettings();
        onChange();
      }
      drawModels(p, models);
    } catch (err) {
      if (ticket === request) status(String(err).replace(/^Error:\s*/, ""), Boolean(p.key));
    }
  }

  function open() {
    isOpen = true;
    el.classList.add("on");
    drawChips();
    onChange();
    void loadModels();
  }

  function close() {
    isOpen = false;
    request++;
    el.classList.remove("on");
    onChange();
  }

  return {
    el,
    open,
    close,
    get isOpen() {
      return isOpen;
    },
  };
}

// ── View ──────────────────────────────────────────────────────────────────────

export function buildPrompt(onHeightChange: () => void): ViewHost {
  const chipRow = h("div", { class: "chip-row" });
  const log = h("div", { class: "chat-log" });
  const input = h("input", {
    type: "text",
    class: "chat-input",
    placeholder: t(STRINGS.placeholderFirst),
    spellcheck: "false",
  }) as HTMLInputElement;
  const screen = h(
    "button",
    { class: "screen-btn", title: tl("Ask about screen") },
    svg(ICONS.screen, 14, { stroke: 1.7 }),
  );
  const send = h("button", { class: "send-btn", title: tl(STRINGS.send) }, svg(ICONS.arrowUp, 11));
  // Direct demo trigger: no chat model involved, the local OpenCode demo
  // agent pilots Firefox while the island stays silent (demo-mode events).
  const demoBtn = h(
    "button",
    { class: "screen-btn", title: tl("Direct browser demo") },
    svg(ICONS.play, 12),
  );
  const bar = h("div", { class: "chat-bar" }, demoBtn, screen, input, send);

  const demoPanel = h("div", { class: "demo-panel" });
  const demoProject = h("input", {
    type: "text",
    class: "demo-field",
    placeholder: tl("Project (~/Ixoria Labs/ixoschool)"),
    spellcheck: "false",
  }) as HTMLInputElement;
  const demoMission = h("input", {
    type: "text",
    class: "demo-field",
    placeholder: tl("Mission: journey to demonstrate…"),
    spellcheck: "false",
  }) as HTMLInputElement;
  const demoModel = h(
    "select",
    { class: "demo-field demo-select" },
    h("option", { value: "opencode/big-pickle", text: "big-pickle" }),
    h("option", { value: "opencode/nemotron-3.5-lightning-free", text: "nemotron-3.5-lightning (rapide)" }),
    h("option", { value: "opencode/deepseek-v4.1-flash-free", text: "deepseek-v4.1-flash-free" }),
    h("option", { value: "opencode/mimo-v2.6-flash-free", text: "mimo-v2.6-flash-free" }),
    h("option", { value: "opencode/muse-ember-1.1-free", text: "muse-ember-1.1-free" }),
  ) as HTMLSelectElement;
  const demoLaunch = h("button", { class: "btn primary" }, tl("Launch demo"));
  const demoStatus = h("div", { class: "demo-status" });
  demoPanel.append(
    demoProject,
    demoMission,
    demoModel,
    h("div", { class: "demo-panel-row" }, demoLaunch, demoStatus),
  );

  const modelDot = h("i", { class: "model-dot" });
  const modelName = h("span", { class: "model-name" });
  const modelBtn = h(
    "button",
    { class: "model-btn", title: tl(STRINGS.switchModel) },
    modelDot,
    modelName,
    svg(ICONS.chevronUpDown, 9, { stroke: 2 }),
  );
  const modelRow = h("div", { class: "model-row" }, modelBtn);

  const body = h("div", { class: "chat-body" });
  const picker = buildPicker(() => {
    body.classList.toggle("picking", picker.isOpen);
    drawModelButton();
  });
  body.append(chipRow, log, demoPanel, picker.el, modelRow, bar);

  const el = h("div", { class: "view" }, h("div", { class: "card wash chat-card" }, body));
  (el.querySelector(".card") as HTMLElement).style.setProperty("--wash", "rgba(99,102,241,0.5)");

  let sending = false;
  let capturing = false;
  let renderedKey = "";
  let lastActionId = "";
  let actionBusy = false;
  let actionError = "";
  // A local model answers token by token: where its text so far is shown.
  let live: HTMLElement | null = null;

  function drawModelButton() {
    const p = providerDef(State.settings.chatProvider);
    modelDot.style.background = p.accent;
    modelName.textContent = activeModel(State.settings) || t(STRINGS.noModel);
    modelBtn.classList.toggle("open", picker.isOpen);
    modelBtn.disabled = sending || capturing;
    screen.disabled = sending || capturing;
  }

  /** A prepared WhatsApp or Mail message: nothing leaves until this button. */
  function actionCard(action: ChatAction): HTMLElement {
    const status = h("div", { class: "chat-action-status" });
    if (actionError) {
      status.textContent = actionError;
      status.classList.add("error");
    }
    const cancelBtn = h("button", { class: "btn secondary" }, tl("Cancel"));
    const sendBtn = h("button", { class: "btn primary" }, tl(STRINGS.send));
    const setBusy = (busy: boolean) => {
      actionBusy = busy;
      cancelBtn.disabled = busy;
      sendBtn.disabled = busy;
    };

    sendBtn.addEventListener("click", async () => {
      if (actionBusy) return;
      setBusy(true);
      actionError = "";
      status.classList.remove("error");
      status.textContent = t(STRINGS.sending);
      try {
        await Bridge.chatActionConfirm(action.id);
        status.textContent = "✓";
        Sound.play("finish");
        window.setTimeout(() => {
          State.endChatAction(action.id);
          ISLAND?.setPinned(State.isPinned);
        }, 700);
      } catch (err) {
        actionBusy = false;
        actionError = String(err).replace(/^Error:\s*/, "");
        cancelBtn.disabled = false;
        sendBtn.disabled = false;
        status.textContent = actionError;
        status.classList.add("error");
        Sound.play("error");
      }
    });

    cancelBtn.addEventListener("click", async () => {
      if (actionBusy) return;
      setBusy(true);
      try {
        await Bridge.chatActionCancel(action.id);
        State.endChatAction(action.id);
        ISLAND?.setPinned(State.isPinned);
        Sound.play("pop");
      } catch (err) {
        setBusy(false);
        actionError = String(err).replace(/^Error:\s*/, "");
        status.textContent = actionError;
        status.classList.add("error");
        Sound.play("error");
      }
    });

    return h(
      "div",
      { class: "chat-action" },
      h(
        "div",
        { class: "chat-action-head" },
        h("span", {
          class: "chat-action-kind",
          text: action.kind === "whatsapp" ? "WhatsApp" : action.kind === "facebook" ? "Facebook" : "Mail",
        }),
        h("span", { class: "chat-action-to" }, tl("To"), ` ${action.to}`),
      ),
      action.subject
        ? h("div", { class: "chat-action-subject" }, tl("Subject"), ` ${action.subject}`)
        : null,
      h("div", { class: "chat-action-body", text: action.body }),
      h("div", { class: "chat-action-note" }, tl("Review the content below before confirming.")),
      h("div", { class: "chat-action-buttons" }, cancelBtn, sendBtn),
      status,
    );
  }

  modelBtn.addEventListener("click", () => {
    if (sending) return;
    if (picker.isOpen) picker.close();
    else picker.open();
  });

  void onEvent<string>("chat-delta", (text) => {
    if (!sending || !text) return; // nothing visible yet: the dots stay
    if (!live) {
      live = h("div", { class: "reply" });
      log.querySelector(".typing")?.parentElement?.remove();
      log.append(h("div", { class: "chat-row" }, live));
    }
    renderMarkdown(live, text);
    log.scrollTop = log.scrollHeight;
  });

  async function submit() {
    const query = input.value.trim();
    if (!query || sending) return;
    if (picker.isOpen) picker.close();
    input.value = "";
    sending = true;
    drawModelButton();
    Sound.play("send");

    State.chatHistory.push({ id: nextId++, role: "user", content: query });
    State.stateOverride = "thinking";
    State.notify();
    onHeightChange();

    const file = State.droppedFile;
    const shot = State.screenFile;
    const context: ChatContext | null = shot
      ? { kind: "screen", name: shot.name, path: shot.path }
      : State.chatHistory.length === 1 && file
        ? { kind: "file", name: file.name, path: file.path }
        : null;

    try {
      const reply = await Bridge.chatSend(query, context);
      State.chatHistory.push({ id: nextId++, role: "assistant", content: reply.text });
      History.record(State.chatHistory);
      State.stateOverride = null;
      Sound.play("finish");
      // He is glad the answer landed (island.ts keeps the one instance).
      ISLAND?.emote("happy");
    } catch (err) {
      History.record(State.chatHistory);
      State.stateOverride = null;
      State.noteMessage = String(err).replace(/^Error:\s*/, "");
      State.view = "note";
      Sound.play("error");
    } finally {
      sending = false;
      State.screenFile = null;
      live = null;
      renderedKey = ""; // the finished answer replaces the streamed one
      drawModelButton();
      State.notify();
      onHeightChange();
      input.focus();
    }
  }

  async function askScreen() {
    if (sending || capturing) return;
    capturing = true;
    screen.disabled = true;
    try {
      State.screenFile = await Bridge.captureScreen();
      State.notify();
      if (!input.value.trim()) input.value = t("What's on my screen?");
      input.focus();
      void submit();
    } catch (error) {
      State.noteMessage = String(error).replace(/^Error:\s*/, "");
      State.view = "note";
      State.notify();
      Sound.play("error");
    } finally {
      capturing = false;
      screen.disabled = sending;
    }
  }

  let demoRunning = false;

  async function runDemo() {
    if (demoRunning || sending) return;
    const project = demoProject.value.trim();
    const mission = demoMission.value.trim();
    if (!project || !mission) {
      demoStatus.textContent = t("Project and mission required.");
      demoStatus.classList.add("error");
      return;
    }
    demoRunning = true;
    demoLaunch.disabled = true;
    demoProject.disabled = true;
    demoMission.disabled = true;
    demoModel.disabled = true;
    demoStatus.classList.remove("error");
    demoStatus.textContent = t("Demo running — watch Firefox…");
    State.chatHistory.push({
      id: nextId++,
      role: "user",
      content: `Démo directe — ${mission} (${project})`,
    });
    State.stateOverride = "thinking";
    State.notify();
    onHeightChange();
    try {
      const report = await Bridge.demoRun(project, mission, demoModel.value);
      State.chatHistory.push({ id: nextId++, role: "assistant", content: report });
      History.record(State.chatHistory);
      Sound.play("finish");
      ISLAND?.emote("happy");
      demoPanel.classList.remove("on");
      demoStatus.textContent = "";
    } catch (err) {
      State.noteMessage = String(err).replace(/^Error:\s*/, "");
      State.view = "note";
      Sound.play("error");
    } finally {
      demoRunning = false;
      demoLaunch.disabled = false;
      demoProject.disabled = false;
      demoMission.disabled = false;
      demoModel.disabled = false;
      State.stateOverride = null;
      ISLAND?.reveal();
      State.notify();
      onHeightChange();
    }
  }

  demoBtn.addEventListener("click", () => {
    demoPanel.classList.toggle("on");
    if (demoPanel.classList.contains("on")) demoProject.focus();
  });
  demoLaunch.addEventListener("click", () => void runDemo());
  for (const field of [demoProject, demoMission]) {
    field.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        void runDemo();
      }
      e.stopPropagation(); // island keys must not steal the fields
    });
  }

  screen.addEventListener("click", () => void askScreen());
  send.addEventListener("click", () => void submit());
  input.addEventListener("keydown", (e) => {
    const key = (e as KeyboardEvent).key;
    if (key === "Enter") {
      e.preventDefault();
      void submit();
    } else if (key === "Escape" && picker.isOpen) {
      e.preventDefault();
      picker.close();
    }
    e.stopPropagation(); // Escape closes the island, not the chat
  });

  return {
    el,
    sync() {
      const file = State.droppedFile;
      const shot = State.screenFile;
      const wantChip = shot ? t("Screen") : file?.name ?? "";
      if (chipRow.dataset.label !== wantChip) {
        chipRow.dataset.label = wantChip;
        clear(chipRow);
        if (wantChip) chipRow.append(contextChip(wantChip));
      }

      const thinking = State.stateOverride === "thinking";
      const count = State.chatHistory.length + (thinking ? 0.5 : 0);
      const action = State.chatAction;
      const actionId = action?.id ?? "";
      if (actionId !== lastActionId) {
        lastActionId = actionId;
        actionBusy = false;
        actionError = "";
      }
      const key = `${count}|${actionId}`;
      if (key !== renderedKey && !live) {
        renderedKey = key;
        clear(log);
        for (const m of State.chatHistory) log.append(bubble(m));
        if (action) log.append(actionCard(action));
        if (thinking) log.append(typingDots());
        log.scrollTop = log.scrollHeight;
      }

      if (State.demoPanelOpen) {
        State.demoPanelOpen = false;
        demoPanel.classList.add("on");
        demoProject.focus();
      }
      // Leaving the chat folds the picker (and the demo panel) away.
      if (State.view !== "prompt") {
        if (picker.isOpen) picker.close();
        demoPanel.classList.remove("on");
      }
      drawModelButton();

      input.placeholder = t(State.chatHistory.length === 0 ? STRINGS.placeholderFirst : STRINGS.placeholderNext);
      input.disabled = sending;
    },
    focus() {
      input.focus();
      input.select();
    },
  };
}
