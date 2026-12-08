/** Conversation-owned attention and acknowledged owner initiative, independent of model text. */
import { z } from 'zod'
import type { Store, ConversationMessage } from './store.ts'
import type { BehaviorConfig } from './behavior-config.ts'
import { resolveChatScene } from './memory-identities.ts'

const ownerSchema = z.object({generation:z.number().int().nonnegative(),bubbles:z.number().int().nonnegative()}).strict()
const attentionSchema = z.object({heat:z.number().nonnegative().finite(),fatigue:z.number().nonnegative().finite(),at:z.number().finite()}).strict()
/** Persisted decaying interaction state for one account in one conversation. */
export type Attention = z.infer<typeof attentionSchema>

/** Resolve a bounded delay after judgment, rather than before it.
 * @param baseline - Administrator-owned scene delay.
 * @param judged - Validated Laya delay.
 * @returns Milliseconds in the protocol's zero-to-five-second range.
 */
export function quietDelay(baseline:number,judged:number):number { return Math.min(5000,Math.max(baseline,judged)) }

/** Owns metadata registration so conversation deletion removes all derived attention. */
export class AirReading {
  constructor(private store:Store,private clock:()=>number=Date.now) {}
  /** Save a conversation-owned checkpoint.
   * @param conversation - Exact deletion owner.
   * @param key - Controller-generated metadata key.
   * @param value - JSON checkpoint.
   */
  save(conversation:string,key:string,value:unknown):void {
    this.store.setMeta(key,value)
    this.store.db.prepare('INSERT OR REPLACE INTO conversation_meta VALUES(?,?)').run(key,conversation)
  }
  /** Read the current owner response generation and confirmed bubble count.
   * @param conversation - Verified owner conversation.
   * @returns Validated durable counters.
   */
  owner(conversation:string) { return ownerSchema.parse(this.store.getMeta(`behavior.air.owner.${conversation}`,{generation:0,bubbles:0})) }
  /** Reset on a deduplicated admitted owner receipt, before semantic classification.
   * @param conversation - Source conversation.
   * @param message - Platform input identity.
   */
  receipt(conversation:string,message:string):void {
    if(resolveChatScene(this.store,conversation)!=='owner_private')return
    const key=`behavior.air.receipt.${conversation}:${message}`
    if(this.store.getMeta(key,false))return
    this.save(conversation,key,true)
    this.save(conversation,`behavior.air.owner.${conversation}`,{generation:this.owner(conversation).generation+1,bubbles:0})
  }
  /** Bind timer acknowledgment to the response generation observed before model work.
   * @param conversation - Owner conversation.
   * @param dispatch - Logical reply identity.
   */
  bind(conversation:string,dispatch:string):void {
    if(resolveChatScene(this.store,conversation)!=='owner_private')return
    const key=`behavior.air.generation.${dispatch}`
    if(this.store.getMeta<number|null>(key,null)===null)this.save(conversation,key,this.owner(conversation).generation)
  }
  /** Count a single confirmed message in the same transaction as its send checkpoint.
   * @param conversation - Delivery owner.
   * @param dispatch - Logical reply identity.
   * @param identity - Unique delivery item identity.
   */
  bubble(conversation:string,dispatch:string,identity:string):void {
    if(resolveChatScene(this.store,conversation)!=='owner_private')return
    const row=this.store.db.prepare('SELECT body FROM tasks WHERE id=?').get(dispatch)
    if(!row || JSON.parse(String(row.body)).behavior?.trigger!=='timer')return
    const owner=this.owner(conversation)
    if(this.store.getMeta(`behavior.air.generation.${dispatch}`,-1)!==owner.generation)return
    const key=`behavior.air.bubble.${identity}`
    if(this.store.getMeta(key,false))return
    this.save(conversation,key,true)
    this.save(conversation,`behavior.air.owner.${conversation}`,{...owner,bubbles:owner.bubbles+1})
  }
  /** Read time-decayed state without mutating it during a revisable judgment.
   * @param conversation - Group conversation.
   * @param participant - Authoritative platform sender account.
   * @param config - Effective group coefficients.
   * @returns State at the controller clock.
   */
  attention(conversation:string,participant:string,config:BehaviorConfig['scenes']['group']['attention']):Attention {
    const at=this.clock(),old=attentionSchema.parse(this.store.getMeta(this.attentionKey(conversation,participant),{heat:0,fatigue:0,at}))
    const elapsed=Math.max(0,at-old.at)
    return {heat:Math.min(config.maximumHeat,old.heat*2**(-elapsed/config.heatHalfLifeMs)),fatigue:old.fatigue*2**(-elapsed/config.fatigueHalfLifeMs),at:Math.max(at,old.at)}
  }
  /** Compute only this participant's threshold adjustment.
   * @param state - Decayed interaction state.
   * @param config - Group coefficients.
   * @returns Additive score threshold offset.
   */
  offset(state:Attention,config:BehaviorConfig['scenes']['group']['attention']):number {
    return Math.min(config.maximumFatigueOffset,config.fatigueStep*Math.max(0,state.fatigue-config.fatigueStart))-config.heatStep*state.heat
  }
  /** Commit a directed attempt or one successful reply, idempotently per settled batch.
   * @param conversation - Group conversation.
   * @param dispatch - Settled reply batch.
   * @param participant - Platform account.
   * @param directed - Whether admitted metadata explicitly addresses this bot.
   * @param delivered - Whether the complete response was acknowledged.
   */
  interaction(conversation:string,dispatch:string,participant:string,directed:boolean,delivered:boolean):void {
    const key=`behavior.air.interaction.${JSON.stringify([dispatch,participant])}`
    const previous=z.object({directed:z.boolean(),delivered:z.boolean()}).strict().parse(this.store.getMeta(key,{directed:false,delivered:false}))
    const nextDirected=directed&&!previous.directed,nextDelivered=delivered&&!previous.delivered
    if(!nextDirected&&!nextDelivered)return
    const cfg=this.store.settings().behavior.scenes.group.attention,state=this.attention(conversation,participant,cfg)
    this.save(conversation,this.attentionKey(conversation,participant),{...state,
      heat:Math.min(cfg.maximumHeat,state.heat+(nextDirected?cfg.directedHeat:0)+(nextDelivered?cfg.replyHeat:0)),
      fatigue:state.fatigue+(!previous.directed&&!previous.delivered?1:0)})
    this.save(conversation,key,{directed:previous.directed||directed,delivered:previous.delivered||delivered})
  }
  /** Recognize bot-directed metadata using records owned by this conversation.
   * @param messages - One sender's current inputs.
   * @returns Whether an at, poke or verified quote targets the bot.
   */
  directed(messages:ConversationMessage[]):boolean {
    return messages.some(message=>message.segments.some(segment=>{
      if(segment.type==='at')return String(segment.data.qq)===message.selfId
      if(segment.type==='poke')return String(segment.data.target??segment.data.qq)===message.selfId
      if(segment.type!=='reply')return false
      const row=this.store.db.prepare('SELECT body FROM context_messages WHERE conversation=? AND id=?').get(message.conversation,String(segment.data.id))
      return !!row && z.object({direction:z.enum(['in','out'])}).loose().parse(JSON.parse(String(row.body))).direction==='out'
    }))
  }
  private attentionKey(conversation:string,participant:string) { return `behavior.air.attention.${JSON.stringify([conversation,participant])}` }
  /** Remove derived state after an explicit context clear; historical decisions remain intact.
   * @param conversation - Cleared conversation.
   */
  clear(conversation:string):void {
    this.store.db.prepare("DELETE FROM meta WHERE key IN (SELECT key FROM conversation_meta WHERE conversation=? AND key LIKE 'behavior.air.%')").run(conversation)
    this.store.db.prepare("DELETE FROM conversation_meta WHERE conversation=? AND key LIKE 'behavior.air.%'").run(conversation)
  }
}

