import { useEffect, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import { onboardingView, windowView } from '../editor/editor-view.ts';
import { fitPanelWidths, usePanelWidths } from '../editor/layout.ts';
import { BlockLibrary } from './BlockLibrary.tsx';
import { EditorDialogs } from './EditorDialogs.tsx';
import { EditorHeader } from './EditorHeader.tsx';
import { EditorViewport } from './EditorViewport.tsx';
import { GlobalContextMenu } from './GlobalContextMenu.tsx';
import { Inspector } from './Inspector.tsx';
import { Onboarding } from './Onboarding.tsx';
import { PanelResizer } from './PanelResizer.tsx';
import { StatusBar } from './StatusBar.tsx';

export function App() {
  const { fullscreen } = windowView.useValue();
  const tour = onboardingView.useValue();
  const desired = usePanelWidths();
  const host = useRef<HTMLDivElement>(null);
  const [available, setAvailable] = useState(0);

  // 工作区宽度决定侧栏要不要给画布让位。
  useEffect(() => {
    const element = host.current;
    if (!element) return;
    const observer = new ResizeObserver(entries => setAvailable(entries[0]?.contentRect.width ?? 0));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const fitted = fitPanelWidths(desired, available);
  const style = { '--library-w': `${fitted.left}px`, '--inspector-w': `${fitted.right}px` } as CSSProperties;

  return (
    <>
      <div className={fullscreen ? 'app-shell fullscreen' : 'app-shell'} id="app-shell" inert={tour.open}>
        <EditorHeader />
        <main className="main-view">
          <div className="workspace" ref={host} style={style}>
            <BlockLibrary />
            <PanelResizer side="left" width={fitted.left} />
            <EditorViewport />
            <PanelResizer side="right" width={fitted.right} />
            <Inspector />
          </div>
          <StatusBar />
        </main>
      </div>
      <EditorDialogs />
      <GlobalContextMenu />
      <Onboarding />
    </>
  );
}
