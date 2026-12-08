import { Checkbox } from '../forms/Checkbox.tsx'
/** Four scene-specific behavior editors reuse dashboard controls and the owning save transaction. */
import { SecondsInput } from '../forms/SecondsInput.tsx'
import { Input } from '../shared/ui-primitives/Input.tsx'
import type { BehaviorConfig } from '../../src/behavior-config.ts'
import type { ChatScene } from '../../src/chat-presets.ts'

import { behaviorText as t } from './behavior-locales.ts'
type Editable = string | number | boolean | null | Editable[] | { [key: string]: Editable }
function Fields({
  value,
  change,
  locked = [],
  path = 'behavior',
}: {
  value: Record<string, Editable>
  change: (value: Record<string, Editable>) => void
  locked?: string[]
  path?: string
}) {
  return (
    <div className="settings-grid">
      {Object.entries(value).map(([key, item]) => {
        const set = (next: Editable) => { change({ ...value, [key]: next }) }
        if (key === 'alphaLevel') return <label key={key}>{t[key]}<select value={Number(item)} onChange={(event)=>{set(Number(event.target.value))}}>{['silent','quiet','normal','active','noisy'].map((level,index)=><option key={level} value={index}>{t[level]}</option>)}</select></label>
        if (Array.isArray(item) && key === 'alphaLevels') return <fieldset key={key}><legend>{t[key]}</legend>{['silent','quiet','normal','active','noisy'].map((name,i)=><label key={name}>{t[name]}<Input type="number" step="0.001" value={Number(item[i])} onChange={(event)=>{set(item.map((old,j)=>i===j?event.target.valueAsNumber:old))}} /></label>)}</fieldset>
        if (Array.isArray(item))
          return (
            <fieldset key={key}>
              <legend>{t[key]}</legend>
              {item.map((entry, index) => (
                <Fields
                  key={index}
                  path={`${path}.${key}.${index}`}
                  value={entry as Record<string, Editable>}
                  change={(next) => { set(item.map((old, i) => (i === index ? next : old))) }}
                />
              ))}
            </fieldset>
          )
        if (item !== null && typeof item === 'object')
          return (
            <fieldset key={key}>
              <legend>{t[key]}</legend>
              <Fields path={`${path}.${key}`} value={item} change={set} />
            </fieldset>
          )
        if (typeof item === 'boolean')
          return (
            <label key={key}>
              <Checkbox disabled={locked.includes(key)} checked={item} onChange={(event) => { set(event.target.checked) }} />
              {t[key]}
            </label>
          )
        if (key.endsWith('Ms')) return <label key={key}>{t[key]}<SecondsInput id={`${path}.${key}`} value={item as number|null} nullable={key === 'maximumPlanMs'} disabled={locked.includes(key)} change={set} /></label>
        if (typeof item === 'string')
          return (
            <label key={key}>
              {t[key]}
              <textarea value={item} onChange={(event) => { set(event.target.value) }} />
            </label>
          )
        return (
          <label key={key}>
            {t[key]}
            <Input
              type="number"
              disabled={locked.includes(key)}
              step="any"
              value={item ?? ''}
              placeholder={t.unlimited}
              onChange={(event) => { set(event.target.value === '' ? null : event.target.valueAsNumber) }}
            />
          </label>
        )
      })}
    </div>
  )
}
/** Edit program-enforced scene policies separately from prompt substitution targets.
 * @param props - Shared settings draft and the selected scene.
 * @returns Grouped direct scene policy controls.
 */
export function BehaviorSettings({ value, change, scene }: { value:BehaviorConfig; change:(value:BehaviorConfig)=>void; scene:ChatScene }) {
  const groups: [string,string[]][] = [
    ['semantic', ['alphaLevel','threshold','eventOffsets']],
    ['timed', ['timerEnabled']],
    ['planned', ['plannedEnabled','queueLimit','minimumPlanMs','maximumPlanMs']],
    ...(scene==='owner_private'?[['airReading',['unansweredPenalty']] as [string,string[]]]:[['quota',['limit']] as [string,string[]]]),
    ...(scene==='social'?[]:[['quietWaiting',['defaultQuietMs']] as [string,string[]]]),
    ...(scene==='group'?[['airReading',['attention']] as [string,string[]]]:[]),
    ['sleepResponse', ['sleepOffset']],
  ]
  const current:Record<string,Editable>=value.scenes[scene]
  const locked=scene==='owner_private' ? ['queueLimit'] : scene==='group' ? ['plannedEnabled'] : []
  return <section className="behavior-settings"><p className="settings-help">{t.biasHelp}</p><p className="settings-help">{t[`${scene}Help`]}</p>{scene!=='social'&&<p className="settings-help">{t.airHelp}</p>}
    {groups.map(([title,keys])=><section key={title} className="behavior-group"><h2>{t[title]}</h2><Fields path={`behavior.scenes.${scene}`} locked={locked}
      value={Object.fromEntries(Object.entries(current).filter(([key])=>keys.includes(key) || scene==='owner_private' && title==='sleepResponse' && ['forceWakeEnabled','forceWakeWindowMs','forceWakeCount'].includes(key)))}
      change={(next)=>{ change({ ...value,scenes:{ ...value.scenes,[scene]:{ ...current,...next } } }) }} /></section>)}
  </section>
}
/** Edit shared clock, judgment budget and backlog settings.
 * @param props - Complete behavior draft and its update callback.
 * @returns Global controls unaffected by scene selection.
 */
export function GlobalBehaviorSettings({ value,change }:{ value:BehaviorConfig;change:(value:BehaviorConfig)=>void }) {
  return <section className="behavior-settings"><h2>{t.global}</h2><p className="settings-help">{t.timerHelp}</p><Fields value={Object.fromEntries(Object.entries(value).filter(([key])=>key!=='scenes'))}
    change={(next)=>{ change({ ...next,scenes:value.scenes } as BehaviorConfig) }} /></section>
}
