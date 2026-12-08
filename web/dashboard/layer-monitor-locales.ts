/** Typed copy for the read-only layer monitor and its conditional flow connections. */
import type { MonitorRow, MonitorCondition, LayerMonitor } from '../../src/layer-monitor-types.ts'

type Copy = {
  title: string; help: string; refresh: string; loading: string; failure: string; stale: string;
  revision: string; readAt: string; allScenes: string; chatDisabled: string; empty: string;
  messages: string; toolsField: string; backgroundHelp: string; toolsHelp: string; connections: string;
  scenes: Record<LayerMonitor['rows'][number]['variants'][number]['scenes'][number], string>;
  layers: Record<MonitorRow['layer'], string>;
  branches: Record<MonitorRow['branch'], string>;
  groups: Record<MonitorRow['id'], string>;
  statuses: Record<MonitorRow['variants'][number]['status'], string>;
  conditions: Record<MonitorCondition, string>;
  relations: Record<LayerMonitor['edges'][number]['relation'], string>;
}

export const layerMonitorZh: Copy = {
  title: '层监控', help: '查看已保存配置的组装预览。动态材料使用占位符，条件分支在满足条件时才进入请求。',
  refresh: '刷新', loading: '正在读取分层配置…', failure: '读取失败，请重试', stale: '刷新失败，仍显示上次读取的配置',
  revision: '配置版本', readAt: '读取时间', allScenes: '所有场景', chatDisabled: '聊天回复当前已关闭；下方展示已保存的组装配置。',
  empty: '此组当前没有组装消息', messages: 'messages · 伪消息', toolsField: 'tools · 原生工具定义',
  backgroundHelp: '从冻结上下文分出，结果用于后续窗口。人物与事件分析可独立运行；需要历史整理时，近期摘要等待其完成。',
  toolsHelp: '首轮只含工具简介，选择后加载详细说明与原生定义。选工具及填参数时均可发正文。主人私聊最多四次模型请求，其他场景三次，最后一次只输出正文。',
  connections: '流程连接',
  scenes: { owner_private: '主人私聊', other_private: '其他人私聊', group: '群聊', social: '社交' },
  layers: { static: '静态层', memory: '沉淀记忆层', window: '窗口层', active: '动态层', background: '后台分析', tools: '工具续轮' },
  branches: { main: 'Chat 主流程', background: '后台分析分支', tools: '工具续轮分支' },
  groups: { preset: '预设静态消息', 'tool-protocol': '工具选择与输出协议', 'timer-protocol': '主动计时协议',
    'platform-protocol': '平台回复协议', 'memory-protocol': '记忆协议', summaries: '已提交摘要', 'window-records': '窗口消息记录',
    'custom-active': '自定义活跃指令', 'reply-context': '回复对象与身份／撤回上下文', 'tool-context': '工具记录与阶段提醒',
    'behavior-context': '行为状态', 'group-target': '群聊回复目标', 'memory-state': '记忆状态',
    'analysis-person': '人物摘要', 'analysis-event': '事件提取', 'analysis-history': '历史摘要', 'analysis-recent': '近期摘要',
    'tool-selection': '选择工具', 'tool-parameters': '加载说明与原生工具定义', 'tool-results': '调用与持久结果', 'tool-terminal': '终结型工具' },
  statuses: { configured: '已配置', conditional: '按条件组装', disabled: '未启用／不可用', 'not-applicable': '不适用／空组' },
  conditions: { always: '固定组装', runtime: '按场景顺序渲染；时区、身份与主人称呼由运行时解析，缺少条件材料时省略对应指令。',
    emotion: '首次回复或同会话新增至少32条真实收发消息时追加快照。裁剪沿用最近快照，工具续轮与重试复用冻结值。',
    summaries: '存在已提交的历史摘要或近期摘要时；空记忆不插入消息。',
    'window-order': '保留窗口的变长消息序列；保留原角色、接收顺序及图片内容。下面引用和人物材料是类型模板，按锚点穿插在本序列内，不在窗口后重复追加。',
    quotes: '启用引用补回且存在合格的窗口外引用时；保留 user 角色及补回消息投影。',
    people: '启用人物记忆且存在可用的非主人摘要时；随窗口锚点插入。', incoming: '存在本轮回复对象时；QQ群聊使用单独的冻结目标指令。',
    'linked-people': '当前人物存在已确认的跨账号关联时。', recalls: 'QQ 会话存在撤回记录时。',
    'qq-private': '仅 QQ 私聊；与其他平台示例互斥。', 'qq-group': '仅 QQ 群聊；使用 qq-reply-v2 协议和控制器冻结目标。',
    internal: '非 QQ 会话；与 QQ 示例互斥。', 'tool-history': '已有工具选择、说明或调用历史时，按原顺序复用。',
    'tool-decision': '决策阶段；与参数阶段互斥。可选目录和请求预算由运行时确认。',
    'tool-parameters': '已选择工具的参数阶段；仅此阶段附带所选工具的原生定义。',
    behavior: '语义行为系统已挂载；通过的回复对象、社交及积压说明在同一条系统消息内拼接，运行时提供作息、触发和时间。',
    'behavior-incoming': '已通过来讯判断时：回复对象说明与作息说明拼在同一条系统消息中。与以下触发分支互斥。',
    'behavior-backlog': '积压回复且存在原判断材料时：积压说明与作息说明拼在同一条系统消息中。其他积压任务省略材料说明。',
    'behavior-other': '没有已通过来讯目标、也没有积压材料的其他触发；只拼接适用的社交及作息说明。与以上分支互斥。',
    refresh: '达到窗口刷新条件后，复用同一冻结上下文；不作为当前 Chat 请求的必经步骤。',
    'eligible-people': '刷新时存在发言达标的非主人人物，按配置批次执行。',
    'history-full': '近期摘要包已达到配置数量，才整理历史摘要。',
    'after-history': '仅本次刷新先完成历史摘要时追加其指令和结果，然后生成近期摘要。',
    terminal: '终结型工具成功投递后结束；明确失败转文字，结果不明时停止。', memory: '事件记忆已启用；身份、检索次数与工具授权仍由本轮运行时确定。' },
  relations: { next: '下一组', 'frozen-context': '冻结上下文 → 分析', analysis: '后台分析', 'history-first': '需要时先历史、后近期',
    'next-window': '结果 → 后续窗口', 'select-tools': '选择工具 → 分支', invoke: '提交原生调用', 'continue-reply': '结果 → 继续回复', finish: '终结工具成功 → 结束', 'memory-retrieval': '事件库 → 后续获准检索' },
}

