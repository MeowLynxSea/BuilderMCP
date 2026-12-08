import { useState } from 'react';
import type { FormEvent } from 'react';
import { actionsView, assetsView, modelTreeView } from '../editor/editor-view.ts';
import type { ModelPartNode } from '../editor/editor-view.ts';
import type { Facing, MirrorMode, ParamSpec } from '../bim/types.ts';
import { Icon } from './Icon.tsx';

const TIER_LABELS = { primitive: '原语', component: '构件', assembly: '装配体' } as const;
const FACING_OPTIONS: [Facing, string][] = [['south', '朝南'], ['east', '朝东'], ['north', '朝北'], ['west', '朝西']];
const MIRROR_OPTIONS: [MirrorMode, string][] = [['none', '无'], ['x', 'X'], ['z', 'Z']];

function findNode(nodes: ModelPartNode[], id: string): ModelPartNode | null {
  for (const node of nodes) {
    if (node.id === id) return node;
    const child = findNode(node.children, id);
    if (child) return child;
  }
  return null;
}

export function ModelHierarchy() {
  const tree = modelTreeView.useValue();
  const { items: allAssets } = assetsView.useValue();
  const actions = actionsView.useValue();
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [editAt, setEditAt] = useState<[number, number, number]>([0, 0, 0]);
  const [editFacing, setEditFacing] = useState<Facing>('south');
  const [editMirror, setEditMirror] = useState<MirrorMode>('none');
  const [editParams, setEditParams] = useState<Record<string, unknown>>({});

  if (!tree.totalParts) return null;

  const selected = selectedId ? findNode(tree.roots, selectedId) : null;
  const backingAsset = selected?.assetId
    ? allAssets.find(({ asset, source }) => `${source}:${asset.id}` === selected.assetId || asset.id === selected.assetId)?.asset
    : undefined;

  function chooseNode(node: ModelPartNode) {
    setSelectedId(node.id);
    actions['model-select-part']?.(node.id);
    if (node.transform) {
      setEditAt([...node.transform.at]);
      setEditFacing(node.transform.facing ?? 'south');
      setEditMirror(node.transform.mirror ?? 'none');
    }
    setEditParams(node.params ? structuredClone(node.params) : {});
  }

  function submitUpdate(event: FormEvent) {
    event.preventDefault();
    if (!selected) return;
    actions['model-update-part']?.({
      part: selected.id,
      at: editAt,
      facing: editFacing,
      mirror: editMirror,
      params: Object.keys(editParams).length ? editParams : undefined,
    });
  }

  function renderNode(node: ModelPartNode, depth: number) {
    const hasChildren = node.children.length > 0;
    const isOpen = expanded[node.id] ?? depth < 1;
    const isSelected = selected?.id === node.id;
    return (
      <div key={node.id} className="model-tree-item">
        <div className={`model-tree-row${isSelected ? ' selected' : ''}`} style={{ paddingLeft: `${depth * 12 + 4}px` }}>
          {hasChildren ? (
            <button
              type="button"
              className="model-tree-toggle"
              aria-label={isOpen ? '折叠子项' : '展开子项'}
              onClick={() => setExpanded(prev => ({ ...prev, [node.id]: !isOpen }))}
            >
              <Icon name="chevron-down" className={isOpen ? '' : 'collapsed'} />
            </button>
          ) : (
            <span className="model-tree-spacer" aria-hidden="true"></span>
          )}
          <button type="button" className="model-tree-label" onClick={() => chooseNode(node)} title={`${node.id} (${node.op})`}>
            <span className={`t-badge asset-tier-${node.tier}`}>{TIER_LABELS[node.tier]}</span>
            <span className="model-tree-id">{node.id}</span>
            <span className="model-tree-count t-num">{node.blocks.toLocaleString()}</span>
          </button>
          <button
            type="button"
            className="icon-btn icon-btn-sm model-tree-remove"
            title={`拆除 ${node.id}`}
            aria-label={`拆除 ${node.id}`}
            onClick={() => {
              actions['model-remove-part']?.(node.id);
              if (selectedId === node.id) setSelectedId(null);
            }}
          >
            <Icon name="trash-2" />
          </button>
        </div>
        {hasChildren && isOpen && node.children.map(child => renderNode(child, depth + 1))}
      </div>
    );
  }

  const editableParamEntries: [string, ParamSpec][] = backingAsset?.params ? Object.entries(backingAsset.params) : [];

  return (
    <section className="inspector-section model-section" id="model-hierarchy-section">
      <div className="section-heading">
        <h3 className="st-group-title"><Icon name="boxes" />模型层级</h3>
        <span className="t-badge t-num">{tree.totalParts}</span>
      </div>
      <div className="model-tree" role="tree" aria-label="BIM 模型层级">
        {tree.roots.map(root => renderNode(root, 0))}
      </div>
      {selected && (selected.tier === 'component' || selected.tier === 'assembly') && (
        <form className="model-part-editor" onSubmit={submitUpdate} key={selected.id}>
          <div className="model-part-editor-head">
            <strong>{selected.id}</strong>
            <span className="asset-card-id">{selected.assetId}</span>
          </div>
          <div className="axis-inputs">
            {(['X', 'Y', 'Z'] as const).map((axis, idx) => (
              <label key={axis}>
                <span>{axis}</span>
                <input
                  type="number"
                  step="1"
                  value={editAt[idx]}
                  onChange={event => {
                    const num = event.target.valueAsNumber;
                    if (Number.isInteger(num)) {
                      const next: [number, number, number] = [...editAt];
                      next[idx] = num;
                      setEditAt(next);
                    }
                  }}
                />
              </label>
            ))}
          </div>
          <div className="asset-orient-row">
            <label className="asset-param-field">
              <span>朝向</span>
              <select className="select" value={editFacing} onChange={event => setEditFacing(event.target.value as Facing)}>
                {FACING_OPTIONS.map(([val, label]) => <option key={val} value={val}>{label}</option>)}
              </select>
            </label>
            <label className="asset-param-field">
              <span>镜像</span>
              <select className="select" value={editMirror} onChange={event => setEditMirror(event.target.value as MirrorMode)}>
                {MIRROR_OPTIONS.map(([val, label]) => <option key={val} value={val}>{label}</option>)}
              </select>
            </label>
          </div>
          {editableParamEntries.length > 0 && (
            <div className="asset-params-list">
              {editableParamEntries.map(([name, spec]) => {
                const value = editParams[name] ?? spec.default;
                if (spec.type === 'boolean') {
                  return (
                    <label key={name} className="t-check asset-param-check" title={spec.description}>
                      <input type="checkbox" checked={Boolean(value)} onChange={event => setEditParams(prev => ({ ...prev, [name]: event.target.checked }))} />
                      <span className="t-check-box"><span className="t-check-mark"><Icon name="check" /></span></span>
                      <span className="t-check-label">{name}</span>
                    </label>
                  );
                }
                if (spec.type === 'enum') {
                  return (
                    <label key={name} className="asset-param-field" title={spec.description}>
                      <span>{name}</span>
                      <select className="select" value={String(value ?? '')} onChange={event => setEditParams(prev => ({ ...prev, [name]: event.target.value }))}>
                        {(spec.options ?? []).map(opt => <option key={opt} value={opt}>{opt}</option>)}
                      </select>
                    </label>
                  );
                }
                if (spec.type === 'integer' || spec.type === 'scalar') {
                  return (
                    <label key={name} className="asset-param-field" title={spec.description}>
                      <span>{name}</span>
                      <input
                        type="number"
                        className="input"
                        value={value === undefined ? '' : String(value)}
                        min={spec.min}
                        max={spec.max}
                        step={spec.step ?? (spec.type === 'integer' ? 1 : 0.5)}
                        onChange={event => {
                          const num = event.target.valueAsNumber;
                          if (Number.isFinite(num)) setEditParams(prev => ({ ...prev, [name]: spec.type === 'integer' ? Math.round(num) : num }));
                        }}
                      />
                    </label>
                  );
                }
                return (
                  <label key={name} className="asset-param-field" title={spec.description}>
                    <span>{name}</span>
                    <input
                      type="text"
                      className="input"
                      value={typeof value === 'string' ? value : JSON.stringify(value ?? '')}
                      onChange={event => setEditParams(prev => ({ ...prev, [name]: event.target.value }))}
                    />
                  </label>
                );
              })}
            </div>
          )}
          <div className="asset-form-actions">
            <button type="submit" className="btn btn-primary btn-sm"><Icon name="refresh-cw" />更新参数</button>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => actions['asset-capture']?.({
                id: `${selected.id}_asset`,
                name: selected.id,
                source: 'parts',
                parts: [selected.id],
                scope: 'library',
              })}
            >
              <Icon name="save" />存为资产
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
