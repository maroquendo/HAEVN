// @vitest-environment jsdom
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Family, User } from '../types';
import { hydrateFamilyTree, serializeFamilyTree } from '../utils/familyTree';

const mocks = vi.hoisted(() => ({ save: vi.fn() }));
vi.mock('../services/dataRepository', () => ({ updateFamilyConfiguration: mocks.save }));
vi.mock('@xyflow/react', async importOriginal => {
  const actual = await importOriginal<typeof import('@xyflow/react')>();
  return {
    ...actual,
    Handle: (props: any) => <span aria-label={props['aria-label']} data-connectable={String(props.isConnectable)} />,
    Controls: () => null,
    Background: () => null,
    ReactFlow: (props: any) => <div>
      {props.nodes.map((node: any) => {
        const Node = props.nodeTypes[node.type];
        return <div key={node.id} data-testid={`node-${node.id}`}>
          <Node {...node} isConnectable={props.nodesConnectable} />
          <button onClick={() => props.onNodeClick({}, node)}>Open {node.data.label}</button>
        </div>;
      })}
      <button onClick={() => props.onConnect({ source: 'owner', target: 'child', sourceHandle: null, targetHandle: null })}>Connect two members</button>
      <button onClick={() => props.onNodesChange([{ type: 'remove', id: 'child' }])}>Delete selected member with keyboard</button>
      {props.edges.map((edge: any) => <button key={edge.id} onClick={() => props.onEdgesChange?.([{ type: 'select', id: edge.id, selected: true }])}>Select connection {edge.id}</button>)}
    </div>,
  };
});

import FamilyTreeView from '../components/FamilyTreeView';

const owner: User = { id: 'owner', name: 'Parent', avatarUrl: '/parent.png', role: 'parent', status: 'active' };
const child: User = { id: 'child', name: 'Avery', avatarUrl: '/avery.png', role: 'child', status: 'active' };
const family: Family = { id: 'family', name: 'Test', avatarUrl: '/family.png', ownerId: owner.id, members: [owner, child] };

afterEach(cleanup);
beforeEach(() => { mocks.save.mockReset().mockResolvedValue(undefined); });

describe('family tree persistence and membership', () => {
  it('reopens saved layouts with custom nodes and current identities while removing departed members and their connections', () => {
    const graph = hydrateFamilyTree({ ...family, members: [owner, { ...child, name: 'Avery renamed', suspended: true }], treeGraph: {
      nodes: [
        { id: 'child', position: { x: 123, y: 456 }, data: { label: 'Old name', avatarUrl: '/old.png', role: 'parent' } },
        { id: 'removed', position: { x: 0, y: 0 }, data: { label: 'Removed', avatarUrl: '', role: 'child' } },
      ],
      edges: [{ id: 'kept', source: 'owner', target: 'child' }, { id: 'gone', source: 'owner', target: 'removed' }],
    } });
    expect(graph.nodes.map(node => node.id)).toEqual(['owner', 'child']);
    expect(graph.nodes.every(node => node.type === 'familyMember' && node.deletable === false)).toBe(true);
    expect(graph.nodes[1]).toMatchObject({ position: { x: 123, y: 456 }, data: { label: 'Avery renamed', avatarUrl: '/avery.png', role: 'child', suspended: true } });
    expect(graph.edges.map(edge => edge.id)).toEqual(['kept']);
  });

  it('does not persist ghost connections, duplicates, self links, or invalid positions', () => {
    const graph = hydrateFamilyTree(family);
    graph.nodes[1].position = { x: NaN, y: Infinity };
    graph.edges = [
      { id: 'valid', source: 'owner', target: 'child', label: 'Parent of' },
      { id: 'duplicate', source: 'owner', target: 'child' },
      { id: 'self', source: 'owner', target: 'owner' },
      { id: 'missing', source: 'owner', target: 'removed' },
    ];
    const saved = serializeFamilyTree(family, graph.nodes, graph.edges);
    expect(Number.isFinite(saved.nodes[1].position.x)).toBe(true);
    expect(saved.edges).toEqual([{ id: 'valid', source: 'owner', target: 'child', label: 'Parent of' }]);
    expect(hydrateFamilyTree({ ...family, treeGraph: saved }).nodes[1].type).toBe('familyMember');
  });
});

describe('family tree touch editing and saving', () => {
  it('exposes connection handles, persists a connection, and ignores attempts to delete actual members', async () => {
    render(<FamilyTreeView family={family} currentUser={owner} onClose={vi.fn()} onSelectMember={vi.fn()} />);
    expect(screen.getByLabelText('Connect from Parent').getAttribute('data-connectable')).toBe('false');
    fireEvent.click(screen.getByRole('button', { name: 'Edit Tree' }));
    expect(screen.getByLabelText('Connect from Parent').getAttribute('data-connectable')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'Connect two members' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete selected member with keyboard' }));
    expect(screen.getByTestId('node-child')).toBeDefined();
    fireEvent.click(screen.getByRole('button', { name: 'Save Layout' }));
    await waitFor(() => expect(mocks.save).toHaveBeenCalledOnce());
    expect(mocks.save.mock.calls[0][1].treeGraph.edges).toEqual([expect.objectContaining({ source: 'owner', target: 'child' })]);
  });

  it('offers a touch button to remove a selected line without removing either member', async () => {
    const graph = serializeFamilyTree(family, hydrateFamilyTree(family).nodes, [{ id: 'link', source: 'owner', target: 'child' }]);
    render(<FamilyTreeView family={{ ...family, treeGraph: graph }} currentUser={owner} onClose={vi.fn()} onSelectMember={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Edit Tree' }));
    fireEvent.click(screen.getByRole('button', { name: 'Select connection link' }));
    fireEvent.click(screen.getByRole('button', { name: 'Remove connection' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save Layout' }));
    await waitFor(() => expect(mocks.save).toHaveBeenCalledOnce());
    expect(mocks.save.mock.calls[0][1].treeGraph.edges).toEqual([]);
    expect(mocks.save.mock.calls[0][1].treeGraph.nodes).toHaveLength(2);
  });

  it('prevents duplicate saves and keeps failed edits retryable', async () => {
    let reject!: (reason: Error) => void;
    mocks.save.mockReturnValueOnce(new Promise((_, fail) => { reject = fail; }));
    render(<FamilyTreeView family={family} currentUser={owner} onClose={vi.fn()} onSelectMember={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Edit Tree' }));
    fireEvent.click(screen.getByRole('button', { name: 'Connect two members' }));
    const save = screen.getByRole('button', { name: 'Save Layout' });
    act(() => {
      save.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      save.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(mocks.save).toHaveBeenCalledOnce();
    expect(screen.getByRole('button', { name: 'Close family tree' })).toHaveProperty('disabled', true);
    await act(async () => reject(new Error('Connection lost.')));
    expect(screen.getByRole('alert').textContent).toContain('Connection lost');
    fireEvent.click(screen.getByRole('button', { name: 'Save Layout' }));
    await screen.findByRole('button', { name: 'Edit Tree' });
    expect(mocks.save).toHaveBeenCalledTimes(2);
    expect(mocks.save.mock.calls[1][1].treeGraph.edges).toHaveLength(1);
  });
});
