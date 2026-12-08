import { useState } from 'react';
import { compareWorkspaces, ProjectVersions, sectionDifferences, workingVersion } from '../core/project-versions.ts';
import type { Difference, ReviewChoice, VersionReview, Workspace } from '../core/project-versions.ts';
import { CHUNK_SIZE, chunkOrigin } from '../core/block-store.ts';
import { stateKey } from '../core/scene.ts';
import type { Block } from '../core/scene.ts';
import { versionDialogView } from '../editor/editor-view.ts';
import { Icon } from './Icon.tsx';

const labels = { name: '项目名称', dataVersion: 'Java 导出版本（DataVersion）', seed: '世界种子', model: 'BIM 模型', sitePlan: '场地规划', procedures: '建造过程定义', assets: '构件与建筑资产' };
const choices = { source: '采用来源', target: '保留当前', clean: '只采用无冲突方块' };
const pageSize = 25;

function blockValue(block?: Block) {
  return block ? stateKey(block.state) + (block.blockEntity ? ` ${JSON.stringify(block.blockEntity)}` : '') : '空气';
}

function sectionLabel(key: string) {
  const min = chunkOrigin(key);
  return `方块区段 ${min.join(', ')} 至 ${min.map(n => n + CHUNK_SIZE - 1).join(', ')}`;
}

function rowLabel(id: string) { return id.startsWith('blocks:') ? sectionLabel(id.slice(7)) : labels[id as keyof typeof labels]; }

function designValue(id: string, value: unknown) {
  if (value === undefined) return '未定义';
  if (id === 'model') {
    const { levels, axes, baseline, parts } = value as { levels: unknown[]; axes: unknown[]; baseline: unknown[]; parts: { cells: number[]; indices: number[]; palette: unknown[] }[] };
    return JSON.stringify({ levels, axes, baselineCells: baseline.length,
      parts: parts.map(({ cells, indices, palette, ...part }) => ({ ...part, palette, cellCount: cells.length / 3 })) }, null, 2);
  }
  if (id === 'assets') {
    const map = value as Record<string, { id: string; kind: string; format: string; name: string; steps?: unknown[]; voxel?: { size: number[]; voxels: number[] } }>;
    return JSON.stringify(Object.values(map).map(asset => ({
      id: asset.id, kind: asset.kind, format: asset.format, name: asset.name,
      ...(asset.steps ? { stepCount: asset.steps.length } : {}),
      ...(asset.voxel ? { size: asset.voxel.size, blockCount: asset.voxel.voxels.length / 4 } : {}),
    })), null, 2);
  }
  return typeof value === 'string' ? value : JSON.stringify(value, null, 2);
}

function DiffDetails({ row, sides, merging }: {
  row: Difference;
  sides: { base: Workspace; target: Workspace; source: Workspace };
  merging: boolean;
}) {
  const [offset, setOffset] = useState(0);
  if (row.kind === 'design') {
    const columns = merging ? [['共同基准', row.base], ['当前分支', row.target], ['来源分支', row.source]] : [['比较前', row.target], ['比较后', row.source]];
    return <div className="versions-values">{columns.map(([label, value]) => <div key={String(label)}><strong>{String(label)}</strong><pre>{designValue(row.id, value)}</pre></div>)}</div>;
  }
  const total = row.added + row.removed + row.changed;
  const cells = [];
  let index = 0;
  for (const cell of sectionDifferences(sides, row.section)) {
    if (index++ >= offset) cells.push(cell);
    if (cells.length >= pageSize) break;
  }
  return <>
    <ul className="versions-rows">{cells.map(cell => <li className="versions-row" key={cell.pos.join(',')}>
      <strong>{cell.pos.join(', ')}{cell.conflict ? ' · 冲突' : ''}</strong>
      <div className="versions-values">
        {merging && <span>共同基准 {blockValue(cell.base)}</span>}
        <span>{merging ? '当前' : '比较前'} {blockValue(cell.target)}</span>
        <span>{merging ? '来源' : '比较后'} {blockValue(cell.source)}</span>
      </div>
    </li>)}</ul>
    <Pager offset={offset} total={total} onMove={setOffset} />
  </>;
}