/** Reconstruct only positively acknowledged historical timer bubbles during schema migration.
 * @param store - Store inside its migration transaction.
 */
export function migrateAirReading(store:Store):void {
  const air=new AirReading(store)
  for(const row of store.db.prepare('SELECT DISTINCT conversation FROM chat_deliveries').all()) {
    const conversation=String(row.conversation)
    if(!store.db.prepare('SELECT 1 FROM memory_contexts WHERE conversation=?').get(conversation) &&
      !store.db.prepare("SELECT 1 FROM companion_conversations WHERE id=? AND adapter='internal'").get(conversation))continue
    if(resolveChatScene(store,conversation)!=='owner_private')continue
    const last=store.db.prepare("SELECT max(seq) seq FROM context_messages WHERE conversation=? AND json_extract(body,'$.direction')='in' AND NOT EXISTS(SELECT 1 FROM json_each(body,'$.segments') s WHERE json_extract(s.value,'$.type')='system')").get(conversation)?.seq??0
    let bubbles=0
    for(const delivery of store.db.prepare('SELECT id,body FROM chat_deliveries WHERE conversation=?').all(conversation)) {
      const body=z.object({dispatchId:z.string().optional(),items:z.array(z.object({state:z.string(),messageId:z.string().nullable()}))}).loose().parse(JSON.parse(String(delivery.body)))
      const dispatch=body.dispatchId??String(delivery.id),task=store.db.prepare('SELECT body FROM tasks WHERE id=?').get(dispatch)
      if(!task || JSON.parse(String(task.body)).behavior?.trigger!=='timer')continue
      body.items.forEach((item,index)=>{
        if(item.state!=='sent'||item.messageId===null)return
        const record=store.db.prepare('SELECT seq FROM context_messages WHERE conversation=? AND id=? AND seq>?').get(conversation,item.messageId,last)
        if(record) {bubbles++;air.save(conversation,`behavior.air.bubble.${String(delivery.id)}:reply:${index}`,true)}
      })
    }
    air.save(conversation,`behavior.air.owner.${conversation}`,{generation:0,bubbles})
  }
}
