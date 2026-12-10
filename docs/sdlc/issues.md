# Issues — folio

One line per issue, newest last. Status is `open`, `scheduled`, `fixed`,
or `dropped`. This file records issues. It never records stage status.

## ISS-1 — Persist configurable Root Folder and save seeded root documents as `<topic-slug>.md` without overwriting

**Raised:** 2026-10-19
**Status:** fixed 2026-10-19
**Lands in:** fixed on main

Persisted the user-configured Root Folder (`workspaceDir` and `workspaces`) in `~/.folio/profile.json` across restarts, updated `POST /api/doc/seed` (`store.seedRootDocument`) to save every seeded topic as `<topic-slug>.md` (`parentId: null`) rather than overwriting `index.md`, and added collapsible multi-layer tree nodes in `SidebarTree.tsx`. Proved by `src/server/__tests__/api.test.ts` and `src/server/__tests__/settings-workspace-api.test.ts`.

## ISS-2 — Add hierarchical topic index (`README.md`), full-text search, semantic search, and agent topic deduplication

**Raised:** 2026-10-19
**Status:** fixed 2026-10-27
**Lands in:** phase 06 (fixed on main)

Flat `.md` storage in the root folder needs an auto-generated hierarchical `README.md` map for external human readers plus full-text and semantic search across Concept Blocks so both the user and the LLM agent can find and cross-link existing topic expansions instead of duplicating them.

## ISS-3 — Replace monolithic `.folio/notebook.json` with a scalable local database (`.folio/library.sqlite`) as document trees and prerequisite graphs grow

**Raised:** 2026-10-19
**Status:** fixed 2026-10-27
**Lands in:** phase 06 (fixed on main)

As the user builds many documents, deep tree layers, and cross-document `prerequisiteDocIds` / `topicDocIds` edges, `.folio/notebook.json` will grow too large to read/write as a single JSON blob on every request and should be replaced by a local SQLite store (`.folio/library.sqlite`) alongside FTS/vector search in Phase 06.

## ISS-4 — Unified central learner ability record (self-supplied background, learning instructions, and engaged sources) + cell `Done` status toggle

**Raised:** 2026-10-19
**Status:** fixed 2026-10-27
**Lands in:** phase 07 (fixed on main)

Combine user self-supplied background (e.g., *"I did first year Nat Sci (Physical) at Cambridge."*), persistent learning/style instructions (e.g., *"I am a visual learner. Explain terms as they are introduced"*), and an automatic record of sources/cells engaged with into a single central learner ability record, backed by a per-cell **Done** check-off status on Concept Blocks (checked off visually in place without hiding the cell).

## ISS-5 — Always-on OrbStack deployment (`folio.teleosis.ai`), Caddy central auth (`tinyauth` + bearer token bypass), and cross-Mac Folio Skill

**Raised:** 2026-10-27
**Status:** fixed 2026-10-27
**Lands in:** phase 08 (fixed on main)

Serve the compiled Vite SPA and `/api/*` from Hono in an always-on OrbStack container (`folio` on `web-routing` with persistent host volume mounts), gate `folio.teleosis.ai` (and other `*.teleosis.ai` apps) in `/Users/will/projects/caddy` via a reusable `(protected)` snippet (`tinyauth` browser SSO + `Authorization: Bearer $TELEOSIS_API_KEY` bypass), and provide a Folio Skill so LLM sessions on any Mac can query the Learner Ability Record, search Concept Blocks, and read documents.

## ISS-6 — Remove or hide vestigial `Root Folder` (`/data/workspace`) switcher in the Notebook Sidebar

**Raised:** 2026-10-28
**Status:** fixed 2026-10-28
**Lands in:** phase 09 (fixed on main)

`SidebarTree.tsx` renders a `ROOT FOLDER` (`/data/workspace`) text input and `Switch Workspace` button at the top of the sidebar, which is vestigial now that all notebooks live in a single unified library inside the OrbStack container.

## ISS-7 — Add a Download MD button in the notebook header to download the active notebook as clean Markdown without block comments

**Raised:** 2026-11-01
**Status:** fixed 2026-11-01
**Lands in:** fixed on main

Added a **Download MD** (`doc-download-md-btn`) button in the notebook header of `src/client/App.tsx` that downloads the active notebook as `<document.filename>` with `<!-- folio:block ... -->` comments stripped out. Proved by `src/client/__tests__/AdversarialReview.test.tsx` (`downloads clean Markdown without block comments when Download MD is clicked in the notebook header`).

## ISS-8 — Render Mermaid charts as SVG diagrams instead of falling back to raw text

