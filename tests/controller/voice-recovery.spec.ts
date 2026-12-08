/** Real SQLite reopen verifies final-delivery checkpoints across acknowledged, pending and unknown sends. */
import { afterEach, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { Store } from '../../src/store.ts'
import { AttachmentStore } from '../../src/attachments.ts'
import { chatDeliverySchema, deliverChatBatch } from '../../src/chat-delivery.ts'

const cleanups:(()=>Promise<void>|void)[]=[]
afterEach(async()=>{for(const close of cleanups.splice(0).reverse())await close()})
it.each(['acknowledged','pending','unknown'] as const)('recovers %s speech without repeating a possible send',async mode=>{
  const root=await mkdtemp(join(tmpdir(),'voice-recovery-'))
  cleanups.push(async()=>{
    if (!relative(resolve(tmpdir()),root).startsWith('voice-recovery-'))throw new Error('Unexpected recovery fixture directory')
    await rm(root,{recursive:true,force:true})
  })
  const path=join(root,'controller.sqlite')
  let store=new Store(path)
  cleanups.push(()=>store.close())
  const conversation='internal:companion',dispatch='source-dispatch',deliveryId='source-dispatch:tool:voice'
  store.saveSettings({...store.settings(),enabled:true})
  store.db.prepare("INSERT INTO companion_conversations VALUES(?,'internal','{}','main','Fixture',0,'active')").run(conversation)
  const attachment=await new AttachmentStore(store,root).put(conversation,'voice.wav','audio/wav',Buffer.from('RIFF fixture WAVE'))
  const body=chatDeliverySchema.parse({dispatchId:dispatch,concludesTurn:true,ids:[dispatch],target:'owner',type:'private',mention:false,version:null,minimumDelayMs:0,maximumDelayMs:0,
    items:[{text:'',segments:[{type:'record',data:{attachmentId:attachment.id,status:'ready',language:'ja',text:'こんにちは',source:'tts'}}],state:'pending',nextAt:null,messageId:null}]})
  store.db.prepare("INSERT INTO tasks VALUES(?,?,'delivering',1,'{}',NULL,NULL)").run(dispatch,conversation)
  store.db.prepare("INSERT INTO chat_jobs VALUES(?,?,0,'reply','running',?)").run(`${dispatch}:reply`,conversation,JSON.stringify({inputHash:'fixture',model:store.settings().chatInference.chat.model,runId:randomUUID(),firstFailure:null,retries:0,nextAt:null,error:null}))
  store.db.prepare("INSERT INTO chat_deliveries VALUES(?,?,0,'ready',?)").run(deliveryId,conversation,JSON.stringify(body))
  let sends=0
  const provider={kind:'external' as const,selfId:'bot',owns:()=>true,allowed:()=>true,send:async()=>{sends++;if(mode==='unknown')throw new Error('Acknowledgement lost');return 'sent-voice'}}
  if(mode==='acknowledged')await deliverChatBatch(store,provider,deliveryId,new AbortController().signal)
  if(mode==='unknown')await expect(deliverChatBatch(store,provider,deliveryId,new AbortController().signal)).rejects.toThrow('Acknowledgement lost')
  store.close()
  store=new Store(path)
  await deliverChatBatch(store,provider,deliveryId,new AbortController().signal)
  expect(sends).toBe(1)
  expect(store.db.prepare('SELECT state FROM chat_deliveries').get()?.state).toBe(mode==='unknown'?'unknown':'sent')
  const job=store.db.prepare('SELECT state,body FROM chat_jobs').get()!
  if(mode!=='unknown') {
    expect(job.state).toBe('completed')
    expect(JSON.parse(String(job.body)).result).toEqual({delivered:true,deliveryId})
    expect(store.visibleContext(conversation).filter(message=>message.direction==='out')).toHaveLength(1)
  } else {
    expect(job.state).not.toBe('completed')
    expect(store.visibleContext(conversation)).toHaveLength(0)
  }
})
