// @vitest-environment jsdom
/** Settings expose all pressure controls and distinguish supplemental guidance from messages. */
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { cleanup,render,screen } from '@testing-library/react'
import { afterEach,vi,expect,it } from 'vitest'
import { PersonaMemorySettings } from '../../web/dashboard/persona-memory.tsx'
import { personaEn,personaZh } from '../../web/dashboard/persona-memory-locales.ts'
import { settingsSchema } from '../../src/config.ts'

it('renders the disabled default and independent zero-capable summary and guidance controls',()=>{
  const config=settingsSchema.parse({}).personaMemory
  const html=renderToStaticMarkup(createElement(PersonaMemorySettings,{value:config,change:()=>{}}))
  const t=navigator.language.startsWith('zh')?personaZh:personaEn
  for(const label of [t.shortMessages,t.guideMessages,t.shortWait,t.guideWait,t.guidanceBytes,t.journalBytes])expect(html).toContain(label)
  expect(html).toContain('value="16"');expect(html).toContain('value="32"');expect(html).toContain('value="180.00"');expect(html).toContain('value="300.00"')
  expect(html).not.toContain('checked=""');expect(Object.keys(personaEn)).toEqual(Object.keys(personaZh))
})


afterEach(()=>{cleanup();vi.restoreAllMocks()})
it('distinguishes generated guidance, actual request inclusion and discarded queue progress',async()=>{
  const config={...settingsSchema.parse({}).personaMemory,enabled:true}
  vi.spyOn(globalThis,'fetch').mockResolvedValue(new Response(JSON.stringify({enabled:true,queue:[{namespace:'fixture',state:'discarded',count:7}],states:[],usage:[],jobs:[],
    recovery:[{namespace:'fixture',generation:2,lastReset:{at:1,reason:'PERSONA_JSON_INVALID',discardedSubmissions:7,discardedJobs:1}}],
    pressure:[{conversation:'fixture-chat',kind:'short',through_seq:10,discardedThrough:20,due_at:null}],
    guidance:[{conversation:'fixture-chat',revision:3,through:30,validity:'expired',injection:{revision:2,time:1,state:'completed'}}]}),{status:200}))
  render(createElement(PersonaMemorySettings,{value:config,change:()=>{}}))
  const t=navigator.language.startsWith('zh')?personaZh:personaEn
  expect(await screen.findByText('PERSONA_JSON_INVALID',{exact:false})).toBeTruthy()
  expect(screen.getByText(t.injection,{exact:false})).toBeTruthy()
  expect(screen.getByText(t.expired,{exact:false})).toBeTruthy()
  expect(screen.getByText(t.discardedThrough,{exact:false})).toBeTruthy()
})
