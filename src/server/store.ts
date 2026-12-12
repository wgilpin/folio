import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {
  NotebookSettingsSchema,
  NotebookStateSchema,
  getConciseTitle,
  sortDocumentsByRecentlyOpened,
  type BranchResult,
  type ConceptBlock,
  type DocumentIntegrateResult,
  type DocumentNode,
  type EphemeralChatThread,
  type IntegrateResult,
  type NotebookSettings,
  type NotebookState,
  type PendingSuggestedEdit,
  type RelatedLibraryDoc,
  type SeedResult,
  type SeedSourceInput,
  type SourceAttachment,
  type SourceAttachmentKind,
  type TocItem,
} from '../shared/schema.js';
import {
  extractPrerequisitesFromBlock0,
  extractToc,
  generateBlockId,
  isPrerequisiteBlock,
  parseMarkdownBlocks,
  sanitizePrerequisitesAndBlock0,
  serializeMarkdownBlocks,
  splitMultiSectionMarkdown,
} from './markdown.js';
import {
  ensureSqliteMigratedAndLoadState,
  persistStateToSqlite,
  syncDocumentBlocksToSqlite,
} from './db.js';
import { isReservedReadmeSlug, writeWorkspaceReadme } from './readme.js';
import { searchWorkspaceLibrary } from './search.js';


export interface LoadedDocument {
  document: DocumentNode | null;
  blocks: ConceptBlock[];
  toc: TocItem[];
  documents: Record<string, DocumentNode>;
  activeChat: EphemeralChatThread | null;
  pendingEdits: PendingSuggestedEdit[];
  settings: NotebookSettings;
}

function slugifyTitle(title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || 'subdoc';
}

function sanitizeAttachmentFilename(filename: string): string {
  const base = path.basename(filename.trim());
  const cleaned = base.replace(/[^a-zA-Z0-9._-]+/g, '_');
  return cleaned || 'source.txt';
}

function inferAttachmentKind(input: SeedSourceInput): SourceAttachmentKind {
  if (input.kind) {
    return input.kind;
  }
  if (input.mediaType === 'application/pdf') {
    return 'pdf';
  }
  if (input.mediaType === 'text/markdown') {
    return 'markdown';
  }
  return 'paste';
}

