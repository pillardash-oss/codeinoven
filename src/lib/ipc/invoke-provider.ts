import type {
  AgentCapabilityCatalog,
  AgentPluginDetail,
  AgentPluginMarketEntry,
  AgentPluginMarketplace,
  AgentCapabilitySource,
  BaseUrlProvider,
  BaseUrlProviderCopyClipboardRequest,
  BaseUrlProviderCreateRequest,
  BaseUrlProviderFetchModelsRequest,
  BaseUrlProviderUpdateRequest,
  BaseUrlProviderUsagePreview,
  BaseUrlProviderUsagePreviewRequest,
  ComputerUseActivity,
  ComputerUsePipState,
  CuaBridgeStatus,
  CuaUpdateCheck,
  CuaUpdateProgress,
  DiscoveredBaseUrlModel,
  HarnessAccount,
  HarnessInstallHandoff,
  HarnessInstallInfo,
  HarnessManifestEntry,
  HarnessRuntimeRestartResult,
  HarnessUninstallHandoff,
  HarnessUpdateHandoff,
  HarnessUpdateStatus,
  McpConnectionTestResult,
  McpOAuthAuthorizeRequest,
  McpOAuthPreparedAuthorization,
  McpOAuthStatus,
  McpProbeTarget,
  NativeMcpContent,
  NativeSkillContent,
  OfferedProvider,
  OpenCodeV2DiscoveryResult,
  PendingHarnessAccount,
  ProviderAccountAuthStatus,
  ProviderAccountLoginHandoff,
  ProviderAccountLoginOptions,
  ProviderConnectionInfo,
  ResolvedUtility,
  SkillMarketDetail,
  SkillMarketInstallRequest,
  InstalledSkillLocation,
  InstalledAgentPlugin,
  SkillMarketLeaderboard,
  SkillMarketSearchResult,
  SkillMarketView,
  SkillRelocationRequest,
  SkillUninstallReport,
  SkillUpdateStatus,
  UtilityBundleInstallRequest,
  UtilityCatalog,
  UtilityCredentialInput,
  UtilityDefinition,
  UtilityDefinitionInput,
  UtilityDefinitionPatch,
  UtilityResolutionContext,
  UtilitySearchOptions,
  VisionModelRecord
} from '../types'
import type { WorkerNameSettings } from '../assignment/worker-names'
import type { AcpAgentAuthStatus, AcpAgentInput, AcpAgentSettings } from '../acp'
import type { CustomVendorIconSet, CustomVendorIconVariant } from '../custom-vendor-icon'
import type { CioPromptId, CioPromptSetting } from '../cio-prompts'
import type { AdmissionDecision, ThreadResourceGateAnswer } from '../resource-admission'
import type { Contract } from './contract-helpers'