export const layerMonitorEn: Copy = {
  title: 'Layer monitor', help: 'Inspect assembly from saved settings. Dynamic material uses placeholders; conditional branches enter requests only when applicable.',
  refresh: 'Refresh', loading: 'Reading layer configuration…', failure: 'Could not load. Retry.', stale: 'Refresh failed; showing the last loaded configuration.',
  revision: 'Settings revision', readAt: 'Read at', allScenes: 'All scenes', chatDisabled: 'Chat replies are disabled. Saved assembly settings are shown below.',
  empty: 'This group currently has no assembled messages', messages: 'messages · Pseudo-messages', toolsField: 'tools · Native definitions',
  backgroundHelp: 'Branches from frozen context; results feed later windows. Person and event analysis can run independently. Recent summaries wait for historical consolidation when required.',
  toolsHelp: 'The first request contains tool summaries. Selection loads detailed usage and native definitions. Selection and parameter responses may include text. Owner-private Chat allows four requests and other scenes three, ending with a text-only final request.',
  connections: 'Flow connections',
  scenes: { owner_private: 'Owner private', other_private: 'Other private', group: 'Group', social: 'Social' },
  layers: { static: 'Static layer', memory: 'Committed memory', window: 'Window layer', active: 'Dynamic layer', background: 'Background analysis', tools: 'Tool continuation' },
  branches: { main: 'Chat flow', background: 'Background analysis branch', tools: 'Tool continuation branch' },
  groups: { preset: 'Preset static messages', 'tool-protocol': 'Tool selection and output protocol', 'timer-protocol': 'Proactive timer protocol',
    'platform-protocol': 'Platform reply protocol', 'memory-protocol': 'Memory protocol', summaries: 'Committed summaries', 'window-records': 'Window message records',
    'custom-active': 'Custom active instructions', 'reply-context': 'Reply target, identities and recalls', 'tool-context': 'Tool history and phase attention',
    'behavior-context': 'Behavior state', 'group-target': 'Group reply target', 'memory-state': 'Memory state',
    'analysis-person': 'Person summaries', 'analysis-event': 'Event extraction', 'analysis-history': 'Historical summary', 'analysis-recent': 'Recent summary',
    'tool-selection': 'Select tools', 'tool-parameters': 'Load usage and native definitions', 'tool-results': 'Calls and durable results', 'tool-terminal': 'Terminal tool' },
  statuses: { configured: 'Configured', conditional: 'Conditional', disabled: 'Disabled / unavailable', 'not-applicable': 'Not applicable / empty' },
  conditions: { always: 'Always assembled', runtime: 'Rendered in saved scene order. Runtime resolves timezone, identities and owner names; instructions without required material are omitted.',
    emotion: 'Append a snapshot on the first reply or after 32 real receipts in this conversation. Retention carries the latest snapshot; tools and retries reuse frozen values.',
    summaries: 'Inserted only when committed historical or recent summaries exist.',
    'window-order': 'Variable-length retained sequence with original roles, receipt order and images. Quote and person entries below are type templates interleaved at anchors, never appended again after the window.',
    quotes: 'When quote restoration is enabled and an eligible out-of-window quote exists; retains user role and restored projections.',
    people: 'When person memory is enabled and an eligible non-owner summary exists; inserted at its window anchor.',
    incoming: 'When this turn has a reply target. QQ groups use the separate frozen target instruction.',
    'linked-people': 'When a current participant has verified linked accounts.', recalls: 'When this QQ conversation has recall records.',
    'qq-private': 'QQ private only; mutually exclusive with non-QQ examples.', 'qq-group': 'QQ group only; uses qq-reply-v2 and the controller-frozen target.',
    internal: 'Non-QQ conversations; mutually exclusive with QQ examples.', 'tool-history': 'Reuses existing selector, documentation and native history in original order.',
    'tool-decision': 'Decision phase, mutually exclusive with parameter phase. Runtime resolves allowed tools and remaining budget.',
    'tool-parameters': 'Selected-tool parameter phase; only this phase includes selected native definitions.',
    behavior: 'When behavior is mounted. Admitted targets, social and backlog guidance concatenate within one system message; runtime supplies sleep, trigger and local time.',
    'behavior-incoming': 'Admitted incoming turn: target and behavior guidance concatenate within one system message. Mutually exclusive with the following trigger branches.',
    'behavior-backlog': 'Backlog reply with retained original judgment material: backlog and behavior guidance concatenate within one system message. Other backlog tasks omit the material guidance.',
    'behavior-other': 'Other triggers without admitted targets or backlog material; concatenates applicable social and behavior guidance. Mutually exclusive with the branches above.',
    refresh: 'On window refresh, reusing one frozen context; not a required step in the current Chat request.',
    'eligible-people': 'Eligible non-owner participants at refresh, processed in configured batches.',
    'history-full': 'Only when recent summary packs have reached the configured count.',
    'after-history': 'Append historical instructions and output only if this refresh first completed historical consolidation.',
    terminal: 'Successful terminal delivery ends the turn; definite failure permits text fallback, unknown outcomes stop.',
    memory: 'Event memory enabled; this turn still resolves identities, search counts and tool authorization.' },
  relations: { next: 'Next group', 'frozen-context': 'Frozen context → analysis', analysis: 'Background analysis', 'history-first': 'History before recent, when required',
    'next-window': 'Results → later window', 'select-tools': 'Selection → tool branch', invoke: 'Submit native calls', 'continue-reply': 'Results → continue reply', finish: 'Terminal success → end', 'memory-retrieval': 'Event store → later authorized search' },
}
