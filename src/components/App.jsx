import { windowView } from '../editor-view.js';
import { BlockLibrary } from './BlockLibrary.jsx';
import { EditorDialogs } from './EditorDialogs.jsx';
import { EditorHeader } from './EditorHeader.jsx';
import { EditorViewport } from './EditorViewport.jsx';
import { Inspector } from './Inspector.jsx';
import { StatusBar } from './StatusBar.jsx';

export function App() {
  const { fullscreen } = windowView.useValue();
  return (
    <>
      <div className={fullscreen ? 'app-shell fullscreen' : 'app-shell'} id="app-shell">
        <EditorHeader />
        <main className="main-view">
          <div className="workspace">
            <BlockLibrary />
            <EditorViewport />
            <Inspector />
          </div>
          <StatusBar />
        </main>
      </div>
      <EditorDialogs />
    </>
  );
}