export const invokeProviderContract = {
  /** Whether this device can take new agent work now, or has to hold it. */
  'system:resourceAdmission': {} as Contract<[], AdmissionDecision>,
  /**
   * Whether the machine that will run one thread's next turn can take it now,
   * and whose machine answered: this device for a local thread, the named Oven
   * for an Oven thread.
   */
  'system:threadResourceGate': {} as Contract<
    [projectId: string, threadId: string],
    ThreadResourceGateAnswer
  >,
  'plugins:listMarketplaces': {} as Contract<[], AgentPluginMarketplace[]>,
  'plugins:addMarketplace': {} as Contract<
    [{ url: string; platform: 'codex' | 'claude' }],
    AgentPluginMarketplace
  >,
  'plugins:removeMarketplace': {} as Contract<[id: string], void>,
  'plugins:list': {} as Contract<
    [
      query?: string,
      offset?: number,
      limit?: number,
      view?: 'discover' | 'bookmarks' | 'installed'
    ],
    AgentPluginMarketEntry[]
  >,
  'plugins:getIcon': {} as Contract<[id: string], string | null>,
  'plugins:getDetail': {} as Contract<[id: string], AgentPluginDetail>,
  'plugins:setBookmarked': {} as Contract<[id: string, bookmarked: boolean], void>,
  'plugins:listInstalled': {} as Contract<[], InstalledAgentPlugin[]>,
  'plugins:install': {} as Contract<[id: string], InstalledAgentPlugin>,
  'plugins:update': {} as Contract<[id: string], InstalledAgentPlugin>,
  'plugins:uninstall': {} as Contract<[id: string], void>,
  'capabilities:readSkill': {} as Contract<
    [source: AgentCapabilitySource],
    NativeSkillContent | null
  >,
  'capabilities:updateSkill': {} as Contract<
    [source: AgentCapabilitySource, instructions: string],
    boolean
  >,
  'capabilities:relocateSkill': {} as Contract<
    [source: AgentCapabilitySource, request: SkillRelocationRequest],
    NativeSkillContent | null
  >,
  'capabilities:deleteSkill': {} as Contract<[source: AgentCapabilitySource], boolean>,
  'capabilities:readMcp': {} as Contract<[source: AgentCapabilitySource], NativeMcpContent | null>,
  'capabilities:updateMcp': {} as Contract<
    [source: AgentCapabilitySource, content: NativeMcpContent],
    boolean
  >,
  'capabilities:deleteMcp': {} as Contract<[source: AgentCapabilitySource], boolean>,
  'capabilities:listAll': {} as Contract<[], AgentCapabilityCatalog>,
  'visionModels:list': {} as Contract<[], VisionModelRecord[]>,
  'cioPrompts:list': {} as Contract<[], CioPromptSetting[]>,
  'cioPrompts:get': {} as Contract<[id: CioPromptId], string>,
  'cioPrompts:save': {} as Contract<[id: CioPromptId, template: string], CioPromptSetting[]>,
  'cioPrompts:reset': {} as Contract<[id: CioPromptId], CioPromptSetting[]>,
  'workerNames:getSettings': {} as Contract<[], WorkerNameSettings>,
  'workerNames:saveCustom': {} as Contract<[names: string[]], void>,
  'opencode:discoverCatalog': {} as Contract<[force?: boolean], OpenCodeV2DiscoveryResult>,
  'providers:check': {} as Contract<[providerId: string], ProviderConnectionInfo>,
  'providers:checkAll': {} as Contract<[force?: boolean], ProviderConnectionInfo[]>,
  'providers:getStatus': {} as Contract<[], ProviderConnectionInfo[]>,
  'acpAgents:list': {} as Contract<[], AcpAgentSettings>,
  'acpAgents:save': {} as Contract<[input: AcpAgentInput], AcpAgentSettings>,
  'acpAgents:remove': {} as Contract<[id: string], AcpAgentSettings>,
  'acpAgents:authStatus': {} as Contract<[id: string, projectPath?: string], AcpAgentAuthStatus>,
  'acpAgents:authenticate': {} as Contract<
    [id: string, methodId: string, projectPath?: string],
    AcpAgentAuthStatus
  >,
  'harnessUpdates:check': {} as Contract<[harnessId: string], HarnessUpdateStatus>,
  'harnessUpdates:checkAll': {} as Contract<[force?: boolean], HarnessUpdateStatus[]>,
  'harnessUpdates:handoff': {} as Contract<[harnessId: string], HarnessUpdateHandoff>,
  'harnessInstall:getInfo': {} as Contract<[harnessId: string], HarnessInstallInfo>,
  'harnessInstall:handoff': {} as Contract<[harnessId: string], HarnessInstallHandoff>,
  'harnessUninstall:handoff': {} as Contract<[harnessId: string], HarnessUninstallHandoff>,
  'harnessRuntime:restart': {} as Contract<
    [harnessId: string, options?: { force?: boolean }],
    HarnessRuntimeRestartResult
  >,
  'harnessManifest:list': {} as Contract<[], HarnessManifestEntry[]>,
  'harnessManifest:confirm': {} as Contract<
    [input: { harnessId: string; behavior: string; value: boolean }],
    void
  >,
  'harnessManifest:reset': {} as Contract<[input: { harnessId: string; behavior: string }], void>,
  'harnessAutoUpdate:list': {} as Contract<[], Record<string, boolean>>,
  'harnessAutoUpdate:set': {} as Contract<[input: { harnessId: string; value: boolean }], void>,
  /**
   * Harness authentication status. With `accountId`, the read is scoped to that
   * account's own credential home instead of the merged default-home view.
   */
  'providerAccounts:getAuthStatus': {} as Contract<
    [harnessId: string, projectPath?: string, accountId?: string],
    ProviderAccountAuthStatus
  >,
  'providerAccounts:list': {} as Contract<
    [harnessId?: string, refresh?: boolean],
    HarnessAccount[]
  >,
  'providerAccounts:prepare': {} as Contract<
    [harnessId: string, providerId?: string],
    PendingHarnessAccount
  >,
  'providerAccounts:inspectPending': {} as Contract<
    [pendingAccountId: string, settleLogin?: boolean],
    ProviderAccountAuthStatus
  >,
  'providerAccounts:finalizePending': {} as Contract<
    [pendingAccountId: string, providerId: string, label?: string],
    HarnessAccount
  >,
  'providerAccounts:cancelPending': {} as Contract<[pendingAccountId: string], void>,
  'providerAccounts:rename': {} as Contract<[accountId: string, label: string], HarnessAccount>,
  /** Hide an account from the pickers that offer one, or restore it. The
   *  account stays connected either way. */
  'providerAccounts:setAccountHidden': {} as Contract<
    [accountId: string, hidden: boolean],
    HarnessAccount
  >,
  /** Mark an account as its harness's default for the account's provider.
   *  Returns the harness's full account list so callers can refresh caches. */
  'providerAccounts:setDefault': {} as Contract<[accountId: string], HarnessAccount[]>,
  'providerAccounts:activate': {} as Contract<[accountId: string], void>,
  'providerAccounts:remove': {} as Contract<[accountId: string], boolean>,
  'providerAccounts:beginLogin': {} as Contract<
    [harnessId: string, options?: ProviderAccountLoginOptions],
    ProviderAccountLoginHandoff
  >,
  'providerAccounts:listOffered': {} as Contract<[harnessId: string], OfferedProvider[]>,
  'providerAccounts:logout': {} as Contract<
    [harnessId: string, providerId?: string, accountId?: string],
    void
  >,
  'providerAccounts:setApiKey': {} as Contract<
    [harnessId: string, providerId: string, apiKey: string, accountId?: string],
    void
  >,
  'providerAccounts:beginOAuthLogin': {} as Contract<
    [harnessId: string, providerId: string, accountId?: string],
    string
  >,
  'providerAccounts:respondOAuthPrompt': {} as Contract<[loginId: string, value: string], void>,
  'providerAccounts:cancelOAuthLogin': {} as Contract<[loginId: string], void>,
  'providerAccounts:getHidden': {} as Contract<[harnessId: string], string[]>,
  'providerAccounts:setHidden': {} as Contract<
    [harnessId: string, providerId: string, hidden: boolean],
    string[]
  >,
  'customVendors:listIcons': {} as Contract<[], Record<string, CustomVendorIconSet>>,
  'customVendors:saveIcon': {} as Contract<
    [providerId: string, image: string | null, variant?: CustomVendorIconVariant],
    CustomVendorIconSet
  >,
  'baseUrlProviders:list': {} as Contract<[], BaseUrlProvider[]>,
  'baseUrlProviders:create': {} as Contract<[input: BaseUrlProviderCreateRequest], BaseUrlProvider>,
  'baseUrlProviders:update': {} as Contract<
    [harnessId: string, id: string, patch: BaseUrlProviderUpdateRequest],
    BaseUrlProvider
  >,
  'baseUrlProviders:delete': {} as Contract<[harnessId: string, id: string], boolean>,
  'baseUrlProviders:copyProviderToClipboard': {} as Contract<
    [input: BaseUrlProviderCopyClipboardRequest],
    void
  >,
  'baseUrlProviders:fetchModels': {} as Contract<
    [input: BaseUrlProviderFetchModelsRequest],
    DiscoveredBaseUrlModel[]
  >,
  'baseUrlProviders:fetchUsage': {} as Contract<
    [harnessId: string, id: string],
    import('../types').CustomProviderUsage | null
  >,
  'baseUrlProviders:previewUsage': {} as Contract<
    [input: BaseUrlProviderUsagePreviewRequest],
    BaseUrlProviderUsagePreview
  >,
  'utilities:list': {} as Contract<[options?: UtilitySearchOptions], UtilityCatalog>,
  'utilities:get': {} as Contract<[id: string], UtilityDefinition | null>,
  'utilities:create': {} as Contract<[input: UtilityDefinitionInput], UtilityDefinition>,
  'utilities:installBundle': {} as Contract<
    [request: UtilityBundleInstallRequest],
    UtilityDefinition[]
  >,
  'utilities:searchSkillMarket': {} as Contract<[query: string], SkillMarketSearchResult>,
  'utilities:listSkillMarket': {} as Contract<[view: SkillMarketView], SkillMarketLeaderboard>,
  'utilities:getSkillMarketDetail': {} as Contract<[id: string], SkillMarketDetail>,
  'utilities:installMarketSkill': {} as Contract<[request: SkillMarketInstallRequest], string>,
  'utilities:installedSkillLocations': {} as Contract<[], InstalledSkillLocation[]>,
  'utilities:uninstallMarketSkill': {} as Contract<[marketId: string], SkillUninstallReport>,
  'utilities:skillUpdateStatus': {} as Contract<[], SkillUpdateStatus>,
  'utilities:checkSkillUpdates': {} as Contract<[], SkillUpdateStatus>,
  'utilities:update': {} as Contract<
    [id: string, patch: UtilityDefinitionPatch],
    UtilityDefinition
  >,
  'utilities:delete': {} as Contract<[id: string], boolean>,
  'utilities:setCredential': {} as Contract<
    [utilityId: string, input: UtilityCredentialInput],
    UtilityDefinition
  >,
  'utilities:removeCredential': {} as Contract<
    [utilityId: string, credentialId: string],
    UtilityDefinition
  >,
  'utilities:resolve': {} as Contract<[context: UtilityResolutionContext], ResolvedUtility[]>,
  'utilities:testMcp': {} as Contract<[target: McpProbeTarget], McpConnectionTestResult>,
  /**
   * OAuth 2.1 authorization for a remote MCP server that refuses anonymous and
   * API-key access: where it stands, the interactive browser flow, its cancel,
   * and forgetting the grant.
   */
  'utilities:mcpOAuthStatus': {} as Contract<[utilityId: string], McpOAuthStatus>,
  'utilities:authorizeMcpOAuth': {} as Contract<
    [utilityId: string, request?: McpOAuthAuthorizeRequest],
    McpOAuthStatus
  >,
  'utilities:prepareMcpOAuth': {} as Contract<
    [utilityId: string, request?: McpOAuthAuthorizeRequest],
    McpOAuthPreparedAuthorization
  >,
  'utilities:cancelMcpOAuth': {} as Contract<[utilityId: string], McpOAuthStatus>,
  'utilities:disconnectMcpOAuth': {} as Contract<[utilityId: string], McpOAuthStatus>,
  'computerUse:getCuaStatus': {} as Contract<[], CuaBridgeStatus>,
  'computerUse:setCuaEnabled': {} as Contract<[enabled: boolean], CuaBridgeStatus>,
  /**
   * Asks the installed driver whether Cua published a newer release. Null when
   * no driver is installed. `skipCache` forces a fresh GitHub round trip instead
   * of the driver's 20-hour on-disk cache.
   */
  'computerUse:checkCuaUpdate': {} as Contract<[skipCache?: boolean], CuaUpdateCheck | null>,
  /**
   * Updates the installed driver in place through Cua's own updater and answers
   * with the refreshed bridge status. Long-running: the settings surface follows
   * `computerUse:cuaUpdate` while it runs.
   */
  'computerUse:updateCua': {} as Contract<[], CuaBridgeStatus>,
  /**
   * Current or most recently finished Cua Driver update run, so a settings page
   * that is reopened mid-download (or after it finished) shows the real state
   * instead of offering the update again. Null when this session has run none.
   */
  'computerUse:getCuaUpdateState': {} as Contract<[], CuaUpdateProgress | null>,
  'computerUse:pipGetState': {} as Contract<[], ComputerUsePipState>,
  /** Every thread whose agent is currently driving the computer, so a renderer
   *  that reloads mid-run re-seeds its row indicators. */
  'computerUse:activityGet': {} as Contract<[], ComputerUseActivity[]>,
  /** Device pixels of preview the overlay is about to paint, so the captured
   *  frame is never upscaled. Sent whenever the preview footprint changes. */
  'computerUse:pipSetFrameWidth': {} as Contract<[deviceWidth: number], void>,
  /** Whether a preview would be painted at all. Main stops capturing frames while
   *  it is false, so a run the user is not watching costs nothing to preview. */
  'computerUse:pipSetVisible': {} as Contract<[visible: boolean], void>,
  'computerUse:pipBringToFront': {} as Contract<[], void>,
  'computerUse:pipDismiss': {} as Contract<[], void>
}
