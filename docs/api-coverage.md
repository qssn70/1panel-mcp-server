# 1Panel v2 API 覆盖率

> 本覆盖率基于 1Panel v2.6.1 上游源码快照，尚未经真实 1Panel 实例逐接口实测。

以 HTTP 方法和归一化路径为统计单位。专用终端接管表示接口归属，不代表已验证终端连通性。

| 统计项 | 数量 |
| --- | ---: |
| 上游操作 | 850 |
| 模块 | 60 |
| 已生成 MCP 工具 | 841 |
| 专用终端工具接管 | 3 |
| 仅登录会话（excluded_session_only） | 3 |
| 暂不支持的 WebSocket | 3 |

- 可用 API 覆盖率为 **100%**（844/844），排除仅登录会话和暂不支持的 WebSocket，计入终端接管。
- 可用 HTTP 接口生成率为 **100%**（841/841）。
- 仅排除登录会话、保留全部 WebSocket 时，覆盖率为 **99.65%**（844/847）。

## 未生成通用工具的操作

- `GET /core/script/run` 暂不支持此 WebSocket 代理
- `GET /hosts/terminal/container` 由专用终端工具接管
- `GET /hosts/terminal/local` 由专用终端工具接管
- `GET /hosts/terminal/ssh` 由专用终端工具接管
- `GET /process/ws` 暂不支持此 WebSocket 代理
- `GET /vms/console/ws` 暂不支持此 WebSocket 代理
- `POST /core/auth/api/generate` 生成或重置旧版密钥必须使用登录会话，拒绝 API Key
- `POST /core/auth/api/keys/reveal` 查看独立密钥明文必须使用登录会话，拒绝 API Key
- `POST /core/auth/api/update` 更新旧版密钥配置必须使用登录会话，拒绝 API Key

## 工具权限与风险分布

| 类别 | 等级 | 工具数 |
| --- | --- | ---: |
| 权限 | readonly | 376 |
| 权限 | manual | 0 |
| 权限 | maintenance | 286 |
| 权限 | admin | 179 |
| 风险 | low | 376 |
| 风险 | medium | 286 |
| 风险 | high | 155 |
| 风险 | critical | 24 |

## 模块明细

