# @codelia/storage

Concrete persistence stores (`dev-docs/specs/storage-layout.md`, `auth.md`, `session-store.md`, `conversation-archive.md`).

## Policy & Credentials (`paths.ts`, `projects-store.ts`, `user-storage-boundary.ts`)

- Create `credentials/` with `0700` (POSIX) or owner/SYSTEM DACL (Windows); general directory init does not run ACL tools.
- `ProjectsPolicyStore`: when workspace is `~`, reads honor owner-verified configured storage under the active layout, while writes target canonical default reserved storage (`~/.codelia` / `~/.config/codelia`) only after owner/mode/ancestor/no-redirect checks. Share lock between sandbox and project-allow writers; `trust_project_allows: false` overrides legacy trust; write atomically (`0600`). Missing POSIX owner verification grants no authority and halts startup if private paths are configured.
- **Credential storage v2 (`auth-lock.ts`, `credential-backend.ts`, `macos-keychain.ts`, `mcp-auth-store.ts`)**:
  - `withAuthStoreLock` coordinates provider + MCP auth via `<configDir>/credentials/.auth-store-lock.sqlite` (35s wait, distinct from `projects-store.ts` 1s lock); `writeFileAtomic` does `0600` temp + `fsync` + rename.
  - `coordinateCredentialBackendUnlocked` enforces global-only `auth.storage`, write-ahead `storage-state.json`, split-brain prevention on locked Keychain, `CredentialConflictError`, and two-phase migration (`keep_keyring` requires confirmed non-empty Keychain before deleting files).
  - `MacOsKeychainClient`: invokes `/usr/bin/security -i` directly (1,800-byte chunks, max 64 chunks; A/B `cb2` slots with read-back verification; logout clears `0..63` in both slots and propagates errors; timeouts point to `codelia auth authorize-keychain`).
  - `McpAuthStore`: locked `update()` drops unbound legacy v1 entries with `mcp_reauth_required`.

## Sessions, Archives, Retention & Artifacts

- **Originals & checkpoints (`conversation-archive.ts`)**: `messages/` is append-only original history (never overwrite with compacted views); await `appendMessages` before Agent admission; migrate active view to `contexts/` before switching archive version under SQLite guard. Byte-offset IDs preserve UTF-8/CRLF boundaries and reject torn tails.
- **Run logs & maintenance (`run-log-archive.ts`, `run-log-retention.ts`, `session-run-index.ts`)**: Keep final writer/pin/source checks and publication synchronous inside one index guard (never yield async before source removal). Plain->gzip uses exclusive `linkSync` (distinct from atomic legacy-gzip replacement). Pinned sessions and live writers block archival and diagnostic expiry; never collect originals, checkpoints, index, references, usage, or tasks. Remove reused-PID markers (`process-identity.ts`) only when saved/current identities demonstrably differ and the marker is unchanged.
- **`SessionStateStoreImpl`**: Open SQLite lazily; query `state.db.session_runs` (one-time backfill fallback only — never scan run headers in new code). Read-only inspection paths use `getSnapshot` (single tombstone-filtered SQLite lookup without reading message checkpoints, plus safe read-only legacy fallback) and `listIndexedSessionRuns` (never triggers backfill writes or log scans).
- **Media & cache**: `ImageArtifactStore` preserves immutable PNG/JPEG originals (`resolve` obeys stored `model_view` descriptor without upgrading legacy refs; `read` always returns originals; max `IMAGE_REFERENCE_MAX_COUNT = 16`; no auto-TTL). `ToolOutputCacheStoreImpl` uses grapheme-clipped previews + physical-line `readLine`.
