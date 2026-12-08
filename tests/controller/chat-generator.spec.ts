/** Cleared QQ windows cannot authorize a later model continuation or tool effect. */
import { it, expect } from 'vitest'
import { Store } from '../../src/store.ts'
import { SqliteMetadata } from '../../src/metadata.ts'
import { AttachmentStore } from '../../src/attachments.ts'
import { createChatGenerator } from '../../src/chat-agent.ts'

it('rejects a cleared conversation at lease reservation before spending a continuation request', async () => {
  const store = new Store(':memory:')
  const metadata = new SqliteMetadata(store.db)
  const conversation = '0:private:200'
  store.db.prepare('INSERT INTO memory_contexts VALUES(?,?,?,?,?,?)').run(conversation, 'fixture', 'fixture', 'private', '200', 'fixture')
  const attachments = new AttachmentStore(store, 'unused-fixture-no-file-access')
  const generator = createChatGenerator(store, metadata, attachments, {
    execute: async (run, options) => {
      const lease = run.lease(options)
      await lease.prepare({ model: run.snapshot.model, messages: [{ role: 'user', content: 'discarded engine history' }] })
      store.clearContext(conversation)
      expect(() => lease.reserve()).toThrow('conversation was cleared')
      await expect(lease.prepare({ model: run.snapshot.model, messages: [{ role: 'user', content: 'stale continuation' }] })).rejects.toThrow('conversation was cleared')
      expect(store.calls()).toHaveLength(0)
      return 'unused recorded answer'
    },
  }, 8)
  try { await expect(generator(conversation, new AbortController().signal, 'recorded-dispatch')).rejects.toMatchObject({ code: 'CHAT_CONTEXT_CLEARED' }) }
  finally { store.close() }
})
