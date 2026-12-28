import { createHash, randomUUID } from 'node:crypto'
import type {
  HarnessAccount,
  HarnessAccountCreateInput,
  PendingHarnessAccount,
  ProviderAccountAuthEntry
} from '../../lib/types'
import { isCodeInOvenCustomProviderId } from '../../lib/custom-provider-id'
import { escapeRegExp, isGeneratedAccountLabelFor } from '../../lib/account-label'
import { harnessSupportsMultipleAccounts } from '../agents/harness-registry'
import { isAcpAgentId } from '../drivers/acp/acp-agents-store'
import {
  ensureIsolatedLoginKeychain,
  pruneContainerKeychainsFromUserSearchList
} from '../drivers/antigravity/antigravity-keychain'
import type { StorageEngine } from '../storage/storage-engine'

const REGISTRY_PATH = 'provider-accounts/accounts.json'
const CONTAINER_ROOT = 'provider-accounts/containers'

interface AccountRegistryFile {
  schemaVersion: 1
  accounts: HarnessAccount[]
}

const registryWriteTails = new WeakMap<StorageEngine, Promise<void>>()

export function legacyHarnessAccountId(harnessId: string): string {
  return `${harnessId}.default`
}

/**
 * Whether an id is shaped like a reserved container.
 *
 * The reserve prefix is not a statement about finalization: `finalizePending`
 * keeps the `pending-<uuid>` id as the account's permanent identity, so this
 * only says the id came from a reserve. Whether the account still exists is a
 * registry question   see `isResolvableAccountId`.
 */
export function isReservedAccountId(accountId: string | undefined): boolean {
  return accountId?.startsWith('pending-') === true
}

function additionalLegacyAccountId(
  harnessId: string,
  providerId: string,
  sourceId?: string
): string {
  const identity = sourceId ? `${providerId}\0${sourceId}` : providerId
  const digest = createHash('sha256').update(identity).digest('hex').slice(0, 16)
  return `${harnessId}.default.${digest}`
}

/** Global, atomically persisted library of provider credentials and their labels. */
export class HarnessAccountRegistry {
  private readonly pending = new Map<string, PendingHarnessAccount>()
  /** Containers whose keychain link this process has already made or verified. */
  private readonly repairedContainerHomes = new Set<string>()
  /** Whether this process has already pruned its own keychains from the user's list. */
  private prunedUserKeychainList = false

  constructor(private readonly storage: StorageEngine) {}

  async list(harnessId?: string): Promise<HarnessAccount[]> {
    await this.forgetAcpAccounts()
    const stored = await this.read()
    const accounts = stored.accounts
      .filter(
        (account) =>
          !isCodeInOvenCustomProviderId(account.providerId) &&
          (harnessId === undefined || account.harnessId === harnessId)
      )
      .sort((left, right) => left.createdAt - right.createdAt)
    await this.repairContainerHomes(accounts)
    return accounts
  }

  /**
   * Drop account rows belonging to ACP agents.
   *
   * An agent is a harness the user added, not a credential CodeInOven holds: it
   * owns its own sign-in, so a row here would say the app can switch or remove a
   * credential it never had. Rows written before this rule are removed on the
   * next read, which is what clears the "Cursor agent" entries from Accounts.
   */
  private async forgetAcpAccounts(): Promise<void> {
    const stored = await this.read()
    if (!stored.accounts.some((account) => isAcpAgentId(account.harnessId))) return
    await this.mutate(async (registry) => {
      registry.accounts = registry.accounts.filter((account) => !isAcpAgentId(account.harnessId))
    })
  }

