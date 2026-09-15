# OPS — 接入层日志规范（T-301）

> 应用层做得再干净，Nginx / CDN 的默认日志会把 IP + 时间 + 路径补回来。
> 本文件是 T-107（埋点分层）在接入层的对应措施：用户行为不留个体轨迹，
> 从基础设施这一层就要守住。纯配置问题，成本近零，不做则 T-107 白做。

---

## 1. Nginx：IP 截断至网段

默认 `$remote_addr` 记录完整 IP，等于给每个请求留了身份。
自定义 `log_format`，IPv4 截断至 /24，IPv6 截断至 /48：

```nginx
map $remote_addr $anon_ip {
    # IPv4：保留前三段（/24）
    '~^(?P<v4>\d+\.\d+\.\d+)\.\d+$'  '$v4.0';
    # IPv6：保留前三组（/48）
    '~^(?P<v6>[0-9a-fA-F:]{1,14}):'  '$v6::';
    default                           '0.0.0.0';
}

log_format anonymized '$anon_ip - [$time_local] "$request" $status $body_bytes_sent';
access_log /var/log/nginx/access.log anonymized;
```

- 网段粒度足以支撑「地域分布」「异常流量」分析，不足以定位个人。
- `X-Forwarded-For` 若启用，同样只取截断后的最左一跳，禁止整链落盘。

## 2. 访问日志不与任何 token 同表存储

- 访问日志（access log）与认证凭据（session token、API key、翻译 clientRef
  的原文关联表）**必须物理分表、分库或分存储桶**。
- 禁止在 URL query 中传递 token（会进 access log）；一律走 Header。
- 日志采集管道（如 filebeat）不得配置 join 到含 token 的表。

## 3. 保留期上限与自动轮转

- 访问日志保留期上限 **7 天**，到期自动删除，不做「先存着以后再说」。
- logrotate 配置示例：

```
/var/log/nginx/*.log {
    daily
    rotate 7
    compress
    missingok
    notifempty
    postrotate
        [ -f /var/run/nginx.pid ] && kill -USR1 $(cat /var/run/nginx.pid)
    endscript
}
```

- 聚合计数（T-107 的 AggregateCounter）可长期保留 —— 那是无标识统计，不是日志。

## 4. CDN 侧默认日志：字段清单与关闭方式

CDN 默认日志往往比 Nginx 更全（含完整 UA、referer、边缘节点 IP），需逐一处理：

**Cloudflare**
- 默认：Logpush 关闭状态下不留存完整日志；若开启 Logpush，字段集包含
  `ClientIP`、`ClientRequestUserAgent`、`EdgePathingSrc` 等。
- 处理：不开启 Logpush；如必须开启，dataset 字段集中移除 `ClientIP`
  （或只保留 Geo 国家码），存储目标设为 7 天自动过期桶。
- `Rocket Loader` / `Zaraz` 等注入类功能默认关闭。

**阿里云 CDN / DCDN**
- 默认：离线日志下载保留 30 天，字段含完整 client IP、UA、referer。
- 处理：关闭离线日志下载；实时日志如投递 SLS，投递配置中用加工规则
  对 `client_ip` 做网段截断、删除 `http_user_agent` 原文（只留解析后的
  浏览器大类），SLS logstore 设置 TTL = 7 天。

## 5. 崩溃上报 SDK：逐项确认清单

接入任何崩溃上报（Sentry 类 / 自建）前，逐项确认并在本表登记：

| 项 | 是否携带 | 处理方式 |
|---|---|---|
| 地理位置（GPS / IP 定位） | 待确认 | 携带即拒接，或 SDK 配置关闭 |
| 设备指纹（IMEI / IDFA / Android ID） | 待确认 | 携带即拒接 |
| 用户路径（breadcrumbs / 页面栈） | 待确认 | 只保留错误栈，关闭行为 breadcrumbs |
| 请求头（可能含 token） | 待确认 | 配置 sanitize，默认剔除 Authorization / Cookie |
| 用户 ID 字段 | 待确认 | 不设置；SDK 的 `setUser` API 禁用 |

结论必须是「全部不携带」才允许接入；任何一项为「是」且无法关闭，换自建
最小化上报（只报错误栈 + 版本 + 机型大类）。

## 6. 广告与分析 SDK

- **广告 SDK 一律不接**。平台定位（信息服务 + 服务履约）不依赖广告收入，
  接入即引入身份追踪，与 T-107 直接冲突。
- **第三方分析 SDK（GA / 友盟类）不接**。行为统计改用自建无标识聚合：
  `@xcrossify/core` 的 `AggregateTelemetry`（日桶 + metric + 内容维度，无用户维度）。
- 出站链接（如商户外部主页）不做中转域名、不做点击统计；
  若业务必须了解商户点击量，只做日聚合计数（`metric='merchant.outbound'`，
  dimension=subjectId），不落点击者任何信息。

---

## 变更记录

| 日期 | 变更 |
|---|---|
| 2026-08-15 | 初版（T-301，对应 OPTIMIZATION-v0.3.1） |
