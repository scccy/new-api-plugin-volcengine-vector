// Volcengine Ark vector relay: text embeddings, multimodal embeddings and
// rerank behind the standard OpenAI paths, plus a native Ark embeddings route
// for the vendor-only request fields the OpenAI body cannot carry.
//
// The relay part uses converter "plugin" so one endpoint decision can pick
// between Ark's two embedding endpoints: the multimodal model family and every
// request that carries image or video parts go to /embeddings/multimodal,
// everything else to the OpenAI-shaped /embeddings.
//
// sparse_embedding, instructions and multi_embedding are not OpenAI fields, so
// the relay path never sees them: the host decodes /v1/embeddings into its own
// request struct first. The task part therefore declares Ark's native
// /api/v3/embeddings/multimodal route, whose JSON body reaches the decoder
// untouched and is forwarded as is.

export const meta = {
  apiVersion: 1,
  key: "scccy_volcengine_vector",
  name: { en: "Volcengine Vector", zh: "火山方舟向量" },
  description: {
    en: "Text, multimodal and rerank models of Volcengine Ark over the OpenAI embedding and rerank paths",
    zh: "通过 OpenAI 向量与重排接口调用火山方舟的文本、多模态向量和重排模型",
  },
  version: "1.1.0",
  author: { name: "scccy", url: "https://github.com/scccy" },
  website: "https://github.com/scccy/new-api-plugin-volcengine-vector",
  baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
  fetchMode: "per_task",
  keyHint: { en: "Ark API Key", zh: "方舟 API Key" },
  // The native route is a task, so its price is the plugin's own expression
  // over these facts: an administrator prices it per million prompt tokens.
  usageSchema: {
    prompt_tokens: {
      type: "number",
      unit: "token",
      description: { en: "Prompt token unit price", zh: "输入 token 单价" },
    },
  },
  usageExamples: [{ label: "text · 20 prompt tokens", facts: { prompt_tokens: 20 } }],
  channelConfig: {
    type: "object",
    properties: {
      multimodalEndpoint: {
        type: "boolean",
        title: { en: "Multimodal endpoint for every model", zh: "所有模型都走多模态端点" },
        description: {
          en: "Send every embedding request to /embeddings/multimodal, for an Endpoint ID whose model name does not identify it",
          zh: "所有向量请求都发往 /embeddings/multimodal，用于名称看不出类型的 Endpoint ID",
        },
        default: false,
      },
      instructions: {
        type: "string",
        format: "textarea",
        title: { en: "Default instructions", zh: "默认 instructions" },
        description: {
          en: "Sent as instructions to the multimodal endpoint when the request carries none; it changes the vector meaning",
          zh: "请求未携带 instructions 时发往多模态端点；它会改变向量的语义",
        },
      },
    },
  },
  models: [
    "doubao-embedding-text-240515",
    "doubao-embedding-large-text-240915",
    "doubao-embedding-large-text-250515",
    "doubao-embedding-vision",
    "doubao-embedding-vision-250615",
    "doubao-embedding-vision-251215",
    "doubao-rerank-250615",
  ],
  relay: [
    { incoming_path: "/v1/embeddings", upstream_path: "/embeddings", converter: "plugin" },
    { incoming_path: "/v1/rerank", upstream_path: "/rerank", converter: "plugin" },
  ],
  // Ark's own path, whose body is not decoded into an OpenAI struct: the
  // vendor-only fields survive to buildSubmitRequest. The vendor answers
  // synchronously, so the route keeps no result and replies in the same call.
  // No models are declared: the route serves every model and Endpoint ID the
  // channel offers, and the vendor judges the model name.
  routes: [
    {
      method: "POST",
      path: "/api/v3/embeddings/multimodal",
      type: "submit",
      decode: "createEmbedding",
      render: "embeddingResult",
      retainResult: false,
    },
  ],
};

// The multimodal endpoint may fuse every part of one request into a single
// vector, so the reply shape decides: a list of vectors is passed through, one
// vector for a multi-part input is refused instead of mislabelled.
const MULTIMODAL_MODEL = /(embedding[-_]vision|multimodal|vl[-_]embedding)/i;