  /** Mirror credentials from a harness's original home into provider-level account rows. */
  async reconcileLegacy(
    harnessId: string,
    authenticated: ProviderAccountAuthEntry[]
  ): Promise<HarnessAccount[]> {
    return this.mutate(async (registry) => {
      const active = authenticated
        .filter(
          (account) => account.active !== false && !isCodeInOvenCustomProviderId(account.providerId)
        )
        .sort((left, right) => left.providerId.localeCompare(right.providerId))
      // A harness that keeps several credentials in its own store decides which
      // one is active (OpenCode V2's `auth switch`). Mirroring that onto the
      // default badge keeps the app showing the account a turn will actually
      // use, including after the user switched inside OpenCode itself.
      const harnessActiveSourceIds = harnessSupportsMultipleAccounts(harnessId)
        ? new Set(active.filter((entry) => entry.active === true).map((entry) => entry.id))
        : new Set<string>()
      const managed = registry.accounts.filter(
        (account) => account.harnessId === harnessId && account.containerKind === 'managed'
      )
      const priorLegacy = registry.accounts.filter(
        (account) => account.harnessId === harnessId && account.containerKind === 'legacy-default'
      )
      const occupiedIds = new Set(managed.map((account) => account.id))
      const labels = new Set(
        managed.map(
          (account) => `${account.providerId}\0${account.label.toLocaleLowerCase('en-US')}`
        )
      )
      const now = Date.now()
      const legacy: HarnessAccount[] = []
      // Each prior row may be claimed by one discovered credential. Consuming it
      // keeps a second credential on the same provider from reusing the first
      // one's id (V2 reports one account per connection, not per provider).
      const availablePrior = [...priorLegacy]
      for (const [index, discovered] of active.entries()) {
        const sourceId = discovered.id
        let matchIndex = sourceId
          ? availablePrior.findIndex((account) => account.sourceId === sourceId)
          : -1
        if (matchIndex < 0) {
          matchIndex = availablePrior.findIndex(
            (account) => account.providerId === discovered.providerId
          )
        }
        const existing = matchIndex >= 0 ? availablePrior.splice(matchIndex, 1)[0] : undefined
        const mayUseHarnessDefault = active.length === 1
        let id: string
        if (
          existing &&
          (mayUseHarnessDefault || existing.id !== legacyHarnessAccountId(harnessId))
        ) {
          id = existing.id
        } else if (mayUseHarnessDefault && !occupiedIds.has(legacyHarnessAccountId(harnessId))) {
          id = legacyHarnessAccountId(harnessId)
        } else {
          id = additionalLegacyAccountId(harnessId, discovered.providerId, sourceId)
          // A provider that appears twice still needs two distinct ids.
          let salt = 0
          while (occupiedIds.has(id)) {
            salt += 1
            id = additionalLegacyAccountId(harnessId, discovered.providerId, `${sourceId}\0${salt}`)
          }
        }
        occupiedIds.add(id)
        const providerName = discovered.label || discovered.providerId
        const existingLabelWasGenerated =
          existing !== undefined &&
          isGeneratedAccountLabelFor(existing.label, [
            existing.providerName,
            existing.providerId,
            harnessId
          ])
        let label =
          existing?.label && existing.label !== 'Default' && !existingLabelWasGenerated
            ? existing.label
            : ''
        if (!label) {
          let sequence = 1
          while (
            labels.has(
              `${discovered.providerId}\0${`${providerName}-${sequence}`.toLocaleLowerCase('en-US')}`
            )
          )
            sequence += 1
          label = `${providerName}-${sequence}`
        }
        labels.add(`${discovered.providerId}\0${label.toLocaleLowerCase('en-US')}`)
        // Container-based harnesses keep the user's default in this registry;
        // refreshing their shared-home credential must preserve that choice.
        legacy.push({
          id,
          harnessId,
          providerId: discovered.providerId,
          providerName,
          label,
          containerKind: 'legacy-default',
          ...(sourceId ? { sourceId } : {}),
          ...((sourceId && harnessActiveSourceIds.has(sourceId)) ||
          (!harnessSupportsMultipleAccounts(harnessId) && existing?.isDefault)
            ? { isDefault: true }
            : {}),
          // Hiding survives a credential refresh: the row is rebuilt from the
          // harness's own store, which knows nothing about the user's choice to
          // keep this account out of the pickers.
          ...(existing?.hidden ? { hidden: true } : {}),
          createdAt: existing?.createdAt ?? now + index,
          updatedAt: existing?.updatedAt ?? now
        })
      }
      registry.accounts = [
        ...registry.accounts.filter(
          (account) => account.harnessId !== harnessId || account.containerKind === 'managed'
        ),
        ...legacy
      ]
      return [...managed, ...legacy].sort((left, right) => left.createdAt - right.createdAt)
    })
  }

