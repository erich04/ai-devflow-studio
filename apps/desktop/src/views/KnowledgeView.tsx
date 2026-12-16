import { useEffect, useRef, type ReactNode } from 'react'
import { ArrowLeft, RefreshCw } from 'lucide-react'
import { HindsightPanel } from '../components/HindsightPanel'
import type {
  Artifact,
  KnowledgeDocument,
  KnowledgeEntity,
  KnowledgeReference,
  KnowledgeRelation,
  KnowledgeSourceCheck,
  RepositoryKnowledgeWarning,
  WorkflowRun,
} from '@ai-devflow/shared'
import { matchesQuery, type FieldDataSource, type SupportContext } from '../app/desktop-view-model'
import type { KnowledgeDirectoryView } from '../app/knowledge-directory-view-model'
import {
  groupKnowledgeReferences,
  type KnowledgeCitation,
  type KnowledgeReferenceGroup,
} from '../app/knowledge-reference-groups'
import {
  describeKnowledgeIndex,
  knowledgeCategoryLabel,
  knowledgeEntityKindLabel,
  knowledgeIndexWarningLabel,
  knowledgeRelationLabel,
  type RawDetail,
} from '../app/knowledge-view-copy'

function RawDetails({ details, testId }: { details: RawDetail[]; testId?: string }) {
  return (
    <details className="gate-technical-details" data-testid={testId}>
      <summary>详情</summary>
      <div className="knowledge-reference-meta">
        {details.map((detail) => (
          <code key={`${detail.label}:${detail.value}`}>{detail.label}：{detail.value}</code>
        ))}
      </div>
    </details>
  )
}

const sourceCheckLabels: Record<KnowledgeSourceCheck['status'], string> = {
  verified: '已核对', invalid_requirement: '校验声明格式有误', manifest_unavailable: '无法核对受 Git 跟踪的 package.json',
  missing_script: '缺少脚本', dependency_mismatch: '依赖声明不符', package_manager_mismatch: '包管理器声明不符',
  source_changed: '源码摘要已变化', source_unavailable: '无法核对受 Git 跟踪的源码',
}

function SourceChecks({ checks }: { checks: KnowledgeSourceCheck[] }) {
  const excluded = checks.filter(check => check.status !== 'verified')
  if (!checks.length) return null
  return <section className="mini-card soft" data-testid="knowledge-source-checks" aria-label="知识来源校验">
    <strong>已核对 {checks.length} 篇，{excluded.length} 篇暂不使用</strong>
    {excluded.length > 0 && <>
      <p>请对照当前代码更新文档声明或恢复依赖，再刷新索引。以下文档暂不参与检索。</p>
      <ul>{excluded.map(check => <li key={check.sourcePath}>
        <code>{check.sourcePath}</code> · {sourceCheckLabels[check.status]} {check.target && <code>{check.target}</code>}
        {check.gateStages.length > 0 && <strong> · 受影响的门禁 {check.gateStages.join('、')}</strong>}
      </li>)}</ul>
    </>}
  </section>
}

