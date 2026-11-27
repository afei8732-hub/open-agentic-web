/**
 * Benchlight agentic web runtime — an original implementation of the MVP
 * profile in "Minimum Viable Specification for a Worldwide Agentic Web"
 * (MVP Profile 0.3, section 6 interoperability checks).
 *
 * What it does, in the spec's terms:
 *   - loads and validates a public manifest and a resolved network before any
 *     model call, and refuses malformed graphs, duplicate names, a bad front
 *     agent, static composition cycles and executable definitions;
 *   - runs the graph in JavaScript: streaming text, tool calls, agent-to-agent
 *     delegation, error propagation and a bounded message history;
 *   - exposes same-origin site actions by name, schema and effect, validates
 *     their arguments, and asks the visitor before a write;
 *   - reports a timeout after a write starts as an unknown outcome and never
 *     retries it on its own;
 *   - enforces finite limits on steps, agent calls, depth, remote calls and
 *     elapsed time;
 *   - loads a named peer network from another origin after consent, runs it
 *     locally with the caller's router and limits, and passes only the private
 *     fields the caller explicitly allows;
 *   - keeps a BYOK credential in the browser and attaches it only to model
 *     requests sent to the selected router.
 *
 * It is deliberately small and dependency-free. It is not the nsdeploy runtime
 * and shares no code with it; see README.md.
 */

import { validateValue, validateSchemaDocument, describeErrors } from "./schema-lite.js";
import { completeWithOpenAI, ProviderError, redact } from "./providers.js";
import { createDemoPlanner } from "./demo-model.js";

export class RuntimeError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {object} [detail]
   */
  constructor(code, message, detail = {}) {
    super(message);
    this.name = "RuntimeError";
    this.code = code;
    this.detail = detail;
  }
}

const DEFAULT_BUDGETS = {
  max_steps: 12,
  max_agent_calls: 24,
  max_depth: 3,
  max_elapsed_ms: 120_000,
  max_remote_calls: 4,
  max_composition_depth: 1,
  max_history_messages: 40,
  action_timeout_ms: 15_000,
  model_timeout_ms: 60_000,
  max_tool_result_chars: 12_000,
};

const AGENT_NAME = /^[a-z][a-z0-9_]{0,63}$/;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const EXECUTABLE_KEYS = new Set(["class", "module", "code", "script", "handler", "entrypoint", "command", "runtime"]);

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * @param {string} text
 * @returns {string}
 */
function slug(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 40);
}

/**
 * @param {unknown} value
 * @returns {string[]}
 */
function forbiddenKeysIn(value, path = "$", found = []) {
  if (Array.isArray(value)) {
    value.forEach((child, index) => forbiddenKeysIn(child, `${path}[${index}]`, found));
  } else if (isObject(value)) {
    for (const [key, child] of Object.entries(value)) {
      if (FORBIDDEN_KEYS.has(key)) found.push(`${path}.${key}`);
      forbiddenKeysIn(child, `${path}.${key}`, found);
    }
  }
  return found;
}

/**
 * Validate the site manifest. Returns errors rather than throwing so the page
 * can show every problem at once.
 * @param {unknown} manifest
 * @returns {{errors: string[], warnings: string[]}}
 */
export function validateManifest(manifest) {
  const errors = [];
  const warnings = [];
  if (!isObject(manifest)) return { errors: ["manifest must be a JSON object"], warnings };
  if (typeof manifest.brand !== "string" || !manifest.brand.trim()) errors.push("brand must be a non-empty string");
  if (!Array.isArray(manifest.networks) || manifest.networks.length === 0) {
    errors.push("networks must be a non-empty array");
  } else {
    const seen = new Set();
    manifest.networks.forEach((network, index) => {
      const at = `networks[${index}]`;
      if (!isObject(network)) {
        errors.push(`${at} must be an object`);
        return;
      }
      if (typeof network.name !== "string" || !AGENT_NAME.test(network.name)) {
        errors.push(`${at}.name must be a stable lowercase identifier`);
      } else if (seen.has(network.name)) {
        errors.push(`${at}.name "${network.name}" is duplicated`);
      } else {
        seen.add(network.name);
      }
      if (typeof network.front_man !== "string" || !network.front_man) errors.push(`${at}.front_man is required`);
      if (typeof network.hocon !== "string" || !network.hocon) {
        errors.push(`${at}.hocon must point at the published network file`);
      } else if (/^[a-z]+:\/\//i.test(network.hocon) && !/^https?:\/\//i.test(network.hocon)) {
        errors.push(`${at}.hocon must be a relative path or an http(s) URL`);
      }
    });
  }
  if (manifest.llm_router !== undefined) {
    if (!isObject(manifest.llm_router)) errors.push("llm_router must be an object");
    else {
      if (manifest.llm_router.base_url !== undefined && typeof manifest.llm_router.base_url !== "string") {
        errors.push("llm_router.base_url must be a string");
      }
    }
  }
  if (manifest.allowed_peers !== undefined && !Array.isArray(manifest.allowed_peers)) {
    errors.push("allowed_peers must be an array of origins");
  }
  if (manifest.peer_policy !== undefined) {
    if (!isObject(manifest.peer_policy)) errors.push("peer_policy must be an object");
    else if (!["closed", "open"].includes(manifest.peer_policy.mode)) {
      errors.push('peer_policy.mode must be "closed" or "open"');
    }
  }
  if (manifest.actions !== undefined) {
    if (!isObject(manifest.actions)) errors.push("actions must be an object");
    else if (manifest.actions.agentTools !== undefined && !Array.isArray(manifest.actions.agentTools)) {
      errors.push("actions.agentTools must be an array of action names");
    }
  }
  if (manifest.linking !== undefined && !isObject(manifest.linking)) errors.push("linking must be an object");
  return { errors, warnings };
}

/**
 * Validate one resolved network against the profile and return a normalised
 * graph. Nothing here calls a model.
 * @param {unknown} network
 * @param {{frontMan: string}} options
 * @returns {{errors: string[], warnings: string[], graph?: object}}
 */
