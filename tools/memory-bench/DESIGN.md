# Dovun 记忆评测台：首版设计和接口
状态：实现中；未合入、未部署、不访问生产。

## 拓扑与隐私
同仓独立 tools/memory-bench/，不调用 Dovun 产品 DB、认证或 UI，不改产品界面。Mac 是唯一运行器。审核服务是唯一审核写入者，Mac 浏览器和手机走同一 API；首版审核服务随 Mac 本地运行，开发默认 loopback。之后可通过已认证、加密、仅自己可访问的通道让手机连到 Mac；Mac 不在线就不审。此次不公开、不部署，不把原文或审核题集上传服务器。设置中的「开发者 → 记忆评测」入口和离线手机查看只同步统计均后续讨论，不在首版范围。
真实凭据、连接方式、地址、数据与日志不进仓库。默认数据路径在仓库外；项目内防误存 .gitignore 排除配置、数据和日志，仓库只放占位示例及合成 fixture。不开生产。本轮只做离线导入一个版本化、只读导出的 NDJSON 快照，不实现线上登录或自动拉取；真实生产导出策略和访问审批另定。
使用 Node 22+ 内建能力，前端原生 HTML/CSS/JS，无外部字体/CDN/依赖下载、禁止 telemetry、外部服务、本机真实对话。

## 工作流
1. 导入版本化快照：真实问法、时间/顺序、清单/身份范围、证据定位；校验、报告重复项。只合成数据验收。
2. runner：一题两独立作业。A 只见问题和候选；B 见同一候选和问题前后文，用后文判断意图，不把未来原文标为当时可用。任务级 adapter 能限并发、超时、验证结构化结果；每题每路全新进程/上下文，不带历史、其它题和本机记忆；本轮只提供可控合成 Provider 与接口，不能配置真实外部模型和凭据。
3. 模型输出不可覆盖人审；同一份审核数据，默认分歧排队、一致可抽查。审核携带 expectedRevision 与稳定 requestId；两人从同版本修改时第二个返回 409 和最新记录。手机断线保留未提交非持久草稿，不宣称已保存，不写 localStorage 存历史文本。当前事实需截至 asOf，晚于它的证据只供理解意图。独立写入历史审核事件，保留每次修改。
4. 冻结只含当前已审核、可评题的不可变版本。一轮评测锁定一个 frozen dataset、retriever 版本、K；不随审核变化。指标不存原文；Precision@K、Recall@K、无证据误命中及延时按口径报告；同事实等价证据组只需返回一个成员，重复不提高 recall，单独记重复，不用正确答案生成待测检索结果。

## 共同 HTTP 合同（同源 JSON，v1，所有路径前缀 /api/v1）
错误：{error:{code,message}}；CONFLICT 时额外 {current:Case}。禁止直接插 HTML，fixture 文本必须转义。不给 URL 附带认证或聊天内容；Cache-Control:no-store。服务器默认仅 loopback，远程网关认证必须独立审计后才可接入，不能向未认证网络暴露真实数据。核心服务器在同一源提供 web 静态资源（接口开发期间 UI 可独立运行合成 mock，不联网，不暴露真实信息）。
Case = {id,question,asOf,scopeLabel,revision,status:"pending"|"reviewed",disagreement:boolean,context:[{id,phase:"before"|"after",text}],evidence:[{id,text,occurredAt,eligible:boolean}],labels:{a:Label,b:Label},review:Review|null}
Label = {verdict:"supports"|"irrelevant"|"insufficient",evidenceIds:string[],reason:string}
Review = {decision:"answerable"|"unanswerable"|"needs_clarification",goldEvidenceGroups:string[][],note:string,reviewedAt:string}
一个内部数组代表同一必需事实的等价原文 ID；不同外层项都应该找到。reviewed 时保留双方原判。不得把 eligible=false 的 evidence 作为金证据。
GET /cases?filter=disagreement|pending|reviewed|all&limit=...&cursor=... -> {items:Case[],nextCursor?:string}; 列表可省 context/evidence/labels，详情必须完整。
GET /cases/:id -> {case:Case}
PUT /cases/:id/review -> 请求 {expectedRevision,requestId,decision,goldEvidenceGroups,note}，成功 {case:Case}；相同 requestId 同内容重试不多写；基于旧 revision 返回 409 REVISION_CONFLICT，携带 current。UI 显示对方最新版本和自己的草稿，不自动重放。
GET /runs -> {items:[{id,datasetVersion,retriever,createdAt,status,metrics:{precisionAtK,recallAtK,noEvidenceFalsePositiveRate,p95Ms,caseCount,k}}]}。未计算指标 null，运行记录不可覆盖。预留空状态，不发真实数据。

## 分工与验收
Core 写 tools/memory-bench/core/，可能写 tools/memory-bench/.gitignore；不改 web/ 或合同。Mobile 写 tools/memory-bench/web/，可写 tools/memory-bench/web/README.md；不改 core/。对接口有疑问报主控，不擅自另起合同。主控负责合同文档、集成、三宽度检查、冲突复验；没有合入或发布授权。
