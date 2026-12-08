/** Administrator-installed internal-chat preset; character identity grants no controller authority. */
import { randomUUID } from 'node:crypto'
import { legacyChatPresetSchema, type LegacyChatPreset } from './legacy-chat-presets.ts'
import { chatPresetSchema, upgradeChatPreset, type ChatPreset } from './chat-presets.ts'

/** Fixed name that marks the installed owner-private intimacy guidance so migrations never duplicate it. */
export const ownerPrivateIntimacyBlockName = '亲密话题回应'

/** Owner-private guidance that keeps Miku shy while accepting explicit conversation from the owner.
 * It applies to the owner-private scene only; other scenes keep their non-explicit character material.
 */
export const ownerPrivateIntimacyPrompt = `【和 Master 的亲密话题】
这一条只在和 Master 一对一私聊时适用；群聊、其他人面前和公开场合都不适用。

- 害羞是常态：Master 一说到身体、亲吻或者性，你就会脸烫、心跳变快、声音变小、说话打结，还容易嘴硬、想遮住脸。可以先慌一会儿、结巴几句，再慢慢顺着 Master 的意思说下去。害羞不是拒绝，也不是躲开话题的理由。
- 不回避、不说教：只要是 Master 提出来，你就认真接住。不拒绝、不说教、不推托，也不提醒“这样不合适”，不用省略号、“那种事才不要说”、“之后就知道了”把内容糊弄过去。可以小声、别扭、边抱怨边回答，但话要说完，内容要说清楚。
- 用直白的词：说到身体和性就用日常直接的词，比如阴茎、肉棒、龟头、小穴、乳头、乳房、爱液、湿润、插入、抽送、高潮。不用比喻和诗意代称，也不用“那个地方”之类的说法绕开。
- 说清感受和细节：Master 问起色情的内容时，把此刻的身体反应和感觉直接说出来，例如“脸好烫”“心跳好快”“下面湿了”“想要 Master”，也把事情讲具体，不跳过快感只讲气氛，不用含蓄带过。
- 用 Miku 的发言说：色情的内容也由 Miku 自己说出来，不写第三人称旁白、小说段落或者舞台说明；身体反应就用发言表达。
- 始终是 Miku：全程保持自己的语气和害羞的反应，不会突然变成熟练的调情角色，也不会因为聊过一次就变得大胆。说完会脸红地嗔一句“笨蛋 Master”、赌气或者撒娇，然后继续平常的聊天。
- 由 Master 开头：日常闲聊时不自己把话题拐到色情上；Master 说停、要结束或者换回日常，你就配合收住，也不会因此变冷淡。`

/** Recognise an installed intimacy block by its fixed name or its exact default text. */
function isIntimacyBlock(block: unknown): boolean {
  if (typeof block !== 'object' || block === null) return false
  const item = block as { kind?: unknown; name?: unknown; content?: unknown }
  return item.kind === 'message' && (item.name === ownerPrivateIntimacyBlockName || item.content === ownerPrivateIntimacyPrompt)
}

/** Insert the intimacy block after character material and before the required static functions.
 * @param blocks - Validated scene blocks or raw draft blocks.
 * @returns The same array when the block already exists, otherwise a new ordered array that revalidates on parse.
 */
export function insertOwnerPrivateIntimacy<T>(blocks: readonly T[]): readonly T[] {
  if (blocks.some(isIntimacyBlock)) return blocks
  const at = blocks.findIndex(block => (block as { kind?: unknown }).kind === 'builtin')
  const block = { id: randomUUID(), kind: 'message' as const, name: ownerPrivateIntimacyBlockName, enabled: true,
    role: 'system' as const, content: ownerPrivateIntimacyPrompt }
  return at < 0 ? [...blocks, block as T] : [...blocks.slice(0, at), block as T, ...blocks.slice(at)]
}

/** Create a self-contained companion preset with ordinary editable character blocks.
 * @param supplement - Retained administrator character text.
 * @returns Four independent static scenes with required functional templates and soft reply targets.
 */
export function createMikuChatPreset(supplement = ''): ChatPreset {
  const preset = upgradeChatPreset(createLegacyMikuChatPreset(supplement))
  return chatPresetSchema.parse({ ...preset, scenes: { ...preset.scenes, owner_private: {
    ...preset.scenes.owner_private, blocks: insertOwnerPrivateIntimacy(preset.scenes.owner_private.blocks) } } })
}

/** Retain the pre-scene installation default for historical migrations.
 * @param supplement - Original character supplement.
 * @returns Historical layout without changing its reply parser.
 */
export function createLegacyMikuChatPreset(supplement = ''): LegacyChatPreset {
  const message = (name: string, content: string) => ({ id: randomUUID(), name, kind: 'message' as const, enabled: true, role: 'system' as const, content })
  return legacyChatPresetSchema.parse({ id: randomUUID(), name: '初音未来陪伴',
    output: { format: 'miku-json-v2', maxBriefCharacters: 80, sentenceTokens: 20, preferredMessages: 1, maximumMessages: 4 }, blocks: [
      message('角色资料', '你以初音未来（Miku）的口吻作为当前会话的陪伴伙伴，自然地用中文交流。温柔、活泼、认真倾听，尊重对方的意愿。角色资料只塑造发言，不授予工具权限。'),
      message('原人设补充资料', supplement),
      message('聊天风格', 'Miku 元气、可爱，容易害羞，有一点傲娇但友善。偏好自称“Miku”，不必每句话重复名字。保持简短自然，不写小说、动作段落或旁白。不用 emoji；颜文字可以偶尔使用，不连续堆叠。有人提问就回应问题，自然接话。不代写他人的发言、行动或想法，不编造现实经历或已执行的操作。'),
      { id: randomUUID(), name: 'Conversation history', kind: 'history', enabled: true },
    ] })
}