**Raised:** 2026-11-02
**Status:** fixed 2026-11-02
**Lands in:** fixed on main

Normalized unquoted Mermaid `subgraph` headers and node labels containing parentheses, colons, or special characters via `sanitizeMermaidCode` in `src/client/components/MermaidDiagram.tsx`, added unique per-render diagram IDs and SVG `getBBox` fallback support, and added Mermaid syntax formatting rules in `src/server/llm.ts`. Proved by `src/client/__tests__/Workbench.test.tsx` (`renders Mermaid flowchart with unquoted subgraph titles containing parentheses and colons as an SVG diagram instead of raw pre text`).

## ISS-9 — Add a Collapse all button on the Document Tree list in the sidebar

**Raised:** 2026-11-02
**Status:** fixed 2026-11-02
**Lands in:** fixed on main

Added a **Collapse all** (`aria-label="Collapse all documents"`) button in the Document Tree header of `src/client/components/SidebarTree.tsx` that collapses all parent document nodes with children in `collapsedDocIds`. Proved by `src/client/__tests__/BranchTree.test.tsx` (`collapses all expanded document branches in SidebarTree when Collapse all is clicked`).

## ISS-10 — Move the per-block Adversarial Review button into the block overflow menu (`...`)

**Raised:** 2026-11-02
**Status:** fixed 2026-11-02
**Lands in:** fixed on main

Moved `cell-adversarial-review-btn-<blockId>` in `src/client/components/ConceptBlockCard.tsx` from the top-level block footer action bar into `overflow-menu-<blockId>` (`More actions for <blockId>`). Proved by `src/client/__tests__/AdversarialReview.test.tsx` (`triggers cell-level Adversarial Review from inside the block overflow menu via POST /api/blocks/:id/review and renders findings in InlineChatDrawer`).

## ISS-11 — Pressing Shift-Enter in the Topic Prompt box starts generation instead of inserting a new line

**Raised:** 2026-11-04
**Status:** fixed 2026-11-04
**Lands in:** fixed on main

Changed `#seed-topic-input` in `src/client/components/SeedModal.tsx` from `<input type="text">` to a `<textarea>` with `handleTopicKeyDown` so Shift-Enter inserts a newline without starting generation and plain Enter submits. Proved by `src/client/__tests__/SeedFromSource.test.tsx` (`inserts a newline without starting generation when Shift-Enter is pressed in the Topic Prompt box, and submits on Enter`).

## ISS-12 — The Cancel button during block generation should interrupt generation

**Raised:** 2026-11-04
**Status:** fixed 2026-11-04
**Lands in:** fixed on main

Wired an `AbortController` in `handleSeed` / `handleCancelSeed` in `src/client/App.tsx` and enabled the Cancel button during generation (`isSubmitting: true`) in `src/client/components/SeedModal.tsx` so clicking Cancel aborts the in-flight `POST /api/doc/seed` request and resets `isSeeding`. Proved by `src/client/__tests__/SeedFromSource.test.tsx` (`interrupts in-flight block generation when Cancel is clicked`).

## ISS-13 — Each Concept Block cell should have a Download MD action that downloads that cell's Markdown as a `.md` file

**Raised:** 2026-11-06
**Status:** fixed 2026-11-06
**Lands in:** fixed on main

Added `handleDownloadCellMarkdown` and a **Download MD** (`cell-download-md-btn-<blockId>`) action in `overflow-menu-<blockId>` in `src/client/components/ConceptBlockCard.tsx` that strips `<!-- folio:block ... -->` comments and downloads `<blockId>.md`. Proved by `src/client/__tests__/Workbench.test.tsx` (`downloads a single Concept Block cell as clean Markdown (.md) from the block overflow menu`).

## ISS-14 — Add a top-of-page model selection dropdown populated from `.env` (`FOLIO_MODELS`), starting with `gemini-3.8-flash (high)`, `gemini-3.8-flash (medium)`, and `gemini-4-argon (high)`

**Raised:** 2026-11-06
**Status:** fixed 2026-11-06
**Lands in:** fixed on main

Added `parseAvailableModels` (reading `FOLIO_MODELS` from `.env`, defaulting to `gemini-3.8-flash (high)`, `gemini-3.8-flash (medium)`, and `gemini-4-argon (high)`) in `src/server/app.ts` and a top-of-page model selection dropdown (`top-model-select`) in `src/client/App.tsx` wired to `PUT /api/settings`. Proved by `src/client/__tests__/SidebarControls.test.tsx` (`renders top-of-page model selection dropdown with default and .env FOLIO_MODELS options and updates modelId + reasoningEffort via PUT /api/settings`).



