'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import type {
  CollaborationView,
  CollaborationCommand,
  CollaborationOperation,
  CollaborationEntry,
} from '@ai-devflow/shared'
import { usePanelQuery } from './lib/use-panel-query'
import { formatWebTime } from './web-labels'

type Props = {
  actorId: string
  projectId: string
  runId: string
  runVersion: number
  members: Array<{ id: string; name: string }>
}
function description(entry: CollaborationEntry, name: (id: string) => string) {
  switch (entry.operation) {
    case 'note':
      return '添加记录'
    case 'takeover':
      return '接手跟进'
    case 'claim':
      return '开始跟进'
    case 'release':
      return '结束跟进'
    case 'handoff':
      return '交接给 ' + name(entry.ownerId!)
  }
}

export function RunCollaboration(props: Props) {
  return <Room key={JSON.stringify([props.actorId, props.projectId, props.runId, props.runVersion])} {...props} />
}

function Room({ actorId, projectId, runId, runVersion, members }: Props) {
  const path =
    '/api/team/projects/' + encodeURIComponent(projectId) + '/runs/' + encodeURIComponent(runId) + '/collaboration'
  const [tick, setTick] = useState(0)
  const [live, setLive] = useState(false)
  const [pending, setPending] = useState(false)
  const [draft, setDraft] = useState('')
  const [target, setTarget] = useState('')
  const [notice, setNotice] = useState('')
  const [uncertain, setUncertain] = useState<CollaborationCommand>()
  const posting = useRef<AbortController | null>(null)
  const refresh = useCallback(() => setTick((v) => v + 1), [])
  const load = useCallback(
    async (signal: AbortSignal) => {
      const response = await fetch(path, { cache: 'no-store', signal })
      if (!response.ok) throw new Error('Unavailable')
      const value = (await response.json()) as CollaborationView
      if (
        value.actorId !== actorId ||
        value.projectId !== projectId ||
        value.runId !== runId ||
        !Array.isArray(value.entries)
      )
        throw new Error('Scope changed')
      return value
    },
    [actorId, projectId, runId, path],
  )
  const result = usePanelQuery(load, tick)
  const room = result.state === 'ready' ? result.data : null
  const available = (room?.recipients ?? []).filter((m) => m.id && m.id !== actorId)
  const name = (id: string) =>
    available.find((m) => m.id === id)?.name ?? members.find((m) => m.id === id)?.name ?? id
  const selected = available.some((m) => m.id === target) ? target : ''
  useEffect(() => {
    if (!selected && target) setTarget('')
  }, [selected, target])
  useEffect(() => {
    // Refresh after a reconnect or a missed signal from another API process.
    const timer = setInterval(refresh, 20000)
    let stream: EventSource | undefined
    try {
      stream = new EventSource('/api/events/stream?' + new URLSearchParams({ projectId }), {
        withCredentials: true,
      })
      stream.onopen = () => {
        setLive(true)
        refresh()
      }
      stream.onerror = () => {
        setLive(false)
        refresh()
      }
      stream.addEventListener('collaboration.updated', (event) => {
        try {
          if (JSON.parse((event as MessageEvent).data).runId === runId) refresh()
        } catch {
          refresh()
        }
      })
    } catch {
      setLive(false)
    }
    return () => {
      clearInterval(timer)
      stream?.close()
      posting.current?.abort()
    }
  }, [projectId, runId, refresh])

  async function post(body: CollaborationCommand) {
    if (posting.current) return
    const controller = new AbortController()
    posting.current = controller
    setPending(true)
    setNotice('')
    try {
      const response = await fetch(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: controller.signal,
      })
      if (response.ok) {
        if (body.text) setDraft('')
        if (body.targetId) setTarget('')
        setUncertain(undefined)
        setNotice('已保存')
      } else if (response.status >= 500) throw new Error('Outcome unknown')
      else {
        setUncertain(undefined)
        setNotice(
          response.status === 409
            ? '其他成员已更新任务，请核对最新记录后再提交。'
            : response.status === 400
              ? '请检查字数和内容，避免密钥或本机路径。'
              : '当前无法操作，请检查团队权限。',
        )
      }
    } catch {
      if (!controller.signal.aborted) {
        setUncertain(body)
        setNotice('未收到确认。可安全重试同一请求。')
      }
    } finally {
      posting.current = null
      if (!controller.signal.aborted) {
        setPending(false)
        refresh()
      }
    }
  }
  function send(operation: CollaborationOperation) {
    if (!room || pending || uncertain || room.runVersion !== runVersion) return
    if (operation === 'handoff' && !selected) return
    const commandId = Array.from(crypto.getRandomValues(new Uint8Array(16)), (v) =>
      v.toString(16).padStart(2, '0'),
    ).join('')
    void post({
      operation,
      commandId,
      expectedVersion: room.version,
      runVersion,
      ...(['note', 'handoff', 'takeover'].includes(operation) && { text: draft.trim() }),
      ...(operation === 'handoff' && { targetId: selected }),
    })
  }

  const mine = room?.ownerId === actorId
  const canEdit = room?.canWrite && room.runVersion === runVersion
  return (
    <section className="studio-chain-panel run-collaboration" aria-label="团队跟进">
      <header className="studio-section-heading">
        <div>
          <span className="collaboration-connection" data-live={live}>
            团队跟进 · {live ? '实时连接' : '定期刷新'}
          </span>
          <h2>{!room ? '团队记录' : room.ownerId ? name(room.ownerId) + ' 正在跟进' : '等待成员跟进'}</h2>
        </div>
        <button type="button" onClick={refresh}>
          刷新记录
        </button>
      </header>
      {result.state === 'error' && <p role="alert">无法读取协作记录，请检查登录状态和项目权限。</p>}
      {room && (
        <>
          <p className="collaboration-hint">跟进人负责沟通和交接。执行与审批权限保持不变。</p>
          {room.runVersion !== runVersion && <p role="alert">任务版本已更新，请刷新页面后再操作。</p>}
          {room.entries.length > 0 && (
            <ol aria-label="最近的跟进记录">
              {room.entries
                .slice()
                .reverse()
                .map((entry) => (
                  <li key={entry.version} data-action={entry.operation}>
                    <div>
                      <strong>{name(entry.actorId)}</strong> {description(entry, name)}
                      <time dateTime={entry.at}>
                        {formatWebTime(entry.at)} · 任务 v{entry.runVersion}
                      </time>
                    </div>
                    {entry.text && <p>{entry.text}</p>}
                  </li>
                ))}
            </ol>
          )}
          {canEdit && (
            <fieldset disabled={pending || !!uncertain}>
              <label>
                协作记录
                <textarea
                  rows={2}
                  maxLength={1200}
                  value={draft}
                  onChange={(event) => {
                    setDraft(event.target.value)
                    setNotice('')
                  }}
                  placeholder="记录复现步骤、验证结果或交接事项，避免敏感信息"
                />
              </label>
              <div className="collaboration-actions">
                <button
                  className="collaboration-primary"
                  disabled={!draft.trim()}
                  type="button"
                  onClick={() => send('note')}
                >
                  添加记录
                </button>
                {!room.ownerId && (
                  <button type="button" onClick={() => send('claim')}>
                    我来跟进
                  </button>
                )}
                {!mine && room.ownerId && room.canTakeover && (
                  <button type="button" disabled={!draft.trim()} onClick={() => send('takeover')}>
                    说明原因并接手
                  </button>
                )}
                {mine && (
                  <>
                    <select
                      aria-label="交接给"
                      value={selected}
                      disabled={!available.length}
                      onChange={(event) => {
                        setTarget(event.target.value)
                        setNotice('')
                      }}
                    >
                      <option value="">{available.length ? '选择接手人' : '暂无可交接成员'}</option>
                      {available.map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.name}
                        </option>
                      ))}
                    </select>
                    <button type="button" disabled={!selected || !draft.trim()} onClick={() => send('handoff')}>
                      交接
                    </button>
                    <button className="collaboration-release" type="button" onClick={() => send('release')}>
                      结束跟进
                    </button>
                  </>
                )}
              </div>
            </fieldset>
          )}
          {canEdit && mine && selected && !draft.trim() && (
            <p className="collaboration-hint">请填写交接事项，再交给 {name(selected)}。</p>
          )}
          {uncertain && (
            <button type="button" disabled={pending} onClick={() => void post(uncertain)}>
              重试原请求
            </button>
          )}
          <div role="status">{notice}</div>
        </>
      )}
    </section>
  )
}