| 模块 | 标识 | 总数 | 已生成 | 终端接管 | 仅登录会话 | 暂不支持 WS |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| ACME 账户 | acme | 4 | 4 | 0 | 0 | 0 |
| 人工智能 | ai | 102 | 102 | 0 | 0 | 0 |
| 告警 | alert | 16 | 16 | 0 | 0 | 0 |
| 接口密钥 | api_key | 7 | 6 | 0 | 1 | 0 |
| 应用商店 | app | 33 | 33 | 0 | 0 | 0 |
| 身份认证 | auth | 16 | 14 | 0 | 2 | 0 |
| 备份账户 | backup | 26 | 26 | 0 | 0 | 0 |
| 证书颁发机构 | ca | 9 | 9 | 0 | 0 | 0 |
| 病毒扫描 | clam | 12 | 12 | 0 | 0 | 0 |
| 快捷命令 | command | 9 | 9 | 0 | 0 | 0 |
| 计划任务 | cronjob | 16 | 16 | 0 | 0 | 0 |
| 概览 | dashboard | 16 | 16 | 0 | 0 | 0 |
| 数据库 | database | 9 | 9 | 0 | 0 | 0 |
| 数据库通用配置 | db_common | 3 | 3 | 0 | 0 | 0 |
| 系统设备 | device | 12 | 12 | 0 | 0 | 0 |
| 运行诊断 | diagnostics | 6 | 6 | 0 | 0 | 0 |
| 磁盘管理 | disk | 4 | 4 | 0 | 0 | 0 |
| 域名解析 | dns | 4 | 4 | 0 | 0 | 0 |
| 容器 | docker | 28 | 28 | 0 | 0 | 0 |
| 容器编排 | docker_compose | 7 | 7 | 0 | 0 | 0 |
| 容器引擎 | docker_engine | 8 | 8 | 0 | 0 | 0 |
| 容器镜像 | docker_image | 10 | 10 | 0 | 0 | 0 |
| 容器网络 | docker_network | 4 | 4 | 0 | 0 | 0 |
| 镜像仓库 | docker_repo | 6 | 6 | 0 | 0 | 0 |
| 编排模板 | docker_template | 6 | 6 | 0 | 0 | 0 |
| 数据卷 | docker_volume | 4 | 4 | 0 | 0 | 0 |
| 网站域名 | domain | 4 | 4 | 0 | 0 | 0 |
| 防暴力破解 | fail2ban | 7 | 7 | 0 | 0 | 0 |
| 文件管理 | file | 60 | 60 | 0 | 0 | 0 |
| 防火墙 | firewall | 27 | 27 | 0 | 0 | 0 |
| 文件传输 | ftp | 8 | 8 | 0 | 0 | 0 |
| 系统分组 | group | 8 | 8 | 0 | 0 | 0 |
| 健康检查 | health | 1 | 1 | 0 | 0 | 0 |
| 主机 | host | 10 | 10 | 0 | 0 | 0 |
| 主机工具 | host_tool | 9 | 9 | 0 | 0 | 0 |
| 网站加密访问 | https | 2 | 2 | 0 | 0 | 0 |
| 日志 | logs | 7 | 7 | 0 | 0 | 0 |
| MCP 服务 | mcp | 11 | 11 | 0 | 0 | 0 |
| 菜单设置 | menu | 1 | 1 | 0 | 0 | 0 |
| MongoDB 数据库 | mongodb | 11 | 11 | 0 | 0 | 0 |
| 监控 | monitor | 7 | 7 | 0 | 0 | 0 |
| MySQL 数据库 | mysql | 23 | 23 | 0 | 0 | 0 |
| 主机网络 | network | 7 | 7 | 0 | 0 | 0 |
| 网站服务器配置 | nginx | 4 | 4 | 0 | 0 | 0 |
| 网页服务器 | openresty | 10 | 10 | 0 | 0 | 0 |
| 网站 PHP 配置 | php | 1 | 1 | 0 | 0 | 0 |
| PHP 扩展 | php_ext | 4 | 4 | 0 | 0 | 0 |
| PostgreSQL 数据库 | postgresql | 9 | 9 | 0 | 0 | 0 |
| 进程 | process | 4 | 3 | 0 | 0 | 1 |
| Redis 数据库 | redis | 8 | 8 | 0 | 0 | 0 |
| 运行环境 | runtime | 25 | 25 | 0 | 0 | 0 |
| 脚本库 | script | 6 | 5 | 0 | 0 | 1 |
| 远程登录 | ssh | 13 | 13 | 0 | 0 | 0 |
| SSL 证书 | ssl | 14 | 14 | 0 | 0 | 0 |
| 系统设置 | system | 52 | 52 | 0 | 0 | 0 |
| 任务日志 | task_log | 3 | 3 | 0 | 0 | 0 |
| 终端 | terminal | 6 | 3 | 3 | 0 | 0 |
| 虚拟机 | vm | 41 | 40 | 0 | 0 | 1 |
| 网站 | website | 59 | 59 | 0 | 0 | 0 |
| 网站模板 | website_template | 11 | 11 | 0 | 0 | 0 |

## 调用时需要单独处理的请求

以下特殊映射由生成目录和执行器共同处理。覆盖率统计工具定义，实际调用仍需在目标面板验证。

- `POST /containers/operate` 将容器删除动作 `delete` 转换为上游的 `remove`。
- `POST /core/auth/login` 将 `EntranceCode` 作为独立请求头发送。
- `POST /core/commands/upload` 将 `file_base64` 解码到表单的 `file` 字段，文件名取自 `filename`。
- `POST /toolbox/clean` 的请求体是数组，发送时需要取出 `request` 字段的值。
- `POST /websites/ssl/upload/file` 需要分别解码 `privateKeyFile` 和 `certificateFile` 并组成多文件表单。
- `POST /databases/pg/{database}/load` 和 `POST /files/read/{type}` 的路径与请求体存在同名字段，需要同时填入两处。

## 重新生成与对比

默认从 `specs/upstream/docs.go` 生成。抓取命令只更新 `specs/upstream/swagger-v2.json`，保留 Go 基线。

```sh
pnpm run spec:generate
pnpm run spec:coverage --out docs/api-coverage.md
# 从 GitHub 或面板抓取，二选一
pnpm run spec:fetch --source github
# pnpm run spec:fetch --url https://panel.example.com
pnpm run spec:diff --old specs/upstream/docs.go --new specs/upstream/swagger-v2.json
pnpm run spec:generate --input specs/upstream/swagger-v2.json
```
