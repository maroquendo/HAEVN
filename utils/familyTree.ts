import { MarkerType, type Edge, type Node } from '@xyflow/react';
import type { Family, TreeGraphData } from '../types';

export type FamilyTreeNodeData = {
  label: string;
  avatarUrl: string;
  role: string;
  relationship?: string;
  status?: string;
  suspended?: boolean;
};

export type FamilyTreeNode = Node<FamilyTreeNodeData, 'familyMember'>;

/** Saved graphs store layout only; live members remain the source of identity. */
export const hydrateFamilyTree = (
  family: Family,
  layout: {
    nodes: Array<Pick<TreeGraphData['nodes'][number], 'id' | 'position'>>;
    edges: Array<Pick<Edge, 'id' | 'source' | 'target' | 'label'>>;
  } | undefined = family.treeGraph,
): { nodes: FamilyTreeNode[]; edges: Edge[] } => {
  const savedNodes = new Map((layout?.nodes || []).map(node => [node.id, node]));
  const positionsByRole = { parent: 0, child: 0 };
  const nodes: FamilyTreeNode[] = family.members.map(member => {
    const column = positionsByRole[member.role]++;
    const savedPosition = savedNodes.get(member.id)?.position;
    const position = savedPosition && Number.isFinite(savedPosition.x) && Number.isFinite(savedPosition.y)
      ? { x: savedPosition.x, y: savedPosition.y }
      : { x: 80 + column * 190, y: member.role === 'parent' ? 80 : 300 };
    return {
      id: member.id,
      type: 'familyMember',
      position,
      deletable: false,
      ariaLabel: `${member.name}, ${member.relationship || member.role}`,
      data: {
        label: member.name,
        avatarUrl: member.avatarUrl,
        role: member.role,
        relationship: member.relationship,
        status: member.status,
        suspended: member.suspended,
      },
    };
  });
  const memberIds = new Set(nodes.map(node => node.id));
  const seenConnections = new Set<string>();
  const seenEdgeIds = new Set<string>();
  const edges: Edge[] = [];
  for (const edge of layout?.edges || []) {
    const connection = JSON.stringify([edge.source, edge.target]);
    if (!memberIds.has(edge.source) || !memberIds.has(edge.target) || edge.source === edge.target
      || seenConnections.has(connection) || seenEdgeIds.has(edge.id)) continue;
    seenConnections.add(connection);
    seenEdgeIds.add(edge.id);
    edges.push({
      id: edge.id,
      source: edge.source,
      target: edge.target,
      ...(typeof edge.label === 'string' ? { label: edge.label } : {}),
      type: 'smoothstep',
      markerEnd: { type: MarkerType.ArrowClosed },
    });
  }
  return { nodes, edges };
};

export const serializeFamilyTree = (family: Family, nodes: FamilyTreeNode[], edges: Edge[]): TreeGraphData => {
  const graph = hydrateFamilyTree(family, { nodes, edges });
  return {
    nodes: graph.nodes.map(({ id, position, data }) => ({
      id,
      position,
      data: { label: data.label, avatarUrl: data.avatarUrl, role: data.role },
    })),
    edges: graph.edges.map(({ id, source, target, label }) => ({
      id,
      source,
      target,
      ...(typeof label === 'string' ? { label } : {}),
    })),
  };
};
