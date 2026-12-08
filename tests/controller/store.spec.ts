import { describe, it, expect } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store, SCHEMA_VERSION, type QQMessage } from '../../src/store.ts'

describe('chat-only request admission', () => {
  it('reserves ordinary Chat and rejects task-bound or retired roles', () => {
    const store = new Store(':memory:')
    try {
      expect(store.reserveCall('chat')).toBeTypeOf('string')
      for (const role of ['supervisor', 'planning', 'test', 'coding', 'judge', 'review'])
        expect(() => store.reserveCall(role)).toThrow('retired')
      expect(() => store.reserveCall('chat', 'historical-task')).toThrow('retired')
      expect(store.db.prepare('PRAGMA user_version').get()?.user_version).toBe(SCHEMA_VERSION)
    } finally { store.close() }
  })
})

describe('QQ persistence', () => {
  it('restores only the latest window and never restores a cleared session from audit records', () => {
    const root = mkdtempSync(join(tmpdir(), 'evolve-store-'))
    const path = join(root, 'store.sqlite')
    let store = new Store(path)
    try {
      const append = (i: number) => {
        const message: QQMessage = {
          id: String(i),
          conversation: 'bot:private:a',
          selfId: 'bot',
          sender: 'a',
          name: 'A',
          time: i,
          direction: i % 2 ? 'in' : 'out',
          segments: [
            { type: 'text', data: { text: `message-${i}` } },
            { type: 'record', data: {} },
          ],
        }
        store.append(message)
      }
      store.transaction(() => { for (let i = 1; i <= 100; i++) append(i) })
      append(101)
      store.audit('qq_message', { conversation: 'bot:private:a', id: '101' })
      expect(store.context('bot:private:a')).toHaveLength(101)
      expect(store.context('bot:private:a')[0]?.id).toBe('1')
      store.close()
      store = new Store(path)
      expect(store.context('bot:private:a').at(-1)?.id).toBe('101')
      store.clearContext('bot:private:a')
      store.close()
      store = new Store(path)
      expect(store.context('bot:private:a')).toEqual([])
      expect(store.db.prepare("SELECT count(*) n FROM audit WHERE kind='qq_message'").get()?.n).toBe(1)
    } finally {
      store.close()
      rmSync(root, { recursive: true, force: true })
    }
  })
  it('marks crash-interrupted sends as unknown without enqueueing a resend', () => {
    const root = mkdtempSync(join(tmpdir(), 'evolve-crash-'))
    const path = join(root, 'store.sqlite')
    let store = new Store(path)
    try {
      store.db
        .prepare('INSERT INTO tasks(id,conversation,state,selected) VALUES(?,?,?,1)')
        .run('send', 'private', 'sending')
      store.close()
      store = new Store(path)
      expect(store.db.prepare('SELECT state FROM tasks WHERE id=?').get('send')?.state).toBe('unknown')
    } finally {
      store.close()
      rmSync(root, { recursive: true, force: true })
    }
  })
})
