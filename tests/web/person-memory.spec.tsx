/** Product rendering preserves the three person dimensions and historical-block grouping. */
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { PersonMemorySettings } from '../../web/dashboard/person-memory.tsx'
import { personMemoryEn, personMemoryZh } from '../../web/dashboard/person-memory-locales.ts'
import { SessionPanel } from '../../web/dashboard/session-panel.tsx'
import { settingsEn as t } from '../../web/dashboard/locales/settings.ts'
import { settingsSchema } from '../../src/config.ts'

it('renders independent person and reference budgets using matching English and Chinese labels',()=>{
  const settings=settingsSchema.parse({})
  const html=renderToStaticMarkup(createElement(PersonMemorySettings,{person:settings.personMemory,quotes:settings.quoteContext,changePerson:()=>{},changeQuotes:()=>{}}))
  const labels=navigator.language.startsWith('zh')?personMemoryZh:personMemoryEn
  expect(html).toContain(labels.tokens);expect(html).toContain(labels.minimumCharacters)
  expect(html).toContain(labels.quoteEnabled);expect(html).toContain('value="30"')
  expect(Object.keys(personMemoryZh)).toEqual(Object.keys(personMemoryEn))
})
it('shows a single grouped quote body before person A and the current original message with an explicit slot count',()=>{
  const message={id:'trigger',conversation:'group',selfId:'bot',sender:'A',name:'A',time:1,direction:'in' as const,segments:[{type:'text',data:{text:'current A'}}]}
  const html=renderToStaticMarkup(createElement(SessionPanel,{conversation:'group',messages:[message],t,refresh:async()=>{},feedback:async()=>{},
    state:{id:'group',count:1,memory:{history:null,recent:[],gaps:[]},work:[],delivery:[],windowCount:2,entries:[
      {kind:'quote',anchor:'trigger',id:'quote-B',messages:[{...message,id:'old-B',sender:'B',name:'B',segments:[{type:'text',data:{text:'historical B'}}]}]},
      {kind:'person',anchor:'trigger',namespace:'main',person:'person-A',revision:1,platform:'qq',account:'A',content:{description:'objective A',impression:'cautious A',recentChange:'changed A'},projection:{role:'system',content:'frozen note'}},
      {kind:'message',seq:1,message},
    ]}}))
  expect(html.indexOf('historical B')).toBeLessThan(html.indexOf('objective A'))
  expect(html.indexOf('objective A')).toBeLessThan(html.indexOf('current A'))
  expect(html).toContain('cautious A');expect(html).toContain('changed A')
  expect(html).not.toContain('frozen note')
})
