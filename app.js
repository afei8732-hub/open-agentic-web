/**
 * Benchlight Repair Café — page controller.
 *
 * The page and the assistant are two faces of one site. Every button that reads
 * or changes bench data calls the same registered site action the agent calls,
 * so a click and a tool call cannot drift apart. The assistant is the portable
 * agent network running in this browser through runtime/agentic-runtime.js.
 */

import { AgenticRuntime, validateManifest, validateNetwork } from "./runtime/agentic-runtime.js";
import { registerBenchlightActions } from "./bench/actions.js";
import { createSessionState, formatTicket } from "./bench/engine.js";

const $ = (id) => document.getElementById(id);
const PROFILE_KEY = "benchlight.profile.v1";
const KEY_KEY = "benchlight.key.v1";

/* ------------------------------------------------------------------ *
 * Tiny DOM helpers. Dynamic text always goes through textContent.
 * ------------------------------------------------------------------ */
function h(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props || {})) {
    if (value === undefined || value === null || value === false) continue;
    if (key === "class") node.className = value;
    else if (key === "text") node.textContent = value;
    else if (key === "dataset") Object.assign(node.dataset, value);
    else if (key === "on") for (const [event, fn] of Object.entries(value)) node.addEventListener(event, fn);
    else if (key === "html") node.innerHTML = value; // only static, developer-authored SVG
    else if (value === true) node.setAttribute(key, "");
    else node.setAttribute(key, String(value));
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

/** Render the small bold subset the planner emits, without trusting HTML. */
function richText(text) {
  const fragment = document.createDocumentFragment();
  const parts = String(text).split("**");
  parts.forEach((part, index) => {
    if (!part) return;
    fragment.append(index % 2 === 1 ? h("strong", { text: part }) : document.createTextNode(part));
  });
  return fragment;
}

function setText(id, text, bad = false) {
  const node = $(id);
  if (!node) return;
  node.textContent = text || "";
  node.classList.toggle("bad", Boolean(bad));
}

function clear(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
  return node;
}

/* ------------------------------------------------------------------ *
 * Local profile. The API key is never part of this object and never
 * written to localStorage.
 * ------------------------------------------------------------------ */
function loadProfile() {
  const fallback = { name: "", region: "Estuary County", skill: "confident", router: "https://api.openai.com/v1", model: "gpt-4.1-mini" };
  try {
    return { ...fallback, ...(JSON.parse(localStorage.getItem(PROFILE_KEY) || "{}") || {}) };
  } catch {
    return fallback;
  }
}

const profile = loadProfile();
const state = createSessionState();
let apiKey = "";
try {
  apiKey = sessionStorage.getItem(KEY_KEY) || "";
} catch {
  apiKey = "";
}

const data = await fetch(new URL("./data/benchlight.data.json", location.href)).then((r) => r.json());
const manifestUrl = new URL("./agent-manifest.json", location.href).href;
let selectedGuide = null;
let selectedPlan = null;
let currentTicket = null;
let running = false;
let liveBubble = null;

/* ------------------------------------------------------------------ *
 * Dialogs used by the runtime. The page never lets an agent write or
 * contact another origin without one of these.
 * ------------------------------------------------------------------ */
function askConfirm(request) {
  const dialog = $("confirm-dialog");
  dialog.returnValue = "";
  $("confirm-text").textContent = `${request.description || "The assistant wants to make a change."}`;
  const facts = clear($("confirm-facts"));
  facts.append(
    h("dt", { text: "Action" }), h("dd", { text: request.action }),
    h("dt", { text: "Effect" }), h("dd", { text: request.effect }),
    h("dt", { text: "Destination" }), h("dd", { text: request.destination || location.origin }),
    h("dt", { text: "Arguments" }), h("dd", { text: JSON.stringify(request.args || {}) }),
  );
  dialog.showModal();
  return new Promise((resolve) => {
    dialog.addEventListener("close", () => resolve(dialog.returnValue === "allow"), { once: true });
  });
}

function askConsent(request) {
  const dialog = $("consent-dialog");
  dialog.returnValue = "";
  $("consent-text").textContent =
    `The assistant wants to load “${request.network}” from ${request.origin} and run it here, in your browser. ` +
    `The partner site is published as data only. It never receives your key.`;
  const allowed = request.allowed_fields || [];
  const withheld = (request.private_fields || []).filter((field) => !allowed.includes(field));
  const facts = clear($("consent-facts"));
  facts.append(
    h("dt", { text: "Origin" }), h("dd", { text: request.origin }),
    h("dt", { text: "May receive" }), h("dd", { text: allowed.join(", ") || "nothing" }),
    h("dt", { text: "Withheld" }), h("dd", { text: withheld.join(", ") || "no private fields on file" }),
  );
  dialog.showModal();
  return new Promise((resolve) => {
    dialog.addEventListener("close", () => {
      const allow = dialog.returnValue === "allow";
      resolve({ allow, remember: allow && $("consent-remember").checked });
    }, { once: true });
  });
}

/* ------------------------------------------------------------------ *
 * Runtime and site actions.
 * ------------------------------------------------------------------ */
const runtime = new AgenticRuntime({
  manifestUrl,
  networkName: "benchlight_repair_cafe",
  confirm: askConfirm,
  consent: askConsent,
  inference: { provider: "demo" },
});
runtime.privateContext = { visitor_name: profile.name || undefined, region: profile.region };

registerBenchlightActions(runtime, {
  data,
  state,
  onChange: () => {
    renderSchedule();
    renderTickets();
  },
  onTicket: (ticket) => showTicket(ticket),
});

/** Call one registered site action the same way the agent does. */
function callAction(name, args = {}) {
  const action = runtime.actions.get(name);
  if (!action) throw new Error(`No site action "${name}".`);
  return action.execute(args, { privateContext: runtime.privateContext, signal: null });
}

function applyInference() {
  if (apiKey) {
    runtime.setInference({ provider: "openai", baseUrl: profile.router, model: profile.model, apiKey });
    $("assistant-mode").textContent = `Your key · ${profile.model} at ${profile.router.replace(/^https?:\/\//, "")}`;
  } else {
    runtime.setInference({ provider: "demo", baseUrl: "", model: "", apiKey: "" });
    $("assistant-mode").textContent = "Guided planner · no key needed";
  }
}
applyInference();

/* ------------------------------------------------------------------ *
 * Triage form
 * ------------------------------------------------------------------ */
const samples = [
  "My kettle K-1200 stays cold and the switch clicks.",
  "The toaster won't heat and the lever sticks.",
  "A microwave that sparks when I run it.",
  "The blender jar leaks. Is the gasket in stock?",
  "The bike's front brake rubs on every turn.",
];

function renderSamples() {
  const host = clear($("samples"));
  for (const sample of samples.slice(0, 4)) {
    host.append(h("button", {
      type: "button",
      text: sample,
      on: { click: () => { $("fault-text").value = sample; $("fault-text").focus(); } },
    }));
  }
  const chatHost = clear($("chat-samples"));
  for (const sample of [
    "Show my tickets and the open bench slots.",
    "Is the blender gasket BLD-GASKET-2 in stock? Ask the Parts Co-op for a donor.",
    "My vacuum has weak suction. How long will it take?",
  ]) {
    chatHost.append(h("button", {
      type: "button",
      text: sample,
      on: { click: () => { $("chat-input").value = sample; $("chat-input").focus(); } },
    }));
  }
}

function badge(kind, label) {
  return h("span", { class: `badge ${kind}`, text: label });
}

function renderTriage(query, found, guide, plan) {
  const host = clear($("triage-result"));
  host.hidden = false;

  const head = h("div", { class: "card-head" },
    h("h3", { text: guide.title }),
    badge(guide.safety, guide.safety === "stop" ? "Stop · refer out" : guide.safety),
    badge("plain", `guide ${guide.id}`),
  );
  host.append(head);
  host.append(h("p", { class: "hint", text: `Matched from “${query}”. Scores are deterministic; no model is needed for this step.` }));

  if (guide.safety === "stop") {
    host.append(h("div", { class: "callout stop" },
      h("strong", { text: "This bench cannot take it. " }),
      guide.stop_reason || "This item is outside the volunteer bench's safe scope.",
    ));
    if (guide.professional_hint) {
      host.append(h("p", {}, h("strong", { text: "Referral: " }), guide.professional_hint));
    }
    if (plan?.referral) {
      host.append(h("p", {}, h("strong", { text: "Recycling route: " }), `${plan.referral.item} — ${plan.referral.where}`));
    }
    host.append(h("p", { class: "callout" },
      "No slot can be booked for this item. If it is a gas appliance, a microwave, or a swollen battery, keep it unplugged and use the referral."));
  } else {
    if (guide.safety_note) host.append(h("div", { class: "callout" }, h("strong", { text: "Safety first. " }), guide.safety_note));

    const stats = h("dl", { class: "result-grid" });
    const stat = (label, value) => stats.append(h("div", { class: "stat" }, h("dt", { text: label }), h("dd", { text: value })));
    stat("Bench time", `${plan.minutes} minutes`);
    stat("At skill", plan.skill_label);
    stat("Difficulty", `${guide.difficulty} / 5`);
    stat("Models on file", guide.models.map((m) => m.label).join(", ") || "generic");
    host.append(stats);

    host.append(h("p", { class: "section-label", text: "Parts to pull" }));
    const parts = h("div");
    for (const part of plan.parts) {
      parts.append(h("div", { class: "part-line" },
        h("span", {}, h("span", { class: "sku", text: part.sku }), ` · ${part.name}`),
        h("span", { class: plan.missing_parts.includes(part.sku) ? "out" : "" },
          plan.missing_parts.includes(part.sku) ? "out of stock" : `shelf ${part.shelf} · ${part.stock} in stock`),
      ));
    }
    host.append(parts);

    host.append(h("p", { class: "section-label", text: "Tools" }));
    host.append(h("ul", { class: "bullets" }, ...plan.tools.map((tool) => h("li", { text: tool }))));

    host.append(h("p", { class: "section-label", text: "Bench steps" }));
    host.append(h("ol", { class: "steps", start: "1" }, ...plan.steps.map((step) => h("li", { text: step }))));

    const actions = h("div", { class: "result-actions" });
    actions.append(h("button", {
      class: "button primary", type: "button", text: "Choose a slot below",
      on: { click: () => { document.getElementById("schedule").scrollIntoView({ behavior: "smooth" }); } },
    }));
    if (plan.missing_parts.length) {
      actions.append(h("button", {
        class: "button ghost", type: "button", text: `Ask the Parts Co-op for ${plan.missing_parts.length} part(s)`,
        on: { click: () => askCoop() },
      }));
    }
    actions.append(h("button", {
      class: "button ghost", type: "button", text: "Ask the assistant about this",
      on: { click: () => { $("chat-input").value = `${guide.title}. ${query}`; $("assistant").scrollIntoView({ behavior: "smooth" }); $("chat-input").focus(); } },
    }));
    host.append(actions);
  }

  const others = (found?.matches || []).slice(1, 3);
  if (others.length) {
    host.append(h("p", { class: "hint", text: `Other close matches: ${others.map((m) => `${m.title} (${m.safety})`).join(" · ")}` }));
  }
}

function triage() {
  const query = $("fault-text").value.trim();
  if (query.length < 3) {
    setText("triage-status", "Describe the item and the fault first.", true);
    $("fault-text").focus();
    return;
  }
  syncProfileFromForm();
  setText("triage-status", "Matching a guide…");
  const found = callAction("find_faults", { query, limit: 3 });
  const match = found.matches?.[0];
  if (!match) {
    clear($("triage-result"));
    $("triage-result").hidden = false;
    $("triage-result").append(
      h("h3", { text: "No published guide matches that yet" }),
      h("p", { text: "Tell us the appliance and what it does — for example “kettle stays cold” or “vacuum has weak suction”. Gas, microwaves and swollen batteries are stop-class here." }),
    );
    selectedGuide = null;
    selectedPlan = null;
    renderSchedule();
    setText("triage-status", "No match. Nothing was booked.");
    return;
  }
  const guide = callAction("get_guide", { guide_id: match.guide_id });
  if (!guide.ok) {
    setText("triage-status", guide.reason || "Could not read that guide.", true);
    return;
  }
  selectedGuide = guide.guide;
  selectedPlan = callAction("plan_session", { guide_id: guide.guide.id, skill_level: profile.skill });
  renderTriage(query, found, selectedGuide, selectedPlan);
  renderSchedule();
  renderTickets();
  setText("triage-status", guide.guide.safety === "stop" ? "Referred out — no booking." : `Matched “${guide.guide.title}”. Pick a slot.`);
}

function syncProfileFromForm() {
  const name = $("visitor-name").value.trim();
  const skill = $("skill-level").value;
  if (name) profile.name = name;
  profile.skill = skill;
  runtime.privateContext = { visitor_name: profile.name || undefined, region: profile.region };
  persistProfile();
}

function persistProfile() {
  try {
    localStorage.setItem(PROFILE_KEY, JSON.stringify({
      name: profile.name, region: profile.region, skill: profile.skill,
      router: profile.router, model: profile.model,
    }));
  } catch {
    /* private mode: keep the profile in memory */
  }
}

/* ------------------------------------------------------------------ *
 * Schedule and tickets
 * ------------------------------------------------------------------ */
function renderSchedule() {
  const host = clear($("slot-list"));
  const open = state.bookings.filter((b) => b.status === "booked");
  const referredOut = selectedGuide?.safety === "stop";
  for (const slot of data.slots) {
    const taken = open.filter((b) => b.slot_id === slot.id).length;
    const places = slot.capacity - taken;
    const full = places <= 0;
    const blocked = full || referredOut;
    host.append(h("div", { class: "slot" + (blocked ? " full" : ""), dataset: { slot: slot.id } },
      h("span", { class: "day", text: slot.day }),
      h("span", { class: "time", text: slot.time }),
      h("span", { class: "places", text: referredOut ? "not bookable" : full ? "full" : `${places} of ${slot.capacity} places` }),
      h("button", {
        class: "button tiny " + (blocked ? "ghost" : "primary"),
        type: "button",
        text: referredOut ? "Refer out — no booking" : full ? "Full" : selectedGuide ? "Book this slot" : "Describe an item first",
        disabled: blocked,
        on: { click: () => bookSlot(slot.id) },
      }),
    ));
  }
  $("schedule-hint").textContent = referredOut
    ? `This item is stop-class. Refer it out; the bench cannot book it.`
    : selectedGuide
      ? `Booking: ${selectedGuide.title} · ${selectedPlan?.minutes ?? "?"} minutes at this skill level.`
      : "Two sessions a month. Slots close when full.";
}

function bookSlot(slotId) {
  if (!selectedGuide) {
    setText("triage-status", "Describe an item first so we know what to book.", true);
    document.getElementById("triage").scrollIntoView({ behavior: "smooth" });
    return;
  }
  if (!profile.name) {
    setText("triage-status", "Add a first name for the bench list (it stays in this browser).", true);
    $("visitor-name").focus();
    return;
  }
  const result = callAction("book_bench", {
    guide_id: selectedGuide.id,
    slot_id: slotId,
    name: profile.name,
    skill_level: profile.skill,
    appliance_model: selectedGuide.models?.[0]?.label || "",
  });
  if (!result.ok) {
    setText("triage-status", result.reason, true);
    return;
  }
  setText("triage-status", `Booked ${result.booking.ticket_id}.`);
  const ticket = callAction("get_ticket", { ticket_id: result.booking.ticket_id });
  if (ticket.ok) showTicket(ticket.ticket);
  renderSchedule();
  renderTickets();
  document.getElementById("tickets").scrollIntoView({ behavior: "smooth" });
}

function showTicket(ticket) {
  currentTicket = ticket;
  const host = clear($("ticket-panel"));
  host.hidden = false;
  host.append(
    h("div", { class: "ticket-head" },
      h("span", { class: "tid", text: ticket.ticket_id }),
      h("span", { class: "ticket-meta", text: `${ticket.site} · ${ticket.venue}` }),
    ),
    h("h3", { text: ticket.title }),
    h("p", { class: "ticket-meta", text: `${ticket.slot ? `${ticket.slot.day} at ${ticket.slot.time}` : "slot to confirm"} · ${ticket.minutes} minutes · ${ticket.skill_level} · safety ${ticket.safety}` }),
  );
  if (ticket.safety_note) host.append(h("p", { class: "callout" }, ticket.safety_note));
  const cols = h("div", { class: "ticket-cols" });
  cols.append(h("div", {},
    h("h4", { text: "Parts to pull" }),
    ticket.parts.length
      ? h("ul", { class: "bullets" }, ...ticket.parts.map((p) => h("li", { text: `${p.sku} · ${p.name} · shelf ${p.shelf} · ${p.stock} in stock` })))
      : h("p", { text: "None from the shelf." }),
  ));
  cols.append(h("div", {},
    h("h4", { text: "Bring" }),
    h("ul", { class: "bullets" }, ...(ticket.tools || []).map((tool) => h("li", { text: tool }))),
    h("h4", { text: "Before release" }),
    h("ul", { class: "bullets" }, ...(ticket.checks || []).map((check) => h("li", { text: check }))),
  ));
  host.append(cols);
  if (ticket.steps?.length) {
    host.append(h("p", { class: "section-label", text: "Steps on the bench" }));
    host.append(h("ol", { class: "steps" }, ...ticket.steps.map((step) => h("li", { text: step }))));
  }
  host.append(h("p", { class: "ticket-foot", text: `Visitor: ${ticket.visitor?.name || "—"} · created ${ticket.created_at} · ${ticket.region}. This ticket exists only in this tab.` }));
  host.append(h("div", { class: "ticket-actions" },
    h("button", { class: "button ghost", type: "button", text: "Print ticket", on: { click: () => window.print() } }),
    h("button", {
      class: "button ghost", type: "button", text: "Copy as text",
      on: {
        click: async (event) => {
          try {
            await navigator.clipboard.writeText(formatTicket(ticket));
            event.target.textContent = "Copied";
            setTimeout(() => { event.target.textContent = "Copy as text"; }, 1500);
          } catch {
            event.target.textContent = "Copy blocked";
          }
        },
      },
    }),
  ));
}

function renderTickets() {
  const host = clear($("ticket-list"));
  if (state.bookings.length === 0) {
    host.append(h("p", { class: "empty", text: "No tickets yet. Triage an item and book a slot." }));
    return;
  }
  for (const booking of state.bookings) {
    const slot = data.slots.find((s) => s.id === booking.slot_id);
    const guide = data.guides.find((g) => g.id === booking.guide_id);
    host.append(h("div", { class: "ticket-row" },
      h("span", { class: "id", text: booking.ticket_id }),
      h("span", { class: "grow" },
        h("span", { text: guide?.title || booking.guide_id }),
        h("span", { class: "sub", text: ` · ${slot ? `${slot.day} ${slot.time}` : booking.slot_id} · ${booking.minutes} min · ${booking.status}` }),
      ),
      h("button", { class: "button tiny ghost", type: "button", text: "View", on: { click: () => { const t = callAction("get_ticket", { ticket_id: booking.ticket_id }); if (t.ok) showTicket(t.ticket); } } }),
      booking.status === "booked"
        ? h("button", {
            class: "button tiny ghost", type: "button", text: "Cancel",
            on: {
              click: () => {
                const result = callAction("cancel_booking", { ticket_id: booking.ticket_id });
                if (result.ok) {
                  setText("triage-status", `Cancelled ${booking.ticket_id}.`);
                  if (currentTicket?.ticket_id === booking.ticket_id) $("ticket-panel").hidden = true;
                  renderTickets();
                  renderSchedule();
                }
              },
            },
          })
        : null,
    ));
  }
}

/* ------------------------------------------------------------------ *
 * Assistant
 * ------------------------------------------------------------------ */
function addMessage(role, text = "") {
  const bubble = h("div", { class: `msg ${role}` });
  if (text) bubble.append(richText(text));
  $("chat").append(bubble);
  $("chat").scrollTop = $("chat").scrollHeight;
  return bubble;
}

function setBubble(bubble, text) {
  clear(bubble);
  bubble.append(richText(text));
  $("chat").scrollTop = $("chat").scrollHeight;
}

function addChip(label, status) {
  const box = $("trace");
  box.hidden = false;
  box.append(h("span", { class: `chip ${status}`, text: `${label} · ${status}` }));
}

runtime.setEventHandler((event) => {
  if (event.type === "run_start") {
    clear($("trace"));
    $("trace").hidden = true;
  } else if (event.type === "agent_start" && event.depth > 0) {
    $("trace").hidden = false;
    $("trace").append(h("span", { class: "chip", text: `agent ${event.agent}` }));
  } else if (event.type === "delta") {
    if (liveBubble && event.agent === runtime.graph?.frontMan) {
      liveBubble._text = (liveBubble._text || "") + event.text;
      setBubble(liveBubble, liveBubble._text);
    }
  } else if (event.type === "tool_result") {
    const label = event.tool.startsWith("website_") ? event.tool.slice(8) : event.tool;
    const origin = event.result?.origin;
    const host = origin ? (() => { try { return new URL(origin).host; } catch { return origin; } })() : "";
    addChip(host ? `${label} @ ${host}` : label, event.status);
  } else if (event.type === "peer_loaded") {
    addChip(`peer ${event.network} · sent ${(event.shared_fields || []).join(", ") || "no fields"}`, "succeeded");
  } else if (event.type === "peer_sanitised") {
    addChip(`withheld ${event.removed.join(", ")}`, "succeeded");
  } else if (event.type === "error") {
    addMessage("error", `${event.code}: ${event.message}`);
  }
});

async function sendChat(text) {
  const message = String(text || "").trim();
  if (!message || running) return;
  running = true;
  $("chat-send").disabled = true;
  $("chat-stop").hidden = false;
  addMessage("user", message);
  liveBubble = addMessage("assistant", "");
  liveBubble._text = "";
  try {
    const result = await runtime.run(message, { privateContext: runtime.privateContext });
    if (result.ok) {
      setBubble(liveBubble, result.text || "(no answer)");
    } else {
      liveBubble.className = "msg error";
      setBubble(liveBubble, `Stopped: ${result.error.message}`);
    }
  } catch (error) {
    liveBubble.className = "msg error";
    setBubble(liveBubble, `Stopped: ${error.message}`);
  } finally {
    liveBubble = null;
    running = false;
    $("chat-send").disabled = false;
    $("chat-stop").hidden = true;
    renderSchedule();
    renderTickets();
  }
}

function askCoop() {
  if (!selectedGuide) return;
  const skus = selectedPlan?.missing_parts?.length
    ? selectedPlan.missing_parts
    : (selectedGuide.parts || []).map((p) => p.sku).slice(0, 2);
  if (!skus.length) {
    setText("triage-status", "This guide needs no shelf parts, so there is nothing to ask the co-op for.");
    return;
  }
  const model = selectedGuide.models?.[0]?.label || "";
  const question = `Is ${skus.join(", ")}${model ? ` for a ${model}` : ""} with the Parts Co-op? Ask the donor desk for a donor part.`;
  $("chat-input").value = "";
  document.getElementById("assistant").scrollIntoView({ behavior: "smooth" });
  sendChat(question);
}

/* ------------------------------------------------------------------ *
 * Settings and BYOK
 * ------------------------------------------------------------------ */
function hydrateSettings() {
  $("visitor-name").value = profile.name;
  $("set-name").value = profile.name;
  $("skill-level").value = profile.skill;
  $("set-region").value = profile.region;
  $("set-router").value = profile.router;
  $("set-model").value = profile.model;
  let kept = false;
  try {
    kept = Boolean(apiKey && sessionStorage.getItem(KEY_KEY));
  } catch {
    kept = false;
  }
  $("keep-key").checked = kept;
  $("set-key").placeholder = apiKey ? "a key is loaded (hidden)" : "sk-… (optional)";
}

function saveSettings() {
  profile.name = $("set-name").value.trim();
  profile.region = $("set-region").value.trim() || "Estuary County";
  profile.router = $("set-router").value.trim() || "https://api.openai.com/v1";
  profile.model = $("set-model").value.trim() || "gpt-4.1-mini";
  const typed = $("set-key").value.trim();
  if (typed) apiKey = typed;
  const keep = $("keep-key").checked;
  try {
    if (apiKey && keep) sessionStorage.setItem(KEY_KEY, apiKey);
    else sessionStorage.removeItem(KEY_KEY);
  } catch {
    /* storage may be unavailable */
  }
  $("set-key").value = "";
  $("visitor-name").value = profile.name;
  runtime.privateContext = { visitor_name: profile.name || undefined, region: profile.region };
  persistProfile();
  applyInference();
  $("set-key").placeholder = apiKey ? "a key is loaded (hidden)" : "sk-… (optional)";
  setText("settings-status", apiKey
    ? (keep ? "Saved. The key is held in sessionStorage for this tab." : "Saved in memory for this page load.")
    : "Saved. The guided planner is in use.");
}

function removeKey() {
  apiKey = "";
  try { sessionStorage.removeItem(KEY_KEY); } catch { /* ignore */ }
  $("set-key").value = "";
  $("keep-key").checked = false;
  applyInference();
  $("set-key").placeholder = "sk-… (optional)";
  setText("settings-status", "Key removed. The guided planner is in use again.");
}

/* ------------------------------------------------------------------ *
 * Open-spec panel
 * ------------------------------------------------------------------ */
function specItem(ok, label, detail) {
  return h("li", { class: ok ? "ok" : "bad" },
    h("span", { class: "mark", text: ok ? "✓" : "!" }),
    h("span", {}, h("strong", { text: label }), detail ? ` — ${detail}` : ""),
  );
}

function renderSpec() {
  const checks = clear($("spec-checks"));
  const loaded = runtime.loaded;
  const manifestCheck = runtime.manifest ? validateManifest(runtime.manifest) : { errors: ["manifest not loaded"] };
  const networkCheck = runtime.network
    ? validateNetwork(runtime.network, { frontMan: runtime.manifestEntry?.front_man || "" })
    : { errors: ["network not loaded"] };
  const graph = runtime.graph;

  checks.append(specItem(loaded && manifestCheck.errors.length === 0, "Public manifest validates", runtime.manifest?.networks?.[0]?.name || ""));
  checks.append(specItem(loaded && networkCheck.errors.length === 0, "Resolved network is data-only and acyclic",
    graph ? `${graph.agents.size} agents` : "not loaded"));
  checks.append(specItem(Boolean(graph?.agents.has(graph?.frontMan)), "Front agent present", graph?.frontMan || ""));
  checks.append(specItem(runtime.enabledActionNames().length > 0, "Site actions published to the model",
    `${runtime.enabledActionNames().length} enabled`));
  checks.append(specItem(runtime.budgets.max_steps > 0 && runtime.budgets.max_elapsed_ms > 0, "Finite execution budgets",
    `${runtime.budgets.max_steps} steps · ${Math.round(runtime.budgets.max_elapsed_ms / 1000)} s`));
  checks.append(specItem(Boolean(runtime.manifest?.llm_router?.byok_router), "BYOK router advertised",
    runtime.manifest?.llm_router?.byok_router ? "yes" : "no"));
  checks.append(specItem(runtime.manifest?.peer_policy?.mode === "closed", "Peer policy is closed by default",
    runtime.manifest?.peer_policy?.mode || "unknown"));
  checks.append(specItem(graph?.peerLinks?.length === 1, "Peer link declared with allow-listed fields",
    graph?.peerLinks?.[0]?.network || "none"));

  const graphView = clear($("graph-view"));
  if (graph) {
    const table = h("table");
    for (const [name, agent] of graph.agents) {
      table.append(h("tr", {},
        h("td", { text: name }),
        h("td", { text: (agent.tools || []).map((t) => (t && t.network ? `peer:${t.network}` : String(t))).join(", ") || "front desk" }),
      ));
    }
    graphView.append(
      h("p", { text: `Manifest: ${runtime.manifestEntry?.hocon || "?"} · max_steps ${runtime.network?.max_steps ?? "?"}` }),
      table,
      h("p", { class: "hint", text: `Budgets: ${Object.entries(runtime.budgets).map(([k, v]) => `${k}=${v}`).join(", ")}` }),
    );
  } else {
    graphView.append(h("p", { text: runtime.errors.join("; ") || "Network not loaded." }));
  }

  const policy = clear($("policy-view"));
  const manifest = runtime.manifest || {};
  policy.append(
    h("p", {}, h("strong", { text: "Allowed peer origins: " }), (manifest.allowed_peers || []).join(", ") || "none"),
    h("p", {}, h("strong", { text: "Peer mode: " }), manifest.peer_policy?.mode || "closed"),
    h("p", {}, h("strong", { text: "Private fields on file: " }), (manifest.private_context?.fields || []).join(", ") || "none"),
    h("p", {}, h("strong", { text: "Peer link: " }), graph?.peerLinks?.map((l) => `${l.network} → ${l.url}`).join(", ") || "none"),
    h("p", { class: "hint", text: "Only appliance_model, part_numbers and region may cross the origin boundary, and only after consent." }),
  );

  const pill = $("conformance-pill");
  const ok = loaded && manifestCheck.errors.length === 0 && networkCheck.errors.length === 0;
  pill.classList.toggle("warn", !ok);
  $("conformance-text").textContent = ok
    ? `spec ok · ${graph.agents.size} agents · ${runtime.enabledActionNames().length} actions`
    : "spec check failed";
}

/* ------------------------------------------------------------------ *
 * Boot
 * ------------------------------------------------------------------ */
function wire() {
  $("venue-line").textContent = `${data.site.opens} · ${data.site.venue}`;
  renderSamples();
  hydrateSettings();
  renderSchedule();
  renderTickets();

  $("triage-form").addEventListener("submit", (event) => {
    event.preventDefault();
    triage();
  });
  $("ask-assistant-btn").addEventListener("click", () => {
    const query = $("fault-text").value.trim();
    if (!query) { $("fault-text").focus(); return; }
    syncProfileFromForm();
    document.getElementById("assistant").scrollIntoView({ behavior: "smooth" });
    sendChat(query);
  });
  $("visitor-name").addEventListener("change", syncProfileFromForm);
  $("skill-level").addEventListener("change", syncProfileFromForm);
  $("chat-form").addEventListener("submit", (event) => {
    event.preventDefault();
    const text = $("chat-input").value;
    $("chat-input").value = "";
    sendChat(text);
  });
  $("chat-input").addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      $("chat-form").requestSubmit();
    }
  });
  $("chat-stop").addEventListener("click", () => runtime.abort());
  $("settings-form").addEventListener("submit", (event) => { event.preventDefault(); saveSettings(); });
  $("clear-key").addEventListener("click", removeKey);
  $("toggle-key").addEventListener("click", () => {
    const input = $("set-key");
    const show = input.type === "password";
    input.type = show ? "text" : "password";
    $("toggle-key").textContent = show ? "Hide" : "Show";
    $("toggle-key").setAttribute("aria-pressed", String(show));
  });
}

wire();
applyInference();

addMessage("system", "Bench assistant ready. It follows the published guide data and asks before any write or partner contact.");
try {
  const loaded = await runtime.load();
  if (loaded.ok) {
    renderSpec();
    addMessage("assistant", "Ask me to triage an item, plan the bench time, check the shelf or book a slot. Example: “My kettle K-1200 stays cold. What parts will I need?”");
  } else {
    renderSpec();
    addMessage("error", `The published artifacts did not load: ${loaded.error.message}`);
  }
} catch (error) {
  renderSpec();
  addMessage("error", `Boot failed: ${error.message}`);
}
