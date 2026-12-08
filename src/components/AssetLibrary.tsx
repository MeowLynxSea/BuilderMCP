import { useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import { actionsView, assetsView, sceneView } from '../editor/editor-view.ts';
import type { ArchitecturalAsset, AssetSource, Facing, MirrorMode, ParamSpec } from '../bim/types.ts';
import { Icon } from './Icon.tsx';

const KIND_LABELS = { component: '构件', assembly: '装配体' } as const;
const SOURCE_LABELS: Record<AssetSource, string> = { builtin: '内置', library: '全局库', project: '项目' };
const FACING_OPTIONS: [Facing, string][] = [['south', '朝南 (+Z)'], ['east', '朝东 (+X)'], ['north', '朝北 (-Z)'], ['west', '朝西 (-X)']];
const MIRROR_OPTIONS: [MirrorMode, string][] = [['none', '无镜像'], ['x', 'X 镜像'], ['z', 'Z 镜像']];

function defaultParamValues(asset: ArchitecturalAsset): Record<string, unknown> {
  const values: Record<string, unknown> = {};
  for (const [key, spec] of Object.entries(asset.params ?? {})) {
    if (spec.default !== undefined) values[key] = structuredClone(spec.default);
    else if (spec.type === 'boolean') values[key] = false;
    else if (spec.type === 'integer' || spec.type === 'scalar') values[key] = spec.min ?? 1;
    else if (spec.type === 'enum') values[key] = spec.options?.[0] ?? '';
    else values[key] = '';
  }
  return values;
}

function ParamControl({ name, spec, value, brushName, onChange }: {
  name: string;
  spec: ParamSpec;
  value: unknown;
  brushName: string | null;
  onChange: (next: unknown) => void;
}) {
  if (spec.type === 'boolean') {
    return (
      <label className="t-check asset-param-check" title={spec.description}>
        <input type="checkbox" checked={Boolean(value)} onChange={event => onChange(event.target.checked)} />
        <span className="t-check-box"><span className="t-check-mark"><Icon name="check" /></span></span>
        <span className="t-check-label">{name}</span>
      </label>
    );
  }
  if (spec.type === 'enum') {
    return (
      <label className="asset-param-field" title={spec.description}>
        <span>{name}</span>
        <select className="select" value={String(value ?? spec.options?.[0] ?? '')} onChange={event => onChange(event.target.value)}>
          {(spec.options ?? []).map(opt => <option key={opt} value={opt}>{opt}</option>)}
        </select>
      </label>
    );
  }
  if (spec.type === 'integer' || spec.type === 'scalar') {
    return (
      <label className="asset-param-field" title={spec.description}>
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
            if (Number.isFinite(num)) onChange(spec.type === 'integer' ? Math.round(num) : num);
          }}
        />
      </label>
    );
  }
  const textValue = typeof value === 'string' ? value : JSON.stringify(value ?? '');
  return (
    <label className="asset-param-field" title={spec.description}>
      <span>{name}</span>
      <div className="asset-param-input-row">
        <input
          type="text"
          className="input"
          value={textValue}
          onChange={event => onChange(event.target.value)}
        />
        {spec.type === 'material' && brushName && (
          <button
            type="button"
            className="icon-btn icon-btn-sm"
            title={`使用当前画笔 (${brushName})`}
            aria-label={`使用当前画笔替换 ${name}`}
            onClick={() => onChange(brushName)}
          >
            <Icon name="pipette" />
          </button>
        )}
      </div>
    </label>
  );
}

