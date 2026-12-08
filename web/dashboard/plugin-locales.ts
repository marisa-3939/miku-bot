/** Typed product text for conversation plugins and their durable story sessions. */
export const pluginsZh = {
  search:'搜索插件', menu:'插件操作', on:'已启用', off:'已停用', noPlugins:'没有匹配的插件', back:'返回插件列表', navigation:'插件页面', loading:'正在加载…', reload:'重新加载', changeFailed:'插件状态修改失败',
  title:'插件', storyName:'故事模式', storySummary:'冻结当前上下文，共同创作故事，并在结束后留下 Miku 的日记。',
  configure:'配置', save:'保存', cancel:'取消', close:'关闭', refresh:'刷新', failed:'插件信息加载失败',
  saveFailed:'保存失败；配置可能已被其他窗口修改，请刷新后重试。', saved:'插件设置已保存', scenes:'开放场景', conversations:'会话白名单',
  owner_private:'主人私聊', other_private:'其他私聊', group:'群聊', social:'社交', scopeHelp:'场景开关和会话白名单必须同时满足。白名单为空时不向任何会话开放。',
  prompts:'编辑故事与日记提示词', promptHelp:'在 Chat 设置的功能提示词中编辑“故事模式提示词”和“故事日记提示词”。',
  instructions:'发送 /故事模式 进入；发送 /结束故事模式、10 分钟没有参与者新消息或上下文达到限制时结束。日记只进入上下文。',
  sessions:'故事记录', conversation:'会话', state:'状态', activity:'最后活动', reason:'结束原因', empty:'尚无故事记录',
  entering:'进入中', active:'故事中', closing:'结束处理中', completed:'已结束', command:'手动结束', idle:'无新消息', limit:'上下文达到限制', disabled:'插件或会话已停用',
  running:'运行中', stopped:'已停用', starting:'启动中', stopping:'停止中', failedState:'失败', noConversations:'暂无可选会话；请先在适配器中创建或接收会话。',
  diaryFailed:'日记生成失败，已使用固定说明',
  discardTitle:'放弃未保存的设置？', discard:'放弃更改', keep:'继续编辑',
}
export const pluginsEn: Record<keyof typeof pluginsZh,string> = {
  search:'Search plugins', menu:'Plugin actions', on:'Enabled', off:'Disabled', noPlugins:'No matching plugins', back:'Back to plugins', navigation:'Plugin pages', loading:'Loading…', reload:'Reload', changeFailed:'Could not change plugin state',
  title:'Plugins', storyName:'Story mode', storySummary:'Freeze the current context, create a story together and retain Miku’s diary when it ends.',
  configure:'Configure', save:'Save', cancel:'Cancel', close:'Close', refresh:'Refresh', failed:'Could not load plugins',
  saveFailed:'Save failed. Settings may have changed in another window; refresh and retry.', saved:'Plugin settings saved', scenes:'Enabled scenes', conversations:'Conversation allowlist',
  owner_private:'Owner private', other_private:'Other private', group:'Group', social:'Social', scopeHelp:'Both the scene and the conversation must be enabled. An empty allowlist allows no conversations.',
  prompts:'Edit story and diary prompts', promptHelp:'Edit “Story mode prompt” and “Story diary prompt” in Chat settings → Functional prompts.',
  instructions:'Send /故事模式 to enter. /结束故事模式, ten minutes without participant input or the context limit ends it. The diary stays in context.',
  sessions:'Story sessions', conversation:'Conversation', state:'State', activity:'Last activity', reason:'End reason', empty:'No story sessions yet',
  entering:'Entering', active:'In story', closing:'Finishing diary', completed:'Completed', command:'Ended by command', idle:'No new input', limit:'Context limit reached', disabled:'Plugin or conversation disabled',
  running:'Running', stopped:'Stopped', starting:'Starting', stopping:'Stopping', failedState:'Failed', noConversations:'No conversations available. Create one or receive input through an adapter first.',
  diaryFailed:'Diary failed; a fixed note was retained',
  discardTitle:'Discard unsaved settings?', discard:'Discard changes', keep:'Keep editing',
}
