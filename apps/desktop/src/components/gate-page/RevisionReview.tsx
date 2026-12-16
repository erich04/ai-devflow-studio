import type { GateButton } from '../../app/gate-decision/projection'
import { ReviewDialog } from '../ReviewDialog'
import { useDecisionPage, type DecisionPageValue } from './DecisionPageContext'

export function revisionSnapshot(scope: DecisionPageValue, button: GateButton) {
  const { costLines, list } = scope.view.bar
  const impact = costLines.filter(line => line.kind === 'generation' || line.buttonId === button.id).map(line => line.text)
  const signature = JSON.stringify([scope.revisionKey, button.id, button.label, list.composedText, list.proposalIds, impact])
  return { id: button.id, signature, impact }
}

export function RevisionReview({ pending, close }: { pending: ReturnType<typeof revisionSnapshot>; close(): void }) {
  const scope = useDecisionPage()
  const { list, buttons, meta } = scope.view.bar
  const button = buttons.find(item => item.id === pending.id)
  const current = button?.enabled && list.actionable && revisionSnapshot(scope, button).signature === pending.signature
  return <ReviewDialog title="确认修订内容" confirmLabel="确认提交修订" disabled={!current} onCancel={close} onConfirm={() => {
    if (!current || !button) return
    close()
    scope.dispatch(button)
  }}>
    {current ? <>
      <p><strong>{list.header}</strong></p>
      <pre className="workflow-confirm-text">{list.composedText}</pre>
      {Object.keys(scope.drafts).length > 0 && <p className="gate-note gate-note--warn">只有上面列出的内容会提交。尚未加入清单的草稿不会发送。</p>}
      {pending.impact.map(text => <p key={text} className="meta">{scope.renderText?.(text) ?? text}</p>)}
      {meta.deadline && <p>{meta.deadline.text}</p>}
    </> : <p role="alert">版本、清单、费用或可用操作已经变化。请返回重新核对，本次没有提交。</p>}
  </ReviewDialog>
}
