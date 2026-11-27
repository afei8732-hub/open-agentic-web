/**
 * OpenAI-compatible chat provider.
 *
 * Any router that implements POST {base_url}/chat/completions with streaming
 * tool calls works: OpenAI, Otari, a local gateway, or a self-hosted vLLM.
 *
 * The credential is used in exactly one place, the Authorization header of the
 * request to the selected router. It is never added to a URL, a manifest, a
 * prompt, a tool argument, a trace or a peer request.
 */

export class ProviderError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {object} [detail]
   */
  constructor(code, message, detail = {}) {
    super(message);
    this.name = "ProviderError";
    this.code = code;
    this.detail = detail;
  }
}

/**
 * @param {string} baseUrl
 * @returns {string}
 */
export function chatCompletionsUrl(baseUrl) {
  const trimmed = String(baseUrl || "").trim().replace(/\/+$/, "");
  if (!trimmed) throw new ProviderError("router_missing", "Set a router base URL first.");
  if (/\/chat\/completions$/.test(trimmed)) return trimmed;
  return `${trimmed}/chat/completions`;
}

/**
 * Strip anything that looks like a credential from a message we show to the user.
 * @param {string} text
 * @param {string} [key]
 * @returns {string}
 */
export function redact(text, key) {
  let out = String(text || "");
  if (key && key.length >= 6) out = out.split(key).join("[redacted]");
  return out.replace(/\b(sk|key|Bearer)[-_A-Za-z0-9]{8,}\b/g, "[redacted]");
}

/**
 * @param {object} args
 * @param {object[]} args.messages
 * @param {object[]} args.tools
 * @param {string} args.model
 * @param {string} args.baseUrl
 * @param {string} args.apiKey
 * @param {(chunk: string) => void} [args.onDelta]
 * @param {AbortSignal} [args.signal]
 * @returns {Promise<{text: string, tool_calls: object[], usage?: object}>}
 */
export async function completeWithOpenAI({ messages, tools, model, baseUrl, apiKey, onDelta, signal, temperature = 0.2 }) {
  if (!model) throw new ProviderError("model_missing", "Choose a model name in Settings.");
  const url = chatCompletionsUrl(baseUrl);
  const body = {
    model,
    messages,
    stream: true,
    temperature,
  };
  if (Array.isArray(tools) && tools.length > 0) {
    body.tools = tools;
    body.tool_choice = "auto";
  }

  let response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(body),
      signal,
      // The key must not travel to any other origin, and the request is not a
      // credentialed browser request: no cookies are sent.
      credentials: "omit",
      mode: "cors",
    });
  } catch (error) {
    if (error?.name === "AbortError") throw new ProviderError("aborted", "The model request was stopped.");
    throw new ProviderError(
      "router_unreachable",
      `Could not reach ${url}. Check the base URL and that the router allows browser (CORS) requests.`,
      { cause: String(error?.message || error) },
    );
  }

  if (!response.ok) {
    let detail = "";
    try {
      detail = await response.text();
    } catch {
      detail = "";
    }
    throw new ProviderError(
      "router_error",
      `The router answered ${response.status}. ${redact(detail, apiKey).slice(0, 400)}`,
      { status: response.status },
    );
  }

  const contentType = response.headers.get("content-type") || "";
  if (!contentType.includes("text/event-stream") || !response.body) {
    const json = await response.json();
    const choice = json.choices?.[0]?.message || {};
    const text = choice.content || "";
    if (text) onDelta?.(text);
    return {
      text,
      tool_calls: (choice.tool_calls || []).map((call, index) => ({
        id: call.id || `call_${index}`,
        type: "function",
        function: { name: call.function?.name || "", arguments: call.function?.arguments || "{}" },
      })),
      usage: json.usage,
    };
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let text = "";
  const calls = [];
  let usage;

  const handleEvent = (raw) => {
    const dataLines = raw
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim());
    for (const data of dataLines) {
      if (!data || data === "[DONE]") continue;
      let event;
      try {
        event = JSON.parse(data);
      } catch {
        continue;
      }
      if (event.usage) usage = event.usage;
      const delta = event.choices?.[0]?.delta;
      if (!delta) continue;
      if (typeof delta.content === "string" && delta.content.length > 0) {
        text += delta.content;
        onDelta?.(delta.content);
      }
      for (const part of delta.tool_calls || []) {
        const index = part.index ?? calls.length;
        if (!calls[index]) {
          calls[index] = { id: "", type: "function", function: { name: "", arguments: "" } };
        }
        if (part.id) calls[index].id = part.id;
        if (part.function?.name) calls[index].function.name += part.function.name;
        if (part.function?.arguments) calls[index].function.arguments += part.function.arguments;
      }
    }
  };

  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let split;
    while ((split = buffer.indexOf("\n\n")) !== -1) {
      const chunk = buffer.slice(0, split);
      buffer = buffer.slice(split + 2);
      handleEvent(chunk);
    }
  }
  if (buffer.trim()) handleEvent(buffer);

  const tool_calls = calls
    .filter(Boolean)
    .map((call, index) => ({
      id: call.id || `call_${index}`,
      type: "function",
      function: { name: call.function.name, arguments: call.function.arguments || "{}" },
    }))
    .filter((call) => call.function.name);

  return { text, tool_calls, usage };
}