export function validateNetwork(network, { frontMan }) {
  const errors = [];
  const warnings = [];
  if (!isObject(network)) return { errors: ["network must be a JSON object"], warnings };

  for (const path of forbiddenKeysIn(network)) errors.push(`${path} is a reserved key`);

  const allowedTop = new Set(["metadata", "llm_config", "max_steps", "tools", "commondefs", "link_labels", "cruse"]);
  for (const key of Object.keys(network)) {
    if (!allowedTop.has(key)) errors.push(`unsupported top-level key "${key}"`);
  }
  if (network.commondefs && isObject(network.commondefs) && network.commondefs.includes) {
    errors.push("commondefs.includes is not portable; a published network must be fully resolved");
  }
  if (typeof network.max_steps !== "undefined") {
    if (!Number.isInteger(network.max_steps) || network.max_steps < 1 || network.max_steps > 30) {
      errors.push("max_steps must be an integer between 1 and 30");
    }
  }
  if (!Array.isArray(network.tools) || network.tools.length === 0) {
    return { errors: [...errors, "tools must be a non-empty array of agents"], warnings };
  }

  const agents = new Map();
  network.tools.forEach((agent, index) => {
    const at = `tools[${index}]`;
    if (!isObject(agent)) {
      errors.push(`${at} must be an object`);
      return;
    }
    for (const key of Object.keys(agent)) {
      if (EXECUTABLE_KEYS.has(key)) errors.push(`${at}.${key} is an executable definition; this profile is data only`);
    }
    if (typeof agent.name !== "string" || !AGENT_NAME.test(agent.name)) {
      errors.push(`${at}.name must be a lowercase identifier`);
      return;
    }
    if (agents.has(agent.name)) {
      errors.push(`${at}.name "${agent.name}" is duplicated`);
      return;
    }
    if (!isObject(agent.function) || typeof agent.function.description !== "string" || !agent.function.description.trim()) {
      errors.push(`${at}.function.description is required`);
    }
    if (typeof agent.instructions !== "string" || !agent.instructions.trim()) {
      errors.push(`${at}.instructions is required for an agent that uses an LLM`);
    }
    if (agent.function?.parameters !== undefined) {
      const schemaCheck = validateSchemaDocument(agent.function.parameters, `${at}.function.parameters`);
      errors.push(...schemaCheck.errors.map((e) => `${e.path}: ${e.message}`));
    }
    if (agent.output_schema !== undefined) {
      const schemaCheck = validateSchemaDocument(agent.output_schema, `${at}.output_schema`);
      errors.push(...schemaCheck.errors.map((e) => `${e.path}: ${e.message}`));
    }
    if (agent.tools !== undefined && !Array.isArray(agent.tools)) errors.push(`${at}.tools must be an array`);
    if (agent.function?.type && !["function", "agent"].includes(agent.function.type)) {
      errors.push(`${at}.function.type "${agent.function.type}" is an unsupported executable definition`);
    }
    agents.set(agent.name, agent);
  });

  if (!agents.has(frontMan)) {
    errors.push(`front agent "${frontMan}" is not defined in the network`);
  }

  const peerLinks = new Map();
  const edges = new Map();
  for (const [name, agent] of agents) {
    const tools = Array.isArray(agent.tools) ? agent.tools : [];
    edges.set(name, []);
    tools.forEach((entry, index) => {
      const at = `${name}.tools[${index}]`;
      if (typeof entry === "string") {
        if (agents.has(entry)) {
          edges.get(name).push(entry);
          return;
        }
        if (/^https?:\/\//i.test(entry) || /^\.{0,2}\//.test(entry)) {
          const tail = entry.split("/").filter(Boolean).pop() || "peer";
          const link = { url: entry, network: slug(tail), allowed_private_fields: [], description: "" };
          peerLinks.set(link.url, link);
          return;
        }
        errors.push(`${at} refers to "${entry}", which is neither a defined agent nor a network URL`);
        return;
      }
      if (!isObject(entry)) {
        errors.push(`${at} must be an agent name, a URL, or a capability object`);
        return;
      }
      if (!entry.url || typeof entry.url !== "string" || !(/^https?:\/\//i.test(entry.url) || /^\.{0,2}\//.test(entry.url))) {
        errors.push(`${at}.url must be an absolute http(s) URL or a path resolved against the network file`);
        return;
      }
      if (entry.allowed_private_fields !== undefined) {
        if (!Array.isArray(entry.allowed_private_fields) || entry.allowed_private_fields.some((f) => typeof f !== "string")) {
          errors.push(`${at}.allowed_private_fields must be an array of field names`);
        }
      }
      if (entry.tools !== undefined && !Array.isArray(entry.tools)) errors.push(`${at}.tools must be an array of names`);
      peerLinks.set(entry.url, {
        url: entry.url,
        network: typeof entry.network === "string" ? entry.network : slug(entry.url.split("/").filter(Boolean).pop() || "peer"),
        allowed_private_fields: Array.isArray(entry.allowed_private_fields) ? [...entry.allowed_private_fields] : [],
        description: typeof entry.description === "string" ? entry.description : "",
        tool_filter: Array.isArray(entry.tools) ? entry.tools : null,
      });
    });
  }

  // Static composition cycles reachable from the front agent are refused before
  // a model call, so a misconfigured graph cannot burn a visitor's budget.
  const state = new Map();
  const stack = [];
  const walk = (name) => {
    const mark = state.get(name);
    if (mark === "done") return;
    if (mark === "visiting") {
      const cycle = [...stack.slice(stack.indexOf(name)), name].join(" -> ");
      errors.push(`composition cycle: ${cycle}`);
      return;
    }
    state.set(name, "visiting");
    stack.push(name);
    for (const next of edges.get(name) || []) walk(next);
    stack.pop();
    state.set(name, "done");
  };
  if (agents.has(frontMan)) walk(frontMan);

  const reachable = new Set(state.keys());
  for (const name of agents.keys()) {
    if (!reachable.has(name)) warnings.push(`agent "${name}" is not reachable from the front agent`);
  }

  return {
    errors,
    warnings,
    graph: {
      frontMan,
      agents,
      edges,
      peerLinks: [...peerLinks.values()],
      maxSteps: Number.isInteger(network.max_steps) ? network.max_steps : undefined,
      metadata: isObject(network.metadata) ? network.metadata : {},
      llmConfig: isObject(network.llm_config) ? network.llm_config : {},
    },
  };
}

const GROUNDING = `Ground rules for this browser session:
- You are running inside the visitor's browser on an agentic website. The visitor sees every tool call.
- Facts come only from tool results and this conversation. Never invent stock, times, durations, ticket ids or safety classifications.
- Tool results carry a status: "succeeded" means the tool ran (result.ok false means the site refused and nothing changed); "invalid_arguments" means your arguments were rejected and nothing ran; "cancelled" means the visitor declined and nothing happened; "unknown" means a write may have happened — tell the visitor it is unknown and do not repeat it; "denied" or "error" means the call did not happen for that reason.
- Never repeat a write after an "unknown" result.
- Safety classifications come from the guide. A "stop" item is a referral, not a bench job. Never book one.
- Keep visitor details in the browser. Do not offer to email, store on a server, or send them anywhere except an approved partner lookup with an explicit allow-list.
- Be brief. One short paragraph, then the facts as a compact list.`;

/**
 * @typedef {object} RuntimeOptions
 * @property {string} [manifestUrl]
 * @property {string} [networkName]
 * @property {object} [manifest]
 * @property {object} [network] Pre-loaded network (used for peers and tests).
 * @property {object} [inference] {provider: "demo"|"openai", baseUrl, model, apiKey}
 * @property {object} [budgets]
 * @property {object} [privateContext]
 * @property {(event: object) => void} [onEvent]
 * @property {(request: object) => Promise<boolean|{allow: boolean, remember?: boolean}>} [confirm]
 * @property {(request: object) => Promise<boolean|{allow: boolean, remember?: boolean}>} [consent]
 * @property {typeof fetch} [fetchImpl]
 * @property {() => number} [now]
 */

export class AgenticRuntime {
  /** @param {RuntimeOptions} options */
  constructor(options = {}) {
    this.manifestUrl = options.manifestUrl || "";
    this.networkName = options.networkName || "";
    this.inference = { provider: "demo", baseUrl: "", model: "", apiKey: "", ...(options.inference || {}) };
    this.budgets = { ...DEFAULT_BUDGETS, ...(options.budgets || {}) };
    this.privateContext = options.privateContext || {};
    this.onEvent = options.onEvent || (() => {});
    this.confirm = options.confirm || (options.confirmed === true ? async () => true : async () => false);
    this.consent = options.consent || (async () => false);
    this.fetchImpl = options.fetchImpl || globalThis.fetch?.bind(globalThis);
    this.now = options.now || (() => Date.now());
    this.allowPeers = options.allowPeers !== false;
    this.peerBindings = options.peerBindings || {};

    /** @type {Map<string, object>} */
    this.actions = new Map();
    this.actionLog = [];
    this.manifest = options.manifest || null;
    this.network = options.network || null;
    this.graph = null;
    this.errors = [];
    this.warnings = [];
    this.loaded = Boolean(options.network);
    this.approvedOrigins = new Set(options.approvedOrigins || []);
    this.abortController = null;
    this._peerNetworks = new Map();
  }

  /** @param {(event: object) => void} handler */
  setEventHandler(handler) {
    this.onEvent = handler;
  }

  /** @param {object} event */
  emit(event) {
    try {
      this.onEvent(event);
    } catch (error) {
      // A page listener must never break a run.
      console.error("event handler failed", error);
    }
  }

  /**
   * @param {object} def {name, description, effect, inputSchema, execute, verify?}
   */
  registerAction(def) {
    if (!def || typeof def.name !== "string") throw new RuntimeError("invalid_action", "A site action needs a name.");
    if (!["read", "write", "irreversible"].includes(def.effect)) {
      throw new RuntimeError("invalid_action", `Action "${def.name}" needs effect read, write or irreversible.`);
    }
    if (typeof def.execute !== "function") {
      throw new RuntimeError("invalid_action", `Action "${def.name}" needs an execute function.`);
    }
    if (this.actions.has(def.name)) {
      throw new RuntimeError("invalid_action", `Action "${def.name}" is already registered.`);
    }
    this.actions.set(def.name, def);
  }

  /** @returns {string[]} */
  enabledActionNames() {
    const list = this.manifest?.actions?.agentTools;
    if (!Array.isArray(list)) return [];
    return list.filter((name) => this.actions.has(name));
  }

  /** @returns {object} */
  describe() {
    const origin = (() => {
      try {
        return new URL(this.manifestUrl, globalThis.location?.href || "http://127.0.0.1/").origin;
      } catch {
        return "";
      }
    })();
    return {
      brand: this.manifest?.brand || "",
      origin,
      network: this.networkName || "",
      frontMan: this.graph?.frontMan || "",
      agents: this.graph ? [...this.graph.agents.keys()] : [],
      peerLinks: this.graph?.peerLinks || [],
      actions: this.enabledActionNames(),
      budgets: this.budgets,
      inference: { provider: this.inference.provider, model: this.inference.model, baseUrl: this.inference.baseUrl },
      allowedPeers: this.manifest?.allowed_peers || [],
      peerPolicy: this.manifest?.peer_policy || { mode: "closed" },
    };
  }

  /** @param {object} config */
  setInference(config) {
    this.inference = { ...this.inference, ...config };
  }

  abort() {
    this.abortController?.abort();
  }

  /**
   * Load the manifest and the resolved network, then validate both.
   * @returns {Promise<{ok: boolean, errors: string[], warnings: string[]}>}
   */
  async load() {
    this.errors = [];
    this.warnings = [];
    try {
      const manifestUrl = new URL(this.manifestUrl, globalThis.location?.href || "http://127.0.0.1/").href;
      const manifestResponse = await this.fetchImpl(manifestUrl, { credentials: "omit", mode: "cors" });
      if (!manifestResponse.ok) throw new RuntimeError("manifest_unreachable", `agent-manifest.json answered ${manifestResponse.status}.`);
      const manifest = await manifestResponse.json();
      const manifestCheck = validateManifest(manifest);
      this.errors.push(...manifestCheck.errors);
      this.warnings.push(...manifestCheck.warnings);
      if (manifestCheck.errors.length) throw new RuntimeError("invalid_manifest", "The published manifest is not conforming.", { errors: manifestCheck.errors });

      // Exact match only. A named network is never silently swapped for another
      // published network; an empty name may select the sole entry as a
      // convenience for single-network sites.
      const entry =
        manifest.networks.find((n) => n.name === this.networkName) ||
        (!this.networkName && manifest.networks.length === 1 ? manifest.networks[0] : null);
      if (!entry) {
        throw new RuntimeError("unknown_network", `Manifest has no network "${this.networkName}".`, {
          networks: manifest.networks.map((n) => n.name),
        });
      }
      this.networkName = entry.name;
      const networkUrl = new URL(entry.hocon, manifestUrl).href;
      this.networkUrl = networkUrl;
      const networkResponse = await this.fetchImpl(networkUrl, { credentials: "omit", mode: "cors" });
      if (!networkResponse.ok) throw new RuntimeError("network_unreachable", `${entry.hocon} answered ${networkResponse.status}.`);
      const network = await networkResponse.json();
      this.manifest = manifest;
      this.manifestEntry = entry;
      const accepted = this._acceptNetwork(network, entry.front_man, { networkUrl });
      if (!accepted.ok) {
        accepted.error = {
          code: "invalid_network",
          message: "The published network failed validation.",
          detail: { errors: accepted.errors },
        };
      }
      return accepted;
    } catch (error) {
      const runtimeError =
        error instanceof RuntimeError ? error : new RuntimeError("load_failed", redact(error?.message || String(error)));
      this.errors.push(runtimeError.message);
      this.emit({ type: "error", code: runtimeError.code, message: runtimeError.message, detail: runtimeError.detail });
      return {
        ok: false,
        errors: this.errors,
        warnings: this.warnings,
        error: { code: runtimeError.code, message: runtimeError.message, detail: runtimeError.detail },
      };
    }
  }

  /**
   * Accept a pre-loaded network (also used by tests and by the peer loader).
   * @param {object} network
   * @param {string} frontMan
   * @param {{networkUrl?: string}} [meta]
   */
  _acceptNetwork(network, frontMan, meta = {}) {
    const check = validateNetwork(network, { frontMan });
    this.errors.push(...check.errors);
    this.warnings.push(...check.warnings);
    if (check.errors.length) {
      this.emit({ type: "error", code: "invalid_network", message: "The network failed validation.", detail: { errors: check.errors } });
      return { ok: false, errors: check.errors, warnings: check.warnings };
    }
    this.network = network;
    this.graph = check.graph;
    if (check.graph.maxSteps) this.budgets.max_steps = check.graph.maxSteps;
    this.networkUrl = meta.networkUrl || this.networkUrl;
    // Resolve relative peer links against the published network file, then apply
    // any caller-owned binding for a named peer (the spec allows the runtime to
    // obtain a missing binding; a static deployment never rewrites the file).
    for (const link of this.graph.peerLinks) {
      try {
        link.url = new URL(link.url, this.networkUrl || this.manifestUrl).href;
      } catch {
        /* validation already reported a bad URL */
      }
      const binding = this.peerBindings[link.network];
      if (binding) link.url = binding;
    }
    this.loaded = true;
    this.emit({
      type: "network_loaded",
      network: this.networkName,
      frontMan,
      agents: [...check.graph.agents.keys()],
      peerLinks: check.graph.peerLinks,
      warnings: check.warnings,
    });
    return { ok: true, errors: [], warnings: check.warnings };
  }

  /**
   * Build the model-visible tool list for one agent.
   * @param {string} agentName
   * @returns {Array<{type: "function", function: object}>}
   */
  _toolsFor(agentName) {
    const agent = this.graph.agents.get(agentName);
    const tools = [];
    const seen = new Set();

    const push = (tool) => {
      if (seen.has(tool.function.name)) return;
      seen.add(tool.function.name);
      tools.push({ type: "function", function: tool.function });
    };

    for (const entry of Array.isArray(agent.tools) ? agent.tools : []) {
      if (typeof entry === "string" && this.graph.agents.has(entry)) {
        const child = this.graph.agents.get(entry);
        push({
          function: {
            name: entry,
            description: `${child.function.description} Ask this internal agent when its specialty matches the request.`,
            parameters: child.function.parameters || {
              type: "object",
              properties: { request: { type: "string", description: "The request in plain language." } },
              required: ["request"],
              additionalProperties: false,
            },
          },
        });
      }
    }

    for (const link of this.graph.peerLinks) {
      // Only agents that declare the link may reach the peer.
      const declared = (Array.isArray(agent.tools) ? agent.tools : []).some((entry) =>
        typeof entry === "string"
          ? entry === link.url || slug(entry.split("/").filter(Boolean).pop() || "") === link.network
          : isObject(entry) &&
            (entry.url === link.url || entry.network === link.network || slug(String(entry.url).split("/").filter(Boolean).pop() || "") === link.network),
      );
      if (!declared) continue;
      push({
        function: {
          name: `ask_${slug(link.network)}`,
          description:
            link.description ||
            `Ask the partner agent site ${link.network} at ${link.url}. It runs in this browser after the visitor approves the contact. Only the declared fields may be shared.`,
          parameters: {
            type: "object",
            properties: {
              request: { type: "string", description: "What to ask the partner network, in plain language." },
              part_numbers: { type: "array", items: { type: "string" }, description: "Part numbers to look up, if any." },
              appliance_model: { type: "string", description: "Appliance brand and model, if relevant." },
              region: { type: "string", description: "Coarse service region, never an address." },
            },
            required: ["request"],
            additionalProperties: false,
          },
        },
      });
    }

    for (const name of this.enabledActionNames()) {
      const action = this.actions.get(name);
      push({
        function: {
          name: `website_${name}`,
          description: `${action.description} Effect: ${action.effect}.`,
          parameters: action.inputSchema || { type: "object", properties: {}, additionalProperties: false },
        },
      });
    }
    return tools;
  }

  /**
   * @param {string} agentName
   * @param {object} ctx
   * @returns {string}
   */
  _systemPrompt(agentName, ctx) {
    const agent = this.graph.agents.get(agentName);
    const lines = [agent.instructions.trim(), "", GROUNDING];
    const entries = Object.entries(ctx.privateContext || {});
    if (entries.length > 0) {
      lines.push("", `Visitor context, private to this origin (${ctx.privateLabel}):`);
      for (const [key, value] of entries) {
        if (value === undefined || value === null || value === "") continue;
        lines.push(`- ${key}: ${typeof value === "string" ? value : JSON.stringify(value)}`);
      }
      lines.push(
        "Use these values only when a tool needs them. Do not read them aloud unless the visitor asks. Never send them to a partner site unless the runtime says they are on the allow-list.",
      );
    }
    if (ctx.sharedFieldLine) {
      lines.push("", `SHARED_FIELDS: ${ctx.sharedFieldLine}`);
      lines.push("Those are the only caller fields this network received. Do not ask for more.");
    }
    return lines.join("\n");
  }

  /**
   * Run the front agent for one user turn.
   * @param {string} text
   * @param {{depth?: number, parent?: object, privateContext?: object}} [options]
   * @returns {Promise<{ok: boolean, text: string, error?: object, trace: object[]}>}
   */
  async run(text, options = {}) {
    if (!this.loaded || !this.graph) {
      return { ok: false, text: "", error: { code: "not_loaded", message: "Load the network first." }, trace: [] };
    }
    this.abortController = new AbortController();
    const ctx = {
      runId: `run_${this.now().toString(36)}`,
      startedAt: this.now(),
      deadline: options.deadline || this.now() + this.budgets.max_elapsed_ms,
      depth: options.depth || 0,
      compositionDepth: options.compositionDepth || 0,
      parent: options.parent || null,
      shared: options.parent?.shared || { agentCalls: 0, remoteCalls: 0 },
      stack: [],
      privateContext: options.privateContext || this.privateContext || {},
      privateLabel: options.privateLabel || "not shared with any other origin",
      sharedFieldLine: options.sharedFieldLine || "",
      unknownWrites: new Map(),
      trace: [],
      signal: this.abortController.signal,
    };
    const started = this.now();
    this.emit({ type: "run_start", runId: ctx.runId, network: this.networkName, frontMan: this.graph.frontMan, input: text });

    try {
      const result = await this._runAgent(this.graph.frontMan, text, ctx);
      this.emit({
        type: "run_end",
        runId: ctx.runId,
        ok: true,
        text: result.text,
        ms: this.now() - started,
        agentCalls: ctx.shared.agentCalls,
      });
      return { ok: true, text: result.text, trace: ctx.trace };
    } catch (error) {
      const runtimeError =
        error instanceof RuntimeError ? error : new RuntimeError("run_failed", redact(error?.message || String(error)));
      this.emit({
        type: "error",
        code: runtimeError.code,
        message: runtimeError.message,
        detail: runtimeError.detail,
        runId: ctx.runId,
      });
      this.emit({ type: "run_end", runId: ctx.runId, ok: false, text: "", ms: this.now() - started, agentCalls: ctx.shared.agentCalls });
      return {
        ok: false,
        text: "",
        error: { code: runtimeError.code, message: runtimeError.message, detail: runtimeError.detail },
        trace: ctx.trace,
      };
    }
  }

  /**
   * @param {string} agentName
   * @param {string} request
   * @param {object} ctx
   * @returns {Promise<{text: string}>}
   */
  async _runAgent(agentName, request, ctx) {
    if (ctx.stack.includes(agentName)) {
      throw new RuntimeError("composition_cycle", `Composition cycle stopped: ${[...ctx.stack, agentName].join(" -> ")}.`, {
        cycle: [...ctx.stack, agentName],
      });
    }
    if (ctx.depth + 1 > this.budgets.max_depth) {
      throw new RuntimeError("budget_exceeded", `Composition depth limit (${this.budgets.max_depth}) reached.`, {
        limit: "max_depth",
      });
    }
    if (ctx.stack.length >= this.budgets.max_depth) {
      throw new RuntimeError("budget_exceeded", `Composition depth limit (${this.budgets.max_depth}) reached.`, {
        limit: "max_depth",
      });
    }
    this._checkBudget(ctx);
    ctx.shared.agentCalls += 1;
    this._checkElapsed(ctx);

    ctx.stack.push(agentName);
    this.emit({ type: "agent_start", agent: agentName, depth: ctx.depth });

    const tools = this._toolsFor(agentName);
    const messages = [
      { role: "system", content: this._systemPrompt(agentName, ctx) },
      { role: "user", content: request },
    ];
    const maxSteps = this.budgets.max_steps;

    try {
      for (let step = 0; step < maxSteps; step += 1) {
        this._checkElapsed(ctx);
        const reply = await this._complete(messages, tools, ctx, agentName);
        if (reply.text) {
          messages.push({ role: "assistant", content: reply.text });
        }
        if (!reply.tool_calls || reply.tool_calls.length === 0) {
          this.emit({ type: "agent_end", agent: agentName, text: reply.text || "", depth: ctx.depth });
          return { text: reply.text || "" };
        }
        messages.push({ role: "assistant", content: reply.text || "", tool_calls: reply.tool_calls });

        for (const call of reply.tool_calls) {
          this._checkElapsed(ctx);
          let args;
          try {
            args = call.function.arguments ? JSON.parse(call.function.arguments) : {};
          } catch {
            args = null;
          }
          const toolName = call.function.name;
          this.emit({ type: "tool_call", agent: agentName, tool: toolName, args: args ?? call.function.arguments, depth: ctx.depth });
          const started = this.now();
          let result;
          if (args === null) {
            result = { status: "invalid_arguments", reason: "Arguments were not valid JSON." };
          } else {
            result = await this._dispatch(toolName, args, ctx, agentName);
          }
          const ms = this.now() - started;
          ctx.trace.push({ tool: toolName, args, status: result.status, ms });
          this.emit({
            type: "tool_result",
            agent: agentName,
            tool: toolName,
            status: result.status,
            ms,
            result,
            depth: ctx.depth,
          });
          const content = JSON.stringify(result).slice(0, this.budgets.max_tool_result_chars);
          messages.push({ role: "tool", tool_call_id: call.id, content });
        }

        this._trimHistory(messages);
      }
      throw new RuntimeError("budget_exceeded", `Stopped after ${maxSteps} model steps for "${agentName}".`, {
        limit: "max_steps",
      });
    } finally {
      ctx.stack.pop();
    }
  }

  /**
   * @param {object[]} messages
   */
  _trimHistory(messages) {
    const limit = this.budgets.max_history_messages;
    if (messages.length <= limit) return;
    const system = messages[0];
    const rest = messages.slice(1);
    let tail = rest.slice(-(limit - 1));
    // Never start the kept window on an orphan tool result: some routers reject
    // a tool message whose assistant tool_calls were trimmed away.
    while (tail.length > 0 && tail[0].role === "tool") tail = tail.slice(1);
    if (tail.length === 0) {
      // Every kept message was an orphan tool result. Keep the most recent real
      // turn instead of an empty conversation.
      const lastTurn = [...rest].reverse().find((m) => m.role !== "tool");
      if (lastTurn) tail = [lastTurn];
    }
    messages.length = 0;
    messages.push(system, ...tail);
  }

  /**
   * @param {object} ctx
   */
  _checkBudget(ctx) {
    if (ctx.shared.agentCalls >= this.budgets.max_agent_calls) {
      throw new RuntimeError("budget_exceeded", `Agent call limit (${this.budgets.max_agent_calls}) reached.`, {
        limit: "max_agent_calls",
      });
    }
  }

  /** @param {object} ctx */
  _checkElapsed(ctx) {
    if (this.now() > ctx.deadline) {
      throw new RuntimeError("budget_exceeded", `Elapsed time limit (${this.budgets.max_elapsed_ms} ms) reached.`, {
        limit: "max_elapsed_ms",
      });
    }
  }

  /**
   * One model call, through the demo planner or the selected router.
   * @param {object[]} messages
   * @param {object[]} tools
   * @param {object} ctx
   * @param {string} agentName
   */
  async _complete(messages, tools, ctx, agentName) {
    if (this.inference.provider === "demo") {
      const planner = createDemoPlanner({ network: { ...this.network, name: this.networkName }, privateContext: ctx.privateContext });
      const reply = await planner.complete({
        messages,
        tools: tools.map((t) => ({ name: t.function.name })),
        onDelta: (text) => this.emit({ type: "delta", agent: agentName, text, source: "demo" }),
        context: {
          agent: agentName,
          peerTools: tools.filter((t) => t.function.name.startsWith("ask_")).map((t) => ({ name: t.function.name })),
        },
      });
      return reply;
    }

    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), this.budgets.model_timeout_ms);
    const onOuterAbort = () => timeout.abort();
    ctx.signal?.addEventListener("abort", onOuterAbort, { once: true });
    try {
      const reply = await completeWithOpenAI({
        messages,
        tools,
        model: this.inference.model,
        baseUrl: this.inference.baseUrl,
        apiKey: this.inference.apiKey,
        signal: timeout.signal,
        onDelta: (text) => this.emit({ type: "delta", agent: agentName, text }),
      });
      return reply;
    } catch (error) {
      const providerError =
        error instanceof ProviderError
          ? error
          : new ProviderError("provider_error", redact(error?.message || String(error), this.inference.apiKey));
      throw new RuntimeError("provider_error", providerError.message, {
        code: providerError.code,
        ...providerError.detail,
      });
    } finally {
      clearTimeout(timer);
      ctx.signal?.removeEventListener("abort", onOuterAbort);
    }
  }

  /**
   * @param {string} toolName
   * @param {object} args
   * @param {object} ctx
   * @param {string} caller
   */
  async _dispatch(toolName, args, ctx, caller) {
    if (this.graph.agents.has(toolName)) {
      const childRequest =
        typeof args.request === "string" && args.request.trim() ? args.request : JSON.stringify(args);
      try {
        const result = await this._runAgent(toolName, childRequest, {
          ...ctx,
          depth: ctx.depth + 1,
          privateContext: ctx.privateContext,
        });
        return { status: "succeeded", agent: toolName, text: result.text };
      } catch (error) {
        if (error instanceof RuntimeError) {
          return { status: "error", code: error.code, reason: error.message };
        }
        throw error;
      }
    }

    if (toolName.startsWith("website_")) {
      const name = toolName.slice("website_".length);
      return this._callAction(name, args, ctx);
    }

    if (toolName.startsWith("ask_")) {
      const link = this.graph.peerLinks.find((l) => `ask_${slug(l.network)}` === toolName);
      if (!link) return { status: "error", reason: `No declared peer link matches "${toolName}".` };
      return this._callPeer(link, args, ctx);
    }

    return { status: "error", reason: `Unknown tool "${toolName}". The runtime fails closed.` };
  }

  /**
   * @param {string} name
   * @param {object} args
   * @param {object} ctx
   */
  async _callAction(name, args, ctx) {
    if (!this.enabledActionNames().includes(name)) {
      return { status: "error", reason: `Site action "${name}" is not enabled by the manifest.` };
    }
    const action = this.actions.get(name);
    const check = validateValue(action.inputSchema, args, "$");
    if (!check.valid) {
      return {
        status: "invalid_arguments",
        reason: describeErrors(check.errors),
        errors: check.errors,
      };
    }

    if (action.effect !== "read") {
      const key = `${name}:${JSON.stringify(args)}`;
      if (ctx.unknownWrites.has(key)) {
        return {
          status: "blocked",
          reason: "An identical write already has an unknown outcome in this run. The runtime will not repeat it.",
        };
      }
      const approval = await this.confirm({
        action: name,
        effect: action.effect,
        description: action.description,
        destination: globalThis.location?.origin || this.describe().origin,
        args,
      });
      const allow = typeof approval === "object" ? approval.allow : approval;
      if (!allow) {
        this.emit({ type: "action_cancelled", action: name, args });
        return { status: "cancelled", reason: "The visitor declined. Nothing changed." };
      }
    }

    const timeoutMs = action.timeoutMs || this.budgets.action_timeout_ms;
    let timer;
    try {
      const result = await Promise.race([
        Promise.resolve().then(() => action.execute(args, { privateContext: ctx.privateContext, signal: ctx.signal })),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(Symbol.for("timeout")), timeoutMs);
        }),
      ]);
      if (result === Symbol.for("timeout")) {
        if (action.effect === "read") {
          return { status: "error", reason: `"${name}" timed out after ${timeoutMs} ms. Nothing was changed.` };
        }
        const key = `${name}:${JSON.stringify(args)}`;
        ctx.unknownWrites.set(key, true);
        return {
          status: "unknown",
          reason: `"${name}" did not answer within ${timeoutMs} ms. It may or may not have completed. Check the page; the runtime will not retry it.`,
        };
      }
      this.actionLog.push({ name, effect: action.effect, args, at: this.now() });
      return { status: "succeeded", effect: action.effect, result };
    } catch (error) {
      if (action.effect === "read") {
        return { status: "error", reason: redact(error?.message || String(error)) };
      }
      const key = `${name}:${JSON.stringify(args)}`;
      ctx.unknownWrites.set(key, true);
      return {
        status: "unknown",
        reason: `"${name}" failed after it started (${redact(error?.message || String(error))}). The outcome is unknown; it will not be retried.`,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Is this peer URL allowed by the manifest?
   * @param {string} url
   * @returns {{allowed: boolean, reason?: string, origin?: string}}
   */
  peerAllowed(url) {
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      return { allowed: false, reason: "The peer link is not a valid absolute URL." };
    }
    if (!/^https?:$/.test(parsed.protocol)) return { allowed: false, reason: "Peer links must use http(s)." };
    const origin = parsed.origin;
    const policy = this.manifest?.peer_policy || { mode: "closed", deny_origins: [] };
    const denied = (policy.deny_origins || []).map((o) => String(o).replace(/\/+$/, ""));
    if (denied.includes(origin)) {
      return { allowed: false, reason: `${origin} is on the publisher's deny list.`, origin };
    }
    if (!this.allowPeers) {
      return { allowed: false, reason: "This runtime instance may not compose further peer networks.", origin };
    }
    if (policy.mode === "open") return { allowed: true, origin };
    const selfOrigin = (() => {
      try {
        return new URL(this.manifestUrl, globalThis.location?.href || "http://127.0.0.1/").origin;
      } catch {
        return "";
      }
    })();
    const allowed = (this.manifest?.allowed_peers || []).map((entry) => String(entry).replace(/\/+$/, ""));
    const ok = allowed.some((entry) => {
      if (entry === "self") return origin === selfOrigin;
      if (entry === origin) return true;
      if (url === entry || url.startsWith(`${entry}/`)) return true;
      return false;
    });
    if (!ok) {
      return {
        allowed: false,
        reason: `${origin} is not in allowed_peers, and the published peer policy is "${policy.mode}".`,
        origin,
      };
    }
    return { allowed: true, origin };
  }

  /**
   * Load a peer network by the URL convention: the last path component is the
   * network name and the preceding path is the site base.
   * @param {string} url
   * @returns {Promise<{manifestUrl: string, manifest: object, network: object, name: string, frontMan: string}>}
   */
  async _fetchPeerNetwork(url) {
    if (this._peerNetworks.has(url)) return this._peerNetworks.get(url);
    const parsed = new URL(url);
    const segments = parsed.pathname.split("/").filter(Boolean);
    const name = decodeURIComponent(segments.pop() || "");
    if (!name) throw new RuntimeError("peer_unreachable", "The peer URL has no network name as its last path component.");
    const basePath = segments.length ? `/${segments.join("/")}/` : "/";
    const manifestUrl = new URL(`${basePath}agent-manifest.json`, parsed.origin).href;

    let response;
    try {
      response = await this.fetchImpl(manifestUrl, { credentials: "omit", mode: "cors" });
    } catch (error) {
      throw new RuntimeError(
        "peer_unreachable",
        `${originOf(manifestUrl)} did not allow this origin to read agent-manifest.json (CORS or network error).`,
        { cause: redact(error?.message || String(error)) },
      );
    }
    const finalUrl = response.url || manifestUrl;
    if (originOf(finalUrl) !== parsed.origin) {
      // A redirect to another origin is a new destination and would bypass the
      // consent the visitor gave for this origin. Fail closed instead.
      throw new RuntimeError(
        "peer_redirect",
        `${originOf(manifestUrl)} redirected the peer manifest to ${originOf(finalUrl)}. The runtime will not follow a cross-origin redirect; add and approve that origin explicitly.`,
      );
    }
    if (!response.ok) {
      throw new RuntimeError("peer_unreachable", `${originOf(manifestUrl)} answered ${response.status} for agent-manifest.json.`);
    }
    const manifest = await response.json();
    const manifestCheck = validateManifest(manifest);
    if (manifestCheck.errors.length) {
      throw new RuntimeError("peer_invalid", "The partner manifest is not conforming.", { errors: manifestCheck.errors });
    }
    const entry = manifest.networks.find((n) => n.name === name);
    if (!entry) {
      throw new RuntimeError("peer_invalid", `${originOf(manifestUrl)} publishes no network named "${name}".`, {
        networks: manifest.networks.map((n) => n.name),
      });
    }
    const networkUrl = new URL(entry.hocon, manifestUrl).href;
    const networkResponse = await this.fetchImpl(networkUrl, { credentials: "omit", mode: "cors" });
    if (!networkResponse.ok) {
      throw new RuntimeError("peer_unreachable", `${originOf(networkUrl)} answered ${networkResponse.status} for ${entry.hocon}.`);
    }
    const network = await networkResponse.json();
    const check = validateNetwork(network, { frontMan: entry.front_man });
    if (check.errors.length) {
      throw new RuntimeError("peer_invalid", `The partner network "${name}" failed validation.`, { errors: check.errors });
    }
    const loaded = { manifestUrl, manifest, network, name, frontMan: entry.front_man };
    this._peerNetworks.set(url, loaded);
    return loaded;
  }

  /**
   * @param {object} link
   * @param {object} args
   * @param {object} ctx
   */
  async _callPeer(link, args, ctx) {
    if (ctx.compositionDepth >= this.budgets.max_composition_depth) {
      return {
        status: "denied",
        reason: `Composition depth limit (${this.budgets.max_composition_depth}) reached; a peer may not load another peer.`,
      };
    }
    if (ctx.shared.remoteCalls >= this.budgets.max_remote_calls) {
      return { status: "error", reason: `Remote call limit (${this.budgets.max_remote_calls}) reached.` };
    }
    const policy = this.peerAllowed(link.url);
    if (!policy.allowed) {
      this.emit({ type: "peer_denied", url: link.url, reason: policy.reason });
      return { status: "denied", reason: policy.reason, origin: policy.origin };
    }
    const origin = policy.origin;
    if (!this.approvedOrigins.has(origin)) {
      const request = {
        origin,
        url: link.url,
        network: link.network,
        purpose: `Load the partner agent network "${link.network}" and run it here, in this browser, so it can answer with your model.`,
        request: "GET agent-manifest.json, then GET the published network file. No credential is sent.",
        allowed_fields: [...(link.allowed_private_fields || [])],
        private_fields: Object.keys(ctx.privateContext || {}),
      };
      this.emit({ type: "consent_request", ...request });
      const answer = await this.consent(request);
      const allow = typeof answer === "object" ? answer.allow : answer;
      const remember = typeof answer === "object" ? answer.remember : true;
      if (!allow) {
        return { status: "denied", reason: `The visitor declined to contact ${origin}. Nothing was sent.`, origin };
      }
      // A plain `true` remembers the origin for this session; passing
      // {allow, remember:false} asks again on the next call.
      if (remember) this.approvedOrigins.add(origin);
    }

    ctx.shared.remoteCalls += 1;

    let peer;
    try {
      peer = await this._fetchPeerNetwork(link.url);
    } catch (error) {
      const runtimeError = error instanceof RuntimeError ? error : new RuntimeError("peer_unreachable", String(error?.message || error));
      this.emit({ type: "peer_error", url: link.url, code: runtimeError.code, message: runtimeError.message, detail: runtimeError.detail });
      return { status: "error", code: runtimeError.code, reason: runtimeError.message, origin };
    }

    const allowedFields = new Set(link.allowed_private_fields || []);
    const withheld = [];
    for (const key of Object.keys(ctx.privateContext || {})) {
      if (!allowedFields.has(key)) withheld.push(key);
    }
    const sanitised = sanitisePeerArgs(args, allowedFields, ctx.privateContext);
    if (sanitised.removed.length > 0) {
      this.emit({ type: "peer_sanitised", url: link.url, removed: sanitised.removed });
    }
    // A field may arrive from the visitor record or from the tool call itself.
    // Either way, only a field named on the link's allow-list is forwarded.
    const shared = {};
    for (const key of allowedFields) {
      const fromContext = ctx.privateContext?.[key];
      const fromArgs = sanitised.args?.[key];
      const value = fromContext !== undefined && fromContext !== null && fromContext !== "" ? fromContext : fromArgs;
      if (value !== undefined && value !== null && value !== "") shared[key] = value;
    }

    this.emit({
      type: "peer_loaded",
      url: link.url,
      origin,
      network: peer.name,
      shared_fields: Object.keys(shared),
      withheld_fields: withheld,
    });

    const peerRuntime = new AgenticRuntime({
      manifest: peer.manifest,
      manifestUrl: peer.manifestUrl,
      networkName: peer.name,
      network: peer.network,
      inference: this.inference, // router-only disclosure: the caller's router stays active
      budgets: { ...this.budgets },
      privateContext: shared,
      allowPeers: false,
      fetchImpl: this.fetchImpl,
      now: this.now,
      onEvent: (event) => this.emit({ ...event, peer: peer.name, peerOrigin: origin }),
      // A peer has no same-origin actions on the caller; the runtime supplies none.
      confirm: async () => false,
      consent: async () => false,
      approvedOrigins: [],
    });
    peerRuntime._acceptNetwork(peer.network, peer.frontMan);

    const cleanArgs = sanitised.args;
    const request =
      typeof cleanArgs.request === "string" && cleanArgs.request.trim() ? cleanArgs.request : JSON.stringify(cleanArgs);
    const result = await peerRuntime.run(request, {
      depth: 0,
      compositionDepth: ctx.compositionDepth + 1,
      parent: ctx,
      deadline: ctx.deadline,
      privateContext: shared,
      privateLabel: `allow-listed fields for ${origin}`,
      sharedFieldLine: Object.keys(shared).join(", ") || "none",
    });

    if (!result.ok) {
      return {
        status: "error",
        code: result.error?.code || "peer_error",
        reason: result.error?.message || "The partner network stopped with an error.",
        origin,
      };
    }
    return {
      status: "succeeded",
      peer: peer.name,
      origin,
      text: result.text,
      shared_fields: shared,
      withheld_fields: withheld,
    };
  }
}

