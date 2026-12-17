import { contextBridge, ipcRenderer } from 'electron'
import type { ContextEngineeringApi } from './context-engineering-state.js'
import { parseContextCollapseEnabled, parseManualCompactInput, ipcChannels, type DevFlowDesktopApi } from './ipc-contract.js'

function onIpcPayload<T>(channel: string, listener: (payload: T) => void) {
  const handler = (_event: Electron.IpcRendererEvent, payload: T) => listener(payload)
  ipcRenderer.on(channel, handler)
  return () => ipcRenderer.removeListener(channel, handler)
}

const contextEngineeringApi: ContextEngineeringApi = {
  getContextEngineeringTelemetry: () => ipcRenderer.invoke(ipcChannels.getContextEngineeringTelemetry),
  setContextCollapseEnabled: async enabled => ipcRenderer.invoke(ipcChannels.setContextCollapseEnabled, parseContextCollapseEnabled(enabled)),
  triggerManualCompact: async input => ipcRenderer.invoke(ipcChannels.triggerManualCompact, parseManualCompactInput(input)),
}
const desktopApi: DevFlowDesktopApi = {
  ...contextEngineeringApi,
  codingHarness: input => ipcRenderer.invoke(ipcChannels.codingHarness, input),
  onCodingHarnessUpdated: listener => onIpcPayload(ipcChannels.codingHarnessUpdated, listener),
  getCodingChangeHistory: (input) => ipcRenderer.invoke(ipcChannels.getCodingChangeHistory, input),
  reviseCodingChangeSet: (input) => ipcRenderer.invoke(ipcChannels.reviseCodingChangeSet, input),
  cancelCodingRevision: (input) => ipcRenderer.invoke(ipcChannels.cancelCodingRevision, input),
  startCodingChangeReview: (input) => ipcRenderer.invoke(ipcChannels.startCodingChangeReview, input),
  cancelCodingChangeReview: (input) => ipcRenderer.invoke(ipcChannels.cancelCodingChangeReview, input),
  getCodingActionCosts: (input) => ipcRenderer.invoke(ipcChannels.getCodingActionCosts, input),
  confirmTestEvidence: (input) => ipcRenderer.invoke(ipcChannels.confirmTestEvidence, input),
  onCodingChangeHistoryUpdated: listener => onIpcPayload(ipcChannels.codingChangeHistoryUpdated, listener),
  listDiagnosticRecords: () => ipcRenderer.invoke(ipcChannels.listDiagnosticRecords),
  listCredentialAccess: () => ipcRenderer.invoke(ipcChannels.listCredentialAccess),
  cancelCredentialAccess: (id) => ipcRenderer.invoke(ipcChannels.cancelCredentialAccess, id),
  modelBudgetContinuation: input => ipcRenderer.invoke(ipcChannels.modelBudgetContinuation, input),
  onModelBudgetContinuationUpdated: listener => onIpcPayload(ipcChannels.modelBudgetContinuationUpdated, listener),
  onModelBudgetUpdated: (listener) => onIpcPayload(ipcChannels.modelBudgetUpdated, listener),
  onCredentialAccessUpdated: (listener) => onIpcPayload(ipcChannels.credentialAccessUpdated, listener),
  workbenchConversation: (input) => ipcRenderer.invoke(ipcChannels.workbenchConversation, input),
  onWorkbenchConversationUpdated: (listener) => onIpcPayload(ipcChannels.workbenchConversationUpdated, listener),
  platform: process.platform,
  loadState: () => ipcRenderer.invoke(ipcChannels.loadState),
  loadDataProfileDiagnostics: () =>
    ipcRenderer.invoke(ipcChannels.loadDataProfileDiagnostics),
  loadDesktopPairing: () => ipcRenderer.invoke(ipcChannels.loadDesktopPairing),
  pairDesktop: (input) => ipcRenderer.invoke(ipcChannels.pairDesktop, input),
  loadRemoteSnapshot: (input) => ipcRenderer.invoke(ipcChannels.loadRemoteSnapshot, input),
  listWorkRequests: (input) => ipcRenderer.invoke(ipcChannels.listWorkRequests, input),
  materializeWorkRequest: (input) =>
    ipcRenderer.invoke(ipcChannels.materializeWorkRequest, input),
  loadRepositoryKnowledge: (input) =>
    ipcRenderer.invoke(ipcChannels.loadRepositoryKnowledge, input),
  refreshRepositoryKnowledge: (input) =>
    ipcRenderer.invoke(ipcChannels.refreshRepositoryKnowledge, input),
  retryRemoteSyncOperation: (input) =>
    ipcRenderer.invoke(ipcChannels.retryRemoteSyncOperation, input),
  selectLocalProject: () => ipcRenderer.invoke(ipcChannels.selectProject),
  getProjectGitStatus: (input) => ipcRenderer.invoke(ipcChannels.getProjectGitStatus, input),
  draftAcceptanceCases: input => ipcRenderer.invoke(ipcChannels.draftAcceptanceCases, input),
  getTestEvidenceFreshness: (input) => ipcRenderer.invoke(ipcChannels.getTestEvidenceFreshness, input),
  watchProjectGitStatus: (input) => ipcRenderer.invoke(ipcChannels.watchProjectGitStatus, input),
  unwatchProjectGitStatus: (input) => ipcRenderer.invoke(ipcChannels.unwatchProjectGitStatus, input),
  saveProjectTestCommand: (input) =>
    ipcRenderer.invoke(ipcChannels.saveProjectTestCommand, input),
  inspectTestEnvironment: (input) => ipcRenderer.invoke(ipcChannels.inspectTestEnvironment, input),
  validateTestCommand: (input) => ipcRenderer.invoke(ipcChannels.validateTestCommand, input),
  runProjectTests: (input) => ipcRenderer.invoke(ipcChannels.runProjectTests, input),
  loadEnforcementPolicy: (input) => ipcRenderer.invoke(ipcChannels.loadEnforcementPolicy, input),
  evaluateGateEnforcement: (input) =>
    ipcRenderer.invoke(ipcChannels.evaluateGateEnforcement, input),
  acceptanceMemory: input => ipcRenderer.invoke(ipcChannels.acceptanceMemory, input),
  workflowRepair: input => ipcRenderer.invoke(ipcChannels.workflowRepair, input),
  createRun: (run) => ipcRenderer.invoke(ipcChannels.createRun, run),
  deleteRun: (input) => ipcRenderer.invoke(ipcChannels.deleteRun, input),
  startAgentRuntime: (input) => ipcRenderer.invoke(ipcChannels.startAgentRuntime, input),
  advanceAgentRuntime: (input) => ipcRenderer.invoke(ipcChannels.advanceAgentRuntime, input),
  cancelAgentRuntime: (input) => ipcRenderer.invoke(ipcChannels.cancelAgentRuntime, input),
  listAgentRuntimes: (input) => ipcRenderer.invoke(ipcChannels.listAgentRuntimes, input),
  getAgentRuntime: (input) => ipcRenderer.invoke(ipcChannels.getAgentRuntime, input),
  listCoordinationSessions: (input) =>
    ipcRenderer.invoke(ipcChannels.listCoordinationSessions, input),
  getCoordinationSession: (input) =>
    ipcRenderer.invoke(ipcChannels.getCoordinationSession, input),
  startCoordinationPlan: (input) =>
    ipcRenderer.invoke(ipcChannels.startCoordinationPlan, input),
  resumeCoordinationSession: (input) =>
    ipcRenderer.invoke(ipcChannels.resumeCoordinationSession, input),
  startCoordinationTask: (input) =>
    ipcRenderer.invoke(ipcChannels.startCoordinationTask, input),
  cancelCoordinationSession: (input) =>
    ipcRenderer.invoke(ipcChannels.cancelCoordinationSession, input),
  listAgentMemoryLifecycle: (input) =>
    ipcRenderer.invoke(ipcChannels.listAgentMemoryLifecycle, input),
  promoteAgentMemoryCandidate: (input) =>
    ipcRenderer.invoke(ipcChannels.promoteAgentMemoryCandidate, input),
  dismissAgentMemoryCandidate: (input) =>
    ipcRenderer.invoke(ipcChannels.dismissAgentMemoryCandidate, input),
  reviseAgentMemory: (input) =>
    ipcRenderer.invoke(ipcChannels.reviseAgentMemory, input),
  deleteAgentMemory: (input) =>
    ipcRenderer.invoke(ipcChannels.deleteAgentMemory, input),
  inspectProjectMemoryRetrieval: (input) => ipcRenderer.invoke(ipcChannels.inspectProjectMemoryRetrieval, input),
  memoryConsolidation: (input) => ipcRenderer.invoke(ipcChannels.memoryConsolidation, input),
  getProjectMemoryStatus: (input) => ipcRenderer.invoke(ipcChannels.getProjectMemoryStatus, input),
  configureProjectMemory: (input) => ipcRenderer.invoke(ipcChannels.configureProjectMemory, input),
  listProjectMemories: (input) => ipcRenderer.invoke(ipcChannels.listProjectMemories, input),
  setStandingAgreement: (input) => ipcRenderer.invoke(ipcChannels.setStandingAgreement, input),
  reviewProjectMemory: (input) => ipcRenderer.invoke(ipcChannels.reviewProjectMemory, input),
  updateProjectMemory: (input) => ipcRenderer.invoke(ipcChannels.updateProjectMemory, input),
  forgetProjectMemory: (input) => ipcRenderer.invoke(ipcChannels.forgetProjectMemory, input),
  forgetProjectMemorySource: (input) => ipcRenderer.invoke(ipcChannels.forgetProjectMemorySource, input),
  clearProjectMemory: (input) => ipcRenderer.invoke(ipcChannels.clearProjectMemory, input),
  listProjectKnowledgePages: (input) => ipcRenderer.invoke(ipcChannels.listProjectKnowledgePages, input),
  refreshProjectKnowledgePage: (input) => ipcRenderer.invoke(ipcChannels.refreshProjectKnowledgePage, input),
  cancelWorkflowAgentNode: (input) => ipcRenderer.invoke(ipcChannels.cancelWorkflowAgentNode, input),
  completeWorkflowAgentNode: (input) =>
    ipcRenderer.invoke(ipcChannels.completeWorkflowAgentNode, input),
  requestClarificationChanges: (input) =>
    ipcRenderer.invoke(ipcChannels.requestClarificationChanges, input),
  createPrDraft: (input) => ipcRenderer.invoke(ipcChannels.createPrDraft, input),
  readDeliveryReceipt: input => ipcRenderer.invoke(ipcChannels.readDeliveryReceipt, input),
  prepareGitHubDelivery: (input) =>
    ipcRenderer.invoke(ipcChannels.prepareGitHubDelivery, input),
  reviseGitHubDelivery: (input) =>
    ipcRenderer.invoke(ipcChannels.reviseGitHubDelivery, input),
  retryGitHubDelivery: (input) =>
    ipcRenderer.invoke(ipcChannels.retryGitHubDelivery, input),
  resumeGitHubDelivery: (input) =>
    ipcRenderer.invoke(ipcChannels.resumeGitHubDelivery, input),
  stopGitHubDelivery: (input) =>
    ipcRenderer.invoke(ipcChannels.stopGitHubDelivery, input),
  verifyGitHubDeliveryRevocation: (input) =>
    ipcRenderer.invoke(ipcChannels.verifyGitHubDeliveryRevocation, input),
  createAcceptanceBundle: (input) =>
    ipcRenderer.invoke(ipcChannels.createAcceptanceBundle, input),
  approveGate: (input) => ipcRenderer.invoke(ipcChannels.approveGate, input),
  recoverOversizedBrief: (input) => ipcRenderer.invoke(ipcChannels.recoverOversizedBrief,input),
  saveGateOverride: (input) => ipcRenderer.invoke(ipcChannels.saveGateOverride, input),
  listGateOverrides: (input) => ipcRenderer.invoke(ipcChannels.listGateOverrides, input),
  saveSettings: (settings) => ipcRenderer.invoke(ipcChannels.saveSettings, settings),
  getHindsightStatus: (input) => ipcRenderer.invoke(ipcChannels.getHindsightStatus, input),
  configureHindsight: (input) => ipcRenderer.invoke(ipcChannels.configureHindsight, input),
  refreshHindsight: (input) => ipcRenderer.invoke(ipcChannels.refreshHindsight, input),
  disableHindsight: (input) => ipcRenderer.invoke(ipcChannels.disableHindsight, input),
  saveMcpServers: (servers) => ipcRenderer.invoke(ipcChannels.saveMcpServers, servers),
  listAgentProviders: () => ipcRenderer.invoke(ipcChannels.listAgentProviders),
  updateProviderThinking: (input) => ipcRenderer.invoke(ipcChannels.updateProviderThinking, input),
  inspectAgentProviderRemoval: (input) => ipcRenderer.invoke(ipcChannels.inspectAgentProviderRemoval, input),
  removeAgentProviderCredential: (input) => ipcRenderer.invoke(ipcChannels.removeAgentProviderCredential, input),
  saveAgentProviderCredential: (input) =>
    ipcRenderer.invoke(ipcChannels.saveAgentProviderCredential, input),
  cancelKnowledgeReview: (input) => ipcRenderer.invoke(ipcChannels.cancelKnowledgeReview, input),
  runKnowledgeReview: (input) => ipcRenderer.invoke(ipcChannels.runKnowledgeReview, input),
  listAgentReviews: (input) => ipcRenderer.invoke(ipcChannels.listAgentReviews, input),
  recordAgentReviewFeedback: (input) => ipcRenderer.invoke(ipcChannels.recordAgentReviewFeedback, input),
  ensureCodingEngine: (input) => ipcRenderer.invoke(ipcChannels.ensureCodingEngine, input),
  getCodingRuntimeConfiguration: (input) =>
    ipcRenderer.invoke(ipcChannels.getCodingRuntimeConfiguration, input),
  saveCodingRuntimeConfiguration: (input) =>
    ipcRenderer.invoke(ipcChannels.saveCodingRuntimeConfiguration, input),
  detectCodingRuntimeEngines: (input) =>
    ipcRenderer.invoke(ipcChannels.detectCodingRuntimeEngines, input),
  getCodingRuntimeReadiness: (input) =>
    ipcRenderer.invoke(ipcChannels.getCodingRuntimeReadiness, input),
  getCodingChangeSetPreview: (input) =>
    ipcRenderer.invoke(ipcChannels.getCodingChangeSetPreview, input),
  getCodingRuntimeBudgetPolicy: (input) =>
    ipcRenderer.invoke(ipcChannels.getCodingRuntimeBudgetPolicy, input),
  getModelCostRecovery: (input) => ipcRenderer.invoke(ipcChannels.getModelCostRecovery, input),
  retryModelCostSettlements: (input) => ipcRenderer.invoke(ipcChannels.retryModelCostSettlements, input),
  saveCodingRuntimeBudgetPolicy: (input) =>
    ipcRenderer.invoke(ipcChannels.saveCodingRuntimeBudgetPolicy, input),
  createCodingRuntimeBudgetApproval: (input) =>
    ipcRenderer.invoke(ipcChannels.createCodingRuntimeBudgetApproval, input),
  runCodingAgent: (input) => ipcRenderer.invoke(ipcChannels.runCodingAgent, input),
  startRetryAttempt: (input) => ipcRenderer.invoke(ipcChannels.startRetryAttempt, input),
  cancelCodingAgentRun: (input) => ipcRenderer.invoke(ipcChannels.cancelCodingAgentRun, input),
  replyCodingQuestion: (input) => ipcRenderer.invoke(ipcChannels.replyCodingQuestion, input),
  replyCodingPermission: (input) => ipcRenderer.invoke(ipcChannels.replyCodingPermission, input),
  codingSessionPermissions: (input) => ipcRenderer.invoke(ipcChannels.codingSessionPermissions, input),
  renewCodingPermission: (input) => ipcRenderer.invoke(ipcChannels.renewCodingPermission, input),
  subscribeCodingRun: (input) => ipcRenderer.invoke(ipcChannels.subscribeCodingRun, input),
  listCodingAgentRuns: (input) => ipcRenderer.invoke(ipcChannels.listCodingAgentRuns, input),
  openManagedWorktree: (input) => ipcRenderer.invoke(ipcChannels.openManagedWorktree, input),
  deleteManagedWorktree: (input) => ipcRenderer.invoke(ipcChannels.deleteManagedWorktree, input),
  onCodingRunStatusUpdated: (listener) =>
    onIpcPayload(ipcChannels.codingRunStatusUpdated, listener),
  onCodingEventAppended: (listener) =>
    onIpcPayload(ipcChannels.codingEventAppended, listener),
  onCodingPermissionUpdated: (listener) =>
    onIpcPayload(ipcChannels.codingPermissionUpdated, listener),
  onAgentRuntimeUpdated: (listener) =>
    onIpcPayload(ipcChannels.agentRuntimeUpdated, listener),
  onProjectGitStatusUpdated: (listener) =>
    onIpcPayload(ipcChannels.projectGitStatusUpdated, listener),
  onLocalStateUpdated: (listener) => onIpcPayload(ipcChannels.localStateUpdated, listener),
}

contextBridge.exposeInMainWorld('aiDevFlowDesktop', desktopApi)
contextBridge.exposeInMainWorld('devflow', contextEngineeringApi)
