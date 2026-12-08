/** Revision-bound settings and content-free persona synchronization diagnostics. */
import { useEffect,useState } from 'react'
import type { PersonaConfig } from '../../src/persona-config.ts'
import type { PersonaMemory } from '../../src/persona-memory.ts'
import { personaEn,personaZh } from './persona-memory-locales.ts'
import { Checkbox } from '../forms/Checkbox.tsx'
import { SecondsInput } from '../forms/SecondsInput.tsx'
import { Input } from '../shared/ui-primitives/Input.tsx'
import { Button } from '../shared/ui-primitives/Button.tsx'
const t=navigator.language.startsWith('zh')?personaZh:personaEn
type Status=ReturnType<PersonaMemory['status']>

export function PersonaMemorySettings({value,change}:{value:PersonaConfig;change:(value:PersonaConfig)=>void}) {
  const [status,setStatus]=useState<Status|null>(null),[error,setError]=useState('')
  async function load(){try{const response=await fetch('/api/persona-memory',{credentials:'same-origin'});if(!response.ok)throw new Error();setStatus(await response.json() as Status);setError('')}catch{setError(t.failure)}}
  useEffect(()=>{if(value.enabled)void load()},[value.enabled])
  const names:Record<string,string>={shortSummary:t.short,personaUpdate:t.integrate,personaGuidance:t.guidance,personaSummary:t.compact}
  return <><h2>{t.title}</h2><p className="settings-help">{t.help}</p>
    <label className="settings-check"><Checkbox checked={value.enabled} onChange={event=>{change({...value,enabled:event.target.checked})}} />{t.enabled}</label>
    <div className="settings-grid">{(['short','guidance'] as const).map(kind=><div key={kind}>
      <label>{kind==='short'?t.shortMessages:t.guideMessages}<Input type="number" min={2} max={4096} value={value[kind].messages} onChange={event=>{change({...value,[kind]:{...value[kind],messages:event.target.valueAsNumber}})}} /></label>
      <label>{kind==='short'?t.shortWait:t.guideWait}<SecondsInput id={`persona.${kind}`} value={value[kind].waitMs} minimum={0} change={waitMs=>{if(waitMs!=null)change({...value,[kind]:{...value[kind],waitMs}})}} /></label>
    </div>)}
      {(['retainedMessages','refreshAtMessages','batchSize','guidanceBytes','journalBytes','middleTokens','longTokens','middlePacks','inputTokens','inputBytes'] as const).map(key=><label key={key}>{t[key]}<Input type="number" min={1} value={value[key]} onChange={event=>{change({...value,[key]:event.target.valueAsNumber})}} /></label>)}
      <label>{t.batchWaitMs}<SecondsInput id="persona.batch" value={value.batchWaitMs} minimum={0} change={batchWaitMs=>{if(batchWaitMs!=null)change({...value,batchWaitMs})}} /></label>
      <label>{t.coldGuidanceMs}<SecondsInput id="persona.coldGuidance" value={value.coldGuidanceMs} minimum={60} change={coldGuidanceMs=>{if(coldGuidanceMs!=null)change({...value,coldGuidanceMs})}} /></label>
    </div>
    <details><summary>{t.status}</summary><Button onClick={()=>{void load()}}>{t.reload}</Button>{error&&<p role="alert">{error}</p>}
      {status&&<>
        <h3>{t.requestSizes}</h3>{status.requestSizes?.map((row,index)=><p key={index}>{t[String(row.kind) as keyof typeof t]??String(row.kind)} · {Number(row.tokens)} tokens · {Number(row.bytes)} B</p>)}
        <h3>{t.recovery}</h3>{status.recovery.map(row=><p key={row.namespace}>{row.namespace} · {t.queueGeneration}: {row.generation}{row.lastReset&&<> · {t.resetAt}: {new Date(row.lastReset.at).toLocaleString()} · {row.lastReset.reason} · {t.discarded}: {row.lastReset.discardedSubmissions}/{row.lastReset.discardedJobs}</>}</p>)}
        <h3>{t.queue}</h3>{status.queue.map((row,index)=><p key={index}>{String(row.namespace)} · {t[String(row.state) as keyof typeof t]??String(row.state)}: {Number(row.count)}</p>)}
        <h3>{t.generation}</h3>{status.states.map(row=><p key={row.namespace}>{row.namespace} · {row.generation} · {t.revision}: {row.revision} · {t.entries}: {row.entries} · {t.longBlocks}: {row.longBlocks??0} · {t.middleBlocks}: {row.middleBlocks??0} · {t.format}: {row.format??1}</p>)}
        <h3>{t.pressure}</h3>{status.pressure.map((row,index)=><p key={index}>{String(row.conversation)} · {t[String(row.kind) as keyof typeof t]??String(row.kind)} · {t.through}: {Number(row.through_seq)} · {t.discardedThrough}: {row.discardedThrough} · {row.waitingForReply?t.waitingForReply:`${t.anchor}: ${row.anchor}`} · {t.due}: {row.due_at===null?'—':new Date(Number(row.due_at)).toLocaleString()}</p>)}
        <h3>{t.slides}</h3>{status.slides?.map((row,index)=><p key={index}>{String(row.conversation)} · {Number(row.first)}–{Number(row.cutoff)} · {t[String(row.state) as keyof typeof t]??String(row.state)}</p>)}
        <h3>{t.guidance}</h3>{status.guidance.map(row=><p key={row.conversation}>{row.conversation} · {t.generated}: {row.revision} · {t[row.validity]} · {t.through}: {row.through}{row.coldReason&&<> · {t.coldReason}: {t[row.coldReason]}</>}{row.injection&&<> · {t.injection}: {row.injection.revision} / {new Date(row.injection.time).toLocaleString()} / {row.injection.state}</>}</p>)}
        <h3>{t.state}</h3>{status.jobs.map((row,index)=><p key={index}>{t[String(row.kind) as keyof typeof t]??String(row.kind)} · {t[String(row.state) as keyof typeof t]??String(row.state)}: {Number(row.count)}</p>)}
        <h3>{t.usage}</h3><p>{t.unknownCost}</p><table><thead><tr><th>{t.kind}</th><th>{t.count}</th><th>{t.input}</th><th>{t.output}</th><th>{t.cache}</th></tr></thead><tbody>{status.usage.map((row,index)=><tr key={index}><td>{names[String(row.purpose)]??String(row.purpose)}</td><td>{Number(row.count)}</td><td>{Number(row.input)}</td><td>{Number(row.output)}</td><td>{Number(row.cache_hit)}</td></tr>)}</tbody></table>
      </>}
    </details></>
}
