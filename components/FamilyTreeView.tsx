import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ReactFlow, Controls, Background, Handle, Position, useNodesState, useEdgesState, addEdge, type Connection, type NodeProps } from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { Family, User } from '../types';
import { updateFamilyConfiguration } from '../services/dataRepository';
import { hydrateFamilyTree, serializeFamilyTree, type FamilyTreeNode } from '../utils/familyTree';
import { CloseIcon, EditIcon, CheckIcon, TrashIcon } from './icons';

interface FamilyTreeViewProps {
    family: Family;
    currentUser: User;
    onClose: () => void;
    onSelectMember: (user: User) => void;
}

const FamilyNode = ({ data, selected, isConnectable }: NodeProps<FamilyTreeNode>) => (
    <div className={`relative flex flex-col items-center p-3 rounded-xl transition-all ${selected ? 'ring-4 ring-brand-400' : 'hover:scale-105'}`}>
        <Handle type="target" position={Position.Top} isConnectable={isConnectable}
            aria-label={`Connect to ${data.label}`} className="!w-5 !h-5 !bg-brand-500 !border-2 !border-white"
            style={{ visibility: isConnectable ? 'visible' : 'hidden' }} />
        <div className="relative">
            <div className={`w-16 h-16 rounded-full overflow-hidden border-4 shadow-lg ${data.role === 'parent' ? 'border-brand-500' : 'border-green-400'}`}>
                <img src={data.avatarUrl} alt="" className="w-full h-full object-cover" />
            </div>
            {data.status === 'pending' && !data.suspended && (
                <div className="absolute -top-1.5 -right-2 bg-amber-400 text-amber-950 text-[9px] font-extrabold px-2 py-0.5 rounded-full shadow-md">PENDING</div>
            )}
            {data.suspended && (
                <div className="absolute -top-1.5 -right-2 bg-red-500 text-white text-[9px] font-extrabold px-2 py-0.5 rounded-full shadow-md">SUSPENDED</div>
            )}
        </div>
        <div className="mt-2 bg-white/90 dark:bg-black/80 px-3 py-1 rounded-2xl shadow-sm border border-gray-200 dark:border-gray-700 flex flex-col items-center min-w-[100px] text-center">
            <span className="text-sm font-bold text-gray-800 dark:text-gray-100">{data.label}</span>
            {data.relationship && <span className="text-[9px] text-brand-600 dark:text-brand-300 font-bold uppercase tracking-wider mt-0.5">{data.relationship}</span>}
        </div>
        <Handle type="source" position={Position.Bottom} isConnectable={isConnectable}
            aria-label={`Connect from ${data.label}`} className="!w-5 !h-5 !bg-brand-500 !border-2 !border-white"
            style={{ visibility: isConnectable ? 'visible' : 'hidden' }} />
    </div>
);

const nodeTypes = { familyMember: FamilyNode };

