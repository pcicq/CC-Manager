# AGENTS.md

## Project Summary
CC-Manager 是信用卡管理工具（Docker 版）：卡种数据库 + 我的持卡 + 消费/权益记录 + 年费到期提醒，并能从 QQ 邮箱同步信用卡账单邮件到账单流水与消费记录。

## Tech Stack
- Node.js >= 24，原生 `http` 模块，**运行时零 npm 依赖**；`jsdom` 仅作为 `devDependencies` 供 `tools/ui-test.js` 用，不进容器
- 业务数据落 `data/cc-manager.db`（Node 内置 `node:sqlite`，KV 表）；邮箱配置/同步状态仍为独立 JSON 文件；IMAP4 客户端、MIME 解码、PDF 文本提取均为手写实现
- 容器基于 `node:24-alpine`，单阶段构建，无 `node_modules`

## Repository Layout
- `server/`：后端。`index.js` 入口、`routes.js` 路由、`db.js` SQLite 存储（KV 表 + 隔离表）、`imap.js` 邮件抓取、`mailbill.js` 账单解析、`mailimport.js` 同步链路、`pdftext.js` PDF 文本提取
- `public/`：前端单页（`index.html` / `app.js` / `style.css`）
- `tools/`：可直接运行的测试与运维脚本（`node tools/xxx-test.js`）
- `test/`：端到端冒烟脚本
- `data/`：运行时数据（`cc-manager.db` 业务库、`imapConfig.json` 授权码、`mailState.json` 同步状态），不入 Git
- `template/`、`dist/`：模板与构建产物

## Commands
- `npm start`：启动服务（等价 `node server/index.js`）
- `node tools/mailbill-test.js`：账单解析单测
- `node tools/imap-test.js`：IMAP 客户端测试（本地模拟服务器）
- `node tools/mailimport-test.js`：同步链路测试（含 dryRun/幂等）
- `node tools/billimport-test.js`：账单文件导入测试（TXT/EML/PDF、dryRun、幂等、`source=file`）
- `node tools/mailread-test.js` / `mailunrecognized-test.js`：邮件解析与未识别扫描
- `npm i` 后 `node tools/ui-test.js`：UI 逻辑自动化（需先启动服务、依赖 jsdom 开发依赖）
- 其他 `node tools/*-test.js` 按文件名运行

## Working Rules
- 运行时零 npm 依赖是硬约束；新增能力优先用 Node 内置模块实现。jsdom 是唯一例外，且限定在 `devDependencies`（`tools/ui-test.js` 用），Dockerfile 不 COPY node_modules，容器仍零依赖
- 存储层是 SQLite KV 表（`kv` / `kv_bad`），`Store` API 保持不变；新增数据集无需改表结构
- `imapConfig.json` / `mailState.json` 由同步模块直接 fs 读写，不迁进 SQLite（迁移会丢配置与幂等状态）
- 中文注释，只解释「为什么」；复用已有函数与命名风格，不新建重复模块
- 授权码、密钥、cookie 等只写入 `.env.example` 或配置模板，禁止写入真实配置与生产数据
- 改动前先通读相关文件；最小改动，不删除或重构既有代码
- 新增配置项需同时补齐：默认值、GET 掩码回传、PUT 校验、前端表单、README

## Debugging Protocol
- 先跑对应 `tools/*-test.js`，失败时只贴关键断言行
- 邮箱同步问题按链路排查：`imap.js` 抓取 → `mailbill.js` 解析 → `mailimport.js` 匹配入库
- 首次配置邮箱先用「预演（不写库）」确认解析结果与匹配持卡，再真正同步
- 手工验证 PDF 解析可用 `node tools/pdftext-test.js`

## Risk Labels
- **高风险**：授权码明文存 `data/imapConfig.json`，备份 `data/` 会带上它；环境变量预置时前端配置只读
- **高风险**：`dryRun` 等无副作用开关上线前须做 capability probe，确认服务端真实支持，避免旧版静默忽略后走真实写入
- **中风险**：邮件 UID 是幂等主键，状态写入失败可能导致重复导入（已有日志告警）
- **中风险**：PDF 解析依赖 ToUnicode CMap，无映射表的扫描版 PDF 无法提取文字

