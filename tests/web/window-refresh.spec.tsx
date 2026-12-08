// @vitest-environment jsdom
/** Refresh administration reads bounded metadata and retries only through the group owner. */
import {afterEach,expect,it,vi} from 'vitest'
import {cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react'
import {RefreshGroups} from '../../web/dashboard/memory.tsx'

afterEach(()=>{cleanup();vi.restoreAllMocks()})

it('shows frozen group counts and gaps and refreshes after manual recovery',async()=>{
  let retried=false
  const fetcher=vi.spyOn(globalThis,'fetch').mockImplementation(async(input,options)=>{
    const path=String(input)
    if(path.endsWith('/refresh-retry')){
      expect(options?.method).toBe('POST');expect(JSON.parse(String(options?.body))).toEqual({id:'fixture-group'});retried=true
      return new Response(JSON.stringify({ok:true}),{status:200})
    }
    expect(path.endsWith('/refresh-groups')).toBe(true)
    return new Response(JSON.stringify([{id:'fixture-group',conversation:'fixture-conversation',state:retried?'ready':'frozen',cutoff:257,created_at:1,applied_at:2,
      total:5,completed:retried?5:3,frozen:retried?0:2,error:retried?null:'CHAT_RETRIES_EXHAUSTED',gaps:[{from:258,through:260,reason:'WINDOW_REFRESH_SKIPPED'}]}]),{status:200})
  })
  render(<RefreshGroups report={vi.fn()} />)
  expect(await screen.findByText('258–260',{exact:false})).toBeTruthy()
  expect(screen.getByText('CHAT_RETRIES_EXHAUSTED')).toBeTruthy()
  const button=screen.getByRole('button',{name:/Retry unfinished tasks|重试未完成任务/})
  fireEvent.click(button)
  await waitFor(()=>expect(screen.queryByRole('button',{name:/Retry unfinished tasks|重试未完成任务/})).toBeNull())
  expect(fetcher.mock.calls.filter(([input])=>String(input).endsWith('/refresh-retry'))).toHaveLength(1)
  expect(fetcher.mock.calls.filter(([input])=>String(input).endsWith('/refresh-groups')).length).toBeGreaterThanOrEqual(2)
})

it('reports a rejected retry without changing frozen results',async()=>{
  const report=vi.fn()
  vi.spyOn(globalThis,'fetch').mockImplementation(async(input)=>String(input).endsWith('/refresh-retry')?
    new Response(JSON.stringify({error:'REFRESH_RETRY_UNKNOWN'}),{status:409}):
    new Response(JSON.stringify([{id:'fixture',conversation:'fixture',state:'frozen',cutoff:257,created_at:1,applied_at:null,total:2,completed:1,frozen:1,error:'MODEL_OUTCOME_UNKNOWN',gaps:[]}]),{status:200}))
  render(<RefreshGroups report={report} />)
  fireEvent.click(await screen.findByRole('button',{name:/Retry unfinished tasks|重试未完成任务/}))
  await waitFor(()=>expect(report).toHaveBeenCalledOnce())
  expect(screen.getByText('MODEL_OUTCOME_UNKNOWN')).toBeTruthy()
})