function fail(status, message) {
  return { error: { status: status, message: message } };
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// parts turns one client input element into an Ark multimodal part, or null
// when the element names a type Ark does not take.
function part(item) {
  if (typeof item === "string") return { type: "text", text: item };
  if (!isObject(item)) return null;
  if (item.type === "text") {
    const text = typeof item.text === "string" ? item.text : "";
    return { type: "text", text: text };
  }
  if (item.type === "image_url") {
    const url = typeof item.image_url === "string" ? item.image_url : item.image_url && item.image_url.url;
    return typeof url === "string" && url !== "" ? { type: "image_url", image_url: { url: url } } : null;
  }
  if (item.type === "video_url") {
    const url = typeof item.video_url === "string" ? item.video_url : item.video_url && item.video_url.url;
    return typeof url === "string" && url !== "" ? { type: "video_url", video_url: { url: url } } : null;
  }
  return null;
}

function multimodalParts(input) {
  const items = Array.isArray(input) ? input : [input];
  const parts = [];
  for (const item of items) {
    const converted = part(item);
    if (converted === null) return null;
    parts.push(converted);
  }
  return parts;
}

// usageFor keeps the upstream accounting the host bills from, dropping fields
// that are absent so an unaccounted reply stays unaccounted.
function usageFor(usage) {
  if (!isObject(usage)) return undefined;
  const prompt = usage.prompt_tokens;
  const total = usage.total_tokens === undefined ? prompt : usage.total_tokens;
  if (typeof prompt !== "number" && typeof total !== "number") return undefined;
  return {
    prompt_tokens: typeof prompt === "number" ? prompt : total,
    total_tokens: typeof total === "number" ? total : prompt,
  };
}

function embeddingItems(raw) {
  if (Array.isArray(raw.data)) return raw.data;
  if (isObject(raw.data)) return [raw.data];
  return [];
}

export function convertRequest(ctx, request) {
  const client = isObject(request.body) ? request.body : {};
  const model = typeof client.model === "string" && client.model !== "" ? client.model : request.model;

  if (ctx.path === "/v1/rerank") {
    if (typeof client.query !== "string" || client.query === "") {
      throw new Error("query is required");
    }
    if (!Array.isArray(client.documents) || client.documents.length === 0) {
      throw new Error("documents must be a non-empty array");
    }
    const documents = client.documents.map(function (document) {
      if (typeof document === "string") return { type: "text", text: document };
      const converted = part(document);
      if (converted === null) throw new Error("documents must be text, image_url or video_url objects");
      return converted;
    });
    const body = { model: model, query: client.query, documents: documents };
    if (typeof client.top_n === "number") body.top_n = client.top_n;
    if (typeof client.return_documents === "boolean") body.return_documents = client.return_documents;
    return { body: body, path: "/rerank", state: { count: documents.length } };
  }

  // An array of parts describes one input; an array of strings is a batch. The
  // multimodal endpoint embeds one input per request, so a batch there is
  // refused rather than answered with a single vector under the wrong labels.
  const inputItems = client.input === undefined ? [] : Array.isArray(client.input) ? client.input : [client.input];
  const parts = client.input === undefined ? null : multimodalParts(client.input);
  const partsMode = inputItems.some(isObject);
  const units = partsMode ? 1 : inputItems.length;
  const config = isObject(ctx.config) ? ctx.config : {};
  const multimodal = config.multimodalEndpoint === true || MULTIMODAL_MODEL.test(model) || partsMode;
  const body = { model: model };
  if (multimodal) {
    if (parts === null) throw new Error("input must be text, image_url or video_url parts");
    body.input = parts;
    if (typeof client.dimensions === "number") body.dimensions = client.dimensions;
    if (typeof client.encoding_format === "string") body.encoding_format = client.encoding_format;
    if (typeof client.instructions === "string" && client.instructions !== "") body.instructions = client.instructions;
    else if (typeof config.instructions === "string" && config.instructions !== "") body.instructions = config.instructions;
    return { body: body, path: "/embeddings/multimodal", state: { units: units } };
  }
  if (client.input === undefined) throw new Error("input is required");
  body.input = client.input;
  if (typeof client.encoding_format === "string") body.encoding_format = client.encoding_format;
  if (typeof client.dimensions === "number") body.dimensions = client.dimensions;
  if (typeof client.user === "string") body.user = client.user;
  return { body: body, path: "/embeddings", state: { units: units } };
}

export function convertResponse(ctx, response) {
  let raw;
  try {
    raw = JSON.parse(response.body);
  } catch (e) {
    if (response.status >= 400) {
      return fail(response.status, "upstream returned status " + response.status);
    }
    throw new Error("upstream returned a body that is not JSON");
  }
  if (response.status >= 400 || isObject(raw.error)) {
    const error = isObject(raw.error) ? raw.error : raw;
    const message = typeof error.message === "string" ? error.message : "upstream returned status " + response.status;
    return fail(response.status >= 400 ? response.status : 502, message);
  }

  if (ctx.path === "/v1/rerank") {
    const results = Array.isArray(raw.results) ? raw.results : [];
    const reply = {
      results: results.map(function (result, index) {
        const item = {
          index: typeof result.index === "number" ? result.index : index,
          relevance_score: typeof result.relevance_score === "number" ? result.relevance_score : 0,
        };
        if (result.document !== undefined) item.document = result.document;
        return item;
      }),
    };
    if (typeof raw.id === "string") reply.id = raw.id;
    if (typeof raw.model === "string") reply.model = raw.model;
    const usage = usageFor(raw.usage);
    if (usage !== undefined) reply.usage = usage;
    return { body: reply };
  }

  const items = embeddingItems(raw);
  if (items.length === 0) throw new Error("upstream reply carries no embedding");
  const units = ctx.state && typeof ctx.state.units === "number" ? ctx.state.units : items.length;
  if (items.length !== units) {
    return fail(
      400,
      "the multimodal endpoint embeds one input per request, and it returned " +
        items.length +
        " vectors for " +
        units +
        " inputs; send one text or one parts array per request",
    );
  }
  const reply = {
    object: "list",
    data: items.map(function (item, index) {
      const vector = item.embedding !== undefined ? item.embedding : item.embeddings;
      if (vector === undefined) throw new Error("upstream embedding item has no embedding");
      return { object: "embedding", index: typeof item.index === "number" ? item.index : index, embedding: vector };
    }),
  };
  if (typeof raw.model === "string") reply.model = raw.model;
  if (typeof raw.id === "string") reply.id = raw.id;
  if (typeof raw.created === "number") reply.created = raw.created;
  const usage = usageFor(raw.usage);
  if (usage !== undefined) reply.usage = usage;
  return { body: reply };
}

// Embeddings and rerank are not streamed; the hook exists because a
// converter "plugin" route requires all three, and forwards anything the
// upstream sends as a stream unchanged.
export function convertStreamEvent(ctx, input) {
  if (input.done) return { events: [] };
  if (typeof input.data !== "string") return { events: [] };
  let value;
  try {
    value = JSON.parse(input.data);
  } catch (e) {
    return { events: [{ data: input.data }] };
  }
  return { events: [{ event: input.event, data: value }] };
}

// The native route keeps Ark's body whole. Only the model is read, so the
// vendor validates every other field, including the ones OpenAI has no place
// for, on the request that reaches it.
export const native = {
  createEmbedding: function (ctx) {
    if (!ctx.body || ctx.body.kind !== "json") throw new Error("JSON body required");
    const body = ctx.body.value;
    if (!isObject(body)) throw new Error("request body must be an object");
    const model = typeof body.model === "string" ? body.model.trim() : "";
    if (model === "") throw new Error("model is required");
    return { kind: "submit", model: model, requestBody: body };
  },
  // Ark's own reply, dense and sparse vectors alike, is the client's reply.
  embeddingResult: function (ctx, task) {
    return isObject(task.data) ? task.data : {};
  },
  error: function (ctx, error) {
    const code = typeof error.code === "string" && error.code !== "" ? error.code : "upstream_error";
    return { error: { code: code, message: error.message } };
  },
};

export function buildSubmitRequest(ctx) {
  const base = typeof ctx.baseUrl === "string" && ctx.baseUrl !== "" ? ctx.baseUrl.replace(/\/+$/, "") : meta.baseUrl;
  const body = isObject(ctx.requestBody) ? ctx.requestBody : null;
  if (body === null) throw new Error("request body must be an object");
  // The body is forwarded as it arrived; only model may differ, so a channel
  // model mapping (a declared model name to an Endpoint ID) reaches Ark.
  const upstream = typeof ctx.upstreamModel === "string" && ctx.upstreamModel !== "" ? ctx.upstreamModel : body.model;
  const forwarded = Object.assign({}, body, { model: upstream });
  return {
    url: base + "/embeddings/multimodal",
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      Authorization: "Bearer " + ctx.apiKey,
    },
    body: forwarded,
    rewriteModel: upstream,
  };
}

