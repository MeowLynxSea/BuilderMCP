import { useLayoutEffect, useRef, type RefObject } from 'react';
import { BlockThumbnail } from './BlockPalette.tsx';
import { Icon } from './Icon.tsx';
import { selectionView, type SelectionProperty } from '../editor/editor-view.ts';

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
  const { count, state, entity, properties, catalog, preview } = selectionView.useValue();
  const name = state?.name;
  return <section className="inspector-section" id="selection-state" aria-labelledby="selection-state-title" hidden={!count}>
    <h3 id="selection-state-title" className="st-group-title"><Icon name="box" />选中方块</h3>
    <div className="selected-block-card" id="selected-block-card" hidden={!state}>
      <span className="selected-block-thumbnail" id="selected-block-thumbnail" aria-hidden="true">
        {state && <BlockThumbnail preview={preview} catalog={catalog} state={state} inventory={count > 1} entity={entity} />}
      </span>
      <div><strong id="selected-block-name">{name ? catalog.label(name) : ''}</strong><code id="selected-block-id" title={name}>{name}</code></div>
    </div>
    <p className="property-empty" id="selected-block-mixed" hidden={!count || Boolean(state)}>已选中多种方块</p>
    <div className="selection-state-fields" id="selection-state-fields">
      {properties.map(property => <PropertyField key={property.key + (property.options ? ':select' : ':input')} property={property} />)}
      {!properties.length && count > 0 && <p className="property-empty">{count === 1 ? '无可调方块状态' : '选区没有共有的方块状态'}</p>}
    </div>
  </section>;
}
