// @vitest-environment jsdom
import React from 'react';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App.js';
import type { ConceptBlock, DocumentNode } from '../../shared/schema.js';

describe('Sub-Document Branching, SubDocLinkCard, SidebarTree & Breadcrumb Navigation UI', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    cleanup();
    globalThis.fetch = originalFetch;
  });

  it('branches active cell chat via Branch Doc button into child document and renders SubDocLinkCard on parent block', async () => {
    let documentsState: Record<string, DocumentNode> = {
      index: {
        id: 'index',
        title: 'Hamiltonian Mechanics',
        filename: 'index.md',
        parentId: null,
        parentBlockId: null,
        childDocIds: [],
      },
    };

    let blocksByDoc: Record<string, ConceptBlock[]> = {
      index: [
        {
          id: 'blk_01',
          markdown: '## 1. Phase Space\n\nCoordinates $(q, p)$ define the system state.',
        },
        {
          id: 'blk_02',
          markdown: '## 2. Legendre Transform\n\nMaps velocities to canonical momenta.',
        },
      ],
    };

    let activeChatState: {
      docId: string;
      blockId: string;
      modelId: string;
      messages: Array<{ role: 'user' | 'assistant'; content: string }>;
    } | null = null;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();

      if (url.includes('/api/doc') && (!init?.method || init.method === 'GET')) {
        const parsed = new URL(url, 'http://localhost');
        const docId = parsed.searchParams.get('id') ?? 'index';
        const doc = documentsState[docId] ?? null;
        const blocks = blocksByDoc[docId] ?? [];
        return new Response(
          JSON.stringify({
            document: doc,
            documents: documentsState,
            blocks,
            toc: blocks.map((b) => ({
              level: 2,
              text: b.markdown.split('\n')[0].replace(/^##\s*/, ''),
              blockId: b.id,
            })),
            activeChat: activeChatState,
            pendingEdits: [],
            modelId: 'anthropic:claude-opus-4-6',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (url.endsWith('/api/blocks/blk_02/chat') && init?.method === 'POST') {
        const body = JSON.parse(String(init.body));
        activeChatState = {
          docId: 'index',
          blockId: 'blk_02',
          modelId: 'anthropic:claude-opus-4-6',
          messages: [
            { role: 'user', content: body.message },
            {
              role: 'assistant',
              content: 'Generating functions produce canonical transformations.',
            },
          ],
        };
        return new Response(
          JSON.stringify({ activeChat: activeChatState }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (url.endsWith('/api/blocks/blk_02/branch') && init?.method === 'POST') {
        const childDoc: DocumentNode = {
          id: 'canonical-transformations',
          title: 'Canonical Transformations',
          filename: 'canonical-transformations.md',
          parentId: 'index',
          parentBlockId: 'blk_02',
          childDocIds: [],
        };

        documentsState = {
          index: {
            ...documentsState.index,
            childDocIds: ['canonical-transformations'],
          },
          'canonical-transformations': childDoc,
        };

        blocksByDoc.index = [
          blocksByDoc.index[0],
          {
            id: 'blk_02',
            markdown:
              '## 2. Legendre Transform\n\nMaps velocities to canonical momenta.\n\n[→ Deep dive: Canonical Transformations](canonical-transformations.md)',
          },
        ];

        const childBlocks: ConceptBlock[] = [
          {
            id: 'blk_00',
            markdown: '## 0. Overview\n\nDeep dive into canonical transformations.',
          },
          {
            id: 'blk_01',
            markdown: '## 1. Generating Functions\n\nType $F_1(q, Q)$ transformations.',
          },
        ];
        blocksByDoc['canonical-transformations'] = childBlocks;
        activeChatState = null;

        return new Response(
          JSON.stringify({
            document: childDoc,
            documents: documentsState,
            blocks: childBlocks,
            toc: [
              { level: 2, text: '0. Overview', blockId: 'blk_00' },
              { level: 2, text: '1. Generating Functions', blockId: 'blk_01' },
            ],
            activeChat: null,
            pendingEdits: [],
            modelId: 'anthropic:claude-opus-4-6',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      return new Response('Not Found', { status: 404 });
    });

    globalThis.fetch = fetchMock as typeof globalThis.fetch;

    const user = userEvent.setup();
    render(<App />);

    expect(
      await screen.findByRole('heading', { name: '2. Legendre Transform' })
    ).toBeInTheDocument();

    const block2Card = screen.getByTestId('concept-block-blk_02');

    // Open chat on blk_02
    await user.click(within(block2Card).getByRole('button', { name: 'Ask cell blk_02' }));

    const drawer = within(block2Card).getByTestId('inline-chat-drawer-blk_02');
    const branchBtnBefore = within(drawer).getByRole('button', {
      name: 'Branch chat from blk_02 into sub-document',
    });
    expect(branchBtnBefore).toBeDisabled();

    // Send a message
    const chatInput = within(drawer).getByPlaceholderText(/ask a question about this cell/i);
    await user.type(chatInput, 'How do canonical transformations work?');
    await user.click(within(drawer).getByRole('button', { name: /send/i }));

    await waitFor(() => {
      expect(
        within(drawer).getByText(/Generating functions produce canonical transformations/i)
      ).toBeInTheDocument();
    });

    // AC-1: Branch Doc button is enabled and clicking it branches into the child document
    const branchBtn = within(drawer).getByRole('button', {
      name: 'Branch chat from blk_02 into sub-document',
    });
    expect(branchBtn).toBeEnabled();
    await user.click(branchBtn);

    // Wait for child document to load in the Workbench
    expect(
      await screen.findByRole('heading', { name: 'Canonical Transformations' })
    ).toBeInTheDocument();
    expect(
      screen.getByRole('heading', { name: '1. Generating Functions' })
    ).toBeInTheDocument();

    // Drawer is closed
    expect(
      screen.queryByTestId('inline-chat-drawer-blk_02')
    ).not.toBeInTheDocument();

    // Breadcrumb shows ancestor Hamiltonian Mechanics -> Canonical Transformations
    const breadcrumbs = screen.getByTestId('document-breadcrumbs');
    const parentCrumbBtn = within(breadcrumbs).getByRole('button', {
      name: 'Hamiltonian Mechanics',
    });
    expect(parentCrumbBtn).toBeInTheDocument();
    expect(within(breadcrumbs).getByText('Canonical Transformations')).toBeInTheDocument();

    // AC-2: Click parent breadcrumb to return to root document and verify SubDocLinkCard on blk_02
    await user.click(parentCrumbBtn);

    expect(
      await screen.findByRole('heading', { name: 'Hamiltonian Mechanics' })
    ).toBeInTheDocument();

    const updatedBlock2Card = screen.getByTestId('concept-block-blk_02');
    const subDocCard = within(updatedBlock2Card).getByTestId(
      'subdoc-link-card-canonical-transformations'
    );
    expect(subDocCard).toBeInTheDocument();
    expect(subDocCard).toHaveTextContent('→ Deep dive: Canonical Transformations');
  });

  it('navigates between root and child documents via breadcrumbs, SidebarTree nodes, and SubDocLinkCard', async () => {
    const documentsState: Record<string, DocumentNode> = {
      index: {
        id: 'index',
        title: 'Hamiltonian Mechanics',
        filename: 'index.md',
        parentId: null,
        parentBlockId: null,
        childDocIds: ['canonical-transformations'],
      },
      'canonical-transformations': {
        id: 'canonical-transformations',
        title: 'Canonical Transformations',
        filename: 'canonical-transformations.md',
        parentId: 'index',
        parentBlockId: 'blk_02',
        childDocIds: [],
      },
    };

    const blocksByDoc: Record<string, ConceptBlock[]> = {
      index: [
        {
          id: 'blk_01',
          markdown: '## 1. Phase Space\n\nCoordinates $(q, p)$ define the system state.',
        },
        {
          id: 'blk_02',
          markdown:
            '## 2. Legendre Transform\n\nMaps velocities to canonical momenta.\n\n[→ Deep dive: Canonical Transformations](canonical-transformations.md)',
        },
      ],
      'canonical-transformations': [
        {
          id: 'blk_00',
          markdown: '## 0. Overview\n\nDeep dive into canonical transformations.',
        },
        {
          id: 'blk_01',
          markdown: '## 1. Generating Functions\n\nType $F_1(q, Q)$ transformations.',
        },
      ],
    };

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();

      if (url.includes('/api/doc') && (!init?.method || init.method === 'GET')) {
        const parsed = new URL(url, 'http://localhost');
        const docId = parsed.searchParams.get('id') ?? 'index';
        const doc = documentsState[docId] ?? null;
        const blocks = blocksByDoc[docId] ?? [];
        return new Response(
          JSON.stringify({
            document: doc,
            documents: documentsState,
            blocks,
            toc: blocks.map((b) => ({
              level: 2,
              text: b.markdown.split('\n')[0].replace(/^##\s*/, ''),
              blockId: b.id,
            })),
            activeChat: null,
            pendingEdits: [],
            modelId: 'anthropic:claude-opus-4-6',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      return new Response('Not Found', { status: 404 });
    });

    globalThis.fetch = fetchMock as typeof globalThis.fetch;

    const user = userEvent.setup();
    render(<App />);

    expect(
      await screen.findByRole('heading', { name: 'Hamiltonian Mechanics' })
    ).toBeInTheDocument();

    // AC-3: Click SubDocLinkCard on blk_02 to navigate to child document
    const block2Card = screen.getByTestId('concept-block-blk_02');
    const subDocCard = within(block2Card).getByTestId(
      'subdoc-link-card-canonical-transformations'
    );
    expect(subDocCard).toHaveAttribute(
      'aria-label',
      'Open sub-document Canonical Transformations'
    );

    // Ensure raw markdown link is not duplicated in prose while SubDocLinkCard is rendered
    const deepDiveMatches = within(block2Card).getAllByText(
      /→ Deep dive: Canonical Transformations/i
    );
    expect(deepDiveMatches).toHaveLength(1);

    await user.click(subDocCard);

    expect(
      await screen.findByRole('heading', { name: 'Canonical Transformations' })
    ).toBeInTheDocument();

    // AC-2: Navigate back to root via SidebarTree node
    const sidebar = screen.getByRole('navigation', { name: 'Notebook Sidebar' });
    const rootTreeBtn = within(sidebar).getByRole('button', {
      name: 'Open document Hamiltonian Mechanics',
    });
    await user.click(rootTreeBtn);

    expect(
      await screen.findByRole('heading', { name: 'Hamiltonian Mechanics' })
    ).toBeInTheDocument();

    // AC-3: Navigate to child via SidebarTree node
    const childTreeBtn = within(sidebar).getByRole('button', {
      name: 'Open document Canonical Transformations',
    });
    await user.click(childTreeBtn);

    expect(
      await screen.findByRole('heading', { name: 'Canonical Transformations' })
    ).toBeInTheDocument();
  });

  it('renders concise navigation names in SidebarTree and breadcrumbs while keeping full title in h1', async () => {
    const user = userEvent.setup();

    const documentsState: Record<string, DocumentNode> = {
      'general-relativity': {
        id: 'general-relativity',
        title: 'General Relativity: Gravitation as Spacetime Geometry',
        filename: 'general-relativity.md',
        parentId: null,
        parentBlockId: null,
        childDocIds: ['spacetime-geometry-and-four-vectors'],
      },
      'spacetime-geometry-and-four-vectors': {
        id: 'spacetime-geometry-and-four-vectors',
        title: 'Spacetime Geometry and Four-Vectors in Special Relativity',
        filename: 'spacetime-geometry-and-four-vectors.md',
        parentId: 'general-relativity',
        parentBlockId: 'blk_00',
        childDocIds: [],
      },
    };

    const blocksByDoc: Record<string, ConceptBlock[]> = {
      'general-relativity': [
        {
          id: 'blk_00',
          markdown: '## 0. Prerequisites & Notation\n\nPrereqs.',
        },
      ],
      'spacetime-geometry-and-four-vectors': [
        {
          id: 'blk_00',
          markdown: '## 0. Prerequisites & Notation\n\nPrereqs for four-vectors.',
        },
      ],
    };

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.startsWith('/api/doc') && (!init?.method || init.method === 'GET')) {
        const urlObj = new URL(url, 'http://localhost');
        const docId = urlObj.searchParams.get('id') || 'general-relativity';
        const doc = documentsState[docId] || documentsState['general-relativity'];
        return new Response(
          JSON.stringify({
            document: doc,
            documents: documentsState,
            blocks: blocksByDoc[doc.id] || [],
            toc: [{ level: 2, text: '0. Prerequisites & Notation', blockId: 'blk_00' }],
            modelId: 'anthropic:claude-opus-4-6',
            settings: {
              modelId: 'anthropic:claude-opus-4-6',
              reasoningEffort: 'high',
              activeProfileId: 'intuitive-physical',
            },
            workspaceDir: '/tmp/workspace-relativity',
            workspaces: ['/tmp/workspace-relativity'],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({}), { status: 404 });
    });

    vi.stubGlobal('fetch', fetchMock);

    render(<App />);

    // 1. Root document page heading has the full title
    expect(
      await screen.findByRole('heading', {
        name: 'General Relativity: Gravitation as Spacetime Geometry',
      })
    ).toBeInTheDocument();

    // 2. Sidebar tree displays concise navigation names (dropping text after colon and "in Special Relativity")
    const sidebar = screen.getByRole('navigation', { name: 'Notebook Sidebar' });
    const rootNavBtn = within(sidebar).getByRole('button', {
      name: 'Open document General Relativity',
    });
    expect(rootNavBtn).toHaveTextContent('General Relativity');
    expect(rootNavBtn).toHaveAttribute(
      'title',
      'General Relativity: Gravitation as Spacetime Geometry'
    );

    const childNavBtn = within(sidebar).getByRole('button', {
      name: 'Open document Spacetime Geometry and Four-Vectors',
    });
    expect(childNavBtn).toHaveTextContent('↳ Spacetime Geometry and Four-Vectors');
    expect(childNavBtn).toHaveAttribute(
      'title',
      'Spacetime Geometry and Four-Vectors in Special Relativity'
    );

    // 3. Click child nav button to navigate
    await user.click(childNavBtn);

    // Page heading has the child document's full title
    expect(
      await screen.findByRole('heading', {
        name: 'Spacetime Geometry and Four-Vectors in Special Relativity',
      })
    ).toBeInTheDocument();

    // Breadcrumbs show concise titles
    const breadcrumbs = screen.getByTestId('document-breadcrumbs');
    expect(
      within(breadcrumbs).getByRole('button', { name: 'General Relativity' })
    ).toBeInTheDocument();
    expect(
      within(breadcrumbs).getByText('Spacetime Geometry and Four-Vectors')
    ).toBeInTheDocument();
  });

  it('collapses all expanded document branches in SidebarTree when Collapse all is clicked', async () => {
    const user = userEvent.setup();

    const documentsState: Record<string, DocumentNode> = {
      'general-relativity': {
        id: 'general-relativity',
        title: 'General Relativity',
        filename: 'general-relativity.md',
        parentId: null,
        parentBlockId: null,
        childDocIds: ['four-vectors'],
      },
      'four-vectors': {
        id: 'four-vectors',
        title: 'Four-Vectors',
        filename: 'four-vectors.md',
        parentId: 'general-relativity',
        parentBlockId: 'blk_00',
        childDocIds: ['minkowski-metric'],
      },
      'minkowski-metric': {
        id: 'minkowski-metric',
        title: 'Minkowski Metric',
        filename: 'minkowski-metric.md',
        parentId: 'four-vectors',
        parentBlockId: 'blk_00',
        childDocIds: [],
      },
      'quantum-mechanics': {
        id: 'quantum-mechanics',
        title: 'Quantum Mechanics',
        filename: 'quantum-mechanics.md',
        parentId: null,
        parentBlockId: null,
        childDocIds: ['hilbert-spaces'],
      },
      'hilbert-spaces': {
        id: 'hilbert-spaces',
        title: 'Hilbert Spaces',
        filename: 'hilbert-spaces.md',
        parentId: 'quantum-mechanics',
        parentBlockId: 'blk_00',
        childDocIds: [],
      },
    };

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.startsWith('/api/doc') && (!init?.method || init.method === 'GET')) {
        return new Response(
          JSON.stringify({
            document: documentsState['general-relativity'],
            documents: documentsState,
            blocks: [
              {
                id: 'blk_00',
                markdown: '## 0. Prerequisites & Notation\n\nPrereqs.',
              },
            ],
            toc: [{ level: 2, text: '0. Prerequisites & Notation', blockId: 'blk_00' }],
            modelId: 'anthropic:claude-opus-4-6',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({}), { status: 404 });
    });

    vi.stubGlobal('fetch', fetchMock);

    render(<App />);

    expect(
      await screen.findByRole('heading', { name: 'General Relativity' })
    ).toBeInTheDocument();

    const sidebar = screen.getByRole('navigation', { name: 'Notebook Sidebar' });

    // Initially, child and grandchild documents across both root branches are visible
    expect(
      within(sidebar).getByRole('button', { name: 'Open document Four-Vectors' })
    ).toBeInTheDocument();
    expect(
      within(sidebar).getByRole('button', { name: 'Open document Minkowski Metric' })
    ).toBeInTheDocument();
    expect(
      within(sidebar).getByRole('button', { name: 'Open document Hilbert Spaces' })
    ).toBeInTheDocument();

    // Click Collapse all in the Document Tree header
    const collapseAllBtn = within(sidebar).getByRole('button', {
      name: /collapse all/i,
    });
    await user.click(collapseAllBtn);

    // All child and grandchild document nodes are now hidden, while root documents remain visible
    expect(
      within(sidebar).getByRole('button', { name: 'Open document General Relativity' })
    ).toBeInTheDocument();
    expect(
      within(sidebar).getByRole('button', { name: 'Open document Quantum Mechanics' })
    ).toBeInTheDocument();
    expect(
      within(sidebar).queryByRole('button', { name: 'Open document Four-Vectors' })
    ).not.toBeInTheDocument();
    expect(
      within(sidebar).queryByRole('button', { name: 'Open document Minkowski Metric' })
    ).not.toBeInTheDocument();
    expect(
      within(sidebar).queryByRole('button', { name: 'Open document Hilbert Spaces' })
    ).not.toBeInTheDocument();
  });

  it('sorts root and child documents in SidebarTree by recently opened and updates order when opening documents', async () => {
    const user = userEvent.setup();
    let tick = Date.parse('2026-12-12T10:10:00.000Z');

    let documentsState: Record<string, DocumentNode> = {
      'alpha-notes': {
        id: 'alpha-notes',
        title: 'Alpha Notes',
        filename: 'alpha-notes.md',
        parentId: null,
        parentBlockId: null,
        childDocIds: ['alpha-old-child', 'alpha-recent-child'],
        lastOpenedAt: '2026-12-12T10:00:00.000Z',
      },
      'alpha-old-child': {
        id: 'alpha-old-child',
        title: 'Alpha Old Child',
        filename: 'alpha-old-child.md',
        parentId: 'alpha-notes',
        parentBlockId: 'blk_01',
        childDocIds: [],
        lastOpenedAt: '2026-12-12T09:50:00.000Z',
      },
      'alpha-recent-child': {
        id: 'alpha-recent-child',
        title: 'Alpha Recent Child',
        filename: 'alpha-recent-child.md',
        parentId: 'alpha-notes',
        parentBlockId: 'blk_01',
        childDocIds: [],
        lastOpenedAt: '2026-12-12T10:02:00.000Z',
      },
      'beta-notes': {
        id: 'beta-notes',
        title: 'Beta Notes',
        filename: 'beta-notes.md',
        parentId: null,
        parentBlockId: null,
        childDocIds: ['beta-child'],
        lastOpenedAt: '2026-12-12T10:05:00.000Z',
      },
      'beta-child': {
        id: 'beta-child',
        title: 'Beta Child',
        filename: 'beta-child.md',
        parentId: 'beta-notes',
        parentBlockId: 'blk_01',
        childDocIds: [],
      },
      'unopened-notes': {
        id: 'unopened-notes',
        title: 'Unopened Notes',
        filename: 'unopened-notes.md',
        parentId: null,
        parentBlockId: null,
        childDocIds: [],
      },
    };

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.startsWith('/api/doc') && (!init?.method || init.method === 'GET')) {
        const parsed = new URL(url, 'http://localhost');
        const requestedId = parsed.searchParams.get('id');
        const docId = requestedId ?? 'beta-notes';
        if (requestedId && documentsState[docId]) {
          tick += 1000;
          documentsState = {
            ...documentsState,
            [docId]: {
              ...documentsState[docId],
              lastOpenedAt: new Date(tick).toISOString(),
            },
          };
        }
        const doc = documentsState[docId];
        return new Response(
          JSON.stringify({
            document: doc,
            documents: documentsState,
            blocks: [{ id: 'blk_01', markdown: `## 1. ${doc.title}\n\nBody.` }],
            toc: [{ level: 2, text: `1. ${doc.title}`, blockId: 'blk_01' }],
            modelId: 'google:gemini-4-neon',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({}), { status: 404 });
    });

    vi.stubGlobal('fetch', fetchMock);

    render(<App />);

    expect(
      await screen.findByRole('heading', { name: 'Beta Notes' })
    ).toBeInTheDocument();

    const getNavOrder = () => {
      const sidebar = screen.getByRole('navigation', { name: 'Notebook Sidebar' });
      return within(sidebar)
        .getAllByRole('button', { name: /^Open document / })
        .map((btn) => btn.getAttribute('aria-label')?.replace(/^Open document /, ''));
    };

    // Initial order: Beta Notes (10:05) -> Beta Child, Alpha Notes (subtree 10:02) -> Alpha Recent Child (10:02) -> Alpha Old Child (09:50), Unopened Notes
    expect(getNavOrder()).toEqual([
      'Beta Notes',
      'Beta Child',
      'Alpha Notes',
      'Alpha Recent Child',
      'Alpha Old Child',
      'Unopened Notes',
    ]);

    // Opening Alpha Old Child bubbles Alpha Notes to top and puts Alpha Old Child ahead of Alpha Recent Child
    const sidebar = screen.getByRole('navigation', { name: 'Notebook Sidebar' });
    await user.click(
      within(sidebar).getByRole('button', { name: 'Open document Alpha Old Child' })
    );

    expect(
      await screen.findByRole('heading', { name: 'Alpha Old Child' })
    ).toBeInTheDocument();

    expect(getNavOrder()).toEqual([
      'Alpha Notes',
      'Alpha Old Child',
      'Alpha Recent Child',
      'Beta Notes',
      'Beta Child',
      'Unopened Notes',
    ]);

    // Opening previously unopened root moves it to the very top
    await user.click(
      within(sidebar).getByRole('button', { name: 'Open document Unopened Notes' })
    );

    expect(
      await screen.findByRole('heading', { name: 'Unopened Notes' })
    ).toBeInTheDocument();

    expect(getNavOrder()).toEqual([
      'Unopened Notes',
      'Alpha Notes',
      'Alpha Old Child',
      'Alpha Recent Child',
      'Beta Notes',
      'Beta Child',
    ]);
  });
});