/**
 * @param {string} url
 * @returns {string}
 */
/**
 * Strip private context from a peer tool call before anything leaves the origin.
 * The model may only pass fields named on the link's allow-list; anything else
 * that matches a withheld visitor field is removed or redacted, and the removal
 * is reported to the page.
 * @param {object} args
 * @param {Set<string>} allowedFields
 * @param {object} privateContext
 * @returns {{args: object, removed: string[]}}
 */
export function sanitisePeerArgs(args, allowedFields, privateContext) {
  const removed = [];
  const clone = JSON.parse(JSON.stringify(args ?? {}));
  const withheld = Object.entries(privateContext || {}).filter(
    ([key, value]) => !allowedFields.has(key) && typeof value === "string" && value.trim().length >= 3,
  );
  const redactString = (text) => {
    let out = text;
    for (const [key, value] of withheld) {
      if (out.includes(value)) {
        out = out.split(value).join("[withheld]");
        removed.push(key);
      }
    }
    return out;
  };
  const walk = (value, key) => {
    if (typeof value === "string") return redactString(value);
    if (Array.isArray(value)) return value.map((item) => walk(item, key));
    if (isObject(value)) {
      const next = {};
      for (const [childKey, child] of Object.entries(value)) {
        if (privateContext && Object.prototype.hasOwnProperty.call(privateContext, childKey) && !allowedFields.has(childKey)) {
          removed.push(childKey);
          continue;
        }
        next[childKey] = walk(child, childKey);
      }
      return next;
    }
    return value;
  };
  const clean = {};
  for (const [key, value] of Object.entries(clone)) {
    if (privateContext && Object.prototype.hasOwnProperty.call(privateContext, key) && !allowedFields.has(key)) {
      removed.push(key);
      continue;
    }
    clean[key] = walk(value, key);
  }
  return { args: clean, removed: [...new Set(removed)] };
}

function originOf(url) {
  try {
    return new URL(url).origin;
  } catch {
    return url;
  }
}
