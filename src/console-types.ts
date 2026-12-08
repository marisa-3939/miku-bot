import type { ConsoleService } from './console-service.ts'
import type { presetWriteSchema } from './api-channels.ts'
/** Browser-facing controller projections contain no credential, approval session or worker lease. */
import type { chatSettingsSchema, chatSettingsWriteSchema, modelSettingsSchema } from './config.ts'
import type { z } from 'zod'
import type { functionalPromptCatalog } from './functional-prompts.ts'
import type { QQMessage } from './store.ts'
import type { ApiChannelInput } from './api-channels.ts'
import type { UsageQuery, UsageReport } from './model-usage.ts'

/** Credential-free controller runtime state. */
export interface ConsoleStatus {
  connected: boolean; onebotPort: number | null; enabled: boolean; maintenanceActive: boolean; adapter?: string
}

/** Ordinary loopback requests cannot invoke any approval capability. */
export interface ConsoleRemote {
  /** Inspect the saved active preset across scenes, using placeholders for private runtime material. */
  layerMonitor(): ReturnType<ConsoleService['layerMonitor']>
  modelSettings(): ReturnType<ConsoleService['modelSettings']>
  modelPresets(input: z.input<typeof presetWriteSchema>): ReturnType<ConsoleService['modelPresets']>
  conversations(query: { offset: number; limit: number }): ReturnType<ConsoleService['conversations']>
  history(id: string, before?: number, limit?: number): ReturnType<ConsoleService['history']>
  conversationContext(id: string): ReturnType<ConsoleService['conversationContext']>
  attachment(conversation: string, id: string): ReturnType<ConsoleService['attachment']>
  context(conversation: string): Promise<QQMessage[]>
  /** Query per-role and per-request provider usage without private prompt data.
   * @param query - Time, model, run and pagination filters.
   * @returns Complete-range aggregates and paginated request measurements.
   */
  usage(query: UsageQuery): Promise<UsageReport>
  /** Read only a raster image referenced by the current visible conversation window.
   * @param conversation - Requested owner of the current QQ window.
   * @param id - Opaque attachment identity; paths and URLs are not accepted.
   * @returns Authorized raster bytes and MIME, without parsing file text.
   */
  image(conversation: string, id: string): Promise<{ mime: string; bytes: Uint8Array }>
  /** Read dashboard settings and templates without private requests or inference.
   * @returns Current settings revision, dashboard-owned values and the complete functional prompt catalog.
   */
  chatSettings(): Promise<{ revision: number; value: z.infer<typeof chatSettingsSchema>; catalog: ReturnType<typeof functionalPromptCatalog> }>
  /** Save dashboard fields atomically; stale revisions leave persisted settings unchanged.
   * @param input - Expected settings revision and validated dashboard-owned values.
   * @returns Committed settings and the new revision; conflicts reject with SETTINGS_CONFLICT.
   */
  saveChatSettings(input: z.infer<typeof chatSettingsWriteSchema>): ReturnType<ConsoleRemote['chatSettings']>
  /** Save model-owned fields without replacing dashboard or deployment configuration.
   * @param input - Expected settings revision and the model assignment, effort and request budget.
   * @returns Completion after commit; stale revisions reject with SETTINGS_CONFLICT.
   */
  saveModelSettings(input: { revision: number; value: z.infer<typeof modelSettingsSchema> }): Promise<void>
  /** Save an explicit channel edit without returning its key.
   * @param value - Explicit channel creation or revision-bound edit.
   * @returns Completion after the requested operation settles.
   */
  apiChannel(value: ApiChannelInput): Promise<void>
  /** Persist model opt-ins independently of agent assignments.
   * @param value - Channel revision and selected known models.
   * @returns Completion after the requested operation settles.
   */
  apiModels(value: { id: string; revision: number; models: string[] }): Promise<void>
  /** Refresh one directory without making an inference request.
   * @param id - Channel identity.
   * @returns Completion after the requested operation settles.
   */
  apiRefresh(id: string): Promise<void>
  /** Remove one channel and its credential, without selecting a substitute.
   * @param value - Channel identity and current revision.
   * @returns Completion after the requested operation settles.
   */
  apiRemove(value: { id: string; revision: number }): Promise<void>
  /** Read metadata without loading model payloads.
   * @param query - Offset and bounded page size.
   * @returns Request metadata page and full count.
   */
  calls(query: { offset: number; limit: number }): Promise<CallPage>
  /** Read one retained request and response.
   * @param id - Durable call identity.
   * @returns Stored complete request evidence.
   */
  call(id: string): Promise<unknown>
  feedback(value: { conversation: string; messageId: string; text: string }): Promise<void>
}

/** Paginated metadata keeps large request bodies out of ordinary polling. */
export interface CallPage {
  items: { id: string; role: string; taskId: string | null; time: number; state: string; contentDeleted?: boolean }[]
  total: number
  offset: number
  limit: number
}
