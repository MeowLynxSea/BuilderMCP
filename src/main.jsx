import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { App } from './components/App.jsx';
import './styles.css';

const root = createRoot(document.getElementById('root'));
flushSync(() => root.render(<App />));
void import('./editor-controller.js');