const FamilyTreeView: React.FC<FamilyTreeViewProps> = ({ family, currentUser, onClose, onSelectMember }) => {
    const isParent = currentUser.role === 'parent';
    const [isEditing, setIsEditing] = useState(false);
    const [isSaving, setIsSaving] = useState(false);
    const [saveError, setSaveError] = useState('');
    const savingRef = useRef(false);
    const familyIdRef = useRef(family.id);
    const initialGraph = hydrateFamilyTree(family);
    const [nodes, setNodes, onNodesChange] = useNodesState<FamilyTreeNode>(initialGraph.nodes);
    const [edges, setEdges, onEdgesChange] = useEdgesState(initialGraph.edges);
    const nodesRef = useRef(nodes);
    const edgesRef = useRef(edges);
    nodesRef.current = nodes;
    edgesRef.current = edges;
    const canEdit = isParent && isEditing && !isSaving;

    useEffect(() => {
        const changedFamily = familyIdRef.current !== family.id;
        familyIdRef.current = family.id;
        const layout = isEditing && !changedFamily
            ? { nodes: nodesRef.current, edges: edgesRef.current }
            : family.treeGraph;
        const graph = hydrateFamilyTree(family, layout);
        setNodes(graph.nodes);
        setEdges(graph.edges);
        if (changedFamily) {
            setIsEditing(false);
            setSaveError('');
        }
    }, [family.id, family.members, family.treeGraph, setNodes, setEdges]);

    const onConnect = useCallback((connection: Connection) => {
        if (!canEdit || connection.source === connection.target) return;
        setEdges(current => addEdge({ ...connection, type: 'smoothstep' }, current));
    }, [canEdit, setEdges]);

    const discardChanges = () => {
        if (savingRef.current) return;
        const graph = hydrateFamilyTree(family);
        setNodes(graph.nodes);
        setEdges(graph.edges);
        setSaveError('');
        setIsEditing(false);
    };

    const handleClose = () => {
        if (savingRef.current) return;
        if (isEditing && !window.confirm('Discard unsaved family tree changes?')) return;
        onClose();
    };

    const handleSave = async () => {
        if (!canEdit || savingRef.current) return;
        savingRef.current = true;
        setIsSaving(true);
        setSaveError('');
        try {
            await updateFamilyConfiguration(family.id, { treeGraph: serializeFamilyTree(family, nodes, edges) });
            setIsEditing(false);
        } catch (error) {
            setSaveError(error instanceof Error ? error.message : 'Failed to save the family tree. Please try again.');
        } finally {
            savingRef.current = false;
            setIsSaving(false);
        }
    };

    return (
        <div role="dialog" aria-modal="true" aria-label="Family tree" className="fixed inset-0 bg-gray-100 dark:bg-gray-900 z-50 flex flex-col animate-fade-in">
            <div className="bg-white dark:bg-black/50 border-b border-gray-200 dark:border-gray-800 flex flex-wrap items-center justify-between gap-2 p-3 sm:px-6 shadow-sm z-10">
                <h2 className="text-lg sm:text-xl font-bold text-gray-800 dark:text-white min-w-0 break-words">🌳 {family.name}</h2>
                <div className="flex flex-wrap items-center gap-2">
                    {isParent && <>
                        {isEditing && <button onClick={discardChanges} disabled={isSaving} className="px-3 min-h-11 rounded-lg font-semibold text-gray-600 dark:text-gray-300 disabled:opacity-50">Cancel</button>}
                        <button onClick={() => isEditing ? void handleSave() : setIsEditing(true)} disabled={isSaving}
                            className={`flex items-center gap-2 px-3 min-h-11 rounded-lg font-bold disabled:opacity-50 ${isEditing ? 'bg-green-600 text-white' : 'bg-gray-100 dark:bg-gray-800 text-gray-700 dark:text-gray-200'}`}>
                            {isEditing ? <><CheckIcon className="w-5 h-5" />{isSaving ? 'Saving…' : 'Save Layout'}</> : <><EditIcon className="w-5 h-5" />Edit Tree</>}
                        </button>
                    </>}
                    <button onClick={handleClose} disabled={isSaving} aria-label="Close family tree" className="p-3 rounded-full hover:bg-gray-200 dark:hover:bg-gray-800 disabled:opacity-50"><CloseIcon className="w-6 h-6 text-gray-500" /></button>
                </div>
            </div>
            {saveError && <p role="alert" className="bg-red-50 dark:bg-red-950 p-3 text-red-700 dark:text-red-200">{saveError}</p>}
            {isEditing && <div className="flex flex-wrap items-center justify-center gap-3 px-3 py-2 bg-yellow-50 dark:bg-yellow-950 text-yellow-900 dark:text-yellow-100 text-sm">
                <p>Drag a person to move them. Tap a bottom dot, then a top dot to connect. Tap a line to select it.</p>
                <button onClick={() => setEdges(current => current.filter(edge => !edge.selected))}
                    disabled={!canEdit || !edges.some(edge => edge.selected)}
                    className="flex items-center gap-2 min-h-11 px-3 rounded-lg border border-yellow-500 font-semibold disabled:opacity-40">
                    <TrashIcon className="w-4 h-4" />Remove connection
                </button>
            </div>}
            <div className="flex-1 min-h-0 w-full overflow-hidden relative">
                <ReactFlow nodes={nodes} edges={edges}
                    onNodesChange={changes => onNodesChange(changes.filter(change => change.type === 'select' || change.type === 'dimensions' || (canEdit && change.type !== 'remove')))}
                    onEdgesChange={canEdit ? onEdgesChange : undefined}
                    onConnect={onConnect}
                    isValidConnection={connection => connection.source !== connection.target}
                    onNodeClick={(_event, node) => {
                        if (isEditing) return;
                        const member = family.members.find(item => item.id === node.id);
                        if (member) onSelectMember(member);
                    }}
                    nodeTypes={nodeTypes} fitView nodesDraggable={canEdit} nodesConnectable={canEdit}
                    connectOnClick elementsSelectable deleteKeyCode={canEdit ? ['Backspace', 'Delete'] : null}
                    defaultEdgeOptions={{ type: 'smoothstep', interactionWidth: 28, style: { strokeWidth: 2, stroke: '#6366f1' } }}
                    className="bg-white dark:bg-black">
                    <Background color="#94a3b8" gap={20} size={1} />
                    <Controls showInteractive={false} />
                </ReactFlow>
            </div>
        </div>
    );
};

export default FamilyTreeView;
