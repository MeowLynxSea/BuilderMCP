import { actionsView, mcpView } from '../editor/editor-view.ts';
import { Icon } from './Icon.tsx';
import { sceneView, replayView, statusView, cursorView, fpsView, replayProgressView } from '../editor/editor-view.ts';

export function StatusBar() {
  const actions = actionsView.useValue();
  const mcp = mcpView.useValue();
  const { message, busy } = statusView.useValue();
  const { edition } = sceneView.useValue();
  const { locked } = replayView.useValue();
  const cursor = cursorView.useValue();
  const fps = fpsView.useValue();
  const replay = replayProgressView.useValue();
  return (
      <footer className="statusbar">
        <div className="status-message"><span className={`status-dot${busy ? ' busy' : ''}`} id="status-dot" /><span id="status-message" role="status">{message}</span></div>
        <div className="status-data">
          <span id="replay-progress" className={`t-badge${replay?.recording ? ' recording' : ''}`} hidden={!replay}>{replay?.message}</span>
          <span id="cursor-position" className="coordinates t-num">{cursor ? `X ${cursor[0]}   Y ${cursor[1]}   Z ${cursor[2]}` : 'X —   Y —   Z —'}</span>
          <label className="work-layer"><Icon name="layers" />工作层 <input id="work-layer" inert={locked} className="input" type="number" min="-1000000" max="1000000" defaultValue="0" aria-label="工作层 Y 坐标" /></label>
          <span className="edition" id="edition">{edition}</span>
          <span className="viewport-fps t-num" id="viewport-fps" title="按浏览器动画帧间隔计算，每半秒更新。">{fps}</span>
          <button className={`status-mcp ${mcp.state ?? ''}`} id="mcp-statusbar" onClick={() => actions['mcp-statusbar']?.()} type="button" aria-haspopup="dialog" aria-controls="app-settings-dialog" title={`${mcp.description ?? 'MCP 设置'}${mcp.online ? `\n${mcp.url}` : ''}`}>
            <span className="status-dot connection-dot" aria-hidden="true"></span><span id="mcp-status-label">{mcp.statusLabel}</span>
          </button>
        </div>
      </footer>
  );
}
