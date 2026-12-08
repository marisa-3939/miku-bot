/** Typing must follow real gateway admission, never task queue admission. */
import {expect,it} from 'vitest'
import {Store} from '../../src/store.ts'
import {markChatInference,typingConversations} from '../../src/chat-inference.ts'
it('keeps queued and semantic work silent, retains a started batch through delivery and removes terminal work',()=>{
 const store=new Store(':memory:')
 try {
 store.db.prepare("INSERT INTO tasks(id,conversation,state,selected,body) VALUES('batch','qq:bot:private:peer','queued',1,'{}')").run()
 expect([...typingConversations(store)]).toEqual([])
 store.db.prepare("UPDATE tasks SET state='generating'").run()
 expect([...typingConversations(store)]).toEqual([])
 markChatInference(store,'batch')
 expect([...typingConversations(store)]).toEqual(['qq:bot:private:peer'])
 store.db.prepare("UPDATE tasks SET state='delivering'").run()
 expect(typingConversations(store).size).toBe(1)
 store.db.prepare("UPDATE tasks SET state='completed'").run()
 expect(typingConversations(store).size).toBe(0)
 store.db.prepare("UPDATE tasks SET state='queued'").run()
 expect(typingConversations(store).size).toBe(0)
 }finally{store.close()}
})
