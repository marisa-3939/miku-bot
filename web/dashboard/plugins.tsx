/** Conversation plugin cards open full-page configuration and history views. */
import { useEffect, useState } from 'react'
import { Button } from '../shared/ui-primitives/Button.tsx'
import { Checkbox } from '../shared/ui-primitives/Checkbox.tsx'
import { Input } from '../shared/ui-primitives/Input.tsx'
import { Menu } from '../shared/ui-primitives/Menu.tsx'
import { Modal } from '../shared/ui-primitives/Modal.tsx'
import { pluginsZh, pluginsEn } from './plugin-locales.ts'

const t = navigator.language.startsWith('zh') ? pluginsZh : pluginsEn
const scenes = ['owner_private','other_private','group','social'] as const
type Plugin = { id:string; name:string; summary:string; revision:number; enabled:boolean; state:string }
type Config = { revision:number; config:{ scenes:Record<typeof scenes[number],boolean>; conversations:string[] } }
type Conversation = { id:string; name:string; state:string }
type Session = { id:string; conversation:string; state:string; lastActivity:number; reason:string|null; error:string|null }
type Guard = (action:()=>void)=>void
/** The shell owns detail navigation, matching adapter configuration pages. */
export type PluginView = { id:string; tab:'config'|'history' } | null
async function request<T>(path:string,body?:unknown):Promise<T> {
  const response = await fetch(path,body===undefined?{credentials:'same-origin'}:{method:'PATCH',credentials:'same-origin',headers:{'content-type':'application/json'},body:JSON.stringify(body)})
  if(!response.ok) throw new Error(String(response.status))
  return response.json() as Promise<T>
}
async function readConversations():Promise<Conversation[]> {
  const adapters=await request<{id:string}[]>('/api/adapters/')
  const lists=await Promise.all(adapters.map(adapter=>request<Conversation[]>(`/api/adapters/${encodeURIComponent(adapter.id)}/conversations`)))
  return lists.flat().filter(item=>item.state==='active')
}
const label = (value:string):string => value in t ? t[value as keyof typeof t] : value
const name = (plugin:Plugin):string => plugin.id==='story-mode'?t.storyName:plugin.name
const summary = (plugin:Plugin):string => plugin.id==='story-mode'?t.storySummary:plugin.summary
export function PluginsPanel({report,guard,view,changeView}:{report:(text:string)=>void;guard:(value:Guard|null)=>void;view:PluginView;changeView:(value:PluginView)=>void}) {
  const [rows,setRows]=useState<Plugin[]|null>(null),[sessions,setSessions]=useState<Session[]|null>(null),[conversations,setConversations]=useState<Conversation[]>([])
  const [error,setError]=useState(''),[saved,setSaved]=useState<Config|null>(null),[draft,setDraft]=useState<Config|null>(null)
  const [busy,setBusy]=useState(false),[pending,setPending]=useState<string|null>(null),[discard,setDiscard]=useState<(()=>void)|null>(null)
  const [search,setSearch]=useState(''),[menu,setMenu]=useState<string|null>(null),[reload,setReload]=useState(0)
  const dirty=view?.tab==='config'&&!!draft&&JSON.stringify(draft)!==JSON.stringify(saved)
  useEffect(()=>{guard(dirty||busy?action=>{if(!busy)setDiscard(()=>action)}:null);return()=>{guard(null)}},[dirty,busy,guard])
  async function refresh() {
    try {setRows(await request<Plugin[]>('/api/plugins'));setError('')}
    catch {setError(t.failed)}
  }
  useEffect(()=>{void refresh()},[])
  useEffect(()=>{
    if(view||!rows?.some(row=>row.state==='starting'||row.state==='stopping'))return
    const timer=setTimeout(()=>{void refresh()},750)
    return()=>{clearTimeout(timer)}
  },[rows,view])
  useEffect(()=>{
    let stopped=false
    setSaved(null);setDraft(null);setSessions(null);setError('')
    if(!view)return
    const load=async()=>{
      try {
        if(view.tab==='config') {
          const [config,choices]=await Promise.all([request<Config>(`/api/plugins/${encodeURIComponent(view.id)}/config`),readConversations()])
          if(!stopped){setSaved(config);setDraft(structuredClone(config));setConversations(choices)}
        } else {
          const [history,choices]=await Promise.all([request<Session[]>(`/api/plugins/${encodeURIComponent(view.id)}/sessions`),readConversations()])
          if(!stopped){setSessions(history);setConversations(choices)}
        }
      }catch{if(!stopped)setError(t.failed)}
    }
    void load()
    return()=>{stopped=true}
  },[view?.id,view?.tab,reload])
  function leave(action:()=>void) {if(busy)return;if(dirty)setDiscard(()=>action);else action()}
  function go(next:PluginView) {leave(()=>{setSaved(null);setDraft(null);setError('');changeView(next)})}
  async function toggle(plugin:Plugin) {
    setPending(plugin.id)
    try {await request(`/api/plugins/${encodeURIComponent(plugin.id)}`,{revision:plugin.revision,enabled:!plugin.enabled});report(t.saved);await refresh()}
    catch {report(t.changeFailed)}finally{setPending(null)}
  }
  async function save() {
    if(!draft||!view)return
    setBusy(true);setError('')
    try {
      const result=await request<Plugin>(`/api/plugins/${encodeURIComponent(view.id)}`,{revision:draft.revision,config:draft.config})
      const next={...draft,revision:result.revision}
      setSaved(next);setDraft(structuredClone(next));setRows(old=>old?.map(plugin=>plugin.id===result.id?result:plugin)??null)
      report(t.saved)
    }catch{setError(t.saveFailed)}finally{setBusy(false)}
  }
  const selected=rows?.find(plugin=>plugin.id===view?.id)
  const choices=[...conversations,...(draft?.config.conversations??[]).filter(id=>!conversations.some(item=>item.id===id)).map(id=>({id,name:id,state:'unknown'}))]
  const matches=rows?.filter(plugin=>`${name(plugin)} ${plugin.id} ${summary(plugin)}`.toLowerCase().includes(search.toLowerCase()))
  return <section className={`tools-page${view?' plugin-detail-page':''}`}>
    {view?<>
      <header className="adapter-heading"><h1>{selected?name(selected):view.id==='story-mode'?t.storyName:view.id}</h1><Button disabled={busy} variant="ghost" onClick={()=>{go(null)}}>{t.back}</Button></header>
      <nav className="memory-tabs" aria-label={t.navigation}>
        <Button disabled={busy} aria-pressed={view.tab==='config'} onClick={()=>{if(view.tab!=='config')go({...view,tab:'config'})}}>{t.configure}</Button>
        {view.id==='story-mode'&&<Button disabled={busy} aria-pressed={view.tab==='history'} onClick={()=>{if(view.tab!=='history')go({...view,tab:'history'})}}>{t.sessions}</Button>}
      </nav>
      {error&&<div role="alert">{error}<Button disabled={busy} onClick={()=>{leave(()=>{setReload(value=>value+1)})}}>{t.reload}</Button></div>}
      {view.tab==='config'?<>
        <h2>{t.configure}</h2>
        {!draft&&!error&&<div role="status" aria-busy="true">{t.loading}</div>}
        {draft&&<form className="plugin-config" onSubmit={event=>{event.preventDefault();void save()}}>
          <p>{t.scopeHelp}</p><fieldset><legend>{t.scenes}</legend>{scenes.map(scene=><Checkbox key={scene} checked={draft.config.scenes[scene]} label={t[scene]} disabled={busy}
            onChange={checked=>{setDraft({...draft,config:{...draft.config,scenes:{...draft.config.scenes,[scene]:checked}}})}}/>)}</fieldset>
          <fieldset><legend>{t.conversations}</legend><div className="plugin-conversations">{choices.length===0&&<p>{t.noConversations}</p>}{choices.map(item=><Checkbox key={item.id} label={`${item.name} (${item.id})`} checked={draft.config.conversations.includes(item.id)} disabled={busy}
            onChange={checked=>{setDraft({...draft,config:{...draft.config,conversations:checked?[...draft.config.conversations,item.id]:draft.config.conversations.filter(id=>id!==item.id)}})}}/>)}</div></fieldset>
          <p>{t.instructions}</p><p>{t.promptHelp}</p><a href="#chat-settings" aria-disabled={busy} onClick={event=>{if(busy)event.preventDefault()}}>{t.prompts}</a>
          <div className="adapter-actions"><Button type="button" disabled={busy} onClick={()=>{go(null)}}>{t.cancel}</Button><Button type="submit" variant="primary" disabled={busy||!dirty}>{t.save}</Button></div>
        </form>}
      </>:<>
        <header className="adapter-heading"><h2>{t.sessions}</h2><Button onClick={()=>{setReload(value=>value+1)}}>{t.refresh}</Button></header>
        {!sessions&&!error&&<div role="status" aria-busy="true">{t.loading}</div>}
        {sessions?.length===0&&<p>{t.empty}</p>}
        {!!sessions?.length&&<div className="plugin-history"><table><thead><tr><th>{t.conversation}</th><th>{t.state}</th><th>{t.activity}</th><th>{t.reason}</th></tr></thead><tbody>{sessions.map(session=><tr key={session.id}>
          <td>{conversations.find(item=>item.id===session.conversation)?.name??session.conversation}</td><td>{label(session.state)}</td><td>{new Date(session.lastActivity).toLocaleString()}</td><td>{session.reason?label(session.reason):''}{session.error?` · ${t.diaryFailed}`:''}</td>
        </tr>)}</tbody></table></div>}
      </>}
    </>:<>
      <h1>{t.title}</h1>
      <Input className="tools-search" aria-label={t.search} placeholder={t.search} value={search} onChange={event=>{setSearch(event.target.value)}}/>
      {error&&<div role="alert">{error}<Button onClick={()=>{void refresh()}}>{t.reload}</Button></div>}
      {!rows&&!error&&<div className="tools-grid" aria-busy="true">{[0,1,2].map(index=><div key={index} className="tool-card tool-skeleton"/>)}</div>}
      {matches?.length===0&&<p>{t.noPlugins}</p>}
      <div className="tools-grid">{matches?.map(plugin=><article className="tool-card" key={plugin.id}>
        <header><h2>{name(plugin)}</h2><Menu open={menu===plugin.id} portal align="end" onClose={()=>{setMenu(null)}}
          items={[{id:'config',label:t.configure},...(plugin.id==='story-mode'?[{id:'history',label:t.sessions}]:[])]}
          onSelect={item=>{setMenu(null);go({id:plugin.id,tab:item==='history'?'history':'config'})}}
          anchor={<Button variant="ghost" aria-label={`${t.menu}: ${name(plugin)}`} onClick={()=>{setMenu(menu===plugin.id?null:plugin.id)}}>⋯</Button>}/></header>
        <p>{summary(plugin)}</p><footer><span role="status">{label(plugin.state==='failed'?'failedState':plugin.state)}</span>
          <button type="button" role="switch" aria-checked={plugin.enabled} aria-label={`${name(plugin)}: ${plugin.enabled?t.on:t.off}`} className="tool-switch"
            disabled={pending===plugin.id||plugin.state==='starting'||plugin.state==='stopping'} onClick={()=>{void toggle(plugin)}}><span/></button>
        </footer>
      </article>)}</div>
    </>}
    <Modal open={discard!==null} title={t.discardTitle} closeLabel={t.close} onClose={()=>{setDiscard(null)}} footer={<>
      <Button onClick={()=>{setDiscard(null)}}>{t.keep}</Button><Button onClick={()=>{const action=discard;setDiscard(null);guard(null);setSaved(null);setDraft(null);action?.()}}>{t.discard}</Button></>}/>
  </section>
}