  async resolve(harnessId: string, accountId?: string): Promise<HarnessAccount> {
    const accounts = await this.list(harnessId)
    const selected = accounts.find((account) => account.id === accountId)
    if (selected) return selected
    // Only an id the registry cannot find names no account. A reserve that died
    // with the process that created it is one of those, and reading it as an
    // explicit selection would fail every later read that still carries it, so
    // it falls through to the harness default like an absent selection.
    const requested = isReservedAccountId(accountId) ? undefined : accountId
    // Custom providers have a virtual legacy account even when this harness
    // also has managed accounts. Its explicit id owns the legacy driver:
    // substituting the managed default dispatches through a different driver
    // from the one runtime events and finalization look up by this id.
    if (requested === legacyHarnessAccountId(harnessId)) {
      return this.virtualLegacyAccount(harnessId)
    }
    if (accounts.length === 1) return accounts[0]
    if (!requested) {
      return accounts.length > 0
        ? defaultAccountFor(accounts)
        : this.virtualLegacyAccount(harnessId)
    }
    throw new Error('The selected account no longer exists.')
  }

  /**
   * Whether `accountId` still names an account this registry can answer with.
   *
   * A managed account keeps the `pending-<uuid>` id of the reserve it was
   * created from, so the prefix alone says nothing about whether the account
   * exists: only the stored row does. A reserve that never finalized died with
   * the process that created it and is exactly what this reports as gone, so a
   * thread stamped with one rotates onto a live account instead of being read
   * as a switch to a second account on every single turn.
   */
  async isResolvableAccountId(accountId: string | undefined): Promise<boolean> {
    if (!accountId) return false
    if (this.pending.has(accountId)) return true
    // A harness-level `.default` id is the virtual legacy account every harness
    // answers with, whether or not the registry carries a row for it.
    if (accountId.endsWith('.default')) return true
    return (await this.list()).some((account) => account.id === accountId)
  }

  /** Resolve an account only from credentials belonging to the selected provider. */
  async resolveForProvider(
    harnessId: string,
    providerId: string | undefined,
    accountId?: string
  ): Promise<HarnessAccount> {
    if (!providerId) return this.resolve(harnessId, accountId)
    const providerAccounts = (await this.list(harnessId)).filter(
      (account) => account.providerId === providerId
    )
    if (providerAccounts.length === 1) return providerAccounts[0]
    // The account the user picked is a real one whenever the registry lists it,
    // including every managed account, whose id keeps the `pending-` reserve
    // prefix it was created with. Stripping that prefix before this lookup is
    // what silently dispatched every switched thread on the harness default
    // account instead of the one the user chose (a limit that belonged to the
    // retired account then kept arriving from the new one).
    const selected = providerAccounts.find((account) => account.id === accountId)
    if (selected) return selected
    if (providerAccounts.length > 0) return defaultAccountFor(providerAccounts)
    return this.virtualLegacyAccount(harnessId, providerId)
  }

  /** Mark one account as the harness's default for its provider. The previous
   *  default for the same harness+provider, if any, is unmarked. */
  async setDefault(accountId: string): Promise<HarnessAccount> {
    return this.mutate(async (registry) => {
      const account = registry.accounts.find((candidate) => candidate.id === accountId)
      if (!account) throw new Error('Account not found.')
      for (const candidate of registry.accounts) {
        if (
          candidate.harnessId === account.harnessId &&
          candidate.providerId === account.providerId &&
          candidate.isDefault
        ) {
          delete candidate.isDefault
        }
      }
      account.isDefault = true
      account.updatedAt = Date.now()
      return { ...account }
    })
  }

