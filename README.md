# KeyCycler

基于 Cloudflare Workers 与 KV 的授权凭据轮换。普通请求在一个存活的 Worker 实例中按轮次分配；收到限流响应不会更换凭据重放请求。

## 行为和边界

- 去掉空行、行首尾空白和重复凭据。每个实例首次处理请求时随机洗牌一次，再按顺序循环。每次读取 KV 前同步预留位置，避免并发请求争抢同一个游标。
- 轮次保证只针对单个存活实例、名单和可用状态稳定、读取正常的连续分配。不同实例或重启不共享游标；并发返回顺序、成功次数、费用与 Token 使用量不保证相同。
- 每个请求最多检查 15 个不同位置。窗口内全不可用则返回 503，即使窗口外还有其他候选。KV 故障也返回 503。
- 每个请求最多调用一次上游。原样返回上游 429，不假设多个凭据有独立额度。401/403、服务端错误和超时不会引发跨凭据重放。转发请求体与响应流，不打印凭据片段。
- 本服务不替代调用方鉴权。部署前请独立限制访问，且只使用获授权、允许处理相同数据的项目和网关。不要将凭据文件签入版本库。

## 部署步骤

### 1. 克隆项目

```bash
git clone <your-repo-url>
cd KeyCycler
```

### 2. 安装依赖

```bash
npm install
```

### 3. 配置 OpenAI Keys

编辑 `src/openai_keys.txt` 文件，每行放一个 OpenAI API Key：

```
sk-your-openai-key-1
sk-your-openai-key-2
sk-your-openai-key-3
```

### 4. 创建 KV 命名空间

```bash
# 创建生产环境 KV
npm run kv:create

# 创建预览环境 KV
npm run kv:create-preview
```

执行后会得到类似输出：
```
🌀 Creating namespace with title "openai-key-rotator-kv-COOL"
✨ Success!
Add the following to your configuration file in your kv_namespaces array:
{ binding = "COOL", id = "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx" }
```

### 5. 更新 wrangler.toml

将上一步得到的 KV ID 填入 `wrangler.toml`：

```toml
[[kv_namespaces]]
binding = "COOL"
id = "your-production-kv-id"
preview_id = "your-preview-kv-id"
```

### 6. 本地开发

```bash
npm run dev
```

访问 `http://localhost:8787` 测试

### 7. 部署到生产

```bash
npm run deploy
```

## 使用方法

部署后，你的 Worker 会获得一个 URL（如 `https://your-worker.your-subdomain.workers.dev`）。

直接将这个 URL 作为 OpenAI API 的代理使用：

```bash
curl https://your-worker.your-subdomain.workers.dev/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{
    "model": "gpt-3.5-turbo",
    "messages": [{"role": "user", "content": "Hello!"}]
  }'
```

或在代码中使用：

```javascript
const response = await fetch('https://your-worker.your-subdomain.workers.dev/v1/chat/completions', {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
  },
  body: JSON.stringify({
    model: 'gpt-3.5-turbo',
    messages: [{ role: 'user', content: 'Hello!' }]
  })
});
```

## KV 与限流策略

默认兼容历史逐条排除记录。第一次批读本条状态和共享暂停标记，一次调用按两个键计费；继续检查其他位置时每个位置再读一次。正常分配不需要写游标，不使用 D1。

仅当名单完全由静态文件定义，且不存在旧记录或并行的逐条写入器时，才可显式设 `KEYCYCLER_POOL=static-only`。该模式不读取逐条状态，所以旧环境默认不要启用；须先让旧标记安全到期并确认没有其他排除记录。每次正常请求只读取共享暂停标记，仍尊重相同限流规则。

429 的冷却优先读取 `Retry-After` 秒数或 HTTP 日期；否则取请求和 Token 重置时长中更长的一个。最少 60 秒，不截断较长等待时间。在当前实例中立即记录，并写入共享 KV 标记。写失败保留本实例保护并记录不含凭据的错误。KV 为最终一致，跨地域缓存、写冲突和进行中的请求可能造成差异；如必须强一致，应使用统一协调器而非依赖 KV。

## 本地验证

使用 Node 24。在仓库根目录执行：

```bash
npm test
npm run bench:rotation
# 使用锁文件中的 Miniflare 做真实本地 Worker 入口验证
npm ci
npm run test:worker
```

以上测试不使用凭据文件，不调用真实上游。基准从 Git 历史读取 `a0c50756679c4a018af778fb9095176525e2dc3e` 的原版 Worker；浅克隆可通过 `BASE_WORKER` 指定原始文件路径，脚本会核对 SHA-256。

## 许可证

MIT License
