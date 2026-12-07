import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { App } from '../components/App.tsx';
import '../styles.css';

const host = document.getElementById('root');
if (!host) throw new Error('Missing application root.');
const root = createRoot(host);
flushSync(() => root.render(<App />));
void import('../editor/editor-controller.ts');