export function AssetLibrary({ hidden }: { hidden: boolean }) {
  const { items, workLayer, brushName } = assetsView.useValue();
  const scene = sceneView.useValue();
  const actions = actionsView.useValue();
  const [query, setQuery] = useState('');
  const [kindFilter, setKindFilter] = useState<'all' | 'component' | 'assembly'>('all');
  const [sourceFilter, setSourceFilter] = useState<'all' | AssetSource>('all');
  const [selectedRef, setSelectedRef] = useState<string | null>(null);
  const [placeId, setPlaceId] = useState('');
  const [at, setAt] = useState<[number, number, number]>([0, workLayer, 0]);
  const [facing, setFacing] = useState<Facing>('south');
  const [mirror, setMirror] = useState<MirrorMode>('none');
  const [params, setParams] = useState<Record<string, unknown>>({});
  const [captureOpen, setCaptureOpen] = useState(false);
  const [captureId, setCaptureId] = useState('custom_asset');
  const [captureName, setCaptureName] = useState('');
  const [captureSource, setCaptureSource] = useState<'selection' | 'scene'>('selection');
  const [captureScope, setCaptureScope] = useState<'library' | 'project'>('library');
  const [captureAnchor, setCaptureAnchor] = useState<'min' | 'center_bottom'>('min');

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return items.filter(({ asset, source }) => {
      if (kindFilter !== 'all' && asset.kind !== kindFilter) return false;
      if (sourceFilter !== 'all' && source !== sourceFilter) return false;
      if (q) {
        const hay = `${asset.id} ${asset.name} ${asset.description} ${asset.category} ${asset.tags.join(' ')}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [items, query, kindFilter, sourceFilter]);

  function openAsset(ref: string, asset: ArchitecturalAsset) {
    if (selectedRef === ref) {
      setSelectedRef(null);
      return;
    }
    setSelectedRef(ref);
    setPlaceId(`${asset.id}_1`);
    setFacing(asset.defaultFacing);
    setMirror('none');
    const origin = scene.selectionBounds?.min;
    setAt(origin ? [origin[0], origin[1], origin[2]] : [0, workLayer, 0]);
    setParams(defaultParamValues(asset));
  }

  function submitPlace(event: FormEvent, ref: string, asset: ArchitecturalAsset) {
    event.preventDefault();
    actions['asset-place']?.({
      ref,
      kind: asset.kind,
      id: placeId.trim() || undefined,
      at,
      facing,
      mirror,
      params: Object.keys(asset.params ?? {}).length ? params : undefined,
    });
  }

  function submitCapture(event: FormEvent) {
    event.preventDefault();
    actions['asset-capture']?.({
      id: captureId.trim(),
      name: captureName.trim() || undefined,
      source: captureSource === 'selection' && !scene.selectionCount ? 'scene' : captureSource,
      scope: captureScope,
      anchorMode: captureAnchor,
    });
    setCaptureOpen(false);
  }

  return (
    <div className="asset-library" hidden={hidden}>
      <div className="library-top asset-library-top">
        <label className="search-box">
          <Icon name="search" />
          <input
            type="search"
            className="input"
            value={query}
            onChange={event => setQuery(event.target.value)}
            placeholder="搜索构件、装配体或标签"
            aria-label="搜索构件、装配体或标签"
          />
        </label>
        <div className="t-seg t-seg-sm t-seg-full filters" role="group" aria-label="资产层级">
          {([['all', '全部'], ['component', '构件'], ['assembly', '装配体']] as const).map(([id, label]) => (
            <button key={id} type="button" className="t-seg-item" aria-pressed={kindFilter === id} onClick={() => setKindFilter(id)}>{label}</button>
          ))}
        </div>
        <label className="palette-select">
          <span><Icon name="layers" />来源</span>
          <select className="select" value={sourceFilter} onChange={event => setSourceFilter(event.target.value as 'all' | AssetSource)}>
            <option value="all">全部来源 ({items.length})</option>
            <option value="builtin">内置库</option>
            <option value="library">全局资产库</option>
            <option value="project">当前项目</option>
          </select>
        </label>
      </div>

      <div className="asset-scroll">
        {!filtered.length && <p className="asset-empty">没有匹配的构件或建筑资产。</p>}
        {filtered.map(({ asset, source }) => {
          const ref = `${source}:${asset.id}`;
          const expanded = selectedRef === ref;
          const paramEntries = Object.entries(asset.params ?? {});
          return (
            <div key={ref} className={`asset-card${expanded ? ' expanded' : ''}`}>
              <button type="button" className="asset-card-head" onClick={() => openAsset(ref, asset)} aria-expanded={expanded}>
                <div className="asset-card-title">
                  <strong>{asset.name}</strong>
                  <span className="asset-card-id">{asset.id}</span>
                </div>
                <div className="asset-card-badges">
                  <span className={`t-badge asset-tier-${asset.kind}`}>{KIND_LABELS[asset.kind]}</span>
                  <span className="t-badge">{asset.format === 'voxel' ? '体素' : '参数化'}</span>
                  <span className="t-badge">{SOURCE_LABELS[source]}</span>
                </div>
                {asset.description && <p className="asset-card-desc">{asset.description}</p>}
                <div className="asset-card-meta">
                  {asset.voxel
                    ? <span>{asset.voxel.size.join('×')} · {(asset.voxel.voxels.length / 4).toLocaleString()} 格</span>
                    : <span>{paramEntries.length} 参数 · {asset.steps?.length ?? 0} 步</span>}
                </div>
              </button>

              {expanded && (
                <form className="asset-place-form" onSubmit={event => submitPlace(event, ref, asset)}>
                  <label className="asset-param-field">
                    <span>实例 ID</span>
                    <input type="text" className="input" value={placeId} onChange={event => setPlaceId(event.target.value)} placeholder="留空为匿名放置" />
                  </label>
                  <fieldset className="asset-coords">
                    <legend>放置坐标</legend>
                    <div className="axis-inputs">
                      {(['X', 'Y', 'Z'] as const).map((axis, idx) => (
                        <label key={axis}>
                          <span>{axis}</span>
                          <input
                            type="number"
                            step="1"
                            value={at[idx]}
                            onChange={event => {
                              const num = event.target.valueAsNumber;
                              if (Number.isInteger(num)) {
                                const next: [number, number, number] = [...at];
                                next[idx] = num;
                                setAt(next);
                              }
                            }}
                          />
                        </label>
                      ))}
                    </div>
                  </fieldset>
                  <div className="asset-orient-row">
                    <label className="asset-param-field">
                      <span>朝向</span>
                      <select className="select" value={facing} onChange={event => setFacing(event.target.value as Facing)}>
                        {FACING_OPTIONS.map(([val, label]) => <option key={val} value={val}>{label}</option>)}
                      </select>
                    </label>
                    <label className="asset-param-field">
                      <span>镜像</span>
                      <select className="select" value={mirror} onChange={event => setMirror(event.target.value as MirrorMode)}>
                        {MIRROR_OPTIONS.map(([val, label]) => <option key={val} value={val}>{label}</option>)}
                      </select>
                    </label>
                  </div>
                  {paramEntries.length > 0 && (
                    <div className="asset-params-list">
                      {paramEntries.map(([name, spec]) => (
                        <ParamControl
                          key={name}
                          name={name}
                          spec={spec}
                          value={params[name]}
                          brushName={brushName}
                          onChange={next => setParams(prev => ({ ...prev, [name]: next }))}
                        />
                      ))}
                    </div>
                  )}
                  <div className="asset-form-actions">
                    <button type="submit" className="btn btn-primary btn-sm"><Icon name="plus" />放置到场景</button>
                    {source !== 'library' && (
                      <button type="button" className="btn btn-sm" title="保存到全局资产库" onClick={() => actions['asset-copy']?.({ sourceRef: ref, scope: 'library' })}>
                        <Icon name="save" />存全局
                      </button>
                    )}
                    <button type="button" className="icon-btn icon-btn-sm" title="导出资产 JSON" aria-label="导出资产 JSON" onClick={() => actions['asset-export']?.(ref)}>
                      <Icon name="download" />
                    </button>
                    {source !== 'builtin' && (
                      <button type="button" className="icon-btn icon-btn-sm" title="删除资产" aria-label="删除资产" onClick={() => actions['asset-delete']?.({ id: asset.id, scope: source })}>
                        <Icon name="trash-2" />
                      </button>
                    )}
                  </div>
                </form>
              )}
            </div>
          );
        })}
      </div>

      {captureOpen && (
        <form className="asset-capture-box" onSubmit={submitCapture}>
          <div className="section-heading">
            <strong>捕获体素资产</strong>
            <button type="button" className="icon-btn icon-btn-sm" onClick={() => setCaptureOpen(false)} aria-label="关闭捕获"><Icon name="x" /></button>
          </div>
          <label className="asset-param-field">
            <span>资产 ID</span>
            <input type="text" className="input" value={captureId} onChange={event => setCaptureId(event.target.value)} pattern="[A-Za-z0-9_-]{1,80}" required />
          </label>
          <label className="asset-param-field">
            <span>名称</span>
            <input type="text" className="input" value={captureName} onChange={event => setCaptureName(event.target.value)} placeholder="可选显示名称" />
          </label>
          <div className="asset-orient-row">
            <label className="asset-param-field">
              <span>捕获范围</span>
              <select className="select" value={captureSource} onChange={event => setCaptureSource(event.target.value as 'selection' | 'scene')}>
                <option value="selection" disabled={!scene.selectionCount}>当前选区 ({scene.selectionCount})</option>
                <option value="scene">整个场景 ({scene.count})</option>
              </select>
            </label>
            <label className="asset-param-field">
              <span>保存到</span>
              <select className="select" value={captureScope} onChange={event => setCaptureScope(event.target.value as 'library' | 'project')}>
                <option value="library">全局资产库</option>
                <option value="project">当前项目</option>
              </select>
            </label>
          </div>
          <label className="asset-param-field">
            <span>局部原点</span>
            <select className="select" value={captureAnchor} onChange={event => setCaptureAnchor(event.target.value as 'min' | 'center_bottom')}>
              <option value="min">包围盒最小角</option>
              <option value="center_bottom">底面中心</option>
            </select>
          </label>
          <button type="submit" className="btn btn-primary btn-sm full" disabled={!scene.count}><Icon name="save" />保存为可复用资产</button>
        </form>
      )}

      <div className="asset-footer">
        <button type="button" className="btn btn-sm" onClick={() => setCaptureOpen(open => !open)} disabled={!scene.count} title="将当前选区或建筑捕获为可复用体素资产">
          <Icon name="package-plus" />捕获资产
        </button>
        <button type="button" className="btn btn-sm" onClick={() => actions['asset-import']?.()} title="导入资产 JSON 或 .nbt/.litematic/.mcstructure">
          <Icon name="folder-open" />导入
        </button>
      </div>
    </div>
  );
}
