// SPIKE (browser-spike-ego): run by `ego-browser nodejs` next to ego lite, which opens no debugging port.
// It joins the agent's task space (FOLLOW, by name), pushes its tabs and the watched tab's screencast to the
// hub, and replays the panel's input with page.cdp(). `ego-browser nodejs` passes no environment, so the
// launcher replaces __HUB__ and __FOLLOW__ before piping this file in.
const HUB = "__HUB__";
const FOLLOW = "__FOLLOW__";
const KEY_CODES = { Enter: 13, Backspace: 8, Tab: 9, Escape: 27, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Delete: 46, " ": 32 };

function cdpInput(input) {
  if (input.kind === "mouse") return ["Input.dispatchMouseEvent", { type: input.type, x: input.x, y: input.y, button: input.button, buttons: input.type === "mousePressed" ? 1 : 0, clickCount: input.clickCount }];
  if (input.kind === "wheel") return ["Input.dispatchMouseEvent", { type: "mouseWheel", x: input.x, y: input.y, deltaX: input.deltaX, deltaY: input.deltaY }];
  const vk = KEY_CODES[input.key] ?? (input.key.length === 1 ? input.key.toUpperCase().charCodeAt(0) : 0);
  const text = input.type === "keyDown" ? input.text : "";
  return ["Input.dispatchKeyEvent", { type: input.type === "keyDown" && text === "" ? "rawKeyDown" : input.type, key: input.key, code: input.code, text, unmodifiedText: text, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers: input.modifiers }];
}

const pause = (ms) => new Promise((done) => setTimeout(done, ms));
let task = null;
while (task === null) {
  const found = (await listTaskSpaces()).filter((space) => space.name === FOLLOW).at(-1);
  if (found) task = await taskSpace(found.id);
  else await pause(1000);
}
console.log("following space", task.spaceId);

const hub = new WebSocket(HUB);
await new Promise((done, fail) => { hub.onopen = done; hub.onerror = fail; });
const send = (message) => hub.readyState === WebSocket.OPEN && hub.send(JSON.stringify(message));
send({ type: "hello", kind: "ego", name: FOLLOW });

let watched = null;
let stopped = false;
hub.onclose = () => { stopped = true; };
hub.onmessage = async (event) => {
  const message = JSON.parse(String(event.data));
  try {
    if (message.type === "watch") {
      if (watched) await watched.page.cdp("Page.stopScreencast").catch(() => {});
      const tab = (await task.tabs()).find((entry) => entry.targetId === message.tab);
      if (!tab?.label) return;
      watched = { id: tab.targetId, page: task.page(tab.label) };
      await watched.page.events();
      await watched.page.cdp("Page.startScreencast", { format: "jpeg", quality: 60, maxWidth: message.maxWidth, maxHeight: 2000, everyNthFrame: 1 });
    } else if (message.type === "input" && watched) {
      const [method, params] = cdpInput(message.input);
      await watched.page.cdp(method, params);
    } else if (message.type === "control") {
      send({ type: "control", held: message.held, note: null });
    }
  } catch (error) {
    console.log("relay error", error.code ?? "", String(error.message).slice(0, 200));
  }
};

let lastTabs = 0;
while (!stopped) {
  if (Date.now() - lastTabs > 1500) {
    lastTabs = Date.now();
    const tabs = await task.tabs().catch(() => []);
    send({ type: "tabs", tabs: tabs.filter((tab) => tab.label).map((tab) => ({ id: tab.targetId, title: tab.title, url: tab.url, owner: FOLLOW })) });
  }
  if (watched) {
    const current = watched;
    for (const event of await current.page.events().catch(() => [])) {
      if ((event.method ?? event.name) !== "Page.screencastFrame") continue;
      const { data, sessionId, metadata } = event.params ?? event.data;
      current.page.cdp("Page.screencastFrameAck", { sessionId }).catch(() => {});
      send({ type: "frame", tab: current.id, data, at: metadata.timestamp * 1000, width: metadata.deviceWidth, height: metadata.deviceHeight });
    }
  }
  await pause(10);
}
