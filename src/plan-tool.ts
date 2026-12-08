/** Installed plan tool uses the common lazy selector and finite continuation rules. */
import { z } from 'zod'
import type { ToolPlugin } from './tool-registry.ts'
import { behaviorFor } from './behavior.ts'
import { resolveChatScene } from './memory-identities.ts'
import { planArguments, planOperations } from './plan-opportunities.ts'
import { KnownToolFailure } from './tool-batches.ts'
import { toolPromptDescription } from './functional-prompts.ts'

/** Build the application-delivered plan plugin.
 * @returns Plugin metadata and conversation-scoped execution.
 */
export function planTool():ToolPlugin {
  return {
    id:'plan_opportunity',version:1,name:'主动计划',summary:'创建、查询或取消当前会话未来的一次主动交流判断机会',
    description:toolPromptDescription('plan_opportunity'),configuration:z.object({}).strict(),defaults:{},fields:[],
    bind:context=>{
      const runtime=behaviorFor(context.store)
      if(!runtime||resolveChatScene(context.store,context.conversation)==='group')return undefined
      const key=`plan-tool.query.${context.dispatchId}`
      const query=()=>context.store.getMeta<{ids:string[];continued:boolean}|null>(key,null)
      return {
        name:'plan_opportunity',parameters:planArguments,effect:'write',
        continuations:[{tools:['plan_opportunity'],maximum:1,allowed:()=>!!query()&&!query()!.continued}],
        authorize:raw=>{
          context.authorize()
          const args=planOperations.parse(raw),saved=query()
          if(saved&&(saved.continued||args.operation!=='cancel'||!saved.ids.includes(args.id)))throw new KnownToolFailure('PLAN_CONTINUATION_DENIED')
        },
        execute:async(raw,invocation)=>{
          context.authorize()
          const args=planOperations.parse(raw),plans=runtime.plans()
          if(args.operation==='create') {
            if(!invocation)throw new KnownToolFailure('PLAN_CALL_ID_REQUIRED')
            return JSON.stringify(plans.create(context.conversation,context.dispatchId,invocation.callId,args.delay))
          }
          if(args.operation==='list') {
            const result=plans.list(context.conversation,args.cursor,args.limit)
            context.store.setMeta(key,{ids:result.items.filter(item=>item.cancellable).map(item=>item.id),continued:false})
            context.store.db.prepare('INSERT OR REPLACE INTO conversation_meta VALUES(?,?)').run(key,context.conversation)
            return JSON.stringify(result)
          }
          const result=plans.cancel(context.conversation,args.id)
          if(query())context.store.setMeta(key,{...query(),continued:true})
          return JSON.stringify(result)
        }
      }
    }
  }
}
