# 火山方舟向量渠道插件

单文件 provider 插件（`plugin.js`），给 new-api 的 **type-61（任务插件）渠道** 提供火山方舟的文本向量、多模态向量与重排能力，客户端仍用 OpenAI 协议：

| 客户端路径 | 上游路径 | 说明 |
| --- | --- | --- |
| `POST /v1/embeddings` | `/embeddings` 或 `/embeddings/multimodal` | 按模型名/输入形态自动选择 |
| `POST /v1/rerank` | `/rerank` | `documents` 字符串数组转成 `{type:"text",text}` |
| `POST /api/v3/embeddings/multimodal` | `/embeddings/multimodal` | 原生路由，请求体原样转发，保留 `sparse_embedding` / `instructions` / `multi_embedding` |

前两条是 `converter: "plugin"` 的常规中转路由，由插件的三个 convert 钩子完成请求与响应的双向转换；响应里保留上游 `usage`，计费交给宿主。第三条是插件声明的原生路由（`meta.routes`），body 不经过 OpenAI 结构体反序列化，方舟私有字段因此能存活。

## 安装

1. 安装，二选一：
   - **市场安装**：控制台 → 插件 → 市场来源加一条第三方源 `https://raw.githubusercontent.com/scccy/new-api-plugin-volcengine-vector/main/index.json`，再在市场里安装 `scccy_volcengine_vector`（社区/第三方源要求 key 带作者 GitHub 名下划线前缀，所以 key 是这个形状）。
   - **直接上传**：上传 `plugin.js`；或 `POST /api/plugin/task`（RootAuth），body 为 `{"source": "<plugin.js 全文>"}`。上传时宿主会编译并校验 meta，字段写错会直接报错。
2. 新建渠道，类型选 **任务插件 / Task Plugin**，绑定插件 `scccy_volcengine_vector`。
3. 渠道字段：
   - **Base URL**：留空即插件默认 `https://ark.cn-beijing.volces.com/api/v3`；
   - **密钥**：方舟 API Key（`Authorization: Bearer`）；
   - **模型**：`doubao-embedding-text-240515`、`doubao-embedding-large-text-250515`、`doubao-embedding-vision-250615`、`doubao-embedding-vision-251215`、`doubao-rerank-250615`，也可以直接填 Endpoint ID（`ep-...`）。
4. 渠道高级设置里的插件路由：`/v1/embeddings`、`/v1/rerank` 是常规中转路由，`/api/v3/embeddings/multimodal` 是原生路由（都默认开启）。

## 调用

```bash
# 文本向量
curl "$BASE/v1/embeddings" -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{"model":"doubao-embedding-large-text-250515","input":["天很蓝","海很深"]}'

# 多模态向量（文本 + 图片；text/image_url/video_url 混合）
curl "$BASE/v1/embeddings" -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{"model":"doubao-embedding-vision-251215","input":[
        {"type":"text","text":"描述这张图"},
        {"type":"image_url","image_url":{"url":"https://example.com/a.png"}}],
      "dimensions":2048}'

# 重排
curl "$BASE/v1/rerank" -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{"model":"doubao-rerank-250615","query":"哪个方案更省钱","documents":["方案A","方案B"],"top_n":2}'
```

字符串输入配上 vision 模型会包成 `[{type:"text",text}]` 发往多模态端点；带图片/视频对象时无论模型名都走多模态端点。

插件配置（渠道表单里的「插件配置」）：

- **所有模型都走多模态端点**：给名称看不出类型的 Endpoint ID 用；
- **默认 instructions**：多模态端点未收到 instructions 时补上（官方文档强调它会改变向量语义，不要留默认值当生产用）。请求体里的 `instructions` 优先。

## 原生 Ark 路由（稀疏向量、instructions、多向量）

`/v1/embeddings` 的请求体先被宿主按 OpenAI 结构体反序列化，`sparse_embedding`、`instructions`、`multi_embedding` 这些方舟私有字段在插件拿到之前就没了。要带这些参数，走插件声明的原生路由：

```bash
curl "$BASE/api/v3/embeddings/multimodal" -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{"model":"doubao-embedding-vision","input":[{"type":"text","text":"天很蓝"}],
       "sparse_embedding":{"type":"enabled"}}'
```

