/** Transport seam for social providers; this module owns no external platform credentials. */
import { z } from 'zod'
import type { AdapterPlugin } from './adapter-registry.ts'
import type { Store } from './store.ts'
import type { AttachmentStore } from './attachments.ts'
import type { ChatGenerator, ChatRoute } from './chat-engine.ts'
import type { ConversationId, AdapterId, ParticipantId, PlatformMessage } from './chat-platform.ts'
import { ConversationService, companionConfigSchema } from './companion.ts'
import { MemoryIdentities } from './memory-identities.ts'
import { behaviorFor } from './behavior.ts'

/** Provider executes a validated route using its own idempotency receipt handling.
 * A post route targets the configured account; other routes retain the admitted thread. */
export interface SocialTransport {
  send(route: ChatRoute, text: string, identity: string): Promise<string>
  allowed(route: ChatRoute): boolean
}
/** Register through AdapterRegistry; tests can supply a recording transport without public posts. */
export class SocialAdapter implements AdapterPlugin {
  readonly defaultEnabled = false
  readonly name = 'Social'
  readonly version = 1
  readonly capabilities = { debugConversations: false, attachments: false, stickerClassification: false }
  readonly configuration = z.object({ account: z.string().min(1) }).strict()
  private account = ''
  private open: ((id: ConversationId, name: string) => ConversationService) | undefined
  constructor(
    readonly id: string,
    private store: Store,
    private attachments: AttachmentStore,
    private generate: ChatGenerator,
    private transport: SocialTransport
  ) {}
  /** Bind the configured account before accepting any social message. */
  async activate(raw: unknown, open: (id: ConversationId, name: string) => ConversationService): Promise<void> {
    this.account = this.configuration.parse(raw).account
    this.open = open
  }
  /** Remove external admission; the registry drains conversation services. */
  async deactivate(): Promise<void> {
    this.open = undefined
  }
  /** Create a conversation whose outgoing route is always rechecked by its provider. */
  create(conversation: ConversationId, available: () => boolean): ConversationService {
    new MemoryIdentities(this.store).register({
      conversation,
      namespace: 'main',
      platform: this.id,
      kind: 'social',
      peer: conversation,
      adapter: this.id
    })
    behaviorFor(this.store)?.registerSocial(conversation, `${this.id}:${this.account}`,this.account)
    return new ConversationService(
      this.store,
      this.attachments,
      this.generate,
      companionConfigSchema.parse({}),
      conversation,
      {
        adapter: this.id as AdapterId,
        bot: this.account as ParticipantId,
        owner: String(conversation) as ParticipantId
      },
      available,
      {
        kind: 'external',
        selfId: this.account,
        owns: (id) => id === conversation,
        allowed: (_id, settings, route) => settings.enabled && available() && this.transport.allowed(route),
        send: (route, text, identity) => this.transport.send(route, text, identity)
      }
    )
  }
  /** Accept an adapter-validated message; feed updates may refresh context without resetting quotas. */
  receive(message: PlatformMessage & { role: 'user' }, route: ChatRoute, directed = true): void {
    if (!this.open) throw new Error('SOCIAL_NOT_ACTIVE')
    const service = this.open(message.conversation, message.conversation)
    service.receive(message, route, true, undefined, directed)
  }
  /** Resume the existing durable Chat scheduler. */
  start(service: ConversationService): void {
    service.resume()
  }
  /** Stop this conversation before provider disposal. */
  stop(service: ConversationService): Promise<void> {
    return service.stop()
  }
}
