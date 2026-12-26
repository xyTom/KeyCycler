# KeyCycler (Pro)

基于 Cloudflare Workers、SQLite-backed Durable Objects、D1 和 Queues 的多 Key 轮换与故障转移代理。每个分片内的热池使用单一游标轮换（ACTIVE 与 UNKNOWN 平权，不再出现一半 Key 永远轮不到的问题），并在单 Key 触发限流或失效时自动切换至健康 Key。

## 架构概览

- Worker `/v1/*`：最多尝试 3 次故障转移（每次最多探测 3 个不同分片，稀疏分片场景下可回退到当前分片中的其他健康 Key）。请求体在入口缓冲一次以便在单 Key 失败时自动重试，并设置 `redirect: "manual"` 防止凭据随重定向泄露。
- 每个 `KeyShardV2`：持久热池、单一环形游标按序发放、最小发放间隔、单 Key 持久化 429 冷却（指数退避，TTL 上限 24 小时）、定时补池与空库退避。游标分批写本地 SQLite，满池正常发放不读写 D1。
- 状态一致性：DO 内部通过 `key_override` 表与 `membershipRevision` 防止并发 D1 补池或迟到的 Queue 事件覆盖管理员禁用/启用操作；即便 Queue 暂时不可用，本地已标记失效的 Key 也不会在重启后被重新发放。
- D1 `keys`：导入（自动去重与格式校验）、启停（分片同步失败明确返回 503 与 `pending_shards`）及长期状态；状态变更经 Queue 异步写回 D1，并通过 `observed_at` 时间戳防旧事件回滚。
- 多 Key 容错策略：
  - `429`（限流）：仅对该 Key 写入单 Key 冷却（解析 `Retry-After` / `x-ratelimit-reset-*` 含复合时长如 `2m3s` 与 HTTP-date，并限制在 1 秒 ~ 24 小时之间，连续 429 指数退避），自动切换下一个健康 Key 重试。
  - `insufficient_quota`（无论 429 还是 401/403）：将该 Key 标记为 `QUOTA` 并移出热池，自动切换下一个健康 Key 重试。
  - 其他 `401` / `403`（含 `invalid_api_key`、`account_deactivated` 等）：将该 Key 标记为 `INVALID` 并移出热池，自动切换下一个健康 Key 重试。
  - `5xx` / 网络异常：对该 Key 设置短时内存退避，自动切换下一个健康 Key 重试；其他 `4xx`（如 400）直接透传不重试。

请独立限制对代理与管理入口的访问，不要提交真实凭据。

## 部署步骤

### 1) 安装依赖

```bash
npm install
```

### 2) 创建 D1 数据库

```bash
npx wrangler d1 create keycycler
```

把输出里的 `database_id` 填到 `wrangler.toml` 的 `[[d1_databases]]`。

### 3) 应用迁移

远端（生产）：

```bash
npx wrangler d1 migrations apply keycycler --remote
```

本地开发：

```bash
npx wrangler d1 migrations apply keycycler --local
```

### 4) 创建 Queue

```bash
npx wrangler queues create key-events
```

### 5) 配置 Secrets

```bash
npx wrangler secret put ADMIN_TOKEN
npx wrangler secret put AI_GATEWAY_ACCOUNT_ID
npx wrangler secret put AI_GATEWAY_NAME
```

说明：
- `ADMIN_TOKEN`：管理接口鉴权
- `AI_GATEWAY_ACCOUNT_ID`：Cloudflare AI Gateway account/project id
- `AI_GATEWAY_NAME`：你在 AI Gateway 里创建的 gateway 名称（示例：`openai-worker`）

### 6) 部署

```bash
npm run deploy
```

## 使用方法

### 1) 导入 Keys（分批）

一次最多建议 1 万行（服务端会截断），建议客户端循环调用导完 100 万。

```bash
curl -X POST "https://<your-worker>/admin/keys/import" \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "Content-Type: text/plain" \
  --data-binary @openai_keys.txt
```

分批导入脚本：

```bash
export WORKER="https://<your-worker>"
export ADMIN_TOKEN="<your_admin_token>"

split -l 10000 your_openai_keys.txt keys_part_
for f in keys_part_*; do
  curl -sS -X POST "$WORKER/admin/keys/import" \
    -H "Authorization: Bearer $ADMIN_TOKEN" \
    -H "Content-Type: text/plain" \
    --data-binary "@$f"
done
```

### 2) 作为 OpenAI 代理使用

```bash
curl "https://<your-worker>/v1/chat/completions" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "gpt-4o-mini",
    "messages": [{"role":"user","content":"hi"}]
  }'
```

### 3) 查看统计

```bash
curl "https://<your-worker>/admin/stats" \
  -H "Authorization: Bearer $ADMIN_TOKEN"
```

### 4) 禁用/启用 Keys

禁用（会同步通知 DO 立即移出热池）：

```bash
curl -X POST "https://<your-worker>/admin/keys/disable" \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"key_ids":["<sha256hex>","<sha256hex>"]}'
```

启用：

```bash
curl -X POST "https://<your-worker>/admin/keys/enable" \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"key_ids":["<sha256hex>"]}'
```

## 可调参数（环境变量）

- `DEFAULT_RPM` 默认 3（单 Key 最小发放间隔）。
- `EXPECTED_GLOBAL_RPS`、`SAFETY` 用于计算每片目标热池。
- `MAX_POOL_SIZE` 默认/硬上限 2,000，限制新增热池成员的总数。历史超过此值的已存成员不会在升级时被删掉。
- `MIN_POOL_SIZE`、`REFILL_BATCH`、`INITIAL_FILL` 默认 200。一次补库最多 12 页，空池缺货会自动退避。
- `INITIAL_FILL_TIMEOUT_MS` 默认 3,000；到期先返回预热失败，补库可在后台继续。

## 升级检查

1. 正式切换前建议先清空旧版 `key-events` 队列。旧消息没有 `observed_at` 时间戳，升级后会被忽略以防回滚新状态。
2. DO 表自动从 v1 迁移至 v2（新增 `key_override` 表），仍使用 `KeyShardV2`，无需新增 D1 schema 或 Cloudflare 绑定；旧版未过期的单 Key 冷却记录继续生效。
3. 管理员禁用/启用如遇部分分片同步失败，接口会明确返回 503 及 `pending_shards`，便于重试。

## 离线验证

在干净的本地副本里使用 Node 24：

```sh
npm test
npm run --silent bench:rotation
npm ci
npm run test:worker
```
