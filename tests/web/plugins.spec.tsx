// @vitest-environment jsdom
/** Plugin lists stay lightweight; full-page editing preserves revision-bound drafts. */
import { useState } from 'react'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { PluginsPanel, type PluginView } from '../../web/dashboard/plugins.tsx'
import { pluginsEn as t } from '../../web/dashboard/plugin-locales.ts'

afterEach(()=>{cleanup();vi.unstubAllGlobals()})
function fixture() {
  let conflict=false
  let plugin={id:'story-mode',name:'story',summary:'story',revision:3,enabled:false,state:'stopped'}
  const config={revision:3,enabled:false,config:{scenes:{owner_private:false,other_private:false,group:false,social:false},conversations:[] as string[]},fields:[{key:'scenes',type:'scenes'}],information:{}}
  const writes:unknown[]=[],paths:string[]=[]
  const fetcher=vi.fn(async(input:RequestInfo|URL,init?:RequestInit)=>{
    const path=String(input);paths.push(path)
    if(init?.method==='PATCH'){
      const body=JSON.parse(String(init.body)) as {revision:number;enabled?:boolean;config?:typeof config.config}
      writes.push(body)
      if(conflict)return new Response('{}',{status:409})
      const enabled=body.enabled??plugin.enabled
      plugin={...plugin,revision:plugin.revision+1,enabled,state:enabled?'running':'stopped'}
      config.revision=plugin.revision;config.enabled=plugin.enabled
      if(body.config)config.config=structuredClone(body.config)
      return Response.json(plugin)
    }
    if(path==='/api/plugins')return Response.json([plugin])
    if(path==='/api/plugins/story-mode/config')return Response.json(config)
    if(path==='/api/plugins/story-mode/sessions')return Response.json([{id:'story-fixture',conversation:'internal:companion',state:'completed',lastActivity:1,reason:'command',error:null}])
    if(path==='/api/adapters/')return Response.json([{id:'internal'}])
    if(path==='/api/adapters/internal/conversations')return Response.json([{id:'internal:companion',name:'Main',state:'active'}])
    throw new Error(path)
  })
  vi.stubGlobal('fetch',fetcher)
  const report=vi.fn(),guard=vi.fn()
  function Host() {
    const [view,changeView]=useState<PluginView>(null)
    return <PluginsPanel report={report} guard={guard} view={view} changeView={changeView}/>
  }
  render(<Host/>)
  async function open(action:string) {
    fireEvent.click(await screen.findByRole('button',{name:`${t.menu}: ${t.storyName}`}))
    fireEvent.click(await screen.findByRole('menuitem',{name:action}))
  }
  return {writes,paths,report,guard,open,conflict:(value:boolean)=>{conflict=value}}
}
it('uses searchable tool-style cards and switches without loading story records or configuration',async()=>{
  const f=fixture()
  await screen.findByRole('heading',{name:t.storyName})
  expect(screen.queryByRole('heading',{name:t.sessions})).toBeNull()
  expect(f.paths).toEqual(['/api/plugins'])
  fireEvent.change(screen.getByRole('textbox',{name:t.search}),{target:{value:'missing'}})
  expect(screen.getByText(t.noPlugins)).toBeTruthy()
  fireEvent.change(screen.getByRole('textbox',{name:t.search}),{target:{value:'story'}})
  fireEvent.click(screen.getByRole('switch',{name:`${t.storyName}: ${t.off}`}))
  await waitFor(()=>expect(screen.getByRole('switch',{name:`${t.storyName}: ${t.on}`}).getAttribute('aria-checked')).toBe('true'))
  expect(f.writes).toEqual([{revision:3,enabled:true}])
  expect(f.paths.some(path=>path.includes('/sessions')||path.includes('/config'))).toBe(false)
  await f.open(t.configure)
  fireEvent.click(await screen.findByRole('checkbox',{name:t.group}))
  fireEvent.click(screen.getByRole('button',{name:t.save}))
  await waitFor(()=>expect((screen.getByRole('button',{name:t.save}) as HTMLButtonElement).disabled).toBe(true))
  expect(f.writes[1]).toEqual({revision:4,config:{scenes:{owner_private:false,other_private:false,group:true,social:false},conversations:[]}})
  fireEvent.click(screen.getByRole('button',{name:t.back}))
  expect(screen.getByRole('switch',{name:`${t.storyName}: ${t.on}`}).getAttribute('aria-checked')).toBe('true')
})
it('edits on a full page, preserves conflicting drafts and stays on configuration after saving',async()=>{
  const f=fixture();await f.open(t.configure)
  await screen.findByRole('checkbox',{name:t.owner_private})
  expect(screen.getByRole('heading',{name:t.configure})).toBeTruthy()
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.queryByRole('switch')).toBeNull()
  expect(screen.getAllByRole('checkbox')).toHaveLength(5)
  fireEvent.click(screen.getByRole('checkbox',{name:t.owner_private}))
  fireEvent.click(screen.getByRole('checkbox',{name:'Main (internal:companion)'}))
  await waitFor(()=>expect(typeof f.guard.mock.calls.at(-1)?.[0]).toBe('function'))
  f.conflict(true)
  fireEvent.click(screen.getByRole('button',{name:t.save}))
  await screen.findByText(t.saveFailed)
  expect((screen.getByRole('checkbox',{name:t.owner_private}) as HTMLInputElement).checked).toBe(true)
  expect(f.writes[0]).toEqual({revision:3,config:{scenes:{owner_private:true,other_private:false,group:false,social:false},conversations:['internal:companion']}})
  f.conflict(false)
  fireEvent.click(screen.getByRole('button',{name:t.save}))
  await waitFor(()=>expect(f.report).toHaveBeenCalledWith(t.saved))
  expect(screen.getByRole('heading',{name:t.configure})).toBeTruthy()
  expect((screen.getByRole('button',{name:t.save}) as HTMLButtonElement).disabled).toBe(true)
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(f.paths).not.toContain('/api/plugins/story-mode/sessions')
  fireEvent.click(screen.getByRole('button',{name:t.back}))
  expect(screen.getByRole('switch',{name:`${t.storyName}: ${t.off}`}).getAttribute('aria-checked')).toBe('false')
})
it('loads story records only in their full-page view and removes them on return to the list',async()=>{
  const f=fixture();await f.open(t.sessions)
  await screen.findByRole('table')
  expect(screen.getByRole('cell',{name:'Main'})).toBeTruthy()
  expect(screen.queryByRole('checkbox')).toBeNull()
  expect(f.paths.filter(path=>path.endsWith('/sessions'))).toHaveLength(1)
  fireEvent.click(screen.getByRole('button',{name:t.back}))
  await screen.findByRole('textbox',{name:t.search})
  expect(screen.queryByRole('table')).toBeNull()
  expect(screen.queryByRole('heading',{name:t.sessions})).toBeNull()
})
it('protects back and tab navigation while keeping the configuration outside the discard dialog',async()=>{
  const f=fixture();await f.open(t.configure)
  fireEvent.click(await screen.findByRole('checkbox',{name:t.owner_private}))
  fireEvent.click(screen.getByRole('button',{name:t.sessions}))
  let dialog=await screen.findByRole('dialog',{name:t.discardTitle})
  expect(within(dialog).queryByRole('checkbox')).toBeNull()
  expect(f.paths).not.toContain('/api/plugins/story-mode/sessions')
  fireEvent.click(within(dialog).getByRole('button',{name:t.keep}))
  fireEvent.click(screen.getByRole('button',{name:t.back}))
  dialog=await screen.findByRole('dialog',{name:t.discardTitle})
  fireEvent.click(within(dialog).getByRole('button',{name:t.discard}))
  await screen.findByRole('textbox',{name:t.search})
  expect(screen.queryByRole('checkbox')).toBeNull()
})