- **路径必须与插件声明一致**（`/api/v3/embeddings/multimodal`，挂在渠道 Base URL 之后），网关侧不做任何改写：模型名、`dimensions`、`instructions`、`sparse_embedding`、`multi_embedding` 全部由方舟校验，参数写错会收到方舟自己的 400（例如 `param: "sparse_embedding.type"`），不会被网关提前吞掉。
- **body 是原样转发的**：宿主把客户端 JSON 交给插件的 `buildSubmitRequest`，再由渠道鉴权、日志、重试链路发往上游。抓包对照过——客户端发的每一个字段（包括插件压根不认识的 `unknown_field_xyz`）都出现在上游请求里，只有 JSON 键顺序变了（宿主把 body 解成通用 JSON 再序列化）。
- **模型范围**：由插件 `meta.models` 决定（`doubao-embedding-vision`、`doubao-embedding-vision-250615`、`doubao-embedding-vision-251215` 等已声明）。用 Endpoint ID（`ep-...`）时不用改插件：渠道里把声明模型「模型重定向」到你的 Endpoint ID，插件会把 body 里的 `model` 换成重定向后的值再发出去（实测上游收到 `model: "ep-20250101-abcde"`，其余字段不动）。
- **响应原样返回**：`data` 是方舟的单对象（`{embedding, sparse_embedding?, multi_embedding?, object}`），不是 OpenAI 的 `data[]`；`usage.prompt_tokens_details` 也保留。
- **计费走任务计价**：这条路由是任务型提交，需要给插件配自己的价格，否则请求会被拒（`Model ... has no task price for plugin ...`）。插件声明了 `prompt_tokens` 用量事实，价格表达式按 1M token 美元写，例如：

  ```json
  {"scccy_volcengine_vector::doubao-embedding-vision": "tier(\"base\", u(\"prompt_tokens\") * 0.4 / 1000000)"}
  ```

  用 `PUT /api/option/` 写 `billing_setting.plugin_billing_expr`，或在控制台的模型定价里给该插件单独配价。提交时预留 0（token 数只有方舟知道），完成时按上游 `usage.prompt_tokens` 结算。

## 火山方舟订阅套餐的 Base URL

| 套餐 | Base URL | 说明 |
| --- | --- | --- |
| 普通按量 API | `https://ark.cn-beijing.volces.com/api/v3` | 插件默认值 |
| Agent Plan | `https://ark.cn-beijing.volces.com/api/plan/v3` | 向量/多模态等 Agent 场景接口 |
| Coding Plan | `https://ark.cn-beijing.volces.com/api/coding`（Claude）/ `https://ark.cn-beijing.volces.com/api/coding/v3`（OpenAI 兼容） | 仓库内已有 `doubao-coding-plan` 渠道常量 |

套餐地址只是渠道 Base URL 不同，插件不用改。注意：

- 普通 `/api/v3` **不消耗**套餐额度，会按普通 API 另行计费；套餐额度只在对应套餐的 Base URL 上抵扣。
- 套餐额度限制在官方客户端/AI 工具内使用，直接用套餐 Base URL + Key 调 API 有被判滥用、停订甚至封号的风险（第三方评测与官方提示口径一致）。
- 模型前缀是否需要 `agentplan/` 一类写法，公开资料互相冲突，以控制台复制的模型名和 Base URL 页面为准。

## 已知限制

- 多模态端点一次请求只产生**一个**向量，所以 `input` 传 parts 数组（如文字 + 图片）是「一次输入」，融合是正常的；而给多模态端点传多个字符串（批量）时上游仍只回一个向量，插件会返回 400 说明一次只发一条输入，而不是把同一个向量错标成多条。
- 插件不能自行拆批（一次客户端请求只对应一次上游请求，链式请求上限 32 次），所以批处理能力完全取决于上游端点行为。
- `sparse_embedding`、`multi_embedding`、`instructions` 不属于 OpenAI 请求/响应结构：走 `/v1/embeddings` 会被宿主丢弃（请求里传了也不生效，响应里也不会出现），要这些能力请走上面的原生路由。
- 多模态端点不返回 `usage` 时，宿主按请求估算计费；原生路由拿不到 `usage.prompt_tokens` 时任务不记账。

## 验证

- `new-api plugin lint volcengine-vector/plugin.js` → `plugin scccy_volcengine_vector@1.1.0 is valid`。
- `router/volcengine_vector_plugin_test.go` 用仓库自带的 relay harness 注册真实 `plugin.js`，经网关打到假方舟上游，覆盖：文本批量走 `/embeddings` 且按上游 `prompt_tokens` 计费、多模态 parts 走 `/embeddings/multimodal`（响应 `data` 单对象归一成数组）、多模态批量返回 400、rerank 的 `documents` 改写与响应归一、上游 400 错误透出。跑法：`go test ./router -run TestVolcengineVectorPluginRelay`。
- 原生路由用真实方舟 plan key 做过端到端对照（容器内起完整 new-api，走 `POST /api/v3/embeddings/multimodal`）：
  - `sparse_embedding:{"type":"enabled"}` → 200，`data.sparse_embedding` 是 7 维数组；
  - `sparse_embedding:{"type":"bogus_xyz"}` → 方舟 400 `param: "sparse_embedding.type"`（证明参数原样到达上游）；
  - `instructions` + `multi_embedding:{"type":"enabled"}` → 200，`data.multi_embedding` 数组；
  - 文本 + 图片 parts + `dimensions:1024` → 200，1024 维，`usage.prompt_tokens_details.image_tokens=1312`；
  - 同样的 `sparse_embedding` 走 `/v1/embeddings` → 200 但响应里没有 `sparse_embedding`（复现宿主结构体丢字段）。