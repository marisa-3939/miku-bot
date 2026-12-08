/** Real WebSocket composition validates friend admission, group policy and durable acknowledgements. */
import { it, expect, vi } from 'vitest'
import { WebSocketServer, type WebSocket } from 'ws'
import { once } from 'node:events'
import { Store } from '../../src/store.ts'
import { SqliteMetadata } from '../../src/metadata.ts'
import { AttachmentStore } from '../../src/attachments.ts'
import { MemoryRuntime } from '../../src/memory-runtime.ts'
import { ManagedServices } from '../../src/managed-services.ts'
import { QqAdapter } from '../../src/qq-adapter.ts'
import type { ConversationService } from '../../src/companion.ts'

it('deduplicates private receipts, ignores unlisted groups, selects mentions and retains unselected group text', async () => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  const store = new Store(':memory:')
  store.saveSettings({ ...store.settings(), enabled: true, coalesceMs: 0, chatDelivery: { minimumDelayMs: 0, maximumDelayMs: 0 } })
  const metadata = new SqliteMetadata(store.db), services = new ManagedServices(store, { napcat: null, vectors: null })
  const memory = new MemoryRuntime(store, metadata, { execute: async () => 'unused inference' }, () => true)
  const conversations = new Map<string, ConversationService>(), sends: { action: string; params: Record<string, unknown> }[] = []
  const adapter = new QqAdapter(store, new AttachmentStore(store, 'unused-qq-fixture'), async () => '收到啦', services, memory)
  let peer: WebSocket | undefined, sent = 0
  server.on('connection', socket => {
    peer = socket
    socket.on('message', data => {
      const request = JSON.parse(data.toString()) as { action: string; params: Record<string, unknown>; echo: string }
      let result: unknown = {}
      if (request.action === 'get_login_info') result = { user_id: 11 }
      if (request.action === 'get_friend_list') result = [{ user_id: 22 }]
      if (request.action.startsWith('send_')) { sends.push(request); result = { message_id: `out-${++sent}` } }
      socket.send(JSON.stringify({ status: 'ok', retcode: 0, echo: request.echo, data: result }))
    })
  })
  try {
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Expected an owned test port')
    services.onebot = async () => ({ url: `ws://127.0.0.1:${address.port}`, token: 'fixture' })
    await adapter.activate({ ownerAccount: '22', groups: ['44'], probability: 0 }, (id, name) => {
      let conversation = conversations.get(id)
      if (!conversation) {
        conversation = adapter.create(id, () => true)
        store.db.prepare('INSERT INTO companion_conversations VALUES(?,?,?,?,?,?,?)').run(id, 'qq', JSON.stringify(conversation.emptyRegistration()), 'main', name, 1, 'active')
        conversations.set(id, conversation)
      }
      return conversation
    })
    await vi.waitFor(() => expect(adapter.connected).toBe(true))
    const incoming = (id: number, type: 'group' | 'private', group = 44, mention = false, user = 22) => peer!.send(JSON.stringify({
      post_type: 'message', self_id: 11, user_id: user, message_type: type, group_id: group, message_id: id, time: 1000,
      sender: { nickname: 'User' }, message: [...(mention ? [{ type: 'at', data: { qq: '11' } }] : []), { type: 'text', data: { text: '京都旅行' } }],
    }))
    incoming(1, 'private'); incoming(1, 'private'); incoming(2, 'private', 44, false, 99)
    await vi.waitFor(() => expect(sends).toHaveLength(1))
    incoming(3, 'group', 55, true); incoming(4, 'group'); incoming(5, 'group', 44, true)
    await vi.waitFor(() => expect(sends).toHaveLength(2))
    expect(store.db.prepare("SELECT count(*) n FROM messages WHERE json_extract(body,'$.direction')='in'").get()?.n).toBe(3)
    expect(sends[1]?.action).toBe('send_group_msg')
    expect(memory.events.identities.scene('qq:11:private:22')).toBe('owner_private')
    expect(memory.events.identities.scene('qq:11:group:44')).toBe('group')
    await vi.waitFor(() => expect(store.db.prepare("SELECT count(*) n FROM chat_deliveries WHERE state='sent'").get()?.n).toBe(2))
  } finally {
    await adapter.deactivate()
    await Promise.all([...conversations.values()].map(service => service.close()))
    memory.close(); await services.close()
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    store.close()
  }
})