## Done Criteria
- 相关 `node tools/*-test.js` 全部通过
- 中行 PDF 样本实测能提取出金额、到期还款日、账单日、卡尾号
- 中信年度 PDF 样本实测按期拆出账单与明细且不串字：多套字体 CMap 必须按 `extractLinesByFont()` 分字体解码，不能合并成一张表
- `dryRun` 不写库、重复拉取不重复导入、同卡同月账单唯一
- 无新增 npm 依赖，无密钥硬编码，改动文件最小化

## Maintenance
- 新增银行账单版式：在 `server/mailbill.js` 的 `BILL_TEMPLATES` 注册表加一条模板（发件人正则 + 版式特征 + 解析入口 + 专属清洗），不改解析/清洗骨架；模板须「发件人+版式」双命中才生效，否则回退通用解析
- 清洗消费明细按银行走 `cleanerForBank(bank)`：银行特有噪声（如招行 CN/商家序号、中行页码）放模板 `clean`，各银行共有噪声（卡尾/页码通用形态）保留在 `cleanMailTxn` 通用层
- 新增 PDF 版式：在 `server/pdftext.js` 补充解码分支，并用真实样本补测试
- 消费记录页「导入账单文件」复用邮件解析与 `applyParsed()`，只在 `routes.js` 加薄接口，不另写解析链路；文件输入支持 `multiple`，前端 `readFiles()` 逐份读成独立 payload 再逐个调用单文件 `/api/bills/import`（不改成一次多 base64，避免顶爆 20MB 请求体），单份失败不中断队列；批量共用同一个所选银行，UI 须明示；用户选的银行必须覆盖自动推断，且银行+后四位必须双命中；匹配不到允许先入库（持卡栏留空），新增/编辑/导入持卡后由 `mailimport.relinkRecords()` 自动回填。全链路禁止「仅一张持卡」兜底，否则会把所有银行的账单挂到同一张卡
- 新增可导入银行：同步更新 `BILL_IMPORT_BANKS` 与 `/api/meta` 的 `billImportBanks`；如需专用解析，再在 `BILL_TEMPLATES` 注册并补 `sampleFrom`（文件导入没有真实发件人）
- `/api/consumptions` 的 `page/pageSize` 是可选参数：缺省仍返回全量（兼容老调用），显式 `pageSize` 才切片；`total/count/mailCount` 始终按筛选后全量算，不能随当前页波动
- 流水类型：消费 `type='amount'`（老数据无 `type` 按消费处理），退款 `type='refund'`；还款/转账/存入等逆向交易按原始摘要二次识别后排除，不进流水也不计入统计。`/api/consumptions` 用 `type=all|amount|refund` 筛选；`total` 只统计消费，退款单独进 `refundTotal`，`netTotal = total − refundTotal` 是实际消费（按分取整避免浮点尾差），`spendCount/refundCount` 拆分笔数。判重键包含 `type`，避免同日同额同摘要的消费与退款互相覆盖
- 金额符号统一「花费视角」：消费正数无符号、退款显示负数（`fmtSignedMoney` 输出 `-¥50.00`），退款合计也带负号；明细金额直接求和即 `netTotal`。**不要**改成消费负/退款正的收支视角——那是另一套口径，混用会让「实际消费」对不上
- `/api/consumptions` 的筛选参数可叠加：`scope/source/type/myCardId/dateFrom/dateTo/bank`。`dateFrom/dateTo` 为 `YYYY-MM-DD` 字符串比较（非法格式直接忽略），与 `scope` 是 AND 关系，前端填日期时把 `scope` 归位到 `all`、选快捷范围时清空日期，双向互斥避免两个时间条件打架；`bank` 必须在「附带展示银行」之后过滤（记录 `bank` 优先、回退持卡 `bank`），否则记录没写银行但有持卡时会漏筛。银行下拉选项取 `meta.billImportBanks ∪ 我的持卡银行`
- 邮件解析结果必须落 `mailArchive`（按 UID 幂等，含完整 `parsed.txns` 与退款标记），它是业务事实源；业务数据（账单/流水）从它派生。改退款/还款识别或清洗规则后，用 `POST /api/mails/replay` 从存档重放补历史，不重拉邮箱、幂等不重复写。没有存档的历史邮件需先 `POST /api/mails/sync {force:true}` 全量重拉补档（忽略 processed / sinceDays / unreadOnly），再 replay
- 长期不用的临时脚本不要留在 `tools/`
