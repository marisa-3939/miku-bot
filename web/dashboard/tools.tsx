/** Installed tools expose revisioned switches and declarative configuration. */
import { useEffect, useState } from 'react'
import { Button } from '../shared/ui-primitives/Button.tsx'
import { Input } from '../shared/ui-primitives/Input.tsx'
import { Checkbox } from '../shared/ui-primitives/Checkbox.tsx'
import { Menu } from '../shared/ui-primitives/Menu.tsx'
import { Modal } from '../shared/ui-primitives/Modal.tsx'
import { toolsZh, toolsEn } from './locales/tools.ts'
const t = navigator.language.startsWith('zh') ? toolsZh : toolsEn
type Tool = {
  id: string
  version: number
  revision: number
  name: string
  summary: string
  enabled: boolean
  state: 'running' | 'stopped' | 'starting' | 'stopping' | 'failed'
}
type Config = {
  revision: number
  information?: Record<string, string>
  config: Record<string, unknown>
  fields: { key: string; label: string; type: 'string' | 'number' | 'boolean'; secret?: boolean; min?: number; max?: number; step?: number }[]
}
function fieldLabel(key: string, fallback: string): string {
  return key in t ? t[key as keyof typeof t] : fallback
}
async function request<T>(path = '', body?: unknown): Promise<T> {
  const response = await fetch(
    `/api/tools${path}`,
    body === undefined
      ? { credentials: 'same-origin' }
      : {
        method: 'PATCH',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      },
  )
  if (!response.ok) throw new Error(String(response.status))
  return response.json() as Promise<T>
}
/** Render searchable fixed-size cards with controller-owned lifecycle state.
 * @param props - Dashboard operation reporting callback.
 * @returns Installed tools and their configuration dialog.
 */
