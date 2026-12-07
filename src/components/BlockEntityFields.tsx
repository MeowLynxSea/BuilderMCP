import { useState } from 'react';
import { DYE_COLORS, MAX_BANNER_LAYERS } from '../core/block-entities.ts';
import { Icon } from './Icon.tsx';
import { entityView, entityOptionsView } from '../editor/editor-view.ts';
import type { BlockCatalog } from '../packs/resource-pack.ts';
const titles: Record<string, string> = { banner: '旗帜图案', chest: '箱子战利品', jigsaw: '拼图方块参数' };
const labels: Record<string, string> = {
  lootTable: '战利品表 ID', lootTableSeed: '战利品种子', name: '名称', target: '目标名称', pool: '目标池',
  final_state: '替换为', joint: '连接方式', selection_priority: '选择优先级', placement_priority: '放置优先级',
};

interface BannerLayer {
  id: number;
  pattern: string;
  color: string;
}

function EntityForm({ kind, fields, catalog }: { kind: 'banner' | 'chest' | 'jigsaw' | null; fields: Record<string, unknown>; catalog: BlockCatalog }) {
  const [layers, setLayers] = useState<BannerLayer[]>(() => ((fields.patterns ?? []) as { pattern: string; color: string }[]).map((layer, id) => ({ ...layer, id })));
  const [nextId, setNextId] = useState(layers.length);
  const chest = kind === 'chest';
  return <>
    <div id="block-entity-fields" className="block-entity-fields">
      {kind === 'banner' ? layers.map(({ id, pattern, color }) => <div className="banner-layer" key={id}>
        <input name="pattern" aria-label="图案 ID" list="banner-pattern-ids" maxLength={256} required defaultValue={pattern} />
        <select aria-label="图案颜色" defaultValue={color}>
          {Object.keys(DYE_COLORS).map(name => {
            const label = catalog.label(`minecraft:${name}_dye`);
            return <option key={name} value={name}>{label.startsWith('block.minecraft.') ? name : label}</option>;
          })}
        </select>
        <button type="button" className="icon-btn icon-btn-sm danger" aria-label="移除图案" onClick={() => setLayers(rows => rows.filter(row => row.id !== id))}><Icon name="trash-2" /></button>
      </div>) : Object.entries(fields).map(([key, value]) => <label className="property" key={key}>
        <span title={labels[key]}>{labels[key]}</span>
        {key === 'joint' ? <select className="select" name={key} defaultValue={value as string | number} required>
          <option value="aligned">对齐</option><option value="rollable">可滚动</option>
        </select> : <input name={key} defaultValue={value as string | number} type={typeof value === 'number' ? 'number' : 'text'}
          min={typeof value === 'number' ? -2147483648 : undefined} max={typeof value === 'number' ? 2147483647 : undefined}
          step={typeof value === 'number' ? 1 : undefined} maxLength={key === 'lootTableSeed' ? 20 : key === 'final_state' ? 2048 : 256}
          list={key === 'lootTable' ? 'chest-loot-table-ids' : undefined} required={!chest}
          placeholder={key === 'lootTable' ? '留空清除' : key === 'lootTableSeed' ? '留空或 0 为随机' : undefined} />}
      </label>)}
    </div>
    <button type="button" id="banner-add-layer" className="btn btn-sm" hidden={kind !== 'banner'} disabled={layers.length >= MAX_BANNER_LAYERS}
      onClick={() => {
        setLayers(rows => [...rows, { id: nextId, pattern: 'minecraft:stripe_top', color: 'white' }]);
        setNextId(id => id + 1);
        requestAnimationFrame(() => document.querySelector<HTMLInputElement>('.banner-layer:last-child input')?.focus());
      }}><Icon name="plus" />添加图案</button>
    <button type="submit" className="btn">应用到选中方块</button>
  </>;
}

export function BlockEntityFields() {
  const { kind, fields = {}, catalog, revision } = entityView.useValue();
  const { patterns, lootTables } = entityOptionsView.useValue();
  return <section className="inspector-section" id="block-entity-panel" hidden={!kind}>
    <h3 className="st-group-title"><Icon name="settings-2" /><span id="block-entity-title">{titles[kind as string]}</span></h3>
    <form id="block-entity-form" className="transform">
      <EntityForm key={revision} kind={kind} fields={fields} catalog={catalog} />
    </form>
    <datalist id="banner-pattern-ids">{patterns.map(id => <option key={id} value={id} />)}</datalist>
    <datalist id="chest-loot-table-ids">{lootTables.map(id => <option key={id} value={id} />)}</datalist>
  </section>;
}
