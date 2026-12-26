# KeyCycler

基于 Cloudflare Workers 与 KV 的多 Key 公平轮换与自动故障转移代理。

## 行为和特性

- **公平轮换**：加载时去掉空行、首尾空白与重复 Key；每个 Worker 实例首次处理请求时做一次 Fisher-Yates 洗牌，随后按单一游标顺序循环，并在异步读取 KV 前同步预留槽位，避免并发请求争抢同一个 Key 或因跳过冷却 Key 导致后续 Key 权重倾斜。
- **单 Key 冷却与自动故障转移**：请求体在入口缓冲一次，最多扫描 15 个不同 Key：
  - `429`（限流）：解析 `Retry-After` / `x-ratelimit-reset-*`（支持复合时长如 `2m3s` 与 HTTP-date），限制在 60 秒 ~ 24 小时之间，通过 `ctx.waitUntil` 异步写入该 Key 的 KV 冷却并记录本地即时退避，然后自动切换下一个健康 Key 重试。
  - `insufficient_quota`（无论 429 还是 401/403）：将该 Key 写入 24 小时冷却（`quota`），自动切换下一个健康 Key 重试。
  - `401`，以及明确属于 Key 本身不可用的 `403`（如 `account_deactivated`、`organization_disabled`、`invalid_api_key`）：将该 Key 写入 24 小时冷却（`invalid`），自动切换下一个健康 Key 重试。
  - 其他请求级 / 网关 / 模型权限类 `403`：原样返回给客户端，不冷却 Key，也不切换重试，避免一次越权请求把多把健康 Key 拉黑。
  - 上游明确返回的 `5xx`：不冷却 Key（共享故障不是 Key 的问题），最多尝试 3 次后把最后一次错误返回客户端。
  - 网络错误 / 超时：上游可能已经处理了该 POST，因此不重放、不冷却 Key，直接把 500 返回客户端；其他 `4xx`（如 400）直接返回不重试。
  - 本地长冷却（如 24 小时的 `quota` / `invalid`）在 60 秒传播保护期之后会重新查询 KV；若 KV 中的冷却已被手动删除，热实例会立即恢复使用该 Key。并发写入同一 Key 的冷却时保留更长的截止时间。
- **安全细节**：不打印任何 Key 前缀日志；上游请求固定 `redirect: 'manual'` 防止凭据随重定向泄露；超时定时器在 `finally` 中清理。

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

### 5. 更新 wrangler.toml

将上一步得到的 KV ID 填入 `wrangler.toml`：

```toml
[[kv_namespaces]]
binding = "COOL"
id = "your-production-kv-id"
preview_id = "your-preview-kv-id"
```

### 6. 本地开发与部署

```bash
npm run dev
npm run deploy
```

## 离线验证

```sh
npm test
npm run --silent bench:rotation
```

`bench:rotation` 默认用 `git show` 读取固定提交的旧版 worker 做对比。浅克隆或源码压缩包里没有这段历史时，基准对比会自动跳过，只运行当前版本的断言；也可以用 `BASE_WORKER=/path/to/original/src/worker.js` 显式提供旧版文件。

```sh
npm ci
npm run test:worker
```