function Pager({ offset, total, onMove }: { offset: number; total: number; onMove: (next: number) => void }) {
  if (total <= pageSize) return null;
  return <div className="versions-controls">
    <button className="btn btn-sm" type="button" disabled={!offset} onClick={() => onMove(Math.max(0, offset - pageSize))}>上一页</button>
    <span>{offset + 1}–{Math.min(offset + pageSize, total)} / {total}</span>
    <button className="btn btn-sm" type="button" disabled={offset + pageSize >= total} onClick={() => onMove(offset + pageSize)}>下一页</button>
  </div>;
}

type Context = NonNullable<ReturnType<typeof versionDialogView.get>>;
type Comparison = Awaited<ReturnType<typeof compareWorkspaces>>;

function VersionControls({ context }: { context: Context }) {
  const { scene, run, revision, dirty } = context;
  const repo = scene.versions;
  const clean = repo?.isClean(scene);
  const [message, setMessage] = useState('');
  const [branchName, setBranchName] = useState('');
  const [selectedSnapshot, setSelectedSnapshot] = useState(0);
  const [branch, setBranch] = useState('');
  const [compareTo, setCompareTo] = useState(0);
  const [preview, setPreview] = useState<{ diff: Comparison; revision: number; title: string; working: boolean }>();
  const [review, setReview] = useState<{ diff: VersionReview; revision: number; generation: number }>();
  const [decisions, setDecisions] = useState(new Map<string, ReviewChoice>());
  const [offset, setOffset] = useState(0);
  const [openRow, setOpenRow] = useState('');
  const [auditOpen, setAuditOpen] = useState(false);
  const [auditOffset, setAuditOffset] = useState(0);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');

  const headId = repo?.head.id ?? 0;
  const snapshotId = selectedSnapshot || headId;
  const snapshot = repo?.snapshotAt(snapshotId);
  const otherBranches = [...(repo?.branches ?? [])].filter(([name]) => name !== repo?.currentBranch);
  const source = otherBranches.some(([name]) => branch === name) ? branch : (otherBranches[0]?.[0] ?? '');
  const stale = review ? review.revision !== revision || review.generation !== repo?.generation : Boolean(preview?.working && preview.revision !== revision);
  const diff = review?.diff ?? preview?.diff;
  const complete = diff?.rows.length === decisions.size && ![...decisions.values()].includes('clean');
  const readyToMerge = !stale && review && (complete || [...decisions.values()].some(value => value !== 'target'));

  function clearDiff() {
    setPreview(undefined);
    setReview(undefined);
    setDecisions(new Map());
    setOpenRow('');
    setOffset(0);
  }

  async function perform(label: string, action: () => Promise<unknown>) {
    if (busy) return;
    setError('');
    setStatus('');
    setBusy(label);
    try { await action(); }
    catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setBusy(''); }
  }

  return <>
    <div className="dlg-body versions-body">
      <p className="dlg-message">{repo ? `当前分支 ${repo.currentBranch} · 快照 #${headId} · ${clean ? '工作区已建立快照' : '工作区有修改待建立快照'}` : '建立第一个快照后，即可创建分支和审查差异。'}</p>
      {(busy || status) && <p role="status">{busy || status}</p>}
      {error && <p className="error-banner dialog-error" role="alert">{error}</p>}
      <form className="versions-controls" onSubmit={event => {
        event.preventDefault();
        void perform('正在建立快照…', async () => {
          const saved = await run(current => ProjectVersions.saveSnapshot(current, message));
          setMessage('');
          setSelectedSnapshot(0);
          setAuditOpen(false);
          clearDiff();
          setStatus(`已建立快照 #${saved.id}`);
        });
      }}>
        <div className="field"><label htmlFor="version-message">快照说明</label><input id="version-message" className="input" value={message} onChange={event => setMessage(event.target.value)} maxLength={120} required /></div>
        <button className="btn btn-primary" type="submit" disabled={Boolean(busy || clean || !message.trim())}>建立快照</button>
      </form>
      {repo && snapshot && <>
        <div className="versions-controls">
          <div className="field"><label htmlFor="version-snapshot">历史快照</label><select className="select" id="version-snapshot" value={snapshotId} onChange={event => { setSelectedSnapshot(Number(event.target.value)); setAuditOpen(false); clearDiff(); }}>
            {[...repo.snapshots].reverse().map(item => <option key={item.id} value={item.id}>#{item.id} {item.message}</option>)}
          </select></div>
          <div className="field"><label htmlFor="version-compare-to">比较目标</label><select className="select" id="version-compare-to" value={compareTo} onChange={event => { setCompareTo(Number(event.target.value)); clearDiff(); }}>
            <option value={0}>当前工作区</option>
            {[...repo.snapshots].reverse().map(item => <option key={item.id} value={item.id}>#{item.id} {item.message}</option>)}
          </select></div>
          <button type="button" className="btn" disabled={Boolean(busy)} onClick={() => void perform('正在比较工程…', async () => {
            clearDiff();
            const capturedRevision = scene.revision;
            const after = compareTo ? repo.snapshotAt(compareTo) : workingVersion(scene);
            setPreview({ diff: await compareWorkspaces(snapshot, after), revision: capturedRevision, working: !compareTo,
              title: `快照 #${snapshotId} → ${compareTo ? `快照 #${compareTo}` : '当前工作区'}` });
          })}>比较差异</button>
        </div>
        <div>
          <span>{new Date(snapshot.date).toLocaleString()} · {snapshot.parents.length ? `父快照 ${snapshot.parents.map(id => `#${id}`).join('、')}` : '初始快照'}</span>
          {snapshot.merge && <>
            <details onToggle={event => { setAuditOpen(event.currentTarget.open); setAuditOffset(0); }} key={snapshotId}>
              <summary>{snapshot.parents.length === 2 ? '完整合并' : '局部合并'} · 来源 #{snapshot.merge.source} · 基准 #{snapshot.merge.base}</summary>
              {auditOpen && <>
                <ul className="versions-rows">{snapshot.merge.decisions.slice(auditOffset, auditOffset + pageSize).map(([id, choice]) => <li className="versions-row" key={id}>{rowLabel(id)} · {choices[choice]}</li>)}</ul>
                <Pager offset={auditOffset} total={snapshot.merge.decisions.length} onMove={setAuditOffset} />
              </>}
            </details>
          </>}
        </div>
        <form className="versions-controls" onSubmit={event => {
          event.preventDefault();
          void perform('正在创建分支…', async () => {
            await run(() => repo.createBranch(branchName, snapshotId));
            setBranch(branchName.trim());
            setBranchName('');
            clearDiff();
            setStatus(`已从快照 #${snapshotId} 创建分支`);
          });
        }}>
          <div className="field"><label htmlFor="version-branch-name">新分支名称</label><input className="input" id="version-branch-name" value={branchName} onChange={event => setBranchName(event.target.value)} maxLength={60} required /></div>
          <button className="btn" type="submit" disabled={Boolean(busy || !branchName.trim())}>从快照 #{snapshotId} 创建分支</button>
        </form>
        {otherBranches.length > 0 && <div className="versions-controls">
          <div className="field"><label htmlFor="version-branch">其他分支</label><select className="select" id="version-branch" value={source} onChange={event => { setBranch(event.target.value); clearDiff(); }}>
            {otherBranches.map(([name, id]) => <option key={name} value={name}>{name} · #{id}</option>)}
          </select></div>
          <button type="button" className="btn" disabled={Boolean(busy || !clean)} onClick={() => void perform('正在切换分支…', async () => {
            const previous = repo.currentBranch;
            await run(current => repo.checkout(current, source));
            setBranch(previous);
            setSelectedSnapshot(0);
            clearDiff();
            setStatus(`已切换到 ${source}`);
          })}>切换到所选分支</button>
          <button type="button" className="btn" disabled={Boolean(busy || !clean)} onClick={() => void perform('正在生成合并审查…', async () => {
            clearDiff();
            const result = await run(current => repo.reviewMerge(current, source));
            setReview({ diff: result, revision: scene.revision, generation: repo.generation });
          })}>审查合并到当前分支</button>
        </div>}
      </>}
      {diff && <section aria-labelledby="versions-diff-title" aria-busy={Boolean(busy)}>
        <h3 id="versions-diff-title">{review ? `${review.diff.sourceBranch} #${review.diff.source.id} → ${repo?.currentBranch} #${review.diff.target.id}` : preview?.title}</h3>
        {stale ? <p role="status">工程已变化，请重新生成差异。</p> : <>
          {review && <p className="dlg-message">共同基准 #{review.diff.base.id}。逐项决定采用来源、保留当前或暂缓。局部合并生成快照，暂缓项可再次审查。BIM 模型整体审批。</p>}
          {diff.rows.length === 0 && <p>没有待处理的内容差异。</p>}
          {review && diff.rows.length > 0 && <button className="btn btn-sm" type="button" disabled={Boolean(busy)} onClick={() => setDecisions(previous => {
            const next = new Map(previous);
            for (const row of diff.rows) if (!row.conflicts && !next.has(row.id)) next.set(row.id, 'source');
            return next;
          })}>采用所有未处理的无冲突项</button>}
          <ul className="versions-rows">{diff.rows.slice(offset, offset + pageSize).map(row => <li className="versions-row" key={row.id}>
            <div className="versions-controls">
              <button className="btn btn-sm" type="button" aria-expanded={openRow === row.id} onClick={() => setOpenRow(openRow === row.id ? '' : row.id)}>{rowLabel(row.id)}</button>
              {row.kind === 'blocks' && <span>新增 {row.added} · 删除 {row.removed} · 修改 {row.changed}</span>}
              {row.conflicts > 0 && <strong>冲突 {row.conflicts}</strong>}
              {review && <select className="select" aria-label={`${rowLabel(row.id)}的审批决定`} disabled={Boolean(busy)} value={decisions.get(row.id) ?? ''} onChange={event => {
                const value = event.target.value as ReviewChoice | '';
                const next = new Map(decisions);
                if (value) next.set(row.id, value);
                else next.delete(row.id);
                setDecisions(next);
              }}>
                <option value="">暂缓</option>
                <option value="source">{choices.source}</option>
                <option value="target">{choices.target}</option>
                {row.kind === 'blocks' && row.conflicts > 0 && row.added + row.removed + row.changed > row.conflicts && <option value="clean">{choices.clean}</option>}
              </select>}
            </div>
            {openRow === row.id && <DiffDetails row={row} sides={diff} merging={Boolean(review)} />}
          </li>)}</ul>
          <Pager offset={offset} total={diff.rows.length} onMove={next => { setOpenRow(''); setOffset(next); }} />
          {review && <div className="versions-controls">
            <span>已处理 {decisions.size} / {diff.rows.length} 项</span>
            <button type="button" className="btn btn-primary" disabled={Boolean(busy || !readyToMerge)} onClick={() => void perform('正在合并并建立快照…', async () => {
              const result = await run(current => repo!.merge(current, review.diff, decisions));
              setSelectedSnapshot(0);
              clearDiff();
              setStatus(`已${result.parents.length === 2 ? '合并' : '局部合并'}并建立快照 #${result.id}`);
            })}>{complete ? '合并并建立快照' : '局部合并并建立快照'}</button>
          </div>}
        </>}
      </section>}
    </div>
    <div className="dlg-footer">
      <button className="btn" type="button" data-close>关闭</button>
      <button className="btn" type="button" disabled={!dirty || Boolean(busy)} onClick={() => void perform('正在保存工程…', async () => {
        if (await context.save()) setStatus('工程与版本历史已保存');
      })}>保存工程</button>
    </div>
  </>;
}

export function ProjectVersionsDialog() {
  const context = versionDialogView.useValue();
  return <dialog id="versions-dialog" className="dlg-card versions-dialog" aria-labelledby="versions-title" onClose={() => versionDialogView.set(null)}>
    <div className="dlg-header">
      <div><h2 id="versions-title">工程版本管理</h2><p>{context?.scene.name} · 版本历史随 .builder 工程保存</p></div>
      <button type="button" className="icon-btn" data-close aria-label="关闭"><Icon name="x" /></button>
    </div>
    {context && <VersionControls context={context} />}
  </dialog>;
}