export function KnowledgeView({
  query,
  documents,
  entities,
  relations,
  references,
  selectedRun,
  selectedLocalProjectId,
  artifacts,
  supportContext,
  focusedDocumentId,
  focusedReferenceId,
  dataSource,
  indexedAt,
  truncated,
  warnings,
  sourceChecks,
  isLoading,
  onRefresh,
  onReturnToInspector,
  memoryPanel,
  directory,
}: {
  query: string
  documents: KnowledgeDocument[]
  entities: KnowledgeEntity[]
  relations: KnowledgeRelation[]
  references: KnowledgeReference[]
  selectedRun: WorkflowRun | undefined
  /** Host-selected local project owns configuration, including before the first Run. */
  selectedLocalProjectId: string | undefined
  /** Optional: gives citing materials their titles and revisions; without it they read “未加载的材料”. */
  artifacts?: readonly Artifact[] | undefined
  supportContext: SupportContext | null
  focusedDocumentId: string | undefined
  focusedReferenceId: string | undefined
  dataSource: FieldDataSource
  indexedAt: string | undefined
  truncated: boolean
  warnings: RepositoryKnowledgeWarning[]
  sourceChecks?: KnowledgeSourceCheck[] | undefined
  isLoading: boolean
  onRefresh: () => void
  onReturnToInspector: () => void
  /** Rendered under 「记忆管理」 near the end of the page (plan §4.1). */
  memoryPanel?: ReactNode
  /** Knowledge directory, stage usage and checks (knowledge-context plan K4); absent before indexing. */
  directory?: KnowledgeDirectoryView | undefined
}) {
  const maxVisibleEntities = 12
  const maxVisibleRelations = 16
  const entityById = new Map(entities.map((entity) => [entity.id, entity]))
  const groups = groupKnowledgeReferences({ references, documents, run: selectedRun, artifacts })
  const groupByDocumentId = new Map(groups.map((group) => [group.documentId, group]))
  const focusedGroupDocumentId = focusedReferenceId
    ? groups.find((group) => group.citations.some((citation) => citation.referenceId === focusedReferenceId))?.documentId
    : undefined
  const focusDocumentId = focusedDocumentId ?? focusedGroupDocumentId
  const isFocusDocument = (documentId: string) =>
    documentId === focusDocumentId || documentId === focusedGroupDocumentId
  const visibleDocuments = documents
    .filter((document) =>
      isFocusDocument(document.id) ||
      matchesQuery(query, [
        document.title,
        document.category,
        document.summary,
        document.sourcePath,
        ...document.tags,
      ]),
    )
    .sort((left, right) => Number(isFocusDocument(right.id)) - Number(isFocusDocument(left.id)))
  // Cited documents that are not in the current index still appear once, after the indexed ones.
  const unindexedGroups = groups.filter((group) =>
    !group.document && (
      isFocusDocument(group.documentId) ||
      matchesQuery(query, [group.documentId, ...group.citations.map((citation) => citation.placeTitle)])
    ))
  const directlyMatchedEntityIds = new Set(
    entities
      .filter((entity) => matchesQuery(query, [entity.label, entity.kind, entity.sourcePath]))
      .map((entity) => entity.id),
  )
  const matchedRelations = relations.filter((relation) =>
    matchesQuery(query, [
      relation.label,
      entityById.get(relation.source)?.label,
      entityById.get(relation.target)?.label,
    ]) ||
    directlyMatchedEntityIds.has(relation.source) ||
    directlyMatchedEntityIds.has(relation.target),
  )
  const orderedEntityIds: string[] = []
  const candidateEntityIds = new Set<string>()
  function addEntity(entityId: string) {
    if (!candidateEntityIds.has(entityId) && entityById.has(entityId)) {
      candidateEntityIds.add(entityId)
      orderedEntityIds.push(entityId)
    }
  }
  for (const relation of matchedRelations) {
    addEntity(relation.source)
    addEntity(relation.target)
  }
  for (const entityId of directlyMatchedEntityIds) addEntity(entityId)
  const visibleEntities = orderedEntityIds
    .slice(0, maxVisibleEntities)
    .map((entityId) => entityById.get(entityId)!)
  const visibleEntityIds = new Set(visibleEntities.map((entity) => entity.id))
  const visibleRelations = matchedRelations
    .filter((relation) =>
      visibleEntityIds.has(relation.source) && visibleEntityIds.has(relation.target),
    )
    .slice(0, maxVisibleRelations)
  const graphSelectionTruncated =
    orderedEntityIds.length > visibleEntities.length || matchedRelations.length > visibleRelations.length
  const indexCopy = describeKnowledgeIndex({ dataSource, documentCount: documents.length, indexedAt, isLoading })
  const citedPlaceCount = groups.reduce((sum, group) => sum + group.citations.length, 0)

  // Support context from the task page: the cited place is highlighted and scrolled into view.
  const memoryRef = useRef<HTMLElement | null>(null)
  useEffect(() => {
    if (supportContext?.focusTarget === 'project-memory' && supportContext.runId === selectedRun?.id) {
      memoryRef.current?.focus({ preventScroll: true })
      memoryRef.current?.scrollIntoView?.({ block: 'start' })
    }
  }, [supportContext, selectedRun?.id])
  const focusedReferenceRef = useRef<HTMLElement | null>(null)
  const focusedDocumentRef = useRef<HTMLElement | null>(null)
  useEffect(() => {
    const target = focusedReferenceRef.current ?? focusedDocumentRef.current
    target?.scrollIntoView?.({ block: 'nearest' })
  }, [focusedReferenceId, focusDocumentId, focusedGroupDocumentId])

  const renderCitation = (citation: KnowledgeCitation) => {
    const isFocused = citation.referenceId === focusedReferenceId
    return (
      <article
        className={`reference-row ${isFocused ? 'is-focused' : ''}`}
        data-testid={isFocused ? 'focused-knowledge-reference' : 'knowledge-run-reference'}
        key={citation.referenceId}
        ref={isFocused ? focusedReferenceRef : undefined}
      >
        <span>{citation.placeKindLabel}</span>
        <strong>{citation.placeTitle}</strong>
        {citation.contextLabel || citation.otherTaskLabel ? (
          <p>{[citation.otherTaskLabel, citation.contextLabel].filter(Boolean).join(' · ')}</p>
        ) : null}
        <div className="knowledge-reference-meta">
          <span>{citation.relationLabel}</span>
          <span>{citation.reviewStatusLabel}</span>
          {citation.retrievalLabel ? <span>{citation.retrievalLabel}</span> : null}
          {citation.sectionLabel ? <span>章节：{citation.sectionLabel}</span> : null}
          <span>{citation.versionLabel}</span>
          {citation.materialVersionLabel ? <span>{citation.materialVersionLabel}</span> : null}
        </div>
        <RawDetails details={citation.details} />
      </article>
    )
  }

  const renderCitations = (group: KnowledgeReferenceGroup | undefined) =>
    group ? (
      <section className="stack" aria-label={`引用「${group.title}」的位置`} data-testid="knowledge-citation-list">
        <strong>当前任务中有 {group.citations.length} 处引用</strong>
        {group.citations.map(renderCitation)}
      </section>
    ) : null

  const bannerLabel = supportContext?.label ?? ''
  const bannerSource = supportContext?.label.startsWith('搜索结果') ? '来自搜索结果' : '来自任务'

  return (
    <section className="page-grid" data-testid="knowledge-view">
      <div className="page-main">
        {selectedLocalProjectId && <HindsightPanel key={selectedLocalProjectId} projectId={selectedLocalProjectId} documents={documents} />}
        <div className="section-heading">
          <span>知识治理</span>
          <strong>仓库 Markdown 索引</strong>
          <span
            className={`pill ${dataSource.tone}`}
            data-testid="knowledge-data-source"
            title={`${dataSource.label} · ${dataSource.detail}`}
          >
            {indexCopy.badge}
          </span>
        </div>
        <p className="empty-note knowledge-source-note">{indexCopy.note}</p>
        <div className="compact-row" data-testid="knowledge-index-metadata">
          <span title={indexedAt}>{indexCopy.indexedAtLabel}</span>
          <button
            aria-label="刷新仓库知识"
            className="ghost-button"
            disabled={isLoading}
            onClick={onRefresh}
            type="button"
          >
            <RefreshCw size={16} />
            {isLoading ? '索引中' : '刷新索引'}
          </button>
        </div>
        <RawDetails details={indexCopy.details} testId="knowledge-index-details" />
        {sourceChecks && <SourceChecks checks={sourceChecks} />}
        {truncated || warnings.length > 0 ? (
          <div className="mini-card soft" data-testid="knowledge-index-warnings">
            <strong>{truncated ? '索引结果已截断' : '索引警告'}</strong>
            {warnings.map((warning) => (
              <span key={warning} title={warning}>{knowledgeIndexWarningLabel(warning)}</span>
            ))}
            {warnings.length > 0 ? (
              <RawDetails details={warnings.map((warning) => ({ label: '警告代码', value: warning }))} />
            ) : null}
          </div>
        ) : null}
        {supportContext?.focusTarget === 'knowledge-reference' ? (
          <div className="support-context-banner" data-testid="support-context-banner">
            <div>
              <span className="panel-label">{bannerSource}</span>
              <strong>{bannerLabel}</strong>
              <p>查看引用来源后可以返回任务，继续处理当前步骤；返回不会改变任务进度。</p>
            </div>
            <button className="ghost-button" type="button" onClick={onReturnToInspector}>
              <ArrowLeft size={16} />
              返回任务
            </button>
          </div>
        ) : null}
        {directory ? (
          <section
            aria-labelledby="knowledge-directory-heading"
            className="knowledge-directory"
            data-testid="knowledge-directory"
          >
            <div className="section-heading section-heading--inline">
              <span>知识目录</span>
              <strong id="knowledge-directory-heading">{directory.rootLabel}</strong>
            </div>
            <div className="knowledge-directory-instructions" data-testid="knowledge-project-instructions">
              <span className={`pill ${directory.instructions.tone}`}>项目说明</span>
              <span>{directory.instructions.label}</span>
              {directory.instructions.details.length > 0 ? <RawDetails details={directory.instructions.details} /> : null}
            </div>
            {directory.documentCount === 0 ? (
              <p className="empty-note" data-testid="knowledge-directory-empty">
                知识目录中还没有文档。在 {directory.rootLabel} 下提交 Markdown 规范后，刷新索引即可在各阶段注入。
              </p>
            ) : (
            <table className="table knowledge-stage-table" data-testid="knowledge-stage-budgets">
              <caption>各阶段整篇注入的规范（{directory.budgetLabel}）</caption>
              <thead>
                <tr>
                  <th scope="col">阶段</th>
                  <th scope="col">注入文档</th>
                  <th scope="col">Gate 依据</th>
                  <th scope="col">用量</th>
                </tr>
              </thead>
              <tbody>
                {directory.stages.map((row) => (
                  <tr data-testid="knowledge-stage-budget" key={row.stage}>
                    <th scope="row">{row.label}</th>
                    <td>{row.documentCount} 份</td>
                    <td>{row.gateCount ? `${row.gateCount} 份` : '无'}</td>
                    <td>
                      {row.usageLabel}
                      {row.overBudgetCount ? <span className="pill warn">{row.overBudgetCount} 份超出，只列入目录</span> : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            )}
            <div
              className={`mini-card ${directory.findings.length ? 'soft' : ''}`}
              data-testid="knowledge-checks"
            >
              <strong>检查结果</strong>
              <p>{directory.summary}</p>
              <p className="knowledge-checks-note">这些检查只用于提示，不会阻断任何步骤或 Gate。</p>
              {directory.findings.length > 0 ? (
                <ul className="knowledge-check-list">
                  {directory.findings.map((finding) => (
                    <li data-testid="knowledge-check-finding" key={finding.id}>
                      <span className="pill warn">{finding.kindLabel}</span>
                      <code>{finding.location}</code>
                      <span>{finding.message}</span>
                      <RawDetails details={finding.details} />
                    </li>
                  ))}
                </ul>
              ) : null}
              {directory.notes.map((note) => (
                <p className="knowledge-checks-note" key={note}>{note}</p>
              ))}
            </div>
          </section>
        ) : null}
        {visibleDocuments.length === 0 && unindexedGroups.length === 0 ? (
          <p className="empty-note">没有匹配的知识文档</p>
        ) : (
          <div className="knowledge-doc-list">
            {visibleDocuments.map((document) => (
              <article
                className={`knowledge-doc-card ${isFocusDocument(document.id) ? 'is-focused' : ''}`}
                data-testid={isFocusDocument(document.id) ? 'focused-knowledge-document' : 'knowledge-document'}
                key={document.id}
                ref={document.id === focusDocumentId ? focusedDocumentRef : undefined}
              >
                <div>
                  <span title={document.category}>{knowledgeCategoryLabel(document.category)}</span>
                  <strong>{document.title}</strong>
                </div>
                <p>{document.summary}</p>
                <code>{document.sourcePath}</code>
                {directory?.documentStages[document.id] ? (
                  <div className="knowledge-reference-meta" data-testid="knowledge-document-stages">
                    <span>{directory.documentStages[document.id]!.stagesLabel}</span>
                    <span>{directory.documentStages[document.id]!.gateLabel}</span>
                  </div>
                ) : null}
                <div className="tag-list">
                  {document.tags.map((tag) => (
                    <span key={tag}>{tag}</span>
                  ))}
                </div>
                {renderCitations(groupByDocumentId.get(document.id))}
              </article>
            ))}
            {unindexedGroups.map((group) => (
              <article
                className={`knowledge-doc-card ${isFocusDocument(group.documentId) ? 'is-focused' : ''}`}
                data-testid={isFocusDocument(group.documentId) ? 'focused-knowledge-document' : 'knowledge-document'}
                key={group.documentId}
                ref={group.documentId === focusDocumentId ? focusedDocumentRef : undefined}
              >
                <div>
                  <span>未索引</span>
                  <strong>{group.title}</strong>
                </div>
                <p>引用记录仍然保留；刷新索引后如果文档仍存在，会显示完整信息。</p>
                {renderCitations(group)}
              </article>
            ))}
          </div>
        )}

        <div className="section-heading section-heading--inline">
          <span>知识图谱</span>
          <strong>文档中的概念与关系</strong>
        </div>
        <div className="knowledge-map">
          {visibleEntities.length === 0 ? (
            <p className="empty-note">没有匹配的知识节点</p>
          ) : (
            visibleEntities.map((entity) => (
              <div
                key={entity.id}
                className={`knowledge-node knowledge-node--${entity.kind}`}
                data-testid="knowledge-graph-node"
              >
                <strong>{entity.label}</strong>
                <span title={entity.kind}>{knowledgeEntityKindLabel(entity.kind)}</span>
              </div>
            ))
          )}
          {visibleRelations.map((relation) => (
            <div className="relation-row" data-testid="knowledge-graph-relation" key={relation.id}>
              {entityById.get(relation.source)?.label ?? relation.source}{' '}
              <span title={relation.label}>{knowledgeRelationLabel(relation.label)}</span>{' '}
              {entityById.get(relation.target)?.label ?? relation.target}
            </div>
          ))}
          {graphSelectionTruncated ? (
            <p className="empty-note knowledge-graph-limit-note">
              图谱较大，当前显示与搜索最相关的 {visibleEntities.length} 个节点。
            </p>
          ) : null}
        </div>

        {memoryPanel ? (
          <section tabIndex={-1} ref={memoryRef} aria-labelledby="knowledge-memory-heading" data-testid="knowledge-memory-section">
            <div className="section-heading section-heading--inline">
              <span>记忆</span>
              <strong id="knowledge-memory-heading">记忆管理</strong>
              {supportContext?.focusTarget === 'project-memory' && supportContext.runId === selectedRun?.id &&
                <button type="button" className="text-button" onClick={onReturnToInspector}>返回验收记录</button>}
            </div>
            {memoryPanel}
          </section>
        ) : null}
      </div>
      <aside className="page-side">
        <strong>知识来源</strong>
        <p>知识文档保存在项目仓库的 Git Markdown 中；这里展示各阶段注入的规范、检查结果和图谱，并列出引用它们的任务位置。修改文档请在仓库中进行。</p>
        <strong>当前任务的引用</strong>
        <p>{selectedRun?.title ?? '尚未选择任务'}</p>
        {references.length === 0 ? (
          <p className="empty-note">当前任务尚未匹配到知识引用。</p>
        ) : (
          <p className="empty-note" data-testid="knowledge-reference-summary">
            {groups.length} 份文档被引用 {citedPlaceCount} 处，引用位置列在各文档下方。
          </p>
        )}
      </aside>
    </section>
  )
}