function splitMarkdownContent(markdown: string, offset?: number): [string, string] {
  const normalized = markdown.replace(/\r\n/g, '\n').trim();
  if (
    typeof offset === 'number' &&
    offset > 0 &&
    offset < normalized.length
  ) {
    const first = normalized.slice(0, offset).trim();
    const second = normalized.slice(offset).trim();
    if (first && second) {
      return [first, second];
    }
  }

  // Split into paragraphs while keeping fenced code blocks intact
  const lines = normalized.split('\n');
  const paragraphs: string[] = [];
  let currentLines: string[] = [];
  let inFence = false;

  for (const line of lines) {
    if (/^(`{3,}|~{3,})/.test(line.trim())) {
      inFence = !inFence;
    }
    if (!inFence && line.trim() === '') {
      if (currentLines.length > 0) {
        paragraphs.push(currentLines.join('\n').trim());
        currentLines = [];
      }
    } else {
      currentLines.push(line);
    }
  }
  if (currentLines.length > 0) {
    paragraphs.push(currentLines.join('\n').trim());
  }

  if (paragraphs.length >= 2) {
    const mid = Math.ceil(paragraphs.length / 2);
    return [
      paragraphs.slice(0, mid).join('\n\n'),
      paragraphs.slice(mid).join('\n\n'),
    ];
  }

  if (lines.length >= 2) {
    const mid = Math.ceil(lines.length / 2);
    return [
      lines.slice(0, mid).join('\n').trim(),
      lines.slice(mid).join('\n').trim(),
    ];
  }

  const words = normalized.split(/\s+/);
  if (words.length >= 2) {
    const mid = Math.ceil(words.length / 2);
    return [words.slice(0, mid).join(' '), words.slice(mid).join(' ')];
  }

  return [normalized, normalized];
}

export class WorkspaceStore {
  constructor(public readonly workspaceDir: string) {}

  private nextOpenedBaseMs(state: NotebookState): number {
    let maxMs = 0;
    for (const doc of Object.values(state.documents)) {
      if (doc.lastOpenedAt) {
        const parsed = Date.parse(doc.lastOpenedAt);
        if (Number.isFinite(parsed) && parsed > maxMs) {
          maxMs = parsed;
        }
      }
    }
    return Math.max(Date.now(), maxMs + 1);
  }

  private nextOpenedTimestamp(state: NotebookState, offsetMs = 0): string {
    return new Date(this.nextOpenedBaseMs(state) + offsetMs).toISOString();
  }

  private resolveStateSettings(
    state: NotebookState,
    defaultModelId?: string
  ): NotebookSettings {
    return NotebookSettingsSchema.parse({
      ...(defaultModelId ? { modelId: defaultModelId } : {}),
      ...(state.settings ?? {}),
    });
  }

  async loadState(): Promise<NotebookState> {
    return ensureSqliteMigratedAndLoadState(this.workspaceDir);
  }

  async saveState(
    state: NotebookState,
    blocksByDocId?: Record<string, ConceptBlock[]>
  ): Promise<void> {
    await persistStateToSqlite(this.workspaceDir, state, blocksByDocId);
    if (
      Object.keys(state.documents).length > 0 ||
      blocksByDocId !== undefined
    ) {
      await writeWorkspaceReadme(
        this.workspaceDir,
        state.documents,
        blocksByDocId
      );
    }
  }

  async getSettings(defaultModelId?: string): Promise<NotebookSettings> {
    const state = await this.loadState();
    return this.resolveStateSettings(state, defaultModelId);
  }

  async updateSettings(
    patch: Partial<NotebookSettings>,
    defaultModelId?: string
  ): Promise<NotebookSettings> {
    const state = await this.loadState();
    const current = this.resolveStateSettings(state, defaultModelId);
    const updated = NotebookSettingsSchema.parse({
      ...current,
      ...Object.fromEntries(
        Object.entries(patch).filter(([, value]) => value !== undefined)
      ),
    });
    state.settings = updated;
    await this.saveState(state);
    return updated;
  }

  async resolveDocId(requestedDocId?: string): Promise<string> {
    const state = await this.loadState();
    const effectiveRequested = isReservedReadmeSlug(requestedDocId)
      ? undefined
      : requestedDocId;
    if (effectiveRequested && effectiveRequested !== 'index') {
      const cleanRequested = effectiveRequested.replace(/\.md$/i, '').trim();
      // 1. Direct ID match
      if (state.documents[cleanRequested]) {
        return cleanRequested;
      }
      // 2. Match by exact or cleaned filename
      const byFilename = Object.values(state.documents).find(
        (d) =>
          d.filename === effectiveRequested ||
          d.filename === `${cleanRequested}.md` ||
          d.filename.replace(/\.md$/i, '') === cleanRequested
      );
      if (byFilename) {
        return byFilename.id;
      }
      // 3. Match by full title slug (backward compatibility with former long slugs)
      const byTitleSlug = Object.values(state.documents).find(
        (d) => slugifyTitle(d.title) === cleanRequested
      );
      if (byTitleSlug) {
        return byTitleSlug.id;
      }
      // 4. Match by concise title slug
      const conciseSlug = slugifyTitle(getConciseTitle(cleanRequested));
      if (state.documents[conciseSlug]) {
        return conciseSlug;
      }
      const byConciseTitleSlug = Object.values(state.documents).find(
        (d) =>
          slugifyTitle(getConciseTitle(d.title, d.shortTitle)) === cleanRequested ||
          slugifyTitle(getConciseTitle(d.title, d.shortTitle)) === conciseSlug ||
          d.id.startsWith(cleanRequested) ||
          cleanRequested.startsWith(d.id)
      );
      if (byConciseTitleSlug) {
        return byConciseTitleSlug.id;
      }
      return cleanRequested;
    }
    if (effectiveRequested === 'index') {
      if (state.documents['index']) {
        return 'index';
      }
      try {
        await fs.access(path.join(this.workspaceDir, 'index.md'));
        return 'index';
      } catch {
        // Fall through to activeDocId / first root doc
      }
    }
    if (state.activeDocId && state.documents[state.activeDocId]) {
      return state.activeDocId;
    }
    const firstRoot = Object.values(state.documents).find(
      (d) => d.parentId === null
    );
    if (firstRoot) {
      return firstRoot.id;
    }
    const firstAny = Object.keys(state.documents)[0];
    return firstAny ?? 'index';
  }

  async seedRootDocument(
    seedResult: SeedResult,
    sourceInput?: SeedSourceInput
  ): Promise<LoadedDocument> {
    const state = await this.loadState();
    const conciseTitle = getConciseTitle(seedResult.title, seedResult.shortTitle);
    const baseSlug = slugifyTitle(conciseTitle);
    let docId = baseSlug;
    let suffix = 2;
    while (state.documents[docId]) {
      docId = `${baseSlug}-${suffix}`;
      suffix += 1;
    }

    let sourceAttachment: SourceAttachment | undefined;
    if (sourceInput) {
      const safeFilename = sanitizeAttachmentFilename(sourceInput.filename);
      const rawBuffer =
        sourceInput.encoding === 'base64'
          ? Buffer.from(sourceInput.content, 'base64')
          : Buffer.from(sourceInput.content, 'utf-8');
      const attachmentDir = path.join(
        this.workspaceDir,
        '.folio',
        'attachments',
        docId
      );
      await fs.mkdir(attachmentDir, { recursive: true });
      await fs.writeFile(path.join(attachmentDir, safeFilename), rawBuffer);
      sourceAttachment = {
        filename: safeFilename,
        mediaType: sourceInput.mediaType,
        kind: inferAttachmentKind(sourceInput),
        byteSize: rawBuffer.byteLength,
        createdAt: new Date().toISOString(),
      };
    }

    const rawBlocks = seedResult.blocks.map((markdown, index) => ({
      id:
        index === 0 && /^#{1,3}\s*0\b|prerequisites/i.test(markdown)
          ? 'blk_00'
          : generateBlockId(index),
      markdown: markdown.trim(),
    }));

    const { blocks, prerequisites } = sanitizePrerequisitesAndBlock0(
      rawBlocks,
      seedResult.prerequisites,
      {
        docTitle: seedResult.title.trim(),
        plannedToc: seedResult.toc,
      }
    );

    return this.saveDocument(seedResult.title.trim(), blocks, {
      id: docId,
      shortTitle:
        seedResult.shortTitle ??
        (conciseTitle !== seedResult.title.trim() ? conciseTitle : undefined),
      filename: `${docId}.md`,
      parentId: null,
      parentBlockId: null,
      prerequisites,
      ...(sourceAttachment ? { sourceAttachment } : {}),
      lastOpenedAt: this.nextOpenedTimestamp(state),
    });
  }

  async readSourceAttachment(
    requestedDocId?: string
  ): Promise<{ attachment: SourceAttachment; buffer: Buffer } | null> {
    const docId = await this.resolveDocId(requestedDocId);
    const state = await this.loadState();
    const doc = state.documents[docId];
    if (!doc?.sourceAttachment) {
      return null;
    }
    const attachmentPath = path.join(
      this.workspaceDir,
      '.folio',
      'attachments',
      doc.id,
      doc.sourceAttachment.filename
    );
    try {
      const buffer = await fs.readFile(attachmentPath);
      return {
        attachment: doc.sourceAttachment,
        buffer,
      };
    } catch {
      return null;
    }
  }

  async loadDocument(
    requestedDocId?: string,
    options?: { recordOpen?: boolean }
  ): Promise<LoadedDocument> {
    const docId = await this.resolveDocId(requestedDocId);
    const state = await this.loadState();
    const settings = this.resolveStateSettings(state);
    const activeChat =
      state.activeChat && state.activeChat.docId === docId
        ? state.activeChat
        : null;
    const pendingEdits = state.pendingEdits.filter((e) => e.docId === docId);

    let docNode: DocumentNode | undefined = state.documents[docId];
    const filename = docNode?.filename ?? (docId === 'index' ? 'index.md' : `${docId}.md`);
    let filePath = path.join(this.workspaceDir, filename);

    let rawMarkdown: string;
    try {
      rawMarkdown = await fs.readFile(filePath, 'utf-8');
    } catch {
      // Fallback: check if the file exists under the concise slug or requestedDocId
      const cleanRequested = (requestedDocId ?? docId).replace(/\.md$/i, '');
      const candidateFilenames = [
        `${slugifyTitle(getConciseTitle(cleanRequested))}.md`,
        `${slugifyTitle(cleanRequested)}.md`,
        `${cleanRequested}.md`,
      ];
      let loadedRaw: string | null = null;
      for (const cand of candidateFilenames) {
        try {
          loadedRaw = await fs.readFile(path.join(this.workspaceDir, cand), 'utf-8');
          break;
        } catch {
          // continue
        }
      }

      if (loadedRaw !== null) {
        rawMarkdown = loadedRaw;
      } else {
        return {
          document: null,
          blocks: [],
          toc: [],
          documents: state.documents,
          activeChat,
          pendingEdits,
          settings,
        };
      }
    }

    const blocks = parseMarkdownBlocks(rawMarkdown);
    const toc = extractToc(blocks);

    let isNewDocNode = false;
    if (!docNode) {
      isNewDocNode = true;
      const inferredTitle =
        toc.find((item) => item.level === 1)?.text ??
        toc[0]?.text ??
        'Untitled Document';
      const conciseInferred = getConciseTitle(inferredTitle);
      docNode = {
        id: docId,
        title: inferredTitle,
        ...(conciseInferred !== inferredTitle ? { shortTitle: conciseInferred } : {}),
        filename,
        parentId: null,
        parentBlockId: null,
        childDocIds: [],
      };
      state.documents[docId] = docNode;
    }

    if (options?.recordOpen === true && state.documents[docId]) {
      docNode = {
        ...docNode,
        lastOpenedAt: this.nextOpenedTimestamp(state),
      };
      state.documents[docId] = docNode;
      state.activeDocId = docId;
      await this.saveState(state, { [docId]: blocks });
    } else if (options?.recordOpen === false) {
      if (isNewDocNode && state.documents[docId]) {
        await this.saveState(state, { [docId]: blocks });
      } else if (state.documents[docId]) {
        await syncDocumentBlocksToSqlite(this.workspaceDir, docId, blocks);
      }
    } else if ((isNewDocNode || state.activeDocId !== docId) && state.documents[docId]) {
      state.activeDocId = docId;
      await this.saveState(state, { [docId]: blocks });
    } else if (state.documents[docId]) {
      await syncDocumentBlocksToSqlite(this.workspaceDir, docId, blocks);
    }

    return {
      document: docNode,
      blocks,
      toc,
      documents: state.documents,
      activeChat,
      pendingEdits,
      settings,
    };
  }

  async saveDocument(
    title: string,
    blocks: ConceptBlock[],
    options?: {
      id?: string;
      shortTitle?: string;
      filename?: string;
      parentId?: string | null;
      parentBlockId?: string | null;
      prerequisites?: string[];
      prerequisiteDocIds?: Record<string, string>;
      sourceAttachment?: SourceAttachment;
      lastOpenedAt?: string;
    }
  ): Promise<LoadedDocument> {
    const docId = options?.id ?? 'index';
    const filename =
      options?.filename ?? (docId === 'index' ? 'index.md' : `${docId}.md`);
    const state = await this.loadState();
    const existing = state.documents[docId];

    const resolvedShortTitle =
      options?.shortTitle ??
      existing?.shortTitle ??
      (getConciseTitle(title) !== title ? getConciseTitle(title) : undefined);

    const resolvedPrerequisites =
      options?.prerequisites ??
      existing?.prerequisites ??
      (blocks[0]?.id === 'blk_00'
        ? extractPrerequisitesFromBlock0(blocks[0].markdown)
        : undefined);

    const resolvedPrerequisiteDocIds = this.autoLinkPrerequisitesForDocument(
      state,
      docId,
      resolvedPrerequisites,
      blocks,
      options?.prerequisiteDocIds ?? existing?.prerequisiteDocIds
    );

    const resolvedSourceAttachment =
      options?.sourceAttachment ?? existing?.sourceAttachment;
    const resolvedLastOpenedAt =
      options?.lastOpenedAt ?? existing?.lastOpenedAt;

    const docNode: DocumentNode = {
      id: docId,
      title,
      ...(resolvedShortTitle ? { shortTitle: resolvedShortTitle } : {}),
      filename,
      parentId: options?.parentId ?? existing?.parentId ?? null,
      parentBlockId: options?.parentBlockId ?? existing?.parentBlockId ?? null,
      childDocIds: existing?.childDocIds ?? [],
      ...(resolvedPrerequisites && resolvedPrerequisites.length > 0
        ? { prerequisites: resolvedPrerequisites }
        : {}),
      ...(resolvedPrerequisiteDocIds &&
      Object.keys(resolvedPrerequisiteDocIds).length > 0
        ? { prerequisiteDocIds: resolvedPrerequisiteDocIds }
        : {}),
      ...(resolvedSourceAttachment
        ? { sourceAttachment: resolvedSourceAttachment }
        : {}),
      ...(resolvedLastOpenedAt ? { lastOpenedAt: resolvedLastOpenedAt } : {}),
    };

    state.documents[docId] = docNode;
    state.activeDocId = docId;

    await fs.mkdir(this.workspaceDir, { recursive: true });
    const serialized = serializeMarkdownBlocks(blocks);
    await fs.writeFile(
      path.join(this.workspaceDir, filename),
      serialized,
      'utf-8'
    );
    await this.saveState(state, { [docId]: blocks });

    const toc = extractToc(blocks);
    const activeChat =
      state.activeChat && state.activeChat.docId === docId
        ? state.activeChat
        : null;
    const pendingEdits = state.pendingEdits.filter((e) => e.docId === docId);

    return {
      document: docNode,
      blocks,
      toc,
      documents: state.documents,
      activeChat,
      pendingEdits,
      settings: this.resolveStateSettings(state),
    };
  }

  async getActiveChat(requestedDocId?: string): Promise<EphemeralChatThread | null> {
    const docId = await this.resolveDocId(requestedDocId);
    const state = await this.loadState();
    if (state.activeChat && state.activeChat.docId === docId) {
      return state.activeChat;
    }
    return null;
  }

  async getPendingEdits(requestedDocId?: string): Promise<PendingSuggestedEdit[]> {
    const docId = await this.resolveDocId(requestedDocId);
    const state = await this.loadState();
    return state.pendingEdits.filter((e) => e.docId === docId);
  }

  async appendChatMessage(
    docId: string,
    blockId: string | null,
    modelId: string,
    userMessage: string,
    assistantReply: string
  ): Promise<EphemeralChatThread> {
    const state = await this.loadState();
    if (state.pendingEdits.some((e) => e.docId === docId)) {
      throw new Error('Resolve pending suggested edits first');
    }

    const priorMessages =
      state.activeChat &&
      state.activeChat.docId === docId &&
      state.activeChat.blockId === blockId
        ? state.activeChat.messages
        : [];

    const updatedChat: EphemeralChatThread = {
      docId,
      blockId,
      modelId,
      messages: [
        ...priorMessages,
        { role: 'user', content: userMessage },
        { role: 'assistant', content: assistantReply },
      ],
    };

    state.activeChat = updatedChat;
    await this.saveState(state);
    return updatedChat;
  }

  async discardChat(
    requestedDocId?: string,
    blockId?: string | null
  ): Promise<null> {
    const docId = await this.resolveDocId(requestedDocId);
    const state = await this.loadState();
    if (
      blockId === undefined ||
      !state.activeChat ||
      (state.activeChat.docId === docId && state.activeChat.blockId === blockId)
    ) {
      state.activeChat = null;
      await this.saveState(state);
    }
    return null;
  }

  private nextAvailableBlockId(blocks: ConceptBlock[]): string {
    const used = new Set(blocks.map((b) => b.id));
    let idx = blocks.length;
    let candidate = generateBlockId(idx);
    while (used.has(candidate)) {
      idx += 1;
      candidate = generateBlockId(idx);
    }
    return candidate;
  }

  private nextAvailableEditId(pendingEdits: PendingSuggestedEdit[]): string {
    const used = new Set(pendingEdits.map((e) => e.id));
    let idx = 1;
    let candidate = `edit_${String(idx).padStart(2, '0')}`;
    while (used.has(candidate)) {
      idx += 1;
      candidate = `edit_${String(idx).padStart(2, '0')}`;
    }
    return candidate;
  }

  async integrateBlockChat(
    docId: string,
    blockId: string,
    integrateResult: IntegrateResult
  ): Promise<LoadedDocument> {
    const state = await this.loadState();
    if (state.pendingEdits.some((e) => e.docId === docId)) {
      throw new Error('Resolve pending suggested edits first');
    }

    const loaded = await this.loadDocument(docId, { recordOpen: false });
    if (!loaded.document) {
      throw new Error(`Document not found: ${docId}`);
    }

    const index = loaded.blocks.findIndex((b) => b.id === blockId);
    if (index === -1) {
      throw new Error(`Block not found: ${blockId}`);
    }

    const prevBlock = index > 0 ? loaded.blocks[index - 1] : null;
    const nextBlock =
      index < loaded.blocks.length - 1 ? loaded.blocks[index + 1] : null;

    const targetBlock = loaded.blocks[index];
    const rawInsertedList = [...integrateResult.insertedBlocksMarkdown];
    let updatedTargetBlock: ConceptBlock = targetBlock;

    if (isPrerequisiteBlock(targetBlock)) {
      const existingPrereqs =
        loaded.document.prerequisites &&
        loaded.document.prerequisites.length > 0
          ? [...loaded.document.prerequisites]
          : extractPrerequisitesFromBlock0(targetBlock.markdown);
      const existingPrereqLower = new Set(
        existingPrereqs.map((p) => p.trim().toLowerCase())
      );

      const origNormalized = targetBlock.markdown.replace(/\r\n/g, '\n').trim();
      const candNormalized =
        integrateResult.updatedBlockMarkdown !== null
          ? integrateResult.updatedBlockMarkdown.replace(/\r\n/g, '\n').trim()
          : '';

      const origTrimmedLines = new Set(
        origNormalized
          .split('\n')
          .map((l) => l.trim())
          .filter((l) => l.length > 0)
      );
      const candLines = candNormalized ? candNormalized.split('\n') : [];
      const addedNonEmptyLines = candLines
        .map((l) => l.trim())
        .filter((l) => l.length > 0 && !origTrimmedLines.has(l));

      const explicitNewPrereqs = (integrateResult.addedPrerequisites ?? [])
        .map((p) => p.trim())
        .filter(
          (p) => p.length > 0 && !existingPrereqLower.has(p.toLowerCase())
        );

      const bulletExtractedNewPrereqs =
        addedNonEmptyLines.length > 0 &&
        addedNonEmptyLines.every((l) => /^[-*]\s+/.test(l))
          ? extractPrerequisitesFromBlock0(addedNonEmptyLines.join('\n')).filter(
              (p) => !existingPrereqLower.has(p.toLowerCase())
            )
          : [];

      const newPrereqs =
        explicitNewPrereqs.length > 0
          ? explicitNewPrereqs
          : bulletExtractedNewPrereqs;

      if (newPrereqs.length > 0) {
        const addedBulletLines = addedNonEmptyLines.filter((l) =>
          /^[-*]\s+/.test(l)
        );
        const addedNonBulletLines = candLines.filter((l) => {
          const t = l.trim();
          return (
            t.length === 0 ||
            (!origTrimmedLines.has(t) && !/^[-*]\s+/.test(t))
          );
        });

        if (
          candNormalized.length > 0 &&
          addedNonEmptyLines.every((l) => /^[-*]\s+/.test(l))
        ) {
          updatedTargetBlock = {
            id: targetBlock.id,
            markdown: candNormalized,
          };
        } else if (addedBulletLines.length > 0) {
          updatedTargetBlock = {
            id: targetBlock.id,
            markdown: `${origNormalized}\n${addedBulletLines.join('\n')}`,
          };
          const extraProse = addedNonBulletLines
            .join('\n')
            .replace(/\n{3,}/g, '\n\n')
            .trim();
          if (extraProse && rawInsertedList.length === 0) {
            rawInsertedList.push(extraProse);
          }
        } else {
          const generatedBullets = newPrereqs.map((topic) => `- **${topic}**`);
          updatedTargetBlock = {
            id: targetBlock.id,
            markdown: `${origNormalized}\n${generatedBullets.join('\n')}`,
          };
        }

        const mergedPrereqs = [...existingPrereqs];
        for (const topic of [
          ...newPrereqs,
          ...extractPrerequisitesFromBlock0(updatedTargetBlock.markdown),
        ]) {
          if (
            !mergedPrereqs.some(
              (p) => p.toLowerCase() === topic.toLowerCase()
            )
          ) {
            mergedPrereqs.push(topic);
          }
        }
        loaded.document = {
          ...loaded.document,
          prerequisites: mergedPrereqs,
        };
      } else if (candNormalized.length > 0 && candNormalized !== origNormalized) {
        // Not adding prerequisites: do NOT expand blk_00; create a new card below instead
        if (rawInsertedList.length === 0) {
          const extractedNewCard = candNormalized.startsWith(origNormalized)
            ? candNormalized.slice(origNormalized.length).trim()
            : candLines
                .filter((l) => {
                  const t = l.trim();
                  return t.length === 0 || !origTrimmedLines.has(t);
                })
                .join('\n')
                .replace(/\n{3,}/g, '\n\n')
                .trim();

          rawInsertedList.push(extractedNewCard || candNormalized);
        }
      }
    } else if (
      integrateResult.updatedBlockMarkdown !== null &&
      integrateResult.updatedBlockMarkdown.trim().length > 0
    ) {
      updatedTargetBlock = {
        id: targetBlock.id,
        markdown: integrateResult.updatedBlockMarkdown.trim(),
        ...(targetBlock.done ? { done: true } : {}),
      };
    }

    const workingBlocks: ConceptBlock[] = [
      ...loaded.blocks.slice(0, index),
      updatedTargetBlock,
      ...loaded.blocks.slice(index + 1),
    ];

    const insertedBlocks: ConceptBlock[] = [];
    const expandedInsertedList = rawInsertedList.flatMap((raw) =>
      splitMultiSectionMarkdown(raw)
    );
    for (const rawInserted of expandedInsertedList) {
      const trimmed = rawInserted.trim();
      if (!trimmed) continue;
      const newId = this.nextAvailableBlockId([
        ...workingBlocks,
        ...insertedBlocks,
      ]);
      insertedBlocks.push({
        id: newId,
        markdown: trimmed,
      });
    }


    const finalBlocks: ConceptBlock[] = [
      ...workingBlocks.slice(0, index + 1),
      ...insertedBlocks,
      ...workingBlocks.slice(index + 1),
    ];

    // Filter suggestedEdits strictly to original N-1 and N+1 adjacent blocks whose proposedMarkdown differs
    const stagedEdits = [...state.pendingEdits];
    const stagedTargets = new Set<string>();

    for (const candidate of integrateResult.suggestedEdits) {
      const adjacentBlock =
        prevBlock && prevBlock.id === candidate.targetBlockId
          ? prevBlock
          : nextBlock && nextBlock.id === candidate.targetBlockId
            ? nextBlock
            : null;

      if (!adjacentBlock) continue;
      if (stagedTargets.has(adjacentBlock.id)) continue;

      const proposed = candidate.proposedMarkdown.trim();
      if (!proposed || proposed === adjacentBlock.markdown.trim()) {
        continue;
      }

      const editId = this.nextAvailableEditId(stagedEdits);
      stagedEdits.push({
        id: editId,
        docId,
        blockId: adjacentBlock.id,
        originalMarkdown: adjacentBlock.markdown,
        proposedMarkdown: proposed,
        reason: candidate.reason,
        sourceBlockId: blockId,
      });
      stagedTargets.add(adjacentBlock.id);
    }

    state.documents[docId] = loaded.document;
    state.activeChat = null;
    state.pendingEdits = stagedEdits;

    await fs.mkdir(this.workspaceDir, { recursive: true });
    await fs.writeFile(
      path.join(this.workspaceDir, loaded.document.filename),
      serializeMarkdownBlocks(finalBlocks),
      'utf-8'
    );
    await this.saveState(state, { [docId]: finalBlocks });

    return {
      document: loaded.document,
      blocks: finalBlocks,
      toc: extractToc(finalBlocks),
      documents: state.documents,
      activeChat: null,
      pendingEdits: stagedEdits.filter((e) => e.docId === docId),
      settings: this.resolveStateSettings(state),
    };
  }

  async branchDocumentFromChat(
    docId: string,
    blockId: string,
    branchResult: BranchResult
  ): Promise<LoadedDocument> {
    const state = await this.loadState();
    if (state.pendingEdits.some((e) => e.docId === docId)) {
      throw new Error('Resolve pending suggested edits first');
    }

    const parentLoaded = await this.loadDocument(docId, { recordOpen: false });
    if (!parentLoaded.document) {
      throw new Error(`Document not found: ${docId}`);
    }

    const blockIndex = parentLoaded.blocks.findIndex((b) => b.id === blockId);
    if (blockIndex === -1) {
      throw new Error(`Block not found: ${blockId}`);
    }

    const branchItems: SeedResult[] = Array.isArray(branchResult)
      ? branchResult
      : 'branches' in branchResult
        ? branchResult.branches
        : [branchResult];

    if (branchItems.length === 0) {
      throw new Error('No branches to create');
    }

    const parentTargetBlock = parentLoaded.blocks[blockIndex];
    const isPrereq =
      isPrerequisiteBlock(parentTargetBlock) || blockId === 'blk_00';
    const parentPrereqList =
      parentLoaded.document.prerequisites &&
      parentLoaded.document.prerequisites.length > 0
        ? [...parentLoaded.document.prerequisites]
        : extractPrerequisitesFromBlock0(parentTargetBlock.markdown);

    const parentDocNode: DocumentNode = {
      ...parentLoaded.document,
      childDocIds: [...parentLoaded.document.childDocIds],
      ...(isPrereq &&
      (!parentLoaded.document.prerequisites ||
        parentLoaded.document.prerequisites.length === 0) &&
      parentPrereqList.length > 0
        ? { prerequisites: parentPrereqList }
        : {}),
    };

    let updatedTargetMarkdown = parentTargetBlock.markdown.trim();
    const allocatedDocIds = new Set<string>();
    const claimedPrereqTopics = new Set<string>();
    const createdDocs: { docNode: DocumentNode; blocks: ConceptBlock[] }[] = [];
    const branchOpenedBaseMs = this.nextOpenedBaseMs(state);

    await fs.mkdir(this.workspaceDir, { recursive: true });

    for (const [itemIndex, item] of branchItems.entries()) {
      const conciseChildTitle = getConciseTitle(item.title, item.shortTitle);
      const baseSlug = slugifyTitle(conciseChildTitle);
      let childDocId = baseSlug;
      let suffix = 2;
      while (
        state.documents[childDocId] ||
        childDocId === docId ||
        allocatedDocIds.has(childDocId)
      ) {
        childDocId = `${baseSlug}-${suffix}`;
        suffix += 1;
      }
      allocatedDocIds.add(childDocId);

      const childFilename = `${childDocId}.md`;
      const childTitle = item.title.trim();

      const rawChildBlocks: ConceptBlock[] = item.blocks.map(
        (markdown, index) => ({
          id:
            index === 0 && /^#{1,3}\s*0\b|prerequisites/i.test(markdown)
              ? 'blk_00'
              : generateBlockId(index),
          markdown: markdown.trim(),
        })
      );

      const { blocks: childBlocks, prerequisites: sanitizedPrerequisites } =
        sanitizePrerequisitesAndBlock0(rawChildBlocks, item.prerequisites, {
          docTitle: childTitle,
          plannedToc: item.toc,
        });

      const resolvedPrerequisites =
        sanitizedPrerequisites ??
        (childBlocks[0]?.id === 'blk_00'
          ? extractPrerequisitesFromBlock0(childBlocks[0].markdown)
          : undefined);

      const linkMarkdown = `[→ Deep dive: ${conciseChildTitle}](${childFilename})`;
      if (!updatedTargetMarkdown.includes(linkMarkdown)) {
        updatedTargetMarkdown = `${updatedTargetMarkdown}\n\n${linkMarkdown}`;
      }

      if (!parentDocNode.childDocIds.includes(childDocId)) {
        parentDocNode.childDocIds.push(childDocId);
      }

      if (isPrereq) {
        const normTitle = childTitle.toLowerCase();
        const normShortTitle = conciseChildTitle.toLowerCase();
        const sortedCandidateTopics = parentPrereqList
          .filter((topic) => !claimedPrereqTopics.has(topic.trim()))
          .sort((a, b) => {
            const cleanA = a.trim();
            const cleanB = b.trim();
            const exactA =
              normTitle === cleanA.toLowerCase() ||
              normShortTitle === cleanA.toLowerCase() ||
              childDocId === slugifyTitle(cleanA) ||
              childDocId === slugifyTitle(getConciseTitle(cleanA));
            const exactB =
              normTitle === cleanB.toLowerCase() ||
              normShortTitle === cleanB.toLowerCase() ||
              childDocId === slugifyTitle(cleanB) ||
              childDocId === slugifyTitle(getConciseTitle(cleanB));
            if (exactA && !exactB) return -1;
            if (!exactA && exactB) return 1;
            return cleanB.length - cleanA.length;
          });

        for (const topic of sortedCandidateTopics) {
          const cleanTopic = topic.trim();
          const normTopic = cleanTopic.toLowerCase();
          const topicSlug = slugifyTitle(cleanTopic);
          const conciseTopicSlug = slugifyTitle(getConciseTitle(cleanTopic));
          const topicWords = normTopic
            .split(/[^a-z0-9]+/)
            .filter(
              (w) =>
                w.length > 2 &&
                !['with', 'from', 'into', 'that', 'and', 'the', 'for'].includes(
                  w
                )
            );

          const matches =
            normTitle === normTopic ||
            normShortTitle === normTopic ||
            normTitle.includes(normTopic) ||
            normTopic.includes(normTitle) ||
            childDocId === topicSlug ||
            childDocId === conciseTopicSlug ||
            childDocId.includes(topicSlug) ||
            topicSlug.includes(childDocId) ||
            (topicWords.length > 0 &&
              topicWords.every(
                (w) => normTitle.includes(w) || normShortTitle.includes(w) || childDocId.includes(w)
              ));

          if (matches) {
            claimedPrereqTopics.add(cleanTopic);
            parentDocNode.prerequisiteDocIds = {
              ...(parentDocNode.prerequisiteDocIds ?? {}),
              [cleanTopic]: childDocId,
            };
            state.topicDocIds = {
              ...(state.topicDocIds ?? {}),
              [cleanTopic]: childDocId,
            };
            break;
          }
        }
      }

      const resolvedShortTitle =
        item.shortTitle?.trim() ||
        (getConciseTitle(childTitle) !== childTitle
          ? getConciseTitle(childTitle)
          : undefined);

      const childPrerequisiteDocIds = this.autoLinkPrerequisitesForDocument(
        state,
        childDocId,
        resolvedPrerequisites,
        childBlocks
      );

      const childDocNode: DocumentNode = {
        id: childDocId,
        title: childTitle,
        ...(resolvedShortTitle ? { shortTitle: resolvedShortTitle } : {}),
        filename: childFilename,
        parentId: docId,
        parentBlockId: blockId,
        childDocIds: [],
        ...(resolvedPrerequisites && resolvedPrerequisites.length > 0
          ? { prerequisites: resolvedPrerequisites }
          : {}),
        ...(childPrerequisiteDocIds &&
        Object.keys(childPrerequisiteDocIds).length > 0
          ? { prerequisiteDocIds: childPrerequisiteDocIds }
          : {}),
        lastOpenedAt: new Date(
          branchOpenedBaseMs + (branchItems.length - 1 - itemIndex)
        ).toISOString(),
      };

      state.documents[childDocId] = childDocNode;
      createdDocs.push({ docNode: childDocNode, blocks: childBlocks });

      await fs.writeFile(
        path.join(this.workspaceDir, childFilename),
        serializeMarkdownBlocks(childBlocks),
        'utf-8'
      );
    }

    const updatedParentBlocks: ConceptBlock[] = [...parentLoaded.blocks];
    updatedParentBlocks[blockIndex] = {
      id: parentTargetBlock.id,
      markdown: updatedTargetMarkdown,
      ...(parentTargetBlock.done ? { done: true } : {}),
    };

    state.documents[docId] = parentDocNode;
    state.activeDocId = createdDocs[0].docNode.id;
    state.activeChat = null;

    await fs.writeFile(
      path.join(this.workspaceDir, parentDocNode.filename),
      serializeMarkdownBlocks(updatedParentBlocks),
      'utf-8'
    );
    const branchedBlocksMap: Record<string, ConceptBlock[]> = {
      [docId]: updatedParentBlocks,
    };
    for (const c of createdDocs) {
      branchedBlocksMap[c.docNode.id] = c.blocks;
    }
    await this.saveState(state, branchedBlocksMap);

    return {
      document: createdDocs[0].docNode,
      blocks: createdDocs[0].blocks,
      toc: extractToc(createdDocs[0].blocks),
      documents: state.documents,
      activeChat: null,
      pendingEdits: [],
      settings: this.resolveStateSettings(state),
    };
  }

  async integrateDocumentChat(
    docId: string,
    integrateResult: DocumentIntegrateResult
  ): Promise<LoadedDocument> {
    const state = await this.loadState();
    if (state.pendingEdits.some((e) => e.docId === docId)) {
      throw new Error('Resolve pending suggested edits first');
    }

    const loaded = await this.loadDocument(docId, { recordOpen: false });
    if (!loaded.document) {
      throw new Error(`Document not found: ${docId}`);
    }

    const existingBlocks = [...loaded.blocks];
    const blockMap = new Map(existingBlocks.map((b) => [b.id, b]));

    // 1. Stage suggested edits on targeted existing blocks
    const stagedEdits = [...state.pendingEdits];
    const stagedTargets = new Set<string>();

    for (const update of integrateResult.updatedBlocks || []) {
      const targetBlock = blockMap.get(update.blockId);
      if (!targetBlock) continue;
      if (stagedTargets.has(targetBlock.id)) continue;

      const proposed = update.updatedMarkdown.trim();
      if (!proposed || proposed === targetBlock.markdown.trim()) {
        continue;
      }

      const editId = this.nextAvailableEditId(stagedEdits);
      stagedEdits.push({
        id: editId,
        docId,
        blockId: targetBlock.id,
        originalMarkdown: targetBlock.markdown,
        proposedMarkdown: proposed,
        reason: update.reason,
        sourceBlockId: 'doc',
      });
      stagedTargets.add(targetBlock.id);
    }

    // 2. Append any newly inserted blocks
    const newBlocks: ConceptBlock[] = [];
    const expandedInsertedList = (
      integrateResult.insertedBlocksMarkdown || []
    ).flatMap((raw) => splitMultiSectionMarkdown(raw));

    for (const rawMarkdown of expandedInsertedList) {
      const trimmed = rawMarkdown.trim();
      if (!trimmed) continue;
      const newId = this.nextAvailableBlockId([
        ...existingBlocks,
        ...newBlocks,
      ]);
      newBlocks.push({
        id: newId,
        markdown: trimmed,
      });
    }

    const updatedBlocks = [...existingBlocks, ...newBlocks];
    if (newBlocks.length > 0) {
      await fs.mkdir(this.workspaceDir, { recursive: true });
      await fs.writeFile(
        path.join(this.workspaceDir, loaded.document.filename),
        serializeMarkdownBlocks(updatedBlocks),
        'utf-8'
      );
    }

    state.activeChat = null;
    state.pendingEdits = stagedEdits;
    await this.saveState(state, { [docId]: updatedBlocks });

    const toc = extractToc(updatedBlocks);
    return {
      document: loaded.document,
      blocks: updatedBlocks,
      toc,
      documents: state.documents,
      activeChat: null,
      pendingEdits: stagedEdits.filter((e) => e.docId === docId),
      settings: this.resolveStateSettings(state),
    };
  }

  async branchDocumentFromDocChat(
    docId: string,
    branchResult: BranchResult
  ): Promise<LoadedDocument> {
    const state = await this.loadState();
    if (state.pendingEdits.some((e) => e.docId === docId)) {
      throw new Error('Resolve pending suggested edits first');
    }

    const parentLoaded = await this.loadDocument(docId, { recordOpen: false });
    if (!parentLoaded.document) {
      throw new Error(`Document not found: ${docId}`);
    }

    const branchItems: SeedResult[] = Array.isArray(branchResult)
      ? branchResult
      : 'branches' in branchResult
        ? branchResult.branches
        : [branchResult];

    if (branchItems.length === 0) {
      throw new Error('No branches to create');
    }

    const parentDocNode: DocumentNode = {
      ...parentLoaded.document,
      childDocIds: [...parentLoaded.document.childDocIds],
    };

    const allocatedDocIds = new Set<string>();
    const createdDocs: { docNode: DocumentNode; blocks: ConceptBlock[] }[] = [];
    const branchOpenedBaseMs = this.nextOpenedBaseMs(state);

    await fs.mkdir(this.workspaceDir, { recursive: true });

    for (const [itemIndex, item] of branchItems.entries()) {
      const conciseChildTitle = getConciseTitle(item.title, item.shortTitle);
      const baseSlug = slugifyTitle(conciseChildTitle);
      let childDocId = baseSlug;
      let suffix = 2;
      while (
        state.documents[childDocId] ||
        childDocId === docId ||
        allocatedDocIds.has(childDocId)
      ) {
        childDocId = `${baseSlug}-${suffix}`;
        suffix += 1;
      }
      allocatedDocIds.add(childDocId);

      const childFilename = `${childDocId}.md`;
      const childTitle = item.title.trim();

      const rawChildBlocks: ConceptBlock[] = item.blocks.map(
        (markdown, index) => ({
          id:
            index === 0 && /^#{1,3}\s*0\b|prerequisites/i.test(markdown)
              ? 'blk_00'
              : generateBlockId(index),
          markdown: markdown.trim(),
        })
      );

      const { blocks: childBlocks, prerequisites: sanitizedPrerequisites } =
        sanitizePrerequisitesAndBlock0(rawChildBlocks, item.prerequisites, {
          docTitle: childTitle,
          plannedToc: item.toc,
        });

      const resolvedPrerequisites =
        sanitizedPrerequisites && sanitizedPrerequisites.length > 0
          ? sanitizedPrerequisites
          : childBlocks[0]?.id === 'blk_00'
            ? extractPrerequisitesFromBlock0(childBlocks[0].markdown)
            : undefined;

      const childPrerequisiteDocIds = this.autoLinkPrerequisitesForDocument(
        state,
        childDocId,
        resolvedPrerequisites,
        childBlocks
      );

      const childDocNode: DocumentNode = {
        id: childDocId,
        title: childTitle,
        ...(item.shortTitle ? { shortTitle: item.shortTitle.trim() } : {}),
        filename: childFilename,
        parentId: docId,
        parentBlockId: null,
        childDocIds: [],
        ...(resolvedPrerequisites && resolvedPrerequisites.length > 0
          ? { prerequisites: resolvedPrerequisites }
          : {}),
        ...(childPrerequisiteDocIds &&
        Object.keys(childPrerequisiteDocIds).length > 0
          ? { prerequisiteDocIds: childPrerequisiteDocIds }
          : {}),
        lastOpenedAt: new Date(
          branchOpenedBaseMs + (branchItems.length - 1 - itemIndex)
        ).toISOString(),
      };

      await fs.writeFile(
        path.join(this.workspaceDir, childFilename),
        serializeMarkdownBlocks(childBlocks),
        'utf-8'
      );

      state.documents[childDocId] = childDocNode;
      parentDocNode.childDocIds.push(childDocId);
      createdDocs.push({ docNode: childDocNode, blocks: childBlocks });
    }

    state.documents[docId] = parentDocNode;
    state.activeChat = null;
    state.activeDocId = createdDocs[0]!.docNode.id;
    const docBranchedBlocksMap: Record<string, ConceptBlock[]> = {};
    for (const c of createdDocs) {
      docBranchedBlocksMap[c.docNode.id] = c.blocks;
    }
    await this.saveState(state, docBranchedBlocksMap);

    const primaryChild = createdDocs[0]!;
    return {
      document: primaryChild.docNode,
      blocks: primaryChild.blocks,
      toc: extractToc(primaryChild.blocks),
      documents: state.documents,
      activeChat: null,
      pendingEdits: [],
      settings: this.resolveStateSettings(state),
    };
  }


  private findLibraryDocumentByTopic(
    state: NotebookState,
    topic: string,
    options?: {
      excludeDocIds?: string[];
      preferParentDocId?: string;
      strictExactOnly?: boolean;
    }
  ): DocumentNode | undefined {
    const cleanTopic = topic.trim();
    if (!cleanTopic) return undefined;
    const excludeSet = new Set(options?.excludeDocIds ?? []);
    const normTopic = cleanTopic.toLowerCase();
    const topicSlug = slugifyTitle(cleanTopic);
    const conciseTopicSlug = slugifyTitle(getConciseTitle(cleanTopic));

    // 1. Check global topicDocIds (exact or case-insensitive key)
    if (state.topicDocIds) {
      const directMapped = state.topicDocIds[cleanTopic];
      if (
        directMapped &&
        !excludeSet.has(directMapped) &&
        state.documents[directMapped]
      ) {
        return state.documents[directMapped];
      }
      for (const [k, docId] of Object.entries(state.topicDocIds)) {
        if (
          k.trim().toLowerCase() === normTopic &&
          !excludeSet.has(docId) &&
          state.documents[docId]
        ) {
          return state.documents[docId];
        }
      }
    }

    const candidates = Object.values(state.documents).filter(
      (doc) => !excludeSet.has(doc.id)
    );
    if (options?.preferParentDocId) {
      candidates.sort((a, b) => {
        const aChild = a.parentId === options.preferParentDocId ? 0 : 1;
        const bChild = b.parentId === options.preferParentDocId ? 0 : 1;
        return aChild - bChild;
      });
    }

    // 2. Check exact title, shortTitle, conciseTitle, or slug match across all documents
    const exactMatch = candidates.find((doc) => {
      const normTitle = doc.title.trim().toLowerCase();
      const normShortTitle = doc.shortTitle
        ? doc.shortTitle.trim().toLowerCase()
        : '';
      const normConcise = getConciseTitle(
        doc.title,
        doc.shortTitle
      ).toLowerCase();
      return (
        normTitle === normTopic ||
        (normShortTitle.length > 0 && normShortTitle === normTopic) ||
        normConcise === normTopic ||
        doc.id === topicSlug ||
        doc.id === conciseTopicSlug ||
        slugifyTitle(doc.title) === topicSlug
      );
    });
    if (exactMatch || options?.strictExactOnly) {
      return exactMatch;
    }

    // 3. Fallback substring / keyword overlap match for prerequisite chips
    const topicWords = normTopic
      .split(/[^a-z0-9]+/)
      .filter(
        (w) => w.length > 3 && !['with', 'from', 'into', 'that'].includes(w)
      );

    return candidates.find((doc) => {
      const normTitle = doc.title.trim().toLowerCase();
      const normShortTitle = doc.shortTitle
        ? doc.shortTitle.trim().toLowerCase()
        : '';
      const wordMatches =
        topicWords.length >= 2 &&
        topicWords.every(
          (w) =>
            normTitle.includes(w) ||
            normShortTitle.includes(w) ||
            doc.id.includes(w)
        );
      return (
        normTitle.includes(normTopic) ||
        normTopic.includes(normTitle) ||
        (normShortTitle.length > 0 &&
          (normShortTitle.includes(normTopic) ||
            normTopic.includes(normShortTitle))) ||
        (topicSlug.length >= 4 && doc.id.includes(topicSlug)) ||
        (conciseTopicSlug.length >= 4 && doc.id.includes(conciseTopicSlug)) ||
        wordMatches
      );
    });
  }

  private autoLinkPrerequisitesForDocument(
    state: NotebookState,
    docId: string,
    prerequisites: string[] | undefined,
    blocks: ConceptBlock[],
    initialPrerequisiteDocIds?: Record<string, string>
  ): Record<string, string> | undefined {
    const map: Record<string, string> = {
      ...(initialPrerequisiteDocIds ?? {}),
    };
    if (!prerequisites || prerequisites.length === 0) {
      return Object.keys(map).length > 0 ? map : undefined;
    }

    const firstBlock = blocks[0];
    const canAppendToBlock0 =
      firstBlock &&
      (firstBlock.id === 'blk_00' || isPrerequisiteBlock(firstBlock));

    for (const rawTopic of prerequisites) {
      const cleanTopic = rawTopic.trim();
      if (!cleanTopic) continue;

      const existingMappedId = map[cleanTopic];
      const matchedDoc =
        existingMappedId &&
        existingMappedId !== docId &&
        state.documents[existingMappedId]
          ? state.documents[existingMappedId]
          : this.findLibraryDocumentByTopic(state, cleanTopic, {
              excludeDocIds: [docId],
            });

      if (!matchedDoc) continue;

      map[cleanTopic] = matchedDoc.id;
      state.topicDocIds = {
        ...(state.topicDocIds ?? {}),
        [cleanTopic]: matchedDoc.id,
      };

      if (canAppendToBlock0) {
        const conciseTargetTitle = getConciseTitle(
          matchedDoc.title,
          matchedDoc.shortTitle
        );
        const linkMarkdown = `[→ Deep dive: ${conciseTargetTitle}](${matchedDoc.filename})`;
        if (!blocks[0].markdown.includes(`(${matchedDoc.filename})`)) {
          blocks[0] = {
            ...blocks[0],
            markdown: `${blocks[0].markdown.trim()}\n\n${linkMarkdown}`,
          };
        }
      }
    }

    return Object.keys(map).length > 0 ? map : undefined;
  }

  async findExistingRootOrLibraryDocumentByPrompt(
    prompt: string
  ): Promise<LoadedDocument | null> {
    const state = await this.loadState();
    const matchedDoc = this.findLibraryDocumentByTopic(state, prompt, {
      strictExactOnly: true,
    });
    if (!matchedDoc) {
      return null;
    }
    return this.loadDocument(matchedDoc.id, { recordOpen: true });
  }

  async findRelatedLibraryDocs(
    queryText: string,
    excludeDocIds: string[] = []
  ): Promise<RelatedLibraryDoc[]> {
    const cleanQuery = queryText.trim();
    if (!cleanQuery) {
      return [];
    }

    const state = await this.loadState();
    const excludeSet = new Set(excludeDocIds);
    const searchResponse = await searchWorkspaceLibrary(
      this.workspaceDir,
      cleanQuery,
      {
        mode: 'hybrid',
        limit: 12,
      }
    );

    const snippetsByDocId = new Map<string, string[]>();
    for (const item of searchResponse.results) {
      if (excludeSet.has(item.docId)) continue;
      if (!state.documents[item.docId]) continue;
      const list = snippetsByDocId.get(item.docId) ?? [];
      if (list.length < 2) {
        const headingPrefix = item.heading ? `${item.heading}: ` : '';
        list.push(`[${item.blockId}] ${headingPrefix}${item.snippet}`);
        snippetsByDocId.set(item.docId, list);
      }
    }

    const related: RelatedLibraryDoc[] = [];
    for (const [docId, snippets] of snippetsByDocId.entries()) {
      const doc = state.documents[docId];
      if (!doc) continue;
      related.push({
        docId: doc.id,
        title: doc.title,
        filename: doc.filename,
        summary: snippets.join(' | '),
      });
      if (related.length >= 5) {
        break;
      }
    }

    return related;
  }

  async findExistingPrerequisiteDocument(
    parentDocId: string,
    topic: string
  ): Promise<LoadedDocument | null> {
    const state = await this.loadState();
    const cleanTopic = topic.trim();
    const parentDoc = state.documents[parentDocId];

    // 1. Check structured prerequisiteDocIds on the parent document or global library-wide topic lookup
    const directParentMappedId = parentDoc?.prerequisiteDocIds?.[cleanTopic];
    const existingDoc =
      directParentMappedId &&
      directParentMappedId !== parentDocId &&
      state.documents[directParentMappedId]
        ? state.documents[directParentMappedId]
        : this.findLibraryDocumentByTopic(state, cleanTopic, {
            excludeDocIds: [parentDocId],
            preferParentDocId: parentDocId,
          });

    if (!existingDoc) {
      return null;
    }

    if (parentDoc) {
      parentDoc.prerequisiteDocIds = {
        ...(parentDoc.prerequisiteDocIds ?? {}),
        [cleanTopic]: existingDoc.id,
      };
      if (!parentDoc.childDocIds.includes(existingDoc.id)) {
        parentDoc.childDocIds = [...parentDoc.childDocIds, existingDoc.id];
      }
      state.topicDocIds = {
        ...(state.topicDocIds ?? {}),
        [cleanTopic]: existingDoc.id,
      };

      const parentFilePath = path.join(this.workspaceDir, parentDoc.filename);
      let updatedParentBlocks: ConceptBlock[] | undefined;
      try {
        const rawParentMd = await fs.readFile(parentFilePath, 'utf-8');
        const parsedParentBlocks = parseMarkdownBlocks(rawParentMd);
        if (parsedParentBlocks.length > 0) {
          const targetIdx = parsedParentBlocks.findIndex(
            (b) => b.id === 'blk_00' || isPrerequisiteBlock(b)
          );
          const idx = targetIdx !== -1 ? targetIdx : 0;
          const conciseTargetTitle = getConciseTitle(
            existingDoc.title,
            existingDoc.shortTitle
          );
          const linkMarkdown = `[→ Deep dive: ${conciseTargetTitle}](${existingDoc.filename})`;
          if (
            !parsedParentBlocks[idx].markdown.includes(
              `(${existingDoc.filename})`
            )
          ) {
            parsedParentBlocks[idx] = {
              ...parsedParentBlocks[idx],
              markdown: `${parsedParentBlocks[idx].markdown.trim()}\n\n${linkMarkdown}`,
            };
            await fs.writeFile(
              parentFilePath,
              serializeMarkdownBlocks(parsedParentBlocks),
              'utf-8'
            );
            updatedParentBlocks = parsedParentBlocks;
          }
        }
      } catch {
        // Parent markdown file not on disk
      }

      await this.saveState(
        state,
        updatedParentBlocks ? { [parentDocId]: updatedParentBlocks } : undefined
      );
    }

    return this.loadDocument(existingDoc.id, { recordOpen: true });
  }

  async branchPrerequisiteDocument(
    parentDocId: string,
    topic: string,
    seedResult: SeedResult
  ): Promise<LoadedDocument> {
    const state = await this.loadState();
    if (state.pendingEdits.some((e) => e.docId === parentDocId)) {
      throw new Error('Resolve pending suggested edits first');
    }

    const parentLoaded = await this.loadDocument(parentDocId, {
      recordOpen: false,
    });
    if (!parentLoaded.document || parentLoaded.blocks.length === 0) {
      throw new Error(`Document not found: ${parentDocId}`);
    }

    const targetBlock =
      parentLoaded.blocks.find((b) => b.id === 'blk_00') ??
      parentLoaded.blocks[0];

    const branched = await this.branchDocumentFromChat(
      parentDocId,
      targetBlock.id,
      seedResult
    );

    const cleanTopic = topic.trim();
    if (cleanTopic && branched.document) {
      const updatedState = await this.loadState();
      const parentNode = updatedState.documents[parentDocId];
      if (parentNode) {
        parentNode.prerequisiteDocIds = {
          ...(parentNode.prerequisiteDocIds ?? {}),
          [cleanTopic]: branched.document.id,
        };
      }
      updatedState.topicDocIds = {
        ...(updatedState.topicDocIds ?? {}),
        [cleanTopic]: branched.document.id,
      };
      await this.saveState(updatedState);
      return {
        ...branched,
        documents: updatedState.documents,
      };
    }

    return branched;
  }

  async acceptPendingEdit(editId: string): Promise<LoadedDocument> {
    const state = await this.loadState();
    const editIndex = state.pendingEdits.findIndex((e) => e.id === editId);
    if (editIndex === -1) {
      throw new Error(`Pending edit not found: ${editId}`);
    }

    const edit = state.pendingEdits[editIndex];
    const loaded = await this.loadDocument(edit.docId, { recordOpen: false });
    if (!loaded.document) {
      throw new Error(`Document not found: ${edit.docId}`);
    }

    const blockIndex = loaded.blocks.findIndex((b) => b.id === edit.blockId);
    if (blockIndex === -1) {
      throw new Error(`Block not found: ${edit.blockId}`);
    }

    const updatedBlocks = [...loaded.blocks];
    updatedBlocks[blockIndex] = {
      id: edit.blockId,
      markdown: edit.proposedMarkdown.trim(),
      ...(loaded.blocks[blockIndex].done ? { done: true } : {}),
    };

    state.pendingEdits.splice(editIndex, 1);
    state.documents[edit.docId] = loaded.document;

    await fs.mkdir(this.workspaceDir, { recursive: true });
    await fs.writeFile(
      path.join(this.workspaceDir, loaded.document.filename),
      serializeMarkdownBlocks(updatedBlocks),
      'utf-8'
    );
    await this.saveState(state, { [edit.docId]: updatedBlocks });

    const activeChat =
      state.activeChat && state.activeChat.docId === edit.docId
        ? state.activeChat
        : null;

    return {
      document: loaded.document,
      blocks: updatedBlocks,
      toc: extractToc(updatedBlocks),
      documents: state.documents,
      activeChat,
      pendingEdits: state.pendingEdits.filter((e) => e.docId === edit.docId),
      settings: this.resolveStateSettings(state),
    };
  }

  async rejectPendingEdit(editId: string): Promise<LoadedDocument> {
    const state = await this.loadState();
    const editIndex = state.pendingEdits.findIndex((e) => e.id === editId);
    if (editIndex === -1) {
      throw new Error(`Pending edit not found: ${editId}`);
    }

    const edit = state.pendingEdits[editIndex];
    state.pendingEdits.splice(editIndex, 1);
    await this.saveState(state);

    return this.loadDocument(edit.docId, { recordOpen: false });
  }

  async updateBlock(
    blockId: string,
    markdown: string,
    docId = 'index'
  ): Promise<LoadedDocument> {
    const loaded = await this.loadDocument(docId, { recordOpen: false });
    if (!loaded.document) {
      throw new Error(`Document not found: ${docId}`);
    }

    const index = loaded.blocks.findIndex((b) => b.id === blockId);
    if (index === -1) {
      throw new Error(`Block not found: ${blockId}`);
    }

    const updatedBlocks = [...loaded.blocks];
    updatedBlocks[index] = {
      id: blockId,
      markdown: markdown.trim(),
      ...(loaded.blocks[index].done ? { done: true } : {}),
    };

    return this.saveDocument(loaded.document.title, updatedBlocks, {
      id: loaded.document.id,
      shortTitle: loaded.document.shortTitle,
      filename: loaded.document.filename,
      parentId: loaded.document.parentId,
      parentBlockId: loaded.document.parentBlockId,
    });
  }

  async setBlockDone(
    blockId: string,
    done: boolean,
    docId = 'index'
  ): Promise<LoadedDocument> {
    const loaded = await this.loadDocument(docId, { recordOpen: false });
    if (!loaded.document) {
      throw new Error(`Document not found: ${docId}`);
    }

    const index = loaded.blocks.findIndex((b) => b.id === blockId);
    if (index === -1) {
      throw new Error(`Block not found: ${blockId}`);
    }

    const updatedBlocks = [...loaded.blocks];
    const current = updatedBlocks[index];
    if (done) {
      updatedBlocks[index] = {
        id: current.id,
        markdown: current.markdown,
        done: true,
      };
    } else {
      updatedBlocks[index] = {
        id: current.id,
        markdown: current.markdown,
      };
    }

    return this.saveDocument(loaded.document.title, updatedBlocks, {
      id: loaded.document.id,
      shortTitle: loaded.document.shortTitle,
      filename: loaded.document.filename,
      parentId: loaded.document.parentId,
      parentBlockId: loaded.document.parentBlockId,
      prerequisites: loaded.document.prerequisites,
      prerequisiteDocIds: loaded.document.prerequisiteDocIds,
    });
  }

  async splitBlock(
    blockId: string,
    options?: { offset?: number; docId?: string }
  ): Promise<LoadedDocument> {
    const docId = options?.docId ?? 'index';
    const loaded = await this.loadDocument(docId, { recordOpen: false });
    if (!loaded.document) {
      throw new Error(`Document not found: ${docId}`);
    }

    const index = loaded.blocks.findIndex((b) => b.id === blockId);
    if (index === -1) {
      throw new Error(`Block not found: ${blockId}`);
    }

    const target = loaded.blocks[index];
    const [firstMarkdown, secondMarkdown] = splitMarkdownContent(
      target.markdown,
      options?.offset
    );
    const newBlockId = this.nextAvailableBlockId(loaded.blocks);

    const updatedBlocks = [
      ...loaded.blocks.slice(0, index),
      { id: target.id, markdown: firstMarkdown },
      { id: newBlockId, markdown: secondMarkdown },
      ...loaded.blocks.slice(index + 1),
    ];

    return this.saveDocument(loaded.document.title, updatedBlocks, {
      id: loaded.document.id,
      shortTitle: loaded.document.shortTitle,
      filename: loaded.document.filename,
      parentId: loaded.document.parentId,
      parentBlockId: loaded.document.parentBlockId,
    });
  }

  async mergeBlockWithNext(
    blockId: string,
    docId = 'index'
  ): Promise<LoadedDocument> {
    const loaded = await this.loadDocument(docId, { recordOpen: false });
    if (!loaded.document) {
      throw new Error(`Document not found: ${docId}`);
    }

    const index = loaded.blocks.findIndex((b) => b.id === blockId);
    if (index === -1) {
      throw new Error(`Block not found: ${blockId}`);
    }
    if (index >= loaded.blocks.length - 1) {
      throw new Error(`Cannot merge last block: ${blockId}`);
    }

    const current = loaded.blocks[index];
    const next = loaded.blocks[index + 1];
    const mergedBlock: ConceptBlock = {
      id: current.id,
      markdown: `${current.markdown.trim()}\n\n${next.markdown.trim()}`,
    };

    const updatedBlocks = [
      ...loaded.blocks.slice(0, index),
      mergedBlock,
      ...loaded.blocks.slice(index + 2),
    ];

    return this.saveDocument(loaded.document.title, updatedBlocks, {
      id: loaded.document.id,
      shortTitle: loaded.document.shortTitle,
      filename: loaded.document.filename,
      parentId: loaded.document.parentId,
      parentBlockId: loaded.document.parentBlockId,
    });
  }

  async deleteBlock(
    blockId: string,
    docId = 'index'
  ): Promise<LoadedDocument> {
    const loaded = await this.loadDocument(docId, { recordOpen: false });
    if (!loaded.document) {
      throw new Error(`Document not found: ${docId}`);
    }

    const index = loaded.blocks.findIndex((b) => b.id === blockId);
    if (index === -1) {
      throw new Error(`Block not found: ${blockId}`);
    }

    const updatedBlocks = loaded.blocks.filter((b) => b.id !== blockId);

    return this.saveDocument(loaded.document.title, updatedBlocks, {
      id: loaded.document.id,
      shortTitle: loaded.document.shortTitle,
      filename: loaded.document.filename,
      parentId: loaded.document.parentId,
      parentBlockId: loaded.document.parentBlockId,
    });
  }

  async deleteDocument(requestedDocId: string): Promise<LoadedDocument> {
    const state = await this.loadState();
    const resolvedId = state.documents[requestedDocId]
      ? requestedDocId
      : await this.resolveDocId(requestedDocId);
    const targetNode = state.documents[resolvedId];
    if (!targetNode) {
      throw new Error(`Document not found: ${requestedDocId}`);
    }

    const toDelete = new Set<string>();
    const collectDescendants = (id: string) => {
      if (toDelete.has(id)) return;
      toDelete.add(id);
      const node = state.documents[id];
      if (node) {
        for (const childId of node.childDocIds) {
          collectDescendants(childId);
        }
      }
    };
    collectDescendants(resolvedId);

    // If deleting a child document whose parent remains, strip any deep-dive link to it from parent markdown
    if (
      targetNode.parentId &&
      !toDelete.has(targetNode.parentId) &&
      state.documents[targetNode.parentId]
    ) {
      const parentNode = state.documents[targetNode.parentId];
      const parentPath = path.join(this.workspaceDir, parentNode.filename);
      try {
        const parentRaw = await fs.readFile(parentPath, 'utf-8');
        const escapedFilename = targetNode.filename.replace(
          /[.*+?^${}()|[\]\\]/g,
          '\\$&'
        );
        const linkRegex = new RegExp(
          `\\n*\\[→\\s*Deep dive:[^\\]]*\\]\\(${escapedFilename}\\)`,
          'g'
        );
        const cleanedRaw = parentRaw.replace(linkRegex, '');
        if (cleanedRaw !== parentRaw) {
          await fs.writeFile(parentPath, cleanedRaw, 'utf-8');
        }
      } catch {
        // Ignore if parent file cannot be read
      }
    }

    for (const id of toDelete) {
      const node = state.documents[id];
      const filename = node?.filename ?? `${id}.md`;
      try {
        await fs.unlink(path.join(this.workspaceDir, filename));
      } catch {
        // Ignore if file already removed
      }
      try {
        await fs.rm(
          path.join(this.workspaceDir, '.folio', 'attachments', id),
          { recursive: true, force: true }
        );
      } catch {
        // Ignore if attachment directory does not exist
      }
      delete state.documents[id];
    }

    for (const doc of Object.values(state.documents)) {
      doc.childDocIds = doc.childDocIds.filter((cid) => !toDelete.has(cid));
      if (doc.prerequisiteDocIds) {
        const nextPrereqIds = Object.fromEntries(
          Object.entries(doc.prerequisiteDocIds).filter(
            ([, targetId]) => !toDelete.has(targetId)
          )
        );
        if (Object.keys(nextPrereqIds).length > 0) {
          doc.prerequisiteDocIds = nextPrereqIds;
        } else {
          delete doc.prerequisiteDocIds;
        }
      }
    }

    if (state.topicDocIds) {
      state.topicDocIds = Object.fromEntries(
        Object.entries(state.topicDocIds).filter(
          ([, targetId]) => !toDelete.has(targetId)
        )
      );
    }

    state.pendingEdits = state.pendingEdits.filter(
      (edit) => !toDelete.has(edit.docId)
    );
    if (state.activeChat && toDelete.has(state.activeChat.docId)) {
      state.activeChat = null;
    }

    if (
      !state.activeDocId ||
      toDelete.has(state.activeDocId) ||
      !state.documents[state.activeDocId]
    ) {
      if (targetNode.parentId && state.documents[targetNode.parentId]) {
        state.activeDocId = targetNode.parentId;
      } else {
        const sortedRoots = sortDocumentsByRecentlyOpened(
          Object.values(state.documents).filter((d) => d.parentId === null),
          state.documents
        );
        const firstAny = Object.keys(state.documents)[0];
        state.activeDocId = sortedRoots[0]?.id ?? firstAny;
      }
    }

    await this.saveState(state, {});

    if (state.activeDocId && state.documents[state.activeDocId]) {
      return this.loadDocument(state.activeDocId, { recordOpen: true });
    }

    return {
      document: null,
      blocks: [],
      toc: [],
      documents: state.documents,
      activeChat: null,
      pendingEdits: [],
      settings: this.resolveStateSettings(state),
    };
  }
}
