import React from 'react';
import ReactDOM from 'react-dom/client';
import './index.css'; // Import global styles (Tailwind)
import App from './App';
import { ScheduleProvider } from './context/ScheduleContext';

const rootElement = document.getElementById('root');
if (!rootElement) {
  throw new Error("Could not find root element to mount to");
}

const root = ReactDOM.createRoot(rootElement);
const isPlanningIntegration = window.location.pathname === '/integracoes/planejamento';
const PlanningIntegrationApp = React.lazy(() => import('./components/PlanningIntegrationApp'));
root.render(
  <React.StrictMode>
    {isPlanningIntegration ? <React.Suspense fallback={<p>Carregando EduPlanner…</p>}><PlanningIntegrationApp /></React.Suspense> : <ScheduleProvider>
      <App />
    </ScheduleProvider>}
  </React.StrictMode>
);
