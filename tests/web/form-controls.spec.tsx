/** Manager field compatibility and reuse checks. */
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { secondsToMs, SecondsInput } from '../../web/forms/SecondsInput.tsx'
import { Checkbox } from '../../web/forms/Checkbox.tsx'
import { BehaviorSettings,GlobalBehaviorSettings } from '../../web/dashboard/behavior-settings.tsx'
import { defaultBehavior } from '../../src/behavior-config.ts'
import { behaviorText } from '../../web/dashboard/behavior-locales.ts'
it('converts decimal seconds exactly and rejects precision loss or invalid input',()=>{
  expect(secondsToMs('1.25')).toBe(1250)
  expect(secondsToMs('0.01')).toBe(10)
  expect(secondsToMs('0')).toBe(0)
  for(const value of ['', '-1', '1.001', '1e3','NaN','9007199254740992']) expect(secondsToMs(value)).toBeNull()
})
it('shows quiet and attention settings only in their applicable scenes',()=>{
  const render=(scene:'owner_private'|'other_private'|'group'|'social')=>renderToStaticMarkup(createElement(BehaviorSettings,{value:defaultBehavior,scene,change:()=>{}}))
  const owner=render('owner_private'),group=render('group'),other=render('other_private'),social=render('social')
  expect(owner).toContain(behaviorText.unansweredPenalty)
  expect(owner).toContain('value="1.50"')
  expect(owner).not.toContain(behaviorText.limit)
  expect(group).toContain(behaviorText.heatHalfLifeMs)
  expect(group).toContain('value="3.00"')
  expect(other).toContain('value="2.00"')
  expect(other).not.toContain(behaviorText.unansweredPenalty)
  expect(social).not.toContain(behaviorText.defaultQuietMs)
  expect(social).not.toContain(behaviorText.attention)
})
it('projects rounded seconds without committing untouched historical milliseconds',()=>{
  const changes:(number|null)[]=[]
  const html=renderToStaticMarkup(createElement(SecondsInput,{id:'old',value:1234,change:value=>changes.push(value)}))
  expect(html).toContain('value="1.23"')
  expect(changes).toEqual([])
})
it('keeps native checked and disabled behavior on the shared checkbox',()=>{
  const html=renderToStaticMarkup(createElement(Checkbox,{checked:true,disabled:true,readOnly:true}))
  expect(html).toContain('manager-checkbox')
  expect(html).toContain('checked=""')
  expect(html).toContain('disabled=""')
})
it('requires all manager checkboxes to use the shared component',()=>{
  const root=resolve('web')
  for(const directory of ['dashboard']) for(const name of readdirSync(resolve(root,directory))) {
    if(name.endsWith('.tsx')) expect(readFileSync(resolve(root,directory,name),'utf8')).not.toMatch(/<input[^>]*type=["']checkbox/)
  }
})

it('edits shared timer mappings in seconds and permits enabling other-private timers',()=>{
  const html=renderToStaticMarkup(createElement(GlobalBehaviorSettings,{value:defaultBehavior,change:()=>{}}))
  expect(html).toContain(behaviorText.timerIntervals)
  expect(html).toContain('value="1200.00"')
  expect(html).toContain('step="0.01"')
  expect(html).toContain(behaviorText.timerOffsets)
  const scene=renderToStaticMarkup(createElement(BehaviorSettings,{value:defaultBehavior,scene:'other_private',change:()=>{}}))
  expect(scene).toContain('manager-checkbox')
  expect(scene).not.toContain('disabled=""')
  expect(scene).not.toContain('timerMs')
  expect(scene).not.toContain('coldMs')
})