  /** Reserve an isolated home without making it visible as an account. */
  async prepare(harnessId: string, providerId = ''): Promise<PendingHarnessAccount> {
    const pending: PendingHarnessAccount = {
      id: `pending-${randomUUID()}`,
      harnessId,
      providerId
    }
    await this.ensureContainerHome(harnessId, pending.id)
    this.pending.set(pending.id, pending)
    return pending
  }

  pendingAccount(harnessId: string, pendingId: string): HarnessAccount {
    const pending = this.pending.get(pendingId)
    if (!pending || pending.harnessId !== harnessId) {
      throw new Error('The pending account no longer exists.')
    }
    const now = Date.now()
    return {
      ...pending,
      providerName: pending.providerId,
      label: '',
      containerKind: 'managed',
      createdAt: now,
      updatedAt: now
    }
  }

  pendingAccountById(pendingId: string): HarnessAccount {
    const pending = this.pending.get(pendingId)
    if (!pending) throw new Error('The pending account no longer exists.')
    return this.pendingAccount(pending.harnessId, pendingId)
  }

  async finalizePending(
    pendingId: string,
    providerId: string,
    providerName: string,
    label?: string
  ): Promise<HarnessAccount> {
    const pending = this.pending.get(pendingId)
    if (!pending) throw new Error('The pending account no longer exists.')
    if (isCodeInOvenCustomProviderId(providerId)) {
      throw new Error('Custom base URL providers do not create authenticated accounts.')
    }
    const account = await this.create({
      harnessId: pending.harnessId,
      providerId,
      ...(label?.trim() ? { label } : {}),
      id: pending.id,
      providerName
    })
    this.pending.delete(pendingId)
    return account
  }

  async cancelPending(pendingId: string): Promise<void> {
    const pending = this.pending.get(pendingId)
    if (!pending) return
    this.pending.delete(pendingId)
    await this.storage.remove(`${CONTAINER_ROOT}/${pending.id}`)
  }

  private async create(
    input: HarnessAccountCreateInput & { id?: string; providerName?: string }
  ): Promise<HarnessAccount> {
    return this.mutate(async (registry) => {
      const label =
        input.label?.trim() ||
        this.nextGeneratedLabel(
          registry.accounts,
          input.harnessId,
          input.providerId,
          input.providerName || input.providerId
        )
      this.assertUniqueLabel(registry.accounts, input.harnessId, input.providerId, label)
      const now = Date.now()
      const account: HarnessAccount = {
        id: input.id ?? randomUUID(),
        harnessId: input.harnessId,
        providerId: input.providerId,
        providerName: input.providerName || input.providerId,
        label,
        containerKind: 'managed',
        createdAt: now,
        updatedAt: now
      }
      registry.accounts = [...registry.accounts, account]
      await this.ensureContainerHome(account.harnessId, account.id)
      return account
    })
  }

  /**
   * Create an account's isolated home and give it everything a redirected HOME
   * needs beyond the directory itself. Antigravity's CLI reads its credential
   * from the macOS login keychain, which it locates through `$HOME`, so its
   * container gets a login keychain of its own, so each account keeps its own
   * Google token and macOS never offers to reset the user's keychain.
   */
  private async ensureContainerHome(harnessId: string, accountId: string): Promise<void> {
    await this.storage.ensureDirectory(`${CONTAINER_ROOT}/${accountId}`)
    if (harnessId !== 'antigravity') return
    this.repairedContainerHomes.add(accountId)
    await ensureIsolatedLoginKeychain(this.storage.resolve(`${CONTAINER_ROOT}/${accountId}`))
  }