export function ToolsPanel({ report }: { report: (text: string) => void }) {
  const [rows, setRows] = useState<Tool[] | null>(null),
    [error, setError] = useState(false),
    [search, setSearch] = useState(''),
    [pending, setPending] = useState<string | null>(null)
  const [menu, setMenu] = useState<string | null>(null)
  const [selected, setSelected] = useState<Tool | null>(null),
    [config, setConfig] = useState<Config | null>(null),
    [configError, setConfigError] = useState(false)
  async function refresh() {
    try {
      setRows((await request<Tool[]>()).map(tool =>
        tool.id === 'send_voice' ? { ...tool, name: t.voiceToolName, summary: t.voiceToolSummary } : tool,
      ))
      setError(false)
    } catch {
      setError(true)
    }
  }
  useEffect(() => {
    void refresh()
  }, [])
  useEffect(() => {
    if (!rows?.some(row => row.state === 'starting' || row.state === 'stopping')) return
    const timer = setTimeout(() => {
      void refresh()
    }, 750)
    return () => {
      clearTimeout(timer)
    }
  }, [rows])
  async function toggle(tool: Tool) {
    setPending(tool.id)
    try {
      await request(`/${encodeURIComponent(tool.id)}`, { revision: tool.revision, enabled: !tool.enabled })
      report(t.saved)
      await refresh()
    } catch {
      report(t.changeFailed)
    } finally {
      setPending(null)
    }
  }
  async function configure(tool: Tool) {
    setSelected(tool)
    setConfig(null)
    setConfigError(false)
    try {
      setConfig(await request<Config>(`/${encodeURIComponent(tool.id)}/config`))
    } catch {
      setConfigError(true)
    }
  }
  async function save() {
    if (!selected || !config) return
    setPending(selected.id)
    try {
      await request(`/${encodeURIComponent(selected.id)}/config`, { revision: config.revision, config: config.config })
      report(t.saved)
      setSelected(null)
      await refresh()
    } catch {
      report(t.changeFailed)
    } finally {
      setPending(null)
    }
  }
  const matches = rows?.filter(row =>
    `${row.name} ${row.id} ${row.summary}`.toLowerCase().includes(search.toLowerCase()),
  )
  return (
    <section className="tools-page">
      <h1>{t.title}</h1>
      <Input
        className="tools-search"
        aria-label={t.search}
        placeholder={t.search}
        value={search}
        onChange={(event) => {
          setSearch(event.target.value)
        }}
      />
      {error && (
        <div role="alert">
          {t.loadFailed}
          <Button
            onClick={() => {
              void refresh()
            }}
          >
            {t.retry}
          </Button>
        </div>
      )}
      {!rows && !error && (
        <div className="tools-grid" aria-busy="true">
          {[0, 1, 2].map(index => (
            <div key={index} className="tool-card tool-skeleton" />
          ))}
        </div>
      )}
      {matches?.length === 0 && <p>{t.empty}</p>}
      <div className="tools-grid">
        {matches?.map(tool => (
          <article className="tool-card" key={tool.id}>
            <header>
              <h2>{tool.name}</h2>
              <Menu
                open={menu === tool.id}
                portal
                align="end"
                onClose={() => {
                  setMenu(null)
                }}
                items={[{ id: 'configure', label: t.configure }]}
                onSelect={() => {
                  setMenu(null)
                  void configure(tool)
                }}
                anchor={
                  <Button
                    variant="ghost"
                    aria-label={`${t.menu}: ${tool.name}`}
                    onClick={() => {
                      setMenu(menu === tool.id ? null : tool.id)
                    }}
                  >
                    ⋯
                  </Button>
                }
              />
            </header>
            <p>{tool.summary}</p>
            <footer>
              <span role="status">{t[tool.state]}</span>
              <button
                type="button"
                role="switch"
                aria-checked={tool.enabled}
                aria-label={`${tool.name}: ${tool.enabled ? t.enabled : t.disabled}`}
                className="tool-switch"
                disabled={pending === tool.id || tool.state === 'starting' || tool.state === 'stopping'}
                onClick={() => {
                  void toggle(tool)
                }}
              >
                <span />
              </button>
            </footer>
          </article>
        ))}
      </div>
      <Modal
        open={selected !== null}
        onClose={() => {
          if (!pending) setSelected(null)
        }}
        title={selected?.name ?? t.configure}
        closeLabel={t.close}
      >
        <p>{selected?.summary}</p>
        {config?.information && Object.entries(config.information).map(([key, value]) => (
          <p key={key}>{fieldLabel(key, key)}: {value}</p>
        ))}
        {configError ? (
          <p role="alert">{t.loadFailed}</p>
        ) : !config ? (
          <div aria-busy="true" />
        ) : !config.fields.length ? (
          <p>{t.noConfig}</p>
        ) : (
          <form
            className="tool-configuration"
            onSubmit={(event) => {
              event.preventDefault()
              void save()
            }}
          >
            <div className="settings-grid">
              {config.fields.map(field => (
                <div key={field.key} className={field.type === 'boolean' ? 'tool-config-toggle' : undefined}>
                  {field.type === 'boolean' ? (
                    <Checkbox
                      label={fieldLabel(field.key, field.label)}
                      checked={config.config[field.key] === true}
                      onChange={(checked) => {
                        setConfig({ ...config, config: { ...config.config, [field.key]: checked } })
                      }}
                    />
                  ) : (
                    <label className="tool-config-field">
                      {fieldLabel(field.key, field.label)}
                      <Input
                        type={field.secret ? 'password' : field.type === 'number' ? 'number' : 'text'}
                        min={field.min} max={field.max} step={field.step ?? 'any'}
                        value={
                          typeof config.config[field.key] === 'string' || typeof config.config[field.key] === 'number'
                            ? String(config.config[field.key])
                            : ''
                        }
                        onChange={(event) => {
                          setConfig({
                            ...config,
                            config: {
                              ...config.config,
                              [field.key]: field.type === 'number' ? Number(event.target.value) : event.target.value,
                            },
                          })
                        }}
                      />
                    </label>
                  )}
                </div>
              ))}
            </div>
            <Button type="submit" disabled={pending !== null}>
              {t.save}
            </Button>
          </form>
        )}
      </Modal>
    </section>
  )
}
