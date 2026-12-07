import { onboardingView, windowView } from '../editor/editor-view.ts';
import { BlockLibrary } from './BlockLibrary.tsx';
import { EditorDialogs } from './EditorDialogs.tsx';
import { EditorHeader } from './EditorHeader.tsx';
import { EditorViewport } from './EditorViewport.tsx';
import { Inspector } from './Inspector.tsx';
import { Onboarding } from './Onboarding.tsx';
import { StatusBar } from './StatusBar.tsx';

export function App() {
  const { fullscreen } = windowView.useValue();
  const tour = onboardingView.useValue();
  return (
    <>
      <div className={fullscreen ? 'app-shell fullscreen' : 'app-shell'} id="app-shell" inert={tour.open}>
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
      <Onboarding />
    </>
  );
}