  /**
   * Finish the home of an antigravity container created before its container
   * carried its own login keychain. Repair runs once per account per process,
   * so a container made by an older build stops offering a keychain reset at the
   * first turn it takes rather than needing to be re-created by hand.
   */
  private async repairContainerHomes(accounts: readonly HarnessAccount[]): Promise<void> {
    if (process.platform !== 'darwin') return
    // The user's own search list is repaired whether or not an Antigravity
    // account survives: builds before the account keychain rename wrote their
    // container keychains into it, and deleting those accounts never cleaned up.
    if (!this.prunedUserKeychainList) {
      this.prunedUserKeychainList = true
      await pruneContainerKeychainsFromUserSearchList(this.storage.resolve(CONTAINER_ROOT))
    }
    for (const account of accounts) {
      if (account.harnessId !== 'antigravity' || account.containerKind !== 'managed') continue
      if (this.repairedContainerHomes.has(account.id)) continue
      this.repairedContainerHomes.add(account.id)
      await ensureIsolatedLoginKeychain(this.storage.resolve(`${CONTAINER_ROOT}/${account.id}`))
    }
  }

  async rename(accountId: string, label: string): Promise<HarnessAccount> {
    return this.mutate(async (registry) => {
      const account = registry.accounts.find((candidate) => candidate.id === accountId)
      if (!account) throw new Error('Account not found.')
      this.assertUniqueLabel(
        registry.accounts,
        account.harnessId,
        account.providerId,
        label,
        accountId
      )
      account.label = label
      account.updatedAt = Date.now()
      return { ...account }
    })
  }

  /**
   * Hide an account from the pickers that offer one, or restore it.
   *
   * Nothing about the credential changes: the container, its tokens and the
   * harness's own store are untouched, so unhiding is the whole undo. Only the
   * row's `hidden` flag moves, and a hidden account still answers every read
   * that already names it.
   */
  async setHidden(accountId: string, hidden: boolean): Promise<HarnessAccount> {
    return this.mutate(async (registry) => {
      const account = registry.accounts.find((candidate) => candidate.id === accountId)
      if (!account) throw new Error('Account not found.')
      if (hidden) account.hidden = true
      else delete account.hidden
      account.updatedAt = Date.now()
      return { ...account }
    })
  }

  /** Repair a pre-finalization-era managed row after its credential is discovered. */
  async adoptManagedCredential(
    accountId: string,
    providerId: string,
    providerName: string
  ): Promise<HarnessAccount> {
    return this.mutate(async (registry) => {
      const account = registry.accounts.find((candidate) => candidate.id === accountId)
      if (!account || account.containerKind !== 'managed') throw new Error('Account not found.')
      const oldGeneratedLabel = new RegExp(`^${escapeRegExp(account.harnessId)}-\\d+$`, 'iu')
      account.providerId = providerId
      account.providerName = providerName
      if (!account.label || oldGeneratedLabel.test(account.label)) {
        account.label = this.nextGeneratedLabel(
          registry.accounts.filter((candidate) => candidate.id !== accountId),
          account.harnessId,
          providerId,
          providerName
        )
      }
      account.updatedAt = Date.now()
      return { ...account }
    })
  }

  async remove(accountId: string): Promise<boolean> {
    return this.mutate(async (registry) => {
      const account = registry.accounts.find((candidate) => candidate.id === accountId)
      if (!account) return false
      registry.accounts = registry.accounts.filter((candidate) => candidate.id !== accountId)
      if (account.containerKind === 'managed') {
        await this.storage.remove(`${CONTAINER_ROOT}/${account.id}`)
      }
      return true
    })
  }

