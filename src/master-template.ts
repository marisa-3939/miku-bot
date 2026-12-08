/** Master labels come from the configured adapter account and its platform profile, never the conversation peer. */
import { z } from 'zod'
import { BotError } from './config.ts'
import type { Store } from './store.ts'
import type { SelectedChatPreset } from './chat-presets.ts'

const profileSchema = z.object({ account: z.string().min(1), nickname: z.string().trim().min(1),
  platform: z.string().min(1) }).strict()
/** Platform-owned nickname and configured account used only as prompt data. */
export type MasterProfile = z.infer<typeof profileSchema>

/** Publish profile data already validated by its platform provider.
 * @param store - Controller metadata owner.
 * @param adapter - Provider identity, independent of the current chat participant.
 * @param profile - Acknowledged platform profile; null invalidates an old capture.
 */
export function publishMasterProfile(store: Store, adapter: string, profile: MasterProfile | null): void {
  store.setMeta(`adapter.master.${adapter}`, profile)
}

/** Resolve the configured owner's label without issuing a platform request during prompt assembly.
 * @param store - Registered conversation, adapter configuration and profile cache.
 * @param conversation - Current conversation identity.
 * @returns Master internally, otherwise nickname followed by platform and account.
 * @throws BotError when the adapter, configured owner or matching platform profile is unavailable.
 */
export function resolveMasterTemplate(store: Store, conversation: string): string {
  const registration = store.db.prepare('SELECT adapter FROM companion_conversations WHERE id=?').get(conversation)
  const context = store.db.prepare('SELECT adapter FROM memory_contexts WHERE conversation=?').get(conversation)
  const adapter = registration?.adapter ?? context?.adapter
  if (typeof adapter !== 'string') throw new BotError('MASTER_ADAPTER_MISSING', 'Register the conversation adapter before using {{Master}}')
  if (registration && context && registration.adapter !== context.adapter)
    throw new BotError('MASTER_ADAPTER_MISMATCH', 'Conversation adapter records disagree')
  if (adapter === 'internal') return 'Master'
  const row = store.db.prepare('SELECT config FROM adapter_plugins WHERE id=?').get(adapter)
  const config = row ? z.object({ ownerAccount: z.string().min(1).nullable().optional() }).loose().parse(JSON.parse(String(row.config))) : undefined
  if (!config?.ownerAccount) throw new BotError('MASTER_ACCOUNT_NOT_CONFIGURED', 'Configure the platform owner account before using {{Master}}')
  const profile = profileSchema.safeParse(store.getMeta(`adapter.master.${adapter}`, null))
  if (!profile.success || profile.data.account !== config.ownerAccount)
    throw new BotError('MASTER_PROFILE_UNAVAILABLE', 'The configured owner profile is unavailable; reconnect the platform before using {{Master}}')
  return `${profile.data.nickname}（${profile.data.platform}：${profile.data.account}）`
}

/** Capture only values used by enabled static blocks; unused templates require no owner account.
 * @param store - Controller metadata owner.
 * @param conversation - Registered conversation.
 * @param preset - Selected scene or a historical frozen layout.
 * @returns The captured label, or null when no current static block uses the template.
 */
export function captureMasterTemplate(store: Store, conversation: string, preset: SelectedChatPreset): string | null {
  return 'scene' in preset && preset.blocks.some(block => block.enabled && block.content.includes('{{Master}}'))
    ? resolveMasterTemplate(store, conversation) : null
}
