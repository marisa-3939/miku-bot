import { Checkbox } from '../forms/Checkbox.tsx'
/** Scene-local static blocks share one administrator draft with variable configuration. */
import { randomUUID } from '../shared/crypto/index.ts'
import { Button } from '../shared/ui-primitives/Button.tsx'
import { Input } from '../shared/ui-primitives/Input.tsx'
import { Tooltip } from '../shared/ui-primitives/Tooltip.tsx'
import { IconChevronUpOutlineRegular, IconChevronDownOutlineRegular, IconCloseOutlineRegular } from '../shared/ui-primitives/icons/index.tsx'
import type { ChatPreset, ChatPresets, ChatScene } from '../../src/chat-presets.ts'
import type { ConsoleRemote } from '../../src/console-types.ts'
import type { settingsZh } from './locales/settings.ts'

type Catalog = Awaited<ReturnType<ConsoleRemote['chatSettings']>>['catalog']
type Labels = Record<keyof typeof settingsZh, string>
type Block = ChatPreset['scenes'][ChatScene]['blocks'][number]

/** Edit a selected preset's static scene or prompt substitution values.
 * @param props - Current draft, scene, catalog and localized labels.
 * @returns Default-expanded static cards and variable controls, with fixed history positioning.
 */
export function ScenePresetEditor({ value, scene, catalog, t, chinese, busy, variables = false, choose, change }: {
  value: ChatPresets
  scene: ChatScene
  catalog: Catalog
  t: Labels
  chinese: boolean
  busy: boolean
  variables?: boolean
  choose: (id: ChatPreset['id']) => void
  change: (value: ChatPresets) => void
}) {
  const preset = value.presets.find(item => item.id === value.activeId)
  if (!preset) return <p role="alert">{t.presetInvalid}</p>
  const current = preset.scenes[scene]
  const update = (next: ChatPreset) => { change({ ...value, presets: value.presets.map(item => item.id === next.id ? next : item) }) }
  const blocks = (next: Block[]) => { update({ ...preset, scenes: { ...preset.scenes, [scene]: { ...current, blocks: next } } }) }
  const blockName = (block: Block) => block.kind === 'message' ? block.name : catalog.find(item => item.id === block.functionId)?.title[chinese ? 'zh' : 'en'] ?? block.functionId
  const replace = (next: Block) => { blocks(current.blocks.map(item => item.id === next.id ? next : item)) }
  const move = (index: number, delta: number) => {
    const next = [...current.blocks], block = next[index], other = next[index + delta]
    if (!block || !other) return
    next[index] = other; next[index + delta] = block; blocks(next)
  }
  return <div className="presetEditor">
    <label className="current-preset">{t.activePreset}<select value={value.activeId} disabled={busy} onChange={(event) => { choose(event.target.value as ChatPreset['id']) }}>
      {value.presets.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
    </select></label>
    {!variables && <>
      <p className="settings-help">{t.masterTemplateHelp}</p>
      <div className="sessionActions"><Button className="settings-bordered" disabled={busy || value.presets.length >= 32} onClick={() => {
        const clone = structuredClone(preset), id = randomUUID() as ChatPreset['id']
        clone.id = id; clone.name = t.newPreset
        for (const config of Object.values(clone.scenes)) {
          for (const block of [...config.blocks, ...config.activeBlocks]) block.id = randomUUID() as Block['id']
        }
        change({ activeId: id, presets: [...value.presets, clone] })
      }}>{t.duplicatePreset}</Button>
      <Button className="settings-bordered" disabled={busy || value.presets.length === 1} onClick={() => {
        const next = value.presets.filter(item => item.id !== preset.id), first = next[0]
        if (first) change({ activeId: first.id, presets: next })
      }}>{t.removePreset}</Button></div>
      <label>{t.presetName}<Input required maxLength={100} value={preset.name}
        onChange={(event) => { update({ ...preset, name: event.target.value }) }} /></label>
      {current.blocks.map((block, index) => <details key={block.id} className="promptBlock" open>
        <summary className="prompt-block-heading"><span className="prompt-block-number">{index + 1}</span><span className="prompt-block-order">
          <Tooltip label={t.moveUp} portal side="top"><Button aria-label={t.moveUp} disabled={index === 0} onClick={(event) => { event.preventDefault(); move(index, -1) }}><IconChevronUpOutlineRegular /></Button></Tooltip>
          <Tooltip label={t.moveDown} portal side="top"><Button aria-label={t.moveDown} disabled={index === current.blocks.length - 1} onClick={(event) => { event.preventDefault(); move(index, 1) }}><IconChevronDownOutlineRegular /></Button></Tooltip>
        </span><span className="prompt-block-name">{blockName(block)}</span>
        {block.kind === 'message' && <Tooltip label={t.removeBlock} portal side="top"><Button className="settings-bordered prompt-block-delete" aria-label={t.removeBlock} onClick={(event) => { event.preventDefault(); blocks(current.blocks.filter(item => item.id !== block.id)) }}><IconCloseOutlineRegular /></Button></Tooltip>}
        </summary>
        <div className="settings-block-body">
          {block.kind === 'message' ? <>
            <label>{t.blockName}<Input required maxLength={100} value={block.name}
              onChange={(event) => { replace({ ...block, name: event.target.value }) }} /></label>
            <label className="settings-check block-enabled"><Checkbox checked={block.enabled} onChange={(event) => { replace({ ...block, enabled: event.target.checked }) }} /><span>{t.enableBlock}</span></label>
            <label className="block-field-label">{t.messageRole}<select value={block.role} onChange={(event) => {
              const role = event.target.value
              if (role === 'system' || role === 'user' || role === 'assistant') replace({ ...block, role })
            }}><option value="system">{t.systemRole}</option><option value="user">{t.userRole}</option><option value="assistant">{t.assistantRole}</option></select></label>
          </> : <>
            <p className="settings-help">{t.mandatory}</p><p className="settings-help">{t.staticBlockHelp}</p>
            <p className="settings-help">{catalog.find(item => item.id === block.functionId)?.purpose[chinese ? 'zh' : 'en']}</p>
            <p className="settings-help">{t.condition}: {catalog.find(item => item.id === block.functionId)?.condition[chinese ? 'zh' : 'en']}</p>
            <label>{t.managerNote}<textarea rows={2} maxLength={2000} value={block.note}
              onChange={(event) => { replace({ ...block, note: event.target.value }) }} /></label>
            <label className="block-field-label">{t.messageRole}<Input readOnly value={t.systemRole} /></label>
            {(catalog.find(item => item.id === block.functionId)?.variables.length ?? 0) > 0 && <p className="settings-help">{t.variables}: {catalog.find(item => item.id === block.functionId)?.variables.map(key => key === 'maxBriefCharacters' ? 'briefCharacters' : key).join(', ')}</p>}
          </>}
          <label className="block-field-label">{t.blockContent}<textarea rows={7} maxLength={20000} value={block.content} onChange={(event) => { replace({ ...block, content: event.target.value }) }} /></label>
        </div>
      </details>)}
      <Button className="settings-bordered" disabled={busy || current.blocks.length >= 37} onClick={() => { blocks([...current.blocks,
        { id: randomUUID() as Block['id'], name: t.messageBlock, kind: 'message', enabled: true, role: 'system', content: '' }]) }}>{t.addMessageBlock}</Button>
    </>}
    {variables && <><p className="settings-help">{t.variableHelp}</p><p className="settings-help">{t.variableScopeHelp}</p><div className="settings-grid">
      {(['sentenceTokens', 'preferredMessages', 'maximumMessages', 'briefCharacters'] as const).map(key => <label key={key}>{t[key]}<Input required type="number" min={1} value={current.variables[key]}
        onChange={(event) => {
          update({ ...preset, scenes: { ...preset.scenes, [scene]: { ...current,
            variables: { ...current.variables, [key]: event.target.valueAsNumber } } } })
        }} /></label>)}
    </div></>}
  </div>
}