  environment(account: HarnessAccount): NodeJS.ProcessEnv {
    if (account.containerKind === 'legacy-default') return {}
    const root = this.storage.resolve(`${CONTAINER_ROOT}/${account.id}`)
    switch (account.harnessId) {
      case 'pi':
        return { PI_CODING_AGENT_DIR: root }
      case 'opencode':
        return {
          XDG_CONFIG_HOME: `${root}/config`,
          XDG_DATA_HOME: `${root}/data`,
          XDG_STATE_HOME: `${root}/state`,
          XDG_CACHE_HOME: `${root}/cache`,
          OPENCODE_CONFIG_DIR: `${root}/config/opencode`
        }
      case 'codex':
        return { CODEX_HOME: root }
      case 'claude-code':
        return { CLAUDE_CONFIG_DIR: root }
      case 'muse':
        return { XDG_CONFIG_HOME: `${root}/config`, XDG_DATA_HOME: `${root}/data` }
      case 'antigravity':
        // agy keeps its OAuth token under `~/.gemini/antigravity-cli/` and
        // honors HOME (or USERPROFILE on Windows) when locating it. Pointing
        // both at the managed container isolates one Google account per
        // CodeInOven account without touching the user's default login.
        return { HOME: root, USERPROFILE: root }
      default:
        return {}
    }
  }

  private assertUniqueLabel(
    accounts: HarnessAccount[],
    harnessId: string,
    providerId: string,
    label: string,
    exceptId?: string
  ): void {
    const key = label.toLocaleLowerCase('en-US')
    if (
      accounts.some(
        (account) =>
          account.harnessId === harnessId &&
          account.providerId === providerId &&
          account.id !== exceptId &&
          account.label.toLocaleLowerCase('en-US') === key
      )
    ) {
      throw new Error(`An account named "${label}" already exists for this provider.`)
    }
  }

  private nextGeneratedLabel(
    accounts: HarnessAccount[],
    harnessId: string,
    providerId: string,
    providerName: string
  ): string {
    const base = providerName.trim() || 'Account'
    const used = new Set(
      accounts
        .filter((account) => account.harnessId === harnessId && account.providerId === providerId)
        .map((account) => account.label.toLocaleLowerCase('en-US'))
    )
    let sequence = 1
    while (used.has(`${base}-${sequence}`.toLocaleLowerCase('en-US'))) sequence += 1
    return `${base}-${sequence}`
  }

  private async read(): Promise<AccountRegistryFile> {
    const stored = await this.storage.read<AccountRegistryFile>(REGISTRY_PATH)
    return stored?.schemaVersion === 1 && Array.isArray(stored.accounts)
      ? {
          ...stored,
          accounts: stored.accounts.map((account) => ({
            ...account,
            providerName: account.providerName || account.providerId
          }))
        }
      : { schemaVersion: 1, accounts: [] }
  }

  private virtualLegacyAccount(harnessId: string, providerId = ''): HarnessAccount {
    const now = Date.now()
    return {
      id: legacyHarnessAccountId(harnessId),
      harnessId,
      providerId,
      providerName: providerId,
      label: 'Default',
      containerKind: 'legacy-default',
      createdAt: now,
      updatedAt: now
    }
  }

  private async write(registry: AccountRegistryFile): Promise<void> {
    await this.storage.write(REGISTRY_PATH, registry)
  }

  private async mutate<T>(operation: (registry: AccountRegistryFile) => Promise<T>): Promise<T> {
    const preceding = registryWriteTails.get(this.storage) ?? Promise.resolve()
    let release: () => void = () => undefined
    const tail = new Promise<void>((resolve) => {
      release = resolve
    })
    registryWriteTails.set(this.storage, tail)
    await preceding
    try {
      const registry = await this.read()
      const result = await operation(registry)
      await this.write(registry)
      return result
    } finally {
      release()
    }
  }
}

/** Preferred default for a set of same-provider accounts: an explicitly marked
 *  account, else the earliest created (accounts arrive createdAt-sorted). A
 *  hidden account is only default when nothing visible is left, so hiding the
 *  marked default hands new picks to the next visible account instead of
 *  quietly routing them through an account the user put out of sight. */
function defaultAccountFor(accounts: HarnessAccount[]): HarnessAccount {
  const visible = accounts.filter((account) => !account.hidden)
  const candidates = visible.length > 0 ? visible : accounts
  return candidates.find((account) => account.isDefault) ?? candidates[0]
}
