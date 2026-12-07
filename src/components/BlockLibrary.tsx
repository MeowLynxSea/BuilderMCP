import { BlockPalette, PaletteCount } from './BlockPalette.tsx';
import { PackFooter, PackProgress } from './ResourcePacks.tsx';
import { Icon } from './Icon.tsx';
import { actionsView, languageView, paletteFiltersView, replayView, viewportView } from '../editor/editor-view.ts';

export function BlockLibrary() {
  const filters = paletteFiltersView.useValue();
  const actions = actionsView.useValue();
  const language = languageView.useValue();
  const { ready } = viewportView.useValue();
  const { locked } = replayView.useValue();
  const categories = [['all', '全部'], ['stone', '石材'], ['wood', '木材'], ['nature', '自然'], ['decor', '装饰']];
  return (
      <aside className="library" aria-label="方块库" inert={locked}>
        <div className="library-top">
          <div className="panel-heading">
            <h2><Icon name="boxes" />方块库</h2>
            <div className="palette-heading-actions">
              <button type="button" id="palette-favorites" className="icon-btn icon-btn-sm" aria-pressed={filters.favoritesOnly} aria-label="只显示收藏方块" title="只显示收藏方块" onClick={() => filters.onFavorites?.()}><Icon name="star" /></button>
              <PaletteCount />
            </div>
          </div>
          <label className="search-box"><Icon name="search" /><input type="search" className="input" id="palette-search" value={filters.query} onChange={event => filters.onQuery?.(event.target.value)} placeholder="搜索方块或 ID" aria-label="搜索方块或 ID" /><kbd className="key">/</kbd></label>
          <label className="t-check palette-highlight"><input type="checkbox" id="palette-highlight" disabled={!ready} checked={filters.highlight} onChange={event => filters.onHighlight?.(event.target.checked)} /><span className="t-check-box"><span className="t-check-mark"><Icon name="check" /></span></span><span className="t-check-label">高亮场景中的匹配方块</span></label>
          <label className="palette-select"><span><Icon name="package" />Mod ID</span><select className="select" id="block-mod-id" value={filters.modId} disabled={!filters.modIds.length} onChange={event => filters.onModId?.(event.target.value)}><option value="">全部模组</option>{filters.modIds.map(id => <option key={id} value={id}>{id}</option>)}</select></label>
          <label className="palette-select"><span><Icon name="languages" />方块语言</span><select className="select" id="block-language" value={language.locale} aria-busy={language.busy || undefined} onChange={event => actions['block-language']?.(event.target.value)}>{language.options.map(({ value, text }) => <option key={value} value={value}>{text}</option>)}</select></label>
          <div className="t-seg t-seg-sm t-seg-full filters" id="palette-filters" aria-label="方块类别">
            {categories.map(([id, label]) => <button key={id} data-category={id} className="t-seg-item" aria-pressed={filters.category === id} onClick={() => filters.onCategory?.(id)}>{label}</button>)}
          </div>
        </div>
        <BlockPalette />
        <PackProgress />
        <PackFooter />
      </aside>
  );
}