// Ark answers this endpoint in the same call, so every submission is terminal
// on arrival and the query hooks never run: they exist because a task part
// requires them, and report that there is nothing to poll.
export function buildQueryRequest(ctx) {
  throw new Error("the multimodal embeddings endpoint answers synchronously; there is no task to query");
}

export function parseTaskResult(ctx, body) {
  const status = isObject(body) && typeof body.status === "string" ? body.status : "";
  const known = ["SUCCESS", "FAILURE", "IN_PROGRESS"];
  return { status: known.includes(status) ? status : "UNKNOWN" };
}

// Ark answers this endpoint in the same call, so the task is terminal as soon
// as the reply is parsed; retainResult: false drops it after the reply is sent.
export function parseSubmitResponse(ctx, resp) {
  const body = resp.body;
  if (!isObject(body)) throw new Error("upstream returned a body that is not a JSON object");
  const taskId = typeof ctx.publicTaskId === "string" ? ctx.publicTaskId : "";
  if (taskId === "") throw new Error("missing gateway task id");
  return { taskId: taskId, taskData: body, immediate: { status: "SUCCESS", progress: "100%" } };
}

// The vendor reports the prompt token count it billed, so the task settles on
// that number; a reply without usage leaves the task unaccounted.
export function extractUsageOnComplete(ctx, result, taskData) {
  const usage = isObject(taskData) ? taskData.usage : undefined;
  if (!isObject(usage)) return null;
  const prompt = usage.prompt_tokens;
  if (typeof prompt !== "number" || !Number.isFinite(prompt) || prompt < 0) return null;
  return { prompt_tokens: prompt };
}

// Nothing is known before Ark answers: the token count is the vendor's own
// number, so the request reserves nothing and settlement charges what the reply
// reports.
export function extractUsage(ctx) {
  return { prompt_tokens: 0 };
}