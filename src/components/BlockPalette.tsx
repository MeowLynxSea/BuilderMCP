import { memo, useEffect, useLayoutEffect, useRef } from 'react';
import type { MouseEvent } from 'react';
import { actionsView, brushView, paletteView } from '../editor/editor-view.ts';
import type { BlockEntry } from '../core/blocks.ts';
import type { BlockEntity, BlockState } from '../core/scene.ts';
import type { BlockCatalog } from '../packs/resource-pack.ts';
import type { ModelPreview } from '../rendering/model-preview.ts';
import { copyText } from '../ui/clipboard.ts';
import { toast } from '../ui/ui.ts';
import { Icon } from './Icon.tsx';
import { useContextMenu } from './ContextMenu.tsx';

interface BlockThumbnailProps {
  preview: ModelPreview;
  catalog: BlockCatalog;
  state: BlockState | null;
  inventory: boolean;
  entity: unknown;
}

export function BlockThumbnail({ preview, catalog, state, inventory, entity }: BlockThumbnailProps) {
  const canvas = useRef<HTMLCanvasElement | null>(null);
  useEffect(() => {
    const target = canvas.current!;
    const timer = setTimeout(() => preview.draw(catalog, state!, target, inventory, entity as BlockEntity | undefined).catch(() => {}), 0);
    return () => clearTimeout(timer);
  }, [preview, catalog, state, inventory, entity]);
  return <canvas ref={canvas} width={64} height={64} aria-hidden="true" />;
}

interface PaletteTileProps {
  block: BlockEntry;
  label: string;
  catalog: BlockCatalog;
  preview: ModelPreview;
  brush: BlockState | null;
  entity: unknown;
  expanded: boolean;
  favorite: boolean;
  onChoose: (block: BlockEntry, tile: HTMLElement, focusField?: boolean) => void;
  onFavorite: (block: BlockEntry, button: HTMLElement) => void;
  onContextMenu?: (event: MouseEvent<HTMLButtonElement>) => void;
}

// The label comes in as its own prop: the catalog rewrites labels in place when the
// language changes, so a tile that only read `block.label` would keep the old name.
const PaletteTile = memo(function PaletteTile({ block, label, catalog, preview, brush, entity, expanded, favorite, onChoose, onFavorite, onContextMenu }: PaletteTileProps) {
  const canEdit = Object.entries(block.properties).some(([key, options]) => options.some(value => value !== ((brush ?? block.state).properties?.[key] ?? options[0])));
  return <div className="palette-card">
    <button type="button" className="tile" data-block={block.name} aria-pressed={Boolean(brush)}
      aria-haspopup={canEdit ? 'dialog' : undefined} aria-controls={canEdit ? 'brush-popover' : undefined}
      aria-expanded={canEdit ? expanded : undefined}
      title={`${label}\n${block.name}${canEdit ? '\n点击设置画笔属性' : ''}`}
      onContextMenu={onContextMenu}
      onClick={event => onChoose(block, event.currentTarget, event.detail === 0)}>
      <BlockThumbnail preview={preview} catalog={catalog} state={brush ?? block.state} inventory={!brush} entity={entity} />
      <span>{label}</span>
    </button>
    <button type="button" className="tile-favorite" aria-label={`收藏 ${label}`} aria-pressed={favorite}
      title={favorite ? '取消收藏' : '收藏方块'} onClick={event => onFavorite(block, event.currentTarget)}><Icon name="star" /></button>
  </div>;
});

export function PaletteCount() {
  return <span className="t-badge t-num" id="palette-count">{(paletteView.useValue().count ?? 0).toLocaleString()}</span>;
}

export function BlockPalette() {
  const { blocks, catalog, preview, brush, entity, expanded, favorites, count, empty, scroll, onChoose, onFavorite, onMore } = paletteView.useValue();
  const scrolling = useRef<HTMLDivElement | null>(null);
  const menu = useContextMenu();
  useEffect(() => { if (scrolling.current) scrolling.current.scrollTop = 0; }, [scroll]);

  // 方块瓦片右键：设为画笔、收藏、复制方块 ID。
  const openMenu = (event: MouseEvent<HTMLButtonElement>, block: BlockEntry) => {
    const tile = event.currentTarget;
    const favoriteButton = tile.parentElement?.querySelector<HTMLButtonElement>('.tile-favorite') ?? tile;
    menu.open(event, [
      { key: 'brush', label: '设为画笔', icon: <Icon name="pipette" />, onSelect: () => onChoose(block, tile) },
      {
        key: 'favorite', label: favorites.has(block.name) ? '取消收藏' : '收藏', icon: <Icon name="star" />,
        onSelect: () => onFavorite(block, favoriteButton),
      },
      {
        key: 'copy', label: '复制方块 ID', icon: <Icon name="copy" />, detail: block.name,
        onSelect: () => {
          void copyText(block.name).then(copied => toast(copied ? `已复制 ${block.name}` : '复制失败', !copied));
        },
      },
    ]);
  };

  return <div className="palette-scroll" id="palette-scroll" ref={scrolling}>
    <div id="palette" className="palette">
      {empty && <p className="palette-message">{empty}</p>}
      {blocks.map(block => <PaletteTile key={block.name} block={block} label={catalog.label(block.name)} catalog={catalog} preview={preview}
        brush={brush?.name === block.name ? brush : null} entity={brush?.name === block.name ? entity : undefined}
        expanded={expanded === block.name} favorite={favorites.has(block.name)} onChoose={onChoose} onFavorite={onFavorite}
        onContextMenu={event => openMenu(event, block)} />)}
      {blocks.length < count && <button className="btn palette-more" onClick={onMore}>显示更多</button>}
    </div>
    {menu.menu}
  </div>;
}

export function BrushProperties() {
  const { fields, onChange } = brushView.useValue();
  return <div className="brush-properties" id="brush-properties">
    {fields.map(({ key, current, options }) => <label key={key} className="property">
      <span title={key}>{key}</span>
      <select className="select" name={key} value={current} onChange={event => onChange(key, event.target.value)}>
        {options.map(value => <option key={value} value={value}>{value}</option>)}
      </select>
    </label>)}
  </div>;
}
