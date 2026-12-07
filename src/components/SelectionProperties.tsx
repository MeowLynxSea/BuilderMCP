import { useLayoutEffect, useRef, type RefObject } from 'react';
import { BlockThumbnail } from './BlockPalette.tsx';
import { Icon } from './Icon.tsx';
import { selectionView, type SelectionProperty } from '../editor/editor-view.ts';
import type { BlockEntry } from '../core/blocks.ts';
import type { BlockState } from '../core/scene.ts';
import type { BlockCatalog } from '../packs/resource-pack.ts';

function PropertyField({ property }: { property: SelectionProperty }) {
  const { key, value, options } = property;
  const input = useRef<HTMLSelectElement | HTMLInputElement | null>(null);
  const hasCurrent = options?.includes(value!);
  useLayoutEffect(() => { input.current!.value = options ? (hasCurrent ? value! : '') : value ?? ''; }, [value, options, hasCurrent]);
  return <label className="property">
    <span title={key}>{key}</span>
    {options ? <select ref={input as RefObject<HTMLSelectElement>} className="select" name={key} disabled={hasCurrent && options.length === 1}>
      {!hasCurrent && <option value="" disabled>{value ?? '混合值'}</option>}
      {options.map(choice => <option key={choice} value={choice}>{choice}</option>)}
    </select> : <input ref={input as RefObject<HTMLInputElement>} name={key} maxLength={64} placeholder={value === undefined ? '混合值' : ''} />}
  </label>;
}

export function SelectionProperties() {
  const { selected, properties, catalog, preview } = selectionView.useValue();
  const first = selected[0];
  const name = first?.state.name;
  const sameType = Boolean(name) && selected.every(({ state }) => state.name === name);
  const multiple = selected.length > 1;
  const state = (sameType && (multiple ? (catalog as BlockCatalog & { blocks: Map<string, BlockEntry> }).blocks.get(name)?.state ?? first.state : first.state)) as BlockState | null;
  return <section className="inspector-section" id="selection-state" aria-labelledby="selection-state-title" hidden={!selected.length}>
    <h3 id="selection-state-title" className="st-group-title"><Icon name="box" />选中方块</h3>
    <div className="selected-block-card" id="selected-block-card" hidden={!sameType}>
      <span className="selected-block-thumbnail" id="selected-block-thumbnail" aria-hidden="true">
        {sameType && <BlockThumbnail preview={preview} catalog={catalog} state={state} inventory={multiple} entity={multiple ? undefined : first.blockEntity} />}
      </span>
      <div><strong id="selected-block-name">{sameType ? catalog.label(name) : ''}</strong><code id="selected-block-id" title={sameType ? name : undefined}>{sameType ? name : ''}</code></div>
    </div>
    <p className="property-empty" id="selected-block-mixed" hidden={!first || sameType}>已选中多种方块</p>
    <div className="selection-state-fields" id="selection-state-fields">
      {properties.map(property => <PropertyField key={property.key + (property.options ? ':select' : ':input')} property={property} />)}
      {!properties.length && selected.length > 0 && <p className="property-empty">{selected.length === 1 ? '无可调方块状态' : '选区没有共有的方块状态'}</p>}
    </div>
  </section>;
}
