/** Typed labels shared by person memory settings, editors and ordered context inspection. */
export const personMemoryZh = {
  people: '人物记忆', analysis: '记忆分析', superseded: '已过期', previous: '上一页', search: '搜索人物、账号或昵称', description: '整体描述', impression: '整体印象', recentChange: '近期印象变化',
  edit: '查看和编辑', remove: '删除记忆', confirmDelete: '删除后，旧任务不能恢复此记忆；新的达标发言可以重新建立记忆',
  conflict: '记忆已更新，请保留草稿并重新加载', reload: '重新加载', revision: '修订', updated: '更新时间',
  enabled: '启用人物记忆', tokens: '每人三项合计 token 目标', minimumMessages: '消息数门槛（严格大于）',
  minimumCharacters: '字数门槛（严格大于）', batchPeople: '每批总结人数',
  quotes: '历史引用补回', quoteEnabled: '启用本地引用补回', maximumAge: '补回内容最长天数', before: '原消息前条数', after: '原消息后条数',
  quoteBlock: '历史引用材料', count: '窗口计数', softBudget: 'token 为软目标；人物记忆跨已绑定账号共享，调试环境独立',
} as const
/** English labels contain exactly the same product keys. */
export const personMemoryEn: Record<keyof typeof personMemoryZh, string> = {
  people: 'Person memories', analysis: 'Memory analysis', superseded: 'Superseded', previous: 'Previous page', search: 'Search person, account or name', description: 'Description', impression: 'Overall impression', recentChange: 'Recent changes',
  edit: 'View and edit', remove: 'Delete memory', confirmDelete: 'Old tasks cannot restore deleted memory. New qualifying messages can establish it again.',
  conflict: 'Memory changed; keep your draft and reload', reload: 'Reload', revision: 'Revision', updated: 'Updated',
  enabled: 'Enable person memory', tokens: 'Combined token target per person', minimumMessages: 'Message threshold (strictly greater than)',
  minimumCharacters: 'Character threshold (strictly greater than)', batchPeople: 'People per summary batch',
  quotes: 'Historical reply context', quoteEnabled: 'Restore local reply context', maximumAge: 'Maximum age in days', before: 'Messages before', after: 'Messages after',
  quoteBlock: 'Historical reply material', count: 'Window count', softBudget: 'Tokens are a soft target. Linked accounts share person memories; debug libraries are isolated.',
}
