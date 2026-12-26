# KeyCycler (Pro)

基于 Cloudflare Workers、SQLite-backed Durable Objects、D1 和 Queues，调度已获授权的上游凭据。每个已装载、可用集合稳定的分片以单一游标轮换；ACTIVE 与 UNKNOWN 不再分优先级。此保证不包括未进热池的条目、分片之间不等容量或实例重启后的未保存租约。

## 架构概览

- Worker `/v1/*`：在发送上游请求之前最多查 3 个不同分片；拿到租约后检查共享暂停，最多请求上游 1 次，不重放客户端请求体。
- 每个 `KeyShardV2`：持久热池、按序发放、最小发放间隔和定时补池。游标分批写本地 SQLite，不写 D1。旧版未到期的本地冷却记录继续生效；最小间隔仍是内存状态，重启会重置。
- 同一现有 DO 命名空间内的一个专用对象：维护未知/共享限流域的暂停截止时间，不增加 Cloudflare 绑定，不读取 D1。正常请求多一次 DO 检查；单实例协调可能限制吞吐。
- D1 `keys`：导入、启停及长期状态；按分片分页增补。满池正常发放不读写 D1。状态变更仍经 Queue；只有明确成功才提升 UNKNOWN，只有明确 `invalid_api_key` 本地停用。D1 状态通知不是同步。
- 未知/共享额度：429 原样转发，并尊重上游等待时间，暂停同一部署的后续请求。403 等正常权限错误不会触发换凭据或批量停用。无可信的额度归属时不会假设不同 Key 可以另开额度。

这是按授权范围分配普通流量的工具，不替代上游限流或入口鉴权。请独立限制对代理与管理入口的访问，不要提交真实凭据。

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
curl -X POST "https://<your-worker>/admin/keys/import" \\
  -H "Authorization: Bearer $ADMIN_TOKEN" \\
  -H "Content-Type: text/plain" \\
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
curl "https://<your-worker>/v1/chat/completions" \\
  -H "Content-Type: application/json" \\
  -d '{
    "model": "gpt-4o-mini",
    "messages": [{"role":"user","content":"hi"}]
  }'
```

### 3) 查看统计

```bash
curl "https://<your-worker>/admin/stats" \\
  -H "Authorization: Bearer $ADMIN_TOKEN"
```

### 4) 禁用/启用 Keys

禁用（会同步通知 DO 立即移出热池）：

```bash
curl -X POST "https://<your-worker>/admin/keys/disable" \\
  -H "Authorization: Bearer $ADMIN_TOKEN" \\
  -H "Content-Type: application/json" \\
  -d '{"key_ids":["<sha256hex>","<sha256hex>"]}'
```

启用：

```bash
curl -X POST "https://<your-worker>/admin/keys/enable" \\
  -H "Authorization: Bearer $ADMIN_TOKEN" \\
  -H "Content-Type: application/json" \\
  -d '{"key_ids":["<sha256hex>"]}'
```

## 可调参数（环境变量）

- `DEFAULT_RPM` 默认 3。它是单条目的最小间隔，不替代上游整体限制。
- `EXPECTED_GLOBAL_RPS`、`SAFETY` 用于计算每片目标热池，不是对线上吞吐的承诺。
- `MAX_POOL_SIZE` 默认/硬上限 2,000，限制新增热池成员的总数。历史超过此值的已存成员不会在升级时被删掉。
- `MIN_POOL_SIZE`、`REFILL_BATCH`、`INITIAL_FILL` 默认 200。一次补库最多 12 页，空池缺货会退避；导入和显式启用的条目须进入轮换池才会被选到。
- `INITIAL_FILL_TIMEOUT_MS` 默认 3,000；到期先返回预热失败，补库可以继续。

## 升级检查

1. 这是行为变化：旧版本收到 429/部分 4xx 会重放；此版本按单请求最多一次上游和共享暂停执行。不要让旧代理与新版本同时处理同一流量。
2. 正式切换前停止旧流量并清空旧版 `key-events` 队列。旧消息没有观测时间，升级后不会应用。停用失败返回待同步的分片，不代表本地缓存已经更新；成功的停用不会被旧晋升事件撤销。
3. DO 表自行迁移，仍使用 `KeyShardV2`，无新增 D1 schema/绑定。老版未过期的本地排除记录继续查；不要在无隔离测试和回退预案的情况下部署。DO 容量与跨地区时延需用自己的合法工作负载做验收。
4. 如果队列不可用，明确失效的 Key 在该分片本地仍停用（管理员可重新启用）；D1 管理统计可能暂时不一致，现版本不会自动补发丢失的事件。共享暂停检查失败关闭请求；暂停写入失败只能保留触发实例的临时状态。已经通过检查并发出的请求不能撤回。
5. 单个 Worker 实例的分片候选按独立顺序轮换；每个请求只查三个候选。稀疏分片或临时不可用时，即使其他分片有可用条目也可能返回 503。本版本没有全局严格公平保证。

## 离线验证

在干净的本地副本里使用 Node 24：

```sh
npm test
npm run --silent bench:rotation
npm ci
npm run test:worker
```

基准从 Git 历史读取原版 `a6d6acf`；浅克隆可设 `BASE_REPO` 为包含原始文件的副本。测试通过实际导出的入口运行，凭据、上游和生产服务都不参与。
